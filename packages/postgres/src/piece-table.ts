import { lockedRelation, lockName } from './parser/lock-name.ts'
import type { PieceForm, PieceTable, PieceTrigger } from './parser/pieces.ts'
import type { RelationLinks } from './parser/relation-links.ts'
import type { CatalogReader } from './session.ts'
import { sql } from './sql.ts'

const TABLE = sql`SELECT n.nspname::text AS schema, c.relname::text AS name, c.relkind::text AS relkind,
       EXISTS (SELECT FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid) AS inherited,
       EXISTS (SELECT FROM pg_catalog.pg_index x JOIN pg_catalog.pg_attribute a
                 ON a.attrelid = c.oid AND a.attnum = ANY (x.indkey::int2[]) AND a.attgenerated <> ''
               WHERE x.indrelid = c.oid AND x.indisprimary) AS generated_key,
       coalesce((SELECT pg_catalog.json_agg(pg_catalog.json_build_array(a.attname, t.typname) ORDER BY k.at)
          FROM pg_catalog.pg_index x
         CROSS JOIN LATERAL pg_catalog.unnest(x.indkey::int2[]) WITH ORDINALITY k(attnum, at)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
          JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
         WHERE x.indrelid = c.oid AND x.indisprimary AND k.at <= x.indnkeyatts), '[]') AS primary_key,
       c.relrowsecurity AND r.oid IS NOT NULL AND NOT (r.rolsuper OR r.rolbypassrls)
         AND (c.relforcerowsecurity OR NOT pg_catalog.pg_has_role(r.oid, c.relowner, 'USAGE'))
         AS row_security,
       r.oid IS NOT NULL AS role_known,
       r.oid IS NOT NULL AND pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT') AS can_select,
       r.oid IS NOT NULL AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE') AS can_usage,
       r.oid IS NOT NULL AND pg_catalog.has_table_privilege(r.oid, c.oid, 'UPDATE') AS can_update,
       r.oid IS NOT NULL AND pg_catalog.has_table_privilege(r.oid, c.oid, 'DELETE') AS can_delete
  FROM pg_catalog.json_array_elements_text($1::json) WITH ORDINALITY s(schema, at)
  JOIN pg_catalog.pg_namespace n ON n.nspname = s.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = $2
  LEFT JOIN pg_catalog.pg_roles r ON r.rolname = $3
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
 ORDER BY s.at LIMIT 1`

// Columns computed from others change with them, set or not.
const COMPUTED = sql`SELECT n.nspname::text AS schema, c.relname::text AS name,
       pg_catalog.json_agg(a.attname) AS columns
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE a.attgenerated <> '' AND NOT a.attisdropped GROUP BY 1, 2`

// An UPDATE trigger of named columns fires when one of them is set, changed or not.
const FIRED = sql`WITH asked AS (
  SELECT r.schema, r.name, r.command, r.columns
    FROM pg_catalog.json_to_recordset($1::json) AS r(schema text, name text, command text, columns text[]))
SELECT 'trigger' AS kind, n.nspname::text AS schema, c.relname::text AS relation, t.tgname::text AS name,
       pg_catalog.pg_get_triggerdef(t.oid) AS text, (t.tgtype & 1) <> 0 AND t.tgnewtable IS NULL AND t.tgoldtable IS NULL AS per_row,
       CASE WHEN t.tginitdeferred THEN 'deferred' WHEN (t.tgtype & 2) <> 0 THEN 'row' ELSE 'end' END AS phase,
       p.provolatile <> 'v' AS frozen,
       fn.nspname::text AS function_schema, p.proname::text AS function_name
  FROM asked a
  JOIN pg_catalog.pg_namespace n ON n.nspname = a.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = a.name
  JOIN pg_catalog.pg_trigger t ON t.tgrelid = c.oid
  JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
  JOIN pg_catalog.pg_namespace fn ON fn.oid = p.pronamespace
 WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')
   AND (t.tgtype & CASE a.command WHEN 'delete' THEN 8 ELSE 16 END) <> 0
   AND (a.command = 'delete' OR pg_catalog.cardinality(t.tgattr::int2[]) = 0 OR EXISTS (
         SELECT FROM pg_catalog.pg_attribute x
          WHERE x.attrelid = c.oid AND x.attnum = ANY (t.tgattr::int2[]) AND x.attname = ANY (a.columns)))
UNION ALL
SELECT 'rule', n.nspname::text, c.relname::text, w.rulename::text, NULL, false, 'row', false, NULL, NULL
  FROM asked a
  JOIN pg_catalog.pg_namespace n ON n.nspname = a.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = a.name
  JOIN pg_catalog.pg_rewrite w ON w.ev_class = c.oid
 WHERE w.ev_type = CASE a.command WHEN 'delete' THEN '4' ELSE '2' END AND w.ev_enabled IN ('O', 'A')
 ORDER BY 1, 2, 3, 4`

const SET_PATH = sql`SELECT pg_catalog.set_config('search_path', $1, true)`
const PATH = sql`SELECT pg_catalog.current_setting('search_path') AS path`

type Change = PieceTable['changes'][number]

/** The tables `links` puts directly above or below a table. */
function related(name: string, links: Links, side: 'above' | 'below') {
  const names = (links?.partitions ?? []).flatMap((p) =>
    side === 'above'
      ? p.partition === name
        ? [p.parent]
        : []
      : p.parent === name
        ? [p.partition]
        : [],
  )
  return names.flatMap((n) => {
    const at = lockedRelation(n)
    return at?.schema == null ? [] : [{ schema: at.schema, name: at.name }]
  })
}

