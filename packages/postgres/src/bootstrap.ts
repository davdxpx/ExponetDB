import { SCRAM_VERIFIER } from '@exponetdb/kernel/hash'
import { REACHES_PROTECTED_ROLE } from './migration-facts.ts'
import { type AccessRole, AGENT_ROLE, LEDGER_OWNER_ROLE, ROLE_NAMES } from './session.ts'
import { quoteIdent, quoteLiteral } from './sql.ts'

/**
 * Bootstrap SQL for ExponetDB's roles on a managed cluster
 * ([credentials-and-roles.md §2, §8](../../../exponetdb-docs/03-database-model/credentials-and-roles.md#2-exponetdbs-roles-on-a-managed-cluster),
 * [registry.md §2.2](../../../exponetdb-docs/02-control-plane/registry.md#22-external-cluster-no-agent)).
 *
 * The text is run by a person with the cluster's administrative tools (an
 * external cluster) or, later, by the node agent's role capability. It never
 * contains a password: either a SCRAM verifier the caller computed, or no
 * password at all, in which case the person sets it with psql's `\password`
 * (which sends a client-side verifier) and submits the same password once
 * through the write-only credential endpoint. ExponetDB never asks for, and
 * never needs, a superuser credential over the network (C-21).
 *
 * The roles carry no table privileges of their own:
 *
 * - observer: `pg_monitor`; reads catalogs and statistics; never rows;
 * - reader, verifier: `pg_read_all_data` and `BYPASSRLS` (complete reads,
 *   never writes); the verifier is read-only by role setting as well;
 * - operator: `pg_signal_backend`, `pg_monitor`;
 * - migrator: `SET`-only membership in the ledger owner (`INHERIT FALSE`),
 *   so it can create the `exponetdb` schema owned by the ledger owner and
 *   write the ledger, and nothing else; the same membership in each fit
 *   execution role of the projects on the cluster ({@link bootstrapScript},
 *   Wave 9);
 * - ledger owner: `NOLOGIN`, owns the `exponetdb` schema;
 * - agent: `NOLOGIN`, `BYPASSRLS` (complete rows of what it may see), no
 *   membership; the project grants it single columns in a migration.
 */
export const LOGIN_ROLES: readonly AccessRole[] = [
  'observer',
  'reader',
  'verifier',
  'operator',
  'migrator',
]

export type RoleVerifiers = Partial<Readonly<Record<AccessRole, string>>>

const SETTINGS: Readonly<Record<AccessRole, readonly (readonly [string, string])[]>> = {
  observer: [
    ['default_transaction_read_only', 'on'],
    ['statement_timeout', '30s'],
    ['idle_in_transaction_session_timeout', '30s'],
  ],
  reader: [
    ['default_transaction_read_only', 'on'],
    ['idle_in_transaction_session_timeout', '30s'],
    // The row cap does not bound the work: a set-returning function is materialized before the
    // first row (2.2 GB of temp files in 14 s). Superuser-only setting (VC-047).
    ['temp_file_limit', '1GB'],
  ],
  verifier: [
    ['default_transaction_read_only', 'on'],
    ['search_path', ''],
    ['idle_in_transaction_session_timeout', '30s'],
    ['temp_file_limit', '1GB'],
  ],
  operator: [
    ['statement_timeout', '30s'],
    ['idle_in_transaction_session_timeout', '30s'],
  ],
  migrator: [['idle_in_transaction_session_timeout', '120s']],
}

const MEMBERSHIPS: Readonly<Record<AccessRole, readonly string[]>> = {
  observer: ['pg_monitor'],
  reader: ['pg_read_all_data'],
  verifier: ['pg_read_all_data'],
  operator: ['pg_signal_backend', 'pg_monitor'],
  migrator: [],
}

const CONNECTION_LIMITS: Readonly<Record<AccessRole, number>> = {
  observer: 8,
  reader: 8,
  verifier: 4,
  operator: 2,
  migrator: 2,
}

