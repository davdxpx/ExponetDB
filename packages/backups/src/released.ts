import type { Queryable } from '@exponetdb/control-store'

/**
 * Runs and drills whose operation is over while their own row is still open:
 * a person released the operation (`operation.force_release`), or it ended
 * without an answer from the node. Nothing observes such a run any more, and
 * its open row would refuse every later run of the cluster. The row ends as
 * `lost`: how the run ended stays unknown. Whether an engine still runs on
 * the host is not decided here; the node refuses a second run beside it.
 */

/** SQL: the operation `o` is over; nothing continues it. */
const OVER = `o.state IN ('succeeded', 'failed', 'verification_failed', 'canceled')`

/** SQL: an open run row `r` whose operation can still finish it. */
export const RUN_OPEN = `r.state IN ('starting', 'running', 'unknown')
  AND NOT EXISTS (SELECT 1 FROM operations.operations o WHERE o.operation_id = r.operation_id AND ${OVER})`

/** Ends the open rows of finished operations, of one cluster or of all; idempotent. */
export async function closeReleasedRuns(q: Queryable, clusterId: string | null): Promise<number> {
  const { rowCount } = await q.query(
    'backups.released.runs',
    `UPDATE backups.runs r SET state = 'lost', finished_at = clock_timestamp(), error_code = 'OUTCOME_UNKNOWN'
       FROM operations.operations o
      WHERE o.operation_id = r.operation_id AND ${OVER}
        AND r.state IN ('starting', 'running', 'unknown') AND ($1::text IS NULL OR r.cluster_id = $1)`,
    [clusterId],
  )
  await q.query(
    'backups.released.drills',
    `UPDATE backups.drills d SET outcome = 'aborted', finished_at = clock_timestamp()
       FROM backups.restores x JOIN operations.operations o ON o.operation_id = x.operation_id
      WHERE x.restore_id = d.restore_id AND ${OVER}
        AND d.outcome = 'pending' AND ($1::text IS NULL OR d.cluster_id = $1)`,
    [clusterId],
  )
  return rowCount
}
