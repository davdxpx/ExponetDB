import type { ControlStore, Queryable } from '@exponetdb/control-store'
import type { Clock, ProcessInstanceId } from '@exponetdb/kernel'
import { WORKER_ACTOR } from './actors.ts'
import { PAUSE_LIMIT_SECONDS, type SliceRun, sliceDue, takeSliceUp } from './slices.ts'
import {
  OPERATION_COLUMNS,
  type OperationRecord,
  operationFromRow,
  transitionOperation,
} from './transitions.ts'

/**
 * Worker leases ([operations-engine.md §4.2](../../../exponetdb-docs/02-control-plane/operations-engine.md#42-workers-and-leases)).
 * A worker claims one operation with `FOR UPDATE SKIP LOCKED` and holds a
 * lease (30 s, renewed every 10 s). A lease that expires is taken over by
 * another worker, which **never continues blindly**: a `running` operation
 * whose worker vanished goes to `needs_reconciliation` (outcome unknown) in
 * the same transaction as the takeover, and the kind's `reconcile` decides
 * what happened. The exception is an operation whose worker gave it back
 * between two slices and left a mark that says so (slices.ts). A worker that loses its lease can no longer make any
 * transition (`operation_lease_lost`).
 */
export const LEASE_MS = 30_000
/**
 * How long an operation in `needs_attention` with an unknown outcome waits
 * before its reconcile runs again (VC-058): the target may have answered by
 * then, and the ledger tells whether the change is there. The wait doubles
 * with every claim of the operation (a takeover counts too), up to six hours.
 */
export const RECONCILE_RETRY_SECONDS = 300
/**
 * The first wait for {@link LEDGER_SETTLED_KINDS}: a restart of the target is
 * over in seconds, and the operation blocks the target until its outcome is known.
 */
export const LEDGER_RECONCILE_RETRY_SECONDS = 30
/**
 * The kinds whose unknown outcome one read of the target's ledger settles.
 * Their second look is short once the target answers; while an old session
 * still holds the schema lock it takes up to two minutes. One that asks a node
 * can hold the worker longer when the node does not answer.
 */
export const LEDGER_SETTLED_KINDS: readonly string[] = [
  'migration.apply',
  'migration.resume',
  'migration.give_up',
  'migration.baseline',
]
export const LEASE_RENEW_MS = 10_000

export type NextStep = 'start' | 'continue' | 'reconcile' | 'verify'

export interface Claim {
  readonly operation: OperationRecord
  readonly next: NextStep
  /** A previous worker's lease expired; this worker took over. */
  readonly takenOver: boolean
  /** An operator's request moved the operation from needs_attention to verifying. */
  readonly retried: boolean
  /** The next slice of an operation whose worker gave it back on purpose. */
  readonly slice?: SliceRun
}

export interface ClaimOptions {
  readonly workerId: ProcessInstanceId
  /** Kinds this worker can run; operations of other kinds are left alone. */
  readonly kinds: readonly string[]
  readonly clock: Clock
  readonly leaseMs?: number
  /**
   * The backoff after a failed start (STB-01): a queued operation whose last start failed is not
   * claimed again before this, doubled per failed start, has passed, so one operation that cannot
   * start never takes every claim. Default {@link START_RETRY_MS}.
   */
  readonly startRetryMs?: number
}

/** The first backoff after a failed start (the driver's default too). */
export const START_RETRY_MS = 5_000

