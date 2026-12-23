import { StatementAdviceSchema } from '@exponetdb/contracts'
import { sha256Hex } from '@exponetdb/kernel/hash'
import type { TargetRecord } from '@exponetdb/registry'
import { runAsSuperuser, serverFor, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Harness } from '../../registry/test/harness.ts'
import { statementAdvice } from '../src/index.ts'
import { statementTarget, type WrittenDelta, writeSample } from './statement-target.ts'

/**
 * Proposals on real tables (performance.md §2.2), on every supported major:
 * the SQL of a proposal runs as it is, PostgreSQL then uses the index for the
 * statement, the proposal is gone, and the way back takes the index away.
 * What a statement cost is written, because no test can wait seven days.
 */
const NOW = Date.now()

const SETUP = [
  'CREATE TABLE public.orders (id bigint PRIMARY KEY, customer_id bigint NOT NULL, status text NOT NULL, paid boolean, note text, email varchar(200), created_at timestamptz NOT NULL)',
  `INSERT INTO public.orders SELECT g, g % 5000, 's' || g % 5, g % 2 = 0, repeat('n', 40), 'User' || g || '@example.test', timestamptz '2026-01-01' + g * interval '1 minute' FROM generate_series(1, 60000) g`,
  'CREATE TABLE public.customers (id bigint PRIMARY KEY, name text)',
  `INSERT INTO public.customers SELECT g, 'c' || g FROM generate_series(1, 5000) g`,
  'CREATE SCHEMA "Odd ""one"""',
  'CREATE TABLE "Odd ""one"""."Sel;ect" ("a b" int, "c""d" int, pad text)',
  `INSERT INTO "Odd ""one"""."Sel;ect" SELECT g, g, repeat('x', 60) FROM generate_series(1, 30000) g`,
  'CREATE SCHEMA twin',
  'CREATE TABLE twin.customers (id bigint)',
  'CREATE TABLE public.parts (id bigint, day date NOT NULL, ref bigint, pad text) PARTITION BY RANGE (day)',
  `CREATE TABLE public.parts_a PARTITION OF public.parts FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`,
  `INSERT INTO public.parts SELECT g, '2026-03-01', g, repeat('p', 60) FROM generate_series(1, 30000) g`,
  'ALTER TABLE public.parts ENABLE ROW LEVEL SECURITY',
  'CREATE TABLE public.parent (v bigint)',
  'CREATE TABLE public.child () INHERITS (public.parent)',
  'CREATE VIEW public.open_orders AS SELECT * FROM public.orders WHERE paid',
  // The counters of the inserts reach the statistics before ANALYZE clears them.
  'SELECT pg_stat_force_next_flush()',
  'ANALYZE',
]

