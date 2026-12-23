import type { ControlStore, Queryable, Row, Tx } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import {
  ALWAYS_EXCLUDED_SCHEMAS,
  sql,
  TargetError,
  type TargetSession,
  type TrustedSql,
} from '@exponetdb/postgres'
import { brand, type TargetRecord } from '@exponetdb/registry'
import type { StorageHistory, TableHistory } from '../contract-types.ts'
import { DiagnosticsError } from '../errors.ts'
import { arrayParam, isoOf, usText } from '../live.ts'
import {
  type Attempt,
  attempt,
  COUNTING_SINCE,
  type HistoryDeps,
  historyRead,
  samplingOf,
} from './sampling.ts'

/**
 * Growth over time ([performance.md §7.2](../../../../exponetdb-docs/10-observability/performance.md#72-growth-of-tables-and-indexes)).
 *
 * Every six hours the worker measures the database, its largest tables and their largest indexes
 * and keeps the last measurement of each UTC day. The tables are chosen by the catalog's page
 * count before any file is looked at, so the cost is bounded however many tables exist; what is
 * left out is said (`truncated`). The counters of scans and vacuums are stored as PostgreSQL
 * counts them, with the instant they count from: a difference is taken only between two days with
 * the same start and is unknown otherwise.
 */
export const STORAGE_TABLES_MAX = 200
export const STORAGE_INDEXES_MAX = 400

const US = (column: TrustedSql) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const TABLES = sql`WITH chosen AS (
  SELECT c.oid, n.nspname::text AS schema, c.relname::text AS name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'm') AND c.relpersistence <> 't'
     AND NOT (n.nspname = ANY($1::text[]))
     AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%'
   ORDER BY c.relpages DESC, c.oid
   LIMIT $2
)
SELECT ch.oid::text AS oid, ch.schema, ch.name,
       pg_catalog.pg_table_size(ch.oid)::text AS size_bytes,
       pg_catalog.pg_indexes_size(ch.oid)::text AS index_bytes,
       coalesce(st.idx_scan, 0)::text AS scans, coalesce(st.seq_scan, 0)::text AS sequential_scans,
       coalesce(st.n_live_tup, 0)::text AS live, coalesce(st.n_dead_tup, 0)::text AS dead,
       coalesce(st.vacuum_count, 0)::text AS vacuums, coalesce(st.autovacuum_count, 0)::text AS autovacuums,
       coalesce(st.autoanalyze_count, 0)::text AS autoanalyzes,
       ${US(sql`greatest(st.last_vacuum, st.last_autovacuum)`)} AS last_vacuum
  FROM chosen ch
  LEFT JOIN pg_catalog.pg_stat_all_tables st ON st.relid = ch.oid`

const INDEXES = sql`WITH chosen AS (
  SELECT i.indexrelid, i.indrelid, c.relname::text AS name,
         (i.indisunique OR i.indisexclusion) AS enforces
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = ANY($1::oid[]) AND c.relkind = 'i'
   ORDER BY c.relpages DESC, i.indexrelid
   LIMIT $2
)
SELECT ch.indrelid::text AS table_oid, ch.indexrelid::text AS oid, ch.name, ch.enforces,
       pg_catalog.pg_relation_size(ch.indexrelid)::text AS size_bytes,
       coalesce(s.idx_scan, 0)::text AS scans
  FROM chosen ch LEFT JOIN pg_catalog.pg_stat_all_indexes s ON s.indexrelid = ch.indexrelid`

const DATABASE = sql`SELECT pg_catalog.pg_database_size(pg_catalog.current_database())::text AS bytes,
       ${US(COUNTING_SINCE)} AS stats_since`

interface Measured {
  readonly oid: string
  readonly kind: 'table' | 'index'
  readonly schema: string
  readonly table: string
  readonly index: string
  readonly size: string
  readonly scans: string
  readonly enforces: boolean | null
  readonly indexBytes: string | null
  readonly sequentialScans: string | null
  readonly live: string | null
  readonly dead: string | null
  readonly vacuums: string | null
  readonly autovacuums: string | null
  readonly autoanalyzes: string | null
  readonly lastVacuum: string | null
}

export interface StorageRead {
  readonly databaseBytes: string
  readonly statsSince: string
  readonly relations: readonly Measured[]
  readonly truncated: boolean
}

