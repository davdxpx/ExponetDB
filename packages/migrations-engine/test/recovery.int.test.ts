import { readLedgerRows, readMigrationEvents, readVerifications } from '@exponetdb/postgres'
import type { Connector } from '@exponetdb/registry'
import { serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  discardBundle,
  ingestBundles,
  planMigrationGiveUp,
  planMigrationResume,
  planMigrationRollback,
  planMigrationVerify,
  readProgress,
} from '../src/index.ts'
import { givenUpStarts } from '../src/target.ts'
import { DEFAULTS, migrationWorld, type Target, type World } from './world.ts'

/**
 * The recovery of an operation that needs attention (TC-005, MIG-01,
 * [failure-and-recovery.md §2](../../../exponetdb-docs/04-migrations/failure-and-recovery.md#2-non-transactional-migrations)):
 * `needs_attention` keeps the target's schema domain and is never claimed, so
 * the documented recovery (a verify revision, then `migration.verify`, or
 * `migration.resume`) must be able to take the domain from the operation it
 * recovers. Each case causes the failure for real on PostgreSQL 17.
 */
const pg17 = serverFor(17)
let w: World
/** What the worker handed the baseline store after each verified migration (TC-006). */
const recorded: { operationId: string; fingerprint: string; preFingerprint?: string }[] = []

beforeAll(async () => {
  w = await migrationWorld('exdb_it_mig_recovery', pg17, {
    record: async (input) => {
      recorded.push(input)
    },
  })
}, 240_000)

afterAll(async () => {
  await w?.close()
})

const BASE_UP = 'CREATE TABLE public.items (id int PRIMARY KEY);\n'
const broken = '-- check: broken column\nSELECT count(no_such_column) >= 0 AS ok FROM public.bv;\n'
const fixed = '-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.bv;\n'

async function targetWithBase(slug: string): Promise<{ t: Target; base: string }> {
  const t = await w.registerTarget(slug, 'nonprod')
  const base = w.ulid()
  const op = await w.apply(
    await w.plan(t, { bundles: [w.bundle({ id: base, name: 'items', up: BASE_UP })] }),
  )
  expect(op).toMatchObject({ state: 'succeeded' })
  return { t, base }
}

async function lockCount(operationId: string): Promise<number> {
  const r = await w.h.worker.query(
    'test.recovery.locks',
    'SELECT count(*)::int AS n FROM operations.operation_locks WHERE operation_id = $1',
    [operationId],
  )
  return r.rows[0]?.int('n') ?? -1
}

async function targetLocks(t: Target): Promise<number> {
  const r = await w.h.worker.query(
    'test.recovery.target_locks',
    'SELECT count(*)::int AS n FROM operations.operation_locks WHERE domain_key = $1',
    [`target:${t.record.targetId}:schema`],
  )
  return r.rows[0]?.int('n') ?? -1
}

async function observed<T>(
  t: Target,
  fn: (
    tx: Parameters<
      Parameters<
        Awaited<ReturnType<World['h']['workerConnector']['forTarget']>>['session']['readOnly']
      >[0]
    >[0],
  ) => Promise<T>,
): Promise<T> {
  const opened = await w.h.workerConnector.forTarget(t.record, 'observer', 'test')
  try {
    return await opened.session.readOnly(fn)
  } finally {
    await opened.session.close()
  }
}

const planContentOf = (p: { body: Record<string, unknown> }) =>
  p.body['content'] as Record<string, unknown>

describe('a verify.sql that errors (E10, second case)', () => {
  it('is recovered by a verify revision and migration.verify, which closes the stuck operation', async () => {
    const { t, base } = await targetWithBase('rec-a')
    const id = w.ulid()
    const spec = (verify: string) => ({
      id,
      name: 'broken-verify',
      up: 'CREATE TABLE public.bv (id int);\n',
      dependsOn: [base],
      verify,
    })
    const stuck = await w.apply(await w.plan(t, { bundles: [w.bundle(spec(broken))] }))
    expect(stuck).toMatchObject({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
    })
    expect(await lockCount(stuck.operationId)).toBe(1)

    const revision = await w.h.serve.transaction('test.recovery.ingest', (tx) =>
      ingestBundles(tx, {
        projectId: t.record.projectId,
        bundles: [w.bundle(spec(fixed))],
        defaults: DEFAULTS,
        identityId: w.a.identityId,
      }),
    )
    const verifyPlan = await w.h.serve.transaction('test.recovery.plan', (tx) =>
      planMigrationVerify(tx, w.ctx, w.a, t.record.targetId, id, {
        revision: revision[0]?.revision.revision,
      }),
    )
    // The plan a person accepts says which operation it closes.
    expect(planContentOf(verifyPlan)['supersedes']).toBe(stuck.operationId)

    const recovery = await w.apply(verifyPlan)
    expect(recovery).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    expect(await w.operation(stuck.operationId)).toMatchObject({
      state: 'verification_failed',
      applyOutcome: 'applied',
      verificationOutcome: 'failed',
    })
    expect(await lockCount(stuck.operationId)).toBe(0)
    expect(await targetLocks(t)).toBe(0)
    const runs = await observed(t, (tx) => readVerifications(tx, id))
    expect(runs.map((r) => r.status)).toEqual(['error', 'passed'])

    // The next ordinary plan is admitted.
    const next = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            name: 'after',
            up: 'CREATE TABLE public.after_rec (id int);\n',
            dependsOn: [base],
          }),
        ],
      }),
    )
    expect(next).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
  })

  it('hands the baseline the fingerprint an apply plan started from (TC-006)', async () => {
    const { t, base } = await targetWithBase('rec-d')
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'pre-fp',
          up: 'CREATE TABLE public.pre_fp (id int);\n',
          dependsOn: [base],
        }),
      ],
    })
    const started = (planContentOf(plan)['expectedState'] as { schemaFingerprint: string })
      .schemaFingerprint
    const op = await w.apply(plan)
    expect(op).toMatchObject({ state: 'succeeded' })
    expect(recorded.find((r) => r.operationId === op.operationId)?.preFingerprint).toBe(started)
  })

  it('does not close an operation about another migration', async () => {
    const { t, base } = await targetWithBase('rec-c')
    const clean = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id: clean,
              name: 'clean',
              up: 'CREATE TABLE public.clean_one (id int);\n',
              dependsOn: [base],
              verify: '-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.clean_one;\n',
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const other = w.ulid()
    const stuck = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id: other,
            name: 'other-broken',
            up: 'CREATE TABLE public.other_bv (id int);\n',
            dependsOn: [base],
            verify: broken.replace('public.bv', 'public.other_bv'),
          }),
        ],
      }),
    )
    expect(stuck.state).toBe('needs_attention')
    const unrelated = await w.h.serve.transaction('test.recovery.unrelated', (tx) =>
      planMigrationVerify(tx, w.ctx, w.a, t.record.targetId, clean, {}),
    )
    expect(planContentOf(unrelated)['supersedes']).toBeUndefined()
    // It waits behind the stuck operation, which stays as it is.
    const waiting = await w.accept(unrelated)
    await w.drive({ polls: 5 })
    expect(await w.operation(waiting.operationId)).toMatchObject({ state: 'queued' })
    expect((await w.operation(stuck.operationId)).state).toBe('needs_attention')
    // Cancel the waiting plan (serve may cancel an operation that has not started): the shared
    // worker would answer `waiting` for it for ever and no later case could reach idle.
    await w.h.serve.transaction('test.recovery.cancel', (tx) =>
      tx.query(
        'test.recovery.cancel',
        `UPDATE operations.operations SET state = 'canceled', verification_outcome = 'not_applicable'
          WHERE operation_id = $1`,
        [waiting.operationId],
      ),
    )
  })
})

