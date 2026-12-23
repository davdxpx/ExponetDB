import { type JsonNode, nodeType, type ParsedStatement, walk } from '@exponetdb/postgres/parser'

/**
 * What a statement asks of each table it reads, from PostgreSQL's own parse
 * tree ([performance.md §2.2](../../../../exponetdb-docs/10-observability/performance.md)):
 * which columns it compares with a constant, which it joins on, and what it
 * sorts by. Every query block (a subquery, a `WITH` query, the arm of a
 * `UNION`) is read on its own.
 *
 * Only what must hold for every row counts: conditions joined with `AND`.
 * An `OR`, a function around a column or an operator a btree index cannot
 * answer is recorded as such and never treated as a plain condition. Names
 * are untrusted text; nothing here is executed.
 */
export type ConditionKind = 'equal' | 'in' | 'range' | 'join'

export interface ColumnUse {
  /** The table (index into `tables`), or `null` when the text does not say whose column it is. */
  readonly table: number | null
  readonly column: string
}
export interface Condition extends ColumnUse {
  readonly kind: ConditionKind
  /** The types the value is cast to (`int8`), and `collate` for a collation of its own. */
  readonly casts: readonly string[]
}
export interface SortColumn extends ColumnUse {
  readonly descending: boolean
  readonly nulls: 'default' | 'first' | 'last'
}
export interface FunctionUse extends ColumnUse {
  /** The function (with its schema, when the text names one) or `::type` around the column. */
  readonly fn: string
  readonly kind: ConditionKind
  readonly casts: readonly string[]
}
export interface BlockTable {
  readonly schema: string | null
  readonly name: string
  readonly alias: string
}
export interface QueryBlock {
  readonly tables: readonly BlockTable[]
  /** Something else is read too (a subquery, a function): an unqualified column may be its. */
  readonly otherSources: boolean
  readonly conditions: readonly Condition[]
  readonly functions: readonly FunctionUse[]
  /** Columns compared with `LIKE` or `ILIKE`. */
  readonly patterns: readonly ColumnUse[]
  /** The sort, when every key is a plain column; otherwise empty with `sortUnreadable`. */
  readonly sort: readonly SortColumn[]
  readonly sortUnreadable: boolean
  readonly limit: boolean
  readonly offset: boolean
  /** Grouping, `DISTINCT`, an aggregate or a window: the sort is not over the table's own rows. */
  readonly grouped: boolean
  /** A condition holds only on one side of an `OR`. */
  readonly or: boolean
  /** The block has a `WHERE` or `JOIN` condition of any form. */
  readonly filtered: boolean
  /** A condition that must hold was not understood, so more than the others decides. */
  readonly unread: boolean
  /** The rows of the statement are the rows of this block (no subquery, `WITH` query or set operation). */
  readonly main: boolean
}
export interface StatementShape {
  readonly kind: 'select' | 'insert' | 'update' | 'delete' | 'other'
  readonly blocks: readonly QueryBlock[]
}

/** Query blocks read at most; a statement with more is generated text nobody tunes by one index. */
export const MAX_BLOCKS = 16

const obj = (v: unknown): JsonNode | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as JsonNode) : undefined
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const words = (v: unknown): string[] =>
  list(v).flatMap((x) => {
    const s = text(nodeType(x)?.body['sval'])
    return s === undefined ? [] : [s]
  })

interface Scope {
  readonly tables: BlockTable[]
  readonly ctes: ReadonlySet<string>
  otherSources: boolean
}

/** A column reference (`c`, `t.c`), or undefined for anything else. */
function columnOf(value: unknown, scope: Scope): ColumnUse | undefined {
  const n = nodeType(value)
  if (n?.type !== 'ColumnRef') return undefined
  const fields = list(n.body['fields'])
  const names = words(fields)
  // `t.*` has a star; `schema.table.column` names the table by its own name.
  if (names.length !== fields.length || names.length === 0 || names.length > 3) return undefined
  const column = names.at(-1) as string
  if (names.length === 1) {
    const only = scope.tables.length === 1 && !scope.otherSources ? 0 : null
    return { table: only, column }
  }
  const at = scope.tables.findIndex((t) =>
    names.length === 2
      ? t.alias === names[0]
      : t.alias === t.name && t.name === names[1] && t.schema === names[0],
  )
  return at === -1 ? undefined : { table: at, column }
}

