import { lockName } from './parser/lock-name.ts'
import type { RelationLinks } from './parser/relation-links.ts'
import type { TargetRow } from './rows.ts'
import { type CatalogReader, LEDGER_OWNER_ROLE, ROLE_NAMES } from './session.ts'
import { sql } from './sql.ts'

/**
 * Catalog facts the migration engine binds into a plan and checks again
 * under the lock ([planning-and-apply.md §2, §5](../../../exponetdb-docs/04-migrations/planning-and-apply.md#2-plan-content),
 * [credentials-and-roles.md](../../../exponetdb-docs/03-database-model/credentials-and-roles.md)).
 */

/** What an execution role must be for the migrator to `SET ROLE` into it. */
export interface ExecutionRoleFacts {
  readonly role: string
  readonly exists: boolean
  readonly canLogin: boolean
  readonly superuser: boolean
  readonly createRole: boolean
  readonly createDb: boolean
  readonly replication: boolean
  readonly bypassRls: boolean
  /**
   * The role reaches (is a member of) a predefined `pg_` role, an ExponetDB
   * role, or a role with `SUPERUSER`, `CREATEROLE`, `CREATEDB`, `REPLICATION`
   * or `BYPASSRLS` (Wave 9: a reached privileged role, say through
   * `ALTER FUNCTION … OWNER TO`, would give a migration what no declaration
   * excuses).
   */
  readonly reachesProtected: boolean
  /** Direct membership of the migrator: `SET` option, `INHERIT` option (PostgreSQL 16+). */
  readonly membership: { readonly set: boolean; readonly inherit: boolean } | null
}

export type ExecutionRoleProblem =
  | 'missing'
  | 'can_login'
  | 'privileged_attribute'
  | 'exponetdb_role'
  | 'predefined_role'
  | 'not_a_member'
  | 'membership_inherits'
  | 'membership_without_set'
  | 'reaches_protected_role'
  /**
   * Usable only because a person declared an execution-role exception
   * (ADR-0034): `BYPASSRLS` is the role's sole problem and it is excused.
   * Callers bind the exception into the plan; it is never a blocking problem.
   */
  | 'declared_exception'

/** The only attribute an execution-role exception can excuse (ADR-0034 §1). */
export type ExcusableAttribute = 'bypassrls'

const NOTHING_EXCUSED: ReadonlySet<ExcusableAttribute> = new Set()

const EXPONETDB_ROLES: ReadonlySet<string> = new Set([
  ...Object.values(ROLE_NAMES),
  LEDGER_OWNER_ROLE,
])

/**
 * Whether the role `r` reaches, through any chain of memberships, a role
 * with a privileged attribute, a predefined role or an ExponetDB role
 * (credentials-and-roles.md §3, ADR-0034 §3). The one definition: the role
 * facts below and the bootstrap SQL's grant check use this same text.
 *
 * `pg_database_owner` is not a protected reach (ADR-0034 §3.1): PostgreSQL
 * makes the owner of the current database its implicit member, it can
 * neither have explicit members nor be a member of any role, and it holds
 * only what the database's owner holds (the `public` schema). Without the
 * exception every role that owns its database (Supabase-origin and most
 * self-managed installations) would be refused inside that database alone.
 * It is excluded by its fixed oid, never by a name pattern; every other
 * predefined role stays protected.
 */
export const REACHES_PROTECTED_ROLE = sql`EXISTS (SELECT 1 FROM pg_catalog.pg_roles x
                WHERE x.oid <> r.oid AND x.oid <> 'pg_database_owner'::pg_catalog.regrole
                  AND pg_catalog.pg_has_role(r.oid, x.oid, 'MEMBER')
                  AND (x.rolsuper OR x.rolcreaterole OR x.rolcreatedb OR x.rolreplication OR x.rolbypassrls
                       OR x.rolname LIKE 'pg\\_%' OR x.rolname LIKE 'exponetdb\\_%'))`

