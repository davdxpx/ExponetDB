import { cpuTime } from '@exponetdb/testkit'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  analyzeMigrationSql,
  type Expectation,
  loadParser,
  lockedRelation,
  lockName,
  MAX_MIGRATION_PARSE_BYTES,
  MAX_PARSE_BYTES,
  mostSevere,
  parseWith,
  proceduralReasons,
  type StatementFacts,
  survivingExpectations,
  worstSeverity,
} from '../src/parser/index.ts'
import { expectationKeys, touchedKeys } from '../src/parser/migration.ts'
import { SUPPORTED_MAJORS } from '../src/versions.ts'

/**
 * G6 (order §11, §16 to §18, §25): migration statements are split by the
 * parser of the target's major, classified (forbidden, autocommit, locks,
 * compatibility, objects) and turned into structural expectations, on
 * every supported grammar. Unclassified statements are `unknown`, never
 * safe (C-30).
 */
beforeAll(async () => {
  for (const major of SUPPORTED_MAJORS) await loadParser(major)
})

function analyze(
  sql: string,
  major: (typeof SUPPORTED_MAJORS)[number] = 17,
  trusted: string[] = [],
) {
  const r = analyzeMigrationSql(major, sql, { trustedExtensions: trusted })
  if (!r.ok) throw new Error(`parse failed: ${JSON.stringify(r)}`)
  return r.statements
}

function one(sql: string, trusted: string[] = []): StatementFacts {
  const s = analyze(sql, 17, trusted)
  expect(s).toHaveLength(1)
  return s[0] as StatementFacts
}

describe('splitting by the parser, never by `;` or comment markers', () => {
  it('keeps semicolons inside literals, dollar quotes and comments in one statement', () => {
    for (const major of SUPPORTED_MAJORS) {
      const sql = [
        "INSERT INTO public.t (a) VALUES ('x; DROP TABLE y');",
        '-- a comment; with a semicolon',
        'CREATE FUNCTION public.f() RETURNS int LANGUAGE plpgsql AS $body$ BEGIN RETURN 1; END $body$;',
        '/* nested /* comment; */ still */ SELECT 1;',
        '--> statement-breakpoint',
        'CREATE TABLE public.u (id int);',
      ].join('\n')
      const s = analyze(sql, major)
      expect(s.map((x) => x.type)).toEqual([
        'InsertStmt',
        'CreateFunctionStmt',
        'SelectStmt',
        'CreateStmt',
      ])
      expect(s[3]?.line).toBe(6)
    }
  })

  it('reports byte offsets in UTF-8 and lines and columns in code points', () => {
    const sql = "SELECT 'äöü😀';\nCREATE TABLE public.t (id int);"
    const s = analyze(sql)
    expect(s[1]?.line).toBe(2)
    expect(s[1]?.column).toBe(1)
    expect(s[1]?.byteOffset).toBe(new TextEncoder().encode("SELECT 'äöü😀';\n").length)
  })

  it('refuses NUL, empty input and reports a syntax error with its position', () => {
    expect(analyzeMigrationSql(17, 'SELECT 1;\u0000')).toMatchObject({
      ok: false,
      failure: { kind: 'nul' },
    })
    expect(analyzeMigrationSql(17, '-- only a comment')).toMatchObject({
      ok: false,
      failure: { kind: 'empty' },
    })
    const bad = analyzeMigrationSql(
      17,
      'CREATE TABLE public.ok (id int);\nCREATE TABEL x (id int);',
    )
    expect(bad).toMatchObject({ ok: false, failure: { kind: 'syntax' }, line: 2 })
  })

  it('maps the parser error position (0-based, in characters) to a string index, also after non-ASCII text', () => {
    const text = "SELECT 'äöü😀' FROM ;"
    const bad = analyzeMigrationSql(17, text)
    expect(bad.ok).toBe(false)
    if (bad.ok || bad.failure.kind !== 'syntax') throw new Error('expected a syntax error')
    // The error is at the semicolon.
    expect(bad.failure.position).toBe(text.indexOf(';'))
    expect(bad).toMatchObject({ line: 1, column: [...text].indexOf(';') + 1 })
  })

  it('parses a valid 3 MiB migration while the data-read budget stays 1 MiB', () => {
    const line = `INSERT INTO public.t (a) VALUES ('${'x'.repeat(1000)}');\n`
    const sql = line.repeat(Math.floor((3 * 1024 * 1024) / line.length))
    expect(new TextEncoder().encode(sql).length).toBeGreaterThan(MAX_PARSE_BYTES)
    expect(parseWith(17, sql)).toMatchObject({ ok: false, failure: { kind: 'too_large' } })
    const r = analyzeMigrationSql(17, sql)
    expect(r.ok).toBe(true)
    expect(analyzeMigrationSql(17, `${sql}${'-'.repeat(MAX_MIGRATION_PARSE_BYTES)}`)).toMatchObject(
      {
        ok: false,
        failure: { kind: 'too_large' },
      },
    )
  })
})

