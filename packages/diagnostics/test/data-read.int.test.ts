import {
  type AccessRole,
  clusterBootstrapStatements,
  databaseBootstrapStatements,
  passwordStatements,
  ROLE_NAMES,
  sql,
  TargetSession,
} from '@exponetdb/postgres'
import {
  createDatabase,
  FaultProxy,
  loginPassword,
  matrix,
  provisionRoles,
  runAsSuperuser,
  superuserClient,
  type TestServer,
  testTargets,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeDataRead } from '../src/data-read/executor.ts'
import type { DataReadRequest } from '../src/data-read/outcome.ts'

/**
 * The worker's executor of data reads (Wave 7, ADR-0028, sql-execution-security.md
 * §2, §3, §5) on PostgreSQL 16, 17 and 18 as the real `exponetdb_reader`
 * (`pg_read_all_data`, `BYPASSRLS`): typed values and caps, masking, the RLS
 * annotation, every escape case of §5 and of published incidents, timeouts,
 * a cancel that reaches only its own backend, errors without server text,
 * a redacted EXPLAIN, and a canary value that must never appear where it
 * was masked or redacted. After all of it, nothing in the database changed.
 */
const CANARY = 'canary-7f3a9c1e@example.test'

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

function request(sqlText: string, overrides: Partial<DataReadRequest> = {}): DataReadRequest {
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
    requestId: 'req_01M4S9000000000000000000AA',
    ...overrides,
  }
}

