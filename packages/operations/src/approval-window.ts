import type { Tx } from '@exponetdb/control-store'
import { type Clock, InvariantError, parseId } from '@exponetdb/kernel'
import type { OperationActor } from './actors.ts'
import { transitionOperation } from './transitions.ts'

/**
 * How long an apply request may wait in `awaiting_approval` (VC-057, OD-64,
 * [operations-engine.md §3.3](../../../exponetdb-docs/02-control-plane/operations-engine.md#33-expiry)):
 * four hours from the request. After that an approval is refused
 * (`APPROVAL_EXPIRED`) and the worker cancels the operation; nothing ran.
 * Bindings are re-checked at dispatch anyway; the window bounds how long an
 * unattended request holds a place in the approval queue.
 */
export const APPROVAL_WINDOW_SECONDS = 4 * 3600

/**
 * When the approval window of the operation row `table` (a table name or an
 * alias of `operations.operations`) starts: its request, or the end of the
 * latest approval's cooling period. The one expression the expiry job and
 * the operation read share (REV-AGT P3-4).
 */
export function approvalWindowStart(table: string): string {
  return `greatest(${table}.created_at,
    coalesce((SELECT max(a.not_before) FROM approvals.plan_approvals a
               WHERE a.operation_id = ${table}.operation_id AND a.decision = 'approved'), ${table}.created_at))`
}

/**
 * The SQL test of an operation row past the window, `$1` the window in seconds: from the request,
 * or from the end of the latest approval's cooling period (an approved operation that cools still
 * awaits; its window is never cut short).
 */
export const PAST_APPROVAL_WINDOW = `${approvalWindowStart('operations')}
  <= clock_timestamp() - make_interval(secs => $1::double precision)`

/**
 * How long an approved operation may wait for its start (operations-engine.md §3.3): a day from the
 * moment the approval let it into the queue. Whoever approved a change meant it for about then, not
 * for the day a stopped worker or a busy target comes back.
 */
export const APPROVED_START_WINDOW_SECONDS = 24 * 3600

/** The SQL test of a queued operation row that was approved longer ago than `seconds` (a parameter). */
const pastStartWindow = (seconds: string) => `EXISTS (
  SELECT FROM operations.operation_events e
   WHERE e.operation_id = operations.operation_id
     AND e.from_state = 'awaiting_approval' AND e.to_state = 'queued'
     AND e.at <= clock_timestamp() - make_interval(secs => ${seconds}::double precision))`

/** Whether the approval of a queued operation is too old for it to start now. */
export async function approvedTooLongAgo(tx: Tx, operationId: string): Promise<boolean> {
  const { rows } = await tx.query(
    'operations.approvals.start_window',
    `SELECT 1 FROM operations.operations
      WHERE operation_id = $1 AND state = 'queued' AND ${pastStartWindow('$2')}`,
    [operationId, APPROVED_START_WINDOW_SECONDS],
  )
  return rows.length > 0
}

/** The end of an operation whose approval nobody used in time; nothing ran. */
export const START_WINDOW_PASSED = {
  from: 'queued',
  to: 'canceled',
  verificationOutcome: 'not_applicable',
  errorCode: 'APPROVAL_EXPIRED',
  detail: { reason: 'start_window', windowSeconds: APPROVED_START_WINDOW_SECONDS },
} as const

/**
 * Worker job: cancels operations that waited past the window for an approval, and approved ones
 * that did not start in time; at most `limit` per transaction.
 */
export async function expireAwaitingApprovals(
  tx: Tx,
  actor: OperationActor,
  options: { readonly clock: Clock; readonly limit?: number },
): Promise<number> {
  const { rows } = await tx.query(
    'operations.approvals.expire_due',
    `SELECT operation_id, state FROM operations.operations
      WHERE (state = 'awaiting_approval' AND ${PAST_APPROVAL_WINDOW})
         -- One that a worker is starting right now is left to it: it asks the same.
         OR (state = 'queued' AND (lease_expires_at IS NULL OR lease_expires_at < clock_timestamp())
             AND ${pastStartWindow('$3')})
      ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
    [
      APPROVAL_WINDOW_SECONDS,
      Math.min(Math.max(1, options.limit ?? 1000), 10_000),
      APPROVED_START_WINDOW_SECONDS,
    ],
  )
  for (const row of rows) {
    const operationId = parseId('op', row.text('operation_id'))
    if (!operationId.ok) throw new InvariantError('stored operation ids are canonical')
    if (row.text('state') === 'queued') {
      await transitionOperation(
        tx,
        { ...START_WINDOW_PASSED, operationId: operationId.value, actor },
        { clock: options.clock },
      )
      continue
    }
    await transitionOperation(
      tx,
      {
        operationId: operationId.value,
        from: 'awaiting_approval',
        to: 'canceled',
        verificationOutcome: 'not_applicable',
        actor,
        errorCode: 'APPROVAL_EXPIRED',
        detail: { reason: 'approval_window', windowSeconds: APPROVAL_WINDOW_SECONDS },
      },
      { clock: options.clock },
    )
  }
  return rows.length
}