describe('forbidden statements (migration-bundles.md §4)', () => {
  const forbidden: [string, string][] = [
    ['BEGIN', 'transaction_control'],
    ['COMMIT', 'transaction_control'],
    ['SAVEPOINT a', 'transaction_control'],
    ['PREPARE TRANSACTION $$x$$', 'transaction_control'],
    ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'transaction_control'],
    ['SET work_mem = 1', 'session_setting'],
    ['RESET ALL', 'session_setting'],
    ['SET ROLE postgres', 'role_switch'],
    ['SET LOCAL ROLE postgres', 'role_switch'],
    ['RESET ROLE', 'role_switch'],
    ['SET SESSION AUTHORIZATION postgres', 'role_switch'],
    ['SET LOCAL search_path = public', 'engine_setting'],
    ['SET LOCAL statement_timeout = 0', 'engine_setting'],
    ['SET LOCAL lock_timeout = 0', 'engine_setting'],
    ['RESET lock_timeout', 'engine_setting'],
    ['SET LOCAL standard_conforming_strings = off', 'engine_setting'],
    ["SELECT set_config('role', 'postgres', true)", 'engine_setting'],
    ["SELECT pg_catalog.set_config('search_path', 'evil', true)", 'engine_setting'],
    ["SELECT set_config('app.tenant', 'x', false)", 'engine_setting'],
    ['DISCARD ALL', 'discard'],
    ['CREATE ROLE r', 'role_management'],
    ['ALTER ROLE r SUPERUSER', 'role_management'],
    ['DROP ROLE r', 'role_management'],
    ['GRANT r TO s', 'role_management'],
    ["ALTER SYSTEM SET work_mem = '1MB'", 'alter_system'],
    ['CREATE DATABASE d', 'database'],
    ['DROP DATABASE d', 'database'],
    // The database object itself, which an execution role that owns it could change.
    ['GRANT CONNECT ON DATABASE d TO r', 'database'],
    ['REVOKE CONNECT ON DATABASE d FROM exponetdb_migrator', 'database'],
    ['COMMENT ON DATABASE d IS $$x$$', 'database'],
    ["SECURITY LABEL ON DATABASE d IS 'x'", 'database'],
    ['ALTER DATABASE d OWNER TO r', 'database'],
    ['ALTER DATABASE d RENAME TO e', 'database'],
    ["ALTER DATABASE d SET work_mem = '1MB'", 'database'],
    ["CREATE TABLESPACE t LOCATION '/tmp'", 'tablespace'],
    ["LOAD 'x'", 'load'],
    ["COPY public.t FROM PROGRAM 'id'", 'copy_server_file'],
    ["COPY public.t TO '/tmp/x'", 'copy_server_file'],
    ['CREATE EXTENSION dblink', 'extension_not_trusted'],
    ['INSERT INTO exponetdb.schema_migrations (migration_id) VALUES ($$x$$)', 'ledger_schema'],
    ['DROP SCHEMA exponetdb CASCADE', 'ledger_schema'],
    ['ALTER SCHEMA exponetdb RENAME TO x', 'ledger_schema'],
    ['GRANT USAGE ON SCHEMA exponetdb TO app', 'ledger_schema'],
    ['CREATE TABLE exponetdb.shadow (id int)', 'ledger_schema'],
    ['UPDATE exponetdb.target_identity SET generation = 9', 'ledger_schema'],
    ['ALTER TABLE public.t SET SCHEMA exponetdb', 'ledger_schema'],
    ['DECLARE c CURSOR FOR SELECT 1', 'cursor_or_prepared'],
    ['PREPARE p AS SELECT 1', 'cursor_or_prepared'],
    // A change in pieces too, for everyone who does not ask for that form (ADR-0049).
    [
      'PREPARE exponetdb_pieces (bigint, bigint) AS DELETE FROM t WHERE id > $1 AND id <= $2 AND a',
      'cursor_or_prepared',
    ],
    ['CHECKPOINT', 'privileged'],
    ['CREATE EVENT TRIGGER e ON ddl_command_start EXECUTE FUNCTION public.f()', 'privileged'],
  ]
  for (const [sql, reason] of forbidden) {
    it(`${sql} → ${reason}`, () => {
      for (const major of SUPPORTED_MAJORS) {
        const s = analyze(sql, major)
        expect(s[0]?.forbidden?.reason, `${major}`).toBe(reason)
        expect(s[0]?.compatibility).toContain('unknown')
      }
    })
  }

  it('does not take a column or value named exponetdb for the ledger schema', () => {
    expect(one('ALTER TABLE public.t ADD COLUMN exponetdb int').forbidden).toBeNull()
    expect(one("INSERT INTO public.t (a) VALUES ('exponetdb')").forbidden).toBeNull()
  })

  it('allows a local setting the executor does not pin, and a trusted extension', () => {
    expect(one('SET LOCAL maintenance_work_mem = $$256MB$$').forbidden).toBeNull()
    expect(one('CREATE EXTENSION IF NOT EXISTS pg_trgm', ['pg_trgm']).forbidden).toBeNull()
    expect(one("SELECT set_config('app.tenant', 'x', true)").forbidden).toBeNull()
  })
})

describe('autocommit-only statements (migration-bundles.md §5)', () => {
  it('classifies CONCURRENTLY, VACUUM and REINDEX CONCURRENTLY', () => {
    expect(one('CREATE INDEX CONCURRENTLY i ON public.t (a)').autocommitOnly).toBe(true)
    expect(one('DROP INDEX CONCURRENTLY public.i').autocommitOnly).toBe(true)
    expect(one('REINDEX INDEX CONCURRENTLY public.i').autocommitOnly).toBe(true)
    expect(one('VACUUM public.t').autocommitOnly).toBe(true)
    expect(one('CREATE INDEX i ON public.t (a)').autocommitOnly).toBe(false)
    expect(one('ANALYZE public.t').autocommitOnly).toBe(false)
  })
})

