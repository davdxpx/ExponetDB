import { encodeUtf8 } from '@exponetdb/kernel'
import { isAllowedType } from './allowlist.ts'
import { lex, statementBodies } from './lexer.ts'
import { lockedRelation, lockName, quotedForLock } from './lock-name.ts'
import type { SupportedMajor } from './majors.ts'
import {
  type JsonNode,
  MAX_MIGRATION_PARSE_BYTES,
  MAX_MIGRATION_STATEMENTS,
  names,
  nodeType,
  type ParsedStatement,
  type ParseFailure,
  parseWith,
  walk,
} from './parse.ts'
import {
  type PieceForm,
  type PieceTable,
  type PieceTrigger,
  pieceForm,
  piecesOf,
  readsClock,
} from './pieces.ts'
import { isQuietBuiltin } from './quiet-functions.ts'
import {
  type AddedKind,
  type RelationUse,
  relationsRead,
  StoredCode,
  type StoredCodeCatalog,
  type StoredItem,
} from './stored-code.ts'

/**
 * PostgreSQL knowledge about migration statements
 * ([analysis.md](../../../../exponetdb-docs/04-migrations/analysis.md),
 * [migration-bundles.md §4, §5](../../../../exponetdb-docs/04-migrations/migration-bundles.md#4-upsql-verifysql-downsql),
 * C-34): each statement of `up.sql` or `down.sql`, split by the parser of
 * the target's major (never by `;` or comments), is classified: whether the
 * engine refuses it, whether it needs autocommit, which objects it touches,
 * which locks it takes on which relations, whether it rewrites or scans a
 * table, its compatibility flags and the structural expectations the engine
 * can derive from it. Pure and synchronous once the parser is loaded.
 *
 * The first rule is honesty (C-30): a statement without a rule is
 * `unknown` (compatibility, lock and coverage), never safe. Catalog facts
 * (sizes, relation kinds, extension ownership) are not read here; callers
 * add them, marked as live facts.
 */

export const COMPATIBILITY_ORDER = [
  'additive',
  'potentially_breaking',
  'data_rewrite',
  'destructive',
] as const
export type CompatibilityClass = (typeof COMPATIBILITY_ORDER)[number] | 'unknown'

export type LockMode =
  | 'ACCESS SHARE'
  | 'ROW SHARE'
  | 'ROW EXCLUSIVE'
  | 'SHARE UPDATE EXCLUSIVE'
  | 'SHARE'
  | 'SHARE ROW EXCLUSIVE'
  | 'EXCLUSIVE'
  | 'ACCESS EXCLUSIVE'

export type LockSeverity = 'none' | 'low' | 'medium' | 'high' | 'critical' | 'unknown'
export const SEVERITY_ORDER: readonly LockSeverity[] = [
  'none',
  'low',
  'medium',
  'high',
  'critical',
  'unknown',
]

export type ObjectKind =
  | 'table'
  | 'column'
  | 'index'
  | 'constraint'
  | 'function'
  | 'procedure'
  | 'policy'
  | 'trigger'
  | 'view'
  | 'materialized_view'
  | 'sequence'
  | 'schema'
  | 'type'
  | 'extension'
  | 'relation'
  | 'other'

export interface ObjectRef {
  readonly kind: ObjectKind
  /** Schema as written; null when unqualified (resolved by the manifest's `search_path`). */
  readonly schema: string | null
  readonly name: string
  /** The table of a column, index, constraint, policy or trigger. */
  readonly table?: { readonly schema: string | null; readonly name: string }
  readonly action: 'create' | 'alter' | 'drop' | 'rename' | 'grant' | 'revoke' | 'comment' | 'write'
}

export interface LockFact {
  readonly mode: LockMode
  /**
   * `schema.name` or `name` as written ({@link lockName}, read back with {@link lockedRelation}), or
   * words for tables the statement does not name (`tables that depend on …`).
   */
  readonly on: string
  /** The table whose dependents `on` describes in words. */
  readonly of?: string
  /** What the lock's duration depends on: catalog only, a scan, a rewrite. */
  readonly duration: 'brief' | 'scan' | 'rewrite' | 'query'
  /** Severity before the size threshold (analysis.md §3). */
  readonly severity: LockSeverity
}

/** Why the engine refuses a statement in `up.sql` or `down.sql` (migration-bundles.md §4). */
export type ForbiddenReason =
  | 'transaction_control'
  | 'session_setting'
  | 'engine_setting'
  | 'role_switch'
  | 'discard'
  | 'role_management'
  | 'alter_system'
  | 'database'
  | 'tablespace'
  | 'load'
  | 'copy_server_file'
  | 'extension_not_trusted'
  | 'ledger_schema'
  | 'cursor_or_prepared'
  | 'privileged'
  | 'server_file_function'
  | 'untrusted_language'

/** Parameters the executor pins; reviewed SQL never changes them, not even with SET LOCAL (G6 order §23). */
export const ENGINE_SETTINGS: ReadonlySet<string> = new Set([
  'role',
  'session_authorization',
  'search_path',
  'lock_timeout',
  'statement_timeout',
  'idle_in_transaction_session_timeout',
  'transaction_timeout',
  'standard_conforming_strings',
  'client_encoding',
  'timezone',
  'datestyle',
  'intervalstyle',
  'extra_float_digits',
  'check_function_bodies',
  'application_name',
  'default_transaction_read_only',
  'transaction_read_only',
  'transaction_isolation',
  'session_replication_role',
  'row_security',
  'default_tablespace',
  'temp_tablespaces',
])

/** A structural expectation the engine can check from the catalog (verification.md §3). */
export type Expectation =
  | {
      readonly kind: 'relation'
      readonly schema: string | null
      readonly name: string
      /** pg_class.relkind values that satisfy it. */
      readonly relkinds: readonly string[]
      readonly present: boolean
    }
  | {
      readonly kind: 'column'
      readonly schema: string | null
      readonly table: string
      readonly column: string
      readonly present: boolean
      /** Type name as written (for `to_regtype`), with array dimensions; null: not checked. */
      readonly type?: string | null
      /** Type modifiers as written, e.g. `20` or `10,2`; null when none. */
      readonly typmods?: string | null
      readonly notNull?: boolean | null
      readonly hasDefault?: boolean | null
    }
  | {
      readonly kind: 'columns_exactly'
      readonly schema: string | null
      readonly table: string
      readonly columns: readonly string[]
    }
  | {
      readonly kind: 'index'
      readonly schema: string | null
      readonly name: string
      readonly present: boolean
      readonly table?: { readonly schema: string | null; readonly name: string }
      readonly unique?: boolean
      readonly method?: string
      readonly partial?: boolean
      readonly keyCount?: number
    }
  | {
      readonly kind: 'constraint'
      readonly schema: string | null
      readonly table: string
      readonly name: string
      readonly present: boolean
      readonly contype?: string
      readonly validated?: boolean
    }
  | {
      readonly kind: 'not_null'
      readonly schema: string | null
      readonly table: string
      readonly column: string
      readonly notNull: boolean
    }
  | {
      readonly kind: 'row_security'
      readonly schema: string | null
      readonly table: string
      readonly enabled?: boolean
      readonly forced?: boolean
    }
  | {
      readonly kind: 'policy'
      readonly schema: string | null
      readonly table: string
      readonly name: string
      readonly present: boolean
      readonly command?: string
      readonly permissive?: boolean
      readonly roles?: readonly string[]
    }
  | {
      readonly kind: 'table_privilege'
      readonly schema: string | null
      readonly table: string
      readonly grantee: string
      readonly privileges: readonly string[]
      readonly granted: boolean
    }
  | {
      readonly kind: 'function'
      readonly schema: string | null
      readonly name: string
      /** Identity argument types as written, for `to_regprocedure`. */
      readonly args: readonly string[]
      readonly present: boolean
      readonly securityDefiner?: boolean
      readonly searchPathSet?: boolean
      readonly language?: string
      /** The body exactly as `pg_proc.prosrc` must hold it (SQL-standard bodies are not compared). */
      readonly body?: string | null
    }
  | {
      readonly kind: 'trigger'
      readonly schema: string | null
      readonly table: string
      readonly name: string
      readonly present: boolean
    }
  | {
      readonly kind: 'enum_labels'
      readonly schema: string | null
      readonly name: string
      /** All labels in order, or (for ADD VALUE) the one label that must exist. */
      readonly labels: readonly string[]
      readonly exact: boolean
    }
  | { readonly kind: 'schema'; readonly name: string; readonly present: boolean }
  | {
      readonly kind: 'extension'
      readonly name: string
      readonly present: boolean
      readonly version?: string | null
    }
  | {
      readonly kind: 'type'
      readonly schema: string | null
      readonly name: string
      readonly present: boolean
    }
  | {
      readonly kind: 'comment'
      readonly target: 'table' | 'column'
      readonly schema: string | null
      readonly table: string
      readonly column?: string
      readonly text: string | null
    }

export type Coverage = 'derived' | 'partly_derived' | 'underived'

/** The table behind a lock, as the statements before left it. Sizes are null when not known. */
export interface TableReach {
  /** Its name on the target before the request, or an id of its own for a new table. */
  readonly table?: string
  readonly partitioned?: boolean
  /** Of all rows a statement on it reaches: partitions and heirs too. */
  readonly bytes: number | null
  readonly indexBytes: number | null
  readonly rows: number | null
  /** What is known of a size that is not known as a whole. */
  readonly atLeast?: { readonly bytes: number; readonly rows: number }
  /** The strongest lock earlier statements of the file took on it, or on what it is tied to. */
  readonly held: LockMode | null
  /** The first statement of the file whose lock on it lets nobody write. */
  readonly heldSince: { readonly statement: number; readonly on: string } | null
  /** The request made it, and it has no row yet. */
  readonly empty?: boolean
  /** An earlier statement of the file took a lock nobody can place. */
  readonly unsure: boolean
  /** The request made it, and a table of the target became a part of it. */
  readonly adopted: boolean
}

export interface StatementFacts {
  readonly index: number
  /** Parse node type, e.g. `IndexStmt`. */
  readonly type: string
  /** Readable kind, e.g. `CREATE INDEX CONCURRENTLY`. */
  readonly kind: string
  /** JavaScript string range of the statement text. */
  readonly start: number
  readonly end: number
  /** UTF-8 byte offset of the statement and its 1-based line and column (code points). */
  readonly byteOffset: number
  readonly line: number
  readonly column: number
  readonly objects: readonly ObjectRef[]
  readonly locks: readonly LockFact[]
  /** One for each lock, once the links of the target are known (`LinkedLocks`). */
  readonly reach?: readonly TableReach[]
  readonly rewrite: 'none' | 'table' | 'possible' | 'unknown'
  /** Runs only outside a transaction block (CONCURRENTLY, VACUUM, …). */
  readonly autocommitOnly: boolean
  readonly forbidden: { readonly reason: ForbiddenReason; readonly detail: string } | null
  /** Every compatibility flag; `unknown` when no rule classifies the statement. */
  readonly compatibility: readonly CompatibilityClass[]
  /** A `DO` block or a procedure call: its effects are not derivable. */
  readonly procedural: boolean
  /** A `DO` block that branches on catalog state (conditional DDL). */
  readonly conditional: boolean
  readonly cascade: boolean
  /** `IF NOT EXISTS` / `IF EXISTS` / `OR REPLACE`: expectations must still hold (verification.md L0). */
  readonly conditionalForm: boolean
  readonly expectations: readonly Expectation[]
  readonly coverage: Coverage
  /** Facts some lint rules need. */
  readonly details: StatementDetails
}

export interface StatementDetails {
  readonly createdTable?: { readonly schema: string | null; readonly name: string }
  readonly rlsEnabledOn?: { readonly schema: string | null; readonly name: string }
  readonly grantOnTables?: readonly { readonly schema: string | null; readonly name: string }[]
  /** A new owner: it may change the object, and row security does not hold it back. */
  readonly ownerChange?: boolean
  /**
   * What a compound statement does beyond its verb: a `MERGE` that deletes, a data-modifying
   * `WITH`, an upsert that overwrites. `delete` when any part deletes.
   */
  readonly alsoChanges?: 'delete' | 'update'
  /** A partition leaves its table: its rows are no longer read through it. */
  readonly detachesPartition?: boolean
  /**
   * Runs, or can run, code this parser does not know: a function, or what the same file stored
   * before (a trigger, a default). It can change or delete anything.
   */
  readonly callsFunctions?: boolean
  /** What of the database it sets off that is not proven quiet, by name (live catalog only). */
  readonly runsExisting?: readonly string[]
  /**
   * Triggers and rules of a table that it switches: `off` when they no longer run for ordinary
   * writes, also when they run for replicated ones from now on.
   */
  readonly switches?: readonly { readonly what: 'trigger' | 'rule'; readonly on: boolean }[]
  /** A view's `security_invoker`, `security_barrier` or `check_option` is set or reset. */
  readonly viewSecurity?: boolean
  readonly securityDefiner?: boolean
  readonly searchPathSet?: boolean
  readonly functionCreated?: boolean
  readonly enumValueAdded?: { readonly type: string; readonly value: string }
  /** String constants used anywhere in the statement (bounded; for enum use in the same transaction). */
  readonly stringConstants: readonly string[]
  readonly createIndex?: {
    readonly concurrent: boolean
    readonly table: { readonly schema: string | null; readonly name: string }
    /** `ON ONLY`: of a partitioned table no partition gets the index, and no row is read. */
    readonly only: boolean
  }
  /** Two rows with the same values refuse the statement: a unique index or key on a table. */
  readonly needsDistinctRows?: { readonly schema: string | null; readonly name: string }
  /** An index is built over the rows that are there: an index, a key, REINDEX. */
  readonly buildsIndex?: boolean
  readonly notNullWithoutProof?: readonly string[]
  /** The table's lock when a CHECK proves every column of `notNullWithoutProof`: they read no row. */
  readonly whenNotNullProven?: Pick<LockFact, 'duration' | 'severity'>
  /** The types of added columns, as written: a domain can rewrite the table. */
  readonly addedColumnTypes?: readonly {
    readonly schema: string | null
    readonly name: string
    /** The column has a default of its own, so the domain's does not count. */
    readonly hasDefault: boolean
    readonly column: string | null
  }[]
  /** A domain this statement makes, changes, or gives another name (`from`: what it takes over). */
  readonly domain?: {
    readonly schema: string | null
    readonly name: string
    readonly from: { readonly schema: string | null; readonly name: string } | null
    readonly renamed?: boolean
    /** It gets a constraint. */
    readonly checked: boolean
    /** It gets a default: volatile or not. */
    readonly computed?: boolean
  }
  /** The foreign keys `ADD FOREIGN KEY` adds. */
  readonly foreignKeys?: readonly {
    readonly name: string
    readonly to: { readonly schema: string | null; readonly name: string } | null
    readonly columns: readonly string[]
    /** Null for the primary key. */
    readonly referenced: readonly string[] | null
    /** What it does and when, as {@link RelationLinks} writes it; null for a form it lacks. */
    readonly rule: string | null
  }[]
  /** Every partition has the foreign keys this statement adds: it takes them over. */
  readonly foreignKeysReady?: boolean
  /** A new column has a type nobody here knows: the rewrite is only a possibility. */
  readonly typeUnknown?: boolean
  /** Columns and constraints that go, and the tables (by `TableReach.table`) that lose them. */
  readonly loses?:
    | {
        readonly tables: readonly string[]
        readonly columns: readonly string[]
        readonly constraints: readonly string[]
      }
    | undefined
  /** Columns the statement gives a type that can be a row type. */
  readonly rowTyped?: readonly string[]
  /** A command beside a foreign key or an index of the statement reads every row. */
  readonly checksRows?: boolean
  /** `ADD EXCLUDE`: nothing builds its index beforehand. */
  readonly addsExclusion?: boolean
  /** `ALTER TABLE ONLY`. */
  readonly onlyItself?: boolean
  /** The types of columns that get another one. */
  readonly changedColumnTypes?: readonly {
    readonly schema: string | null
    readonly name: string
    readonly column: string
  }[]
  /** `ADD COLUMN` of a domain with a constraint (set where the domains are known). */
  readonly addsCheckedDomain?: boolean
  /** `ADD COLUMN` with a CHECK, UNIQUE or PRIMARY KEY of its own. */
  readonly addedColumnChecked?: boolean
  /** A domain this statement makes; `checked` when a column of it cannot be added without a rewrite. */
  readonly createdDomain?: {
    readonly schema: string | null
    readonly name: string
    readonly base: { readonly schema: string | null; readonly name: string } | null
    readonly checked: boolean
  }
  /** Every `ADD CONSTRAINT … CHECK (column IS NOT NULL)` of the statement: what it proves once validated (VC-030). */
  readonly checksNotNull?: readonly {
    readonly table: { readonly schema: string | null; readonly name: string }
    readonly column: string
    readonly name: string | null
    readonly validated: boolean
  }[]
  /** Every `VALIDATE CONSTRAINT name` of the statement (VC-030). */
  readonly validatesConstraints?: readonly {
    readonly table: { readonly schema: string | null; readonly name: string }
    readonly name: string
  }[]
  /** Every `DROP CONSTRAINT name` of the statement: a proof it gave is gone. */
  readonly droppedConstraints?: readonly {
    readonly table: { readonly schema: string | null; readonly name: string }
    readonly name: string
  }[]
  readonly constraintValidated?: boolean
  /**
   * A partition is created on, attached to or detached from `parent`, or dropped: the default
   * partition is locked with it, and read for rows of the new range when `bound`.
   */
  readonly partitionOf?: {
    readonly parent: { readonly schema: string | null; readonly name: string }
    /** The table that is attached. */
    readonly attached?: { readonly schema: string | null; readonly name: string }
    readonly bound: boolean
    readonly concurrent?: boolean
    readonly detached?: { readonly schema: string | null; readonly name: string }
    readonly isDefault?: boolean
  }
  /** `ALTER TABLE … INHERIT` and, when it `ends`, `NO INHERIT`. */
  readonly inherits?: {
    readonly parent: { readonly schema: string | null; readonly name: string }
    readonly heir: { readonly schema: string | null; readonly name: string }
    readonly ends: boolean
  }
  /** PostgreSQL 18: `ALTER CONSTRAINT … [NOT] ENFORCED`. */
  readonly enforces?: { readonly name: string; readonly on: boolean }
  /** An `INSERT … VALUES` (no query), which is not a slow statement. */
  readonly insertValuesOnly?: boolean
  readonly volatileDefault?: boolean
  readonly typeChange?: boolean
  readonly dropColumn?: boolean
  readonly rename?: boolean
  /**
   * The name a renamed or moved relation has afterwards (`ALTER … RENAME TO`, `ALTER … SET
   * SCHEMA`): the object that existed before now answers to it (review REV-MIG round 3, R3-1).
   */
  readonly renamedTo?: { readonly schema: string | null; readonly name: string }
  readonly policyAlwaysTrue?: boolean
  readonly extensionCreated?: string
  /** Schema-qualified function or type names this statement references (for extension ownership). */
  readonly referencedNames: readonly string[]
  readonly dataChange?: 'insert' | 'update' | 'delete' | 'merge' | 'truncate'
  readonly unboundedDataChange?: boolean
  /**
   * `PREPARE exponetdb_pieces …` of a file that may hold one (ADR-0049): the change is the
   * statement, and it runs in pieces.
   */
  readonly pieces?: PieceForm
  /**
   * A `DO` block or a created routine whose body runs dynamic SQL
   * (`EXECUTE` in its text; OD-55 (c)). Detected in the text only: a body
   * without the keyword can still call code that does.
   */
  readonly dynamicSql?: boolean
}

