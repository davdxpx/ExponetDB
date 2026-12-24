import type {
  BackupPolicyBody,
  BackupRepositoryAdoptRequest,
  BackupRepositoryCheckRequest,
  DrillPlanRequest,
  NodeCapabilityKey,
  RestorePlanRequest,
} from '@exponetdb/contracts'
import { reservedStorageHostMessage, reservedStorageHostSuffix } from '@exponetdb/contracts'
import type { Tx } from '@exponetdb/control-store'
import { type JsonObject, newId } from '@exponetdb/kernel'
import {
  mapCluster,
  mapDrillNode,
  NodeError,
  reportedLocalName,
  requireCapabilities,
  servedNode,
} from '@exponetdb/nodes'
import type { PlanRecord } from '@exponetdb/operations'
import {
  getCluster,
  type RegistryActor,
  type RegistryPlanContext,
  storeRegistryPlan,
} from '@exponetdb/registry'
import {
  type ExecutionSettings,
  requireBackupExecution,
  requireRestoreExecution,
} from './activation.ts'
import type { ExpectedDatabase } from './census.ts'
import { CronInvalid, parseCron } from './cron.ts'
import { drillClusterName, mapDrill } from './drill-node.ts'
import { BackupError, conflict } from './errors.ts'
import type { Slot } from './quiet.ts'
import {
  activePolicy,
  getRepository,
  listCoverage,
  listRepositories,
  type RepositoryRecord,
} from './records.ts'
import { RUN_OPEN } from './released.ts'
import { previewRestore, refusedSelection } from './restore-preview.ts'
import { selectable } from './selectable.ts'
import { type SourceRequest, selectSource } from './selection.ts'

/**
 * Backup and restore plans (ADR-0036 §3, ADR-0037, ADR-0038 §1). A planner
 * reads the Control Store in the caller's transaction, refuses what cannot
 * be applied, and stores an immutable plan whose `content` is exactly what
 * the worker will do and whose `expectedState` the kind checks again at
 * acceptance and under the locks (`PLAN_STALE`). Nothing changes on a host
 * or in a bucket when a plan is made.
 */
export interface BackupPlanContext {
  readonly policy: RegistryPlanContext['policy']
  readonly execution: ExecutionSettings
  /** The random source of `pitr_random` drills (tests inject one). */
  readonly random?: () => number
}

const nowOf = (c: Pick<BackupPlanContext, 'policy'>) => c.policy.clock.nowMs()

/**
 * The tier a backup plan records and the activation gate reads (review finding F-2): production
 * when the cluster's targets or its declaration say so, nonprod when they say nonprod, unknown
 * (treated as production) otherwise.
 */
function clusterTier(cluster: {
  readonly derivedTier: 'prod' | 'nonprod' | null
  readonly declaredTier: 'prod' | 'nonprod' | null
}): 'prod' | 'nonprod' | undefined {
  if (cluster.derivedTier === 'prod' || cluster.declaredTier === 'prod') return 'prod'
  return cluster.derivedTier ?? cluster.declaredTier ?? undefined
}

/** A pgBackRest backup label as the node takes it (`NodeCapBackupVerifyArgs`, `NodeRestoreTarget`). */
export const PGBACKREST_LABEL = /^[0-9]{8}-[0-9]{6}F(_[0-9]{8}-[0-9]{6}[DI])?$/
/** A restic snapshot id as the node takes it. */
const RESTIC_SNAPSHOT = /^[0-9a-f]{8,64}$/

/**
 * A restic snapshot needs the second major: the first one reads a tenth of the repository,
 * whatever its snapshot, and a pass of it would say more than it read.
 */
export const SNAPSHOT_VERIFY_CAPABILITIES: readonly NodeCapabilityKey[] = [
  'backup.verify@2',
  'run.status@1',
]

/** The capabilities each plan needs the node to accept (checked at plan and at acceptance). */
export const RUN_CAPABILITIES: Readonly<Record<string, readonly NodeCapabilityKey[]>> = {
  'backup.catalog.refresh': ['backup.list@1'],
  'backup.run': ['backup.run@1', 'run.status@1', 'backup.list@1'],
  'backup.verify': ['backup.verify@1', 'run.status@1'],
  // A drill counts what it restored, or it proves nothing (restore.md §6).
  'restore.drill': ['restore.prepare@1', 'restore.execute@2', 'run.status@2', 'restore.discard@1'],
  'restore.execute': ['restore.prepare@1', 'restore.execute@1', 'run.status@1'],
  'restore.discard': ['restore.discard@1'],
}

async function liveCluster(tx: Tx, clusterId: string) {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) throw new BackupError('NOT_FOUND')
  if (cluster.state === 'retired') throw conflict('cluster_retired')
  if (cluster.state !== 'active' || cluster.systemIdentifier === null)
    throw conflict('cluster_not_confirmed')
  return cluster
}