describe('locks, rewrites and compatibility (analysis.md §2, §3)', () => {
  it('follows the rule table', () => {
    const cases: [string, string, string, string][] = [
      ['CREATE INDEX i ON public.t (a)', 'SHARE', 'high', 'additive'],
      ['CREATE INDEX CONCURRENTLY i ON public.t (a)', 'SHARE UPDATE EXCLUSIVE', 'low', 'additive'],
      ['CREATE UNIQUE INDEX i ON public.t (a)', 'SHARE', 'high', 'potentially_breaking'],
      ['ALTER TABLE public.t ADD COLUMN c int', 'ACCESS EXCLUSIVE', 'high', 'additive'],
      // now() is STABLE: evaluated once, no rewrite (VC-028); clock_timestamp() is volatile.
      [
        'ALTER TABLE public.t ADD COLUMN c timestamptz DEFAULT now()',
        'ACCESS EXCLUSIVE',
        'high',
        'additive',
      ],
      [
        'ALTER TABLE public.t ADD COLUMN c timestamptz DEFAULT clock_timestamp()',
        'ACCESS EXCLUSIVE',
        'critical',
        'data_rewrite',
      ],
      [
        'ALTER TABLE public.t ALTER COLUMN c TYPE bigint',
        'ACCESS EXCLUSIVE',
        'critical',
        'data_rewrite',
      ],
      [
        'ALTER TABLE public.t ALTER COLUMN c SET NOT NULL',
        'ACCESS EXCLUSIVE',
        'critical',
        'potentially_breaking',
      ],
      [
        'ALTER TABLE public.t ADD CONSTRAINT k CHECK (c > 0) NOT VALID',
        'ACCESS EXCLUSIVE',
        'high',
        'potentially_breaking',
      ],
      [
        'ALTER TABLE public.t ADD CONSTRAINT k CHECK (c > 0)',
        'ACCESS EXCLUSIVE',
        'critical',
        'potentially_breaking',
      ],
      [
        'ALTER TABLE public.t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES public.u (id) NOT VALID',
        'SHARE ROW EXCLUSIVE',
        'medium',
        'potentially_breaking',
      ],
      [
        'ALTER TABLE public.t VALIDATE CONSTRAINT k',
        'SHARE UPDATE EXCLUSIVE',
        'low',
        'potentially_breaking',
      ],
      [
        'ALTER TABLE public.t ENABLE ROW LEVEL SECURITY',
        'ACCESS EXCLUSIVE',
        'high',
        'potentially_breaking',
      ],
      [
        'CREATE POLICY p ON public.t FOR SELECT USING (true)',
        'ACCESS EXCLUSIVE',
        'high',
        'additive',
      ],
      ['ALTER TABLE public.t DROP COLUMN c', 'ACCESS EXCLUSIVE', 'high', 'destructive'],
      ['DROP TABLE public.t', 'ACCESS EXCLUSIVE', 'high', 'destructive'],
      ['VACUUM FULL public.t', 'ACCESS EXCLUSIVE', 'critical', 'data_rewrite'],
      ['REFRESH MATERIALIZED VIEW CONCURRENTLY public.m', 'EXCLUSIVE', 'medium', 'data_rewrite'],
      ['TRUNCATE public.t', 'ACCESS EXCLUSIVE', 'high', 'destructive'],
    ]
    for (const [sql, mode, severity, compatibility] of cases) {
      const s = one(sql)
      expect([sql, s.locks[0]?.mode, s.locks[0]?.severity, mostSevere(s.compatibility)]).toEqual([
        sql,
        mode,
        severity,
        compatibility,
      ])
    }
  })

  it('takes the strongest lock of several commands, wherever it stands', () => {
    const lock = (sql: string) => one(sql).locks[0]
    const weak = 'VALIDATE CONSTRAINT k'
    for (const strong of ['ALTER COLUMN c SET NOT NULL', 'ADD CONSTRAINT q CHECK (c > 0)']) {
      for (const cmds of [`${strong}, ${weak}`, `${weak}, ${strong}`]) {
        expect(lock(`ALTER TABLE public.t ${cmds}`), cmds).toMatchObject({
          mode: 'ACCESS EXCLUSIVE',
          severity: 'critical',
          duration: 'scan',
        })
      }
    }
    expect(lock(`ALTER TABLE public.t ${weak}, ${weak}2`)).toMatchObject({ severity: 'low' })
  })

  it('names the tables a statement locks beside its own', () => {
    const on = (sql: string) => one(sql).locks.map((l) => [l.on, l.mode, l.severity])
    const writes = ['public.u', 'SHARE ROW EXCLUSIVE', 'medium']
    expect(on('CREATE TABLE public.t (a int REFERENCES public.u (id))')).toEqual([writes])
    expect(on('CREATE TABLE public.t (a int REFERENCES public.t (id))')).toEqual([])
    expect(on('CREATE TEMP TABLE t (a int)')).toEqual([])
    expect(on('ALTER TABLE public.t ADD COLUMN a int REFERENCES public.u (id)')).toEqual([
      ['public.t', 'ACCESS EXCLUSIVE', 'high'],
      writes,
    ])
    // With a default there are rows to check.
    expect(on('ALTER TABLE public.t ADD COLUMN a int DEFAULT 1 REFERENCES public.u (id)')).toEqual([
      ['public.t', 'ACCESS EXCLUSIVE', 'critical'],
      ['public.u', 'SHARE ROW EXCLUSIVE', 'high'],
    ])
    expect(on('CREATE TABLE public.t PARTITION OF public.p FOR VALUES IN (1)')).toEqual([
      ['public.p', 'ACCESS EXCLUSIVE', 'high'],
    ])
    expect(on('DROP FUNCTION public.f() CASCADE')).toEqual([
      ['tables and views that depend on public.f', 'ACCESS EXCLUSIVE', 'high'],
    ])
    expect(on('DROP FUNCTION public.f()')).toEqual([])
    expect(on('DROP TABLE public.t CASCADE').map((l) => l[0])).toEqual([
      'public.t',
      'tables and views that depend on public.t',
    ])
    expect(on('VACUUM FULL')).toEqual([
      ['every table of the database', 'ACCESS EXCLUSIVE', 'critical'],
    ])
    expect(on('CREATE OR REPLACE TEMP VIEW v AS SELECT 1')).toEqual([])
    // No rule for the statement, none for its locks.
    expect(on('DROP OWNED BY app')).toEqual([
      ['tables the analysis cannot tell', 'ACCESS EXCLUSIVE', 'unknown'],
    ])
  })

  it('names a relation so that its schema and its name can be told apart', () => {
    const names: [string | null, string, string][] = [
      ['public', 't', 'public.t'],
      [null, 't', 't'],
      ['a.b', 'c d', '"a.b"."c d"'],
      [null, 'x.y', '"x.y"'],
      ['s', 'q"q', 's."q""q"'],
      ['s', '"', 's.""""'],
    ]
    for (const [schema, name, written] of names) {
      expect(lockName({ schema, name })).toBe(written)
      expect(lockedRelation(written)).toEqual({ schema, name })
    }
    expect(one('DROP TABLE "a.b"').locks[0]?.on).toBe('"a.b"')
    for (const words of ['table of public.i', 'every table of the database', '']) {
      expect(lockedRelation(words)).toBeNull()
    }
  })

  it('classes a statement by everything it deletes or overwrites', () => {
    const cases: [string, string][] = [
      ['INSERT INTO public.t SELECT 1', 'additive'],
      ['INSERT INTO public.t (id) VALUES (gen_random_uuid()), (lower($$A$$)::uuid)', 'additive'],
      ['INSERT INTO public.t VALUES (1) ON CONFLICT DO NOTHING', 'additive'],
      ['INSERT INTO public.t VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2', 'data_rewrite'],
      [
        'WITH u AS (UPDATE public.o SET a = 1 RETURNING a) INSERT INTO public.t SELECT a FROM u',
        'data_rewrite',
      ],
      [
        'WITH x AS (DELETE FROM public.o RETURNING a) INSERT INTO public.t SELECT a FROM x',
        'destructive',
      ],
      [
        'WITH x AS (DELETE FROM public.o RETURNING a) UPDATE public.t SET a = x.a FROM x',
        'destructive',
      ],
      [
        'MERGE INTO public.t USING public.o ON t.id = o.id WHEN MATCHED THEN UPDATE SET a = 1',
        'data_rewrite',
      ],
      ['MERGE INTO public.t USING public.o ON t.id = o.id WHEN MATCHED THEN DELETE', 'destructive'],
      ['EXPLAIN DELETE FROM public.t', 'additive'],
      ['EXPLAIN (ANALYZE false) DELETE FROM public.t', 'additive'],
      ['EXPLAIN (ANALYZE 1) DELETE FROM public.t', 'destructive'],
      ['DELETE FROM public.t WHERE public.f(a)', 'destructive'],
      ['CREATE TABLE public.n AS SELECT public.f(a) FROM public.t WITH NO DATA', 'additive'],
      ['CREATE INDEX i ON public.t (date(a))', 'additive'],
      ['EXPLAIN ANALYZE DELETE FROM public.t', 'destructive'],
      ['EXPLAIN (ANALYZE, BUFFERS) UPDATE public.t SET a = 1', 'data_rewrite'],
      ['EXPLAIN ANALYZE INSERT INTO public.t VALUES (1)', 'additive'],
      ['EXPLAIN ANALYZE SELECT 1', 'unknown'],
      ['EXPLAIN SELECT public.f()', 'unknown'],
      ['CREATE TABLE public.n AS SELECT a FROM public.t', 'additive'],
      ['CREATE TABLE public.n AS SELECT public.f(a) FROM public.t', 'unknown'],
      ['CREATE MATERIALIZED VIEW public.n AS SELECT f(a) FROM public.t', 'unknown'],
      ['INSERT INTO public.t SELECT public.f()', 'unknown'],
      ['INSERT INTO public.t SELECT 1 OPERATOR(public.+) 2', 'unknown'],
      ['UPDATE public.t SET a = public.f(a)', 'unknown'],
      ['ALTER TABLE public.t ADD COLUMN c int DEFAULT public.f()', 'unknown'],
      ['ALTER TABLE public.t ALTER COLUMN c TYPE int USING public.f(c)', 'unknown'],
      ['ALTER TABLE public.t ADD CONSTRAINT k CHECK (public.f(a))', 'unknown'],
      ['ALTER TABLE public.t ALTER COLUMN c SET DEFAULT public.f()', 'additive'],
      ['CREATE INDEX i ON public.t (lower(a))', 'additive'],
      ["CREATE INDEX i ON public.t USING gin (to_tsvector('simple', a))", 'additive'],
      ['CREATE INDEX i ON public.t (public.f(a))', 'unknown'],
      ['CREATE INDEX i ON public.t (a) WHERE public.f(a)', 'unknown'],
      ['CREATE TABLE public.n (a int DEFAULT public.f())', 'additive'],
      ['CREATE TABLE public.n PARTITION OF public.t FOR VALUES IN (public.f())', 'unknown'],
      ['CREATE TEMP TABLE n PARTITION OF pg_temp.t FOR VALUES IN (public.f())', 'unknown'],
      ['VACUUM (FULL false) public.t', 'additive'],
      ['EXPLAIN (ANALYZE off) DELETE FROM public.t', 'additive'],
      [
        'CREATE SCHEMA s CREATE TABLE p PARTITION OF public.t FOR VALUES IN (public.f())',
        'unknown',
      ],
      ['INSERT INTO public.t SELECT 1 WHERE 1 OPERATOR(public.=) ANY (SELECT 1)', 'unknown'],
      [
        'INSERT INTO public.t SELECT a FROM public.o ORDER BY a USING OPERATOR(public.<)',
        'unknown',
      ],
      ['ALTER TYPE public.c ADD ATTRIBUTE b int CASCADE', 'additive'],
      ['CREATE RULE r AS ON INSERT TO public.t DO ALSO NOTIFY n', 'potentially_breaking'],
      ['CREATE RULE r AS ON INSERT TO public.t DO ALSO DELETE FROM public.o', 'destructive'],
      ['ALTER TABLE public.t DROP CONSTRAINT k', 'potentially_breaking'],
      ['ALTER TABLE public.t DROP CONSTRAINT k CASCADE', 'destructive'],
      ['DROP INDEX public.i', 'potentially_breaking'],
      ['DROP INDEX public.i CASCADE', 'destructive'],
    ]
    for (const [sql, compatibility] of cases) {
      expect([sql, mostSevere(one(sql).compatibility)]).toEqual([sql, compatibility])
    }
    // A SELECT is unclassified, unless it is known to delete.
    expect(mostSevere(one('SELECT 1').compatibility)).toBe('unknown')
    const select = one('WITH x AS (DELETE FROM public.o RETURNING a) SELECT a FROM x')
    expect(mostSevere(select.compatibility)).toBe('destructive')
    expect(select.details.alsoChanges).toBe('delete')
    // The members lock their tables too.
    expect(select.locks.map((l) => [l.on, l.mode])).toEqual([['public.o', 'ROW EXCLUSIVE']])
    // A built-in function counts from the major on that has it.
    const uuid = 'INSERT INTO public.t SELECT uuid_extract_version(a) FROM public.o'
    expect(mostSevere(analyze(uuid, 16)[0]?.compatibility ?? [])).toBe('unknown')
    expect(mostSevere(analyze(uuid, 17)[0]?.compatibility ?? [])).toBe('additive')
    // What EXPLAIN ANALYZE runs is procedural when the statement alone is.
    expect(proceduralReasons([one('EXPLAIN ANALYZE SELECT public.f()')])).toEqual(['function_call'])
    expect(
      proceduralReasons([one('EXPLAIN ANALYZE CREATE TABLE public.n AS SELECT public.f()')]),
    ).toEqual(['function_call'])
    expect(proceduralReasons([one('EXPLAIN SELECT 1')])).toEqual([])
    // Storing the action of a rule locks the table of the rule, not those of the action.
    expect(
      one('CREATE RULE r AS ON INSERT TO public.t DO ALSO DELETE FROM public.o').locks,
    ).toEqual([{ mode: 'ACCESS EXCLUSIVE', on: 'public.t', duration: 'brief', severity: 'high' }])
  })

  it('classes a statement that adds rows by the code the same file stores before it', () => {
    const last = (sql: string) => mostSevere(analyze(sql).at(-1)?.compatibility ?? [])
    const insert = 'INSERT INTO public.t VALUES (1);'
    const trigger = (events: string) =>
      `CREATE TRIGGER g AFTER ${events} ON public.t FOR EACH ROW EXECUTE FUNCTION public.f();`
    const domain = 'CREATE DOMAIN public.d AS int CHECK (public.f(VALUE));'
    const g = "CREATE FUNCTION public.g(public.t) RETURNS int LANGUAGE sql AS 'SELECT 1';"
    for (const [before, statement, compatibility] of [
      [domain, 'CREATE INDEX i ON public.t ((a::public.d));', 'unknown'],
      [domain, 'ALTER TABLE public.t ADD CHECK ((a::public.d) IS NOT NULL);', 'unknown'],
      [
        domain,
        'CREATE TABLE public.p PARTITION OF public.t FOR VALUES IN (5::public.d);',
        'unknown',
      ],
      [domain, 'CREATE TABLE public.n (a int);', 'additive'],
      [domain, 'ALTER TABLE public.t ALTER COLUMN a SET DEFAULT 1;', 'additive'],
      [
        domain,
        'CREATE SCHEMA s CREATE TABLE p PARTITION OF public.t FOR VALUES IN (5::public.d);',
        'unknown',
      ],
      [
        'CREATE TABLE public.n (a int) PARTITION BY RANGE (public.f(a));',
        'ALTER TABLE public.n ATTACH PARTITION public.o FOR VALUES FROM (1) TO (2);',
        'unknown',
      ],
      ['ALTER TABLE public.t ALTER COLUMN a SET DEFAULT public.f();', insert, 'unknown'],
      ['ALTER POLICY p ON public.t WITH CHECK (public.f(a));', insert, 'unknown'],
      ['CREATE RULE r AS ON INSERT TO public.t DO ALSO NOTIFY n;', insert, 'unknown'],
      ['CREATE RULE r AS ON UPDATE TO public.t DO ALSO NOTIFY n;', insert, 'additive'],
      [
        trigger('INSERT'),
        'CREATE FUNCTION public.h() RETURNS void LANGUAGE sql BEGIN ATOMIC INSERT INTO public.t VALUES (1); END;',
        'additive',
      ],
      [
        trigger('INSERT'),
        'CREATE RULE r AS ON UPDATE TO public.o DO ALSO INSERT INTO public.t VALUES (1);',
        'potentially_breaking',
      ],
      [trigger('INSERT'), 'EXPLAIN INSERT INTO public.t VALUES (1);', 'additive'],
      [trigger('INSERT'), 'EXPLAIN ANALYZE INSERT INTO public.t VALUES (1);', 'unknown'],
      [
        trigger('INSERT'),
        'WITH n AS (INSERT INTO public.t VALUES (1)) UPDATE public.o SET a = 1;',
        'unknown',
      ],
      [
        'CREATE VIEW public.v AS SELECT public.f() AS a;',
        'EXPLAIN SELECT a FROM public.v;',
        'unknown',
      ],
      [
        'CREATE VIEW public.v AS SELECT public.f() AS a;',
        'CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.v WITH NO DATA;',
        'additive',
      ],
      [
        'CREATE MATERIALIZED VIEW public.m AS SELECT public.f() AS a WITH NO DATA;',
        'REFRESH MATERIALIZED VIEW public.m;',
        'unknown',
      ],
      [
        "CREATE FUNCTION public.slug(v text) RETURNS text LANGUAGE sql AS 'SELECT 1';",
        'INSERT INTO public.o SELECT t.slug FROM public.t;',
        'additive',
      ],
      [g, 'INSERT INTO public.o SELECT (t).g FROM public.t;', 'unknown'],
      ['CREATE POLICY p ON public.t WITH CHECK (public.f(a));', insert, 'unknown'],
      [
        'CREATE SCHEMA s CREATE TABLE t (a int) CREATE TRIGGER g AFTER INSERT ON s.t FOR EACH ROW EXECUTE FUNCTION public.f();',
        'INSERT INTO s.t VALUES (1);',
        'unknown',
      ],
      [trigger('INSERT'), 'ALTER TABLE public.o ADD COLUMN note text;', 'additive'],
      [trigger('INSERT'), 'CREATE TABLE public.n AS SELECT a FROM public.o;', 'additive'],
      [
        `${g} ALTER FUNCTION public.g(public.t) RENAME TO h;`,
        'INSERT INTO public.o SELECT t.h FROM public.t;',
        'unknown',
      ],
      [g, 'INSERT INTO public.o SELECT g.a FROM public.t AS g;', 'additive'],
      [
        "CREATE FUNCTION public.a() RETURNS int LANGUAGE sql AS 'SELECT 1';",
        'INSERT INTO public.o SELECT t.a FROM public.t;',
        'additive',
      ],
      [trigger('INSERT'), insert, 'unknown'],
      [trigger('UPDATE OR INSERT'), insert, 'unknown'],
      [trigger('UPDATE'), insert, 'additive'],
      [trigger('INSERT'), 'CREATE TABLE public.n (a int);', 'additive'],
      ['CREATE TABLE public.t (id int, a int DEFAULT public.f());', insert, 'unknown'],
      ['CREATE TABLE public.t (id int, a timestamptz DEFAULT now());', insert, 'additive'],
      [
        'CREATE VIEW public.v AS SELECT public.f() AS a;',
        'CREATE TABLE public.n AS SELECT a FROM public.v;',
        'unknown',
      ],
      [
        'CREATE DOMAIN public.d AS int DEFAULT public.f();',
        'ALTER TABLE public.t ADD COLUMN c public.d;',
        'unknown',
      ],
      [
        'CREATE SCHEMA s CREATE TABLE s.t (a int DEFAULT public.f());',
        'INSERT INTO s.t VALUES (1);',
        'unknown',
      ],
      [
        "CREATE FUNCTION public.lower(int) RETURNS int LANGUAGE sql AS 'SELECT 1';",
        'INSERT INTO public.t SELECT lower(1);',
        'unknown',
      ],
      [
        "CREATE FUNCTION public.g(public.t) RETURNS int LANGUAGE sql AS 'SELECT 1';",
        'INSERT INTO public.o SELECT t.g FROM public.t;',
        'unknown',
      ],
      [
        "CREATE FUNCTION public.g(public.t) RETURNS int LANGUAGE sql AS 'SELECT 1';",
        'INSERT INTO public.o SELECT t.a FROM public.t;',
        'additive',
      ],
    ] as const) {
      expect([before, statement, last(`${before} ${statement}`)]).toEqual([
        before,
        statement,
        compatibility,
      ])
    }
  })

  it('never calls an unclassified statement safe', () => {
    for (const sql of [
      'DO $$ BEGIN PERFORM 1; END $$',
      'CALL public.p()',
      'SELECT public.anything()',
      'CREATE CAST (int AS text) WITH INOUT',
      'ALTER TABLE public.t SET ACCESS METHOD heap',
    ]) {
      const s = one(sql)
      expect(mostSevere(s.compatibility), sql).toBe('unknown')
      expect(s.coverage, sql).not.toBe('derived')
    }
    expect(worstSeverity(['low', 'unknown', 'critical'])).toBe('unknown')
  })

  it('marks DO blocks that branch on the catalog as conditional DDL', () => {
    expect(
      one(
        "DO $$ BEGIN IF to_regclass('public.x') IS NULL THEN CREATE TABLE public.x(); END IF; END $$",
      ).conditional,
    ).toBe(true)
    expect(one('DO $$ BEGIN PERFORM 1; END $$').conditional).toBe(false)
  })

  it('records SECURITY DEFINER with and without a pinned search_path', () => {
    const pinned = one(
      "CREATE FUNCTION public.f() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$",
    )
    expect(pinned.details).toMatchObject({ securityDefiner: true, searchPathSet: true })
    const open = one(
      'CREATE FUNCTION public.f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$',
    )
    expect(open.details).toMatchObject({ securityDefiner: true, searchPathSet: false })
  })
})

