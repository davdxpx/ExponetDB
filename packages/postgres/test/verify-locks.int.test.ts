import {
  catalogChecksum,
  dropDatabase,
  matrix,
  runAsSuperuser,
  superuserClient,
} from '@exponetdb/testkit'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  admitChecks,
  changedConsumerCode,
  isAdmittedCheck,
  LockUnavailable,
  redactDetail,
  resolveVerifyCatalog,
  sql,
  takeTargetLock,
  verifierProblems,
} from '../src/index.ts'
import {
  analyzeVerifyFile,
  loadParser,
  SUPPORTED_MAJORS,
  type VerifyCheckSpec,
} from '../src/parser/index.ts'
import { open, prepareDatabase, prepareServer } from './targets.ts'

/**
 * Target locks, the migrator's disconnect detection and the verify.sql
 * path on PostgreSQL 16, 17 and 18 (concurrency.md §2 to §4, verification.md
 * §4.2 to §4.4): the documented conflicts proven by real acquisition, the
 * catalog resolution of admitted checks, the result contract of each check
 * on a verifier session, and the verifier role's drift checks.
 */
const TARGET = 'tgt_01M4A000000000000000000030'

beforeAll(async () => {
  for (const major of SUPPORTED_MAJORS) await loadParser(major)
})

function checksOf(major: 16 | 17 | 18, text: string): VerifyCheckSpec[] {
  const file = analyzeVerifyFile(major, text)
  if (!file.ok) throw new Error(`not admitted: ${JSON.stringify(file)}`)
  return [...file.checks]
}

