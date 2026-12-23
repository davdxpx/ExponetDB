import { sha256Hex } from '@exponetdb/kernel/hash'
import { quoteIdent } from '@exponetdb/postgres'
import { clip } from '../findings.ts'
import { displayIdent } from '../objects.ts'
import type { ColumnUse, Condition, FunctionUse, QueryBlock, StatementShape } from './shape.ts'

/**
 * From numbers to proposals ([performance.md §2.2](../../../../exponetdb-docs/10-observability/performance.md)):
 * pure rules over a statement's shape, what it cost in the last seven days,
 * and the facts of its tables. A proposal carries its evidence, its price and
 * the way back; when none fits, a note says why. Nothing here is applied: a
 * proposal is text a person turns into a migration.
 *
 * What the rules cannot know is said, not guessed: how many different values
 * a column has (the observer reads no column statistics) and what a changed
 * plan would really cost (nothing is executed).
 */
export interface IndexFact {
  readonly name: string
  readonly method: string
  readonly valid: boolean
  readonly unique: boolean
  readonly partial: boolean
  /**
   * Key columns in order: a plain column's name, `null` for an expression, or
   * an empty name for a column in another collation, which a comparison in the
   * column's own collation cannot use.
   */
  readonly keys: readonly (string | null)[]
  /** Per key: descending, and nulls first. */
  readonly order: readonly { readonly descending: boolean; readonly nullsFirst: boolean }[]
  /** Per key: the type's own order (its default operator class). */
  readonly plainOrder: readonly boolean[]
  /** `pg_get_indexdef` of each expression key, in key order. */
  readonly expressions: readonly string[]
}
export interface ColumnFact {
  readonly name: string
  readonly type: string
  /** The type's fixed width in bytes, or `null` for a variable one. */
  readonly width: number | null
  readonly notNull: boolean
  /** The type sets no length, so a value may be too long for an index. */
  readonly unbounded: boolean
  /** Whether a btree index can hold it: a default operator class, and not computed on reading. */
  readonly sortable: boolean
}
export interface ScaleFactor {
  readonly value: number
  /** Somebody set it on the table itself. */
  readonly ofTable: boolean
}
export interface TableFacts {
  readonly schema: string
  readonly name: string
  readonly kind: 'table' | 'partitioned'
  readonly rows: number
  readonly pages: number
  readonly liveRows: number
  readonly deadRows: number
  readonly changedSinceAnalyze: number
  readonly analyzed: boolean
  readonly writesPerDay: number | null
  readonly rowSecurity: boolean
  /** What decides when the automatic clean-up comes: the table's own setting before the server's. */
  readonly autovacuum: {
    readonly on: boolean
    readonly vacuumScale: ScaleFactor
    readonly analyzeScale: ScaleFactor
  }
  readonly columns: ReadonlyMap<string, ColumnFact>
  readonly indexes: readonly IndexFact[]
  /** Names of relations of the schema that a new index of this table may collide with. */
  readonly taken: ReadonlySet<string>
}
/** What the statement cost over the measured time. */
export interface StatementCost {
  readonly calls: number
  readonly totalTimeMs: number
  readonly rows: number
  readonly blocks: number
  /** Days the numbers cover, at least the time between two samples. */
  readonly days: number
}

export type AdviceRule =
  | 'missing_index'
  | 'expression_index'
  | 'stale_statistics'
  | 'dead_rows'
  | 'function_on_column'
  | 'pattern_search'
  | 'large_offset'
  | 'many_rows'
  | 'many_calls'

export interface Proposal {
  readonly rule: AdviceRule
  /** `likely`: the numbers and the text agree; `possible`: something the rules cannot see decides. */
  readonly confidence: 'likely' | 'possible'
  readonly object: string | null
  readonly message: string
  readonly remediation: string
  readonly evidence: Readonly<Record<string, string | number | boolean | null>>
  /** What it costs, in a sentence each. */
  readonly price: readonly string[]
  /** The change as SQL for a migration draft, and the SQL that takes it back. */
  readonly sql: string | null
  readonly rollbackSql: string | null
}

export type NoteCode =
  | 'little_time'
  | 'not_run_recently'
  | 'text_unavailable'
  | 'statement_unsupported'
  | 'table_unresolved'
  | 'small_table'
  | 'reads_little'
  | 'reads_most_rows'
  | 'index_exists'
  | 'partial_index'
  | 'value_converted'
  | 'no_usable_condition'
  | 'or_condition'
  | 'row_security'
  | 'too_much'

export interface Note {
  readonly code: NoteCode
  readonly object: string | null
  readonly message: string
}
export interface Advice {
  readonly proposals: readonly Proposal[]
  readonly notes: readonly Note[]
}

export const ADVICE_LIMITS = {
  /** Below this total over seven days nothing is worth an index. */
  minTotalMs: 60_000,
  /** Pages one call reads before an index can be the answer (800 KB). */
  minBlocksPerCall: 100,
  /** A table below this many pages (1 MB) is read whole as fast as through an index. */
  smallTablePages: 128,
  /** Above this share of the table's rows an index does not help. */
  maxRowShare: 0.1,
  staleShare: 0.2,
  minRows: 10_000,
  manyRows: 5000,
  manyCallsPerDay: 100_000,
  fastCallMs: 5,
  maxKeyColumns: 4,
  scaleFactor: 0.02,
  maxProposals: 8,
} as const