describe('structural expectations (verification.md §3)', () => {
  it('derives the shape of a created table, IF NOT EXISTS included', () => {
    const s = one(
      'CREATE TABLE IF NOT EXISTS public.lead (id bigint PRIMARY KEY, name varchar(80) NOT NULL, note text)',
    )
    expect(s.conditionalForm).toBe(true)
    expect(s.coverage).toBe('derived')
    expect(s.expectations).toContainEqual({
      kind: 'column',
      schema: 'public',
      table: 'lead',
      column: 'name',
      present: true,
      type: 'pg_catalog.varchar',
      typmods: '80',
      notNull: true,
      hasDefault: null,
    })
    expect(s.expectations).toContainEqual({
      kind: 'columns_exactly',
      schema: 'public',
      table: 'lead',
      columns: ['id', 'name', 'note'],
    })
  })

  it('derives the pg_constraint.contype letter of a named ADD CONSTRAINT, not the parser enum name', () => {
    // The L0 check compares this value with `pg_constraint.contype::text`.
    const contype = (sql: string) =>
      (one(sql).expectations[0] as Extract<Expectation, { kind: 'constraint' }>).contype
    const add = (body: string) => `ALTER TABLE public.t ADD CONSTRAINT k ${body}`
    expect(contype(add('CHECK (x IS NULL OR x IN (1, 2))'))).toBe('c')
    expect(contype(add('FOREIGN KEY (a) REFERENCES public.u (id)'))).toBe('f')
    expect(contype(add('PRIMARY KEY (a)'))).toBe('p')
    expect(contype(add('UNIQUE (a)'))).toBe('u')
    expect(contype(add('EXCLUDE USING gist (a WITH =)'))).toBe('x')
    // NOT VALID changes `validated`, not the kind.
    expect(contype(add('CHECK (x > 0) NOT VALID'))).toBe('c')
  })

  it('derives indexes, constraints, policies, grants, functions, enums and drops', () => {
    const kinds = (sql: string) => one(sql).expectations.map((e: Expectation) => e.kind)
    expect(kinds('CREATE UNIQUE INDEX i ON public.t USING btree (a, b) WHERE c')).toEqual(['index'])
    expect(one('CREATE UNIQUE INDEX i ON public.t (a) WHERE c').expectations[0]).toMatchObject({
      unique: true,
      partial: true,
      keyCount: 1,
      method: 'btree',
    })
    expect(kinds('ALTER TABLE public.t ADD CONSTRAINT k CHECK (a > 0) NOT VALID')).toEqual([
      'constraint',
    ])
    expect(
      one('ALTER TABLE public.t ADD CONSTRAINT k CHECK (a > 0) NOT VALID').expectations[0],
    ).toMatchObject({
      validated: false,
    })
    expect(kinds('CREATE POLICY p ON public.t FOR UPDATE TO app USING (true)')).toEqual(['policy'])
    expect(
      one('CREATE POLICY p ON public.t FOR UPDATE TO app USING (true)').details.policyAlwaysTrue,
    ).toBe(true)
    expect(one('GRANT SELECT, INSERT ON public.t TO app').expectations).toEqual([
      {
        kind: 'table_privilege',
        schema: 'public',
        table: 't',
        grantee: 'app',
        privileges: ['SELECT', 'INSERT'],
        granted: true,
      },
    ])
    expect(one("CREATE TYPE public.mood AS ENUM ('a', 'b')").expectations).toEqual([
      { kind: 'enum_labels', schema: 'public', name: 'mood', labels: ['a', 'b'], exact: true },
    ])
    expect(one('DROP TABLE public.old').expectations).toEqual([
      { kind: 'relation', schema: 'public', name: 'old', relkinds: ['r', 'p'], present: false },
    ])
    expect(
      one('CREATE FUNCTION public.f(a int, b text) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$')
        .expectations[0],
    ).toMatchObject({
      kind: 'function',
      args: ['pg_catalog.int4', '"text"'],
      body: ' SELECT 1 ',
    })
  })

  it('leaves data changes and procedural code underived', () => {
    for (const sql of [
      'UPDATE public.t SET a = 1 WHERE b = 2',
      'DELETE FROM public.t',
      'DO $$ BEGIN END $$',
    ]) {
      expect(one(sql).coverage, sql).toBe('underived')
    }
  })

  it('keeps only the expectations that survive the whole file', () => {
    const s = analyze(
      [
        'ALTER TABLE public.t ADD COLUMN c int;',
        'ALTER TABLE public.t ALTER COLUMN c SET NOT NULL;',
        'CREATE TABLE public.a (id int);',
        'ALTER TABLE public.a RENAME TO b;',
        'CREATE INDEX i ON public.t (c);',
      ].join('\n'),
    )
    const surviving = survivingExpectations(s)
    // The added column's own nullability is superseded by SET NOT NULL; the created
    // table a by its rename; the index on t does not supersede the column of t.
    expect(surviving.map((x) => [x.statement, x.expectation.kind])).toEqual([
      [1, 'not_null'],
      [3, 'relation'],
      [3, 'relation'],
      [4, 'index'],
    ])
  })
})

