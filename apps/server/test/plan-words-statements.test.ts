import { planSummary } from '@exponetdb/application'
import type { Queryable } from '@exponetdb/control-store'
import { droppedObjects, statementAnalysis } from '@exponetdb/migrations-engine'
import type { PlanRecord } from '@exponetdb/operations'
import { analyzeMigrationSql, loadParser } from '@exponetdb/postgres/parser'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * The approval words of a migration from real SQL: the parser and the engine's own analysis, not a
 * hand-written one. The class of a whole plan is only its worst one, so a DELETE beside a DROP
 * INDEX or a DO block must still be said, and nothing here may read as harmless.
 */
const nameless = { query: async () => ({ rows: [] }) } as unknown as Queryable

async function summaryOf(sql: string) {
  const analysis = analyzeMigrationSql(17, sql)
  if (!analysis.ok) throw new Error('does not parse')
  const statements = analysis.statements.map((s) => statementAnalysis(s))
  const classes = statements.map((s) => s.compatibility as string)
  const order = ['additive', 'potentially_breaking', 'data_rewrite', 'destructive', 'unknown']
  const worst = classes.reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a), 'additive')
  const summary = await planSummary(nameless, {
    planId: 'pln_01M969TV2ZSQF76DTK1NA6PF2X',
    kind: 'migration.apply',
    body: {
      subject: { targetPath: 'demo/app/production', tier: 'prod' },
      content: {
        migrations: [{ name: 'm' }],
        execution: { mode: 'transactional' },
        facts: { evidence: 'present' },
      },
      analysis: {
        perMigration: [
          {
            destructive: droppedObjects(analysis.statements),
            statements,
            rewriteRisk: [],
            rollback: { available: true, declaredSafety: 'safe' },
          },
        ],
        summary: { compatibility: worst, lockSeverity: 'low' },
      },
    },
  } as unknown as PlanRecord)
  const say = (part: { sentence: string; facts: readonly { name: string; value: string }[] }) =>
    part.sentence.replace(
      /\{(\w+)\}/g,
      (_, name: string) => part.facts.find((f) => f.name === name)?.value ?? '?',
    )
  return {
    sentence: say(summary),
    dangers: (summary.risks ?? []).filter((r) => r.severity === 'danger').map(say),
    warnings: (summary.risks ?? []).filter((r) => r.severity === 'warning').map(say),
    possible: summary.wayBack?.possible,
  }
}

