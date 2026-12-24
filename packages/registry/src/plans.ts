import {
  type ClusterAgentAdoptionRequest,
  type ClusterConfirmRequest,
  type ClusterDeclaredTierRequest,
  type ClusterMemoryLimitRequest,
  type ClusterRegisterRequest,
  type DatabaseRegisterRequest,
  type EndpointRequest,
  type EnvironmentChangeRequest,
  type EnvironmentCreateRequest,
  NODE_PROTOCOL_LIMITS,
  type ProductCreateRequest,
  type ProjectChangeRequest,
  type ProjectCreateRequest,
  type ServerCreateRequest,
  type TargetRegisterRequest,
  type TargetStateChangeRequest,
} from '@exponetdb/contracts'
import type { Queryable, Tx } from '@exponetdb/control-store'
import { type JsonObject, type JsonValue, newId } from '@exponetdb/kernel'
import {
  createPlan,
  type PlanRecord,
  type PlanSubject,
  type StoredActionClass,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  controlStoreSigns,
  eventTriggerFunctionsForeign,
  ledgerOwnerCanCreate,
  readMarker,
  sql,
  TargetError,
} from '@exponetdb/postgres'
import { type Connector, sessionEndpoints } from './connect.ts'
import { conflict, RegistryError, registrationRefused } from './errors.ts'
import { inspectDatabase } from './inspect.ts'
import {
  evaluateRegistryPolicy,
  operationActor,
  type RegistryActor,
  type RegistryPolicyContext,
} from './policy.ts'
import {
  activeCredential,
  activeEndpointAt,
  clusterBySystemIdentifier,
  environmentBySlug,
  findTarget,
  getCluster,
  getDatabase,
  getEndpoint,
  getEnvironment,
  getProduct,
  getProject,
  getServer,
  listEndpoints,
  liveTargetOf,
  liveTargetsOfEnvironment,
  pathHeld,
  productBySlug,
  registeredDatabaseNamed,
} from './reads.ts'
import type { ClusterRecord, EnvironmentRecord, TargetRecord } from './records.ts'
import {
  type BackupBindingsPort,
  clusterRetirement,
  retiredWithBinding,
  retirementClear,
  serverRetirement,
} from './retirement.ts'
import { invalid, managedScope, parseCaBundle, tlsServerNameFor } from './validate.ts'

/**
 * Registry plans ([operations-engine.md §2, §3](../../../exponetdb-docs/02-control-plane/operations-engine.md),
 * resources.md "Registry"). A planner inspects the current registry (and,
 * where the change depends on what a cluster is, the cluster itself through
 * an observer session of `serve`), refuses what cannot be applied, and
 * stores an immutable plan with
 *
 * - `content`: exactly what the worker will write (new ids included);
 * - `expectedState`: the registry facts the plan was made against; the
 *   kind re-checks them at acceptance and under the locks (`PLAN_STALE`);
 * - `analysis`: what a reviewer needs (tier, production, the writes);
 * - the policy decision (`target.register-prod-approval` for production).
 *
 * Every planner runs in the caller's transaction; nothing in the registry
 * changes until the plan is applied and the worker executes it.
 */
export interface RegistryPlanContext {
  readonly policy: RegistryPolicyContext
  /** This installation's id (`ins_…`), written into identity markers. */
  readonly installationId: string
  /** `serve`'s observer connector, for planners that look at a cluster. */
  readonly connector: Connector
  /** The Control Store's own `system_identifier` (a cluster hosting it is never managed). */
  readonly controlStoreSystemIdentifier: () => Promise<string>
  /** The addresses serve and the worker reach managed clusters from (`EXPONETDB_EGRESS_ADDRESSES`). */
  readonly egressAddresses?: readonly string[]
  /** The agent release this process's image carries (ADR-0042 §3); read by the node use cases only. */
  readonly agentRelease?: () => Promise<
    | {
        readonly version: string
        readonly commit: string
        readonly protocolMajors: readonly number[]
        readonly manifestDigest: string
        readonly download: {
          readonly amd64: string
          readonly arm64: string
          readonly manifest: string
          readonly signature: string
        }
      }
    | undefined
  >
}

export interface Draft {
  readonly kind: string
  readonly actionClass: StoredActionClass
  readonly subject: PlanSubject
  readonly content: JsonObject
  readonly expectedState: JsonObject
  readonly analysis?: JsonObject
}

/** Stores a registry plan with its policy decision (also for planners in other modules of the registry). */
export async function storeRegistryPlan(
  tx: Tx,
  context: Pick<RegistryPlanContext, 'policy'>,
  actor: RegistryActor | 'system',
  draft: Draft,
): Promise<PlanRecord> {
  return store(tx, context, actor, draft)
}

async function store(
  tx: Tx,
  context: Pick<RegistryPlanContext, 'policy'>,
  actor: RegistryActor | 'system',
  draft: Draft,
): Promise<PlanRecord> {
  const subject = {
    ...(draft.subject.productId === undefined ? {} : { productId: draft.subject.productId }),
    ...(draft.subject.projectId === undefined ? {} : { projectId: draft.subject.projectId }),
    ...(draft.subject.environmentId === undefined
      ? {}
      : { environmentId: draft.subject.environmentId }),
    ...(draft.subject.targetId === undefined ? {} : { targetId: draft.subject.targetId }),
    ...(draft.subject.tier === undefined ? {} : { tier: draft.subject.tier }),
  }
  const policy = await evaluateRegistryPolicy(tx, context.policy, {
    kind: draft.kind,
    actor,
    subject,
    content: draft.content,
  })
  return createPlan(
    tx,
    {
      kind: draft.kind,
      kindVersion: 1,
      actionClass: draft.actionClass,
      actor: actor === 'system' ? WORKER_ACTOR : operationActor(actor),
      subject: draft.subject,
      content: draft.content,
      expectedState: draft.expectedState,
      ...(draft.analysis === undefined ? {} : { analysis: draft.analysis }),
      policy,
    },
    { clock: context.policy.clock },
  )
}

const now = (context: RegistryPlanContext) => context.policy.clock.nowMs()

// ----- products, environments, projects, servers -----

export async function planProductCreate(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  input: ProductCreateRequest,
): Promise<PlanRecord> {
  if ((await productBySlug(tx, input.slug)) !== undefined) {
    throw conflict('slug_taken')
  }
  const productId = newId('prd', now(context))
  return store(tx, context, actor, {
    kind: 'registry.product.create',
    actionClass: 'standard',
    subject: {},
    content: { productId, slug: input.slug, displayName: input.displayName },
    expectedState: { slugTaken: false },
  })
}

