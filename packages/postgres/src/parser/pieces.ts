import type { SupportedMajor } from './majors.ts'
import { type JsonNode, names, nodeType, type ParsedStatement, parseWith, walk } from './parse.ts'
import { type Ref, relationsRead, type StoredItem } from './stored-code.ts'

/**
 * A data change that runs in pieces cut by the primary key
 * ([ADR-0049](../../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md)):
 * a prepared `UPDATE` or `DELETE` of this name with the two bounds of a piece as parameters. Read
 * here is only what the text says; what the table must be is asked of the live catalog
 * ({@link PieceTable}, `piece-table.ts`).
 */
export const PIECES_NAME = 'exponetdb_pieces'

/** The types a key can have: the bounds are shown and kept, so none that can hold customer data. */
export const PIECE_KEY_TYPES: ReadonlyMap<string, string> = new Map([
  ['int2', 'smallint'],
  ['int4', 'integer'],
  ['int8', 'bigint'],
  ['uuid', 'uuid'],
])

/** Why the text cannot be run in pieces. */
export type PieceProblem =
  | 'parameters'
  | 'bounds'
  | 'bounds_column'
  | 'bound_elsewhere'
  | 'inner_change'
  | 'returning'
  | 'sets_key'
  | 'no_test'
  | 'no_condition'
  | 'reads_itself'

export interface PieceForm {
  readonly verb: 'update' | 'delete'
  readonly table: Ref
  /** The column both bounds compare with; null when they do not name one. */
  readonly key: string | null
  /** The type of both parameters, as `pg_type` names it; null when they differ or are others. */
  readonly keyType: string | null
  /** The columns an `UPDATE` sets. */
  readonly sets: readonly string[]
  /** The test that leaves out rows that are done. */
  readonly test: { readonly column: string; readonly kind: 'null' | 'distinct' } | null
  /** Set columns whose old value nothing in the statement shows to be null: it is lost. */
  readonly overwrites: readonly string[]
  /** The columns it sets to their DEFAULT. */
  readonly defaults: readonly string[]
  /** It uses the current time, which differs from piece to piece. */
  readonly usesTime: boolean
  /** The tables and views it reads beside the one it changes. */
  readonly reads: readonly Ref[]
  readonly problems: readonly PieceProblem[]
}

export interface PieceTrigger extends StoredItem {
  /** False for one that runs once for a statement or sees all its rows at once (transition table). */
  readonly perRow: boolean
  /**
   * When it runs in one statement: with each row as it is changed, at the end of the statement, or
   * at the end of the transaction. What a foreign key sets off belongs to the end.
   */
  readonly phase: 'row' | 'end' | 'deferred'
  /** Its function is not VOLATILE: it sees nothing that the statement did. */
  readonly frozen: boolean
}

/**
 * What the live catalog says about the table a change in pieces is to run on
 * ([ADR-0049 §2](../../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md)).
 * Rows are not read: the observer has no right to.
 */
export interface PieceTable {
  readonly schema: string
  readonly name: string
  readonly relkind: string
  /** The columns of the primary key with the names of their types (`pg_type`); empty without one. */
  readonly primaryKey: readonly { readonly column: string; readonly type: string }[]
  /** Tables that inherit from it (INHERITS). */
  readonly inherited: boolean
  /** Rules for the command, of the table and of the tables a foreign key carries it on to. */
  readonly rules: readonly string[]
  /** Triggers the command sets off, enabled ones only. */
  readonly triggers: readonly PieceTrigger[]
  /** The key is computed from other columns. */
  readonly generatedKey: boolean
  /** The changes that reach tables: this one first, then those that foreign keys carry on. */
  readonly changes: readonly {
    readonly schema: string
    readonly name: string
    readonly command: 'update' | 'delete'
    /** The columns set, and those computed from others; of a DELETE none. */
    readonly columns: readonly string[]
    /** Those of them that are set to their default. */
    readonly defaults: readonly string[]
  }[]
  /** The tables it is a partition of, however far up. */
  readonly above: readonly { readonly schema: string; readonly name: string }[]
  /** Row security holds for the execution role, so it could miss rows. */
  readonly rowSecurity: boolean
  /** What the execution role lacks on the table; null when there is no such role. */
  readonly missingRights: readonly string[] | null
  /** A foreign key from the table to itself. */
  readonly referencesItself: boolean
  /** The foreign key through which the change comes back to the table. */
  readonly comesBack: string | null
  /** The foreign keys of the target are known. */
  readonly linksKnown: boolean
}

const body = (value: unknown): JsonNode => (nodeType(value)?.body ?? {}) as JsonNode
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** The constant of a test `column IS DISTINCT FROM <constant>`, as far as it can be written again. */
export interface PieceConstant {
  readonly text: string
  /** A number or a truth value, which is written without quotes. */
  readonly bare: boolean
  /** The types it is cast to, the innermost first. */
  readonly casts: readonly { readonly schema: string | null; readonly name: string }[]
}

