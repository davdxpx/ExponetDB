import { joinedColumn, joinUsingAlias, lastField, readsWholeRow } from './column-refs.ts'
import type { SupportedMajor } from './majors.ts'
import { type JsonNode, nodeType, walk } from './parse.ts'

/**
 * Relations of the system catalogs that a data read may use except for some columns, because those
 * hold what somebody passed in rather than what the database is made of: arguments of a trigger
 * (often a token for a web hook), options of foreign servers and tables, connection strings, the
 * text of statements other sessions run,
 * and `attmissingval`, a value of the table's rows that column masking does not reach.
 */
const CATALOG: ReadonlyMap<string, readonly string[]> = new Map([
  ['pg_trigger', ['tgargs']],
  ['pg_foreign_data_wrapper', ['fdwoptions']],
  ['pg_foreign_server', ['srvoptions']],
  ['pg_foreign_table', ['ftoptions']],
  ['pg_attribute', ['attfdwoptions', 'attmissingval']],
  ['pg_stat_activity', ['query']],
  // Of an extension: outside `pg_catalog` it is a view like any other, which a read may not name.
  ['pg_stat_statements', ['query']],
  ['pg_stat_wal_receiver', ['conninfo']],
])
const INFORMATION_SCHEMA: ReadonlyMap<string, readonly string[]> = new Map([
  ['triggers', ['action_statement']],
])

/** Relations that hold nothing else: a data read may not name them at all. */
const RELATIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // Large objects: application data that no column mask can name.
  ['pg_catalog', new Set(['pg_largeobject'])],
  [
    'information_schema',
    new Set([
      'column_options',
      'foreign_data_wrapper_options',
      'foreign_server_options',
      'foreign_table_options',
      '_pg_foreign_data_wrappers',
      '_pg_foreign_servers',
      '_pg_foreign_table_columns',
      '_pg_foreign_tables',
    ]),
  ],
])

/** Functions that return a withheld column as text. */
export const WITHHELD_FUNCTIONS: ReadonlySet<string> = new Set(['pg_get_triggerdef'])

export function isWithheldRelation(schema: string | null, name: string): boolean {
  return RELATIONS.get(schema ?? 'pg_catalog')?.has(name) === true
}

function withheldColumnsOf(range: JsonNode): readonly string[] {
  const name = range['relname']
  if (typeof name !== 'string') return []
  const schema = range['schemaname'] ?? 'pg_catalog'
  return (
    (schema === 'pg_catalog'
      ? CATALOG.get(name)
      : schema === 'information_schema'
        ? INFORMATION_SCHEMA.get(name)
        : undefined) ?? []
  )
}

const aliasOf = (body: JsonNode): JsonNode | undefined =>
  typeof body['alias'] === 'object' && body['alias'] !== null
    ? (body['alias'] as JsonNode)
    : undefined

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

/**
 * Whether an item of a FROM list, or a join in it, reads a relation with withheld columns itself. An
 * item of a kind that is not known here counts as one that does.
 */
function bears(item: unknown): boolean {
  const open: unknown[] = [item]
  while (open.length > 0) {
    const n = nodeType(open.pop())
    if (n?.type === 'JoinExpr') open.push(n.body['larg'], n.body['rarg'])
    else if (n?.type === 'RangeVar' ? withheldColumnsOf(n.body).length > 0 : !ROWS.has(n?.type)) {
      return true
    }
  }
  return false
}

/** What else a FROM list holds: rows that were checked where they are made. */
const ROWS: ReadonlySet<string | undefined> = new Set(['RangeSubselect', 'RangeFunction'])

/**
 * Looks for a withheld column in a statement, by its name and by every form that carries a column
 * without naming it: a whole row, `*`, an alias list and a join. The names count for the whole
 * statement, whichever relation they belong to; the rows only where they are rows of such a relation,
 * since a subquery or a CTE holds nothing that was not checked inside it.
 *
 * `selects` are the bodies of all its `SELECT`s, the arms of set operations among them.
 */
export function withheldCheck(
  major: SupportedMajor,
  root: unknown,
  selects: (body: JsonNode) => readonly JsonNode[],
): (type: string, body: JsonNode) => string | undefined {
  const columns = new Set<string>()
  const joins: JsonNode[] = []
  const rows = new Set<string>()
  const plainStars = new Set<unknown>()
  walk(root, (type, body) => {
    if (type === 'RangeVar') {
      const withheld = withheldColumnsOf(body)
      for (const c of withheld) columns.add(c)
      const name = aliasOf(body)?.['aliasname'] ?? body['relname']
      if (withheld.length > 0 && typeof name === 'string') rows.add(name)
    } else if (type === 'JoinExpr') {
      joins.push(body)
    } else if (type === 'SelectStmt') {
      for (const arm of selects(body)) {
        if (listOf(arm['fromClause']).some(bears)) continue
        for (const target of listOf(arm['targetList'])) {
          plainStars.add(nodeType(nodeType(target)?.body['val'])?.body)
        }
      }
    }
    return true
  })
  if (columns.size === 0) return () => undefined
  const named = [...columns].sort().join(', ')
  // The alias of a join names the row of everything in it.
  for (const join of joins) {
    for (const name of [aliasOf(join)?.['aliasname'], joinUsingAlias(join)]) {
      if (typeof name === 'string') rows.add(name)
    }
  }
  const ranges = { all: rows, derived: new Set<string>() }
  return (type, body) => {
    if (type === 'RangeVar' || type === 'JoinExpr') {
      const renames = listOf(aliasOf(body)?.['colnames']).length > 0
      if (renames && (type === 'JoinExpr' || withheldColumnsOf(body).length > 0)) {
        return 'column alias list'
      }
      return type === 'JoinExpr' ? joinedColumn(body, columns) : undefined
    }
    if (type !== 'ColumnRef') return undefined
    const { name, star } = lastField(body)
    if (name !== undefined && columns.has(name)) return `${name}: not shown to a data read`
    const fields = listOf(body['fields'])
    if (fields.length > 1) {
      const row = nodeType(fields[fields.length - 2])?.body['sval']
      if (typeof row === 'string' && !rows.has(row)) return undefined
    } else if (star && plainStars.has(body)) {
      return undefined
    }
    if (!readsWholeRow(major, body, ranges)) return undefined
    return `${star ? '*' : name}: name the columns, without ${named}`
  }
}