export type MigrationAnalysis =
  | {
      readonly ok: true
      readonly major: SupportedMajor
      readonly statements: readonly StatementFacts[]
    }
  | {
      readonly ok: false
      readonly failure: ParseFailure
      /** UTF-8 byte offset, 1-based line and column of a syntax error, when known. */
      readonly byteOffset: number | null
      readonly line: number | null
      readonly column: number | null
    }

// ----- helpers -----

function obj(value: unknown): JsonNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonNode)
    : {}
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/**
 * The parser's constraint kind as `pg_constraint.contype::text` spells it, which is what the
 * L0 check compares. Any other kind has no expectation of its own (the check is skipped).
 */
const CONTYPE_CODES: ReadonlyMap<string, string> = new Map([
  ['CONSTR_CHECK', 'c'],
  ['CONSTR_FOREIGN', 'f'],
  ['CONSTR_PRIMARY', 'p'],
  ['CONSTR_UNIQUE', 'u'],
  ['CONSTR_EXCLUSION', 'x'],
])

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function bool(value: unknown): boolean {
  return value === true
}

/** `RangeVar` → schema and name. */
function rangeVar(value: unknown): { schema: string | null; name: string } | null {
  const n = nodeType(value)
  const body = n?.type === 'RangeVar' ? n.body : obj(value)
  const name = str(body['relname'])
  if (name === null) return null
  return { schema: str(body['schemaname']), name }
}

function qualified(ref: { schema: string | null; name: string }): string {
  return ref.schema === null ? ref.name : `${ref.schema}.${ref.name}`
}

/** A list of `String` nodes → schema and name (the last two parts). */
function qualifiedName(value: unknown): { schema: string | null; name: string } | null {
  const parts = names(value)
  if (parts === undefined || parts.length === 0) return null
  const name = parts[parts.length - 1] as string
  return { schema: parts.length > 1 ? (parts[parts.length - 2] as string) : null, name }
}

/**
 * The integer type a `serial` shorthand stands for (VC-016): PostgreSQL expands the type name
 * after the raw parse into an integer column, NOT NULL, with a `nextval` default. The shorthand is
 * the bare one-part name, case-sensitive: PostgreSQL compares the string, so a quoted `"serial"`
 * is the shorthand too (the raw tree does not tell them apart), while `"Serial"` and a qualified
 * name are types.
 */
const SERIAL_TYPES: Readonly<Record<string, string>> = {
  smallserial: 'pg_catalog.int2',
  serial2: 'pg_catalog.int2',
  serial: 'pg_catalog.int4',
  serial4: 'pg_catalog.int4',
  bigserial: 'pg_catalog.int8',
  serial8: 'pg_catalog.int8',
}

function serialType(value: unknown): string | null {
  const n = nodeType(value)
  const body = n?.type === 'TypeName' ? n.body : obj(value)
  const parts = names(body['names'])
  if (parts === undefined || parts.length !== 1 || bool(body['setof'])) return null
  if (list(body['arrayBounds']).length > 0) return null
  return SERIAL_TYPES[parts[0] as string] ?? null
}

/** The column of `column IS NOT NULL` (a bare column, nothing else in the expression), or null. */
function notNullCheckColumn(expr: unknown): string | null {
  const test = nodeType(expr)
  if (test?.type !== 'NullTest' || test.body['nulltesttype'] !== 'IS_NOT_NULL') return null
  const ref = nodeType(test.body['arg'])
  if (ref?.type !== 'ColumnRef') return null
  const parts = names(ref.body['fields'])
  return parts !== undefined && parts.length === 1 ? (parts[0] as string) : null
}

/** The type or domain `ALTER … RENAME TO` and `SET SCHEMA` name: a list, or a type name. */
function objectName(body: JsonNode): { schema: string | null; name: string } | null {
  const object = nodeType(body['object'])
  const parts = object?.body[object.type === 'TypeName' ? 'names' : 'items']
  return qualifiedName(parts)
}

/** The type of a column without quotes, for a look into the catalog; null for an array. */
function plainTypeName(value: unknown): { schema: string | null; name: string } | null {
  const n = nodeType(value)
  const body = n?.type === 'TypeName' ? n.body : obj(value)
  if (list(body['arrayBounds']).length > 0) return null
  return qualifiedName(body['names'])
}

/** A `TypeName` → its name as written (schema.name, array suffix) and typmods. */
function typeName(value: unknown): { name: string; typmods: string | null } | null {
  const n = nodeType(value)
  const body = n?.type === 'TypeName' ? n.body : obj(value)
  const parts = names(body['names'])
  if (parts === undefined || parts.length === 0) return null
  let name = parts.map((p) => `"${p.replaceAll('"', '""')}"`).join('.')
  if (parts.length === 2 && parts[0] === 'pg_catalog') {
    name = `pg_catalog.${parts[1]}`
  }
  if (bool(body['setof'])) return null
  const bounds = list(body['arrayBounds']).length
  name += '[]'.repeat(bounds)
  const mods: string[] = []
  if (list(body['typmods']).length > 0 && /(^|\.)"?interval"?$/.test(name.replace(/\[\]/g, ''))) {
    // Interval field modifiers are a bit mask, not printed as written.
    return { name, typmods: '?' }
  }
  for (const m of list(body['typmods'])) {
    const c = nodeType(m)
    const v = obj(c?.body['ival'])['ival']
    if (c?.type === 'A_Const' && typeof v === 'number') {
      mods.push(String(v))
    } else if (
      c?.type === 'A_Const' &&
      obj(c.body['ival']) !== undefined &&
      c.body['ival'] !== undefined
    ) {
      // A_Const ival of 0 is printed as {} by libpg_query.
      mods.push('0')
    } else {
      return { name, typmods: '?' }
    }
  }
  return { name, typmods: mods.length === 0 ? null : mods.join(',') }
}

function defElems(options: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>()
  for (const o of list(options)) {
    const d = nodeType(o)
    if (d?.type === 'DefElem') {
      const name = str(d.body['defname'])
      if (name !== null) out.set(name, d.body['arg'])
    }
  }
  return out
}

function stringConstants(node: unknown, cap = 256): string[] {
  const out: string[] = []
  walk(node, (type, body) => {
    if (out.length >= cap) return false
    if (type === 'A_Const') {
      const s = obj(body['sval'])['sval']
      if (typeof s === 'string') out.push(s)
    }
    return undefined
  })
  return out
}

/**
 * Functions, types and operator classes a statement names (bounded), for
 * extension ownership and project denylists. Type names appear wrapped
 * (`TypeName`) and unwrapped (a column's `typeName`), so the tree is scanned
 * by shape, not only by node type.
 */
function referencedNames(node: unknown, cap = 512): string[] {
  const out = new Set<string>()
  const visit = (value: unknown, depth: number): void => {
    if (out.size >= cap || depth > 10_000) return
    if (Array.isArray(value)) {
      for (const v of value) visit(v, depth + 1)
      return
    }
    if (typeof value !== 'object' || value === null) return
    const o = value as Record<string, unknown>
    const n = nodeType(value)
    if (n?.type === 'FuncCall') {
      const q = qualifiedName(n.body['funcname'])
      if (q !== null) out.add(qualified(q))
    }
    if (Array.isArray(o['names']) && ('typemod' in o || 'typmods' in o || 'arrayBounds' in o)) {
      const parts = names(o['names'])
      if (parts !== undefined && parts.length > 0 && parts[0] !== 'pg_catalog')
        out.add(parts.join('.'))
    }
    if (n?.type === 'IndexElem') {
      const parts = names(n.body['opclass'])
      if (parts !== undefined && parts.length > 0) out.add(parts.join('.'))
    }
    for (const v of Object.values(o)) visit(v, depth + 1)
  }
  visit(node, 0)
  return [...out]
}

/**
 * Built-in functions whose default needs no rewrite (STABLE or IMMUTABLE, evaluated once for the
 * existing rows, PostgreSQL 11 and later): VC-028 found `DEFAULT now()` called a table rewrite.
 */
const STABLE_DEFAULTS = new Set(['now', 'statement_timestamp', 'transaction_timestamp'])

const VOLATILE_DEFAULTS = new Set([
  'clock_timestamp',
  'random',
  'gen_random_uuid',
  'uuid_generate_v4',
  'nextval',
  'timeofday',
])

/** Whether a default expression may be volatile (anything but constants, casts and known stable forms). */
function volatileExpression(expr: unknown): boolean {
  let volatile = false
  walk(expr, (type, body) => {
    if (type === 'FuncCall') {
      const n = qualifiedName(body['funcname'])
      const builtin = n !== null && (n.schema === null || n.schema === 'pg_catalog')
      const stable = builtin && STABLE_DEFAULTS.has(n.name)
      // Unknown functions may be volatile: a rewrite cannot be ruled out.
      if (!stable && (n === null || VOLATILE_DEFAULTS.has(n.name) || n.schema !== 'pg_catalog')) {
        volatile = true
      }
    }
    if (type === 'SubLink' || type === 'SQLValueFunction') {
      volatile = volatile || type === 'SubLink'
    }
    return undefined
  })
  return volatile
}

/**
 * Line, column (code points, 1-based) and UTF-8 byte offset of ascending
 * string indices, in one pass over the text.
 */
function positionsOf(
  text: string,
  indices: readonly number[],
): { line: number; column: number; byteOffset: number }[] {
  const out: { line: number; column: number; byteOffset: number }[] = []
  let line = 1
  let column = 1
  let bytes = 0
  let i = 0
  for (const target of indices) {
    for (; i < target && i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (c === 10) {
        line++
        column = 1
      } else if (c < 0xdc00 || c > 0xdfff) {
        column++
      }
      bytes +=
        c < 0x80
          ? 1
          : c < 0x800
            ? 2
            : c >= 0xd800 && c <= 0xdbff
              ? 4
              : c >= 0xdc00 && c <= 0xdfff
                ? 0
                : 3
    }
    out.push({ line, column, byteOffset: bytes })
  }
  return out
}

/** The index of the statement's first token: whitespace and comments before it are skipped. */
function firstToken(text: string, start: number, end: number): number {
  let i = start
  while (i < end) {
    const c = text[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\v' || c === '\f') {
      i++
    } else if (c === '-' && text[i + 1] === '-') {
      while (i < end && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      let depth = 0
      while (i < end) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth++
          i += 2
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth--
          i += 2
          if (depth === 0) break
        } else {
          i++
        }
      }
    } else {
      break
    }
  }
  return Math.min(i, end)
}

function lineColumn(text: string, index: number): { line: number; column: number } {
  let line = 1
  let column = 1
  for (let i = 0; i < index && i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 10) {
      line++
      column = 1
    } else if (c < 0xdc00 || c > 0xdfff) {
      column++
    }
  }
  return { line, column }
}

function byteOffsetOf(text: string, index: number): number {
  return encodeUtf8(text.slice(0, index)).length
}

// ----- the classifier -----

interface Draft {
  kind: string
  objects: ObjectRef[]
  locks: LockFact[]
  rewrite: StatementFacts['rewrite']
  autocommitOnly: boolean
  forbidden: StatementFacts['forbidden']
  compatibility: CompatibilityClass[]
  procedural: boolean
  conditional: boolean
  cascade: boolean
  conditionalForm: boolean
  expectations: Expectation[]
  /** null: derived when expectations exist; false: partly derived. */
  underivedParts: boolean
  /** Creates only session-private state (a temporary table): nothing persistent to verify. */
  sessionOnly: boolean
  details: {
    -readonly [K in keyof Omit<
      StatementDetails,
      'stringConstants' | 'referencedNames'
    >]?: StatementDetails[K]
  }
}

function draft(kind: string): Draft {
  return {
    kind,
    objects: [],
    locks: [],
    rewrite: 'none',
    autocommitOnly: false,
    forbidden: null,
    compatibility: [],
    procedural: false,
    conditional: false,
    cascade: false,
    conditionalForm: false,
    expectations: [],
    underivedParts: false,
    sessionOnly: false,
    details: {},
  }
}

/**
 * Functions that read or write the database server's files (VC-146). Reviewed SQL never reaches
 * the server's file system; only the migrator role's missing privileges stopped these before.
 */
export const SERVER_FILE_FUNCTIONS: ReadonlySet<string> = new Set([
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'pg_ls_logdir',
  'pg_ls_waldir',
  'pg_ls_tmpdir',
  'pg_ls_archive_statusdir',
  'pg_ls_logicalmapdir',
  'pg_ls_logicalsnapdir',
  'pg_ls_replslotdir',
  'pg_file_write',
  'pg_file_rename',
  'pg_file_unlink',
  'pg_logdir_ls',
  'lo_import',
  'lo_export',
])

/**
 * The languages a reviewed function may be written in: the trusted ones, an allowlist (a
 * denylist of `plpython3u`, `plperlu`, … misses `plsh`, `plr`, `plrust` and whatever an
 * extension adds). Anything else runs with the server's rights or is not known to be sandboxed.
 */
export const TRUSTED_LANGUAGES: ReadonlySet<string> = new Set([
  'sql',
  'plpgsql',
  'plperl',
  'pltcl',
  'plv8',
])

/** A quoted identifier's name: `""` is one quote, and `U&"…"` decodes `\XXXX`, `\+XXXXXX` and `\\`. */
function quotedIdentName(raw: string): string {
  if (/^u&"/i.test(raw)) {
    return raw
      .slice(3, -1)
      .replace(/\\(?:\+([0-9a-fA-F]{6})|([0-9a-fA-F]{4})|\\)/g, (m, long, short) => {
        if (m === '\\\\') return '\\'
        const code = Number.parseInt(long ?? short, 16)
        return code > 0x10ffff ? m : String.fromCodePoint(code)
      })
      .replaceAll('""', '"')
  }
  return raw.slice(1, -1).replaceAll('""', '"')
}

/**
 * The first server-file function a statement calls, found lexically (identifiers followed by
 * `(`, so a comment, a string literal or a longer name does not count), through up to two levels
 * of bodies: a `DO` block or a function body is one literal to the SQL parser.
 */
