import type { ControlStore, Tx } from '@exponetdb/control-store'
import { newUlid } from '@exponetdb/kernel'
import { FOUND_BEFORE, UNREAD } from './checks.ts'
import { BackupError } from './errors.ts'
import { planBackupVerify } from './plans.ts'
import { quietSlot, startTime } from './quiet.ts'
import {
  acceptScheduled,
  backupTimes,
  CONTENT,
  lastRuns,
  lockSchedule,
  needsMs,
  obstacleOf,
  SCHEDULE_HOURS,
  type ScheduleContext,
} from './schedule.ts'

/**
 * The check that runs by itself (architecture.md §6): every night the worker checks the files of the
 * backups that nobody has checked yet, one after the other, with the operation a person starts
 * (`backup.verify`). It keeps away from the times at which the host makes its backups, and stops
 * for whatever somebody asks for.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** An unchecked backup is taken up this long; the newest one of a repository always. */
export const CHECK_NEW_WITHIN_MS = 3 * DAY
/** A check that gave no result is repeated after this long, and at most so often in one night. */
export const CHECK_RETRY_MS = HOUR
export const CHECK_ATTEMPTS = 3
/** What counts as the same night. */
const NIGHT_MS = 12 * HOUR
/** The time a check is given when nothing was measured yet. */
const CHECK_NEEDS_MS = 30 * MINUTE

export interface UncheckedBackup {
  readonly backupId: string
  readonly finishedAt: Date
  readonly newestOfRepository: boolean
  /** Checks of it the system started this night that did not give way, and the last of all. */
  readonly attempts: number
  readonly lastAttemptAt: Date | null
}

/** The backups to check now, the newest first. Pure. */
export function checksDue<B extends UncheckedBackup>(backups: readonly B[], nowMs: number): B[] {
  return backups
    .filter(
      (b) =>
        (b.newestOfRepository || nowMs - b.finishedAt.getTime() < CHECK_NEW_WITHIN_MS) &&
        b.attempts < CHECK_ATTEMPTS &&
        (b.lastAttemptAt === null || nowMs - b.lastAttemptAt.getTime() >= CHECK_RETRY_MS),
    )
    .sort((a, b) => b.finishedAt.getTime() - a.finishedAt.getTime())
}

export interface ScheduledCheckPass {
  /** Clusters where a check started. */
  readonly started: readonly string[]
  /** Clusters with a check that is due and cannot start now, with a code the log keeps. */
  readonly refused: readonly { readonly clusterId: string; readonly reason: string }[]
  readonly failed: readonly { readonly clusterId: string; readonly error: unknown }[]
}

export async function scheduleChecks(
  worker: ControlStore,
  context: ScheduleContext,
): Promise<ScheduledCheckPass> {
  const started: string[] = []
  const refused: { clusterId: string; reason: string }[] = []
  const failed: { clusterId: string; error: unknown }[] = []
  const pass = { started, refused, failed }
  // An installation that has not activated runs starts none.
  if (context.plan.execution.backups === 'disabled') return pass
  const { rows } = await worker.query(
    'backups.scheduled_check.clusters',
    // The one whose last check is longest ago first, so that a slow one never keeps the others out.
    `SELECT c.cluster_id FROM registry.clusters c
      WHERE c.state = 'active' AND EXISTS (
            SELECT 1 FROM backups.repositories r
             WHERE r.cluster_id = c.cluster_id AND r.state <> 'retired' AND r.ownership <> 'external')
      ORDER BY (SELECT max(v.created_at) FROM backups.runs v
                 WHERE v.cluster_id = c.cluster_id AND v.purpose = 'verify') NULLS FIRST, c.cluster_id`,
  )
  for (const row of rows) {
    const clusterId = row.text('cluster_id')
    try {
      const outcome = await worker.transaction('backups.scheduled_check', (tx) =>
        checkOne(tx, context, clusterId),
      )
      if (outcome === 'started') started.push(clusterId)
      // One at a time in the whole installation: two of them may share a host.
      if (outcome === 'started' || outcome === 'elsewhere') break
    } catch (error) {
      // One cluster's failure never stops the checks of the others; the caller reports it.
      if (error instanceof CheckRefused) refused.push({ clusterId, reason: error.reason })
      else failed.push({ clusterId, error })
    }
  }
  return pass
}

/** Nothing could start: the pass rolls back, so no night leaves a pile of denied plans behind. */
class CheckRefused extends Error {
  readonly reason: string
  constructor(reason: string) {
    super('the scheduled check cannot run now')
    this.reason = reason
  }
}