/**
 * `survivingExpectations` over a whole legacy chain (test campaign TC-021): one reverse-looking
 * pass instead of a scan of every later statement per expectation (it took 3.1 s for 1,000
 * files and 196 s for 5,000). It must answer exactly what the quadratic definition answers.
 */
describe('survivingExpectations is linear and keeps its meaning', () => {
  /** The definition, as it was written before: an expectation survives unless a later statement touches its keys. */
  function reference(statements: readonly StatementFacts[]) {
    const touched = statements.map(touchedKeys)
    const out: { statement: number; expectation: Expectation }[] = []
    for (const [i, s] of statements.entries()) {
      for (const e of s.expectations) {
        const keys = expectationKeys(e)
        const superseded = touched
          .slice(i + 1)
          .some(
            (t) =>
              (keys[0] !== undefined && t.exact.has(keys[0])) ||
              keys.some((k) => k.startsWith('rel:') && t.relations.has(k)),
          )
        if (!superseded) out.push({ statement: i, expectation: e })
      }
    }
    return out
  }

  /** A small seeded generator (mulberry32): the same inputs on every run. */
  function random(seed: number) {
    let a = seed
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  function facts(count: number, seed: number): StatementFacts[] {
    const next = random(seed)
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T
    const schema = () => pick(['public', 'app', null] as const)
    const table = () => pick(['t0', 't1', 't2', 't3'])
    const column = () => pick(['c0', 'c1', 'c2'])
    const expectation = (): Expectation =>
      pick<() => Expectation>([
        () => ({
          kind: 'relation',
          schema: schema(),
          name: table(),
          relkinds: ['r'],
          present: true,
        }),
        () => ({
          kind: 'column',
          schema: schema(),
          table: table(),
          column: column(),
          present: true,
        }),
        () =>
          ({ kind: 'not_null', schema: schema(), table: table(), column: column() }) as Expectation,
        () => ({ kind: 'index', schema: schema(), name: `i${table()}`, present: true }),
        () => ({ kind: 'constraint', schema: schema(), table: table(), name: 'k', present: true }),
        () => ({ kind: 'schema', name: pick(['app', 'public']) }) as Expectation,
      ])()
    const object = () =>
      pick([
        () => ({
          kind: 'column',
          schema: null,
          name: column(),
          table: { schema: schema(), name: table() },
          action: 'alter',
        }),
        () => ({
          kind: 'table',
          schema: schema(),
          name: table(),
          action: pick(['drop', 'rename', 'grant', 'create']),
        }),
        () => ({ kind: 'index', schema: schema(), name: `i${table()}`, action: 'drop' }),
        () => ({ kind: 'schema', schema: null, name: pick(['app', 'public']), action: 'drop' }),
        () => ({
          kind: 'constraint',
          schema: null,
          name: 'k',
          table: { schema: schema(), name: table() },
          action: 'alter',
        }),
      ])()
    return Array.from(
      { length: count },
      (_, index) =>
        ({
          index,
          expectations: Array.from({ length: Math.floor(next() * 3) }, expectation),
          objects: Array.from({ length: Math.floor(next() * 3) }, object),
        }) as unknown as StatementFacts,
    )
  }

  it('answers what the quadratic definition answers, on random small chains', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const statements = facts(1 + (seed % 40), seed)
      expect(survivingExpectations(statements), `seed ${seed}`).toEqual(reference(statements))
    }
  })

  it('grows linearly: four times the statements take about four times as long, not sixteen', () => {
    // A machine's speed cancels out of the ratio; the old definition took 2.4 s for 30,000
    // statements and 16 times as long as a quarter of them. The best of five runs and a floor keep a
    // loaded machine (the workspace runs every package at once) out of the ratio.
    const best = (statements: StatementFacts[]): number => {
      let ms = Number.POSITIVE_INFINITY
      for (let i = 0; i < 5; i++) {
        ms = Math.min(ms, cpuTime(() => survivingExpectations(statements)).ms)
      }
      return ms
    }
    const small = facts(7_500, 7)
    const large = facts(30_000, 7)
    expect(survivingExpectations(large).length).toBeGreaterThan(0)
    const quarter = best(small)
    const whole = best(large)
    expect(whole / Math.max(quarter, 20)).toBeLessThan(8)
  })
})

