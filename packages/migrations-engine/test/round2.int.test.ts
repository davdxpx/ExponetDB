import type { PlanRecord } from '@exponetdb/operations'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { failureKindOf, lintProject } from '../src/index.ts'
import { DEFAULTS, migrationWorld, type Target, type World } from './world.ts'

/**
 * Maturation round 2 (walkthrough UXT-5) on PostgreSQL 17: validation names an execution role
 * alias the target does not resolve (N1); two bundles applied on staging that touch one table are
 * promoted to production together in staging's order, without a dependsOn their checksums can no
 * longer take (N4); and the lock behind a production approval is named (N8).
 */
const pg = serverFor(17)
let w: World
let staging: Target
let production: Target

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_round2', pg)
  staging = await w.registerTarget('r2-stg', 'nonprod')
  production = await w.registerTarget('r2-prd', 'prod', 'r2-stg')
}, 240_000)

afterAll(async () => {
  await w?.close()
})

interface Lint {
  rule: string
  blocking: boolean
  message: string
}
const lints = (p: PlanRecord) =>
  (
    p.body['analysis'] as unknown as { perMigration: { migrationId: string; lint: Lint[] }[] }
  ).perMigration.flatMap((m) => m.lint)
const facts = (p: PlanRecord) => (p.body['content'] as { facts: Record<string, unknown> }).facts
const items = (p: PlanRecord) =>
  (p.body['content'] as { migrations: { migrationId: string }[] }).migrations.map(
    (i) => i.migrationId,
  )
const ruleOf = (p: PlanRecord, id: string) =>
  (p.body['policy'] as { rules: { id: string; result: string; message: string }[] }).rules.find(
    (r) => r.id === id,
  )

describe('migration_validate and an unknown execution role alias (UXT-5 N1)', () => {
  it('reports the plan finding execution_role with the aliases the target resolves', async () => {
    const bundle = w.bundle({ name: 'add-order-note', up: 'SELECT 1;\n', verify: null })
    const projectId = staging.record.projectId
    const unknown = await lintProject(
      w.h.serve,
      projectId,
      { bundles: [bundle], defaults: { ...DEFAULTS, role: 'app_migrator' } },
      ['owner'],
    )
    const findings = unknown.bundles[0]?.findings ?? []
    expect(findings.find((f) => f.rule === 'execution_role')).toMatchObject({
      level: 'error',
      blocking: true,
      file: 'migration.yaml',
      message:
        'Execution role alias app_migrator is not resolved on this target (unmapped_alias). Known aliases: owner.',
    })
    // A resolved alias, and the project lint without a target, report nothing of the kind.
    for (const aliases of [['owner'], undefined]) {
      const known = await lintProject(
        w.h.serve,
        projectId,
        { bundles: [bundle], defaults: DEFAULTS },
        aliases,
      )
      expect(known.bundles[0]?.findings.some((f) => f.rule === 'execution_role')).toBe(false)
    }
    // The plan on the same target denies exactly this alias (the finding validate now reports).
    const plan = await w.plan(staging, {
      bundles: [bundle],
      defaults: { ...DEFAULTS, role: 'app_migrator' },
    })
    expect(plan.decision).toBe('deny')
    expect(lints(plan).some((l) => l.rule === 'execution_role' && l.blocking)).toBe(true)
  })
})