function serverFileCall(text: string, depth = 0): string | undefined {
  const tokens = lex(text).filter((t) => t.kind !== 'space' && t.kind !== 'comment')
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'ident' && token.kind !== 'qident') continue
    const raw = text.slice(token.start, token.end)
    const name = token.kind === 'qident' ? quotedIdentName(raw) : raw.toLowerCase()
    const next = tokens[i + 1]
    if (SERVER_FILE_FUNCTIONS.has(name) && next !== undefined && text[next.start] === '(') {
      return name
    }
  }
  if (depth >= 2) return undefined
  for (const body of statementBodies(text)) {
    const found = serverFileCall(body, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function forbid(d: Draft, reason: ForbiddenReason, detail: string): Draft {
  d.forbidden = { reason, detail }
  d.compatibility.push('unknown')
  return d
}

/**
 * Whether a statement names the `exponetdb` schema: a relation in it
 * (`schemaname`, wrapped or not), a qualified name whose schema part it is,
 * or the schema itself (create, drop, grant, comment, alter).
 */
function touchesLedger(node: unknown, depth = 0): boolean {
  if (depth > 10_000) throw new RangeError('parse tree too deep')
  if (Array.isArray(node)) {
    const parts = names(node)
    if (parts !== undefined && parts.length >= 1 && parts.slice(0, -1).includes('exponetdb')) {
      return true
    }
    return node.some((n) => touchesLedger(n, depth + 1))
  }
  if (typeof node !== 'object' || node === null) return false
  const o = node as Record<string, unknown>
  if (o['schemaname'] === 'exponetdb' || o['newschema'] === 'exponetdb') return true
  if (o['renameType'] === 'OBJECT_SCHEMA' && o['subname'] === 'exponetdb') return true
  const n = nodeType(node)
  if (n?.type === 'DropStmt' && n.body['removeType'] === 'OBJECT_SCHEMA') {
    if (JSON.stringify(n.body['objects']).includes('"sval":"exponetdb"')) return true
  }
  if (n?.type === 'GrantStmt' && n.body['objtype'] === 'OBJECT_SCHEMA') {
    if (JSON.stringify(n.body['objects']).includes('"sval":"exponetdb"')) return true
  }
  if (
    (n?.type === 'CommentStmt' || n?.type === 'AlterOwnerStmt' || n?.type === 'RenameStmt') &&
    JSON.stringify(n.body['object'] ?? null) === '{"String":{"sval":"exponetdb"}}'
  ) {
    return true
  }
  return Object.values(o).some((v) => touchesLedger(v, depth + 1))
}

const RELKIND_TABLE = ['r', 'p']

/**
 * A top-level call that changes a setting the executor pins: `set_config`
 * of an engine setting, of a name that is not a constant, or not local
 * (G6 order §23: no unclassified settings call). Function bodies are text
 * and are not walked; the executor checks its guards after every statement.
 */
function settingsCall(node: unknown): string | null {
  let found: string | null = null
  walk(node, (type, body) => {
    if (found !== null) return false
    if (type !== 'FuncCall') return undefined
    const n = qualifiedName(body['funcname'])
    if (n === null || n.name !== 'set_config' || (n.schema !== null && n.schema !== 'pg_catalog')) {
      return undefined
    }
    const args = list(body['args'])
    const name = obj(obj(nodeType(args[0])?.body)['sval'])['sval']
    const local = obj(obj(nodeType(args[2])?.body)['boolval'])['boolval']
    if (typeof name !== 'string' || ENGINE_SETTINGS.has(name.toLowerCase()) || local !== true) {
      found = `set_config(${typeof name === 'string' ? name : '…'})`
    }
    return undefined
  })
  return found
}

/** Whether the options of a view decide who reads through it, or which rows may be written through it. */
function setsViewSecurity(options: unknown): boolean {
  return list(options).some((o) =>
    /^(security_(invoker|barrier)|check_option)$/.test(str(nodeType(o)?.body['defname']) ?? ''),
  )
}

/**
 * Storage parameters PostgreSQL 16 to 18 changes under SHARE UPDATE EXCLUSIVE (`reloptions.c`):
 * they apply to later writes, plans and vacuums only. Any other one keeps ACCESS EXCLUSIVE.
 */
const GENTLE_PARAMETERS =
  /^(fillfactor|deduplicate_items|parallel_workers|toast_tuple_target|vacuum_index_cleanup|vacuum_truncate|vacuum_max_eager_freeze_failure_rate|log_autovacuum_min_duration|autovacuum_(enabled|(vacuum|analyze)_(threshold|scale_factor)|vacuum_(max_threshold|insert_threshold|insert_scale_factor|cost_delay|cost_limit)|(multixact_)?freeze_(min_age|max_age|table_age)))$/

const gentleParameters = (options: unknown): boolean => {
  const names = list(options).map((o) => str(nodeType(o)?.body['defname']) ?? '')
  return names.length > 0 && names.every((n) => GENTLE_PARAMETERS.test(n))
}

export const LOCK_ORDER: readonly LockMode[] = [
  'ACCESS SHARE',
  'ROW SHARE',
  'ROW EXCLUSIVE',
  'SHARE UPDATE EXCLUSIVE',
  'SHARE',
  'SHARE ROW EXCLUSIVE',
  'EXCLUSIVE',
  'ACCESS EXCLUSIVE',
]
export const DURATION_ORDER: readonly LockFact['duration'][] = ['brief', 'query', 'scan', 'rewrite']

/** The later of two values in `order`. */
export const stronger = <T>(order: readonly T[], a: T, b: T): T =>
  order.indexOf(b) > order.indexOf(a) ? b : a

/**
 * The lock a foreign key takes on the table it references: writes to it wait. `scan` when
 * the rows that are there are checked against it. None for a table that references itself.
 */
function referencedLock(d: Draft, on: string, constraint: JsonNode, scan: boolean): void {
  const pk = rangeVar(constraint['pktable'])
  if (pk === null || lockName(pk) === on) return
  d.locks.push({
    mode: 'SHARE ROW EXCLUSIVE',
    on: lockName(pk),
    duration: scan ? 'scan' : 'brief',
    severity: scan ? 'high' : 'medium',
  })
}

/** The locks CREATE TABLE takes on tables that exist: referenced ones, and what it is a part of. */
function createTableLocks(
  d: Draft,
  body: JsonNode,
  rel: { schema: string | null; name: string },
): void {
  for (const e of list(body['tableElts'])) {
    const el = nodeType(e)
    const constraints =
      el?.type === 'Constraint'
        ? [el.body]
        : list(el?.body['constraints']).map((c) => obj(nodeType(c)?.body))
    for (const c of constraints) {
      if (str(c['contype']) === 'CONSTR_FOREIGN') referencedLock(d, lockName(rel), c, false)
    }
  }
  const partition = body['partbound'] !== undefined
  for (const p of list(body['inhRelations'])) {
    const parent = rangeVar(p)
    if (parent === null) continue
    d.locks.push({
      mode: partition ? 'ACCESS EXCLUSIVE' : 'SHARE UPDATE EXCLUSIVE',
      on: lockName(parent),
      duration: 'brief',
      severity: partition ? 'high' : 'low',
    })
    if (partition) d.details.partitionOf = { parent, bound: true, ...ofDefault(body['partbound']) }
  }
}

const ofDefault = (bound: unknown) =>
  bool(obj(nodeType(bound)?.body ?? bound)['is_default']) ? { isDefault: true } : {}

function alterTable(d: Draft, body: JsonNode): void {
  const rel = rangeVar(body['relation'])
  const objtype = str(body['objtype'])
  if (rel === null) {
    d.compatibility.push('unknown')
    d.underivedParts = true
    return
  }
  const on = lockName(rel)
  if (bool(body['missing_ok'])) d.conditionalForm = true
  d.objects.push({ kind: objtype === 'OBJECT_INDEX' ? 'index' : 'table', ...rel, action: 'alter' })
  // Several commands share one lock: the strongest any of them needs, for the longest of them.
  let held = null as Omit<LockFact, 'on'> | null
  let proven = null as Pick<LockFact, 'duration' | 'severity'> | null
  if (obj(nodeType(body['relation'])?.body ?? body['relation'])['inh'] !== true) {
    d.details.onlyItself = true
  }
  for (const c of list(body['cmds'])) {
    let lock: LockMode = 'ACCESS EXCLUSIVE'
    let severity: LockSeverity = 'high'
    let duration: LockFact['duration'] = 'brief'
    const cmd = nodeType(c)
    if (cmd?.type !== 'AlterTableCmd') {
      d.compatibility.push('unknown')
      d.underivedParts = true
      continue
    }
    const sub = str(cmd.body['subtype'])
    const colname = str(cmd.body['name'])
    if (bool(cmd.body['missing_ok'])) d.conditionalForm = true
    if (cmd.body['behavior'] === 'DROP_CASCADE') d.cascade = true
    const def = nodeType(cmd.body['def'])
    switch (sub) {
      case 'AT_AddColumn': {
        const col = obj(def?.body)
        const name = str(col['colname'])
        const serial = serialType(col['typeName'])
        const t = serial === null ? typeName(col['typeName']) : { name: serial, typmods: null }
        // A serial column is NOT NULL with a volatile default: the table is rewritten (VC-017).
        let notNull = serial !== null
        let hasDefault = serial !== null
        let volatileDefault = serial !== null
        for (const k of list(col['constraints'])) {
          const ck = nodeType(k)
          const contype = str(ck?.body['contype'])
          if (contype === 'CONSTR_NOTNULL' || contype === 'CONSTR_PRIMARY') notNull = true
          if (contype === 'CONSTR_DEFAULT') {
            hasDefault = true
            if (volatileExpression(ck?.body['raw_expr'])) volatileDefault = true
          }
          if (contype === 'CONSTR_IDENTITY' || contype === 'CONSTR_GENERATED') {
            hasDefault = true
            // An identity column fills its sequence for every existing row, like a stored
            // generated column: the table is rewritten (VC-017).
            // A virtual one (PostgreSQL 18) is computed when it is read.
            if (ck?.body['generated_kind'] !== 'v') volatileDefault = true
          }
          // PostgreSQL makes an identity column implicitly NOT NULL (attnotnull); the structural
          // verification compared false and rolled the apply back (the review of group F).
          if (contype === 'CONSTR_IDENTITY') notNull = true
          // The constraint is checked, or its index built, for the rows that are there, also
          // when the new column is null everywhere.
          if (
            contype === 'CONSTR_CHECK' ||
            contype === 'CONSTR_UNIQUE' ||
            contype === 'CONSTR_PRIMARY'
          ) {
            duration = 'scan'
            severity = 'critical'
            if (contype === 'CONSTR_CHECK') d.details.checksRows = true
            else d.details.buildsIndex = true
            d.details.addedColumnChecked = true
          }
        }
        const type = serial === null ? plainTypeName(col['typeName']) : null
        if (type !== null) {
          d.details.addedColumnTypes = [
            ...(d.details.addedColumnTypes ?? []),
            { ...type, hasDefault, column: name },
          ]
        }
        for (const k of list(col['constraints'])) {
          const ck = obj(nodeType(k)?.body)
          if (str(ck['contype']) !== 'CONSTR_FOREIGN') continue
          // Without a default the new column is null everywhere: there is nothing to check.
          referencedLock(d, on, ck, hasDefault)
          if (hasDefault) {
            duration = 'scan'
            severity = 'critical'
          }
        }
        if (bool(cmd.body['missing_ok'])) d.conditionalForm = true
        if (name !== null) {
          d.objects.push({ kind: 'column', schema: rel.schema, name, table: rel, action: 'create' })
          d.expectations.push({
            kind: 'column',
            schema: rel.schema,
            table: rel.name,
            column: name,
            present: true,
            type: t?.name ?? null,
            typmods: t?.typmods === '?' ? null : (t?.typmods ?? null),
            notNull,
            hasDefault,
          })
        }
        if (volatileDefault) {
          d.rewrite = 'table'
          duration = 'rewrite'
          severity = 'critical'
          d.compatibility.push('data_rewrite')
          d.details.volatileDefault = true
        } else {
          d.compatibility.push(notNull && !hasDefault ? 'potentially_breaking' : 'additive')
        }
        break
      }
      case 'AT_DropColumn':
        if (colname !== null) {
          d.objects.push({
            kind: 'column',
            schema: rel.schema,
            name: colname,
            table: rel,
            action: 'drop',
          })
          d.expectations.push({
            kind: 'column',
            schema: rel.schema,
            table: rel.name,
            column: colname,
            present: false,
          })
        }
        d.compatibility.push('destructive')
        d.details.dropColumn = true
        break
      case 'AT_AlterColumnType': {
        const col = obj(def?.body)
        const t = typeName(col['typeName'])
        if (colname !== null) {
          d.objects.push({
            kind: 'column',
            schema: rel.schema,
            name: colname,
            table: rel,
            action: 'alter',
          })
          d.expectations.push({
            kind: 'column',
            schema: rel.schema,
            table: rel.name,
            column: colname,
            present: true,
            type: t?.name ?? null,
            typmods: t?.typmods === '?' ? null : (t?.typmods ?? null),
          })
        }
        // Whether the change is binary coercible needs the old type: assume a rewrite (C-30).
        d.rewrite = d.rewrite === 'table' ? 'table' : 'possible'
        duration = 'rewrite'
        severity = 'critical'
        d.compatibility.push('data_rewrite', 'potentially_breaking')
        d.details.typeChange = true
        const type = plainTypeName(col['typeName'])
        if (type !== null && colname !== null) {
          d.details.changedColumnTypes = [
            ...(d.details.changedColumnTypes ?? []),
            { ...type, column: colname },
          ]
        }
        break
      }
      case 'AT_SetNotNull':
        if (colname !== null) {
          d.objects.push({
            kind: 'column',
            schema: rel.schema,
            name: colname,
            table: rel,
            action: 'alter',
          })
          d.expectations.push({
            kind: 'not_null',
            schema: rel.schema,
            table: rel.name,
            column: colname,
            notNull: true,
          })
          d.details.notNullWithoutProof = [...(d.details.notNullWithoutProof ?? []), colname]
        }
        d.details.checksRows = true
        duration = 'scan'
        severity = 'critical'
        d.compatibility.push('potentially_breaking')
        break
      case 'AT_DropNotNull':
        if (colname !== null) {
          d.expectations.push({
            kind: 'not_null',
            schema: rel.schema,
            table: rel.name,
            column: colname,
            notNull: false,
          })
        }
        d.compatibility.push('additive')
        break
      case 'AT_ColumnDefault':
        // SET DEFAULT is metadata only; DROP DEFAULT can break inserts.
        d.compatibility.push(cmd.body['def'] === undefined ? 'potentially_breaking' : 'additive')
        d.underivedParts = true
        break
      case 'AT_AddConstraint': {
        const k = obj(def?.body)
        const contype = str(k['contype'])
        const conname = str(k['conname'])
        const notValid = bool(k['skip_validation'])
        let usingIndex = false
        if (conname !== null) {
          d.objects.push({
            kind: 'constraint',
            schema: rel.schema,
            name: conname,
            table: rel,
            action: 'create',
          })
          d.expectations.push({
            kind: 'constraint',
            schema: rel.schema,
            table: rel.name,
            name: conname,
            present: true,
            contype: contype === null ? undefined : CONTYPE_CODES.get(contype),
            validated: !notValid,
          } as Expectation)
        } else {
          d.underivedParts = true
        }
        if (contype === 'CONSTR_FOREIGN') {
          lock = 'SHARE ROW EXCLUSIVE'
          d.details.foreignKeys = [
            ...(d.details.foreignKeys ?? []),
            {
              name: conname ?? `${rel.name}_${(names(k['fk_attrs']) ?? []).join('_')}_fkey`,
              to: rangeVar(k['pktable']),
              columns: names(k['fk_attrs']) ?? [],
              referenced: list(k['pk_attrs']).length === 0 ? null : (names(k['pk_attrs']) ?? []),
              rule:
                list(k['fk_del_set_cols']).length > 0
                  ? null
                  : [
                      str(k['fk_matchtype']) ?? 's',
                      str(k['fk_upd_action']) ?? 'a',
                      str(k['fk_del_action']) ?? 'a',
                      bool(k['deferrable']) ? 't' : 'f',
                      bool(k['initdeferred']) ? 't' : 'f',
                    ].join(''),
            },
          ]
          referencedLock(d, on, k, !notValid)
          severity = notValid ? 'medium' : 'high'
          duration = notValid ? 'brief' : 'scan'
        } else if (str(k['indexname']) !== null && contype === 'CONSTR_UNIQUE') {
          // UNIQUE USING INDEX attaches an index that already exists: no scan, a brief lock
          // (VC-031). PRIMARY KEY USING INDEX still scans: the key columns are made NOT NULL.
          usingIndex = true
        } else if (!notValid) {
          duration = 'scan'
          severity = 'critical'
          const unique = contype === 'CONSTR_PRIMARY' || contype === 'CONSTR_UNIQUE'
          if ((unique || contype === 'CONSTR_EXCLUSION') && str(k['indexname']) === null) {
            d.details.buildsIndex = true
            if (unique) d.details.needsDistinctRows = rel
            else d.details.addsExclusion = true
          } else {
            d.details.checksRows = true
          }
        }
        // Every command counts: a scanning constraint next to a USING INDEX one still scans.
        d.details.constraintValidated =
          (d.details.constraintValidated ?? false) || (!notValid && !usingIndex)
        // With NO INHERIT it says nothing about the tables that inherit from this one.
        const proved =
          contype === 'CONSTR_CHECK' && !bool(k['is_no_inherit'])
            ? notNullCheckColumn(k['raw_expr'])
            : null
        if (proved !== null) {
          d.details.checksNotNull = [
            ...(d.details.checksNotNull ?? []),
            { table: rel, column: proved, name: conname, validated: !notValid },
          ]
        }
        d.compatibility.push('potentially_breaking')
        break
      }
      case 'AT_ValidateConstraint':
        lock = 'SHARE UPDATE EXCLUSIVE'
        severity = 'low'
        duration = 'scan'
        d.details.checksRows = true
        if (colname !== null) {
          d.details.validatesConstraints = [
            ...(d.details.validatesConstraints ?? []),
            { table: rel, name: colname },
          ]
          d.expectations.push({
            kind: 'constraint',
            schema: rel.schema,
            table: rel.name,
            name: colname,
            present: true,
            validated: true,
          })
        }
        d.compatibility.push('potentially_breaking')
        break
      case 'AT_DropConstraint':
        if (colname !== null) {
          d.details.droppedConstraints = [
            ...(d.details.droppedConstraints ?? []),
            { table: rel, name: colname },
          ]
          d.objects.push({
            kind: 'constraint',
            schema: rel.schema,
            name: colname,
            table: rel,
            action: 'drop',
          })
          d.expectations.push({
            kind: 'constraint',
            schema: rel.schema,
            table: rel.name,
            name: colname,
            present: false,
          })
        }
        d.compatibility.push('potentially_breaking')
        break
      case 'AT_EnableRowSecurity':
      case 'AT_ForceRowSecurity':
        d.expectations.push({
          kind: 'row_security',
          schema: rel.schema,
          table: rel.name,
          ...(sub === 'AT_EnableRowSecurity' ? { enabled: true } : { forced: true }),
        })
        d.details.rlsEnabledOn = rel
        d.compatibility.push('potentially_breaking')
        break
      case 'AT_DisableRowSecurity':
      case 'AT_NoForceRowSecurity':
        d.expectations.push({
          kind: 'row_security',
          schema: rel.schema,
          table: rel.name,
          ...(sub === 'AT_DisableRowSecurity' ? { enabled: false } : { forced: false }),
        })
        d.compatibility.push('potentially_breaking')
        break
      case 'AT_EnableTrig':
      case 'AT_DisableTrig':
      case 'AT_EnableAlwaysTrig':
      case 'AT_EnableReplicaTrig':
      case 'AT_EnableTrigAll':
      case 'AT_DisableTrigAll':
      case 'AT_EnableTrigUser':
      case 'AT_DisableTrigUser':
        lock = 'SHARE ROW EXCLUSIVE'
        severity = 'medium'
        d.details.switches = [
          ...(d.details.switches ?? []),
          { what: 'trigger', on: !/^AT_(Disable|EnableReplica)/.test(sub) },
        ]
        d.compatibility.push('potentially_breaking')
        d.underivedParts = true
        break
      case 'AT_EnableRule':
      case 'AT_DisableRule':
      case 'AT_EnableAlwaysRule':
      case 'AT_EnableReplicaRule':
        d.details.switches = [
          ...(d.details.switches ?? []),
          { what: 'rule', on: !/^AT_(Disable|EnableReplica)/.test(sub) },
        ]
        // What a rule makes of later reads and writes is not derived.
        d.compatibility.push('unknown')
        d.underivedParts = true
        severity = 'unknown'
        break
      case 'AT_AttachPartition': {
        if (objtype === 'OBJECT_INDEX') {
          // The index of a partition joins the one of its table: no row is read.
          const index = rangeVar(obj(def?.body)['name'])
          if (index !== null) {
            d.locks.push({
              mode: 'ACCESS EXCLUSIVE',
              on: lockName(index),
              duration: 'brief',
              severity: 'high',
            })
          }
          lock = 'SHARE UPDATE EXCLUSIVE'
          severity = 'high'
          d.compatibility.push('potentially_breaking')
          d.underivedParts = true
          break
        }
        // The rows of the parent are not read.
        lock = 'SHARE UPDATE EXCLUSIVE'
        severity = 'high'
        // The attached table is locked ACCESS EXCLUSIVE and scanned to validate the partition
        // bound unless a constraint proves it (PostgreSQL 16 to 18; review REV-MIG round 4,
        // R4-1). A default partition, when one exists, is locked and scanned too: not visible here.
        const part = rangeVar(obj(def?.body)['name'])
        if (part !== null) {
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(part),
            duration: 'scan',
            severity: 'high',
          })
          d.objects.push({ kind: 'table', ...part, action: 'alter' })
        }
        d.details.partitionOf = {
          parent: rel,
          bound: true,
          ...ofDefault(obj(def?.body)['bound']),
          ...(part === null ? {} : { attached: part }),
        }
        d.compatibility.push('potentially_breaking')
        d.underivedParts = true
        break
      }
      // FINALIZE is the second transaction of a CONCURRENTLY that was cut off.
      case 'AT_DetachPartitionFinalize':
      case 'AT_DetachPartition': {
        d.details.detachesPartition = true
        // CONCURRENTLY cannot run in a transaction block and takes only a SHARE UPDATE
        // EXCLUSIVE lock on the parent (VC-033); without it the parent is locked ACCESS
        // EXCLUSIVE too, like the partition always (REV-MIG round 4, R4-1).
        const finalize = sub === 'AT_DetachPartitionFinalize'
        const concurrent = finalize || bool(obj(def?.body)['concurrent'])
        if (concurrent) {
          if (!finalize) d.autocommitOnly = true
          lock = 'SHARE UPDATE EXCLUSIVE'
          severity = 'low'
        }
        const part = rangeVar(obj(def?.body)['name'])
        d.details.partitionOf = {
          parent: rel,
          bound: false,
          concurrent,
          ...(part === null ? {} : { detached: part }),
        }
        if (part !== null) {
          // With CONCURRENTLY the second transaction takes it.
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(part),
            duration: 'brief',
            severity: 'high',
          })
          d.objects.push({ kind: 'table', ...part, action: 'alter' })
        }
        d.compatibility.push('destructive')
        d.underivedParts = true
        break
      }
      case 'AT_ChangeOwner':
        d.details.ownerChange = true
        d.compatibility.push('potentially_breaking')
        d.underivedParts = true
        break
      case 'AT_SetExpression':
        // A stored column is computed again for every row, a virtual one is not stored.
        d.rewrite = d.rewrite === 'table' ? 'table' : 'possible'
        duration = 'rewrite'
        severity = 'critical'
        d.compatibility.push('unknown')
        d.underivedParts = true
        break
      case 'AT_AlterConstraint': {
        // PostgreSQL 18 checks a foreign key again that is enforced from now on.
        const enforces = obj(def?.body)
        const constraint = str(enforces['conname'])
        const enforced = bool(enforces['is_enforced'])
        if (bool(enforces['alterEnforceability']) && constraint !== null) {
          d.details.enforces = { name: constraint, on: enforced }
        }
        if (bool(enforces['alterEnforceability']) && enforced) {
          duration = 'scan'
          severity = 'critical'
          d.details.checksRows = true
        } else {
          severity = 'unknown'
        }
        d.compatibility.push('unknown')
        d.underivedParts = true
        break
      }
      case 'AT_AddInherit':
      case 'AT_DropInherit': {
        const parent = rangeVar(cmd.body['def'])
        if (parent !== null) {
          d.details.inherits = { parent, heir: rel, ends: sub === 'AT_DropInherit' }
        }
        d.compatibility.push('unknown')
        d.underivedParts = true
        severity = 'unknown'
        break
      }
      case 'AT_SetLogged':
      case 'AT_SetUnLogged':
      case 'AT_SetAccessMethod':
        // The effect on what reads the table stays unknown; that it is written again is not.
        d.rewrite = 'table'
        duration = 'rewrite'
        severity = 'critical'
        d.compatibility.push('unknown')
        d.underivedParts = true
        break
      case 'AT_SetTableSpace':
        d.rewrite = 'table'
        duration = 'rewrite'
        severity = 'critical'
        d.compatibility.push('data_rewrite')
        d.underivedParts = true
        break
      case 'AT_AddIndex':
      case 'AT_AddIndexConstraint':
        duration = 'scan'
        severity = 'critical'
        d.details.buildsIndex = true
        d.compatibility.push('potentially_breaking')
        d.underivedParts = true
        break
      case 'AT_SetStatistics':
      case 'AT_SetOptions':
      case 'AT_ResetOptions':
      case 'AT_SetStorage':
      case 'AT_SetRelOptions':
      case 'AT_ResetRelOptions':
      case 'AT_ReplicaIdentity':
      case 'AT_ClusterOn':
      case 'AT_DropCluster':
        {
          const options =
            cmd.body['def'] === undefined ? [] : obj(obj(cmd.body['def'])['List'])['items']
          if (setsViewSecurity(options)) d.details.viewSecurity = true
          // Neither readers nor writers wait for these.
          const relation = sub === 'AT_SetRelOptions' || sub === 'AT_ResetRelOptions'
          if (
            relation
              ? gentleParameters(options)
              : sub !== 'AT_SetStorage' && sub !== 'AT_ReplicaIdentity'
          ) {
            // The severity stays `high`: it decides about an approval (D-20).
            lock = 'SHARE UPDATE EXCLUSIVE'
          }
        }
        d.compatibility.push('additive')
        d.underivedParts = true
        break
      default:
        d.compatibility.push('unknown')
        d.underivedParts = true
        severity = 'unknown'
    }
    held = {
      mode: stronger(LOCK_ORDER, held?.mode ?? lock, lock),
      duration: stronger(DURATION_ORDER, held?.duration ?? duration, duration),
      severity: worstSeverity([held?.severity ?? severity, severity]),
    }
    const notNull = sub === 'AT_SetNotNull'
    const without = notNull ? 'brief' : duration
    const least = notNull ? 'high' : severity
    proven = {
      duration: stronger(DURATION_ORDER, proven?.duration ?? without, without),
      severity: worstSeverity([proven?.severity ?? least, least]),
    }
  }
  if (d.details.notNullWithoutProof !== undefined && proven !== null) {
    d.details.whenNotNullProven = proven
  }
  d.locks.unshift({ mode: 'ACCESS EXCLUSIVE', duration: 'brief', severity: 'high', ...held, on })
  if (d.cascade) dependentsLock(d, on, objtype === 'OBJECT_TABLE')
  if (d.rewrite === 'table' || d.rewrite === 'possible') {
    d.locks[0] = { mode: 'ACCESS EXCLUSIVE', on, duration: 'rewrite', severity: 'critical' }
  }
  void RELKIND_TABLE
}