/** The environment a slug names in a product, or a refusal naming the field. */
async function evidenceSource(
  q: Queryable,
  productId: string,
  slug: string | null | undefined,
): Promise<EnvironmentRecord | null> {
  if (slug === null || slug === undefined) return null
  const env = await environmentBySlug(q, productId, slug)
  if (env === undefined) {
    throw conflict('evidence_other_product')
  }
  return env
}

export async function planEnvironmentCreate(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  productId: string,
  input: EnvironmentCreateRequest,
): Promise<PlanRecord> {
  const product = await getProduct(tx, productId)
  if (product === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if ((await environmentBySlug(tx, productId, input.slug)) !== undefined) {
    throw conflict('slug_taken')
  }
  const evidence = await evidenceSource(tx, productId, input.evidenceFrom)
  const environmentId = newId('env', now(context))
  return store(tx, context, actor, {
    kind: 'registry.environment.create',
    actionClass: 'standard',
    subject: { productId, tier: input.tier },
    content: {
      environmentId,
      productId,
      slug: input.slug,
      displayName: input.displayName,
      tier: input.tier,
      evidenceFrom: evidence?.environmentId ?? null,
      rank: input.rank ?? 0,
    },
    expectedState: {
      slugTaken: false,
      evidenceRevision: evidence?.revision ?? null,
    },
    analysis: { production: input.tier === 'prod', evidenceFromSlug: evidence?.slug ?? null },
  })
}

/** Whether making `source` the evidence of `environmentId` closes a cycle. */
async function closesCycle(
  q: Queryable,
  environmentId: string,
  source: EnvironmentRecord,
): Promise<boolean> {
  let current: EnvironmentRecord | undefined = source
  for (let hops = 0; current !== undefined && hops < 64; hops++) {
    if (current.environmentId === environmentId) return true
    current =
      current.evidenceFrom === null ? undefined : await getEnvironment(q, current.evidenceFrom)
  }
  return current !== undefined
}

export async function planEnvironmentUpdate(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  productId: string,
  environmentId: string,
  input: EnvironmentChangeRequest,
): Promise<PlanRecord> {
  const env = await getEnvironment(tx, environmentId)
  if (env === undefined || env.productId !== productId) {
    throw new RegistryError('NOT_FOUND')
  }
  const changes: Record<string, JsonValue> = {}
  if (input.displayName !== undefined && input.displayName !== env.displayName) {
    changes['displayName'] = input.displayName
  }
  if (input.rank !== undefined && input.rank !== env.rank) {
    changes['rank'] = input.rank
  }
  const liveTargets = await liveTargetsOfEnvironment(tx, environmentId)
  if (input.tier !== undefined && input.tier !== env.tier) {
    if (liveTargets.length > 0) {
      // Live targets carry the tier in their identity markers (EXG03).
      throw conflict('tier_in_use')
    }
    // Execution roles and exceptions were set under this tier's authority (ADR-0034; the
    // Control Store refuses the change too).
    const { rows } = await tx.query(
      'registry.environment.execution_roles_in_use',
      `SELECT EXISTS (SELECT FROM registry.execution_role_exceptions
                       WHERE environment_id = $1 AND state = 'active')
           OR EXISTS (SELECT FROM registry.execution_role_bindings
                       WHERE environment_id = $1 AND ended_at IS NULL) AS in_use`,
      [environmentId],
    )
    if (rows[0]?.bool('in_use') === true) throw conflict('tier_in_use')
    changes['tier'] = input.tier
  }
  if (input.evidenceFrom !== undefined && input.evidenceFrom !== env.evidenceFromSlug) {
    const source = await evidenceSource(tx, productId, input.evidenceFrom)
    if (source !== null && (await closesCycle(tx, environmentId, source))) {
      throw conflict('evidence_cycle')
    }
    changes['evidenceFrom'] = source?.environmentId ?? null
  }
  if (Object.keys(changes).length === 0) {
    throw invalid('', 'no_change', 'The request changes nothing.')
  }
  const significant = 'tier' in changes || 'evidenceFrom' in changes
  return store(tx, context, actor, {
    kind: 'registry.environment.update',
    actionClass: significant ? 'high' : 'standard',
    subject: { productId, environmentId, tier: env.tier },
    content: { environmentId, revision: env.revision + 1, changes },
    expectedState: { revision: env.revision, tier: env.tier, liveTargets },
    analysis: {
      before: {
        displayName: env.displayName,
        tier: env.tier,
        evidenceFrom: env.evidenceFromSlug,
        rank: env.rank,
      },
      changes: Object.keys(changes).sort(),
      production: env.tier === 'prod' || changes['tier'] === 'prod',
    },
  })
}

async function checkOverride(
  q: Queryable,
  productId: string,
  override: Readonly<Record<string, 'none'>> | undefined,
): Promise<Record<string, 'none'>> {
  const out: Record<string, 'none'> = {}
  for (const slug of Object.keys(override ?? {}).sort()) {
    if ((await environmentBySlug(q, productId, slug)) === undefined) {
      throw invalid(
        `/evidenceOverride/${slug}`,
        'unknown',
        'No environment of the product has this slug.',
      )
    }
    out[slug] = 'none'
  }
  return out
}

export async function planProjectCreate(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  input: ProjectCreateRequest,
): Promise<PlanRecord> {
  const product = await productBySlug(tx, input.product)
  if (product === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  const { rows } = await tx.query(
    'registry.plan.project_slug',
    'SELECT 1 FROM registry.projects WHERE product_id = $1 AND slug = $2',
    [product.productId, input.slug],
  )
  if (rows.length > 0) {
    throw conflict('slug_taken')
  }
  const projectId = newId('prj', now(context))
  return store(tx, context, actor, {
    kind: 'registry.project.create',
    actionClass: 'standard',
    subject: { productId: product.productId },
    content: {
      projectId,
      productId: product.productId,
      slug: input.slug,
      displayName: input.displayName,
      managedScope: managedScope(input.managedScope ?? {}),
      evidenceOverride: await checkOverride(tx, product.productId, input.evidenceOverride),
    },
    expectedState: { slugTaken: false },
  })
}

/** The migration engine's settings of a project (registry data; Wave 6). */
async function projectEngineSettings(
  q: Queryable,
  projectId: string,
): Promise<{ executionRoles: Record<string, string>; trustedExtensions: string[] }> {
  const { rows } = await q.query(
    'registry.projects.engine_settings',
    'SELECT execution_roles, trusted_extensions FROM registry.projects WHERE project_id = $1',
    [projectId],
  )
  const roles = rows[0]?.json('execution_roles')
  const trusted = rows[0]?.json('trusted_extensions')
  const executionRoles: Record<string, string> = {}
  if (typeof roles === 'object' && roles !== null && !Array.isArray(roles)) {
    for (const [k, v] of Object.entries(roles).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
      if (typeof v === 'string') executionRoles[k] = v
    }
  }
  return {
    executionRoles,
    trustedExtensions: Array.isArray(trusted)
      ? trusted.filter((x): x is string => typeof x === 'string').sort()
      : [],
  }
}

export async function planProjectUpdate(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  projectId: string,
  input: ProjectChangeRequest,
): Promise<PlanRecord> {
  const project = await getProject(tx, projectId)
  if (project === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  const changes: Record<string, JsonValue> = {}
  if (input.displayName !== undefined && input.displayName !== project.displayName) {
    changes['displayName'] = input.displayName
  }
  if (input.managedScope !== undefined) {
    const next = managedScope(input.managedScope)
    const before = {
      ...(project.managedScope.includeSchemas === null
        ? {}
        : { includeSchemas: [...project.managedScope.includeSchemas] }),
      excludeSchemas: [...project.managedScope.excludeSchemas],
    }
    if (JSON.stringify(next) !== JSON.stringify(before)) {
      changes['managedScope'] = next
    }
  }
  if (input.evidenceOverride !== undefined) {
    const next = await checkOverride(tx, project.productId, input.evidenceOverride)
    if (JSON.stringify(next) !== JSON.stringify(project.evidenceOverride)) {
      changes['evidenceOverride'] = next
    }
  }
  if (input.executionRoles !== undefined) {
    const current = await projectEngineSettings(tx, projectId)
    const next = Object.fromEntries(
      Object.entries(input.executionRoles).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)),
    )
    if (JSON.stringify(next) !== JSON.stringify(current.executionRoles)) {
      for (const role of Object.values(next)) {
        if (role.startsWith('pg_') || role.startsWith('exponetdb_')) {
          throw invalid(
            '/executionRoles',
            'protected_role',
            'A predefined or ExponetDB role is never an execution role.',
          )
        }
      }
      changes['executionRoles'] = next
    }
  }
  if (input.trustedExtensions !== undefined) {
    const current = await projectEngineSettings(tx, projectId)
    const next = [...new Set(input.trustedExtensions)].sort()
    if (JSON.stringify(next) !== JSON.stringify(current.trustedExtensions)) {
      changes['trustedExtensions'] = next
    }
  }
  if (Object.keys(changes).length === 0) {
    throw invalid('', 'no_change', 'The request changes nothing.')
  }
  const significant =
    'managedScope' in changes ||
    'evidenceOverride' in changes ||
    'executionRoles' in changes ||
    'trustedExtensions' in changes
  return store(tx, context, actor, {
    kind: 'registry.project.update',
    actionClass: significant ? 'high' : 'standard',
    subject: { productId: project.productId, projectId },
    content: { projectId, revision: project.revision + 1, changes },
    expectedState: { revision: project.revision },
    analysis: { changes: Object.keys(changes).sort() },
  })
}

export async function planServerCreate(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  input: ServerCreateRequest,
): Promise<PlanRecord> {
  const serverId = newId('srv', now(context))
  return store(tx, context, actor, {
    kind: 'registry.server.create',
    actionClass: 'standard',
    subject: {},
    content: {
      serverId,
      displayName: input.displayName,
      provider: input.provider,
      providerRef: input.providerRef ?? null,
      location: input.location ?? null,
    },
    expectedState: {},
  })
}

/**
 * `registry.server.retire.plan` (registry.md §4.4): a server record leaves the registry for good,
 * bottom-up: only when no cluster on it is unretired, no node on it is live or revoked, no
 * enrollment token for it can still be redeemed and no node job or operation on it is open. The
 * record stays, retired; the machine, its files and its databases are not touched. Production
 * authority (an undeclared server is production, registry.md §4.1).
 */
export async function planServerRetire(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  serverId: string,
  reason: string | undefined,
  backups: BackupBindingsPort,
): Promise<PlanRecord> {
  const server = await getServer(tx, serverId)
  if (server === undefined) throw new RegistryError('NOT_FOUND')
  if (server.state !== 'active') throw conflict('server_retired')
  const retirement = await serverRetirement(tx, serverId, { backups })
  if (retirement === undefined) throw new RegistryError('NOT_FOUND')
  if (!retirementClear(retirement)) throw conflict('server_in_use')
  return store(tx, context, actor, {
    kind: 'registry.server.retire',
    actionClass: 'high',
    subject: { serverId },
    content: { serverId, reason: reason ?? null },
    expectedState: { serverState: 'active', blockers: 0 },
    analysis: {
      displayName: server.displayName,
      retiredChildren: retirement.retiredChildren,
      backups: retirement.backups,
      effect:
        'The server record is retired (final) and stays as history; the machine, its files and its databases are not touched. Copies that restore drills left on it count as gone from then on, so remove them first if the machine lives on.',
    },
  })
}

// ----- clusters and endpoints -----

interface EndpointContent extends JsonObject {
  endpointId: string
  kind: string
  poolerMode: string | null
  host: string
  port: number
  tlsServerName: string
  label: string
  loginSuffix: string | null
}

async function endpointContent(
  q: Queryable,
  context: RegistryPlanContext,
  input: EndpointRequest,
  path: string,
): Promise<EndpointContent> {
  if (input.kind === 'local_socket') {
    throw invalid(`${path}/kind`, 'unsupported', 'An external cluster is reached over the network.')
  }
  const tlsServerName = tlsServerNameFor(input.host, input.tlsServerName, path)
  if ((await activeEndpointAt(q, input.host, input.port)) !== undefined) {
    throw conflict('address_taken')
  }
  return {
    endpointId: newId('end', now(context)),
    kind: input.kind,
    poolerMode: input.poolerMode ?? null,
    host: input.host,
    port: input.port,
    tlsServerName,
    label: input.label,
    loginSuffix: input.loginSuffix ?? null,
  }
}

export async function planClusterRegister(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  input: ClusterRegisterRequest,
): Promise<PlanRecord> {
  if (input.serverId !== undefined) {
    const server = await getServer(tx, input.serverId)
    if (server === undefined) throw new RegistryError('NOT_FOUND')
    // A retired server gets no cluster (registry.md §4.4); the guard would refuse it at apply.
    if (server.state !== 'active') throw conflict('server_retired')
  }
  const certificates = parseCaBundle(input.caBundle)
  const endpoints: EndpointContent[] = []
  const seen = new Set<string>()
  for (const [i, e] of input.endpoints.entries()) {
    const address = `${e.host.toLowerCase()}:${e.port}`
    if (seen.has(address)) {
      throw invalid(`/endpoints/${i}`, 'duplicate', 'Each endpoint has its own address.')
    }
    seen.add(address)
    endpoints.push(await endpointContent(tx, context, e, `/endpoints/${i}`))
  }
  // ADR-0039 §4: a cluster is reached directly, or through session poolers only (a hosted
  // provider), which then serve observer sessions only.
  if (
    !endpoints.some((e) => e.kind !== 'pooler') &&
    !endpoints.every((e) => e.poolerMode === 'session')
  ) {
    throw invalid(
      '/endpoints',
      'direct_required',
      'A cluster needs a direct endpoint, or session-mode pooler endpoints only.',
    )
  }
  const clusterId = newId('cls', now(context))
  return store(tx, context, actor, {
    kind: 'registry.cluster.register',
    actionClass: 'standard',
    subject: { clusterId },
    content: {
      clusterId,
      displayName: input.displayName,
      serverId: input.serverId ?? null,
      managementMode: 'external',
      caBundle: input.caBundle,
      endpoints,
    },
    expectedState: {
      serverExists: input.serverId !== undefined,
      addresses: [...seen].sort(),
    },
    analysis: {
      caCertificates: certificates.map((c) => ({
        subject: c.subject,
        notAfter: c.notAfter,
        fingerprint256: c.fingerprint256,
        ca: c.ca,
      })),
      endpoints: endpoints.map((e) => ({
        kind: e.kind,
        label: e.label,
        tlsServerName: e.tlsServerName,
      })),
      ...(endpoints.every((e) => e.kind === 'pooler')
        ? { poolerOnly: 'observer sessions only (ADR-0039)' }
        : {}),
    },
  })
}

/** Reads a cluster's identity through an observer session (planning and execution). */
export async function observeClusterIdentity(
  connector: Connector,
  clusterId: string,
  purpose: string,
): Promise<{ systemIdentifier: string; serverVersionNum: number; endpointId: string }> {
  const opened = await connector.open({
    clusterId,
    database: 'postgres',
    role: 'observer',
    purpose,
    identity: 'unpinned',
  })
  try {
    return {
      systemIdentifier: opened.session.facts.systemIdentifier,
      serverVersionNum: opened.session.facts.serverVersionNum,
      endpointId: opened.endpoint.endpointId,
    }
  } finally {
    await opened.session.close()
  }
}

export async function planClusterConfirm(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: ClusterConfirmRequest,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if (cluster.state !== 'pending') {
    throw conflict(cluster.state === 'retired' ? 'cluster_retired' : 'cluster_already_confirmed')
  }
  if ((await activeCredential(tx, clusterId, 'observer')) === undefined) {
    throw conflict('observer_credential_missing')
  }
  const observed = await observeClusterIdentity(
    context.connector,
    clusterId,
    `confirm/${clusterId}`,
  )
  if (observed.systemIdentifier === (await context.controlStoreSystemIdentifier())) {
    throw registrationRefused('cluster_hosts_control_store')
  }
  if (
    input.systemIdentifier !== undefined &&
    input.systemIdentifier !== observed.systemIdentifier
  ) {
    throw new RegistryError('CLUSTER_IDENTITY_MISMATCH')
  }
  if ((await clusterBySystemIdentifier(tx, observed.systemIdentifier)) !== undefined) {
    throw conflict('system_identifier_taken')
  }
  const confirmTier = clusterRegistryTier(cluster)
  return store(tx, context, actor, {
    kind: 'registry.cluster.confirm',
    actionClass: 'standard',
    subject: { clusterId, ...(confirmTier === undefined ? {} : { tier: confirmTier }) },
    content: {
      clusterId,
      systemIdentifier: observed.systemIdentifier,
      serverVersionNum: observed.serverVersionNum,
      observedThrough: observed.endpointId,
    },
    expectedState: { state: 'pending' },
    analysis: {
      systemIdentifier: observed.systemIdentifier,
      postgresMajor: Math.floor(observed.serverVersionNum / 10_000),
      expectedByPerson: input.systemIdentifier ?? null,
      controlStore: 'different_cluster',
    },
  })
}

/**
 * Declares a cluster's intended tier (OD-22, extended 2026-10-13): what
 * registering a database on it needs (`prod`: production authority
 * whatever environment; `nonprod`: the environment decides). Setting or
 * changing it is a production decision whichever value (the action's
 * registry tier is `production`), so the plan records the tier `prod`; a
 * pending cluster may be declared before it is confirmed, a retired one
 * never. The kind re-checks the declared tier the plan was made against.
 */
export async function planClusterDeclareTier(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: ClusterDeclaredTierRequest,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if (cluster.state === 'retired') {
    throw conflict('cluster_retired')
  }
  if (cluster.declaredTier === input.declaredTier) {
    throw invalid('declaredTier', 'no_change', 'The cluster is already declared with this tier.')
  }
  return store(tx, context, actor, {
    kind: 'registry.cluster.declare_tier',
    actionClass: 'high',
    subject: { clusterId, tier: 'prod' },
    content: { clusterId, declaredTier: input.declaredTier },
    expectedState: { declaredTier: cluster.declaredTier, clusterState: cluster.state },
    analysis: {
      before: cluster.declaredTier,
      after: input.declaredTier,
      derivedTier: cluster.derivedTier,
      authority: 'registry.manage at the production registry tier',
    },
  })
}

/**
 * Declares the memory limit of a cluster's PostgreSQL (OD-68 (b)): a production decision whichever
 * value (the action's registry tier is `production`), so the plan records the tier `prod`; a
 * retired cluster never. The kind re-checks the declaration the plan was made against.
 */
export async function planClusterDeclareMemoryLimit(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: ClusterMemoryLimitRequest,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if (cluster.state === 'retired') {
    throw conflict('cluster_retired')
  }
  if (cluster.memoryLimit === input.memoryLimit) {
    throw invalid(
      'memoryLimit',
      'no_change',
      'The cluster is already declared with this memory limit.',
    )
  }
  return store(tx, context, actor, {
    kind: 'registry.cluster.declare_memory_limit',
    actionClass: 'high',
    subject: { clusterId, tier: 'prod' },
    content: { clusterId, memoryLimit: input.memoryLimit },
    expectedState: { memoryLimit: cluster.memoryLimit, clusterState: cluster.state },
    analysis: {
      before: cluster.memoryLimit,
      after: input.memoryLimit,
      effect:
        input.memoryLimit === 'none'
          ? 'data reads of its targets carry a warning and agents read no rows'
          : 'an exhausting read ends one backend with an error; agents may read rows where the data.read rule allows it',
      authority: 'registry.manage at the production registry tier',
    },
  })
}

// ----- adoption of an external cluster by the node agent (OD-54 option (a)) -----

/** Four missed heartbeats read offline (the nodes package's `OFFLINE_AFTER_MS`). */
export const ADOPTION_OFFLINE_AFTER_MS = 4 * NODE_PROTOCOL_LIMITS.heartbeatIntervalSeconds * 1000

/** The node an adoption binds: its server, and the local instance that reports the cluster. */
export interface AdoptionNode {
  readonly nodeId: string
  readonly serverId: string
  readonly localName: string
  readonly lastHelloAt: string | null
}

/** The local names of a node's last report (hello) that name this system identifier. */
function reportedAs(report: unknown, systemIdentifier: string): (string | null)[] {
  if (!Array.isArray(report)) return []
  return report.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return []
    const e = entry as Record<string, unknown>
    if (e['systemIdentifier'] !== systemIdentifier) return []
    return [typeof e['localName'] === 'string' ? e['localName'] : null]
  })
}

