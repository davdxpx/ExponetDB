import type { Queryable, Row } from '@exponetdb/control-store'
import { sha256Hex } from '@exponetdb/kernel/hash'
import { DEFAULT_MAX_LENGTH, MCP_MAX_LENGTH } from '@exponetdb/postgres/parser'
import { brand, type TargetRecord } from '@exponetdb/registry'
import type { StatementHistory } from './contract-types.ts'
import { DiagnosticsError } from './errors.ts'
import { clip } from './findings.ts'
import { isoOf, usText } from './live.ts'
import { regressionOf } from './statement-math.ts'
import { migrationsBetween, regressionStats, samplingStateOf } from './statements.ts'

/**
 * The history of one statement (`GET /targets/{id}/query-stats/{pgQueryId}/history`,
 * [performance.md §2](../../../exponetdb-docs/10-observability/performance.md#2-pg_stat_statements)):
 * the sampled deltas in buckets, next to the migrations applied in the same
 * time. Nothing is read from the target.
 *
 * Up to 7 days come from the five-minute deltas; longer ranges come from the
 * daily aggregates, and the days a rollup may not have written yet (today and
 * the two UTC days before) from the deltas.
 *
 * A bucket never invents a number. `no_sample`: the sampler had no successful
 * sample in it. `not_recorded`: it sampled, but this statement has no
 * delta: it did not run, was not among the 200 statements with the most
 * total time, or the bucket only holds its first value after a reset. The
 * three cannot be told apart from what is stored, so the point says none of
 * them and carries no zero.
 */
export const HISTORY_RANGES = {
  '24h': { days: 1, bucketSeconds: 900, source: 'deltas' },
  '7d': { days: 7, bucketSeconds: 7200, source: 'deltas' },
  '30d': { days: 30, bucketSeconds: 86_400, source: 'daily' },
  '1y': { days: 365, bucketSeconds: 86_400, source: 'daily' },
} as const
export type HistoryRange = keyof typeof HISTORY_RANGES

/** UTC days before today that are read from the deltas, not from the daily aggregates. */
export const FRESH_DAYS = 2
/** Migrations and resets listed at most, the newest first. */
export const HISTORY_CHANGES_MAX = 50
/** Statement keys (one per role and database user) one answer adds up, the most recently run first. */
export const HISTORY_KEYS_MAX = 200
/** Role names listed at most. */
const ROLES_MAX = 64
const DAY_MS = 86_400_000

export interface StatementHistoryRequest {
  readonly queryId: string
  readonly role?: string | undefined
  readonly range?: HistoryRange | undefined
  readonly reader?: 'human' | 'agent' | undefined
  /** Whether the caller may read the target's migrations; without it their names are left out. */
  readonly mayReadMigrations: boolean
}

type Point = StatementHistory['points'][number]

export interface BucketSums {
  readonly calls: number
  readonly totalTimeMs: number
  readonly rows: number
  /** `null` for a day of the daily aggregates, which hold no block counts. */
  readonly blocksHit: number | null
  readonly blocksRead: number | null
}

/** The first bucket start and the number of buckets of a range that ends at `nowMs`. */
export function bucketsOf(
  range: HistoryRange,
  nowMs: number,
): { readonly fromMs: number; readonly count: number; readonly bucketMs: number } {
  const { days, bucketSeconds } = HISTORY_RANGES[range]
  const bucketMs = bucketSeconds * 1000
  const last = Math.floor(nowMs / bucketMs) * bucketMs
  const count = (days * DAY_MS) / bucketMs
  return { fromMs: last - (count - 1) * bucketMs, count, bucketMs }
}