function dropObjectKind(removeType: string | null): ObjectKind {
  switch (removeType) {
    case 'OBJECT_TABLE':
      return 'table'
    case 'OBJECT_INDEX':
      return 'index'
    case 'OBJECT_VIEW':
      return 'view'
    case 'OBJECT_MATVIEW':
      return 'materialized_view'
    case 'OBJECT_SEQUENCE':
      return 'sequence'
    case 'OBJECT_SCHEMA':
      return 'schema'
    case 'OBJECT_FUNCTION':
      return 'function'
    case 'OBJECT_PROCEDURE':
      return 'procedure'
    case 'OBJECT_TYPE':
    case 'OBJECT_DOMAIN':
      return 'type'
    case 'OBJECT_POLICY':
      return 'policy'
    case 'OBJECT_TRIGGER':
      return 'trigger'
    case 'OBJECT_EXTENSION':
      return 'extension'
    default:
      return 'other'
  }
}

/** What depends on a dropped object goes, or loses a part, with it: it is locked, not named. */
function dependentsLock(d: Draft, of: string, ofTable = false): void {
  d.locks.push({
    mode: 'ACCESS EXCLUSIVE',
    on: `tables and views that depend on ${of}`,
    ...(ofTable ? { of } : {}),
    duration: 'brief',
    severity: 'high',
  })
}

function dropStmt(d: Draft, body: JsonNode): void {
  const kind = dropObjectKind(str(body['removeType']))
  const concurrent = bool(body['concurrent'])
  if (bool(body['missing_ok'])) d.conditionalForm = true
  if (body['behavior'] === 'DROP_CASCADE') d.cascade = true
  d.kind = `DROP ${kind.toUpperCase().replace('_', ' ')}${concurrent ? ' CONCURRENTLY' : ''}`
  if (concurrent) d.autocommitOnly = true
  for (const o of list(body['objects'])) {
    const n = nodeType(o)
    let ref: { schema: string | null; name: string } | null = null
    let table: { schema: string | null; name: string } | undefined
    let ruleTable: { schema: string | null; name: string } | null = null
    if (n?.type === 'List') {
      const parts = names(n.body['items'])
      if (parts !== undefined && parts.length > 0) {
        if (parts.length > 1) {
          ruleTable = {
            schema: parts[parts.length - 3] ?? null,
            name: parts[parts.length - 2] as string,
          }
        }
        if (kind === 'policy' || kind === 'trigger') {
          // [schema.]table.name
          const name = parts[parts.length - 1] as string
          const tableParts = parts.slice(0, -1)
          table = {
            schema: tableParts.length > 1 ? (tableParts[tableParts.length - 2] as string) : null,
            name: tableParts[tableParts.length - 1] as string,
          }
          ref = { schema: table.schema, name }
        } else {
          ref = {
            schema: parts.length > 1 ? (parts[parts.length - 2] as string) : null,
            name: parts[parts.length - 1] as string,
          }
        }
      }
    } else if (n?.type === 'String') {
      ref = { schema: null, name: str(n.body['sval']) ?? '' }
    } else if (n?.type === 'ObjectWithArgs') {
      ref = qualifiedName(n.body['objname'])
    } else if (n?.type === 'TypeName') {
      ref = qualifiedName(n.body['names'])
    }
    if (ref === null) {
      d.underivedParts = true
      continue
    }
    d.objects.push({ kind, ...ref, ...(table === undefined ? {} : { table }), action: 'drop' })
    switch (kind) {
      case 'table':
        d.expectations.push({ kind: 'relation', ...ref, relkinds: ['r', 'p'], present: false })
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(ref),
          duration: 'brief',
          severity: 'high',
        })
        break
      case 'view':
        d.expectations.push({ kind: 'relation', ...ref, relkinds: ['v'], present: false })
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(ref),
          duration: 'brief',
          severity: 'high',
        })
        break
      case 'materialized_view':
        d.expectations.push({ kind: 'relation', ...ref, relkinds: ['m'], present: false })
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(ref),
          duration: 'brief',
          severity: 'high',
        })
        break
      case 'sequence':
        d.expectations.push({ kind: 'relation', ...ref, relkinds: ['S'], present: false })
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(ref),
          duration: 'brief',
          severity: 'high',
        })
        break
      case 'index':
        d.expectations.push({ kind: 'index', ...ref, present: false })
        d.locks.push({
          mode: concurrent ? 'SHARE UPDATE EXCLUSIVE' : 'ACCESS EXCLUSIVE',
          on: `table of ${lockName(ref)}`,
          duration: 'brief',
          severity: concurrent ? 'low' : 'high',
        })
        break
      case 'schema':
        d.expectations.push({ kind: 'schema', name: ref.name, present: false })
        break
      case 'policy':
        if (table !== undefined) {
          d.expectations.push({
            kind: 'policy',
            schema: table.schema,
            table: table.name,
            name: ref.name,
            present: false,
          })
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(table),
            duration: 'brief',
            severity: 'high',
          })
        }
        break
      case 'trigger':
        if (table !== undefined) {
          d.expectations.push({
            kind: 'trigger',
            schema: table.schema,
            table: table.name,
            name: ref.name,
            present: false,
          })
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(table),
            duration: 'brief',
            severity: 'high',
          })
        }
        break
      case 'type':
        d.expectations.push({ kind: 'type', ...ref, present: false })
        break
      case 'extension':
        d.expectations.push({ kind: 'extension', name: ref.name, present: false })
        break
      default:
        if (body['removeType'] === 'OBJECT_RULE' && ruleTable !== null) {
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(ruleTable),
            duration: 'brief',
            severity: 'high',
          })
        }
        d.underivedParts = true
    }
    if (kind === 'extension') {
      d.locks.push({
        mode: 'ACCESS EXCLUSIVE',
        on: `tables and views of the extension ${quotedForLock(ref.name)}`,
        duration: 'brief',
        severity: 'high',
      })
    }
    if (body['removeType'] === 'OBJECT_FOREIGN_TABLE') {
      d.locks.push({
        mode: 'ACCESS EXCLUSIVE',
        on: lockName(ref),
        duration: 'brief',
        severity: 'high',
      })
    }
    if (d.cascade && kind !== 'policy' && kind !== 'trigger') {
      dependentsLock(
        d,
        kind === 'schema' ? quotedForLock(ref.name) : lockName(ref),
        kind === 'table',
      )
    }
  }
  // CASCADE takes everything along that depends on the object, a view for example.
  d.compatibility.push(
    !d.cascade && (kind === 'index' || kind === 'policy' || kind === 'trigger')
      ? 'potentially_breaking'
      : 'destructive',
  )
}

/** Whether a parameter can take the row of a table: no output, and no built-in scalar type. */
function takesRow(parameter: unknown): boolean {
  const p = nodeType(parameter)
  const mode = str(p?.body['mode'])
  if (mode === 'FUNC_PARAM_OUT' || mode === 'FUNC_PARAM_TABLE') return false
  const parts = names(obj(p?.body['argType'])['names'])
  if (parts === undefined) return true
  const builtin = parts.length === 1 || (parts.length === 2 && parts[0] === 'pg_catalog')
  return !(builtin && isAllowedType(parts[parts.length - 1] as string))
}

/** A function a statement creates, as the catalog would give it. */
function functionOf(
  name: { schema: string | null; name: string },
  node: JsonNode,
  definition: string,
  searchPath: readonly string[],
): StoredCodeCatalog['functions'][number] {
  const options = defElems(node['options'])
  const as = nodeType(options.get('as'))
  const items = as?.type === 'List' ? names(as.body['items']) : undefined
  return {
    schema: name.schema ?? searchPath[0] ?? '',
    name: name.name,
    language: (str(nodeType(options.get('language'))?.body['sval']) ?? 'sql').toLowerCase(),
    source: items?.length === 1 ? (items[0] ?? '') : '',
    definition,
    takesRow: list(node['parameters']).some(takesRow),
    extension: null,
  }
}

const FUNCTIONS: ReadonlySet<string> = new Set([
  'OBJECT_FUNCTION',
  'OBJECT_ROUTINE',
  'OBJECT_AGGREGATE',
])

const RENAMED_RELATIONS: ReadonlySet<string> = new Set([
  'OBJECT_TABLE',
  'OBJECT_VIEW',
  'OBJECT_MATVIEW',
  'OBJECT_FOREIGN_TABLE',
  'OBJECT_INDEX',
])

/** A statement, or the ones CREATE SCHEMA carries. */
function withElements(
  statement: Pick<ParsedStatement, 'type' | 'node'>,
): Pick<ParsedStatement, 'type' | 'node'>[] {
  if (statement.type !== 'CreateSchemaStmt') return [statement]
  return list(statement.node['schemaElts']).flatMap((e) => {
    const element = nodeType(e)
    return element === undefined ? [] : [{ type: element.type, node: element.body }]
  })
}

/**
 * The functions a statement may call without doing more than its verb says. `pg_catalog` is
 * searched first, so an unqualified name is the built-in one, unless the file itself creates a
 * function of that name: its parameters may fit better.
 */
class KnownFunctions {
  readonly #major: SupportedMajor
  /** The code the database has (live catalog), when it is known. */
  readonly code: StoredCode | undefined
  /** The search path of the file: which function or relation an unqualified name means. */
  searchPath: readonly string[] = []
  /** The statement noted last gives a relation something to run that is not proven quiet. */
  linked = false
  readonly #created = new Set<string>()
  /** Of those, the ones that can take a row: `t.name` can then be a call. */
  readonly #ofRow = new Set<string>()

  constructor(major: SupportedMajor, catalog?: StoredCodeCatalog) {
    this.#major = major
    this.code = catalog === undefined ? undefined : new StoredCode(major, catalog)
  }

  /** Takes in the function or the relation a statement creates, renames or attaches. */
  note({ type, node }: Pick<ParsedStatement, 'type' | 'node'>, text: string): void {
    this.linked = false
    for (const s of withElements({ type, node })) this.#link(s.type, s.node)
    const renamed = type === 'RenameStmt' && FUNCTIONS.has(str(node['renameType']) ?? '')
    const moved = type === 'AlterObjectSchemaStmt' && FUNCTIONS.has(str(node['objectType']) ?? '')
    const created = type === 'CreateFunctionStmt' ? qualifiedName(node['funcname']) : null
    const name = renamed
      ? str(node['newname'])
      : moved
        ? (qualifiedName(obj(nodeType(node['object'])?.body)['objname'])?.name ?? null)
        : (created?.name ?? null)
    if (name === null) return
    this.#created.add(name)
    if (created === null) this.code?.renameFunction(name)
    else this.code?.addFunction(functionOf(created, node, text, this.searchPath))
    if (created === null || list(node['parameters']).some(takesRow)) this.#ofRow.add(name)
  }

  /** A relation that runs what another one runs: a new name, a copy, a partition, a view. */
  #link(type: string, node: JsonNode): void {
    const linkTo = (a: ReturnType<typeof rangeVar>, b: ReturnType<typeof rangeVar>) => {
      if (a !== null && b !== null && this.code?.link(a, b) === true) this.linked = true
    }
    const link = (to: unknown, from: unknown) => linkTo(rangeVar(to), rangeVar(from))
    const partition = (table: unknown, part: unknown, fresh: boolean) => {
      const a = rangeVar(table)
      const b = rangeVar(part)
      if (a !== null && b !== null && this.code?.partition(a, b, fresh) === true) this.linked = true
    }
    const relation = rangeVar(node['relation'])
    switch (type) {
      case 'RenameStmt':
        if (relation !== null && RENAMED_RELATIONS.has(str(node['renameType']) ?? '')) {
          linkTo({ schema: relation.schema, name: str(node['newname']) ?? '' }, relation)
          // ALTER TABLE renames an index too.
          this.code?.renameIndex()
        }
        return
      case 'AlterObjectSchemaStmt':
        if (relation !== null) {
          linkTo({ schema: str(node['newschema']), name: relation.name }, relation)
        }
        return
      case 'AlterTableStmt':
        for (const c of list(node['cmds'])) {
          const cmd = nodeType(c)?.body
          if (cmd?.['subtype'] === 'AT_AttachPartition') {
            const child = obj(nodeType(cmd['def'])?.body)['name']
            partition(node['relation'], child, false)
            link(child, node['relation'])
          }
        }
        return
      case 'CreateStmt':
        for (const parent of list(node['inhRelations'])) {
          link(node['relation'], parent)
          // Rows added to the table above come down to a partition.
          if (node['partbound'] !== undefined) partition(parent, node['relation'], true)
        }
        for (const e of list(node['tableElts'])) {
          const element = nodeType(e)
          if (element?.type === 'TableLikeClause') {
            link(node['relation'], element.body['relation'])
          }
        }
        return
      case 'ViewStmt': {
        const view = rangeVar(node['view'])
        for (const read of relationsRead(node['query'])) linkTo(view, read)
        return
      }
      default:
    }
  }

  /** Whether `t.name` can be a call of a function the file creates or the database has. */
  ofRow(name: string): boolean {
    return this.#ofRow.has(name) || (this.code?.ofRow(name) ?? false)
  }

  quiet(funcname: unknown): boolean {
    const n = qualifiedName(funcname)
    if (n === null) return false
    if (n.schema !== null && n.schema !== 'pg_catalog') return false
    if (
      n.schema === null &&
      (this.#created.has(n.name) || this.code?.overloaded(n.name, this.searchPath) === true)
    ) {
      return false
    }
    return isQuietBuiltin(this.#major, n.name)
  }
}

/** Where the nodes that carry an operator name it. */
const OPERATOR_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['A_Expr', ['name']],
  ['SubLink', ['operName']],
  ['SortBy', ['useOp']],
])

/** Whether an expression calls a function, or an operator of a named schema, this parser does not know. */
function callsUnknown(known: KnownFunctions, value: unknown): boolean {
  let found = false
  walk(value, (type, node) => {
    if (type === 'FuncCall' && !known.quiet(node['funcname'])) found = true
    // PostgreSQL reads `t.f` and `(t).f` as `f(t)` where t has no such column.
    const parts =
      type === 'ColumnRef'
        ? list(node['fields']).slice(1)
        : type === 'A_Indirection'
          ? list(node['indirection'])
          : []
    if (parts.some((p) => known.ofRow(str(nodeType(p)?.body['sval']) ?? ''))) found = true
    for (const key of OPERATOR_KEYS.get(type) ?? []) {
      const operator = qualifiedName(node[key])
      if (operator !== null && operator.schema !== null && operator.schema !== 'pg_catalog') {
        found = true
      }
    }
    return found ? false : undefined
  })
  return found
}

/** A statement that runs code this parser does not know can change or delete anything. */
function runsExpression(d: Draft, known: KnownFunctions, value: unknown): void {
  if (!callsUnknown(known, value)) return
  d.details.callsFunctions = true
  d.compatibility.push('unknown')
}

/**
 * What a statement does beyond its verb: the rows a `WITH` member, a `MERGE` action, an upsert or
 * the action of a rule deletes or overwrites, and calls of functions this parser does not know,
 * which can do anything. The compatibility class follows: a statement that deletes is
 * `destructive`, one that overwrites is `data_rewrite`, one that calls such a function is
 * `unknown`. The tables of the members are locked, unless the statement only stores the action.
 */
function innerWrites(d: Draft, known: KnownFunctions, body: JsonNode, runs = true): void {
  let found: 'delete' | 'update' | null = null
  const locked = new Set(d.locks.map((l) => l.on))
  const visit = (type: string, node: JsonNode) => {
    if (type === 'DeleteStmt' || node['commandType'] === 'CMD_DELETE') found = 'delete'
    else if (
      found === null &&
      (type === 'UpdateStmt' ||
        node['commandType'] === 'CMD_UPDATE' ||
        obj(node['onConflictClause'])['action'] === 'ONCONFLICT_UPDATE')
    ) {
      found = 'update'
    }
    if (runs && /^(Insert|Update|Delete|Merge)Stmt$/.test(type)) {
      const rel = rangeVar(node['relation'])
      if (rel !== null && !locked.has(lockName(rel))) {
        locked.add(lockName(rel))
        d.locks.push({
          mode: 'ROW EXCLUSIVE',
          on: lockName(rel),
          duration: 'query',
          severity: 'low',
        })
      }
    }
  }
  visit('', body)
  walk(body, (type, node) => {
    visit(type, node)
    return undefined
  })
  if (found !== null) {
    d.details.alsoChanges = found
    d.compatibility.push(found === 'delete' ? 'destructive' : 'data_rewrite')
  }
  runsExpression(d, known, body)
}

