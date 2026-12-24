import { EXDB_LOCK_NAMESPACE, lockKey2, type Tx } from '@exponetdb/control-store'
import { acceptPlan, type PlanRecord, WORKER_ACTOR } from '@exponetdb/operations'
import { type RegistryAcceptContext, registryAcceptDependencies } from '@exponetdb/registry'
import { HELD_BACK, restoreComing } from './kinds.ts'
import type { BackupPlanContext } from './plans.ts'
import type { BackupTime, StartHours } from './quiet.ts'
import { closeReleasedRuns, RUN_OPEN } from './released.ts'

/** What the check of new backups and the weekly drill share: both start by themselves, at night. */

const MINUTE = 60_000

/** They start in these hours (UTC), when the host has the least other work. */
export const SCHEDULE_HOURS: StartHours = { from: 0, to: 5 }
/** The least time a run is given, however short the last ones were. */
const NEEDS_LEAST_MS = 10 * MINUTE

export interface ScheduleContext {
  readonly plan: BackupPlanContext
  readonly accept: RegistryAcceptContext
}

/** SQL: the content of the plan body `b`. */
export const CONTENT = `(replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'content')`

/** One pass at a time decides, whether about checks or about drills: never does one of each start. */
export async function lockSchedule(tx: Tx): Promise<void> {
  await tx.query('backups.schedule.lock', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
    EXDB_LOCK_NAMESPACE,
    lockKey2('backups/scheduled'),
  ])
}

export async function acceptScheduled(
  tx: Tx,
  context: ScheduleContext,
  plan: PlanRecord,
): Promise<void> {
  const accepted = await acceptPlan(
    tx,
    { planId: plan.planId, actor: WORKER_ACTOR },
    registryAcceptDependencies(tx, context.accept, 'system'),
  )
  if (accepted.status !== 'accepted') throw accepted.error
}

/** What stands in the way now: other work on the cluster's backups, or a check or drill elsewhere. */
export async function obstacleOf(
  tx: Tx,
  clusterId: string,
): Promise<'cluster_busy' | 'elsewhere' | undefined> {
  await closeReleasedRuns(tx, clusterId)
  const { rows } = await tx.query(
    'backups.schedule.open',
    `SELECT ${CONTENT} ->> 'clusterId' = $1 AS own
       FROM operations.operations q JOIN operations.plan_bodies b ON b.plan_id = q.plan_id
      WHERE q.state IN ('queued', 'running', 'verifying', 'needs_reconciliation')
        AND ((q.kind IN ('backup.run', 'restore.execute', 'restore.discard') AND ${CONTENT} ->> 'clusterId' = $1)
          -- Checks and drills run in the one lane of the worker, whoever asked for them.
          OR q.kind IN ('backup.verify', 'restore.drill')
             AND (${CONTENT} ->> 'clusterId' = $1 OR NOT (q.state = 'queued' AND ${HELD_BACK})))
     UNION ALL
     ${restoreComing('$1')}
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

/**
 * When backups were made in the last weeks, by whomever, on the server that has the work; monthly ones
 * too. A check reads on the cluster's own server, a drill where its policy says (ADR-0044).
 */
export async function backupTimes(
  tx: Tx,
  clusterId: string,
  purpose: 'check' | 'drill',
): Promise<BackupTime[]> {
  const { rows } = await tx.query(
    'backups.schedule.times',
    `SELECT DISTINCT date_trunc('minute', b.started_at) AS started_at, date_trunc('minute', b.finished_at) AS finished_at
       FROM backups.catalog b JOIN backups.repositories r USING (repository_id)
       JOIN registry.clusters c ON c.cluster_id = r.cluster_id
       LEFT JOIN LATERAL (
            SELECT n.server_id FROM backups.policies p JOIN nodes.nodes n ON n.node_id = p.body ->> 'drillNodeId'
             WHERE $2 AND p.cluster_id = $1 AND p.state = 'active') elsewhere ON true
      WHERE CASE WHEN elsewhere.server_id IS NOT NULL THEN c.server_id = elsewhere.server_id
                 ELSE c.cluster_id = $1
                   OR c.server_id = (SELECT o.server_id FROM registry.clusters o WHERE o.cluster_id = $1) END
        AND b.started_at > clock_timestamp() - interval '40 days' AND b.finished_at >= b.started_at`,
    [clusterId, purpose === 'drill'],
  )
  return rows.map((row) => ({
    startedAt: row.date('started_at'),
    finishedAt: row.date('finished_at'),
  }))
}

export interface LastRun {
  readonly ms: number
  readonly complete: boolean
}

/** How long the last three runs of this kind in this repository took on the node, and the last that got through. */
export async function lastRuns(
  tx: Tx,
  repositoryId: string,
  purpose: 'verify' | 'restore',
): Promise<LastRun[]> {
  const { rows } = await tx.query(
    'backups.schedule.runs',
    `WITH runs AS (
       SELECT r.run_id, r.started_at, (extract(epoch FROM r.finished_at - r.started_at) * 1000)::float8 AS ms,
              r.state = 'succeeded' AS complete
         FROM backups.runs r
        WHERE r.repository_id = $1 AND r.purpose = $2 AND r.finished_at > r.started_at
          AND r.state IN ('succeeded', 'failed', 'canceled'))
     (SELECT * FROM runs ORDER BY started_at DESC LIMIT 3)
     UNION
     (SELECT * FROM runs WHERE complete ORDER BY started_at DESC LIMIT 1)`,
    [repositoryId, purpose],
  )
  return rows.map((row) => ({
    ms: Number(row.json('ms')),
    complete: row.json('complete') === true,
  }))
}

/**
 * The time a run needs, from the last ones: half as much again as the longest, and twice as long as
 * one that did not get through; at least `unknownMs` while none ever got through. Pure.
 */
export function needsMs(runs: readonly LastRun[], unknownMs: number): number {
  const least = runs.some((r) => r.complete) ? NEEDS_LEAST_MS : unknownMs
  return Math.max(least, ...runs.map((r) => r.ms * (r.complete ? 1.5 : 2)))
}