/**
 * The enrolled, live node that may adopt a cluster (registry.md §4.5): the
 * named node, else the live node of the cluster's server, else (a cluster
 * without a server) the one live node registry-wide that reports the
 * cluster. It must be active or degraded with a heartbeat within four
 * intervals (`node_not_served`), on the cluster's server when the cluster has
 * one (`cluster_unmapped`), and its last report must name the cluster's
 * pinned system identifier exactly once (`cluster_unmapped` for none,
 * `cluster_ambiguous` for more: a standby or a copied data directory on the
 * same host, or two hosts claiming one cluster). `lock` takes the node row
 * FOR SHARE (the kind, under its transaction). The planner, the kind's
 * bindings and its apply all read through this.
 */
export async function adoptionNode(
  q: Queryable,
  cluster: Pick<ClusterRecord, 'serverId' | 'systemIdentifier'>,
  nodeId: string | null,
  nowMs: number,
  options: { readonly lock?: boolean } = {},
): Promise<AdoptionNode> {
  const systemIdentifier = cluster.systemIdentifier
  if (systemIdentifier === null) throw conflict('cluster_not_confirmed')
  const columns = 'node_id, server_id, state, clusters, last_heartbeat_at, last_hello_at'
  const lock = options.lock === true ? ' FOR SHARE' : ''
  const { rows } =
    nodeId !== null
      ? await q.query(
          'registry.adoption.node',
          `SELECT ${columns} FROM nodes.nodes WHERE node_id = $1${lock}`,
          [nodeId],
        )
      : cluster.serverId !== null
        ? await q.query(
            'registry.adoption.server_node',
            `SELECT ${columns} FROM nodes.nodes
              WHERE server_id = $1 AND state IN ('pending_binding', 'active', 'degraded')${lock}`,
            [cluster.serverId],
          )
        : await q.query(
            'registry.adoption.reporting_nodes',
            `SELECT ${columns} FROM nodes.nodes n
              WHERE n.state IN ('active', 'degraded')
                AND EXISTS (SELECT FROM jsonb_array_elements(n.clusters) r
                             WHERE jsonb_typeof(r) = 'object' AND r ->> 'systemIdentifier' = $1)
              ORDER BY n.node_id${lock}`,
            [systemIdentifier],
          )
  const row = rows[0]
  if (row === undefined) throw conflict('cluster_unmapped')
  if (rows.length > 1) throw conflict('cluster_ambiguous')
  const state = row.text('state')
  const heartbeat = row.dateOrNull('last_heartbeat_at')
  if (
    (state !== 'active' && state !== 'degraded') ||
    heartbeat === null ||
    nowMs - heartbeat.getTime() > ADOPTION_OFFLINE_AFTER_MS
  ) {
    throw conflict('node_not_served')
  }
  const serverId = row.text('server_id')
  if (cluster.serverId !== null && serverId !== cluster.serverId) {
    throw conflict('cluster_unmapped')
  }
  const reported = reportedAs(row.json('clusters'), systemIdentifier)
  if (reported.length > 1) throw conflict('cluster_ambiguous')
  const localName = reported[0]
  if (localName === undefined || localName === null) throw conflict('cluster_unmapped')
  return {
    nodeId: row.text('node_id'),
    serverId,
    localName,
    lastHelloAt: row.dateOrNull('last_hello_at')?.toISOString() ?? null,
  }
}