/** The node that serves an agent-managed cluster, with its mapping; refusals in the catalog's codes. */
export async function nodeFor(
  tx: Tx,
  clusterId: string,
  nowMs: number,
  capabilities: readonly NodeCapabilityKey[],
  nodeId?: string,
) {
  return refusals(async () => {
    const { mapping, node } = await mapCluster(
      tx,
      clusterId,
      nowMs,
      nodeId === undefined ? {} : { nodeId },
    )
    requireCapabilities(node, capabilities)
    return { mapping, node }
  })
}

/** {@link nodeFor} for a drill, which may run on another machine (ADR-0044). */
export async function drillNodeFor(
  tx: Tx,
  clusterId: string,
  nowMs: number,
  capabilities: readonly NodeCapabilityKey[],
  nodeId?: string,
) {
  return refusals(async () => {
    const { mapping, node } = await mapDrill(tx, clusterId, nowMs, nodeId)
    requireCapabilities(node, capabilities)
    return { mapping, node }
  })
}

async function refusals<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof NodeError) {
      throw new BackupError(error.code, error.details)
    }
    throw error
  }
}

function repositoryRef(r: RepositoryRecord): JsonObject {
  return {
    repositoryId: r.repositoryId,
    engine: r.engine,
    stanza: r.stanza,
    repoIndex: r.repoIndex,
  }
}

// ----- repositories -----

export async function planRepositoryAdopt(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: BackupRepositoryAdoptRequest,
): Promise<PlanRecord> {
  const cluster = await liveCluster(tx, clusterId)
  const host = input.location.endpointHost
  // The contract refuses these too; the planner keeps the check for every other caller, and names
  // the field and the reason (UXT-2 round 2 F-N3).
  const reserved = host === null ? undefined : reservedStorageHostSuffix(host)
  if (reserved !== undefined) {
    throw new BackupError('VALIDATION_FAILED', {
      errors: [
        {
          path: '/location/endpointHost',
          code: 'reserved_host',
          message: reservedStorageHostMessage(reserved),
        },
      ],
    })
  }
  const { rows } = await tx.query(
    'backups.plans.location_taken',
    `SELECT 1 FROM backups.repositories
      WHERE cluster_id = $1 AND engine = $2 AND coalesce(stanza, '') = coalesce($3, '')
        AND coalesce(repo_index, 0) = coalesce($4, 0) AND coalesce(endpoint_host, '') = coalesce($5, '')
        AND coalesce(bucket, '') = coalesce($6, '') AND prefix = $7 AND state <> 'retired'`,
    [
      clusterId,
      input.engine,
      input.location.stanza,
      input.location.repoIndex,
      input.location.endpointHost,
      input.location.bucket,
      input.location.prefix,
    ],
  )
  if (rows.length > 0) throw conflict('repository_location_taken')
  const repositoryId = newId('bkr', nowOf(context))
  const tier = clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.repository.adopt',
    actionClass: 'standard',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: {
      repositoryId,
      clusterId,
      layer: input.layer,
      engine: input.engine,
      provider: input.provider,
      endpointHost: input.location.endpointHost,
      region: input.location.region,
      bucket: input.location.bucket,
      prefix: input.location.prefix,
      stanza: input.location.stanza,
      repoIndex: input.location.repoIndex,
      priority: input.priority,
      purpose: input.purpose,
      lockMode: input.declaredLockMode,
      cipher: input.cipher,
      pinnedEngineVersion: input.pinnedEngineVersion,
    },
    expectedState: { clusterState: 'active', systemIdentifier: cluster.systemIdentifier ?? '' },
    analysis: {
      managementMode: cluster.managementMode,
      effect:
        'ExponetDB records the repository and starts read-only observation of its catalog; nothing changes on the host or in the bucket (no archive_command, restore_command, timer, repository chain or key).',
      observation:
        cluster.managementMode === 'agent'
          ? 'The node reads the catalog with backup.list@1 from the host configuration.'
          : 'The cluster has no node agent: the repository stays observing, and its protection unknown, until the cluster gains one (registry.cluster.adopt_agent).',
      lock: 'The declared lock is not a proof: the lock capability stays unknown until a deletion and overwrite experiment with the writer credential is recorded.',
    },
  })
}

export async function planRepositoryOwnership(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  repositoryId: string,
  to: 'adopted_runs' | 'owned',
): Promise<PlanRecord> {
  const r = await getRepository(tx, repositoryId)
  if (r === undefined) throw new BackupError('NOT_FOUND')
  if (r.state === 'retired') throw conflict('repository_retired')
  if (to === 'owned') {
    // Owning a repository writes its configuration and schedules on the host,
    // which needs a capability that does not exist yet (ADR-0036 §3).
    throw new BackupError('CAPABILITY_UNAVAILABLE')
  }
  if (r.ownership !== 'adopted_observed') throw conflict('repository_not_adopted_observed')
  const cluster = await liveCluster(tx, r.clusterId)
  const tier = clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.repository.ownership',
    actionClass: 'high',
    subject: { clusterId: r.clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { repositoryId, clusterId: r.clusterId, from: r.ownership, to },
    expectedState: { revision: r.revision, ownership: r.ownership },
    analysis: {
      effect:
        'ExponetDB may start incremental backups (without automatic expiry) and verifications in this repository with the host configuration; it changes no configuration, schedule, key or retention. The node refuses runs unless the host operator also allows them (/etc/exponetdb-node/repositories/<id>/mode).',
    },
  })
}