const ROLE_FACTS = sql`SELECT r.rolname::text AS role, r.rolcanlogin AS can_login, r.rolsuper AS superuser,
       r.rolcreaterole AS create_role, r.rolcreatedb AS create_db, r.rolreplication AS replication,
       r.rolbypassrls AS bypass_rls,
       ${REACHES_PROTECTED_ROLE} AS reaches_protected,
       (SELECT m.set_option FROM pg_catalog.pg_auth_members m
         WHERE m.roleid = r.oid AND m.member = (SELECT u.oid FROM pg_catalog.pg_roles u WHERE u.rolname = coalesce($2, current_user))
         ORDER BY m.set_option DESC LIMIT 1) AS member_set,
       (SELECT bool_or(m.inherit_option) FROM pg_catalog.pg_auth_members m
         WHERE m.roleid = r.oid AND m.member = (SELECT u.oid FROM pg_catalog.pg_roles u WHERE u.rolname = coalesce($2, current_user))) AS member_inherit
  FROM pg_catalog.pg_roles r WHERE r.rolname = ANY (ARRAY(SELECT pg_catalog.jsonb_array_elements_text($1::jsonb)))`

/**
 * Facts of the named roles and the membership of `member` in each (default:
 * the session's own role; the planner, on an observer session, asks for
 * `exponetdb_migrator`). Read from the catalogs, so any role may read them.
 */
export async function executionRoleFacts(
  reader: CatalogReader,
  roles: readonly string[],
  member: string | null = null,
): Promise<ExecutionRoleFacts[]> {
  const rows = await reader.query(ROLE_FACTS, [JSON.stringify(roles), member])
  const byName = new Map(rows.map((r) => [r.text('role'), r]))
  return roles.map((role) => {
    const r = byName.get(role)
    if (r === undefined) {
      return {
        role,
        exists: false,
        canLogin: false,
        superuser: false,
        createRole: false,
        createDb: false,
        replication: false,
        bypassRls: false,
        reachesProtected: false,
        membership: null,
      }
    }
    const set = r.boolOrNull('member_set')
    return {
      role,
      exists: true,
      canLogin: r.bool('can_login'),
      superuser: r.bool('superuser'),
      createRole: r.bool('create_role'),
      createDb: r.bool('create_db'),
      replication: r.bool('replication'),
      bypassRls: r.bool('bypass_rls'),
      reachesProtected: r.bool('reaches_protected'),
      membership: set === null ? null : { set, inherit: r.bool('member_inherit') },
    }
  })
}

/**
 * Why the migrator must not `SET ROLE` into this role, or null: a declared
 * `NOLOGIN` owner without privileged attributes, never an ExponetDB or a
 * predefined role and reaching none of them, of which the migrator is a
 * direct member with `SET TRUE` and `INHERIT FALSE` (the migrator never
 * gains its privileges implicitly, and consumer SQL never runs as the
 * ledger owner).
 *
 * `excused` (ADR-0034) holds what a declared execution-role exception
 * excuses for this role: at most `bypassrls`. The answer is
 * `declared_exception` only when `BYPASSRLS` is the role's sole problem and
 * it is excused; `SUPERUSER`, `CREATEROLE`, `CREATEDB`, `REPLICATION`,
 * `LOGIN`, a predefined or ExponetDB role, any reach into one and every
 * membership defect are never excusable and are reported first.
 */
export function executionRoleProblem(
  facts: ExecutionRoleFacts,
  excused: ReadonlySet<ExcusableAttribute> = NOTHING_EXCUSED,
): ExecutionRoleProblem | null {
  if (EXPONETDB_ROLES.has(facts.role)) return 'exponetdb_role'
  if (facts.role.startsWith('pg_')) return 'predefined_role'
  if (!facts.exists) return 'missing'
  if (facts.canLogin) return 'can_login'
  if (facts.superuser || facts.createRole || facts.createDb || facts.replication) {
    return 'privileged_attribute'
  }
  if (facts.bypassRls && !excused.has('bypassrls')) return 'privileged_attribute'
  // SET ROLE into it would reach the ledger owner, a predefined role's powers or a
  // privileged role's attributes; no declaration excuses a reached role.
  if (facts.reachesProtected) return 'reaches_protected_role'
  if (facts.membership === null) return 'not_a_member'
  if (!facts.membership.set) return 'membership_without_set'
  if (facts.membership.inherit) return 'membership_inherits'
  return facts.bypassRls ? 'declared_exception' : null
}

