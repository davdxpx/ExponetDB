import { appendAuditEvent } from '@exponetdb/audit'
import {
  type AuditEventInput,
  type BindingScope,
  BindingScopeSchema,
  type BuiltInRoleId,
  isBuiltInRoleId,
  meaningfulText,
  ROLE_BINDING_EXPIRY,
  rolePermissions,
} from '@exponetdb/contracts'
import {
  type ControlStore,
  ControlStoreError,
  EXDB_LOCK_NAMESPACE,
  lockKey2,
  type Queryable,
  type Tx,
} from '@exponetdb/control-store'
import {
  type Clock,
  type IdentityId,
  isId,
  isJsonObject,
  type JsonObject,
  type JsonValue,
  newId,
  type OAuthClientId,
  parseJson,
  type RoleBindingId,
} from '@exponetdb/kernel'
import {
  type ChangedBinding,
  createPlan,
  type ExecutionContext,
  leaseHeld,
  type OperationActor,
  type OperationKind,
  type PlanRecord,
  readPolicySettings,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  type PolicyDecision,
  PolicyEngine,
  principalFacts,
  type RuleRegistry,
  resolveParams,
  takesTargetSettings,
} from '@exponetdb/policy'
import {
  bindingScope,
  covers,
  type Grant,
  liveBinding,
  loadGrants,
  type SubjectChain,
  scopeColumns,
} from '../authorization/scope.ts'
import { AuthError } from '../errors.ts'
import { readIdentity } from '../identities.ts'
import { holdAccountability } from '../oauth/responsible.ts'
import { approvalsHold, isPartialRolePlan } from '../plan-approval.ts'
import { endBreakGlassOfIdentity } from '../sessions.ts'
import { bindingAuditSubject, expireLapsedBindings, identityAuditLabel } from './expiry.ts'
import { type AccessChange, accessFactProvider, computeAccessFacts } from './facts.ts'
import {
  endOfReach,
  isActiveMember,
  managesEverywhere,
  ROLES_GIVEN_SHOWN,
  rolesGivenBy,
  scopeChain,
} from './reach.ts'
import {
  erasureBlocked,
  hasActiveResponsible,
  requireActiveResponsible,
  requireErasable,
} from './responsibilities.ts'

/**
 * Planned access changes (operations-engine.md §2, `access.*`): role
 * bindings, policy settings, enabling and erasing identities. Each is a
 * stored plan with exact content, an analysis and the policy decision,
 * applied by the actor (human, Web App or CLI, 5-minute re-authentication),
 * executed by the worker, verified and audited. The worker writes the
 * Control Store in its own transaction; reconciliation reads what really
 * happened (the rows carry the operation id) and never re-executes.
 */
export interface AccessPolicyContext {
  readonly registry: RuleRegistry
  /** `<package version>+<commit>` of the running build (pv1). */
  readonly codeVersion: string
  readonly clock: Clock
}

/**
 * Who plans an access change: a person in a Web App session, or a person
 * through the first-party CLI (a delegated grant, Wave 3B; then `client` is
 * `cli` with the client's id, and there is no re-authentication). Access
 * actions are human-only, so a service account never plans one.
 */
export interface PlanActor {
  readonly identityId: IdentityId
  readonly label: string
  /** The session's last re-authentication; a delegated caller has none. */
  readonly reauthAt: string | null
  readonly client?: 'web' | 'cli'
  readonly clientId?: OAuthClientId | null
}

export function operationActor(actor: PlanActor): OperationActor {
  return {
    kind: 'human',
    identityId: actor.identityId,
    label: actor.label,
    client: actor.client ?? 'web',
    clientId: actor.clientId ?? null,
  }
}

export async function evaluateAccessPolicy(
  q: Queryable,
  context: AccessPolicyContext,
  input: {
    readonly kind: string
    readonly actor: { readonly identityId: IdentityId; readonly reauthAt?: string | null }
    readonly change: AccessChange
    readonly content: JsonValue
  },
): Promise<PolicyDecision> {
  const facts = await computeAccessFacts(q, input.actor.identityId, input.change)
  const engine = new PolicyEngine({
    registry: context.registry,
    providers: [principalFacts, accessFactProvider(facts)],
    codeVersion: context.codeVersion,
    clock: context.clock,
  })
  return engine.evaluate({
    request: {
      kind: input.kind,
      principal: {
        kind: 'human',
        identityId: input.actor.identityId,
        client: 'web',
        ...(input.actor.reauthAt === undefined || input.actor.reauthAt === null
          ? {}
          : { reauthAt: input.actor.reauthAt }),
      },
      subject: {},
      content: input.content,
    },
    settings: await readPolicySettings(q, {}),
  })
}

// ----- content parsing (plan bodies are JSON; every member is re-checked) -----

function member(body: JsonObject, key: string): JsonValue | undefined {
  return body[key]
}

function contentOf(plan: PlanRecord): JsonObject | undefined {
  const content = member(plan.body, 'content')
  return isJsonObject(content) ? content : undefined
}

export interface RoleBindingContent {
  readonly bindingId: RoleBindingId
  readonly identityId: IdentityId
  readonly roleId: BuiltInRoleId
  readonly scope: BindingScope
  /** The end of a time-bound binding (UTC, database clock at planning); absent: no end. */
  readonly expiresAt?: string
  /** The incident preset (maturation F-2): one target, a short end, a reason. */
  readonly purpose?: 'incident'
  /** Why the access is needed; untrusted text, stored and audited, never interpreted. */
  readonly reason?: string
}

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

export function roleBindingContent(plan: PlanRecord): RoleBindingContent | undefined {
  const content = contentOf(plan)
  const scope = BindingScopeSchema.safeParse(content?.['scope'])
  const bindingId = content?.['bindingId']
  const identityId = content?.['identityId']
  const roleId = content?.['roleId']
  const expiresAt = content?.['expiresAt']
  const purpose = content?.['purpose']
  const reason = content?.['reason']
  if (
    !scope.success ||
    !isId('rlb', bindingId) ||
    !isId('idn', identityId) ||
    typeof roleId !== 'string' ||
    !isBuiltInRoleId(roleId) ||
    (expiresAt !== undefined && (typeof expiresAt !== 'string' || !UTC_TIME.test(expiresAt))) ||
    (purpose !== undefined && purpose !== 'incident') ||
    (reason !== undefined && typeof reason !== 'string')
  ) {
    return undefined
  }
  return {
    bindingId,
    identityId,
    roleId,
    scope: scope.data,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(purpose === undefined ? {} : { purpose }),
    ...(reason === undefined ? {} : { reason }),
  }
}

function identityContent(plan: PlanRecord): IdentityId | undefined {
  const id = contentOf(plan)?.['identityId']
  return isId('idn', id) ? id : undefined
}

export type PolicySettingsContent = SettingsScope & {
  readonly ruleId: string
  readonly params: JsonObject
  readonly revision: number
}

function policySettingsContent(plan: PlanRecord): PolicySettingsContent | undefined {
  const content = contentOf(plan)
  const ruleId = content?.['ruleId']
  const params = content?.['params']
  const revision = content?.['revision']
  const scope = settingsScope(content?.['scopeKind'], content?.['scopeId'])
  if (
    typeof ruleId !== 'string' ||
    !isJsonObject(params) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    scope === undefined
  ) {
    return undefined
  }
  return { ...scope, ruleId, params, revision }
}