export async function planRepositoryRetire(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  repositoryId: string,
  reason: string | undefined,
): Promise<PlanRecord> {
  const r = await getRepository(tx, repositoryId)
  if (r === undefined) throw new BackupError('NOT_FOUND')
  if (r.state === 'retired') throw conflict('repository_retired')
  const { rows } = await tx.query(
    'backups.plans.repository_in_use',
    `SELECT (SELECT count(*) FROM backups.runs r WHERE r.repository_id = $1 AND ${RUN_OPEN})::int AS runs,
            (SELECT count(*) FROM backups.restores WHERE repository_id = $1 AND state NOT IN ('discarded', 'promoted'))::int AS restores,
            (SELECT count(*) FROM backups.catalog WHERE repository_id = $1 AND divergence = 'none')::int AS backups`,
    [repositoryId],
  )
  const row = rows[0]
  if ((row?.int('runs') ?? 1) > 0 || (row?.int('restores') ?? 1) > 0)
    throw conflict('repository_in_use')
  const cluster = await getCluster(tx, r.clusterId)
  const tier = cluster === undefined ? undefined : clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.repository.retire',
    actionClass: 'high',
    subject: { clusterId: r.clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { repositoryId, clusterId: r.clusterId, reason: reason ?? null },
    expectedState: { revision: r.revision, openRuns: 0, openRestores: 0 },
    analysis: {
      backupsListed: row?.int('backups') ?? 0,
      effect:
        'The repository record leaves ExponetDB (final) with its catalog, runs, restores and drills as history. Nothing in the bucket or on the host is deleted, and ExponetDB no longer counts this repository as protection.',
    },
  })
}

/**
 * `backup.repository.attest_offline_key` (ADR-0036 §4): a person states that an offline copy of
 * the repository's key exists. An attestation, not a proof: no key is read, nothing in the
 * bucket or on the host changes. Refused for a retired repository and for one whose effective
 * cipher (what the engine reported, else what was declared, as the protection state reads it)
 * is `none`. A new statement replaces the time of an earlier one; the audit keeps both.
 */
export async function planOfflineKeyAttestation(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  repositoryId: string,
  statement: string,
): Promise<PlanRecord> {
  const r = await getRepository(tx, repositoryId)
  if (r === undefined) throw new BackupError('NOT_FOUND')
  if (r.state === 'retired') throw conflict('repository_retired')
  const cipher = r.observedCipher ?? r.cipher
  if (cipher === 'none') throw conflict('repository_unencrypted')
  const cluster = await getCluster(tx, r.clusterId)
  const tier = cluster === undefined ? undefined : clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.repository.attest_offline_key',
    actionClass: 'high',
    subject: { clusterId: r.clusterId, ...(tier === undefined ? {} : { tier }) },
    content: { repositoryId, clusterId: r.clusterId, statement, attestedBy: actor.identityId },
    expectedState: { revision: r.revision },
    analysis: {
      cipher,
      previousAttestationAt: r.offlineCopyConfirmedAt?.toISOString() ?? null,
      effect:
        "ExponetDB records the person's statement that an offline copy of the repository's key exists, with the time and who stated it; the protection state stops counting the key as unconfirmed. It is an attestation, not a proof: no key is read, and nothing in the bucket or on the host changes.",
    },
  })
}

/** pgBackRest 2.59.3 published the check of the sub-keys on this day. */
const SUBKEY_CHECK_PUBLISHED_MS = Date.UTC(2026, 9, 4)

/**
 * `backup.repository.record_check` (ADR-0036 §2 and §5): a person records what they checked by hand.
 * The newest record of a subject counts; a failed one is recorded like a passed one.
 */
export async function planRepositoryCheck(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  repositoryId: string,
  check: BackupRepositoryCheckRequest,
): Promise<PlanRecord> {
  const r = await getRepository(tx, repositoryId)
  if (r === undefined) throw new BackupError('NOT_FOUND')
  if (r.state === 'retired') throw conflict('repository_retired')
  if (check.subject === 'deletion_lock') {
    if (r.provider === 'posix') throw conflict('check_not_applicable')
    if (
      check.outcome === 'passed' &&
      r.lockMode === 'none' &&
      Date.parse(check.checkedAt) < r.createdAt.getTime()
    ) {
      throw conflict('check_before_adoption')
    }
  } else {
    if (r.engine !== 'pgbackrest') throw conflict('check_not_applicable')
    if ((r.observedCipher ?? r.cipher) === 'none') throw conflict('repository_unencrypted')
    if (Date.parse(check.checkedAt) < SUBKEY_CHECK_PUBLISHED_MS) {
      throw conflict('check_before_advisory')
    }
    // An engine below the floor can still write a weak sub-key: a passed check would not last.
    if (check.outcome === 'passed') {
      if (r.engineAdvisory === 'below_floor') throw conflict('repository_engine_below_floor')
      if (r.engineAdvisory === 'unknown') throw conflict('repository_engine_unknown')
    }
  }
  if (Date.parse(check.checkedAt) > nowOf(context)) throw conflict('check_in_future')
  const cluster = await getCluster(tx, r.clusterId)
  const tier = cluster === undefined ? undefined : clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.repository.record_check',
    actionClass: 'high',
    subject: { clusterId: r.clusterId, ...(tier === undefined ? {} : { tier }) },
    content: {
      repositoryId,
      clusterId: r.clusterId,
      check: check.subject,
      outcome: check.outcome,
      checkedAt: check.checkedAt,
      observed: check.observed,
      recordedBy: actor.identityId,
    },
    expectedState: { cipher: r.observedCipher ?? r.cipher },
    analysis: {
      effect:
        check.outcome === 'failed'
          ? 'ExponetDB records that the check failed, with who, when and what was seen; the cluster shows as at risk until a later check passes.'
          : "ExponetDB records the person's check, with who, when and what was seen; the protection state stops counting this proof as missing. It rests on the person's word: no key is read, and nothing in the bucket or on the host changes.",
    },
  })
}