/** Measures the database, its largest tables and their largest indexes on an observer session. */
export async function readStorageSample(session: TargetSession): Promise<StorageRead> {
  const database = (await session.query(DATABASE))[0]
  if (database === undefined) throw new TargetError('TARGET_SQL_ERROR', 'protocol')
  const tableRows = await session.query(TABLES, [
    arrayParam(ALWAYS_EXCLUDED_SCHEMAS),
    STORAGE_TABLES_MAX + 1,
  ])
  const chosen = tableRows
    .slice(0, STORAGE_TABLES_MAX)
    // A table dropped while it was measured has no size.
    .filter((r) => !r.isNull('size_bytes') && !r.isNull('index_bytes'))
  const byOid = new Map(chosen.map((r) => [r.text('oid'), r]))
  const indexRows =
    chosen.length === 0
      ? []
      : await session.query(INDEXES, [arrayParam([...byOid.keys()]), STORAGE_INDEXES_MAX + 1])
  const relations: Measured[] = chosen.map((r) => ({
    kind: 'table',
    oid: r.text('oid'),
    schema: r.text('schema'),
    table: r.text('name'),
    index: '',
    size: r.text('size_bytes'),
    scans: r.text('scans'),
    enforces: null,
    indexBytes: r.text('index_bytes'),
    sequentialScans: r.text('sequential_scans'),
    live: r.text('live'),
    dead: r.text('dead'),
    vacuums: r.text('vacuums'),
    autovacuums: r.text('autovacuums'),
    autoanalyzes: r.text('autoanalyzes'),
    lastVacuum: r.textOrNull('last_vacuum'),
  }))
  for (const r of indexRows.slice(0, STORAGE_INDEXES_MAX)) {
    const of = byOid.get(r.text('table_oid'))
    if (of === undefined || r.isNull('size_bytes')) continue
    relations.push({
      kind: 'index',
      oid: r.text('oid'),
      schema: of.text('schema'),
      table: of.text('name'),
      index: r.text('name'),
      size: r.text('size_bytes'),
      scans: r.text('scans'),
      enforces: r.bool('enforces'),
      indexBytes: null,
      sequentialScans: null,
      live: null,
      dead: null,
      vacuums: null,
      autovacuums: null,
      autoanalyzes: null,
      lastVacuum: null,
    })
  }
  return {
    databaseBytes: database.text('bytes'),
    statsSince: database.text('stats_since'),
    relations,
    truncated: tableRows.length > STORAGE_TABLES_MAX || indexRows.length > STORAGE_INDEXES_MAX,
  }
}

/** Takes and records one storage sample of a target (the worker, every six hours). */
export async function sampleStorage(
  deps: HistoryDeps,
  target: TargetRecord,
): Promise<Attempt<StorageRead>> {
  const read = await attempt(deps, target, 'storage-sample', readStorageSample)
  await deps.store.transaction('observation.storage.sample', (tx) => record(tx, target, read))
  return read
}

