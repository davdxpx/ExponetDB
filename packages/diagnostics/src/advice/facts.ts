import { ALWAYS_EXCLUDED_SCHEMAS, sql, type TargetSession } from '@exponetdb/postgres'
import { arrayParam } from '../live.ts'
import type { ColumnFact, IndexFact, TableFacts } from './rules.ts'
import type { BlockTable } from './shape.ts'

/**
 * The facts of the tables a statement names, read live on an observer
 * session: catalog and statistics views only, never a row. Bounded: at most
 * `MAX_TABLES` tables, 400 columns and 200 indexes of each, and sizes come
 * from the catalog's page counts, so nothing is measured on disk.
 */
export const MAX_TABLES = 12

export type Resolution =
  | { readonly facts: TableFacts }
  | { readonly unresolved: 'missing' | 'several' | 'not_a_table' | 'inherited' | 'system' }

/**
 * The relations of a name. A statement text does not carry the search path
 * it ran with, so an unqualified name counts only when one schema has it. Two
 * rows of each name are enough to see that.
 */
const RELATIONS = sql`SELECT r.key, c.oid::text AS oid, n.nspname::text AS schema, c.relname::text AS name,
       c.relkind::text AS relkind, c.relrowsecurity AS row_security, c.relnamespace::text AS namespace,
       (c.relkind = 'r' AND EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhparent = c.oid)) AS inherited
  FROM pg_catalog.json_to_recordset($1::json) AS r(key text, schema text, name text)
  CROSS JOIN LATERAL (
    SELECT k.oid, k.relname, k.relkind, k.relrowsecurity, k.relnamespace
      FROM pg_catalog.pg_class k
      JOIN pg_catalog.pg_namespace s ON s.oid = k.relnamespace AND (r.schema IS NULL OR s.nspname = r.schema)
     WHERE k.relname = r.name AND k.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND (r.schema IS NOT NULL OR NOT (s.nspname = ANY($2::text[])))
       AND s.nspname NOT LIKE 'pg\\_temp\\_%' AND s.nspname NOT LIKE 'pg\\_toast%'
     LIMIT 2) c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`

/** Row and page counts; a partitioned table has those of its partitions. */
const TABLES = sql`SELECT c.oid::text AS oid,
       coalesce(sum(greatest(l.reltuples, 0)), 0)::text AS rows, coalesce(sum(l.relpages), 0)::text AS pages,
       coalesce(sum(st.n_live_tup), 0)::text AS live, coalesce(sum(st.n_dead_tup), 0)::text AS dead,
       coalesce(sum(st.n_mod_since_analyze), 0)::text AS changed,
       coalesce(bool_and(coalesce(st.last_analyze, st.last_autoanalyze) IS NOT NULL OR l.reltuples >= 0), true) AS analyzed,
       coalesce(sum(st.n_tup_ins + st.n_tup_upd + st.n_tup_del), 0)::text AS writes,
       (SELECT extract(epoch FROM now() - d.stats_reset)::bigint::text FROM pg_catalog.pg_stat_database d
         WHERE d.datname = pg_catalog.current_database()) AS stats_seconds,
       pg_catalog.to_jsonb(c.reloptions) AS options,
       pg_catalog.current_setting('autovacuum') = 'on' AS autovacuum,
       pg_catalog.current_setting('autovacuum_vacuum_scale_factor') AS vacuum_scale,
       pg_catalog.current_setting('autovacuum_analyze_scale_factor') AS analyze_scale
  FROM pg_catalog.pg_class c
  JOIN LATERAL (
    SELECT c.reltuples, c.relpages, c.oid WHERE c.relkind = 'r'
    UNION ALL
    SELECT p.reltuples, p.relpages, p.oid
      FROM pg_catalog.pg_partition_tree(c.oid) t JOIN pg_catalog.pg_class p ON p.oid = t.relid
     WHERE c.relkind = 'p' AND t.isleaf) l ON true
  LEFT JOIN pg_catalog.pg_stat_all_tables st ON st.relid = l.oid
 WHERE c.oid = ANY($1::oid[])
 GROUP BY c.oid, c.reloptions`