// ----- policy -----

export async function planPolicySet(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  clusterId: string,
  body: BackupPolicyBody,
): Promise<PlanRecord> {
  const cluster = await liveCluster(tx, clusterId)
  const repositories = await listRepositories(tx, clusterId, { includeRetired: false })
  for (const s of body.schedules) {
    const repo = repositories.find((r) => r.repositoryId === s.repositoryId)
    if (repo === undefined) throw conflict('policy_repository_unknown')
    try {
      parseCron(s.cron)
    } catch (error) {
      if (error instanceof CronInvalid) throw new BackupError('VALIDATION_FAILED')
      throw error
    }
    if ((s.kind === 'logical') !== (repo.engine !== 'pgbackrest')) {
      throw new BackupError('VALIDATION_FAILED')
    }
  }
  const current = await activePolicy(tx, clusterId)
  const { drillNodeId, ...rest } = body
  const drillNode = current?.body.drillNodeId ?? null
  // A client that does not know the member must not move the drills back by leaving it out.
  if (drillNodeId === undefined && drillNode !== null) throw conflict('policy_drill_node_omitted')
  // Kept in every revision: a drill node may be named while the cluster's own server reports nothing.
  const known = await drillClusterName(tx, current)
  const drillName =
    drillNodeId != null && drillNodeId !== drillNode
      ? (await refusals(() => mapDrillNode(tx, clusterId, drillNodeId, nowOf(context), known)))
          .mapping.localName
      : ((await reportedLocalName(tx, clusterId)) ?? known)
  const revision = (current?.revision ?? 0) + 1
  const tier = clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.policy.set',
    actionClass: 'high',
    subject: { clusterId, ...(tier === undefined ? {} : { tier }) },
    content: {
      policyId: newId('bpl', nowOf(context)),
      clusterId,
      revision,
      body: {
        ...(rest as unknown as JsonObject),
        ...(drillNodeId == null ? {} : { drillNodeId }),
      },
      // The name a later drill uses when the cluster's own server reports nothing (drill-node.ts).
      ...(drillName === null ? {} : { drillClusterName: drillName }),
    },
    expectedState: { currentRevision: current?.revision ?? 0 },
    analysis: {
      schedules: body.schedules.length,
      drillsRunOn: drillNodeId ?? "the cluster's own server",
      effect:
        'A new policy revision: schedules, retention, objectives and drill cadence. The objectives and the drill cadence drive the protection state and its findings; ExponetDB starts no scheduled backup (the host keeps its own timers), so the schedules are recorded intent; restore drills run every week by themselves where an operator switched that on.',
    },
  })
}

// ----- runs -----

