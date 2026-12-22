import type { ChainFailureReason } from '@exponetdb/audit'
import { nextRun, parseCron } from '@exponetdb/backups'
import { databaseNowMs, HEARTBEAT_STALE_SECONDS, type Queryable } from '@exponetdb/control-store'
import {
  type ArchiveFacts,
  AUDIT_BROKEN_KEY,
  AUTOMATIC_CAPABILITIES,
  type CapabilityRunFacts,
  type DatabaseFacts,
  type DatabaseProblem,
  type DrillFacts,
  type JobFacts,
  type MountFacts,
  type NodeFacts,
  type RepositoryFacts,
  type RoleFacts,
  type TaskFacts,
  type UnprotectedFacts,
  type WatchFacts,
} from '@exponetdb/observability'
import { channelWork } from '@exponetdb/registry'

/**
 * What the self-watch judges (self-observability.md §8), read from the Control
 * Store: process heartbeats, the nodes and the jobs they answered, the backup
 * storages as last read, restore drills, the samples of the databases, waiting operations and the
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
    unprotected: await readUnprotected(q),
    drills: await readDrills(q),
    archives: await readArchives(q),
    databases: await readDatabases(q),
    operations: await readOperations(q),
    tasks: await readTasks(q, input.tasks),
    audit: await readAudit(q),
    failingChannels: (await channelWork(q)).flatMap(({ failing, ...channel }) =>
      failing === null ? [] : [{ ...channel, ...failing }],
    ),
    openKeys: await readOpenKeys(q),
  }
}

async function readRoles(q: Queryable): Promise<{ serve: RoleFacts; gateway: RoleFacts }> {
  const { rows } = await q.query(
    'self_watch.roles',
    // A process that missed its heartbeats is neither alive nor yet gone.
    `SELECT role, ${EPOCH_MS('max(heartbeat_at)')} AS last_seen,
            ${EPOCH_MS(`min(started_at) FILTER (WHERE stopped_at IS NULL
              AND heartbeat_at > clock_timestamp() - make_interval(secs => $1))`)} AS live_since,
            (count(*) FILTER (WHERE stopped_at IS NULL
              AND heartbeat_at <= clock_timestamp() - make_interval(secs => $1)
              AND started_at > clock_timestamp() - interval '10 minutes'))::int AS crashes
       FROM control.process_heartbeats GROUP BY role`,
    [HEARTBEAT_STALE_SECONDS],
  )
  const of = (role: string): RoleFacts => {
    const row = rows.find((r) => r.text('role') === role)
    return row === undefined
      ? { lastSeenMs: null, liveSinceMs: null, crashes: 0 }
      : {
          lastSeenMs: msOrNull(row, 'last_seen'),
          liveSinceMs: msOrNull(row, 'live_since'),
          crashes: row.int('crashes'),
        }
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

/** Operations that began further apart than this did not meet the same outage. */
const RAN_OUT_LASTINGLY_MS = 8 * 60_000

