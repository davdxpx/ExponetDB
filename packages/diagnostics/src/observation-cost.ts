import type { Queryable } from '@exponetdb/control-store'
import { qualified, ROLE_NAMES, sql, TargetError, type TargetSession } from '@exponetdb/postgres'
import { brand, type TargetRecord } from '@exponetdb/registry'
import type { ObservationCost } from './contract-types.ts'
import { SAMPLE_INTERVAL_MS } from './health.ts'
import { type HistoryDeps, historyRead } from './history/sampling.ts'
import { DIAGNOSTIC_STATEMENT_TIMEOUT_MS, isoOf, onObserver, statsVisible } from './live.ts'
import { STATEMENT_GAP_SECONDS } from './statement-math.ts'
import { notLoaded, STATEMENTS_COLUMNS, STATEMENTS_EXTENSION, utcText as US } from './statements.ts'

/**
 * What ExponetDB's own reading costs a database
 * ([performance.md §9](../../../exponetdb-docs/10-observability/performance.md#9-what-observing-costs)).
 *
 * Two sources that do not mix. The Control Store knows how long each sampler took, measured from
 * outside: connecting, the network and the target together. The target's `pg_stat_statements`
 * knows how long PostgreSQL ran statements for the observer role; only this one can carry the
 * verdict "light". Opening a connection is the larger part of the work and counted nowhere, so it
 * is estimated from the number of connections. No statement text is read.
 */
export const COST_WINDOW_HOURS = 24
/** From one percent of one processor's time on, observing counts as noticeable. */
export const NOTICEABLE_SHARE = 0.01
/**
 * Processor time of the server per connection, statements left out: the start of the process, TLS,
 * the password check and planning with empty caches. Measured 2026-12-23 on PostgreSQL 17 in a
 * container: 11 to 14 ms.
 */
export const CONNECTION_MS = 12
/** Counters younger than this say nothing about a day. */
export const MIN_MEASURED_MS = 3_600_000
/** A schema snapshot has its own statement timeout (`takeSnapshot`). */
const SNAPSHOT_TIMEOUT_MS = 60_000

type Sampler = ObservationCost['samplers'][number]
type Database = ObservationCost['database']

/** One run in twenty, and never a single one, took as long as the limit for a whole run. */
export function isSlow(slowRuns: number, judgedRuns: number): boolean {
  return slowRuns >= 2 && slowRuns >= judgedRuns / 20
}

/**
 * `light` needs PostgreSQL's own numbers; without them nothing found is not "nothing there". The
 * samples of the last day can miss a statement that is not among the 200 with the most time, so
 * they can only speak against it.
 */
export function judgeCost(
  samplers: readonly Pick<Sampler, 'slow'>[],
  /** The estimate for connections as a share of the time of one processor. */
  connecting: number,
  database: Database,
  recent: ObservationCost['recent'],
): Pick<ObservationCost, 'verdict' | 'reasons'> {
  const counted = database.state === 'measured' && database.elapsedMs >= MIN_MEASURED_MS
  const shares = [
    0,
    ...(counted ? [database.executionMs / database.elapsedMs] : []),
    ...(recent === null ? [] : [recent.executionMs / recent.coveredMs]),
  ]
  // The counters can be much older than the observing: alone they never prove "light".
  const proven = counted && recent !== null
  const reasons: ObservationCost['reasons'] = [
    ...(shares.some((s) => s + connecting >= NOTICEABLE_SHARE) ? (['database_time'] as const) : []),
    ...(samplers.some((s) => s.slow) ? (['slow_sampler'] as const) : []),
  ]
  return {
    verdict: reasons.length > 0 ? 'noticeable' : proven ? 'light' : 'not_measured',
    reasons,
  }
}

/**
 * The runs of the last 24 hours. A health sample opens one session per endpoint and one for its
 * other reads, whose time is not stored; a probe that timed out counts with its deadline. Health
 * samples carry no generation, so a target that just moved shows its old place for a day. A
 * snapshot that failed left only its drift check. `judged` is what can be slow: for health the
 * longest probe, for an advisor run (the sum of many rules) nothing, and nothing for an attempt
 * that never reached the database.
 */
const REACHED =
  "CASE WHEN s.error_code IS DISTINCT FROM 'TARGET_UNAVAILABLE' THEN s.duration_ms END"
