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
  /** The other tables and views it reads. */
  readonly reads: readonly Ref[]
  readonly problems: readonly PieceProblem[]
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
  readonly triggers: readonly (StoredItem & { readonly perRow: boolean })[]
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

/** A constant, also with a cast; `null` is one too. */
function isConstant(tree: unknown): boolean {
  const node = nodeType(tree)
  return node?.type === 'A_Const' || (node?.type === 'TypeCast' && isConstant(node.body['arg']))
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
    walk(rest, (type) => {
      if (type === 'ColumnRef') conditional = true
      return undefined
    })
    if (!conditional) problems.add('no_condition')
  }

  // Its own table is the target, no part of what it reads: every other mention is.
  const { relation: _, ...others } = node
  const reads = new Map(relationsRead(others).map((r) => [JSON.stringify([r.schema, r.name]), r]))
  for (const r of reads.values()) if (sameName(r, table)) problems.add('reads_itself')

  return {
    verb,
    table,
    key: bounded && !strange && lower[0] === upper[0] ? (key ?? null) : null,
    keyType: typed ? (keyType ?? null) : null,
    sets,
    test,
    overwrites: sets.filter((c) => !empty.has(c)),
    reads: [...reads.values()],
    problems: [...problems],
  }
}

/** Whether two names can mean one table; a name without a schema can mean any of that name. */
export const sameName = (a: Ref, b: Ref): boolean =>
  a.name === b.name && (a.schema === null || b.schema === null || a.schema === b.schema)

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
  walk(
    parsed.statements.map((s) => ({ [s.type]: s.node })),
    (type, node) => {
      const of = (tree: unknown) => names(body(tree)['fields'])?.at(-1) ?? ''
      if (type === 'NullTest' && columns.includes(of(node['arg']))) {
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
