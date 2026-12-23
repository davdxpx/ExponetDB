import { loadParser } from './parser/parse.ts'
import type { StoredCodeCatalog, StoredItem } from './parser/stored-code.ts'
import type { CatalogReader } from './session.ts'
import { sql } from './sql.ts'

/**
 * The code a database keeps and runs by itself with a later statement: triggers, rules, policies,
 * defaults, generated columns, checks, index and partition expressions, views, domains, casts,
 * operators and the functions behind them
 * ([analysis.md §2](../../../exponetdb-docs/04-migrations/analysis.md)).
 * Only the texts are read here; the parser judges them (parser/stored-code.ts). They are read with
 * an empty search path, so every name outside `pg_catalog` carries its schema.
 */
const PATH = sql`SELECT pg_catalog.current_setting('search_path') AS path`
const SET_PATH = sql`SELECT pg_catalog.set_config('search_path', $1, true)`

const OWN = sql`n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'exponetdb')`

const EXTENSION_OF = sql`(SELECT e.extname::text FROM pg_catalog.pg_depend d
   JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
  WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid
    AND d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype = 'e' LIMIT 1)`

const FUNCTIONS = sql`SELECT n.nspname::text AS schema, p.proname::text AS name, l.lanname::text AS language,
       p.prosrc AS source,
       CASE WHEN p.prokind IN ('f', 'p') AND l.lanname IN ('sql', 'plpgsql')
            THEN pg_catalog.pg_get_functiondef(p.oid) END AS definition,
       EXISTS (SELECT FROM pg_catalog.unnest(p.proargtypes::oid[]) a(type_oid)
                 JOIN pg_catalog.pg_type t ON t.oid = a.type_oid
                LEFT JOIN pg_catalog.pg_type base ON base.oid = t.typbasetype
                WHERE t.typtype IN ('c', 'p') OR base.typtype IN ('c', 'd')) AS takes_row,
       ${EXTENSION_OF} AS extension
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang
 WHERE ${OWN}`

const BUILTINS = sql`SELECT DISTINCT p.proname::text AS name FROM pg_catalog.pg_proc p
 WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace`

const RELATIONS = sql`SELECT n.nspname::text AS schema, c.relname::text AS name,
       CASE WHEN c.relkind = 'v' THEN pg_catalog.pg_get_viewdef(c.oid) END AS query,
       (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(pn.nspname, pc.relname))
          FROM pg_catalog.pg_inherits i
          JOIN pg_catalog.pg_class pc ON pc.oid = i.inhrelid
          JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
         WHERE i.inhparent = c.oid) AS children
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${OWN}`

/** Every policy of a table, whomever it holds back: a view reads the table as another role. */
const ITEMS = sql`WITH item AS (
  SELECT CASE WHEN a.attgenerated = '' THEN 'default' ELSE 'generated' END AS kind, ad.adrelid AS rel,
         a.attname::text AS name, pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS text, NULL::oid AS fn
    FROM pg_catalog.pg_attrdef ad
    JOIN pg_catalog.pg_attribute a ON a.attrelid = ad.adrelid AND a.attnum = ad.adnum
  UNION ALL
  SELECT 'check', k.conrelid, k.conname::text, pg_catalog.pg_get_expr(k.conbin, k.conrelid), NULL
    FROM pg_catalog.pg_constraint k WHERE k.contype = 'c' AND k.conrelid <> 0
  UNION ALL
  SELECT 'index', i.indrelid, ic.relname::text, pg_catalog.pg_get_expr(x.tree, i.indrelid), NULL
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
   CROSS JOIN LATERAL (VALUES (i.indexprs), (i.indpred)) x(tree) WHERE x.tree IS NOT NULL
  UNION ALL
  SELECT 'statistics', s.stxrelid, s.stxname::text, pg_catalog.pg_get_expr(s.stxexprs, s.stxrelid), NULL
    FROM pg_catalog.pg_statistic_ext s WHERE s.stxexprs IS NOT NULL
  UNION ALL
  SELECT 'partition key', p.partrelid, '', pg_catalog.pg_get_expr(p.partexprs, p.partrelid), NULL
    FROM pg_catalog.pg_partitioned_table p WHERE p.partexprs IS NOT NULL
  UNION ALL
  SELECT CASE WHEN c.relrowsecurity THEN 'policy' ELSE 'idle policy' END,
         p.polrelid, p.polname::text, pg_catalog.pg_get_expr(x.tree, p.polrelid), NULL
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
   CROSS JOIN LATERAL (VALUES (p.polqual), (p.polwithcheck)) x(tree)
   WHERE x.tree IS NOT NULL
  UNION ALL
  SELECT 'rule', r.ev_class, r.rulename::text, NULL, NULL
    FROM pg_catalog.pg_rewrite r WHERE r.ev_type = '3'
  UNION ALL
  -- A disabled one counts: enabling it is a change of its own that nobody would connect with this.
  SELECT 'trigger', t.tgrelid, t.tgname::text, pg_catalog.pg_get_triggerdef(t.oid), t.tgfoid
    FROM pg_catalog.pg_trigger t WHERE NOT t.tgisinternal AND (t.tgtype & 4) <> 0)
SELECT i.kind, n.nspname::text AS schema, c.relname::text AS relation, i.name, i.text,
       fn.nspname::text AS function_schema, p.proname::text AS function_name
  FROM item i
  JOIN pg_catalog.pg_class c ON c.oid = i.rel
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_proc p ON p.oid = i.fn
  LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = p.pronamespace
 WHERE ${OWN}`