/** The revision of the installation's setting a plan for one target was judged on; null when it names none. */
function installationRevisionOf(plan: PlanRecord): number | null {
  const expected = plan.body['expectedState']
  const revision = isJsonObject(expected) ? expected['installationRevision'] : undefined
  return typeof revision === 'number' ? revision : null
}

// ----- planning (serve, in the caller's transaction) -----

async function activeBinding(
  q: Queryable,
  identityId: IdentityId,
  roleId: string,
  scope: BindingScope,
): Promise<boolean> {
  const { kind, id } = scopeColumns(scope)
  const { rows } = await q.query(
    'auth.binding.exists',
    `SELECT 1 FROM auth.role_bindings b WHERE b.identity_id = $1 AND b.role_id = $2 AND b.scope_kind = $3
       AND coalesce(b.scope_id, '') = coalesce($4, '') AND ${liveBinding('b')}`,
    [identityId, roleId, kind, id],
  )
  return rows.length > 0
}

async function rolesOf(q: Queryable, identityId: IdentityId): Promise<JsonValue[]> {
  const { rows } = await q.query(
    'auth.binding.of_identity',
    `SELECT b.binding_id, b.role_id, b.scope_kind, b.scope_id,
            to_char(b.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
       FROM auth.role_bindings b
      WHERE b.identity_id = $1 AND ${liveBinding('b')} ORDER BY b.binding_id`,
    [identityId],
  )
  return rows.map((r) => {
    const expiresAt = r.textOrNull('expires_at')
    return {
      bindingId: r.text('binding_id'),
      roleId: r.text('role_id'),
      scopeKind: r.text('scope_kind'),
      scopeId: r.textOrNull('scope_id'),
      ...(expiresAt === null ? {} : { expiresAt }),
    }
  })
}

/**
 * The scope a plan of a role is judged on: empty for somebody who manages access for the whole
 * installation, as ever; the role's own scope for the administrator of one product or project, so
 * reading, applying and approving the plan follow their role (authorization.md §3.4).
 */
async function roleSubject(
  q: Queryable,
  grants: readonly Grant[],
  scope: BindingScope | undefined,
): Promise<SubjectChain> {
  if (managesEverywhere(grants)) return {}
  // A scope they do not manage was refused before; the policy denies it here once more.
  return (scope === undefined ? undefined : await scopeChain(q, scope)) ?? {}
}

/** Of a person's roles, those that reach something in the subject: a plan names no others. */
async function rolesWithin(
  q: Queryable,
  roles: readonly JsonValue[],
  subject: SubjectChain,
): Promise<JsonValue[]> {
  if (Object.keys(subject).length === 0) return [...roles]
  const within: JsonValue[] = []
  for (const role of roles) {
    if (!isJsonObject(role)) continue
    const id = role['scopeId']
    const held = bindingScope(String(role['scopeKind']), typeof id === 'string' ? id : null)
    const chain = held === undefined ? undefined : await scopeChain(q, held)
    if (held === undefined || chain === undefined) continue
    const inside = (['productId', 'projectId', 'environmentId', 'targetId'] as const).every(
      (level) => subject[level] === undefined || subject[level] === chain[level],
    )
    if (inside || covers(held, subject) || (await reachesProject(q, held, subject))) {
      within.push(role)
    }
  }
  return within
}

/** Whether a role at a shared environment reaches a live database of the subject's project. */
async function reachesProject(
  q: Queryable,
  held: BindingScope,
  subject: SubjectChain,
): Promise<boolean> {
  if (held.kind !== 'environment' || subject.projectId === undefined) return false
  if (subject.environmentId !== undefined) return false
  const { rows } = await q.query(
    'auth.reach.environment_in_project',
    `SELECT 1 FROM registry.targets
      WHERE project_id = $1 AND environment_id = $2 AND state <> 'decommissioned' LIMIT 1`,
    [subject.projectId, held.environmentId],
  )
  return rows.length > 0
}

function sessionReauth(actor: PlanActor) {
  return { identityId: actor.identityId, reauthAt: actor.reauthAt }
}

/**
 * Whether a binding scope reaches production, for the plan's frame: a target
 * by its registry tier, an environment by its declared tier while it holds a
 * live target (its tier is then fixed by the registry's guards); `'unknown'`
 * for an environment without a live target (it may still be re-tiered, REV-ACC
 * R-16) or an id the registry does not know, which the frame treats as
 * production; a global, product or project scope is `true` (it may cover
 * production targets now or later). Fail closed throughout.
 */
async function scopeCoversProduction(
  q: Queryable,
  scope: BindingScope | undefined,
): Promise<boolean | 'unknown'> {
  if (scope === undefined) return 'unknown'
  if (scope.kind !== 'target' && scope.kind !== 'environment') return true
  const { rows } = await q.query(
    'auth.binding.covers_production',
    scope.kind === 'target'
      ? 'SELECT tier FROM registry.targets WHERE target_id = $1'
      : `SELECT CASE WHEN EXISTS (SELECT FROM registry.targets t
                                   WHERE t.environment_id = e.environment_id
                                     AND t.state <> 'decommissioned')
                     THEN e.tier END AS tier
           FROM registry.environments e WHERE e.environment_id = $1`,
    [scope.kind === 'target' ? scope.targetId : scope.environmentId],
  )
  const tier = rows[0]?.textOrNull('tier')
  return tier === 'prod' ? true : tier === 'nonprod' ? false : 'unknown'
}

/**
 * The terms of a binding the server enforces before anything is read
 * (authorization.md §3.2): the owner role never ends; the incident preset is
 * one target, an incident role, an end within 24 hours and a reason.
 */
function checkBindingTerms(input: {
  readonly roleId: BuiltInRoleId
  readonly scope: BindingScope
  readonly validForMinutes?: number | undefined
  readonly purpose?: 'incident' | undefined
  readonly reason?: string | undefined
}): void {
  const refuse = (path: string, message: string) => {
    throw new AuthError('VALIDATION_FAILED', {
      details: { errors: [{ path, code: 'invalid', message }] },
    })
  }
  const minutes = input.validForMinutes
  if (
    minutes !== undefined &&
    (!Number.isSafeInteger(minutes) ||
      minutes < ROLE_BINDING_EXPIRY.minMinutes ||
      minutes > ROLE_BINDING_EXPIRY.maxMinutes)
  ) {
    refuse('/validForMinutes', 'The end lies between 30 minutes and 365 days ahead.')
  }
  if (input.roleId === 'owner' && minutes !== undefined) {
    refuse('/validForMinutes', 'The owner role is never time-bound.')
  }
  if (input.reason !== undefined && input.reason.length > 500) {
    refuse('/reason', 'At most 500 characters.')
  }
  if (input.purpose === 'incident') {
    if (input.scope.kind !== 'target') {
      refuse('/scope', 'Incident access applies to one target.')
    }
    if (!(ROLE_BINDING_EXPIRY.incidentRoles as readonly string[]).includes(input.roleId)) {
      refuse('/roleId', 'Incident access grants viewer, operator or developer.')
    }
    if (minutes === undefined || minutes > ROLE_BINDING_EXPIRY.incidentMaxMinutes) {
      refuse('/validForMinutes', 'Incident access ends within 24 hours.')
    }
    if (meaningfulText(input.reason) === undefined) {
      refuse('/reason', 'Incident access needs a reason.')
    }
  }
}

/** The end `minutes` after now on the database clock, as the UTC text a plan stores. */
async function endAfter(q: Queryable, minutes: number): Promise<string> {
  const { rows } = await q.query(
    'auth.binding.end_after',
    `SELECT to_char((date_trunc('second', clock_timestamp()) + make_interval(mins => $1::int))
              AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends`,
    [minutes],
  )
  const ends = rows[0]?.text('ends')
  if (ends === undefined) throw new AuthError('INTERNAL')
  return ends
}