/**
 * VC-016, VC-017: `serial` is a type name the parser expands later (an integer with a nextval
 * default and NOT NULL), so the expectation named a type no catalog holds and the engine's own
 * structural verification rolled every serial CREATE TABLE back; and ADD COLUMN serial or
 * IDENTITY rewrites the table under ACCESS EXCLUSIVE although it was called brief.
 */
describe('serial and identity columns (VC-016, VC-017)', () => {
  const column = (s: StatementFacts, name: string) =>
    s.expectations.find((e) => e.kind === 'column' && e.column === name)

  it.each([
    ['serial', 'pg_catalog.int4'],
    ['serial4', 'pg_catalog.int4'],
    ['smallserial', 'pg_catalog.int2'],
    ['serial2', 'pg_catalog.int2'],
    ['bigserial', 'pg_catalog.int8'],
    ['serial8', 'pg_catalog.int8'],
  ])('expects %s in CREATE TABLE as %s, not null, with a default', (written, type) => {
    for (const major of SUPPORTED_MAJORS) {
      const s = analyze(`CREATE TABLE public.va (id ${written}, name text);`, major)[0]
      expect(column(s as StatementFacts, 'id'), `${written} on ${major}`).toMatchObject({
        type,
        notNull: true,
        hasDefault: true,
      })
    }
  })

  it('takes the bare name for the shorthand, quoted or not, and a qualified name for a type', () => {
    // PostgreSQL itself expands the one-part name whatever its quoting; a qualified name is a type.
    expect(column(one('CREATE TABLE public.vb (id "serial");'), 'id')).toMatchObject({
      type: 'pg_catalog.int4',
      hasDefault: true,
    })
    const typed = column(one('CREATE TABLE public.vc (id public.serial);'), 'id')
    expect(typed).toMatchObject({ type: '"public"."serial"' })
    expect(typed).not.toMatchObject({ hasDefault: true })
  })

  it.each([
    ['ALTER TABLE public.va ADD COLUMN s bigserial;', 'bigserial'],
    ['ALTER TABLE public.va ADD COLUMN s serial;', 'serial'],
    ['ALTER TABLE public.va ADD COLUMN s smallserial;', 'smallserial'],
    ['ALTER TABLE public.va ADD COLUMN s bigint GENERATED ALWAYS AS IDENTITY;', 'identity always'],
    [
      'ALTER TABLE public.va ADD COLUMN s bigint GENERATED BY DEFAULT AS IDENTITY;',
      'identity default',
    ],
  ])('classifies %s as a table rewrite under a critical lock (%s)', (sql) => {
    const s = one(sql)
    expect(s.rewrite).toBe('table')
    expect(s.compatibility).toContain('data_rewrite')
    expect(s.details.volatileDefault).toBe(true)
    expect(s.locks[0]).toMatchObject({
      mode: 'ACCESS EXCLUSIVE',
      duration: 'rewrite',
      severity: 'critical',
    })
  })

  it('expects the integer type of a serial added by ALTER TABLE', () => {
    const s = one('ALTER TABLE public.va ADD COLUMN s bigserial;')
    expect(column(s, 's')).toMatchObject({
      type: 'pg_catalog.int8',
      notNull: true,
      hasDefault: true,
    })
  })

  it('keeps a plain nullable column additive and brief', () => {
    const s = one('ALTER TABLE public.va ADD COLUMN s bigint;')
    expect(s.rewrite).toBe('none')
    expect(s.compatibility).toContain('additive')
  })
})