/** One point per bucket, with what is known about it and nothing else (see the module note). */
export function pointsOf(
  grid: { readonly fromMs: number; readonly count: number; readonly bucketMs: number },
  sums: ReadonlyMap<number, BucketSums>,
  sampled: ReadonlySet<number>,
  nowMs: number,
): Point[] {
  const out: Point[] = []
  for (let i = 0; i < grid.count; i++) {
    const start = grid.fromMs + i * grid.bucketMs
    const bucket = {
      from: new Date(start).toISOString(),
      to: new Date(Math.min(start + grid.bucketMs, nowMs)).toISOString(),
    }
    const s = sums.get(start)
    if (s === undefined || s.calls <= 0) {
      out.push({
        ...bucket,
        state: sampled.has(start) ? 'not_recorded' : 'no_sample',
        calls: null,
        totalTimeMs: null,
        meanTimeMs: null,
        rows: null,
        sharedBlocksHit: null,
        sharedBlocksRead: null,
      })
      continue
    }
    out.push({
      ...bucket,
      state: 'measured',
      calls: s.calls,
      totalTimeMs: s.totalTimeMs,
      meanTimeMs: s.totalTimeMs / s.calls,
      rows: s.rows,
      sharedBlocksHit: s.blocksHit,
      sharedBlocksRead: s.blocksRead,
    })
  }
  return out
}

const count = (r: Row, column: string): number =>
  Math.min(Number(r.text(column)), Number.MAX_SAFE_INTEGER)

/** The last UTC day another generation of the target ($1, generation $4) was sampled. */
const GENERATION_CUT = `coalesce((SELECT (max(o.sampled_at) AT TIME ZONE 'UTC')::date
         FROM observation.statement_samples o
        WHERE o.target_id = $1 AND o.generation <> $4), '-infinity'::date)`

interface KnownStatement {
  readonly key: string
  readonly role: string | null
  readonly database: string | null
  readonly text: string
  readonly redacted: boolean
}

/**
 * The statement keys of a query id: one per role that ran it. The daily
 * aggregates know every key of the last 400 days with few rows; the deltas of
 * the days not aggregated yet add the rest. No index is on `queryid`, so the
 * thirty days of deltas are never searched by it. What another generation of
 * the target recorded is another database's statement (see `dailyBuckets`).
 */
export async function statementsOfQueryId(
  q: Queryable,
  target: TargetRecord,
  queryId: string,
  freshIso: string,
): Promise<KnownStatement[]> {
  const { rows } = await q.query(
    'observation.statement_history.keys',
    `WITH cut AS MATERIALIZED (
       SELECT ${GENERATION_CUT} AS day
     ), seen AS (
       SELECT a.statement_key, a.day::timestamp AT TIME ZONE 'UTC' AS at
         FROM observation.statement_daily a
        WHERE a.target_id = $1 AND a.queryid = $2 AND a.day > (SELECT day FROM cut)
       UNION ALL
       SELECT d.statement_key, d.sampled_at
         FROM observation.statement_deltas d
         JOIN observation.statement_samples s ON s.sample_id = d.sample_id AND s.generation = $4
        WHERE d.target_id = $1 AND d.queryid = $2 AND d.sampled_at >= $3::timestamptz
       UNION ALL
       -- the day of the change itself: its aggregate is left out, its deltas are not
       SELECT d.statement_key, d.sampled_at
         FROM observation.statement_deltas d
         JOIN observation.statement_samples s ON s.sample_id = d.sample_id AND s.generation = $4
        WHERE d.target_id = $1 AND d.queryid = $2
          AND d.sampled_at >= (SELECT day::timestamp AT TIME ZONE 'UTC' FROM cut)
          AND d.sampled_at < (SELECT (day + 1)::timestamp AT TIME ZONE 'UTC' FROM cut)
     ), keys AS (
       SELECT statement_key FROM seen
        GROUP BY statement_key
        ORDER BY max(at) DESC, statement_key LIMIT ${HISTORY_KEYS_MAX + 1}
     )
     SELECT k.statement_key, d.role_name, d.database_name,
            coalesce(d.normalized_text, a.normalized_text) AS text,
            coalesce(d.text_redacted, a.text_redacted) AS redacted
       FROM keys k
       LEFT JOIN LATERAL (
         SELECT x.role_name, x.database_name, x.normalized_text, x.text_redacted, x.sampled_at
           FROM observation.statement_deltas x
           JOIN observation.statement_samples s ON s.sample_id = x.sample_id AND s.generation = $4
          WHERE x.target_id = $1 AND x.statement_key = k.statement_key
          ORDER BY x.sampled_at DESC LIMIT 1) d ON true
       LEFT JOIN LATERAL (
         SELECT y.normalized_text, y.text_redacted, y.day
           FROM observation.statement_daily y
          WHERE y.target_id = $1 AND y.statement_key = k.statement_key
            AND y.day > (SELECT day FROM cut)
          ORDER BY y.day DESC LIMIT 1) a ON true
      ORDER BY d.sampled_at DESC NULLS LAST, a.day DESC NULLS LAST, k.statement_key`,
    [target.targetId, queryId, freshIso, target.generation],
  )
  return rows.map((r) => ({
    key: r.text('statement_key'),
    role: r.textOrNull('role_name'),
    database: r.textOrNull('database_name'),
    text: r.text('text'),
    redacted: r.bool('redacted'),
  }))
}

