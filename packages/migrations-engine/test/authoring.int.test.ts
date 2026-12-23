import { buildProblem } from '@exponetdb/contracts'
import type { PlanRecord } from '@exponetdb/operations'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { discardBundle, discardedIds, ledgerSummaryOf, type MigrationError } from '../src/index.ts'
import { DEFAULTS, migrationWorld, type Target, type World } from './world.ts'

/**
 * The developer's authoring flow of the maturation walkthrough UXT-1 (findings F-02, F-03 and
 * F-12), on PostgreSQL 17: a staging plan already says what production will refuse; a GRANT in a
 * dependent bundle planned together with the table bundle clears `table_without_grant`; a lock
 * on a table the same transaction created is not a lock risk; a lineage mismatch names the
 * migrations production lacks.
 */
const pg = serverFor(17)
let w: World
let staging: Target
let production: Target

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_authoring', pg)
  staging = await w.registerTarget('au-stg', 'nonprod')
  production = await w.registerTarget('au-prd', 'prod', 'au-stg')
}, 240_000)

afterAll(async () => {
  await w?.close()
})

interface Lint {
  rule: string
  level: string
  blocking: boolean
  blocksProduction?: boolean
  escalatedFrom?: string
  message: string
}
const analysis = (p: PlanRecord) =>
  p.body['analysis'] as unknown as {
    perMigration: { migrationId: string; lint: Lint[]; lockSeverity: string }[]
    summary: { blockingLints: number; productionBlockingLints?: number; lockSeverity: string }
  }
const lint = (p: PlanRecord, rule: string) =>
  analysis(p)
    .perMigration.flatMap((m) => m.lint)
    .find((l) => l.rule === rule)
const facts = (p: PlanRecord) => (p.body['content'] as { facts: Record<string, unknown> }).facts
const ruleOf = (p: PlanRecord, id: string) =>
  (
    p.body['policy'] as {
      rules: { id: string; result: string; message: string; remediation?: string }[]
    }
  ).rules.find((r) => r.id === id)

const verifyTable = (t: string) => `SELECT to_regclass('public.${t}') IS NOT NULL AS ok;\n`

describe('lint on the way from staging to production (F-02, F-03)', () => {
  it('warns on staging, refuses on production, and honors the GRANT of a dependent bundle', async () => {
    const tableId = w.ulid()
    const table = w.bundle({
      id: tableId,
      name: 'add-invoices',
      up: 'CREATE TABLE public.invoices (id bigint PRIMARY KEY);\n',
      verify: verifyTable('invoices'),
    })
    // Staging: allowed, but the plan says production will refuse it.
    const onStaging = await w.plan(staging, { bundles: [table] })
    expect(onStaging.decision).toBe('allow')
    expect(lint(onStaging, 'table_without_grant')).toMatchObject({
      level: 'warn',
      blocking: false,
      blocksProduction: true,
    })
    expect(facts(onStaging)).toMatchObject({ blockingFindings: 0, productionBlockingFindings: 1 })
    expect(analysis(onStaging).summary.productionBlockingLints).toBe(1)
    expect(ruleOf(onStaging, 'migration.lint-errors')?.message).toContain(
      'will block the production plan',
    )
    expect(await w.apply(onStaging)).toMatchObject({ state: 'succeeded' })

    // Production: denied, the finding is an error and the rule names it.
    const denied = await w.plan(production, { migrationIds: [tableId] })
    expect(denied.decision).toBe('deny')
    expect(lint(denied, 'table_without_grant')).toMatchObject({
      level: 'error',
      blocking: true,
      blocksProduction: true,
      escalatedFrom: 'warn',
    })
    expect(facts(denied)).toMatchObject({ blockingRules: ['table_without_grant'] })
    expect(ruleOf(denied, 'migration.lint-errors')?.message).toContain('table_without_grant')

    // The fix forward: a dependent GRANT bundle, applied on staging, planned with the table.
    const grantId = w.ulid()
    const grant = w.bundle({
      id: grantId,
      name: 'grant-invoices',
      up: 'GRANT SELECT ON public.invoices TO PUBLIC;\n',
      verify: verifyTable('invoices'),
      dependsOn: [tableId],
    })
    expect(await w.apply(await w.plan(staging, { bundles: [grant] }))).toMatchObject({
      state: 'succeeded',
    })
    const both = await w.plan(production, { migrationIds: [tableId, grantId] })
    expect(lint(both, 'table_without_grant')).toBeUndefined()
    expect(ruleOf(both, 'migration.lint-errors')?.result).toBe('pass')
    expect(both.decision).not.toBe('deny')
  })
})