describe.each(matrix().map((s) => [s.major, s] as const))(
  'locks and verification on PostgreSQL %i',
  (_m, server) => {
    prepareServer(server)
    it('excludes schema from schema and maintenance from both, in either order, and frees on release', async () => {
      const db = await prepareDatabase(server, `vl_lock_${server.major}`)
      const other = await prepareDatabase(server, `vl_lock2_${server.major}`)
      // Advisory locks need no privilege: three roles keep within the connection limits.
      const a = await open(server, db, 'migrator')
      const b = await open(server, db, 'operator')
      const c = await open(server, other, 'observer')
      try {
        const releaseA = await takeTargetLock(a, TARGET, 'schema')
        const waited: string[][] = []
        await expect(
          takeTargetLock(b, TARGET, 'schema', {
            deadlineMs: 700,
            onWait: (h) => waited.push([...h]),
          }),
        ).rejects.toBeInstanceOf(LockUnavailable)
        expect(waited.flat()).toContain('exponetdb/test/migrator')
        // The observer reads every holder: pg_monitor.
        await expect(
          takeTargetLock(b, TARGET, 'maintenance', { deadlineMs: 300 }),
        ).rejects.toBeInstanceOf(LockUnavailable)
        // Another database (another target) is not blocked: locks are per database.
        const releaseC = await takeTargetLock(c, TARGET, 'schema', { deadlineMs: 300 })
        await releaseC()
        await releaseA()
        // Maintenance first: schema waits for it, and so does a second maintenance.
        const releaseB = await takeTargetLock(b, TARGET, 'maintenance', { deadlineMs: 300 })
        await expect(
          takeTargetLock(a, TARGET, 'schema', { deadlineMs: 300 }),
        ).rejects.toBeInstanceOf(LockUnavailable)
        await expect(
          takeTargetLock(a, TARGET, 'maintenance', { deadlineMs: 300 }),
        ).rejects.toBeInstanceOf(LockUnavailable)
        await releaseB()
        // Nothing is left held after a refused attempt.
        const held = await a.query(
          (await import('../src/index.ts')).sql`SELECT count(*)::int AS n FROM pg_catalog.pg_locks
            WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid()`,
        )
        expect(held[0]?.int('n')).toBe(0)
        const again = await takeTargetLock(a, TARGET, 'schema', { deadlineMs: 300 })
        await again()
      } finally {
        await a.close()
        await b.close()
        await c.close()
        await dropDatabase(server, db)
        await dropDatabase(server, other)
      }
    })

    it('ends a vanished migrator session and its lock on the server; reports the disconnect detection it has', async () => {
      const db = await prepareDatabase(server, `vl_drop_${server.major}`)
      const a = await open(server, db, 'migrator')
      const b = await open(server, db, 'operator')
      try {
        const detection = a.disconnectDetection
        expect(detection).toMatchObject({
          keepalivesIdleS: 30,
          keepalivesIntervalS: 10,
          keepalivesCount: 3,
        })
        // Linux servers support both; the values are what the server reports.
        expect([0, 60_000]).toContain(detection?.tcpUserTimeoutMs)
        expect([0, 10_000]).toContain(detection?.connectionCheckIntervalMs)
        await takeTargetLock(a, TARGET, 'schema')
        // The holder's backend ends (the server's view of a vanished client).
        await runAsSuperuser(server, db, [
          `SELECT pg_catalog.pg_terminate_backend(${a.facts.backendPid})`,
        ])
        const release = await takeTargetLock(b, TARGET, 'schema', { deadlineMs: 5000 })
        await release()
        const observer = await open(server, db, 'observer')
        expect(observer.disconnectDetection).toBeNull()
        await observer.close()
      } finally {
        await a.close()
        await b.close()
        await dropDatabase(server, db)
      }
    })

    it('resolves admitted checks on the target and runs them with the result contract', async () => {
      const db = await prepareDatabase(server, `vl_verify_${server.major}`, undefined, [
        'CREATE SCHEMA app',
        'CREATE TABLE app.leads (id int PRIMARY KEY, email text, tenant uuid)',
        `INSERT INTO app.leads VALUES (1, 'a@example.com', NULL), (2, NULL, NULL)`,
        'CREATE VIEW app.leads_view AS SELECT id FROM app.leads',
        `CREATE FUNCTION app.visible_leads(t uuid) RETURNS SETOF int LANGUAGE sql STABLE AS $$ SELECT id FROM app.leads WHERE tenant = t $$`,
        `CREATE FUNCTION app.twice(int) RETURNS int LANGUAGE sql AS $$ SELECT 2 $$`,
        `CREATE FUNCTION app.twice(text) RETURNS int LANGUAGE sql AS $$ SELECT 2 $$`,
        `CREATE FUNCTION app.definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`,
        'GRANT USAGE ON SCHEMA app TO exponetdb_verifier',
        'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO exponetdb_verifier',
      ])
      const observer = await open(server, db, 'observer')
      const verifier = await open(server, db, 'verifier')
      try {
        const text = `-- check: table exists
SELECT pg_catalog.to_regclass('app.leads') IS NOT NULL AS ok;
-- check: every lead has an email
SELECT email IS NOT NULL AS ok, 'lead ' || id || ' mail 1234567890123 x' AS detail FROM app.leads ORDER BY id;
-- check: nothing there
SELECT true AS ok FROM app.leads WHERE id < 0;
-- check: null is not ok
SELECT NULL::boolean AS ok;
-- check: too many
SELECT true AS ok FROM pg_catalog.generate_series(1, 1001);
-- check: not a boolean
SELECT 'yes'::text AS ok;
-- check: breaks
SELECT 1 / (id - id) = 1 AS ok FROM app.leads;
-- check: still runs after an error
-- calls: app.visible_leads(uuid)
SELECT count(*) = 0 AS ok FROM app.visible_leads('00000000-0000-0000-0000-000000000000');
-- check: a declared view
-- reads-view: app.leads_view
SELECT count(*) = 2 AS ok FROM app.leads_view;
`
        const checks = checksOf(server.major, text)
        const resolution = await observer.readOnly((tx) => resolveVerifyCatalog(tx, checks))
        expect(resolution).toMatchObject({ ok: true, checks: 9 })
        if (!resolution.ok) throw new Error('resolution')
        expect(resolution.consumer.map((c) => [c.check, c.kind, c.declared])).toEqual([
          [7, 'function', 'app.visible_leads(uuid)'],
          [8, 'view', 'app.leads_view'],
        ])
        const admitted = admitChecks(checks, resolution)
        expect(admitted.every(isAdmittedCheck)).toBe(true)
        expect(await verifier.readOnly((tx) => verifierProblems(tx))).toEqual([])
        const outcomes = await verifier.readOnly(async (tx) => {
          const out = []
          for (const check of admitted) out.push(await tx.runCheck(check))
          return out
        })
        expect(outcomes).toEqual([
          { status: 'passed' },
          { status: 'failed', reason: 'not_ok', detail: 'lead 2 mail <number> x' },
          { status: 'failed', reason: 'no_rows', detail: null },
          { status: 'failed', reason: 'null_ok', detail: null },
          { status: 'failed', reason: 'too_many_rows', detail: null },
          { status: 'error', reason: 'wrong_type', sqlstate: null },
          { status: 'error', reason: 'sql_error', sqlstate: '22012' },
          { status: 'passed' },
          { status: 'passed' },
        ])
        // The run changed nothing it could not: the transaction was read-only and rolled back.
        await expect(
          verifier.readOnly((tx) =>
            tx.runCheck({ kind: 'admitted_check', index: 0, name: 'x', text: 'SELECT true AS ok' }),
          ),
        ).rejects.toBeInstanceOf(TypeError)
        await expect(
          observer.readOnly((tx) => tx.runCheck(admitted[0] as never)),
        ).rejects.toBeInstanceOf(TypeError)
        await expect(verifier.runAdmittedCheck(admitted[0] as never)).rejects.toBeInstanceOf(
          TypeError,
        )

        // A changed consumer definition is noticed.
        await runAsSuperuser(server, db, [
          `CREATE OR REPLACE FUNCTION app.visible_leads(t uuid) RETURNS SETOF int LANGUAGE sql STABLE AS $$ SELECT id FROM app.leads WHERE tenant IS NOT DISTINCT FROM t $$`,
        ])
        const again = await observer.readOnly((tx) => resolveVerifyCatalog(tx, checks))
        if (!again.ok) throw new Error('resolution')
        expect(changedConsumerCode(resolution.consumer, again.consumer)).toEqual([
          'app.visible_leads(uuid)',
        ])
      } finally {
        await observer.close()
        await verifier.close()
        await dropDatabase(server, db)
      }
    })

    // verification.md §4.3: the verify path is read-only whatever the check does. A declared
    // consumer function is the one way an admitted check can try to write, so each attempt below
    // is one: the READ ONLY transaction (and the verifier role) end the check in an error, the
    // database is as it was, and the mode cannot be lifted from inside.
    it('holds a verification read-only: a write inside declared consumer code ends its check in an error and changes nothing', async () => {
      const writers = [
        ['w_insert', "INSERT INTO app.leads VALUES (99, 'x')"],
        ['w_update', "UPDATE app.leads SET email = 'x'"],
        ['w_delete', 'DELETE FROM app.leads'],
        ['w_truncate', 'TRUNCATE app.leads'],
        ['w_ddl', 'CREATE TABLE app.made (id int)'],
        ['w_temp', 'CREATE TEMP TABLE scratch (id int)'],
        ['w_large_object', 'PERFORM pg_catalog.lo_create(0)'],
        // The escape: lift the mode first, then write. The first query has run, so it is refused.
        [
          'w_lift',
          "PERFORM pg_catalog.set_config('transaction_read_only', 'off', true); INSERT INTO app.leads VALUES (98, 'y')",
        ],
      ] as const
      const db = await prepareDatabase(server, `vl_ro_${server.major}`, undefined, [
        'CREATE SCHEMA app',
        'CREATE TABLE app.leads (id int PRIMARY KEY, email text)',
        "INSERT INTO app.leads VALUES (1, 'a@example.com'), (2, 'b@example.com')",
        ...writers.map(
          ([name, body]) =>
            `CREATE FUNCTION app.${name}() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN ${body}; RETURN true; END $$`,
        ),
        'GRANT USAGE ON SCHEMA app TO exponetdb_verifier',
        'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO exponetdb_verifier',
      ])
      const observer = await open(server, db, 'observer')
      const verifier = await open(server, db, 'verifier')
      const count = async () => {
        const c = await superuserClient(server, db)
        try {
          return (await c.query('SELECT count(*)::int AS n FROM app.leads')).rows[0]?.n as number
        } finally {
          await c.end()
        }
      }
      try {
        const before = { rows: await count(), catalog: await catalogChecksum(server, db) }
        expect(before.rows).toBe(2)
        // The control: in a read-write transaction the same functions do write (then it is undone).
        const control = await superuserClient(server, db)
        try {
          await control.query('BEGIN')
          await control.query('SELECT app.w_insert(), app.w_ddl()')
          const seen = await control.query(
            "SELECT (SELECT count(*)::int FROM app.leads) AS n, pg_catalog.to_regclass('app.made') IS NOT NULL AS made",
          )
          expect(seen.rows[0]).toEqual({ n: 3, made: true })
          await control.query('ROLLBACK')
        } finally {
          await control.end()
        }
        expect({ rows: await count(), catalog: await catalogChecksum(server, db) }).toEqual(before)
        const text = writers
          .map(
            ([name]) => `-- check: ${name}\n-- calls: app.${name}()\nSELECT app.${name}() AS ok;`,
          )
          .join('\n')
        const checks = checksOf(server.major, text)
        const resolution = await observer.readOnly((tx) => resolveVerifyCatalog(tx, checks))
        if (!resolution.ok) throw new Error(`resolution: ${JSON.stringify(resolution)}`)
        const admitted = admitChecks(checks, resolution)
        const outcomes = await verifier.readOnly(async (tx) => {
          const out = []
          for (const check of admitted) out.push(await tx.runCheck(check))
          return out
        })
        // 25006 read_only_sql_transaction; 25001 for lifting the mode after a query ran.
        expect(outcomes.map((o, i) => [writers[i]?.[0], o])).toEqual(
          writers.map(([name]) => [
            name,
            {
              status: 'error',
              reason: 'sql_error',
              sqlstate: name === 'w_lift' ? '25001' : '25006',
            },
          ]),
        )
        expect({ rows: await count(), catalog: await catalogChecksum(server, db) }).toEqual(before)
      } finally {
        await observer.close()
        await verifier.close()
        await dropDatabase(server, db)
      }
    })

    it('refuses SET TRANSACTION READ WRITE on the verify path, at admission and on the session', async () => {
      // Admission: a statement form, so the file is refused before anything runs.
      expect(analyzeVerifyFile(server.major, 'SET TRANSACTION READ WRITE;')).toMatchObject({
        ok: false,
        refusal: { code: 'MIGRATION_STATEMENT_FORBIDDEN', reason: 'statement_class' },
      })
      // The session: the engine's first query has run, so the mode cannot be lifted, and
      // the transaction stays read-only.
      const db = await prepareDatabase(server, `vl_rw_${server.major}`)
      const verifier = await open(server, db, 'verifier')
      const raw = (statement: string) =>
        sql(Object.freeze(Object.assign([statement], { raw: [statement] })) as never)
      try {
        await verifier.readOnly(async (tx) => {
          await expect(tx.query(raw('SET TRANSACTION READ WRITE'))).rejects.toMatchObject({
            sqlstate: '25001',
          })
        })
        await verifier.readOnly(async (tx) => {
          await expect(tx.query(raw('SET TRANSACTION READ WRITE'))).rejects.toBeDefined()
        })
        const mode = await verifier.readOnly((tx) =>
          tx.query(sql`SELECT pg_catalog.current_setting('transaction_read_only') AS mode`),
        )
        expect(mode[0]?.text('mode')).toBe('on')
      } finally {
        await verifier.close()
        await dropDatabase(server, db)
      }
    })

    it('refuses what the names alone would admit: views, overloads, definers, shadowing built-ins', async () => {
      const db = await prepareDatabase(server, `vl_refuse_${server.major}`, undefined, [
        'CREATE SCHEMA app',
        'CREATE TABLE app.t (id int)',
        'CREATE VIEW app.v AS SELECT id FROM app.t',
        `CREATE FUNCTION app.twice(int) RETURNS int LANGUAGE sql AS $$ SELECT 2 $$`,
        `CREATE FUNCTION app.twice(text) RETURNS int LANGUAGE sql AS $$ SELECT 2 $$`,
        `CREATE FUNCTION app.definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`,
      ])
      const observer = await open(server, db, 'observer')
      try {
        const resolve = (text: string) =>
          observer.readOnly((tx) => resolveVerifyCatalog(tx, checksOf(server.major, text)))
        expect(await resolve('SELECT count(*) > 0 AS ok FROM app.v;')).toMatchObject({
          ok: false,
          reason: 'relation_kind',
          construct: 'app.v',
        })
        expect(await resolve('SELECT count(*) > 0 AS ok FROM app.missing;')).toMatchObject({
          ok: false,
          reason: 'relation_kind',
        })
        expect(
          await resolve('-- calls: app.twice(int)\nSELECT app.twice(1) = 2 AS ok;'),
        ).toMatchObject({ ok: false, reason: 'consumer_overloaded' })
        expect(
          await resolve('-- calls: app.definer()\nSELECT app.definer() = 1 AS ok;'),
        ).toMatchObject({
          ok: false,
          reason: 'consumer_security_definer',
        })
        expect(
          await resolve('-- calls: app.nothing()\nSELECT app.nothing() = 1 AS ok;'),
        ).toMatchObject({
          ok: false,
          reason: 'consumer_missing',
        })
        // A function in pg_catalog that initdb did not create shadows a built-in name.
        await runAsSuperuser(server, db, [
          `CREATE FUNCTION pg_catalog.lower(int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`,
        ])
        expect(await resolve(`SELECT lower('A') = 'a' AS ok;`)).toMatchObject({
          ok: false,
          reason: 'function',
          construct: 'pg_catalog.lower',
        })
        await runAsSuperuser(server, db, [
          'DROP FUNCTION pg_catalog.lower(int)',
          `CREATE CAST (uuid AS bigint) WITH INOUT`,
        ])
        expect(await resolve('SELECT true AS ok;')).toMatchObject({ ok: false, reason: 'cast' })
      } finally {
        await observer.close()
        await dropDatabase(server, db)
      }
    })

    it('ends a check whose result is larger than the receive bound as an error, never as passed', async () => {
      const db = await prepareDatabase(server, `vl_bound_${server.major}`, undefined, [])
      const observer = await open(server, db, 'observer')
      const verifier = await open(server, db, 'verifier')
      try {
        // One detail of 9.6 MB: past the 4 MiB bound before the driver holds it whole. Built from
        // rows, not with repeat(): a size argument above 10,000 is refused at admission (OD-68 (b)).
        const checks = checksOf(
          server.major,
          `-- check: huge detail\nSELECT false AS ok, pg_catalog.string_agg(pg_catalog.md5(g::text), '') AS detail FROM pg_catalog.generate_series(1, 300000) AS g;\n`,
        )
        const resolution = await observer.readOnly((tx) => resolveVerifyCatalog(tx, checks))
        if (!resolution.ok) throw new Error('resolution')
        const admitted = admitChecks(checks, resolution)
        await expect(
          verifier.readOnly(async (tx) => {
            for (const check of admitted) await tx.runCheck(check)
          }),
        ).rejects.toMatchObject({ code: 'TARGET_SQL_ERROR', reason: 'receive_limit' })
        expect(verifier.usable).toBe(false)
      } finally {
        await observer.close()
        await verifier.close()
        await dropDatabase(server, db)
      }
    })

    it('finds verifier drift', async () => {
      const db = await prepareDatabase(server, `vl_drift_${server.major}`, undefined, [
        'CREATE TABLE public.w (id int)',
        'GRANT INSERT ON public.w TO exponetdb_verifier',
      ])
      const verifier = await open(server, db, 'verifier')
      try {
        expect(await verifier.readOnly((tx) => verifierProblems(tx))).toEqual(['write_privilege'])
      } finally {
        await verifier.close()
        await dropDatabase(server, db)
      }
    })
  },
)

describe('redaction of a failing detail', () => {
  it('masks e-mail addresses, long numbers and tokens, and removes control characters', () => {
    expect(
      redactDetail('user a.b@example.org\nid 123456789 key 3f9c2b1a4d5e6f708192a3b4c5d6e7f8 ok'),
    ).toBe('user <email> id <number> key <redacted> ok')
    expect(redactDetail('x'.repeat(500))).toHaveLength(200)
  })
})