/** The change inside a prepared statement of that name; undefined for every other statement. */
export function piecesOf(statement: ParsedStatement): ParsedStatement | undefined {
  if (statement.type !== 'PrepareStmt' || statement.node['name'] !== PIECES_NAME) return undefined
  const query = nodeType(statement.node['query'])
  return query?.type === 'UpdateStmt' || query?.type === 'DeleteStmt'
    ? { ...statement, type: query.type, node: query.body }
    : undefined
}

/** The parts of a condition joined by AND. */
function conjuncts(tree: unknown): unknown[] {
  const node = nodeType(tree)
  if (node === undefined) return []
  return node.type === 'BoolExpr' && node.body['boolop'] === 'AND_EXPR'
    ? list(node.body['args']).flatMap(conjuncts)
    : [tree]
}

/** The column of `table` that an expression is, however it is qualified. */
function columnOf(tree: unknown, table: Ref, alias: string | null): string | null {
  const node = nodeType(tree)
  if (node?.type !== 'ColumnRef') return null
  const fields = names(node.body['fields'])
  const column = fields?.at(-1)
  if (fields === undefined || column === undefined) return null
  if (fields.length === 1) return column
  if (fields.length === 2) return fields[0] === (alias ?? table.name) ? column : null
  return alias === null &&
    fields.length === 3 &&
    fields[0] === table.schema &&
    fields[1] === table.name
    ? column
    : null
}

/** An expression without where it stands in the text. */
const plain = (tree: unknown): string =>
  JSON.stringify(tree, (field, value: unknown) => (field === 'location' ? undefined : value))

/** Text that PostgreSQL reads as the time of the statement when it becomes a date or a time. */
const CURRENT = /^\s*(?:now|today|tomorrow|yesterday)\b/i

/** A constant, also with a cast; `null` is one too, `'now'` is none. */
function isConstant(tree: unknown): boolean {
  const node = nodeType(tree)
  if (node?.type === 'TypeCast') return isConstant(node.body['arg'])
  const text = (node?.body['sval'] as JsonNode | undefined)?.['sval']
  return node?.type === 'A_Const' && !(typeof text === 'string' && CURRENT.test(text))
}

const CLOCKS = /^(?:now|statement_timestamp|transaction_timestamp|clock_timestamp|timeofday|age)$/

export function readsClock(tree: unknown): boolean {
  let found = false
  walk(tree, (type, node) => {
    const text = type === 'A_Const' ? (node['sval'] as JsonNode | undefined)?.['sval'] : undefined
    if (
      (type === 'SQLValueFunction' && /CURRENT_(?:DATE|TIME)|LOCALTIME/.test(String(node['op']))) ||
      (type === 'FuncCall' && CLOCKS.test(names(node['funcname'])?.at(-1) ?? '')) ||
      (type === 'TypeCast' && CURRENT.test(castText(node))) ||
      (typeof text === 'string' && /^\s*now\s*$/i.test(text))
    ) {
      found = true
    }
    return found ? false : undefined
  })
  return found
}

function castText(cast: JsonNode): string {
  const text = (body(cast['arg'])['sval'] as JsonNode | undefined)?.['sval']
  const to = names(body(cast['typeName'])['names'] ?? (cast['typeName'] as JsonNode)?.['names'])
  return typeof text === 'string' && /^(?:date|time)/.test(to?.at(-1) ?? '') ? text : ''
}

/**
 * The relations a tree reads, without the names of its WITH queries where they mean those: inside
 * the query of that name, the name still means the table.
 */
function tablesRead(tree: unknown, scope: ReadonlySet<string> = new Set()): Ref[] {
  if (Array.isArray(tree)) return tree.flatMap((t) => tablesRead(t, scope))
  if (typeof tree !== 'object' || tree === null) return []
  const node = nodeType(tree)
  if (node?.type === 'RangeVar') {
    return relationsRead(tree).filter((r) => r.schema !== null || !scope.has(r.name))
  }
  const fields = (node?.body ?? tree) as JsonNode
  const { withClause, ...others } = fields
  const out: Ref[] = []
  let inner = scope
  if (withClause !== undefined) {
    const clause = (nodeType(withClause)?.body ?? withClause) as JsonNode
    const queries = list(clause['ctes']).map(body)
    const all = new Set([...scope, ...queries.map((q) => str(q['ctename']) ?? '')])
    const before = new Set(scope)
    for (const q of queries) {
      out.push(...tablesRead(q['ctequery'], clause['recursive'] === true ? all : new Set(before)))
      before.add(str(q['ctename']) ?? '')
    }
    inner = all
  }
  return [...out, ...Object.values(others).flatMap((v) => tablesRead(v, inner))]
}

