import { lex } from './lexer.ts'
import type { SupportedMajor } from './majors.ts'
import { type JsonNode, names, nodeType, parsePlpgsql, parseWith, walk } from './parse.ts'
import { isQuietInStoredCode } from './quiet-functions.ts'

/**
 * Whether the code a database already keeps can do more than the statement that sets it off says
 * ([analysis.md §2](../../../../exponetdb-docs/04-migrations/analysis.md)). A trigger, a default
 * or a view is quiet only when everything it runs is proven to change or delete no row that is
 * there: built-in functions of a list, functions of a trusted extension, and SQL and PL/pgSQL
 * functions whose whole body only reads, computes and adds rows. Everything else is loud.
 *
 * Judged when it is asked for: a file that adds no row and reads nothing costs nothing here.
 */
export interface Named {
  readonly schema: string
  readonly name: string
}

export interface StoredItem {
  readonly kind:
    | 'default'
    | 'generated'
    | 'check'
    | 'index'
    | 'statistics'
    | 'partition key'
    | 'policy'
    /** A policy of a table without row level security. */
    | 'idle policy'
    | 'rule'
    | 'trigger'
  readonly schema: string
  readonly relation: string
  readonly name: string
  /** An expression, or the definition of a trigger; null: not read. */
  readonly text: string | null
  readonly function: Named | null
}

/** What stored-code.ts reads; every name in a text outside `pg_catalog` carries its schema. */
export interface StoredCodeCatalog {
  /** The names of all functions of `pg_catalog`, which is searched first. */
  readonly builtins: ReadonlySet<string>
  readonly functions: readonly (Named & {
    readonly language: string
    readonly source: string
    readonly definition: string | null
    /** Has a parameter that a whole row fits: `t.f` can be a call. */
    readonly takesRow: boolean
    /** The extension it is from. */
    readonly extension: string | null
  })[]
  readonly relations: readonly (Named & {
    /** The query of a view; a materialized view only runs its query when it is refreshed. */
    readonly query: string | null
    readonly children: readonly Named[]
  })[]
  readonly items: readonly StoredItem[]
  /** What can run wherever a value is made, compared or converted (a domain, a cast, …). */
  readonly values: readonly {
    readonly kind: string
    readonly name: string
    readonly text: string | null
    readonly function: Named | null
  }[]
}

/**
 * How a statement touches a relation: it adds rows, is only planned to change them, checks the
 * rows that are there, builds an index or statistics from them, reads it, or puts its policies in
 * force. A row added to a partition passes the keys of the tables above it (`above`), and a new trigger
 * of theirs comes down to it (`above insert`), a new index too (`above rebuild`). A policy
 * counts for every use: `RETURNING`, a conflict and a row lock ask others than the command's own.
 */
export type RelationUse =
  | 'insert'
  | 'plan'
  | 'check'
  | 'rebuild'
  | 'read'
  | 'policies'
  | 'above'
  | 'above insert'
  | 'above rebuild'

const PLANNED = [
  'default',
  'generated',
  'check',
  'index',
  'partition key',
  'policy',
  'rule',
] as const

const RUNS: Readonly<Record<RelationUse, ReadonlySet<StoredItem['kind']>>> = {
  insert: new Set([...PLANNED, 'trigger']),
  plan: new Set(PLANNED),
  check: new Set(['generated', 'check', 'partition key']),
  rebuild: new Set(['generated', 'index', 'statistics']),
  read: new Set(['policy']),
  policies: new Set(['policy', 'idle policy']),
  above: new Set(['partition key']),
  'above insert': new Set(['partition key']),
  'above rebuild': new Set(),
}

/** For which uses the code a file of the plan gives to a relation counts. */
const RUNS_ADDED: Readonly<
  Record<'insert' | 'table' | 'read' | 'index' | 'statistics', ReadonlySet<RelationUse>>
> = {
  insert: new Set(['insert', 'above insert']),
  table: new Set(['insert', 'plan', 'check', 'rebuild', 'above', 'above insert']),
  index: new Set(['insert', 'plan', 'rebuild', 'above', 'above insert', 'above rebuild']),
  statistics: new Set(['rebuild']),
  read: new Set(['insert', 'plan', 'read', 'policies']),
}

/**
 * Extensions whose functions in C only compute, or announce (tcn). Not `tablefunc`, which runs the
 * SQL it is given, nor `lo`, which deletes large objects.
 */
