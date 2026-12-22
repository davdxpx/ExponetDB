import { nextRun, parseCron } from '@exponetdb/backups'
import { databaseNowMs, type Queryable } from '@exponetdb/control-store'
import {
  AUTOMATIC_CAPABILITIES,
  type CapabilityRunFacts,
  type DrillFacts,
  type JobFacts,
  type MountFacts,
  type NodeFacts,
  type RepositoryFacts,
  type RoleFacts,
  type TaskFacts,
  WATCH_LIMITS,
  type WatchFacts,
} from '@exponetdb/observability'

/**
 * What the self-watch judges (self-observability.md §8), read from the Control
 * Store: process heartbeats, the nodes and the jobs they answered, the backup
 * storages as last read, restore drills, waiting operations and the
 * maintenance tasks. Reads only; the rules are `evaluateWatch`. Every query is
 * bounded, because the watch runs every few seconds. Times are the database's.
 */

const EPOCH_MS = (expression: string) => `floor(extract(epoch FROM ${expression}) * 1000)::float8`

type Row = Awaited<ReturnType<Queryable['query']>>['rows'][number]

function msOrNull(row: Row, column: string): number | null {
  const value = row.json(column)
  return typeof value === 'number' ? value : null
}

function ms(row: Row, column: string): number {
  const value = msOrNull(row, column)
  if (value === null) throw new Error(`self-watch: ${column} has no time`)
  return value
}

/** How the background tasks are judged: the caller knows their intervals and budgets. */
export interface WatchedTask {
  readonly name: string
  readonly intervalSeconds: number
  readonly budgetSeconds: number
}

export interface WatchInput {
  /** Since when the watch runs without a gap, in database time. */
  readonly watchingSinceMs: number
  readonly processNowMs: () => number
  readonly tasks: readonly WatchedTask[]
}

export async function readWatchFacts(q: Queryable, input: WatchInput): Promise<WatchFacts> {
  const nowMs = await databaseNowMs(q)
  const processClockSkewMs = input.processNowMs() - nowMs
  const roles = await readRoles(q)
  const nodes = await readNodes(q)
  return {
    nowMs,
    watchingSinceMs: input.watchingSinceMs,
    processClockSkewMs,
    web: roles.serve,
    gateway: roles.gateway,
    nodes,
    repositories: await readRepositories(q),
    drills: await readDrills(q),
    operations: await readOperations(q),
    tasks: await readTasks(q, input.tasks),
    openKeys: await readOpenKeys(q),
  }
}

async function readRoles(q: Queryable): Promise<{ serve: RoleFacts; gateway: RoleFacts }> {
  const { rows } = await q.query(
    'self_watch.roles',
    `SELECT role, ${EPOCH_MS('max(heartbeat_at)')} AS last_seen,
            ${EPOCH_MS(`min(started_at) FILTER (WHERE stopped_at IS NULL
              AND heartbeat_at > clock_timestamp() - make_interval(secs => $1))`)} AS live_since
       FROM control.process_heartbeats GROUP BY role`,
    [WATCH_LIMITS.roleGoneMs / 1000],
  )
  const of = (role: string): RoleFacts => {
    const row = rows.find((r) => r.text('role') === role)
    return row === undefined
      ? { lastSeenMs: null, liveSinceMs: null }
      : { lastSeenMs: msOrNull(row, 'last_seen'), liveSinceMs: msOrNull(row, 'live_since') }
  }
  return { serve: of('serve'), gateway: of('gateway') }
}

function mountsOf(value: unknown): MountFacts[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((m: Record<string, unknown> | null) =>
    typeof m?.['path'] === 'string' &&
    typeof m['usedBytes'] === 'number' &&
    typeof m['totalBytes'] === 'number'
      ? [
          {
            path: m['path'],
            usedBytes: m['usedBytes'],
            totalBytes: m['totalBytes'],
            inodesUsedPercent:
              typeof m['inodesUsedPercent'] === 'number' ? m['inodesUsedPercent'] : 0,
          },
        ]
      : [],
  )
}