export async function deltaBuckets(
  q: Queryable,
  target: TargetRecord,
  keys: readonly string[],
  fromMs: number,
  bucketSeconds: number,
): Promise<Map<number, BucketSums>> {
  const { rows } = await q.query(
    'observation.statement_history.deltas',
    `SELECT (floor(extract(epoch FROM d.sampled_at) / $4::int) * $4::int)::bigint::text AS bucket,
            sum(d.calls)::text AS calls, sum(d.total_time_ms)::text AS total_ms, sum(d.rows)::text AS rows,
            sum(d.blks_hit)::text AS hit, sum(d.blks_read)::text AS read
       FROM observation.statement_deltas d
       JOIN observation.statement_samples s ON s.sample_id = d.sample_id AND s.generation = $5
      WHERE d.target_id = $1 AND d.statement_key = ANY($2::text[]) AND d.sampled_at >= $3::timestamptz
      GROUP BY 1`,
    [target.targetId, [...keys], new Date(fromMs).toISOString(), bucketSeconds, target.generation],
  )
  return new Map(
    rows.map((r) => [
      count(r, 'bucket') * 1000,
      {
        calls: count(r, 'calls'),
        totalTimeMs: Math.max(0, Number(r.text('total_ms'))),
        rows: count(r, 'rows'),
        blocksHit: count(r, 'hit'),
        blocksRead: count(r, 'read'),
      },
    ]),
  )
}

/**
 * The daily aggregates carry no generation, so the days up to the last sample
 * of another generation of the target (a restore into its place) are left
 * out: they may hold the numbers of another database.
 */
async function dailyBuckets(
  q: Queryable,
  target: TargetRecord,
  keys: readonly string[],
  fromMs: number,
  toMs: number,
): Promise<Map<number, BucketSums>> {
  const { rows } = await q.query(
    'observation.statement_history.daily',
    `SELECT extract(epoch FROM a.day)::bigint::text AS bucket,
            sum(a.calls)::text AS calls, sum(a.total_time_ms)::text AS total_ms, sum(a.rows)::text AS rows
       FROM observation.statement_daily a
      WHERE a.target_id = $1 AND a.statement_key = ANY($2::text[])
        AND a.day >= ($3::timestamptz AT TIME ZONE 'UTC')::date
        AND a.day < ($5::timestamptz AT TIME ZONE 'UTC')::date
        AND a.day > ${GENERATION_CUT}
      GROUP BY 1`,
    [
      target.targetId,
      [...keys],
      new Date(fromMs).toISOString(),
      target.generation,
      new Date(toMs).toISOString(),
    ],
  )
  return new Map(
    rows.map((r) => [
      count(r, 'bucket') * 1000,
      {
        calls: count(r, 'calls'),
        totalTimeMs: Math.max(0, Number(r.text('total_ms'))),
        rows: count(r, 'rows'),
        blocksHit: null,
        blocksRead: null,
      },
    ]),
  )
}

