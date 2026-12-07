import {
  type ApprovalRulesView,
  BUILT_IN_ROLE_IDS,
  BUILT_IN_ROLES,
  type BuiltInRoleId,
  type EffectivePermission,
  isBuiltInRoleId,
  type Me,
  type PolicySettingsView,
  type RoleBindingView,
} from '@exponetdb/contracts'
import type { Queryable, Row } from '@exponetdb/control-store'
import { type IdentityId, isId } from '@exponetdb/kernel'
import { readPolicySettings } from '@exponetdb/operations'
import { type Rule, type RuleRegistry, resolveParams, type SettingRow } from '@exponetdb/policy'
import { bindingScope, type Grant, liveBinding, loadGrants } from '../authorization/scope.ts'
import { AuthError } from '../errors.ts'
import { readIdentity } from '../identities.ts'
import { type SessionContext, sessionView } from '../sessions.ts'
import { identityView } from './identities.ts'

/**
 * Read views of the access state (resources.md "Access"). They show
 * information, never authority: authorization always re-reads the live
 * bindings.
 */
export function roleView(roleId: BuiltInRoleId) {
  const role = BUILT_IN_ROLES[roleId]
  return {
    id: roleId,
    title: role.title,
    intendedFor: role.intendedFor,
    builtIn: true as const,
    permissions: [...role.permissions],
  }
}

export function listRoles() {
  return BUILT_IN_ROLE_IDS.map(roleView)
}

/**
 * The columns of a binding view. A binding past its end reads as revoked (reason
 * `expired`, ended at its end) from that instant on, before the worker's sweep
 * marks it (authorization.md §3.2).
 */
const BINDING_COLUMNS = `SELECT binding_id, identity_id, role_id, scope_kind, scope_id, created_by_operation_id,
            CASE WHEN ${liveBinding('b')} THEN 'active' ELSE 'revoked' END AS state,
            CASE WHEN b.state = 'revoked' THEN b.revoke_reason
                 WHEN b.expires_at <= clock_timestamp() THEN 'expired' END AS end_reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            to_char(CASE WHEN b.revoke_reason = 'expired' OR (b.state = 'active' AND b.expires_at <= clock_timestamp())
                         THEN b.expires_at ELSE b.revoked_at END
                    AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS revoked_at,
            to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
            CASE b.scope_kind
              WHEN 'target' THEN (SELECT t.path FROM registry.targets t WHERE t.target_id = b.scope_id)
              WHEN 'product' THEN (SELECT pr.slug FROM registry.products pr WHERE pr.product_id = b.scope_id)
              WHEN 'project' THEN (SELECT pr.slug || '/' || pj.slug FROM registry.projects pj
                                     JOIN registry.products pr ON pr.product_id = pj.product_id
                                    WHERE pj.project_id = b.scope_id)
              WHEN 'environment' THEN (SELECT pr.slug || '/' || e.slug FROM registry.environments e
                                         JOIN registry.products pr ON pr.product_id = e.product_id
                                        WHERE e.environment_id = b.scope_id)
            END AS scope_name`

function bindingFromRow(row: Row): RoleBindingView {
  const id = row.text('binding_id')
  const identityId = row.text('identity_id')
  const roleId = row.text('role_id')
  const scope = bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
  const state = row.text('state')
  const operation = row.textOrNull('created_by_operation_id')
  const endReason = row.textOrNull('end_reason')
  if (
    !isId('rlb', id) ||
    !isId('idn', identityId) ||
    !isBuiltInRoleId(roleId) ||
    scope === undefined ||
    (state !== 'active' && state !== 'revoked') ||
    (operation !== null && !isId('op', operation)) ||
    (endReason !== null &&
      endReason !== 'operation' &&
      endReason !== 'identity_erased' &&
      endReason !== 'expired')
  ) {
    throw new AuthError('INTERNAL')
  }
  return {
    id,
    identityId,
    roleId,
    scope,
    state,
    createdAt: row.text('created_at'),
    createdByOperationId: operation,
    revokedAt: row.textOrNull('revoked_at'),
    expiresAt: row.textOrNull('expires_at'),
    endReason: state === 'active' ? null : endReason,
    // Round 2 (UXT-3 N-4, N-5): the scope's registry name; null for global or an unknown id.
    scopeName: row.textOrNull('scope_name'),
  }
}

