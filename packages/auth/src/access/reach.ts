import {
  type BindingScope,
  type BuiltInRoleId,
  isBuiltInRoleId,
  type Permission,
  type Responsibilities,
  roleNeedsApprovalAbove,
  rolePermissions,
} from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { type IdentityId, isId, type RoleBindingId } from '@exponetdb/kernel'
import { auditRequest } from '../audit.ts'
import {
  bindingScope,
  covers,
  type Grant,
  liveBinding,
  loadGrants,
  type SubjectChain,
  scopeColumns,
} from '../authorization/scope.ts'
import type { AuthDeps, RequestMeta } from '../deps.ts'
import { AuthError } from '../errors.ts'
import { countFailure } from '../failures.ts'
import { normalizeEmail } from '../identities.ts'
import { lockBuckets, lookupBuckets } from '../ratelimit.ts'

/**
 * Roles given by the administrator of one product or project
 * (authorization.md §3.4). A person whose `access.manage` comes from a role
 * that does not cover the installation gives and takes away roles only inside
 * the scope of that role, only roles whose every permission they hold there,
 * and never for longer than their own. Everything here reads the live
 * bindings and the registry; the policy rules decide.
 */

/** The registry chain of a binding scope: what covers it. Undefined when the registry does not know it. */
export async function scopeChain(
  q: Queryable,
  scope: BindingScope,
): Promise<SubjectChain | undefined> {
  if (scope.kind === 'global') return {}
  const { kind, id } = scopeColumns(scope)
  const { rows } = await q.query(
    'auth.reach.chain',
    `SELECT product_id, project_id, environment_id, target_id, tier FROM (
       SELECT 'product' AS kind, product_id AS id, product_id, NULL AS project_id,
              NULL AS environment_id, NULL AS target_id, NULL AS tier FROM registry.products
       UNION ALL SELECT 'project', project_id, product_id, project_id, NULL, NULL, NULL
         FROM registry.projects
       UNION ALL SELECT 'environment', environment_id, product_id, NULL, environment_id, NULL, tier
         FROM registry.environments
       UNION ALL SELECT 'target', t.target_id, j.product_id, t.project_id, t.environment_id, t.target_id, t.tier
         FROM registry.targets t JOIN registry.projects j ON j.project_id = t.project_id) s
      WHERE s.kind = $1 AND s.id = $2`,
    [kind, id],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  const chain: { -readonly [K in keyof SubjectChain]: SubjectChain[K] } = {}
  for (const [member, column] of [
    ['productId', 'product_id'],
    ['projectId', 'project_id'],
    ['environmentId', 'environment_id'],
    ['targetId', 'target_id'],
  ] as const) {
    const value = row.textOrNull(column)
    if (value !== null) chain[member] = value
  }
  const tier = row.textOrNull('tier')
  if (tier === 'prod' || tier === 'nonprod') chain.tier = tier
  return chain
}

/** The scope of a binding, live or not; undefined when there is none. */
export async function scopeOfBinding(
  q: Queryable,
  bindingId: RoleBindingId,
): Promise<BindingScope | undefined> {
  const { rows } = await q.query(
    'auth.reach.binding_scope',
    'SELECT scope_kind, scope_id FROM auth.role_bindings WHERE binding_id = $1',
    [bindingId],
  )
  const row = rows[0]
  return row === undefined
    ? undefined
    : bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
}

/** Whether these grants manage access for the whole installation. */
export function managesEverywhere(grants: readonly Grant[]): boolean {
  return grants.some((g) => g.permission === 'access.manage' && g.scope.kind === 'global')
}

/** Whether these grants manage access somewhere, but not for the whole installation. */
export function managesPartly(grants: readonly Grant[]): boolean {
  return !managesEverywhere(grants) && grants.some((g) => g.permission === 'access.manage')
}

const covering = (
  grants: readonly Grant[],
  permission: Permission,
  chain: SubjectChain,
): readonly Grant[] => grants.filter((g) => g.permission === permission && covers(g.scope, chain))

/** The permissions of a role that these grants do not hold at a scope covering the chain. */
export function permissionsNotHeld(
  grants: readonly Grant[],
  roleId: BuiltInRoleId,
  chain: SubjectChain,
): Permission[] {
  return rolePermissions(roleId).filter((p) => covering(grants, p, chain).length === 0)
}

/**
 * Until when the giver holds `access.manage` and every permission of the role at a scope covering
 * the chain: for each permission the longest of its grants, and of those the first to end. Null:
 * without an end.
 */
export function endOfReach(
  grants: readonly Grant[],
  roleId: BuiltInRoleId,
  chain: SubjectChain,
): string | null {
  let end: string | null = null
  for (const permission of ['access.manage' as const, ...rolePermissions(roleId)]) {
    const ends = covering(grants, permission, chain).map((g) => g.expiresAt ?? null)
    if (ends.length === 0 || ends.includes(null)) continue
    const longest = ends.reduce((a, b) => ((a ?? '') > (b ?? '') ? a : b), null)
    if (longest !== null && (end === null || longest < end)) end = longest
  }
  return end
}

/**
 * Whether somebody above the giver has to approve this role (authorization.md §3.4): a role that
 * manages access or approves, unless its scope is one database that is not production. A
 * database keeps its tier for its whole life; an environment, a project and a product can come
 * to hold a production database later, so they count as production from the start.
 */
export function needsApprovalAbove(
  roleId: BuiltInRoleId,
  scope: BindingScope,
  chain: SubjectChain | undefined,
): boolean {
  return roleNeedsApprovalAbove(roleId, scope.kind, chain?.tier ?? null)
}

/**
 * What an approver's role has to cover to be above everybody who gives roles through these
 * grants: one level more than the widest scope that manages access there. Undefined when the
 * grants manage no access there any more.
 */
export function chainAbove(
  grants: readonly Grant[],
  chain: SubjectChain,
): SubjectChain | undefined {
  const kinds = new Set(covering(grants, 'access.manage', chain).map((g) => g.scope.kind))
  if (kinds.size === 0) return undefined
  if (kinds.has('global') || kinds.has('product') || chain.productId === undefined) return {}
  if (kinds.has('project') || kinds.has('environment') || chain.projectId === undefined) {
    return { productId: chain.productId }
  }
  return { productId: chain.productId, projectId: chain.projectId }
}

// ----- the live roles of one scope -----

/** The chain of every binding `b`, as columns: product, project, environment and target. */
const CHAIN_JOINS = `
       LEFT JOIN registry.targets ct ON b.scope_kind = 'target' AND ct.target_id = b.scope_id
       LEFT JOIN registry.projects cj ON cj.project_id =
                 CASE b.scope_kind WHEN 'project' THEN b.scope_id WHEN 'target' THEN ct.project_id END
       LEFT JOIN registry.environments ce ON ce.environment_id =
                 CASE b.scope_kind WHEN 'environment' THEN b.scope_id WHEN 'target' THEN ct.environment_id END
       LEFT JOIN registry.products cp ON cp.product_id =
                 CASE b.scope_kind WHEN 'product' THEN b.scope_id
                                   ELSE coalesce(cj.product_id, ce.product_id) END`

/** Whether the binding lies inside the scope `($kind, $id)`: the scope itself or anything it covers. */
const inside = (kind: string, id: string): string =>
  `CASE ${kind}::text WHEN 'global' THEN true
        WHEN 'product' THEN cp.product_id = ${id}
        WHEN 'project' THEN cj.project_id = ${id}
        WHEN 'environment' THEN ce.environment_id = ${id}
        WHEN 'target' THEN ct.target_id = ${id} ELSE false END IS TRUE`

/** Whether a binding from above reaches something in the product or project `($kind, $id)`. */
const above = (kind: string, id: string): string =>
  `(b.scope_kind = 'global'
    OR (${kind}::text = 'project' AND (
          (b.scope_kind = 'product'
           AND b.scope_id = (SELECT p.product_id FROM registry.projects p WHERE p.project_id = ${id}))
       OR (b.scope_kind = 'environment'
           AND EXISTS (SELECT FROM registry.targets r WHERE r.project_id = ${id}
                          AND r.environment_id = b.scope_id AND r.state <> 'decommissioned')))))`

export interface GivenRole {
  readonly bindingId: RoleBindingId
  readonly identityId: IdentityId
  readonly identityLabel: string
  readonly roleId: string
  readonly scopeKind: string
  readonly scopeId: string | null
}

export const ROLES_GIVEN_SHOWN = 100

/** The live roles a person gave inside a scope, oldest first; one more than shown when there are more. */
export async function rolesGivenBy(
  q: Queryable,
  giver: IdentityId,
  scope: BindingScope,
): Promise<GivenRole[]> {
  const { kind, id } = scopeColumns(scope)
  const { rows } = await q.query(
    'auth.reach.given_by',
    `SELECT b.binding_id, b.identity_id, b.role_id, b.scope_kind, b.scope_id, i.kind, i.label_number
       FROM auth.role_bindings b
       JOIN operations.operations o ON o.operation_id = b.created_by_operation_id
       JOIN auth.identities i ON i.identity_id = b.identity_id ${CHAIN_JOINS}
      WHERE o.actor_id = $1 AND ${liveBinding('b')} AND ${inside('$2', '$3')}
      ORDER BY b.binding_id LIMIT ${ROLES_GIVEN_SHOWN + 1}`,
    [giver, kind, id],
  )
  return rows.map((row) => {
    const bindingId = row.text('binding_id')
    const identityId = row.text('identity_id')
    if (!isId('rlb', bindingId) || !isId('idn', identityId)) throw new AuthError('INTERNAL')
    return {
      bindingId,
      identityId,
      identityLabel: `${row.text('kind')} #${row.int('label_number')}`,
      roleId: row.text('role_id'),
      scopeKind: row.text('scope_kind'),
      scopeId: row.textOrNull('scope_id'),
    }
  })
}

/**
 * Every live role a person gave to somebody else who is not disabled, newest first: what stays when
 * the person goes (identity.md §7). At most `ROLES_GIVEN_SHOWN` of them, with the whole number.
 */
export async function rolesLeftBehind(
  q: Queryable,
  giver: IdentityId,
): Promise<Responsibilities['rolesGiven']> {
  const { rows } = await q.query(
    'auth.reach.left_behind',
    `SELECT b.binding_id, b.identity_id, b.role_id, b.scope_kind, b.scope_id,
            to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            to_char(b.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
            i.kind, i.label_number, i.display_name,
            CASE b.scope_kind WHEN 'target' THEN ct.path
                              WHEN 'product' THEN cp.slug
                              WHEN 'project' THEN cp.slug || '/' || cj.slug
                              WHEN 'environment' THEN cp.slug || '/' || ce.slug END AS scope_name,
            (count(*) OVER ())::int AS total
       FROM auth.role_bindings b
       JOIN operations.operations o ON o.operation_id = b.created_by_operation_id
       JOIN auth.identities i ON i.identity_id = b.identity_id ${CHAIN_JOINS}
      WHERE o.actor_id = $1 AND b.identity_id <> $1 AND i.state IN ('invited', 'active')
        AND ${liveBinding('b')}
      ORDER BY b.created_at DESC, b.binding_id DESC LIMIT ${ROLES_GIVEN_SHOWN}`,
    [giver],
  )
  return {
    total: rows[0]?.int('total') ?? 0,
    items: rows.map((row) => {
      const bindingId = row.text('binding_id')
      const identityId = row.text('identity_id')
      const roleId = row.text('role_id')
      const kind = row.text('kind')
      const scope = bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
      if (
        !isId('rlb', bindingId) ||
        !isId('idn', identityId) ||
        !isBuiltInRoleId(roleId) ||
        (kind !== 'human' && kind !== 'service') ||
        scope === undefined
      ) {
        throw new AuthError('INTERNAL')
      }
      return {
        bindingId,
        identityId,
        kind,
        label: `${kind} #${row.int('label_number')}`,
        displayName: row.textOrNull('display_name'),
        roleId,
        scope,
        scopeName: row.textOrNull('scope_name'),
        createdAt: row.text('created_at'),
        expiresAt: row.textOrNull('expires_at'),
      }
    }),
  }
}

/** Whether the person has a live role that reaches something in the scope, and is active. */
export async function isActiveMember(
  q: Queryable,
  identityId: IdentityId,
  scope: BindingScope,
): Promise<boolean> {
  const chain = await scopeChain(q, scope)
  if (chain === undefined) return false
  const { kind, id } = scopeColumns(scope)
  const { rows } = await q.query(
    'auth.reach.member',
    `SELECT b.scope_kind, b.scope_id, ${inside('$2', '$3')} AS inside
       FROM auth.role_bindings b JOIN auth.identities i ON i.identity_id = b.identity_id ${CHAIN_JOINS}
      WHERE b.identity_id = $1 AND i.state = 'active' AND ${liveBinding('b')}`,
    [identityId, kind, id],
  )
  return rows.some((row) => {
    const held = bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
    return row.bool('inside') || (held !== undefined && covers(held, chain))
  })
}

/** The active person with exactly this address, or undefined: unknown, invited and disabled look the same. */
export async function activePersonByEmail(
  q: Queryable,
  normalizedEmail: string,
): Promise<IdentityId | undefined> {
  const { rows } = await q.query(
    'auth.reach.by_email',
    `SELECT identity_id FROM auth.identities
      WHERE email_normalized = $1 AND kind = 'human' AND state = 'active'`,
    [normalizedEmail],
  )
  const id = rows[0]?.text('identity_id')
  return isId('idn', id) ? id : undefined
}

/**
 * The person an exact address names, for giving them a role. The buckets' rows stay
 * locked from the check to the count, so a burst of guesses cannot pass the check together. Everything else is one path: an unknown address and
 * that of an invited or disabled person do the same work and get the same answer. It commits on
 * its own: the refusal must not take the count back.
 */
export async function lookUpPerson(
  deps: AuthDeps,
  identityId: IdentityId,
  meta: RequestMeta,
  email: string,
): Promise<IdentityId> {
  const buckets = await lookupBuckets(deps.keys, identityId, meta.clientIp)
  const request = await auditRequest(deps.keys, meta)
  const found = await deps.store.transaction('auth.person_lookup', async (tx) => {
    const wait = await lockBuckets(tx, buckets)
    if (wait > 0) return { wait }
    const person = await activePersonByEmail(tx, normalizeEmail(email))
    if (person === undefined) await countFailure(tx, deps, request, 'access.person_lookup', buckets)
    return { wait: 0, person }
  })
  if (found.wait > 0) {
    throw Object.assign(new AuthError('RATE_LIMITED'), { retryAfterSeconds: found.wait })
  }
  if (found.person === undefined) throw new AuthError('NOT_FOUND')
  return found.person
}

/** Why the caller cannot take a role away here, or null when they can plan it. */
export type RemovalHindrance = 'own' | 'owner' | 'above' | 'service_account' | 'beyond_own_role'

export interface ScopeRole {
  readonly bindingId: RoleBindingId
  readonly identity: {
    readonly id: IdentityId
    readonly kind: 'human' | 'service'
    readonly label: string
    readonly displayName: string | null
    readonly state: string
  }
  readonly roleId: string
  readonly scope: BindingScope
  /** The slugs of the scope, joined: `shop`, `shop/api`, `shop/api/staging`; null for the installation. */
  readonly scopeName: string | null
  readonly expiresAt: string | null
  readonly givenAbove: boolean
  readonly givenBy: {
    readonly identityId: IdentityId
    readonly label: string
    readonly displayName: string | null
    /** The person could still give roles at this scope. */
    readonly stillManages: boolean
  } | null
  readonly cannotRemove: RemovalHindrance | null
}

const CURSOR = 'sr1_'

/**
 * Every live role that reaches something in one product or project: those bound inside it and,
 * marked, those from above. No email address; no person without a role there.
 */
export async function pageScopeRoles(
  q: Queryable,
  caller: IdentityId,
  scope: Extract<BindingScope, { kind: 'product' | 'project' }>,
  page: { readonly limit: number; readonly cursor?: string | undefined },
): Promise<{ items: ScopeRole[]; nextCursor: string | null }> {
  const after = page.cursor?.startsWith(CURSOR) ? page.cursor.slice(CURSOR.length) : null
  if (page.cursor !== undefined && !isId('rlb', after)) {
    throw new AuthError('VALIDATION_FAILED', {
      details: { errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }] },
    })
  }
  const { kind, id } = scopeColumns(scope)
  const { rows } = await q.query(
    'auth.reach.page',
    `SELECT b.binding_id, b.identity_id, b.role_id, b.scope_kind, b.scope_id,
            to_char(b.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
            i.kind, i.label_number, i.display_name, i.state,
            EXISTS (SELECT FROM auth.role_bindings w WHERE w.identity_id = b.identity_id
                       AND w.role_id = 'owner' AND w.state = 'active') AS is_owner,
            CASE b.scope_kind WHEN 'target' THEN ct.path
                 WHEN 'environment' THEN cp.slug || '/' || ce.slug
                 WHEN 'project' THEN cp.slug || '/' || cj.slug
                 WHEN 'product' THEN cp.slug END AS scope_name,
            ${inside('$1', '$2')} AS inside,
            g.identity_id AS giver_id, g.kind AS giver_kind, g.label_number AS giver_number,
            g.display_name AS giver_name
       FROM auth.role_bindings b
       JOIN auth.identities i ON i.identity_id = b.identity_id ${CHAIN_JOINS}
       LEFT JOIN operations.operations o ON o.operation_id = b.created_by_operation_id
       LEFT JOIN auth.identities g ON g.identity_id = o.actor_id
      WHERE ${liveBinding('b')} AND i.state <> 'erased' AND (${inside('$1', '$2')} OR ${above('$1', '$2')})
        AND ($3::text IS NULL OR b.binding_id > $3)
      ORDER BY b.binding_id LIMIT $4`,
    [kind, id, after, page.limit + 1],
  )
  const own = await loadGrants(q, caller)
  const partly = managesPartly(own)
  const callerIsOwner = own.some((g) => g.roleId === 'owner' && g.scope.kind === 'global')
  const givers = new Map<IdentityId, readonly Grant[]>()
  const items: ScopeRole[] = []
  for (const row of rows.slice(0, page.limit)) {
    const bindingId = row.text('binding_id')
    const identityId = row.text('identity_id')
    const held = bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
    const identityKind = row.text('kind')
    const roleId = row.text('role_id')
    if (
      !isId('rlb', bindingId) ||
      !isId('idn', identityId) ||
      held === undefined ||
      (identityKind !== 'human' && identityKind !== 'service')
    ) {
      throw new AuthError('INTERNAL')
    }
    const chain = (await scopeChain(q, held)) ?? {}
    const giverId = row.textOrNull('giver_id')
    let givenBy: ScopeRole['givenBy'] = null
    if (isId('idn', giverId)) {
      let grants = givers.get(giverId)
      if (grants === undefined) {
        grants = await loadGrants(q, giverId)
        givers.set(giverId, grants)
      }
      givenBy = {
        identityId: giverId,
        label: `${row.text('giver_kind')} #${row.int('giver_number')}`,
        displayName: row.textOrNull('giver_name'),
        stillManages: covering(grants, 'access.manage', chain).length > 0,
      }
    }
    const inScope = row.bool('inside')
    items.push({
      bindingId,
      identity: {
        id: identityId,
        kind: identityKind,
        label: `${identityKind} #${row.int('label_number')}`,
        displayName: row.textOrNull('display_name'),
        state: row.text('state'),
      },
      roleId,
      scope: held,
      scopeName: row.textOrNull('scope_name'),
      expiresAt: row.textOrNull('expires_at'),
      givenAbove: !inScope,
      givenBy,
      cannotRemove: hindrance(),
    })

    function hindrance(): RemovalHindrance | null {
      if (identityId === caller && partly) return 'own'
      if (row.bool('is_owner') && !callerIsOwner) return 'owner'
      if (covering(own, 'access.manage', chain).length === 0) return 'above'
      if (!partly) return null
      if (identityKind === 'service') return 'service_account'
      return permissionsNotHeld(own, roleId as BuiltInRoleId, chain).length > 0
        ? 'beyond_own_role'
        : null
    }
  }
  const last = items.at(-1)
  return {
    items,
    nextCursor:
      rows.length > page.limit && last !== undefined ? `${CURSOR}${last.bindingId}` : null,
  }
}
