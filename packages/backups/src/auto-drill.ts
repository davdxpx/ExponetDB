import { type ControlStore, EXDB_LOCK_NAMESPACE, lockKey2, type Tx } from '@exponetdb/control-store'
import { isJsonObject } from '@exponetdb/kernel'
import { acceptPlan, type PlanRecord, WORKER_ACTOR } from '@exponetdb/operations'
import { type RegistryAcceptContext, registryAcceptDependencies } from '@exponetdb/registry'
import { DRILL_COUNTED } from './census.ts'
import { BackupError } from './errors.ts'
import { SCHEDULED_DRILL_MAX_MS } from './kinds.ts'
import {
  type BackupPlanContext,
  drillNodeFor,
  planBackupVerify,
  planDrill,
  planRestoreDiscard,
  RUN_CAPABILITIES,
} from './plans.ts'

/**
 * The drill that runs by itself (restore.md §6): every week the worker
 * restores each observed cluster into scratch, counts it, compares it with
 * the running one and discards it, as a drill a person starts. Its record,
 * its findings and its audit events are the same.
 */

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A counted drill that passed is repeated after this long; half a day early, so it stays in its night. */
export const DRILL_EVERY_MS = 6.5 * DAY
/** After an attempt that did not pass, the next one waits this long. */
export const DRILL_RETRY_MS = 20 * HOUR
/** Attempts within one week, so a drill that keeps failing never becomes a nightly load. */
export const DRILL_ATTEMPTS_PER_WEEK = 3
/** Drills start in these hours (UTC), when the host has the least other work. */
export const DRILL_HOURS = { from: 0, to: 5 } as const
/** A repository without a backup verified within this time gets a verification before the drill. */
const VERIFIED_WITHIN_MS = 7 * DAY

export interface DrillFacts {
  /** The last counted drill that passed, whoever started it. */
  readonly lastProvenAt: Date | null
  /** Drills and verifications the system started, newest first. */
  readonly attempts: readonly DrillAttempt[]
  readonly cadenceDays: number | null
}

export interface DrillAttempt {
  readonly kind: 'drill' | 'verify'
  readonly repositoryId: string
  readonly at: Date
}

/** Whether a cluster's drill is due now. Pure. */
export function drillDue(f: DrillFacts, nowMs: number): boolean {
  const hour = new Date(nowMs).getUTCHours()
  if (hour < DRILL_HOURS.from || hour >= DRILL_HOURS.to) return false
  // A policy may ask for drills more often than weekly, never less.
  const every = Math.min(DRILL_EVERY_MS, ((f.cadenceDays ?? 7) - 0.5) * DAY)
  if (f.lastProvenAt !== null && nowMs - f.lastProvenAt.getTime() < every) return false
  const drills = f.attempts.filter((a) => a.kind === 'drill')
  const last = drills[0]
  if (last !== undefined && nowMs - last.at.getTime() < DRILL_RETRY_MS) return false
  const attempts = drills.filter(
    (a) =>
      nowMs - a.at.getTime() < 7 * DAY &&
      (f.lastProvenAt === null || a.at.getTime() > f.lastProvenAt.getTime()),
  )
  return attempts.length < DRILL_ATTEMPTS_PER_WEEK
}

/**
 * Whether a repository without a freshly verified backup gets a verification now: at most one in
 * a day and three in a week, so a drill that never follows is not a nightly read of a backup. Pure.
 */
export function verificationDue(
  attempts: readonly DrillAttempt[],
  repositoryId: string,
  nowMs: number,
): boolean {
  const own = attempts.filter(
    (a) =>
      a.kind === 'verify' && a.repositoryId === repositoryId && nowMs - a.at.getTime() < 7 * DAY,
  )
  return (
    own.length < DRILL_ATTEMPTS_PER_WEEK &&
    own.every((a) => nowMs - a.at.getTime() >= DRILL_RETRY_MS)
  )
}

/** What to restore, in turn: the newest backup, a random point in time, an older backup. Pure. */
export function drillTurn(drillsOfRepository: number): readonly SelectionKind[] {
  const turn: SelectionKind[] = ['latest', 'pitr_random', 'older']
  const first = turn[drillsOfRepository % turn.length] ?? 'latest'
  // What the repository cannot offer (one backup only, no archive time) gives way to the newest.
  return first === 'latest' ? ['latest'] : [first, 'latest']
}
type SelectionKind = 'latest' | 'pitr_random' | 'older'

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
  /** Clusters whose newest backup is verified first; the drill follows in a later pass. */
  readonly verifying: readonly string[]
  /** Clusters whose drill is due and cannot run now. */
  readonly refused: readonly Refusal[]
  readonly failed: readonly { readonly clusterId: string; readonly error: unknown }[]
}

