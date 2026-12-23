import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrationWorld, type World } from './world.ts'

/**
 * VC-030, the wiring (the review of group F): the planner reads the target's validated
 * `CHECK (column IS NOT NULL)` constraints and hands them to the lint, so the documented recipe
 * passes; without one, `unsafe_not_null` is raised on a table over the size threshold.
 */
const pg = serverFor(17)
let w: World

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_pnn', pg)
}, 240_000)

afterAll(async () => {
  await w?.close()
})

describe('SET NOT NULL against the target catalog (VC-030)', () => {
  const lintRules = (plan: { body: Record<string, unknown> }) =>
    (
      plan.body['analysis'] as { perMigration: { lint: { rule: string }[] }[] }
    ).perMigration.flatMap((m) => m.lint.map((l) => l.rule))

  it('raises unsafe_not_null without a validated CHECK and not with one', async () => {
    const t = await w.registerTarget('pnn-a', 'nonprod')
    const base = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id: base,
              name: 'base',
              up: "CREATE TABLE public.pnn (id int, note text);\nINSERT INTO public.pnn VALUES (1, 'a'), (2, 'b');\n",
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const setNotNull = () =>
      w.plan(t, {
        bundles: [
          w.bundle({
            name: 'not-null',
            up: 'ALTER TABLE public.pnn ALTER COLUMN note SET NOT NULL;\n',
            declared: 'potentially_breaking',
            dependsOn: [base],
          }),
        ],
        // Any table of a few pages is "large" here.
        lint: { sizeThreshold: { bytes: 1000, rows: 1 } },
      })
    expect(lintRules(await setNotNull())).toContain('unsafe_not_null')
    const c = await superuserClient(pg, t.database)
    try {
      await c.query(
        'ALTER TABLE public.pnn ADD CONSTRAINT pnn_note_nn CHECK (note IS NOT NULL) NOT VALID',
      )
      // Not validated yet: no proof.
      expect(lintRules(await setNotNull())).toContain('unsafe_not_null')
      await c.query('ALTER TABLE public.pnn VALIDATE CONSTRAINT pnn_note_nn')
    } finally {
      await c.end()
    }
    expect(lintRules(await setNotNull())).not.toContain('unsafe_not_null')
  })

  it('weighs a partitioned table with the rows of its partitions together', async () => {
    const t = await w.registerTarget('pnn-parts', 'nonprod')
    const base = w.ulid()
    const parts = `CREATE TABLE public.parts (id int, note text) PARTITION BY RANGE (id);
CREATE TABLE public.parts_a PARTITION OF public.parts FOR VALUES FROM (0) TO (10000);
CREATE TABLE public.parts_b PARTITION OF public.parts FOR VALUES FROM (10000) TO (20000);
INSERT INTO public.parts SELECT i, 'a' FROM generate_series(0, 19999) AS i;
`
    expect(
      await w.apply(
        await w.plan(t, { bundles: [w.bundle({ id: base, name: 'parts', up: parts })] }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const c = await superuserClient(pg, t.database)
    try {
      await c.query('ANALYZE public.parts_a, public.parts_b')
    } finally {
      await c.end()
    }
    const found = async (up: string, rows: number) =>
      lintRules(
        await w.plan(t, {
          bundles: [
            w.bundle({
              name: 'on-parts',
              up,
              declared: 'potentially_breaking',
              dependsOn: [base],
            }),
          ],
          lint: { sizeThreshold: { bytes: 1_000_000_000, rows } },
        }),
      )
    const notNull = 'ALTER TABLE public.parts ALTER COLUMN note SET NOT NULL;\n'
    // Each partition holds 10,000 rows, the table 20,000.
    expect(await found(notNull, 15_000)).toContain('unsafe_not_null')
    expect(await found(notNull, 25_000)).not.toContain('unsafe_not_null')
    const index = 'CREATE INDEX parts_id ON public.parts (id);\n'
    expect(await found(index, 15_000)).toContain('create_index_without_concurrently')
    expect(await found(index, 25_000)).not.toContain('create_index_without_concurrently')
  })
})