const PAGE = 8192
/** An index entry besides its key: 8 bytes of header and 4 of line pointer. */
const ENTRY_OVERHEAD = 12
/** What a variable-width value is taken for, for want of column statistics. */
const ASSUMED_WIDTH = 24
const FILL = 0.9

const number = (n: number) => Math.round(n).toLocaleString('en-US')
const rowsLabel = (n: number) => (Math.round(n) === 1 ? '1 row' : `${number(n)} rows`)
const label = (t: TableFacts) => `${displayIdent(clip(t.schema, 63))}.${displayIdent(t.name)}`
const columnsLabel = (columns: readonly string[]) =>
  clip(columns.map((c) => displayIdent(clip(c, 63))).join(', '), 300)

export function bytesLabel(bytes: number): string {
  if (bytes < 1024 * 1024) return `${number(Math.max(1, bytes / 1024))} KB`
  if (bytes < 1024 ** 3) return `${number(bytes / 1024 ** 2)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

export function estimatedIndexBytes(table: TableFacts, columns: readonly string[]): number {
  const key = columns.reduce(
    (n, c) => n + Math.max(4, table.columns.get(c)?.width ?? ASSUMED_WIDTH),
    0,
  )
  // Keys are padded to 8 bytes.
  const entry = Math.ceil(key / 8) * 8 + ENTRY_OVERHEAD
  return Math.max(PAGE * 2, Math.ceil((Math.max(table.rows, table.liveRows) * entry) / FILL))
}

const MAX_NAME_BYTES = 63
/**
 * `<table>_<key>_<hash>_idx`, at most 63 bytes, free in the schema. `IF NOT
 * EXISTS` and the way back go by the name alone, so two different indexes must
 * never share one: the hash tells apart what joining words with `_` cannot
 * (`user_account (ref)` and `user (account_ref)`), and the words are for people.
 */
export function indexName(
  table: TableFacts,
  parts: readonly string[],
  keys: readonly string[] = parts,
): string {
  const words = [table.name, ...parts]
    .join('_')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .toLowerCase()
  const mark = sha256Hex(JSON.stringify([table.schema, table.name, ...keys])).slice(0, 8)
  for (let i = 1; ; i++) {
    const suffix = `_${mark}_idx${i === 1 ? '' : i}`
    const name = `${words.slice(0, MAX_NAME_BYTES - suffix.length)}${suffix}`
    if (!table.taken.has(name)) return name
  }
}

interface KeyColumn {
  readonly column: string
  readonly descending: boolean
  readonly nulls: 'default' | 'first' | 'last'
  /** The key gives the sort (its direction counts), not a range. */
  readonly sorts: boolean
}

export interface WantedKey {
  /** The columns the statement compares with a value itself, without a join's. */
  readonly values: readonly string[]
  /** Every column compared with one value, for finding an index that exists. */
  readonly equal: readonly string[]
  /** The columns of the proposed key: some of `equal`, then `rest`. */
  readonly rest: readonly KeyColumn[]
  /** A join column leads the key or belongs to it. */
  readonly joined: boolean
}

const conditionsOf =
  (block: QueryBlock, tableIndex: number, table: TableFacts) =>
  (...kinds: string[]) => [
    ...new Set(
      block.conditions
        .filter(
          (c) =>
            c.table === tableIndex &&
            kinds.includes(c.kind) &&
            table.columns.get(c.column)?.sortable === true,
        )
        .map((c) => c.column),
    ),
  ]

type Facts = readonly (TableFacts | undefined)[]
const isBoolean = (table: TableFacts | undefined, column: string) =>
  table?.columns.get(column)?.type === 'boolean'

/** Another table of the block is narrowed by a value, so this one can be reached through the join. */
const reached = (block: QueryBlock, tableIndex: number, facts: Facts) =>
  block.conditions.some(
    (c) =>
      c.table !== null &&
      c.table !== tableIndex &&
      (c.kind === 'equal' || c.kind === 'in') &&
      !isBoolean(facts[c.table], c.column),
  )

/** The unique index that leaves one row at most for these columns. */
const oneRow = (table: TableFacts, known: readonly string[]) =>
  table.indexes.find(
    (i) => plain(i) && i.unique && i.keys.every((k) => k !== null && known.includes(k)),
  )

/** The index a block would like on one of its tables: equality first, then the sort or one range. */
export function wantedKey(
  block: QueryBlock,
  tableIndex: number,
  table: TableFacts,
  facts: Facts,
): WantedKey {
  const of = conditionsOf(block, tableIndex, table)
  let equal = of('equal', 'in')
  // A boolean narrows nothing by itself; next to another column it may.
  if (equal.every((c) => isBoolean(table, c))) equal = []
  const severalValues = block.conditions.some((c) => c.table === tableIndex && c.kind === 'in')
  const sort = block.sort.filter((s) => !equal.includes(s.column))
  const sorted =
    block.limit &&
    !block.grouped &&
    !severalValues &&
    sort.length > 0 &&
    sort.length + Math.min(equal.length, MAX_EQUAL) <= ADVICE_LIMITS.maxKeyColumns &&
    block.sort.every(
      (s) => s.table === tableIndex && table.columns.get(s.column)?.sortable === true,
    )
  const range = of('range').find((c) => !equal.includes(c))
  const rest: KeyColumn[] = sorted
    ? sort.map((s) => ({ ...s, sorts: true }))
    : range === undefined
      ? []
      : [{ column: range, descending: false, nulls: 'default', sorts: false }]
  // A join column is one value for each row of the other table. It leads when
  // nothing else does, and follows an equality that no index with it serves.
  const join = of('join').find((c) => !equal.includes(c) && !rest.some((r) => r.column === c))
  const leads =
    equal.length === 0 &&
    (rest.length === 0 ||
      // Through a unique column the join finds one row, and there is nothing to sort or narrow.
      (reached(block, tableIndex, facts) &&
        join !== undefined &&
        oneRow(table, [join]) === undefined))
  const follows =
    equal.length > 0 &&
    equal.length < MAX_EQUAL &&
    rest.length === 0 &&
    reached(block, tableIndex, facts) &&
    !table.indexes.some((i) => plain(i) && i.keys[0] === join)
  if (join === undefined || !(leads || follows))
    return { values: equal, equal, rest, joined: false }
  return {
    values: equal,
    equal: [...equal, join],
    rest: rest.slice(0, ADVICE_LIMITS.maxKeyColumns - 1),
    joined: true,
  }
}

/** Equality columns of a proposed key at most; more narrow little and cost every write. */
const MAX_EQUAL = ADVICE_LIMITS.maxKeyColumns - 1

/** A btree index over every row that queries can use. */
const plain = (index: IndexFact) => index.valid && !index.partial && index.method === 'btree'

/** Whether the index gives the sort, read forward or backward. */
function sortedBy(
  table: TableFacts,
  index: IndexFact,
  offset: number,
  rest: readonly KeyColumn[],
): boolean {
  const reads = (backward: boolean) =>
    rest.every((r, i) => {
      const o = index.order[offset + i]
      if (!r.sorts) return true
      if (o === undefined || index.plainOrder[offset + i] !== true) return false
      if (o.descending !== (r.descending !== backward)) return false
      if (table.columns.get(r.column)?.notNull === true) return true
      const nullsFirst = r.nulls === 'default' ? r.descending : r.nulls === 'first'
      return o.nullsFirst === (nullsFirst !== backward)
    })
  return reads(false) || reads(true)
}

/**
 * An index of the table that already answers the wanted key as far as an index
 * can: its key starts with the equality columns in any order (a unique one is
 * covered whole, or as many match as a proposal would have), then comes the rest.
 */
export function servingIndex(
  table: TableFacts,
  equal: readonly string[],
  rest: readonly KeyColumn[],
  usable: (index: IndexFact) => boolean = (i) => i.valid && !i.partial,
): IndexFact | undefined {
  return table.indexes.find((index) => {
    if (!usable(index)) return false
    if (index.method === 'hash') {
      return rest.length === 0 && equal.length === 1 && index.keys[0] === equal[0]
    }
    if (index.method !== 'btree') return false
    // One row at most: nothing is faster than that.
    if (index.unique && index.keys.every((k) => k !== null && equal.includes(k))) return true
    const other = index.keys.findIndex((k) => k === null || !equal.includes(k))
    const head = other === -1 ? index.keys.length : other
    if (head < Math.min(equal.length, MAX_EQUAL)) return false
    if (!rest.every((r, i) => index.keys[head + i] === r.column)) return false
    if (rest.some((r, i) => !r.sorts && index.plainOrder[head + i] !== true)) return false
    return sortedBy(table, index, head, rest)
  })
}

/**
 * The unique index through which a join finds this table's row, when the join
 * surely starts elsewhere: this table has no condition of its own, or another
 * one is down to a single row.
 */
function joinedByUnique(
  block: QueryBlock,
  tableIndex: number,
  table: TableFacts,
  facts: Facts,
): IndexFact | undefined {
  const of = conditionsOf(block, tableIndex, table)
  const join = of('join')
  if (join.length === 0 || !reached(block, tableIndex, facts)) return undefined
  const own =
    of('equal', 'in', 'range').some((c) => !isBoolean(table, c)) ||
    [...block.functions, ...block.patterns].some((u) => u.table === tableIndex)
  const pinned = facts.some(
    (f, i) =>
      f !== undefined &&
      i !== tableIndex &&
      oneRow(f, conditionsOf(block, i, f)('equal')) !== undefined,
  )
  return own && !pinned ? undefined : oneRow(table, [...of('equal'), ...join])
}

const IMMUTABLE_TEXT_FUNCTIONS: ReadonlySet<string> = new Set(['lower', 'upper'])
const TEXT_TYPES: ReadonlySet<string> = new Set(['text', 'character varying', 'citext'])

const squeezed = (expression: string) =>
  expression
    .replace(/::(text|character varying|varchar)(\(\d+\))?/g, '')
    .replace(/["\s]/g, '')
    .replace(/\(\(([^()]*)\)\)/g, '($1)')
    .toLowerCase()

/**
 * An index whose key reaches `fn(column)`, however PostgreSQL prints the cast
 * inside, through columns the statement compares with one value.
 */
function expressionIndex(
  table: TableFacts,
  fn: string,
  column: string,
  equal: readonly string[],
  usable: (index: IndexFact) => boolean,
): IndexFact | undefined {
  const wanted = squeezed(`${fn}(${column})`)
  return table.indexes.find((index) => {
    if (!usable(index) || !['btree', 'hash'].includes(index.method)) return false
    let expression = 0
    for (const key of index.keys) {
      if (key === null && squeezed(index.expressions[expression++] ?? '') === wanted) return true
      if (key === null || !equal.includes(key)) return false
    }
    return false
  })
}

/** An index with an expression that names the column. */
const mentions = (table: TableFacts, column: string) =>
  table.indexes.find(
    (i) => i.valid && i.expressions.some((e) => e.split(/[^\p{L}\p{N}_$]+/u).includes(column)),
  )

export interface BlockTables {
  /** The facts of a block's table, or why there are none. */
  resolve(block: number, table: number): TableFacts | undefined
}

/** Names of the parser for types that `format_type` spells out. */
const SPELLED: Readonly<Record<string, string>> = {
  int2: 'smallint',
  int4: 'integer',
  int8: 'bigint',
  float4: 'real',
  float8: 'double precision',
  bool: 'boolean',
  varchar: 'character varying',
  bpchar: 'character',
  timestamp: 'timestamp without time zone',
  timestamptz: 'timestamp with time zone',
  time: 'time without time zone',
  timetz: 'time with time zone',
  varbit: 'bit varying',
}
const INTEGERS = ['smallint', 'integer', 'bigint']
const FLOATS = ['real', 'double precision']
const TIMES = ['date', 'timestamp without time zone', 'timestamp with time zone']
const spelled = (name: string) => SPELLED[name] ?? name
/** `app.status` and `"Status"` as the parser names them. */
const bare = (type: string) => (type.split('.').at(-1) ?? type).replaceAll('"', '')

/** Whether a value of the cast type is compared in the column's own type, so its index can be used. */
function comparable(column: string, cast: string): boolean {
  const value = spelled(cast)
  if (bare(column) === value) return true
  const both = (types: readonly string[]) => types.includes(column) && types.includes(value)
  if (both(INTEGERS) || both(FLOATS) || both(TIMES)) return true
  if (both(['text', 'character varying'])) return true
  // The value is the one that is converted here.
  if (column === 'numeric') return INTEGERS.includes(value)
  return FLOATS.includes(column) && (value === 'numeric' || INTEGERS.includes(value))
}

/** The table of an unqualified column: the only one of the block that has it. */
function placed(block: QueryBlock, facts: Facts): { block: QueryBlock; converted: Condition[] } {
  const owner = (column: string): number | null => {
    if (block.otherSources || facts.some((f) => f === undefined)) return null
    const at = facts.flatMap((f, i) => (f?.columns.has(column) ? [i] : []))
    return at.length === 1 ? (at[0] as number) : null
  }
  const put = <T extends { readonly table: number | null; readonly column: string }>(u: T): T =>
    u.table === null ? { ...u, table: owner(u.column) } : u
  const functions = block.functions.map(put)
  const typeOf = (u: ColumnUse) =>
    u.table === null ? undefined : facts[u.table]?.columns.get(u.column)?.type
  // To an index, a cast to the column's own type or between `text` and `varchar` is the column.
  const same = (f: FunctionUse) => {
    const type = typeOf(f)
    if (type === undefined || !f.fn.startsWith('::')) return false
    const to = spelled(f.fn.slice(2))
    const texts = ['text', 'character varying']
    return to === bare(type) || (texts.includes(to) && texts.includes(type))
  }
  // A value of another type can make PostgreSQL convert the column instead, and no index helps then.
  const converts = (u: Condition | FunctionUse) => {
    const type = 'fn' in u && !same(u) ? 'text' : typeOf(u)
    return type !== undefined && u.casts.some((cast) => !comparable(type, cast))
  }
  const conditions = [...block.conditions.map(put), ...functions.filter(same)]
  const calls = functions.filter((f) => !same(f))
  const converted = [
    ...conditions.filter(converts),
    ...calls.filter((f) => IMMUTABLE_TEXT_FUNCTIONS.has(f.fn) && converts(f)),
  ]
  return {
    block: {
      ...block,
      conditions: conditions.filter((c) => !converted.includes(c)),
      functions: calls.filter((f) => !converted.includes(f)),
      patterns: block.patterns.map(put),
      sort: block.sort.map(put),
      unread: block.unread || converted.length > 0,
    },
    converted,
  }
}

export const littleTime = (totalTimeMs: number): Note => ({
  code: 'little_time',
  object: null,
  message: `The statement took ${number(totalTimeMs / 1000)} s in total in the measured time. A change would cost more than it saves.`,
})

const UNKNOWN_VALUES =
  'How many different values the columns have is not known here: with only a few, an index helps little.'

const NEW_INDEX = {
  method: 'btree',
  valid: true,
  unique: false,
  partial: false,
  expressions: [],
} as const

export function advise(shape: StatementShape, cost: StatementCost, tables: BlockTables): Advice {
  const proposals: Proposal[] = []
  const notes: Note[] = []
  const note = (code: NoteCode, object: string | null, message: string) => {
    if (!notes.some((n) => n.code === code && n.object === object)) {
      notes.push({ code, object, message })
    }
  }
  const propose = (p: Proposal): boolean => {
    const known = proposals.some(
      (q) => q.rule === p.rule && q.object === p.object && q.sql === p.sql,
    )
    if (!known) proposals.push(p)
    return !known
  }
  const L = ADVICE_LIMITS
  const perCall = {
    ms: cost.totalTimeMs / cost.calls,
    rows: cost.rows / cost.calls,
    blocks: cost.blocks / cost.calls,
  }
  const perDay = cost.calls / Math.max(cost.days, 1 / 24)
  const measured = {
    callsPerDay: Math.round(perDay),
    meanTimeMs: Math.round(perCall.ms * 100) / 100,
    secondsPerDay: Math.round((perDay * perCall.ms) / 10) / 100,
    rowsPerCall: Math.round(perCall.rows * 10) / 10,
    pagesPerCall: Math.round(perCall.blocks),
  }
  const worth = cost.totalTimeMs >= L.minTotalMs
  if (!worth) notes.push(littleTime(cost.totalTimeMs))

  const seen = new Set<string>()
  /** The key of each proposed index, for leaving out one that another covers. */
  const proposed = new Map<
    Proposal,
    { table: TableFacts; key: WantedKey | null; index: IndexFact }
  >()
  shape.blocks.forEach((raw, blockIndex) => {
    const facts = raw.tables.map((_, i) => tables.resolve(blockIndex, i))
    const { block, converted } = placed(raw, facts)
    if (block.offset && worth && perCall.blocks >= L.minBlocksPerCall) {
      propose({
        rule: 'large_offset',
        confidence: 'possible',
        object: null,
        message:
          'The statement skips rows with OFFSET: PostgreSQL reads and throws away every skipped row, so late pages get slower and slower.',
        remediation:
          'Page by the last value seen instead (WHERE sort_column < last_value ORDER BY sort_column LIMIT n). That is a change in the application.',
        evidence: { ...measured },
        price: ['A change in the application; jumping to page n is no longer possible.'],
        sql: null,
        rollbackSql: null,
      })
    }
    facts.forEach((table, tableIndex) => {
      if (table === undefined) return
      const name = label(table)
      if (!seen.has(name)) {
        seen.add(name)
        health(table, name, propose, measured, worth && perCall.blocks >= L.minBlocksPerCall)
        if (table.rowSecurity) {
          note(
            'row_security',
            name,
            'Row security adds conditions to this table that the statement text does not show. An index may need the columns of the policies first.',
          )
        }
      }
      if (!worth) return
      if (table.pages < L.smallTablePages) {
        note(
          'small_table',
          name,
          `The table has ${number(table.pages)} pages (${bytesLabel(table.pages * PAGE)}). Reading it whole is as fast as an index.`,
        )
        return
      }
      if (perCall.blocks < L.minBlocksPerCall) {
        note(
          'reads_little',
          null,
          `One call reads ${number(perCall.blocks)} pages on average. An index would hardly reduce that.`,
        )
        return
      }
      for (const c of converted.filter((u) => u.table === tableIndex)) {
        note(
          'value_converted',
          `${name} (${displayIdent(clip(c.column, 63))})`,
          `The column is compared with a value that is converted to another type or collation (the column is ${clip(table.columns.get(c.column)?.type ?? 'unknown', 63)}). PostgreSQL may convert every row then, and no index on the column helps. Pass the value in the column's own type.`,
        )
      }
      indexFor(block, tableIndex, table, name, facts)
    })
  })

  function indexFor(
    block: QueryBlock,
    tableIndex: number,
    table: TableFacts,
    name: string,
    facts: Facts,
  ): void {
    const reachedBy = joinedByUnique(block, tableIndex, table, facts)
    if (reachedBy !== undefined) {
      note(
        'index_exists',
        name,
        `The join can find the row through the unique index ${displayIdent(clip(reachedBy.name, 63))}. Another index on this table would hardly help.`,
      )
      return
    }
    const wanted = wantedKey(block, tableIndex, table, facts)
    // The rows of the statement are this table's only without a join or a subquery around it.
    const alone = block.main && block.tables.length === 1 && !block.otherSources
    const share = table.rows > 0 ? perCall.rows / table.rows : 0
    const asked = [...block.conditions, ...block.functions, ...block.patterns]
    if (
      alone &&
      !block.limit &&
      !block.grouped &&
      share > L.maxRowShare &&
      asked.some((u) => u.table === tableIndex)
    ) {
      note(
        'reads_most_rows',
        name,
        `One call returns about ${Math.round(Math.min(1, share) * 100)} % of the rows. Reading the table is cheaper than an index then.`,
      )
      return
    }
    // At most one row is left to compare with anything else.
    const single = oneRow(table, conditionsOf(block, tableIndex, table)('equal')) !== undefined
    let combined = false
    for (const f of single ? [] : block.functions) {
      if (f.table === tableIndex && functionOn(f, table, name, block, wanted, alone)) {
        combined = true
      }
    }
    for (const p of single ? [] : block.patterns) {
      if (p.table !== tableIndex) continue
      const search = table.indexes.find(
        (i) => i.valid && (i.method === 'gin' || i.method === 'gist') && i.keys.includes(p.column),
      )
      if (search !== undefined) {
        note(
          'index_exists',
          `${name} (${displayIdent(clip(p.column, 63))})`,
          `The index ${displayIdent(clip(search.name, 63))} may answer the text search already. Look at the plan with EXPLAIN.`,
        )
        continue
      }
      propose({
        rule: 'pattern_search',
        confidence: 'possible',
        object: `${name} (${displayIdent(clip(p.column, 63))})`,
        message:
          'The statement searches text with LIKE. A plain index cannot answer a pattern that starts with a wildcard, and the statistics do not keep the pattern.',
        remediation:
          'If the search looks inside the text, a trigram index (extension pg_trgm, GIN) can answer it. It is large and slows down writes, so compare its use afterwards.',
        evidence: { ...measured },
        price: ['A trigram index is often as large as the column itself.'],
        sql: null,
        rollbackSql: null,
      })
    }
    if (block.or) {
      note(
        'or_condition',
        name,
        'A condition holds only on one side of an OR. Each side needs its own index, so none is proposed from the text alone.',
      )
    }
    // The index on the expression starts with the same columns.
    if (combined) return
    const key = { ...wanted, equal: wanted.equal.slice(0, MAX_EQUAL) }
    const columns = [...key.equal, ...key.rest.map((r) => r.column)]
    if (columns.length === 0) {
      if (!block.or && block.functions.length === 0 && block.patterns.length === 0) {
        note(
          'no_usable_condition',
          name,
          block.filtered
            ? 'The rules found no condition on this table that a plain index could answer. One they cannot read (a subquery, a pair of columns, an expression) does not count.'
            : 'The statement reads the whole table: it has no condition that narrows it.',
        )
      }
      return
    }
    const serving = servingIndex(table, wanted.equal, key.rest)
    if (serving !== undefined) {
      note(
        'index_exists',
        name,
        `The index ${displayIdent(clip(serving.name, 63))} already has the right columns (${columnsLabel(columns)}). Look at the plan with EXPLAIN to see whether it is used and where the time goes.`,
      )
      return
    }
    const part = servingIndex(table, wanted.equal, key.rest, (i) => i.valid && i.partial)
    if (part !== undefined) {
      note(
        'partial_index',
        name,
        `The index ${displayIdent(clip(part.name, 63))} has the right columns (${columnsLabel(columns)}) but covers only the rows of its own condition. Look at the plan with EXPLAIN to see whether the statement uses it.`,
      )
      return
    }
    const related = table.indexes.find(
      (i) =>
        i.valid &&
        !i.partial &&
        (i.method === 'btree' || i.method === 'hash') &&
        typeof i.keys[0] === 'string' &&
        (i.keys[0] === columns[0] || wanted.equal.includes(i.keys[0])),
    )
    const broken = servingIndex(table, wanted.equal, key.rest, (i) => !i.valid && !i.partial)
    // With a LIMIT the rows returned say nothing about the rows that match, unless
    // the index gives the order; a sum over many rows returns one.
    const sorts = key.rest.some((r) => r.sorts)
    const leftOver = asked.some(
      (u) => u.table === null || (u.table === tableIndex && !columns.includes(u.column)),
    )
    const evident =
      alone &&
      !block.grouped &&
      !block.unread &&
      !leftOver &&
      block.functions.length + block.patterns.length === 0 &&
      (!block.limit || sorts)
    const size = estimatedIndexBytes(table, columns)
    const on = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`
    const keys = [
      ...key.equal.map((c) => quoteIdent(c)),
      ...key.rest.map(
        (r) =>
          `${quoteIdent(r.column)}${r.descending ? ' DESC' : ''}${r.nulls === 'default' ? '' : ` NULLS ${r.nulls.toUpperCase()}`}`,
      ),
    ]
    const parts = [
      ...key.equal,
      ...key.rest.map(
        (r) =>
          `${r.column}${r.descending ? '_desc' : ''}${r.nulls === 'default' ? '' : `_nulls_${r.nulls}`}`,
      ),
    ]
    const idx = indexName(table, parts, keys)
    const partitioned = table.kind === 'partitioned'
    const p: Proposal = {
      rule: 'missing_index',
      confidence:
        evident && !key.joined && related === undefined && !table.rowSecurity
          ? 'likely'
          : 'possible',
      object: name,
      message: `One call reads ${number(perCall.blocks)} pages to return ${rowsLabel(perCall.rows)}, and ${related === undefined ? 'no index starts with' : `the index ${displayIdent(clip(related.name, 63))} has only a part of`} the columns the statement asks for (${columnsLabel(columns)}).`,
      remediation: partitioned
        ? 'Create the index on every partition with CONCURRENTLY first, then on the partitioned table. That is more than one step, so no draft is made here.'
        : `Create the index through a migration, then compare the mean time in the history of this statement. ${UNKNOWN_VALUES}${broken === undefined ? '' : ` The invalid index ${displayIdent(clip(broken.name, 63))} is left from a build that failed: drop it first.`}`,
      evidence: {
        ...measured,
        tableRows: Math.round(table.rows),
        tablePages: table.pages,
        columns: columnsLabel(columns),
        relatedIndex: related === undefined ? null : clip(related.name, 63),
      },
      price: indexPrice(table, columns, size),
      sql: partitioned
        ? null
        : `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(idx)}\n  ON ${on} (${keys.join(', ')});`,
      rollbackSql: partitioned
        ? null
        : `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(table.schema)}.${quoteIdent(idx)};`,
    }
    if (propose(p)) {
      proposed.set(p, {
        table,
        key: { ...wanted, rest: key.rest },
        index: {
          ...NEW_INDEX,
          name: idx,
          keys: columns,
          plainOrder: columns.map(() => true),
          order: [
            ...key.equal.map(() => ({ descending: false, nullsFirst: false })),
            ...key.rest.map((r) => ({
              descending: r.descending,
              nullsFirst: r.nulls === 'default' ? r.descending : r.nulls === 'first',
            })),
          ],
        },
      })
    }
  }

  /** Whether an index on the expression was proposed or exists, with the equality columns in it. */
  function functionOn(
    f: FunctionUse,
    table: TableFacts,
    name: string,
    block: QueryBlock,
    wanted: WantedKey,
    alone: boolean,
  ): boolean {
    const column = table.columns.get(f.column)
    if (column === undefined) return false
    const object = `${name} (${displayIdent(clip(f.column, 63))})`
    const indexable =
      IMMUTABLE_TEXT_FUNCTIONS.has(f.fn) && TEXT_TYPES.has(column.type) && column.sortable
    if (indexable) {
      const whole = (i: IndexFact) => i.valid && !i.partial
      if (expressionIndex(table, f.fn, f.column, wanted.equal, whole) !== undefined) {
        note(
          'index_exists',
          object,
          `An index on ${f.fn}(${displayIdent(clip(f.column, 63))}) already exists.`,
        )
        return true
      }
      const some = (i: IndexFact) => i.valid && i.partial
      const part = expressionIndex(table, f.fn, f.column, wanted.equal, some)
      if (part !== undefined) {
        note(
          'partial_index',
          object,
          `The index ${displayIdent(clip(part.name, 63))} is on ${f.fn}(${displayIdent(clip(f.column, 63))}) but covers only the rows of its own condition. Look at the plan with EXPLAIN to see whether the statement uses it.`,
        )
        return true
      }
    }
    const near = mentions(table, f.column)
    if (!indexable && near !== undefined) {
      note(
        'index_exists',
        object,
        `The index ${displayIdent(clip(near.name, 63))} is on an expression of this column and may fit already. Look at the plan with EXPLAIN.`,
      )
      return false
    }
    if (!indexable || table.kind === 'partitioned') {
      propose({
        rule: 'function_on_column',
        confidence: 'possible',
        object,
        message: `The condition wraps the column in ${displayIdent(clip(f.fn, 63))}. An index on the plain column cannot answer it.`,
        remediation: !f.fn.startsWith('::')
          ? `Compare the plain column instead${column.sortable ? ', or create an index on the same expression if the function is IMMUTABLE' : ''}.`
          : !/^(timestamp|date)/.test(column.type)
            ? `Compare the plain column with a value of its own type (${clip(column.type, 63)}) instead. That is a change in the application.`
            : 'Compare the plain column with a range instead (for a day: column >= day AND column < next day). That is a change in the application.',
        evidence: { ...measured, columnType: clip(column.type, 63) },
        price: ['A change in the application.'],
        sql: null,
        rollbackSql: null,
      })
      return false
    }
    // Without a join's column: from which side the join starts is not known, and this side may be it.
    const equal = wanted.values.slice(0, MAX_EQUAL)
    const keys = [...equal.map((c) => quoteIdent(c)), `${f.fn}(${quoteIdent(f.column)})`]
    const shown = clip(
      [
        ...equal.map((c) => displayIdent(clip(c, 63))),
        `${f.fn}(${displayIdent(clip(f.column, 63))})`,
      ].join(', '),
      300,
    )
    const idx = indexName(table, [...equal, f.column, f.fn], keys)
    const p: Proposal = {
      rule: 'expression_index',
      confidence:
        alone &&
        !table.rowSecurity &&
        !block.grouped &&
        !block.limit &&
        !block.unread &&
        block.conditions.length + block.functions.length + block.patterns.length === 1
          ? 'likely'
          : 'possible',
      object,
      message: `One call reads ${number(perCall.blocks)} pages. The condition compares ${f.fn}(${displayIdent(clip(f.column, 63))}), and an index on the plain column cannot answer that.`,
      remediation: `Create an index on the same expression through a migration, then compare the mean time in the history of this statement. ${UNKNOWN_VALUES}`,
      evidence: {
        ...measured,
        tableRows: Math.round(table.rows),
        tablePages: table.pages,
        columns: shown,
      },
      price: indexPrice(
        table,
        [...equal, f.column],
        estimatedIndexBytes(table, [...equal, f.column]),
      ),
      sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(idx)}\n  ON ${quoteIdent(table.schema)}.${quoteIdent(table.name)} (${keys.join(', ')});`,
      rollbackSql: `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(table.schema)}.${quoteIdent(idx)};`,
    }
    if (propose(p)) {
      const all = [...equal, null]
      const index = {
        ...NEW_INDEX,
        name: idx,
        keys: all,
        plainOrder: all.map(() => true),
        order: all.map(() => ({ descending: false, nullsFirst: false })),
      }
      proposed.set(p, { table, key: null, index })
    }
    return true
  }

  // From the last to the first: an index another proposal covers is one too many.
  for (const [p, { table, key }] of [...proposed].reverse()) {
    if (key === null) continue
    const others = [...proposed]
      .filter(([q, o]) => q !== p && proposals.includes(q) && label(o.table) === label(table))
      .map(([, o]) => o.index)
    if (servingIndex({ ...table, indexes: others }, key.equal, key.rest) !== undefined) {
      proposals.splice(proposals.indexOf(p), 1)
    }
  }

  if (worth && perCall.rows >= L.manyRows && shape.kind === 'select') {
    propose({
      rule: 'many_rows',
      confidence: 'possible',
      object: null,
      message: `One call returns ${number(perCall.rows)} rows on average.`,
      remediation:
        'Ask for fewer rows (LIMIT and paging) or let PostgreSQL add them up, if the application does not need every row.',
      evidence: { ...measured },
      price: ['A change in the application.'],
      sql: null,
      rollbackSql: null,
    })
  }
  if (worth && perDay >= L.manyCallsPerDay && perCall.ms < L.fastCallMs) {
    propose({
      rule: 'many_calls',
      confidence: 'possible',
      object: null,
      message: `One call is fast (${measured.meanTimeMs} ms), but it runs ${number(perDay)} times a day.`,
      remediation:
        'Fetch several rows with one call (WHERE id = ANY(…)) or keep the answer in the application for a short time.',
      evidence: { ...measured },
      price: ['A change in the application; a kept answer can be a little old.'],
      sql: null,
      rollbackSql: null,
    })
  }
  if (proposals.length > L.maxProposals) {
    note('too_much', null, `Only the first ${L.maxProposals} proposals are shown.`)
  }
  return { proposals: proposals.slice(0, L.maxProposals), notes }
}

