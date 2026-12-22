import {
  type ControlStore,
  EXDB_LOCK_NAMESPACE,
  lockKey2,
  type Row,
  type Tx,
} from '@exponetdb/control-store'
import { isJsonObject } from '@exponetdb/kernel'
import { acceptPlan, type PlanRecord, WORKER_ACTOR } from '@exponetdb/operations'
import { type RegistryAcceptContext, registryAcceptDependencies } from '@exponetdb/registry'
import { DRILL_COUNTED } from './census.ts'
import { BackupError } from './errors.ts'
import { type BackupPlanContext, planBackupVerify, planDrill } from './plans.ts'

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
/** A verification older than this is made again before the drill. */
const VERIFIED_WITHIN_MS = 7 * DAY

export interface DrillFacts {
  /** The last counted drill that passed, whoever started it. */
  readonly lastProvenAt: Date | null
  /** Drills and verifications the system started, newest first. */
  readonly attempts: readonly { readonly kind: 'drill' | 'verify'; readonly at: Date }[]
  /** An operation of the cluster's backups that is not over. */
  readonly busy: boolean
  readonly cadenceDays: number | null
}

/** Whether a cluster's drill is due now. Pure. */
export function drillDue(f: DrillFacts, nowMs: number): boolean {
  const hour = new Date(nowMs).getUTCHours()
  if (f.busy || hour < DRILL_HOURS.from || hour >= DRILL_HOURS.to) return false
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

/** What to restore, in turn: the newest backup, a random point in time, an older backup. Pure. */
export function drillTurn(drillsOfRepository: number): readonly SelectionKind[] {
  const turn: SelectionKind[] = ['latest', 'pitr_random', 'older']
  const first = turn[drillsOfRepository % turn.length] ?? 'latest'
  // What the repository cannot offer (one backup only, no archive time) gives way to the newest.
  return first === 'latest' ? ['latest'] : [first, 'latest']
}
type SelectionKind = 'latest' | 'pitr_random' | 'older'

export interface ScheduledDrillPass {
  readonly drills: readonly string[]
  /** Clusters whose newest backup is verified first; the drill follows in a later pass. */
  readonly verifying: readonly string[]
  /** Clusters whose drill is due and cannot run now. */
  readonly refused: readonly { readonly clusterId: string; readonly reason: string }[]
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
  const drills: string[] = []
  const verifying: string[] = []
  const refused: { clusterId: string; reason: string }[] = []
  const failed: { clusterId: string; error: unknown }[] = []
  // An installation that has not activated restores into scratch runs none.
  if (context.plan.execution.restores === 'disabled') return { drills, verifying, refused, failed }
  const { rows } = await worker.query(
    'backups.scheduled_drill.clusters',
    `SELECT DISTINCT r.cluster_id FROM backups.repositories r JOIN registry.clusters c USING (cluster_id)
      WHERE r.state <> 'retired' AND r.engine = 'pgbackrest' AND c.state = 'active' ORDER BY r.cluster_id`,
  )
  for (const row of rows) {
    const clusterId = row.text('cluster_id')
    try {
      const outcome = await worker.transaction('backups.scheduled_drill', (tx) =>
        scheduleOne(tx, context, clusterId),
      )
      if (outcome === 'drill') drills.push(clusterId)
      else if (outcome === 'verify') verifying.push(clusterId)
    } catch (error) {
      if (error instanceof DrillRefused) {
        refused.push({ clusterId, reason: error.reason })
      } else if (error instanceof BackupError) {
        refused.push({ clusterId, reason: refusalOf(error) })
      } else {
        // One cluster's failure never stops the drills of the others; the caller reports it.
        failed.push({ clusterId, error })
      }
    }
  }
  return { drills, verifying, refused, failed }
}

/** Nothing could start: the pass rolls back, so no night leaves a pile of denied plans behind. */
class DrillRefused extends Error {
  readonly reason: string
  constructor(reason: string) {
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
): Promise<'drill' | 'verify' | 'not_due'> {
  await tx.query('backups.scheduled_drill.lock', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
    EXDB_LOCK_NAMESPACE,
    lockKey2(`backups/scheduled-drill/${clusterId}`),
  ])
  const nowMs = context.plan.policy.clock.nowMs()
  const facts = await drillFacts(tx, clusterId)
  if (!drillDue(facts, nowMs)) return 'not_due'
  let refusal = { reason: 'no_backup_selectable' }
  // One repository that cannot be restored from now never keeps the others from their drill.
  for (const repository of await repositoriesInTurn(tx, clusterId)) {
    const outcome = await drillFrom(tx, context, clusterId, repository, facts, nowMs)
    if (typeof outcome === 'string') return outcome
    refusal = outcome
  }
  throw new DrillRefused(refusal.reason)
}

async function drillFrom(
  tx: Tx,
  context: ScheduledDrillContext,
  clusterId: string,
  repository: DrillRepository,
  facts: DrillFacts,
  nowMs: number,
): Promise<'drill' | 'verify' | { readonly reason: string }> {
  // The policy restores only what the engine verified. A fresh verification is worth one attempt a
  // day; without it the drill uses the newest backup that has one.
  const verified = facts.attempts.find((a) => a.kind === 'verify')
  if (
    repository.newest !== null &&
    !repository.newestVerified &&
    (verified === undefined || nowMs - verified.at.getTime() > DRILL_RETRY_MS)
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
  for (const kind of drillTurn(repository.drills)) {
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
    return { reason: `policy_denied: ${denyingRules(planned).join(', ')}` }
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

const CLUSTER_OF_PLAN = `(replace(b.body, '\\u0000', '\\ufffd')::jsonb #>> '{content,clusterId}')`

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
    'backups.scheduled_drill.operations',
    `SELECT o.kind, o.created_at, o.actor_kind = 'system' AS system,
            o.state NOT IN ('succeeded', 'failed', 'verification_failed', 'canceled') AS open
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE o.kind IN ('backup.run', 'backup.verify', 'restore.drill', 'restore.execute', 'restore.discard')
        AND (o.created_at > now() - interval '8 days'
             OR o.state NOT IN ('succeeded', 'failed', 'verification_failed', 'canceled'))
        AND ${CLUSTER_OF_PLAN} = $1
      ORDER BY o.created_at DESC`,
    [clusterId],
  )
  const bool = (row: Row, column: string) => row.json(column) === true
  return {
    lastProvenAt: rows[0]?.dateOrNull('last_proven_at') ?? null,
    cadenceDays: rows[0]?.intOrNull('cadence_days') ?? null,
    busy: operations.some((o) => bool(o, 'open')),
    attempts: operations
      .filter(
        (o) => bool(o, 'system') && ['restore.drill', 'backup.verify'].includes(o.text('kind')),
      )
      .map((o) => ({
        kind: o.text('kind') === 'restore.drill' ? 'drill' : 'verify',
        at: o.date('created_at'),
      })),
  }
}

interface DrillRepository {
  readonly repositoryId: string
  readonly drills: number
  readonly newest: string | null
  readonly newestVerified: boolean
  readonly anyVerified: boolean
}

/** The live repositories, the one drilled longest ago first, with the backup a drill would start from. */
async function repositoriesInTurn(tx: Tx, clusterId: string): Promise<DrillRepository[]> {
  const { rows } = await tx.query(
    'backups.scheduled_drill.repository',
    `SELECT r.repository_id,
            (SELECT count(*)::int FROM backups.drills d
              WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane') AS drills,
            newest.backup_id AS newest,
            coalesce(newest.verification_state = 'passed'
                     AND newest.verified_at > now() - $2::float8 * interval '1 millisecond', false) AS newest_verified,
            EXISTS (SELECT FROM backups.catalog c WHERE c.repository_id = r.repository_id AND c.state = 'succeeded'
                      AND c.divergence = 'none' AND c.verification_state = 'passed') AS any_verified
       FROM backups.repositories r
       LEFT JOIN LATERAL (SELECT c.backup_id, c.verification_state, c.verified_at FROM backups.catalog c
              WHERE c.repository_id = r.repository_id AND c.state = 'succeeded' AND c.divergence = 'none'
              ORDER BY c.finished_at DESC NULLS LAST LIMIT 1) newest ON true
      WHERE r.cluster_id = $1 AND r.state <> 'retired' AND r.engine = 'pgbackrest'
      ORDER BY (SELECT max(d.created_at) FROM backups.drills d
                 WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane') NULLS FIRST,
               r.priority, r.repository_id`,
    [clusterId, VERIFIED_WITHIN_MS],
  )
  return rows.map((row) => ({
    repositoryId: row.text('repository_id'),
    drills: row.int('drills'),
    newest: row.textOrNull('newest'),
    newestVerified: row.json('newest_verified') === true,
    anyVerified: row.json('any_verified') === true,
  }))
}