const QUIET_EXTENSIONS = new Set(
  (
    'btree_gin btree_gist citext cube dict_int dict_xsyn earthdistance fuzzystrmatch hstore ' +
    'intarray isn ltree moddatetime pg_trgm pgcrypto seg tcn tsm_system_rows tsm_system_time unaccent ' +
    'uuid-ossp vector'
  ).split(' '),
)

/** What a quiet PL/pgSQL body is made of; no dynamic SQL, cursor, CALL or transaction control. */
const PLPGSQL_NODES = new Set(
  (
    'function rec var row recfield type expr stmt_block exception_block exception condition ' +
    'stmt_assign stmt_if if_elsif stmt_case case_when stmt_loop stmt_while stmt_fori stmt_fors ' +
    'stmt_foreach_a stmt_exit stmt_return stmt_return_next stmt_return_query stmt_raise ' +
    'raise_option stmt_assert stmt_execsql stmt_perform stmt_getdiag diag_item'
  )
    .split(' ')
    .map((n) => `PLpgSQL_${n}`),
)

/** Statements a quiet body may run; an INSERT is judged by its table. */
const QUIET_STATEMENTS = new Set(['SelectStmt', 'InsertStmt', 'ReturnStmt'])

/** How the tables above a partition count for what happens to it. */
const ABOVE: Readonly<Partial<Record<RelationUse, RelationUse>>> = {
  insert: 'above insert',
  plan: 'above',
  check: 'above',
  rebuild: 'above rebuild',
}
const UPWARD: ReadonlySet<RelationUse> = new Set(Object.values(ABOVE))

export type AddedKind = keyof typeof RUNS_ADDED

export type Ref = { readonly schema: string | null; readonly name: string }
const key = (n: Named) => `${n.schema}\u0000${n.name}`

/** `$user` is the schema named like the role: any can be meant. */
const inPath = (schema: string, searchPath: readonly string[]) =>
  searchPath.includes(schema) || searchPath.includes('$user')

function group<T>(items: readonly T[], by: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    const k = by(item)
    const at = out.get(k)
    if (at === undefined) out.set(k, [item])
    else at.push(item)
  }
  return out
}

function refOf(value: unknown): Ref | null {
  const body = (nodeType(value)?.body ?? value) as JsonNode | undefined
  const name = body?.['relname']
  if (typeof name !== 'string') return null
  const schema = body?.['schemaname']
  return { schema: typeof schema === 'string' ? schema : null, name }
}

function nameOf(value: unknown): Ref | null {
  const parts = names(value)
  const name = parts?.[parts.length - 1]
  return parts === undefined || name === undefined
    ? null
    : { schema: parts.length > 1 ? (parts[parts.length - 2] ?? null) : null, name }
}

/**
 * Every relation a tree reads. The name of a WITH query is among them: inside that query, for one,
 * it means the table or view of the same name.
 */
export function relationsRead(tree: unknown): Ref[] {
  const read: Ref[] = []
  walk(tree, (type, node) => {
    const ref = type === 'RangeVar' ? refOf(node) : null
    if (ref !== null) read.push(ref)
    return undefined
  })
  return read
}

/** Calls `visit` for every field of a tree: a field of a fixed type carries no name of its type. */
function eachField(tree: unknown, visit: (field: string, value: unknown) => void): void {
  if (typeof tree !== 'object' || tree === null) return
  for (const [field, value] of Object.entries(tree)) {
    if (!Array.isArray(tree)) visit(field, value)
    eachField(value, visit)
  }
}

/** The tokens of a text without space and comments, each with what it says. */
function tokensOf(source: string): { text: string; word: string; start: number; end: number }[] {
  return lex(source).flatMap((t) => {
    if (t.kind === 'space' || t.kind === 'comment') return []
    const text = source.slice(t.start, t.end)
    return [
      { text, word: t.kind === 'ident' ? text.toLowerCase() : '', start: t.start, end: t.end },
    ]
  })
}

/** `target := value` → both; the target can carry subscripts that are expressions themselves. */
function assignment(source: string): readonly [string, string] | null {
  const tokens = tokensOf(source)
  let depth = 0
  for (const [i, t] of tokens.entries()) {
    if (/^[([]$/.test(t.text)) depth++
    else if (/^[)\]]$/.test(t.text)) depth--
    if (depth !== 0) continue
    const apart = t.text === ':' && tokens[i + 1]?.text === '='
    if (apart || t.text === ':=' || t.text === '=') {
      return [source.slice(0, t.start), source.slice(apart ? tokens[i + 1]?.end : t.end)]
    }
  }
  return null
}