describe('a stored bundle with an unknown dependency (TC-008, MIG-04; TC-022)', () => {
  const ingest = (t: Target, ...bundles: ReturnType<World['bundle']>[]) =>
    w.h.serve.transaction('test.dangling.ingest', (tx) =>
      ingestBundles(tx, {
        projectId: t.record.projectId,
        bundles,
        defaults: DEFAULTS,
        identityId: w.a.identityId,
      }),
    )
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p
    } catch (error) {
      return error as { code?: string; details?: unknown }
    }
    throw new Error('expected a refusal')
  }

  it('stops no other plan of the project, and names its missing ids when it is planned itself', async () => {
    const { t, base } = await targetWithBase('rec-f')
    const ghost = w.ulid()
    const dangling = w.ulid()
    await ingest(
      t,
      w.bundle({
        id: dangling,
        name: 'dangling',
        up: 'CREATE TABLE public.dangling (id int);\n',
        dependsOn: [ghost],
      }),
    )
    // An unrelated plan, with its own bundle or a stored one, is not the dangling bundle's business.
    const unrelated = w.ulid()
    await ingest(
      t,
      w.bundle({
        id: unrelated,
        name: 'unrelated',
        up: 'CREATE TABLE public.unrelated (id int);\n',
        dependsOn: [base],
      }),
    )
    const op = await w.apply(await w.plan(t, { migrationIds: [unrelated] }))
    expect(op).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    // Planned itself, it is refused with the node and the ids it lacks.
    expect(await refusal(w.plan(t, { migrationIds: [dangling] }))).toMatchObject({
      code: 'MIGRATION_DEPENDENCY_UNKNOWN',
      details: { migrationId: dangling, missing: [ghost] },
    })
    // So is a bundle that depends on it, however far: the stored ancestor is part of its graph.
    const child = w.ulid()
    await ingest(
      t,
      w.bundle({
        id: child,
        name: 'child',
        up: 'CREATE TABLE public.child (id int);\n',
        dependsOn: [dangling],
      }),
    )
    expect(await refusal(w.plan(t, { migrationIds: [child] }))).toMatchObject({
      code: 'MIGRATION_DEPENDENCY_UNKNOWN',
      details: { migrationId: dangling, missing: [ghost] },
    })
    // And one submitted with the plan.
    expect(
      await refusal(
        w.plan(t, {
          bundles: [
            w.bundle({
              name: 'submitted',
              up: 'CREATE TABLE public.submitted (id int);\n',
              dependsOn: [ghost],
            }),
          ],
        }),
      ),
    ).toMatchObject({ code: 'MIGRATION_DEPENDENCY_UNKNOWN', details: { missing: [ghost] } })
  })
})

describe('the baseline after a rollback (TC-006)', () => {
  it('is handed the fingerprint the rollback plan started from', async () => {
    const { t, base } = await targetWithBase('rec-e')
    const id = w.ulid()
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              id,
              name: 'undoable',
              up: 'CREATE TABLE public.undoable (id int);\n',
              down: 'DROP TABLE public.undoable;\n',
              dependsOn: [base],
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const plan = await w.h.serve.transaction('test.recovery.rollback', (tx) =>
      planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, id),
    )
    const started = (planContentOf(plan)['expectedState'] as { schemaFingerprint: string })
      .schemaFingerprint
    const op = await w.apply(plan)
    expect(op).toMatchObject({ state: 'succeeded' })
    expect(recorded.find((r) => r.operationId === op.operationId)?.preFingerprint).toBe(started)
  })
})

const NT_KILL_UP =
  'CREATE TABLE public.nt_side (id int);\nCREATE INDEX CONCURRENTLY nt_kill_idx ON public.items (id);\n'

type Applied = Awaited<ReturnType<World['apply']>>

/** Runs an operation while `hold` makes it wait in a query like `waiting`; its backend is then terminated. */
async function killedWhile(
  t: Target,
  hold: readonly string[],
  waiting: string,
  run: () => Promise<Applied>,
  signal = 'pg_terminate_backend',
): Promise<Applied> {
  const holder = await superuserClient(pg17, t.database)
  const watcher = await superuserClient(pg17, t.database)
  let running: Promise<Applied> | undefined
  try {
    for (const statement of hold) await holder.query(statement)
    running = run()
    for (let i = 0; i < 300; i++) {
      const r = await watcher.query(
        `SELECT ${signal}(pid) AS done FROM pg_stat_activity
            WHERE datname = current_database() AND usename = 'exponetdb_migrator'
              AND wait_event_type = 'Lock' AND query ILIKE $1`,
        [waiting],
      )
      if (r.rows.some((x) => x.done === true)) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined)
    await holder.end()
    await watcher.end()
  }
  return running
}

/** The concurrent index build waits for an older snapshot when its session is lost. */
const killedWhileIndexing = (t: Target, run: () => Promise<Applied>) =>
  killedWhile(
    t,
    ['BEGIN ISOLATION LEVEL REPEATABLE READ', 'SELECT 1'],
    'CREATE%INDEX CONCURRENTLY%',
    run,
  )

/** A statement took effect, and the session is lost before the event log says so. */
const killedBeforeDone = (t: Target, run: () => Promise<Applied>) =>
  killedWhile(
    t,
    ['BEGIN', 'LOCK TABLE exponetdb.migration_events IN SHARE MODE'],
    'LOCK TABLE exponetdb.%ROW EXCLUSIVE MODE',
    run,
  )

const resumePlan = (t: Target, id: string, cleanup = true) =>
  w.h.serve.transaction('test.recovery.resume', (tx) =>
    planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, { cleanup }),
  )

async function bySuperuser(t: Target, ...statements: string[]) {
  const c = await superuserClient(pg17, t.database)
  try {
    let rows: Record<string, unknown>[] = []
    for (const s of statements) rows = (await c.query(s)).rows
    return rows
  } finally {
    await c.end()
  }
}

/** Does something right after an operation has opened its migrator session. */
const withMigrator =
  (work: () => Promise<unknown>) =>
  (connector: Connector): Connector =>
    new Proxy(connector, {
      get(real, prop) {
        const value = Reflect.get(real, prop, real)
        if (prop !== 'forTarget' || typeof value !== 'function') {
          return typeof value === 'function' ? value.bind(real) : value
        }
        return async (...args: Parameters<Connector['forTarget']>) => {
          const opened = await real.forTarget(...args)
          // Not when the worker looks again at an older operation whose outcome is unknown.
          if (args[1] === 'migrator' && !args[2].startsWith('reconcile/')) await work()
          return opened
        }
      },
    })

/** A non-transactional bundle whose concurrent index build is killed: the operation is needs_attention. */
async function stuckNontx(slug: string) {
  const { t, base } = await targetWithBase(slug)
  const id = w.ulid()
  const plan = await w.plan(t, {
    bundles: [
      w.bundle({
        id,
        name: 'nt-kill',
        up: NT_KILL_UP,
        transactional: false,
        dependsOn: [base],
      }),
    ],
    defaults: { ...DEFAULTS, lockTimeout: '60s' },
  })
  const stuck = await killedWhileIndexing(t, () => w.apply(plan))
  expect(stuck).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
  expect(await lockCount(stuck.operationId)).toBe(1)
  return { t, base, id, stuck }
}