export async function statementHistory(
  q: Queryable,
  target: TargetRecord,
  request: StatementHistoryRequest,
  nowMs: number = Date.now(),
): Promise<StatementHistory> {
  const range = request.range ?? '7d'
  const spec = HISTORY_RANGES[range]
  const grid = bucketsOf(range, nowMs)
  const todayMs = Math.floor(nowMs / DAY_MS) * DAY_MS
  const freshMs = todayMs - FRESH_DAYS * DAY_MS
  const found = await statementsOfQueryId(
    q,
    target,
    request.queryId,
    new Date(freshMs).toISOString(),
  )
  const known = found.slice(0, HISTORY_KEYS_MAX)
  const chosen = request.role === undefined ? known : known.filter((s) => s.role === request.role)
  const newest = chosen[0]
  if (newest === undefined) throw new DiagnosticsError('NOT_FOUND')
  const keys = chosen.map((s) => s.key)
  const roles = [
    ...new Set(chosen.flatMap((s) => (s.role === null ? [] : [clip(s.role, 63)]))),
  ].sort()

  let sums: Map<number, BucketSums>
  if (spec.source === 'deltas') {
    sums = await deltaBuckets(q, target, keys, grid.fromMs, spec.bucketSeconds)
  } else {
    sums = await dailyBuckets(q, target, keys, grid.fromMs, freshMs)
    for (const [k, v] of await deltaBuckets(q, target, keys, freshMs, spec.bucketSeconds)) {
      sums.set(k, v)
    }
  }

  const fromIso = new Date(grid.fromMs).toISOString()
  const toIso = new Date(nowMs).toISOString()
  const sampled = await q.query(
    'observation.statement_history.samples',
    `SELECT DISTINCT (floor(extract(epoch FROM sampled_at) / $3::int) * $3::int)::bigint::text AS bucket
       FROM observation.statement_samples
      WHERE target_id = $1 AND generation = $4 AND outcome = 'ok' AND sampled_at >= $2::timestamptz`,
    [target.targetId, fromIso, spec.bucketSeconds, target.generation],
  )
  const points = pointsOf(
    grid,
    sums,
    new Set(sampled.rows.map((r) => count(r, 'bucket') * 1000)),
    nowMs,
  )

  const resets = await q.query(
    'observation.statement_history.resets',
    `SELECT e.kind, ${usText('e.at')} AS at FROM observation.stats_reset_events e
       JOIN observation.statement_samples s ON s.sample_id = e.sample_id AND s.generation = $4
      WHERE e.target_id = $1 AND e.kind IN ('stats_reset', 'server_restart')
        AND s.sampled_at >= $2::timestamptz AND e.at >= $2::timestamptz AND e.at <= $3::timestamptz
      ORDER BY e.at DESC LIMIT ${HISTORY_CHANGES_MAX + 1}`,
    [target.targetId, fromIso, toIso, target.generation],
  )
  const ledger = await q.query(
    'observation.statement_history.ledger',
    `SELECT EXISTS (SELECT FROM migrations.ledger_state WHERE target_id = $1 AND generation = $2) AS mirrored`,
    [target.targetId, target.generation],
  )
  const applied = await q.query(
    'observation.statement_history.migrations',
    `SELECT m.migration_id, m.name, ${usText('m.applied_at')} AS applied_at
       FROM migrations.ledger_mirror m
      WHERE m.target_id = $1 AND m.generation = $2 AND m.origin = 'exponetdb'
        AND m.applied_at >= $3::timestamptz AND m.applied_at <= $4::timestamptz
      ORDER BY m.applied_at DESC, m.applied_seq DESC LIMIT ${HISTORY_CHANGES_MAX + 1}`,
    [target.targetId, target.generation, fromIso, toIso],
  )
  const last = (
    await q.query(
      'observation.statement_history.last_sample',
      `SELECT outcome, error_code,
              (SELECT ${usText('o.sampled_at')} FROM observation.statement_samples o
                WHERE o.target_id = $1 AND o.outcome = 'ok' ORDER BY o.sampled_at DESC LIMIT 1) AS last_ok
         FROM observation.statement_samples WHERE target_id = $1 ORDER BY sampled_at DESC LIMIT 1`,
      [target.targetId],
    )
  ).rows[0]

  let calls24h = 0
  let timeMs24h = 0
  let calls7d = 0
  let timeMs7d = 0
  for (const s of (await regressionStats(q, target, toIso, { keys })).values()) {
    calls24h += s.calls24h
    timeMs24h += s.timeMs24h
    calls7d += s.calls7d
    timeMs7d += s.timeMs7d
  }
  const regression = regressionOf({
    calls24h,
    timeMs24h,
    calls7d,
    timeMs7d,
    migrationsBetween: await migrationsBetween(q, target, toIso),
  })

  const migrationsState: StatementHistory['migrationsState'] = !request.mayReadMigrations
    ? 'not_permitted'
    : ledger.rows[0]?.bool('mirrored') === true
      ? 'listed'
      : 'ledger_unknown'

  const measured = points.filter((p) => p.state === 'measured')
  const calls = measured.reduce((n, p) => n + (p.calls ?? 0), 0)
  const totalTimeMs = measured.reduce((n, p) => n + (p.totalTimeMs ?? 0), 0)
  const lastOk = last?.textOrNull('last_ok') ?? null
  return {
    targetId: brand('tgt', target.targetId),
    queryId: request.queryId,
    digest: `sha256:${sha256Hex(newest.text)}` as StatementHistory['digest'],
    normalizedText: clip(
      newest.text,
      request.reader === 'agent' ? MCP_MAX_LENGTH : DEFAULT_MAX_LENGTH,
    ),
    textRedacted: newest.redacted,
    database: newest.database === null ? null : clip(newest.database, 63),
    roles: roles.slice(0, ROLES_MAX),
    rolesTruncated:
      request.role === undefined && (found.length > HISTORY_KEYS_MAX || roles.length > ROLES_MAX),
    range,
    window: { from: fromIso, to: toIso },
    bucketSeconds: spec.bucketSeconds,
    points,
    total:
      calls > 0
        ? {
            calls: Math.min(calls, Number.MAX_SAFE_INTEGER),
            totalTimeMs,
            meanTimeMs: totalTimeMs / calls,
          }
        : { calls: null, totalTimeMs: null, meanTimeMs: null },
    regression,
    resets: resets.rows.slice(0, HISTORY_CHANGES_MAX).map((r) => ({
      at: isoOf(r.text('at')),
      kind: r.text('kind') === 'server_restart' ? 'server_restart' : 'stats_reset',
    })),
    resetsTruncated: resets.rows.length > HISTORY_CHANGES_MAX,
    migrations:
      migrationsState === 'listed'
        ? applied.rows.slice(0, HISTORY_CHANGES_MAX).map((r) => ({
            migrationId: r.text('migration_id'),
            name: r.text('name'),
            appliedAt: isoOf(r.text('applied_at')),
          }))
        : null,
    migrationsState,
    migrationsTruncated: migrationsState === 'listed' && applied.rows.length > HISTORY_CHANGES_MAX,
    sampling: {
      state: samplingStateOf(last?.text('outcome')),
      lastSampleAt: lastOk === null ? null : isoOf(lastOk),
      lastErrorCode:
        last?.text('outcome') === 'ok' ? null : (last?.textOrNull('error_code') ?? null),
    },
    source: 'sampled',
    observedAt: lastOk === null ? toIso : isoOf(lastOk),
  }
}