export async function planBackupRun(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  clusterId: string,
  input: {
    readonly repositoryId: string
    readonly kind: 'full' | 'differential' | 'incremental' | 'logical'
  },
): Promise<PlanRecord> {
  const cluster = await liveCluster(tx, clusterId)
  const r = await getRepository(tx, input.repositoryId)
  if (r === undefined || r.clusterId !== clusterId) throw new BackupError('NOT_FOUND')
  if (r.state === 'retired') throw conflict('repository_retired')
  // Each run writes new encrypted material: never with an engine below the advisory floor
  // (pgBackRest 2.59.3, review finding A-10).
  if (r.engineAdvisory === 'below_floor') throw conflict('repository_engine_below_floor')
  if ((input.kind === 'logical') !== (r.engine !== 'pgbackrest'))
    throw new BackupError('VALIDATION_FAILED')
  const tier = clusterTier(cluster)
  requireBackupExecution(context.execution, tier)
  const { mapping, node } = await nodeFor(
    tx,
    clusterId,
    nowOf(context),
    RUN_CAPABILITIES['backup.run'] ?? [],
  )
  const open = await tx.query(
    'backups.plans.open_run',
    // What the system started by itself gives way to this backup, so it refuses nothing.
    `SELECT 1 FROM backups.runs r WHERE r.cluster_id = $1 AND ${RUN_OPEN}
        AND NOT EXISTS (SELECT 1 FROM operations.operations s
                         WHERE s.operation_id = r.operation_id AND s.kind IN ('backup.verify', 'restore.drill')
                           AND s.actor_kind = 'system' AND s.state IN ('queued', 'running', 'verifying'))`,
    [clusterId],
  )
  if (open.rows.length > 0) throw conflict('run_active')
  let databases: string[] = []
  if (input.kind === 'logical') {
    const { rows } = await tx.query(
      'backups.plans.databases',
      `SELECT name FROM registry.databases WHERE cluster_id = $1 AND state = 'registered' ORDER BY name LIMIT 64`,
      [clusterId],
    )
    databases = rows
      .map((row) => row.text('name'))
      .filter((n) => /^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$/.test(n))
  }
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.run',
    actionClass: 'standard',
    subject: { clusterId, nodeId: node.nodeId, ...(tier === undefined ? {} : { tier }) },
    content: {
      clusterId,
      repositoryId: r.repositoryId,
      runId: newId('run', nowOf(context)),
      kind: input.kind,
      nodeId: node.nodeId,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
      repository: { ...repositoryRef(r), ownership: r.ownership },
      databases,
    },
    expectedState: {
      repositoryRevision: r.revision,
      ownership: r.ownership,
      nodeId: node.nodeId,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
    },
    analysis: {
      effect:
        r.engine === 'pgbackrest'
          ? 'The node starts a supervised pgBackRest backup run with --no-expire-auto (expiry is its own run); the backup counts only once the engine catalog lists it with the expected size.'
          : 'The node dumps each registered database with pg_dump -Fc and the globals, checks each dump with pg_restore --list, and uploads them with restic.',
      databases: databases.length,
    },
  })
}

// ----- restores and drills -----

/**
 * The registered databases the restore must bring back: placed on the cluster before the point it
 * recovers to. That is the requested time, or the newest archived WAL of its timeline (never
 * before the backup itself). One registered later may be missing and says nothing about the backup.
 */
async function expectedDatabases(
  tx: Tx,
  clusterId: string,
  backupId: string,
  pointInTime: string | null,
): Promise<ExpectedDatabase[]> {
  const { rows } = await tx.query(
    'backups.plans.expected_databases',
    `SELECT d.name, t.tier
       FROM registry.databases d
       JOIN registry.placements p ON p.database_id = d.database_id AND p.valid_to IS NULL
       JOIN registry.targets t ON t.target_id = p.target_id AND t.state <> 'decommissioned'
       JOIN backups.catalog c ON c.backup_id = $2
      WHERE d.cluster_id = $1 AND d.state = 'registered' AND p.valid_from <= coalesce($3::timestamptz, greatest(c.started_at,
              (SELECT max(w.max_archived_at) FROM backups.wal_coverage w
                WHERE w.repository_id = c.repository_id AND w.timeline = c.timeline)))
      ORDER BY d.name LIMIT 256`,
    [clusterId, backupId, pointInTime],
  )
  return rows.map((row) => ({ name: row.text('name'), tables: row.text('tier') === 'prod' }))
}

/** The target's current placement on the cluster, or a refusal when it is not placed there. */
async function currentPlacement(
  tx: Tx,
  targetId: string,
  clusterId: string,
): Promise<{ readonly generation: number; readonly placementId: string }> {
  const { rows } = await tx.query(
    'backups.plans.placement',
    `SELECT t.generation, p.placement_id, d.cluster_id
       FROM registry.targets t
       JOIN registry.placements p ON p.target_id = t.target_id AND p.valid_to IS NULL
       JOIN registry.databases d ON d.database_id = p.database_id
      WHERE t.target_id = $1`,
    [targetId],
  )
  const row = rows[0]
  if (row === undefined || row.text('cluster_id') !== clusterId) {
    throw new BackupError('REGISTRY_CONFLICT', { reason: 'target_state' })
  }
  return { generation: row.int('generation'), placementId: row.text('placement_id') }
}

interface RestoreDraft {
  readonly purpose: 'drill' | 'recovery'
  readonly clusterId: string
  readonly repositoryId: string
  readonly request: SourceRequest
  readonly selectionKind: 'latest' | 'older' | 'pitr_random' | 'backup' | 'pitr'
  readonly nodeId: string | undefined
  readonly targetId: string | null
  readonly reason: string | null
  /** The data check of a drill (VC-004): bounds the node counts in the restored cluster. */
  readonly rowCounts?: DrillPlanRequest['rowCounts']
  readonly scheduled?: Slot
}