/** Whether a value is the same for every row: it names no column and runs no subquery. */
function constant(value: unknown): boolean {
  let plain = true
  walk(value, (type) => {
    if (type === 'ColumnRef' || type === 'SubLink') plain = false
  })
  return plain
}

/** Functions whose value stays the same while a statement runs; any other may be called for each row. */
const STEADY: ReadonlySet<string> = new Set([
  'now',
  'transaction_timestamp',
  'statement_timestamp',
  'date_trunc',
  'date_bin',
  'make_interval',
  'make_date',
  'to_timestamp',
  'to_date',
  'current_setting',
  'lower',
  'upper',
  'btrim',
])

/** How a value reaches the comparison: its casts, and whether a function may give each row another one. */
function valueUse(value: unknown): { casts: string[]; steady: boolean } {
  const casts: string[] = []
  let steady = true
  walk(value, (type, body) => {
    if (type === 'FuncCall') {
      const path = words(body['funcname'])
      if ((path.length === 2 && path[0] !== 'pg_catalog') || !STEADY.has(path.at(-1) ?? '')) {
        steady = false
      }
      // What it is given does not decide the type it returns.
      return false
    }
    if (type === 'CollateClause') casts.push('collate')
    if (type === 'TypeCast') {
      const name = words(obj(body['typeName'])?.['names']).at(-1)
      if (name !== undefined && name !== 'interval') casts.push(name)
      // `$1::text::int8`: the outer cast gives the type.
      return false
    }
    return true
  })
  return { casts, steady }
}

const AGGREGATES: ReadonlySet<string> = new Set([
  'count',
  'sum',
  'min',
  'max',
  'avg',
  'array_agg',
  'string_agg',
  'json_agg',
  'jsonb_agg',
  'json_object_agg',
  'jsonb_object_agg',
  'bool_and',
  'bool_or',
  'every',
  'any_value',
  'xmlagg',
  'range_agg',
  'range_intersect_agg',
])
const AGGREGATE_FAMILIES = /^(stddev|var|bit|corr|covar|regr)_|^(stddev|variance|corr)$/
const AGGREGATE_FORMS = ['agg_within_group', 'agg_order', 'agg_filter', 'agg_star', 'agg_distinct']

function aggregated(targets: unknown): boolean {
  let found = false
  walk(targets, (type, body) => {
    // An aggregate of a subquery adds up the subquery's rows, not these.
    if (type === 'SubLink') return false
    if (type !== 'FuncCall') return true
    const name = words(body['funcname']).at(-1) ?? ''
    if (
      body['over'] !== undefined ||
      AGGREGATES.has(name) ||
      AGGREGATE_FAMILIES.test(name) ||
      AGGREGATE_FORMS.some((form) => body[form] !== undefined && body[form] !== false)
    ) {
      found = true
    }
    return true
  })
  return found
}

const RANGE_OPERATORS: ReadonlySet<string> = new Set(['<', '<=', '>', '>='])

/** The name PostgreSQL gives an output column without `AS`, as far as a table's column can have it. */
function ownName(value: unknown): string | undefined {
  const n = nodeType(value)
  switch (n?.type) {
    case 'ColumnRef':
      return words(n.body['fields']).at(-1)
    case 'FuncCall':
      return words(n.body['funcname']).at(-1)
    case 'TypeCast':
      return ownName(n.body['arg']) ?? words(obj(n.body['typeName'])?.['names']).at(-1)
    case 'CollateClause':
      return ownName(n.body['arg'])
    case 'A_Indirection':
      return words(n.body['indirection']).at(-1) ?? ownName(n.body['arg'])
    case 'CaseExpr':
      return ownName(n.body['defresult']) ?? 'case'
    case 'CoalesceExpr':
      return 'coalesce'
    case 'SubLink': {
      const targets = list(nodeType(n.body['subselect'])?.body['targetList'])
      const first = nodeType(targets[0])?.body
      return text(first?.['name']) ?? ownName(first?.['val'])
    }
    default:
      return undefined
  }
}