/** How many finished jobs of a node are looked at: some hours of the automatic ones. */
const NEWEST_JOBS = 120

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
    `SELECT n.node_id, j.capability, j.about, j.operation_id, j.args_key, j.state, j.outcome, j.rejection, j.fetched,
            NOT EXISTS (SELECT FROM nodes.jobs e WHERE e.operation_id = j.operation_id
                           AND (e.created_at, e.job_id) < (j.created_at, j.job_id)) AS opens,
            EXISTS (SELECT FROM nodes.jobs e WHERE e.operation_id = j.operation_id
                       AND e.state IN ('pending', 'dispatched', 'running')) AS goes_on,
            j.signed, j.created, j.ended
       FROM unnest($1::text[]) AS n(node_id)
      CROSS JOIN LATERAL (
        SELECT * FROM (
          SELECT x.job_id, x.operation_id, x.created_at, x.capability, x.state, x.outcome,
                 coalesce(x.envelope #>> '{args,cluster,localName}', '') AS about,
                 -- The pages of one list are one job to a person.
                 md5(((x.envelope -> 'args') - 'backupOffset' - 'gapOffset')::text) AS args_key,
                 ${EPOCH_MS('x.created_at')} AS created, x.completion ->> 'rejectionReason' AS rejection,
                 x.first_dispatched_at IS NOT NULL AS fetched, x.node_signature_valid IS TRUE AS signed,
                 ${EPOCH_MS('coalesce(x.completed_at, x.state_changed_at)')} AS ended
            FROM unnest(ARRAY['completed', 'expired', 'outcome_unknown']) AS s(state)
           CROSS JOIN LATERAL (
             SELECT * FROM nodes.jobs y
              WHERE y.node_id = n.node_id AND y.state = s.state
                AND y.created_at > clock_timestamp() - interval '2 days'
              ORDER BY y.created_at DESC LIMIT ${NEWEST_JOBS}) x) z
        ORDER BY z.ended DESC LIMIT ${NEWEST_JOBS}) j`,
    [nodes.map((r) => r.text('node_id'))],
  )
  return nodes.map((row) => {
    const nodeId = row.text('node_id')
    const own = jobs.filter((j) => j.text('node_id') === nodeId)
    const completed = own.filter((j) => j.text('state') === 'completed')
    const statement = completed.find((j) => j.bool('signed'))
    const newestCompleted = completed[0] === undefined ? null : ms(completed[0], 'ended')
    const hello = msOrNull(row, 'hello')
    const neverFetched = (j: Row) => j.text('state') === 'expired' && !j.bool('fetched')
    const skew = row.json('skew')
    return {
      nodeId,
      name: row.text('display_name'),
      lastHeartbeatMs: msOrNull(row, 'heartbeat'),
      boundMs: ms(row, 'bound'),
      lastHelloMs: hello,
      certificateExpiresMs: ms(row, 'certificate'),
      // The agent reports how far the Control Plane is ahead of it; the rule asks about the node.
      clockSkewMs: typeof skew === 'number' ? -skew : null,
      journalReportedFull: row.bool('journal_full'),
      mounts: mountsOf(row.json('mounts')),
      newestStatement: statement === undefined ? null : jobFacts(statement),
      waitingJobSinceMs: msOrNull(row, 'waiting'),
      expiredUnfetchedMs: ranOutUnfetched(
        own
          .filter((j) => neverFetched(j))
          .map((j) => ({
            createdMs: ms(j, 'created'),
            endedMs: ms(j, 'ended'),
            opensOperation: j.bool('opens'),
          })),
        newestCompleted,
        hello,
      ),
      jobRunning: row.bool('running'),
      automatic: automaticRuns(own.filter((j) => !neverFetched(j))),
    }
  })
}

/**
 * When a job last ran out without the agent fetching it although it could have; null for none.
 * One that finished after such a job was created shows that the agent fetched then, and a job that ran
 * out while the server was away says nothing about the agent that is back. But an operation only
 * starts on a server that answers: when several began over a while and all ran out, its agent
 * connects again and again and never fetches. The later jobs of an operation prove nothing: it
 * goes on making them while the server is away.
 */
export function ranOutUnfetched(
  newestFirst: readonly {
    readonly createdMs: number
    readonly endedMs: number
    readonly opensOperation: boolean
  }[],
  newestCompletedMs: number | null,
  lastHelloMs: number | null,
): number | null {
  const open = newestFirst.filter(
    (j) => newestCompletedMs === null || newestCompletedMs < j.createdMs,
  )
  const began = open.filter((j) => j.opensOperation).map((j) => j.createdMs)
  const newest = open[0]
  if (newest !== undefined && Math.max(...began) - Math.min(...began) > RAN_OUT_LASTINGLY_MS)
    return newest.endedMs
  const connected = open.find((j) => lastHelloMs !== null && lastHelloMs < j.createdMs)
  return connected?.endedMs ?? null
}

function jobFacts(row: Row): JobFacts {
  return {
    capability: row.text('capability'),
    outcome: row.text('outcome'),
    rejectionReason: row.textOrNull('rejection'),
    completedMs: ms(row, 'ended'),
  }
}

/** A job whose newest run is older than this is no longer started (its cluster or storage changed). */
const RUN_FORGOTTEN_MS = 60 * 60_000

