import { type ControlStore, EXDB_LOCK_NAMESPACE, lockKey2, type Tx } from '@exponetdb/control-store'
import { acceptPlan, WORKER_ACTOR } from '@exponetdb/operations'
import { type RegistryAcceptContext, registryAcceptDependencies } from '@exponetdb/registry'
import { UNREAD } from './checks.ts'
import { BackupError } from './errors.ts'
import { type BackupPlanContext, planBackupVerify } from './plans.ts'
import { type BackupTime, quietSlot } from './quiet.ts'
import { closeReleasedRuns, RUN_OPEN } from './released.ts'

/**
 * The check that runs by itself (architecture.md §6): every night the worker checks the files of the
 * backups that nobody has checked yet, one after the other, with the operation a person starts
 * (`backup.verify`). It keeps away from the times at which the host makes its backups, and stops
 * for whatever somebody asks for.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Checks start in these hours (UTC), when the host has the least other work. */
export const CHECK_HOURS = { from: 0, to: 5 } as const
/** An unchecked backup is taken up this long; the newest one of a repository always. */
export const CHECK_NEW_WITHIN_MS = 3 * DAY
/** A check that gave no result is repeated after this long, and at most so often. */
export const CHECK_RETRY_MS = HOUR
export const CHECK_ATTEMPTS = 3
/** The time a check is given when nothing was measured yet. */
const CHECK_NEEDS_MS = 30 * MINUTE
const CHECK_NEEDS_LEAST_MS = 10 * MINUTE

export interface UncheckedBackup {
  readonly backupId: string
  readonly finishedAt: Date
  readonly newestOfRepository: boolean
  /** Checks of it the system started, and the last of them. */
  readonly attempts: number
  readonly lastAttemptAt: Date | null
}