const RUNS = `WITH runs AS (
  SELECT 'health' AS name, p.ms, p.endpoints + 1 AS connections, p.longest AS judged
    FROM observation.health_samples h, LATERAL (
      SELECT sum(t.ms) AS ms, max(t.ms) AS longest,
             count(DISTINCT e.value->'endpoint'->>'id') AS endpoints
        FROM jsonb_array_elements(h.probes) AS e(value),
             LATERAL (SELECT CASE WHEN e.value->>'outcome' = 'timeout' THEN $4::float8
                                  ELSE (e.value->>'durationMs')::float8 END AS ms) t
       WHERE e.value->>'probe' IN ('simple', 'extended')) p
   WHERE h.target_id = $1 AND h.observed_at > $3::timestamptz - make_interval(hours => ${COST_WINDOW_HOURS})
     AND h.observed_at <= $3::timestamptz AND p.endpoints > 0
${(
  [
    ['statements', 'statement_samples', 'sampled_at', REACHED],
    ['activity', 'activity_samples', 'sampled_at', REACHED],
    ['storage', 'storage_samples', 'sampled_at', REACHED],
    ['schema', 'schema_snapshots', 'taken_at', 's.duration_ms'],
    ['advisors', 'advisor_runs', 'ran_at', 'NULL'],
  ] as const
)
  .map(
    ([name, table, at, judged]) => `  UNION ALL
  SELECT '${name}', s.duration_ms, 1, ${judged} FROM observation.${table} s
   WHERE s.target_id = $1 AND s.generation = $2 AND s.${at} <= $3::timestamptz
     AND s.${at} > $3::timestamptz - make_interval(hours => ${COST_WINDOW_HOURS})`,
  )
  .join('\n')}
  UNION ALL
  SELECT 'schema', f.ms, 1, CASE WHEN f.error_code <> 'TARGET_UNAVAILABLE' THEN f.ms END
    FROM (SELECT d.error_code, greatest(0, extract(epoch FROM d.finished_at - d.started_at) * 1000)::float8 AS ms
            FROM observation.drift_checks d
           WHERE d.target_id = $1 AND d.generation = $2 AND d.status = 'failed' AND d.finished_at <= $3::timestamptz
             AND d.finished_at > $3::timestamptz - make_interval(hours => ${COST_WINDOW_HOURS})) f
)
SELECT r.name, count(*)::text AS runs, sum(r.connections)::text AS connections,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY r.ms)::float8::text AS typical,
       count(r.judged)::text AS judged,
       count(*) FILTER (WHERE r.judged >= CASE r.name WHEN 'schema' THEN $5::float8 ELSE $4::float8 END / 2)::text AS slow,
       max(r.ms)::float8::text AS longest, coalesce(sum(r.ms), 0)::float8::text AS total
  FROM runs r GROUP BY r.name ORDER BY sum(r.ms) DESC NULLS LAST, r.name`

/**
 * The connections per time in which ExponetDB really looked: nine tenths of them are health
 * checks, so their number tells how long that was. A worker that was off for most of the day
 * must not make the rest look light.
 */
export function connectingShare(
  samplers: readonly Pick<Sampler, 'name' | 'runs'>[],
  connectionMs: number,
): number {
  const day = COST_WINDOW_HOURS * 3_600_000
  const health = samplers.find((s) => s.name === 'health')
  const observedMs = health === undefined ? day : health.runs * SAMPLE_INTERVAL_MS
  return connectionMs / Math.min(day, Math.max(MIN_MEASURED_MS, observedMs))
}

async function readSamplers(q: Queryable, target: TargetRecord, at: string): Promise<Sampler[]> {
  const { rows } = await q.query('observation.cost.samplers', RUNS, [
    target.targetId,
    target.generation,
    at,
    DIAGNOSTIC_STATEMENT_TIMEOUT_MS,
    SNAPSHOT_TIMEOUT_MS,
  ])
  const ms = (text: string | null) => (text === null ? null : Math.round(Number(text)))
  return rows.map((r) => {
    const name = r.text('name') as Sampler['name']
    return {
      name,
      runs: Number(r.text('runs')),
      connections: Number(r.text('connections')),
      typicalMs: ms(r.textOrNull('typical')),
      longestMs: ms(r.textOrNull('longest')),
      totalMs: Math.round(Number(r.text('total'))),
      slow: isSlow(Number(r.text('slow')), Number(r.text('judged'))),
    }
  })
}

/**
 * The observer's statements among the 200 with the most time, over the last 24 hours: a burden
 * that began yesterday disappears in counters that run for a year. Only time between two samples
 * that has deltas counts as covered.
 */
async function readRecent(
  q: Queryable,
  target: TargetRecord,
  at: string,
): Promise<ObservationCost['recent']> {
  const row = (
    await q.query(
      'observation.cost.recent',
      `WITH samples AS (
         SELECT s.sample_id, s.sampled_at, s.discontinuity,
                s.sampled_at - lag(s.sampled_at) OVER (ORDER BY s.sampled_at) AS gap
           FROM observation.statement_samples s
          WHERE s.target_id = $1 AND s.generation = $2 AND s.outcome = 'ok' AND s.sampled_at <= $3::timestamptz
            AND s.sampled_at > $3::timestamptz - make_interval(hours => ${COST_WINDOW_HOURS}))
       SELECT (extract(epoch FROM sum(s.gap) FILTER (
                WHERE s.gap <= make_interval(secs => ${STATEMENT_GAP_SECONDS})
                  AND s.discontinuity IN ('none', 'entries_deallocated'))) * 1000)::float8::text AS covered,
              (SELECT coalesce(sum(d.total_time_ms), 0)::float8::text
                 FROM observation.statement_deltas d JOIN samples x ON x.sample_id = d.sample_id
                WHERE d.target_id = $1 AND d.role_name = $4 AND d.sampled_at <= $3::timestamptz
                  AND d.from_at >= (SELECT min(f.sampled_at) FROM samples f)
                  AND d.sampled_at > $3::timestamptz - make_interval(hours => ${COST_WINDOW_HOURS})) AS ms
         FROM samples s`,
      [target.targetId, target.generation, at, ROLE_NAMES.observer],
    )
  ).rows[0]
  const coveredMs = Math.round(Number(row?.textOrNull('covered') ?? 0))
  if (row === undefined || coveredMs < MIN_MEASURED_MS) return null
  return { executionMs: Math.round(Number(row.text('ms'))), coveredMs }
}