const AGENT_ATTRIBUTES = 'NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS'

function verifierClause(role: AccessRole, verifiers: RoleVerifiers): string {
  const verifier = verifiers[role]
  if (verifier === undefined) {
    return ''
  }
  if (!SCRAM_VERIFIER.test(verifier)) {
    throw new Error('only SCRAM-SHA-256 verifiers are accepted, never a password')
  }
  return ` PASSWORD ${quoteLiteral(verifier)}`
}

/**
 * Cluster-level statements (roles, memberships, role settings), in order.
 * Each role is created with explicit attributes so that nothing is
 * inherited from a server default.
 */
export function clusterBootstrapStatements(verifiers: RoleVerifiers = {}): string[] {
  const out = [
    `CREATE ROLE ${quoteIdent(LEDGER_OWNER_ROLE)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    `CREATE ROLE ${quoteIdent(AGENT_ROLE)} ${AGENT_ATTRIBUTES}`,
  ]
  for (const role of LOGIN_ROLES) {
    const name = quoteIdent(ROLE_NAMES[role])
    const bypass = role === 'reader' || role === 'verifier' ? 'BYPASSRLS' : 'NOBYPASSRLS'
    out.push(
      `CREATE ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ${bypass} INHERIT CONNECTION LIMIT ${CONNECTION_LIMITS[role]}${verifierClause(role, verifiers)}`,
    )
    for (const member of MEMBERSHIPS[role]) {
      out.push(`GRANT ${quoteIdent(member)} TO ${name} WITH INHERIT TRUE, SET FALSE`)
    }
    for (const [setting, value] of SETTINGS[role]) {
      out.push(`ALTER ROLE ${name} SET ${setting} = ${quoteLiteral(value)}`)
    }
  }
  out.push(
    `GRANT ${quoteIdent(LEDGER_OWNER_ROLE)} TO ${quoteIdent(ROLE_NAMES.migrator)} WITH INHERIT FALSE, SET TRUE`,
    `GRANT ${quoteIdent(AGENT_ROLE)} TO ${quoteIdent(ROLE_NAMES.reader)} WITH INHERIT FALSE, SET TRUE`,
  )
  return out
}

/** Statements that set or rotate the passwords of the login roles from verifiers only. */
export function passwordStatements(verifiers: RoleVerifiers): string[] {
  return LOGIN_ROLES.filter((r) => verifiers[r] !== undefined).map(
    (role) => `ALTER ROLE ${quoteIdent(ROLE_NAMES[role])}${verifierClause(role, verifiers)}`,
  )
}

/**
 * Per-database statements for one managed database: `CONNECT` for every
 * login role and `CREATE` for the ledger owner (it creates and owns the
 * `exponetdb` schema during `target.register`).
 */
export function databaseBootstrapStatements(database: string): string[] {
  const db = quoteIdent(database)
  return [
    `GRANT CONNECT ON DATABASE ${db} TO ${LOGIN_ROLES.map((r) => quoteIdent(ROLE_NAMES[r])).join(', ')}`,
    `GRANT CREATE ON DATABASE ${db} TO ${quoteIdent(LEDGER_OWNER_ROLE)}`,
  ]
}

/** Legacy ledgers whose tables the observer reads during an import (legacy-import.md §2). */
export type LegacyLedgerKind = 'supabase' | 'drizzle' | 'applied_migrations'

export const LEGACY_LEDGER_TABLES: Readonly<
  Record<LegacyLedgerKind, readonly [schema: string, table: string]>
> = {
  supabase: ['supabase_migrations', 'schema_migrations'],
  drizzle: ['drizzle', '__drizzle_migrations'],
  applied_migrations: ['public', 'applied_migrations'],
}

/** An execution role the migrator may `SET ROLE` into, from the registry. */
export interface BootstrapExecutionRole {
  readonly name: string
  /** A declared exception (ADR-0034) excuses its `BYPASSRLS` in an environment on this cluster. */
  readonly bypassRlsExcused: boolean
}

export interface BootstrapScriptOptions {
  /**
   * Execution roles of the projects on this cluster (alias maps and
   * environment bindings): granted to the migrator `WITH INHERIT FALSE,
   * SET TRUE`, each only if the role exists and is fit to be one.
   */
  readonly executionRoles?: readonly BootstrapExecutionRole[]
  /** Legacy ledgers the observer reads in each database, where they exist. */
  readonly legacyLedgers?: readonly LegacyLedgerKind[]
  /**
   * `observer` (ADR-0039 §5): only the observer, for a hosted provider whose administrator is
   * not a superuser ({@link observerBootstrapLines}); `all` (default): every ExponetDB role.
   */
  readonly roles?: 'all' | 'observer'
}

/** A DO block whose dollar-quote tag cannot occur in its body. */
function doBlock(body: string): string {
  let tag = 'exdb'
  for (let i = 1; body.includes(`$${tag}$`); i++) tag = `exdb${i}`
  return `DO $${tag}$\nBEGIN\n${body}\nEND\n$${tag}$;`
}

/** `CREATE ROLE` when the role is missing, else `ALTER ROLE` to the same attributes (never a password). */
function ensureRole(name: string, attributes: string): string {
  return doBlock(
    `  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${quoteLiteral(name)}) THEN
    CREATE ROLE ${quoteIdent(name)} ${attributes};
  ELSE
    ALTER ROLE ${quoteIdent(name)} ${attributes};
  END IF;`,
  )
}

/**
 * The observer alone (ADR-0039 §5), for an administrator that is not a superuser but may create
 * roles and grant `pg_monitor` (a hosted provider): created with explicit attributes; an existing
 * one is only brought to the attributes such an administrator may change, and refused when it
 * holds one it may not (superuser, createdb, createrole, replication, bypassrls). Then its
 * `pg_monitor` membership, its settings (all of them settable by any role) and `CONNECT` on each
 * named database. No ledger owner, no other role, no superuser-only setting.
 */
function observerBootstrapLines(databases: readonly string[]): string[] {
  const name = ROLE_NAMES.observer
  const lines = [
    doBlock(
      `  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${quoteLiteral(name)}) THEN
    CREATE ROLE ${quoteIdent(name)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT ${CONNECTION_LIMITS.observer};
  ELSIF EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolname = ${quoteLiteral(name)}
                   AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)) THEN
    RAISE EXCEPTION 'role % holds a privileged attribute: an administrator who may change it must remove it', ${quoteLiteral(name)};
  ELSIF EXISTS (SELECT FROM pg_catalog.pg_auth_members a
                  JOIN pg_catalog.pg_roles m ON m.oid = a.member
                  JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
                 WHERE m.rolname = ${quoteLiteral(name)} AND g.rolname <> 'pg_monitor') THEN
    RAISE EXCEPTION 'role % is a member of a role other than pg_monitor: revoke that membership first', ${quoteLiteral(name)};
  ELSE
    ALTER ROLE ${quoteIdent(name)} LOGIN INHERIT CONNECTION LIMIT ${CONNECTION_LIMITS.observer};
  END IF;`,
    ),
  ]
  for (const member of MEMBERSHIPS.observer) {
    lines.push(`GRANT ${quoteIdent(member)} TO ${quoteIdent(name)} WITH INHERIT TRUE, SET FALSE;`)
  }
  // Only the intended settings: whatever was set on the role before is removed first.
  lines.push(`ALTER ROLE ${quoteIdent(name)} RESET ALL;`)
  for (const [setting, value] of SETTINGS.observer) {
    lines.push(`ALTER ROLE ${quoteIdent(name)} SET ${setting} = ${quoteLiteral(value)};`)
  }
  for (const database of databases) {
    lines.push(`-- database ${database}`)
    lines.push(
      doBlock(
        `  IF EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname = ${quoteLiteral(database)}) THEN
    GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(name)};
  ELSE
    RAISE NOTICE 'database % does not exist yet: create it, then run this script again', ${quoteLiteral(database)};
  END IF;`,
      ),
    )
  }
  return lines
}

/**
 * The grant of one execution role to the migrator, guarded by the checks
 * the planner applies to an execution role
 * ([credentials-and-roles.md §3](../../../exponetdb-docs/03-database-model/credentials-and-roles.md#3-execution-roles)):
 * a role that can log in, holds a privileged attribute (`BYPASSRLS` only
 * where a declared exception excuses it) or reaches a privileged,
 * predefined or ExponetDB role is never granted, so the script cannot give
 * the migrator a way into such a role outside a plan.
 */
function executionRoleGrant(role: BootstrapExecutionRole): string {
  const name = quoteLiteral(role.name)
  const bypass = role.bypassRlsExcused ? '' : ' OR r.rolbypassrls'
  return doBlock(
    `  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${name}) THEN
    RAISE NOTICE 'execution role % does not exist yet: create it, then run this script again', ${name};
  ELSIF EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolname = ${name}
                   AND (r.rolcanlogin OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication${bypass}
                        OR ${REACHES_PROTECTED_ROLE.text})) THEN
    RAISE WARNING 'execution role % is not granted: it can log in, holds a privileged attribute or reaches a protected role', ${name};
  ELSE
    GRANT ${quoteIdent(role.name)} TO ${quoteIdent(ROLE_NAMES.migrator)} WITH INHERIT FALSE, SET TRUE;
  END IF;`,
  )
}

/** A name as one psql argument (single quotes: no variable, no backquote command). */
function psqlArgument(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/**
 * psql's `\connect` to a database by name only: a conninfo string, so a name
 * with `=` or a URI prefix is never read as a connection string, and the
 * host, port and user of the current connection are reused.
 */
const SEARCH_PATH = 'SET search_path = pg_catalog, pg_temp;'

function connectTo(database: string): string {
  const conninfo = `dbname='${database.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
  // A superuser's session keeps event triggers from running, login triggers included, where
  // the server can (PostgreSQL 17); the options stay for the next \\connect.
  return [
    `SELECT pg_catalog.current_setting('server_version_num')::pg_catalog.int4 OPERATOR(pg_catalog.>=) 170000 AND r.rolsuper AS exdb_hold_event_triggers FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) session_user \\gset`,
    '\\if :exdb_hold_event_triggers',
    `\\connect -reuse-previous=on ${psqlArgument(`${conninfo} options='-c event_triggers=off'`)}`,
    '\\else',
    `\\connect -reuse-previous=on ${psqlArgument(conninfo)}`,
    '\\endif',
  ].join('\n')
}