/** Whether a side of an outer join keeps its rows whatever the `ON` condition says. */
const KEEPS: Readonly<Record<string, readonly [left: boolean, right: boolean]>> = {
  JOIN_LEFT: [true, false],
  JOIN_RIGHT: [false, true],
  JOIN_FULL: [true, true],
}

class BlockReader {
  readonly scope: Scope
  conditions: Condition[] = []
  /** The tables each side of a join reads, as positions in `scope.tables`. */
  readonly #sides = new Map<JsonNode, readonly [start: number, middle: number, end: number]>()
  functions: FunctionUse[] = []
  patterns: ColumnUse[] = []
  or = false
  filtered = false
  unread = false

  constructor(ctes: ReadonlySet<string>) {
    this.scope = { tables: [], ctes, otherSources: false }
  }

  /** Tables first: a column is only understood once every table of the block is known. */
  from(value: unknown): void {
    const n = nodeType(value)
    if (n === undefined) return
    if (n.type === 'RangeVar') {
      this.relation(n.body)
    } else if (n.type === 'JoinExpr') {
      const start = this.scope.tables.length
      this.from(n.body['larg'])
      const middle = this.scope.tables.length
      this.from(n.body['rarg'])
      this.#sides.set(n.body, [start, middle, this.scope.tables.length])
    } else {
      this.scope.otherSources = true
    }
  }

  relation(body: JsonNode): void {
    const name = text(body['relname'])
    if (name === undefined) return
    const schema = text(body['schemaname']) ?? null
    if (schema === null && this.scope.ctes.has(name)) {
      this.scope.otherSources = true
      return
    }
    this.scope.tables.push({ schema, name, alias: text(obj(body['alias'])?.['aliasname']) ?? name })
  }

  joins(value: unknown): void {
    const n = nodeType(value)
    if (n?.type !== 'JoinExpr') return
    this.joins(n.body['larg'])
    this.joins(n.body['rarg'])
    const before = [this.conditions, this.functions, this.patterns] as const
    this.conditions = []
    this.functions = []
    this.patterns = []
    this.on(n.body)
    const [keepsLeft, keepsRight] = KEEPS[String(n.body['jointype'])] ?? [false, false]
    const [start, middle, end] = this.#sides.get(n.body) ?? [0, 0, 0]
    // The condition of an outer join takes no row away from a side it keeps, so
    // it narrows nothing there; a column nobody can place may be that side's.
    const narrows = (use: ColumnUse) => {
      if (!keepsLeft && !keepsRight) return true
      if (use.table === null) return false
      if (use.table >= start && use.table < middle) return !keepsLeft
      return use.table >= middle && use.table < end && !keepsRight
    }
    this.conditions = [...before[0], ...this.conditions.filter(narrows)]
    this.functions = [...before[1], ...this.functions.filter(narrows)]
    this.patterns = [...before[2], ...this.patterns.filter(narrows)]
  }

  /** The conditions of one join, whatever its kind. */
  on(body: JsonNode): void {
    const n = { body }
    if (n.body['quals'] !== undefined) this.where(n.body['quals'])
    // `USING (c)` joins on a column both sides have.
    for (const column of words(n.body['usingClause'])) {
      this.filtered = true
      const sides = [n.body['larg'], n.body['rarg']].map((side) => {
        const r = nodeType(side)
        if (r?.type !== 'RangeVar') return -1
        const alias = text(obj(r.body['alias'])?.['aliasname']) ?? text(r.body['relname'])
        return this.scope.tables.findIndex((t) => t.alias === alias)
      })
      for (const table of sides) {
        if (table !== -1) this.conditions.push({ table, column, kind: 'join', casts: [] })
      }
    }
  }