async function checkOne(
  tx: Tx,
  context: ScheduleContext,
  clusterId: string,
): Promise<'started' | 'none_due' | 'elsewhere' | 'off'> {
  await lockSchedule(tx)
  const nowMs = context.plan.policy.clock.nowMs()
  const backups = await backupTimes(tx, clusterId, 'check')
  if (!startTime(backups, nowMs, SCHEDULE_HOURS)) return 'none_due'
  const due = checksDue(await uncheckedBackups(tx, clusterId, nowMs), nowMs)
  if (due.length === 0) return 'none_due'
  const obstacle = await obstacleOf(tx, clusterId)
  if (obstacle === 'elsewhere') return 'elsewhere'
  if (obstacle !== undefined) throw new CheckRefused(obstacle)
  let refusal: string | undefined
  // One backup that cannot be checked now never keeps the others from their check.
  for (const backup of due) {
    const needs = needsMs(await lastRuns(tx, backup.repositoryId, 'verify'), CHECK_NEEDS_MS)
    const slot = quietSlot(backups, nowMs, needs, SCHEDULE_HOURS)
    if (slot === undefined) {
      refusal ??= 'backup_time_near'
      continue
    }
    try {
      const plan = await planBackupVerify(
        tx,
        context.plan,
        'system',
        clusterId,
        backup.backupId,
        slot,
      )
      if (plan.decision === 'deny') {
        refusal ??= 'policy_denied'
        continue
      }
      await acceptScheduled(tx, context, plan)
      return 'started'
    } catch (error) {
      // The planner refuses before it writes.
      if (!(error instanceof BackupError)) throw error
      if (error.code === 'FEATURE_NOT_ACTIVATED') return 'off'
      const reason = error.details?.['reason']
      refusal ??= typeof reason === 'string' ? reason : error.code
    }
  }
  throw new CheckRefused(refusal ?? 'backup_not_found')
}

/**
 * The backups the engine still lists whose files no check has read, and the newest one of a
 * repository when only one check so far found a problem in it.
 */
async function uncheckedBackups(
  tx: Tx,
  clusterId: string,
  nowMs: number,
): Promise<(UncheckedBackup & { readonly repositoryId: string })[]> {
  const { rows } = await tx.query(
    'backups.scheduled_check.unchecked',
    `WITH attempts AS (
       SELECT ${CONTENT} ->> 'backupId' AS backup_id, max(o.created_at) AS last,
              count(*) FILTER (WHERE o.created_at > clock_timestamp() - $3::float8 * interval '1 millisecond'
                                 AND NOT EXISTS (SELECT 1 FROM operations.operation_events e
                                                  WHERE e.operation_id = o.operation_id
                                                    AND e.detail ->> 'reason' = 'gave_way'))::int AS n
         FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
        WHERE o.kind = 'backup.verify' AND o.actor_kind = 'system'
          AND o.operation_id > $2 AND ${CONTENT} ->> 'clusterId' = $1
        GROUP BY 1),
     listed AS (
       SELECT b.*, ${UNREAD} AS unread,
              row_number() OVER (PARTITION BY b.repository_id ORDER BY b.finished_at DESC) = 1 AS newest
         FROM backups.catalog b JOIN backups.repositories r USING (repository_id)
        WHERE r.cluster_id = $1 AND r.state <> 'retired' AND r.ownership <> 'external'
          AND b.state = 'succeeded' AND b.divergence = 'none' AND b.finished_at IS NOT NULL)
     SELECT b.backup_id, b.repository_id, b.finished_at, b.newest, coalesce(a.n, 0) AS attempts,
            (extract(epoch FROM clock_timestamp() - a.last) * 1000)::float8 AS last_ago
       FROM listed b LEFT JOIN attempts a USING (backup_id)
      WHERE b.unread OR (b.newest AND b.verification_state = 'failed' AND NOT ${FOUND_BEFORE})`,
    // Ids carry the time an operation was made, so the older ones are never read.
    [clusterId, `op_${newUlid(Date.now() - 2 * DAY, (size) => new Uint8Array(size))}`, NIGHT_MS],
  )
  return rows.map((row) => ({
    backupId: row.text('backup_id'),
    repositoryId: row.text('repository_id'),
    finishedAt: row.date('finished_at'),
    newestOfRepository: row.json('newest') === true,
    attempts: row.int('attempts'),
    lastAttemptAt:
      row.json('last_ago') === null ? null : new Date(nowMs - Number(row.json('last_ago'))),
  }))
}
