import {
  type DriftResult,
  insertBaseline,
  MigrationBaselineStore,
  observeSchema,
  openFindings,
  persistSnapshot,
  RegistrationSnapshotStore,
  runDriftCheck,
} from '@exponetdb/diagnostics'
import { runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ingestBundles, planMigrationRollback, planMigrationVerify } from '../src/index.ts'
import { DEFAULTS, migrationWorld, type Target, type World } from './world.ts'

/**
 * The expected schema of a target after its migrations (drift-detection.md
 * §7), with the real engine, the real baseline store and real drift checks
 * on PostgreSQL 17.
 *
 * A migration whose verification failed records no expected schema. Before
 * the expected schema followed the ledger, that was final: every later
 * migration started from a schema that was not the baseline, none was
 * adopted, and a target collected its own migrations as drift. The other
 * half matters as much: a change made by hand stays a deviation wherever it
 * lies.
 */
const pg17 = serverFor(17)
let w: World

const deps = () => ({
  store: w.h.worker,
  connector: w.h.workerConnector,
  installationId: w.h.db.installationId,
})

beforeAll(async () => {
  w = await migrationWorld(
    'exdb_it_mig_expected',
    pg17,
    { record: (input) => new MigrationBaselineStore(deps()).record(input) },
    (input) =>
      new RegistrationSnapshotStore({
        store: input.worker,
        connector: input.workerConnector,
        installationId: input.installationId,
      }),
  )
}, 240_000)

afterAll(async () => {
  await w?.close()
})

const check = (t: Target): Promise<DriftResult> => runDriftCheck(deps(), t.record, 'schedule')
/** The tables with a deviation; a column is reported next to its table and counts as the table. */
const drifted = (r: DriftResult) =>
  [...new Set(r.items.map(({ item }) => item.entry.key.slice(0, 2).join('.')))].sort()
const byHand = (t: Target, ...statements: string[]) => runAsSuperuser(pg17, t.database, statements)
const open = async (t: Target) =>
  (await openFindings(w.h.worker, t.record.targetId, 'drift')).length

const table = (name: string) => `CREATE TABLE public.${name} (id int);\n`
const checks = (name: string, ok: boolean) =>
  `-- check: ${name}\nSELECT count(*) ${ok ? '>=' : '<'} 0 AS ok FROM public.${name};\n`

/** Applies one migration that creates one table; `verified: false` makes its verification fail. */
async function apply(
  t: Target,
  name: string,
  options: { verified?: boolean; down?: boolean } = {},
) {
  const id = w.ulid()
  const verified = options.verified !== false
  const op = await w.apply(
    await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: name.replaceAll('_', '-'),
          up: table(name),
          verify: checks(name, verified),
          ...(options.down === true ? { down: `DROP TABLE public.${name};\n` } : {}),
        }),
      ],
    }),
  )
  expect(op).toMatchObject({
    state: verified ? 'succeeded' : 'verification_failed',
    applyOutcome: 'applied',
  })
  return id
}

/** Stores a corrected verify.sql for a migration and verifies it again. */
async function correct(t: Target, id: string, name: string) {
  const [stored] = await w.h.serve.transaction('test.expected.ingest', (tx) =>
    ingestBundles(tx, {
      projectId: t.record.projectId,
      bundles: [
        w.bundle({
          id,
          name: name.replaceAll('_', '-'),
          up: table(name),
          verify: checks(name, true),
        }),
      ],
      defaults: DEFAULTS,
      identityId: w.a.identityId,
    }),
  )
  const plan = await w.h.serve.transaction('test.expected.verify', (tx) =>
    planMigrationVerify(tx, w.ctx, w.a, t.record.targetId, id, {
      revision: stored?.revision.revision,
    }),
  )
  expect(await w.apply(plan)).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
}

describe('a verification that failed and was corrected later', () => {
  it('ends the findings of every later migration by itself, and the next one is adopted again', async () => {
    const t = await w.registerTarget('exp-a', 'nonprod')
    await apply(t, 'a_one')
    expect((await check(t)).check.status).toBe('clean')
    const failed = await apply(t, 'a_two', { verified: false })
    await apply(t, 'a_three')
    // Not verified yet: what it and its successor changed is not expected.
    expect(drifted(await check(t))).toEqual(['public.a_three', 'public.a_two'])
    expect(await open(t)).toBe(4)

    await correct(t, failed, 'a_two')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0, resolved: 4 })
    expect(await open(t)).toBe(0)

    await apply(t, 'a_four')
    expect((await check(t)).check.status).toBe('clean')
  })

  it('still shows a change made by hand afterwards, and only that one', async () => {
    const t = await w.registerTarget('exp-b', 'nonprod')
    const failed = await apply(t, 'b_one', { verified: false })
    await correct(t, failed, 'b_one')
    await apply(t, 'b_two')
    await byHand(t, 'CREATE TABLE public.b_hand (id int)')
    expect(drifted(await check(t))).toEqual(['public.b_hand'])
    // Undoing a verified migration by hand is a deviation too, although an earlier state was expected once.
    await byHand(t, 'DROP TABLE public.b_hand', 'DROP TABLE public.b_two')
    const undone = await check(t)
    expect(new Set(undone.items.map(({ item }) => item.code))).toEqual(new Set(['object_removed']))
    expect(drifted(undone)).toEqual(['public.b_two'])
  })
})