describe('constraints that attach an existing index (VC-031)', () => {
  it.each([
    // Not PRIMARY KEY USING INDEX: PostgreSQL makes the key columns NOT NULL, which scans.
    'ALTER TABLE public.t ADD CONSTRAINT t_u UNIQUE USING INDEX t_u_idx;',
  ])('does not scan the table for %s', (sql) => {
    const s = one(sql)
    expect(s.details.constraintValidated).not.toBe(true)
    expect(s.locks[0]).toMatchObject({ mode: 'ACCESS EXCLUSIVE', duration: 'brief' })
    expect(s.locks[0]?.severity).not.toBe('critical')
  })

  it('still scans for a constraint that builds its own index', () => {
    const s = one('ALTER TABLE public.t ADD CONSTRAINT t_u UNIQUE (a);')
    expect(s.locks[0]).toMatchObject({ duration: 'scan', severity: 'critical' })
    expect(s.details.constraintValidated).toBe(true)
  })
})

describe('DETACH PARTITION ... CONCURRENTLY (VC-033)', () => {
  it('runs outside a transaction block, with a low lock', () => {
    const s = one('ALTER TABLE public.p DETACH PARTITION public.c CONCURRENTLY;')
    expect(s.autocommitOnly).toBe(true)
    expect(s.locks[0]).toMatchObject({ mode: 'SHARE UPDATE EXCLUSIVE', severity: 'low' })
  })

  it('locks with FINALIZE what the second transaction of CONCURRENTLY locks', () => {
    const locks = (how: string) =>
      one(`ALTER TABLE public.p DETACH PARTITION public.c ${how};`).locks
    expect(locks('FINALIZE')).toEqual(locks('CONCURRENTLY'))
    expect(locks('FINALIZE')[1]).toMatchObject({ on: 'public.c', mode: 'ACCESS EXCLUSIVE' })
  })

  it('stays an ordinary transactional statement without CONCURRENTLY', () => {
    const s = one('ALTER TABLE public.p DETACH PARTITION public.c;')
    expect(s.autocommitOnly).toBe(false)
  })
})