async function planRestoreLike(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor | 'system',
  d: RestoreDraft,
): Promise<PlanRecord> {
  const cluster = await liveCluster(tx, d.clusterId)
  const r = await getRepository(tx, d.repositoryId)
  if (r === undefined || r.clusterId !== d.clusterId) throw new BackupError('NOT_FOUND')
  if (r.state === 'retired') throw conflict('repository_retired')
  if (r.engine !== 'pgbackrest') {
    // Restores of logical (pg_dump/restic) repositories run from the offline runbook in V1.
    throw new BackupError('CAPABILITY_UNAVAILABLE')
  }
  const kind = d.purpose === 'drill' ? 'restore.drill' : 'restore.execute'
  const { mapping, node } = await (d.purpose === 'drill' ? drillNodeFor : nodeFor)(
    tx,
    d.clusterId,
    nowOf(context),
    [
      ...(RUN_CAPABILITIES[kind] ?? []),
      ...(d.scheduled === undefined ? [] : ['run.cancel@1' as const]),
    ],
    d.nodeId,
  )
  const backups = await selectable(tx, r.repositoryId)
  const coverage = await listCoverage(tx, d.clusterId)
  const selection = selectSource(backups, coverage, d.request, context.random)
  if (!selection.ok) throw refusedSelection(selection.reason, backups, coverage)
  const s = selection.source
  // The node restores the label it is told; a label it cannot take never becomes "the engine's latest".
  if (!PGBACKREST_LABEL.test(s.label)) throw conflict('backup_not_found')
  if (s.systemIdentifier !== null && s.systemIdentifier !== mapping.systemIdentifier) {
    throw new BackupError('RESTORE_TARGET_MISMATCH')
  }
  // A drill counts what it restored. A recovery does not: an incident never waits for a scan of
  // every table, and an unrelated database never fails it.
  const counted = d.purpose === 'drill'
  const tier = clusterTier(cluster)
  const placement = d.targetId === null ? null : await currentPlacement(tx, d.targetId, d.clusterId)
  const restoreId = newId('rst', nowOf(context))
  const runId = newId('run', nowOf(context))
  const content: JsonObject = {
    restoreId,
    runId,
    drillId: d.purpose === 'drill' ? newId('drl', nowOf(context)) : null,
    purpose: d.purpose,
    selection: d.selectionKind,
    clusterId: d.clusterId,
    targetId: d.targetId,
    repositoryId: r.repositoryId,
    repository: repositoryRef(r),
    nodeId: node.nodeId,
    localName: mapping.localName,
    systemIdentifier: mapping.systemIdentifier,
    source: {
      backupId: s.backupId,
      label: s.label,
      verification: s.verification,
      verificationAt: s.verificationAt,
      timeline: s.timeline,
      walFrom: s.walFrom,
      walTo: s.walTo,
      pointInTime: s.pointInTime,
      walContinuous: s.walContinuous,
      postgresMajor: s.postgresMajor,
      systemIdentifier: mapping.systemIdentifier,
      engineVersion: s.engineVersion,
    },
    destination: { kind: d.purpose === 'drill' ? 'scratch' : 'new_cluster', nodeId: node.nodeId },
    checks: [
      'recovery_target_reached',
      'probe_simple',
      'probe_extended',
      'amcheck',
      ...(d.rowCounts === undefined || d.rowCounts.length === 0 ? [] : ['row_counts']),
      ...(counted ? ['census'] : []),
    ],
    expectedDatabases: counted
      ? (await expectedDatabases(tx, d.clusterId, s.backupId, s.pointInTime)).map((e) => ({ ...e }))
      : [],
    rowCounts: (d.rowCounts ?? []).map((r) => ({ ...r })),
    reason: d.reason,
    ...(d.scheduled === undefined ? {} : { until: d.scheduled.until?.toISOString() ?? null }),
  }
  return storeRegistryPlan(tx, context, actor, {
    kind,
    actionClass: d.purpose === 'drill' ? 'standard' : 'critical',
    subject: {
      clusterId: d.clusterId,
      nodeId: node.nodeId,
      ...(d.targetId === null ? {} : { targetId: d.targetId }),
      ...(tier === undefined ? {} : { tier }),
    },
    content,
    expectedState: {
      repositoryRevision: r.revision,
      backupId: s.backupId,
      verification: s.verification,
      verificationAt: s.verificationAt,
      walTo: s.walTo,
      nodeId: node.nodeId,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
      // A recovery is planned for the target as placed now (review finding C-9).
      ...(placement === null
        ? {}
        : { targetGeneration: placement.generation, placementId: placement.placementId }),
    },
    analysis: {
      effect:
        d.purpose === 'drill'
          ? 'The node prepares a scratch directory named by the run, restores into it, starts a localhost-only temporary cluster, runs the checks, reads and counts every table, stops it and discards the scratch directory. No registered cluster or target is touched.'
          : 'The node restores into a new cluster directory named by the run and starts it for the checks without a network listener, and stops it again: a checked, stopped copy stays on the node. The running cluster is not touched and the target is not switched; what happens with the copy is for a person to do (backup-runbooks.md, RB-08).',
      dataLossWindow: s.pointInTime,
      // What the approver has to know: the span a recovery leaves out, measured when planned.
      // A time behind missing WAL has no copy to describe; policy denies that plan.
      ...(d.targetId === null || (d.request.kind === 'pitr' && !s.walContinuous)
        ? {}
        : {
            preview: (await previewRestore(
              tx,
              { targetId: d.targetId, clusterId: d.clusterId },
              r.repositoryId,
              d.request,
              nowOf(context),
              { backups, coverage },
            )) as unknown as JsonObject,
          }),
      activation:
        context.execution.restores === 'all' ||
        (context.execution.restores === 'scratch' && d.purpose === 'drill')
          ? 'activated'
          : 'not activated on this installation: the plan can be reviewed, its apply is refused (FEATURE_NOT_ACTIVATED)',
    },
  })
}