type Links = RelationLinks | null | undefined

function tablesAbove(at: { schema: string; name: string }, links: Links) {
  const all = related(lockName(at), links, 'above')
  for (const t of all) all.push(...related(lockName(t), links, 'above'))
  return all
}

/**
 * Where foreign keys carry a change on to, and the first one that brings it back. Their `rule`
 * holds what an update does there at 1 and what a delete does at 2 (`a` and `r`: nothing); one
 * without a rule counts as carrying. A partition stands for the tables above it too.
 */
function carriedOn(
  from: Change,
  home: ReadonlySet<string>,
  links: Links,
  computed: ReadonlyMap<string, readonly string[]>,
) {
  const seen = new Set<string>()
  let back: string | null = null
  // Not told apart by what each one is computed from: rather one trigger too many.
  const whole = (c: Change): Change =>
    c.command === 'delete'
      ? c
      : { ...c, columns: [...new Set([...c.columns, ...(computed.get(lockName(c)) ?? [])])] }
  const start = whole(from)
  const all: Change[] = [start]
  const go = (change: Change) => {
    const next = whole(change)
    const id = JSON.stringify([next.schema, next.name, next.command, next.columns, next.defaults])
    if (seen.has(id)) return
    seen.add(id)
    all.push(next)
  }
  for (const change of all) {
    const on = lockName(change)
    if (change !== start) {
      for (const part of related(on, links, 'below')) go({ ...change, ...part })
    }
    for (const k of links?.foreignKeys ?? []) {
      if (k.to !== on) continue
      const action = k.takenOver?.rule[change.command === 'delete' ? 2 : 1] ?? 'c'
      const set = k.referenced.some((c) => change.columns.includes(c))
      if (action === 'a' || action === 'r' || (change.command === 'update' && !set)) continue
      if (home.has(k.from)) back ??= k.name
      const at = lockedRelation(k.from)
      if (at?.schema == null) continue
      const deletes = change.command === 'delete' && action === 'c'
      go({
        schema: at.schema,
        name: at.name,
        command: deletes ? 'delete' : 'update',
        columns: deletes ? [] : k.columns,
        defaults: action === 'd' ? k.columns : [],
      })
    }
  }
  return { all, back }
}

/**
 * The table of `form` under the search path of its bundle, for the execution role `role`; null
 * when no schema of the path has it. Reads the catalog inside an open transaction.
 */
export async function pieceTable(
  tx: CatalogReader,
  form: PieceForm,
  context: {
    readonly searchPath: readonly string[]
    readonly role: string | null
    readonly links: RelationLinks | null | undefined
  },
): Promise<PieceTable | null> {
  const schemas =
    form.table.schema !== null
      ? [form.table.schema]
      : // The schema of the role, as PostgreSQL reads it.
        context.searchPath.map((s) => (s === '$user' ? (context.role ?? s) : s))
  const [row] = await tx.query(TABLE, [JSON.stringify(schemas), form.table.name, context.role])
  if (row === undefined) return null
  const at = { schema: row.text('schema'), name: row.text('name') }
  const keys = context.links?.foreignKeys ?? []
  const above = tablesAbove(at, context.links)
  const home = new Set([at, ...above].map(lockName))
  const computed = new Map(
    (await tx.query(COMPUTED)).map((r) => [
      lockName({ schema: r.text('schema'), name: r.text('name') }),
      r.json('columns') as string[],
    ]),
  )
  const { all, back } = carriedOn(
    { ...at, command: form.verb, columns: form.sets, defaults: form.defaults },
    home,
    context.links,
    computed,
  )
  // With an empty path every name in a definition carries its schema.
  const path = (await tx.query(PATH))[0]?.text('path') ?? ''
  await tx.query(SET_PATH, [''])
  const fired = await tx.query(FIRED, [JSON.stringify(all)])
  await tx.query(SET_PATH, [path])
  const lacks = (['USAGE', 'SELECT', 'UPDATE', 'DELETE'] as const).filter(
    (right) =>
      (right !== 'DELETE' || form.verb === 'delete') && !row.bool(`can_${right.toLowerCase()}`),
  )
  const items = fired.map((r) => ({
    kind: r.text('kind') as 'trigger' | 'rule',
    schema: r.text('schema'),
    relation: r.text('relation'),
    name: r.text('name'),
    text: r.textOrNull('text'),
    function: r.isNull('function_name')
      ? null
      : { schema: r.text('function_schema'), name: r.text('function_name') },
    perRow: r.bool('per_row'),
    // Behind a foreign key everything runs for one row after the other, at the end.
    phase:
      r.text('phase') === 'row' &&
      (r.text('schema') !== at.schema || r.text('relation') !== at.name)
        ? 'end'
        : (r.text('phase') as PieceTrigger['phase']),
    frozen: r.bool('frozen'),
  }))
  return {
    ...at,
    relkind: row.text('relkind'),
    primaryKey: (row.json('primary_key') as [string, string][]).map(([column, type]) => ({
      column,
      type,
    })),
    inherited: row.bool('inherited'),
    generatedKey: row.bool('generated_key'),
    changes: all,
    above,
    rules: items.flatMap((i) =>
      i.kind === 'rule' ? [`${i.name} of ${i.schema}.${i.relation}`] : [],
    ),
    triggers: items.filter((i) => i.kind === 'trigger'),
    rowSecurity: row.bool('row_security'),
    missingRights: row.bool('role_known') ? lacks : null,
    referencesItself: keys.some((k) => home.has(k.from) && home.has(k.to)),
    comesBack: back,
    linksKnown: context.links != null,
  }
}