async function readNodes(q: Queryable): Promise<NodeFacts[]> {
  const { rows: nodes } = await q.query(
    'self_watch.nodes',
    `SELECT n.node_id, s.display_name,
            ${EPOCH_MS('n.last_heartbeat_at')} AS heartbeat, ${EPOCH_MS('coalesce(n.bound_at, n.enrolled_at)')} AS bound,
            ${EPOCH_MS('n.last_hello_at')} AS hello, ${EPOCH_MS('n.certificate_expires_at')} AS certificate,
            n.heartbeat -> 'clockSkewMs' AS skew, n.heartbeat #> '{host,mounts}' AS mounts,
            coalesce(n.heartbeat #> '{agent,lastErrors}' @> '["journal_full"]'::jsonb, false) AS journal_full,
            ${EPOCH_MS(`(SELECT min(greatest(j.created_at, j.not_before)) FROM nodes.jobs j
                          WHERE j.node_id = n.node_id AND j.state = 'pending')`)} AS waiting,
            EXISTS (SELECT FROM nodes.jobs j
                     WHERE j.node_id = n.node_id AND j.state IN ('dispatched', 'running')) AS running
       FROM nodes.nodes n JOIN registry.servers s USING (server_id)
      WHERE n.state IN ('active', 'degraded') ORDER BY n.node_id LIMIT 500`,
  )
  if (nodes.length === 0) return []
  // The newest finished jobs of each node; created_at is what the index orders by.
  const { rows: jobs } = await q.query(
    'self_watch.jobs',
    `SELECT n.node_id, j.capability, j.state, j.outcome, j.rejection, j.fetched, j.signed, j.ended
       FROM unnest($1::text[]) AS n(node_id)
      CROSS JOIN LATERAL (
        SELECT * FROM (
          SELECT x.capability, x.state, x.outcome, x.completion ->> 'rejectionReason' AS rejection,
                 x.first_dispatched_at IS NOT NULL AS fetched, x.node_signature_valid IS TRUE AS signed,
                 ${EPOCH_MS('coalesce(x.completed_at, x.state_changed_at)')} AS ended
            FROM unnest(ARRAY['completed', 'expired', 'outcome_unknown']) AS s(state)
           CROSS JOIN LATERAL (
             SELECT * FROM nodes.jobs y
              WHERE y.node_id = n.node_id AND y.state = s.state
                AND y.created_at > clock_timestamp() - interval '2 days'
              ORDER BY y.created_at DESC LIMIT 40) x) z
        ORDER BY z.ended DESC LIMIT 40) j`,
    [nodes.map((r) => r.text('node_id'))],
  )
  const { rows: successes } = await q.query(
    'self_watch.job_successes',
    `SELECT n.node_id, c.capability, ${EPOCH_MS('j.completed_at')} AS ended
       FROM unnest($1::text[]) AS n(node_id) CROSS JOIN unnest($2::text[]) AS c(capability)
      CROSS JOIN LATERAL (
        SELECT y.completed_at FROM nodes.jobs y
         WHERE y.node_id = n.node_id AND y.state = 'completed' AND y.capability = c.capability
           AND y.outcome = 'succeeded' AND y.created_at > clock_timestamp() - interval '30 days'
         ORDER BY y.created_at DESC LIMIT 1) j`,
    [nodes.map((r) => r.text('node_id')), [...AUTOMATIC_CAPABILITIES]],
  )
  return nodes.map((row) => {
    const nodeId = row.text('node_id')
    const own = jobs.filter((j) => j.text('node_id') === nodeId)
    const completed = own.filter((j) => j.text('state') === 'completed')
    const statement = completed.find((j) => j.bool('signed'))
    const newestCompleted = completed[0] === undefined ? null : ms(completed[0], 'ended')
    const unfetched = own.find((j) => j.text('state') === 'expired' && !j.bool('fetched'))
    const unfetchedMs = unfetched === undefined ? null : ms(unfetched, 'ended')
    const skew = row.json('skew')
    return {
      nodeId,
      name: row.text('display_name'),
      lastHeartbeatMs: msOrNull(row, 'heartbeat'),
      boundMs: ms(row, 'bound'),
      lastHelloMs: msOrNull(row, 'hello'),
      certificateExpiresMs: ms(row, 'certificate'),
      // The agent reports how far the Control Plane is ahead of it; the rule asks about the node.
      clockSkewMs: typeof skew === 'number' ? -skew : null,
      journalReportedFull: row.bool('journal_full'),
      mounts: mountsOf(row.json('mounts')),
      newestStatement: statement === undefined ? null : jobFacts(statement),
      waitingJobSinceMs: msOrNull(row, 'waiting'),
      expiredUnfetchedMs:
        unfetchedMs !== null && (newestCompleted === null || newestCompleted < unfetchedMs)
          ? unfetchedMs
          : null,
      jobRunning: row.bool('running'),
      automatic: AUTOMATIC_CAPABILITIES.flatMap((capability) => {
        const success = successes.find(
          (s) => s.text('node_id') === nodeId && s.text('capability') === capability,
        )
        return runFacts(
          capability,
          own.filter((j) => j.text('capability') === capability),
          success === undefined ? null : ms(success, 'ended'),
        )
      }),
    }
  })
}