export function planDrill(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor | 'system',
  clusterId: string,
  input: DrillPlanRequest,
  /** A drill the system starts: it can be stopped, and is by then. */
  scheduled?: Slot,
): Promise<PlanRecord> {
  const sel = input.selection
  const request: SourceRequest =
    sel.kind === 'backup'
      ? { kind: 'backup', backupId: sel.backupId }
      : sel.kind === 'pitr'
        ? { kind: 'pitr', atMs: Date.parse(sel.at) }
        : { kind: sel.kind }
  return planRestoreLike(tx, context, actor, {
    purpose: 'drill',
    clusterId,
    repositoryId: input.repositoryId,
    request,
    selectionKind: sel.kind,
    nodeId: input.nodeId,
    targetId: null,
    reason: null,
    ...(input.rowCounts === undefined ? {} : { rowCounts: input.rowCounts }),
    ...(scheduled === undefined ? {} : { scheduled }),
  })
}

/** The source of a recovery as the selection reads it. */
export function recoverySource(src: RestorePlanRequest['source']): SourceRequest {
  return 'backupId' in src
    ? { kind: 'backup', backupId: src.backupId }
    : 'pointInTime' in src
      ? { kind: 'pitr', atMs: Date.parse(src.pointInTime) }
      : { kind: 'latest' }
}

export async function planRecovery(
  tx: Tx,
  context: BackupPlanContext,
  actor: RegistryActor,
  target: { readonly targetId: string; readonly clusterId: string },
  input: RestorePlanRequest,
): Promise<PlanRecord> {
  const src = input.source
  const request = recoverySource(src)
  return planRestoreLike(tx, context, actor, {
    purpose: 'recovery',
    clusterId: target.clusterId,
    repositoryId: input.repositoryId,
    request,
    selectionKind: 'backupId' in src ? 'backup' : 'pointInTime' in src ? 'pitr' : 'latest',
    nodeId: input.destination.nodeId,
    targetId: target.targetId,
    reason: input.reason,
  })
}

export async function planRestoreDiscard(
  tx: Tx,
  context: BackupPlanContext,
  /** A person or client, or `system` for the copy a drill of the schedule left behind. */
  actor: RegistryActor | 'system',
  clusterId: string,
  restoreId: string,
): Promise<PlanRecord> {
  const { rows } = await tx.query(
    'backups.plans.restore',
    `SELECT x.restore_id, x.cluster_id, x.state, x.run_id, x.node_id, x.purpose, o.operation_id AS stuck,
            n.server_id, n.state IN ('revoked', 'decommissioned', 'binding_failed') AS given_up,
            (SELECT s.actor_kind FROM operations.operations s WHERE s.operation_id = x.operation_id) AS started_by
       FROM backups.restores x JOIN nodes.nodes n ON n.node_id = x.node_id LEFT JOIN operations.operations o
         ON o.operation_id = x.operation_id AND o.state = 'needs_attention' AND o.apply_outcome <> 'unknown'
      WHERE x.restore_id = $1`,
    [restoreId],
  )
  const row = rows[0]
  if (row === undefined || row.text('cluster_id') !== clusterId) throw new BackupError('NOT_FOUND')
  const state = row.text('state')
  const runId = row.textOrNull('run_id')
  const startedBy = row.textOrNull('started_by')
  // What a person restored or drilled is theirs: the system removes only what it made.
  if (actor === 'system' && (startedBy !== 'system' || row.text('purpose') !== 'drill')) {
    throw conflict('restore_not_discardable')
  }
  // The system closes its own drill with the discard when nothing else will: its restore started,
  // and its verification ended in an error. A person releases an operation knowingly.
  const stuck = actor === 'system' ? row.textOrNull('stuck') : null
  const open = stuck !== null && !['discarded', 'promoted'].includes(state)
  if (runId === null || !(open || ['ready', 'failed', 'needs_attention'].includes(state))) {
    throw conflict('restore_not_discardable')
  }
  const cluster = await getCluster(tx, clusterId)
  const tier = cluster === undefined ? undefined : clusterTier(cluster)
  const purpose = row.text('purpose') === 'drill' ? 'drill' : 'recovery'
  // Discarding a recovered cluster is a recovery-level action: its activation and a higher class.
  // A drill's copy may always go, also after restores were switched off.
  if (purpose === 'recovery') requireRestoreExecution(context.execution, purpose)
  // Asked of the node that has the copy, whatever became of the cluster and its server. A server
  // that was enrolled again has a new node; the copy is still on its disk.
  const nodeId = await refusals(async () => {
    const recorded = { nodeId: row.text('node_id') }
    const by = row.json('given_up') === true ? { serverId: row.text('server_id') } : recorded
    const node = await servedNode(tx, by, nowOf(context))
    requireCapabilities(node, [
      ...(RUN_CAPABILITIES['restore.discard'] ?? []),
      // The system ends a run that is still there itself.
      ...(actor === 'system' ? (['run.cancel@1'] as const) : []),
    ])
    return node.nodeId
  })
  return storeRegistryPlan(tx, context, actor, {
    kind: 'restore.discard',
    actionClass: purpose === 'drill' ? 'standard' : 'high',
    subject: { clusterId, nodeId, ...(tier === undefined ? {} : { tier }) },
    content: {
      restoreId,
      clusterId,
      runId,
      nodeId,
      purpose: row.text('purpose'),
      startedBy,
      ...(stuck === null ? {} : { supersedes: stuck }),
    },
    expectedState: { state },
    analysis: {
      effect:
        "The node stops the temporary cluster of this restore if it runs and removes its scratch directory (only inside the node's scratch root). The restore record stays as history.",
    },
  })
}

