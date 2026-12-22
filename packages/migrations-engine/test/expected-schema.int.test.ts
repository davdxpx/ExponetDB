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
import { runAsSuperuser, serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ingestBundles,
  planMigrationResume,
  planMigrationRollback,
  planMigrationVerify,
} from '../src/index.ts'
import { DEFAULTS, migrationWorld, OWNER, type Target, type World } from './world.ts'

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
/** false: the schema of an unverified migration is not kept (a worker that died right after it). */
let keep = true

const deps = () => ({
  store: w.h.worker,
  connector: w.h.workerConnector,
  installationId: w.h.db.installationId,
})

beforeAll(async () => {
  w = await migrationWorld(
    'exdb_it_mig_expected',
    pg17,
    {
      record: (input) => new MigrationBaselineStore(deps()).record(input),
      observe: async (input) =>
        keep ? new MigrationBaselineStore(deps()).observe(input) : undefined,
    },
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

/** An operation that applied no migration, to record a schema under. */
async function anyOperation(): Promise<string> {
  const { rows } = await w.h.worker.query(
    'test.expected.operation',
    'SELECT operation_id FROM operations.operations ORDER BY created_at LIMIT 1',
    [],
  )
  return rows[0]?.text('operation_id') ?? ''
}

const table = (name: string) => `CREATE TABLE public.${name} (id int);\n`
const side = (name: string) =>
  `CREATE TABLE public.${name}_side (id int);\nCREATE INDEX CONCURRENTLY ${name}_idx ON public.${name} (id);\n`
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
async function correct(
  t: Target,
  id: string,
  name: string,
  spec: { up: string; transactional?: boolean } = { up: table(name) },
) {
  const [stored] = await w.h.serve.transaction('test.expected.ingest', (tx) =>
    ingestBundles(tx, {
      projectId: t.record.projectId,
      bundles: [
        w.bundle({
          id,
          name: name.replaceAll('_', '-'),
          ...spec,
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
    // The corrected migration is explained; the hand-made change and what came after it are not.
    expect(drifted(await check(t))).toEqual(['public.d_hand', 'public.d_three', 'public.d_two'])
  })

  it('keeps its severity when a migration is applied on top of it', async () => {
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

describe('a corrected migration that somebody undid by hand', () => {
  it('stays a deviation, also when the next migration starts from the schema before it', async () => {
    const t = await w.registerTarget('exp-i', 'nonprod')
    const failed = await apply(t, 'i_one', { verified: false })
    await correct(t, failed, 'i_one')
    // No check ran in between: the schema it left is known from its apply.
    await byHand(t, 'DROP TABLE public.i_one')
    const undone = await check(t)
    expect(undone.check.status).toBe('drifted')
    expect(drifted(undone)).toEqual(['public.i_one'])
    await apply(t, 'i_two')
    expect(drifted(await check(t))).toEqual(['public.i_one', 'public.i_two'])
  })

  it('is never clean when the schema it left was not kept', async () => {
    const t = await w.registerTarget('exp-j', 'nonprod')
    keep = false
    try {
      const failed = await apply(t, 'j_one', { verified: false })
      await correct(t, failed, 'j_one')
    } finally {
      keep = true
    }
    await byHand(t, 'CREATE TABLE public.j_hand (id int)')
    expect(drifted(await check(t))).toEqual(['public.j_hand', 'public.j_one'])
    const before = await open(t)
    await byHand(t, 'DROP TABLE public.j_hand', 'DROP TABLE public.j_one')
    expect((await check(t)).check).toMatchObject({ status: 'not_comparable', resolved: 0 })
    expect(await open(t)).toBe(before)
    // Back at the expected schema everything ends.
    await byHand(
      t,
      'CREATE TABLE public.j_one (id int)',
      `ALTER TABLE public.j_one OWNER TO ${OWNER}`,
    )
    expect((await check(t)).check.status).toBe('clean')
    expect(await open(t)).toBe(0)
  })
})

describe('a migration that stopped part-way and was resumed', () => {
  /** A table and a concurrent index whose build runs into a lock timeout: an invalid index is left. */
  async function stopped(slug: string, name: string, verified = true) {
    const t = await w.registerTarget(slug, 'nonprod')
    await apply(t, name)
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'side',
          transactional: false,
          verify: checks(`${name}_side`, verified),
          up: side(name),
        }),
      ],
    })
    // CONCURRENTLY waits for this older snapshot after it has built the index.
    const holder = await superuserClient(pg17, t.database)
    try {
      await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await holder.query('SELECT 1')
      expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await holder.end()
    }
    return { t, id, name }
  }
  async function resume(t: Target, id: string, state = 'succeeded') {
    const plan = await w.h.serve.transaction('test.expected.resume', (tx) =>
      planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, { cleanup: true }),
    )
    expect(await w.apply(plan)).toMatchObject({ state })
  }

  it('is expected when nothing was changed while it stood still', async () => {
    const { t, id } = await stopped('exp-k', 'k_one')
    await resume(t, id)
    expect((await check(t)).check.status).toBe('clean')
    await apply(t, 'k_two')
    expect((await check(t)).check.status).toBe('clean')
  })

  it('is expected after a correction too, when nothing was changed while it stood still', async () => {
    const { t, id, name } = await stopped('exp-m', 'm_one', false)
    await resume(t, id, 'verification_failed')
    expect((await check(t)).check.status).toBe('drifted')
    await correct(t, id, `${name}_side`, {
      transactional: false,
      up: side(name),
    })
    expect((await check(t)).check.status).toBe('clean')
    await apply(t, 'm_two')
    expect((await check(t)).check.status).toBe('clean')
  })

  it('is not adopted when no snapshot of the interruption was kept', async () => {
    keep = false
    const { t, id } = await stopped('exp-o', 'o_one').finally(() => {
      keep = true
    })
    await resume(t, id)
    expect((await check(t)).check.status).toBe('drifted')
  })

  it('does not hide what somebody changed by hand while it stood still', async () => {
    const { t, id } = await stopped('exp-l', 'l_one')
    await byHand(t, 'CREATE TABLE public.l_hand (id int)', 'GRANT SELECT ON public.l_one TO PUBLIC')
    await resume(t, id)
    const r = await check(t)
    expect(drifted(r)).toEqual(expect.arrayContaining(['public.l_hand', 'public.l_one']))
    expect(r.items.some(({ item }) => item.severity === 'critical')).toBe(true)
    // The re-verification of a legacy import names no start; it may not adopt this either.
    const fingerprint = r.check.currentFingerprint ?? ''
    expect(
      await new MigrationBaselineStore(deps()).record({
        targetId: t.record.targetId,
        generation: t.record.generation,
        operationId: await anyOperation(),
        fingerprint,
      }),
    ).toBe('drift_open')
    await apply(t, 'l_two')
    expect(drifted(await check(t))).toEqual(
      expect.arrayContaining(['public.l_hand', 'public.l_one']),
    )
  })
})

describe('a migration that was resumed twice', () => {
  /** Runs `work` while another session holds a lock or an old snapshot. */
  async function held<T>(t: Target, statements: readonly string[], work: () => Promise<T>) {
    const holder = await superuserClient(pg17, t.database)
    try {
      for (const s of statements) await holder.query(s)
      return await work()
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await holder.end()
    }
  }
  const resumeAt = async (t: Target, id: string, cleanup: boolean) =>
    w.apply(
      await w.h.serve.transaction('test.expected.resume_twice', (tx) =>
        planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, cleanup ? { cleanup } : {}),
      ),
    )

  it('is not adopted when what the first resume did was undone by hand', async () => {
    const t = await w.registerTarget('exp-n', 'nonprod')
    await apply(t, 'n_one')
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'three-steps',
          transactional: false,
          verify: checks('n_side', true),
          up: 'CREATE TABLE public.n_side (id int);\nALTER TABLE public.n_one SET (fillfactor = 70);\nCREATE INDEX CONCURRENTLY n_idx ON public.n_one (id);\n',
        }),
      ],
    })
    const lock = ['BEGIN', 'LOCK TABLE public.n_one IN SHARE UPDATE EXCLUSIVE MODE']
    expect(await held(t, lock, () => w.apply(plan))).toMatchObject({
      applyOutcome: 'partially_applied',
    })
    const snapshot = ['BEGIN ISOLATION LEVEL REPEATABLE READ', 'SELECT 1']
    expect(await held(t, snapshot, () => resumeAt(t, id, false))).toMatchObject({
      applyOutcome: 'partially_applied',
    })
    // Back to the schema of the first interruption: its snapshot alone would vouch for the resume.
    await byHand(t, 'DROP INDEX public.n_idx', 'ALTER TABLE public.n_one RESET (fillfactor)')
    expect(await resumeAt(t, id, false)).toMatchObject({ state: 'succeeded' })
    expect((await check(t)).check.status).toBe('drifted')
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
    const operationId = await anyOperation()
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