/**
 * The registry tier of a cluster (OD-22, registry.md §4.1), the subject tier
 * of every plan on a cluster whose authority is the cluster's registry tier,
 * and of the adoption's approval rule (`registry.cluster-adopt-agent-approval`):
 * `nonprod` only when declared `nonprod` and hosting no production target;
 * `prod` when declared `prod` or hosting one; none (unknown, which requires
 * what production requires) while undeclared otherwise. The plan shows it
 * (UXT-2 round 2 F-N4: a cluster declared non-production is not shown as
 * production of an unknown tier); authority is resolved from the registry
 * facts, never from this.
 */
export function clusterRegistryTier(cluster: ClusterRecord): 'prod' | 'nonprod' | undefined {
  if (cluster.derivedTier === 'prod' || cluster.declaredTier === 'prod') return 'prod'
  return cluster.declaredTier === 'nonprod' ? 'nonprod' : undefined
}

/**
 * `registry.cluster.adopt_agent.plan` (OD-54 option (a), the owner's Wave 9
 * Part B order of 2026-10-26): the one path from `external` to `agent`. Only
 * an active external cluster (`cluster_not_external`, `cluster_not_confirmed`,
 * `cluster_retired`) with an enrolled, live node that reports its pinned
 * system identifier exactly once (`adoptionNode`). The plan binds the
 * cluster's mode, state, pinned identifier and server, the node, its server
 * and the reporting local instance; the kind checks them again at acceptance,
 * at the start and under the row locks (`PLAN_STALE`), and the Control Store
 * guard admits nothing else. Targets, placements, generations and identity
 * markers are not part of the change.
 */