/**
 * The enabled event triggers this session must not run. For a superuser that is every one. Another
 * administrator (a hosted provider's) cannot switch any off and runs the provider's own as in every
 * session; it stops only for a function that belongs to neither a superuser nor itself.
 */
const RUNNING = `SELECT e.evtname FROM pg_catalog.pg_event_trigger e
        JOIN pg_catalog.pg_proc p ON p.oid OPERATOR(pg_catalog.=) e.evtfoid
        JOIN pg_catalog.pg_roles o ON o.oid OPERATOR(pg_catalog.=) p.proowner
        JOIN pg_catalog.pg_roles s ON s.rolname OPERATOR(pg_catalog.=) session_user
       WHERE e.evtenabled OPERATOR(pg_catalog.<>) 'D'
         AND (s.rolsuper OR NOT (o.rolsuper OR o.oid OPERATOR(pg_catalog.=) s.oid))`

/** Inside a DO block: stops while such an event trigger could run in this session. */
const NO_EVENT_TRIGGERS = `  IF pg_catalog.current_setting('event_triggers', true) IS NULL
     AND (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) session_user) THEN
    LOCK TABLE pg_catalog.pg_event_trigger IN SHARE MODE;
  END IF;
  IF COALESCE(pg_catalog.current_setting('event_triggers', true), 'on') OPERATOR(pg_catalog.<>) 'off'
     AND EXISTS (${RUNNING}) THEN
    RAISE EXCEPTION 'database % has enabled event triggers (%) that this session cannot keep from running: a superuser disables them (ALTER EVENT TRIGGER ... DISABLE) before this script runs again, and enables them after it', pg_catalog.current_database(),
      (SELECT pg_catalog.string_agg(t.evtname, ', ' ORDER BY t.evtname) FROM (${RUNNING}) t);
  END IF;`

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused on purpose
const NAME_REFUSED = /[\u0000-\u001f\u007f]/u

