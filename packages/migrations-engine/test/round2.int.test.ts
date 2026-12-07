import { RollbackPlanAnalysisSchema } from '@exponetdb/contracts'
import type { PlanRecord } from '@exponetdb/operations'
import { TargetError } from '@exponetdb/postgres'
import type { Connector } from '@exponetdb/registry'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  failureKindOf,
  lintProject,
  planMigrationRollback,
  planMigrationVerify,
} from '../src/index.ts'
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

  it('takes the order from the evidence target live ledger, not from the mirror (REV-MIG round 5 P3-1)', async () => {
    const stg = await w.registerTarget('r2-live-stg', 'nonprod')
    const prd = await w.registerTarget('r2-live-prd', 'prod', 'r2-live-stg')
    const tableId = w.ulid()
    const table = w.bundle({
      id: tableId,
      name: 'add-orders',
      up: 'CREATE TABLE public.orders (id bigint PRIMARY KEY);\nGRANT SELECT ON public.orders TO PUBLIC;\n',
      verify: null,
    })
    expect(await w.apply(await w.plan(stg, { bundles: [table] }))).toMatchObject({
      state: 'succeeded',
    })
    const firstId = w.ulid()
    const secondId = w.ulid()
    const add = (id: string, col: string) =>
      w.bundle({
        id,
        name: `add-${col}`,
        up: `ALTER TABLE public.orders ADD COLUMN ${col} text;\n`,
        verify: null,
        dependsOn: [tableId],
      })
    for (const b of [add(firstId, 'first'), add(secondId, 'second')]) {
      expect(await w.apply(await w.plan(stg, { bundles: [b] }))).toMatchObject({
        state: 'succeeded',
      })
    }
    // The mirror says first, second. The live ledger is made to say second, first.
    const c = await superuserClient(pg, stg.database)
    try {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `CREATE TEMP TABLE hand ON COMMIT DROP AS
           SELECT * FROM exponetdb.schema_migrations WHERE migration_id = ANY($1::text[])`,
        [[firstId, secondId]],
      )
      await c.query(
        'DELETE FROM exponetdb.schema_migrations WHERE migration_id = ANY($1::text[])',
        [[firstId, secondId]],
      )
      // Swap the two sequence numbers.
      await c.query(
        `UPDATE hand h SET applied_seq = o.applied_seq FROM hand o
          WHERE h.migration_id <> o.migration_id`,
      )
      await c.query(
        'INSERT INTO exponetdb.schema_migrations OVERRIDING SYSTEM VALUE SELECT * FROM hand',
      )
      await c.query('COMMIT')
    } finally {
      await c.end()
    }
    const p = await w.plan(prd, { migrationIds: [tableId, firstId, secondId] })
    expect(items(p)).toEqual([tableId, secondId, firstId])
    // The same read is the evidence: the hand-edited ledger disagrees with its mirror, so it is no
    // evidence and the plan is denied (the order still says what the read said).
    expect(p.decision).toBe('deny')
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
    const failedWith = async (name: string, up: string, statementTimeout = '15m') => {
      const op = await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({ name, up, verify: null, declared: 'data_rewrite', dependsOn: [seedId] }),
          ],
          defaults: { ...DEFAULTS, statementTimeout },
        }),
      )
      expect(op).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
      const { rows } = await w.h.worker.query(
        'test.round2.sqlstate',
        'SELECT sqlstate, error_code FROM migrations.operation_migrations WHERE operation_id = $1',
        [op.operationId],
      )
      return {
        sqlstate: rows[0]?.textOrNull('sqlstate') ?? null,
        errorCode: rows[0]?.textOrNull('error_code') ?? null,
      }
    }
    const failed = async (name: string, up: string) => (await failedWith(name, up)).sqlstate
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
    // REV-MIG round 6 (R6-1): a statement that runs out of its statementTimeout is reported as
    // MIGRATION_EXECUTION_FAILED with 57014, which is not transient.
    const slow = await failedWith(
      'slow-kinds',
      'CREATE TABLE public.slow_kinds AS SELECT g FROM generate_series(1, 500000000) AS g;\n',
      '1s',
    )
    expect(slow).toEqual({ sqlstate: '57014', errorCode: 'MIGRATION_EXECUTION_FAILED' })
    expect(failureKindOf(slow.sqlstate)).toBe('environment')
  })
})