describe('lock severity and lineage on production (F-12)', () => {
  it('does not call an index on a new table a lock risk', async () => {
    const t = await w.registerTarget('au-lock', 'nonprod')
    const p = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'add-payments',
          up: 'CREATE TABLE public.payments (id bigint PRIMARY KEY, invoice bigint);\nCREATE INDEX payments_invoice ON public.payments (invoice);\nGRANT SELECT ON public.payments TO PUBLIC;\n',
          verify: verifyTable('payments'),
        }),
      ],
    })
    expect(['none', 'low', 'medium']).toContain(analysis(p).summary.lockSeverity)
    expect(facts(p)['lockSeverity']).toBe(analysis(p).summary.lockSeverity)
  })

  it('names the migration production lacks', async () => {
    const stg = await w.registerTarget('au-l-stg', 'nonprod')
    const prd = await w.registerTarget('au-l-prd', 'prod', 'au-l-stg')
    const onlyStagingId = w.ulid()
    const onlyStaging = w.bundle({
      id: onlyStagingId,
      name: 'staging-only',
      up: 'CREATE TABLE public.experiment (id int PRIMARY KEY);\nGRANT SELECT ON public.experiment TO PUBLIC;\n',
      verify: verifyTable('experiment'),
    })
    expect(await w.apply(await w.plan(stg, { bundles: [onlyStaging] }))).toMatchObject({
      state: 'succeeded',
    })
    const nextId = w.ulid()
    const next = w.bundle({
      id: nextId,
      name: 'add-notes',
      up: 'CREATE TABLE public.notes (id int PRIMARY KEY);\nGRANT SELECT ON public.notes TO PUBLIC;\n',
      verify: verifyTable('notes'),
    })
    expect(await w.apply(await w.plan(stg, { bundles: [next] }))).toMatchObject({
      state: 'succeeded',
    })
    const p = await w.plan(prd, { migrationIds: [nextId] })
    expect(facts(p)).toMatchObject({
      lineage: 'mismatch',
      lineageDifference: { missingHere: [onlyStagingId], onlyHere: [] },
    })
    const r = ruleOf(p, 'migration.fingerprint-lineage')
    expect(r?.message).toContain(`not on production: ${onlyStagingId}`)
  })
})

