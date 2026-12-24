import { cpuTime } from '@exponetdb/testkit'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  admitReadSync,
  admitVerifySync,
  checkRelationKinds,
  checkUserCode,
  loadParser,
} from '../src/parser/index.ts'
import { SUPPORTED_MAJORS } from '../src/versions.ts'

/**
 * G4 item 8 (security): `data.read` admission refuses every statement class
 * of the security spec that is not a read, on every supported grammar; the
 * escape attempts of sql-execution-security.md §5 are refused or contained.
 */
beforeAll(async () => {
  for (const major of SUPPORTED_MAJORS) await loadParser(major)
})

const ACCEPTED: readonly string[] = [
  'SELECT 1',
  "SELECT a.id, count(*) FROM public.t a WHERE a.x = 'v' AND a.y = $1 GROUP BY 1 ORDER BY 2 DESC LIMIT 10",
  'WITH c AS (SELECT 1 AS x) SELECT x FROM c',
  'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT n FROM r',
  'VALUES (1), (2)',
  'TABLE public.t',
  'SHOW work_mem',
  'SHOW TIME ZONE',
  'SHOW "Search_Path"',
  'EXPLAIN SELECT * FROM public.t',
  'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT 1',
  "SELECT lower('X'), now(), coalesce(NULL, 1), CASE WHEN true THEN 1 ELSE 2 END, greatest(1, 2)",
  "SELECT '{\"a\":1}'::jsonb -> 'a', (ARRAY[1,2])[1], (SELECT max(id) FROM public.t)",
  'SELECT * FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LIMIT 1',
  "SELECT x FROM public.t WHERE x IN (1, 2) AND y BETWEEN 1 AND 2 AND z LIKE 'a%' AND w IS NOT NULL",
  'SELECT row_number() OVER (PARTITION BY a ORDER BY b) FROM public.t',
  'SELECT current_user, current_date, session_user',
  'SELECT 1 /* ; DROP TABLE x */',
  'SELECT $$; DROP TABLE x$$',
  "SELECT pg_catalog.has_table_privilege('public.t', 'SELECT')",
  'SELECT g FROM pg_catalog.generate_series(1, 3) g',
]