export async function planRoleBindingCreate(
  tx: Tx,
  context: AccessPolicyContext,
  actor: PlanActor,
  input: {
    readonly identityId: IdentityId
    /** The person was named by their exact address, not by an id. */
    readonly byEmail?: boolean | undefined
    readonly roleId: BuiltInRoleId
    readonly scope: BindingScope
    readonly validForMinutes?: number | undefined
    readonly purpose?: 'incident' | undefined
    readonly reason?: string | undefined
  },
): Promise<PlanRecord> {
  checkBindingTerms(input)
  const grants = await loadGrants(tx, actor.identityId)
  const subject = await roleSubject(tx, grants, input.scope)
  const partly = !managesEverywhere(grants)
  // An id tells nothing about somebody without a role here: it answers like an unknown one.
  if (partly && !input.byEmail && !(await isActiveMember(tx, input.identityId, input.scope))) {
    throw new AuthError('NOT_FOUND')
  }
  const identity = await readIdentity(tx, input.identityId)
  if (identity === undefined || (partly && identity.state !== 'active')) {
    throw new AuthError('NOT_FOUND')
  }
  if (identity.state !== 'invited' && identity.state !== 'active') {
    throw new AuthError('IDENTITY_STATE_INVALID')
  }
  // A service account receives roles through this same plan (Wave 3B), never `owner`;
  // the Control Store refuses it as well.
  if (identity.kind === 'service' && input.roleId === 'owner') {
    throw new AuthError('VALIDATION_FAILED')
  }
  if (input.roleId === 'owner' && input.scope.kind !== 'global') {
    throw new AuthError('VALIDATION_FAILED')
  }
  if (await activeBinding(tx, input.identityId, input.roleId, input.scope)) {
    throw new AuthError('BINDING_EXISTS')
  }
  const asked =
    input.validForMinutes === undefined ? undefined : await endAfter(tx, input.validForMinutes)
  // Never longer than the roles that let the person give it.
  const ownEnd = partly ? endOfReach(grants, input.roleId, subject) : null
  const shortened = ownEnd !== null && (asked === undefined || asked > ownEnd)
  const expiresAt = shortened ? ownEnd : asked
  const reason = meaningfulText(input.reason)
  const content: RoleBindingContent = {
    bindingId: newId('rlb', context.clock.nowMs()),
    identityId: input.identityId,
    roleId: input.roleId,
    scope: input.scope,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
    ...(reason === undefined || reason === '' ? {} : { reason }),
  }
  const change: AccessChange = {
    kind: 'role_binding.create',
    identityId: input.identityId,
    roleId: input.roleId,
    scope: input.scope,
    expiresAt,
  }
  const facts = await computeAccessFacts(tx, actor.identityId, change)
  const before = await rolesWithin(tx, await rolesOf(tx, input.identityId), subject)
  const policy = await evaluateAccessPolicy(tx, context, {
    kind: 'access.role_binding.create',
    actor: sessionReauth(actor),
    change,
    content: { ...content },
  })
  return createPlan(
    tx,
    {
      kind: 'access.role_binding.create',
      kindVersion: 1,
      actionClass: 'high',
      actor: operationActor(actor),
      subject,
      content: { ...content },
      expectedState: { identityState: identity.state, bindingExists: false },
      analysis: {
        before,
        after: [
          ...before,
          {
            bindingId: content.bindingId,
            roleId: content.roleId,
            scopeKind: scopeColumns(content.scope).kind,
            scopeId: scopeColumns(content.scope).id,
            ...(expiresAt === undefined ? {} : { expiresAt }),
          },
        ],
        // Time-bound access (authorization.md §3.2): null means the binding has no end.
        expiresAt: expiresAt ?? null,
        // The end is that of the giver's own role, not the one asked for.
        ...(shortened ? { endsWithGiver: true } : {}),
        ...(facts?.['needsApprovalAbove'] === true ? { needsApprovalAbove: true } : {}),
        permissionsGranted: [...rolePermissions(input.roleId)],
        // Round 2 (UXT-3 N-13): a target or environment scope is read from the registry; a
        // global, product or project scope may cover production now or later (fail closed).
        coversProduction: await scopeCoversProduction(tx, input.scope),
        ownerImpact: input.roleId === 'owner' ? 'adds_owner' : 'none',
        escalation: facts === undefined ? 'unknown' : (facts['grantsNotHeld'] ?? []),
      },
      policy,
    },
    { clock: context.clock },
  )
}

export async function planRoleBindingDelete(
  tx: Tx,
  context: AccessPolicyContext,
  actor: PlanActor,
  bindingId: RoleBindingId,
): Promise<PlanRecord> {
  const { rows } = await tx.query(
    'auth.binding.read',
    `SELECT identity_id, role_id, scope_kind, scope_id, state FROM auth.role_bindings WHERE binding_id = $1`,
    [bindingId],
  )
  const row = rows[0]
  const identityId = row?.text('identity_id')
  const roleId = row?.text('role_id')
  if (
    row === undefined ||
    !isId('idn', identityId) ||
    roleId === undefined ||
    !isBuiltInRoleId(roleId)
  ) {
    throw new AuthError('NOT_FOUND')
  }
  if (row.text('state') !== 'active') {
    throw new AuthError('IDENTITY_STATE_INVALID')
  }
  const scope = bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
  const subject = await roleSubject(tx, await loadGrants(tx, actor.identityId), scope)
  const change: AccessChange = { kind: 'role_binding.delete', bindingId }
  const content = { bindingId, identityId }
  const policy = await evaluateAccessPolicy(tx, context, {
    kind: 'access.role_binding.delete',
    actor: sessionReauth(actor),
    change,
    content,
  })
  const before = await rolesWithin(tx, await rolesOf(tx, identityId), subject)
  // Nothing goes by itself: the plan names the live roles this person gave there, so that
  // whoever takes theirs away can decide about those too (authorization.md §3.4).
  const given =
    scope !== undefined && rolePermissions(roleId).includes('access.manage')
      ? await rolesGivenBy(tx, identityId, scope)
      : []
  return createPlan(
    tx,
    {
      kind: 'access.role_binding.delete',
      kindVersion: 1,
      actionClass: 'high',
      actor: operationActor(actor),
      subject,
      content,
      expectedState: { bindingState: 'active' },
      analysis: {
        before,
        after: before.filter((b) => !(isJsonObject(b) && b['bindingId'] === bindingId)),
        coversProduction: await scopeCoversProduction(tx, scope),
        ownerImpact: roleId === 'owner' ? 'removes_owner' : 'none',
        ...(given.length === 0
          ? {}
          : {
              rolesGiven: given.slice(0, ROLES_GIVEN_SHOWN).map((g) => ({ ...g })),
              moreRolesGiven: given.length > ROLES_GIVEN_SHOWN,
            }),
      },
      policy,
    },
    { clock: context.clock },
  )
}

async function latestRevision(
  q: Queryable,
  ruleId: string,
  scope: SettingsScope = INSTALLATION_SCOPE,
): Promise<{ revision: number; params: JsonObject }> {
  const { rows } = await q.query(
    'auth.policy_settings.latest',
    `SELECT revision, params::text AS params FROM policy.rule_settings
      WHERE scope_kind = $2 AND scope_id = $3 AND rule_id = $1
      ORDER BY revision DESC LIMIT 1`,
    [ruleId, scope.scopeKind, scope.scopeId],
  )
  const row = rows[0]
  if (row === undefined) {
    return { revision: 0, params: {} }
  }
  const parsed = parseJson(row.text('params'))
  if (!parsed.ok || !isJsonObject(parsed.value)) {
    throw new AuthError('INTERNAL')
  }
  return { revision: row.int('revision'), params: parsed.value }
}