describe('two bundles applied on staging that touch one table (UXT-5 N4, N8)', () => {
  it('promotes them together in the order staging applied them, and names the lock', async () => {
    const tableId = w.ulid()
    const table = w.bundle({
      id: tableId,
      name: 'add-customers',
      up: 'CREATE TABLE public.customers (id bigint PRIMARY KEY);\nGRANT SELECT ON public.customers TO PUBLIC;\n',
      verify: "SELECT to_regclass('public.customers') IS NOT NULL AS ok;\n",
    })
    expect(await w.apply(await w.plan(staging, { bundles: [table] }))).toMatchObject({
      state: 'succeeded',
    })
    expect(await w.apply(await w.plan(production, { migrationIds: [tableId] }))).toMatchObject({
      state: 'succeeded',
    })
    // Two bundles, no dependsOn between them; the graph order is by id (vip first), staging
    // applies them the other way round.
    const vipId = w.ulid()
    const tagId = w.ulid()
    const column = (id: string, name: string, col: string) =>
      w.bundle({
        id,
        name,
        up: `ALTER TABLE public.customers ADD COLUMN ${col} text;\n`,
        verify: `SELECT count(*) = 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'customers' AND column_name = '${col}';\n`,
        dependsOn: [tableId],
      })
    const vip = column(vipId, 'add-customer-vip', 'vip')
    const tag = column(tagId, 'add-customer-tag', 'tag')
    // Planned together where nothing fixes their order, they still overlap (staging: a warning).
    const together = await w.plan(staging, { bundles: [vip, tag] })
    expect(lints(together).filter((l) => l.rule === 'parallel_object_overlap')).toHaveLength(2)
    for (const b of [tag, vip]) {
      expect(await w.apply(await w.plan(staging, { bundles: [b] }))).toMatchObject({
        state: 'succeeded',
      })
    }

    const promoted = await w.plan(production, { migrationIds: [vipId, tagId] })
    // N4: no finding asks for a dependsOn the applied manifests cannot take; staging's order.
    expect(lints(promoted).some((l) => l.rule === 'parallel_object_overlap')).toBe(false)
    expect(ruleOf(promoted, 'migration.lint-errors')?.result).toBe('pass')
    expect(items(promoted)).toEqual([tagId, vipId])
    expect(promoted.decision).not.toBe('deny')
    // N8: the production approval names the statement, the lock and why.
    expect(facts(promoted)).toMatchObject({
      lockSeverity: 'high',
      lockDetail: {
        migrationId: tagId,
        statement: 1,
        mode: 'ACCESS EXCLUSIVE',
        on: 'public.customers',
        duration: 'brief',
      },
    })
    expect(ruleOf(promoted, 'migration.lock-risk')?.message).toBe(
      `Lock severity high: statement 1 of ${tagId} takes ACCESS EXCLUSIVE on public.customers (brief: a catalog change, no rewrite or scan). Even a brief ACCESS EXCLUSIVE lock waits behind open transactions and blocks every read and write of the table while it waits, up to the bundle's lockTimeout.`,
    )
    // The production run follows that order on PostgreSQL. The approval itself is a person's;
    // here the same plan is made without the migration rules and applied.
    w.setRules('registry-only')
    try {
      const run = await w.apply(await w.plan(production, { migrationIds: [vipId, tagId] }))
      expect(run.state).toBe('succeeded')
    } finally {
      w.setRules('all')
    }
    const c = await superuserClient(pg, production.database)
    try {
      const { rows } = await c.query(
        `SELECT migration_id FROM exponetdb.schema_migrations
          WHERE migration_id = ANY($1::text[]) ORDER BY applied_seq`,
        [[vipId, tagId]],
      )
      expect(rows.map((r) => r.migration_id)).toEqual([tagId, vipId])
    } finally {
      await c.end()
    }
  })

  it('keeps the overlap when only one of the two is applied on the evidence target', async () => {
    const oneId = w.ulid()
    const twoId = w.ulid()
    const add = (id: string, col: string) =>
      w.bundle({
        id,
        name: `add-${col}`,
        up: `ALTER TABLE public.customers ADD COLUMN ${col} int;\n`,
        verify: null,
      })
    expect(await w.apply(await w.plan(staging, { bundles: [add(oneId, 'one')] }))).toMatchObject({
      state: 'succeeded',
    })
    const p = await w.plan(production, {
      bundles: [add(twoId, 'two')],
      migrationIds: [oneId, twoId],
    })
    expect(lints(p).filter((l) => l.rule === 'parallel_object_overlap')).toHaveLength(2)
    expect(p.decision).toBe('deny')
  })
})

describe('the failure kind of what PostgreSQL reports (UXT-1 N-02)', () => {
  it('records a missing table as a definition error and a bad cast as a data error, never transient', async () => {
    const t = await w.registerTarget('r2-kinds', 'nonprod')
    const seedId = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id: seedId,
              name: 'seed-kinds',
              up: "CREATE TABLE public.kinds (v text);\nGRANT SELECT ON public.kinds TO PUBLIC;\nINSERT INTO public.kinds VALUES ('x');\n",
              verify: null,
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const failed = async (name: string, up: string) => {
      const op = await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({ name, up, verify: null, declared: 'data_rewrite', dependsOn: [seedId] }),
          ],
        }),
      )
      expect(op).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
      const { rows } = await w.h.worker.query(
        'test.round2.sqlstate',
        'SELECT sqlstate FROM migrations.operation_migrations WHERE operation_id = $1',
        [op.operationId],
      )
      return rows[0]?.textOrNull('sqlstate') ?? null
    }
    const undefinedTable = await failed(
      'add-refund-reason',
      'ALTER TABLE public.refunds ADD COLUMN reason text;\n',
    )
    expect(undefinedTable).toBe('42P01')
    expect(failureKindOf(undefinedTable)).toBe('definition')
    const cast = await failed(
      'cast-kinds',
      'ALTER TABLE public.kinds ALTER COLUMN v TYPE int USING v::int;\n',
    )
    expect(cast).toBe('22P02')
    expect(failureKindOf(cast)).toBe('data')
  })
})