/** A problem a plan cannot run with: anything but none and a declared exception. */
export function blocksExecution(problem: ExecutionRoleProblem | null): boolean {
  return problem !== null && problem !== 'declared_exception'
}

export interface ExtensionFacts {
  readonly name: string
  readonly installed: string | null
  /** The default version's `trusted` flag, or null when not available. */
  readonly trusted: boolean | null
  readonly defaultVersion: string | null
}

const EXTENSION_FACTS = sql`SELECT n.name, e.extversion AS installed, a.default_version,
       (SELECT v.trusted FROM pg_catalog.pg_available_extension_versions v
         WHERE v.name = n.name AND v.version = a.default_version) AS trusted
  FROM (SELECT pg_catalog.jsonb_array_elements_text($1::jsonb) AS name) n
  LEFT JOIN pg_catalog.pg_extension e ON e.extname = n.name
  LEFT JOIN pg_catalog.pg_available_extensions a ON a.name = n.name`

const INSTALLED_EXTENSIONS = sql`SELECT coalesce(pg_catalog.jsonb_object_agg(e.extname, e.extversion), '{}'::jsonb) AS versions
  FROM pg_catalog.pg_extension e`

export async function extensionFacts(
  reader: CatalogReader,
  names: readonly string[],
): Promise<ExtensionFacts[]> {
  const rows = await reader.query(EXTENSION_FACTS, [JSON.stringify(names)])
  return rows.map((r) => ({
    name: r.text('name'),
    installed: r.textOrNull('installed'),
    trusted: r.boolOrNull('trusted'),
    defaultVersion: r.textOrNull('default_version'),
  }))
}

const EXTENSION_PLACEMENTS = sql`SELECT e.extname::text AS name, n.nspname::text AS schema, e.extversion AS version
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
 ORDER BY 1`

/** Where each installed extension lives and its version (a legacy replay compares them, legacy-import.md §2). */
export async function extensionPlacements(
  reader: CatalogReader,
): Promise<Map<string, { readonly schema: string; readonly version: string }>> {
  const rows = await reader.query(EXTENSION_PLACEMENTS)
  return new Map(
    rows.map((r) => [r.text('name'), { schema: r.text('schema'), version: r.text('version') }]),
  )
}

/** Every installed extension and its version (bound into a migration plan). */
export async function installedExtensions(reader: CatalogReader): Promise<Record<string, string>> {
  const row = (await reader.query(INSTALLED_EXTENSIONS))[0]
  const out: Record<string, string> = {}
  if (row === undefined) return out
  const versions = row.jsonObject('versions')
  for (const [name, version] of Object.entries(versions)) {
    if (typeof version === 'string') out[name] = version
  }
  return out
}

/**
 * The settings and identity the executor holds a migration's statements to
 * (planning-and-apply.md §5): read before the first statement and after
 * each one; any difference stops the migration (defense in depth behind
 * the parser's refusal of SET ROLE, session-level SET and RESET).
 */
export interface EngineGuards {
  readonly currentUser: string
  readonly sessionUser: string
  readonly searchPath: string
  readonly lockTimeout: string
  readonly statementTimeout: string
  readonly idleInTransaction: string
  readonly standardConformingStrings: string
  readonly timeZone: string
  readonly dateStyle: string
  readonly intervalStyle: string
  readonly clientEncoding: string
  readonly checkFunctionBodies: string
  readonly readOnly: string
}