export async function listRoleBindings(
  q: Queryable,
  filter: { readonly identityId?: IdentityId; readonly includeRevoked?: boolean } = {},
): Promise<RoleBindingView[]> {
  const { rows } = await q.query(
    'auth.bindings.list',
    `${BINDING_COLUMNS}
       FROM auth.role_bindings b
      WHERE ($1::text IS NULL OR identity_id = $1) AND ($2 OR ${liveBinding('b')})
      ORDER BY created_at, binding_id`,
    [filter.identityId ?? null, filter.includeRevoked === true],
  )
  return rows.map(bindingFromRow)
}

const BINDING_CURSOR = 'rb1_'

/**
 * One page of role bindings for `GET /role-bindings` (REV-ACC round 5): the
 * state filter runs in SQL (live, or ended), `limit + 1` rows are read in
 * (created_at, binding_id) order, and `nextCursor` is set exactly when more
 * exist. A foreign cursor is `VALIDATION_FAILED`.
 */
export async function pageRoleBindings(
  q: Queryable,
  filter: {
    readonly identityId?: IdentityId | undefined
    readonly state: 'active' | 'revoked'
    readonly limit: number
    readonly cursor?: string | undefined
  },
): Promise<{ items: RoleBindingView[]; nextCursor: string | null }> {
  let after: { createdAt: string; bindingId: string } | null = null
  if (filter.cursor !== undefined) {
    const text = filter.cursor.startsWith(BINDING_CURSOR)
      ? Buffer.from(filter.cursor.slice(BINDING_CURSOR.length), 'base64url').toString('utf8')
      : ''
    const match =
      /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|(rlb_[0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(
        text,
      )
    if (match === null) {
      throw new AuthError('VALIDATION_FAILED', {
        details: { errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }] },
      })
    }
    after = { createdAt: match[1] ?? '', bindingId: match[2] ?? '' }
  }
  const { rows } = await q.query(
    'auth.bindings.page',
    `${BINDING_COLUMNS}
       FROM auth.role_bindings b
      WHERE ($1::text IS NULL OR identity_id = $1)
        AND (CASE WHEN $2 = 'active' THEN ${liveBinding('b')} ELSE NOT (${liveBinding('b')}) END)
        AND ($3::timestamptz IS NULL OR (b.created_at, b.binding_id) > ($3::timestamptz, $4))
      ORDER BY b.created_at, b.binding_id
      LIMIT $5`,
    [
      filter.identityId ?? null,
      filter.state,
      after?.createdAt ?? null,
      after?.bindingId ?? null,
      filter.limit + 1,
    ],
  )
  const items = rows.slice(0, filter.limit).map(bindingFromRow)
  const last = items.at(-1)
  const nextCursor =
    rows.length > filter.limit && last !== undefined
      ? BINDING_CURSOR + Buffer.from(`${last.createdAt}|${last.id}`, 'utf8').toString('base64url')
      : null
  return { items, nextCursor }
}

/**
 * The caller's own bindings that ended in the last 7 days on the database
 * clock (expired, removed or ended by erasure), newest end first, at most 50,
 * bounded in SQL (REV-ACC R-18).
 */
