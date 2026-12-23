import type { Queryable } from '@exponetdb/control-store'
import type { TargetRecord } from '@exponetdb/registry'
import { dropDatabase, matrix, runAsSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { open, prepareDatabase } from '../../postgres/test/targets.ts'
import type { AdvisorRule, RuleEnv } from '../src/advisors/catalog.ts'
import { ADVISOR_RULES } from '../src/index.ts'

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

    const run = async (id: string, include: string[] | null = null) => {
      const session = await open(server, database, 'observer')
      try {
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