export interface ScheduledDrillContext {
  readonly plan: BackupPlanContext
  readonly accept: RegistryAcceptContext
}

export async function scheduleDrills(
  worker: ControlStore,
  context: ScheduledDrillContext,
): Promise<ScheduledDrillPass> {
  const clearing: string[] = []
  const drills: string[] = []
  const verifying: string[] = []
  const refused: Refusal[] = []
  const failed: { clusterId: string; error: unknown }[] = []
  const pass = { clearing, drills, verifying, refused, failed }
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
  // An installation that has not activated restores into scratch runs none.
  if (context.plan.execution.restores === 'disabled') return pass
  for (const row of rows) {
    const clusterId = row.text('cluster_id')
    const skipped: Refusal[] = []
    try {
      const outcome = await worker.transaction('backups.scheduled_drill', (tx) =>
        scheduleOne(tx, context, clusterId, skipped),
      )
      if (outcome === 'drill') drills.push(clusterId)
      else if (outcome === 'verify') verifying.push(clusterId)
      // One at a time in the whole installation: a drill holds the worker's operations until it is
      // over, and two of them may share a host. The next cluster follows in a later pass.
      if (outcome === 'drill' || outcome === 'verify' || outcome === 'elsewhere') break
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
async function clearLeft(
  tx: Tx,
  context: ScheduledDrillContext,
  clusterId: string,
): Promise<boolean> {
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
      await accept(tx, context, plan)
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

async function lockSchedule(tx: Tx): Promise<void> {
  await tx.query('backups.scheduled_drill.lock', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
    EXDB_LOCK_NAMESPACE,
    lockKey2('backups/scheduled-drill'),
  ])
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
  context: ScheduledDrillContext,
  clusterId: string,
  /** Why a repository was passed over for the next one. */
  skipped: Refusal[],
): Promise<'drill' | 'verify' | 'not_due' | 'elsewhere'> {
  await lockSchedule(tx)
  const nowMs = context.plan.policy.clock.nowMs()
  const facts = await drillFacts(tx, clusterId)
  if (!drillDue(facts, nowMs)) return 'not_due'
  const obstacle = await obstacleOf(tx, clusterId)
  if (obstacle === 'elsewhere') return 'elsewhere'
  if (obstacle !== undefined) throw new DrillRefused(obstacle)
  // Asked before a verification starts: an agent that cannot count what it restored gets none.
  // One that cannot cancel a run could not be held to the time limit.
  await drillNodeFor(tx, clusterId, nowMs, [
    ...(RUN_CAPABILITIES['restore.drill'] ?? []),
    'run.cancel@1',
  ])
  // One repository that cannot be restored from now never keeps the others from their drill.
  for (const repository of await repositoriesInTurn(tx, clusterId, facts.attempts)) {
    const outcome = await drillFrom(tx, context, clusterId, repository, facts, nowMs)
    if (typeof outcome === 'string') return outcome
    skipped.push({ clusterId, repositoryId: repository.repositoryId, reason: outcome.reason })
  }
  throw new DrillRefused(skipped.length === 0 ? 'no_backup_selectable' : undefined)
}

async function drillFrom(
  tx: Tx,
  context: ScheduledDrillContext,
  clusterId: string,
  repository: DrillRepository,
  facts: DrillFacts,
  nowMs: number,
): Promise<'drill' | 'verify' | { readonly reason: string }> {
  // The policy restores only what the engine verified. Where that is too long ago the newest backup
  // is verified first; where that cannot be, the newest verified one is still worth a drill.
  if (
    repository.newest !== null &&
    !repository.freshlyVerified &&
    verificationDue(facts.attempts, repository.repositoryId, nowMs)
  ) {
    const backupId = repository.newest
    const planned = await tryPlan(() =>
      planBackupVerify(tx, context.plan, 'system', clusterId, backupId),
    )
    if ('planId' in planned) {
      await accept(tx, context, planned)
      return 'verify'
    }
    if (!repository.anyVerified) return planned
  }
  let refusal = { reason: 'no_backup_selectable' }
  for (const kind of drillTurn(repository.tries)) {
    const planned = await tryPlan(() =>
      planDrill(tx, context.plan, 'system', clusterId, {
        repositoryId: repository.repositoryId as never,
        selection: { kind },
      }),
    )
    if ('planId' in planned) {
      await accept(tx, context, planned)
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

async function accept(tx: Tx, context: ScheduledDrillContext, plan: PlanRecord): Promise<void> {
  const accepted = await acceptPlan(
    tx,
    { planId: plan.planId, actor: WORKER_ACTOR },
    registryAcceptDependencies(tx, context.accept, 'system'),
  )
  if (accepted.status !== 'accepted') throw accepted.error
}

const CONTENT = `(replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'content')`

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
    `SELECT o.kind, o.created_at, ${CONTENT} ->> 'repositoryId' AS repository_id
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE o.kind IN ('backup.verify', 'restore.drill') AND o.actor_kind = 'system'
        AND o.created_at > now() - interval '8 days' AND ${CONTENT} ->> 'clusterId' = $1
      ORDER BY o.created_at DESC`,
    [clusterId],
  )
  return {
    lastProvenAt: rows[0]?.dateOrNull('last_proven_at') ?? null,
    cadenceDays: rows[0]?.intOrNull('cadence_days') ?? null,
    attempts: operations.map((o) => ({
      kind: o.text('kind') === 'restore.drill' ? 'drill' : 'verify',
      repositoryId: o.text('repository_id'),
      at: o.date('created_at'),
    })),
  }
}

const OVER = `('succeeded', 'failed', 'verification_failed', 'canceled')`

/** What stands in the way of a drill now: another run, or something a person has to settle first. */
async function obstacleOf(tx: Tx, clusterId: string): Promise<string | undefined> {
  const { rows } = await tx.query(
    'backups.scheduled_drill.open',
    `SELECT o.state = 'needs_attention' AS stuck, ${CONTENT} ->> 'clusterId' = $1 AS own
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE o.state NOT IN ${OVER}
        AND ((o.kind IN ('backup.run', 'backup.verify', 'restore.drill', 'restore.execute', 'restore.discard')
              AND ${CONTENT} ->> 'clusterId' = $1)
          OR (o.kind IN ('backup.verify', 'restore.drill') AND o.actor_kind = 'system' AND o.state <> 'needs_attention'))`,
    [clusterId],
  )
  if (rows.some((row) => row.json('own') === true && row.json('stuck') === true)) {
    return 'operation_needs_attention'
  }
  if (rows.some((row) => row.json('own') === true)) return 'cluster_busy'
  if (rows.length > 0) return 'elsewhere'
  // A copy of an earlier drill still on the disk the next one would use: beside it the volume could fill.
  const { rows: left } = await tx.query(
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
  return left.length > 0 ? 'scratch_left' : undefined
}

interface DrillRepository {
  readonly repositoryId: string
  /** Drills so far, those refused before they began included. */
  readonly tries: number
  readonly newest: string | null
  readonly freshlyVerified: boolean
  readonly anyVerified: boolean
}

/** The live repositories, the one drilled or tried longest ago first. */
async function repositoriesInTurn(
  tx: Tx,
  clusterId: string,
  attempts: readonly DrillAttempt[],
): Promise<DrillRepository[]> {
  const VERIFIED = `FROM backups.catalog c WHERE c.repository_id = r.repository_id AND c.state = 'succeeded'
                      AND c.divergence = 'none' AND c.verification_state = 'passed'`
  const { rows } = await tx.query(
    'backups.scheduled_drill.repositories',
    `SELECT r.repository_id,
            (SELECT count(*)::int FROM backups.drills d
              WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane') AS drills,
            (SELECT max(d.created_at) FROM backups.drills d
              WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane') AS last_drill,
            (SELECT c.backup_id FROM backups.catalog c
              WHERE c.repository_id = r.repository_id AND c.state = 'succeeded' AND c.divergence = 'none'
              ORDER BY c.finished_at DESC NULLS LAST LIMIT 1) AS newest,
            EXISTS (SELECT ${VERIFIED}
                      AND c.verified_at > now() - $2::float8 * interval '1 millisecond') AS freshly_verified,
            EXISTS (SELECT ${VERIFIED}) AS any_verified
       FROM backups.repositories r
      WHERE r.cluster_id = $1 AND r.state <> 'retired' AND r.engine = 'pgbackrest'
      ORDER BY r.priority, r.repository_id`,
    [clusterId, VERIFIED_WITHIN_MS],
  )
  return rows
    .map((row) => {
      const repositoryId = row.text('repository_id')
      // A drill refused before it began left no drill row, only its operation.
      const lastDrill = row.dateOrNull('last_drill')?.getTime() ?? 0
      const refused = attempts.filter(
        (a) => a.kind === 'drill' && a.repositoryId === repositoryId && a.at.getTime() > lastDrill,
      )
      return {
        repositoryId,
        last: Math.max(lastDrill, refused[0]?.at.getTime() ?? 0),
        tries: row.int('drills') + refused.length,
        newest: row.textOrNull('newest'),
        freshlyVerified: row.json('freshly_verified') === true,
        anyVerified: row.json('any_verified') === true,
      }
    })
    .sort((a, b) => a.last - b.last)
}