export async function claimNextOperation(
  store: ControlStore,
  options: ClaimOptions,
): Promise<Claim | undefined> {
  if (options.kinds.length === 0) {
    return undefined
  }
  const leaseMs = options.leaseMs ?? LEASE_MS
  return store.transaction('operations.lease.claim', async (tx) => {
    const { rows } = await tx.query(
      'operations.lease.candidate',
      `SELECT ${OPERATION_COLUMNS}, lease_expires_at
         FROM operations.operations
        WHERE (state IN ('queued', 'running', 'verifying', 'needs_reconciliation')
               -- An operator asked to verify an applied change again (needs_attention to verifying).
               OR (state = 'needs_attention' AND apply_outcome IN ('applied', 'partially_applied')
                   AND EXISTS (SELECT 1 FROM recovery.verification_retries r
                                WHERE r.operation_id = operations.operation_id AND r.started_at IS NULL))
               -- An outcome nobody could determine is reconciled again now and then (VC-058).
               OR (state = 'needs_attention' AND apply_outcome = 'unknown'
                   AND updated_at < clock_timestamp() - make_interval(secs =>
                         least(21600, (CASE WHEN kind = ANY($4::text[]) THEN $5::double precision ELSE $2::double precision END)
                                      * power(2, least(greatest(attempt - 1, 0), 10))))))
          AND (lease_expires_at IS NULL OR lease_expires_at < clock_timestamp())
          AND kind = ANY($1::text[])
          -- One that runs in slices is taken up again when it is due, never while it is paused.
          AND NOT (state = 'running' AND EXISTS (
                SELECT 1 FROM operations.operation_slices s
                 WHERE s.operation_id = operations.operation_id AND s.returned_at IS NOT NULL
                   AND s.returned_by = lease_owner AND NOT ${sliceDue('$6')}))
          -- VC-008: a queued operation whose last attempt waited for a domain is not claimed again
          -- while the operation it waited for still holds that domain, so it neither starves the
          -- younger ones nor writes two events every poll.
          AND NOT (state = 'queued' AND EXISTS (
                SELECT 1 FROM operations.operation_events w
                  JOIN operations.operation_locks l
                    ON l.domain_key = w.detail ->> 'domain'
                   AND l.operation_id = w.detail ->> 'blockingOperationId'
                 WHERE w.event_id = (SELECT max(e.event_id) FROM operations.operation_events e
                                      WHERE e.operation_id = operations.operation_id
                                        AND e.kind IN ('locks_waiting', 'locks_acquired'))
                   AND w.kind = 'locks_waiting'))
          -- STB-01: a queued operation whose start failed waits out a doubling backoff before it is
          -- claimed again, so it cannot take every claim of the worker (the driver ends it at its cap).
          AND NOT (state = 'queued' AND EXISTS (
                SELECT 1 FROM (SELECT count(*) AS n, max(f.at) AS last
                                 FROM operations.operation_events f
                                WHERE f.operation_id = operations.operation_id
                                  AND f.kind = 'step_finished' AND f.detail ->> 'step' = 'start') s
                 WHERE s.n > 0
                   AND s.last > clock_timestamp() - make_interval(secs =>
                         $3::double precision / 1000 * power(2, least(s.n - 1, 10)))))
        -- An operation that waits for its start goes before the next slice of a long one; of those, one
        -- that is to stop goes first, then the one that had the worker longest ago.
        ORDER BY (SELECT CASE WHEN s.stop_requested_at IS NULL THEN 2 ELSE 1 END
                    FROM operations.operation_slices s
                   WHERE s.operation_id = operations.operation_id AND state = 'running'
                     AND s.returned_at IS NOT NULL) NULLS FIRST,
                 (SELECT s.returned_at FROM operations.operation_slices s
                   WHERE s.operation_id = operations.operation_id AND state = 'running') NULLS FIRST,
                 created_at, operation_id
        LIMIT 1
          FOR UPDATE SKIP LOCKED`,
      [
        options.kinds,
        RECONCILE_RETRY_SECONDS,
        options.startRetryMs ?? START_RETRY_MS,
        LEDGER_SETTLED_KINDS,
        LEDGER_RECONCILE_RETRY_SECONDS,
        PAUSE_LIMIT_SECONDS,
      ],
    )
    const row = rows[0]
    if (row === undefined) {
      return undefined
    }
    const before = operationFromRow(row)
    if (before.state === 'running') {
      const given = await tx.query(
        'operations.slices.given_back',
        `SELECT 1 FROM operations.operation_slices
          WHERE operation_id = $1 AND returned_by = $2 FOR UPDATE`,
        [before.operationId, before.leaseOwner],
      )
      if (given.rows.length > 0) {
        // Not a new attempt: `attempt` says how long an unknown outcome waits for its next look.
        const taken = await tx.query(
          'operations.lease.next_slice',
          `UPDATE operations.operations
              SET lease_owner = $2, lease_expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
            WHERE operation_id = $1
            RETURNING ${OPERATION_COLUMNS}`,
          [before.operationId, options.workerId, leaseMs],
        )
        const slice = await takeSliceUp(tx, before.operationId)
        const next = taken.rows[0]
        return next === undefined || slice === undefined
          ? undefined
          : {
              operation: operationFromRow(next),
              next: 'continue',
              takenOver: false,
              retried: false,
              slice,
            }
      }
    }
    const takenOver = before.leaseOwner !== null
    const leased = await tx.query(
      'operations.lease.acquire',
      `UPDATE operations.operations
          SET lease_owner = $2, lease_expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000),
              attempt = attempt + 1
        WHERE operation_id = $1
        RETURNING ${OPERATION_COLUMNS}`,
      [before.operationId, options.workerId, leaseMs],
    )
    await tx.query(
      'operations.event.lease',
      `INSERT INTO operations.operation_events (operation_id, kind, from_state, to_state, detail)
       VALUES ($1, $2, $3, $3, jsonb_build_object('worker', $4::text, 'previousWorker', $5::text))`,
      [
        before.operationId,
        takenOver ? 'lease_taken_over' : 'lease_acquired',
        before.state,
        options.workerId,
        before.leaseOwner,
      ],
    )
    const leasedRow = leased.rows[0]
    if (leasedRow === undefined) {
      return undefined
    }
    let operation = operationFromRow(leasedRow)
    if (operation.state === 'running') {
      // The previous worker vanished mid-execution: the outcome is unknown.
      operation = await transitionOperation(
        tx,
        {
          operationId: operation.operationId,
          from: 'running',
          to: 'needs_reconciliation',
          applyOutcome: 'unknown',
          lease: { owner: options.workerId },
          actor: WORKER_ACTOR,
          errorCode: 'OUTCOME_UNKNOWN',
          detail: { reason: 'lease_expired', previousWorker: before.leaseOwner ?? 'none' },
        },
        { clock: options.clock },
      )
    }
    if (operation.state === 'needs_attention' && operation.applyOutcome === 'unknown') {
      // Its reconcile runs again (read-only); the change never does.
      return { operation, next: 'reconcile', takenOver, retried: false }
    }
    const retried = operation.state === 'needs_attention'
    if (retried) {
      // The operator's request starts now, once; the change itself never runs again.
      const started = await tx.query(
        'operations.retry.start',
        `UPDATE recovery.verification_retries SET started_at = clock_timestamp()
          WHERE operation_id = $1 AND started_at IS NULL
          RETURNING retry_id, requested_by_identity_id`,
        [operation.operationId],
      )
      const request = started.rows[0]
      operation = await transitionOperation(
        tx,
        {
          operationId: operation.operationId,
          from: 'needs_attention',
          to: 'verifying',
          verificationOutcome: 'pending',
          lease: { owner: options.workerId },
          actor: WORKER_ACTOR,
          detail: {
            reason: 'verification_retry',
            requestedBy: request?.textOrNull('requested_by_identity_id') ?? 'unknown',
          },
        },
        { clock: options.clock },
      )
    }
    const next: NextStep =
      operation.state === 'queued'
        ? 'start'
        : operation.state === 'verifying'
          ? 'verify'
          : 'reconcile'
    return { operation, next, takenOver, retried }
  })
}