const COLUMNS = sql`SELECT a.attrelid::text AS oid, a.attname::text AS name,
       pg_catalog.format_type(b.oid, NULL)::text AS type, b.typlen::int AS width, a.attnotnull AS not_null,
       (b.typlen = -1 AND b.typcategory IN ('S', 'U') AND a.atttypmod = -1 AND t.typtypmod = -1) AS unbounded,
       a.attgenerated::text <> 'v' AND (b.typtype = 'e' OR (b.typname NOT IN ('json', 'jsonb') AND b.typcategory <> 'A' AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_am m ON m.oid = o.opcmethod
           WHERE m.amname = 'btree' AND o.opcdefault AND (o.opcintype = b.oid OR EXISTS (
             SELECT 1 FROM pg_catalog.pg_cast k
              WHERE k.castsource = b.oid AND k.casttarget = o.opcintype AND k.castmethod = 'b'))))) AS sortable
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  JOIN pg_catalog.pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END
 WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped AND a.attnum <= 400
 ORDER BY a.attrelid, a.attnum`

const INDEXES = sql`SELECT x.* FROM (
  SELECT i.indrelid::text AS oid, c.relname::text AS name, m.amname::text AS method,
       (i.indisvalid AND i.indisready) AS valid, i.indisunique AS is_unique, i.indpred IS NOT NULL AS partial,
       (SELECT pg_catalog.jsonb_agg(a.attname::text ORDER BY k.ord)
          FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
          LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum <> 0
         WHERE k.ord <= i.indnkeyatts) AS keys,
       (SELECT pg_catalog.jsonb_agg(k.opt::int ORDER BY k.ord)
          FROM pg_catalog.unnest(i.indoption::int2[]) WITH ORDINALITY k(opt, ord)) AS options,
       (SELECT pg_catalog.jsonb_agg(o.opcdefault AND (co.coll = 0 OR a.attcollation IS NULL OR co.coll = a.attcollation) ORDER BY k.ord)
          FROM pg_catalog.unnest(i.indclass::oid[]) WITH ORDINALITY k(opclass, ord)
          JOIN pg_catalog.pg_opclass o ON o.oid = k.opclass
          JOIN pg_catalog.unnest(i.indcollation::oid[]) WITH ORDINALITY co(coll, ord) ON co.ord = k.ord
          JOIN pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY kk(attnum, ord) ON kk.ord = k.ord
          LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = kk.attnum AND kk.attnum <> 0) AS ordered,
       (SELECT pg_catalog.jsonb_agg(pg_catalog.left(pg_catalog.pg_get_indexdef(i.indexrelid, k.ord::int, true), 512) ORDER BY k.ord)
          FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
         WHERE k.ord <= i.indnkeyatts AND k.attnum = 0) AS expressions,
       pg_catalog.row_number() OVER (PARTITION BY i.indrelid ORDER BY i.indexrelid) AS nr
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am m ON m.oid = c.relam
   WHERE i.indrelid = ANY($1::oid[])) x
 WHERE x.nr <= 200
 ORDER BY x.oid, x.nr`

/** The names a new index must not take (`indexName` ends every name in `_idx` or `_idx<n>`). */
const TAKEN = sql`SELECT c.relnamespace::text AS namespace, c.relname::text AS name
  FROM pg_catalog.pg_class c
 WHERE c.relnamespace = ANY($1::oid[]) AND c.relname ~ '_idx[0-9]*$' LIMIT 20000`

/** How a storage option may be spelled when it is off. */
const OFF: ReadonlySet<string> = new Set(['false', 'off', 'no', '0'])

const n = (text: string | null): number => {
  const v = Number(text ?? '0')
  return Number.isFinite(v) && v > 0 ? v : 0
}
const strings = (values: readonly unknown[]): (string | null)[] =>
  values.map((v) => (typeof v === 'string' ? v : null))