/** The streaks of failures of the jobs ExponetDB starts by itself, one per job and what it is about. */
function automaticRuns(newestFirst: readonly Row[]): CapabilityRunFacts[] {
  const newestEnded = newestFirst[0] === undefined ? 0 : ms(newestFirst[0], 'ended')
  const series = new Map<string, Row[]>()
  for (const job of newestFirst) {
    if (!(AUTOMATIC_CAPABILITIES as readonly string[]).includes(job.text('capability'))) continue
    // A first page that was read is no success while the next one is still asked for.
    if (job.bool('goes_on')) continue
    // A newer agent reads the same list with a newer version of the job. Of the pages an operation
    // read the last one tells whether the list was read.
    const key = `${job.text('capability').split('@')[0]} ${job.text('args_key')}`
    const known = series.get(key) ?? []
    if (known.some((k) => k.text('operation_id') === job.text('operation_id'))) continue
    series.set(key, [...known, job])
  }
  return [...series.values()].flatMap((jobs) => {
    const newest = jobs[0]
    if (newest === undefined || newestEnded - ms(newest, 'ended') > RUN_FORGOTTEN_MS) return []
    const success = jobs.findIndex((j) => j.textOrNull('outcome') === 'succeeded')
    const succeeded = jobs[success]
    return [
      {
        capability: newest.text('capability'),
        about: newest.text('about'),
        failuresInARow: succeeded === undefined ? jobs.length : success,
        lastFinishedMs: ms(newest, 'ended'),
        lastSuccessMs: succeeded === undefined ? null : ms(succeeded, 'ended'),
      },
    ]
  })
}

/** What the agent says when the storage itself could not be read (agent/node helper ops_backup.go). */
const STORAGE_ANSWER =
  '^helper refused [(]((repository_unreadable|repository_missing)[)]: |failed[)]: restic(.s snapshot list is not readable| could not read the repository))'