function functionArgs(parameters: unknown): string[] | null {
  const out: string[] = []
  for (const p of list(parameters)) {
    const fp = nodeType(p)
    if (fp?.type !== 'FunctionParameter') return null
    const mode = str(fp.body['mode'])
    if (mode === 'FUNC_PARAM_OUT' || mode === 'FUNC_PARAM_TABLE') continue
    const t = typeName(fp.body['argType'])
    if (t === null || t.typmods === '?') return null
    out.push(t.name)
  }
  return out
}

/** Dynamic SQL in a procedural body (PL/pgSQL `EXECUTE`), by its text (OD-55 (c)). */
const DYNAMIC_SQL = /\bEXECUTE\b/i

function createFunction(d: Draft, body: JsonNode): void {
  const name = qualifiedName(body['funcname'])
  const procedure = bool(body['is_procedure'])
  d.kind = `CREATE${bool(body['replace']) ? ' OR REPLACE' : ''} ${procedure ? 'PROCEDURE' : 'FUNCTION'}`
  if (bool(body['replace'])) d.conditionalForm = true
  const opts = defElems(body['options'])
  const security = obj(nodeType(opts.get('security'))?.body)['boolval'] === true
  const setArg = nodeType(opts.get('set'))
  let searchPathSet = false
  for (const o of list(body['options'])) {
    const de = nodeType(o)
    if (de?.type === 'DefElem' && de.body['defname'] === 'set') {
      const v = nodeType(de.body['arg'])
      if (v?.type === 'VariableSetStmt' && str(v.body['name'])?.toLowerCase() === 'search_path') {
        searchPathSet = true
      }
    }
  }
  void setArg
  const language = str(nodeType(opts.get('language'))?.body['sval'])
  if (language !== null && !TRUSTED_LANGUAGES.has(language.toLowerCase())) {
    d.forbidden = { reason: 'untrusted_language', detail: language.toLowerCase().slice(0, 64) }
  }
  const as = nodeType(opts.get('as'))
  let bodyText: string | null = null
  if (as?.type === 'List') {
    const items = names(as.body['items'])
    if (items !== undefined && items.length === 1) bodyText = items[0] ?? null
  } else if (as?.type === 'String') {
    bodyText = str(as.body['sval'])
  }
  d.details.securityDefiner = security
  d.details.searchPathSet = searchPathSet
  d.details.functionCreated = true
  if (bodyText !== null && DYNAMIC_SQL.test(bodyText)) d.details.dynamicSql = true
  const args = functionArgs(body['parameters'])
  if (name === null) {
    d.underivedParts = true
  } else {
    d.objects.push({ kind: procedure ? 'procedure' : 'function', ...name, action: 'create' })
    if (args === null) {
      d.underivedParts = true
    } else {
      d.expectations.push({
        kind: 'function',
        ...name,
        args,
        present: true,
        securityDefiner: security,
        searchPathSet,
        ...(language === null ? {} : { language }),
        body: body['sql_body'] === undefined ? bodyText : null,
      })
    }
  }
  // A replaced function may change behavior for callers.
  d.compatibility.push(bool(body['replace']) ? 'potentially_breaking' : 'additive')
}

/**
 * Whether a created relation is temporary: `TEMP`, `TEMPORARY` or `LOCAL TEMP` (relpersistence
 * `t`), or created in a `pg_temp` schema. A temporary table is session-private and gone at the end
 * of the session: it is never a created persistent table, never an expectation of the migration,
 * and an unqualified name of it does not resolve through the migration's search path (review
 * REV-MIG round 2, P1-1b).
 */
function isTemporary(value: unknown, rel: { schema: string | null; name: string }): boolean {
  const n = nodeType(value)
  const body = n?.type === 'RangeVar' ? n.body : obj(value)
  return (
    str(body['relpersistence']) === 't' ||
    (rel.schema !== null && /^pg_temp(_\d+)?$/.test(rel.schema))
  )
}

/** A temporary table: an object in `pg_temp`, no `createdTable`, no expectation. */
function temporaryTable(
  d: Draft,
  rel: { schema: string | null; name: string },
  kind: string,
): void {
  d.kind = kind
  d.objects.push({ kind: 'table', schema: 'pg_temp', name: rel.name, action: 'create' })
  d.compatibility.push('additive')
  d.sessionOnly = true
}

function createTable(d: Draft, body: JsonNode, rel: { schema: string | null; name: string }): void {
  const ifNotExists = bool(body['if_not_exists'])
  d.kind = `CREATE TABLE${ifNotExists ? ' IF NOT EXISTS' : ''}`
  if (ifNotExists) d.conditionalForm = true
  d.objects.push({ kind: 'table', ...rel, action: 'create' })
  d.details.createdTable = rel
  const partitioned = obj(body['partspec']) !== undefined && body['partspec'] !== undefined
  d.expectations.push({
    kind: 'relation',
    ...rel,
    relkinds: partitioned ? ['p'] : ['r'],
    present: true,
  })
  const columns: string[] = []
  let underived = list(body['inhRelations']).length > 0 || body['partbound'] !== undefined
  for (const e of list(body['tableElts'])) {
    const el = nodeType(e)
    if (el?.type === 'ColumnDef') {
      const name = str(el.body['colname'])
      const serial = serialType(el.body['typeName'])
      const t = serial === null ? typeName(el.body['typeName']) : { name: serial, typmods: null }
      let notNull = serial !== null
      let hasDefault = serial !== null
      for (const k of list(el.body['constraints'])) {
        const contype = str(nodeType(k)?.body['contype'])
        if (contype === 'CONSTR_NOTNULL' || contype === 'CONSTR_PRIMARY') notNull = true
        if (
          contype === 'CONSTR_DEFAULT' ||
          contype === 'CONSTR_IDENTITY' ||
          contype === 'CONSTR_GENERATED'
        )
          hasDefault = true
      }
      if (name === null) {
        underived = true
        continue
      }
      columns.push(name)
      d.expectations.push({
        kind: 'column',
        schema: rel.schema,
        table: rel.name,
        column: name,
        present: true,
        type: t === null ? null : t.name,
        typmods: t === null || t.typmods === '?' ? null : t.typmods,
        // A table-level key can make a column NOT NULL: only a stated value is checked.
        notNull: notNull ? true : null,
        hasDefault: hasDefault ? true : null,
      })
    } else if (el?.type === 'Constraint') {
      const conname = str(el.body['conname'])
      if (conname !== null) {
        d.expectations.push({
          kind: 'constraint',
          schema: rel.schema,
          table: rel.name,
          name: conname,
          present: true,
        })
      }
      // Table-level PRIMARY KEY makes its columns NOT NULL; not derived here.
    } else {
      underived = true
    }
  }
  if (!underived) {
    d.expectations.push({ kind: 'columns_exactly', schema: rel.schema, table: rel.name, columns })
  } else {
    d.underivedParts = true
  }
  d.compatibility.push('additive')
}

function grantStmt(d: Draft, body: JsonNode): void {
  const isGrant = bool(body['is_grant'])
  const objtype = str(body['objtype'])
  d.kind = isGrant ? 'GRANT' : 'REVOKE'
  const privileges: string[] = []
  let all = false
  for (const p of list(body['privileges'])) {
    const ap = nodeType(p)
    const n = str(ap?.body['priv_name'])
    if (n === null || list(ap?.body['cols']).length > 0) {
      d.underivedParts = true
      continue
    }
    privileges.push(n.toUpperCase())
  }
  if (list(body['privileges']).length === 0) all = true
  const grantees: string[] = []
  for (const g of list(body['grantees'])) {
    const r = nodeType(g)
    const type = str(r?.body['roletype'])
    if (type === 'ROLESPEC_PUBLIC') grantees.push('PUBLIC')
    else if (type === 'ROLESPEC_CSTRING') grantees.push(str(r?.body['rolename']) ?? '')
    else d.underivedParts = true
  }
  if (body['targtype'] !== 'ACL_TARGET_OBJECT' || objtype !== 'OBJECT_TABLE' || all) {
    d.underivedParts = true
  }
  const tables: { schema: string | null; name: string }[] = []
  for (const o of list(body['objects'])) {
    const rel = objtype === 'OBJECT_TABLE' ? rangeVar(o) : null
    if (rel === null) {
      d.underivedParts = true
      continue
    }
    tables.push(rel)
    d.objects.push({ kind: 'table', ...rel, action: isGrant ? 'grant' : 'revoke' })
    if (objtype === 'OBJECT_TABLE' && !all && body['targtype'] === 'ACL_TARGET_OBJECT') {
      for (const grantee of grantees) {
        d.expectations.push({
          kind: 'table_privilege',
          schema: rel.schema,
          table: rel.name,
          grantee,
          privileges,
          granted: isGrant,
        })
      }
    }
  }
  if (isGrant) d.details.grantOnTables = tables
  d.compatibility.push(isGrant ? 'additive' : 'potentially_breaking')
}

function variableSet(d: Draft, body: JsonNode): void {
  const kind = str(body['kind'])
  const name = str(body['name'])?.toLowerCase() ?? null
  const local = bool(body['is_local'])
  if (kind === 'VAR_RESET_ALL') {
    forbid(d, 'session_setting', 'RESET ALL')
    return
  }
  if (name === 'role' || name === 'session_authorization') {
    forbid(d, 'role_switch', name === 'role' ? 'SET ROLE' : 'SET SESSION AUTHORIZATION')
    return
  }
  if (
    name === 'transaction_isolation' ||
    name === 'transaction_read_only' ||
    kind === 'VAR_SET_MULTI'
  ) {
    forbid(d, 'transaction_control', 'SET TRANSACTION')
    return
  }
  if (name !== null && ENGINE_SETTINGS.has(name)) {
    forbid(d, 'engine_setting', `${local ? 'SET LOCAL' : 'SET'} ${name}`)
    return
  }
  if (!local) {
    forbid(d, 'session_setting', `SET ${name ?? ''} (without LOCAL)`)
    return
  }
  d.kind = 'SET LOCAL'
  d.compatibility.push('additive')
  d.underivedParts = true
}

/** `CREATE_TABLE_LIKE_INDEXES` of PostgreSQL's `parsenodes.h`. */
const LIKE_INDEXES = 64

/** `TRIGGER_TYPE_INSERT` of PostgreSQL's `pg_trigger.h`. */
const TRIGGER_ON_INSERT = 4

/**
 * What runs the code a statement stores, where that code can do anything: `insert` for an insert
 * trigger or rule, `table` for a default, a check or a partition key, `read` for a view, a rule on
 * it and a policy, `value` for a domain, whose check runs wherever a value of it is made.
 */
type AddedCode = 'insert' | 'table' | 'read' | 'value'

/** The code a statement stores that a later statement runs; a schema can carry its objects. */
function storedCode(
  { type, node }: Pick<ParsedStatement, 'type' | 'node'>,
  known: KnownFunctions,
  loud: (tree: unknown) => boolean = (tree) => callsUnknown(known, tree),
  trigger: (node: JsonNode) => boolean = () => true,
): AddedCode[] {
  switch (type) {
    case 'CreateTrigStmt':
      return (Number(node['events'] ?? 0) & TRIGGER_ON_INSERT) !== 0 && trigger(node)
        ? ['insert']
        : []
    case 'RenameStmt':
      // What is in the schema is found under names nobody has looked at.
      return node['renameType'] === 'OBJECT_SCHEMA' && known.code !== undefined
        ? ['insert', 'table', 'read', 'value']
        : []
    case 'CreateRangeStmt':
      return list(node['params']).some((p) => {
        const param = nodeType(p)?.body
        const called = names(obj(nodeType(param?.['arg'])?.body)['names'])
        return (
          ['subtype_diff', 'canonical'].includes(str(param?.['defname']) ?? '') &&
          called?.at(-1) !== 'float8mi'
        )
      })
        ? ['value']
        : []
    case 'RuleStmt':
      if (node['event'] === 'CMD_INSERT') return ['insert']
      return node['event'] === 'CMD_SELECT' ? ['read'] : []
    case 'CreateStmt':
      return loud(node) ? ['table'] : []
    case 'AlterTableStmt':
      return [
        ...(loud(node) ? (['table'] as const) : []),
        ...(wakesPolicies(node, known) ? (['read'] as const) : []),
      ]
    case 'ViewStmt':
    case 'CreatePolicyStmt':
    case 'AlterPolicyStmt':
      return loud(node) ? ['read'] : []
    case 'CreateTableAsStmt':
      return node['objtype'] === 'OBJECT_MATVIEW' && loud(node) ? ['read'] : []
    case 'CreateDomainStmt':
      return loud(node) ? ['value'] : []
    case 'CreateSchemaStmt':
      return list(node['schemaElts']).flatMap((e) => {
        const element = nodeType(e)
        return element === undefined
          ? []
          : storedCode({ type: element.type, node: element.body }, known, loud, trigger)
      })
    default:
      return []
  }
}

function enablesPolicies(node: JsonNode): boolean {
  return list(node['cmds']).some((c) => nodeType(c)?.body['subtype'] === 'AT_EnableRowSecurity')
}

/** Whether policies that held nobody back do so from now on, and are not quiet. */
function wakesPolicies(node: JsonNode, known: KnownFunctions): boolean {
  const table = rangeVar(node['relation'])
  return (
    table !== null &&
    known.code !== undefined &&
    enablesPolicies(node) &&
    known.code.runs(table, 'policies', known.searchPath).length > 0
  )
}

/** The subcommands of ALTER TABLE that make or check a value for the rows that are there. */
const EVALUATES = new Set([
  'AT_AddColumn',
  'AT_AlterColumnType',
  'AT_AddConstraint',
  'AT_ValidateConstraint',
  'AT_AttachPartition',
])

/**
 * Whether a statement can run code the file stored before it. On which table, view or column the
 * code lies cannot be followed from the text (a view on the table, a partition of it), so the kind
 * of the statement decides. An update, a merge and a delete keep their class: it is at least
 * `data_rewrite` already.
 */
function runsStored(
  { type, node }: Pick<ParsedStatement, 'type' | 'node'>,
  stored: ReadonlySet<AddedCode>,
): boolean {
  if (stored.size === 0) return false
  const reads = stored.has('read') || stored.has('value')
  switch (type) {
    case 'IndexStmt':
      return stored.has('value')
    case 'CreateStmt':
      return stored.has('value') && evaluatedAtOnce(node).length > 0
    case 'AlterTableStmt':
      return list(node['cmds']).some((c) => {
        const sub = str(nodeType(c)?.body['subtype']) ?? ''
        return (
          (stored.has('value') && EVALUATES.has(sub)) ||
          (stored.has('table') && sub === 'AT_AttachPartition')
        )
      })
    case 'CreateSchemaStmt':
      return list(node['schemaElts']).some((e) => {
        const element = nodeType(e)
        return (
          element !== undefined && runsStored({ type: element.type, node: element.body }, stored)
        )
      })
    case 'CreateTableAsStmt':
      return reads && !bool(obj(nodeType(node['into'])?.body ?? node['into'])['skipData'])
    case 'RefreshMatViewStmt':
      return reads && !bool(node['skipData'])
    case 'ExplainStmt': {
      const explained = nodeType(node['query'])
      // Without ANALYZE nothing is written, but planning can evaluate what a view calls.
      if (!optionOn(node['options'], 'analyze') || explained === undefined) return reads
      return runsStored({ type: explained.type, node: explained.body }, stored)
    }
    case 'InsertStmt':
      return true
    case 'ReindexStmt':
      return stored.has('value') || stored.has('table')
    case 'VacuumStmt':
      return (stored.has('value') || stored.has('table')) && buildsAnew(node)
    case 'UpdateStmt':
    case 'DeleteStmt':
    case 'MergeStmt': {
      let inserts = false
      walk(node, (t) => {
        if (t === 'InsertStmt') inserts = true
        return inserts ? false : undefined
      })
      return inserts
    }
    default:
      return false
  }
}

/** Types of `pg_catalog` that are written without it; the parser puts it before `int` or `bool`. */
const BUILTIN_TYPES: ReadonlySet<string> = new Set(
  (
    'bool bpchar bytea char cidr date float4 float8 inet int2 int4 int8 interval json jsonb macaddr ' +
    'money name numeric oid point text time timestamp timestamptz timetz tsquery tsvector uuid ' +
    'varbit varchar xml'
  ).split(' '),
)

/** Whether a type cannot be a domain. */
function isBuiltinType(value: unknown): boolean {
  const parts = names(obj(nodeType(value)?.body ?? value)['names']) ?? []
  return parts.length === 1
    ? BUILTIN_TYPES.has(parts[0] ?? '')
    : parts.length === 2 && parts[0] === 'pg_catalog'
}

/** A plain VACUUM runs nothing; ANALYZE evaluates the indexed expressions, FULL builds them anew. */
function buildsAnew(node: JsonNode): boolean {
  return (
    !bool(node['is_vacuumcmd']) ||
    optionOn(node['options'], 'analyze') ||
    optionOn(node['options'], 'full')
  )
}

/**
 * What of CREATE TABLE is evaluated at once, not with the first row: the bounds of a partition,
 * and in a generated column, a partition key or the index of an exclusion a call with nothing but
 * constants.
 */
function evaluatedAtOnce(node: JsonNode): unknown[] {
  const out: unknown[] = node['partbound'] === undefined ? [] : [node['partbound']]
  const constantCalls = (tree: unknown) =>
    walk(tree, (type, call) => {
      if (type !== 'FuncCall') return undefined
      let ofColumn = false
      walk(call['args'], (t) => {
        if (t === 'ColumnRef') ofColumn = true
        return undefined
      })
      if (!ofColumn) out.push({ FuncCall: call })
      return undefined
    })
  constantCalls(node['partspec'])
  walk(node['tableElts'], (type, constraint) => {
    if (type !== 'Constraint') return undefined
    if (constraint['contype'] === 'CONSTR_GENERATED') constantCalls(constraint['raw_expr'])
    if (constraint['contype'] === 'CONSTR_EXCLUSION') {
      constantCalls([constraint['exclusions'], constraint['where_clause']])
    }
    return undefined
  })
  return out
}

/**
 * What the database already has that this statement sets off and that is not proven quiet: a
 * trigger or a default of the table it adds rows to, a check it validates, a view it reads. Only
 * for statements that are milder without it; the class of the others covers what such code does.
 */