describe('a bundle that needs a plan of its own', () => {
  it('is named, with what else the plan holds', async () => {
    const t = await w.registerTarget('au-alone', 'nonprod')
    const base = w.ulid()
    const index = w.ulid()
    const refused = w.plan(t, {
      bundles: [
        w.bundle({ id: base, name: 'logs', up: 'CREATE TABLE public.logs (id int);\n' }),
        w.bundle({
          id: index,
          name: 'logs-index',
          up: 'CREATE INDEX CONCURRENTLY logs_id ON public.logs (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
    })
    const error = await refused.catch((e: unknown) => e)
    // As REST and MCP build the answer: details outside the contract would end as INTERNAL.
    const problem = buildProblem('MIGRATION_LINT_BLOCKED', {
      requestId: 'req_01KA0000000000000000000000' as never,
      details: (error as MigrationError).details as never,
    })
    expect(problem.ok && problem.value.details).toEqual({
      findings: [
        {
          rule: 'nontransactional_not_alone',
          level: 'error',
          message: `${index} (logs-index) is not transactional and is planned alone. This plan also has ${base} (logs): plan and apply what it depends on first, the rest after it.`,
        },
      ],
    })
  })
})

describe('a failed statement explained without row values (F-09, REV-MIG P1-2)', () => {
  const CANARY = 'cnry7Qx-s3cr3t'
  // Everything the Control Store keeps about the operation, as text.
  const stored = async (operationId: string) => {
    const { rows } = await w.h.worker.query(
      'test.authoring.stored',
      `SELECT coalesce((SELECT json_agg(m)::text FROM migrations.operation_migrations m
                         WHERE m.operation_id = $1), '')
              || coalesce((SELECT json_agg(e)::text FROM operations.operation_events e
                            WHERE e.operation_id = $1), '')
              || coalesce((SELECT row_to_json(o)::text FROM operations.operations o
                            WHERE o.operation_id = $1), '')
              || coalesce((SELECT json_agg(a.event)::text FROM audit.audit_events a
                            WHERE (a.event::jsonb) -> 'refs' ->> 'operationId' = $1), '') AS all`,
      [operationId],
    )
    return rows[0]?.text('all') ?? ''
  }

  it('keeps only the condition of a failing cast and of a RAISE, never the canary row value', async () => {
    const t = await w.registerTarget('au-canary', 'nonprod')
    const seedId = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id: seedId,
              name: 'creds',
              up: `CREATE TABLE public.creds (v text);\nGRANT SELECT ON public.creds TO PUBLIC;\nINSERT INTO public.creds VALUES ('${CANARY}');\n`,
              verify: verifyTable('creds'),
              declared: 'data_rewrite',
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const cast = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            name: 'cast-creds',
            up: 'ALTER TABLE public.creds ALTER COLUMN v TYPE int USING v::int;\n',
            verify: verifyTable('creds'),
            declared: 'data_rewrite',
            dependsOn: [seedId],
          }),
        ],
      }),
    )
    expect(cast).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    const raise = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            name: 'raise-creds',
            up: "DO $$ BEGIN RAISE EXCEPTION 'dump %', (SELECT string_agg(v, ' | ') FROM public.creds); END $$;\n",
            verify: verifyTable('creds'),
            declared: 'data_rewrite',
            dependsOn: [seedId],
          }),
        ],
      }),
    )
    expect(raise).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    for (const [op, condition] of [
      [cast, 'invalid_text_representation'],
      [raise, 'raise_exception'],
    ] as const) {
      const text = await stored(op.operationId)
      expect(text.length).toBeGreaterThan(0)
      expect(text).not.toContain(CANARY)
      expect(text).not.toContain('cnry7Qx')
      const { rows } = await w.h.worker.query(
        'test.authoring.progress',
        'SELECT gate FROM migrations.operation_migrations WHERE operation_id = $1',
        [op.operationId],
      )
      expect(rows[0]?.json('gate')).toEqual({ failure: { condition } })
    }
  })
})