async function readRepositories(q: Queryable): Promise<RepositoryFacts[]> {
  const { rows } = await q.query(
    'self_watch.repositories',
    `SELECT r.repository_id, r.repo_index, r.purpose, c.display_name, a.outcome, a.error_code,
            CASE WHEN r.reconciliation_outcome = 'partial' THEN r.observed ->> 'reason' END AS incomplete_reason,
            ${EPOCH_MS('r.created_at')} AS registered, ${EPOCH_MS('a.observed_at')} AS last_read,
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
       -- The last read the storage answered: a listing, or the helper's word about the storage. A
       -- job that expired, was refused, was interrupted or found no helper says nothing about the
       -- storage: that is capability_failing, and when only such reads follow the list gets stale.
       LEFT JOIN LATERAL (
         SELECT x.outcome, x.error_code, x.observed_at FROM backups.reconciliations x
          WHERE x.repository_id = r.repository_id AND x.observed_at > clock_timestamp() - interval '7 days'
            AND (x.outcome <> 'failed' OR x.error_code = 'RESTORE_TARGET_MISMATCH'
                 OR EXISTS (SELECT FROM nodes.jobs j
                             WHERE j.job_id = x.job_id AND j.state = 'completed'
                               AND j.node_signature_valid
                               AND (EXISTS (SELECT FROM nodes.observations o WHERE o.job_id = j.job_id)
                                    OR (j.outcome = 'failed' AND j.completion ->> 'outputExcerpt' ~ '${STORAGE_ANSWER}'))))
          ORDER BY x.observed_at DESC LIMIT 1) a ON true
      WHERE r.state <> 'retired' AND r.ownership <> 'external' AND c.state <> 'retired'
      ORDER BY r.repository_id LIMIT 500`,
  )
  return rows.map((row) => {
    const repositoryId = row.text('repository_id')
    const index = row.intOrNull('repo_index')
    const backups = (row.json('backups') as [number, number][]).toSorted((a, b) => b[0] - a[0])
    const outcome = row.textOrNull('outcome')
    return {
      repositoryId,
      name: `${row.text('display_name')} (${index === null ? `${row.text('purpose')} repository` : `repository ${index}`})`,
      nodeId: row.textOrNull('node_id'),
      registeredMs: ms(row, 'registered'),
      lastReadMs: msOrNull(row, 'last_read'),
      lastOutcome:
        outcome === 'ok' || outcome === 'partial' || outcome === 'failed' ? outcome : null,
      lastError: row.textOrNull('error_code'),
      incompleteReason: row.textOrNull('incomplete_reason'),
      lastCompleteReadMs: msOrNull(row, 'last_complete'),
      newestBackupMs: backups[0]?.[1] ?? null,
      nextBackupDueMs: nextBackupDue(backups, cronsOf(row.json('schedules'), repositoryId)),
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
 * When the backup after the newest one should be finished: its start plus the longest time a recent
 * backup took. It starts by the policy's schedules, else by the rhythm
 * of the backups seen. The rhythm is their longest pause but one, so a planned day off is not
 * an outage and one past outage does not stretch what is expected; with too few backups to see a
 * rhythm, a weekly one is assumed.
 */
export function nextBackupDue(
  newestFirst: readonly (readonly [startedMs: number, finishedMs: number])[],
  crons: readonly string[],
): number | null {
  const startsNewestFirst = newestFirst.map(([started]) => started)
  const newest = startsNewestFirst[0]
  if (newest === undefined) return null
  const takes = Math.max(...newestFirst.map(([started, finished]) => finished - started))
  const planned = crons.flatMap((cron) => {
    const next = nextRun(parseCron(cron), newest)
    return next === null ? [] : [next]
  })
  if (planned.length > 0) return Math.min(...planned) + takes
  const pauses = startsNewestFirst
    .slice(1)
    .map((start, i) => (startsNewestFirst[i] ?? start) - start)
    .toSorted((a, b) => b - a)
  const usual = pauses.length < 2 ? 7 * DAY_MS : (pauses[pauses.length < 5 ? 0 : 1] ?? 7 * DAY_MS)
  return newest + usual * 1.25 + takes
}

/** Databases that are only observed, such as a provider's, stay registered and do not count. */
async function readUnprotected(q: Queryable): Promise<UnprotectedFacts[]> {
  const { rows } = await q.query(
    'self_watch.unprotected',
    `SELECT c.cluster_id, c.display_name, c.management_mode = 'agent' AS agent,
            ${EPOCH_MS(`greatest(min(l.valid_from), (SELECT max(r.retired_at) FROM backups.repositories r
                                                      WHERE r.cluster_id = c.cluster_id))`)} AS since
       FROM registry.clusters c
       JOIN registry.databases d USING (cluster_id)
       JOIN registry.placements l ON l.database_id = d.database_id AND l.valid_to IS NULL
       JOIN registry.targets t ON t.target_id = l.target_id
      WHERE t.tier = 'prod' AND t.state IN ('active', 'suspended')
        AND c.state <> 'retired'
        AND NOT EXISTS (SELECT FROM backups.repositories r
                         WHERE r.cluster_id = c.cluster_id AND r.state <> 'retired')
      GROUP BY c.cluster_id ORDER BY c.cluster_id LIMIT 500`,
  )
  return rows.map((row) => ({
    clusterId: row.text('cluster_id'),
    name: row.text('display_name'),
    agent: row.bool('agent'),
    sinceMs: ms(row, 'since'),
  }))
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

async function readArchives(q: Queryable): Promise<ArchiveFacts[]> {
  const { rows } = await q.query(
    'self_watch.archives',
    `SELECT c.cluster_id, c.display_name, n.node_id, o.answers,
            EXISTS (SELECT FROM backups.repositories r
                     WHERE r.cluster_id = c.cluster_id AND r.layer = 'l1_physical'
                       AND r.state <> 'retired' AND r.ownership <> 'external') AS physical
       FROM registry.clusters c
      CROSS JOIN LATERAL (
        SELECT x.node_id FROM nodes.nodes x
         WHERE x.server_id = c.server_id AND x.state IN ('active', 'degraded')
         ORDER BY x.last_heartbeat_at DESC NULLS LAST LIMIT 1) n
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('at', y.at, 'result', y.result) ORDER BY y.at DESC) AS answers
          FROM (SELECT ${EPOCH_MS('z.observed_at')} AS at, z.result FROM nodes.observations z
                 WHERE z.node_id = n.node_id AND z.cluster_id = c.cluster_id
                   AND z.capability = 'wal.archive_status@1'
                   AND z.observed_at > clock_timestamp() - interval '2 days'
                 ORDER BY z.observed_at DESC LIMIT 2) y) o
      WHERE c.state <> 'retired' AND o.answers IS NOT NULL
      ORDER BY c.cluster_id LIMIT 500`,
  )
  return rows.flatMap((row) => {
    const [newest, before] = (row.json('answers') as { at: number; result: unknown }[]).map(
      ({ at, result }) => ({ at, ...archiveOf(result) }),
    )
    if (newest === undefined) return []
    return [
      {
        clusterId: row.text('cluster_id'),
        name: row.text('display_name'),
        nodeId: row.text('node_id'),
        observedMs: newest.at,
        off: newest.off && row.bool('physical'),
        failing: newest.failing,
        failedBefore: before?.failing === true && before.lastArchivedMs === newest.lastArchivedMs,
        lastArchivedMs: newest.lastArchivedMs,
      },
    ]
  })
}

/** What `wal.archive_status` says, from PostgreSQL's `pg_stat_archiver`. */
function archiveOf(result: unknown) {
  const r = (result ?? {}) as Record<string, unknown>
  const time = (value: unknown) => {
    const at = typeof value === 'string' ? Date.parse(value) : Number.NaN
    return Number.isNaN(at) ? null : at
  }
  const lastArchivedMs = time(r['lastArchivedAt'])
  const lastFailedMs = time(r['lastFailedAt'])
  const off = r['archiveMode'] !== 'on' && r['archiveMode'] !== 'always'
  return {
    off,
    failing: !off && lastFailedMs !== null && lastFailedMs > (lastArchivedMs ?? 0),
    lastArchivedMs,
  }
}

const UNREADABLE = ['identity_unverified', 'settings_unreadable', 'activity_unreadable']

/**
 * What a sample says of each problem (packages/diagnostics reducer.ts): true, false, or null when
 * it cannot tell. What is only slow or unusual (long statements, waits) is a finding, not an
 * alert. A database that a person suspended may be switched off: only its identity counts.
 */
function databaseVerdicts(s: string): Readonly<Record<DatabaseProblem, string>> {
  const condition = (c: object) => `${s}.conditions @> '[${JSON.stringify(c)}]'`
  const critical = (c: string) => condition({ condition: c, severity: 'critical' })
  const ok = (probe: string) => `${s}.probes @> '[${JSON.stringify({ probe, outcome: 'ok' })}]'`
  const okCount = (probe: string) => `count(*) FILTER (WHERE p ->> 'probe' = '${probe}')`
  const another = critical('identity_mismatch')
  const unread = condition({ condition: 'identity_mismatch', values: { markerUnreadable: true } })
  // Behind an address that leads elsewhere nothing else is judged.
  const own = (verdict: string) =>
    `CASE WHEN ${another} THEN NULL WHEN t.state = 'suspended' THEN false ELSE ${verdict} END`
  // The reason, when all addresses are refused for the same one of these two; else it is away.
  const reason = `(SELECT CASE WHEN count(DISTINCT coalesce(p ->> 'errorClass', 'timeout')) = 1 THEN min(p ->> 'errorClass') END
                     FROM jsonb_array_elements(${s}.probes) p WHERE p ->> 'probe' = 'simple'
                   HAVING min(p ->> 'errorClass') IN ('target_credential_invalid', 'target_tls_failed'))`
  // Away for another reason than before: the other one is not over.
  const away = (why: string) =>
    own(`CASE WHEN coalesce(${s}.state, 'unknown') = 'unknown' THEN NULL WHEN ${ok('simple')} THEN false
              WHEN ${why} THEN true END`)
  const partial = `(SELECT ${okCount('extended')} < ${okCount('simple')}
                      FROM jsonb_array_elements(${s}.probes) p WHERE p ->> 'outcome' = 'ok')`
  const reached = (verdict: string) => own(`CASE WHEN ${ok('simple')} THEN ${verdict} END`)
  return {
    away: away(`${reason} IS NULL`),
    login: away(`${reason} = 'target_credential_invalid'`),
    certificate: away(`${reason} = 'target_tls_failed'`),
    path: reached(critical('probe_simple_failed')),
    partial: reached(partial),
    replaced: `CASE WHEN ${unread} THEN NULL WHEN ${another} THEN true WHEN ${ok('identity')} THEN false END`,
    unverified: `CASE WHEN ${unread} THEN true WHEN ${another} OR ${ok('identity')} THEN false END`,
    connections: own(`CASE WHEN ${critical('connections_critical')} THEN true
                           WHEN ${ok('settings')} AND ${ok('activity')} THEN false END`),
    transactions: own(`CASE WHEN ${critical('xid_age_high')} THEN true
                            WHEN ${ok('activity')} THEN false END`),
    unwatched: own(`${s}.state = 'unknown'`),
    // With an address that cannot be reached or answers only in part, that is the reason.
    unread: reached(`CASE WHEN ${critical('probe_simple_failed')} OR ${partial} THEN NULL
                          WHEN ${UNREADABLE.map((c) => condition({ condition: c })).join(' OR ')} THEN true
                          WHEN ${['identity', 'settings', 'activity'].map(ok).join(' AND ')} THEN false END`),
  }
}

async function readDatabases(q: Queryable): Promise<DatabaseFacts[]> {
  const newest = Object.entries(databaseVerdicts('s'))
  const earlier = databaseVerdicts('h')
  // Since the first sample that shows it after the last one that shows the opposite.
  const since = (problem: string) => {
    const verdict = earlier[problem as DatabaseProblem]
    return `CASE WHEN n.is_${problem} THEN coalesce((
              SELECT ${EPOCH_MS('min(v.observed_at) FILTER (WHERE v.shown)')} FROM (
                SELECT w.observed_at, w.shown, max(w.observed_at) FILTER (WHERE NOT w.shown) OVER () AS fine
                  FROM (SELECT h.observed_at, ${verdict} AS shown
                          FROM observation.health_samples h JOIN registry.targets t USING (target_id)
                         WHERE h.target_id = n.target_id AND h.observed_at <= n.observed_at
                           AND h.observed_at > n.observed_at - interval '10 minutes') w) v
               WHERE v.fine IS NULL OR v.observed_at > v.fine), n.last_sample) END`
  }
  // The samples before the newest one are read only for a problem that this one shows.
  const { rows } = await q.query(
    'self_watch.databases',
    `SELECT n.target_id, n.path, n.cluster_id, n.display_name, n.last_sample,
            jsonb_strip_nulls(jsonb_build_object(${newest
              .map(([p]) => `'${p}', ${since(p)}`)
              .join(', ')})) AS since,
            array_remove(ARRAY[${newest
              .map(([p]) => `CASE WHEN n.is_${p} IS NULL THEN '${p}' END`)
              .join(', ')}], NULL) AS unjudged
       FROM (SELECT t.target_id, t.path, c.cluster_id, c.display_name, s.observed_at,
                    ${EPOCH_MS('coalesce(s.observed_at, greatest(t.state_changed_at, l.valid_from))')} AS last_sample,
                    ${newest.map(([p, verdict]) => `(${verdict}) AS is_${p}`).join(',\n                    ')}
               FROM registry.targets t
               JOIN registry.placements l ON l.target_id = t.target_id AND l.valid_to IS NULL
               JOIN registry.databases d USING (database_id)
               JOIN registry.clusters c USING (cluster_id)
               LEFT JOIN observation.target_status s ON s.target_id = t.target_id
              WHERE t.state IN ('active', 'suspended') OR (t.state = 'registered' AND t.mode = 'observed')
              ORDER BY t.target_id LIMIT 1000) n
      ORDER BY n.target_id`,
  )
  return rows.map((row) => ({
    targetId: row.text('target_id'),
    path: row.text('path'),
    clusterId: row.text('cluster_id'),
    clusterName: row.text('display_name'),
    lastSampleMs: ms(row, 'last_sample'),
    sinceMs: row.json('since') as DatabaseFacts['sinceMs'],
    unjudged: row.textArray('unjudged') as DatabaseProblem[],
  }))
}

/** The operation waits for one that holds what both need (packages/operations leases.ts, VC-008). */
const WAITS_FOR_ANOTHER = `EXISTS (
  SELECT 1 FROM operations.operation_events w
    JOIN operations.operation_locks l
      ON l.domain_key = w.detail ->> 'domain' AND l.operation_id = w.detail ->> 'blockingOperationId'
   WHERE w.event_id = (SELECT max(e.event_id) FROM operations.operation_events e
                        WHERE e.operation_id = o.operation_id AND e.kind IN ('locks_waiting', 'locks_acquired'))
     AND w.kind = 'locks_waiting')`

async function readOperations(q: Queryable): Promise<WatchFacts['operations']> {
  // Queued since its last transition: an operation approved after hours has only just begun to wait.
  const { rows } = await q.query(
    'self_watch.operations',
    `SELECT ${EPOCH_MS(`min(CASE WHEN o.state = 'queued' AND NOT ${WAITS_FOR_ANOTHER} THEN coalesce(
                (SELECT max(e.at) FROM operations.operation_events e
                  WHERE e.operation_id = o.operation_id AND e.kind IN ('created', 'transition')),
                o.created_at) END)`)} AS queued,
            coalesce(bool_or(o.lease_expires_at >= clock_timestamp()), false) AS executing,
            ${EPOCH_MS('min(o.lease_expires_at) FILTER (WHERE o.lease_expires_at < clock_timestamp())')} AS lost
       FROM operations.operations o
      WHERE o.state IN ('queued', 'running', 'verifying', 'needs_reconciliation')`,
  )
  const row = rows[0]
  // Those that hold what other changes need. A refresh of the backup list is started anew by itself.
  const { rows: undecided } = await q.query(
    'self_watch.need_person',
    `SELECT o.operation_id, ${EPOCH_MS('e.at')} AS since FROM operations.operations o
      CROSS JOIN LATERAL (SELECT max(x.at) AS at FROM operations.operation_events x
                           WHERE x.operation_id = o.operation_id AND x.kind = 'transition') e
      WHERE o.state = 'needs_attention' AND o.kind <> 'backup.catalog.refresh' AND e.at IS NOT NULL
        AND EXISTS (SELECT FROM operations.operation_locks l WHERE l.operation_id = o.operation_id)
      LIMIT 1000`,
  )
  return {
    needPerson: undecided.map((r) => ({
      operationId: r.text('operation_id'),
      sinceMs: ms(r, 'since'),
    })),
    oldestQueuedMs: row === undefined ? null : msOrNull(row, 'queued'),
    executing: row?.bool('executing') ?? false,
    oldestLostLeaseMs: row === undefined ? null : msOrNull(row, 'lost'),
  }
}

/** What the audit chain check fails with when the chain is wrong (packages/audit verify.ts). */
const CHAIN_FAILURES = [
  'anchor_missing',
  'checkpoint_mismatch',
  'sequence_gap',
  'prev_hash_mismatch',
  'not_canonical',
  'invalid_event',
  'columns_mismatch',
  'hash_mismatch',
] satisfies ChainFailureReason[]

async function readAudit(q: Queryable): Promise<WatchFacts['audit']> {
  const { rows } = await q.query(
    'self_watch.audit',
    `SELECT coalesce(bool_or(t.last_outcome = 'failed' AND t.last_reason = ANY ($1::text[])), false) AS broken,
            coalesce(bool_or(t.task = 'audit.verify_full' AND t.last_outcome = 'succeeded'
              -- A check that only started still shows the outcome of the one before.
              AND t.lease_owner IS NULL AND t.last_finished_at >= t.last_started_at
              AND t.last_started_at > (SELECT a.opened_at FROM notify.alerts a
                                        WHERE a.state = 'open' AND a.dedup_key = $2)), false) AS proven
       FROM control.maintenance_tasks t WHERE t.task IN ('audit.verify_incremental', 'audit.verify_full')`,
    [[...CHAIN_FAILURES], AUDIT_BROKEN_KEY],
  )
  return { broken: rows[0]?.bool('broken') ?? false, provenSince: rows[0]?.bool('proven') ?? false }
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
 * A task may fail for three minutes, and at least three times: a short interruption of a database
 * is not a failing task.
 */
export function failuresTolerated(task: WatchedTask): number {
  return Math.max(3, Math.ceil(180 / task.intervalSeconds))
}

async function readOpenKeys(q: Queryable): Promise<ReadonlySet<string>> {
  const { rows } = await q.query(
    'self_watch.open_keys',
    `SELECT dedup_key FROM notify.alerts WHERE state = 'open'`,
  )
  return new Set(rows.map((r) => r.text('dedup_key')))
}