function jobFacts(row: Row): JobFacts {
  return {
    capability: row.text('capability'),
    outcome: row.text('outcome'),
    rejectionReason: row.textOrNull('rejection'),
    completedMs: ms(row, 'ended'),
  }
}

/** The newest finished jobs of one capability (newest first) as a streak of failures. */
function runFacts(
  capability: string,
  newestFirst: readonly Row[],
  lastSuccessMs: number | null,
): CapabilityRunFacts[] {
  const newest = newestFirst[0]
  if (newest === undefined) return []
  const success = newestFirst.findIndex((j) => j.textOrNull('outcome') === 'succeeded')
  return [
    {
      capability,
      failuresInARow: success === -1 ? newestFirst.length : success,
      lastFinishedMs: ms(newest, 'ended'),
      lastSuccessMs,
    },
  ]
}

async function readRepositories(q: Queryable): Promise<RepositoryFacts[]> {
  const { rows } = await q.query(
    'self_watch.repositories',
    `SELECT r.repository_id, r.repo_index, r.purpose, c.display_name, r.reconciliation_outcome, r.reconciliation_error,
            ${EPOCH_MS('r.created_at')} AS registered, ${EPOCH_MS('r.reconciled_at')} AS last_read,
            (SELECT n.node_id FROM nodes.nodes n
              WHERE n.server_id = c.server_id AND n.state IN ('active', 'degraded')
              ORDER BY n.last_heartbeat_at DESC NULLS LAST LIMIT 1) AS node_id,
            ${EPOCH_MS(`(SELECT x.observed_at FROM backups.reconciliations x
                          WHERE x.repository_id = r.repository_id AND x.outcome = 'ok'
                            AND x.observed_at > clock_timestamp() - interval '2 days'
                          ORDER BY x.observed_at DESC LIMIT 1)`)} AS last_complete,
            (SELECT p.body -> 'schedules' FROM backups.policies p
              WHERE p.cluster_id = r.cluster_id AND p.state = 'active') AS schedules,
            (SELECT coalesce(jsonb_agg(jsonb_build_array(b.started, b.finished)), '[]'::jsonb)
               FROM (SELECT ${EPOCH_MS('k.started_at')} AS started, ${EPOCH_MS('k.finished_at')} AS finished
                       FROM backups.catalog k
                      WHERE k.repository_id = r.repository_id AND k.state = 'succeeded'
                        AND k.divergence = 'none' AND k.finished_at IS NOT NULL
                      ORDER BY k.started_at DESC LIMIT 15) b) AS backups
       FROM backups.repositories r JOIN registry.clusters c USING (cluster_id)
      WHERE r.state <> 'retired' AND r.ownership <> 'external' AND c.state <> 'retired'
      ORDER BY r.repository_id LIMIT 500`,
  )
  return rows.map((row) => {
    const repositoryId = row.text('repository_id')
    const index = row.intOrNull('repo_index')
    const backups = (row.json('backups') as [number, number][]).toSorted((a, b) => b[0] - a[0])
    const outcome = row.textOrNull('reconciliation_outcome')
    return {
      repositoryId,
      name: `${row.text('display_name')} (${index === null ? `${row.text('purpose')} repository` : `repository ${index}`})`,
      nodeId: row.textOrNull('node_id'),
      registeredMs: ms(row, 'registered'),
      lastReadMs: msOrNull(row, 'last_read'),
      lastOutcome:
        outcome === 'ok' || outcome === 'partial' || outcome === 'failed' ? outcome : null,
      lastError: row.textOrNull('reconciliation_error'),
      lastCompleteReadMs: msOrNull(row, 'last_complete'),
      newestBackupMs: backups[0]?.[1] ?? null,
      nextBackupDueMs: nextBackupDue(
        backups.map(([started]) => started),
        cronsOf(row.json('schedules'), repositoryId),
      ),
    }
  })
}

function cronsOf(schedules: unknown, repositoryId: string): string[] {
  if (!Array.isArray(schedules)) return []
  return schedules.flatMap((s: Record<string, unknown> | null) =>
    s?.['repositoryId'] === repositoryId && s['enabled'] === true && typeof s['cron'] === 'string'
      ? [s['cron']]
      : [],
  )
}

const DAY_MS = 86_400_000

/**
 * When the backup after the newest one should start: by the policy's schedules, else by the rhythm
 * of the backups seen. The rhythm is their longest pause but one, so a planned day off is not
 * an outage and one past outage does not stretch what is expected; with too few backups to see a
 * rhythm, a weekly one is assumed.
 */