/** Where a setting applies: the installation, or one registered target (Wave 7, OD-13 (a)). */
export type SettingsScope =
  | { readonly scopeKind: 'installation'; readonly scopeId: 'installation' }
  | { readonly scopeKind: 'target'; readonly scopeId: string }

const INSTALLATION_SCOPE: SettingsScope = { scopeKind: 'installation', scopeId: 'installation' }

function settingsScope(kind: unknown, id: unknown): SettingsScope | undefined {
  if (kind === 'installation' && id === 'installation') return INSTALLATION_SCOPE
  if (kind === 'target' && isId('tgt', id)) return { scopeKind: 'target', scopeId: id }
  return undefined
}

/**
 * Wave 3A planned installation-level settings; since Wave 7 a setting may
 * also apply to one registered target (OD-13 (a): an administrator changes
 * `data.read` per target). Product, project and environment settings are
 * not planned yet. The effective values before and after are computed with
 * what the target inherits, so a target setting that loosens the
 * installation's is seen as loosening (`access.policy-safety`).
 */
export async function planPolicySettingsUpdate(
  tx: Tx,
  context: AccessPolicyContext,
  actor: PlanActor,
  input: {
    readonly scopeKind: string
    readonly scopeId: string
    readonly ruleId: string
    readonly params: JsonObject
  },
): Promise<PlanRecord> {
  const rule = context.registry.get(input.ruleId)
  const scope = settingsScope(input.scopeKind, input.scopeId)
  if (rule === undefined || scope === undefined) {
    throw new AuthError('VALIDATION_FAILED')
  }
  if (scope.scopeKind === 'target') {
    if (!takesTargetSettings(rule)) {
      throw new AuthError('VALIDATION_FAILED', {
        details: {
          errors: [
            {
              path: '/scopeKind',
              code: 'no_effect',
              message: `${rule.id} is not decided for a single target, so a setting of one target would change nothing. Change the setting of the installation.`,
            },
          ],
        },
      })
    }
    const { rows } = await tx.query(
      'auth.policy_settings.target',
      `SELECT 1 FROM registry.targets WHERE target_id = $1 AND state <> 'decommissioned'`,
      [scope.scopeId],
    )
    if (rows.length === 0) throw new AuthError('NOT_FOUND')
  }
  const latest = await latestRevision(tx, input.ruleId, scope)
  // What the target inherits from the installation (nothing for the installation itself).
  const inherited =
    scope.scopeKind === 'target' ? await latestRevision(tx, input.ruleId) : undefined
  const subject = scope.scopeKind === 'target' ? { targetId: scope.scopeId } : {}
  const rows = (own: { revision: number; params: JsonObject } | undefined) => [
    ...(inherited === undefined || inherited.revision === 0
      ? []
      : [{ ...INSTALLATION_SCOPE, ruleId: rule.id, ...inherited }]),
    ...(own === undefined || own.revision === 0 ? [] : [{ ...scope, ruleId: rule.id, ...own }]),
  ]
  const merged = { ...latest.params, ...input.params }
  const currentEffective = resolveParams(rule, rows(latest), subject)
  const nextEffective = resolveParams(
    rule,
    rows({ revision: latest.revision + 1, params: merged }),
    subject,
  )
  if (
    !currentEffective.ok ||
    !nextEffective.ok ||
    (rule.checkParams !== undefined && !rule.checkParams(nextEffective.value))
  ) {
    throw new AuthError('VALIDATION_FAILED')
  }
  const content = {
    ruleId: rule.id,
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
    params: merged,
    revision: latest.revision + 1,
  }
  const policy = await evaluateAccessPolicy(tx, context, {
    kind: 'access.policy_settings.update',
    actor: sessionReauth(actor),
    change: {
      kind: 'policy_settings.update',
      ruleId: rule.id,
      current: currentEffective.value,
      next: nextEffective.value,
    },
    content,
  })
  return createPlan(
    tx,
    {
      kind: 'access.policy_settings.update',
      kindVersion: 1,
      actionClass: 'high',
      actor: operationActor(actor),
      subject: {},
      content,
      // A setting of one target is judged against what it inherits: both must still hold.
      expectedState: {
        revision: latest.revision,
        ...(inherited === undefined ? {} : { installationRevision: inherited.revision }),
      },
      analysis: { before: currentEffective.value, after: nextEffective.value },
      policy,
    },
    { clock: context.clock },
  )
}

export async function planIdentityChange(
  tx: Tx,
  context: AccessPolicyContext,
  actor: PlanActor,
  kind: 'access.identity.enable' | 'access.identity.erase',
  identityId: IdentityId,
): Promise<PlanRecord> {
  const identity = await readIdentity(tx, identityId)
  if (identity === undefined) {
    throw new AuthError('NOT_FOUND')
  }
  const allowed =
    kind === 'access.identity.enable' ? identity.state === 'disabled' : identity.state !== 'erased'
  if (!allowed) {
    throw new AuthError('IDENTITY_STATE_INVALID')
  }
  if (kind === 'access.identity.erase') {
    await requireErasable(tx, identityId)
  } else {
    await requireActiveResponsible(tx, identityId)
  }
  const content = { identityId }
  const policy = await evaluateAccessPolicy(tx, context, {
    kind,
    actor: sessionReauth(actor),
    change: {
      kind: kind === 'access.identity.enable' ? 'identity.enable' : 'identity.erase',
      identityId,
    },
    content,
  })
  return createPlan(
    tx,
    {
      kind,
      kindVersion: 1,
      actionClass: kind === 'access.identity.erase' ? 'critical' : 'standard',
      actor: operationActor(actor),
      subject: {},
      content,
      expectedState: { identityState: identity.state },
      analysis: {
        identityState: identity.state,
        effect:
          kind === 'access.identity.erase'
            ? 'removes e-mail, name, factors, sessions, links and role bindings; keeps the id and label'
            : 'the identity can sign in again with its factors; no role is added',
      },
      policy,
    },
    { clock: context.clock },
  )
}

/** Recomputes the access facts and policy decision of a stored access plan (apply-time recheck). */
export async function reevaluateAccessPlan(
  q: Queryable,
  context: AccessPolicyContext,
  plan: PlanRecord,
  actor: { readonly identityId: IdentityId; readonly reauthAt?: string | null },
): Promise<PolicyDecision | undefined> {
  const content = contentOf(plan)
  let change: AccessChange | undefined
  switch (plan.kind) {
    case 'access.role_binding.create': {
      const c = roleBindingContent(plan)
      change =
        c === undefined
          ? undefined
          : {
              kind: 'role_binding.create',
              identityId: c.identityId,
              roleId: c.roleId,
              scope: c.scope,
              expiresAt: c.expiresAt,
            }
      break
    }
    case 'access.role_binding.delete': {
      const bindingId = content?.['bindingId']
      change = isId('rlb', bindingId) ? { kind: 'role_binding.delete', bindingId } : undefined
      break
    }
    case 'access.identity.enable':
    case 'access.identity.erase': {
      const identityId = identityContent(plan)
      change =
        identityId === undefined
          ? undefined
          : {
              kind: plan.kind === 'access.identity.enable' ? 'identity.enable' : 'identity.erase',
              identityId,
            }
      break
    }
    case 'access.policy_settings.update': {
      const c = policySettingsContent(plan)
      const analysis = member(plan.body, 'analysis')
      const before = isJsonObject(analysis) ? analysis['before'] : undefined
      const after = isJsonObject(analysis) ? analysis['after'] : undefined
      change =
        c === undefined || !isJsonObject(before) || !isJsonObject(after)
          ? undefined
          : { kind: 'policy_settings.update', ruleId: c.ruleId, current: before, next: after }
      break
    }
    default:
      change = undefined
  }
  if (change === undefined || content === undefined) {
    return undefined
  }
  return evaluateAccessPolicy(q, context, { kind: plan.kind, actor, change, content })
}