  where(value: unknown): void {
    const n = nodeType(value)
    if (n === undefined) return
    this.filtered = true
    if (n.type === 'BoolExpr') {
      const op = n.body['boolop']
      if (op === 'AND_EXPR') {
        for (const arg of list(n.body['args'])) this.where(arg)
        return
      }
      if (op === 'OR_EXPR') this.or = true
      this.unread = true
      return
    }
    const known = () => this.conditions.length + this.functions.length + this.patterns.length
    const before = known()
    if (n.type === 'A_Expr') this.expression(n.body)
    if (known() === before) this.unread = true
  }

  expression(e: JsonNode): void {
    const op = words(e['name']).at(-1) ?? ''
    const { lexpr, rexpr } = e
    switch (e['kind']) {
      case 'AEXPR_OP':
        if (op === '=') this.equality(lexpr, rexpr)
        else if (RANGE_OPERATORS.has(op)) {
          if (constant(rexpr)) this.compare(lexpr, 'range', rexpr)
          else if (constant(lexpr)) this.compare(rexpr, 'range', lexpr)
        }
        return
      case 'AEXPR_IN':
        if (op === '=' && constant(rexpr)) this.compare(lexpr, 'in', rexpr)
        return
      case 'AEXPR_OP_ANY':
        if (op === '=' && constant(rexpr)) this.compare(lexpr, 'in', rexpr)
        return
      case 'AEXPR_BETWEEN':
        if (constant(rexpr)) this.compare(lexpr, 'range', rexpr)
        return
      case 'AEXPR_LIKE':
      case 'AEXPR_ILIKE': {
        if (op.startsWith('!')) return
        const column = columnOf(lexpr, this.scope)
        if (column !== undefined && constant(rexpr)) this.patterns.push(column)
        return
      }
    }
  }

  equality(left: unknown, right: unknown): void {
    const a = columnOf(left, this.scope)
    const b = columnOf(right, this.scope)
    // A column of an enclosing query (`n.account_id = a.id` in a subquery) is one value per run.
    if (constant(right) || (a !== undefined && b === undefined && this.outer(right))) {
      this.compare(left, 'equal', right)
    } else if (constant(left) || (b !== undefined && a === undefined && this.outer(left))) {
      this.compare(right, 'equal', left)
    } else if (a !== undefined && b !== undefined && a.table !== b.table) {
      this.conditions.push({ ...a, kind: 'join', casts: [] }, { ...b, kind: 'join', casts: [] })
    }
  }

  /** A qualified column of a table this block does not read. */
  outer(value: unknown): boolean {
    const n = nodeType(value)
    const names = n?.type === 'ColumnRef' ? words(n.body['fields']) : []
    return (
      names.length === 2 && !this.scope.otherSources && columnOf(value, this.scope) === undefined
    )
  }

  compare(side: unknown, kind: ConditionKind, value: unknown): void {
    const { casts, steady } = valueUse(value)
    if (!steady) this.unread = true
    const column = columnOf(side, this.scope)
    if (column !== undefined) {
      this.conditions.push({ ...column, kind, casts })
      return
    }
    const n = nodeType(side)
    if (n?.type === 'FuncCall') {
      const args = list(n.body['args'])
      const inner = args
        .map((a) => columnOf(a, this.scope))
        .find((c): c is ColumnUse => c !== undefined)
      const path = words(n.body['funcname'])
      const fn = path.length === 2 && path[0] !== 'pg_catalog' ? path.join('.') : path.at(-1)
      if (inner !== undefined && fn !== undefined) {
        // Only a call with the column alone (`lower(email)`) is named without its arguments.
        this.functions.push({ ...inner, fn: args.length === 1 ? fn : `${fn}(…)`, kind, casts })
      }
    } else if (n?.type === 'TypeCast') {
      const inner = columnOf(n.body['arg'], this.scope)
      const typeName = obj(n.body['typeName'])
      const type = words(typeName?.['names']).at(-1)
      if (inner !== undefined && type !== undefined) {
        // `::varchar(10)` cuts the value, `::varchar` does not.
        const cut = list(typeName?.['typmods']).length > 0 ? '(…)' : ''
        const array = list(typeName?.['arrayBounds']).length > 0 ? '[]' : ''
        this.functions.push({ ...inner, fn: `::${type}${cut}${array}`, kind, casts })
      }
    }
  }