function runsExisting(
  { type, node }: Pick<ParsedStatement, 'type' | 'node'>,
  known: KnownFunctions,
): string[] {
  const { code, searchPath } = known
  if (code === undefined) return []
  const out = new Set<string>()
  const add = (ref: ReturnType<typeof rangeVar>, use: RelationUse) => {
    if (ref === null) return
    for (const what of code.runs(ref, use, searchPath)) out.add(what)
  }
  const rebuildsAnywhere = () => {
    for (const what of code.runsAnywhere('rebuild')) out.add(what)
  }
  const query = (tree: unknown, use: 'insert' | 'plan' = 'insert') => {
    for (const ref of relationsRead(tree)) add(ref, 'read')
    walk(tree, (t, n) => {
      if (t === 'InsertStmt' || (use === 'plan' && /^(?:Update|Delete|Merge)Stmt$/.test(t))) {
        add(rangeVar(n['relation']), use)
      }
      return undefined
    })
  }
  switch (type) {
    case 'CreateSchemaStmt':
      for (const element of withElements({ type, node })) {
        for (const what of runsExisting(element, known)) out.add(what)
      }
      break
    case 'InsertStmt':
      query({ InsertStmt: node })
      break
    case 'CreateTableAsStmt':
      if (!bool(obj(nodeType(node['into'])?.body ?? node['into'])['skipData'])) query(node['query'])
      break
    case 'ExplainStmt': {
      const explained = nodeType(node['query'])
      if (explained !== undefined && optionOn(node['options'], 'analyze')) {
        return runsExisting({ type: explained.type, node: explained.body }, known)
      }
      // Planning can evaluate a call with constants, wherever the tables keep it.
      query(node['query'], 'plan')
      break
    }
    case 'CreateStmt':
      // A new partition: the rows of the default partition are looked through.
      if (node['partbound'] !== undefined) {
        for (const parent of list(node['inhRelations'])) {
          add(rangeVar(parent), 'check')
          add(rangeVar(parent), 'rebuild')
        }
      }
      for (const e of list(node['tableElts'])) {
        const like = nodeType(e)
        if (
          like?.type === 'TableLikeClause' &&
          (Number(like.body['options']) & LIKE_INDEXES) !== 0
        ) {
          add(rangeVar(like.body['relation']), 'rebuild')
        }
      }
      break
    case 'AlterTableStmt':
      for (const c of list(node['cmds'])) {
        const cmd = obj(nodeType(c)?.body)
        const sub = str(cmd['subtype']) ?? ''
        // A column of a domain with a check writes the table anew, and with it its indexes.
        if (sub === 'AT_AddColumn' && !isBuiltinType(obj(nodeType(cmd['def'])?.body)['typeName'])) {
          add(rangeVar(node['relation']), 'rebuild')
        }
        if (sub === 'AT_ValidateConstraint' || sub === 'AT_AttachPartition') {
          add(rangeVar(node['relation']), 'check')
        }
        if (sub === 'AT_AttachPartition') {
          const child = rangeVar(obj(nodeType(cmd['def'])?.body)['name'])
          add(child, 'check')
          // It gets the indexes of the table.
          add(child, 'rebuild')
          add(rangeVar(node['relation']), 'rebuild')
        }
      }
      break
    case 'VacuumStmt': {
      if (!buildsAnew(node)) break
      const tables = list(node['rels']).map((r) => rangeVar(obj(nodeType(r)?.body)['relation']))
      for (const table of tables) add(table, 'rebuild')
      if (tables.length === 0) rebuildsAnywhere()
      break
    }
    case 'ReindexStmt': {
      const named = rangeVar(node['relation'])
      if (named === null) rebuildsAnywhere()
      else if (node['kind'] === 'REINDEX_OBJECT_TABLE') add(named, 'rebuild')
      else for (const what of code.indexRuns(named)) out.add(what)
      break
    }
    default:
  }
  return [...out].slice(0, 5)
}

/** Whether an option of EXPLAIN or VACUUM is given and not switched off. */
function optionOn(options: unknown, name: string): boolean {
  return list(options).some((o) => {
    const option = nodeType(o)?.body
    if (str(option?.['defname']) !== name) return false
    const value = nodeType(option?.['arg'])
    if (value === undefined) return true
    if (value.type === 'Integer') return Number(value.body['ival'] ?? 0) !== 0
    if (value.type === 'Boolean') return bool(value.body['boolval'])
    return !/^(false|off)$/i.test(str(value.body['sval']) ?? '')
  })
}

