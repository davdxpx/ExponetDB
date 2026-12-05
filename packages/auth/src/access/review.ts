import type { AccessReview, AccessReviewItem } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { isId } from '@exponetdb/kernel'
import { liveBinding } from '../authorization/scope.ts'
import { AuthError } from '../errors.ts'
import { listRoleBindings } from './views.ts'

/**
 * The access review ([authorization.md §3.3](../../../../exponetdb-docs/08-auth-and-security/authorization.md#33-access-review)):
 * every live role binding with where it reaches production, read at one
 * database instant. A binding reaches production when its scope is global, a
 * product or project with a production environment, a production environment,
 * or a production target; the covered targets are the live production
 * targets of the registry at that instant. Information only: authority is
 * always re-read by the engine. Per-binding use is not recorded.
 */
const UTC = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`

export async function accessReview(
  q: Queryable,
  options: { readonly reach: 'production' | 'all'; readonly limit: number },
): Promise<AccessReview> {
  const { rows } = await q.query(
    'auth.access_review',
    `WITH prod_targets AS (
       SELECT t.target_id, t.path, t.project_id, t.environment_id, p.product_id
         FROM registry.targets t JOIN registry.projects p ON p.project_id = t.project_id
        WHERE t.tier = 'prod' AND t.state <> 'decommissioned'),
     reviewed AS (
       SELECT b.binding_id, b.identity_id, b.role_id, b.scope_kind, b.scope_id,
              i.kind AS identity_kind, i.label_number, i.display_name, i.state AS identity_state,
              o.actor_id AS granted_by, gi.kind AS granted_kind, gi.label_number AS granted_label,
              b.expires_at IS NULL AS no_end,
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
         FROM auth.role_bindings b
         JOIN auth.identities i ON i.identity_id = b.identity_id
         LEFT JOIN operations.operations o ON o.operation_id = b.created_by_operation_id
         LEFT JOIN auth.identities gi ON gi.identity_id = o.actor_id
        WHERE ${liveBinding('b')} AND i.state IN ('invited', 'active'))
     SELECT r.*, to_char(clock_timestamp() AT TIME ZONE 'UTC', ${UTC}) AS observed_at
       FROM reviewed r
      WHERE $1 OR r.reaches
      ORDER BY r.no_end DESC, r.binding_id
      LIMIT $2`,
    [options.reach === 'all', options.limit],
  )
  const views = new Map((await listRoleBindings(q)).map((b) => [b.id, b] as const))
  const items: AccessReviewItem[] = []
  let observedAt: string | undefined
  for (const row of rows) {
    observedAt = row.text('observed_at')
    const binding = views.get(row.text('binding_id') as never)
    // A binding that ended between the two reads is left out, never shown as live.
    if (binding === undefined || binding.state !== 'active') continue
    const kind = row.text('identity_kind')
    const state = row.text('identity_state')
    const grantedBy = row.textOrNull('granted_by')
    const grantedKind = row.textOrNull('granted_kind')
    const grantedLabel = row.intOrNull('granted_label')
    if (
      (kind !== 'human' && kind !== 'service') ||
      (state !== 'invited' && state !== 'active') ||
      (grantedBy !== null && !isId('idn', grantedBy))
    ) {
      throw new AuthError('INTERNAL')
    }
    const covered = row.textArray('covered')
    const flags: AccessReviewItem['flags'] = []
    if (row.bool('no_end')) flags.push('no_end')
    if (binding.scope.kind === 'global') flags.push('global_scope')
    if (binding.roleId === 'owner') flags.push('owner_role')
    if (kind === 'service') flags.push('service_account')
    items.push({
      binding,
      identity: {
        id: binding.identityId,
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
      },
      productionTargets: { count: covered.length, paths: covered.slice(0, 50) },
      lastUsedAt: null,
      lastUseRecorded: false,
      flags,
    })
  }
  if (observedAt === undefined) {
    const now = await q.query(
      'auth.access_review.now',
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', ${UTC}) AS t`,
    )
    observedAt = now.rows[0]?.text('t') ?? ''
  }
  return { items, observedAt, nextCursor: null }
}