export async function planClusterAdoptAgent(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: ClusterAgentAdoptionRequest,
): Promise<PlanRecord> {
  if (input.acknowledgeOneWay !== true) {
    throw invalid(
      'acknowledgeOneWay',
      'required',
      'The adoption is one way and must be acknowledged.',
    )
  }
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if (cluster.state === 'retired') {
    throw conflict('cluster_retired')
  }
  if (cluster.managementMode !== 'external') {
    throw conflict('cluster_not_external')
  }
  if (cluster.state !== 'active' || cluster.systemIdentifier === null) {
    throw conflict('cluster_not_confirmed')
  }
  const node = await adoptionNode(tx, cluster, input.nodeId ?? null, now(context))
  const tier = clusterRegistryTier(cluster)
  return store(tx, context, actor, {
    kind: 'registry.cluster.adopt_agent',
    actionClass: 'high',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: {
      clusterId,
      nodeId: node.nodeId,
      serverId: node.serverId,
      clusterServerId: cluster.serverId,
      systemIdentifier: cluster.systemIdentifier,
      localName: node.localName,
    },
    expectedState: {
      managementMode: 'external',
      clusterState: 'active',
      systemIdentifier: cluster.systemIdentifier,
      clusterServerId: cluster.serverId,
      nodeId: node.nodeId,
      nodeServerId: node.serverId,
      localName: node.localName,
    },
    analysis: {
      before: { managementMode: 'external', serverId: cluster.serverId },
      after: { managementMode: 'agent', serverId: node.serverId },
      serverAssigned: cluster.serverId === null,
      node: { nodeId: node.nodeId, localName: node.localName, reportedAt: node.lastHelloAt },
      systemIdentifier: cluster.systemIdentifier,
      declaredTier: cluster.declaredTier,
      derivedTier: cluster.derivedTier,
      oneWay: true,
      targets: 'unchanged: placement, generation and identity marker stay',
      authority: 'registry.manage at the production registry tier',
    },
  })
}

