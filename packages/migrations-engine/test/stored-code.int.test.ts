import type { PlanRecord } from '@exponetdb/operations'
import { runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { planMigrationRollback } from '../src/index.ts'
import { migrationWorld, type Target, type World } from './world.ts'

/** A plan reads the code the target keeps, and says which of it a statement sets off. */
describe('the class of a plan with the code of the target', () => {
  const pg = serverFor(17)
  let w: World
  let t: Target
  let baseId = ''

  beforeAll(async () => {
    w = await migrationWorld('exdb_it_mig_code', pg)
    t = await w.registerTarget('code', 'nonprod')
    baseId = w.ulid()
    const op = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id: baseId,
            name: 'base',
            declared: 'potentially_breaking',
            up: `CREATE TABLE public.stock (id bigint, note text);
CREATE TABLE public.orders (id bigint, updated_at timestamptz);
CREATE TABLE public.returns (id bigint);
CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE FUNCTION public.restock() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE public.stock SET note = 'back' WHERE id = NEW.id; RETURN NEW; END $$;
CREATE TRIGGER touch BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION public.touch();
CREATE TRIGGER restock BEFORE INSERT ON public.returns FOR EACH ROW EXECUTE FUNCTION public.restock();
`,
          }),
        ],
      }),
    )
    expect(op).toMatchObject({ state: 'succeeded' })
  }, 240_000)

  afterAll(async () => {
    await w?.close()
  })

  const judged = (p: PlanRecord) => ({
    compatibility: (p.body['content'] as { facts: { compatibility: string } }).facts.compatibility,
    findings: (
      p.body['analysis'] as {
        perMigration: { lint: { rule: string; blocking: boolean; message: string }[] }[]
      }
    ).perMigration.flatMap((m) => m.lint.filter((l) => l.rule === 'runs_existing_code')),
  })
  const planOf = (up: string) =>
    w.plan(t, { bundles: [w.bundle({ name: 'rows', up, dependsOn: [baseId] })] })

  it('keeps rows additive where the trigger only sets a column', async () => {
    const p = await planOf('INSERT INTO orders (id) VALUES (1);\n')
    expect(judged(p)).toEqual({ compatibility: 'additive', findings: [] })
  })

  it('counts rows as unknown where the trigger changes others, and names it', async () => {
    const p = await planOf('INSERT INTO returns (id) VALUES (1);\n')
    expect(judged(p)).toMatchObject({
      compatibility: 'unknown',
      findings: [
        {
          blocking: false,
          message: expect.stringContaining('trigger restock of public.returns'),
        },
      ],
    })
    expect(p.decision).toBe('allow')
  })

  it('judges the way back by it too', async () => {
    const back = async (name: string, down: string) => {
      const id = w.ulid()
      const op = await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id,
              name,
              up: `CREATE TABLE public.${name} (id bigint);\n`,
              down,
              dependsOn: [baseId],
            }),
          ],
        }),
      )
      expect(op).toMatchObject({ state: 'succeeded' })
      const p = await w.h.serve.transaction('test.rollback.plan', (tx) =>
        planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, id),
      )
      return (p.body['content'] as { facts: { compatibility: string } }).facts.compatibility
    }
    expect(await back('one', 'INSERT INTO orders (id) VALUES (1);\n')).toBe('additive')
    expect(await back('two', 'INSERT INTO returns (id) VALUES (1);\n')).toBe('unknown')
  })

  it('reads what is there when the plan is made', async () => {
    await runAsSuperuser(pg, t.database, ['ALTER TABLE public.returns DISABLE TRIGGER restock'])
    // Enabled again by anyone, it runs: a disabled trigger still counts.
    expect(judged(await planOf('INSERT INTO returns (id) VALUES (1);\n')).compatibility).toBe(
      'unknown',
    )
  })
})
