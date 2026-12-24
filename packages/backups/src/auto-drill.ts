import type { ControlStore, Tx } from '@exponetdb/control-store'
import { isJsonObject } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import { drillsScheduled } from './activation.ts'
import { DRILL_COUNTED } from './census.ts'
import { BackupError } from './errors.ts'
import { SCHEDULED_DRILL_MAX_MS } from './kinds.ts'
import { drillNodeFor, planDrill, planRestoreDiscard, RUN_CAPABILITIES } from './plans.ts'
import { type BackupTime, quietSlot, startTime } from './quiet.ts'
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
 * The drill that runs by itself (restore.md §6): every week the worker
 * restores each observed cluster into scratch, counts it, compares it with
 * the running one and discards it, as a drill a person starts. Its record,
 * its findings and its audit events are the same. It keeps away from the times at which the host
 * makes its backups, and stops for whatever somebody asks for.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A counted drill that passed is repeated after this long; half a day early, so it stays in its night. */
export const DRILL_EVERY_MS = 6.5 * DAY
/** After an attempt that did not pass, the next one waits this long. */
export const DRILL_RETRY_MS = 20 * HOUR
/** Attempts within one week, so a drill that keeps failing never becomes a nightly load. */
export const DRILL_ATTEMPTS_PER_WEEK = 3
export interface DrillFacts {
  /** The last counted drill that passed, whoever started it. */
  readonly lastProvenAt: Date | null
  /** Drills the system started, newest first. */
  readonly attempts: readonly DrillAttempt[]
  readonly cadenceDays: number | null
}

export interface DrillAttempt {
  readonly repositoryId: string
  readonly at: Date
  /** It was stopped at its time limit. */
  readonly timeLimit?: boolean
}

/** Whether a cluster's drill is due. Pure. */
export function drillDue(f: DrillFacts, nowMs: number): boolean {
  // A policy may ask for drills more often than weekly, never less.
  const every = Math.min(DRILL_EVERY_MS, ((f.cadenceDays ?? 7) - 0.5) * DAY)
  if (f.lastProvenAt !== null && nowMs - f.lastProvenAt.getTime() < every) return false
  const last = f.attempts[0]
  if (last !== undefined && nowMs - last.at.getTime() < DRILL_RETRY_MS) return false
  const attempts = f.attempts.filter(
    (a) =>
      nowMs - a.at.getTime() < 7 * DAY &&
      (f.lastProvenAt === null || a.at.getTime() > f.lastProvenAt.getTime()),
  )
  return attempts.length < DRILL_ATTEMPTS_PER_WEEK
}

/**
 * What to restore, in turn: the newest backup, then an older one, both with the whole archive after
 * them. Not a random point in time: PostgreSQL refuses one after which nothing was committed, and on
 * a quiet cluster that would look like a broken backup. Pure.
 */
export function drillTurn(drillsOfRepository: number): readonly SelectionKind[] {
  // A repository with one backup only has no older one.
  return drillsOfRepository % 2 === 0 ? ['latest'] : ['older', 'latest']
}
type SelectionKind = 'latest' | 'older'

/** Why nothing started, as codes the worker's log keeps; `repositoryId` when only that one was passed over. */
export interface Refusal {
  readonly clusterId: string
  readonly repositoryId?: string
  readonly reason: string
}

export interface ScheduledDrillPass {
  /** Clusters where the copy an earlier drill left behind is being removed. */
  readonly clearing: readonly string[]
  readonly drills: readonly string[]
  /** Clusters whose drill is due and cannot run now. */
  readonly refused: readonly Refusal[]
  readonly failed: readonly { readonly clusterId: string; readonly error: unknown }[]
}