// ----- execution (worker) -----

const sqlstate = (error: unknown) =>
  error instanceof ControlStoreError ? error.sqlstate : undefined

/** The person (or service) who applied an operation, as audit actor and client. */
async function operationApplier(
  q: Queryable,
  operationId: string,
): Promise<
  | {
      readonly actor: AuditEventInput['actor']
      readonly client: NonNullable<AuditEventInput['client']>
    }
  | undefined
> {
  const { rows } = await q.query(
    'auth.kind.operation_applier',
    `SELECT o.actor_kind, o.actor_id, o.client_kind, o.client_id, i.label_number
       FROM operations.operations o LEFT JOIN auth.identities i ON i.identity_id = o.actor_id
      WHERE o.operation_id = $1`,
    [operationId],
  )
  const row = rows[0]
  const kind = row?.text('actor_kind')
  const identityId = row?.textOrNull('actor_id') ?? null
  const labelNumber = row?.intOrNull('label_number') ?? null
  const clientKind = row?.text('client_kind')
  const clientId = row?.textOrNull('client_id') ?? null
  if (
    row === undefined ||
    (kind !== 'human' && kind !== 'service') ||
    !isId('idn', identityId) ||
    labelNumber === null ||
    (clientKind !== 'web' &&
      clientKind !== 'rest' &&
      clientKind !== 'mcp' &&
      clientKind !== 'cli' &&
      clientKind !== 'ci' &&
      clientKind !== 'system') ||
    (clientId !== null && !isId('cli', clientId))
  ) {
    return undefined
  }
  return {
    actor: { kind, identityId, label: `${kind} #${labelNumber}` },
    client: { clientId, kind: clientKind },
  }
}

abstract class AccessKind implements OperationKind {
  abstract readonly kind: string
  readonly version = 1
  abstract readonly actionClass: 'standard' | 'high' | 'critical'
  readonly verifies = true
  protected readonly store: ControlStore
  protected readonly clock: Clock

  constructor(store: ControlStore, clock: Clock) {
    this.store = store
    this.clock = clock
  }

  /** Access changes serialize on the Control Store rows they touch; no target domain is held. */
  exclusivity(): readonly string[] {
    return []
  }

  abstract checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]>
  abstract execute(
    ctx: ExecutionContext,
  ): Promise<'applied' | 'not_applied' | 'partially_applied' | 'unknown' | NotWritten>
  abstract verify(ctx: ExecutionContext): Promise<'passed' | 'failed' | 'partial' | 'error'>
  abstract reconcile(ctx: ExecutionContext): Promise<'applied' | 'not_applied' | 'unknown'>

  /**
   * The completion event of an access change (audit.md §2.1, maturation F-3):
   * the actor is the person who applied the plan (the operation's actor, with
   * their client), the worker is named as executor in `changes.executor`, and
   * the subject is the target when the change is scoped to one. An operation
   * without a person (never for access kinds) keeps the worker as actor.
   */
  protected async audit(
    tx: Tx,
    ctx: ExecutionContext,
    changes: JsonObject,
    extra: {
      readonly subject?: AuditEventInput['subject'] | undefined
      readonly reason?: string | undefined
    } = {},
  ): Promise<void> {
    if (!isId('op', ctx.operationId)) {
      throw new AuthError('INTERNAL')
    }
    const applier = await operationApplier(tx, ctx.operationId)
    await appendAuditEvent(
      tx,
      {
        action: this.kind,
        phase: 'completed',
        actor: applier?.actor ?? { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
        ...(applier === undefined ? {} : { client: applier.client }),
        ...(extra.subject === undefined ? {} : { subject: extra.subject }),
        refs: {
          operationId: ctx.operationId,
          planId: ctx.plan.planId,
          planHash: ctx.plan.planHash,
        },
        ...(extra.reason === undefined ? {} : { reason: extra.reason }),
        changes: { ...changes, executor: WORKER_ACTOR.label },
        result: { status: 'succeeded', applyOutcome: 'applied' },
      },
      { clock: this.clock },
    )
  }

  /**
   * Runs one effect transaction; a refusal of a Control Store guard means nothing was applied.
   * Fenced (operations-engine.md §4.2): only the worker that holds the operation's lease writes,
   * and a takeover waits for the transaction. Otherwise a worker that lost its lease could give a
   * role after its successor recorded the operation as not applied.
   */
  protected async effect(
    ctx: ExecutionContext,
    fn: (tx: Tx) => Promise<boolean | NotWritten>,
  ): Promise<'applied' | 'not_applied' | 'unknown' | NotWritten> {
    try {
      const applied = await this.store.transaction(
        `auth.kind.${this.kind}`,
        async (tx) => (await leaseHeld(tx, ctx.operationId, ctx.leaseOwner)) && (await fn(tx)),
      )
      if (typeof applied === 'object') return applied
      return applied ? 'applied' : 'not_applied'
    } catch (error) {
      const state = sqlstate(error)
      if (
        state !== undefined &&
        (state.startsWith('EX') || state === '23505' || state === '23503')
      ) {
        return 'not_applied'
      }
      return 'unknown'
    }
  }
}

/**
 * Locks the identity a binding change concerns FOR UPDATE before the binding is written
 * (REV-BG N-7): the one lock order of every path that changes a person's access is the identity,
 * then the owner bindings, then sessions and grants. The frozen role-binding revision trigger
 * updates the identity after the binding; without this lock a binding change took binding ->
 * identity while an activation takes identity -> bindings (40P01).
 */
async function lockIdentityFirst(
  tx: Tx,
  of: { readonly identityId: string } | { readonly bindingId: string | null },
): Promise<void> {
  if ('identityId' in of) {
    await tx.query(
      'auth.kind.lock_identity',
      'SELECT 1 FROM auth.identities WHERE identity_id = $1 FOR UPDATE',
      [of.identityId],
    )
    return
  }
  await tx.query(
    'auth.kind.lock_identity_of_binding',
    `SELECT 1 FROM auth.identities
      WHERE identity_id = (SELECT b.identity_id FROM auth.role_bindings b WHERE b.binding_id = $1)
        FOR UPDATE`,
    [of.bindingId],
  )
}

/**
 * Locks the people a change of a partial administrator depends on, in the one order of their ids:
 * the person whose role changes, the one who gives or takes it, and those who approved. Their
 * roles cannot change between the check below and the write.
 */
async function lockPeopleOfPlan(tx: Tx, ctx: ExecutionContext, identityId: string): Promise<void> {
  await tx.query(
    'auth.kind.lock_people',
    `SELECT 1 FROM auth.identities
      WHERE identity_id = $1 OR identity_id = $2 OR identity_id IN (
            SELECT a.approver_identity_id FROM approvals.plan_approvals a WHERE a.operation_id = $3)
      ORDER BY identity_id FOR NO KEY UPDATE`,
    [identityId, ctx.plan.actor.identityId, ctx.operationId],
  )
}