function isNull(tree: unknown): boolean {
  const node = nodeType(tree)
  return node?.type === 'TypeCast' ? isNull(node.body['arg']) : node?.body['isnull'] === true
}

/** The number of the bound that `column <operator> $n` compares with. */
function comparison(tree: unknown): { left: unknown; operator: string; bound: number } | null {
  const node = nodeType(tree)
  if (node?.type !== 'A_Expr' || node.body['kind'] !== 'AEXPR_OP') return null
  const operator = names(node.body['name'])
  const right = nodeType(node.body['rexpr'])
  return operator?.length === 1 && right?.type === 'ParamRef'
    ? {
        left: node.body['lexpr'],
        operator: operator[0] as string,
        bound: Number(right.body['number'] ?? 0),
      }
    : null
}

function parameterType(value: unknown): string | null {
  const type = body(value)
  const parts = names(type['names']) ?? []
  const name = parts.at(-1) ?? ''
  const builtin = parts.length === 1 || (parts.length === 2 && parts[0] === 'pg_catalog')
  return builtin && type['arrayBounds'] === undefined && PIECE_KEY_TYPES.has(name) ? name : null
}

/** What the text of a change in pieces says; `statement` is the whole `PREPARE`. */
export function pieceForm(statement: ParsedStatement): PieceForm | undefined {
  const change = piecesOf(statement)
  if (change === undefined) return undefined
  const { node } = change
  const relation = (node['relation'] ?? {}) as JsonNode
  const table: Ref = { schema: str(relation['schemaname']), name: str(relation['relname']) ?? '' }
  const alias = str((relation['alias'] as JsonNode | undefined)?.['aliasname'])
  const column = (tree: unknown) => columnOf(tree, table, alias)
  const problems = new Set<PieceProblem>()

  const types = list(statement.node['argtypes']).map(parameterType)
  const [keyType] = types
  const typed = types.length === 2 && keyType !== null && types[0] === types[1]
  if (!typed) problems.add('parameters')

  // The two bounds, each once, on the same column.
  const parts = conjuncts(node['whereClause'])
  const lower: string[] = []
  const upper: string[] = []
  const rest: unknown[] = []
  let strange = false
  for (const part of parts) {
    const c = comparison(part)
    const is =
      c !== null &&
      ((c.bound === 1 && c.operator === '>') || (c.bound === 2 && c.operator === '<='))
    if (!is) {
      rest.push(part)
      continue
    }
    const on = column(c.left)
    if (on === null) strange = true
    else (c.bound === 1 ? lower : upper).push(on)
  }
  const [key] = lower
  const bounded = lower.length === 1 && upper.length === 1
  if (strange || (bounded && lower[0] !== upper[0])) problems.add('bounds_column')
  else if (!bounded) problems.add('bounds')
  let bounds = 0
  let changes = 0
  walk(node, (type) => {
    if (type === 'ParamRef') bounds++
    if (/^(?:Insert|Update|Delete|Merge)Stmt$/.test(type) || type === 'CurrentOfExpr') changes++
    return undefined
  })
  if (bounds > 2) problems.add('bound_elsewhere')
  if (changes > 0) problems.add('inner_change')
  if (list(node['returningList']).length > 0 || node['returningClause'] !== undefined) {
    problems.add('returning')
  }

  const verb = change.type === 'UpdateStmt' ? 'update' : 'delete'
  const targets = list(node['targetList']).map((t) => {
    const target = body(t)
    return {
      column: str(target['name']) ?? '',
      // A part of a value (`a[1]`, `a.b`) is not the column.
      value: list(target['indirection']).length > 0 ? undefined : target['val'],
    }
  })
  const sets = verb === 'update' ? [...new Set(targets.map((t) => t.column))] : []
  if (key !== undefined && sets.includes(key)) problems.add('sets_key')

  const empty = new Set<string>()
  const distinct: string[] = []
  for (const part of rest) {
    const n = nodeType(part)
    if (n?.type === 'NullTest' && n.body['nulltesttype'] === 'IS_NULL') {
      const on = column(n.body['arg'])
      const value = targets.find((t) => t.column === on)?.value
      // Set to null again, it would be found again.
      if (on !== null && value !== undefined && !(isConstant(value) && isNull(value))) empty.add(on)
    }
    if (n?.type === 'A_Expr' && n.body['kind'] === 'AEXPR_DISTINCT') {
      const on = column(n.body['lexpr'])
      const constant = n.body['rexpr']
      const value = targets.find((t) => t.column === on)?.value
      if (
        on !== null &&
        isConstant(constant) &&
        value !== undefined &&
        plain(value) === plain(constant)
      ) {
        distinct.push(on)
      }
    }
  }
  const [firstEmpty] = empty
  const [firstDistinct] = distinct
  const test =
    firstEmpty !== undefined
      ? ({ column: firstEmpty, kind: 'null' } as const)
      : firstDistinct !== undefined
        ? ({ column: firstDistinct, kind: 'distinct' } as const)
        : null
  if (verb === 'update' && test === null) problems.add('no_test')
  if (verb === 'delete') {
    let conditional = false
    walk(rest, (type, n) => {
      // The key alone says nothing about which rows go: it is never null. Compared with another
      // table it does.
      if (
        (type === 'SubLink' && tablesRead({ [type]: n }).length > 0) ||
        (type === 'ColumnRef' && column({ [type]: n }) !== key)
      ) {
        conditional = true
      }
      return undefined
    })
    if (!conditional) problems.add('no_condition')
  }

  // Its own table is the target, no part of what it reads: every other mention is. A name written
  // in another way is looked up when the table is known.
  const { relation: _, ...others } = node
  const reads = new Map(tablesRead(others).map((r) => [JSON.stringify([r.schema, r.name]), r]))
  if (reads.has(JSON.stringify([table.schema, table.name]))) problems.add('reads_itself')

  return {
    verb,
    table,
    key: bounded && !strange && lower[0] === upper[0] ? (key ?? null) : null,
    keyType: typed ? (keyType ?? null) : null,
    sets,
    test,
    overwrites: sets.filter((c) => !empty.has(c)),
    defaults: targets
      .filter((t) => nodeType(t.value)?.type === 'SetToDefault')
      .map((t) => t.column),
    usesTime: readsClock(others),
    reads: [...reads.values()],
    problems: [...problems],
  }
}