/** Reads the facts of each named table, in the order given. */
export async function readTables(
  session: TargetSession,
  wanted: readonly Pick<BlockTable, 'schema' | 'name'>[],
): Promise<Resolution[]> {
  if (wanted.length === 0) return []
  const relations = await session.query(RELATIONS, [
    JSON.stringify(wanted.map((t, i) => ({ key: String(i), schema: t.schema, name: t.name }))),
    arrayParam(ALWAYS_EXCLUDED_SCHEMAS),
  ])
  const found = wanted.map((t, i) => {
    if (t.schema !== null && ALWAYS_EXCLUDED_SCHEMAS.includes(t.schema)) return 'system' as const
    const matches = relations.filter((r) => r.text('key') === String(i))
    const only = matches[0]
    if (only === undefined) {
      return t.schema === null && t.name.startsWith('pg_')
        ? ('system' as const)
        : ('missing' as const)
    }
    if (matches.length > 1) return 'several' as const
    if (only.bool('inherited')) return 'inherited' as const
    return ['r', 'p'].includes(only.text('relkind')) ? only : ('not_a_table' as const)
  })
  const oids = [...new Set(found.flatMap((f) => (typeof f === 'string' ? [] : [f.text('oid')])))]
  if (oids.length === 0) return found.map((f) => ({ unresolved: f as 'missing' }))
  const namespaces = [
    ...new Set(found.flatMap((f) => (typeof f === 'string' ? [] : [f.text('namespace')]))),
  ]
  const tables = await session.query(TABLES, [arrayParam(oids)])
  const columns = await session.query(COLUMNS, [arrayParam(oids)])
  const indexes = await session.query(INDEXES, [arrayParam(oids)])
  const taken = await session.query(TAKEN, [arrayParam(namespaces)])
  return found.map((f): Resolution => {
    if (typeof f === 'string') return { unresolved: f }
    const oid = f.text('oid')
    const row = tables.find((r) => r.text('oid') === oid)
    if (row === undefined) return { unresolved: 'missing' }
    const seconds = n(row.textOrNull('stats_seconds'))
    const options = new Map(
      (row.isNull('options') ? [] : strings(row.jsonArray('options'))).map(
        (o): [string, string] => {
          const at = (o ?? '').indexOf('=')
          return [(o ?? '').slice(0, at), (o ?? '').slice(at + 1)]
        },
      ),
    )
    const scale = (name: string, server: string) => ({
      value: n(options.get(name) ?? server),
      ofTable: options.has(name),
    })
    return {
      facts: {
        schema: f.text('schema'),
        name: f.text('name'),
        kind: f.text('relkind') === 'p' ? 'partitioned' : 'table',
        rows: n(row.text('rows')),
        pages: n(row.text('pages')),
        liveRows: n(row.text('live')),
        deadRows: n(row.text('dead')),
        changedSinceAnalyze: n(row.text('changed')),
        analyzed: row.bool('analyzed'),
        writesPerDay: seconds < 86_400 ? null : (n(row.text('writes')) * 86_400) / seconds,
        rowSecurity: f.bool('row_security'),
        autovacuum: {
          on: row.bool('autovacuum') && !OFF.has(options.get('autovacuum_enabled') ?? 'true'),
          vacuumScale: scale('autovacuum_vacuum_scale_factor', row.text('vacuum_scale')),
          analyzeScale: scale('autovacuum_analyze_scale_factor', row.text('analyze_scale')),
        },
        columns: new Map(
          columns
            .filter((c) => c.text('oid') === oid)
            .map((c): [string, ColumnFact] => [
              c.text('name'),
              {
                name: c.text('name'),
                type: c.text('type'),
                width: c.int('width') > 0 ? c.int('width') : null,
                notNull: c.bool('not_null'),
                unbounded: c.bool('unbounded'),
                sortable: c.bool('sortable'),
              },
            ]),
        ),
        indexes: indexes
          .filter((i) => i.text('oid') === oid)
          .map(
            (i): IndexFact => ({
              name: i.text('name'),
              method: i.text('method'),
              valid: i.bool('valid'),
              unique: i.bool('is_unique'),
              partial: i.bool('partial'),
              keys: strings(i.jsonArray('keys')),
              order: i.jsonArray('options').map((o) => ({
                descending: (Number(o) & 1) !== 0,
                nullsFirst: (Number(o) & 2) !== 0,
              })),
              plainOrder: i.jsonArray('ordered').map((o) => o === true),
              expressions: i.isNull('expressions')
                ? []
                : strings(i.jsonArray('expressions')).map((e) => e ?? ''),
            }),
          ),
        taken: new Set(
          taken
            .filter((t) => t.text('namespace') === f.text('namespace'))
            .map((t) => t.text('name')),
        ),
      },
    }
  })
}