/** A change that was not written, with its reason. */
interface NotWritten {
  readonly outcome: 'not_applied'
  readonly errorCode: 'GRANT_REVOKED' | 'PLAN_STALE'
  readonly detail: JsonObject
}

/** Why such a change was not written: the giver, an approver or the person changed since the apply. */
const REACH_LOST: NotWritten = {
  outcome: 'not_applied',
  errorCode: 'GRANT_REVOKED',
  detail: {},
}

/**
 * Whether the change of a partial administrator is still theirs to make, judged once more in the
 * transaction that writes it: everything the policy rule judges, and the approval from above.
 */
async function stillWithinReach(
  tx: Tx,
  ctx: ExecutionContext,
  change: AccessChange,
): Promise<boolean> {
  const giver = ctx.plan.actor.identityId
  if (!isId('idn', giver)) return false
  const facts = await computeAccessFacts(tx, giver, change)
  const held = facts?.['grantsNotHeld']
  return (
    facts !== undefined &&
    facts['insideReach'] === true &&
    facts['targetIsSelf'] === false &&
    facts['targetIsOwner'] === false &&
    facts['targetIsService'] === false &&
    facts['outlastsActor'] === false &&
    Array.isArray(held) &&
    held.length === 0 &&
    (await approvalsHold(tx, ctx.operationId, ctx.plan)) === undefined
  )
}

async function readIdentityState(q: Queryable, identityId: string): Promise<string | null> {
  const { rows } = await q.query(
    'auth.kind.binding_create.check',
    'SELECT state FROM auth.identities WHERE identity_id = $1',
    [identityId],
  )
  return rows[0]?.text('state') ?? null
}

/**
 * The state of the person the role was planned for. Somebody who set themselves up since then is
 * looked at again: the role needs a new plan (identity.md §9).
 */
function plannedIdentityState(plan: PlanRecord): 'invited' | 'active' | undefined {
  const expected = plan.body['expectedState']
  const state = isJsonObject(expected) ? expected['identityState'] : undefined
  return state === 'invited' || state === 'active' ? state : undefined
}

export class RoleBindingCreateKind extends AccessKind {
  readonly kind = 'access.role_binding.create'
  readonly actionClass = 'high'

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const content = roleBindingContent(plan)
    if (content === undefined) {
      return [{ binding: 'content', actual: 'invalid' }]
    }
    const state = await readIdentityState(this.store, content.identityId)
    const planned = plannedIdentityState(plan)
    const changed: ChangedBinding[] = []
    if (planned === undefined || state !== planned) {
      changed.push({
        binding: 'identityState',
        expected: planned ?? 'invited|active',
        actual: state,
      })
    }
    if (await activeBinding(this.store, content.identityId, content.roleId, content.scope)) {
      changed.push({ binding: 'bindingExists', expected: false, actual: true })
    }
    // A plan applied after the end it names would create a binding that never grants.
    if (content.expiresAt !== undefined) {
      const { rows: end } = await this.store.query(
        'auth.kind.binding_create.end',
        'SELECT $1::timestamptz > clock_timestamp() AS ahead',
        [content.expiresAt],
      )
      if (end[0]?.bool('ahead') !== true) {
        changed.push({ binding: 'expiresAt', expected: 'in the future', actual: 'passed' })
      }
    }
    return changed
  }

  async execute(ctx: ExecutionContext) {
    const content = roleBindingContent(ctx.plan)
    if (content === undefined) {
      return 'not_applied' as const
    }
    const { kind, id } = scopeColumns(content.scope)
    return this.effect(ctx, async (tx) => {
      // REV-BG N-7: the identity first, then the binding (the frozen revision trigger updates the
      // identity after the binding; an activation locks the identity before the bindings). The
      // sweep of a lapsed binding below runs after it, so it keeps the same order.
      if (isPartialRolePlan(ctx.plan)) {
        await lockPeopleOfPlan(tx, ctx, content.identityId)
        const change: AccessChange = { kind: 'role_binding.create', ...content }
        if (!(await stillWithinReach(tx, ctx, change))) return REACH_LOST
      } else {
        await lockIdentityFirst(tx, { identityId: content.identityId })
      }
      // Judged once more under the lock: the role is for the person as they were when it was planned.
      const identity = await readIdentityState(tx, content.identityId)
      if (identity === null || identity !== plannedIdentityState(ctx.plan)) {
        const detail = { changedBindings: ['identityState'] }
        return { outcome: 'not_applied', errorCode: 'PLAN_STALE', detail }
      }
      // A lapsed binding of the same identity, role and scope still holds the
      // one-active slot until the sweep marks it; mark it now (audited), so the
      // new binding can take its place (authorization.md §3.2).
      await expireLapsedBindings(tx, this.clock, {
        identityId: content.identityId,
        roleId: content.roleId,
        scopeKind: kind,
        scopeId: id,
      })
      await tx.query(
        'auth.kind.binding_create.insert',
        `INSERT INTO auth.role_bindings (binding_id, identity_id, role_id, scope_kind, scope_id, state, origin,
                                         created_by_operation_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'active', 'operation', $6, clock_timestamp(), $7::timestamptz)`,
        [
          content.bindingId,
          content.identityId,
          content.roleId,
          kind,
          id,
          ctx.operationId,
          content.expiresAt ?? null,
        ],
      )
      await this.audit(
        tx,
        ctx,
        {
          bindingId: content.bindingId,
          identityId: content.identityId,
          identityLabel: await identityAuditLabel(tx, content.identityId),
          roleId: content.roleId,
          scopeKind: kind,
          scopeId: id,
          expiresAt: content.expiresAt ?? null,
          ...(content.purpose === undefined ? {} : { purpose: content.purpose }),
        },
        { subject: await bindingAuditSubject(tx, kind, id), reason: content.reason },
      )
      return true
    })
  }

  async verify(ctx: ExecutionContext) {
    const content = roleBindingContent(ctx.plan)
    const { rows } = await this.store.query(
      'auth.kind.binding_create.verify',
      `SELECT 1 FROM auth.role_bindings WHERE binding_id = $1 AND state = 'active'
         AND created_by_operation_id = $2`,
      [content?.bindingId ?? null, ctx.operationId],
    )
    return rows.length === 1 ? ('passed' as const) : ('failed' as const)
  }

  async reconcile(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.binding_create.reconcile',
      'SELECT 1 FROM auth.role_bindings WHERE created_by_operation_id = $1',
      [ctx.operationId],
    )
    return rows.length > 0 ? ('applied' as const) : ('not_applied' as const)
  }

  auditSummary(plan: PlanRecord): JsonObject {
    const content = roleBindingContent(plan)
    return content === undefined ? {} : { roleId: content.roleId, scopeKind: content.scope.kind }
  }
}

export class RoleBindingDeleteKind extends AccessKind {
  readonly kind = 'access.role_binding.delete'
  readonly actionClass = 'high'