/** The review of group F: what the analysis expects and classifies must be what PostgreSQL does. */
describe('the review of group F', () => {
  const columnOf = (s: StatementFacts, name: string) =>
    s.expectations.find((e) => e.kind === 'column' && e.column === name)

  it.each([
    'ALTER TABLE public.va ADD COLUMN s bigint GENERATED ALWAYS AS IDENTITY;',
    'ALTER TABLE public.va ADD COLUMN s bigint GENERATED BY DEFAULT AS IDENTITY;',
  ])('expects an identity column added by ALTER TABLE to be NOT NULL (%s)', (sql) => {
    // PostgreSQL makes an identity column implicitly NOT NULL; the structural verification
    // compared `false` and rolled the apply back.
    expect(columnOf(one(sql), 's')).toMatchObject({ notNull: true, hasDefault: true })
  })

  it('still scans for PRIMARY KEY USING INDEX (the key columns are made NOT NULL) but not UNIQUE', () => {
    const pk = one('ALTER TABLE public.t ADD CONSTRAINT t_pk PRIMARY KEY USING INDEX t_pk_idx;')
    expect(pk.locks[0]).toMatchObject({ duration: 'scan' })
    expect(pk.details.constraintValidated).toBe(true)
    const unique = one('ALTER TABLE public.t ADD CONSTRAINT t_u UNIQUE USING INDEX t_u_idx;')
    expect(unique.locks[0]).toMatchObject({ duration: 'brief' })
  })

  it('keeps every command of a multi-command ALTER TABLE', () => {
    const s = one(
      'ALTER TABLE public.t ADD CONSTRAINT c CHECK (x > 0), ADD CONSTRAINT u UNIQUE USING INDEX i;',
    )
    expect(s.details.constraintValidated).toBe(true)
    const two = one(
      'ALTER TABLE public.t ADD CONSTRAINT c1 CHECK (a IS NOT NULL) NOT VALID, ADD CONSTRAINT c2 CHECK (b IS NOT NULL) NOT VALID;',
    )
    expect(two.details.checksNotNull?.map((c) => c.column)).toEqual(['a', 'b'])
  })

  it('names a dropped constraint', () => {
    const s = one('ALTER TABLE public.t DROP CONSTRAINT c;')
    expect(s.details.droppedConstraints).toEqual([
      { table: { schema: 'public', name: 't' }, name: 'c' },
    ])
  })
})