describe('a non-transactional bundle killed mid-way (E4)', () => {
  it('is completed by migration.resume with cleanup, which closes the stuck operation', async () => {
    const { t, base, id, stuck } = await stuckNontx('rec-b')
    expect(base).toBeDefined()

    const resumePlan = await w.h.serve.transaction('test.recovery.resume', (tx) =>
      planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, { cleanup: true }),
    )
    const resumed = await w.apply(resumePlan)
    expect(resumed).toMatchObject({ state: 'succeeded', applyOutcome: 'applied' })
    // A resume plan's own fingerprint is the partial schema; the baseline is told where the bundle began.
    const began = (planContentOf(resumePlan)['resume'] as { fingerprintBeforeMigration: string })
      .fingerprintBeforeMigration
    expect(began).toEqual(expect.stringMatching(/^fp1:/))
    expect(recorded.find((r) => r.operationId === resumed.operationId)?.preFingerprint).toBe(began)
    expect(await w.operation(stuck.operationId)).toMatchObject({
      state: 'verification_failed',
      applyOutcome: 'partially_applied',
      verificationOutcome: 'failed',
    })
    expect(await lockCount(stuck.operationId)).toBe(0)
    expect(await targetLocks(t)).toBe(0)

    // The index is valid, the applied event and the ledger row are there.
    const index = await superuserClient(pg17, t.database)
    try {
      const r = await index.query(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.nt_kill_idx'::regclass`,
      )
      expect(r.rows.map((x) => x.indisvalid)).toEqual([true])
    } finally {
      await index.end()
    }
    expect((await observed(t, (tx) => readLedgerRows(tx))).map((r) => r.migrationId)).toContain(id)
    expect(
      (await observed(t, (tx) => readMigrationEvents(tx, { migrationId: id }))).filter(
        (e) => e.event === 'applied',
      ),
    ).toHaveLength(1)

    const next = await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            name: 'after',
            up: 'CREATE TABLE public.after_nt (id int);\n',
            dependsOn: [base],
          }),
        ],
      }),
    )
    expect(next).toMatchObject({ state: 'succeeded' })
  })

  it('does not close an operation of another target that a hostile ledger event names (VC-106)', async () => {
    const { t, base, id, stuck } = await stuckNontx('rec-hostile')
    // Another target applied the very same bundle successfully; its operation id is planted in the
    // event log of the stuck migration on the first target (its plan lists the migration too).
    const other = await w.registerTarget('rec-hostile-b', 'nonprod')
    expect(
      await w.apply(
        await w.plan(other, { bundles: [w.bundle({ id: base, name: 'items', up: BASE_UP })] }),
      ),
    ).toMatchObject({ state: 'succeeded' })
    const foreign = await w.apply(
      await w.plan(other, {
        bundles: [
          w.bundle({
            id,
            name: 'nt-kill',
            up: NT_KILL_UP,
            transactional: false,
            dependsOn: [base],
          }),
        ],
        defaults: { ...DEFAULTS, lockTimeout: '60s' },
      }),
    )
    expect(foreign).toMatchObject({ state: 'succeeded' })
    const c = await superuserClient(pg17, t.database)
    try {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE exponetdb.migration_events SET operation_id = $2 WHERE migration_id = $1`,
        [id, foreign.operationId],
      )
      await c.query('COMMIT')
    } finally {
      await c.end()
    }
    await expect(
      w.h.serve.transaction('test.recovery.hostile', (tx) =>
        planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, { cleanup: true }),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // The stuck operation of the first target still holds it: nothing was closed.
    expect(await w.operation(stuck.operationId)).toMatchObject({ state: 'needs_attention' })
    expect(await lockCount(stuck.operationId)).toBe(1)
  })
})

const discard = (t: Target, migrationId: string) =>
  w.h.serve.transaction('test.recovery.discard', (tx) =>
    discardBundle(tx, {
      projectId: t.record.projectId,
      migrationId,
      identityId: w.a.identityId,
      reason: 'test',
    }),
  )
const HALF_APPLIED = {
  code: 'MIGRATION_BUNDLE_NOT_DISCARDABLE',
  details: { reason: 'partially_applied' },
}
/** Rows of the Control Store that no interface can bring about at will. */
const controlStore = (...statements: string[]) =>
  w.h.db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query('SET LOCAL session_replication_role = replica')
    for (const s of statements) await c.query(s)
    await c.query('COMMIT')
  })

describe('a resume that stops again', () => {
  it('can be resumed however often it fails, and the target takes migrations again', async () => {
    const { t, base } = await targetWithBase('rec-again')
    const mails = w.ulid()
    await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id: mails,
            name: 'mails',
            up: 'CREATE TABLE public.mails (address text);\n',
            dependsOn: [base],
          }),
        ],
      }),
    )
    await bySuperuser(t, "INSERT INTO public.mails VALUES ('a@example.test'), ('a@example.test')")
    const id = w.ulid()
    const first = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'unique-mails',
          declared: 'potentially_breaking',
          up: 'create unique index concurrently mails_key ON public.mails (address);\n',
          transactional: false,
          dependsOn: [mails],
        }),
      ],
    })
    expect(await w.apply(first)).toMatchObject({ applyOutcome: 'partially_applied' })
    // The duplicate is still there: each resume removes the INVALID index and leaves another one.
    for (let i = 0; i < 3; i++) {
      expect(await w.apply(await resumePlan(t, id))).toMatchObject({
        applyOutcome: 'partially_applied',
      })
    }
    await bySuperuser(
      t,
      'DELETE FROM public.mails a USING public.mails b WHERE a.address = b.address AND a.ctid > b.ctid',
    )
    const last = await resumePlan(t, id)
    expect(await w.apply(last)).toMatchObject({ state: 'succeeded', applyOutcome: 'applied' })
    expect(
      await bySuperuser(
        t,
        "SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.mails_key'::regclass",
      ),
    ).toEqual([{ indisvalid: true }])
    const row = (await observed(t, (tx) => readLedgerRows(tx))).find((r) => r.migrationId === id)
    // Where the bundle began, not where the last attempt found the target.
    expect(row?.fingerprintBefore).toBe(
      (planContentOf(first)['expectedState'] as { schemaFingerprint: string }).schemaFingerprint,
    )
    expect(
      await w.apply(
        await w.plan(t, {
          bundles: [
            w.bundle({
              name: 'after',
              up: 'CREATE TABLE public.after_again (id int);\n',
              dependsOn: [id],
            }),
          ],
        }),
      ),
    ).toMatchObject({ state: 'succeeded' })
  })

  it('can be resumed after its session was killed, and closes the operation that holds the target', async () => {
    const { t, id, stuck } = await stuckNontx('rec-killed')
    const plan = await resumePlan(t, id)
    const second = await killedWhileIndexing(t, () => w.apply(plan))
    expect(second).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
    expect(await lockCount(stuck.operationId)).toBe(0)
    expect(await lockCount(second.operationId)).toBe(1)
    expect(await w.apply(await resumePlan(t, id))).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
    })
    expect(await w.operation(second.operationId)).toMatchObject({
      state: 'verification_failed',
      applyOutcome: 'partially_applied',
    })
    expect(await targetLocks(t)).toBe(0)
  })

  /** A bundle whose second statement failed once; what stopped it is then removed by hand. */
  async function failedOnce(slug: string, statement: string, stop: string, go: string) {
    const { t, base } = await targetWithBase(slug)
    await bySuperuser(t, 'INSERT INTO public.items VALUES (100)', ...(stop === '' ? [] : [stop]))
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'steps',
          declared: 'data_rewrite',
          up: `CREATE TABLE public.step_side (id int);\n${statement};\nCREATE INDEX CONCURRENTLY step_idx ON public.items (id);\n`,
          transactional: false,
          dependsOn: [base],
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
    await bySuperuser(t, go)
    return { t, id }
  }
  const ADD_TEN = [
    'UPDATE public.items SET id = id + 10 WHERE id = 100',
    'ALTER TABLE public.items ADD CONSTRAINT small CHECK (id < 105)',
    'ALTER TABLE public.items DROP CONSTRAINT small',
  ] as const

  it('never runs a statement again that a lost resume may have committed', async () => {
    const { t, id } = await failedOnce('rec-twice', ...ADD_TEN)
    const early = await resumePlan(t, id)
    const plan = await resumePlan(t, id)
    const lost = await killedBeforeDone(t, () => w.apply(plan))
    expect(lost).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
    // The failure in the event log is the first attempt's: it says nothing about the second.
    const next = await resumePlan(t, id)
    expect(next).toMatchObject({ decision: 'deny' })
    expect(next.body['analysis']).toMatchObject({ nextStatement: 1, readback: 'ambiguous' })
    // Released by a person who believes that it did nothing: a plan from before it stays void.
    await w.h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        "UPDATE operations.operations SET state = 'failed', apply_outcome = 'not_applied', verification_outcome = 'not_applicable' WHERE operation_id = $1",
        [lost.operationId],
      )
      await c.query('DELETE FROM operations.operation_locks WHERE operation_id = $1', [
        lost.operationId,
      ])
      await c.query('COMMIT')
    })
    expect(await w.apply(early)).toMatchObject({ applyOutcome: 'not_applied' })
    // Whichever way the Control Store's clock was set meanwhile.
    await w.h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        "UPDATE operations.operation_events SET at = at - interval '1 day' WHERE operation_id = $1",
        [lost.operationId],
      )
      await c.query('COMMIT')
    })
    expect((await resumePlan(t, id)).body['analysis']).toMatchObject({ readback: 'ambiguous' })
    expect(await bySuperuser(t, 'SELECT id FROM public.items')).toEqual([{ id: 110 }])
  })

  it('goes on behind a statement that a lost resume committed, when the catalog proves it', async () => {
    const { t, id } = await failedOnce(
      'rec-proof',
      'CREATE TABLE public.step_two (id int)',
      'CREATE TABLE public.step_two (id int)',
      'DROP TABLE public.step_two',
    )
    const plan = await resumePlan(t, id)
    expect(await killedBeforeDone(t, () => w.apply(plan))).toMatchObject({
      state: 'needs_attention',
    })
    const next = await resumePlan(t, id)
    expect(next.body['analysis']).toMatchObject({ readback: 'present', fromStatement: 2 })
    expect(await w.apply(next)).toMatchObject({ state: 'succeeded' })
  })

  it('believes the recorded failure when a resume was refused before it ran anything', async () => {
    const { t, id } = await failedOnce('rec-refused', ...ADD_TEN)
    // Changed after the start's checks, before the target lock is held.
    const refused = await w.apply(await resumePlan(t, id), {
      wrap: withMigrator(() =>
        bySuperuser(t, 'CREATE TABLE IF NOT EXISTS public.step_hand (id int)'),
      ),
    })
    expect(refused).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    await bySuperuser(t, 'DROP TABLE public.step_hand')
    const next = await resumePlan(t, id)
    expect(next.body['analysis']).toMatchObject({ readback: 'failed_without_effect' })
    expect(await w.apply(next)).toMatchObject({ state: 'succeeded' })
    expect(await bySuperuser(t, 'SELECT id FROM public.items')).toEqual([{ id: 110 }])
  })

  it('believes it too when a resume lost its session before it ran anything', async () => {
    const { t, id } = await failedOnce('rec-early', ...ADD_TEN)
    let killed = 0
    const lost = await w.apply(await resumePlan(t, id), {
      wrap: withMigrator(async () => {
        if (killed > 0) return
        const rows = await bySuperuser(
          t,
          `SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity
            WHERE datname = current_database() AND usename = 'exponetdb_migrator'`,
        )
        killed += rows.length
      }),
    })
    expect(killed).toBe(1)
    expect(lost).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await targetLocks(t)).toBe(0)
    // The bundle is as half-applied as before: discarding it would leave no way out.
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
    const next = await resumePlan(t, id)
    expect(next.body['analysis']).toMatchObject({ readback: 'failed_without_effect' })
    expect(await w.apply(next)).toMatchObject({ state: 'succeeded' })
    expect(await bySuperuser(t, 'SELECT id FROM public.items')).toEqual([{ id: 110 }])
  })

  it('is not passed by an older plan that starts the same migration, or another one, anew', async () => {
    const { t, base } = await targetWithBase('rec-older')
    await bySuperuser(t, 'INSERT INTO public.items VALUES (100)')
    const id = w.ulid()
    const plan = (bundle: Parameters<World['bundle']>[0]) =>
      w.plan(t, { bundles: [w.bundle({ ...bundle, dependsOn: [base] })] })
    const steps = {
      id,
      name: 'data-first',
      declared: 'data_rewrite',
      transactional: false,
      up: 'UPDATE public.items SET id = id + 10 WHERE id < 1000;\nUPDATE public.items SET id = id / 0 WHERE id < 1000;\nCREATE INDEX CONCURRENTLY older_idx ON public.items (id);\n',
    } as const
    const first = await plan(steps)
    const second = await plan(steps)
    const other = await plan({ name: 'other', up: 'CREATE TABLE public.older_other (id int);\n' })
    expect(await w.apply(first)).toMatchObject({ applyOutcome: 'partially_applied' })
    // Only rows were changed: ledger and fingerprint are the ones all three plans bind.
    for (const older of [second, other]) {
      const op = await w.apply(older)
      expect(op).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    }
    expect(await bySuperuser(t, 'SELECT id FROM public.items')).toEqual([{ id: 110 }])
  })

  it('keeps the migration below it from being rolled back', async () => {
    const { t, base } = await targetWithBase('rec-below')
    const below = w.ulid()
    await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id: below,
            name: 'below',
            up: 'CREATE TABLE public.below (id int);\n',
            down: 'DROP TABLE public.below;\n',
            dependsOn: [base],
          }),
        ],
      }),
    )
    const rollback = (id: string) =>
      w.h.serve.transaction('test.recovery.rollback', (tx) =>
        planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, id),
      )
    const early = await rollback(below)
    await bySuperuser(t, 'INSERT INTO public.items VALUES (100)')
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'above',
          declared: 'data_rewrite',
          transactional: false,
          dependsOn: [below],
          up: 'UPDATE public.items SET id = id + 10 WHERE id < 1000;\nUPDATE public.items SET id = id / 0 WHERE id < 1000;\nCREATE INDEX CONCURRENTLY above_idx ON public.items (id);\n',
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(await w.apply(early)).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    for (const either of [below, id]) {
      await expect(rollback(either)).rejects.toMatchObject({
        code: 'MIGRATION_INCOMPLETE',
        details: { migrationId: id },
      })
    }
  })

  it('keeps its bundle from being discarded, whichever attempt was accepted first', async () => {
    const { t, base } = await targetWithBase('rec-discard')
    await bySuperuser(
      t,
      'INSERT INTO public.items VALUES (100)',
      'ALTER TABLE public.items ADD CONSTRAINT small CHECK (id < 105)',
    )
    const id = w.ulid()
    const steps = () =>
      w.plan(t, {
        bundles: [
          w.bundle({
            id,
            name: 'discard-me',
            declared: 'data_rewrite',
            transactional: false,
            dependsOn: [base],
            up: 'UPDATE public.items SET id = id + 10 WHERE id < 1000;\nUPDATE public.items SET id = id / 0 WHERE id < 1000;\nCREATE INDEX CONCURRENTLY discard_idx ON public.items (id);\n',
          }),
        ],
      })
    const closed = await w.apply(await steps())
    expect(closed).toMatchObject({ applyOutcome: 'not_applied' })
    await bySuperuser(t, 'ALTER TABLE public.items DROP CONSTRAINT small')
    const half = await w.apply(await steps())
    expect(half).toMatchObject({ applyOutcome: 'partially_applied' })
    // Accepted before the other one, but it ran after it.
    await controlStore(
      `UPDATE operations.operations SET created_at = created_at - interval '1 hour' WHERE operation_id = '${half.operationId}'`,
    )
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
    // Its worker was lost, nobody could look, and a person stated that it did nothing.
    await controlStore(
      `UPDATE operations.operations SET state = 'failed', apply_outcome = 'not_applied', verification_outcome = 'not_applicable' WHERE operation_id = '${half.operationId}'`,
      `UPDATE migrations.operation_migrations SET apply_outcome = 'not_started' WHERE operation_id = '${half.operationId}'`,
      `INSERT INTO operations.operation_events (operation_id, kind, from_state, to_state, detail) VALUES ('${half.operationId}', 'transition', 'running', 'needs_reconciliation', '{}')`,
    )
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
  })

  it('does not take another revision from a hostile event log (VC-106)', async () => {
    const { t, base } = await targetWithBase('rec-revision')
    const id = w.ulid()
    await bySuperuser(t, 'INSERT INTO public.items VALUES (1)')
    const revision = (up: string, declared = 'additive') =>
      w.plan(t, {
        bundles: [
          w.bundle({ id, name: 'nt-kill', up, declared, transactional: false, dependsOn: [base] }),
        ],
      })
    const one = await w.apply(
      await revision(
        `UPDATE public.items SET id = id / 0 WHERE id = 1;\n${NT_KILL_UP}`,
        'data_rewrite',
      ),
    )
    expect(one).toMatchObject({ applyOutcome: 'not_applied' })
    const two = await revision(NT_KILL_UP)
    expect(await killedWhileIndexing(t, () => w.apply(two))).toMatchObject({
      state: 'needs_attention',
    })
    const again = await resumePlan(t, id)
    const lost = await killedWhileIndexing(t, () => w.apply(again))
    await bySuperuser(
      t,
      'SET session_replication_role = replica',
      `UPDATE exponetdb.migration_events SET operation_id = '${one.operationId}' WHERE migration_id = '${id}'`,
    )
    await expect(resumePlan(t, id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await lockCount(lost.operationId)).toBe(1)
    // The same when no operation is stuck and only the first attempt ran.
    const other = await targetWithBase('rec-revision-b')
    await bySuperuser(other.t, 'INSERT INTO public.items VALUES (1), (2)')
    const id2 = w.ulid()
    const plan = (up: string) =>
      w.plan(other.t, {
        bundles: [
          w.bundle({
            id: id2,
            name: 'nt-two',
            up,
            declared: 'data_rewrite',
            transactional: false,
            dependsOn: [other.base],
          }),
        ],
      })
    const bad = 'UPDATE public.items SET id = id / 0 WHERE id = 1;\n'
    const first = await w.apply(await plan(`${bad}${NT_KILL_UP}`))
    expect(first).toMatchObject({ applyOutcome: 'not_applied' })
    expect(
      await w.apply(
        await plan(`CREATE TABLE public.nt_side (id int);\n${bad}${NT_KILL_UP.split('\n')[1]}\n`),
      ),
    ).toMatchObject({ applyOutcome: 'partially_applied' })
    await bySuperuser(
      other.t,
      'SET session_replication_role = replica',
      `UPDATE exponetdb.migration_events SET operation_id = '${first.operationId}' WHERE migration_id = '${id2}'`,
    )
    await expect(resumePlan(other.t, id2)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

const giveUpPlan = (t: Target, id: string, keepIndex = false) =>
  w.h.serve.transaction('test.recovery.give_up', (tx) =>
    planMigrationGiveUp(tx, w.ctx, w.a, t.record.targetId, id, { keepIndex }),
  )
/** The migrations the target reports as given up and not started again. */
const givenUpOf = async (t: Target) => [...(await observed(t, (tx) => givenUpStarts(tx))).entries()]
const GIVEN = { state: 'succeeded', applyOutcome: 'applied', verificationOutcome: 'passed' }
const relation = async (t: Target, name: string) =>
  (await bySuperuser(t, `SELECT to_regclass('public.${name}')::text AS found`))[0]?.['found']

describe('giving up a migration that stopped part-way', () => {
  it('removes only the INVALID index, keeps what finished, and never calls it applied', async () => {
    const { t, base, id, stuck } = await stuckNontx('rec-give')
    await bySuperuser(t, 'CREATE INDEX of_somebody_else ON public.items (id)')
    const earlier = await resumePlan(t, id)
    const plan = await giveUpPlan(t, id)
    expect(planContentOf(plan)['giveUp']).toMatchObject({
      originalOperationId: stuck.operationId,
      readback: 'invalid_index',
      cleanup: { schema: 'public', name: 'nt_kill_idx' },
      finished: [{ statementIndex: 0, kind: 'CREATE TABLE' }],
      finishedCount: 1,
      stopped: { statementIndex: 1, nothingElseLeft: true, invalidIndex: null },
    })
    const op = await w.apply(plan)
    expect(op).toMatchObject(GIVEN)
    expect(await lockCount(stuck.operationId)).toBe(0)
    expect(await targetLocks(t)).toBe(0)
    expect(await relation(t, 'nt_kill_idx')).toBeNull()
    expect(await relation(t, 'of_somebody_else')).toBe('of_somebody_else')
    expect(await relation(t, 'nt_side')).toBe('nt_side')
    expect(await w.operation(stuck.operationId)).toMatchObject({
      state: 'verification_failed',
      applyOutcome: 'partially_applied',
    })
    // Nowhere is it recorded as applied.
    const ledger = await observed(t, (tx) => readLedgerRows(tx))
    expect(ledger.map((r) => r.migrationId)).not.toContain(id)
    const events = await observed(t, (tx) => readMigrationEvents(tx, { migrationId: id }))
    expect(events.map((e) => e.event)).not.toContain('applied')
    expect(events.at(-1)).toMatchObject({
      event: 'ledger_reconciled',
      operationId: op.operationId,
      detail: { resolution: 'given_up', finished: 1, cleanup: 'public.nt_kill_idx' },
    })
    expect(await readProgress(w.h.worker, op.operationId)).toMatchObject([
      { migrationId: id, applyOutcome: 'not_applied', gate: { givenUp: true, finished: 1 } },
    ])
    expect(await givenUpOf(t)).toEqual([
      [id, { operationId: op.operationId, at: expect.stringMatching(/^\d{4}-.*Z$/) }],
    ])
    // Nothing is left to resume or to give up, and a resume planned earlier runs nothing.
    await expect(resumePlan(t, id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(giveUpPlan(t, id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(w.apply(earlier)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    // The target takes migrations again, also the bundle itself. Unchanged it meets what stayed:
    // nothing of that start takes effect, so the migration still shows as given up.
    const again = (up: string) =>
      w.plan(t, {
        bundles: [w.bundle({ id, name: 'nt-kill', up, transactional: false, dependsOn: [base] })],
      })
    expect(await w.apply(await again(NT_KILL_UP))).toMatchObject({ applyOutcome: 'not_applied' })
    expect(await givenUpOf(t)).toMatchObject([[id, { operationId: op.operationId }]])
    expect(
      await w.apply(await again('CREATE INDEX CONCURRENTLY nt_kill_idx ON public.items (id);\n')),
    ).toMatchObject({ state: 'succeeded' })
    expect(await givenUpOf(t)).toEqual([])
    // Applied now: its text is fixed for good.
    await expect(again(NT_KILL_UP)).rejects.toMatchObject({ code: 'MIGRATION_CHECKSUM_MISMATCH' })
  })

  it('lets the bundle be discarded, and a second stop after it counts again', async () => {
    const { t, base, id } = await stuckNontx('rec-give-discard')
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
    expect(await w.apply(await giveUpPlan(t, id))).toMatchObject(GIVEN)
    await bySuperuser(t, 'DROP TABLE public.nt_side')
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({ id, name: 'nt-kill', up: NT_KILL_UP, transactional: false, dependsOn: [base] }),
      ],
      defaults: { ...DEFAULTS, lockTimeout: '60s' },
    })
    expect(await killedWhileIndexing(t, () => w.apply(plan))).toMatchObject({
      state: 'needs_attention',
    })
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
    // Stopped a second time: it is unfinished again, not given up.
    expect(await givenUpOf(t)).toEqual([])
    const second = await w.apply(await giveUpPlan(t, id))
    expect(second).toMatchObject(GIVEN)
    expect(await givenUpOf(t)).toMatchObject([[id, { operationId: second.operationId }]])
    expect(await discard(t, id)).toMatchObject({ status: 'discarded' })
  })

  it('says what nobody can prove, and works there too', async () => {
    const { t, base } = await targetWithBase('rec-give-data')
    await bySuperuser(t, 'INSERT INTO public.items VALUES (100)')
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'data',
          declared: 'data_rewrite',
          up: 'UPDATE public.items SET id = id + 10 WHERE id = 100;\nCREATE INDEX CONCURRENTLY data_idx ON public.items (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
    })
    const lost = await killedWhile(
      t,
      ['BEGIN', 'SELECT id FROM public.items FOR UPDATE'],
      'UPDATE public.items%',
      () => w.apply(plan),
    )
    expect(lost).toMatchObject({ state: 'needs_attention' })
    const give = await giveUpPlan(t, id)
    expect(planContentOf(give)['giveUp']).toMatchObject({
      readback: 'ambiguous',
      cleanup: null,
      finishedCount: 0,
      stopped: { statementIndex: 0, kind: 'UPDATE', nothingElseLeft: false },
    })
    expect(await w.apply(give)).toMatchObject(GIVEN)
    expect(await targetLocks(t)).toBe(0)
    expect(await bySuperuser(t, 'SELECT id FROM public.items')).toEqual([{ id: 100 }])
  })

  it('leaves an index alone that was there before the statement, valid or not', async () => {
    const { t, base } = await targetWithBase('rec-give-foreign')
    await bySuperuser(
      t,
      'CREATE INDEX taken_idx ON public.items (id)',
      "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.taken_idx'::regclass",
    )
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'taken',
          up: 'CREATE INDEX CONCURRENTLY taken_idx ON public.items (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
    const give = await giveUpPlan(t, id)
    expect(planContentOf(give)['giveUp']).toMatchObject({
      readback: 'failed_without_effect',
      cleanup: null,
      finishedCount: 0,
    })
    expect(await w.apply(give)).toMatchObject(GIVEN)
    expect(await relation(t, 'taken_idx')).toBe('taken_idx')
  })

  it('runs nothing when a resume went on, or the target changed, since it was planned', async () => {
    const { t, id } = await stuckNontx('rec-give-stale')
    const early = await giveUpPlan(t, id)
    expect(
      await killedWhileIndexing(t, async () => w.apply(await resumePlan(t, id))),
    ).toMatchObject({ state: 'needs_attention' })
    await expect(w.apply(early)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    const changed = await w.apply(await giveUpPlan(t, id), {
      wrap: withMigrator(() =>
        bySuperuser(t, 'CREATE TABLE IF NOT EXISTS public.by_hand (id int)'),
      ),
    })
    expect(changed).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await relation(t, 'nt_kill_idx')).toBe('nt_kill_idx')
    // The start is as open as before, also for the way forward.
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
    expect(await w.apply(await resumePlan(t, id))).toMatchObject({ state: 'succeeded' })
  })

  it('that loses its session is found out from the target, and can be planned again', async () => {
    const { t, id } = await stuckNontx('rec-give-lost')
    // While it waits to drop the index: nothing happened.
    const first = await giveUpPlan(t, id)
    const waiting = await killedWhile(
      t,
      ['BEGIN', 'LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE'],
      'LOCK TABLE ONLY%',
      () => w.apply(first),
    )
    expect(waiting).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    // After the index is gone, before the start is closed.
    const second = await giveUpPlan(t, id)
    const half = await killedBeforeDone(t, () => w.apply(second))
    expect(half).toMatchObject({ state: 'verification_failed', applyOutcome: 'partially_applied' })
    expect(await relation(t, 'nt_kill_idx')).toBeNull()
    await expect(discard(t, id)).rejects.toMatchObject(HALF_APPLIED)
    expect(await w.apply(await giveUpPlan(t, id))).toMatchObject(GIVEN)
    expect(await targetLocks(t)).toBe(0)
  })

  /**
   * An INVALID index of the name that the statement uses, made before it. The event log then says
   * what a worker leaves that is lost before the statement; `old` is one of an earlier version.
   */
  async function foreignIndex(slug: string, table: string, old: boolean) {
    const { t, base } = await targetWithBase(slug)
    await bySuperuser(
      t,
      'CREATE TABLE public.elsewhere (id int)',
      `CREATE INDEX taken_idx ON public.${table} (id)`,
      "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.taken_idx'::regclass",
    )
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'taken',
          up: 'CREATE TABLE public.taken_side (id int);\nCREATE INDEX CONCURRENTLY taken_idx ON public.items (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
    await bySuperuser(
      t,
      'SET session_replication_role = replica',
      `DELETE FROM exponetdb.migration_events WHERE migration_id = '${id}' AND event = 'nontx_failed'`,
      ...(old
        ? [
            `UPDATE exponetdb.migration_events SET detail = detail - 'indexBefore' WHERE migration_id = '${id}'`,
          ]
        : []),
    )
    return { t, id }
  }

  it.each([
    ['rec-give-before', 'items', false],
    ['rec-give-other', 'elsewhere', false],
    ['rec-give-other-old', 'elsewhere', true],
  ])(
    'never takes an index of that name for the one of the statement (%s)',
    async (slug, on, old) => {
      const { t, id } = await foreignIndex(slug, on, old)
      const resume = await resumePlan(t, id)
      expect(planContentOf(resume)['resume']).toMatchObject({ readback: 'absent', cleanup: null })
      const give = await giveUpPlan(t, id)
      expect(planContentOf(give)['giveUp']).toMatchObject({ readback: 'absent', cleanup: null })
      expect(await w.apply(give)).toMatchObject(GIVEN)
      expect(await relation(t, 'taken_idx')).toBe('taken_idx')
    },
  )

  it('leaves an index alone when an old event log cannot tell whose it is, and names it', async () => {
    const { t, id } = await foreignIndex('rec-give-old', 'items', true)
    // A resume that could not remove it has not found out whose it is either.
    const resume = await resumePlan(t, id)
    expect(
      await killedWhile(
        t,
        ['BEGIN', 'LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE'],
        'LOCK TABLE ONLY%',
        () => w.apply(resume),
        'pg_cancel_backend',
      ),
    ).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(planContentOf(await resumePlan(t, id))['resume']).toMatchObject({
      readback: 'invalid_index',
      cleanup: { name: 'taken_idx', unproven: true },
    })
    const give = await giveUpPlan(t, id)
    expect(planContentOf(give)['giveUp']).toMatchObject({
      cleanup: null,
      stopped: { invalidIndex: { schema: 'public', name: 'taken_idx' } },
    })
    expect(await w.apply(give)).toMatchObject(GIVEN)
    expect(await relation(t, 'taken_idx')).toBe('taken_idx')
  })

  /** Stopped with an INVALID index, which a resume named in its event but could not remove. */
  const failedCleanup = async (slug: string) => {
    const { t, id } = await stuckNontx(slug)
    const resume = await resumePlan(t, id)
    expect(
      await killedWhile(
        t,
        ['BEGIN', 'LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE'],
        'LOCK TABLE ONLY%',
        () => w.apply(resume),
        'pg_cancel_backend',
      ),
    ).toMatchObject({ applyOutcome: 'partially_applied' })
    return { t, id }
  }

  it('never calls the statement finished because of an index that was there before', async () => {
    const { t, base } = await targetWithBase('rec-give-valid')
    await bySuperuser(t, 'CREATE INDEX taken_idx ON public.items ((id + 1))')
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'taken',
          up: 'CREATE TABLE public.taken_side (id int);\nCREATE INDEX CONCURRENTLY taken_idx ON public.items (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
      defaults: { ...DEFAULTS, lockTimeout: '60s' },
    })
    const lost = await killedWhile(
      t,
      ['BEGIN', 'LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE'],
      'CREATE INDEX CONCURRENTLY%',
      () => w.apply(plan),
    )
    expect(lost).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      readback: 'absent',
      finishedCount: 1,
      stopped: { statementIndex: 1, nothingElseLeft: true },
    })
    // Nor under the new OID that a repair gives it.
    await bySuperuser(t, 'REINDEX INDEX CONCURRENTLY public.taken_idx')
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      readback: 'ambiguous',
      finishedCount: 1,
      cleanup: null,
    })
    expect(await w.apply(await giveUpPlan(t, id))).toMatchObject(GIVEN)
    expect(await relation(t, 'taken_idx')).toBe('taken_idx')
  })

  it('does not remove the index when somebody repairs it meanwhile', async () => {
    const { t, id } = await stuckNontx('rec-give-repair')
    const plan = await giveUpPlan(t, id)
    const dba = await superuserClient(pg17, t.database)
    const watcher = await superuserClient(pg17, t.database)
    try {
      await dba.query('BEGIN')
      await dba.query('REINDEX INDEX public.nt_kill_idx')
      const running = w.apply(plan)
      await expect
        .poll(
          async () =>
            (
              await watcher.query(
                "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE ONLY%'",
              )
            ).rows[0]?.n,
          { timeout: 20_000 },
        )
        .toBe(1)
      await dba.query('COMMIT')
      expect(await running).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    } finally {
      await dba.end()
      await watcher.end()
    }
    expect(await relation(t, 'nt_kill_idx')).toBe('nt_kill_idx')
    // It is what the statement was to build: now it counts as finished.
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      readback: 'present',
      finishedCount: 2,
      cleanup: null,
      stopped: null,
    })
  })

  it('knows the index of a first statement again after a resume could not remove it', async () => {
    const { t, base } = await targetWithBase('rec-first-statement')
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'first',
          up: 'CREATE INDEX CONCURRENTLY first_idx ON public.items (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
      defaults: { ...DEFAULTS, lockTimeout: '60s' },
    })
    const other = ['BEGIN', 'INSERT INTO public.items (id) VALUES (990001)']
    await killedWhile(t, other, 'CREATE INDEX CONCURRENTLY%', () => w.apply(plan))
    const hold = ['BEGIN', 'LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE']
    for (const signal of ['pg_cancel_backend', 'pg_terminate_backend'] as const) {
      const resume = await resumePlan(t, id)
      expect(planContentOf(resume)['resume']).toMatchObject({
        nextStatement: 0,
        readback: 'invalid_index',
        cleanup: { name: 'first_idx' },
      })
      expect(planContentOf(resume)['resume']).not.toHaveProperty('cleanup.unproven')
      await killedWhile(t, hold, 'LOCK TABLE ONLY%', () => w.apply(resume), signal)
    }
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      cleanup: { name: 'first_idx' },
    })
    expect(await w.apply(await resumePlan(t, id))).toMatchObject({ applyOutcome: 'applied' })
  })

  it('counts an index that was repaired after the failure, under its new OID', async () => {
    const { t, id } = await failedCleanup('rec-fixed-new-oid')
    await bySuperuser(t, 'REINDEX INDEX CONCURRENTLY public.nt_kill_idx')
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      readback: 'present',
      cleanup: null,
    })
    expect(await w.apply(await resumePlan(t, id))).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
    })
  })

  it('does not count another index that took the name after the failure', async () => {
    const { t, id } = await failedCleanup('rec-other-index')
    await bySuperuser(t, 'DROP INDEX public.nt_kill_idx')
    await bySuperuser(t, 'CREATE INDEX nt_kill_idx ON public.items ((id + 7))')
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      readback: 'ambiguous',
      finishedCount: 1,
      cleanup: null,
      stopped: { nothingElseLeft: false },
    })
    await bySuperuser(t, 'DROP INDEX public.nt_kill_idx')
    expect(await w.apply(await resumePlan(t, id))).toMatchObject({ applyOutcome: 'applied' })
  })

  it('says nothing was removed when another index took its place meanwhile', async () => {
    const { t, id } = await stuckNontx('rec-give-replaced')
    const plan = await giveUpPlan(t, id)
    const dba = await superuserClient(pg17, t.database)
    const watcher = await superuserClient(pg17, t.database)
    try {
      await dba.query('BEGIN')
      await dba.query('LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE')
      const running = w.apply(plan)
      await expect
        .poll(
          async () =>
            (
              await watcher.query(
                "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE ONLY%'",
              )
            ).rows[0]?.n,
          { timeout: 20_000 },
        )
        .toBe(1)
      await dba.query('ALTER INDEX public.nt_kill_idx RENAME TO nt_kill_old')
      await dba.query('CREATE INDEX nt_kill_idx ON public.items (id)')
      await dba.query('COMMIT')
      expect(await running).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    } finally {
      await dba.end()
      await watcher.end()
    }
    expect(await relation(t, 'nt_kill_idx')).toBe('nt_kill_idx')
  })

  it('names the index its failure recorded, also under another name', async () => {
    const { t, id } = await failedCleanup('rec-give-renamed')
    await bySuperuser(t, 'ALTER INDEX public.nt_kill_idx RENAME TO nt_kill_other')
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      cleanup: null,
      stopped: { invalidIndex: { schema: 'public', name: 'nt_kill_other' } },
    })
  })

  it('leaves the INVALID index where it is on request, for the next migration to drop', async () => {
    const { t, base, id } = await stuckNontx('rec-give-keep')
    const give = await giveUpPlan(t, id, true)
    expect(planContentOf(give)).toMatchObject({
      expectedState: { executionRoles: {} },
      giveUp: { cleanup: null, stopped: { invalidIndex: { name: 'nt_kill_idx' } } },
    })
    expect(await w.apply(give)).toMatchObject(GIVEN)
    expect(await relation(t, 'nt_kill_idx')).toBe('nt_kill_idx')
    // Until it is gone, the verification of every migration names it.
    const next = (name: string, up: string, declared = 'additive') =>
      w.plan(t, { bundles: [w.bundle({ name, up, declared, dependsOn: [base] })] })
    expect(await w.apply(await next('kept', 'CREATE TABLE public.kept (id int);\n'))).toMatchObject(
      { state: 'verification_failed', applyOutcome: 'applied' },
    )
    expect(
      await w.apply(
        await next('drop-kept', 'DROP INDEX public.nt_kill_idx;\n', 'potentially_breaking'),
      ),
    ).toMatchObject({ state: 'succeeded' })
  })

  it('still knows the index of the statement after a resume could not remove it', async () => {
    const { t, id } = await stuckNontx('rec-give-again')
    const plan = await resumePlan(t, id)
    const failed = await killedWhile(
      t,
      ['BEGIN', 'LOCK TABLE public.items IN SHARE UPDATE EXCLUSIVE MODE'],
      'LOCK TABLE ONLY%',
      () => w.apply(plan),
      'pg_cancel_backend',
    )
    expect(failed).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(planContentOf(await giveUpPlan(t, id))['giveUp']).toMatchObject({
      cleanup: { name: 'nt_kill_idx' },
      stopped: { invalidIndex: null },
    })
  })

  it('is recorded from the target when the Control Store could not take it at first', async () => {
    const { t, base, id } = await stuckNontx('rec-give-store')
    await w.h.db.asSuperuser(async (c) => {
      await c.query('CREATE SEQUENCE operations.give_up_tries')
      await c.query('GRANT USAGE ON SEQUENCE operations.give_up_tries TO PUBLIC')
      await c.query(`CREATE FUNCTION operations.refuse_once() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN
          IF nextval('operations.give_up_tries') = 1 THEN
            RAISE EXCEPTION 'not now';
          END IF;
          RETURN NEW;
        END $f$`)
      // The condition belongs to the trigger: the worker also looks again at older operations whose
      // outcome is unknown, and their rows have no gate, where `NULL AND nextval(…)` counts too.
      await c.query(
        "CREATE TRIGGER refuse_once BEFORE INSERT OR UPDATE ON migrations.operation_migrations FOR EACH ROW WHEN (NEW.gate ? 'givenUp') EXECUTE FUNCTION operations.refuse_once()",
      )
    })
    try {
      // An older operation whose outcome is unknown is due for its next look, as on a slow machine.
      await controlStore(
        `UPDATE operations.operations SET updated_at = updated_at - interval '1 day'
          WHERE state = 'needs_attention' AND apply_outcome = 'unknown'`,
      )
      const op = await w.apply(await giveUpPlan(t, id))
      expect(op).toMatchObject(GIVEN)
      // Refused once and then recorded once: one row, one audit event.
      const recorded = await w.h.db.asSuperuser((c) =>
        c.query(
          `SELECT (SELECT count(*)::int FROM migrations.operation_migrations
                    WHERE operation_id = $1 AND gate ? 'givenUp') AS rows,
                  (SELECT count(*)::int FROM audit.audit_events
                    WHERE operation_id = $1 AND action = 'migration.given_up') AS events`,
          [op.operationId],
        ),
      )
      expect(recorded.rows).toEqual([{ rows: 1, events: 1 }])
    } finally {
      await w.h.db.asSuperuser(async (c) => {
        const tries = await c.query('SELECT last_value::int AS n FROM operations.give_up_tries')
        await c.query('DROP TRIGGER refuse_once ON migrations.operation_migrations')
        await c.query('DROP FUNCTION operations.refuse_once()')
        await c.query('DROP SEQUENCE operations.give_up_tries')
        expect(tries.rows).toEqual([{ n: 2 }])
      })
    }
    // The bundle is free again: with another text, and to be discarded.
    await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'nt-kill',
          up: 'CREATE INDEX CONCURRENTLY nt_kill_idx ON public.items (id);\n',
          transactional: false,
          dependsOn: [base],
        }),
      ],
    })
  })

  it('counts when a person ended it as applied, without a record of the engine', async () => {
    const { t, id } = await stuckNontx('rec-give-release')
    const op = await w.apply(await giveUpPlan(t, id))
    await controlStore(
      `DELETE FROM migrations.operation_migrations WHERE operation_id = '${op.operationId}'`,
    )
    expect(await discard(t, id)).toMatchObject({ status: 'discarded' })
  })

  it('makes every plan from before it stale, also when only rows were changed', async () => {
    const { t, base } = await targetWithBase('rec-give-older')
    await bySuperuser(t, 'INSERT INTO public.items VALUES (100)')
    const below = w.ulid()
    await w.apply(
      await w.plan(t, {
        bundles: [
          w.bundle({
            id: below,
            name: 'below',
            up: 'CREATE TABLE public.give_below (id int);\n',
            down: 'DROP TABLE public.give_below;\n',
            dependsOn: [base],
          }),
        ],
      }),
    )
    const id = w.ulid()
    const steps = () =>
      w.plan(t, {
        bundles: [
          w.bundle({
            id,
            name: 'data-first',
            declared: 'data_rewrite',
            transactional: false,
            dependsOn: [base],
            up: 'UPDATE public.items SET id = id + 10 WHERE id < 1000;\nUPDATE public.items SET id = id / 0 WHERE id < 1000;\nCREATE INDEX CONCURRENTLY give_older_idx ON public.items (id);\n',
          }),
        ],
      })
    const other = () =>
      w.plan(t, {
        bundles: [
          w.bundle({
            name: 'other',
            up: 'CREATE TABLE IF NOT EXISTS public.give_other (id int);\n',
            dependsOn: [base],
          }),
        ],
      })
    const rollback = () =>
      w.h.serve.transaction('test.recovery.rollback', (tx) =>
        planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, below),
      )
    const first = await steps()
    expect(planContentOf(first)['expectedState']).not.toHaveProperty('givenUpSeq')
    const older = [await steps(), await other(), await rollback()]
    expect(await w.apply(first)).toMatchObject({ applyOutcome: 'partially_applied' })
    expect(await w.apply(await giveUpPlan(t, id))).toMatchObject(GIVEN)
    for (const plan of older) {
      await expect(w.apply(plan)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    }
    expect(await bySuperuser(t, 'SELECT id FROM public.items')).toEqual([{ id: 110 }])
    // Planned now, they know it: the target takes them.
    expect(await w.apply(await rollback())).toMatchObject({ state: 'succeeded' })
    expect(await w.apply(await other())).toMatchObject({ state: 'succeeded' })
  })

  it('has nothing to give up on a migration that was applied or never stopped', async () => {
    const { t, base } = await targetWithBase('rec-give-none')
    await expect(giveUpPlan(t, base)).rejects.toMatchObject({ code: 'MIGRATION_ALREADY_APPLIED' })
    await expect(giveUpPlan(t, w.ulid())).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