const GUARDS = sql`SELECT current_user::text AS current_user, session_user::text AS session_user,
       pg_catalog.current_setting('search_path') AS search_path,
       pg_catalog.current_setting('lock_timeout') AS lock_timeout,
       pg_catalog.current_setting('statement_timeout') AS statement_timeout,
       pg_catalog.current_setting('idle_in_transaction_session_timeout') AS idle,
       pg_catalog.current_setting('standard_conforming_strings') AS scs,
       pg_catalog.current_setting('TimeZone') AS tz,
       pg_catalog.current_setting('DateStyle') AS date_style,
       pg_catalog.current_setting('IntervalStyle') AS interval_style,
       pg_catalog.current_setting('client_encoding') AS client_encoding,
       pg_catalog.current_setting('check_function_bodies') AS check_bodies,
       pg_catalog.current_setting('transaction_read_only') AS read_only`

export async function readEngineGuards(reader: CatalogReader): Promise<EngineGuards> {
  const r = (await reader.query(GUARDS))[0]
  if (r === undefined) {
    throw new TypeError('the guard query returned no row')
  }
  return {
    currentUser: r.text('current_user'),
    sessionUser: r.text('session_user'),
    searchPath: r.text('search_path'),
    lockTimeout: r.text('lock_timeout'),
    statementTimeout: r.text('statement_timeout'),
    idleInTransaction: r.text('idle'),
    standardConformingStrings: r.text('scs'),
    timeZone: r.text('tz'),
    dateStyle: r.text('date_style'),
    intervalStyle: r.text('interval_style'),
    clientEncoding: r.text('client_encoding'),
    checkFunctionBodies: r.text('check_bodies'),
    readOnly: r.text('read_only'),
  }
}

/** The guard fields that differ (by name), or an empty list. */
export function changedGuards(before: EngineGuards, after: EngineGuards): string[] {
  return (Object.keys(before) as (keyof EngineGuards)[]).filter((k) => before[k] !== after[k])
}

export interface RelationSize {
  readonly relkind: string
  /** Heap and TOAST bytes; null when unknown. */
  readonly bytes: number | null
  /** The planner's row estimate; null when the table was never analyzed. */
  readonly rows: number | null
}

const RELATION_SIZES = sql`SELECT n.nspname::text AS schema, c.relname::text AS name, c.relkind::text AS relkind,
       pg_catalog.pg_table_size(c.oid)::text AS bytes,
       CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint::text END AS rows
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'm') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
   AND n.nspname <> 'exponetdb'
 ORDER BY 1, 2 LIMIT 50000`

/**
 * Sizes and row estimates of the tables, partitioned tables and
 * materialized views (`schema.name` → facts), for the analysis of rewrite
 * and lock risk ([analysis.md §3](../../../exponetdb-docs/04-migrations/analysis.md)).
 * Estimates, labeled as such where shown; never a duration.
 */
export async function relationSizes(reader: CatalogReader): Promise<Map<string, RelationSize>> {
  const rows = await reader.query(RELATION_SIZES)
  const out = new Map<string, RelationSize>()
  for (const r of rows) {
    const bytes = r.textOrNull('bytes')
    const estimate = r.textOrNull('rows')
    out.set(`${r.text('schema')}.${r.text('name')}`, {
      relkind: r.text('relkind'),
      bytes: bytes === null ? null : Number(bytes),
      rows: estimate === null ? null : Number(estimate),
    })
  }
  return out
}

// A validated CHECK (column IS NOT NULL) lets SET NOT NULL skip its scan (PostgreSQL 12 and later).
const PROVEN_NOT_NULL = sql`SELECT n.nspname::text AS schema, c.relname::text AS name, a.attname::text AS column_name
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
 WHERE con.contype = 'c' AND con.convalidated AND pg_catalog.cardinality(con.conkey) = 1
   AND c.relkind IN ('r', 'p')
   AND pg_catalog.pg_get_constraintdef(con.oid) IN (
         pg_catalog.format('CHECK ((%I IS NOT NULL))', a.attname),
         pg_catalog.format('CHECK (%I IS NOT NULL)', a.attname))
   AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND n.nspname <> 'exponetdb'
 ORDER BY 1, 2, 3 LIMIT 50000`