/** Classifies one parsed statement. */
function classify(
  statement: ParsedStatement,
  known: KnownFunctions,
  trusted: ReadonlySet<string>,
): Draft {
  const { type, node: body } = statement
  const d = draft(
    type
      .replace(/Stmt$/, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toUpperCase(),
  )
  // The database itself belongs to the cluster's operator, not to a migration: its grants,
  // comment, label, owner and name, like ALTER DATABASE below. An execution role may own its
  // database (ADR-0034 §3.1), so these would otherwise run (a REVOKE CONNECT from ExponetDB).
  const objectType = str(body['objtype']) ?? str(body['objectType']) ?? str(body['renameType'])
  if (
    objectType === 'OBJECT_DATABASE' &&
    ['GrantStmt', 'CommentStmt', 'SecLabelStmt', 'AlterOwnerStmt', 'RenameStmt'].includes(type)
  ) {
    return forbid(d, 'database', type)
  }
  switch (type) {
    case 'TransactionStmt':
      return forbid(d, 'transaction_control', str(body['kind']) ?? 'transaction control')
    case 'VariableSetStmt':
      variableSet(d, body)
      return d
    case 'DiscardStmt':
      return forbid(d, 'discard', 'DISCARD')
    case 'CreateRoleStmt':
    case 'AlterRoleStmt':
    case 'AlterRoleSetStmt':
    case 'DropRoleStmt':
    case 'GrantRoleStmt':
    case 'ReassignOwnedStmt':
      return forbid(d, 'role_management', type)
    case 'AlterSystemStmt':
      return forbid(d, 'alter_system', 'ALTER SYSTEM')
    case 'CreatedbStmt':
    case 'DropdbStmt':
    case 'AlterDatabaseStmt':
    case 'AlterDatabaseSetStmt':
    case 'AlterDatabaseRefreshCollStmt':
      return forbid(d, 'database', type)
    case 'CreateTableSpaceStmt':
    case 'DropTableSpaceStmt':
    case 'AlterTableSpaceOptionsStmt':
    case 'AlterTableMoveAllStmt':
      return forbid(d, 'tablespace', type)
    case 'LoadStmt':
      return forbid(d, 'load', 'LOAD')
    case 'CheckPointStmt':
    case 'CreateSubscriptionStmt':
    case 'AlterSubscriptionStmt':
    case 'DropSubscriptionStmt':
    case 'CreatePublicationStmt':
    case 'AlterPublicationStmt':
    case 'CreateFdwStmt':
    case 'AlterFdwStmt':
    case 'CreateForeignServerStmt':
    case 'AlterForeignServerStmt':
    case 'CreateUserMappingStmt':
    case 'AlterUserMappingStmt':
    case 'DropUserMappingStmt':
    case 'CreateEventTrigStmt':
    case 'AlterEventTrigStmt':
    case 'CreatePLangStmt':
      return forbid(d, 'privileged', type)
    case 'PrepareStmt':
    case 'ExecuteStmt':
    case 'DeallocateStmt':
    case 'DeclareCursorStmt':
    case 'FetchStmt':
    case 'ClosePortalStmt':
    case 'ListenStmt':
    case 'UnlistenStmt':
      return forbid(d, 'cursor_or_prepared', type)
    case 'CopyStmt':
      if (str(body['filename']) !== null || bool(body['is_program'])) {
        return forbid(
          d,
          'copy_server_file',
          bool(body['is_program']) ? 'COPY … PROGRAM' : 'COPY … FILE',
        )
      }
      // COPY FROM STDIN has no data in a migration file; COPY TO STDOUT returns rows.
      return forbid(d, 'copy_server_file', 'COPY')
    default:
      break
  }
  if (touchesLedger({ [type]: body })) {
    return forbid(d, 'ledger_schema', 'the exponetdb schema')
  }
  const setting = settingsCall(body)
  if (setting !== null) {
    return forbid(d, 'engine_setting', setting)
  }
  switch (type) {
    case 'CreateStmt': {
      const rel = rangeVar(body['relation'])
      if (rel === null) {
        d.compatibility.push('unknown')
        d.underivedParts = true
        return d
      }
      runsExpression(d, known, evaluatedAtOnce(body))
      if (isTemporary(body['relation'], rel)) {
        temporaryTable(d, rel, 'CREATE TEMP TABLE')
        return d
      }
      createTable(d, body, rel)
      createTableLocks(d, body, rel)
      return d
    }
    case 'AlterTableStmt':
      d.kind = `ALTER ${str(body['objtype']) === 'OBJECT_INDEX' ? 'INDEX' : 'TABLE'}`
      alterTable(d, body)
      // Defaults, generated columns, checks and USING are evaluated for the existing rows; SET
      // DEFAULT alone is not.
      runsExpression(
        d,
        known,
        list(body['cmds']).filter((c) => nodeType(c)?.body['subtype'] !== 'AT_ColumnDefault'),
      )
      // Dropped with CASCADE, a column or a constraint takes along what depends on it.
      if (
        list(body['cmds']).some((c) => {
          const cmd = nodeType(c)?.body
          return (
            cmd?.['behavior'] === 'DROP_CASCADE' &&
            (cmd['subtype'] === 'AT_DropColumn' || cmd['subtype'] === 'AT_DropConstraint')
          )
        })
      ) {
        d.compatibility.push('destructive')
      }
      return d
    case 'IndexStmt': {
      const rel = rangeVar(body['relation'])
      const concurrent = bool(body['concurrent'])
      const name = str(body['idxname'])
      d.kind = `CREATE${bool(body['unique']) ? ' UNIQUE' : ''} INDEX${concurrent ? ' CONCURRENTLY' : ''}${bool(body['if_not_exists']) ? ' IF NOT EXISTS' : ''}`
      if (bool(body['if_not_exists'])) d.conditionalForm = true
      d.autocommitOnly = concurrent
      if (rel === null) {
        d.compatibility.push('unknown')
        d.underivedParts = true
        return d
      }
      const only = obj(nodeType(body['relation'])?.body ?? body['relation'])['inh'] !== true
      d.details.createIndex = { concurrent, table: rel, only }
      if (bool(body['unique'])) d.details.needsDistinctRows = rel
      if (name !== null) {
        d.objects.push({ kind: 'index', schema: rel.schema, name, table: rel, action: 'create' })
        d.expectations.push({
          kind: 'index',
          schema: rel.schema,
          name,
          table: rel,
          present: true,
          unique: bool(body['unique']),
          method: str(body['accessMethod']) ?? 'btree',
          partial: body['whereClause'] !== undefined,
          keyCount: list(body['indexParams']).length,
        })
      } else {
        // An unnamed index gets a generated name: not derivable.
        d.underivedParts = true
      }
      d.objects.push({ kind: 'table', ...rel, action: 'alter' })
      d.locks.push({
        mode: concurrent ? 'SHARE UPDATE EXCLUSIVE' : 'SHARE',
        on: lockName(rel),
        duration: 'scan',
        severity: concurrent ? 'low' : 'high',
      })
      d.compatibility.push(bool(body['unique']) ? 'potentially_breaking' : 'additive')
      // The key and the predicate are evaluated for every row.
      runsExpression(d, known, [body['indexParams'], body['whereClause']])
      return d
    }
    case 'DropStmt':
      dropStmt(d, body)
      return d
    case 'RenameStmt': {
      const rel = rangeVar(body['relation'])
      const newname = str(body['newname'])
      const sub = str(body['subname'])
      const renameType = str(body['renameType'])
      d.kind = 'RENAME'
      d.details.rename = true
      const renamed =
        renameType === 'OBJECT_DOMAIN' || renameType === 'OBJECT_TYPE' ? objectName(body) : null
      if (renamed !== null && newname !== null) {
        d.details.domain = {
          schema: renamed.schema,
          name: newname,
          from: renamed,
          renamed: true,
          checked: false,
        }
      }
      d.compatibility.push('potentially_breaking')
      if (rel !== null && newname !== null) {
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'brief',
          severity: 'high',
        })
        if (renameType === 'OBJECT_COLUMN' && sub !== null) {
          d.objects.push({
            kind: 'column',
            schema: rel.schema,
            name: sub,
            table: rel,
            action: 'rename',
          })
          d.expectations.push(
            { kind: 'column', schema: rel.schema, table: rel.name, column: sub, present: false },
            { kind: 'column', schema: rel.schema, table: rel.name, column: newname, present: true },
          )
        } else if (renameType === 'OBJECT_TABLE') {
          d.objects.push({ kind: 'table', ...rel, action: 'rename' })
          d.details.renamedTo = { schema: rel.schema, name: newname }
          d.expectations.push(
            { kind: 'relation', ...rel, relkinds: ['r', 'p'], present: false },
            {
              kind: 'relation',
              schema: rel.schema,
              name: newname,
              relkinds: ['r', 'p'],
              present: true,
            },
          )
        } else {
          d.objects.push({ kind: 'relation', ...rel, action: 'rename' })
          if (renameType !== null && RENAMED_RELATIONS.has(renameType)) {
            d.details.renamedTo = { schema: rel.schema, name: newname }
          }
          d.underivedParts = true
        }
      } else {
        d.underivedParts = true
      }
      return d
    }
    case 'CreatePolicyStmt': {
      const rel = rangeVar(body['table'])
      const name = str(body['policy_name'])
      d.kind = 'CREATE POLICY'
      const cmd = str(body['cmd_name']) ?? 'all'
      const roles: string[] = []
      for (const r of list(body['roles'])) {
        const rs = nodeType(r)
        const t = str(rs?.body['roletype'])
        roles.push(t === 'ROLESPEC_PUBLIC' ? 'public' : (str(rs?.body['rolename']) ?? '?'))
      }
      const alwaysTrue = (expr: unknown) =>
        obj(nodeType(expr)?.body['boolval'])['boolval'] === true &&
        nodeType(expr)?.type === 'A_Const'
      if (cmd !== 'select' && (alwaysTrue(body['qual']) || alwaysTrue(body['with_check']))) {
        d.details.policyAlwaysTrue = true
      }
      if (rel !== null && name !== null) {
        d.objects.push({ kind: 'policy', schema: rel.schema, name, table: rel, action: 'create' })
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'brief',
          severity: 'high',
        })
        d.expectations.push({
          kind: 'policy',
          schema: rel.schema,
          table: rel.name,
          name,
          present: true,
          command: cmd,
          permissive: body['permissive'] !== false,
          roles: roles.length === 0 ? ['public'] : roles,
        })
      } else {
        d.underivedParts = true
      }
      d.compatibility.push(body['permissive'] === false ? 'potentially_breaking' : 'additive')
      return d
    }
    case 'AlterPolicyStmt': {
      const rel = rangeVar(body['table'])
      d.kind = 'ALTER POLICY'
      if (rel !== null) {
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'brief',
          severity: 'high',
        })
        d.objects.push({
          kind: 'policy',
          schema: rel.schema,
          name: str(body['policy_name']) ?? '?',
          table: rel,
          action: 'alter',
        })
      }
      d.compatibility.push('potentially_breaking')
      d.underivedParts = true
      return d
    }
    case 'GrantStmt':
      grantStmt(d, body)
      return d
    case 'AlterDefaultPrivilegesStmt':
      d.kind = 'ALTER DEFAULT PRIVILEGES'
      d.compatibility.push('additive')
      d.underivedParts = true
      return d
    case 'CreateFunctionStmt':
      createFunction(d, body)
      return d
    case 'CreateTrigStmt': {
      const rel = rangeVar(body['relation'])
      const name = str(body['trigname'])
      d.kind = `CREATE${bool(body['replace']) ? ' OR REPLACE' : ''} TRIGGER`
      if (rel !== null && name !== null) {
        d.objects.push({ kind: 'trigger', schema: rel.schema, name, table: rel, action: 'create' })
        d.locks.push({
          mode: 'SHARE ROW EXCLUSIVE',
          on: lockName(rel),
          duration: 'brief',
          severity: 'medium',
        })
        d.expectations.push({
          kind: 'trigger',
          schema: rel.schema,
          table: rel.name,
          name,
          present: true,
        })
      } else {
        d.underivedParts = true
      }
      d.compatibility.push('potentially_breaking')
      return d
    }
    case 'ViewStmt': {
      const rel = rangeVar(body['view'])
      d.kind = `CREATE${bool(body['replace']) ? ' OR REPLACE' : ''} VIEW`
      if (setsViewSecurity(body['options'])) d.details.viewSecurity = true
      if (bool(body['replace'])) d.conditionalForm = true
      if (rel !== null) {
        d.objects.push({ kind: 'view', ...rel, action: 'create' })
        d.expectations.push({ kind: 'relation', ...rel, relkinds: ['v'], present: true })
        // A view that is there is locked like by ALTER VIEW; one that is not, is only created.
        if (bool(body['replace']) && !isTemporary(body['view'], rel)) {
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(rel),
            duration: 'brief',
            severity: 'high',
          })
        }
      }
      d.compatibility.push(bool(body['replace']) ? 'potentially_breaking' : 'additive')
      return d
    }
    case 'CreateTableAsStmt': {
      const into = obj(nodeType(body['into'])?.body ?? body['into'])
      const rel = rangeVar(into['rel'])
      const matview = body['objtype'] === 'OBJECT_MATVIEW'
      d.kind = matview ? 'CREATE MATERIALIZED VIEW' : 'CREATE TABLE AS'
      if (bool(body['if_not_exists'])) d.conditionalForm = true
      // WITH NO DATA only stores the query.
      if (!bool(into['skipData'])) innerWrites(d, known, body)
      if (rel !== null && !matview && isTemporary(into['rel'], rel)) {
        temporaryTable(d, rel, 'CREATE TEMP TABLE AS')
        d.underivedParts = true
        return d
      }
      if (rel !== null) {
        d.objects.push({ kind: matview ? 'materialized_view' : 'table', ...rel, action: 'create' })
        d.expectations.push({
          kind: 'relation',
          ...rel,
          relkinds: matview ? ['m'] : ['r'],
          present: true,
        })
      }
      // The query runs: its reads and function calls are not derivable.
      d.underivedParts = true
      d.compatibility.push('additive')
      return d
    }
    case 'RefreshMatViewStmt': {
      const rel = rangeVar(body['relation'])
      const concurrent = bool(body['concurrent'])
      d.kind = `REFRESH MATERIALIZED VIEW${concurrent ? ' CONCURRENTLY' : ''}`
      if (rel !== null) {
        d.locks.push({
          mode: concurrent ? 'EXCLUSIVE' : 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'query',
          severity: concurrent ? 'medium' : 'high',
        })
      }
      d.compatibility.push('data_rewrite')
      d.underivedParts = true
      return d
    }
    case 'CreateSeqStmt': {
      const rel = rangeVar(body['sequence'])
      d.kind = 'CREATE SEQUENCE'
      if (bool(body['if_not_exists'])) d.conditionalForm = true
      if (rel !== null) {
        d.objects.push({ kind: 'sequence', ...rel, action: 'create' })
        d.expectations.push({ kind: 'relation', ...rel, relkinds: ['S'], present: true })
      }
      d.compatibility.push('additive')
      return d
    }
    case 'AlterSeqStmt':
      d.kind = 'ALTER SEQUENCE'
      {
        // nextval() waits for it, and with it every insert that takes a number from the sequence.
        const rel = rangeVar(body['sequence'])
        if (rel !== null) {
          d.locks.push({
            mode: 'SHARE ROW EXCLUSIVE',
            on: lockName(rel),
            duration: 'brief',
            severity: 'medium',
          })
        }
      }
      d.compatibility.push('potentially_breaking')
      d.underivedParts = true
      return d
    case 'CreateSchemaStmt': {
      const name = str(body['schemaname'])
      d.kind = 'CREATE SCHEMA'
      if (bool(body['if_not_exists'])) d.conditionalForm = true
      if (name !== null) {
        d.objects.push({ kind: 'schema', schema: null, name, action: 'create' })
        d.expectations.push({ kind: 'schema', name, present: true })
      }
      if (list(body['schemaElts']).length > 0) d.underivedParts = true
      const made = new Set<string>()
      for (const e of withElements({ type, node: body })) {
        const created = e.type === 'CreateStmt' ? rangeVar(e.node['relation']) : null
        if (created === null) continue
        made.add(created.name)
        const before = d.locks.length
        createTableLocks(d, e.node, created)
        // An element sees the new schema first: the tables made so far wait for nobody.
        const added = d.locks.splice(before).filter((l) => {
          const on = lockedRelation(l.on)
          return !(on !== null && made.has(on.name) && (on.schema === null || on.schema === name))
        })
        d.locks.push(...added)
      }
      runsExpression(
        d,
        known,
        withElements({ type, node: body }).map((e) => evaluatedAtOnce(e.node)),
      )
      d.compatibility.push('additive')
      return d
    }
    case 'CreateEnumStmt': {
      const n = qualifiedName(body['typeName'])
      d.kind = 'CREATE TYPE AS ENUM'
      const labels = list(body['vals']).map((v) => str(nodeType(v)?.body['sval']) ?? '')
      if (n !== null) {
        d.objects.push({ kind: 'type', ...n, action: 'create' })
        d.expectations.push({ kind: 'enum_labels', ...n, labels, exact: true })
      }
      d.compatibility.push('additive')
      return d
    }
    case 'AlterEnumStmt': {
      const n = qualifiedName(body['typeName'])
      const value = str(body['newVal'])
      d.kind = body['oldVal'] === undefined ? 'ALTER TYPE ADD VALUE' : 'ALTER TYPE RENAME VALUE'
      if (bool(body['skipIfNewValExists'])) d.conditionalForm = true
      if (n !== null && value !== null) {
        d.objects.push({ kind: 'type', ...n, action: 'alter' })
        d.expectations.push({ kind: 'enum_labels', ...n, labels: [value], exact: false })
        if (body['oldVal'] === undefined) {
          d.details.enumValueAdded = { type: qualified(n), value }
        }
      }
      d.compatibility.push(body['oldVal'] === undefined ? 'additive' : 'potentially_breaking')
      return d
    }
    case 'CompositeTypeStmt':
    case 'CreateDomainStmt':
    case 'CreateRangeStmt': {
      const n =
        type === 'CompositeTypeStmt'
          ? rangeVar(body['typevar'])
          : qualifiedName(type === 'CreateDomainStmt' ? body['domainname'] : body['typeName'])
      d.kind = type === 'CreateDomainStmt' ? 'CREATE DOMAIN' : 'CREATE TYPE'
      if (n !== null) {
        d.objects.push({ kind: 'type', ...n, action: 'create' })
        d.expectations.push({ kind: 'type', ...n, present: true })
        if (type === 'CreateDomainStmt') {
          const parts = list(body['constraints']).map((c) => obj(nodeType(c)?.body))
          const own = parts.find((k) => str(k['contype']) === 'CONSTR_DEFAULT')
          d.details.domain = {
            ...n,
            from: plainTypeName(body['typeName']),
            checked: parts.some((k) =>
              ['CONSTR_CHECK', 'CONSTR_NOTNULL'].includes(str(k['contype']) ?? ''),
            ),
            ...(own === undefined ? {} : { computed: volatileExpression(own['raw_expr']) }),
          }
        }
      }
      d.compatibility.push('additive')
      return d
    }
    case 'CreateExtensionStmt': {
      const name = str(body['extname'])
      d.kind = `CREATE EXTENSION${bool(body['if_not_exists']) ? ' IF NOT EXISTS' : ''}`
      if (name === null || !trusted.has(name)) {
        return forbid(d, 'extension_not_trusted', name ?? '?')
      }
      if (bool(body['if_not_exists'])) d.conditionalForm = true
      d.details.extensionCreated = name
      d.objects.push({ kind: 'extension', schema: null, name, action: 'create' })
      const version = str(nodeType(defElems(body['options']).get('new_version'))?.body['sval'])
      d.expectations.push({ kind: 'extension', name, present: true, version })
      d.compatibility.push('additive')
      return d
    }
    case 'CommentStmt': {
      const objtype = str(body['objtype'])
      const text = str(body['comment'])
      d.kind = 'COMMENT ON'
      const target = nodeType(body['object'])
      const parts = target?.type === 'List' ? names(target.body['items']) : undefined
      if (objtype === 'OBJECT_TABLE' && parts !== undefined && parts.length > 0) {
        d.expectations.push({
          kind: 'comment',
          target: 'table',
          schema: parts.length > 1 ? (parts[parts.length - 2] as string) : null,
          table: parts[parts.length - 1] as string,
          text,
        })
      } else if (objtype === 'OBJECT_COLUMN' && parts !== undefined && parts.length >= 2) {
        d.expectations.push({
          kind: 'comment',
          target: 'column',
          schema: parts.length > 2 ? (parts[parts.length - 3] as string) : null,
          table: parts[parts.length - 2] as string,
          column: parts[parts.length - 1] as string,
          text,
        })
      } else {
        d.underivedParts = true
      }
      d.compatibility.push('additive')
      return d
    }
    case 'DoStmt': {
      d.kind = 'DO'
      d.procedural = true
      const doArgs = defElems(body['args'])
      const doLanguage = str(nodeType(doArgs.get('language'))?.body['sval'])
      if (doLanguage !== null && !TRUSTED_LANGUAGES.has(doLanguage.toLowerCase())) {
        d.forbidden = {
          reason: 'untrusted_language',
          detail: doLanguage.toLowerCase().slice(0, 64),
        }
      }
      const as = nodeType(doArgs.get('as'))
      const code = str(as?.body['sval']) ?? ''
      if (DYNAMIC_SQL.test(code)) d.details.dynamicSql = true
      d.conditional =
        /\b(pg_roles|pg_catalog|to_regclass|to_regproc|to_regtype|information_schema|pg_namespace|pg_class|pg_proc|current_setting)\b/i.test(
          code,
        )
      d.compatibility.push('unknown')
      d.underivedParts = true
      return d
    }
    case 'CallStmt':
      d.kind = 'CALL'
      d.procedural = true
      d.compatibility.push('unknown')
      d.underivedParts = true
      return d
    case 'InsertStmt':
    case 'UpdateStmt':
    case 'DeleteStmt':
    case 'MergeStmt': {
      const rel = rangeVar(body['relation'])
      const verb = type.replace('Stmt', '').toLowerCase() as
        | 'insert'
        | 'update'
        | 'delete'
        | 'merge'
      d.kind = verb.toUpperCase()
      d.details.dataChange = verb
      // `INSERT … VALUES (…)` writes the rows it names and reads nothing (the lock rule, VC-032).
      if (verb === 'insert') {
        const select = nodeType(body['selectStmt'])
        if (select?.type === 'SelectStmt' && Array.isArray(select.body['valuesLists'])) {
          d.details.insertValuesOnly = true
        }
      }
      if (rel !== null) {
        d.objects.push({ kind: 'table', ...rel, action: 'write' })
        d.locks.push({
          mode: 'ROW EXCLUSIVE',
          on: lockName(rel),
          duration: 'query',
          severity: 'low',
        })
      }
      const unbounded =
        (verb === 'update' || verb === 'delete') && body['whereClause'] === undefined
      d.details.unboundedDataChange = unbounded
      d.compatibility.push(
        verb === 'delete'
          ? 'destructive'
          : verb === 'insert'
            ? 'additive'
            : unbounded
              ? 'data_rewrite'
              : 'data_rewrite',
      )
      innerWrites(d, known, body)
      // Data changes are covered only by verify.sql (verification.md §3).
      d.underivedParts = true
      return d
    }
    case 'TruncateStmt':
      d.kind = 'TRUNCATE'
      d.details.dataChange = 'truncate'
      // CASCADE empties every table that references these.
      if (body['behavior'] === 'DROP_CASCADE') d.cascade = true
      for (const r of list(body['relations'])) {
        const rel = rangeVar(r)
        if (rel !== null) {
          d.objects.push({ kind: 'table', ...rel, action: 'write' })
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(rel),
            duration: 'brief',
            severity: 'high',
          })
        }
      }
      d.compatibility.push('destructive')
      d.underivedParts = true
      return d
    case 'VacuumStmt': {
      const vacuum = bool(body['is_vacuumcmd'])
      const full = optionOn(body['options'], 'full')
      d.kind = vacuum ? (full ? 'VACUUM FULL' : 'VACUUM') : 'ANALYZE'
      d.autocommitOnly = vacuum
      for (const r of list(body['rels'])) {
        const rel = rangeVar(obj(nodeType(r)?.body)['relation'])
        if (rel !== null) {
          d.locks.push({
            mode: full ? 'ACCESS EXCLUSIVE' : 'SHARE UPDATE EXCLUSIVE',
            on: lockName(rel),
            duration: full ? 'rewrite' : 'scan',
            severity: full ? 'critical' : 'low',
          })
        }
      }
      if (full && list(body['rels']).length === 0) {
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: 'every table of the database',
          duration: 'rewrite',
          severity: 'critical',
        })
      }
      if (full) d.rewrite = 'table'
      d.compatibility.push(full ? 'data_rewrite' : 'additive')
      d.underivedParts = true
      return d
    }
    case 'ReindexStmt': {
      const concurrent = list(body['params']).some(
        (o) => str(nodeType(o)?.body['defname']) === 'concurrently',
      )
      d.kind = `REINDEX${concurrent ? ' CONCURRENTLY' : ''}`
      d.details.buildsIndex = true
      d.autocommitOnly =
        concurrent ||
        body['kind'] === 'REINDEX_OBJECT_SCHEMA' ||
        body['kind'] === 'REINDEX_OBJECT_DATABASE' ||
        body['kind'] === 'REINDEX_OBJECT_SYSTEM'
      const rel = rangeVar(body['relation'])
      if (rel !== null) {
        d.locks.push({
          mode: concurrent ? 'SHARE UPDATE EXCLUSIVE' : 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'scan',
          severity: concurrent ? 'low' : 'critical',
        })
      } else {
        d.locks.push({
          mode: concurrent ? 'SHARE UPDATE EXCLUSIVE' : 'ACCESS EXCLUSIVE',
          on: 'every table of the schema or database',
          duration: 'scan',
          severity: concurrent ? 'low' : 'critical',
        })
      }
      d.compatibility.push('additive')
      d.underivedParts = true
      return d
    }
    case 'ClusterStmt': {
      const rel = rangeVar(body['relation'])
      d.kind = 'CLUSTER'
      d.autocommitOnly = rel === null
      if (rel === null) {
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: 'every table clustered before',
          duration: 'rewrite',
          severity: 'critical',
        })
      }
      if (rel !== null) {
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'rewrite',
          severity: 'critical',
        })
      }
      d.rewrite = 'table'
      d.compatibility.push('data_rewrite')
      d.underivedParts = true
      return d
    }
    case 'LockStmt': {
      d.kind = 'LOCK'
      // The parser numbers the modes from 1; an unknown number counts as the strongest.
      const mode = LOCK_ORDER[Number(body['mode']) - 1] ?? 'ACCESS EXCLUSIVE'
      for (const r of list(body['relations'])) {
        const rel = rangeVar(r)
        if (rel !== null) {
          d.locks.push({
            mode,
            on: lockName(rel),
            duration: 'query',
            severity: 'high',
          })
        }
      }
      d.compatibility.push('additive')
      d.underivedParts = true
      return d
    }
    case 'AlterObjectSchemaStmt': {
      // ALTER TABLE … SET SCHEMA moves the relation under a new name and takes ACCESS EXCLUSIVE
      // like every ALTER TABLE (review REV-MIG round 3, R3-2); other object kinds as before.
      const objtype = str(body['objectType'])
      const rel = rangeVar(body['relation'])
      const newschema = str(body['newschema'])
      const moved =
        objtype === 'OBJECT_DOMAIN' || objtype === 'OBJECT_TYPE' ? objectName(body) : null
      if (moved !== null) {
        d.details.domain = {
          schema: newschema,
          name: moved.name,
          from: moved,
          renamed: true,
          checked: false,
        }
      }
      if (objtype === 'OBJECT_TABLE' && rel !== null && newschema !== null) {
        d.kind = 'ALTER TABLE SET SCHEMA'
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: lockName(rel),
          duration: 'brief',
          severity: 'high',
        })
        d.objects.push({ kind: 'table', ...rel, action: 'rename' })
        d.details.renamedTo = { schema: newschema, name: rel.name }
        d.expectations.push(
          { kind: 'relation', ...rel, relkinds: ['r', 'p'], present: false },
          {
            kind: 'relation',
            schema: newschema,
            name: rel.name,
            relkinds: ['r', 'p'],
            present: true,
          },
        )
        d.compatibility.push('potentially_breaking')
        return d
      }
      if (rel !== null || objtype === 'OBJECT_EXTENSION') {
        d.locks.push({
          mode: 'ACCESS EXCLUSIVE',
          on: rel === null ? 'tables and views of the extension' : lockName(rel),
          duration: 'brief',
          severity: 'high',
        })
      }
      d.compatibility.push('unknown')
      d.underivedParts = true
      return d
    }
    case 'AlterOwnerStmt':
    case 'AlterFunctionStmt':
    case 'AlterDomainStmt':
    case 'AlterTypeStmt':
    case 'DefineStmt':
    case 'CreateCastStmt':
    case 'CreateOpClassStmt':
    case 'CreateOpFamilyStmt':
    case 'AlterOpFamilyStmt':
    case 'CreateStatsStmt':
    case 'AlterStatsStmt':
    case 'CreateConversionStmt':
    case 'CreateTransformStmt':
    case 'SecLabelStmt':
    case 'CreateForeignTableStmt':
    case 'ImportForeignSchemaStmt':
    case 'AlterCollationStmt':
    case 'CreateAmStmt':
    case 'RuleStmt':
    case 'AlterExtensionStmt':
    case 'AlterExtensionContentsStmt':
      if (type === 'RuleStmt') {
        // Its action runs with every later statement on the table.
        d.kind = 'CREATE RULE'
        innerWrites(d, known, body, false)
        const rel = rangeVar(body['relation'])
        if (rel !== null) {
          d.locks.push({
            mode: 'ACCESS EXCLUSIVE',
            on: lockName(rel),
            duration: 'brief',
            severity: 'high',
          })
        }
      }
      if (type === 'CreateForeignTableStmt') {
        const base = obj(body['base'])
        const table = rangeVar(base['relation'])
        if (table !== null) createTableLocks(d, base, table)
      }
      if (type === 'AlterDomainStmt') {
        // A new constraint or NOT NULL reads every table with a column of the domain; writes wait.
        const domain = qualifiedName(body['typeName'])
        const sub = str(body['subtype'])
        if (domain !== null) {
          d.details.domain = {
            ...domain,
            from: domain,
            checked: sub === 'O' || sub === 'C',
            ...(sub === 'T' ? { computed: volatileExpression(body['def']) } : {}),
          }
        }
        const checks =
          sub === 'O' || (sub === 'C' && !bool(obj(nodeType(body['def'])?.body)['skip_validation']))
        if (domain !== null && (checks || sub === 'V')) {
          d.locks.push({
            mode: 'SHARE',
            on: `tables that use ${lockName(domain)}`,
            duration: 'scan',
            severity: 'high',
          })
        }
      }
      d.compatibility.push(type === 'RuleStmt' ? 'potentially_breaking' : 'unknown')
      d.underivedParts = true
      return d
    case 'SelectStmt':
      // A top-level SELECT can call functions with any effect.
      d.kind = 'SELECT'
      d.procedural = true
      innerWrites(d, known, body)
      d.compatibility.push('unknown')
      d.underivedParts = true
      return d
    case 'NotifyStmt':
      d.kind = 'NOTIFY'
      d.compatibility.push('additive')
      d.underivedParts = true
      return d
    case 'ExplainStmt':
      // ANALYZE runs the statement it explains, with everything it changes: its class is the class
      // of that statement. Without it, planning can still evaluate the functions it calls.
      if (optionOn(body['options'], 'analyze')) {
        d.kind = 'EXPLAIN ANALYZE'
        innerWrites(d, known, body)
        const explained = nodeType(body['query'])
        const inner =
          explained === undefined
            ? undefined
            : classify({ ...statement, type: explained.type, node: explained.body }, known, trusted)
        d.compatibility.push(...(inner?.compatibility ?? ['unknown' as const]))
        // A CREATE TABLE AS runs a query as a SELECT does (procedural.ts).
        d.procedural = (inner?.procedural ?? true) || explained?.type === 'CreateTableAsStmt'
        d.objects.push(...(inner?.objects ?? []))
        d.forbidden = inner?.forbidden ?? null
      } else {
        runsExpression(d, known, body)
      }
      d.compatibility.push('additive')
      d.underivedParts = true
      return d
    case 'VariableShowStmt':
      d.compatibility.push('additive')
      d.underivedParts = true
      return d
    // Measured without a lock on a relation.
    case 'ConstraintsSetStmt':
    case 'AlterOperatorStmt':
    case 'AlterTSConfigurationStmt':
      d.compatibility.push('unknown')
      d.underivedParts = true
      return d
    default:
      // No rule for it, so none for its locks either.
      d.locks.push({
        mode: 'ACCESS EXCLUSIVE',
        on: 'tables the analysis cannot tell',
        duration: 'query',
        severity: 'unknown',
      })
      d.compatibility.push('unknown')
      d.underivedParts = true
      return d
  }
}

export interface AnalyzeOptions {
  /** Extensions the project lists as trusted: `CREATE EXTENSION` of another is refused. */
  readonly trustedExtensions?: readonly string[]
  /** What the files of one plan share ({@link planCode}); without it a file stands alone. */
  readonly code?: PlanCode
  /** The search path the file runs with; only asked for together with `code`. */
  readonly searchPath?: readonly string[]
  /**
   * The file may hold a data change in pieces (ADR-0049): `up.sql` where it is judged. Everywhere
   * else, above all where it would be executed, `PREPARE` stays forbidden.
   */
  readonly pieces?: boolean
}

/** The code a database has, and what the files of a plan have added so far, in their order. */
export interface PlanCode {
  readonly known: KnownFunctions
  /** What earlier files store and is not proven quiet. */
  readonly stored: Set<AddedCode>
  /** What they store and is quiet as the functions are now. */
  readonly quiet: Set<AddedCode>
}

function triggerLoud(node: JsonNode, code: StoredCode): boolean {
  const called = qualifiedName(node['funcname'])
  return called === null || code.functionLoud(called) || code.treeLoud(node['whenClause'])
}

/**
 * Tells the code of the database what a statement gives to a relation, also where that is quiet:
 * whether it still is, is asked when something leads there.
 */
function giveCode(
  { type, node }: Pick<ParsedStatement, 'type' | 'node'>,
  known: KnownFunctions,
  code: StoredCode,
): void {
  const add = (relation: unknown, kind: AddedKind, loud: () => boolean) => {
    const ref = rangeVar(relation)
    if (ref !== null) code.addCode(ref, kind, loud)
  }
  switch (type) {
    case 'CreateTrigStmt':
      if ((Number(node['events'] ?? 0) & TRIGGER_ON_INSERT) !== 0) {
        add(node['relation'], 'insert', () => triggerLoud(node, code))
      }
      return
    case 'RuleStmt':
      if (node['event'] === 'CMD_INSERT') add(node['relation'], 'insert', () => true)
      if (node['event'] === 'CMD_SELECT') add(node['relation'], 'read', () => true)
      return
    case 'CreateStmt':
      add(node['relation'], 'table', () => code.treeLoud(node))
      return
    case 'AlterTableStmt': {
      add(node['relation'], 'table', () => code.treeLoud(node))
      const table = rangeVar(node['relation'])
      const { searchPath } = known
      if (table !== null && enablesPolicies(node)) {
        add(node['relation'], 'read', () => code.runs(table, 'policies', searchPath).length > 0)
      }
      return
    }
    case 'ViewStmt':
      add(node['view'], 'read', () => code.treeLoud(node['query']))
      return
    case 'CreatePolicyStmt':
    case 'AlterPolicyStmt':
      add(node['table'], 'read', () => code.treeLoud([node['qual'], node['with_check']]))
      return
    case 'IndexStmt':
      add(node['relation'], 'index', () =>
        code.treeLoud([node['indexParams'], node['whereClause']]),
      )
      return
    case 'CreateStatsStmt':
      for (const relation of list(node['relations'])) {
        add(relation, 'statistics', () => code.treeLoud(node['exprs']))
      }
      return
    default:
  }
}