export async function planEndpointAdd(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: EndpointRequest,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if (cluster.state === 'retired') {
    throw conflict('cluster_retired')
  }
  const endpoint = await endpointContent(tx, context, input, '')
  const probe = await probeEndpoint(context, cluster, endpoint)
  const tier = clusterRegistryTier(cluster)
  return store(tx, context, actor, {
    kind: 'registry.endpoint.add',
    actionClass: cluster.derivedTier === 'nonprod' ? 'standard' : 'high',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { clusterId, endpoint },
    expectedState: {
      clusterState: cluster.state,
      address: `${input.host.toLowerCase()}:${input.port}`,
    },
    analysis: {
      derivedTier: cluster.derivedTier,
      kind: endpoint.kind,
      label: endpoint.label,
      ...probe,
    },
  })
}

/**
 * VC-074: the address is probed with the cluster's observer credential before it is written. An
 * address of another instance would suspend the targets whose database exists there and make
 * the others unhealthy within seconds, so it is refused, naming both identifiers. A pending
 * cluster has no identity to compare with, and an address that cannot be reached is shown in
 * the plan as such (an endpoint may be added for a host that is down for maintenance).
 */
async function probeEndpoint(
  context: RegistryPlanContext,
  cluster: ClusterRecord,
  endpoint: EndpointContent,
): Promise<{ probe: 'matches' | 'unreachable' | 'not_pinned'; observed?: string }> {
  if (cluster.systemIdentifier === null) return { probe: 'not_pinned' }
  let observed: string
  try {
    observed = await context.connector.probeAddress(
      cluster.clusterId,
      endpoint,
      `endpoint-add/${cluster.clusterId}`,
    )
  } catch (error) {
    if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') {
      return { probe: 'unreachable' }
    }
    throw error
  }
  if (observed !== cluster.systemIdentifier) {
    throw new RegistryError('CLUSTER_IDENTITY_MISMATCH', {
      pinned: cluster.systemIdentifier,
      observed,
    })
  }
  return { probe: 'matches', observed }
}

export async function planEndpointRetire(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  endpointId: string,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  const endpoint = await getEndpoint(tx, endpointId)
  if (cluster === undefined || endpoint === undefined || endpoint.clusterId !== clusterId) {
    throw new RegistryError('NOT_FOUND')
  }
  if (endpoint.state !== 'active') {
    throw conflict('endpoint_retired')
  }
  const active = await listEndpoints(tx, clusterId, 'active')
  const direct = active.filter((e) => e.kind !== 'pooler')
  // The paths sessions use: the direct ones, or a pooler-only cluster's session poolers.
  const paths = sessionEndpoints(active, cluster, 'observer')
  if (
    paths.length === 1 &&
    paths[0]?.endpointId === endpoint.endpointId &&
    cluster.derivedTier !== null
  ) {
    // The last path of a cluster that hosts live targets: add another one first.
    throw conflict('no_active_endpoint')
  }
  const tier = clusterRegistryTier(cluster)
  return store(tx, context, actor, {
    kind: 'registry.endpoint.retire',
    actionClass: cluster.derivedTier === 'nonprod' ? 'standard' : 'high',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { clusterId, endpointId },
    expectedState: { endpointState: 'active' },
    analysis: { kind: endpoint.kind, label: endpoint.label, remainingDirect: direct.length - 1 },
  })
}

// ----- databases -----

/**
 * `registry.database.retire.plan` (Wave 9 order A7): a registered database
 * that is no current placement (its target decommissioned, or never placed)
 * leaves the registry for good; its name on the cluster can be registered
 * again (for example after the database was re-created). Nothing changes on
 * the cluster.
 */
export async function planDatabaseRetire(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  databaseId: string,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  const database = await getDatabase(tx, databaseId)
  if (cluster === undefined || database === undefined || database.clusterId !== clusterId) {
    throw new RegistryError('NOT_FOUND')
  }
  if (database.state !== 'registered') throw conflict('database_retired')
  // Decommission the target first: a current placement keeps its database (EXG09).
  if (database.placedTargetId !== null) throw conflict('database_in_use')
  const tier = clusterRegistryTier(cluster)
  return store(tx, context, actor, {
    kind: 'registry.database.retire',
    actionClass: cluster.derivedTier === 'nonprod' ? 'standard' : 'high',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { clusterId, databaseId },
    expectedState: { databaseState: 'registered', placed: false },
    analysis: {
      name: database.name,
      observedOid: database.observedOid,
      effect: 'The registry record ends; the database on the cluster is not touched.',
    },
  })
}

/**
 * `registry.cluster.retire.plan` (registry.md §4.4): a cluster record leaves the registry for
 * good, bottom-up: only when it has no registered database (decommission the targets, then retire
 * the databases), no credential submission being verified and no open node job or operation. Its
 * active endpoints and credentials only say how to reach it: they are retired with it, in the same
 * operation, and listed in the plan; their secrets stay in the secrets store. Nothing changes on
 * the PostgreSQL cluster.
 */
export async function planClusterRetire(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  reason: string | undefined,
  backups: BackupBindingsPort,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) throw new RegistryError('NOT_FOUND')
  if (cluster.state === 'retired') throw conflict('cluster_retired')
  const retirement = await clusterRetirement(tx, clusterId, { backups })
  if (retirement === undefined) throw new RegistryError('NOT_FOUND')
  if (!retirementClear(retirement)) throw conflict('cluster_in_use')
  const tier = clusterRegistryTier(cluster)
  const retiredWith = retirement.retiredWith.flatMap((group) =>
    group.items.map((item) => ({ kind: group.kind, id: item.id })),
  )
  return store(tx, context, actor, {
    kind: 'registry.cluster.retire',
    actionClass: 'high',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { clusterId, reason: reason ?? null },
    expectedState: {
      clusterState: cluster.state,
      blockers: 0,
      retiredWith: retiredWithBinding(retirement),
    },
    analysis: {
      displayName: cluster.displayName,
      retiredWith,
      retiredWithTotal: retirement.retiredWith.reduce((sum, g) => sum + g.total, 0),
      retiredChildren: retirement.retiredChildren,
      backups: retirement.backups,
      effect:
        'The cluster record and its active endpoint and credential records are retired (final) and stay as history; nothing changes on the PostgreSQL cluster, and no secret is erased.',
    },
  })
}