function indexPrice(table: TableFacts, columns: readonly string[], bytes: number): string[] {
  const long = columns.filter((c) => table.columns.get(c)?.unbounded === true)
  return [
    `About ${bytesLabel(bytes)} of disk (an estimate from ${number(Math.max(table.rows, table.liveRows))} rows and the column types).`,
    table.writesPerDay === null
      ? 'Every insert, and every update of an indexed column, maintains one more index.'
      : `Every write maintains one more index: about ${number(table.writesPerDay)} rows are written a day.`,
    'Building it reads the table twice and waits for older transactions. Reads and writes go on meanwhile.',
    ...(long.length === 0
      ? []
      : [
          `A value above about 2,700 bytes cannot be indexed (${columnsLabel(long)}): the build fails when there is one, and later writes of one fail too.`,
        ]),
  ]
}

/** A lower scale factor as SQL, when that is what holds the automatic run back. */
function sooner(
  table: TableFacts,
  on: string,
  name: string,
  scale: ScaleFactor,
  what: string,
): Pick<Proposal, 'remediation' | 'sql' | 'rollbackSql'> {
  const lower = ADVICE_LIMITS.scaleFactor
  const nothing = { sql: null, rollbackSql: null }
  if (!table.autovacuum.on) {
    return {
      ...nothing,
      remediation: `Autovacuum is switched off for this table or the whole server. Switch it on again, or ${what} the table on a schedule.`,
    }
  }
  if (scale.value <= lower || scale.ofTable) {
    return {
      ...nothing,
      remediation: `The scale factor is ${scale.value}${scale.ofTable ? ', chosen for this table' : ''}. If the automatic run does not come, look whether it is cancelled by locks or has too few workers.`,
    }
  }
  return {
    remediation: `Let PostgreSQL ${what} the table sooner: a scale factor of ${lower} instead of ${scale.value} makes the automatic run start earlier.`,
    sql: `ALTER TABLE ${on} SET (${name} = ${lower});`,
    rollbackSql: `ALTER TABLE ${on} RESET (${name});`,
  }
}