// ----- inline reads and verification -----

/** `backup.catalog.refresh` (inline, low): one `backup.list@1` read per observed repository of the cluster. */
export async function planCatalogRefresh(
  tx: Tx,
  context: Pick<BackupPlanContext, 'policy'>,
  /** A person or client, or `system` for the worker's own refresh (OD-73). */
  actor: RegistryActor | 'system',
  clusterId: string,
): Promise<PlanRecord> {
  const cluster = await liveCluster(tx, clusterId)
  const { mapping, node } = await nodeFor(
    tx,
    clusterId,
    nowOf(context),
    RUN_CAPABILITIES['backup.catalog.refresh'] ?? [],
  )
  const tier = clusterTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.catalog.refresh',
    actionClass: 'low',
    subject: { clusterId, nodeId: node.nodeId, ...(tier === undefined ? {} : { tier }) },
    content: {
      clusterId,
      nodeId: node.nodeId,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
    },
    expectedState: { nodeId: node.nodeId },
    analysis: {
      effect:
        "The node lists each observed repository with the engine's own catalog command; nothing on the host or in storage changes.",
    },
  })
}

/** `backup.verify` (inline, low): the engine's verify command over one mirrored backup. */
export async function planBackupVerify(
  tx: Tx,
  context: BackupPlanContext,
  /** A person or client, or `system` for the nightly check. */
  actor: RegistryActor | 'system',
  clusterId: string,
  backupId: string,
  /** A check the system starts: it can be stopped, and is by then. */
  scheduled?: Slot,
): Promise<PlanRecord> {
  const cluster = await liveCluster(tx, clusterId)
  const { rows } = await tx.query(
    'backups.plans.verify_source',
    `SELECT c.repository_id, c.engine_label, c.divergence, c.state, r.cluster_id, r.state AS repository_state
       FROM backups.catalog c JOIN backups.repositories r USING (repository_id) WHERE c.backup_id = $1`,
    [backupId],
  )
  const row = rows[0]
  if (row === undefined || row.text('cluster_id') !== clusterId) throw new BackupError('NOT_FOUND')
  if (row.text('repository_state') === 'retired') throw conflict('repository_retired')
  if (row.text('divergence') !== 'none' || row.text('state') !== 'succeeded') {
    throw conflict('backup_not_found')
  }
  const tier = clusterTier(cluster)
  requireBackupExecution(context.execution, tier)
  const r = await getRepository(tx, row.text('repository_id'))
  if (r === undefined) throw new BackupError('NOT_FOUND')
  const pgbackrest = r.engine === 'pgbackrest'
  const { mapping, node } = await nodeFor(tx, clusterId, nowOf(context), [
    ...(pgbackrest ? (RUN_CAPABILITIES['backup.verify'] ?? []) : SNAPSHOT_VERIFY_CAPABILITIES),
    ...(scheduled === undefined ? [] : ['run.cancel@1' as const]),
  ])
  // Engine text from the catalog: the node takes only its own label or snapshot form.
  if (!(pgbackrest ? PGBACKREST_LABEL : RESTIC_SNAPSHOT).test(row.text('engine_label'))) {
    throw conflict('backup_not_found')
  }
  return storeRegistryPlan(tx, context, actor, {
    kind: 'backup.verify',
    actionClass: 'low',
    subject: { clusterId, nodeId: node.nodeId, ...(tier === undefined ? {} : { tier }) },
    content: {
      clusterId,
      backupId,
      repositoryId: r.repositoryId,
      repository: repositoryRef(r),
      runId: newId('run', nowOf(context)),
      label: pgbackrest ? row.text('engine_label') : null,
      snapshot: pgbackrest ? null : row.text('engine_label'),
      nodeId: node.nodeId,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
      ...(scheduled === undefined ? {} : { until: scheduled.until?.toISOString() ?? null }),
    },
    expectedState: {
      nodeId: node.nodeId,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
    },
    analysis: {
      effect: pgbackrest
        ? 'The node runs pgBackRest verify over this backup set (checksums of every file, read-only); the catalog records passed or failed.'
        : 'The node reads every file of the snapshot and every database dump to its last row (read-only, nothing is restored); the catalog records passed or failed. A large snapshot takes as long as its download.',
    },
  })
}