export async function planDatabaseRegister(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: DatabaseRegisterRequest,
): Promise<PlanRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) {
    throw new RegistryError('NOT_FOUND')
  }
  if (cluster.state !== 'active') {
    throw conflict(cluster.state === 'retired' ? 'cluster_retired' : 'cluster_not_confirmed')
  }
  if ((await registeredDatabaseNamed(tx, clusterId, input.name)) !== undefined) {
    throw conflict('database_taken')
  }
  const observed = await inspectDatabase(context.connector, clusterId, input.name, 'observer')
  const databaseId = newId('dbs', now(context))
  const tier = clusterRegistryTier(cluster)
  return store(tx, context, actor, {
    kind: 'registry.database.register',
    actionClass: 'standard',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: {
      databaseId,
      clusterId,
      name: input.name,
      oid: observed.oid,
      owner: observed.owner,
      encoding: observed.encoding,
      collation: observed.collation,
    },
    expectedState: { clusterState: 'active', systemIdentifier: cluster.systemIdentifier ?? '' },
    analysis: { owner: observed.owner, encoding: observed.encoding, collation: observed.collation },
  })
}

// ----- targets -----

/** A live inspection of the database a target will be stamped on (observer, read-only). */
async function inspectForRegistration(
  context: RegistryPlanContext,
  clusterId: string,
  database: string,
  targetId: string,
  mode: 'managed' | 'observed' = 'managed',
): Promise<{ markerBefore: 'absent' | 'same_target'; oid: string }> {
  const opened = await context.connector.open({
    clusterId,
    database,
    role: 'observer',
    purpose: `register/${targetId}`,
  })
  try {
    const signs = await controlStoreSigns(opened.session)
    if (signs.length > 0) {
      throw registrationRefused('control_store')
    }
    if (opened.session.facts.systemIdentifier === (await context.controlStoreSystemIdentifier())) {
      throw registrationRefused('cluster_hosts_control_store')
    }
    const oidRows = await opened.session.query(
      // A constant engine statement: the database's own oid.
      sql`SELECT d.oid::text AS oid FROM pg_catalog.pg_database d
        WHERE d.datname = pg_catalog.current_database()`,
    )
    const oid = oidRows[0]?.text('oid') ?? ''
    const marker = await readMarker(opened.session)
    if (marker.status === 'unreadable') {
      throw registrationRefused('marker_unreadable')
    }
    if (marker.status === 'present') {
      if (marker.marker.installationId !== context.installationId) {
        throw registrationRefused('foreign_installation')
      }
      // An observed target is never stamped: a marker there is another target's.
      if (marker.marker.targetId !== targetId || mode === 'observed') {
        throw registrationRefused('other_target')
      }
      if (marker.marker.generation !== 1) {
        throw registrationRefused('generation_mismatch')
      }
      return { markerBefore: 'same_target', oid }
    }
    if (mode === 'observed') {
      // Nothing is written to an observed target, so an exponetdb schema there is never adopted.
      return { markerBefore: 'absent', oid }
    }
    const schema = await opened.session.query(
      sql`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
        WHERE nspname = 'exponetdb') AS present`,
    )
    if (schema[0]?.bool('present') === true) {
      throw registrationRefused('schema_exists_without_marker')
    }
    // UXT-2 round 2 F-N1: without the per-database grant the stamp cannot create the ledger.
    if (!(await ledgerOwnerCanCreate(opened.session))) {
      throw registrationRefused('ledger_owner_cannot_create')
    }
    if (await eventTriggerFunctionsForeign(opened.session)) {
      throw registrationRefused('event_trigger_function_owner')
    }
    return { markerBefore: 'absent', oid }
  } finally {
    await opened.session.close()
  }
}