  #bindingId(plan: PlanRecord): RoleBindingId | undefined {
    const id = contentOf(plan)?.['bindingId']
    return isId('rlb', id) ? id : undefined
  }

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const bindingId = this.#bindingId(plan)
    const { rows } = await this.store.query(
      'auth.kind.binding_delete.check',
      'SELECT state FROM auth.role_bindings WHERE binding_id = $1',
      [bindingId ?? null],
    )
    const state = rows[0]?.text('state') ?? null
    return state === 'active'
      ? []
      : [{ binding: 'bindingState', expected: 'active', actual: state }]
  }

  async execute(ctx: ExecutionContext) {
    const bindingId = this.#bindingId(ctx.plan)
    return this.effect(ctx, async (tx) => {
      // REV-BG N-7: the identity of the binding first, then the binding (an owner removal racing
      // an activation waits for it, or the activation waits and then refuses).
      if (isPartialRolePlan(ctx.plan)) {
        const person = contentOf(ctx.plan)?.['identityId']
        if (bindingId === undefined || typeof person !== 'string') return false
        await lockPeopleOfPlan(tx, ctx, person)
        if (!(await stillWithinReach(tx, ctx, { kind: 'role_binding.delete', bindingId }))) {
          return REACH_LOST
        }
      } else {
        await lockIdentityFirst(tx, { bindingId: bindingId ?? null })
      }
      const { rows, rowCount } = await tx.query(
        'auth.kind.binding_delete.revoke',
        `UPDATE auth.role_bindings SET state = 'revoked', revoked_at = clock_timestamp(),
                revoke_reason = 'operation', revoked_by_operation_id = $2
          WHERE binding_id = $1 AND state = 'active'
          RETURNING identity_id, role_id, scope_kind, scope_id,
                    to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at`,
        [bindingId ?? null, ctx.operationId],
      )
      const row = rows[0]
      if (rowCount !== 1 || row === undefined) {
        return false
      }
      const identityId = row.text('identity_id')
      const scopeKind = row.text('scope_kind')
      const scopeId = row.textOrNull('scope_id')
      await this.audit(
        tx,
        ctx,
        {
          bindingId: bindingId ?? null,
          identityId,
          identityLabel: await identityAuditLabel(tx, identityId),
          roleId: row.text('role_id'),
          scopeKind,
          scopeId,
          expiresAt: row.textOrNull('expires_at'),
        },
        { subject: await bindingAuditSubject(tx, scopeKind, scopeId) },
      )
      return true
    })
  }

  async verify(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.binding_delete.verify',
      `SELECT 1 FROM auth.role_bindings WHERE binding_id = $1 AND state = 'revoked' AND revoked_by_operation_id = $2`,
      [this.#bindingId(ctx.plan) ?? null, ctx.operationId],
    )
    return rows.length === 1 ? ('passed' as const) : ('failed' as const)
  }

  async reconcile(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.binding_delete.reconcile',
      'SELECT 1 FROM auth.role_bindings WHERE revoked_by_operation_id = $1',
      [ctx.operationId],
    )
    return rows.length > 0 ? ('applied' as const) : ('not_applied' as const)
  }
}

export class PolicySettingsUpdateKind extends AccessKind {
  readonly kind = 'access.policy_settings.update'
  readonly actionClass = 'high'

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const content = policySettingsContent(plan)
    if (content === undefined) {
      return [{ binding: 'content', actual: 'invalid' }]
    }
    return this.#changed(this.store, plan, content)
  }

  /** What was changed since the plan: the setting itself, or the one of the installation above it. */
  async #changed(
    q: Queryable,
    plan: PlanRecord,
    content: NonNullable<ReturnType<typeof policySettingsContent>>,
  ): Promise<readonly ChangedBinding[]> {
    const changed: ChangedBinding[] = []
    const latest = await latestRevision(q, content.ruleId, content)
    if (latest.revision !== content.revision - 1) {
      changed.push({
        binding: 'settingsRevision',
        expected: content.revision - 1,
        actual: latest.revision,
      })
    }
    if (content.scopeKind === 'target') {
      const inherited = await latestRevision(q, content.ruleId)
      const expected = installationRevisionOf(plan)
      if (inherited.revision !== expected) {
        changed.push({
          binding: 'installationSettingsRevision',
          expected,
          actual: inherited.revision,
        })
      }
    }
    return changed
  }

  async execute(ctx: ExecutionContext) {
    const content = policySettingsContent(ctx.plan)
    if (content === undefined) {
      return 'not_applied' as const
    }
    return this.effect(ctx, async (tx) => {
      // Two changes of one rule take turns: neither is written on a state the other replaced.
      await tx.query(
        'auth.kind.policy_settings.lock',
        'SELECT pg_advisory_xact_lock($1::int, $2::int)',
        [EXDB_LOCK_NAMESPACE, lockKey2(`policy/rule-settings/${content.ruleId}`)],
      )
      const changed = (await this.#changed(tx, ctx.plan, content)).map((c) => c.binding)
      if (changed.length > 0) {
        const detail = { changedBindings: changed }
        return { outcome: 'not_applied', errorCode: 'PLAN_STALE', detail }
      }
      await tx.query(
        'auth.kind.policy_settings.insert',
        `INSERT INTO policy.rule_settings (scope_kind, scope_id, rule_id, revision, params, operation_id, created_by)
         VALUES ($5, $6, $1, $2, $3::jsonb, $4, current_user)`,
        [
          content.ruleId,
          content.revision,
          JSON.stringify(content.params),
          ctx.operationId,
          content.scopeKind,
          content.scopeId,
        ],
      )
      await this.audit(
        tx,
        ctx,
        {
          ruleId: content.ruleId,
          revision: content.revision,
          scopeKind: content.scopeKind,
          scopeId: content.scopeId,
        },
        { subject: await bindingAuditSubject(tx, content.scopeKind, content.scopeId) },
      )
      return true
    })
  }

  async verify(ctx: ExecutionContext) {
    const content = policySettingsContent(ctx.plan)
    const { rows } = await this.store.query(
      'auth.kind.policy_settings.verify',
      `SELECT 1 FROM policy.rule_settings WHERE rule_id = $1 AND revision = $2 AND operation_id = $3`,
      [content?.ruleId ?? null, content?.revision ?? null, ctx.operationId],
    )
    return rows.length === 1 ? ('passed' as const) : ('failed' as const)
  }

  async reconcile(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.policy_settings.reconcile',
      'SELECT 1 FROM policy.rule_settings WHERE operation_id = $1',
      [ctx.operationId],
    )
    return rows.length > 0 ? ('applied' as const) : ('not_applied' as const)
  }
}

export class IdentityEnableKind extends AccessKind {
  readonly kind = 'access.identity.enable'
  readonly actionClass = 'standard'

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const { rows } = await this.store.query(
      'auth.kind.identity_enable.check',
      'SELECT state FROM auth.identities WHERE identity_id = $1',
      [identityContent(plan) ?? null],
    )
    const state = rows[0]?.text('state') ?? null
    if (state !== 'disabled') {
      return [{ binding: 'identityState', expected: 'disabled', actual: state }]
    }
    // Nobody answers for the service account any more: it is enabled after somebody was named.
    const identityId = identityContent(plan)
    return identityId !== undefined &&
      !(await hasActiveResponsible(this.store, identityId as IdentityId))
      ? [{ binding: 'responsiblePerson', expected: 'active', actual: 'not_active' }]
      : []
  }

  async execute(ctx: ExecutionContext) {
    const identityId = identityContent(ctx.plan)
    return this.effect(ctx, async (tx) => {
      // Nobody names another responsible person from here on, so the one read now is the one held.
      await holdAccountability(tx)
      if (
        identityId === undefined ||
        !(await hasActiveResponsible(tx, identityId as IdentityId, { hold: true }))
      ) {
        return false
      }
      const { rowCount } = await tx.query(
        'auth.kind.identity_enable.update',
        `UPDATE auth.identities SET state = 'active' WHERE identity_id = $1 AND state = 'disabled'`,
        [identityId ?? null],
      )
      if (rowCount !== 1) {
        return false
      }
      await tx.query(
        'auth.kind.identity_enable.event',
        `INSERT INTO operations.operation_events (operation_id, kind, detail)
         VALUES ($1, 'step_finished', jsonb_build_object('step', 'identity_enabled'))`,
        [ctx.operationId],
      )
      await this.audit(tx, ctx, {
        identityId: identityId ?? null,
        identityLabel: identityId === undefined ? null : await identityAuditLabel(tx, identityId),
        from: 'disabled',
        to: 'active',
      })
      return true
    })
  }

  async verify(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.identity_enable.verify',
      `SELECT 1 FROM auth.identities WHERE identity_id = $1 AND state = 'active'`,
      [identityContent(ctx.plan) ?? null],
    )
    return rows.length === 1 ? ('passed' as const) : ('failed' as const)
  }

  async reconcile(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.identity_enable.reconcile',
      `SELECT 1 FROM operations.operation_events WHERE operation_id = $1 AND kind = 'step_finished'
         AND detail->>'step' = 'identity_enabled'`,
      [ctx.operationId],
    )
    return rows.length > 0 ? ('applied' as const) : ('not_applied' as const)
  }
}

