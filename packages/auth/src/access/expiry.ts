import { appendAuditEvent } from '@exponetdb/audit'
import type { AuditEventInput } from '@exponetdb/contracts'
import type { ControlStore, Queryable, Tx } from '@exponetdb/control-store'
import { type Clock, isId } from '@exponetdb/kernel'
import { WORKER_ACTOR } from '@exponetdb/operations'

/**
 * Time-bound role bindings ([authorization.md §3.2](../../../../exponetdb-docs/08-auth-and-security/authorization.md#32-time-bound-bindings-and-incident-access)).
 *
 * A binding past its end (`expires_at`, database clock) grants nothing from
 * that instant on: every reader of authority uses `liveBinding`. The worker's
 * sweep then marks it revoked with reason `expired` and writes one
 * `access.role_binding.expired` audit event per binding, in the same
 * transaction. The Control Store admits the mark only once the end has passed.
 */

const UTC = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`

/** The audit subject of a binding scope: a target scope names the target, its path and tier. */
export async function bindingAuditSubject(
  q: Queryable,
  scopeKind: string,
  scopeId: string | null,
): Promise<AuditEventInput['subject'] | undefined> {
  if (scopeKind !== 'target' || !isId('tgt', scopeId)) {
    return undefined
  }
  const { rows } = await q.query(
    'auth.binding.audit_subject',
    'SELECT path, tier FROM registry.targets WHERE target_id = $1',
    [scopeId],
  )
  const row = rows[0]
  const tier = row?.text('tier')
  return {
    targetId: scopeId,
    ...(row === undefined ? {} : { targetPath: row.text('path') }),
    ...(tier === 'prod' || tier === 'nonprod' ? { tier } : {}),
  }
}

/** The pseudonymous label of an identity (`human #3`, `service #4`), or null when unknown. */
export async function identityAuditLabel(q: Queryable, identityId: string): Promise<string | null> {
  const { rows } = await q.query(
    'auth.binding.identity_label',
    'SELECT kind, label_number FROM auth.identities WHERE identity_id = $1',
    [identityId],
  )
  const row = rows[0]
  if (row === undefined) return null
  const kind = row.text('kind')
  return kind === 'human' || kind === 'service' ? `${kind} #${row.int('label_number')}` : null
}

/**
 * Marks lapsed bindings revoked with reason `expired` and audits each, in the
 * caller's transaction. With a filter only the bindings of that identity,
 * role and scope (the creation of a new binding in their slot); without one,
 * at most `limit` of all lapsed bindings, oldest end first. Returns the count.
 */
export async function expireLapsedBindings(
  tx: Tx,
  clock: Clock,
  filter?: {
    readonly identityId: string
    readonly roleId: string
    readonly scopeKind: string
    readonly scopeId: string | null
  },
  limit = 500,
): Promise<number> {
  const { rows } = await tx.query(
    'auth.binding.expire.select',
    `SELECT b.binding_id, b.identity_id, b.role_id, b.scope_kind, b.scope_id,
            to_char(b.expires_at AT TIME ZONE 'UTC', ${UTC}) AS expires_at
       FROM auth.role_bindings b
      WHERE b.state = 'active' AND b.expires_at IS NOT NULL AND b.expires_at <= clock_timestamp()
        AND ($1::text IS NULL OR (b.identity_id = $1 AND b.role_id = $2 AND b.scope_kind = $3
                                  AND coalesce(b.scope_id, '') = coalesce($4, '')))
      ORDER BY b.expires_at, b.binding_id
      LIMIT $5
      FOR UPDATE SKIP LOCKED`,
    [
      filter?.identityId ?? null,
      filter?.roleId ?? null,
      filter?.scopeKind ?? null,
      filter?.scopeId ?? null,
      limit,
    ],
  )
  let expired = 0
  for (const row of rows) {
    const bindingId = row.text('binding_id')
    const { rowCount } = await tx.query(
      'auth.binding.expire.mark',
      `UPDATE auth.role_bindings SET state = 'revoked', revoked_at = clock_timestamp(), revoke_reason = 'expired'
        WHERE binding_id = $1 AND state = 'active'`,
      [bindingId],
    )
    if (rowCount !== 1) continue
    const identityId = row.text('identity_id')
    const scopeKind = row.text('scope_kind')
    const scopeId = row.textOrNull('scope_id')
    const subject = await bindingAuditSubject(tx, scopeKind, scopeId)
    await appendAuditEvent(
      tx,
      {
        action: 'access.role_binding.expired',
        phase: 'completed',
        actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
        ...(subject === undefined ? {} : { subject }),
        changes: {
          bindingId,
          identityId,
          identityLabel: await identityAuditLabel(tx, identityId),
          roleId: row.text('role_id'),
          scopeKind,
          scopeId,
          expiresAt: row.text('expires_at'),
        },
        result: { status: 'succeeded' },
      },
      { clock },
    )
    expired += 1
  }
  return expired
}

/** The worker task (`access.bindings_expire`): one bounded sweep in its own transaction. */
export async function expireRoleBindings(
  store: ControlStore,
  clock: Clock,
  options: { readonly limit?: number } = {},
): Promise<number> {
  return store.transaction('auth.binding.expire', (tx) =>
    expireLapsedBindings(tx, clock, undefined, options.limit ?? 500),
  )
}