export async function recentlyEndedBindings(
  q: Queryable,
  identityId: IdentityId,
): Promise<RoleBindingView[]> {
  const { rows } = await q.query(
    'auth.bindings.recently_ended',
    `${BINDING_COLUMNS}
       FROM auth.role_bindings b
      WHERE identity_id = $1 AND NOT (${liveBinding('b')})
        AND coalesce(CASE WHEN b.state = 'active' OR b.revoke_reason = 'expired' THEN b.expires_at END,
                     b.revoked_at) >= clock_timestamp() - interval '7 days'
      ORDER BY coalesce(CASE WHEN b.state = 'active' OR b.revoke_reason = 'expired' THEN b.expires_at END,
                        b.revoked_at) DESC, b.binding_id DESC
      LIMIT 50`,
    [identityId],
  )
  return rows.map(bindingFromRow)
}

/** Which permission holds at which scopes, from the live grants (information only). */
export function effectivePermissions(grants: readonly Grant[]): EffectivePermission[] {
  const byPermission = new Map<string, EffectivePermission>()
  for (const grant of grants) {
    const entry = byPermission.get(grant.permission) ?? { permission: grant.permission, scopes: [] }
    const known = entry.scopes.some((s) => JSON.stringify(s) === JSON.stringify(grant.scope))
    byPermission.set(
      grant.permission,
      known ? entry : { ...entry, scopes: [...entry.scopes, grant.scope] },
    )
  }
  return [...byPermission.values()].sort((a, b) => (a.permission < b.permission ? -1 : 1))
}

export async function me(q: Queryable, session: SessionContext): Promise<Me> {
  const identity = await readIdentity(q, session.identityId)
  if (identity === undefined) {
    throw new AuthError('SESSION_EXPIRED')
  }
  return {
    identity: await identityView(q, identity),
    session: sessionView(session, session.sessionId),
    bindings: await listRoleBindings(q, { identityId: session.identityId }),
    // UXT-3 N-4, UXT-4 N2: the caller's own access that ended in the last 7 days, so a page can
    // say it ended instead of "not found" (bounded in SQL, REV-ACC R-18).
    recentlyEnded: await recentlyEndedBindings(q, session.identityId),
    effectivePermissions: effectivePermissions(await loadGrants(q, session.identityId)),
  }
}

export async function policySettingsView(
  q: Queryable,
  registry: RuleRegistry,
  ruleIds: readonly string[],
  caller?: { readonly identityId: IdentityId | null },
): Promise<PolicySettingsView> {
  const settings = await readPolicySettings(q, {})
  const approvals =
    caller === undefined
      ? undefined
      : await approvalRules(q, registry, ruleIds, settings, caller.identityId)
  const { rows } = await q.query(
    'auth.policy_settings.rows',
    `SELECT rule_id, revision, operation_id,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
       FROM policy.rule_settings WHERE scope_kind = 'installation'`,
  )
  const meta = new Map(rows.map((r) => [`${r.text('rule_id')}#${r.int('revision')}`, r] as const))
  return {
    rules: ruleIds.flatMap((id) => {
      const rule = registry.get(id)
      if (rule === undefined) {
        return []
      }
      return [
        {
          id: rule.id,
          version: rule.version,
          description: rule.description,
          appliesTo: [...rule.appliesTo],
          severity: rule.severity,
          defaults: rule.defaults,
          settings: settings
            .filter((s) => s.ruleId === rule.id)
            .map((s) => {
              const row = meta.get(`${s.ruleId}#${s.revision}`)
              const operationId = row?.textOrNull('operation_id') ?? null
              return {
                scopeKind: s.scopeKind,
                scopeId: s.scopeId,
                revision: s.revision,
                params: s.params,
                createdAt: row?.text('created_at') ?? '',
                operationId: isId('op', operationId) ? operationId : null,
              }
            }),
        },
      ]
    }),
    ...(approvals === undefined ? {} : { approvals }),
  }
}

/**
 * The approval rules in effect at the installation (maturation F-10): who may
 * approve (the roles holding `plans.approve`), the self-approval rule's
 * effective parameters, every `require` rule's approval count, and who may
 * change them (tighten: `policy.manage`; loosen: an owner, `access.policy-safety`).
 */