/**
 * The columns (`schema.table.column`) with a validated `CHECK (column IS NOT NULL)`: the planner
 * hands them to the lint as proof, so the documented NOT NULL recipe (VC-030) passes.
 */
export async function provenNotNullColumns(reader: CatalogReader): Promise<Set<string>> {
  const rows = await reader.query(PROVEN_NOT_NULL)
  return new Set(rows.map((r) => `${r.text('schema')}.${r.text('name')}.${r.text('column_name')}`))
}

const LINKS_LIMIT = 50_000

const FOREIGN_KEYS = sql`SELECT n.nspname::text AS from_schema, c.relname::text AS from_name,
       rn.nspname::text AS to_schema, r.relname::text AS to_name,
       con.conname::text AS name, con.conparentid <> 0 AS inherited, coalesce(i.relname::text, '') AS key,
       pg_catalog.to_json(ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)))::text AS columns,
       pg_catalog.to_json(ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = con.confrelid AND a.attnum = ANY (con.confkey)))::text AS referenced
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_class r ON r.oid = con.confrelid
  JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
  LEFT JOIN pg_catalog.pg_class i ON i.oid = con.conindid
 WHERE con.contype = 'f'
 ORDER BY 1, 2, 5, 3, 4 LIMIT 50001`

// The default partition by its oid: pg_get_expr() of the bound would wait for a locked partition.
const CHILDREN = sql`SELECT pn.nspname::text AS parent_schema, p.relname::text AS parent_name,
       n.nspname::text AS schema, c.relname::text AS name,
       coalesce(pt.partdefid = c.oid, false) AS is_default, c.relispartition AS is_partition
  FROM pg_catalog.pg_inherits h
  JOIN pg_catalog.pg_class c ON c.oid = h.inhrelid AND c.relkind IN ('r', 'p', 'f')
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_class p ON p.oid = h.inhparent
  JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace
  LEFT JOIN pg_catalog.pg_partitioned_table pt ON pt.partrelid = p.oid
 ORDER BY 1, 2, 3, 4 LIMIT 50001`

const VIEWS = sql`SELECT n.nspname::text AS schema, c.relname::text AS name
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'v' AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
 ORDER BY 1, 2 LIMIT 50001`

/**
 * The foreign keys, partitions and views of the target, for the locks a statement takes on
 * tables it does not name ([analysis.md §3](../../../exponetdb-docs/04-migrations/analysis.md)).
 * Null when there are more than 50,000 of a kind: a part of them would look like all.
 */
export async function relationLinks(reader: CatalogReader): Promise<RelationLinks | null> {
  const nameOf = (r: TargetRow) => lockName({ schema: r.text('schema'), name: r.text('name') })
  const parentOf = (r: TargetRow) =>
    lockName({ schema: r.text('parent_schema'), name: r.text('parent_name') })
  const strings = (text: string): string[] => JSON.parse(text) as string[]
  const keys = await reader.query(FOREIGN_KEYS)
  const children = await reader.query(CHILDREN)
  const views = await reader.query(VIEWS)
  if ([keys, children, views].some((rows) => rows.length > LINKS_LIMIT)) return null
  return {
    foreignKeys: keys.map((r) => ({
      from: lockName({ schema: r.text('from_schema'), name: r.text('from_name') }),
      to: lockName({ schema: r.text('to_schema'), name: r.text('to_name') }),
      name: r.text('name'),
      inherited: r.bool('inherited'),
      key: r.text('key'),
      columns: strings(r.text('columns')),
      referenced: strings(r.text('referenced')),
    })),
    partitions: children
      .filter((r) => r.bool('is_partition'))
      .map((r) => ({
        parent: parentOf(r),
        partition: nameOf(r),
        isDefault: r.bool('is_default'),
      })),
    inheritors: children
      .filter((r) => !r.bool('is_partition'))
      .map((r) => ({ parent: parentOf(r), child: nameOf(r) })),
    views: new Set(views.map((r) => lockName({ schema: r.text('schema'), name: r.text('name') }))),
  }
}