/** What the table itself is missing, whatever the statement asks. */
function health(
  table: TableFacts,
  name: string,
  propose: (p: Proposal) => boolean,
  measured: Readonly<Record<string, number>>,
  worth: boolean,
): void {
  const L = ADVICE_LIMITS
  const live = Math.max(table.liveRows, table.rows)
  if (!worth || table.kind === 'partitioned' || live < L.minRows) return
  const on = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`
  if (!table.analyzed || table.changedSinceAnalyze > live * L.staleShare) {
    propose({
      rule: 'stale_statistics',
      confidence: 'possible',
      object: name,
      message: table.analyzed
        ? `${number(table.changedSinceAnalyze)} rows changed since the table was last analyzed (${number(live)} rows). PostgreSQL plans with old numbers.`
        : 'The table was never analyzed since its statistics were reset. PostgreSQL may plan with old or missing numbers.',
      evidence: { ...measured, tableRows: live, changedSinceAnalyze: table.changedSinceAnalyze },
      price: ['The automatic run reads a sample of the table more often.'],
      ...sooner(
        table,
        on,
        'autovacuum_analyze_scale_factor',
        table.autovacuum.analyzeScale,
        'analyze',
      ),
    })
  }
  if (table.deadRows > L.minRows && table.deadRows > live * L.staleShare) {
    const clean = sooner(
      table,
      on,
      'autovacuum_vacuum_scale_factor',
      table.autovacuum.vacuumScale,
      'vacuum',
    )
    propose({
      rule: 'dead_rows',
      confidence: 'possible',
      object: name,
      message: `The table holds ${number(table.deadRows)} dead rows next to ${number(live)} live ones. Every read passes over them.`,
      evidence: { ...measured, tableRows: live, deadRows: table.deadRows },
      price: ['The clean-up runs more often and reads and writes a little each time.'],
      ...clean,
      remediation: `${clean.remediation} If the number does not fall afterwards, look for a session that has been open for a long time: it keeps dead rows alive.`,
    })
  }
}
