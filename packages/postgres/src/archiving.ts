import { ARCHIVING_STALLED_SECONDS } from '@exponetdb/contracts'
import { TargetError } from './errors.ts'
import type { TargetSession } from './session.ts'
import { sql } from './sql.ts'

/**
 * Whether the server's write-ahead log leaves it
 * ([health.md §3.1](../../../exponetdb-docs/10-observability/health.md#31-archiving-that-stands-still)):
 * one read and one rule for the health sample, the backup protection and the advisor.
 *
 * `pg_stat_archiver` counts an attempt only when the archive command returns. One that hangs, or an
 * empty one, is never counted. The waiting files show it: PostgreSQL marks a finished segment
 * `.ready` and takes the mark away once it is archived, and `pg_monitor` may list the marks.
 *
 * The node agent asks the same (`archivingSQL` in agent/node/internal/capabilities/extensions.go).
 */
export { ARCHIVING_STALLED_SECONDS }

/** The health sample waits this long for {@link readArchiving}, and no longer. */
export const ARCHIVING_DEADLINE_MS = 2000

export interface ArchivingRead {
  /** `archive_mode`, and on a standby `off` for `on`: only `always` archives there. */
  readonly active: boolean
  /** The last counted attempt failed. */
  readonly failing: boolean
  readonly failedCount: number
  readonly lastFailedAt: string | null
  readonly lastArchivedAt: string | null
  readonly waitingFiles: number
  /**
   * How long files have been waiting while none was archived; null: none waits. Counted from the
   * latest of the oldest waiting file, the last success, a promotion, a reset of the statistics and
   * the start of the server, all by the clock of the server.
   */
  readonly stalledSeconds: number | null
  /** An archive command runs right now: a hint at the cause, never a proof. */
  readonly commandRunning: boolean
}

/** Files waited, and for the whole limit none was archived. */
export function archivingStalled(
  read: Pick<ArchivingRead, 'stalledSeconds'>,
  limitSeconds: number = ARCHIVING_STALLED_SECONDS,
): boolean {
  return read.stalledSeconds !== null && read.stalledSeconds >= limitSeconds
}

// A read that waits for the disk keeps its backend after everybody gave up. A new one every minute
// would use up the connections of the server.
const STILL_READING = sql`SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_stat_activity s
   WHERE s.usename = session_user AND s.pid <> pg_catalog.pg_backend_pid() AND s.state = 'active'
     AND s.query LIKE '%pg_ls_archive_statusdir%'
     AND s.query_start < pg_catalog.clock_timestamp() - interval '2 seconds') AS busy`

const ARCHIVING = sql`WITH server AS (
  SELECT pg_catalog.current_setting('archive_mode') = 'always'
      OR (pg_catalog.current_setting('archive_mode') = 'on' AND NOT pg_catalog.pg_is_in_recovery()) AS active
), waiting AS (
  SELECT count(*) AS files, min(f.modification) AS oldest,
         -- A promotion marks its history file, and PostgreSQL archives that one first.
         max(f.modification) FILTER (WHERE f.name LIKE '%.history.ready') AS promoted
    FROM pg_catalog.pg_ls_archive_statusdir() f WHERE f.name LIKE '%.ready'
)
SELECT v.active, a.failed_count, w.files,
       (a.last_failed_time IS NOT NULL
        AND (a.last_archived_time IS NULL OR a.last_failed_time > a.last_archived_time)) AS failing,
       to_char(a.last_failed_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_failed,
       to_char(a.last_archived_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_archived,
       CASE WHEN w.files > 0 THEN greatest(0, floor(extract(epoch FROM pg_catalog.clock_timestamp()
         - greatest(w.oldest, w.promoted, a.last_archived_time, a.stats_reset, pg_catalog.pg_postmaster_start_time()))))::bigint
       END AS stalled,
       EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity s
                WHERE s.backend_type = 'archiver' AND s.wait_event = 'ArchiveCommand') AS running
  FROM server v, waiting w, pg_catalog.pg_stat_archiver a`

/**
 * Reads the state of archiving. A read that fails, or that is still under way from before, is an
 * error: it says neither "in order" nor "stands still".
 */
export async function readArchiving(
  session: TargetSession,
  deadlineMs: number = ARCHIVING_DEADLINE_MS,
): Promise<ArchivingRead> {
  // The server ends the statement, so nothing of it stays behind and the session goes on. The
  // client gives up a little later, for a server that cannot end it: one that waits for its disk.
  const timeouts = { statementTimeoutMs: deadlineMs, lockTimeoutMs: deadlineMs }
  const options = { timeoutMs: deadlineMs + 500 }
  const row = await session.readOnly(async (tx) => {
    const before = (await tx.query(STILL_READING, [], options))[0]
    if (before?.bool('busy') !== false) throw new TargetError('QUERY_TIMEOUT', 'query_timeout')
    return (await tx.query(ARCHIVING, [], options))[0]
  }, timeouts)
  if (row === undefined) throw new TargetError('TARGET_SQL_ERROR', 'protocol')
  const active = row.bool('active')
  return {
    active,
    failing: active && row.bool('failing'),
    failedCount: row.int('failed_count'),
    lastFailedAt: row.textOrNull('last_failed'),
    lastArchivedAt: row.textOrNull('last_archived'),
    waitingFiles: active ? row.int('files') : 0,
    stalledSeconds: active ? row.intOrNull('stalled') : null,
    commandRunning: row.bool('running'),
  }
}