describe('discarding a pending bundle (F-10, F-13)', () => {
  const discard = (migrationId: string, reason: string | null = 'never needed') =>
    w.h.serve.transaction('test.authoring.discard', (tx) =>
      discardBundle(tx, {
        projectId: staging.record.projectId,
        migrationId,
        identityId: w.a.identityId,
        reason,
      }),
    )
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e as { code: string; details?: Record<string, unknown> },
    )

  it('discards a failed bundle once, refuses to plan it again, and revives it with a new revision', async () => {
    const id = w.ulid()
    const broken = w.bundle({
      id,
      name: 'bad-totals',
      up: 'CREATE TABLE public.totals (id int PRIMARY KEY);\nGRANT SELECT ON public.totals TO PUBLIC;\nINSERT INTO public.no_such_table VALUES (1);\n',
      verify: verifyTable('totals'),
      declared: 'data_rewrite',
    })
    expect(await w.apply(await w.plan(staging, { bundles: [broken] }))).toMatchObject({
      state: 'failed',
    })
    expect(await discard(id)).toMatchObject({ migrationId: id, revision: 1, status: 'discarded' })
    expect(await discard(id)).toMatchObject({ status: 'unchanged', revision: 1 })
    expect(await discardedIds(w.h.serve, staging.record.projectId)).toContain(id)
    const refused = await refusal(w.plan(staging, { migrationIds: [id] }))
    expect(refused?.code).toBe('VALIDATION_FAILED')
    expect(JSON.stringify(refused?.details)).toContain('bundle_discarded')
    // The fix of F-13: the same id with corrected files is revision 2, pending and plannable.
    const fixed = w.bundle({
      id,
      name: 'bad-totals',
      up: 'CREATE TABLE public.totals (id int PRIMARY KEY);\nGRANT SELECT ON public.totals TO PUBLIC;\n',
      verify: verifyTable('totals'),
    })
    const p = await w.plan(staging, { bundles: [fixed] })
    expect(
      (p.body['content'] as { migrations: { revision: number }[] }).migrations[0]?.revision,
    ).toBe(2)
    expect(await discardedIds(w.h.serve, staging.record.projectId)).not.toContain(id)
    expect(await w.apply(p)).toMatchObject({ state: 'succeeded' })
  })

  it('refuses a bundle applied on a target, one an active plan names, and one another bundle needs', async () => {
    const appliedId = w.ulid()
    expect(
      await w.apply(
        await w.plan(staging, {
          bundles: [
            w.bundle({
              id: appliedId,
              name: 'kept',
              up: 'CREATE TABLE public.kept (id int PRIMARY KEY);\nGRANT SELECT ON public.kept TO PUBLIC;\n',
              verify: verifyTable('kept'),
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    expect(await refusal(discard(appliedId))).toMatchObject({
      code: 'MIGRATION_BUNDLE_NOT_DISCARDABLE',
      details: { reason: 'applied', targetIds: [staging.record.targetId] },
    })

    const plannedId = w.ulid()
    const planned = await w.plan(staging, {
      bundles: [
        w.bundle({
          id: plannedId,
          name: 'planned',
          up: 'CREATE TABLE public.planned (id int PRIMARY KEY);\nGRANT SELECT ON public.planned TO PUBLIC;\n',
          verify: verifyTable('planned'),
        }),
      ],
    })
    expect(await refusal(discard(plannedId))).toMatchObject({
      code: 'MIGRATION_BUNDLE_NOT_DISCARDABLE',
      details: { reason: 'in_use', planIds: [planned.planId] },
    })

    const baseId = w.ulid()
    const childId = w.ulid()
    await w.h.serve.transaction('test.authoring.ingest', async (tx) => {
      const { ingestBundles } = await import('../src/index.ts')
      await ingestBundles(tx, {
        projectId: staging.record.projectId,
        bundles: [
          w.bundle({
            id: baseId,
            name: 'base',
            up: 'CREATE TABLE public.base_x (id int PRIMARY KEY);\nGRANT SELECT ON public.base_x TO PUBLIC;\n',
            verify: verifyTable('base_x'),
          }),
          w.bundle({
            id: childId,
            name: 'child',
            up: 'ALTER TABLE public.base_x ADD COLUMN note text;\n',
            verify: verifyTable('base_x'),
            dependsOn: [baseId],
          }),
        ],
        defaults: DEFAULTS,
        identityId: w.a.identityId,
      })
    })
    expect(await refusal(discard(baseId))).toMatchObject({
      code: 'MIGRATION_BUNDLE_NOT_DISCARDABLE',
      details: { reason: 'dependents', migrationIds: [childId] },
    })
    // Discarding the dependent first, then the base, works; nothing was applied anywhere.
    expect(await discard(childId, null)).toMatchObject({ status: 'discarded' })
    expect(await discard(baseId)).toMatchObject({ status: 'discarded' })
  })

  it('keeps discards append-only for every login', async () => {
    const { rows } = await w.h.serve.query(
      'test.authoring.discards',
      'SELECT count(*)::int AS n FROM migrations.bundle_discards',
      [],
    )
    expect(rows[0]?.int('n')).toBeGreaterThan(0)
    const update = await w.h.serve
      .query(
        'test.authoring.discards.update',
        'UPDATE migrations.bundle_discards SET reason = NULL',
        [],
      )
      .then(
        () => 'updated',
        () => 'refused',
      )
    expect(update).toBe('refused')
  })
})

describe('discard against partial applies and concurrent plans (REV-MIG P2-1, P2-2)', () => {
  const discard = (projectId: string, migrationId: string) =>
    w.h.serve.transaction('test.authoring.discard2', (tx) =>
      discardBundle(tx, { projectId, migrationId, identityId: w.a.identityId, reason: null }),
    )

  it('refuses to discard a non-transactional bundle that stopped part-way', async () => {
    const t = await w.registerTarget('au-partial', 'nonprod')
    const baseId = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id: baseId,
              name: 'rows',
              up: 'CREATE TABLE public.rows (id int);\nGRANT SELECT ON public.rows TO PUBLIC;\n',
              verify: verifyTable('rows'),
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const id = w.ulid()
    const p = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'rows-partial',
          up: 'CREATE TABLE public.rows_side (id int);\nCREATE INDEX CONCURRENTLY rows_id_idx ON public.rows (id);\n',
          transactional: false,
          dependsOn: [baseId],
        }),
      ],
    })
    // An older snapshot: CONCURRENTLY times out after statement 0 took effect.
    const holder = await superuserClient(pg, t.database)
    try {
      await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await holder.query('SELECT 1')
      expect(await w.apply(p)).toMatchObject({ applyOutcome: 'partially_applied' })
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await holder.end()
    }
    const refused = await discard(t.record.projectId, id).then(
      () => undefined,
      (e: unknown) => e as { code: string; details?: unknown },
    )
    expect(refused).toMatchObject({
      code: 'MIGRATION_BUNDLE_NOT_DISCARDABLE',
      details: { reason: 'partially_applied', targetIds: [t.record.targetId] },
    })
  })

  it('refuses at accept a plan whose revision was discarded after planning', async () => {
    const t = await w.registerTarget('au-race', 'nonprod')
    const id = w.ulid()
    const p = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'raced',
          up: 'CREATE TABLE public.raced (id int PRIMARY KEY);\nGRANT SELECT ON public.raced TO PUBLIC;\n',
          verify: verifyTable('raced'),
        }),
      ],
    })
    // The state a lost race would leave: a discard row next to an active plan.
    await w.h.serve.query(
      'test.authoring.discard_row',
      `INSERT INTO migrations.bundle_discards (project_id, migration_id, revision, discarded_by)
       VALUES ($1, $2, 1, $3)`,
      [t.record.projectId, id, w.a.identityId],
    )
    const refused = await w.accept(p).then(
      () => undefined,
      (e: unknown) => e as { code: string; changedBindings?: unknown },
    )
    expect(refused).toMatchObject({
      code: 'PLAN_STALE',
      changedBindings: [{ binding: 'content', actual: 'discarded' }],
    })
  })

  it('makes a discard wait for a plan being made in the same project', async () => {
    const id = w.ulid()
    await w.h.serve.transaction('test.authoring.ingest2', async (tx) => {
      const { ingestBundles } = await import('../src/index.ts')
      await ingestBundles(tx, {
        projectId: staging.record.projectId,
        bundles: [
          w.bundle({
            id,
            name: 'waits',
            up: 'CREATE TABLE public.waits (id int PRIMARY KEY);\nGRANT SELECT ON public.waits TO PUBLIC;\n',
            verify: verifyTable('waits'),
          }),
        ],
        defaults: DEFAULTS,
        identityId: w.a.identityId,
      })
    })
    // A planner's transaction holds the project's discard lock shared until it commits.
    let release: () => void = () => undefined
    const released = new Promise<void>((r) => {
      release = r
    })
    let holding: () => void = () => undefined
    const held = new Promise<void>((r) => {
      holding = r
    })
    const planner = w.h.serve.transaction('test.authoring.planner', async (tx) => {
      const { holdDiscardLockShared } = await import('../src/discard.ts')
      await holdDiscardLockShared(tx, staging.record.projectId)
      holding()
      await released
    })
    await held
    let done = false
    const discarding = discard(staging.record.projectId, id).then((r) => {
      done = true
      return r
    })
    await new Promise((r) => setTimeout(r, 400))
    expect(done).toBe(false)
    release()
    await planner
    expect(await discarding).toMatchObject({ status: 'discarded' })
  })
})

describe('the target overview ledger summary (F-14)', () => {
  it('counts the applied migrations the mirror holds, and is null for a target no operation touched', async () => {
    const fresh = await w.registerTarget('au-fresh', 'nonprod')
    const before = await ledgerSummaryOf(w.h.serve, fresh.record.targetId, fresh.record.generation)
    // No operation has mirrored this target yet: no ledger state is recorded (REV-MIG P3-6).
    expect(before).toBeNull()
    expect(
      await w.apply(
        await w.plan(fresh, {
          bundles: [
            w.bundle({
              name: 'overview',
              up: 'CREATE TABLE public.overview (id int PRIMARY KEY);\nGRANT SELECT ON public.overview TO PUBLIC;\n',
              verify: verifyTable('overview'),
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const after = await ledgerSummaryOf(w.h.serve, fresh.record.targetId, fresh.record.generation)
    expect(after).toMatchObject({ appliedCount: 1, source: 'cached' })
    expect(after?.ledgerStateHash).toMatch(/^sha256:ls1:/)
    expect(after?.lastAppliedAt).not.toBeNull()
  })
})