/**
 * Erasure (identity.md §7, audit.md §6): sessions, links, factors,
 * external subjects, role bindings and the profile (display name and
 * picture) go; the identity row keeps only its
 * id, kind and pseudonymous label. Audit events keep the label. The last
 * owner can never be erased (Control Store guard).
 */
export class IdentityEraseKind extends AccessKind {
  readonly kind = 'access.identity.erase'
  readonly actionClass = 'critical'

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const { rows } = await this.store.query(
      'auth.kind.identity_erase.check',
      'SELECT state FROM auth.identities WHERE identity_id = $1',
      [identityContent(plan) ?? null],
    )
    const state = rows[0]?.text('state') ?? null
    if (state === null || state === 'erased') {
      return [{ binding: 'identityState', expected: 'not erased', actual: state }]
    }
    // A service account given to the person since planning: the erasure needs a new decision.
    const identityId = identityContent(plan)
    return identityId !== undefined && (await erasureBlocked(this.store, identityId as IdentityId))
      ? [{ binding: 'responsibilities', expected: 'none', actual: 'open' }]
      : []
  }

  async execute(ctx: ExecutionContext) {
    const identityId = identityContent(ctx.plan)
    if (identityId === undefined) {
      return 'not_applied' as const
    }
    return this.effect(ctx, async (tx) => {
      // Under these locks nobody can give the person another account (responsibilities.ts). A
      // refused erasure is committed as it is, so nothing is changed before this answer.
      await holdAccountability(tx)
      const person = await tx.query(
        'auth.kind.identity_erase.state',
        'SELECT state FROM auth.identities WHERE identity_id = $1 FOR UPDATE',
        [identityId],
      )
      const state = person.rows[0]?.text('state')
      if (state === undefined || (await erasureBlocked(tx, identityId as IdentityId))) {
        return false
      }
      // REV-BG N-5: the identity first (the common lock order), its break-glass grants ended and
      // its sign-out epoch raised before its sessions, bindings and factors change.
      await endBreakGlassOfIdentity(tx, identityId as IdentityId, 'identity_erased')
      const sessions = await tx.query(
        'auth.kind.identity_erase.sessions',
        `UPDATE auth.web_sessions SET revoked_at = clock_timestamp(), revoke_reason = 'identity_erased'
          WHERE identity_id = $1 AND revoked_at IS NULL`,
        [identityId],
      )
      await tx.query(
        'auth.kind.identity_erase.device_labels',
        // After revocation (the guard allows only this change on a revoked session);
        // the worker may not read device labels, so all are cleared.
        'UPDATE auth.web_sessions SET device_label = NULL WHERE identity_id = $1',
        [identityId],
      )
      await tx.query(
        'auth.kind.identity_erase.links',
        `UPDATE auth.capabilities SET invalidated_at = clock_timestamp()
          WHERE identity_id = $1 AND redeemed_at IS NULL AND invalidated_at IS NULL`,
        [identityId],
      )
      const bindings = await tx.query(
        'auth.kind.identity_erase.bindings',
        `UPDATE auth.role_bindings SET state = 'revoked', revoked_at = clock_timestamp(),
                revoke_reason = 'identity_erased'
          WHERE identity_id = $1 AND state = 'active'`,
        [identityId],
      )
      const factors = await tx.query(
        'auth.kind.identity_erase.factors',
        'DELETE FROM auth.factors WHERE identity_id = $1',
        [identityId],
      )
      await tx.query(
        'auth.kind.identity_erase.subjects',
        'DELETE FROM auth.external_subjects WHERE identity_id = $1',
        [identityId],
      )
      const { rowCount } = await tx.query(
        'auth.kind.identity_erase.identity',
        `UPDATE auth.identities SET state = 'erased', email = NULL, email_normalized = NULL,
                display_name = NULL, webauthn_user_handle = NULL, recovery_required = false,
                session_epoch = session_epoch + 1
          WHERE identity_id = $1 AND state <> 'erased'`,
        [identityId],
      )
      if (rowCount !== 1) {
        return false
      }
      // The profile (display name and picture, owner decision S10) goes with the identity;
      // the Control Store allows the delete only once the identity is erased.
      const profiles = await tx.query(
        'auth.kind.identity_erase.profile',
        'DELETE FROM profiles.identity_profiles WHERE identity_id = $1',
        [identityId],
      )
      await this.audit(tx, ctx, {
        identityId,
        identityLabel: await identityAuditLabel(tx, identityId),
        sessionsEnded: sessions.rowCount,
        bindingsRevoked: bindings.rowCount,
        factorsDeleted: factors.rowCount,
        profileDeleted: profiles.rowCount === 1,
      })
      return true
    })
  }

  async verify(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.identity_erase.verify',
      `SELECT (SELECT state FROM auth.identities WHERE identity_id = $1) = 'erased'
              AND NOT EXISTS (SELECT FROM auth.factors WHERE identity_id = $1)
              AND NOT EXISTS (SELECT FROM auth.role_bindings WHERE identity_id = $1 AND state = 'active')
              AND NOT EXISTS (SELECT FROM auth.web_sessions WHERE identity_id = $1 AND revoked_at IS NULL)
              AND NOT EXISTS (SELECT FROM profiles.identity_profiles WHERE identity_id = $1) AS ok`,
      [identityContent(ctx.plan) ?? null],
    )
    return rows[0]?.bool('ok') === true ? ('passed' as const) : ('failed' as const)
  }

  async reconcile(ctx: ExecutionContext) {
    const { rows } = await this.store.query(
      'auth.kind.identity_erase.reconcile',
      `SELECT state FROM auth.identities WHERE identity_id = $1`,
      [identityContent(ctx.plan) ?? null],
    )
    return rows[0]?.text('state') === 'erased' ? ('applied' as const) : ('not_applied' as const)
  }
}

/** The access kinds, bound to the worker's Control Store login. */
export function accessKinds(worker: ControlStore, clock: Clock): readonly OperationKind[] {
  return [
    new RoleBindingCreateKind(worker, clock),
    new RoleBindingDeleteKind(worker, clock),
    new PolicySettingsUpdateKind(worker, clock),
    new IdentityEnableKind(worker, clock),
    new IdentityEraseKind(worker, clock),
  ]
}