/**
 * The whole script for a person, with comments, for one cluster and its
 * managed databases. Idempotent (Wave 9 order A8): every statement is
 * guarded or converges, so the script is run again after a database is
 * added or an execution role is created, and leaves the same state.
 */
export function bootstrapScript(
  databases: readonly string[],
  options: BootstrapScriptOptions = {},
): string {
  for (const name of [...databases, ...(options.executionRoles ?? []).map((r) => r.name)]) {
    if (name === '' || NAME_REFUSED.test(name)) {
      throw new Error('a database or role name is not empty and has no control character')
    }
  }
  const header = [
    '-- ExponetDB bootstrap for an external cluster. Run it with psql as an administrator;',
    '-- running it again is safe and converges (guarded statements).',
    '-- No password is in this script. After it ran, set each login password with',
    '-- psql \\password <role> (psql sends a SCRAM verifier, never the password) and',
    "-- submit the same password once through ExponetDB's write-only credential endpoint.",
    "-- Names resolve in the system catalog only, never in a schema a database's owner controls.",
    SEARCH_PATH,
  ]
  if (options.roles === 'observer') {
    if ((options.executionRoles ?? []).length > 0) {
      throw new Error('an observer-only bootstrap grants no execution role')
    }
    return finishScript(
      [
        // Stops at the first error even when psql is run without -v ON_ERROR_STOP=1.
        '\\set ON_ERROR_STOP on',
        ...header,
        '-- Observer only (an observed target, ADR-0039): the role, pg_monitor, its settings and',
        '-- CONNECT; nothing else is created, granted or written. A non-superuser administrator',
        '-- that may create roles and grant pg_monitor can run it. One transaction: a refusal',
        '-- leaves nothing behind.',
        'BEGIN;',
        ...observerBootstrapLines(databases),
        'COMMIT;',
      ],
      databases,
      options,
    )
  }
  const lines = [
    ...header,
    ensureRole(
      LEDGER_OWNER_ROLE,
      'NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
    ),
    ensureRole(AGENT_ROLE, AGENT_ATTRIBUTES),
  ]
  for (const role of LOGIN_ROLES) {
    const name = ROLE_NAMES[role]
    const bypass = role === 'reader' || role === 'verifier' ? 'BYPASSRLS' : 'NOBYPASSRLS'
    lines.push(
      ensureRole(
        name,
        `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION ${bypass} INHERIT CONNECTION LIMIT ${CONNECTION_LIMITS[role]}`,
      ),
    )
    // A grant run again converges to the stated options (PostgreSQL 16+).
    for (const member of MEMBERSHIPS[role]) {
      lines.push(`GRANT ${quoteIdent(member)} TO ${quoteIdent(name)} WITH INHERIT TRUE, SET FALSE;`)
    }
    for (const [setting, value] of SETTINGS[role]) {
      lines.push(`ALTER ROLE ${quoteIdent(name)} SET ${setting} = ${quoteLiteral(value)};`)
    }
  }
  lines.push(
    `GRANT ${quoteIdent(LEDGER_OWNER_ROLE)} TO ${quoteIdent(ROLE_NAMES.migrator)} WITH INHERIT FALSE, SET TRUE;`,
    `GRANT ${quoteIdent(AGENT_ROLE)} TO ${quoteIdent(ROLE_NAMES.reader)} WITH INHERIT FALSE, SET TRUE;`,
  )
  const roles = [
    ...new Map((options.executionRoles ?? []).map((r) => [r.name, r] as const)).values(),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (roles.length > 0) {
    lines.push(
      '-- Execution roles of the projects on this cluster (registry): the migrator may SET ROLE',
      '-- into each, never inherit it. A missing role is skipped with a notice, an unfit one',
      '-- with a warning; neither is granted.',
    )
    for (const role of roles) {
      if (role.name.startsWith('pg_') || role.name.startsWith('exponetdb_')) {
        throw new Error('a predefined or ExponetDB role is never an execution role')
      }
      lines.push(executionRoleGrant(role))
    }
  }
  for (const database of databases) {
    lines.push(`-- database ${database}`)
    lines.push(
      doBlock(
        `  IF EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname = ${quoteLiteral(database)}) THEN
${databaseBootstrapStatements(database)
  .map((s) => `    ${s};`)
  .join('\n')}
  ELSE
    RAISE NOTICE 'database % does not exist yet: create it, then run this script again', ${quoteLiteral(database)};
  END IF;`,
      ),
    )
  }
  return finishScript(lines, databases, options)
}

/** The legacy ledger read and the end of the script, for every variant. */
function finishScript(
  lines: string[],
  databases: readonly string[],
  options: BootstrapScriptOptions,
): string {
  const ledgers = [...new Set(options.legacyLedgers ?? [])].sort()
  if (ledgers.length > 0 && databases.length > 0) {
    lines.push(
      '-- Legacy ledger read (psql only: it connects to each database). The observer reads',
      '-- the declared legacy ledgers during an import, where they exist; nothing else.',
    )
    for (const database of databases) {
      // psql drops double quotes from a \connect argument, whatever the quoting: such a name
      // would reach another database. Its ledger grants are left to a person, named here.
      if (database.includes('"')) {
        lines.push(
          `\\echo ${psqlArgument(`database ${database}: its name holds a double quote, which psql cannot connect to; grant the observer the ledger reads there by hand`)}`,
        )
        continue
      }
      // psql stops at a \connect that fails: a database that does not exist yet is skipped
      // with a message, like the database grants above, and the next one is handled.
      lines.push(
        `SELECT EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname = ${quoteLiteral(database)}) AS exdb_database_exists \\gset`,
        '\\if :exdb_database_exists',
        connectTo(database),
        // A new session: the path again.
        SEARCH_PATH,
      )
      // The grants run only in the database named: never in one a \connect reached instead.
      const here = `  IF pg_catalog.current_database() OPERATOR(pg_catalog.<>) ${quoteLiteral(database)} THEN
    RAISE EXCEPTION 'connected to database % instead of %: no ledger read granted', pg_catalog.current_database(), ${quoteLiteral(database)};
  END IF;
${NO_EVENT_TRIGGERS}`
      lines.push(
        doBlock(
          [
            here,
            ...ledgers.map((l) => {
              const [schema, table] = LEGACY_LEDGER_TABLES[l]
              const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
              return `  IF pg_catalog.to_regclass(${quoteLiteral(qualified)}) IS NOT NULL THEN
    GRANT USAGE ON SCHEMA ${quoteIdent(schema)} TO ${quoteIdent(ROLE_NAMES.observer)};
    GRANT SELECT ON ${qualified} TO ${quoteIdent(ROLE_NAMES.observer)};
  END IF;`
            }),
          ].join('\n'),
        ),
        '\\else',
        `\\echo ${psqlArgument(`database ${database} does not exist yet: create it, then run this script again`)}`,
        '\\endif',
      )
    }
  }
  lines.push('RESET search_path;')
  return `${lines.join('\n')}\n`
}