/**
 * The `search_path` a function sets for itself; null when it has none, or one that depends on who
 * calls it.
 */
function fixedPath(created: JsonNode): readonly string[] | null {
  const options = Array.isArray(created['options']) ? created['options'] : []
  let path: readonly string[] | null = null
  for (const o of options) {
    const set = nodeType(nodeType(o)?.body['arg'])
    if (set?.type !== 'VariableSetStmt' || set.body['name'] !== 'search_path') continue
    const args = Array.isArray(set.body['args']) ? set.body['args'] : []
    const names = args.map((a) => {
      const text = (nodeType(a)?.body['sval'] as JsonNode | undefined)?.['sval']
      return typeof text === 'string' ? text : ''
    })
    path = names.length === 0 || names.includes('$user') ? null : names
  }
  return path
}

/**
 * The expressions a PL/pgSQL body gives its variables where it declares them. The tree leaves out
 * those of records.
 */
function declaredValues(source: string): string[] {
  const tokens = tokensOf(source)
  const text = (i: number) => tokens[i]?.text ?? ''
  const word = (i: number) => tokens[i]?.word ?? ''
  const out: string[] = []
  let declaring = false
  let from = -1
  for (let i = 0; i < tokens.length; i++) {
    if (word(i) === 'declare') declaring = true
    // Not a type or a function of that name.
    else if (word(i) === 'begin' && /^(?:;|>|declare|)$/i.test(text(i - 1))) declaring = false
    if (!declaring) continue
    if (from < 0 && (word(i) === 'default' || /^:?=$/.test(text(i)))) from = i + 1
    else if (from < 0 && text(i) === ':' && text(i + 1) === '=') from = ++i + 1
    else if (from >= 0 && text(i) === ';') {
      out.push(source.slice(tokens[from]?.start ?? 0, tokens[i]?.start))
      from = -1
    }
  }
  // Cut off: what it is stays open.
  if (from >= 0) out.push(source.slice(tokens[from]?.start ?? 0))
  return out
}

/** The tables that code reads, and those it adds rows to. */
export interface CodeReach {
  readonly reads: readonly Named[]
  readonly adds: readonly Named[]
}

export class StoredCode {
  readonly #major: SupportedMajor
  readonly #catalog: StoredCodeCatalog
  readonly #functions: Map<string, StoredCodeCatalog['functions'][number][]>
  readonly #relations: Map<string, StoredCodeCatalog['relations'][number][]>
  readonly #items: Map<string, StoredItem[]>
  readonly #parents: Map<string, Named[]>
  /** Names a file of the plan gives to another function: what it does is not followed. */
  readonly #renamed = new Set<string>()
  /** Relations of the plan's files → those they are made of, renamed from or attached to them. */
  readonly #linked = new Map<string, { schema: string | null; name: string }[]>()
  /** Relations of the plan's files → the triggers, defaults, checks, … a file gives them. */
  readonly #added = new Map<
    string,
    { schema: string | null; kind: AddedKind; loud: () => boolean }[]
  >()
  /** Tables → the partitions a file creates or attaches: what goes to them goes on to these. */
  readonly #below = new Map<string, Ref[]>()
  #indexRenamed = false
  #values: readonly string[] | undefined
  #anywhere = new Map<RelationUse, string[]>()
  #runs = new Map<string, string[]>()
  /** The names an answer that is kept has looked at. */
  readonly #asked = new Set<string>()
  /** Settled answers. */
  #judged = new Map<string, boolean>()
  /** Being worked out, by depth, and quiet as long as those they lead back to turn out quiet. */
  readonly #open = new Map<string, number>()
  readonly #provisional = new Map<string, number>()
  /** The lowest depth the answer being worked out leads back to. */
  #leadsBack = Number.POSITIVE_INFINITY

  constructor(major: SupportedMajor, catalog: StoredCodeCatalog) {
    this.#major = major
    this.#catalog = catalog
    this.#functions = group(catalog.functions, (f) => f.name)
    this.#relations = group(catalog.relations, (r) => r.name)
    this.#items = group(catalog.items, (i) => key({ schema: i.schema, name: i.relation }))
    this.#parents = new Map()
    for (const r of catalog.relations) {
      for (const c of r.children) {
        this.#parents.set(key(c), [...(this.#parents.get(key(c)) ?? []), r])
      }
    }
  }