  /** What an unqualified name of `ORDER BY` stands for: an output column before a table's. */
  output(name: string, targets: unknown): unknown {
    for (const target of list(targets)) {
      const body = nodeType(target)?.body
      if ((text(body?.['name']) ?? ownName(body?.['val'])) === name) return body?.['val']
    }
    return undefined
  }

  sort(clause: unknown, targets: unknown): { sort: SortColumn[]; unreadable: boolean } {
    const out: SortColumn[] = []
    for (const item of list(clause)) {
      const by = nodeType(item)?.body
      const key = nodeType(by?.['node'])
      const names = key?.type === 'ColumnRef' ? words(key.body['fields']) : []
      const named = names.length === 1 ? this.output(names[0] as string, targets) : undefined
      const column = columnOf(named ?? by?.['node'], this.scope)
      if (by === undefined || column === undefined) return { sort: [], unreadable: true }
      const nulls = by['sortby_nulls']
      out.push({
        ...column,
        descending: by['sortby_dir'] === 'SORTBY_DESC',
        nulls:
          nulls === 'SORTBY_NULLS_FIRST'
            ? 'first'
            : nulls === 'SORTBY_NULLS_LAST'
              ? 'last'
              : 'default',
      })
    }
    return { sort: out, unreadable: false }
  }
}

function blockOf(
  type: string,
  node: JsonNode,
  ctes: ReadonlySet<string>,
  main: boolean,
): QueryBlock {
  const r = new BlockReader(ctes)
  const from = type === 'DeleteStmt' ? node['usingClause'] : node['fromClause']
  if (type !== 'SelectStmt') {
    const relation = obj(node['relation'])
    if (relation !== undefined) r.relation(relation)
  }
  for (const item of list(from)) r.from(item)
  for (const item of list(from)) r.joins(item)
  if (node['whereClause'] !== undefined) r.where(node['whereClause'])
  const { sort, unreadable } = r.sort(node['sortClause'], node['targetList'])
  return {
    tables: r.scope.tables,
    otherSources: r.scope.otherSources,
    conditions: r.conditions,
    functions: r.functions,
    patterns: r.patterns,
    sort,
    sortUnreadable: unreadable,
    limit: node['limitCount'] !== undefined,
    offset: node['limitOffset'] !== undefined,
    grouped:
      node['groupClause'] !== undefined ||
      node['distinctClause'] !== undefined ||
      node['havingClause'] !== undefined ||
      aggregated(node['targetList']),
    or: r.or,
    filtered: r.filtered,
    unread: r.unread,
    main,
  }
}

const KINDS: Readonly<Record<string, StatementShape['kind']>> = {
  SelectStmt: 'select',
  InsertStmt: 'insert',
  UpdateStmt: 'update',
  DeleteStmt: 'delete',
}

/** The shape of one parsed statement; `undefined` when it has more blocks than are read. */
export function shapeOf(statement: ParsedStatement): StatementShape | undefined {
  const root = { [statement.type]: statement.node }
  const ctes = new Set<string>()
  walk(root, (type, body) => {
    const name = type === 'CommonTableExpr' ? text(body['ctename']) : undefined
    if (name !== undefined) ctes.add(name)
  })
  const blocks: QueryBlock[] = []
  // The arms of a UNION are statement bodies without a node name of their own.
  const own = [statement.node, nodeType(statement.node['selectStmt'])?.body]
  const arm = (type: string, body: JsonNode): void => {
    const [left, right] = [obj(body['larg']), obj(body['rarg'])]
    if (type === 'SelectStmt' && left !== undefined && right !== undefined) {
      arm(type, left)
      arm(type, right)
      return
    }
    const block = blockOf(type, body, ctes, own.includes(body))
    if (block.tables.length > 0) blocks.push(block)
  }
  walk(root, (type, body) => {
    if (type !== 'SelectStmt' && type !== 'UpdateStmt' && type !== 'DeleteStmt') return
    arm(type, body)
  })
  if (blocks.length > MAX_BLOCKS) return undefined
  return { kind: KINDS[statement.type] ?? 'other', blocks }
}