describe.each([16, 17, 18] as const)('proposals for a statement on PostgreSQL %i', (major) => {
  const server = serverFor(major)
  let h: Harness
  let target: TargetRecord
  let database = ''
  let next = 1000

  beforeAll(async () => {
    const made = await statementTarget(`exdb_it_advice_${major}`, server, 'advice', SETUP)
    h = made.h
    target = made.target
    database = made.databaseName
    await writeSample(h, target, NOW - 6 * 86_400_000, [])
  }, 300_000)

  afterAll(async () => {
    await h?.close()
  })

  const deps = () => ({
    store: h.serve,
    connector: h.serveConnector,
    installationId: h.db.installationId,
  })

  /** Advice for a text that ran 1,000 times and read 900 pages a call, unless said otherwise. */
  async function ask(text: string, over: Partial<WrittenDelta> = {}) {
    const queryId = String(next++)
    await writeSample(h, target, NOW - next * 1000, [
      {
        key: `sha256:${sha256Hex(`${queryId}/app`)}`,
        queryId,
        role: 'app',
        calls: 1000,
        ms: 500_000,
        rows: 12_000,
        blocks: 900_000,
        ...over,
        text,
      },
    ])
    return StatementAdviceSchema.parse(await statementAdvice(deps(), target, { queryId }, NOW))
  }

  const plan = (sql: string) =>
    withSuperuser(server, database, async (c) =>
      JSON.stringify((await c.query(`EXPLAIN (FORMAT JSON) ${sql}`)).rows),
    )

  const TEXT =
    'SELECT * FROM public.orders o WHERE o.customer_id = $1 ORDER BY o.created_at DESC LIMIT $2'
  const RUN = TEXT.replace('$1', '7').replace('$2', '10')

  it('proposes an index PostgreSQL then uses, and a way back that removes it', async () => {
    const advice = await ask(TEXT)
    expect(advice.source).toBe('live')
    expect(advice.measured).toMatchObject({ calls: 1000, meanTimeMs: 500, rowsPerCall: 12 })
    expect(advice.proposals).toHaveLength(1)
    const p = advice.proposals[0]
    expect(p).toMatchObject({
      rule: 'missing_index',
      confidence: 'likely',
      object: 'public.orders',
      evidence: { columns: 'customer_id, created_at', pagesPerCall: 900 },
      sql: expect.stringMatching(
        /^CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_customer_id_created_at_desc_[0-9a-f]{8}_idx"\n {2}ON "public"\."orders" \("customer_id", "created_at" DESC\);$/,
      ),
    })
    expect(await plan(RUN)).not.toContain('orders_customer_id_created_at_desc_')
    await runAsSuperuser(server, database, [String(p?.sql)])
    expect(await plan(RUN)).toContain('orders_customer_id_created_at_desc_')
    const after = await ask(TEXT)
    expect(after.proposals).toEqual([])
    expect(after.notes.map((n) => n.code)).toEqual(['index_exists'])
    await runAsSuperuser(server, database, [String(p?.rollbackSql)])
    expect((await ask(TEXT)).proposals).toHaveLength(1)
  })

  it('proposes an index on the expression of the condition', async () => {
    const text = 'SELECT id FROM orders WHERE lower(email) = $1'
    const p = (await ask(text)).proposals[0]
    expect(p).toMatchObject({ rule: 'expression_index', confidence: 'likely' })
    await runAsSuperuser(server, database, [String(p?.sql)])
    expect(await plan(text.replace('$1', "'user7@example.test'"))).toContain('orders_email_lower_')
    expect((await ask(text)).notes.map((n) => n.code)).toEqual(['index_exists'])
    await runAsSuperuser(server, database, [String(p?.rollbackSql)])
  })

  it('quotes names that look like SQL', async () => {
    const p = (await ask('DELETE FROM "Odd ""one"""."Sel;ect" WHERE "a b" = $1 AND "c""d" > $2'))
      .proposals[0]
    expect(p?.sql).toContain('ON "Odd ""one"""."Sel;ect" ("a b", "c""d")')
    await runAsSuperuser(server, database, [String(p?.sql), String(p?.rollbackSql)])
  })

  it('says why there is no proposal', async () => {
    const codes = async (text: string, over?: Partial<WrittenDelta>) => {
      const a = await ask(text, over)
      expect(a.proposals, text).toEqual([])
      return a.notes.map((n) => n.code)
    }
    expect(await codes('SELECT * FROM public.orders WHERE id = $1')).toEqual(['index_exists'])
    expect(await codes('DELETE FROM orders WHERE status = $1', { rows: 12_000_000 })).toEqual([
      'reads_most_rows',
    ])
    expect(await codes(TEXT, { blocks: 4000 })).toEqual(['reads_little'])
    expect(await codes(TEXT, { ms: 900 })).toContain('little_time')
    expect(await codes('SELECT * FROM customers WHERE name = $1')).toEqual(['table_unresolved'])
    expect(await codes('SELECT * FROM public.customers WHERE name = $1')).toEqual(['small_table'])
    expect(await codes('SELECT * FROM open_orders WHERE status = $1')).toEqual(['table_unresolved'])
    expect(await codes('SELECT * FROM gone WHERE status = $1')).toEqual(['table_unresolved'])
    expect(await codes('SELECT count(*) FROM orders')).toEqual(['no_usable_condition'])
    expect(await codes('SELECT * FROM orders WHERE paid = $1')).toEqual(['no_usable_condition'])
    expect(await codes('SELECT * FROM orders WHERE email = $1 OR note = $2')).toEqual([
      'or_condition',
    ])
    expect(await codes('SELECT $1')).toEqual(['statement_unsupported'])
    expect(await codes('SELECT * FROM orders WHERE (status = $1')).toEqual(['text_unavailable'])
    expect(await codes('<summary>', { redacted: true })).toEqual(['text_unavailable'])
    expect(await codes('SELECT * FROM pg_catalog.pg_class WHERE relname = $1')).toEqual([
      'table_unresolved',
    ])
    const system = await ask('SELECT * FROM pg_class WHERE relname = $1')
    expect(system.notes.map((n) => n.message)).toEqual([
      expect.stringContaining('PostgreSQL itself'),
    ])
    expect(await codes('SELECT * FROM parent WHERE v = $1')).toEqual(['table_unresolved'])
  })

  it('makes no draft for a partitioned table and says that row security hides conditions', async () => {
    const a = await ask('SELECT * FROM public.parts WHERE ref = $1')
    expect(a.proposals[0]).toMatchObject({
      rule: 'missing_index',
      confidence: 'possible',
      sql: null,
      rollbackSql: null,
    })
    expect(a.notes.map((n) => n.code)).toEqual(['row_security'])
  })

  it('proposes an earlier automatic analyze for a table that changed a lot', async () => {
    await runAsSuperuser(server, database, [
      'CREATE TABLE public.churn (id bigint PRIMARY KEY, v int, pad text)',
      // Held off while the test runs; the server's own setting must not decide it.
      'ALTER TABLE public.churn SET (autovacuum_enabled = false)',
      `INSERT INTO public.churn SELECT g, g, repeat('x', 60) FROM generate_series(1, 30000) g`,
      'ANALYZE public.churn',
      'UPDATE public.churn SET v = v + 1',
      'SELECT pg_stat_force_next_flush()',
    ])
    const off = await ask('SELECT * FROM churn WHERE id = $1')
    expect(off.proposals.map((p) => [p.rule, p.sql])).toEqual([
      ['stale_statistics', null],
      ['dead_rows', null],
    ])
    // The thresholds keep the run away; the proposals are about the scale factor.
    await runAsSuperuser(server, database, [
      'ALTER TABLE public.churn SET (autovacuum_enabled = true, autovacuum_vacuum_threshold = 2000000000, autovacuum_analyze_threshold = 2000000000)',
    ])
    const a = await ask('SELECT * FROM churn WHERE id = $1')
    expect(a.proposals.map((p) => p.rule)).toEqual(['stale_statistics', 'dead_rows'])
    for (const p of a.proposals) {
      await runAsSuperuser(server, database, [String(p.sql), String(p.rollbackSql)])
    }
  })
  it('finds the schema of a name beside names that many schemas have', async () => {
    await runAsSuperuser(server, database, [
      `DO $$ BEGIN FOR i IN 1..120 LOOP
         EXECUTE format('CREATE SCHEMA many_%s', i); EXECUTE format('CREATE TABLE many_%s.aa (id bigint, v bigint)', i);
       END LOOP; END $$`,
      'CREATE TABLE many_1.bb (id bigint, v bigint)',
      'CREATE TABLE many_2.bb (id bigint, v bigint)',
      'CREATE TABLE many_3.cc (id bigint, v bigint)',
    ])
    const a = await ask(
      'SELECT * FROM aa JOIN bb ON aa.id = bb.id JOIN cc ON cc.id = bb.id WHERE bb.v = $1',
    )
    expect(a.proposals).toEqual([])
    expect(a.notes.map((n) => [n.object, n.code])).toEqual([
      ['many_3.cc', 'small_table'],
      ['aa', 'table_unresolved'],
      ['bb', 'table_unresolved'],
    ])
  })

  it('reads partial indexes, other orders and long texts from the catalog', async () => {
    await runAsSuperuser(server, database, [
      'CREATE INDEX part_idx ON public.orders (created_at) WHERE paid IS NULL',
      'CREATE INDEX pattern_idx ON public.orders (note text_pattern_ops)',
    ])
    const part = await ask(
      'SELECT * FROM orders WHERE paid IS NULL ORDER BY created_at DESC LIMIT $1',
    )
    expect([part.proposals, part.notes.map((n) => n.code)]).toEqual([[], ['partial_index']])
    expect((await ask('SELECT * FROM orders WHERE note = $1')).notes.map((n) => n.code)).toEqual([
      'index_exists',
    ])
    const sorted = await ask('SELECT * FROM orders ORDER BY note LIMIT $1')
    expect(sorted.proposals.map((p) => p.rule)).toEqual(['missing_index'])
    expect(sorted.proposals[0]?.price.join(' ')).toContain('cannot be indexed (note)')
    const bounded = await ask('SELECT * FROM orders WHERE email = $1')
    expect(bounded.proposals[0]?.price.join(' ')).not.toContain('cannot be indexed')
    await runAsSuperuser(server, database, ['DROP INDEX part_idx', 'DROP INDEX pattern_idx'])
  })

  it.runIf(major === 18)('proposes no index on a column that is computed on reading', async () => {
    await runAsSuperuser(server, database, [
      'ALTER TABLE public.orders ADD COLUMN twice bigint GENERATED ALWAYS AS (customer_id * 2) VIRTUAL',
    ])
    const a = await ask('SELECT * FROM orders WHERE twice = $1')
    expect([a.proposals, a.notes.map((n) => n.code)]).toEqual([[], ['no_usable_condition']])
    await runAsSuperuser(server, database, [
      'ALTER TABLE public.orders ADD COLUMN shown text GENERATED ALWAYS AS (upper(note)) VIRTUAL',
    ])
    const lower = await ask('SELECT * FROM orders WHERE lower(shown) = $1')
    expect(lower.proposals.map((p) => [p.rule, p.sql])).toEqual([['function_on_column', null]])
  })
  it('reads another collation as no fitting index, and an invalid index as none', async () => {
    await runAsSuperuser(server, database, [
      'CREATE INDEX other_collation ON public.orders (note COLLATE "C")',
    ])
    const text = 'SELECT * FROM orders WHERE note = $1'
    expect((await ask(text)).proposals.map((p) => p.rule)).toEqual(['missing_index'])
    await runAsSuperuser(server, database, [
      'DROP INDEX other_collation',
      'CREATE INDEX broken ON public.orders (note)',
      "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.broken'::regclass",
    ])
    expect((await ask(text)).proposals[0]?.remediation).toContain('invalid index broken')
    await runAsSuperuser(server, database, ['DROP INDEX public.broken'])
  })

  it('proposes for a sign-in with a join the index PostgreSQL uses', async () => {
    const text =
      'SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id WHERE lower(o.email) = $1'
    const p = (await ask(text)).proposals.find((x) => x.rule === 'expression_index')
    expect(p?.sql).toContain('(lower("email"));')
    await runAsSuperuser(server, database, [String(p?.sql)])
    expect(await plan(text.replace('$1', "'user7@example.test'"))).toContain('orders_email_lower_')
    await runAsSuperuser(server, database, [String(p?.rollbackSql)])
  })
  it('knows for which casts of a value PostgreSQL still uses an index', async () => {
    await runAsSuperuser(server, database, [
      'CREATE INDEX by_customer ON public.orders (customer_id)',
    ])
    for (const [cast, used] of [
      ['int4', true],
      ['int8', true],
      ['numeric', false],
      ['float8', false],
    ] as const) {
      const text = `SELECT * FROM orders WHERE customer_id = $1::${cast}`
      expect((await plan(text.replace('$1', "'7'"))).includes('by_customer'), cast).toBe(used)
      expect((await ask(text)).notes.map((n) => n.code)[0], cast).toBe(
        used ? 'index_exists' : 'value_converted',
      )
    }
    await runAsSuperuser(server, database, ['DROP INDEX by_customer'])
  })
})
