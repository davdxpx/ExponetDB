import type { ControlStore, Queryable, Row } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import { sql, TargetError, type TargetSession, type TrustedSql } from '@exponetdb/postgres'
import { brand, type TargetRecord } from '@exponetdb/registry'
import type { ActivityHistory } from '../contract-types.ts'
import { clip } from '../findings.ts'
import {
  type Attempt,
  attempt,
  COUNTING_SINCE,
  type HistoryDeps,
  historyRead,
  samplingOf,
} from './sampling.ts'

/**
 * Connections and locks over time ([performance.md §7.1](../../../../exponetdb-docs/10-observability/performance.md#71-connections-and-locks)).
 *
 * The worker reads `pg_stat_activity` once every five minutes and counts; it stores no statement,
 * no client address and no process id. `pg_locks` is read only when a session waits for a lock,
 * because reading it holds up every lock of the server for a moment. A sample sees only what is
 * there at its instant: a wait that starts and ends between two samples is not in the history.
 */
export const APPLICATIONS_MAX = 20

const US = (column: TrustedSql) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const ACTIVITY = sql`WITH s AS MATERIALIZED (
  SELECT a.datname, coalesce(a.usename::text, '') AS role, a.state, a.wait_event_type, a.xact_start,
         CASE WHEN a.application_name LIKE 'exponetdb/%' THEN 'exponetdb'
              ELSE coalesce(a.application_name, '') END AS application
    FROM pg_catalog.pg_stat_activity a
   WHERE a.backend_type = 'client backend' AND a.pid <> pg_catalog.pg_backend_pid()
), here AS (
  SELECT s.application, s.role, s.xact_start, coalesce(s.state = 'active', false) AS active,
         coalesce(s.state LIKE 'idle in transaction%', false) AS idle_in_transaction,
         coalesce(s.wait_event_type = 'Lock', false) AS lock_wait
    FROM s WHERE s.datname = pg_catalog.current_database()
), grouped AS (
  SELECT h.application, h.role, count(*) AS connections, count(*) FILTER (WHERE h.active) AS active,
         count(*) FILTER (WHERE h.idle_in_transaction) AS idle_in_transaction,
         count(*) FILTER (WHERE h.lock_wait) AS lock_waits
    FROM here h GROUP BY h.application, h.role
   ORDER BY count(*) DESC, h.application, h.role LIMIT $1
)
SELECT (SELECT count(*) FROM here)::text AS connections,
       (SELECT count(*) FROM here WHERE active)::text AS active,
       (SELECT count(*) FROM here WHERE idle_in_transaction)::text AS idle_in_transaction,
       (SELECT count(*) FROM here WHERE lock_wait)::text AS lock_waits,
       (SELECT greatest(0, extract(epoch FROM max(pg_catalog.clock_timestamp() - xact_start)) * 1000)::bigint
          FROM here)::text AS longest_transaction_ms,
       (SELECT count(*) FROM s)::text AS server_connections,
       pg_catalog.current_setting('max_connections') AS max_connections,
       d.deadlocks::text AS deadlocks, ${US(COUNTING_SINCE)} AS stats_since,
       (SELECT coalesce(json_agg(json_build_object('application', g.application, 'role', g.role,
                 'connections', g.connections, 'active', g.active,
                 'idleInTransaction', g.idle_in_transaction, 'lockWaits', g.lock_waits)
                 ORDER BY g.connections DESC, g.application, g.role), '[]'::json) FROM grouped g) AS applications
  FROM pg_catalog.pg_stat_database d WHERE d.datname = pg_catalog.current_database()`

/** The longest wait, from the instant each wait began (`waitstart`, PostgreSQL 14 and newer). */
const LONGEST_WAIT = sql`SELECT (greatest(0, extract(epoch FROM max(pg_catalog.clock_timestamp() - l.waitstart))) * 1000)::bigint::text AS ms
  FROM pg_catalog.pg_locks l
  JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
 WHERE NOT l.granted AND a.backend_type = 'client backend' AND a.datname = pg_catalog.current_database()`