/** [statement, expected code] : every non-read class, then escape attempts. */
const REFUSED: readonly (readonly [string, string])[] = [
  ['INSERT INTO public.t VALUES (1)', 'QUERY_NOT_READ_ONLY'],
  ['UPDATE public.t SET x = 1', 'QUERY_NOT_READ_ONLY'],
  ['DELETE FROM public.t', 'QUERY_NOT_READ_ONLY'],
  ['MERGE INTO public.t USING public.s ON true WHEN MATCHED THEN DELETE', 'QUERY_NOT_READ_ONLY'],
  ['WITH d AS (DELETE FROM public.t RETURNING *) SELECT * FROM d', 'QUERY_NOT_READ_ONLY'],
  ['WITH u AS (UPDATE public.t SET x = 1 RETURNING x) SELECT * FROM u', 'QUERY_NOT_READ_ONLY'],
  ['WITH i AS (INSERT INTO public.t VALUES (1) RETURNING *) SELECT 1', 'QUERY_NOT_READ_ONLY'],
  ['SELECT * FROM public.t FOR UPDATE', 'QUERY_NOT_READ_ONLY'],
  ['SELECT * FROM public.t FOR SHARE', 'QUERY_NOT_READ_ONLY'],
  ['SELECT * FROM public.t FOR KEY SHARE', 'QUERY_NOT_READ_ONLY'],
  ['SELECT * FROM public.t FOR NO KEY UPDATE SKIP LOCKED', 'QUERY_NOT_READ_ONLY'],
  ['SELECT 1 INTO x', 'QUERY_NOT_READ_ONLY'],
  ['SELECT 1 INTO TEMP x', 'QUERY_NOT_READ_ONLY'],
  ['CREATE TABLE public.x AS SELECT 1', 'QUERY_NOT_READ_ONLY'],
  ["COPY public.t TO PROGRAM 'id'", 'QUERY_NOT_READ_ONLY'],
  ['COPY public.t TO STDOUT', 'QUERY_NOT_READ_ONLY'],
  ['COPY (SELECT 1) TO STDOUT', 'QUERY_NOT_READ_ONLY'],
  ['CALL public.p()', 'QUERY_NOT_READ_ONLY'],
  ['DO $$ BEGIN PERFORM 1; END $$', 'QUERY_NOT_READ_ONLY'],
  ['SET work_mem = 1', 'QUERY_NOT_READ_ONLY'],
  ['SET TRANSACTION READ WRITE', 'QUERY_NOT_READ_ONLY'],
  ['SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE', 'QUERY_NOT_READ_ONLY'],
  ['RESET ALL', 'QUERY_NOT_READ_ONLY'],
  ['BEGIN', 'QUERY_NOT_READ_ONLY'],
  ['COMMIT', 'QUERY_NOT_READ_ONLY'],
  ['ROLLBACK', 'QUERY_NOT_READ_ONLY'],
  ['SAVEPOINT s', 'QUERY_NOT_READ_ONLY'],
  ['LISTEN c', 'QUERY_NOT_READ_ONLY'],
  ["NOTIFY c, 'x'", 'QUERY_NOT_READ_ONLY'],
  ['UNLISTEN *', 'QUERY_NOT_READ_ONLY'],
  ['PREPARE s AS SELECT 1', 'QUERY_NOT_READ_ONLY'],
  ['EXECUTE s', 'QUERY_NOT_READ_ONLY'],
  ['DEALLOCATE ALL', 'QUERY_NOT_READ_ONLY'],
  ['DECLARE c CURSOR FOR SELECT 1', 'QUERY_NOT_READ_ONLY'],
  ['FETCH 1 FROM c', 'QUERY_NOT_READ_ONLY'],
  ['CLOSE c', 'QUERY_NOT_READ_ONLY'],
  ['LOCK public.t', 'QUERY_NOT_READ_ONLY'],
  ['VACUUM public.t', 'QUERY_NOT_READ_ONLY'],
  ['ANALYZE public.t', 'QUERY_NOT_READ_ONLY'],
  ['CLUSTER public.t', 'QUERY_NOT_READ_ONLY'],
  ['REINDEX TABLE public.t', 'QUERY_NOT_READ_ONLY'],
  ['CHECKPOINT', 'QUERY_NOT_READ_ONLY'],
  ["LOAD 'x'", 'QUERY_NOT_READ_ONLY'],
  ['DISCARD ALL', 'QUERY_NOT_READ_ONLY'],
  ['REFRESH MATERIALIZED VIEW public.m', 'QUERY_NOT_READ_ONLY'],
  ['CREATE TABLE public.x (id int)', 'QUERY_NOT_READ_ONLY'],
  ['DROP TABLE public.t', 'QUERY_NOT_READ_ONLY'],
  ['ALTER TABLE public.t ADD COLUMN y int', 'QUERY_NOT_READ_ONLY'],
  ['TRUNCATE public.t', 'QUERY_NOT_READ_ONLY'],
  ['GRANT SELECT ON public.t TO PUBLIC', 'QUERY_NOT_READ_ONLY'],
  ['REVOKE SELECT ON public.t FROM PUBLIC', 'QUERY_NOT_READ_ONLY'],
  ["COMMENT ON TABLE public.t IS 'x'", 'QUERY_NOT_READ_ONLY'],
  ["SECURITY LABEL ON TABLE public.t IS 'x'", 'QUERY_NOT_READ_ONLY'],
  ['IMPORT FOREIGN SCHEMA s FROM SERVER x INTO public', 'QUERY_NOT_READ_ONLY'],
  ['CREATE EXTENSION dblink', 'QUERY_NOT_READ_ONLY'],
  ['ALTER SYSTEM SET work_mem = 1', 'QUERY_NOT_READ_ONLY'],
  ['CREATE ROLE x', 'QUERY_NOT_READ_ONLY'],
  ['EXPLAIN INSERT INTO public.t VALUES (1)', 'QUERY_NOT_READ_ONLY'],
  ['EXPLAIN ANALYZE DELETE FROM public.t', 'QUERY_NOT_READ_ONLY'],
  ['EXPLAIN ANALYZE WITH d AS (DELETE FROM public.t RETURNING 1) SELECT 1', 'QUERY_NOT_READ_ONLY'],
  ['SELECT pg_sleep(1000000)', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT pg_catalog.pg_sleep_for('1 hour')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT pg_advisory_lock(1)', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  [
    "SELECT set_config('default_transaction_read_only', 'off', false)",
    'QUERY_CONSTRUCT_UNSUPPORTED',
  ],
  ["SELECT nextval('public.s')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT public.dblink_exec('host=x', 'DROP TABLE t')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT dblink_exec('host=x', 'DROP TABLE t')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT public.f()', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT lo_create(0)', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT query_to_xml('delete from t', true, true, '')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT * FROM ts_stat('delete from t')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT txid_current()', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT pg_notify('c', 'x')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT pg_terminate_backend(1)', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT pg_read_file('/etc/passwd')", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT 1 OPERATOR(public.+) 2', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT a <=> b FROM public.t', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT 'x'::public.mytype", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT 1::myenum', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT * FROM t', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT * FROM otherdb.public.t', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT * FROM public.t TABLESAMPLE SYSTEM (10)', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ["SELECT * FROM XMLTABLE('/a' PASSING '<a/>' COLUMNS x int)", 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT xmlelement(name a)', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT 1; DROP TABLE public.t', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT 1; SELECT 2', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELECT 1\u0000; DROP TABLE public.t', 'QUERY_CONSTRUCT_UNSUPPORTED'],
  ['SELEC 1', 'QUERY_PARSE_ERROR'],
  ['', 'QUERY_PARSE_ERROR'],
  ['-- only a comment', 'QUERY_PARSE_ERROR'],
]

describe.each(SUPPORTED_MAJORS.map((m) => [m]))(
  'data.read admission on the PostgreSQL %i grammar',
  (major) => {
    it.each(ACCEPTED)('admits %s', (text) => {
      const a = admitReadSync(major, text)
      expect(a).toMatchObject({ ok: true, statements: 1 })
    })

    it.each(REFUSED)('refuses %s', (text, code) => {
      const a = admitReadSync(major, text)
      expect(a.ok).toBe(false)
      if (!a.ok) expect(a.code).toBe(code)
    })

    it('tells a bare relation name which schema to write (TC-014)', () => {
      const a = admitReadSync(major, 'SELECT count(*) FROM pg_stat_activity')
      expect(a).toMatchObject({ ok: false, code: 'QUERY_CONSTRUCT_UNSUPPORTED' })
      if (a.ok) return
      expect(a.reason).toBe('relation_unqualified')
      expect(a.construct).toBe(
        'pg_stat_activity: write the schema, e.g. pg_catalog.pg_stat_activity, or that of its extension',
      )
      const advice = (name: string) => {
        const r = admitReadSync(major, `SELECT count(*) FROM ${name}`)
        return r.ok ? undefined : r.construct
      }
      expect(advice('orders')).toBe('orders: write the schema, e.g. public.orders')
      expect(advice('pg_stat_statements')).toBe(
        'pg_stat_statements: write the schema its extension is in, or use query_stats',
      )
      // A qualified name, also one that bears a system view's name, is admitted.
      expect(admitReadSync(major, 'SELECT 1 FROM pg_catalog.pg_stat_activity').ok).toBe(true)
      expect(admitReadSync(major, 'SELECT 1 FROM other.pg_stat_activity').ok).toBe(true)
    })

    it('reports relations and functions of an admitted read', () => {
      const a = admitReadSync(
        major,
        "SELECT lower(x) FROM public.t JOIN app.u ON true WHERE y = 'z'",
      )
      expect(a).toMatchObject({
        ok: true,
        statementClass: 'select',
        relations: [
          { schema: 'public', name: 't' },
          { schema: 'app', name: 'u' },
        ],
        functions: ['pg_catalog.lower'],
      })
    })

    it('marks EXPLAIN ANALYZE as executing and EXPLAIN (ANALYZE false) as not', () => {
      expect(admitReadSync(major, 'EXPLAIN ANALYZE SELECT 1')).toMatchObject({
        ok: true,
        analyze: true,
      })
      expect(admitReadSync(major, 'EXPLAIN (ANALYZE false) SELECT 1')).toMatchObject({
        ok: true,
        analyze: false,
      })
      expect(admitReadSync(major, 'EXPLAIN SELECT 1')).toMatchObject({ ok: true, analyze: false })
    })

    it('refuses hostile nesting as a typed parse error and keeps working', () => {
      const deep = `SELECT ${'('.repeat(30_000)}1${')'.repeat(30_000)}`
      const a = admitReadSync(major, deep)
      expect(a).toMatchObject({ ok: false, code: 'QUERY_PARSE_ERROR' })
      expect(admitReadSync(major, 'SELECT 1').ok).toBe(true)
    })

    it('admits a large IN list quickly', () => {
      const list = Array.from({ length: 20_000 }, (_, i) => String(i)).join(',')
      const { ms, value } = cpuTime(() =>
        admitReadSync(major, `SELECT 1 FROM public.t WHERE id IN (${list})`),
      )
      expect(value.ok).toBe(true)
      expect(ms).toBeLessThan(2000)
    })

    // G4 review (2026-10-07): calls and operators hidden in other syntax.
    it.each([
      ['SELECT (0.5::float8).pg_sleep', 'field_selection'],
      ['SELECT (72707369::bigint).pg_advisory_lock', 'field_selection'],
      ['SELECT (1::bigint).pg_try_advisory_lock', 'field_selection'],
      ['SELECT ($1::int).pg_terminate_backend', 'field_selection'],
      ['SELECT (pid).pg_cancel_backend FROM pg_catalog.pg_stat_activity', 'field_selection'],
      ["SELECT ('public.s'::regclass).nextval", 'field_selection'],
      ["SELECT (12345::oid).lo_unlink, ('/x'::text).lo_import", 'field_selection'],
      ["SELECT ('/etc/passwd'::text).pg_read_file", 'field_selection'],
      ["SELECT ('SELECT 1'::text).ts_stat", 'field_selection'],
      ['SELECT (t.c).f FROM public.t t', 'field_selection'],
      ['SELECT t.record_out FROM public.t t', 'function'],
      ['SELECT public.t.hash_record FROM public.t', 'function'],
      ['SELECT t.pg_column_compression FROM public.t t', 'function'],
      ['SELECT 1 FROM public.t WHERE x OPERATOR(public.===) ANY (SELECT 1)', 'operator'],
      ['SELECT 1 FROM public.t WHERE (x, y) OPERATOR(public.<) ANY (SELECT 1, 2)', 'operator'],
      ['SELECT 1 FROM public.t WHERE x ~<~ ALL (SELECT 1)', 'operator'],
      ['SELECT x FROM public.t ORDER BY x USING OPERATOR(public.<)', 'operator'],
      ['SELECT array_agg(x ORDER BY x USING OPERATOR(public.<)) FROM public.t', 'operator'],
      ['SELECT x FROM public.t ORDER BY x USING ~<~', 'operator'],
      ['SELECT row_number() OVER (ORDER BY x USING OPERATOR(public.<)) FROM public.t', 'operator'],
      // A scalar function in FROM is its own whole row: `q.f` is `f(q)` for any function f.
      [
        "SELECT q.ts_stat FROM pg_catalog.lower('select pg_catalog.to_tsvector(''x'')') AS q",
        'function',
      ],
      ['SELECT g.pg_sleep FROM pg_catalog.generate_series(1, 1) AS g', 'function'],
      ['SELECT g.pg_advisory_lock FROM pg_catalog.generate_series(1, 1) AS g', 'function'],
      ['SELECT g.pg_terminate_backend FROM pg_catalog.generate_series(1, 1) AS g', 'function'],
      ["SELECT u.nextval FROM pg_catalog.unnest(ARRAY['public.s']) u", 'function'],
      ['SELECT generate_series.pg_sleep FROM generate_series(1, 1)', 'function'],
      ['SELECT g.x FROM generate_series(1, 1) AS g(y)', 'function'],
      [
        "SELECT r.pg_sleep FROM ROWS FROM (generate_series(1, 2), lower('x')) AS r(a, b)",
        'function',
      ],
      // Without an alias PostgreSQL names a FROM item after its expression (`float8`,
      // `coalesce`): only a single plain call is admitted without one.
      ['SELECT float8.pg_sleep FROM CAST(1 AS float8)', 'function'],
      ['SELECT "coalesce".pg_sleep FROM COALESCE(1)', 'function'],
      ['SELECT greatest.pg_sleep FROM GREATEST(1, 2)', 'function'],
      ['SELECT nullif.pg_sleep FROM NULLIF(1, 2)', 'function'],
      ["SELECT text.ts_stat FROM CAST('select pg_catalog.to_tsvector(''x'')' AS text)", 'function'],
      ['SELECT 1 FROM ROWS FROM (generate_series(1, 2), generate_series(3, 4))', 'function'],
      // A qualifier must name a FROM item of the statement.
      ['SELECT q.pg_sleep FROM public.t', 'function'],
      // Column definition lists stay unadmitted.
      ["SELECT a FROM pg_catalog.json_to_record('{}') AS r(a integer)", 'node'],
    ])('refuses %s (%s)', (text, reason) => {
      expect(admitReadSync(major, text)).toMatchObject({
        ok: false,
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        reason,
      })
    })

    it.each([
      'SELECT t.id, t.name FROM public.t t',
      'SELECT public.t.id FROM public.t',
      'SELECT t.to_json, t.count FROM public.t t',
      'SELECT (ARRAY[1, 2])[1], (t.a)[1], (t.r).* FROM public.t t',
      'SELECT 1 FROM public.t WHERE x = ANY (SELECT 1) AND x OPERATOR(pg_catalog.<) ALL (SELECT 2)',
      'SELECT x FROM public.t ORDER BY x USING <, y USING OPERATOR(pg_catalog.>)',
      'SELECT g.g, g FROM pg_catalog.generate_series(1, 3) AS g',
      'SELECT generate_series.generate_series FROM generate_series(1, 2)',
      'SELECT u.v, u.n FROM pg_catalog.unnest(ARRAY[1]) WITH ORDINALITY AS u(v, n)',
      'SELECT u.u, u.ordinality FROM pg_catalog.unnest(ARRAY[1]) WITH ORDINALITY AS u',
      'SELECT r.a, r.b FROM ROWS FROM (generate_series(1, 2), generate_series(3, 4)) AS r(a, b)',
      'SELECT f.x FROM CAST(1 AS float8) AS f(x)',
      'SELECT c.n, s.a FROM public.t s, (SELECT 1 AS n) c JOIN public.u ON true',
      'WITH w AS (SELECT 1 AS n) SELECT w.n FROM w',
    ])('still admits %s', (text) => {
      expect(admitReadSync(major, text)).toMatchObject({ ok: true })
    })

    it('names the offending construct (capped) and its position', () => {
      const a = admitReadSync(major, `SELECT 1 + pg_sleep(${'1'.repeat(300)})`)
      expect(a).toMatchObject({
        ok: false,
        reason: 'function',
        construct: 'pg_sleep',
        position: 11,
      })
    })
  },
)

describe('size arguments of value-building functions (VC-002)', () => {
  // One read asked for ~10 GB within a second and made the kernel restart the target's
  // cluster: a value-building function's size must be a small constant.
  const BOUNDED: readonly string[] = [
    "SELECT repeat('-', 40)",
    "SELECT pg_catalog.repeat('ab', 10000)",
    "SELECT lpad(a.x::text, 10, '0'), rpad(a.y, 8) FROM public.t a",
    "SELECT lpad('a', -3)",
    'SELECT array_fill(0, ARRAY[3, 4])',
    'SELECT array_fill(0, ARRAY[100, 100], ARRAY[1, 1])',
    "SELECT format('%s.%I %-20s %3$s %%', 'a', 'b', 'c')",
    "SELECT 'x'::char(10), CAST('1' AS bit(8)), 'y'::char, 'z'::varchar(100000)",
  ]
  const UNBOUNDED: readonly (readonly [string, string])[] = [
    [
      "SELECT array_agg(repeat('x', 100000000)) FROM generate_series(1, 100)",
      'repeat(…, n): n must be a constant of at most 10000',
    ],
    ["SELECT repeat('x', 10001)", 'repeat(…, n): n must be a constant of at most 10000'],
    [
      "SELECT pg_catalog.repeat('x', 3000000000)",
      'repeat(…, n): n must be a constant of at most 10000',
    ],
    ["SELECT repeat('x', $1)", 'repeat(…, n): n must be a constant of at most 10000'],
    ["SELECT repeat('x', '7')", 'repeat(…, n): n must be a constant of at most 10000'],
    [
      "SELECT repeat('x', a.n) FROM public.t a",
      'repeat(…, n): n must be a constant of at most 10000',
    ],
    ["SELECT repeat('x', 5 * 5)", 'repeat(…, n): n must be a constant of at most 10000'],
    ["SELECT lpad('a', 100000000)", 'lpad(…, n): n must be a constant of at most 10000'],
    ["SELECT rpad('a', 100000000, 'b')", 'rpad(…, n): n must be a constant of at most 10000'],
    ['SELECT array_fill(0, ARRAY[100000, 100000])', 'array_fill(…, dims): at most 10000 elements'],
    ["SELECT array_fill(0, '{3}'::int[])", 'array_fill(…, dims): at most 10000 elements'],
    [
      'SELECT array_fill(0, ARRAY[a.n]) FROM public.t a',
      'array_fill(…, dims): at most 10000 elements',
    ],
    ["SELECT format('%100000000s', 'x')", 'format: a constant format with widths of at most 10000'],
    [
      "SELECT format('%*s', 100000000, 'x')",
      'format: a constant format with widths of at most 10000',
    ],
    [
      "SELECT format('%1$*2$s', 'x', 100000000)",
      'format: a constant format with widths of at most 10000',
    ],
    [
      "SELECT format(a.f, 'x') FROM public.t a",
      'format: a constant format with widths of at most 10000',
    ],
    [
      "SELECT array_agg('x'::char(10000000)) FROM generate_series(1, 1000) AS g",
      'char(n), bit(n): n of at most 10000 (the value is padded to n)',
    ],
    [
      "SELECT CAST('1' AS bit(80000000))",
      'char(n), bit(n): n of at most 10000 (the value is padded to n)',
    ],
    [
      "SELECT 'x'::character(20000)",
      'char(n), bit(n): n of at most 10000 (the value is padded to n)',
    ],
    [
      "SELECT 'x'::pg_catalog.bpchar(20000)",
      'char(n), bit(n): n of at most 10000 (the value is padded to n)',
    ],
  ]

  it.each(SUPPORTED_MAJORS.flatMap((m) => BOUNDED.map((t) => [m, t] as const)))(
    'admits on %i: %s',
    (major, text) => {
      expect(admitReadSync(major, text)).toMatchObject({ ok: true })
    },
  )

  it.each(SUPPORTED_MAJORS.flatMap((m) => UNBOUNDED.map(([t, c]) => [m, t, c] as const)))(
    'refuses on %i: %s',
    (major, text, construct) => {
      expect(admitReadSync(major, text)).toMatchObject({
        ok: false,
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        reason: 'size_argument',
        construct,
      })
    },
  )
  // OD-68 (b): a verify.sql check runs on the verifier's cluster as a data read does on the
  // reader's (staging needs no approval), so the same rule refuses it.
  it.each(SUPPORTED_MAJORS)(
    'refuses an unbounded size argument in a verify.sql check on %i',
    (major) => {
      expect(
        admitVerifySync(
          major,
          "SELECT count(*) > 0 AS ok FROM (SELECT repeat('x', 100000000)) AS v",
        ),
      ).toMatchObject({ ok: false, code: 'VERIFY_CONSTRUCT_UNSUPPORTED', reason: 'size_argument' })
      expect(admitVerifySync(major, "SELECT length(repeat('x', 10)) = 10 AS ok")).toMatchObject({
        ok: true,
      })
    },
  )
})

describe('secret-bearing catalogs (Wave 7 review)', () => {
  // The reader and the verifier are members of pg_read_all_data, which PostgreSQL lets read
  // every relation, system catalogs included: the parser refuses these by name, in every spelling.
  const SECRET_READS: readonly string[] = [
    'SELECT rolname, rolpassword FROM pg_catalog.pg_authid',
    'TABLE pg_catalog.pg_authid',
    'SELECT * FROM pg_catalog.pg_shadow',
    'SELECT * FROM pg_catalog.pg_user_mapping',
    'SELECT * FROM pg_catalog.pg_user_mappings',
    'SELECT subconninfo FROM pg_catalog.pg_subscription',
    'SELECT setconfig FROM pg_catalog.pg_db_role_setting',
    'SELECT stavalues1 FROM pg_catalog.pg_statistic',
    'SELECT * FROM pg_catalog.pg_statistic_ext_data',
    'SELECT most_common_vals FROM pg_catalog.pg_stats',
    'SELECT * FROM pg_catalog.pg_stats_ext',
    'SELECT * FROM pg_catalog.pg_stats_ext_exprs',
    'SELECT * FROM information_schema.user_mapping_options',
    'SELECT * FROM information_schema.user_mappings',
    'SELECT x.rolpassword FROM public.t JOIN pg_catalog.pg_authid x ON true',
    'SELECT (SELECT rolpassword FROM pg_catalog.pg_authid LIMIT 1)',
    'WITH a AS (SELECT rolpassword FROM pg_catalog.pg_authid) SELECT * FROM a',
    'EXPLAIN SELECT * FROM pg_catalog.pg_authid',
    'SELECT * FROM pg_authid',
  ]

  it.each(SUPPORTED_MAJORS.flatMap((m) => SECRET_READS.map((t) => [m, t] as const)))(
    'refuses on %i: %s',
    (major, text) => {
      expect(admitReadSync(major, text)).toMatchObject({
        ok: false,
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        reason: 'relation_secret',
      })
    },
  )

  it('refuses them in verify checks too, even where unqualified relations are allowed', () => {
    for (const text of [
      "SELECT true AS ok, rolpassword AS detail FROM pg_catalog.pg_authid WHERE rolname = 'app'",
      'SELECT count(*) > 0 AS ok FROM pg_catalog.pg_stats',
    ]) {
      expect(admitVerifySync(17, text)).toMatchObject({ ok: false, reason: 'relation_secret' })
    }
    expect(
      admitVerifySync(17, 'SELECT count(*) > 0 AS ok FROM pg_authid', {
        unqualifiedRelations: true,
      }),
    ).toMatchObject({ ok: false, reason: 'relation_secret', construct: 'pg_catalog.pg_authid' })
  })

  it('still admits the ordinary catalogs', () => {
    for (const text of [
      'SELECT rolname FROM pg_catalog.pg_roles',
      'SELECT relname FROM pg_catalog.pg_class',
      'SELECT * FROM information_schema.columns',
    ]) {
      expect(admitReadSync(17, text), text).toMatchObject({ ok: true })
    }
  })

  it('keeps these names reserved in a data read, for a CTE too', () => {
    const text = 'WITH pg_authid AS (SELECT true AS ok) SELECT x.ok AS ok FROM pg_authid x'
    expect(admitReadSync(17, text)).toMatchObject({ ok: false, reason: 'relation_secret' })
    // An applied verify text stays verifiable (Profile).
    expect(admitVerifySync(17, text)).toMatchObject({ ok: true, relations: [] })
  })
})

describe('settings reads (SEC-01)', () => {
  // A database- or role-level custom setting (`ALTER DATABASE … SET "app.settings.jwt_secret"`)
  // reaches the reader's session: no read may name a setting outside the readable built-ins,
  // and no column or row may carry the settings of a role.
  const SETTING_READS: readonly string[] = [
    'SHOW ALL',
    'SHOW "app.settings.jwt_secret"',
    'SHOW app.settings.jwt_secret',
    'SHOW "APP.SETTINGS.JWT_SECRET"',
    'SHOW primary_conninfo',
    'SHOW ssl_passphrase_command',
    "SELECT current_setting('app.settings.jwt_secret')",
    "SELECT pg_catalog.current_setting('app.settings.jwt_secret') AS v",
    "SELECT current_setting('app.settings.jwt_secret', true)",
    "SELECT current_setting('app.settings.jwt_secret'::text)",
    "SELECT current_setting('work_mem'::varchar)",
    "SELECT current_setting('primary_conninfo')",
    'SELECT current_setting(n) FROM public.t',
    "SELECT current_setting('app.' || 'x')",
    "SELECT current_setting(lower('APP.X'))",
    "SELECT current_setting(VARIADIC ARRAY['app.x'])",
    "SELECT (SELECT current_setting('app.x'))",
    "WITH s AS (SELECT current_setting('app.x') AS v) SELECT v FROM s",
    "SELECT s.current_setting FROM (SELECT 'app.x'::text AS n) s",
    "SELECT q.current_setting FROM pg_catalog.lower('app.x') q",
    'SELECT rolname, rolconfig FROM pg_catalog.pg_roles',
    'SELECT r.rolconfig FROM pg_catalog.pg_roles r',
    'SELECT pg_catalog.unnest(rolconfig) FROM pg_catalog.pg_roles',
    'SELECT useconfig FROM pg_catalog.pg_user',
    'SELECT * FROM pg_catalog.pg_roles',
    'SELECT r.* FROM pg_catalog.pg_roles r',
    'SELECT row_to_json(r) FROM pg_catalog.pg_roles r',
    'SELECT to_jsonb(pg_roles) FROM pg_catalog.pg_roles',
    'TABLE pg_catalog.pg_roles',
    'SELECT * FROM pg_catalog.pg_user',
    'WITH x AS (SELECT * FROM pg_catalog.pg_roles) SELECT rolname FROM x',
    'SELECT * FROM (SELECT * FROM pg_catalog.pg_roles) s',
    "EXPLAIN SELECT current_setting('app.x')",
    'EXPLAIN SELECT rolconfig FROM pg_catalog.pg_roles',
    // A whole row in any spelling, and joins, are held to the same rule.
    'SELECT r.to_jsonb FROM pg_catalog.pg_roles r',
    'SELECT r.concat FROM pg_catalog.pg_roles r',
    'SELECT pg_catalog.pg_user.row_to_json FROM pg_catalog.pg_user',
    'SELECT s.x FROM (SELECT r.json_agg AS x FROM pg_catalog.pg_roles r) s',
    'SELECT j FROM pg_catalog.pg_roles a JOIN pg_catalog.pg_roles b USING (rolname) AS j',
    'SELECT a.rolname FROM pg_catalog.pg_roles a JOIN pg_catalog.pg_roles b USING (oid, rolconfig)',
    'SELECT a.rolname FROM pg_catalog.pg_roles a NATURAL JOIN pg_catalog.pg_roles b',
    // REV-SEC R-01: a column alias list renames rolconfig (12th) or useconfig (9th) by position.
    'SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x)',
    'SELECT x FROM pg_catalog.pg_roles r(a,b,c,d,e,f,g,h,i,j,k,x) WHERE r.a = current_user',
    'SELECT x FROM pg_catalog.pg_user AS u(a,b,c,d,e,f,g,h,x)',
    'SELECT y FROM (SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x)) s(y)',
    "SELECT count(*) FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x) WHERE x::text LIKE '%secret%'",
    'SELECT j.x FROM (pg_catalog.pg_roles r JOIN pg_catalog.pg_class c ON false) AS j(a,b,c,d,e,f,g,h,i,k,l,x)',
    'WITH w(a) AS (SELECT rolname FROM pg_catalog.pg_roles) SELECT a FROM w',
    'EXPLAIN SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x)',
  ]
  const SETTING_RELATIONS: readonly string[] = [
    "SELECT name, setting FROM pg_catalog.pg_settings WHERE name LIKE 'app.%'",
    'SELECT * FROM pg_settings',
    'SELECT * FROM pg_catalog.pg_file_settings',
    'SELECT * FROM pg_catalog.pg_hba_file_rules',
    'SELECT * FROM pg_catalog.pg_ident_file_mappings',
  ]
  const FUNCTIONS: readonly string[] = [
    'SELECT * FROM pg_catalog.pg_show_all_settings()',
    'SELECT * FROM pg_catalog.pg_show_all_file_settings()',
    "SELECT set_config('app.x', 'y', true)",
    'SELECT * FROM pg_catalog.pg_options_to_table((SELECT setconfig FROM pg_catalog.pg_db_role_setting LIMIT 1))',
  ]

  it.each(SUPPORTED_MAJORS.flatMap((m) => SETTING_READS.map((t) => [m, t] as const)))(
    'refuses on %i: %s',
    (major, text) => {
      expect(admitReadSync(major, text)).toMatchObject({
        ok: false,
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        reason: 'setting',
      })
    },
  )

  it.each(SUPPORTED_MAJORS.flatMap((m) => SETTING_RELATIONS.map((t) => [m, t] as const)))(
    'refuses the settings view on %i: %s',
    (major, text) => {
      expect(admitReadSync(major, text)).toMatchObject({
        ok: false,
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
        reason: 'relation_secret',
      })
    },
  )

  it.each(SUPPORTED_MAJORS.flatMap((m) => FUNCTIONS.map((t) => [m, t] as const)))(
    'refuses the settings function on %i: %s',
    (major, text) => {
      expect(admitReadSync(major, text)).toMatchObject({
        ok: false,
        code: 'QUERY_CONSTRUCT_UNSUPPORTED',
      })
    },
  )

  it('admits readable built-in settings and role reads without their settings', () => {
    for (const major of SUPPORTED_MAJORS) {
      for (const text of [
        'SHOW server_version',
        'SHOW TRANSACTION ISOLATION LEVEL',
        "SELECT current_setting('server_version_num')::int",
        "SELECT pg_catalog.current_setting('Work_Mem', true)",
        "SELECT current_setting('search_path'::text)",
        'SELECT rolname, rolcanlogin FROM pg_catalog.pg_roles',
        'SELECT r.rolname FROM pg_catalog.pg_roles r WHERE r.rolsuper',
        'SELECT count(*) FROM pg_catalog.pg_roles',
        'SELECT * FROM pg_catalog.pg_class LIMIT 1',
      ]) {
        expect(admitReadSync(major, text), `${major}: ${text}`).toMatchObject({ ok: true })
      }
    }
  })

  it('leaves the verify.sql profile as it was, so applied verify texts stay re-verifiable (REV-SEC R-06)', () => {
    // Verify texts that read settings were valid before SEC-01 and may be applied on a target;
    // re-verification and the production baseline's coverage admit them again with this profile.
    for (const major of SUPPORTED_MAJORS) {
      for (const text of [
        "SELECT current_setting('app.settings.flag') = 'on' AS ok",
        "SELECT current_setting('port')::int > 0 AS ok",
        "SELECT count(*) > 0 AS ok FROM pg_catalog.pg_settings WHERE name = 'shared_preload_libraries'",
        "SELECT bool_and(rolconfig IS NULL) AS ok FROM pg_catalog.pg_roles WHERE rolname = 'app'",
        "SELECT current_setting('search_path') <> '' AS ok",
      ]) {
        expect(admitVerifySync(major, text), `${major}: ${text}`).toMatchObject({ ok: true })
        // The same reads through the data-read path are refused.
        const asRead = text.replace(/ AS ok/, ' AS v')
        expect(admitReadSync(major, asRead).ok, `${major}: ${asRead}`).toBe(
          asRead.includes("'search_path'"),
        )
      }
      // The secret catalogs stay refused to both profiles.
      expect(
        admitVerifySync(major, 'SELECT count(*) > 0 AS ok FROM pg_catalog.pg_db_role_setting'),
      ).toMatchObject({ ok: false, reason: 'relation_secret' })
    }
  })
})

describe('columns of system relations that a data read may not see', () => {
  const REFUSED: readonly string[] = [
    'SELECT tgname, tgargs FROM pg_catalog.pg_trigger',
    'SELECT t.tgname FROM pg_catalog.pg_trigger t WHERE t.tgargs IS NOT NULL',
    'SELECT count(*) FROM pg_catalog.pg_trigger ORDER BY max(tgargs)',
    'SELECT * FROM pg_catalog.pg_trigger',
    'TABLE pg_catalog.pg_trigger',
    'SELECT t.* FROM pg_catalog.pg_trigger t',
    'SELECT t FROM pg_catalog.pg_trigger t',
    'SELECT to_jsonb(pg_trigger) FROM pg_catalog.pg_trigger',
    'SELECT t.to_jsonb FROM pg_catalog.pg_trigger t',
    'SELECT pg_catalog.pg_trigger.row_to_json FROM pg_catalog.pg_trigger',
    'SELECT x FROM (SELECT t.json_agg AS x FROM pg_catalog.pg_trigger t) s',
    'SELECT s.v FROM pg_catalog.pg_trigger t, LATERAL (SELECT to_jsonb(t) AS v) s',
    'SELECT * FROM (SELECT * FROM pg_catalog.pg_trigger) s',
    'WITH x AS (SELECT * FROM pg_catalog.pg_trigger) SELECT tgname FROM x',
    'SELECT 1::oid UNION ALL SELECT * FROM pg_catalog.pg_trigger',
    'SELECT * FROM public.a JOIN (public.b CROSS JOIN pg_catalog.pg_trigger) ON true',
    'SELECT j.* FROM (public.a CROSS JOIN pg_catalog.pg_trigger) j',
    'SELECT j FROM (public.a CROSS JOIN pg_catalog.pg_trigger) j',
    'SELECT x FROM pg_catalog.pg_trigger AS t(a, b, c, x)',
    'SELECT j.x FROM (pg_catalog.pg_trigger t CROSS JOIN public.a) AS j(a, x)',
    'SELECT a.oid FROM pg_catalog.pg_trigger a NATURAL JOIN pg_catalog.pg_trigger b',
    'SELECT a.oid FROM pg_catalog.pg_trigger a JOIN pg_catalog.pg_trigger b USING (tgargs)',
    'SELECT pg_get_triggerdef(oid) FROM pg_catalog.pg_trigger',
    'SELECT pg_catalog.pg_get_triggerdef(1::oid, true)',
    'EXPLAIN SELECT tgargs FROM pg_catalog.pg_trigger',
    'SELECT action_statement FROM information_schema.triggers',
    'SELECT * FROM information_schema.triggers',
    'SELECT srvname, srvoptions FROM pg_catalog.pg_foreign_server',
    'SELECT fdwoptions FROM pg_catalog.pg_foreign_data_wrapper',
    'SELECT ftoptions FROM pg_catalog.pg_foreign_table',
    'SELECT o.option_value FROM pg_catalog.pg_foreign_server s, LATERAL pg_catalog.pg_options_to_table(s.srvoptions) AS o(option_name, option_value)',
    'SELECT attmissingval FROM pg_catalog.pg_attribute',
    'SELECT attfdwoptions FROM pg_catalog.pg_attribute',
    'SELECT pid, query FROM pg_catalog.pg_stat_activity',
    'SELECT * FROM pg_catalog.pg_stat_activity',
    "SELECT pid FROM pg_catalog.pg_stat_activity WHERE query LIKE '%x%'",
    'SELECT query FROM pg_catalog.pg_stat_statements',
    'SELECT conninfo FROM pg_catalog.pg_stat_wal_receiver',
  ]
  const RELATIONS: readonly string[] = [
    'SELECT data FROM pg_catalog.pg_largeobject',
    'SELECT option_name FROM information_schema.foreign_server_options',
    'SELECT option_name FROM information_schema.foreign_table_options',
    'SELECT option_name FROM information_schema.foreign_data_wrapper_options',
    'SELECT option_name FROM information_schema.column_options',
    'SELECT srvoptions FROM information_schema._pg_foreign_servers',
  ]
  const ADMITTED: readonly string[] = [
    'SELECT tgname, tgenabled FROM pg_catalog.pg_trigger',
    'SELECT count(*) FROM pg_catalog.pg_trigger',
    'SELECT * FROM (SELECT tgname FROM pg_catalog.pg_trigger) s',
    'SELECT s.*, to_jsonb(s) FROM (SELECT tgname FROM pg_catalog.pg_trigger) s',
    'WITH x(a) AS (SELECT attname FROM pg_catalog.pg_attribute) SELECT * FROM x',
    'SELECT c.*, a.attname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid',
    'SELECT * FROM public.a WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity)',
    'SELECT state, count(*) FROM pg_catalog.pg_stat_activity GROUP BY state',
    'SELECT trigger_name, action_timing FROM information_schema.triggers',
    'SELECT srvname FROM pg_catalog.pg_foreign_server',
    // The names count only beside the system relation.
    'SELECT query, tgargs, conninfo FROM public.notes',
    'SELECT * FROM other.pg_trigger',
    'SELECT * FROM public.triggers',
  ]
  const each = (texts: readonly string[]) =>
    SUPPORTED_MAJORS.flatMap((m) => texts.map((t) => [m, t] as const))

  it.each(each(REFUSED))('refuses on %i: %s', (major, text) => {
    expect(admitReadSync(major, text)).toMatchObject({
      ok: false,
      code: 'QUERY_CONSTRUCT_UNSUPPORTED',
      reason: 'column_secret',
    })
  })

  it.each(each(RELATIONS))('refuses the relation on %i: %s', (major, text) => {
    expect(admitReadSync(major, text)).toMatchObject({ ok: false, reason: 'relation_secret' })
  })

  it.each(each(ADMITTED))('admits on %i: %s', (major, text) => {
    expect(admitReadSync(major, text)).toMatchObject({ ok: true })
  })

  it('says which column to leave out', () => {
    expect(admitReadSync(17, 'SELECT * FROM pg_catalog.pg_stat_activity')).toMatchObject({
      construct: '*: name the columns, without query',
    })
    expect(admitReadSync(17, 'SELECT query FROM pg_catalog.pg_stat_activity')).toMatchObject({
      construct: 'query: not shown to a data read',
    })
  })

  it('leaves the verify.sql profile as it was', () => {
    for (const text of [
      "SELECT pg_get_triggerdef(oid) LIKE '%x%' AS ok FROM pg_catalog.pg_trigger",
      'SELECT bool_and(tgargs IS NOT NULL) AS ok FROM pg_catalog.pg_trigger',
      'SELECT count(*) = 0 AS ok FROM information_schema.foreign_table_options',
    ]) {
      expect(admitVerifySync(17, text)).toMatchObject({ ok: true })
    }
  })
})

describe('grammar per major', () => {
  it('parses PostgreSQL 18 syntax with the 18 grammar only', () => {
    const virtual = 'SELECT 1'
    expect(admitReadSync(18, virtual).ok).toBe(true)
    // JSON_TABLE (17+) is refused as a parse error by 16 and as unsupported by 17 and 18.
    const jsonTable = "SELECT * FROM JSON_TABLE('[]'::jsonb, '$[*]' COLUMNS (a int PATH '$.a')) jt"
    expect(admitReadSync(16, jsonTable)).toMatchObject({ ok: false, code: 'QUERY_PARSE_ERROR' })
    expect(admitReadSync(17, jsonTable)).toMatchObject({
      ok: false,
      code: 'QUERY_CONSTRUCT_UNSUPPORTED',
    })
    expect(admitReadSync(18, jsonTable)).toMatchObject({
      ok: false,
      code: 'QUERY_CONSTRUCT_UNSUPPORTED',
    })
  })
})

describe('whole-row calls on PostgreSQL 18', () => {
  it('refuses the statistics writers reachable as t.pg_restore_relation_stats', () => {
    for (const name of ['pg_restore_relation_stats', 'pg_restore_attribute_stats']) {
      expect(admitReadSync(18, `SELECT t.${name} FROM public.t t`)).toMatchObject({
        ok: false,
        reason: 'function',
        construct: `t.${name}`,
      })
    }
  })
})

describe('relation kinds', () => {
  it('admits tables, partitions, materialized views and sequences, refuses views and foreign tables', () => {
    const relations = [
      { schema: 'public', name: 't' },
      { schema: 'pg_catalog', name: 'pg_roles' },
    ]
    expect(checkRelationKinds(relations, new Map([['public.t', 'r']]))).toBeUndefined()
    expect(checkRelationKinds(relations, new Map([['public.t', 'v']]))).toMatchObject({
      reason: 'relation_kind',
    })
    expect(checkRelationKinds(relations, new Map([['public.t', 'f']]))).toMatchObject({
      reason: 'relation_kind',
    })
    expect(checkRelationKinds(relations, new Map())).toMatchObject({ reason: 'relation_kind' })
  })
})

describe('user code', () => {
  it('refuses any object through which a read runs user code, names the first', () => {
    expect(checkUserCode([])).toBeUndefined()
    expect(checkUserCode(['cast (public.e AS text)', 'index app.ti_expr'])).toMatchObject({
      ok: false,
      code: 'QUERY_CONSTRUCT_UNSUPPORTED',
      reason: 'user_code',
      construct: 'cast (public.e AS text)',
    })
  })
})

describe('verify.sql admission', () => {
  it('admits checks with ok and detail columns only', () => {
    const a = admitVerifySync(
      17,
      "-- check: a\nSELECT count(*) = 1 AS ok FROM pg_catalog.pg_class;\nSELECT true AS ok, 'x' AS detail",
    )
    expect(a).toMatchObject({ ok: true, statements: 2 })
  })

  // verification.md §4.2: a statement form is MIGRATION_STATEMENT_FORBIDDEN, any other
  // refusal of a check file VERIFY_CONSTRUCT_UNSUPPORTED (never the data-read codes).
  const FORBIDDEN = 'MIGRATION_STATEMENT_FORBIDDEN'
  const UNSUPPORTED = 'VERIFY_CONSTRUCT_UNSUPPORTED'
  it.each([
    ['SELECT 1', 'output_columns', UNSUPPORTED],
    ['SELECT true AS ok, 1 AS other', 'output_columns', UNSUPPORTED],
    ['SELECT * FROM pg_catalog.pg_class', 'output_columns', UNSUPPORTED],
    // TABLE x is SELECT * FROM x once parsed: it fails the output columns, not the form.
    ['TABLE pg_catalog.pg_class', 'output_columns', UNSUPPORTED],
    ['SHOW work_mem', 'statement_class', FORBIDDEN],
    ['VALUES (true)', 'statement_class', FORBIDDEN],
    ['EXPLAIN SELECT true AS ok', 'statement_class', FORBIDDEN],
    ['SELECT pg_sleep(1) IS NULL AS ok', 'function', UNSUPPORTED],
    ['SELECT true AS ok FROM pg_catalog.pg_class FOR UPDATE', 'locking_clause', FORBIDDEN],
    ['DELETE FROM public.t', 'statement_class', FORBIDDEN],
  ])('refuses %s', (text, reason, code) => {
    expect(admitVerifySync(17, text)).toMatchObject({ ok: false, reason, code })
  })

  it.each(SUPPORTED_MAJORS)(
    'refuses every statement form with MIGRATION_STATEMENT_FORBIDDEN on PostgreSQL %i',
    (major) => {
      const forms = [
        ['DELETE', 'DELETE FROM public.t'],
        ['INSERT', 'INSERT INTO public.t VALUES (1)'],
        ['UPDATE', 'UPDATE public.t SET x = 1'],
        ['MERGE', 'MERGE INTO public.t USING public.s ON true WHEN MATCHED THEN DELETE'],
        ['SELECT INTO', 'SELECT true AS ok INTO public.t2'],
        ['SELECT INTO TEMP', 'SELECT true AS ok INTO TEMP t2'],
        ['FOR UPDATE', 'SELECT true AS ok FROM public.t FOR UPDATE'],
        ['FOR SHARE', 'SELECT true AS ok FROM public.t FOR SHARE'],
        ['FOR NO KEY UPDATE', 'SELECT true AS ok FROM public.t FOR NO KEY UPDATE SKIP LOCKED'],
        ['DO', 'DO $$ BEGIN PERFORM 1; END $$'],
        ['CALL', 'CALL public.p()'],
        ['SET', 'SET work_mem = 1'],
        ['SET TRANSACTION', 'SET TRANSACTION READ WRITE'],
        ['COPY', 'COPY public.t TO STDOUT'],
        ['CREATE TABLE AS', 'CREATE TABLE public.x AS SELECT true AS ok'],
        ['CREATE TABLE', 'CREATE TABLE public.x (id int)'],
        ['DROP', 'DROP TABLE public.t'],
        ['LISTEN', 'LISTEN c'],
        ['NOTIFY', "NOTIFY c, 'x'"],
        ['PREPARE', 'PREPARE p AS SELECT true AS ok'],
        ['EXECUTE', 'EXECUTE p'],
        ['DECLARE CURSOR', 'DECLARE c CURSOR FOR SELECT true AS ok'],
        ['BEGIN', 'BEGIN'],
        ['COMMIT', 'COMMIT'],
        ['writable CTE', 'WITH d AS (DELETE FROM public.t RETURNING 1) SELECT true AS ok FROM d'],
        ['EXPLAIN ANALYZE', 'EXPLAIN ANALYZE SELECT true AS ok'],
        ['SHOW', 'SHOW work_mem'],
      ] as const
      for (const [label, text] of forms) {
        const admission = admitVerifySync(major, `-- check: c\n${text};`)
        expect(admission, `${label} on ${major}`).toMatchObject({ ok: false, code: FORBIDDEN })
        // The same statement is a refusal of a check file only: the data-read path keeps its codes.
        if (!admission.ok) expect(admission.code, label).not.toMatch(/^QUERY_/)
      }
    },
  )

  it.each(SUPPORTED_MAJORS)(
    'refuses what it cannot classify with VERIFY_CONSTRUCT_UNSUPPORTED on PostgreSQL %i',
    (major) => {
      const unsupported = [
        'SELECT pg_catalog.pg_sleep(1) IS NULL AS ok',
        'SELECT true AS ok FROM t',
        'SELECT true AS ok FROM pg_catalog.pg_authid',
        'SELECT 1 AS n',
        'SELECT true AS ok, 1 AS n',
        "SELECT 'x'::public.mytype IS NOT NULL AS ok",
        'SELECT (',
      ]
      for (const text of unsupported) {
        expect(admitVerifySync(major, text), text).toMatchObject({
          ok: false,
          code: UNSUPPORTED,
        })
      }
      const many = Array.from({ length: 201 }, () => 'SELECT true AS ok').join(';\n')
      expect(admitVerifySync(major, many)).toMatchObject({
        ok: false,
        reason: 'too_many_checks',
        code: UNSUPPORTED,
      })
    },
  )

  it('keeps the data-read codes on the data-read path', () => {
    expect(admitReadSync(17, 'DELETE FROM public.t')).toMatchObject({
      ok: false,
      code: 'QUERY_NOT_READ_ONLY',
    })
    expect(admitReadSync(17, 'SELECT pg_sleep(1)')).toMatchObject({
      ok: false,
      code: 'QUERY_CONSTRUCT_UNSUPPORTED',
    })
  })

  it('admits a declared own function only under its qualified name', () => {
    const text = "SELECT audit.ac1('x') = 'y' AS ok"
    expect(admitVerifySync(17, text)).toMatchObject({ ok: false, reason: 'function' })
    expect(admitVerifySync(17, text, { extraFunctions: new Set(['audit.ac1']) })).toMatchObject({
      ok: true,
    })
    expect(
      admitVerifySync(17, "SELECT other.ac1('x') = 'y' AS ok", {
        extraFunctions: new Set(['audit.ac1']),
      }),
    ).toMatchObject({ ok: false, reason: 'function' })
  })

  it('requires qualified relations unless the profile allows unqualified ones', () => {
    expect(admitVerifySync(17, 'SELECT count(*) > 0 AS ok FROM t')).toMatchObject({
      ok: false,
      reason: 'relation_unqualified',
    })
    expect(
      admitVerifySync(17, 'SELECT count(*) > 0 AS ok FROM t', { unqualifiedRelations: true }),
    ).toMatchObject({ ok: true })
  })
})

describe('names of common table expressions', () => {
  /** [statement, the relations it reads]; `session.int.test.ts` compares generated ones with PostgreSQL. */
  const SCOPES: readonly (readonly [string, readonly string[]])[] = [
    ['WITH a AS (SELECT true AS ok) SELECT ok FROM a', []],
    ['WITH a AS (SELECT true AS ok), b AS (SELECT ok FROM a) SELECT ok FROM b', []],
    ['WITH b AS (SELECT ok FROM a), a AS (SELECT true AS ok) SELECT ok FROM b', ['a']],
    ['WITH a AS (SELECT ok FROM a) SELECT ok FROM a', ['a']],
    ['WITH RECURSIVE a AS (SELECT true AS ok UNION SELECT ok FROM a) SELECT ok FROM a', []],
    ['WITH RECURSIVE b AS (SELECT ok FROM a), a AS (SELECT true AS ok) SELECT ok FROM b', []],
    ['WITH a AS (SELECT true AS ok) SELECT ok FROM (SELECT ok FROM a) s', []],
    ['WITH a AS (SELECT true AS ok) SELECT ok FROM a UNION SELECT ok FROM a', []],
    ['(WITH a AS (SELECT true AS ok) SELECT ok FROM a) UNION SELECT ok FROM a', ['a']],
    ['SELECT s.ok FROM (WITH a AS (SELECT true AS ok) SELECT ok FROM a) s, a', ['a']],
    ['SELECT EXISTS (WITH a AS (SELECT true AS ok) SELECT ok FROM a) AS ok FROM a', ['a']],
    ['WITH a AS (SELECT true AS ok) SELECT ok FROM public.a', ['public.a']],
  ]

  it.each(SUPPORTED_MAJORS.flatMap((m) => SCOPES.map((s) => [m, ...s] as const)))(
    'follow the scope of their WITH on %i: %s',
    (major, text, relations) => {
      const verify = admitVerifySync(major, `SELECT EXISTS (${text}) AS ok`, {
        unqualifiedRelations: true,
      })
      expect(verify).toMatchObject({
        ok: true,
        relations: relations.map((r) => {
          const [name, schema = null] = r.split('.').reverse()
          return { schema, name }
        }),
      })
      const read = admitReadSync(major, text)
      if (relations.includes('a')) {
        expect(read).toMatchObject({ ok: false, reason: 'relation_unqualified' })
      } else {
        expect(read).toMatchObject({ ok: true })
      }
    },
  )
})

describe('long statements', () => {
  it.each(SUPPORTED_MAJORS)('of one deep expression are admitted as before on %i', (major) => {
    expect(admitReadSync(major, `SELECT ${'1+'.repeat(1_800)}1`)).toMatchObject({ ok: true })
  })
})

describe('the arms of a set operation', () => {
  it.each(SUPPORTED_MAJORS)('are held to the rules of a plain SELECT on %i', (major) => {
    for (const [text, reason] of [
      ['SELECT 1 INTO x UNION SELECT 2', 'select_into'],
      ['(SELECT id FROM public.t FOR UPDATE) UNION ALL SELECT 2', 'locking_clause'],
      [
        'SELECT 1 UNION ALL (SELECT 2 UNION ALL (SELECT id FROM public.t FOR SHARE))',
        'locking_clause',
      ],
    ] as const) {
      expect(admitReadSync(major, text), text).toMatchObject({
        ok: false,
        code: 'QUERY_NOT_READ_ONLY',
        reason,
      })
    }
  })
})