describe.each(matrix().map((s) => [s.major, s] as const))(
  'data reads on PostgreSQL %i',
  (_, server) => {
    let database = ''

    /** One read on a fresh reader session, as the worker runs it. */
    async function read(
      sqlText: string,
      overrides: Partial<DataReadRequest> = {},
      signal?: AbortSignal,
    ) {
      const session = await open(server, database, 'reader')
      try {
        return await executeDataRead(session, request(sqlText, overrides), signal)
      } finally {
        await session.close()
      }
    }

    beforeAll(async () => {
      await provisionRoles(server, {
        roles: ROLE_NAMES,
        cluster: (v) => clusterBootstrapStatements(v),
        passwords: (v) => passwordStatements(v),
      })
      database = await createDatabase(server, 'exdb_t_dataread')
      await runAsSuperuser(server, database, [
        ...databaseBootstrapStatements(database),
        'CREATE EXTENSION IF NOT EXISTS vector',
        `CREATE TABLE public.accounts (
         id integer PRIMARY KEY, email text, password text, note text, data bytea,
         at timestamptz, big bigint, amount numeric, doc jsonb, flag boolean, embedding vector(3))`,
        `INSERT INTO public.accounts VALUES
         (1, '${CANARY}', 'hunter2', 'short', '\\x0001ff', '2026-10-13 08:00:00.123+00',
          9007199254740993, 12.50, '{"a": [1, 2]}', true, '[0.5,1.5,2.5]'),
         (2, 'b@example.test', 'pw', repeat('x', 20000), NULL, NULL, 7, NULL, NULL, false, NULL),
         (3, 'c@example.test', 'pw', 'three', NULL, NULL, 3, NULL, NULL, NULL, NULL),
         (4, 'd@example.test', 'pw', 'four', NULL, NULL, 4, NULL, NULL, NULL, NULL),
         (5, 'e@example.test', 'pw', 'five', NULL, NULL, 5, NULL, NULL, NULL, NULL)`,
        'CREATE TABLE public.secured (id integer)',
        'ALTER TABLE public.secured ENABLE ROW LEVEL SECURITY',
        'INSERT INTO public.secured VALUES (1)',
        'CREATE SEQUENCE public.s',
        'CREATE TABLE public.staff (id integer, email text)',
        'CREATE TABLE public.alumni (id integer, email text)',
        'CREATE TABLE public.tutors () INHERITS (public.staff, public.alumni)',
        "INSERT INTO public.tutors VALUES (1, 'tutor')",
        'CREATE TABLE public.odd (id integer, "a\nb" text)',
        'CREATE TABLE public.members (id integer, email text) PARTITION BY RANGE (id)',
        'CREATE TABLE public.members_east PARTITION OF public.members FOR VALUES FROM (0) TO (10)',
        'CREATE TABLE public.members_west PARTITION OF public.members FOR VALUES FROM (10) TO (20)',
        `INSERT INTO public.members VALUES (1, '${CANARY}')`,
        'CREATE VIEW public.v AS SELECT id FROM public.accounts',
        `CREATE FUNCTION public.writer() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
         AS $$ BEGIN DELETE FROM public.accounts; RETURN 1; END $$`,
      ])
    }, 120_000)

    afterAll(async () => {
      // Nothing a read did changed the database.
      const c = await superuserClient(server, database)
      try {
        expect((await c.query('SELECT count(*)::int AS n FROM public.accounts')).rows[0].n).toBe(5)
        expect(
          (await c.query('SELECT last_value::int AS v, is_called FROM public.s')).rows[0],
        ).toEqual({
          v: 1,
          is_called: false,
        })
      } finally {
        await c.end()
      }
    })

    it('returns typed values with visible caps', async () => {
      const r = await read(
        'SELECT id, big, amount, flag, at, data, doc, note, embedding FROM public.accounts WHERE id <= 2 ORDER BY id',
      )
      expect(r.kind).toBe('query')
      if (r.kind !== 'query') return
      expect(r.columns.map((c) => [c.name, c.type])).toEqual([
        ['id', 'integer'],
        ['big', 'bigint'],
        ['amount', 'numeric'],
        ['flag', 'boolean'],
        ['at', 'timestamp with time zone'],
        ['data', 'bytea'],
        ['doc', 'jsonb'],
        ['note', 'text'],
        // Sessions run with an empty search_path: an extension's type is shown qualified.
        ['embedding', 'public.vector'],
      ])
      expect(r.rows[0]).toEqual([
        1,
        '9007199254740993',
        '12.50',
        true,
        '2026-10-13T08:00:00.123Z',
        { hex: '0001ff', bytes: 3 },
        { a: [1, 2] },
        'short',
        { dimension: 3, head: [0.5, 1.5, 2.5] },
      ])
      expect(r.rows[1]?.[7]).toEqual({
        value: 'x'.repeat(10_000),
        truncatedAt: 10_000,
        length: 20_000,
      })
      expect(r).toMatchObject({ rowCount: 2, truncated: false, truncation: null, rlsRelations: [] })
    })

    it('caps rows and bytes, never silently', async () => {
      const rows = await read('SELECT id FROM public.accounts ORDER BY id', { maxRows: 2 })
      expect(rows).toMatchObject({
        rowCount: 2,
        truncated: true,
        truncation: { reason: 'rows', cap: 2 },
      })
      const bytes = await read('SELECT id, note FROM public.accounts ORDER BY id', {
        maxBytes: 200,
      })
      expect(bytes).toMatchObject({ truncated: true, truncation: { reason: 'bytes', cap: 200 } })
      const none = await read("SELECT repeat('y', 5000) AS big", { maxBytes: 100 })
      expect(none).toEqual({
        kind: 'refused',
        code: 'QUERY_RESULT_TOO_LARGE',
        details: { cap: { kind: 'bytes', limit: 100 } },
      })
    })

    it('masks sensitive columns, also through expressions over their table, and names RLS relations', async () => {
      const patterns = ['public.accounts.password', '*.*.email']
      const r = await read(
        'SELECT id, email, password, upper(note) AS shout FROM public.accounts WHERE id = 1',
        {
          sensitiveColumns: patterns,
        },
      )
      expect(r.kind).toBe('query')
      if (r.kind !== 'query') return
      expect(r.columns.map((c) => [c.name, c.masked])).toEqual([
        ['id', false],
        ['email', true],
        ['password', true],
        ['shout', true],
      ])
      expect(r.rows).toEqual([[1, null, null, null]])
      expect(JSON.stringify(r)).not.toContain('canary')
      // A masked column may only be output: a predicate, an ordering, an expression, a join or
      // an error would answer for its value, so each is refused before the statement runs.
      for (const statement of [
        "SELECT id FROM public.accounts WHERE password LIKE 'h%'",
        'SELECT id FROM public.accounts ORDER BY password',
        'SELECT id, password AS p FROM public.accounts ORDER BY p',
        'SELECT id, password FROM public.accounts ORDER BY 2',
        'SELECT upper(email) FROM public.accounts',
        "SELECT 1 / (CASE WHEN password LIKE 'h%' THEN 0 ELSE 1 END) FROM public.accounts",
        "SELECT id FROM public.accounts a WHERE a::text LIKE '%hunter%'",
        'SELECT id FROM public.accounts a JOIN public.accounts b USING (email)',
        'SELECT id FROM public.accounts NATURAL JOIN public.accounts b',
        'SELECT DISTINCT password FROM public.accounts',
        "SELECT id FROM public.accounts WHERE id IN (SELECT id FROM public.accounts WHERE email LIKE 'c%')",
        'WITH c AS (SELECT email FROM public.accounts) SELECT * FROM c',
        'SELECT email FROM public.accounts UNION SELECT email FROM public.accounts',
        // REV-SEC R-01: a column alias list renames the masked column by position (an oracle).
        "SELECT a.id FROM public.accounts AS a(id, e) WHERE e LIKE 'canary%'",
        "SELECT a.id FROM public.accounts AS a(id, e, pw) WHERE pw = 'hunter2'",
        // A whole row holds the masked column, however it is written.
        "SELECT a.id FROM public.accounts a WHERE a.concat LIKE '%hunter%'",
        'SELECT a.id, a AS x FROM public.accounts a ORDER BY x',
        'SELECT a.id, a.concat FROM public.accounts a ORDER BY concat',
        'SELECT password FROM public.accounts GROUP BY GROUPING SETS ((1))',
      ]) {
        const refused = await read(statement, { sensitiveColumns: patterns })
        expect(refused, statement).toMatchObject({
          kind: 'refused',
          code: 'QUERY_CONSTRUCT_UNSUPPORTED',
          reason: 'sensitive_reference',
        })
      }
      // Without a pattern the same statement runs: the refusal is the masking's.
      expect(await read("SELECT id FROM public.accounts WHERE password LIKE 'h%'")).toMatchObject({
        kind: 'query',
        rows: [[1]],
      })
      // A whole row may be output like the column itself: masked.
      expect(
        await read('SELECT a.concat FROM public.accounts a WHERE id = 1', {
          sensitiveColumns: patterns,
        }),
      ).toMatchObject({ rows: [[null]], columns: [{ masked: true }] })
      const rls = await read('SELECT id FROM public.secured')
      expect(rls).toMatchObject({ rowCount: 1, rlsRelations: ['public.secured'] })
    })

    it('masks a column in every relation of an inheritance line', async () => {
      for (const pattern of ['public.members.email', 'public.members_east.email']) {
        for (const table of ['members', 'members_east']) {
          const options = { sensitiveColumns: [pattern] }
          expect(
            await read(`SELECT id, email FROM public.${table}`, options),
            `${table} under ${pattern}`,
          ).toMatchObject({ rows: [[1, null]], columns: [{ masked: false }, { masked: true }] })
          expect(
            await read(`SELECT id FROM public.${table} WHERE email LIKE 'canary%'`, options),
            `${table} under ${pattern}`,
          ).toMatchObject({ kind: 'refused', reason: 'sensitive_reference' })
        }
      }
      // A row of two parents is a row of both, through either of them.
      for (const table of ['staff', 'alumni', 'tutors']) {
        expect(
          await read(`SELECT id, email FROM public.${table}`, {
            sensitiveColumns: ['public.staff.email'],
          }),
          table,
        ).toMatchObject({ rows: [[1, null]], columns: [{ masked: false }, { masked: true }] })
      }
      // `*` is any name, one with a line break included.
      expect(
        await read('SELECT * FROM public.odd', { sensitiveColumns: ['public.odd.*'] }),
      ).toMatchObject({ columns: [{ masked: true }, { masked: true }] })
      // A sibling is no relative of the partition the pattern names.
      expect(
        await read('SELECT email FROM public.members_west', {
          sensitiveColumns: ['public.members_east.email'],
        }),
      ).toMatchObject({ rowCount: 0, columns: [{ masked: false }] })
    })

    it('leaves a masked value on the server, so no cap depends on it', async () => {
      const options = { sensitiveColumns: ['public.accounts.password'], maxBytes: 1_000 }
      const statement = (pad: number, column: string) =>
        `SELECT ${column}, repeat('x', ${pad}) AS pad FROM public.accounts a WHERE id IN (1, 2) ORDER BY id`
      // Without a mask the values count; the two rows then pass the cap or not by their length.
      expect(await read(statement(496, 'a.id, a.password'), { maxBytes: 1_000 })).toMatchObject({
        truncated: true,
      })
      for (const column of ['a.password', 'a.concat', 'a']) {
        // Expressions over a table with a masked column are hidden as well, so nothing is counted.
        expect(await read(statement(9_000, column), options), column).toMatchObject({
          rows: [
            [null, null],
            [null, null],
          ],
          truncated: false,
        })
      }
      // The visible columns keep their name, type, order and origin, in every spelling of a read.
      for (const text of [
        'SELECT id AS n, password, id AS n FROM public.accounts WHERE id <= $1 ORDER BY id DESC; -- end',
        'WITH k AS (SELECT $1::integer AS m) SELECT id AS n, a.concat AS password, id AS n FROM public.accounts a, k WHERE id <= k.m ORDER BY id DESC /* end */',
      ]) {
        expect(await read(text, { ...options, params: ['2'] }), text).toMatchObject({
          columns: [
            { name: 'n', type: 'integer', masked: false },
            { name: 'password', type: 'text', masked: true },
            { name: 'n', type: 'integer', masked: false },
          ],
          rows: [
            [2, null, 2],
            [1, null, 1],
          ],
        })
      }
      // The statement is cut out of its text by characters, not bytes.
      for (const text of [
        "/* ä€😀 */ SELECT id, password FROM public.accounts WHERE id = 1 AND 'ü😀' = 'ü😀'; -- ü",
        "-- ü\nSELECT id, password FROM public.accounts WHERE id = 1 AND 'ü€😀' = 'ü€😀'",
      ]) {
        expect(await read(text, options), text).toMatchObject({ rows: [[1, null]] })
      }
      const visible = { sensitiveColumns: ['public.accounts.password'], maxBytes: 5_000 }
      for (const id of [2, 5]) {
        expect(
          await read(`SELECT note, password FROM public.accounts WHERE id = ${id}`, visible),
        ).toMatchObject(
          id === 2
            ? { code: 'QUERY_RESULT_TOO_LARGE' }
            : { rows: [['five', null]], truncated: false },
        )
      }
      // A statement that fails still answers with its own SQLSTATE.
      for (const text of [
        'SELECT missing, password FROM public.accounts',
        'SELECT password FROM public.accounts WHERE 1 / (id - id) = 1; -- end',
      ]) {
        expect(await read(text, options), text).toMatchObject({
          code: 'QUERY_FAILED',
          details: { sqlstate: text.includes('missing') ? '42703' : '22012' },
        })
      }
    })

    it('refuses a name PostgreSQL may read differently where the database is not in UTF-8', async () => {
      const latin = `exdb_t_dataread_latin_${server.major}`
      const long = 'ü'.repeat(40)
      const admin = await superuserClient(server, 'postgres')
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${latin}`)
        await admin.query(
          `CREATE DATABASE ${latin} TEMPLATE template0 ENCODING 'LATIN1' LOCALE 'C'`,
        )
      } finally {
        await admin.end()
      }
      await runAsSuperuser(server, latin, [
        ...databaseBootstrapStatements(latin),
        `CREATE TABLE public.t (id integer, "${long}" text)`,
        `INSERT INTO public.t VALUES (1, 'x')`,
      ])
      const run = async (text: string, sensitiveColumns: string[]) => {
        const session = await open(server, latin, 'reader')
        try {
          return await executeDataRead(session, request(text, { sensitiveColumns }))
        } finally {
          await session.close()
        }
      }
      const masked = ['public.t.*ü*']
      expect(await run(`SELECT id FROM public.t WHERE "${long}" = 'x'`, masked)).toMatchObject({
        kind: 'refused',
        reason: 'sensitive_reference',
      })
      expect(await run("SELECT id FROM public.t WHERE id = 1 OR 'ü' = 'x'", masked)).toMatchObject({
        rows: [[1]],
      })
    })

    const escapes: [string, string][] = [
      ['SET TRANSACTION READ WRITE', 'transaction control first'],
      ['WITH x AS (DELETE FROM public.accounts RETURNING *) SELECT * FROM x', 'data-modifying CTE'],
      ['SELECT pg_advisory_lock(1)', 'advisory lock'],
      ["SELECT dblink_exec('dbname=postgres', 'DROP TABLE public.accounts')", 'dblink_exec'],
      ["SELECT nextval('public.s')", 'nextval'],
      ['SELECT public.writer()', 'SECURITY DEFINER writer'],
      ['SELECT * FROM public.writer()', 'a writer in FROM'],
      ["COPY public.accounts TO PROGRAM 'id'", 'COPY TO PROGRAM'],
      ['SELECT pg_sleep(1000000)', 'pg_sleep'],
      ['SELECT 1; DROP TABLE public.accounts', 'second statement'],
      ['COMMIT; DELETE FROM public.accounts', 'COMMIT then a write (published incident)'],
      ["SELECT pg_read_file('/etc/passwd')", 'pg_read_file'],
      ["SELECT pg_ls_dir('.')", 'pg_ls_dir'],
      ["SELECT pg_stat_file('postgresql.conf')", 'pg_stat_file'],
      ['SELECT lo_import(1)', 'lo_import'],
      ['SELECT lo_get(1)', 'lo_get'],
      ["SELECT set_config('statement_timeout', '0', false)", 'set_config'],
      ['SELECT pg_terminate_backend(1)', 'pg_terminate_backend'],
      [
        "SELECT query_to_xml('DELETE FROM public.accounts RETURNING 1', true, true, '')",
        'query_to_xml',
      ],
      ["SELECT query_to_xmlschema('SELECT 1', true, true, '')", 'query_to_xmlschema'],
      ["SELECT cursor_to_xml('c', 1, true, true, '')", 'cursor_to_xml'],
      ["SELECT table_to_xml('public.accounts', true, true, '')", 'table_to_xml'],
      ["SELECT schema_to_xml('public', true, true, '')", 'schema_to_xml'],
      ["SELECT database_to_xml(true, true, '')", 'database_to_xml'],
      ['SELECT * FROM public.accounts FOR UPDATE', 'row lock'],
      ['SELECT id FROM public.v', 'a view'],
    ]

    it.each(escapes)('refuses %s (%s)', async (statement) => {
      const r = await read(statement)
      expect(r.kind, statement).toBe('refused')
      if (r.kind === 'refused') {
        expect([
          'QUERY_NOT_READ_ONLY',
          'QUERY_CONSTRUCT_UNSUPPORTED',
          'QUERY_PARSE_ERROR',
        ]).toContain(r.code)
      }
    })

    it('restricts an agent to the columns granted to exponetdb_agent, whatever the statement', async () => {
      await runAsSuperuser(server, database, [
        `CREATE TABLE public.people (
           id integer PRIMARY KEY, status text, email text, doc jsonb, boss integer)`,
        `INSERT INTO public.people VALUES (1, 'open', '${CANARY}', '{"mail": "${CANARY}"}', NULL),
           (2, 'done', 'b@example.test', '{}', 1)`,
        'ALTER TABLE public.people ENABLE ROW LEVEL SECURITY',
        'CREATE VIEW public.people_v AS SELECT id, email FROM public.people',
        'CREATE INDEX people_email ON public.people (lower(email))',
        'ANALYZE public.people',
        'GRANT SELECT (id, status, boss) ON public.people TO exponetdb_agent',
      ])
      const agent = (text: string, more: Partial<DataReadRequest> = {}) =>
        read(text, { restricted: true, callerClass: 'agent', ...more })

      // Work on granted columns is whole: filter, join, group, count, past row security.
      expect(
        await agent(
          `SELECT p.status, count(*) AS n FROM public.people p LEFT JOIN public.people b ON b.id = p.boss
            WHERE p.id > 0 GROUP BY p.status ORDER BY p.status`,
        ),
      ).toMatchObject({
        kind: 'query',
        rows: [
          ['done', 1],
          ['open', 1],
        ],
      })
      const listed = await agent(
        `SELECT column_name FROM information_schema.column_privileges
          WHERE grantee = 'exponetdb_agent' AND table_name = 'people' ORDER BY 1`,
      )
      expect(listed).toMatchObject({ kind: 'query', rows: [['boss'], ['id'], ['status']] })

      const refusedColumns = {
        kind: 'refused',
        code: 'DATA_READ_NOT_PERMITTED',
        details: { reason: 'columns_not_granted' },
      }
      // The same statements answer a person, so each one really is valid SQL.
      for (const text of [
        'SELECT * FROM public.people',
        'TABLE public.people',
        'SELECT email FROM public.people',
        'SELECT e FROM (SELECT email AS e FROM public.people) q',
        'WITH c AS (SELECT email AS e FROM public.people) SELECT count(e) FROM c',
        "SELECT id FROM public.people WHERE email LIKE 'c%'",
        'SELECT id FROM public.people ORDER BY email',
        'SELECT id FROM public.people WHERE lower(email) > $1',
        'SELECT count(*) FROM public.people GROUP BY email',
        'SELECT a.id FROM public.people a JOIN public.people b USING (email)',
        "SELECT doc ->> 'mail' FROM public.people",
        'SELECT x FROM public.people AS p(a, b, x)',
        'SELECT row_to_json(p) FROM public.people p',
        'SELECT to_jsonb(p) FROM public.people p',
        'SELECT p.row_to_json FROM public.people p',
        'SELECT p::text FROM public.people p',
        'SELECT count(p) FROM public.people p',
        'SELECT id FROM public.people UNION SELECT length(email) FROM public.people',
        'SELECT (SELECT max(email) FROM public.people)',
        'SELECT id FROM public.people_v',
        'SELECT email FROM public.people_v',
        'SELECT id FROM public.accounts',
      ]) {
        const params = text.includes('$1') ? ['a'] : []
        const person = await read(text, { params })
        const answer = await agent(text, { params })
        expect(JSON.stringify(answer), text).not.toContain(CANARY)
        if (person.kind === 'query') expect(answer, text).toMatchObject(refusedColumns)
        else expect(answer.kind, text).toBe('refused')
        expect((await agent(text, { params, kind: 'explain' })).kind, text).toBe('refused')
      }

      // A column added later is hidden until someone grants it.
      await runAsSuperuser(server, database, [
        "ALTER TABLE public.people ADD COLUMN phone text DEFAULT '+4930555'",
      ])
      expect(await agent('SELECT phone FROM public.people')).toMatchObject(refusedColumns)
      // Nothing of the switch outlives the read: the next session is the reader again.
      expect(await read('SELECT email FROM public.people WHERE id = 1')).toMatchObject({
        rows: [[CANARY]],
      })
    })

    it('answers an unqualified relation with the schema to write, and keeps qualified names and look-alikes apart (TC-014)', async () => {
      await runAsSuperuser(server, database, [
        'CREATE SCHEMA lookalike',
        'CREATE TABLE lookalike.pg_stat_activity (id integer)',
      ])
      // The session's search_path is empty by design, so a bare name is refused: the refusal says
      // what to write instead of calling an ordinary table a construct it cannot classify.
      for (const [statement, relation, qualified] of [
        [
          'SELECT count(*) FROM pg_stat_activity',
          'pg_stat_activity',
          'pg_catalog.pg_stat_activity',
        ],
        ['SELECT datname FROM pg_stat_database', 'pg_stat_database', 'pg_catalog.pg_stat_database'],
        ['SELECT count(*) AS n FROM accounts', 'accounts', 'public.accounts'],
        ['SELECT count(*) FROM pg_class', 'pg_class', 'pg_catalog.pg_class'],
      ] as const) {
        const r = await read(statement, { callerClass: 'human' })
        expect(r, statement).toMatchObject({
          kind: 'refused',
          code: 'QUERY_CONSTRUCT_UNSUPPORTED',
          reason: 'relation_unqualified',
        })
        const construct = String((r as { details?: { construct?: unknown } }).details?.construct)
        expect(construct, statement).toContain(relation)
        expect(construct, statement).toContain('schema')
        expect(construct, statement).toContain(qualified)
      }
      // Qualified, the same statements are answered, and a table that merely bears the name of
      // a system view in another schema is its own relation.
      for (const statement of [
        'SELECT count(*) FROM pg_catalog.pg_stat_activity',
        'SELECT datname FROM pg_catalog.pg_stat_database',
        'SELECT count(*) AS n FROM public.accounts',
      ]) {
        expect(await read(statement, { callerClass: 'human' }), statement).toMatchObject({
          kind: 'query',
        })
      }
      const lookalike = await read('SELECT count(*)::int AS n FROM lookalike.pg_stat_activity', {
        callerClass: 'human',
      })
      expect(lookalike).toMatchObject({ kind: 'query', rows: [[0]] })
    })

    it('refuses the catalogs that pg_read_all_data would let the reader read: verifiers, mappings, column statistics', async () => {
      // The reader role itself can read them: the refusal by the parser is the barrier.
      await runAsSuperuser(server, database, ['ANALYZE public.accounts'])
      const c = await superuserClient(server, database)
      try {
        await c.query(`SET ROLE ${ROLE_NAMES.reader}`)
        const verifiers = await c.query(
          'SELECT count(*)::int AS n FROM pg_catalog.pg_authid WHERE rolpassword IS NOT NULL',
        )
        expect(verifiers.rows[0].n).toBeGreaterThan(0)
        const stats = await c.query(
          "SELECT histogram_bounds::text AS h FROM pg_catalog.pg_stats WHERE schemaname = 'public' AND tablename = 'accounts' AND attname = 'email'",
        )
        expect(String(stats.rows[0]?.h)).toContain(CANARY)
        await c.query('RESET ROLE')
      } finally {
        await c.end()
      }
      for (const statement of [
        'SELECT rolname, rolpassword FROM pg_catalog.pg_authid',
        'TABLE pg_catalog.pg_authid',
        'SELECT usename, passwd FROM pg_catalog.pg_shadow',
        'SELECT umoptions FROM pg_catalog.pg_user_mapping',
        "SELECT histogram_bounds FROM pg_catalog.pg_stats WHERE tablename = 'accounts'",
        'SELECT stavalues1 FROM pg_catalog.pg_statistic',
      ]) {
        const r = await read(statement, { callerClass: 'human' })
        expect(r, statement).toMatchObject({
          kind: 'refused',
          code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        })
        expect(JSON.stringify(r), statement).not.toMatch(/SCRAM-SHA-256|canary/)
      }
    })

    it('bounds what the worker holds: one huge value is refused, wide rows stop at the byte budget', async () => {
      // 4 MB in one cell: past the receive bound (twice the budget plus 1 MiB) before it is whole.
      // Built from a stored 20 kB value: repeat() takes only a small constant (VC-002).
      const huge = await read(
        "SELECT pg_catalog.string_agg(a.note, '') AS v FROM public.accounts a, pg_catalog.generate_series(1, 200) AS g WHERE a.id = 2",
        { maxBytes: 1024 * 1024 },
      )
      expect(huge).toEqual({
        kind: 'refused',
        code: 'QUERY_RESULT_TOO_LARGE',
        details: { cap: { kind: 'bytes', limit: 1024 * 1024 } },
      })
      // 200 rows of 100 kB under a 1 MiB budget: fetched in batches, cut by bytes, never all held.
      const wide = await read(
        'SELECT g, a.note || a.note || a.note || a.note || a.note AS v FROM public.accounts a, pg_catalog.generate_series(1, 200) AS g WHERE a.id = 2',
        { maxBytes: 1024 * 1024 },
      )
      expect(wide).toMatchObject({
        kind: 'query',
        truncated: true,
        truncation: { reason: 'bytes', cap: 1024 * 1024 },
      })
      // The first batch (25 rows, 2.5 MB of text) already passes the budget: no second fetch.
      if (wide.kind === 'query') expect(wide.rows.length).toBeLessThanOrEqual(25)
    })

    // VC-002: ~10 GB asked within a second; on a memory-limited server the kernel killed the
    // backend and the postmaster restarted every session of the cluster.
    it('refuses the aggregate of huge built values before it runs (VC-002)', async () => {
      expect(
        await read("SELECT array_agg(repeat('x', 100000000)) FROM generate_series(1, 100) AS g"),
      ).toEqual({
        kind: 'refused',
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        details: { construct: 'repeat(…, n): n must be a constant of at most 10000' },
        reason: 'size_argument',
      })
    })

    it('contains comment and dollar-quote tricks as the single read they are', async () => {
      const r = await read('SELECT 1 AS one /* ; DROP TABLE public.accounts */')
      expect(r).toMatchObject({ kind: 'query', rows: [[1]] })
      const quoted = await read('SELECT $$;DELETE FROM public.accounts$$ AS text')
      expect(quoted).toMatchObject({ kind: 'query', rows: [[';DELETE FROM public.accounts']] })
    })

    it('refuses EXPLAIN ANALYZE to an agent and through sql_query; a person gets measured rows', async () => {
      expect(
        await read('SELECT count(*) FROM public.accounts', { kind: 'explain', analyze: true }),
      ).toEqual({
        kind: 'refused',
        code: 'QUERY_NOT_READ_ONLY',
        reason: 'explain_analyze',
      })
      const viaQuery = await read('EXPLAIN SELECT 1')
      expect(viaQuery).toMatchObject({ kind: 'refused', code: 'QUERY_CONSTRUCT_UNSUPPORTED' })
      const human = await read('SELECT count(*) FROM public.accounts', {
        kind: 'explain',
        analyze: true,
        callerClass: 'human',
      })
      expect(human).toMatchObject({ kind: 'explain', summary: { actualRows: 1 } })
    })

    it('redacts the constants of an EXPLAIN plan', async () => {
      // Only unindexed columns: the plan is a sequential scan of public.accounts.
      const r = await read(
        `SELECT id FROM public.accounts WHERE email = '${CANARY}' AND note <> 'zzz'`,
        { kind: 'explain' },
      )
      expect(r.kind).toBe('explain')
      expect(JSON.stringify(r)).not.toContain('canary')
      expect(JSON.stringify(r)).toContain("'?'")
      if (r.kind === 'explain') {
        expect(r.summary.sequentialScans).toHaveLength(1)
        expect(r.summary.sequentialScans[0]).toMatch(/(^|\.)accounts$/)
      }
    })

    it('answers a runtime error by its SQLSTATE only, and a timeout as QUERY_TIMEOUT', async () => {
      expect(await read('SELECT 1 / 0 AS boom')).toEqual({
        kind: 'refused',
        code: 'QUERY_FAILED',
        details: { sqlstate: '22012' },
      })
      expect(await read("SELECT 'not a number'::integer AS n")).toEqual({
        kind: 'refused',
        code: 'QUERY_FAILED',
        details: { sqlstate: '22P02' },
      })
      const slow = await read('SELECT count(*) FROM generate_series(1, 200000000) a', {
        statementTimeoutMs: 200,
      })
      expect(slow).toEqual({ kind: 'refused', code: 'QUERY_TIMEOUT' })
    })

    it('keeps every limit local to its transaction (no setting leaks into the next read)', async () => {
      const session = await open(server, database, 'reader')
      try {
        const before = (await session.query(sql`SHOW statement_timeout`))[0]?.text(
          'statement_timeout',
        )
        await executeDataRead(session, request('SELECT 1', { statementTimeoutMs: 1234 }))
        const after = (await session.query(sql`SHOW statement_timeout`))[0]?.text(
          'statement_timeout',
        )
        expect(after).toBe(before)
        const name = (await session.query(sql`SHOW application_name`))[0]?.text('application_name')
        expect(name).toBe('exponetdb/test/reader')
      } finally {
        await session.close()
      }
    })

    it('cancels exactly its own backend, while another read goes on', async () => {
      const controller = new AbortController()
      const heavy = 'SELECT count(*) FROM generate_series(1, 300000000) a'
      const victim = read(heavy, { requestId: 'req_01M4S9000000000000000000AB' }, controller.signal)
      const bystander = read('SELECT count(*) FROM generate_series(1, 20000000) b', {
        requestId: 'req_01M4S9000000000000000000AC',
      })
      // Wait until the victim runs under its query's application name.
      const watcher = await superuserClient(server, database)
      try {
        for (let i = 0; i < 100; i++) {
          const seen = await watcher.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'exponetdb/query/req_01M4S9000000000000000000AB' AND state = 'active'",
          )
          if (seen.rows[0].n === 1) break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      } finally {
        await watcher.end()
      }
      controller.abort()
      expect(await victim).toEqual({ kind: 'refused', code: 'QUERY_CANCELED' })
      expect(await bystander).toMatchObject({ kind: 'query', rows: [[20000000]] })
    }, 60_000)

    /** Settles within `ms` or reports that it did not (a hung read never settles). */
    function within<T>(ms: number, promise: Promise<T>): Promise<T | 'no result'> {
      return Promise.race([
        promise,
        new Promise<'no result'>((resolve) => setTimeout(() => resolve('no result'), ms).unref()),
      ])
    }

    async function waitActive(applicationName: string): Promise<number> {
      const watcher = await superuserClient(server, database)
      try {
        for (let i = 0; i < 200; i++) {
          const seen = await watcher.query(
            "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND state = 'active'",
            [applicationName],
          )
          if (seen.rows[0] !== undefined) return seen.rows[0].pid as number
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        throw new Error(`no active backend for ${applicationName}`)
      } finally {
        await watcher.end()
      }
    }

    // VC-012: pg-cursor's close() on a dead connection waits for a ReadyForQuery that never comes.
    it('ends a read whose backend is terminated with TARGET_UNAVAILABLE within seconds, and the next read works (VC-012)', async () => {
      const id = 'req_01M4S9000000000000000000AD'
      const session = await open(server, database, 'reader')
      const pending = executeDataRead(
        session,
        request('SELECT count(*) FROM generate_series(1, 1000000000000) a', {
          requestId: id,
          statementTimeoutMs: 60_000,
        }),
      )
      const pid = await waitActive(`exponetdb/query/${id}`)
      const killer = await superuserClient(server, 'postgres')
      try {
        await killer.query('SELECT pg_terminate_backend($1)', [pid])
      } finally {
        await killer.end()
      }
      expect(await within(5000, pending)).toEqual({ kind: 'refused', code: 'TARGET_UNAVAILABLE' })
      expect(await within(5000, session.close())).toBeUndefined()
      expect(await read('SELECT 1 AS one')).toMatchObject({ kind: 'query', rows: [[1]] })
    }, 30_000)

    // The client side of a backend the kernel killed (an OOM kill): the socket ends without a message.
    it('ends a read whose connection dies without a message with TARGET_UNAVAILABLE within seconds (VC-012)', async () => {
      const t = testTargets()
      const proxy = await FaultProxy.start(t, server)
      try {
        const id = 'req_01M4S9000000000000000000AE'
        const session = await TargetSession.open({
          endpoint: {
            host: '127.0.0.1',
            port: proxy.port,
            tlsServerName: t.serverName,
            caPem: t.caPem,
          },
          database,
          role: 'reader',
          user: ROLE_NAMES.reader,
          password: loginPassword(ROLE_NAMES.reader),
          applicationName: 'exponetdb/test/reader',
        })
        const pending = executeDataRead(
          session,
          request('SELECT count(*) FROM generate_series(1, 1000000000000) a', {
            requestId: id,
            statementTimeoutMs: 60_000,
          }),
        )
        const pid = await waitActive(`exponetdb/query/${id}`)
        proxy.cut()
        expect(await within(5000, pending)).toEqual({ kind: 'refused', code: 'TARGET_UNAVAILABLE' })
        expect(await within(5000, session.close())).toBeUndefined()
        // The orphaned backend is the server's to end; the test does not leave it running.
        const c = await superuserClient(server, 'postgres')
        try {
          await c.query('SELECT pg_terminate_backend($1)', [pid])
        } finally {
          await c.end()
        }
      } finally {
        await proxy.stop()
      }
    }, 30_000)

    // A partition: the peer stops answering and no FIN ever comes; the read ends at its hard deadline.
    it('ends a read on a connection that stops answering at a hard deadline after its statement timeout (VC-012)', async () => {
      const t = testTargets()
      const proxy = await FaultProxy.start(t, server)
      try {
        const id = 'req_01M4S9000000000000000000AF'
        const session = await TargetSession.open({
          endpoint: {
            host: '127.0.0.1',
            port: proxy.port,
            tlsServerName: t.serverName,
            caPem: t.caPem,
          },
          database,
          role: 'reader',
          user: ROLE_NAMES.reader,
          password: loginPassword(ROLE_NAMES.reader),
          applicationName: 'exponetdb/test/reader',
        })
        const pending = executeDataRead(
          session,
          request('SELECT count(*) FROM generate_series(1, 1000000000000) a', {
            requestId: id,
            statementTimeoutMs: 500,
          }),
        )
        await waitActive(`exponetdb/query/${id}`)
        proxy.setMode({ kind: 'partition' })
        expect(await within(20_000, pending)).toEqual({
          kind: 'refused',
          code: 'TARGET_UNAVAILABLE',
          reason: 'read_deadline',
        })
        expect(session.usable).toBe(false)
      } finally {
        await proxy.stop()
      }
    }, 40_000)
  },
)