export interface ActivityRead {
  readonly connections: number
  readonly active: number
  readonly idleInTransaction: number
  readonly lockWaits: number
  readonly longestLockWaitMs: number | null
  readonly longestTransactionMs: number | null
  readonly serverConnections: number
  readonly maxConnections: number
  readonly deadlocks: number
  readonly statsSince: string | null
  /** The stored list, as JSON text: at most `APPLICATIONS_MAX`, the largest first. */
  readonly applications: readonly unknown[]
  readonly applicationsTruncated: boolean
}

/** Reads one activity sample on an opened observer session. */
export async function readActivitySample(session: TargetSession): Promise<ActivityRead> {
  const r = (await session.query(ACTIVITY, [APPLICATIONS_MAX + 1]))[0]
  if (r === undefined) throw new TargetError('TARGET_SQL_ERROR', 'protocol')
  const applications = r.jsonArray('applications')
  const lockWaits = r.int('lock_waits')
  const longest = lockWaits === 0 ? undefined : (await session.query(LONGEST_WAIT))[0]
  return {
    connections: r.int('connections'),
    active: r.int('active'),
    idleInTransaction: r.int('idle_in_transaction'),
    lockWaits,
    longestLockWaitMs: longest?.intOrNull('ms') ?? null,
    longestTransactionMs: r.intOrNull('longest_transaction_ms'),
    serverConnections: r.int('server_connections'),
    maxConnections: r.int('max_connections'),
    deadlocks: r.int('deadlocks'),
    statsSince: r.textOrNull('stats_since'),
    applications: applications.slice(0, APPLICATIONS_MAX),
    applicationsTruncated: applications.length > APPLICATIONS_MAX,
  }
}

/** Takes and records one activity sample of a target (the worker, every five minutes). */
export async function sampleActivity(
  deps: HistoryDeps,
  target: TargetRecord,
): Promise<Attempt<ActivityRead>> {
  const read = await attempt(deps, target, 'activity-sample', readActivitySample)
  const v = read.outcome === 'ok' ? read.value : null
  await deps.store.query(
    'observation.activity.sample_insert',
    `INSERT INTO observation.activity_samples
       (sample_id, target_id, generation, outcome, error_code, duration_ms, connections, active,
        idle_in_transaction, lock_waits, longest_lock_wait_ms, longest_transaction_ms,
        server_connections, max_connections, deadlocks, stats_since, applications, applications_truncated)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::timestamptz, $17::jsonb, $18)`,
    [
      newId('smp', Date.now()),
      target.targetId,
      target.generation,
      read.outcome,
      read.outcome === 'ok' ? null : read.errorCode,
      read.durationMs,
      v?.connections ?? null,
      v?.active ?? null,
      v?.idleInTransaction ?? null,
      v?.lockWaits ?? null,
      v?.longestLockWaitMs ?? null,
      v?.longestTransactionMs ?? null,
      v?.serverConnections ?? null,
      v?.maxConnections ?? null,
      v?.deadlocks ?? null,
      v?.statsSince ?? null,
      v === null ? null : JSON.stringify(v.applications),
      v?.applicationsTruncated ?? null,
    ],
  )
  return read
}

// ----- reads (serve) -----

export const ACTIVITY_RANGES = {
  '24h': { days: 1, bucketSeconds: 900 },
  '7d': { days: 7, bucketSeconds: 7200 },
  '30d': { days: 30, bucketSeconds: 21_600 },
  '90d': { days: 90, bucketSeconds: 86_400 },
} as const
export type ActivityRange = keyof typeof ACTIVITY_RANGES

/** Applications with a curve of their own, those with the most connections over the range first. */
export const APPLICATION_CURVES_MAX = 10
const DAY_MS = 86_400_000

type Point = ActivityHistory['points'][number]
type Application = ActivityHistory['applications'][number]

const NOTHING = {
  connectionsAverage: null,
  connectionsMax: null,
  activeMax: null,
  idleInTransactionMax: null,
  lockWaitsMax: null,
  samplesWithLockWaits: null,
  longestLockWaitMs: null,
  longestTransactionMs: null,
  serverConnectionsMax: null,
  maxConnections: null,
  deadlocks: null,
} as const

const num = (r: Row, column: string): number =>
  Math.min(Number(r.text(column)), Number.MAX_SAFE_INTEGER)
const numOrNull = (r: Row, column: string): number | null =>
  r.textOrNull(column) === null ? null : num(r, column)