async function approvalRules(
  q: Queryable,
  registry: RuleRegistry,
  ruleIds: readonly string[],
  settings: readonly SettingRow[],
  callerId: IdentityId | null,
): Promise<ApprovalRulesView> {
  const installation = settings.filter((s) => s.scopeKind === 'installation')
  const effective = (rule: Rule) => {
    const resolved = resolveParams(rule, installation, {})
    if (!resolved.ok) throw new AuthError('CONTROL_PLANE_DEGRADED')
    const own = installation.filter((s) => s.ruleId === rule.id)
    const revision = own.reduce<number | null>(
      (max, s) => (max === null || s.revision > max ? s.revision : max),
      null,
    )
    return { params: resolved.value, revision }
  }
  const { rows } = await q.query(
    'auth.approval_rules.overrides',
    `SELECT rule_id, count(DISTINCT scope_id)::int AS n FROM policy.rule_settings
      WHERE scope_kind = 'target' GROUP BY rule_id`,
  )
  const overrides = new Map(rows.map((r) => [r.text('rule_id'), r.int('n')] as const))
  const self = registry.get('approval.self-approval')
  if (self === undefined) throw new AuthError('INTERNAL')
  const selfParams = effective(self)
  const allowed = selfParams.params['allowed']
  const cooling = selfParams.params['criticalCoolingSeconds']
  const requirements: ApprovalRulesView['requirements'] = []
  for (const id of ruleIds) {
    const rule = registry.get(id)
    if (rule === undefined || rule.severity !== 'require') continue
    const { params, revision } = effective(rule)
    const approvals = rule
      .requirements(params)
      .reduce((n, r) => (r.kind === 'approval' ? Math.max(n, r.count) : n), 0)
    requirements.push({
      ruleId: rule.id,
      description: rule.description,
      appliesTo: [...rule.appliesTo],
      approvals,
      source: revision === null ? 'default' : 'setting',
      targetOverrides: overrides.get(rule.id) ?? 0,
    })
  }
  const callerIsOwner =
    callerId === null
      ? false
      : (
          await q.query(
            'auth.approval_rules.owner',
            `SELECT 1 FROM auth.role_bindings b JOIN auth.identities i USING (identity_id)
              WHERE b.identity_id = $1 AND b.role_id = 'owner' AND b.scope_kind = 'global'
                AND b.state = 'active' AND i.state = 'active'`,
            [callerId],
          )
        ).rows.length > 0
  return {
    approvers: {
      permission: 'plans.approve',
      roles: BUILT_IN_ROLE_IDS.filter((r) =>
        (BUILT_IN_ROLES[r].permissions as readonly string[]).includes('plans.approve'),
      ),
      humanOnly: true,
    },
    selfApproval: {
      ruleId: 'approval.self-approval',
      allowed: allowed === true,
      criticalCoolingSeconds: typeof cooling === 'number' && cooling >= 0 ? cooling : 0,
      source: selfParams.revision === null ? 'default' : 'setting',
      revision: selfParams.revision,
    },
    requirements,
    changeBy: {
      planKind: 'access.policy_settings.update',
      tighten: 'policy.manage',
      loosen: 'owner',
      callerIsOwner,
    },
  }
}

/**
 * Startup check: the role matrix stored in the Control Store equals the
 * literal matrix of this release. A difference refuses to start, so no
 * process ever authorizes with a matrix that was not reviewed.
 */
export async function checkRoleCatalog(q: Queryable): Promise<void> {
  const { rows } = await q.query(
    'auth.roles.catalog',
    'SELECT role_id, permission FROM auth.role_permissions ORDER BY role_id, permission',
  )
  const stored = rows.map((r) => `${r.text('role_id')}:${r.text('permission')}`).sort()
  const expected = BUILT_IN_ROLE_IDS.flatMap((role) =>
    BUILT_IN_ROLES[role].permissions.map((p) => `${role}:${p}`),
  ).sort()
  if (stored.length !== expected.length || stored.some((v, i) => v !== expected[i])) {
    throw new AuthError('role_catalog_mismatch')
  }
}