  // ----- what the files of the plan change -----

  /** A function a file creates counts beside those of that name that are there. */
  addFunction(created: StoredCodeCatalog['functions'][number]): void {
    const at = this.#functions.get(created.name)
    if (at === undefined) this.#functions.set(created.name, [created])
    else at.push(created)
    if (at === undefined || this.#functionLoud(created)) this.#forget()
  }

  /**
   * A file gives `relation` code of its own. Whether it is loud is asked each time: a later file
   * can replace what it calls.
   */
  addCode(relation: Ref, kind: AddedKind, loud: () => boolean): void {
    const at = this.#added.get(relation.name) ?? []
    at.push({ schema: relation.schema, kind, loud })
    this.#added.set(relation.name, at)
    if (loud()) this.#forget()
  }

  renameFunction(name: string): void {
    this.#renamed.add(name)
    this.#forget()
  }

  renameIndex(): void {
    this.#indexRenamed = true
  }

  /**
   * `relation` runs what `source` runs: renamed, copied, a partition or a view of it. Answers
   * whether that is something: only then an answer given before can change.
   */
  link(relation: Ref, source: Ref): boolean {
    const at = this.#linked.get(relation.name)
    if (at === undefined) this.#linked.set(relation.name, [source])
    else at.push(source)
    return this.#bringsCode(relation, source)
  }

  /** Rows added to `table` go on to a partition: a new one has nothing of its own yet. */
  partition(table: Ref, partition: Ref, fresh: boolean): boolean {
    const at = this.#below.get(table.name)
    if (at === undefined) this.#below.set(table.name, [partition])
    else at.push(partition)
    return !fresh && this.#bringsCode(table, partition)
  }

  #bringsCode(relation: Ref, source: Ref): boolean {
    const loud = (['insert', 'read', 'rebuild'] as const).some((u) => this.#relationLoud(source, u))
    if (loud && this.#asked.has(relation.name)) this.#forget()
    return loud
  }

  #forget(): void {
    this.#judged = new Map()
    this.#values = undefined
    this.#anywhere = new Map()
    this.#runs = new Map()
    this.#asked.clear()
  }

  // ----- what a statement asks -----

  /** What of `relation` runs with this use and is not proven quiet, by name; at most five. */
  runs(relation: Ref, use: RelationUse, searchPath: readonly string[]): string[] {
    const id = JSON.stringify([relation.schema, relation.name, use, searchPath])
    const known = this.#runs.get(id)
    if (known !== undefined) return known
    const found = new Set<string>()
    this.#collect(relation, use, searchPath, found, new Set())
    const out = [...found].slice(0, 5)
    // While something is being worked out, what leads back to it is not settled.
    if (this.#open.size === 0) this.#runs.set(id, out)
    return out
  }

  /** The same for every relation: a command that names none. */
  runsAnywhere(use: RelationUse): string[] {
    const known = this.#anywhere.get(use)
    if (known !== undefined) return known
    const out = new Set<string>()
    const names = new Set([...this.#added.keys(), ...this.#linked.keys()])
    const ofPlan = [...names].map((name) => ({ schema: null, name }))
    for (const r of [...ofPlan, ...this.#catalog.relations]) {
      this.#collect(r, use, null, out, new Set())
      if (out.size >= 5) break
    }
    this.#anywhere.set(use, [...out])
    return [...out]
  }

  /** Whether an unqualified call of a built-in name can reach a loud function of the database. */
  overloaded(name: string, searchPath: readonly string[]): boolean {
    return (this.#functions.get(name) ?? []).some(
      (f) => inPath(f.schema, searchPath) && this.#functionLoud(f),
    )
  }

  /** Whether a function of that name does more than read, compute and add rows. */
  functionLoud(ref: Ref): boolean {
    return this.#namedLoud(ref)
  }

  /** Whether the expressions and queries in a tree do. */
  treeLoud(tree: unknown): boolean {
    return this.#treeLoud(tree)
  }

  itemLoud(item: StoredItem): boolean {
    return this.#itemLoud(item)
  }

  /** The same for an index by its own name, which goes with its table to another schema. */
  indexRuns(index: Ref): string[] {
    const named = this.#catalog.items.filter((i) => i.kind === 'index' && i.name === index.name)
    // An index without an expression is not in there either; one of the plan can have any name.
    if (this.#indexRenamed || named.length === 0) return this.runsAnywhere('rebuild')
    return named
      .filter((i) => this.#itemLoud(i))
      .map((i) => `index ${i.name} of ${i.schema}.${i.relation}`.slice(0, 200))
      .slice(0, 5)
  }

  /** Whether `t.name` can call a loud function with the row. */
  ofRow(name: string): boolean {
    return (this.#functions.get(name) ?? []).some((f) => f.takesRow && this.#functionLoud(f))
  }

  /**
   * What is not proven quiet and can run wherever a value is made, compared or converted. Which
   * expression sets it off is not followed: with one of these, any can.
   */
  get values(): readonly string[] {
    this.#values ??= this.#catalog.values
      .filter((v) =>
        v.function === null
          ? v.text === null || this.#expressionLoud(v.text)
          : this.#namedLoud(v.function),
      )
      .map((v) => `${v.kind} ${v.name}`.slice(0, 200))
      .slice(0, 5)
    return this.#values
  }

  // ----- judging -----

  /**
   * Functions, views and policies can lead back to each other. The way back adds nothing of its
   * own, so it counts as quiet; that answer is kept only once the one it leads back to is quiet.
   */
  #once(id: string, judge: () => boolean): boolean {
    const known = this.#judged.get(id)
    if (known !== undefined) return known
    const back = this.#open.get(id) ?? this.#provisional.get(id)
    if (back !== undefined) {
      this.#leadsBack = Math.min(this.#leadsBack, back)
      return false
    }
    const depth = this.#open.size
    const before = this.#provisional.size
    const outer = this.#leadsBack
    this.#leadsBack = Number.POSITIVE_INFINITY
    this.#open.set(id, depth)
    let loud: boolean | undefined
    try {
      loud = judge()
      return loud
    } finally {
      const lowest = this.#leadsBack
      this.#leadsBack = outer
      this.#open.delete(id)
      const onTheWay = [...this.#provisional.keys()].slice(before)
      if (loud === false && lowest < depth) {
        // Quiet only with one further out, and so is all that was worked out on the way.
        for (const other of onTheWay) {
          this.#provisional.set(other, Math.min(lowest, this.#provisional.get(other) ?? lowest))
        }
        this.#provisional.set(id, lowest)
        this.#leadsBack = Math.min(outer, lowest)
      } else {
        // Quiet with this one; asked again when it is loud or was not worked out.
        for (const other of onTheWay) {
          this.#provisional.delete(other)
          if (loud === false) this.#judged.set(other, false)
        }
        if (loud !== undefined) this.#judged.set(id, loud)
      }
    }
  }

  #collect(
    ref: Ref,
    use: RelationUse,
    searchPath: readonly string[] | null,
    out: Set<string>,
    seen: Set<string>,
    most = 5,
  ): void {
    this.#asked.add(ref.name)
    if (out.size >= most) return
    for (const [i, added] of (this.#added.get(ref.name) ?? []).entries()) {
      const same = added.schema === null || ref.schema === null || added.schema === ref.schema
      if (!same || !RUNS_ADDED[added.kind].has(use)) continue
      if (this.#once(`added\u0000${ref.name}\u0000${i}`, added.loud)) {
        out.add(`new code of ${ref.name}`.slice(0, 200))
      }
    }
    for (const r of this.#resolve(ref, searchPath)) {
      const id = `${use}\u0000${key(r)}\u0000`
      if (seen.has(id)) continue
      seen.add(id)
      const on = `${r.schema}.${r.name}`
      for (const item of this.#items.get(key(r)) ?? []) {
        if (RUNS[use].has(item.kind) && this.#itemLoud(item)) {
          out.add(`${item.kind}${item.name === '' ? '' : ` ${item.name}`} of ${on}`.slice(0, 200))
        }
      }
      if (r.query !== null) {
        // Its query runs for rows added through it too, for WITH CHECK OPTION.
        if (this.#textLoud(r.query)) out.add(`view ${on}`.slice(0, 200))
        if (use !== 'read') {
          for (const below of this.#readBy(r.query))
            this.#collect(below, use, null, out, seen, most)
        }
      }
      const above = UPWARD.has(use) ? use : ABOVE[use]
      if (above !== undefined) {
        for (const p of this.#parents.get(key(r)) ?? []) {
          this.#collect(p, above, null, out, seen, most)
        }
      }
      if (use !== 'read' && !UPWARD.has(use)) {
        for (const c of r.children) this.#collect(c, use, null, out, seen, most)
      }
    }
    const below = UPWARD.has(use) ? [] : (this.#below.get(ref.name) ?? [])
    for (const link of [...(this.#linked.get(ref.name) ?? []), ...below]) {
      if (out.size >= most) return
      const id = `${use}\u0000${link.schema ?? ''}\u0000${link.name}`
      if (seen.has(id)) continue
      seen.add(id)
      this.#collect(link, use, null, out, seen, most)
    }
  }

  /** The relations a name can mean; without a search path every one of that name. */
  #resolve(ref: Ref, searchPath: readonly string[] | null) {
    const all = this.#relations.get(ref.name) ?? []
    if (ref.schema !== null) return all.filter((r) => r.schema === ref.schema)
    if (searchPath === null) return all
    // Not only the first: a file of the plan can move that one away.
    return all.filter((r) => inPath(r.schema, searchPath))
  }

  #readBy(query: string): Ref[] {
    const parsed = parseWith(this.#major, query)
    return parsed.ok ? relationsRead(parsed.statements.map((s) => ({ [s.type]: s.node }))) : []
  }

  #itemLoud(item: StoredItem): boolean {
    return this.#once(
      `item\u0000${item.kind}\u0000${item.schema}\u0000${item.relation}\u0000${item.name}\u0000${item.text}`,
      () => {
        if (item.kind === 'rule' || item.text === null) return true
        if (item.kind !== 'trigger') return this.#expressionLoud(item.text)
        const trigger = parseWith(this.#major, item.text)
        const when = trigger.ok ? trigger.statements[0]?.node['whenClause'] : null
        return (
          !trigger.ok ||
          item.function === null ||
          this.#namedLoud(item.function) ||
          this.#treeLoud(when)
        )
      },
    )
  }

  /** Every function of that name: which one is meant depends on the arguments. */
  #namedLoud(ref: Ref): boolean {
    if (ref.schema === 'pg_catalog') return !isQuietInStoredCode(this.#major, ref.name)
    if (this.#renamed.has(ref.name)) return true
    const own = (this.#functions.get(ref.name) ?? []).filter(
      (f) => ref.schema === null || f.schema === ref.schema || f.schema === '',
    )
    if (own.some((f) => this.#functionLoud(f))) return true
    if (ref.schema === null && this.#catalog.builtins.has(ref.name)) {
      return !isQuietInStoredCode(this.#major, ref.name)
    }
    return own.length === 0
  }

  #functionLoud(f: StoredCodeCatalog['functions'][number]): boolean {
    if (this.#renamed.has(f.name)) return true
    // What an extension adds to a name like `sum` does the same for its own types.
    if (f.extension !== null && isQuietInStoredCode(this.#major, f.name)) return false
    if (f.definition === null) {
      return !(
        (f.extension !== null && QUIET_EXTENSIONS.has(f.extension)) ||
        // PostgreSQL makes these with every range type.
        (f.language === 'internal' && /^(?:multi)?range_constructor\d$/.test(f.source))
      )
    }
    const definition = f.definition
    return this.#once(`function\u0000${definition}`, () => {
      const created = parseWith(this.#major, definition)
      const node = created.ok ? created.statements[0]?.node : undefined
      // The defaults of its parameters run with a call that leaves them out.
      if (node === undefined || this.#treeLoud(node['parameters'])) {
        return true
      }
      if (f.language === 'sql') {
        return node['sql_body'] === undefined
          ? this.#textLoud(f.source)
          : this.#treeLoud(node['sql_body'])
      }
      return (
        f.language !== 'plpgsql' ||
        declaredValues(f.source).some((v) => this.#expressionLoud(v)) ||
        this.#plpgsqlLoud(definition)
      )
    })
  }

  #plpgsqlLoud(definition: string): boolean {
    const tree = parsePlpgsql(definition)
    if (tree === undefined) return true
    let loud = false
    walk(tree, (type, node) => {
      if (loud) return false
      if (!PLPGSQL_NODES.has(type) || node['dynquery'] !== undefined) loud = true
      if (type !== 'PLpgSQL_expr') return undefined
      const query = node['query']
      if (typeof query !== 'string') loud = true
      else if (Number(node['parseMode'] ?? 0) === 0) loud ||= this.#textLoud(query)
      else if (Number(node['parseMode']) <= 2) loud ||= this.#expressionLoud(query)
      else {
        const parts = assignment(query)
        loud ||= parts === null || parts.some((p) => this.#expressionLoud(p))
      }
      return undefined
    })
    return loud
  }

  #expressionLoud(expression: string): boolean {
    return this.#textLoud(`SELECT ${expression}`)
  }

  /** SQL statements, or a query; empty text runs nothing. */
  #textLoud(text: string): boolean {
    if (text.trim() === '') return false
    return this.#once(`text\u0000${text}`, () => {
      const parsed = parseWith(this.#major, text)
      if (!parsed.ok) return parsed.failure.kind !== 'empty'
      return this.#treeLoud(parsed.statements.map((s) => ({ [s.type]: s.node })))
    })
  }

  #treeLoud(tree: unknown): boolean {
    if (tree === undefined || tree === null) return false
    try {
      let loud = false
      walk(tree, (type, node) => {
        if (loud) return false
        loud = this.#nodeLoud(type, node)
        return undefined
      })
      // The part of a UNION that makes a table of its rows is no statement of its own.
      eachField(tree, (field) => {
        if (field === 'intoClause') loud = true
      })
      return loud || relationsRead(tree).some((r) => this.#relationLoud(r, 'read'))
    } catch (error) {
      // Nested too deep to look through.
      if (error instanceof RangeError) return true
      throw error
    }
  }

  // ----- which tables code that is quiet reads and adds rows to -----

  /**
   * What code that is not loud reads and where it adds rows, however far away: in functions, in
   * views, and in what runs with each row it adds. With `null` where something cannot be read.
   * Tables are named as they are, never by a view; one that is read counts with those above it.
   */
  reach(from: {
    /** Expressions; relations in them are left to `relations`. */
    readonly expressions?: unknown
    readonly relations?: readonly Ref[]
    readonly searchPath?: readonly string[]
    readonly items?: readonly StoredItem[]
    /** Every cast, operator and domain: which expression sets one off is not followed. */
    readonly values?: boolean
  }): CodeReach | null {
    const reads = new Map<string, Named>()
    const adds = new Map<string, Named>()
    const seen = new Set<string>()
    let opaque = false
    const text = (sql: string, path: readonly string[] | null = null): void => {
      if (sql.trim() === '') return
      const parsed = parseWith(this.#major, sql)
      if (!parsed.ok) opaque = true
      else {
        const tree = parsed.statements.map((s) => ({ [s.type]: s.node }))
        calls(tree, path)
        for (const ref of relationsRead(tree)) read(ref, path)
      }
    }
    const run = (ref: Ref): void => {
      for (const f of this.#functions.get(ref.name) ?? []) {
        if (ref.schema !== null && f.schema !== ref.schema && f.schema !== '') continue
        if (f.definition === null || seen.has(f.definition)) continue
        seen.add(f.definition)
        const created = parseWith(this.#major, f.definition)
        const node = created.ok ? created.statements[0]?.node : undefined
        if (node === undefined) {
          opaque = true
          continue
        }
        const path = fixedPath(node)
        calls([node['parameters'], node['sql_body']])
        for (const r of relationsRead([node['parameters'], node['sql_body']])) read(r, null)
        if (f.language === 'sql') {
          if (node['sql_body'] === undefined) text(f.source, path)
          continue
        }
        for (const v of declaredValues(f.source)) text(`SELECT ${v}`, path)
        const tree = parsePlpgsql(f.definition)
        if (tree === undefined) opaque = true
        walk(tree, (type, expr) => {
          if (type !== 'PLpgSQL_expr') return undefined
          const query = expr['query']
          const mode = Number(expr['parseMode'] ?? 0)
          if (typeof query !== 'string') opaque = true
          else if (mode === 0) text(query, path)
          else if (mode <= 2) text(`SELECT ${query}`, path)
          else for (const p of assignment(query) ?? [query]) text(`SELECT ${p}`, path)
          return undefined
        })
      }
    }
    const item = (i: StoredItem): void => {
      if (i.function !== null) run(i.function)
      if (i.text === null) return
      if (i.kind !== 'trigger') text(`SELECT ${i.text}`)
      else {
        const trigger = parseWith(this.#major, i.text)
        if (!trigger.ok) opaque = true
        else calls(trigger.statements[0]?.node['whenClause'])
      }
    }
    const read = (ref: Ref, searchPath: readonly string[] | null): void => {
      for (const r of this.#resolve(ref, searchPath)) {
        if (seen.has(`read ${key(r)}`)) continue
        seen.add(`read ${key(r)}`)
        if (r.query !== null) text(r.query)
        else reads.set(key(r), { schema: r.schema, name: r.name })
        for (const i of this.#items.get(key(r)) ?? []) if (i.kind === 'policy') item(i)
        // Whoever reads a table reads the partitions and heirs below it.
        for (const c of r.children) read(c, null)
      }
    }
    const add = (ref: Ref, path: readonly string[] | null): void => {
      for (const r of this.#resolve(ref, path)) {
        if (seen.has(`add ${key(r)}`)) continue
        seen.add(`add ${key(r)}`)
        if (r.query !== null) for (const below of this.#readBy(r.query)) add(below, null)
        else adds.set(key(r), { schema: r.schema, name: r.name })
        for (const i of this.#items.get(key(r)) ?? []) item(i)
        for (const c of r.children) add(c, null)
      }
    }
    const calls = (tree: unknown, path: readonly string[] | null = null): void =>
      walk(tree, (type, node) => {
        if (type === 'FuncCall') {
          const called = nameOf(node['funcname'])
          if (called === null) opaque = true
          else run(called)
        } else if (type === 'InsertStmt') {
          const into = refOf(node['relation'])
          if (into === null) opaque = true
          else add(into, path)
        } else if (type === 'ColumnRef' || type === 'A_Indirection') {
          // `t.f` can be the call f(t).
          const parts = node[type === 'ColumnRef' ? 'fields' : 'indirection']
          for (const p of Array.isArray(parts) ? parts : []) {
            const name = nodeType(p)?.body['sval']
            if (typeof name !== 'string') continue
            if ((this.#functions.get(name) ?? []).some((f) => f.takesRow)) {
              run({ schema: null, name })
            }
          }
        }
        return undefined
      })
    try {
      calls(from.expressions)
      for (const ref of from.relations ?? []) read(ref, from.searchPath ?? null)
      for (const i of from.items ?? []) item(i)
      for (const v of from.values === true ? this.#catalog.values : []) {
        if (v.function !== null) run(v.function)
        if (v.text !== null) text(`SELECT ${v.text}`)
      }
    } catch (error) {
      if (error instanceof RangeError) return null
      throw error
    }
    return opaque ? null : { reads: [...reads.values()], adds: [...adds.values()] }
  }

  /**
   * What runs by itself for each changed row of `table`: checks, generated columns, indexes, and
   * the defaults of the columns in `defaults`.
   */
  rowItems(table: Named, defaults: readonly string[]): readonly StoredItem[] {
    return (this.#items.get(key(table)) ?? []).filter(
      (i) =>
        RUNS.check.has(i.kind) ||
        i.kind === 'index' ||
        (i.kind === 'default' && defaults.includes(i.name)),
    )
  }

  #relationLoud(ref: Ref, use: RelationUse): boolean {
    return this.#once(`relation\u0000${use}\u0000${ref.schema ?? ''}\u0000${ref.name}`, () => {
      const out = new Set<string>()
      this.#collect(ref, use, null, out, new Set(), 1)
      return out.size > 0
    })
  }

  #nodeLoud(type: string, node: JsonNode): boolean {
    if (type.endsWith('Stmt') && !QUIET_STATEMENTS.has(type)) return true
    switch (type) {
      case 'InsertStmt': {
        const conflict = node['onConflictClause'] as JsonNode | undefined
        const into = refOf(node['relation'])
        return (
          conflict?.['action'] === 'ONCONFLICT_UPDATE' ||
          into === null ||
          this.#relationLoud(into, 'insert')
        )
      }
      case 'FuncCall': {
        const called = nameOf(node['funcname'])
        return called === null || this.#namedLoud(called)
      }
      case 'ColumnRef':
      case 'A_Indirection': {
        const parts = node[type === 'ColumnRef' ? 'fields' : 'indirection']
        return (Array.isArray(parts) ? parts : []).slice(type === 'ColumnRef' ? 1 : 0).some((p) => {
          const field = nodeType(p)
          const name = field?.type === 'String' ? field.body['sval'] : undefined
          return typeof name === 'string' && this.ofRow(name)
        })
      }
      default:
        return false
    }
  }
}