/** Whether checks may start at this hour. Pure. */
export function checkHour(nowMs: number): boolean {
  const hour = new Date(nowMs).getUTCHours()
  return hour >= CHECK_HOURS.from && hour < CHECK_HOURS.to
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

/**
 * The time a check needs, from the last ones of the same repository: half as much again as the
 * longest, and twice as long as one that was stopped before it was over. Pure.
 */
export function checkNeedsMs(
  runs: readonly { readonly ms: number; readonly complete: boolean }[],
): number {
  if (runs.length === 0) return CHECK_NEEDS_MS
  return Math.max(CHECK_NEEDS_LEAST_MS, ...runs.map((r) => r.ms * (r.complete ? 1.5 : 2)))
}

export interface ScheduledCheckPass {
  /** Clusters where a check started. */
  readonly started: readonly string[]
  /** Clusters with a check that is due and cannot start now, with a code the log keeps. */
  readonly refused: readonly { readonly clusterId: string; readonly reason: string }[]
  readonly failed: readonly { readonly clusterId: string; readonly error: unknown }[]
}

export interface ScheduledCheckContext {
  readonly plan: BackupPlanContext
  readonly accept: RegistryAcceptContext
}

export async function scheduleChecks(
  worker: ControlStore,
  context: ScheduledCheckContext,
): Promise<ScheduledCheckPass> {
  const started: string[] = []
  const refused: { clusterId: string; reason: string }[] = []
  const failed: { clusterId: string; error: unknown }[] = []
  const pass = { started, refused, failed }
  // An installation that has not activated runs starts none.
  if (context.plan.execution.backups === 'disabled') return pass
  if (!checkHour(context.plan.policy.clock.nowMs())) return pass
  const { rows } = await worker.query(
    'backups.scheduled_check.clusters',
    `SELECT DISTINCT r.cluster_id FROM backups.repositories r JOIN registry.clusters c USING (cluster_id)
      WHERE r.state <> 'retired' AND r.ownership <> 'external' AND c.state = 'active' ORDER BY r.cluster_id`,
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

const CONTENT = `(replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'content')`

async function checkOne(
  tx: Tx,
  context: ScheduledCheckContext,
  clusterId: string,
): Promise<'started' | 'none_due' | 'elsewhere' | 'off'> {
  await tx.query('backups.scheduled_check.lock', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
    EXDB_LOCK_NAMESPACE,
    lockKey2('backups/scheduled'),
  ])
  const nowMs = context.plan.policy.clock.nowMs()
  const due = checksDue(await uncheckedBackups(tx, clusterId), nowMs)
  if (due.length === 0) return 'none_due'
  const obstacle = await obstacleOf(tx, clusterId)
  if (obstacle === 'elsewhere') return 'elsewhere'
  if (obstacle !== undefined) throw new CheckRefused(obstacle)
  const backups = await backupTimes(tx, clusterId)
  let refusal: string | undefined
  // One backup that cannot be checked now never keeps the others from their check.
  for (const backup of due) {
    const slot = quietSlot(backups, nowMs, checkNeedsMs(await lastRuns(tx, backup.repositoryId)))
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
      const accepted = await acceptPlan(
        tx,
        { planId: plan.planId, actor: WORKER_ACTOR },
        registryAcceptDependencies(tx, context.accept, 'system'),
      )
      if (accepted.status !== 'accepted') throw accepted.error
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

/** What stands in the way of a check now: other work on the cluster's backups, or a check elsewhere. */
async function obstacleOf(tx: Tx, clusterId: string): Promise<string | undefined> {
  await closeReleasedRuns(tx, clusterId)
  const { rows } = await tx.query(
    'backups.scheduled_check.open',
    `SELECT ${CONTENT} ->> 'clusterId' = $1 AS own
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE o.state IN ('queued', 'running', 'verifying', 'needs_reconciliation')
        AND ((o.kind IN ('backup.run', 'backup.verify', 'restore.drill', 'restore.execute', 'restore.discard')
              AND ${CONTENT} ->> 'clusterId' = $1)
          OR (o.kind IN ('backup.verify', 'restore.drill') AND o.actor_kind = 'system'))
     UNION ALL
     -- What waits for a person keeps the cluster's backups until it is settled.
     SELECT true AS own FROM operations.operation_locks l WHERE l.domain_key = 'cluster:' || $1 || ':backup'
     UNION ALL
     SELECT true AS own FROM backups.runs r WHERE r.cluster_id = $1 AND ${RUN_OPEN}`,
    [clusterId],
  )
  if (rows.some((row) => row.json('own') === true)) return 'cluster_busy'
  return rows.length > 0 ? 'elsewhere' : undefined
}

/** When backups were made on the cluster's server in the last weeks, by whomever; monthly ones too. */
async function backupTimes(tx: Tx, clusterId: string): Promise<BackupTime[]> {
  const { rows } = await tx.query(
    'backups.scheduled_check.times',
    `SELECT DISTINCT date_trunc('minute', b.started_at) AS started_at, date_trunc('minute', b.finished_at) AS finished_at
       FROM backups.catalog b JOIN backups.repositories r USING (repository_id)
       JOIN registry.clusters c ON c.cluster_id = r.cluster_id
      WHERE (c.cluster_id = $1 OR c.server_id = (SELECT o.server_id FROM registry.clusters o WHERE o.cluster_id = $1))
        AND b.started_at > clock_timestamp() - interval '40 days' AND b.finished_at >= b.started_at`,
    [clusterId],
  )
  return rows.map((row) => ({
    startedAt: row.date('started_at'),
    finishedAt: row.date('finished_at'),
  }))
}

/** How long the last checks of single backups in this repository ran on the node. */
async function lastRuns(
  tx: Tx,
  repositoryId: string,
): Promise<{ readonly ms: number; readonly complete: boolean }[]> {
  const { rows } = await tx.query(
    'backups.scheduled_check.runs',
    `SELECT (extract(epoch FROM r.finished_at - r.started_at) * 1000)::float8 AS ms, r.state = 'succeeded' AS complete
       FROM backups.runs r
      WHERE r.repository_id = $1 AND r.purpose = 'verify' AND r.finished_at > r.started_at
        AND r.state IN ('succeeded', 'failed', 'canceled')
      ORDER BY r.started_at DESC LIMIT 3`,
    [repositoryId],
  )
  return rows.map((row) => ({
    ms: Number(row.json('ms')),
    complete: row.json('complete') === true,
  }))
}

/** The backups the engine still lists whose files no check has read. */
async function uncheckedBackups(
  tx: Tx,
  clusterId: string,
): Promise<(UncheckedBackup & { readonly repositoryId: string })[]> {
  const { rows } = await tx.query(
    'backups.scheduled_check.unchecked',
    `WITH attempts AS (
       SELECT ${CONTENT} ->> 'backupId' AS backup_id, count(*)::int AS n, max(o.created_at) AS last
         FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
        WHERE o.kind = 'backup.verify' AND o.actor_kind = 'system'
          AND ${CONTENT} ->> 'clusterId' = $1
        GROUP BY 1),
     listed AS (
       SELECT b.backup_id, b.repository_id, b.finished_at, ${UNREAD} AS unread,
              row_number() OVER (PARTITION BY b.repository_id ORDER BY b.finished_at DESC) = 1 AS newest
         FROM backups.catalog b JOIN backups.repositories r USING (repository_id)
        WHERE r.cluster_id = $1 AND r.state <> 'retired' AND r.ownership <> 'external'
          AND b.state = 'succeeded' AND b.divergence = 'none' AND b.finished_at IS NOT NULL)
     SELECT l.backup_id, l.repository_id, l.finished_at, l.newest, coalesce(a.n, 0) AS attempts, a.last
       FROM listed l LEFT JOIN attempts a USING (backup_id)
      WHERE l.unread`,
    [clusterId],
  )
  return rows.map((row) => ({
    backupId: row.text('backup_id'),
    repositoryId: row.text('repository_id'),
    finishedAt: row.date('finished_at'),
    newestOfRepository: row.json('newest') === true,
    attempts: row.int('attempts'),
    lastAttemptAt: row.dateOrNull('last'),
  }))
}