/**
 * Whether the worker still holds the operation's lease, checked in the
 * caller's transaction and kept until it ends (`FOR SHARE`: a takeover waits
 * for it). A step that starts work outside the Control Store calls it in the
 * transaction that records the work.
 */
export async function leaseHeld(
  q: Queryable,
  operationId: string,
  owner: string,
): Promise<boolean> {
  const { rows } = await q.query(
    'operations.lease.held',
    `SELECT 1 FROM operations.operations
      WHERE operation_id = $1 AND lease_owner = $2 AND lease_expires_at > clock_timestamp()
        FOR SHARE`,
    [operationId, owner],
  )
  return rows.length > 0
}

/** Extends the lease; `false` means it was lost and the worker must stop. */
export async function renewLease(
  q: Queryable,
  operationId: string,
  workerId: ProcessInstanceId,
  leaseMs = LEASE_MS,
): Promise<boolean> {
  const { rowCount } = await q.query(
    'operations.lease.renew',
    `UPDATE operations.operations
        SET lease_expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
      WHERE operation_id = $1 AND lease_owner = $2 AND lease_expires_at > clock_timestamp()`,
    [operationId, workerId, leaseMs],
  )
  return rowCount === 1
}

/** Gives a queued operation back (for example while it waits for a lock). */
export async function releaseQueuedLease(
  q: Queryable,
  operationId: string,
  workerId: ProcessInstanceId,
): Promise<boolean> {
  const { rowCount } = await q.query(
    'operations.lease.release',
    `UPDATE operations.operations SET lease_owner = NULL, lease_expires_at = NULL
      WHERE operation_id = $1 AND lease_owner = $2 AND state = 'queued'`,
    [operationId, workerId],
  )
  return rowCount === 1
}

/**
 * Records an operator's request to verify an operation in `needs_attention`
 * again ([operations-engine.md §4.1](../../../exponetdb-docs/02-control-plane/operations-engine.md)).
 * serve may not move an operation that started; the worker claims it, starts
 * the request and moves it to `verifying` under its lease. An open request
 * is kept, never doubled.
 */
export async function requestVerificationRetry(
  q: Queryable,
  operationId: string,
  requestedBy: string,
): Promise<void> {
  await q.query(
    'operations.retry.request',
    `INSERT INTO recovery.verification_retries (operation_id, requested_by_identity_id)
     VALUES ($1, $2)
     ON CONFLICT (operation_id) WHERE started_at IS NULL DO NOTHING`,
    [operationId, requestedBy],
  )
}