export async function scheduleDrills(
  worker: ControlStore,
  context: ScheduleContext,
): Promise<ScheduledDrillPass> {
  const clearing: string[] = []
  const drills: string[] = []
  const refused: Refusal[] = []
  const failed: { clusterId: string; error: unknown }[] = []
  const pass = { clearing, drills, refused, failed }
  const { rows } = await worker.query(
    'backups.scheduled_drill.clusters',
    `SELECT DISTINCT r.cluster_id FROM backups.repositories r JOIN registry.clusters c USING (cluster_id)
      WHERE r.state <> 'retired' AND r.engine = 'pgbackrest' AND c.state = 'active' ORDER BY r.cluster_id`,
  )
  // A copy holds production data and is removed at any hour, before anything new starts.
  for (const row of rows) {
    const clusterId = row.text('cluster_id')
    try {
      const cleared = await worker.transaction('backups.scheduled_drill.clear', (tx) =>
        clearLeft(tx, context, clusterId),
      )
      if (cleared) clearing.push(clusterId)
    } catch (error) {
      if (error instanceof BackupError) refused.push({ clusterId, reason: refusalOf(error) })
      else failed.push({ clusterId, error })
    }
  }
  // The copies above go also where the schedule was switched off since.
  if (!drillsScheduled(context.plan.execution)) return pass
  for (const row of rows) {
    const clusterId = row.text('cluster_id')
    const skipped: Refusal[] = []
    try {
      const outcome = await worker.transaction('backups.scheduled_drill', (tx) =>
        scheduleOne(tx, context, clusterId, skipped),
      )
      if (outcome === 'drill') drills.push(clusterId)
      // One at a time in the whole installation: two of them may share a host. The next cluster
      // follows in a later pass.
      if (outcome === 'drill' || outcome === 'elsewhere') break
    } catch (error) {
      if (error instanceof DrillRefused) {
        if (error.reason !== undefined) refused.push({ clusterId, reason: error.reason })
      } else if (error instanceof BackupError) {
        refused.push({ clusterId, reason: refusalOf(error) })
      } else {
        // One cluster's failure never stops the drills of the others; the caller reports it.
        failed.push({ clusterId, error })
      }
    } finally {
      refused.push(...skipped)
    }
  }
  return pass
}

/** After a discard that did not succeed the next one waits an hour, then twice as long, at most a day. */
export function discardDue(attempts: number, last: Date | null, nowMs: number): boolean {
  if (last === null) return true
  return nowMs - last.getTime() >= Math.min(2 ** Math.max(attempts - 1, 0), 24) * HOUR
}

/**
 * Discards the copy of a drill the system started, when that drill is over and did not remove it
 * itself: its node was away, or its verification ended in an error. What a person started stays
 * theirs. One copy per pass; whether the time of day fits does not matter here.
 */
async function clearLeft(tx: Tx, context: ScheduleContext, clusterId: string): Promise<boolean> {
  await lockSchedule(tx)
  const nowMs = context.plan.policy.clock.nowMs()
  const { rows } = await tx.query(
    'backups.scheduled_drill.leftovers',
    `SELECT x.restore_id, count(a.operation_id)::int AS attempts, max(a.created_at) AS last_attempt,
            coalesce(bool_or(a.state NOT IN ${OVER}), false) AS open
       FROM backups.restores x JOIN operations.operations o USING (operation_id)
       LEFT JOIN (SELECT d.operation_id, d.created_at, d.state, d.actor_kind, ${CONTENT} ->> 'restoreId' AS restore_id
                    FROM operations.operations d JOIN operations.plan_bodies b ON b.plan_id = d.plan_id
                   WHERE d.kind = 'restore.discard') a
         ON a.restore_id = x.restore_id
            -- One a person planned waits for the very operation this one closes.
        AND NOT (o.state = 'needs_attention' AND a.actor_kind <> 'system'
                 AND a.state IN ('queued', 'awaiting_approval'))
      WHERE x.cluster_id = $1 AND x.purpose = 'drill' AND x.state NOT IN ('discarded', 'promoted')
        -- Where the node was given up and no newer one is on its server, nobody answers a discard.
        AND EXISTS (SELECT 1 FROM nodes.nodes n JOIN nodes.nodes l ON l.server_id = n.server_id
                     WHERE n.node_id = x.node_id AND l.state NOT IN ('revoked', 'decommissioned', 'binding_failed'))
        AND o.actor_kind = 'system' AND o.apply_outcome IS DISTINCT FROM 'not_applied'
        -- An unknown start is asked again by the operation itself; then its drill ends and discards.
        -- One whose verification ended in an error may still be verified again by a person while
        -- its run can go on; after the limit of a drill it is over.
        AND (o.state IN ${OVER} OR (o.state = 'needs_attention' AND o.apply_outcome <> 'unknown'
                                    AND x.created_at < $2::timestamptz))
      GROUP BY x.restore_id, x.created_at ORDER BY x.created_at`,
    [clusterId, new Date(nowMs - SCHEDULED_DRILL_MAX_MS - 15 * 60_000).toISOString()],
  )
  let refusal: BackupError | undefined
  for (const r of rows) {
    if (r.json('open') === true) continue
    if (!discardDue(r.int('attempts'), r.dateOrNull('last_attempt'), nowMs)) continue
    try {
      const restoreId = r.text('restore_id')
      const plan = await planRestoreDiscard(tx, context.plan, 'system', clusterId, restoreId)
      await acceptScheduled(tx, context, plan)
      return true
    } catch (error) {
      // The planner refuses before it writes. A server that does not answer keeps no other copy waiting.
      if (!(error instanceof BackupError)) throw error
      refusal ??= error
    }
  }
  if (refusal !== undefined) throw refusal
  return false
}