export function nextBackupDue(
  startsNewestFirst: readonly number[],
  crons: readonly string[],
): number | null {
  const newest = startsNewestFirst[0]
  if (newest === undefined) return null
  const planned = crons.flatMap((cron) => {
    const next = nextRun(parseCron(cron), newest)
    return next === null ? [] : [next]
  })
  if (planned.length > 0) return Math.min(...planned)
  const pauses = startsNewestFirst
    .slice(1)
    .map((start, i) => (startsNewestFirst[i] ?? start) - start)
    .toSorted((a, b) => b - a)
  const usual = pauses.length < 2 ? 7 * DAY_MS : (pauses[pauses.length < 5 ? 0 : 1] ?? 7 * DAY_MS)
  return newest + usual * 1.25
}

async function readDrills(q: Queryable): Promise<DrillFacts[]> {
  const { rows } = await q.query(
    'self_watch.drills',
    `SELECT f.cluster_id, c.display_name, array_to_json(array_agg(f.code))::jsonb AS codes
       FROM observation.subject_findings f JOIN registry.clusters c USING (cluster_id)
      WHERE f.kind = 'backup' AND f.state = 'open' AND c.state <> 'retired'
        AND f.code IN ('backup_drill_failed', 'backup_drill_overdue', 'backup_drill_never_run')
      GROUP BY f.cluster_id, c.display_name ORDER BY f.cluster_id LIMIT 500`,
  )
  return rows.map((row) => {
    const codes = row.json('codes') as string[]
    return {
      clusterId: row.text('cluster_id'),
      name: row.text('display_name'),
      problem: codes.includes('backup_drill_failed')
        ? 'failed'
        : codes.includes('backup_drill_overdue')
          ? 'overdue'
          : 'never_run',
    }
  })
}

async function readOperations(q: Queryable): Promise<WatchFacts['operations']> {
  // Queued since its last transition: an operation approved after hours has only just begun to wait.
  const { rows } = await q.query(
    'self_watch.operations',
    `SELECT ${EPOCH_MS(`min(CASE WHEN o.state = 'queued' THEN coalesce(
                (SELECT max(e.at) FROM operations.operation_events e
                  WHERE e.operation_id = o.operation_id AND e.kind IN ('created', 'transition')),
                o.created_at) END)`)} AS queued,
            coalesce(bool_or(o.lease_expires_at >= clock_timestamp()), false) AS executing,
            ${EPOCH_MS('min(o.lease_expires_at) FILTER (WHERE o.lease_expires_at < clock_timestamp())')} AS lost
       FROM operations.operations o
      WHERE o.state IN ('queued', 'running', 'verifying', 'needs_reconciliation')`,
  )
  const row = rows[0]
  return {
    oldestQueuedMs: row === undefined ? null : msOrNull(row, 'queued'),
    executing: row?.bool('executing') ?? false,
    oldestLostLeaseMs: row === undefined ? null : msOrNull(row, 'lost'),
  }
}

async function readTasks(q: Queryable, watched: readonly WatchedTask[]): Promise<TaskFacts[]> {
  const { rows } = await q.query(
    'self_watch.tasks',
    `SELECT task, consecutive_failures,
            CASE WHEN lease_owner IS NOT NULL AND lease_expires_at > clock_timestamp()
                 THEN extract(epoch FROM clock_timestamp() - last_started_at)::float8 * 1000 END AS running
       FROM control.maintenance_tasks WHERE task = ANY ($1::text[]) ORDER BY task`,
    [watched.map((t) => t.name)],
  )
  return rows.flatMap((row) => {
    const task = watched.find((t) => t.name === row.text('task'))
    if (task === undefined) return []
    const running = msOrNull(row, 'running')
    const over = running === null ? 0 : running - task.budgetSeconds * 1000
    return [
      {
        task: task.name,
        failuresInARow: row.int('consecutive_failures'),
        hangingForMs: over > 0 ? over : null,
        failuresTolerated: failuresTolerated(task),
      },
    ]
  })
}

/**
 * A failed check of the audit log is told at once. Another task may fail for three minutes, and at
 * least three times: a short interruption of a database is not a failing task.
 */
export function failuresTolerated(task: WatchedTask): number {
  if (task.name.startsWith('audit.verify')) return 1
  return Math.max(3, Math.ceil(180 / task.intervalSeconds))
}

async function readOpenKeys(q: Queryable): Promise<ReadonlySet<string>> {
  const { rows } = await q.query(
    'self_watch.open_keys',
    `SELECT dedup_key FROM notify.alerts WHERE state = 'open'`,
  )
  return new Set(rows.map((r) => r.text('dedup_key')))
}
