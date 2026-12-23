import type { AccessReview, AccessReviewItem } from '@exponetdb/contracts'
import { isBuiltInRoleId } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { isId } from '@exponetdb/kernel'
import { bindingScope } from '../authorization/scope.ts'
import { AuthError } from '../errors.ts'
import { currentResponsibles } from '../oauth/responsible.ts'

/**
 * The access review ([authorization.md §3.3](../../../../exponetdb-docs/08-auth-and-security/authorization.md#33-access-review)):
 * every live role binding with where it reaches production, read at one
 * database instant per page. A binding reaches production when its scope is global, a
 * product or project with a production environment, a production environment,
 * or a production target; the covered targets are the live production
 * targets of the registry at that instant. Information only: authority is
 * always re-read by the engine. Per-binding use is not recorded.
 */
const UTC = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`

/** The review's keyset: bindings without an end first, then by binding id. */
const CURSOR_PREFIX = 'ar1_'

function encodeCursor(noEnd: boolean, bindingId: string): string {
  return CURSOR_PREFIX + Buffer.from(`${noEnd ? 1 : 0}:${bindingId}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string | undefined): { noEnd: number; bindingId: string } | null {
  if (cursor === undefined) return null
  const text = cursor.startsWith(CURSOR_PREFIX)
    ? Buffer.from(cursor.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8')
    : ''
  const match = /^([01]):(rlb_[0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(text)
  if (match === null) {
    throw new AuthError('VALIDATION_FAILED', {
      details: { errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }] },
    })
  }
  return { noEnd: Number(match[1]), bindingId: match[2] ?? '' }
}

/**
 * One page of the review in **one statement** (REV-ACC R-3): every row of a
 * page and its `observedAt` come from one snapshot. `limit + 1` rows are read,
 * so `nextCursor` says truthfully whether more exist (REV-ACC R-2); a later
 * page is its own instant, named by its own `observedAt`.
 */
export async function accessReview(
  q: Queryable,
  options: {
    readonly reach: 'production' | 'all'
    readonly limit: number
    readonly cursor?: string | undefined
  },
): Promise<AccessReview> {
  const after = decodeCursor(options.cursor)
  const responsibles = await currentResponsibles(q)
  const { rows } = await q.query(
    'auth.access_review',
    `WITH now AS (SELECT clock_timestamp() AS t),
     prod_targets AS (
       SELECT t.target_id, t.path, t.project_id, t.environment_id, p.product_id
         FROM registry.targets t JOIN registry.projects p ON p.project_id = t.project_id
        WHERE t.tier = 'prod' AND t.state <> 'decommissioned'),
     reviewed AS (
       SELECT b.binding_id, b.identity_id, b.role_id, b.scope_kind, b.scope_id, b.created_by_operation_id,
              to_char(b.created_at AT TIME ZONE 'UTC', ${UTC}) AS created_at,
              to_char(b.expires_at AT TIME ZONE 'UTC', ${UTC}) AS expires_at,
              i.kind AS identity_kind, i.label_number, i.display_name, i.state AS identity_state,
              o.actor_id AS granted_by, gi.kind AS granted_kind, gi.label_number AS granted_label,
              gi.display_name AS granted_name,
              CASE WHEN b.expires_at IS NULL THEN 1 ELSE 0 END AS no_end,
              EXISTS (SELECT FROM ${responsibles} r
                        JOIN auth.identities p ON p.identity_id = r.responsible_identity_id
                       WHERE r.identity_id = b.identity_id AND p.state <> 'active') AS no_responsible,
              CASE b.scope_kind
                WHEN 'global' THEN true
                WHEN 'product' THEN EXISTS (SELECT FROM registry.environments e
                                             WHERE e.product_id = b.scope_id AND e.tier = 'prod')
                WHEN 'project' THEN EXISTS (SELECT FROM registry.projects pj
                                              JOIN registry.environments e ON e.product_id = pj.product_id
                                             WHERE pj.project_id = b.scope_id AND e.tier = 'prod')
                WHEN 'environment' THEN EXISTS (SELECT FROM registry.environments e
                                                 WHERE e.environment_id = b.scope_id AND e.tier = 'prod')
                WHEN 'target' THEN EXISTS (SELECT FROM prod_targets pt WHERE pt.target_id = b.scope_id)
                ELSE false
              END AS reaches,
              (SELECT coalesce(array_agg(pt.path ORDER BY pt.path), '{}') FROM prod_targets pt
                WHERE b.scope_kind = 'global'
                   OR (b.scope_kind = 'product' AND pt.product_id = b.scope_id)
                   OR (b.scope_kind = 'project' AND pt.project_id = b.scope_id)
                   OR (b.scope_kind = 'environment' AND pt.environment_id = b.scope_id)
                   OR (b.scope_kind = 'target' AND pt.target_id = b.scope_id)) AS covered,
              CASE b.scope_kind
                WHEN 'target' THEN (SELECT t.path FROM registry.targets t WHERE t.target_id = b.scope_id)
                WHEN 'product' THEN (SELECT pr.slug FROM registry.products pr WHERE pr.product_id = b.scope_id)
                WHEN 'project' THEN (SELECT pr.slug || '/' || pj.slug FROM registry.projects pj
                                       JOIN registry.products pr ON pr.product_id = pj.product_id
                                      WHERE pj.project_id = b.scope_id)
                WHEN 'environment' THEN (SELECT pr.slug || '/' || e.slug FROM registry.environments e
                                           JOIN registry.products pr ON pr.product_id = e.product_id
                                          WHERE e.environment_id = b.scope_id)
              END AS scope_name
         FROM now, auth.role_bindings b
         JOIN auth.identities i ON i.identity_id = b.identity_id
         LEFT JOIN operations.operations o ON o.operation_id = b.created_by_operation_id
         LEFT JOIN auth.identities gi ON gi.identity_id = o.actor_id
        WHERE b.state = 'active' AND (b.expires_at IS NULL OR b.expires_at > now.t)
          AND i.state IN ('invited', 'active'))
     SELECT r.*, to_char(now.t AT TIME ZONE 'UTC', ${UTC}) AS observed_at
       FROM now LEFT JOIN reviewed r
         ON ($1 OR r.reaches)
        AND ($3::int IS NULL OR r.no_end < $3 OR (r.no_end = $3 AND r.binding_id > $4))
      ORDER BY r.no_end DESC NULLS LAST, r.binding_id
      LIMIT $2`,
    [options.reach === 'all', options.limit + 1, after?.noEnd ?? null, after?.bindingId ?? null],
  )
  const observedAt = rows[0]?.text('observed_at') ?? ''
  const found = rows.filter((row) => row.textOrNull('binding_id') !== null)
  const items: AccessReviewItem[] = []
  for (const row of found.slice(0, options.limit)) {
    const bindingId = row.text('binding_id')
    const identityId = row.text('identity_id')
    const roleId = row.text('role_id')
    const scope = bindingScope(row.text('scope_kind'), row.textOrNull('scope_id'))
    const operation = row.textOrNull('created_by_operation_id')
    const kind = row.text('identity_kind')
    const state = row.text('identity_state')
    const grantedBy = row.textOrNull('granted_by')
    const grantedKind = row.textOrNull('granted_kind')
    const grantedLabel = row.intOrNull('granted_label')
    if (
      !isId('rlb', bindingId) ||
      !isId('idn', identityId) ||
      !isBuiltInRoleId(roleId) ||
      scope === undefined ||
      (operation !== null && !isId('op', operation)) ||
      (kind !== 'human' && kind !== 'service') ||
      (state !== 'invited' && state !== 'active') ||
      (grantedBy !== null && !isId('idn', grantedBy))
    ) {
      throw new AuthError('INTERNAL')
    }
    const expiresAt = row.textOrNull('expires_at')
    const covered = row.textArray('covered')
    const flags: AccessReviewItem['flags'] = []
    if (expiresAt === null) flags.push('no_end')
    if (scope.kind === 'global') flags.push('global_scope')
    if (roleId === 'owner') flags.push('owner_role')
    if (kind === 'service') flags.push('service_account')
    if (row.bool('no_responsible')) flags.push('no_responsible_person')
    items.push({
      binding: {
        id: bindingId,
        identityId,
        roleId,
        scope,
        state: 'active',
        createdAt: row.text('created_at'),
        createdByOperationId: operation,
        revokedAt: null,
        expiresAt,
        endReason: null,
      },
      identity: {
        id: identityId,
        kind,
        label: `${kind} #${row.int('label_number')}`,
        displayName: row.textOrNull('display_name'),
        state,
      },
      scopeName: row.textOrNull('scope_name'),
      grantedBy: {
        identityId: grantedBy,
        label:
          grantedLabel === null || (grantedKind !== 'human' && grantedKind !== 'service')
            ? null
            : `${grantedKind} #${grantedLabel}`,
        displayName: row.textOrNull('granted_name'),
      },
      productionTargets: { count: covered.length, paths: covered.slice(0, 50) },
      lastUsedAt: null,
      lastUseRecorded: false,
      flags,
    })
  }
  const last = found[options.limit - 1]
  const nextCursor =
    found.length > options.limit && last !== undefined
      ? encodeCursor(last.int('no_end') === 1, last.text('binding_id'))
      : null
  return { items, observedAt, nextCursor }
}