/**
 * Within its own file, code a statement stores counts whatever it does. For the files after it,
 * it is looked at: a trigger that only sets a column says nothing about their rows.
 */
function noteForPlan({ known, stored, quiet }: PlanCode, statement: ParsedStatement): void {
  const { code } = known
  if (code === undefined) return
  const loud = new Set(
    storedCode(
      statement,
      known,
      (tree) => code.treeLoud(tree),
      (node) => triggerLoud(node, code),
    ),
  )
  // What the database has can lead there: a check whose function adds rows to this table.
  for (const part of withElements(statement)) giveCode(part, known, code)
  for (const c of loud) stored.add(c)
  for (const c of storedCode(statement, known)) if (!loud.has(c)) quiet.add(c)
  // What was quiet was so with the functions, tables and triggers there were then.
  if (loud.size > 0 || known.linked || changesFunction(statement, code)) {
    for (const c of quiet) stored.add(c)
  }
}

/** Whether the statement leaves a function that is not proven quiet under a name. */
function changesFunction({ type, node }: ParsedStatement, code: StoredCode): boolean {
  const kind = str(node[type === 'RenameStmt' ? 'renameType' : 'objectType']) ?? ''
  if (type === 'RenameStmt' || type === 'AlterObjectSchemaStmt') return FUNCTIONS.has(kind)
  const created = type === 'CreateFunctionStmt' ? qualifiedName(node['funcname']) : null
  return created !== null && code.functionLoud({ schema: null, name: created.name })
}

/** For the files of one plan, analyzed in the order they run on the database of `catalog`. */
export function planCode(major: SupportedMajor, catalog: StoredCodeCatalog): PlanCode {
  return { known: new KnownFunctions(major, catalog), stored: new Set(), quiet: new Set() }
}

export interface PieceCode {
  /** What stands against cutting it, by name. */
  readonly against: readonly {
    readonly what: string
    /** `unproven`: it can do anything; `reads`: it reads a table that the change also changes. */
    readonly why: 'unproven' | 'reads'
    readonly table: string | null
  }[]
  /** The tables its functions and views read. */
  readonly reads: readonly string[]
  /** A default it sets uses the current time. */
  readonly usesTime: boolean
}

/**
 * What a change in pieces runs that can depend on how it is cut (ADR-0049 §2): code that is not
 * proven quiet, and code that reads a table which the change itself changes, directly, through a
 * foreign key or by the rows its triggers add. Asked of the statement in `text` and of what the
 * changed rows run.
 */
export function pieceCode(
  major: SupportedMajor,
  text: string,
  plan: PlanCode,
  table: PieceTable,
  searchPath: readonly string[],
): PieceCode {
  try {
    return codeOfPieces(major, text, plan, table, searchPath)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    const what = 'an expression nested too deep to look through'
    return { against: [{ what, why: 'unproven', table: null }], reads: [], usesTime: false }
  }
}

function codeOfPieces(
  major: SupportedMajor,
  text: string,
  plan: PlanCode,
  table: PieceTable,
  searchPath: readonly string[],
): PieceCode {
  const { code } = plan.known
  const against: { what: string; why: 'unproven' | 'reads'; table: string | null }[] = []
  const nameOf = (t: { schema: string; name: string }) => `${t.schema}.${t.name}`
  const parsed = parseWith(major, text, MAX_MIGRATION_PARSE_BYTES)
  const written = parsed.ok ? parsed.statements.find((s) => piecesOf(s) !== undefined) : undefined
  const form = written === undefined ? undefined : pieceForm(written)
  if (code === undefined || written === undefined || form === undefined) {
    return { against, reads: [], usesTime: false }
  }
  const unproven = (what: string) => against.push({ what, why: 'unproven', table: null })
  for (const what of code.values) unproven(what)
  const { relation: _, ...parts } = piecesOf(written)?.node ?? {}
  const statement = 'a function or a view in the statement'

  // Partitions and the tables above them hold the same rows.
  const changed = new Set<string>()
  for (const t of [...table.changes, ...table.above]) changed.add(nameOf(t))
  const quiet: {
    readonly what: string
    readonly reads: readonly string[]
    /** Null: it sees nothing of what its statement adds, only what earlier pieces added. */
    readonly phase: PieceTrigger['phase'] | null
  }[] = []
  const added: { readonly table: string; readonly what: string; readonly phase: string }[] = []
  const items = table.changes.flatMap((c) =>
    c.command === 'update' ? code.rowItems(c, c.defaults) : [],
  )
  const look = (item: StoredItem, phase: PieceTrigger['phase'], frozen: boolean) => {
    const what = `${item.kind} ${item.name} of ${item.schema}.${item.relation}`.slice(0, 200)
    const reach = code.itemLoud(item) ? null : code.reach({ items: [item] })
    if (reach === null) {
      unproven(what)
      return
    }
    quiet.push({ what, reads: reach.reads.map(nameOf), phase: frozen ? null : phase })
    for (const t of reach.adds) added.push({ table: nameOf(t), what, phase })
  }
  for (const item of items) look(item, 'row', true)
  for (const trigger of table.triggers) look(trigger, trigger.phase, trigger.frozen)
  if (code.values.length === 0) {
    const what = 'a cast, an operator or a domain of the database'
    const reach = code.reach({ values: true })
    if (reach === null) unproven(what)
    else quiet.push({ what, reads: [...reach.reads, ...reach.adds].map(nameOf), phase: null })
  }
  const expressions = Object.values(parts)
  const reach = code.treeLoud(expressions)
    ? null
    : code.reach({ expressions, relations: form.reads, searchPath })
  if (reach === null) unproven('a function in the statement')
  const reads = (reach?.reads ?? []).map(nameOf)
  for (const t of reach?.adds ?? []) {
    added.push({ table: nameOf(t), what: statement, phase: 'row' })
  }

  // Rows that are added while the same things run for each row are seen alike, however the table is
  // cut. Those that one statement adds before or after that are all there or none; in pieces
  // some are.
  for (const { what, reads: read, phase } of quiet) {
    const hit = read.find(
      (t) => changed.has(t) || added.some((a) => a.table === t && a.phase !== phase),
    )
    if (hit !== undefined) against.push({ what, why: 'reads', table: hit })
  }
  // Rows of its own table that a trigger adds would be changed by a later piece.
  for (const { table: t, what } of added) {
    if (changed.has(t)) against.push({ what, why: 'reads', table: t })
  }
  for (const t of reads) {
    if (changed.has(t) || added.some((a) => a.table === t)) {
      const named = form.reads.some((f) => t.endsWith(`.${f.name}`))
      against.push({ what: named ? 'the statement' : statement, why: 'reads', table: t })
    }
  }
  const once = new Map(against.map((a) => [JSON.stringify([a.what, a.why]), a]))
  const expression = (sql: string) => {
    const made = parseWith(major, `SELECT ${sql}`)
    return made.ok ? made.statements[0]?.node : undefined
  }
  const usesTime = items.some(
    (i) => i.kind === 'default' && i.text !== null && readsClock(expression(i.text)),
  )
  return { against: [...once.values()], reads, usesTime }
}

/** The most severe compatibility class of a list (`unknown` wins for gating, C-30). */
export function mostSevere(classes: readonly CompatibilityClass[]): CompatibilityClass {
  if (classes.length === 0 || classes.includes('unknown')) return 'unknown'
  let worst = 0
  for (const c of classes) {
    const i = COMPATIBILITY_ORDER.indexOf(c as (typeof COMPATIBILITY_ORDER)[number])
    if (i > worst) worst = i
  }
  return COMPATIBILITY_ORDER[worst] as CompatibilityClass
}

/** Whether lock `a` tells more about a plan than `b`: the severity first, then the mode. */
export function outranks(
  a: { readonly severity: LockSeverity; readonly mode: string },
  b: { readonly severity: LockSeverity; readonly mode: string },
): boolean {
  const by = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity)
  const mode = (m: string) => (LOCK_ORDER as readonly string[]).indexOf(m)
  return by === 0 ? mode(a.mode) > mode(b.mode) : by > 0
}

/** The most severe lock severity of a list. */
export function worstSeverity(values: readonly LockSeverity[]): LockSeverity {
  let worst = 0
  for (const v of values) {
    const i = SEVERITY_ORDER.indexOf(v)
    if (i > worst) worst = i
  }
  return SEVERITY_ORDER[worst] as LockSeverity
}

function parseFailurePosition(text: string, failure: ParseFailure) {
  if (failure.kind !== 'syntax' || failure.position === null) {
    return { byteOffset: null, line: null, column: null }
  }
  const lc = lineColumn(text, failure.position)
  return { byteOffset: byteOffsetOf(text, failure.position), ...lc }
}

/**
 * Splits and classifies a migration file with the grammar of `major` (the
 * parser must be loaded). Text is the normalized source (`\n` line ends);
 * offsets refer to it. Never splits by `;` or by comment markers.
 */
export function analyzeMigrationSql(
  major: SupportedMajor,
  text: string,
  options: AnalyzeOptions = {},
): MigrationAnalysis {
  const parsed = parseWith(major, text, MAX_MIGRATION_PARSE_BYTES)
  if (!parsed.ok) {
    return { ok: false, failure: parsed.failure, ...parseFailurePosition(text, parsed.failure) }
  }
  if (parsed.statements.length > MAX_MIGRATION_STATEMENTS) {
    const failure: ParseFailure = { kind: 'too_large', limit: 'statements' }
    return { ok: false, failure, ...parseFailurePosition(text, failure) }
  }
  const trusted = new Set(options.trustedExtensions ?? [])
  const known = options.code?.known ?? new KnownFunctions(major)
  const plan = options.code
  const stored = new Set<AddedCode>(plan?.stored)
  known.searchPath = options.searchPath ?? []
  const statements: StatementFacts[] = []
  const firsts = parsed.statements.map((st) => firstToken(text, st.start, st.end))
  const positions = positionsOf(text, firsts)
  for (const [index, written] of parsed.statements.entries()) {
    const statement = (options.pieces === true ? piecesOf(written) : undefined) ?? written
    let d: Draft
    try {
      d = classify(statement, known, trusted)
      const form = statement === written ? undefined : pieceForm(written)
      if (form !== undefined) {
        d.kind = `${d.kind} in pieces`
        // Each piece commits by itself.
        d.autocommitOnly = true
        d.details.pieces = form
      }
    } catch (error) {
      if (error instanceof RangeError) {
        return {
          ok: false,
          failure: { kind: 'syntax', position: statement.start, resource: true },
          ...parseFailurePosition(text, {
            kind: 'syntax',
            position: statement.start,
            resource: true,
          }),
        }
      }
      throw error
    }
    if (d.forbidden === null) {
      const called = serverFileCall(text.slice(statement.start, statement.end))
      if (called !== undefined) d.forbidden = { reason: 'server_file_function', detail: called }
    }
    if (d.compatibility.length === 0) d.compatibility.push('unknown')
    // What can run with any value: as if a file before had stored it.
    const values = known.code?.values ?? []
    if (values.length > 0) stored.add('value')
    if (runsStored(statement, stored)) {
      d.details.callsFunctions = true
      if (values.length > 0) d.details.runsExisting = values
      d.compatibility.push('unknown')
    }
    const existing = d.forbidden === null ? runsExisting(statement, known) : []
    if (existing.length > 0) {
      d.details.callsFunctions = true
      d.details.runsExisting = existing
      d.compatibility.push('unknown')
    }
    for (const c of storedCode(statement, known)) stored.add(c)
    known.note(statement, text.slice(statement.start, statement.end))
    if (plan !== undefined) {
      noteForPlan(plan, statement)
      for (const c of plan.stored) stored.add(c)
    }
    // What deletes is known: that the statement can do more yet does not make it milder.
    if (d.compatibility.includes('destructive')) {
      d.compatibility = d.compatibility.filter((c) => c !== 'unknown')
    }
    const at = positions[index] ?? { line: 1, column: 1, byteOffset: 0 }
    const coverage: Coverage =
      d.expectations.length === 0 && d.sessionOnly
        ? d.underivedParts || d.procedural
          ? 'partly_derived'
          : 'derived'
        : d.expectations.length === 0
          ? 'underived'
          : d.underivedParts || d.procedural
            ? 'partly_derived'
            : 'derived'
    statements.push({
      index,
      type: written.type,
      kind: d.kind,
      start: firsts[index] ?? statement.start,
      end: statement.end,
      byteOffset: at.byteOffset,
      line: at.line,
      column: at.column,
      objects: d.objects,
      locks: d.locks,
      rewrite: d.rewrite,
      autocommitOnly: d.autocommitOnly,
      forbidden: d.forbidden,
      compatibility: [...new Set(d.compatibility)],
      procedural: d.procedural,
      conditional: d.conditional,
      cascade: d.cascade,
      conditionalForm: d.conditionalForm,
      expectations: d.expectations,
      coverage,
      details: {
        ...d.details,
        stringConstants: stringConstants(statement.node),
        referencedNames: referencedNames(statement.node),
      },
    })
  }
  return { ok: true, major, statements }
}

// ----- surviving expectations -----

function rel(schema: string | null, name: string): string {
  return `${schema ?? ''}\u0000${name}`
}

/** The keys an expectation asserts; a later statement that touches one of them supersedes it. */
export function expectationKeys(e: Expectation): string[] {
  switch (e.kind) {
    case 'relation':
      return [`rel:${rel(e.schema, e.name)}`]
    case 'column':
      return [`col:${rel(e.schema, e.table)}\u0000${e.column}`, `rel:${rel(e.schema, e.table)}`]
    case 'columns_exactly':
      return [`cols:${rel(e.schema, e.table)}`, `rel:${rel(e.schema, e.table)}`]
    case 'not_null':
      return [`col:${rel(e.schema, e.table)}\u0000${e.column}`, `rel:${rel(e.schema, e.table)}`]
    case 'index':
      return [`idx:${rel(e.schema, e.name)}`]
    case 'constraint':
      return [`con:${rel(e.schema, e.table)}\u0000${e.name}`, `rel:${rel(e.schema, e.table)}`]
    case 'row_security':
      return [`rls:${rel(e.schema, e.table)}`, `rel:${rel(e.schema, e.table)}`]
    case 'policy':
      return [`pol:${rel(e.schema, e.table)}\u0000${e.name}`, `rel:${rel(e.schema, e.table)}`]
    case 'table_privilege':
      return [`acl:${rel(e.schema, e.table)}`, `rel:${rel(e.schema, e.table)}`]
    case 'function':
      return [`fn:${rel(e.schema, e.name)}`]
    case 'trigger':
      return [`trg:${rel(e.schema, e.table)}\u0000${e.name}`, `rel:${rel(e.schema, e.table)}`]
    case 'enum_labels':
      return [`type:${rel(e.schema, e.name)}`]
    case 'schema':
      return [`schema:${e.name}`]
    case 'extension':
      return [`ext:${e.name}`]
    case 'type':
      return [`type:${rel(e.schema, e.name)}`]
    case 'comment':
      return [
        e.column === undefined
          ? `cmt:${rel(e.schema, e.table)}`
          : `cmt:${rel(e.schema, e.table)}\u0000${e.column}`,
        `rel:${rel(e.schema, e.table)}`,
      ]
  }
}

/**
 * What a statement changes, as keys: its own expectations' first keys, and
 * for its objects the facts they can change (a column of a table changes
 * that table's column list; a dropped or renamed relation changes
 * everything about it). Statements whose effects are not derivable touch
 * nothing here: their effect is covered only by `verify.sql`.
 */
export function touchedKeys(s: StatementFacts): { exact: Set<string>; relations: Set<string> } {
  const exact = new Set<string>()
  const relations = new Set<string>()
  for (const e of s.expectations) {
    const [first] = expectationKeys(e)
    if (first !== undefined) exact.add(first)
  }
  for (const o of s.objects) {
    if (o.kind === 'column' && o.table !== undefined) {
      exact.add(`col:${rel(o.table.schema, o.table.name)}\u0000${o.name}`)
      exact.add(`cols:${rel(o.table.schema, o.table.name)}`)
    }
    if (
      (o.kind === 'table' ||
        o.kind === 'view' ||
        o.kind === 'materialized_view' ||
        o.kind === 'relation') &&
      (o.action === 'drop' || o.action === 'rename')
    ) {
      relations.add(`rel:${rel(o.schema, o.name)}`)
    }
    if (o.kind === 'table' && (o.action === 'grant' || o.action === 'revoke')) {
      exact.add(`acl:${rel(o.schema, o.name)}`)
    }
    if (o.kind === 'constraint' && o.table !== undefined) {
      exact.add(`con:${rel(o.table.schema, o.table.name)}\u0000${o.name}`)
    }
    if (o.kind === 'policy' && o.table !== undefined) {
      exact.add(`pol:${rel(o.table.schema, o.table.name)}\u0000${o.name}`)
    }
    if (o.kind === 'index') exact.add(`idx:${rel(o.schema, o.name)}`)
    if (o.kind === 'function' || o.kind === 'procedure') exact.add(`fn:${rel(o.schema, o.name)}`)
    if (o.kind === 'type') exact.add(`type:${rel(o.schema, o.name)}`)
    if (o.kind === 'schema' && o.action === 'drop') exact.add(`schema:${o.name}`)
  }
  return { exact, relations }
}

/**
 * The expectations that must hold after the whole file ran: an expectation
 * of statement `i` is dropped when a later statement of the same file
 * changes what it asserts (`ADD COLUMN c` then `SET NOT NULL c`, a table
 * created and renamed). The later statement asserts the final state itself.
 */
export function survivingExpectations(
  statements: readonly StatementFacts[],
): { readonly statement: number; readonly expectation: Expectation }[] {
  // The last statement that touches each key: an expectation of statement `i` is superseded
  // exactly when that is a later statement. One pass over the chain plus one lookup per
  // expectation, where the scan of every later statement per expectation took minutes for a
  // chain of thousands of files (test campaign TC-021).
  const lastExact = new Map<string, number>()
  const lastRelation = new Map<string, number>()
  for (const [j, s] of statements.entries()) {
    const touched = touchedKeys(s)
    for (const k of touched.exact) lastExact.set(k, j)
    for (const k of touched.relations) lastRelation.set(k, j)
  }
  const out: { statement: number; expectation: Expectation }[] = []
  for (const [i, s] of statements.entries()) {
    for (const e of s.expectations) {
      const keys = expectationKeys(e)
      const [first] = keys
      const superseded =
        (first !== undefined && (lastExact.get(first) ?? -1) > i) ||
        keys.some((k) => k.startsWith('rel:') && (lastRelation.get(k) ?? -1) > i)
      if (!superseded) out.push({ statement: i, expectation: e })
    }
  }
  return out
}