const costOf = (schema: string, toplevel: boolean) =>
  sql`SELECT ${US(sql`i.stats_reset`)} AS since, i.dealloc::text AS dealloc,
       (extract(epoch FROM pg_catalog.clock_timestamp() - i.stats_reset) * 1000)::float8::text AS elapsed,
       u.calls, u.ms, u.blks_read, u.blks_hit, u.all_ms
  FROM ${qualified(schema, 'pg_stat_statements_info')} i, (
    SELECT coalesce(sum(s.calls) FILTER (WHERE r.oid IS NOT NULL), 0)::text AS calls,
           coalesce(sum(s.total_exec_time) FILTER (WHERE r.oid IS NOT NULL), 0)::text AS ms,
           coalesce(sum(s.shared_blks_read) FILTER (WHERE r.oid IS NOT NULL), 0)::text AS blks_read,
           coalesce(sum(s.shared_blks_hit) FILTER (WHERE r.oid IS NOT NULL), 0)::text AS blks_hit,
           coalesce(sum(s.total_exec_time), 0)::text AS all_ms
      FROM ${qualified(schema, 'pg_stat_statements')}(false) s
      LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.userid AND r.rolname = $1
     WHERE s.dbid = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
       ${toplevel ? sql`AND s.toplevel` : sql``}) u`

const STATEMENTS_INFO = sql`SELECT 1 AS found FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = $1 AND c.relname = 'pg_stat_statements_info'`

/** What PostgreSQL counted for the observer role (exposed for tests). */
export async function readDatabaseCost(session: TargetSession): Promise<Database> {
  if (!(await statsVisible(session))) return { state: 'not_permitted' }
  const schema = (await session.query(STATEMENTS_EXTENSION))[0]?.textOrNull('schema') ?? null
  if (schema === null) return { state: 'extension_missing' }
  const columns = new Set(
    (await session.query(STATEMENTS_COLUMNS, [schema])).map((r) => r.text('name')),
  )
  // Before 1.8 there is no execution time and before 1.9 no start of the counters. An upgrade of
  // the server keeps the old version until ALTER EXTENSION ... UPDATE.
  const info = await session.query(STATEMENTS_INFO, [schema])
  if (!columns.has('total_exec_time') || info.length === 0) return { state: 'extension_outdated' }
  let row: Awaited<ReturnType<TargetSession['query']>>[number] | undefined
  try {
    row = (await session.query(costOf(schema, columns.has('toplevel')), [ROLE_NAMES.observer]))[0]
  } catch (error) {
    if (notLoaded(error)) return { state: 'extension_missing' }
    throw error
  }
  if (row === undefined) throw new TargetError('TARGET_SQL_ERROR', 'protocol')
  const whole = (column: string) => Math.max(0, Math.round(Number(row.text(column))))
  return {
    state: 'measured',
    since: isoOf(row.text('since')),
    elapsedMs: whole('elapsed'),
    calls: whole('calls'),
    executionMs: whole('ms'),
    blocksRead: whole('blks_read'),
    blocksHit: whole('blks_hit'),
    allExecutionMs: whole('all_ms'),
    atLeast: whole('dealloc') > 0,
  }
}

/** `GET /targets/{id}/observation-cost`. */
export async function observationCost(
  deps: HistoryDeps,
  target: TargetRecord,
  nowMs: number = Date.now(),
): Promise<ObservationCost> {
  const at = new Date(nowMs).toISOString()
  const database = await onObserver(deps, target, 'observation-cost', readDatabaseCost)
  const stored = await historyRead(deps.store, 'observation.cost', async (tx) => ({
    samplers: await readSamplers(tx, target, at),
    recent: await readRecent(tx, target, at),
  }))
  const connectionMs = CONNECTION_MS * stored.samplers.reduce((sum, s) => sum + s.connections, 0)
  return {
    targetId: brand('tgt', target.targetId),
    window: { from: new Date(nowMs - COST_WINDOW_HOURS * 3_600_000).toISOString(), to: at },
    ...judgeCost(
      stored.samplers,
      connectingShare(stored.samplers, connectionMs),
      database,
      stored.recent,
    ),
    samplers: stored.samplers,
    connectionMs,
    database,
    recent: stored.recent,
    source: 'live',
    observedAt: at,
  }
}
