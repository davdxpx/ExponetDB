import type { Queryable, Tx } from '@exponetdb/control-store'
import type { JsonObject, ProcessInstanceId } from '@exponetdb/kernel'
import { OperationError } from './errors.ts'

/**
 * An operation that runs in slices ([ADR-0049 §5](../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md)):
 * it stays `running`, but gives the worker back between them. That it did so on purpose is a mark
 * in `operations.operation_slices`: the transaction that ends the lease writes it, the one that takes
 * the next lease removes it. A worker that vanished leaves no mark, so its operation is
 * reconciled as any other.
 */
export interface SliceRun {
  /** Paused by a person, or by the run itself when nothing went through for too long. */
  readonly paused: {
    readonly at: Date
    readonly by: string | null
    readonly reason: 'person' | 'no_progress'
    /** Longer than {@link PAUSE_LIMIT_SECONDS}: the approval was for the state of that day. */
    readonly tooLong: boolean
  } | null
  readonly stopRequested: {
    readonly at: Date
    readonly by: string
    /** Asked for longer ago than {@link STOP_LIMIT_SECONDS} and still not carried out. */
    readonly overdue: boolean
  } | null
  /** What the kind wrote down at the end of the last slice. */
  readonly progress: JsonObject
  /** When the next slice may start; null while a worker holds the operation. */
  readonly nextAt: Date | null
}

export const PAUSE_LIMIT_SECONDS = 24 * 3600
/** So long a stop is tried while the target does not answer; then its end is unknown to ExponetDB. */
export const STOP_LIMIT_SECONDS = 300

/**
 * The SQL test, over the slices row `s`, that a run given back is due. `$n` is the pause limit. A stop
 * asked for since it was given back is due at once; one that could not be carried out, because the
 * target does not answer, waits for `next_at` like everything else.
 */
export const sliceDue = (limit: string) => `(coalesce(s.stop_requested_at >= s.returned_at, false)
  OR (s.next_at <= clock_timestamp() AND (s.paused_at IS NULL OR s.stop_requested_at IS NOT NULL
    OR s.paused_at <= clock_timestamp() - make_interval(secs => ${limit}::double precision))))`

export async function readSliceRun(
  q: Queryable,
  operationId: string,
): Promise<SliceRun | undefined> {
  const { rows } = await q.query(
    'operations.slices.read',
    `SELECT paused_at, paused_by, pause_reason, stop_requested_at, stop_requested_by, next_at, progress,
            coalesce(paused_at <= clock_timestamp() - make_interval(secs => $2::double precision), false) AS too_long,
            coalesce(stop_requested_at <= clock_timestamp() - make_interval(secs => $3::double precision), false) AS overdue
       FROM operations.operation_slices WHERE operation_id = $1`,
    [operationId, PAUSE_LIMIT_SECONDS, STOP_LIMIT_SECONDS],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  const pausedAt = row.dateOrNull('paused_at')
  const stopAt = row.dateOrNull('stop_requested_at')
  return {
    paused:
      pausedAt === null
        ? null
        : {
            at: pausedAt,
            by: row.textOrNull('paused_by'),
            reason: row.text('pause_reason') === 'person' ? 'person' : 'no_progress',
            tooLong: row.bool('too_long'),
          },
    stopRequested:
      stopAt === null
        ? null
        : { at: stopAt, by: row.text('stop_requested_by'), overdue: row.bool('overdue') },
    progress: row.json('progress') as JsonObject,
    nextAt: row.dateOrNull('next_at'),
  }
}

/** The row a person can pause or stop, from the first slice on. */
export async function openSliceRun(q: Queryable, operationId: string): Promise<void> {
  await q.query(
    'operations.slices.open',
    `INSERT INTO operations.operation_slices (operation_id) VALUES ($1) ON CONFLICT (operation_id) DO NOTHING`,
    [operationId],
  )
}

/**
 * Ends the lease of a `running` operation on purpose, with the mark that says so, both in the
 * caller's transaction. A lease that is no longer held gives nothing back.
 */
export async function giveSliceBack(
  tx: Tx,
  slice: {
    readonly operationId: string
    readonly workerId: ProcessInstanceId
    readonly afterMs: number
    readonly progress: JsonObject
    /** Nothing went through for too long: the run pauses itself, unless a person did already. */
    readonly pause: boolean
  },
): Promise<void> {
  // The lease owner stays (a running operation needs one); only its time ends.
  const { rowCount } = await tx.query(
    'operations.slices.end_lease',
    `UPDATE operations.operations SET lease_expires_at = clock_timestamp()
      WHERE operation_id = $1 AND lease_owner = $2 AND state = 'running' AND lease_expires_at > clock_timestamp()`,
    [slice.operationId, slice.workerId],
  )
  if (rowCount !== 1) throw new OperationError('operation_lease_lost')
  await openSliceRun(tx, slice.operationId)
  await tx.query(
    'operations.slices.give_back',
    `UPDATE operations.operation_slices
        SET returned_at = clock_timestamp(), returned_by = $2,
            next_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000),
            progress = $4::jsonb, updated_at = clock_timestamp(),
            paused_at = coalesce(paused_at, CASE WHEN $5::boolean THEN clock_timestamp() END),
            pause_reason = coalesce(pause_reason, CASE WHEN $5::boolean THEN 'no_progress' END)
      WHERE operation_id = $1`,
    [
      slice.operationId,
      slice.workerId,
      Math.max(0, Math.round(slice.afterMs)),
      JSON.stringify(slice.progress),
      slice.pause,
    ],
  )
}

/** Removes the mark in the transaction that takes the next lease; what the row said until then. */
export async function takeSliceUp(tx: Tx, operationId: string): Promise<SliceRun | undefined> {
  const run = await readSliceRun(tx, operationId)
  await tx.query(
    'operations.slices.take_up',
    `UPDATE operations.operation_slices
        SET returned_at = NULL, returned_by = NULL, next_at = NULL, updated_at = clock_timestamp()
      WHERE operation_id = $1`,
    [operationId],
  )
  return run
}

/** Keeps the copy for the screen up to date while the caller holds the lease (checked by it). */
export async function noteSliceProgress(
  tx: Tx,
  operationId: string,
  progress: JsonObject,
): Promise<void> {
  await tx.query(
    'operations.slices.progress',
    `UPDATE operations.operation_slices SET progress = $2::jsonb, updated_at = clock_timestamp()
      WHERE operation_id = $1`,
    [operationId, JSON.stringify(progress)],
  )
}

/** Writes what a person asked of an open run; false when it already is so. For serve's login. */
export async function steerSlices(
  tx: Tx,
  operationId: string,
  wish: 'pause' | 'continue' | 'stop',
  identityId: string,
): Promise<boolean> {
  const change = {
    pause: `paused_at = clock_timestamp(), paused_by = $2, pause_reason = 'person'`,
    continue: 'paused_at = NULL, paused_by = NULL, pause_reason = NULL',
    stop: 'stop_requested_at = clock_timestamp(), stop_requested_by = $2',
  }[wish]
  const open = {
    pause: 'paused_at IS NULL',
    continue: 'paused_at IS NOT NULL',
    stop: 'stop_requested_at IS NULL',
  }[wish]
  const { rowCount } = await tx.query(
    `operations.slices.${wish}`,
    `UPDATE operations.operation_slices SET ${change}, updated_at = clock_timestamp()
      WHERE operation_id = $1 AND ${open} AND $2::text IS NOT NULL`,
    [operationId, identityId],
  )
  return rowCount === 1
}
