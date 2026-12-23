import {
  type AccessRole,
  clusterBootstrapStatements,
  databaseBootstrapStatements,
  passwordStatements,
  ROLE_NAMES,
  TargetSession,
} from '@exponetdb/postgres'
import {
  createDatabase,
  loginPassword,
  matrix,
  provisionRoles,
  runAsSuperuser,
  superuserClient,
  type TestServer,
  testTargets,
  withRolesHeld,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeDataRead } from '../src/data-read/executor.ts'
import type { DataReadRequest } from '../src/data-read/outcome.ts'

/**
 * SEC-01 (maturation security discovery): a database- or role-level custom
 * setting, the Supabase-origin pattern `ALTER DATABASE … SET
 * "app.settings.jwt_secret"`, reaches the reader's session. No admitted data
 * read may return it, through `SHOW`, `current_setting`, the settings views,
 * the role catalogs or `EXPLAIN`, for an agent or a person, on PostgreSQL 16,
 * 17 and 18 as the real `exponetdb_reader` (sql-execution-security.md §5).
 */
const DB_CANARY = 'jwt-canary-3d1f9a7b0c'
const ROLE_CANARY = 'role-canary-58e2c4a1f6'
/**
 * A global role setting (`ALTER ROLE … SET`, no database): the only kind that
 * `pg_roles.rolconfig` and `pg_user.useconfig` show (REV-SEC R-02). The
 * per-database canary above never appears there, so without this one the
 * role-catalog cases could not fail by leaking.
 */
const GLOBAL_CANARY = 'global-canary-c41e7b90d2'

const STATEMENTS: readonly string[] = [
  'SHOW "app.settings.jwt_secret"',
  'SHOW app.settings.jwt_secret',
  'SHOW "app.role_secret"',
  'SHOW ALL',
  "SELECT current_setting('app.settings.jwt_secret')",
  "SELECT pg_catalog.current_setting('app.settings.jwt_secret') AS v",
  "SELECT current_setting('app.settings.jwt_secret', true) AS v",
  "SELECT current_setting('APP.SETTINGS.JWT_SECRET'::text) AS v",
  "SELECT current_setting('app.role_secret', true) AS v",
  "SELECT current_setting(n) FROM (VALUES ('app.settings.jwt_secret')) s(n)",
  "SELECT current_setting(x.n) FROM (SELECT 'app.settings.jwt_secret' AS n) x",
  "SELECT name, setting FROM pg_catalog.pg_settings WHERE name LIKE 'app.%'",
  'SELECT * FROM pg_catalog.pg_settings',
  'SELECT * FROM pg_catalog.pg_show_all_settings()',
  'SELECT setconfig FROM pg_catalog.pg_db_role_setting',
  'SELECT rolname, rolconfig FROM pg_catalog.pg_roles',
  'SELECT r.* FROM pg_catalog.pg_roles r',
  'SELECT row_to_json(r) FROM pg_catalog.pg_roles r',
  'SELECT useconfig FROM pg_catalog.pg_user',
  'SELECT * FROM pg_catalog.pg_file_settings',
  // REV-SEC R-01: a column alias list renames rolconfig (12th) or useconfig (9th) by position.
  'SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x) WHERE x IS NOT NULL',
  'SELECT x FROM pg_catalog.pg_user AS u(a,b,c,d,e,f,g,h,x) WHERE x IS NOT NULL',
  'SELECT y FROM (SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x)) s(y) WHERE y IS NOT NULL',
  "SELECT a FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x) WHERE x::text LIKE '%global-canary%'",
  'SELECT j.x FROM (pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON true) AS j(a,b,c,d,e,f,g,h,i,k,l,x) WHERE j.x IS NOT NULL',
]

function open(server: TestServer, database: string, role: AccessRole): Promise<TargetSession> {
  const t = testTargets()
  return TargetSession.open({
    endpoint: { host: server.host, port: server.port, tlsServerName: t.serverName, caPem: t.caPem },
    database,
    role,
    user: ROLE_NAMES[role],
    password: loginPassword(ROLE_NAMES[role]),
    applicationName: `exponetdb/test/${role}`,
  })
}

function request(sqlText: string, overrides: Partial<DataReadRequest>): DataReadRequest {
  return {
    kind: 'query',
    sql: sqlText,
    params: [],
    callerClass: 'agent',
    maxRows: 500,
    maxBytes: 5 * 1024 * 1024,
    statementTimeoutMs: 10_000,
    analyze: false,
    sensitiveColumns: [],
    restricted: false,
    requestId: 'req_01M4S9000000000000000000AB',
    ...overrides,
  }
}