/**
 * Whether `text` (a `verify.sql`) looks at no value of `columns`, only at whether there is one: it
 * does not find a row that was changed in the old way after its piece.
 */
export function looksOnlyForNulls(
  major: SupportedMajor,
  text: string,
  columns: readonly string[],
): boolean {
  const parsed = parseWith(major, text)
  if (!parsed.ok) return false
  let named = false
  let compared = false
  const isColumn = (tree: unknown) => columns.includes(names(body(tree)['fields'])?.at(-1) ?? '')
  walk(
    parsed.statements.map((s) => ({ [s.type]: s.node })),
    (type, node) => {
      const counts = /^(?:count|num_nulls|num_nonnulls)$/
      if (
        (type === 'NullTest' && isColumn(node['arg'])) ||
        (type === 'FuncCall' &&
          counts.test(names(node['funcname'])?.at(-1) ?? '') &&
          list(node['args']).some(isColumn))
      ) {
        named = true
        return false
      }
      if (type === 'ColumnRef' && columns.includes(names(node['fields'])?.at(-1) ?? '')) {
        compared = true
      }
      return undefined
    },
  )
  return named && !compared
}

function constantOf(tree: unknown): PieceConstant | null {
  const node = nodeType(tree)
  if (node?.type === 'TypeCast') {
    const inner = constantOf(node.body['arg'])
    const type = (nodeType(node.body['typeName'])?.body ?? node.body['typeName']) as JsonNode
    const parts = names(type?.['names']) ?? []
    const [name, schema, ...more] = [...parts].reverse()
    if (
      inner === null ||
      name === undefined ||
      more.length > 0 ||
      list(type['typmods']).length > 0 ||
      list(type['arrayBounds']).length > 0
    ) {
      return null
    }
    return { ...inner, casts: [...inner.casts, { schema: schema ?? null, name }] }
  }
  if (node?.type !== 'A_Const') return null
  const part = (kind: string) => node.body[kind] as JsonNode | undefined
  if (part('sval') !== undefined) {
    return { text: str(part('sval')?.['sval']) ?? '', bare: false, casts: [] }
  }
  const bare =
    part('ival') !== undefined
      ? String(part('ival')?.['ival'] ?? 0)
      : part('fval') !== undefined
        ? String(part('fval')?.['fval'] ?? '')
        : part('boolval') !== undefined
          ? String(part('boolval')?.['boolval'] === true)
          : ''
  return /^(?:true|false|-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.test(bare)
    ? { text: bare, bare: true, casts: [] }
    : null
}

/**
 * The constant with which `text` (an `up.sql` with a change in pieces) leaves out the rows that are
 * done; null when there is none, or it is written in a form that is not taken apart here.
 */
export function pieceConstant(major: SupportedMajor, text: string): PieceConstant | null {
  const parsed = parseWith(major, text)
  const [statement] = parsed.ok ? parsed.statements : []
  const form = statement === undefined ? undefined : pieceForm(statement)
  const change = statement === undefined ? undefined : piecesOf(statement)
  if (form?.test?.kind !== 'distinct' || change === undefined) return null
  const target = list(change.node['targetList'])
    .map(body)
    .find((t) => t['name'] === form.test?.column)
  return constantOf(target?.['val'])
}