async function record(tx: Tx, target: TargetRecord, read: Attempt<StorageRead>): Promise<void> {
  const v = read.outcome === 'ok' ? read.value : null
  const sampleId = newId('smp', Date.now())
  const inserted = await tx.query(
    'observation.storage.sample_insert',
    `INSERT INTO observation.storage_samples
       (sample_id, target_id, generation, outcome, error_code, duration_ms, database_bytes, relations,
        truncated, stats_since)
     VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8, $9, $10::timestamptz)
     RETURNING ${usText('sampled_at')} AS sampled_at`,
    [
      sampleId,
      target.targetId,
      target.generation,
      read.outcome,
      read.outcome === 'ok' ? null : read.errorCode,
      read.durationMs,
      v?.databaseBytes ?? null,
      v?.relations.length ?? null,
      v?.truncated ?? null,
      v?.statsSince ?? null,
    ],
  )
  const sampledAt = inserted.rows[0]?.text('sampled_at')
  if (sampledAt === undefined) throw new DiagnosticsError('INTERNAL')
  if (v === null || v.relations.length === 0) return
  await tx.query(
    'observation.storage.relations_upsert',
    `INSERT INTO observation.relation_daily AS d
       (target_id, generation, day, kind, schema_name, table_name, index_name, sample_id, sampled_at, stats_since,
        relation_oid, size_bytes, index_bytes, enforces, scans, sequential_scans, live_rows, dead_rows, vacuums, autovacuums,
        autoanalyzes, last_vacuum_at)
     SELECT $1, $2, ($4::timestamptz AT TIME ZONE 'UTC')::date, r.kind, r.schema, r."table", r."index", $3,
            $4::timestamptz, $5::timestamptz, r.oid, r.size, r."indexBytes", r.enforces, r.scans, r."sequentialScans",
            r.live, r.dead, r.vacuums, r.autovacuums, r.autoanalyzes, r."lastVacuum"
       FROM jsonb_to_recordset($6::jsonb) AS r(kind text, oid oid, schema text, "table" text, "index" text, size bigint,
              "indexBytes" bigint, enforces boolean, scans bigint, "sequentialScans" bigint, live bigint,
              dead bigint, vacuums bigint, autovacuums bigint, autoanalyzes bigint, "lastVacuum" timestamptz)
     ON CONFLICT (target_id, generation, day, schema_name, table_name, index_name) DO UPDATE SET
       kind = excluded.kind, sample_id = excluded.sample_id, sampled_at = excluded.sampled_at,
       stats_since = excluded.stats_since, relation_oid = excluded.relation_oid, size_bytes = excluded.size_bytes, index_bytes = excluded.index_bytes,
       enforces = excluded.enforces, scans = excluded.scans, sequential_scans = excluded.sequential_scans,
       live_rows = excluded.live_rows, dead_rows = excluded.dead_rows, vacuums = excluded.vacuums,
       autovacuums = excluded.autovacuums, autoanalyzes = excluded.autoanalyzes,
       last_vacuum_at = excluded.last_vacuum_at
      WHERE d.sampled_at < excluded.sampled_at`,
    [
      target.targetId,
      target.generation,
      sampleId,
      sampledAt,
      v.statsSince,
      JSON.stringify(v.relations),
    ],
  )
}

// ----- reads (serve) -----

export const STORAGE_RANGES = { '30d': 30, '90d': 90, '1y': 365 } as const
export type StorageRange = keyof typeof STORAGE_RANGES
export const STORAGE_LIST_MAX = 50
const TABLE_INDEXES_MAX = 30
/** Days without a scan before an index counts as unused: a report may run once a month. */
export const UNUSED_AFTER_DAYS = 28
/** How far back an unread run is followed, whatever range is shown: as far as the longest one. */
const UNREAD_LOOK_BACK_DAYS = STORAGE_RANGES['1y'] - 1
const DAY_MS = 86_400_000

const num = (r: Row, column: string): number =>
  Math.min(Number(r.text(column)), Number.MAX_SAFE_INTEGER)
const numOrNull = (r: Row, column: string): number | null =>
  r.textOrNull(column) === null ? null : num(r, column)
const timeOrNull = (r: Row, column: string): string | null => {
  const v = r.textOrNull(column)
  return v === null ? null : isoOf(v)
}
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** The UTC days of a range, today last. */
function daysOf(range: StorageRange, nowMs: number): string[] {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS
  const count = STORAGE_RANGES[range]
  return Array.from({ length: count }, (_, i) => day(today - (count - 1 - i) * DAY_MS))
}

/** The sum of a counter's differences between days that follow each other, of one relation and one start. */
const counted = (column: string) =>
  `sum(${column} - ${column}_before) FILTER (
     WHERE had_before AND oid_before = relation_oid AND since_before IS NOT DISTINCT FROM stats_since AND ${column} >= ${column}_before)::text`

const before = (columns: readonly string[]) =>
  `lag(true, 1, false) OVER w AS had_before, lag(stats_since) OVER w AS since_before,
   lag(relation_oid) OVER w AS oid_before, ${columns
     .map((c) => `lag(${c}) OVER w AS ${c}_before`)
     .join(', ')}`

/**
 * `GET /targets/{id}/storage-history`: the size of the database per day, the tables that changed
 * most, and the indexes by how long nobody used them. Nothing is read from the target.
 */