/** Nothing could start: the pass rolls back, so no night leaves a pile of denied plans behind. */
class DrillRefused extends Error {
  readonly reason: string | undefined
  /** Without a reason: each repository has its own. */
  constructor(reason?: string) {
    super('the scheduled drill cannot run now')
    this.reason = reason
  }
}

function refusalOf(error: BackupError): string {
  const reason = error.details?.['reason']
  return typeof reason === 'string' ? reason : error.code
}

async function scheduleOne(
  tx: Tx,
  context: ScheduleContext,
  clusterId: string,
  /** Why a repository was passed over for the next one. */
  skipped: Refusal[],
): Promise<'drill' | 'not_due' | 'elsewhere'> {
  await lockSchedule(tx)
  const nowMs = context.plan.policy.clock.nowMs()
  const backups = await backupTimes(tx, clusterId, 'drill')
  if (!startTime(backups, nowMs, SCHEDULE_HOURS)) return 'not_due'
  const facts = await drillFacts(tx, clusterId)
  if (!drillDue(facts, nowMs)) return 'not_due'
  const obstacle = await obstacleOf(tx, clusterId)
  if (obstacle === 'elsewhere') return 'elsewhere'
  if (obstacle !== undefined) throw new DrillRefused(obstacle)
  if (await scratchLeft(tx, clusterId)) throw new DrillRefused('scratch_left')
  // Asked before a plan is made: an agent that cannot count what it restored, or cannot stop a run
  // of the schedule, gets none.
  await drillNodeFor(tx, clusterId, nowMs, [
    ...(RUN_CAPABILITIES['restore.drill'] ?? []),
    'run.cancel@1',
  ])
  // One repository that cannot be restored from now never keeps the others from their drill.
  for (const repository of await repositoriesInTurn(tx, clusterId, facts.attempts)) {
    const outcome = await drillFrom(tx, context, clusterId, repository, backups, nowMs)
    if (typeof outcome === 'string') return outcome
    skipped.push({ clusterId, repositoryId: repository.repositoryId, reason: outcome.reason })
  }
  throw new DrillRefused(skipped.length === 0 ? 'no_backup_selectable' : undefined)
}

async function drillFrom(
  tx: Tx,
  context: ScheduleContext,
  clusterId: string,
  repository: DrillRepository,
  backups: readonly BackupTime[],
  nowMs: number,
): Promise<'drill' | { readonly reason: string }> {
  if (repository.tooLong) return { reason: 'drill_too_long' }
  const needs = needsMs(
    await lastRuns(tx, repository.repositoryId, 'restore'),
    SCHEDULED_DRILL_MAX_MS,
  )
  const slot = quietSlot(backups, nowMs, Math.min(needs, SCHEDULED_DRILL_MAX_MS), SCHEDULE_HOURS)
  if (slot === undefined) return { reason: 'backup_time_near' }
  let refusal = { reason: 'no_backup_selectable' }
  for (const kind of drillTurn(repository.tries)) {
    const planned = await tryPlan(() =>
      planDrill(
        tx,
        context.plan,
        'system',
        clusterId,
        { repositoryId: repository.repositoryId as never, selection: { kind } },
        slot,
      ),
    )
    if ('planId' in planned) {
      await acceptScheduled(tx, context, planned)
      return 'drill'
    }
    refusal = planned
  }
  return refusal
}

/** The plan, or why there is none. The planners refuse before they write. */
async function tryPlan(
  plan: () => Promise<PlanRecord>,
): Promise<PlanRecord | { readonly reason: string }> {
  try {
    const planned = await plan()
    if (planned.decision !== 'deny') return planned
    // The rule's id, which is a code the log keeps.
    return { reason: denyingRules(planned)[0] ?? 'policy_denied' }
  } catch (error) {
    if (!(error instanceof BackupError)) throw error
    return { reason: refusalOf(error) }
  }
}

function denyingRules(plan: PlanRecord): string[] {
  const policy = plan.body['policy']
  const rules = isJsonObject(policy) && Array.isArray(policy['rules']) ? policy['rules'] : []
  return rules.flatMap((r) =>
    isJsonObject(r) && ['fail', 'unknown'].includes(String(r['result'])) ? [String(r['id'])] : [],
  )
}