export async function planTargetRegister(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  input: TargetRegisterRequest,
): Promise<PlanRecord> {
  const project = await getProject(tx, input.projectId)
  const env = await getEnvironment(tx, input.environmentId)
  const database = await getDatabase(tx, input.databaseId)
  if (
    project === undefined ||
    env === undefined ||
    database === undefined ||
    env.productId !== project.productId
  ) {
    throw new RegistryError('NOT_FOUND')
  }
  const path = `${project.productSlug}/${project.slug}/${env.slug}`
  const mode = input.mode ?? 'managed'
  // A registration that stopped before activation is planned again for the
  // same target and placement; anything else live at this path is refused.
  const existing = await liveTargetOf(tx, project.projectId, env.environmentId)
  let resumed: TargetRecord | undefined
  if (existing !== undefined) {
    // ADR-0039 §1: an observed target never becomes managed (Wave 11 registers a new one).
    if (existing.mode === 'observed' && mode === 'managed') {
      throw new RegistryError('TARGET_OBSERVED_ONLY')
    }
    if (
      existing.state !== 'registered' ||
      existing.mode !== mode ||
      existing.placement?.databaseId !== database.databaseId ||
      (mode === 'observed' && (await hasRegistrationSnapshot(tx, existing.targetId)))
    ) {
      // An observed target whose registration completed (its drift reference is taken) stays
      // registered for its whole life; registering it again would replace that reference.
      throw conflict('path_taken')
    }
    resumed = existing
  } else if (await pathHeld(tx, path)) {
    // A decommissioned target keeps its path; a new target never takes it again.
    throw conflict('path_taken')
  }
  if (database.state !== 'registered') {
    throw conflict('database_not_found')
  }
  if (database.placedTargetId !== null && database.placedTargetId !== resumed?.targetId) {
    throw conflict('database_taken')
  }
  const cluster = await getCluster(tx, database.clusterId)
  if (cluster === undefined || cluster.state !== 'active' || cluster.systemIdentifier === null) {
    throw conflict('cluster_not_confirmed')
  }
  const observer = await activeCredential(tx, cluster.clusterId, 'observer')
  // An observed target needs the observer only (ADR-0039 §1): no migrator, no ledger owner.
  const migrator =
    mode === 'managed' ? await activeCredential(tx, cluster.clusterId, 'migrator') : undefined
  if (observer === undefined || (mode === 'managed' && migrator === undefined)) {
    throw conflict('credential_missing')
  }
  if (mode === 'observed' && database.observedOid === null) {
    // Its identity is the database oid (ADR-0039 §2): without one nothing proves which it is.
    throw registrationRefused('database_mismatch')
  }
  const targetId = resumed?.targetId ?? newId('tgt', now(context))
  const placementId = resumed?.placement?.placementId ?? newId('plc', now(context))
  let inspected: Awaited<ReturnType<typeof inspectForRegistration>>
  try {
    inspected = await inspectForRegistration(
      context,
      cluster.clusterId,
      database.name,
      targetId,
      mode,
    )
  } catch (error) {
    if (error instanceof TargetError && error.code === 'TARGET_IDENTITY_MISMATCH') {
      throw registrationRefused('database_mismatch')
    }
    throw error
  }
  if (database.observedOid !== null && inspected.oid !== database.observedOid) {
    // Same name, another database (dropped and created again): register it anew.
    throw registrationRefused('database_mismatch')
  }
  return store(tx, context, actor, {
    kind: 'target.register',
    actionClass: 'standard',
    subject: {
      targetId,
      targetPath: path,
      tier: env.tier,
      generation: 1,
      clusterId: cluster.clusterId,
      productId: project.productId,
      projectId: project.projectId,
      environmentId: env.environmentId,
    },
    content: {
      targetId,
      path,
      tier: env.tier,
      generation: 1,
      installationId: context.installationId,
      productId: project.productId,
      projectId: project.projectId,
      environmentId: env.environmentId,
      databaseId: database.databaseId,
      databaseName: database.name,
      databaseOid: database.observedOid,
      clusterId: cluster.clusterId,
      systemIdentifier: cluster.systemIdentifier,
      placementId,
      resumesTarget: resumed !== undefined,
      mode,
    },
    expectedState: {
      targetState: resumed?.state ?? null,
      databasePlacedTarget: database.placedTargetId,
      environmentRevision: env.revision,
      environmentTier: env.tier,
      clusterState: cluster.state,
      systemIdentifier: cluster.systemIdentifier,
      credentials:
        migrator === undefined
          ? { observer: observer.secretVersion }
          : { observer: observer.secretVersion, migrator: migrator.secretVersion },
      markerBefore: inspected.markerBefore,
    },
    analysis: {
      production: env.tier === 'prod',
      tier: env.tier,
      mode,
      cluster: cluster.displayName,
      database: database.name,
      systemIdentifier: cluster.systemIdentifier,
      markerBefore: inspected.markerBefore,
      ...(mode === 'observed'
        ? {
            writes: [],
            noWrites:
              'no writes to the database: no identity marker, no exponetdb schema, no ledger; the target stays registered, read as the observer only (ADR-0039)',
          }
        : {
            writes: [
              'schema exponetdb (owner exponetdb_ledger_owner)',
              'exponetdb.target_identity: one row (installation, target, path, tier, generation 1, system_identifier)',
              'exponetdb.ledger_meta: one row; schema_migrations, migration_verifications, migration_events: empty',
            ],
          }),
    },
  })
}

/** Whether a target's registration snapshot (its drift reference) was stored. */
async function hasRegistrationSnapshot(q: Queryable, targetId: string): Promise<boolean> {
  const { rows } = await q.query(
    'registry.target.registration_snapshot',
    `SELECT 1 FROM observation.schema_snapshots WHERE target_id = $1 AND purpose = 'registration' LIMIT 1`,
    [targetId],
  )
  return rows.length > 0
}

const TRANSITIONS = {
  'target.suspend': { from: ['active'], actionClass: 'standard' },
  'target.resume': { from: ['suspended'], actionClass: 'standard' },
  'target.decommission': { from: ['registered', 'active', 'suspended'], actionClass: 'critical' },
} as const

/**
 * The worker's own suspension of a target whose database no longer carries
 * its identity (health.md §3 `identity_mismatch`, order §130): planned and
 * accepted by the system actor and executed like any other suspension, so
 * writes stop through the same guarded path. The system only ever
 * suspends: resuming, re-stamping and decommissioning stay human decisions.
 */
export async function planSystemSuspension(
  tx: Tx,
  context: Pick<RegistryPlanContext, 'policy'>,
  targetId: string,
  /** The state reason (`^[a-z][a-z0-9_]{0,63}$`), e.g. `identity_mismatch`. */
  reason: string,
  /** What was observed (field names and flags, never database text). */
  observed: JsonObject = {},
): Promise<PlanRecord> {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(reason)) {
    throw invalid('/reason', 'invalid', 'A suspension reason is a lowercase code.')
  }
  const target = await findTarget(tx, targetId)
  if (target === undefined) {
    throw new RegistryError('TARGET_NOT_FOUND')
  }
  if (target.state !== 'active') {
    throw conflict('target_state')
  }
  return store(tx, context, 'system', {
    kind: 'target.suspend',
    actionClass: TRANSITIONS['target.suspend'].actionClass,
    subject: {
      targetId: target.targetId,
      targetPath: target.path,
      tier: target.tier,
      generation: target.generation,
      ...(target.placement === null ? {} : { clusterId: target.placement.clusterId }),
      productId: target.productId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    },
    content: {
      targetId: target.targetId,
      reason,
      placementId: target.placement?.placementId ?? null,
    },
    expectedState: { state: target.state, generation: target.generation },
    analysis: {
      from: target.state,
      production: target.tier === 'prod',
      effect: 'writes stop; observation continues',
      initiatedBy: 'system',
      observed,
    },
  })
}

export async function planTargetStateChange(
  tx: Tx,
  context: RegistryPlanContext,
  actor: RegistryActor,
  kind: keyof typeof TRANSITIONS,
  targetRef: string,
  input: TargetStateChangeRequest,
): Promise<PlanRecord> {
  const target = await findTarget(tx, targetRef)
  if (target === undefined) {
    throw new RegistryError('TARGET_NOT_FOUND')
  }
  const rule = TRANSITIONS[kind]
  if (!(rule.from as readonly string[]).includes(target.state)) {
    throw conflict('target_state')
  }
  return store(tx, context, actor, {
    kind,
    actionClass: rule.actionClass,
    subject: {
      targetId: target.targetId,
      targetPath: target.path,
      tier: target.tier,
      generation: target.generation,
      ...(target.placement === null ? {} : { clusterId: target.placement.clusterId }),
      productId: target.productId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    },
    content: {
      targetId: target.targetId,
      reason: input.reason,
      placementId: target.placement?.placementId ?? null,
    },
    expectedState: { state: target.state, generation: target.generation },
    analysis: {
      from: target.state,
      production: target.tier === 'prod',
      effect:
        kind === 'target.suspend'
          ? 'writes stop; observation continues'
          : kind === 'target.resume'
            ? 'writes allowed again after the identity marker is checked'
            : 'the target becomes history; its path is never reused; the database is not changed',
    },
  })
}