/**
 * `GET /targets/{id}/activity-history`: the samples of a range in intervals. Nothing is read from
 * the target. An interval without a successful sample is `no_sample` and carries no zero.
 * Deadlocks are the difference between two samples that follow each other with the same start of
 * the statistics; without such a pair they are unknown.
 */
export function activityHistory(
  store: ControlStore,
  target: TargetRecord,
  request: { readonly range?: ActivityRange | undefined },
  nowMs: number = Date.now(),
): Promise<ActivityHistory> {
  return historyRead(store, 'observation.activity_history', (tx) =>
    readActivityHistory(tx, target, request, nowMs),
  )
}

async function readActivityHistory(
  q: Queryable,
  target: TargetRecord,
  request: { readonly range?: ActivityRange | undefined },
  nowMs: number,
): Promise<ActivityHistory> {
  const range = request.range ?? '24h'
  const { days, bucketSeconds } = ACTIVITY_RANGES[range]
  const bucketMs = bucketSeconds * 1000
  const count = (days * DAY_MS) / bucketMs
  const fromMs = (Math.floor(nowMs / bucketMs) - count + 1) * bucketMs
  const params = [
    target.targetId,
    target.generation,
    new Date(fromMs).toISOString(),
    new Date(nowMs).toISOString(),
    bucketSeconds,
  ]
  const BUCKET = `(floor(extract(epoch FROM s.sampled_at) / $5::int) * $5::int)::bigint`
  const { rows } = await q.query(
    'observation.activity_history.points',
    `WITH s AS (
       SELECT sampled_at, connections, active, idle_in_transaction, lock_waits, longest_lock_wait_ms,
              longest_transaction_ms, server_connections, max_connections, deadlocks, stats_since,
              applications_truncated, lag(deadlocks) OVER w AS before, lag(stats_since) OVER w AS since_before,
              lag(sampled_at) OVER w AS sampled_before
         FROM observation.activity_samples
        WHERE target_id = $1 AND generation = $2 AND outcome = 'ok'
          -- a day more, for the sample before the first interval
          AND sampled_at >= $3::timestamptz - interval '1 day' AND sampled_at <= $4::timestamptz
       WINDOW w AS (ORDER BY sampled_at)
     )
     SELECT ${BUCKET}::text AS bucket, count(*)::text AS samples, avg(s.connections)::float8::text AS connections_avg,
            max(s.connections)::text AS connections_max, max(s.active)::text AS active_max,
            max(s.idle_in_transaction)::text AS idle_max, max(s.lock_waits)::text AS lock_waits_max,
            count(*) FILTER (WHERE s.lock_waits > 0)::text AS with_lock_waits,
            max(s.longest_lock_wait_ms)::text AS longest_lock_wait_ms,
            max(s.longest_transaction_ms)::text AS longest_transaction_ms,
            max(s.server_connections)::text AS server_max,
            (array_agg(s.max_connections ORDER BY s.sampled_at DESC))[1]::text AS max_connections,
            sum(s.deadlocks - s.before) FILTER (
              WHERE s.sampled_before IS NOT NULL AND s.since_before IS NOT DISTINCT FROM s.stats_since
                AND s.deadlocks >= s.before)::text AS deadlocks,
            bool_or(s.applications_truncated) AS truncated
       FROM s WHERE s.sampled_at >= $3::timestamptz GROUP BY 1`,
    params,
  )
  const failed = await q.query(
    'observation.activity_history.failed',
    `SELECT ${BUCKET}::text AS bucket, count(*)::text AS n FROM observation.activity_samples s
      WHERE s.target_id = $1 AND s.generation = $2 AND s.outcome <> 'ok'
        AND s.sampled_at >= $3::timestamptz AND s.sampled_at <= $4::timestamptz GROUP BY 1`,
    params,
  )
  const byApplication = await q.query(
    'observation.activity_history.applications',
    // Ranked over the intervals' sums, not by a join back to the samples: the planner cannot
    // know how many entries a list holds, and a join took seconds for 30 days.
    `WITH b AS (
       SELECT ${BUCKET} AS bucket, x.application, x.role, max(x.connections) AS connections,
              sum(x.connections) AS total, max(x."idleInTransaction") AS idle, max(x."lockWaits") AS waits
         FROM observation.activity_samples s
        CROSS JOIN LATERAL jsonb_to_recordset(s.applications)
              AS x(application text, role text, connections int, "idleInTransaction" int, "lockWaits" int)
        WHERE s.target_id = $1 AND s.generation = $2 AND s.outcome = 'ok'
          AND s.sampled_at >= $3::timestamptz AND s.sampled_at <= $4::timestamptz
        GROUP BY 1, 2, 3
     ), a AS (
       SELECT b.*, sum(total) OVER w AS of_all, max(connections) OVER w AS connections_max,
              max(idle) OVER w AS idle_max, max(waits) OVER w AS waits_max
         FROM b WINDOW w AS (PARTITION BY application, role)
     ), ranked AS (
       SELECT a.*, dense_rank() OVER (ORDER BY of_all DESC, application, role) AS place FROM a
     )
     SELECT place::text AS place, application, role, connections_max::text AS connections_max,
            idle_max::text AS idle_max, waits_max::text AS waits_max, bucket::text AS bucket,
            connections::text AS connections
       FROM ranked WHERE place <= ${APPLICATION_CURVES_MAX + 1}`,
    params,
  )

  const measured = new Map(rows.map((r) => [num(r, 'bucket') * 1000, r]))
  const failures = new Map(failed.rows.map((r) => [num(r, 'bucket') * 1000, num(r, 'n')]))
  const starts = Array.from({ length: count }, (_, i) => fromMs + i * bucketMs)
  const points = starts.map((start): Point => {
    const r = measured.get(start)
    const base = {
      from: new Date(start).toISOString(),
      to: new Date(Math.min(start + bucketMs, nowMs)).toISOString(),
      failedSamples: failures.get(start) ?? 0,
    }
    if (r === undefined) return { ...base, state: 'no_sample', samples: 0, ...NOTHING }
    return {
      ...base,
      state: 'measured',
      samples: num(r, 'samples'),
      connectionsAverage: num(r, 'connections_avg'),
      connectionsMax: num(r, 'connections_max'),
      activeMax: num(r, 'active_max'),
      idleInTransactionMax: num(r, 'idle_max'),
      lockWaitsMax: num(r, 'lock_waits_max'),
      samplesWithLockWaits: num(r, 'with_lock_waits'),
      longestLockWaitMs: numOrNull(r, 'longest_lock_wait_ms'),
      longestTransactionMs: numOrNull(r, 'longest_transaction_ms'),
      serverConnectionsMax: num(r, 'server_max'),
      maxConnections: num(r, 'max_connections'),
      deadlocks: numOrNull(r, 'deadlocks'),
    }
  })

  const places = new Map<number, { readonly head: Row; readonly curve: Map<number, number> }>()
  for (const r of byApplication.rows) {
    const place = num(r, 'place')
    const entry = places.get(place) ?? { head: r, curve: new Map<number, number>() }
    entry.curve.set(num(r, 'bucket') * 1000, num(r, 'connections'))
    places.set(place, entry)
  }
  const applications = [...places]
    .sort(([a], [b]) => a - b)
    .slice(0, APPLICATION_CURVES_MAX)
    .map(
      ([, { head, curve }]): Application => ({
        application: clip(head.text('application'), 128),
        role: clip(head.text('role'), 63),
        connectionsMax: num(head, 'connections_max'),
        idleInTransactionMax: num(head, 'idle_max'),
        lockWaitsMax: num(head, 'waits_max'),
        connections: starts.map((start) => {
          const known = curve.get(start)
          if (known !== undefined) return known
          const r = measured.get(start)
          // Absent from a complete list is none; absent from a cut one is unknown.
          return r === undefined || r.bool('truncated') ? null : 0
        }),
      }),
    )
  const sampling = await samplingOf(q, 'activity_samples', target, nowMs)
  return {
    targetId: brand('tgt', target.targetId),
    range,
    window: { from: new Date(fromMs).toISOString(), to: new Date(nowMs).toISOString() },
    bucketSeconds,
    points,
    applications,
    applicationsTruncated:
      places.size > APPLICATION_CURVES_MAX || rows.some((r) => r.bool('truncated')),
    sampling,
    source: 'sampled',
    observedAt: sampling.lastSampleAt ?? new Date(nowMs).toISOString(),
  }
}
