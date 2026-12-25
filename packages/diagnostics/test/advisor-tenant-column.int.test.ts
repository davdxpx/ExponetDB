import { AdvisorRunSchema } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import type { TargetRecord } from '@exponetdb/registry'
import { dropDatabase, matrix, runAsSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { open, prepareDatabase } from '../../postgres/test/targets.ts'
import { type AdvisorRule, RULE_FINDING_CAP, type RuleEnv } from '../src/advisors/catalog.ts'
import { ADVISOR_RULES, diagnosticLimits } from '../src/index.ts'

/** The rule `tenant_column_without_rls` and its neighbour on real PostgreSQL (performance.md §4). */
const rule = (id: string) =>
  ADVISOR_RULES.find((r) => r.id === id) as unknown as AdvisorRule<unknown>

const held = (name: string, more = '') => [
  `CREATE TABLE app.${name} (id integer, office uuid${more})`,
  `ALTER TABLE app.${name} ENABLE ROW LEVEL SECURITY`,
  `CREATE POLICY own ON app.${name} USING (office = current_setting('app.office', true)::uuid)`,
]

describe.each(matrix().map((server) => ({ major: server.major, server })))(
  'a table whose neighbours are held by a column, on PostgreSQL $major',
  ({ server }) => {
    let database: string
    beforeAll(async () => {
      database = await prepareDatabase(server, `tenant_col_${server.major}`)
      await runAsSuperuser(server, database, [
        'CREATE SCHEMA app',
        ...['one', 'two', 'three'].flatMap((t) => held(t)),
        // The column alone, in a table nobody else may use.
        'CREATE TABLE app."Open" (id integer, office uuid)',
        // Has the warning about its grants already.
        'CREATE TABLE app.granted (id integer, office uuid)',
        'GRANT SELECT ON app.granted TO PUBLIC',
        // Another type, no such column, a view: nothing to compare.
        'CREATE TABLE app.other_type (id integer, office text)',
        'CREATE TABLE app.plain (id integer)',
        'CREATE VIEW app.seen AS SELECT * FROM app.one',
        // A partition is judged by its parent.
        `CREATE TABLE app.log (id integer, office uuid) PARTITION BY LIST (id)`,
        'CREATE TABLE app.log_1 PARTITION OF app.log FOR VALUES IN (1)',
        'ALTER TABLE app.log ENABLE ROW LEVEL SECURITY',
        "CREATE POLICY own ON app.log USING (office = current_setting('app.office', true)::uuid)",
      ])
    }, 120_000)
    afterAll(() => dropDatabase(server, database))

    const run = async (id: string, include: string[] | null = null, name = database) => {
      const session = await open(server, name, 'observer')
      try {
        // As the advisors run: a statement has five seconds.
        await diagnosticLimits(session)
        const env: RuleEnv = {
          session,
          store: {} as Queryable,
          target: {} as TargetRecord,
          include,
          exclude: [],
          nowMs: 0,
        }
        const result = await rule(id).facts(env)
        if ('skipped' in result) throw new Error(result.skipped)
        return rule(id).evaluate(result.facts, env)
      } finally {
        await session.close()
      }
    }

    it('proposes it with the reason, and only where no other rule asks for the same', async () => {
      const found = await run('tenant_column_without_rls')
      expect(found).toEqual([
        expect.objectContaining({
          level: 'info',
          object: 'table app."Open"',
          draft: 'none',
          evidence: {
            columns: 'office',
            columnCount: 1,
            tablesWithPolicyOnIt: 4,
            tablesWithIt: 6,
          },
        }),
      ])
      expect(found[0]?.message).toContain('is not known')
      const granted = await run('rls_disabled_with_grants')
      expect(granted.map((f) => f.object)).toEqual(['table app.granted'])
    })

    it('leaves out schemas that are not managed', async () => {
      expect(await run('tenant_column_without_rls', ['public'])).toEqual([])
    })

    it('names every column in question, and leaves out children and what no policy refers to', async () => {
      await runAsSuperuser(server, database, [
        'CREATE SCHEMA soft',
        ...['a', 'b', 'c'].flatMap((t) => [
          `CREATE TABLE soft.${t} (id integer, shop integer, deleted_at date)`,
          `ALTER TABLE soft.${t} ENABLE ROW LEVEL SECURITY`,
          `CREATE POLICY own ON soft.${t} USING (shop = 1 AND deleted_at IS NULL)`,
        ]),
        'CREATE TABLE soft.t (id integer, shop integer, deleted_at date)',
        'CREATE TABLE soft.child () INHERITS (soft.a)',
      ])
      const found = await run('tenant_column_without_rls', ['soft'])
      expect(found.map((f) => [f.object, f.evidence['columns']])).toEqual([
        ['table soft.t', 'deleted_at, shop'],
      ])
      await runAsSuperuser(server, database, ['DROP SCHEMA soft CASCADE'])
    })

    it('keeps many columns with long names within the contract', async () => {
      const names = Array.from({ length: 7 }, (_, i) => `${i}${'"'.repeat(62)}`)
      const ident = (n: string) => `"${n.replaceAll('"', '""')}"`
      const columns = names.map((n) => `${ident(n)} integer`).join(', ')
      await runAsSuperuser(server, database, [
        'CREATE SCHEMA long',
        ...['a', 'b', 'c'].flatMap((t) => [
          `CREATE TABLE long.${t} (${columns})`,
          `ALTER TABLE long.${t} ENABLE ROW LEVEL SECURITY`,
          `CREATE POLICY own ON long.${t} USING (${names.map((n) => `${ident(n)} = 1`).join(' AND ')})`,
        ]),
        `CREATE TABLE long.t (${columns})`,
      ])
      const [found, ...more] = await run('tenant_column_without_rls', ['long'])
      expect(more).toEqual([])
      expect(found?.evidence).toMatchObject({ columnCount: 7, tablesWithPolicyOnIt: 3 })
      expect(AdvisorRunSchema.shape.findings.element.safeParse(found).error).toBeUndefined()
      await runAsSuperuser(server, database, ['DROP SCHEMA long CASCADE'])
    })

    it('proposes a table with grants on columns only, and none of an extension', async () => {
      await runAsSuperuser(server, database, [
        'CREATE TABLE app.by_column (id integer, office uuid)',
        'GRANT SELECT (id) ON app.by_column TO PUBLIC',
        'CREATE TABLE app.of_extension (id integer, office uuid)',
        'CREATE EXTENSION IF NOT EXISTS pgcrypto',
        'ALTER EXTENSION pgcrypto ADD TABLE app.of_extension',
        // As many more with a policy, so that it stays the custom.
        ...['four', 'five'].flatMap((t) => held(t)),
      ])
      const found = await run('tenant_column_without_rls')
      expect(found.map((f) => f.object)).toEqual(['table app."Open"', 'table app.by_column'])
      await runAsSuperuser(server, database, [
        'ALTER EXTENSION pgcrypto DROP TABLE app.of_extension',
        'DROP TABLE app.by_column, app.of_extension, app.four, app.five',
      ])
    })

    it('answers for many wide tables, and stops at the cap', async () => {
      const wide = Array.from({ length: 1000 }, (_, i) => `c${i} integer`).join(', ')
      const make = (from: number, to: number, protect: boolean) =>
        `DO $$ BEGIN FOR i IN ${from}..${to} LOOP
           EXECUTE format('CREATE TABLE wide.t%s (shop integer, ${wide})', i);
           ${
             protect
               ? `EXECUTE format('ALTER TABLE wide.t%s ENABLE ROW LEVEL SECURITY', i);
                  EXECUTE format('CREATE POLICY own ON wide.t%s USING (shop = 1)', i);`
               : ''
           }
         END LOOP; END $$`
      await runAsSuperuser(server, database, [
        'CREATE SCHEMA wide',
        make(1, RULE_FINDING_CAP + 10, true),
        make(1001, 1001 + RULE_FINDING_CAP, false),
      ])
      const found = await run('tenant_column_without_rls', ['wide'])
      expect(found.length).toBe(RULE_FINDING_CAP)
      expect(found[0]?.evidence).toMatchObject({ columns: 'shop', columnCount: 1 })
      await runAsSuperuser(server, database, ['DROP SCHEMA wide CASCADE'])
    }, 120_000)

    it('answers for thousands of tables before the catalog is analyzed', async () => {
      // Its own transactions: one holds only so many locks.
      const make = (from: number, protect: boolean) =>
        `DO $$ BEGIN FOR i IN ${from}..${from + 499} LOOP
           EXECUTE format('CREATE TABLE many.t%s (shop integer, office integer, unit integer)', i);
           ${
             protect
               ? `EXECUTE format('ALTER TABLE many.t%s ENABLE ROW LEVEL SECURITY', i);
                  EXECUTE format('CREATE POLICY own ON many.t%s USING (shop = 1 AND office = 1 AND unit = 1)', i);`
               : ''
           }
         END LOOP; END $$`
      const other = await prepareDatabase(server, `tenant_many_${server.major}`)
      try {
        await runAsSuperuser(server, other, ['CREATE SCHEMA many'])
        for (let i = 0; i < 24; i++) {
          await runAsSuperuser(server, other, [make(i * 500, i < 13)])
        }
        const found = await run('tenant_column_without_rls', ['many'], other)
        expect(found.length).toBe(RULE_FINDING_CAP)
        expect(found[0]?.evidence).toMatchObject({
          columns: 'office, shop, unit',
          tablesWithPolicyOnIt: 6500,
          tablesWithIt: 12_000,
        })
      } finally {
        await dropDatabase(server, other)
      }
    }, 120_000)

    it('takes only a column that policies of most tables refer to', async () => {
      // `id` is in every table and in no policy. Two more without protection: 4 of 8 are no custom.
      await runAsSuperuser(server, database, [
        'CREATE TABLE app.free_1 (office uuid)',
        'CREATE TABLE app.free_2 (office uuid)',
      ])
      expect(await run('tenant_column_without_rls')).toEqual([])
      // A policy counts only while row security is on.
      await runAsSuperuser(server, database, [
        'DROP TABLE app.free_1, app.free_2',
        'ALTER TABLE app.one DISABLE ROW LEVEL SECURITY',
        'ALTER TABLE app.two DISABLE ROW LEVEL SECURITY',
      ])
      expect(await run('tenant_column_without_rls')).toEqual([])
    })
  },
)