export function storageHistory(
  store: ControlStore,
  target: TargetRecord,
  request: { readonly range?: StorageRange | undefined },
  nowMs: number = Date.now(),
): Promise<StorageHistory> {
  return historyRead(store, 'observation.storage_history', (tx) =>
    readStorageHistory(tx, target, request, nowMs),
  )
}

/** The unused indexes, or null while no index was counted for long enough to tell. */
function unusedOf(
  first: Row | undefined,
  measured: boolean,
): { readonly count: number | null; readonly bytes: number | null } {
  if (!measured) return { count: null, bytes: null }
  // Those of the latest sample come first: without one there is no index that could be unused.
  if (first === undefined || !first.bool('current')) return { count: 0, bytes: 0 }
  return first.bool('any_known')
    ? { count: num(first, 'unused_count'), bytes: num(first, 'unused_bytes') }
    : { count: null, bytes: null }
}

async function readStorageHistory(
  q: Queryable,
  target: TargetRecord,
  request: { readonly range?: StorageRange | undefined },
  nowMs: number,
): Promise<StorageHistory> {
  const range = request.range ?? '30d'
  const days = daysOf(range, nowMs)
  const from = days[0] as string
  const to = days.at(-1) as string
  const params = [target.targetId, target.generation, from, to]
  const sizes = await q.query(
    'observation.storage_history.database',
    `SELECT DISTINCT ON (1) to_char(s.sampled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            s.database_bytes::text AS bytes, s.truncated, s.sample_id
       FROM observation.storage_samples s
      WHERE s.target_id = $1 AND s.generation = $2 AND s.outcome = 'ok'
        AND s.sampled_at >= $3::date::timestamp AT TIME ZONE 'UTC'
        AND s.sampled_at < ($4::date + 1)::timestamp AT TIME ZONE 'UTC'
      ORDER BY 1, s.sampled_at DESC`,
    params,
  )
  // What the newest sample did not measure was dropped or is no longer among the largest.
  const newest = sizes.rows.at(-1)?.text('sample_id') ?? ''
  const tables = await q.query(
    'observation.storage_history.tables',
    `WITH ends AS (
       SELECT schema_name, table_name, min(day) AS first_day, max(day) AS last_day
         FROM observation.relation_daily
        WHERE target_id = $1 AND generation = $2 AND kind = 'table' AND day BETWEEN $3::date AND $4::date
        GROUP BY schema_name, table_name
     ), top AS (
       SELECT e.*, f.size_bytes + f.index_bytes AS first_bytes, l.size_bytes + l.index_bytes AS last_bytes
         FROM ends e
         JOIN observation.relation_daily f ON (f.target_id, f.generation, f.day, f.schema_name, f.table_name, f.index_name)
              = ($1, $2, e.first_day, e.schema_name, e.table_name, '')
         JOIN observation.relation_daily l ON (l.target_id, l.generation, l.day, l.schema_name, l.table_name, l.index_name)
              = ($1, $2, e.last_day, e.schema_name, e.table_name, '')
        ORDER BY abs((l.size_bytes + l.index_bytes) - (f.size_bytes + f.index_bytes)) DESC,
                 l.size_bytes + l.index_bytes DESC, e.schema_name, e.table_name
        LIMIT ${STORAGE_LIST_MAX + 1}
     ), d AS (
       SELECT r.*, t.first_day, t.last_day, t.first_bytes, t.last_bytes,
              ${before(['vacuums', 'autovacuums', 'autoanalyzes', 'sequential_scans', 'scans'])}
         FROM top t JOIN observation.relation_daily r
           ON r.target_id = $1 AND r.generation = $2 AND r.schema_name = t.schema_name
          AND r.table_name = t.table_name AND r.index_name = '' AND r.day BETWEEN $3::date AND $4::date
       WINDOW w AS (PARTITION BY r.schema_name, r.table_name ORDER BY r.day)
     )
     SELECT schema_name, table_name, first_day::text AS first_day, last_day::text AS last_day,
            first_bytes::text AS first_bytes, last_bytes::text AS last_bytes,
            (array_agg(sample_id ORDER BY day DESC))[1] = $5 AS current,
            (array_agg(size_bytes ORDER BY day DESC))[1]::text AS size_bytes,
            (array_agg(index_bytes ORDER BY day DESC))[1]::text AS index_bytes,
            (array_agg(live_rows ORDER BY day DESC))[1]::text AS live_rows,
            (array_agg(dead_rows ORDER BY day DESC))[1]::text AS dead_rows,
            ${usText('(array_agg(last_vacuum_at ORDER BY day DESC))[1]')} AS last_vacuum,
            ${counted('vacuums')} AS vacuums, ${counted('autovacuums')} AS autovacuums,
            ${counted('autoanalyzes')} AS autoanalyzes,
            ${counted('sequential_scans')} AS sequential_scans, ${counted('scans')} AS scans
       FROM d GROUP BY schema_name, table_name, first_day, last_day, first_bytes, last_bytes
      ORDER BY abs(d.last_bytes - d.first_bytes) DESC, d.last_bytes DESC, schema_name, table_name`,
    [...params, newest],
  )
  const indexes = await q.query(
    'observation.storage_history.indexes',
    `WITH last AS (
       SELECT DISTINCT ON (schema_name, table_name, index_name) *
         FROM observation.relation_daily
        WHERE target_id = $1 AND generation = $2 AND kind = 'index' AND day BETWEEN $3::date AND $4::date
        ORDER BY schema_name, table_name, index_name, day DESC
     ), j AS (
       SELECT l.schema_name, l.table_name, l.index_name, l.day AS last_day, l.enforces, l.size_bytes, l.sample_id,
              min(r.day) FILTER (WHERE r.day >= $3::date) AS first_day,
              (array_agg(r.size_bytes ORDER BY r.day) FILTER (WHERE r.day >= $3::date))[1] AS first_bytes,
              array_agg(r.day ORDER BY r.day) AS days,
              -- the last day on which the counter stood elsewhere, counted another index of that
              -- name or began at another time; only what follows it without a break is unread
              max(r.day) FILTER (WHERE r.scans <> l.scans OR r.relation_oid <> l.relation_oid
                                    OR r.stats_since IS DISTINCT FROM l.stats_since) AS differs,
              max(r.day) FILTER (WHERE r.relation_oid <> l.relation_oid
                                    OR r.stats_since IS DISTINCT FROM l.stats_since) AS restarted,
              (array_agg(r.relation_oid = l.relation_oid AND r.stats_since IS NOT DISTINCT FROM l.stats_since
                         ORDER BY r.day DESC))[2] AS comparable
         FROM last l JOIN observation.relation_daily r
           ON r.target_id = $1 AND r.generation = $2 AND r.schema_name = l.schema_name AND r.table_name = l.table_name
          AND r.index_name = l.index_name
          -- the same span whatever range is shown, so that the count of unused ones is the same too
          AND r.day BETWEEN $4::date - ${UNREAD_LOOK_BACK_DAYS} AND l.day
        GROUP BY l.schema_name, l.table_name, l.index_name, l.day, l.enforces, l.size_bytes, l.sample_id
     ), q AS (
       SELECT j.*, (SELECT min(d) FROM unnest(days) AS d WHERE differs IS NULL OR d > differs) AS quiet_since,
              (SELECT min(d) FROM unnest(days) AS d WHERE restarted IS NULL OR d > restarted) AS counted_since
         FROM j
     ), u AS (
       SELECT q.*, sample_id = $5 AS current,
              sample_id = $5 AND last_day - counted_since >= $6::int AS known,
              sample_id = $5 AND NOT enforces AND last_day - quiet_since >= $6::int AS unused
         FROM q
     )
     SELECT schema_name, table_name, index_name, enforces, first_day::text AS first_day, last_day::text AS last_day,
            first_bytes::text AS first_bytes, size_bytes::text AS size_bytes, current,
            CASE WHEN quiet_since < last_day THEN 'unread' WHEN comparable THEN 'read' ELSE 'not_known' END AS use,
            CASE WHEN quiet_since < last_day THEN quiet_since::text END AS unused_since,
            bool_or(known) OVER () AS any_known,
            (count(*) FILTER (WHERE unused) OVER ())::text AS unused_count,
            coalesce(sum(size_bytes) FILTER (WHERE unused) OVER (), 0)::text AS unused_bytes
       FROM u
      -- by the number: the bare name would be the text above
      -- an index that is no longer measured (dropped, most likely) takes no place from those that are
      ORDER BY current DESC, unused DESC, u.size_bytes DESC, schema_name, table_name, index_name
      LIMIT ${STORAGE_LIST_MAX + 1}`,
    [...params, newest, UNUSED_AFTER_DAYS],
  )
  const known = new Map(sizes.rows.map((r) => [r.text('day'), num(r, 'bytes')]))
  const sampling = await samplingOf(q, 'storage_samples', target, nowMs)
  return {
    targetId: brand('tgt', target.targetId),
    range,
    window: { from, to },
    points: days.map((d) => {
      const databaseBytes = known.get(d) ?? null
      return { day: d, state: databaseBytes === null ? 'no_sample' : 'measured', databaseBytes }
    }),
    tables: tables.rows.slice(0, STORAGE_LIST_MAX).map((r) => ({
      schema: r.text('schema_name'),
      table: r.text('table_name'),
      current: r.bool('current'),
      firstDay: r.text('first_day'),
      lastDay: r.text('last_day'),
      firstBytes: num(r, 'first_bytes'),
      lastBytes: num(r, 'last_bytes'),
      sizeBytes: num(r, 'size_bytes'),
      indexBytes: num(r, 'index_bytes'),
      liveRows: num(r, 'live_rows'),
      deadRows: num(r, 'dead_rows'),
      lastVacuumAt: timeOrNull(r, 'last_vacuum'),
      vacuums: numOrNull(r, 'vacuums'),
      autovacuums: numOrNull(r, 'autovacuums'),
      autoanalyzes: numOrNull(r, 'autoanalyzes'),
      sequentialScans: numOrNull(r, 'sequential_scans'),
      indexScans: numOrNull(r, 'scans'),
    })),
    tablesTruncated: tables.rows.length > STORAGE_LIST_MAX,
    indexes: indexes.rows.slice(0, STORAGE_LIST_MAX).map((r) => ({
      schema: r.text('schema_name'),
      table: r.text('table_name'),
      index: r.text('index_name'),
      enforces: r.bool('enforces'),
      current: r.bool('current'),
      firstDay: r.text('first_day'),
      lastDay: r.text('last_day'),
      firstBytes: num(r, 'first_bytes'),
      sizeBytes: num(r, 'size_bytes'),
      use: r.text('use') as StorageHistory['indexes'][number]['use'],
      unusedSince: r.textOrNull('unused_since'),
    })),
    unusedIndexes: {
      afterDays: UNUSED_AFTER_DAYS,
      ...unusedOf(indexes.rows[0], sizes.rows.length > 0),
    },
    indexesTruncated: indexes.rows.length > STORAGE_LIST_MAX,
    // The last measured day says whether tables or indexes are left out of the measurement.
    measuredTruncated: sizes.rows.at(-1)?.bool('truncated') ?? false,
    sampling,
    source: 'sampled',
    observedAt: sampling.lastSampleAt ?? new Date(nowMs).toISOString(),
  }
}