describe('what a plan and an operation say about themselves (UXT-1 N-07, N-04, N-11)', () => {
  const summary = (p: PlanRecord) =>
    (p.body['analysis'] as { summary: Record<string, unknown> }).summary

  it('names the strongest lock beside the counted severity, and counts SHARE on an existing table', async () => {
    const t = await w.registerTarget('r2-locks', 'nonprod')
    // A new table and an index on it: the SHARE lock waits for nobody and is not counted (F-12).
    const tableId = w.ulid()
    const fresh = await w.plan(t, {
      bundles: [
        w.bundle({
          id: tableId,
          name: 'add-notes',
          up: 'CREATE TABLE public.notes (id bigint PRIMARY KEY, body text);\nCREATE INDEX notes_body ON public.notes (body);\nGRANT SELECT ON public.notes TO PUBLIC;\n',
          verify: null,
        }),
      ],
    })
    expect(summary(fresh)).toMatchObject({
      lockSeverity: 'none',
      strongestLock: {
        migrationId: tableId,
        statement: 2,
        mode: 'SHARE',
        severity: 'high',
        on: 'public.notes',
        onNewTable: true,
      },
    })
    expect(await w.apply(fresh)).toMatchObject({ state: 'succeeded' })
    // The same lock on the table that now exists is counted.
    const later = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'index-notes',
          up: 'CREATE INDEX notes_id_body ON public.notes (id, body);\n',
          verify: null,
          dependsOn: [tableId],
        }),
      ],
    })
    expect(summary(later)).toMatchObject({
      lockSeverity: 'high',
      strongestLock: { mode: 'SHARE', severity: 'high', onNewTable: false },
    })
  })

  it('analyzes down.sql for a rollback plan like up.sql for an apply plan', async () => {
    const t = await w.registerTarget('r2-rollback', 'nonprod')
    const id = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id,
              name: 'add-scratch',
              up: 'CREATE TABLE public.scratch (id int);\nGRANT SELECT ON public.scratch TO PUBLIC;\n',
              verify: null,
              down: 'DROP TABLE public.scratch;\n',
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const p = await w.h.serve.transaction('test.round2.rollback', (tx) =>
      planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, id),
    )
    const a = p.body['analysis'] as {
      perMigration: {
        migrationId: string
        statements: { kind: string; lock: unknown }[]
        destructive: string[]
      }[]
      summary: Record<string, unknown>
    }
    expect(a.perMigration).toHaveLength(1)
    expect(a.perMigration[0]).toMatchObject({
      migrationId: id,
      destructive: ['table public.scratch'],
      lockSeverity: expect.any(String),
    })
    expect(a.perMigration[0]?.statements[0]).toMatchObject({
      lock: { mode: 'ACCESS EXCLUSIVE', objects: ['public.scratch'] },
    })
    expect(a.summary).toMatchObject({
      destructive: true,
      nontransactional: false,
      strongestLock: { mode: 'ACCESS EXCLUSIVE', on: 'public.scratch', onNewTable: false },
    }) // Its own schema pins the shape (REV-MIG round 7).
    expect(RollbackPlanAnalysisSchema.safeParse(p.body['analysis']).success).toBe(true)
    expect(a.perMigration[0]).toMatchObject({ sizes: { status: 'read' } })

    // R7-2: the relation sizes only inform the analysis: a failed read leaves them unknown and
    // the rollback is planned all the same.
    const failingSizes = (connector: Connector): Connector =>
      new Proxy(connector, {
        get(real, prop) {
          const value = Reflect.get(real, prop, real)
          if (prop !== 'forTarget' || typeof value !== 'function') {
            return typeof value === 'function' ? value.bind(real) : value
          }
          return async (...args: Parameters<Connector['forTarget']>) => {
            if (String(args[2]).startsWith('rollback-sizes/')) {
              throw new TargetError('TARGET_UNAVAILABLE', 'connection_lost')
            }
            return real.forTarget(...args)
          }
        },
      })
    const blind = await w.h.serve.transaction('test.round2.rollback_blind', (tx) =>
      planMigrationRollback(
        tx,
        { ...w.ctx, connector: failingSizes(w.ctx.connector) },
        w.a,
        t.record.targetId,
        id,
      ),
    )
    expect(RollbackPlanAnalysisSchema.safeParse(blind.body['analysis']).success).toBe(true)
    const b = blind.body['analysis'] as typeof a & {
      perMigration: { sizes: unknown; rewriteRisk: unknown[] }[]
    }
    expect(b.perMigration[0]?.sizes).toEqual({ status: 'unknown', reason: 'connection_lost' })
    // Everything that gates the plan is the same as with the sizes.
    expect(blind.decision).toBe(p.decision)
    expect(b.summary).toEqual(a.summary)
  })

  it('does not call the step of a re-verification execute: it runs no up.sql', async () => {
    const t = await w.registerTarget('r2-reverify', 'nonprod')
    const id = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id,
              name: 'add-checked',
              up: 'CREATE TABLE public.checked (id int);\nGRANT SELECT ON public.checked TO PUBLIC;\n',
              verify: "SELECT to_regclass('public.checked') IS NOT NULL AS ok;\n",
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const op = await w.apply(
      await w.h.serve.transaction('test.round2.reverify', (tx) =>
        planMigrationVerify(tx, w.ctx, w.a, t.record.targetId, id, {}),
      ),
    )
    expect(op).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    const { rows } = await w.h.worker.query(
      'test.round2.steps',
      `SELECT detail->>'step' AS step FROM operations.operation_events
        WHERE operation_id = $1 AND kind = 'step_started' ORDER BY event_id`,
      [op.operationId],
    )
    expect(rows.map((r) => r.text('step'))).toEqual(['prepare', 'verify'])
  })
})