describe('the approval words of real SQL', () => {
  beforeAll(async () => {
    await loadParser(17)
  })

  it.each([
    ['DELETE FROM public.users; DROP INDEX public.i;', 'DELETE on public.users'],
    [
      'TRUNCATE public.users; ALTER TABLE public.users DROP CONSTRAINT c;',
      'TRUNCATE on public.users',
    ],
    ['DROP TABLE public.a; DELETE FROM public.users;', 'DELETE on public.users'],
    ['DO $$ BEGIN PERFORM 1; END $$; DELETE FROM public.users;', 'DELETE on public.users'],
    ['ALTER TABLE public.a DROP COLUMN x; TRUNCATE public.a;', 'TRUNCATE on public.a'],
    ['ALTER TABLE public.a DROP COLUMN x; DELETE FROM public.a;', 'DELETE on public.a'],
    [
      'ALTER TABLE public.a DROP COLUMN x; ALTER TABLE public.a DETACH PARTITION public.p;',
      'ALTER TABLE DETACH PARTITION on public.a and public.p',
    ],
    [
      'WITH d AS (DELETE FROM public.a RETURNING *) INSERT INTO public.b SELECT * FROM d;',
      'INSERT WITH DELETE on public.b and public.a',
    ],
    ['EXPLAIN ANALYZE DELETE FROM public.a;', 'EXPLAIN ANALYZE WITH DELETE on public.a'],
    ['DROP TABLE public."x, table public.users";', 'table "public.x, table public.users"'],
    [
      'MERGE INTO public.a USING public.b ON a.id = b.id WHEN MATCHED THEN DELETE;',
      'MERGE WITH DELETE on public.a',
    ],
    ['ALTER TABLE public.users DROP COLUMN email;', 'column public.users.email'],
    ['DROP TABLE public.a;', 'table public.a'],
  ])('says every deletion: %s', async (sql, named) => {
    const said = await summaryOf(sql)
    expect(said.dangers.filter((d) => d.includes('for good')).join()).toContain(named)
    expect(said.possible).toBe('partly')
  })

  it.each(['DO $$ BEGIN DELETE FROM public.users; END $$;'])(
    'never promises a way back for what it cannot read: %s',
    async (sql) => {
      const said = await summaryOf(sql)
      expect(said.dangers[0]).toContain('cannot tell what these statements do')
      expect(said.possible).toBe('partly')
    },
  )

  it.each([
    ['GRANT SELECT ON public.users TO anon;', 'GRANT'],
    ['ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;', 'ROW SECURITY OFF on public.users'],
    ['DROP POLICY p ON public.users;', 'DROP POLICY on public.users'],
    ['GRANT admins TO app;', 'GRANT'],
    [
      "CREATE FUNCTION public.f() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';",
      'SECURITY DEFINER',
    ],
    ['ALTER VIEW public.v SET (security_invoker = off);', 'VIEW SECURITY on public.v'],
    [
      'CREATE OR REPLACE VIEW public.v WITH (security_invoker = false) AS SELECT 1;',
      'VIEW SECURITY',
    ],
    ['ALTER TABLE public.users OWNER TO app;', 'OWNER on public.users'],
  ])('says that access changes: %s', async (sql, named) => {
    const said = await summaryOf(sql)
    expect(said.dangers.find((d) => d.startsWith('Changes who may read'))).toContain(named)
  })

  it.each([
    'UPDATE public.a SET x = 1;',
    'EXPLAIN (ANALYZE) UPDATE public.a SET x = 1;',
    'INSERT INTO public.a (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET x = 1;',
  ])('never promises that overwritten values come back: %s', async (sql) => {
    const said = await summaryOf(sql)
    expect(said.warnings.join()).toContain('Changes rows that are already there')
    expect(said.warnings.join()).not.toContain('old structure')
    expect(said.possible).toBe('partly')
  })

  it.each([
    ['INSERT INTO public.a SELECT public.purge();', 'does not look into'],
    ['CREATE TABLE public.z AS SELECT purge();', 'does not look into'],
    ['CREATE RULE r AS ON INSERT TO public.a DO INSTEAD DELETE FROM public.b;', 'Creates a rule'],
    ['CREATE OR REPLACE VIEW public.v AS SELECT 1;', 'Security options'],
    [
      'ALTER TABLE public.a DROP COLUMN x, ALTER COLUMN y TYPE int USING 0;',
      'May change rows that are already there',
    ],
  ])('says what a statement can do beyond its verb: %s', async (sql, said) => {
    expect((await summaryOf(sql)).warnings.join()).toContain(said)
  })

  it('does not warn of the built-in functions of an ordinary insert', async () => {
    const said = await summaryOf(
      'INSERT INTO public.a (id, at) SELECT gen_random_uuid(), now() FROM public.b;',
    )
    expect(said.warnings).toEqual([])
  })

  it.each(['DROP VIEW public.v CASCADE;', 'TRUNCATE public.a CASCADE;'])(
    'says that a cascade takes more along: %s',
    async (sql) => {
      const said = await summaryOf(sql)
      expect(said.dangers.join()).toContain('Also removes or empties everything that depends on it')
      expect(said.possible).toBe('partly')
    },
  )

  it('an ordinary addition raises no alarm', async () => {
    const said = await summaryOf('ALTER TABLE public.users ADD COLUMN note text;')
    expect(said).toMatchObject({ dangers: [], warnings: [], possible: 'yes' })
    expect(said.sentence).toBe(
      'Change the database demo/app/production with prepared steps (migrations): m. What they do: change the structure of public.users (ALTER TABLE).',
    )
  })
})