describe('a change made by hand', () => {
  it('stays a deviation when it lies before the migrations', async () => {
    const t = await w.registerTarget('exp-c', 'nonprod')
    await byHand(t, 'CREATE TABLE public.c_hand (id int)')
    await apply(t, 'c_one')
    await apply(t, 'c_two')
    expect(drifted(await check(t))).toContain('public.c_hand')
  })

  it('stays a deviation when it lies between two verified migrations, also after a corrected one', async () => {
    const t = await w.registerTarget('exp-d', 'nonprod')
    const failed = await apply(t, 'd_one', { verified: false })
    await byHand(t, 'CREATE TABLE public.d_hand (id int)')
    await apply(t, 'd_two')
    await correct(t, failed, 'd_one')
    await apply(t, 'd_three')
    const shown = drifted(await check(t))
    expect(shown).toContain('public.d_hand')
    // The corrected migration before it is explained when its schema was stored; never the hand-made one.
    expect((await check(t)).check.status).toBe('drifted')
  })

  it('does not vanish when a migration is applied on top of it and it is undone again', async () => {
    const t = await w.registerTarget('exp-e', 'nonprod')
    await apply(t, 'e_one')
    await byHand(t, 'GRANT SELECT ON public.e_one TO PUBLIC')
    await apply(t, 'e_two')
    const r = await check(t)
    expect(drifted(r)).toEqual(['public.e_one', 'public.e_two'])
    expect(r.items.find(({ item }) => item.entry.key.includes('e_one'))?.item.severity).toBe(
      'critical',
    )
  })
})

describe('a rolled back migration', () => {
  it('is passed over, and what follows it is expected', async () => {
    const t = await w.registerTarget('exp-f', 'nonprod')
    const failed = await apply(t, 'f_one', { verified: false })
    const undo = await apply(t, 'f_two', { down: true })
    const plan = await w.h.serve.transaction('test.expected.rollback', (tx) =>
      planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, undo, {}),
    )
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    await apply(t, 'f_three')
    expect(drifted(await check(t))).toEqual(['public.f_one', 'public.f_three'])
    await correct(t, failed, 'f_one')
    expect((await check(t)).check.status).toBe('clean')
  })
})

describe('an accepted deviation', () => {
  it('stays accepted: the expected schema goes on from it and older migrations are not replayed', async () => {
    const t = await w.registerTarget('exp-g', 'nonprod')
    await apply(t, 'g_one')
    await byHand(t, 'DROP TABLE public.g_one', 'CREATE TABLE public.g_hand (id int)')
    expect((await check(t)).check.status).toBe('drifted')
    // What `drift.accept` records: the current schema, by an operation that applied no migration.
    const snapshot = await observeSchema(deps(), t.record, 'drift_accept', {
      excludeSchemas: ['outside_scope'],
    })
    const { rows } = await w.h.worker.query(
      'test.expected.operation',
      'SELECT operation_id FROM operations.operations ORDER BY created_at LIMIT 1',
      [],
    )
    const operationId = rows[0]?.text('operation_id') ?? ''
    await w.h.worker.transaction('test.expected.accept', async (tx) => {
      const stored = await persistSnapshot(tx, t.record, snapshot, 'drift_accept', operationId)
      await insertBaseline(tx, stored, 'drift_accept', operationId)
    })
    expect((await check(t)).check.status).toBe('clean')
    const failed = await apply(t, 'g_two', { verified: false })
    await apply(t, 'g_three')
    await correct(t, failed, 'g_two')
    expect((await check(t)).check.status).toBe('clean')
  })
})

describe('a target that collected thousands of findings', () => {
  it('ends them in one check, in seconds', async () => {
    const t = await w.registerTarget('exp-h', 'nonprod')
    const count = 3000
    // Each table brings its one column.
    const findings = 2 * count
    const id = w.ulid()
    const up = Array.from({ length: count }, (_, i) => table(`h_${i}`)).join('')
    const spec = (ok: boolean) => w.bundle({ id, name: 'many', up, verify: checks('h_0', ok) })
    expect(await w.apply(await w.plan(t, { bundles: [spec(false)] }))).toMatchObject({
      state: 'verification_failed',
    })
    const full = await runDriftCheck({ ...deps(), maxFindings: findings }, t.record, 'schedule')
    expect(full.check).toMatchObject({ status: 'drifted', opened: findings })
    const [stored] = await w.h.serve.transaction('test.expected.many', (tx) =>
      ingestBundles(tx, {
        projectId: t.record.projectId,
        bundles: [spec(true)],
        defaults: DEFAULTS,
        identityId: w.a.identityId,
      }),
    )
    const plan = await w.h.serve.transaction('test.expected.many_verify', (tx) =>
      planMigrationVerify(tx, w.ctx, w.a, t.record.targetId, id, {
        revision: stored?.revision.revision,
      }),
    )
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    const started = performance.now()
    const r = await check(t)
    const took = performance.now() - started
    console.info(`catch-up of ${findings} findings: ${Math.round(took)} ms`)
    expect(r.check).toMatchObject({ status: 'clean', resolved: findings })
    expect(await open(t)).toBe(0)
    expect(took).toBeLessThan(60_000)
  }, 240_000)
})