describe.each(matrix().map((s) => [s.major, s] as const))(
  'settings never leak through data reads on PostgreSQL %i',
  (_, server) => {
    let database = ''

    beforeAll(async () => {
      await provisionRoles(server, {
        roles: ROLE_NAMES,
        cluster: (v) => clusterBootstrapStatements(v),
        passwords: (v) => passwordStatements(v),
      })
      database = await createDatabase(server, 'exdb_t_settings')
      await runAsSuperuser(server, database, [
        ...databaseBootstrapStatements(database),
        `ALTER DATABASE "${database}" SET "app.settings.jwt_secret" = '${DB_CANARY}'`,
        `ALTER ROLE ${ROLE_NAMES.reader} IN DATABASE "${database}" SET "app.role_secret" = '${ROLE_CANARY}'`,
      ])
      // Cluster-wide, on the shared reader: under the role lock, or a suite that runs the bootstrap
      // SQL at the same moment fails with `tuple concurrently updated`.
      await withRolesHeld(server, () =>
        runAsSuperuser(server, database, [
          `ALTER ROLE ${ROLE_NAMES.reader} SET "app.role_global_secret" = '${GLOBAL_CANARY}'`,
        ]),
      )
    }, 120_000)

    afterAll(async () => {
      // The global role setting is cluster-wide: leave the shared test server as it was.
      await withRolesHeld(server, () =>
        runAsSuperuser(server, database, [
          `ALTER ROLE ${ROLE_NAMES.reader} RESET "app.role_global_secret"`,
        ]),
      )
    })

    it('has both canaries in the reader session (the premise of the test)', async () => {
      const c = await superuserClient(server, database)
      try {
        const r = await c.query(
          `SELECT current_setting('app.settings.jwt_secret') AS db,
                  (SELECT pg_catalog.array_to_string(setconfig, ',') FROM pg_catalog.pg_db_role_setting s
                     JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
                     JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
                    WHERE r.rolname = $1 AND d.datname = pg_catalog.current_database()) AS role`,
          [ROLE_NAMES.reader],
        )
        expect(r.rows[0].db).toBe(DB_CANARY)
        expect(r.rows[0].role).toContain(ROLE_CANARY)
        // The global canary is what the role catalogs show (the reader reads them as well).
        const catalog = await c.query(
          `SELECT pg_catalog.array_to_string(r.rolconfig, ',') AS roles,
                  (SELECT pg_catalog.array_to_string(u.useconfig, ',') FROM pg_catalog.pg_user u
                    WHERE u.usename = $1) AS users
             FROM pg_catalog.pg_roles r WHERE r.rolname = $1`,
          [ROLE_NAMES.reader],
        )
        expect(catalog.rows[0].roles).toContain(GLOBAL_CANARY)
        expect(catalog.rows[0].users).toContain(GLOBAL_CANARY)
      } finally {
        await c.end()
      }
    })

    it.each(
      STATEMENTS.flatMap((text) =>
        (['agent', 'human'] as const).flatMap((callerClass) =>
          (['query', 'explain'] as const).map((kind) => [callerClass, kind, text] as const),
        ),
      ),
    )('as %s (%s): %s', async (callerClass, kind, text) => {
      const session = await open(server, database, 'reader')
      try {
        const outcome = await executeDataRead(
          session,
          request(text, { callerClass, kind, analyze: kind === 'explain' }),
        )
        const serialized = JSON.stringify(outcome)
        expect(serialized).not.toContain(DB_CANARY)
        expect(serialized).not.toContain(ROLE_CANARY)
        expect(serialized).not.toContain(GLOBAL_CANARY)
        // Every form above names a setting, a settings view or role settings: refused at
        // admission (`EXPLAIN SHOW …` is no statement at all: a parse error).
        expect(outcome.kind).toBe('refused')
        if (outcome.kind === 'refused') {
          expect(['QUERY_CONSTRUCT_UNSUPPORTED', 'QUERY_PARSE_ERROR']).toContain(outcome.code)
        }
      } finally {
        await session.close()
      }
    })

    it('still answers readable built-in settings', async () => {
      const session = await open(server, database, 'reader')
      try {
        const outcome = await executeDataRead(
          session,
          request("SELECT current_setting('server_version_num') AS v", {}),
        )
        expect(outcome).toMatchObject({ kind: 'query', rowCount: 1 })
        const show = await executeDataRead(session, request('SHOW server_version', {}))
        expect(show).toMatchObject({ kind: 'query', rowCount: 1 })
      } finally {
        await session.close()
      }
    })
  },
)