async function drillFacts(tx: Tx, clusterId: string): Promise<DrillFacts> {
  const { rows } = await tx.query(
    'backups.scheduled_drill.facts',
    `SELECT (SELECT max(d.finished_at) FROM backups.drills d
              WHERE d.cluster_id = $1 AND d.mode = 'control_plane' AND d.outcome = 'passed'
                AND ${DRILL_COUNTED}) AS last_proven_at,
            (SELECT (p.body ->> 'drillCadenceDays')::int FROM backups.policies p
              WHERE p.cluster_id = $1 AND p.state = 'active') AS cadence_days`,
    [clusterId],
  )
  const { rows: operations } = await tx.query(
    'backups.scheduled_drill.attempts',
    `SELECT o.created_at, ${CONTENT} ->> 'repositoryId' AS repository_id,
            EXISTS (SELECT 1 FROM operations.operation_events e
                     WHERE e.operation_id = o.operation_id AND e.detail ->> 'reason' = 'time_limit') AS time_limit
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE o.kind = 'restore.drill' AND o.actor_kind = 'system'
        AND o.created_at > now() - interval '8 days' AND ${CONTENT} ->> 'clusterId' = $1
      ORDER BY o.created_at DESC`,
    [clusterId],
  )
  return {
    lastProvenAt: rows[0]?.dateOrNull('last_proven_at') ?? null,
    cadenceDays: rows[0]?.intOrNull('cadence_days') ?? null,
    attempts: operations.map((o) => ({
      repositoryId: o.text('repository_id'),
      at: o.date('created_at'),
      timeLimit: o.json('time_limit') === true,
    })),
  }
}

const OVER = `('succeeded', 'failed', 'verification_failed', 'canceled')`

/** A copy of an earlier drill still on the disk: another one beside it could fill the volume. */
async function scratchLeft(tx: Tx, clusterId: string): Promise<boolean> {
  const { rows } = await tx.query(
    'backups.scheduled_drill.left',
    `SELECT 1 AS one FROM backups.restores x JOIN nodes.nodes n ON n.node_id = x.node_id
       LEFT JOIN operations.operations o ON o.operation_id = x.operation_id
      WHERE x.cluster_id = $1 AND x.purpose = 'drill' AND x.state NOT IN ('discarded', 'promoted')
        AND n.server_id = coalesce(
              (SELECT d.server_id FROM backups.policies p JOIN nodes.nodes d ON d.node_id = p.body ->> 'drillNodeId'
                WHERE p.cluster_id = $1 AND p.state = 'active'),
              (SELECT c.server_id FROM registry.clusters c WHERE c.cluster_id = $1))
        AND o.apply_outcome IS DISTINCT FROM 'not_applied' LIMIT 1`,
    [clusterId],
  )
  return rows.length > 0
}

interface DrillRepository {
  readonly repositoryId: string
  /** Drills so far, those refused before they began included. */
  readonly tries: number
  /** One of this week had all the time there is and did not get through; it is not repeated. */
  readonly tooLong: boolean
}

/** The live repositories, the one drilled or tried longest ago first. */
async function repositoriesInTurn(
  tx: Tx,
  clusterId: string,
  attempts: readonly DrillAttempt[],
): Promise<DrillRepository[]> {
  const { rows } = await tx.query(
    'backups.scheduled_drill.repositories',
    `SELECT r.repository_id,
            (SELECT count(*)::int FROM backups.drills d
              WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane') AS drills,
            (SELECT max(d.created_at) FROM backups.drills d
              WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane') AS last_drill
       FROM backups.repositories r
      WHERE r.cluster_id = $1 AND r.state <> 'retired' AND r.engine = 'pgbackrest'
      ORDER BY r.priority, r.repository_id`,
    [clusterId],
  )
  return rows
    .map((row) => {
      const repositoryId = row.text('repository_id')
      // A drill refused before it began left no drill row, only its operation.
      const lastDrill = row.dateOrNull('last_drill')?.getTime() ?? 0
      const refused = attempts.filter(
        (a) => a.repositoryId === repositoryId && a.at.getTime() > lastDrill,
      )
      return {
        repositoryId,
        last: Math.max(lastDrill, refused[0]?.at.getTime() ?? 0),
        tries: row.int('drills') + refused.length,
        tooLong: attempts.some((a) => a.repositoryId === repositoryId && a.timeLimit === true),
      }
    })
    .sort((a, b) => a.last - b.last)
}