/**
 * What can run wherever a value is made, compared or converted: the checks and the default of a
 * domain, the function of a cast, an operator or a range. An extension with one that changes rows
 * is a superuser's choice; of PostgreSQL's own functions the immutable ones only compute.
 */
const VALUES = sql`WITH called AS (
  SELECT 'cast' AS kind, pg_catalog.format_type(k.castsource, NULL) || ' to '
           || pg_catalog.format_type(k.casttarget, NULL) AS name, k.castfunc::oid AS fn
    FROM pg_catalog.pg_cast k WHERE k.oid >= 16384 AND k.castfunc <> 0
  UNION ALL
  SELECT 'operator', o.oprname::text, o.oprcode::oid
    FROM pg_catalog.pg_operator o WHERE o.oid >= 16384 AND o.oprcode <> 0
  UNION ALL
  SELECT 'range type', pg_catalog.format_type(r.rngtypid, NULL), x.fn::oid
    FROM pg_catalog.pg_range r CROSS JOIN LATERAL (VALUES (r.rngsubdiff), (r.rngcanonical)) x(fn)
   WHERE r.rngtypid >= 16384 AND x.fn <> 0)
SELECT c.kind, c.name, NULL::text AS text, n.nspname::text AS function_schema, p.proname::text AS function_name
  FROM called c
  JOIN pg_catalog.pg_proc p ON p.oid = c.fn
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
 WHERE NOT (n.nspname = 'pg_catalog' AND p.provolatile = 'i') AND ${EXTENSION_OF} IS NULL
UNION ALL
SELECT 'domain', pg_catalog.format_type(t.oid, NULL), x.text, NULL, NULL
  FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
 CROSS JOIN LATERAL (
    SELECT pg_catalog.pg_get_expr(k.conbin, 0) AS text FROM pg_catalog.pg_constraint k
     WHERE k.contypid = t.oid AND k.contype = 'c'
    UNION ALL SELECT pg_catalog.pg_get_expr(t.typdefaultbin, 0) WHERE t.typdefaultbin IS NOT NULL) x
 WHERE t.typtype = 'd' AND ${OWN}`

const pairs = (value: unknown): { schema: string; name: string }[] =>
  Array.isArray(value)
    ? value.flatMap((v) =>
        Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string'
          ? [{ schema: v[0], name: v[1] }]
          : [],
      )
    : []

/** Reads it inside an open transaction. */
export async function readStoredCode(tx: CatalogReader): Promise<StoredCodeCatalog> {
  // PL/pgSQL is judged with the parser of 18, whatever the target's major.
  await loadParser(18)
  const path = (await tx.query(PATH))[0]?.text('path') ?? ''
  await tx.query(SET_PATH, [''])
  const functions = await tx.query(FUNCTIONS)
  const builtins = await tx.query(BUILTINS)
  const relations = await tx.query(RELATIONS)
  const items = await tx.query(ITEMS)
  const values = await tx.query(VALUES)
  await tx.query(SET_PATH, [path])
  const functionOf = (r: (typeof values)[number]) => ({
    schema: r.text('function_schema'),
    name: r.text('function_name'),
  })
  return {
    builtins: new Set(builtins.map((r) => r.text('name'))),
    functions: functions.map((r) => ({
      schema: r.text('schema'),
      name: r.text('name'),
      language: r.text('language'),
      source: r.text('source'),
      definition: r.textOrNull('definition'),
      takesRow: r.bool('takes_row'),
      extension: r.textOrNull('extension'),
    })),
    relations: relations.map((r) => ({
      schema: r.text('schema'),
      name: r.text('name'),
      query: r.textOrNull('query'),
      children: r.isNull('children') ? [] : pairs(r.json('children')),
    })),
    items: items.map((r) => ({
      kind: r.text('kind') as StoredItem['kind'],
      schema: r.text('schema'),
      relation: r.text('relation'),
      name: r.text('name'),
      text: r.textOrNull('text'),
      function: r.isNull('function_name') ? null : functionOf(r),
    })),
    values: values.map((r) => ({
      kind: r.text('kind'),
      name: r.text('name'),
      text: r.textOrNull('text'),
      function: r.isNull('function_name') ? null : functionOf(r),
    })),
  }
}