/** `GET /targets/{id}/storage-history/table`: one table and its indexes, day by day. */
export function tableHistory(
  store: ControlStore,
  target: TargetRecord,
  request: {
    readonly schema: string
    readonly table: string
    readonly range?: StorageRange | undefined
  },
  nowMs: number = Date.now(),
): Promise<TableHistory> {
  return historyRead(store, 'observation.table_history', (tx) =>
    readTableHistory(tx, target, request, nowMs),
  )
}

async function readTableHistory(
  q: Queryable,
  target: TargetRecord,
  request: {
    readonly schema: string
    readonly table: string
    readonly range?: StorageRange | undefined
  },
  nowMs: number,
): Promise<TableHistory> {
  const range = request.range ?? '30d'
  const days = daysOf(range, nowMs)
  const from = days[0] as string
  const to = days.at(-1) as string
  const params = [target.targetId, target.generation, from, to, request.schema, request.table]
  const columns = ['vacuums', 'autovacuums', 'autoanalyzes', 'sequential_scans', 'scans'] as const
  // First, because the partition task takes `storage_samples` before `relation_daily` too: the
  // other way round the two could wait for each other.
  const sampling = await samplingOf(q, 'storage_samples', target, nowMs)
  const { rows } = await q.query(
    'observation.table_history.days',
    `WITH d AS (
       SELECT r.*, ${before(columns)}
         FROM observation.relation_daily r
        WHERE r.target_id = $1 AND r.generation = $2 AND r.schema_name = $5 AND r.table_name = $6
          AND r.index_name = '' AND r.day BETWEEN $3::date - 7 AND $4::date
       WINDOW w AS (ORDER BY r.day)
     )
     SELECT day::text AS day, size_bytes::text AS size_bytes, index_bytes::text AS index_bytes,
            live_rows::text AS live_rows, dead_rows::text AS dead_rows, ${usText('last_vacuum_at')} AS last_vacuum,
            ${columns
              .map(
                (
                  c,
                ) => `CASE WHEN had_before AND oid_before = relation_oid AND since_before IS NOT DISTINCT FROM stats_since AND ${c} >= ${c}_before
                  THEN (${c} - ${c}_before)::text END AS ${c}`,
              )
              .join(', ')}
       FROM d WHERE day >= $3::date ORDER BY day`,
    params,
  )
  if (rows.length === 0) throw new DiagnosticsError('NOT_FOUND')
  const indexRows = await q.query(
    'observation.table_history.indexes',
    `WITH top AS (
       SELECT DISTINCT ON (index_name) index_name, enforces, size_bytes
         FROM observation.relation_daily
        WHERE target_id = $1 AND generation = $2 AND schema_name = $5 AND table_name = $6 AND index_name <> ''
          AND day BETWEEN $3::date AND $4::date
        ORDER BY index_name, day DESC
     ), kept AS (
       SELECT *, row_number() OVER (ORDER BY size_bytes DESC, index_name) AS place FROM top
        ORDER BY place LIMIT ${TABLE_INDEXES_MAX + 1}
     )
     SELECT k.place::text AS place, k.index_name, k.enforces, r.day::text AS day, r.size_bytes::text AS size_bytes
       FROM kept k JOIN observation.relation_daily r
         ON r.target_id = $1 AND r.generation = $2 AND r.schema_name = $5 AND r.table_name = $6
        AND r.index_name = k.index_name AND r.day BETWEEN $3::date AND $4::date
      ORDER BY k.place`,
    params,
  )
  const byDay = new Map(rows.map((r) => [r.text('day'), r]))
  const indexes = new Map<
    string,
    { readonly enforces: boolean; readonly sizes: Map<string, number> }
  >()
  for (const r of indexRows.rows) {
    const name = r.text('index_name')
    const entry = indexes.get(name) ?? { enforces: r.bool('enforces'), sizes: new Map() }
    entry.sizes.set(r.text('day'), num(r, 'size_bytes'))
    indexes.set(name, entry)
  }
  return {
    targetId: brand('tgt', target.targetId),
    schema: request.schema,
    table: request.table,
    range,
    window: { from, to },
    points: days.map((d) => {
      const r = byDay.get(d)
      return {
        day: d,
        state: r === undefined ? 'no_sample' : 'measured',
        sizeBytes: r === undefined ? null : num(r, 'size_bytes'),
        indexBytes: r === undefined ? null : num(r, 'index_bytes'),
        liveRows: r === undefined ? null : num(r, 'live_rows'),
        deadRows: r === undefined ? null : num(r, 'dead_rows'),
        vacuums: r === undefined ? null : numOrNull(r, 'vacuums'),
        autovacuums: r === undefined ? null : numOrNull(r, 'autovacuums'),
        autoanalyzes: r === undefined ? null : numOrNull(r, 'autoanalyzes'),
        sequentialScans: r === undefined ? null : numOrNull(r, 'sequential_scans'),
        indexScans: r === undefined ? null : numOrNull(r, 'scans'),
        lastVacuumAt: r === undefined ? null : timeOrNull(r, 'last_vacuum'),
      }
    }),
    indexes: [...indexes].slice(0, TABLE_INDEXES_MAX).map(([index, { enforces, sizes }]) => ({
      index,
      enforces,
      sizes: days.map((d) => sizes.get(d) ?? null),
    })),
    indexesTruncated: indexes.size > TABLE_INDEXES_MAX,
    sampling,
    source: 'sampled',
    observedAt: sampling.lastSampleAt ?? new Date(nowMs).toISOString(),
  }
}
