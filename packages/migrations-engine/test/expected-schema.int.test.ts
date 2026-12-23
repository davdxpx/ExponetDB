import { MigrationPlanAnalysisSchema } from '@exponetdb/contracts'
import {
  type DriftResult,
  driftCheckView,
  insertBaseline,
  MigrationBaselineStore,
  observeSchema,
  openFindings,
  persistSnapshot,
  RegistrationSnapshotStore,
  runDriftCheck,
} from '@exponetdb/diagnostics'
import type { JsonObject } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import type { Connector } from '@exponetdb/registry'
import { runAsSuperuser, serverFor, superuserClient } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ingestBundles,
  planMigrationGiveUp,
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
      recordGivenUp: (input) => new MigrationBaselineStore(deps()).recordGivenUp(input),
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
/** Nothing differs, but what is expected is not known: one finding, nothing resolved. */
async function expectUnknown(t: Target) {
  const r = await check(t)
  expect(r.check).toMatchObject({ status: 'drifted', drifted: 1, resolved: 0 })
  expect(r.items).toEqual([])
  const codes = (await openFindings(w.h.worker, t.record.targetId, 'drift')).map((f) => f.code)
  expect(codes.filter((c) => c === 'expected_schema_unknown')).toHaveLength(1)
}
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

async function rollback(t: Target, migrationId: string) {
  const plan = await w.h.serve.transaction('test.expected.rollback', (tx) =>
    planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, migrationId, {}),
  )
  expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
}

/** Applies one migration that creates one table; `verified: false` makes its verification fail. */
async function apply(
  t: Target,
  name: string,
  options: {
    verified?: boolean
    down?: boolean
    up?: string
    declared?: 'potentially_breaking' | 'destructive'
  } = {},
) {
  const id = w.ulid()
  const verified = options.verified !== false
  const op = await w.apply(
    await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: name.replaceAll('_', '-'),
          up: options.up ?? table(name),
          ...(options.declared === undefined ? {} : { declared: options.declared }),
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
  passes = true,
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
  const { verificationOutcome } = await w.apply(plan)
  expect(verificationOutcome === 'passed').toBe(passes)
}

describe('a verification that failed and was corrected later', () => {
  it('ends the findings of every later migration by itself, and the next one is adopted again', async () => {
    const t = await w.registerTarget('exp-a', 'nonprod')
    await apply(t, 'a_one')
    expect((await check(t)).check.status).toBe('clean')
    const failed = await apply(t, 'a_two', { verified: false })
    await apply(t, 'a_three')
    // Not verified yet: what it changed is not expected; what its successor changed is.
    expect(drifted(await check(t))).toEqual(['public.a_two'])
    expect(await open(t)).toBe(2)

    await correct(t, failed, 'a_two')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0, resolved: 2 })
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
    expect(drifted(await check(t))).toEqual(['public.c_hand'])
  })

  it('stays a deviation when it lies between two verified migrations, also after a corrected one', async () => {
    const t = await w.registerTarget('exp-d', 'nonprod')
    const failed = await apply(t, 'd_one', { verified: false })
    await byHand(t, 'CREATE TABLE public.d_hand (id int)')
    await apply(t, 'd_two')
    await correct(t, failed, 'd_one')
    await apply(t, 'd_three')
    expect(drifted(await check(t))).toEqual(['public.d_hand'])
  })

  it('shows as one deviation, however many migrations follow, and ends when it is undone', async () => {
    const t = await w.registerTarget('exp-p', 'nonprod')
    await apply(t, 'p_one')
    await byHand(t, 'ALTER TABLE public.p_one ADD COLUMN by_hand int')
    for (const name of ['p_two', 'p_three', 'p_four']) await apply(t, name)
    // Two migrations of one operation: no snapshot was taken between them.
    const plan = await w.plan(t, {
      bundles: ['p_five', 'p_six'].map((name) =>
        w.bundle({ name: name.replace('_', '-'), up: table(name), verify: checks(name, true) }),
      ),
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    const r = await check(t)
    expect(r.items.map(({ item }) => [item.code, item.entry.key.join('.')])).toEqual([
      ['object_added', 'public.p_one.by_hand'],
    ])
    await byHand(t, 'ALTER TABLE public.p_one DROP COLUMN by_hand')
    expect((await check(t)).check.status).toBe('clean')
    // The next migration closes the gap: what it left is recorded as the new baseline.
    await apply(t, 'p_seven')
    const closed = (await check(t)).check
    expect(closed.status).toBe('clean')
    expect(closed.baselineFingerprint).toBe(closed.currentFingerprint)
    await byHand(t, 'DROP TABLE public.p_three')
    expect(drifted(await check(t))).toEqual(['public.p_three'])
  })

  it('stays a deviation when a later migration changes the same object', async () => {
    const t = await w.registerTarget('exp-q', 'nonprod')
    await apply(t, 'q_one')
    await byHand(t, 'GRANT SELECT ON public.q_one TO PUBLIC')
    const up = 'ALTER TABLE public.q_one SET (fillfactor = 70);\n'
    const plan = await w.plan(t, {
      bundles: [w.bundle({ name: 'q-two', up, verify: checks('q_one', true) })],
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    const r = await check(t)
    expect(drifted(r)).toEqual(['public.q_one'])
    expect(r.items[0]?.item.severity).toBe('critical')
    // Only the change by hand is the deviation: without it nothing is left.
    await byHand(t, 'REVOKE SELECT ON public.q_one FROM PUBLIC')
    expect((await check(t)).check.status).toBe('clean')
  })

  it('is never clean when a migration changed the same attribute', async () => {
    const t = await w.registerTarget('exp-x', 'nonprod')
    await apply(t, 'x_one')
    await byHand(t, 'ALTER TABLE public.x_one SET (fillfactor = 80)')
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'x-two',
          up: 'ALTER TABLE public.x_one SET (fillfactor = 70);\n',
          verify: checks('x_one', true),
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    expect((await check(t)).check).toMatchObject({ status: 'drifted', drifted: 1 })
    // Neither change is there any more: the migration's is missing. Said next to other deviations.
    await byHand(
      t,
      'ALTER TABLE public.x_one RESET (fillfactor)',
      'CREATE TABLE public.x_other (id int)',
    )
    expect(drifted(await check(t))).toEqual(['public.x_other'])
    const codes = (await openFindings(w.h.worker, t.record.targetId, 'drift')).map((f) => f.code)
    expect(codes).toContain('expected_schema_unknown')
    await byHand(t, 'DROP TABLE public.x_other')
    await check(t)
    await expectUnknown(t)
    await apply(t, 'x_three')
    await expectUnknown(t)
    // What does not concern the object still opens and ends.
    await byHand(t, 'CREATE TABLE public.x_hand (id int)')
    const { opened } = (await check(t)).check
    expect(opened).toBeGreaterThan(0)
    await byHand(t, 'DROP TABLE public.x_hand')
    expect((await check(t)).check).toMatchObject({
      status: 'drifted',
      drifted: 1,
      resolved: opened,
    })
  })

  it('is never clean when a migration renamed the object', async () => {
    const t = await w.registerTarget('exp-z', 'nonprod')
    await apply(t, 'z_one')
    await byHand(t, 'GRANT SELECT ON public.z_one TO PUBLIC')
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'z-two',
          declared: 'potentially_breaking',
          up: 'ALTER TABLE public.z_one RENAME TO z_two;\n',
          verify: null,
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    await expectUnknown(t)
    await apply(t, 'z_three')
    await expectUnknown(t)
  })

  it('does not cover for a verified migration behind it that is undone by hand', async () => {
    const t = await w.registerTarget('exp-t', 'nonprod')
    await apply(t, 't_one')
    await byHand(t, 'CREATE TABLE public.t_hand (id int)')
    await apply(t, 't_two')
    await byHand(t, 'DROP TABLE public.t_hand')
    expect((await check(t)).check.status).toBe('clean')
    // Back at the recorded baseline, yet t_two is expected.
    await byHand(t, 'DROP TABLE public.t_two')
    expect(drifted(await check(t))).toEqual(['public.t_two'])
    await apply(t, 't_three')
    expect(drifted(await check(t))).toEqual(['public.t_two'])
  })

  it('is never clean when the schema of a migration behind it was not kept', async () => {
    const t = await w.registerTarget('exp-u', 'nonprod')
    await apply(t, 'u_one')
    await byHand(t, 'CREATE TABLE public.u_hand (id int)')
    keep = false
    await apply(t, 'u_two').finally(() => {
      keep = true
    })
    await apply(t, 'u_three')
    const before = await check(t)
    expect(drifted(before)).toEqual(expect.arrayContaining(['public.u_hand', 'public.u_two']))
    await byHand(t, 'DROP TABLE public.u_hand', 'DROP TABLE public.u_two')
    await expectUnknown(t)
  })

  it('does not make a migration that finishes during a check look undone or foreign', async () => {
    const t = await w.registerTarget('exp-v', 'nonprod')
    await apply(t, 'v_one')
    await byHand(t, 'CREATE TABLE public.v_hand (id int)')
    await apply(t, 'v_two')
    /** A check during which `work` runs once, right before or right after its first snapshot. */
    const during = (when: 'before' | 'after', work: () => Promise<unknown>) => {
      let done = false
      const once = async () => {
        if (!done) {
          done = true
          await work()
        }
      }
      const real = w.h.workerConnector
      const connector = new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target)
          if (prop !== 'forTarget') return typeof value === 'function' ? value.bind(target) : value
          return async (...args: Parameters<typeof real.forTarget>) => {
            if (when === 'before') await once()
            const opened = await real.forTarget(...args)
            const close = opened.session.close.bind(opened.session)
            opened.session.close = async () => {
              await close()
              if (when === 'after') await once()
            }
            return opened
          }
        },
      })
      return runDriftCheck({ ...deps(), connector }, t.record, 'schedule')
    }
    expect(drifted(await during('after', () => apply(t, 'v_three')))).toEqual(['public.v_hand'])
    expect(drifted(await during('before', () => apply(t, 'v_four')))).toEqual(['public.v_hand'])
    // Rolled back right after the snapshot: its objects are not foreign.
    const undo = await apply(t, 'v_five', { down: true })
    expect(drifted(await during('after', () => rollback(t, undo)))).toEqual(['public.v_hand'])
  })

  it('keeps its severity when a migration is applied on top of it', async () => {
    const t = await w.registerTarget('exp-e', 'nonprod')
    await apply(t, 'e_one')
    await byHand(t, 'GRANT SELECT ON public.e_one TO PUBLIC')
    await apply(t, 'e_two')
    const r = await check(t)
    expect(drifted(r)).toEqual(['public.e_one'])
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
    expect(drifted(await check(t))).toEqual(['public.i_one'])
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
    await expectUnknown(t)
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

describe('where a deviation comes from', () => {
  const origins = (r: DriftResult) =>
    Object.fromEntries(
      r.items.map(({ item, origin }) => [item.entry.key.slice(1).join('.'), origin]),
    )

  it('is dated between two stored schemas, and stays so while migrations follow', async () => {
    const t = await w.registerTarget('org-a', 'nonprod')
    await apply(t, 'oa_one')
    expect((await check(t)).check.status).toBe('clean')
    const before = new Date().toISOString()
    await byHand(t, 'ALTER TABLE public.oa_one SET (fillfactor = 80)')
    const r = await check(t)
    const origin = origins(r)['oa_one']
    expect(origin).toMatchObject({ cause: 'outside', operationId: null })
    expect((origin?.after ?? '~') < before && before < (origin?.by ?? '')).toBe(true)
    const [finding] = await openFindings(w.h.worker, t.record.targetId, 'drift')
    expect(finding?.summary).toMatch(
      /^table public\.oa_one changed: \w+\. (Made|Began) outside ExponetDB, between .* UTC\. /,
    )
    await apply(t, 'oa_two')
    expect(origins(await check(t))['oa_one']).toEqual({ ...origin, operationsSince: true })
    // A finding from before origins were kept is dated by the stored schemas, too.
    await w.h.db.asSuperuser((c) =>
      c.query(
        `UPDATE observation.findings SET details = details - 'origin', occurrences = occurrences + 1 WHERE target_id = '${t.record.targetId}'`,
      ),
    )
    expect(origins(await check(t))['oa_one']).toMatchObject({
      cause: 'outside',
      after: origin?.after,
    })
  })

  it('does not say to undo what an operation made or changed after the change by hand', async () => {
    const t = await w.registerTarget('org-g', 'nonprod')
    await apply(t, 'og_one')
    await byHand(
      t,
      'CREATE TABLE public.og_two (id int)',
      'CREATE TABLE public.og_three (id int)',
      `ALTER TABLE public.og_three OWNER TO ${OWNER}`,
    )
    expect(origins(await check(t))['og_two']?.cause).toBe('outside')
    // Removed as the finding says, and made again by a migration that does not pass.
    await byHand(t, 'DROP TABLE public.og_two')
    await apply(t, 'og_two', { verified: false, up: 'CREATE TABLE public.og_two (id int);\n' })
    // And a verified migration that builds on what was made by hand.
    await apply(t, 'og_three', { up: 'ALTER TABLE public.og_three ADD COLUMN note text;\n' })
    const r = await check(t)
    for (const name of ['og_two', 'og_three']) {
      const origin = origins(r)[name]
      expect(origin?.cause !== 'outside' || origin.operationsSince).toBe(true)
    }
    for (const f of await openFindings(w.h.worker, t.record.targetId, 'drift')) {
      expect(f.summary).not.toMatch(/Made outside/)
    }
  })

  it('is told from what a migration did before the first check saw it', async () => {
    const t = await w.registerTarget('org-b', 'nonprod')
    await apply(t, 'ob_one')
    await byHand(t, 'ALTER TABLE public.ob_one SET (fillfactor = 80)')
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'ob-two',
          up: 'GRANT SELECT ON public.ob_one TO pg_monitor;\n',
          verify: checks('ob_one', true),
        }),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
    // The migration changed the table last, and is verified: what deviates was there before.
    expect(origins(await check(t))['ob_one']).toMatchObject({ cause: 'outside' })
  })

  it('is never called made outside when a migration made the object or was at work', async () => {
    const t = await w.registerTarget('org-d', 'nonprod')
    await apply(t, 'od_one')
    await apply(t, 'od_two', { verified: false })
    expect(origins(await check(t))['od_two']?.cause).toBe('operation')
    // Changed by hand on top of what the migration made: not the migration's alone, nor made outside.
    await byHand(t, 'GRANT SELECT ON public.od_two TO PUBLIC')
    expect(origins(await check(t))['od_two']?.cause).toBe('unclear')
    // The same without a check in between.
    await apply(t, 'od_three', { verified: false })
    await byHand(t, 'GRANT SELECT ON public.od_three TO PUBLIC')
    expect(origins(await check(t))['od_three']?.cause).toBe('unclear')
    // Removed by hand, seen so, and made again by hand just as it was.
    await byHand(t, 'DROP TABLE public.od_two, public.od_three')
    await check(t)
    await byHand(
      t,
      'CREATE TABLE public.od_three (id int)',
      `ALTER TABLE public.od_three OWNER TO ${OWNER}`,
    )
    expect(origins(await check(t))['od_three']?.cause).not.toBe('operation')

    // Changed by hand before a migration that touches it and does not pass.
    const u = await w.registerTarget('org-f', 'nonprod')
    await apply(u, 'of_one')
    await byHand(u, 'ALTER TABLE public.of_one SET (fillfactor = 80)')
    const grant = 'GRANT SELECT ON public.of_one TO pg_monitor;\n'
    await apply(u, 'of_two', { verified: false, up: `${table('of_two')}${grant}` })
    expect(origins(await check(u))['of_one']?.cause).not.toBe('operation')

    // An operation that has not ended writes no event while it works.
    const s = await w.registerTarget('org-e', 'nonprod')
    await apply(s, 'oe_one')
    const holder = await superuserClient(pg17, s.database)
    try {
      await holder.query('BEGIN')
      await holder.query('LOCK TABLE public.oe_one IN SHARE UPDATE EXCLUSIVE MODE')
      const plan = await w.plan(s, {
        bundles: [
          w.bundle({
            name: 'oe-two',
            up: 'ALTER TABLE public.oe_one SET (fillfactor = 70);\n',
            verify: checks('oe_one', true),
          }),
        ],
      })
      const applied = w.apply(plan)
      for (let i = 0, waits = false; i < 100 && !waits; i++) {
        await new Promise((r) => setTimeout(r, 50))
        const q = await holder.query(
          `SELECT FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'oe_one' AND NOT l.granted`,
        )
        waits = q.rowCount === 1
      }
      await holder.query('CREATE TABLE public.oe_hand (id int)')
      await holder.query('COMMIT')
      const during = await check(s)
      await applied
      expect(origins(during)['oe_hand']?.cause).toBe('unclear')
    } finally {
      await holder.end()
    }
  })

  it('names the operation whose migration did not pass its verification', async () => {
    const t = await w.registerTarget('org-c', 'nonprod')
    await apply(t, 'oc_one')
    const id = await apply(t, 'oc_two', { verified: false })
    await byHand(t, 'CREATE TABLE public.oc_hand (id int)')
    const r = await check(t)
    const { rows } = await w.h.worker.query(
      'test.origin.operation',
      `SELECT operation_id FROM migrations.ledger_mirror WHERE target_id = $1 ORDER BY applied_seq DESC LIMIT 1`,
      [t.record.targetId],
    )
    const operation = rows[0]?.text('operation_id')
    expect(origins(r)['oc_two']).toMatchObject({ cause: 'operation', operationId: operation })
    expect(origins(r)['oc_hand']).toMatchObject({ operationId: null })
    const explained = driftCheckView(r).findings.filter((f) => f.explainedByOperationId !== null)
    expect(new Set(explained.map((f) => f.explainedByOperationId))).toEqual(new Set([operation]))
    expect(explained.map((f) => f.object).filter((o) => !o?.includes('oc_two'))).toEqual([])
    // Verified again, and changed by hand before the next check: not that operation any more.
    await byHand(t, 'DROP TABLE public.oc_hand')
    await correct(t, id, 'oc_two')
    await byHand(t, 'GRANT SELECT ON public.oc_two TO PUBLIC')
    expect(origins(await check(t))['oc_two']).toMatchObject({ operationId: null })
  })

  it('counts an operation on extensions, whose plan names a cluster', async () => {
    // Last here: from now on it counts for the other targets of this file, too.
    const t = await w.registerTarget('org-h', 'nonprod')
    await apply(t, 'oh_one')
    expect((await check(t)).check.status).toBe('clean')
    const other = await w.registerTarget('org-i', 'nonprod')
    await apply(other, 'oi_one')
    // Stands for the node's operation: only its kind and its other target matter here,
    // and a kind cannot be changed otherwise.
    await w.h.db.asSuperuser((c) =>
      c.query(`SET session_replication_role = replica;
         UPDATE operations.operations o SET kind = 'postgres.extensions.apply' FROM operations.plans p
        WHERE p.plan_id = o.plan_id AND p.target_id = '${other.record.targetId}'`),
    )
    await byHand(t, 'CREATE TABLE public.oh_hand (id int)')
    expect(origins(await check(t))['oh_hand']).toMatchObject({
      cause: 'unclear',
      operationId: null,
    })
  })
})

describe('a change another session commits while an operation runs', () => {
  /** Changes the target by hand when the operation opens its session for `role` the `nth` time. */
  const when = (role: string, nth: number, change: () => Promise<void>) => {
    let seen = 0
    return (inner: Connector): Connector =>
      new Proxy(inner, {
        get(target, name) {
          if (name !== 'forTarget') {
            const value = Reflect.get(target, name, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
          return async (...args: Parameters<Connector['forTarget']>) => {
            if (args[1] === role && args[3]?.endpointId !== undefined && ++seen === nth) {
              await change()
            }
            return target.forTarget(...args)
          }
        },
      })
  }

  it('ends the migration, which can be planned again, and stays visible', async () => {
    const t = await w.registerTarget('dur-a', 'nonprod')
    await apply(t, 'da_one')
    const plan = await w.plan(t, {
      bundles: [w.bundle({ name: 'da-two', up: table('da_two'), verify: checks('da_two', true) })],
    })
    // The first read is before the statements, the second right before COMMIT.
    const op = await w.apply(plan, {
      wrap: when('observer', 2, () => byHand(t, 'CREATE TABLE public.da_hand (id int)')),
    })
    expect(op).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    const { rows } = await w.h.worker.query(
      'test.during.failure',
      `SELECT count(*)::int AS n FROM operations.operation_events
        WHERE operation_id = $1 AND detail->>'errorCode' = 'PLAN_STALE'
          AND detail->'changedBindings' ? 'fingerprint'`,
      [op.operationId],
    )
    expect(rows[0]?.int('n')).toBeGreaterThan(0)
    expect(drifted(await check(t))).toEqual(['public.da_hand'])
    await apply(t, 'da_two')
    expect(drifted(await check(t))).toEqual(['public.da_hand'])
  })

  it('stops before the next migration of the plan, and what ran stays applied', async () => {
    const t = await w.registerTarget('dur-b', 'nonprod')
    await apply(t, 'db_one')
    const plan = await w.plan(t, {
      bundles: ['db_two', 'db_three'].map((name) =>
        w.bundle({ name: name.replace('_', '-'), up: table(name), verify: checks(name, true) }),
      ),
    })
    // The third read is the one before the second migration.
    const op = await w.apply(plan, {
      wrap: when('observer', 3, () => byHand(t, 'CREATE TABLE public.db_hand (id int)')),
    })
    expect(op.applyOutcome).toBe('partially_applied')
    expect(drifted(await check(t))).toEqual(['public.db_hand'])
    await apply(t, 'db_three')
    expect(drifted(await check(t))).toEqual(['public.db_hand'])
  })

  it('is not suspected when the migrations of a plan change many kinds of objects', async () => {
    const t = await w.registerTarget('dur-e', 'nonprod')
    const up = [
      "CREATE TYPE public.de_kind AS ENUM ('a', 'b')",
      "CREATE TABLE public.de_one (id bigint GENERATED ALWAYS AS IDENTITY, k public.de_kind DEFAULT 'a', at date NOT NULL) PARTITION BY RANGE (at)",
      "CREATE TABLE public.de_part PARTITION OF public.de_one FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
      'CREATE INDEX de_ix ON public.de_one (k)',
      'CREATE VIEW public.de_view AS SELECT k FROM public.de_one',
      "CREATE FUNCTION public.de_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'",
      'ALTER TABLE public.de_one ENABLE ROW LEVEL SECURITY',
      'CREATE POLICY de_policy ON public.de_one USING (true)',
      'GRANT SELECT ON public.de_one TO pg_monitor',
    ]
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          name: 'de-one',
          declared: 'potentially_breaking',
          up: `${up.join(';\n')};\n`,
          verify: checks('de_one', true),
        }),
        ...['de_two', 'de_three'].map((name) =>
          w.bundle({ name: name.replace('_', '-'), up: table(name), verify: checks(name, true) }),
        ),
      ],
    })
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded', applyOutcome: 'applied' })
    expect((await check(t)).check.status).toBe('clean')
  })

  it('is a deviation of its own when it comes right after the last migration', async () => {
    const t = await w.registerTarget('dur-d', 'nonprod')
    await apply(t, 'dd_one')
    const plan = await w.plan(t, {
      bundles: [w.bundle({ name: 'dd-two', up: table('dd_two'), verify: checks('dd_two', true) })],
    })
    let done = false
    const wrap = (inner: Connector): Connector =>
      Object.assign(Object.create(inner) as Connector, {
        forTarget: async (...args: Parameters<Connector['forTarget']>) => {
          if (args[1] === 'verifier' && !done) {
            done = true
            await byHand(t, 'CREATE TABLE public.dd_hand (id int)')
          }
          return inner.forTarget(...args)
        },
      })
    await w.apply(plan, { wrap })
    expect(done).toBe(true)
    expect(drifted(await check(t))).toContain('public.dd_hand')
  })

  it('ends a rollback too', async () => {
    const t = await w.registerTarget('dur-c', 'nonprod')
    await apply(t, 'dc_one')
    const id = await apply(t, 'dc_two', { down: true })
    const plan = await w.h.serve.transaction('test.expected.rollback', (tx) =>
      planMigrationRollback(tx, w.ctx, w.a, t.record.targetId, id, {}),
    )
    const op = await w.apply(plan, {
      wrap: when('observer', 2, () => byHand(t, 'CREATE TABLE public.dc_hand (id int)')),
    })
    expect(op).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(drifted(await check(t))).toEqual(['public.dc_hand'])
  })
})

describe('a verified migration that somebody undid by hand', () => {
  it('stays expected when it is verified again and fails', async () => {
    const t = await w.registerTarget('exp-aa', 'nonprod')
    const up = `${table('aa_one')}CREATE INDEX aa_ix ON public.aa_one (id);\n`
    const id = await apply(t, 'aa_one', { verified: false, up })
    await correct(t, id, 'aa_one', { up })
    expect((await check(t)).check.status).toBe('clean')
    await byHand(t, 'DROP INDEX public.aa_ix')
    expect((await check(t)).check).toMatchObject({ status: 'drifted', drifted: 1 })
    await correct(t, id, 'aa_one', { up }, false)
    expect((await check(t)).check).toMatchObject({ status: 'drifted', drifted: 1 })
  })
})

describe('an expected schema that is not known', () => {
  it('is not made up for by a migration that follows', async () => {
    const t = await w.registerTarget('exp-w', 'nonprod')
    keep = false
    await apply(t, 'w_one', { verified: false })
      .then((id) => correct(t, id, 'w_one'))
      .finally(() => {
        keep = true
      })
    await byHand(t, 'DROP TABLE public.w_one')
    await apply(t, 'w_two')
    await expectUnknown(t)
  })
})

describe('a migration that stopped part-way and was resumed', () => {
  /** A table and a concurrent index whose build runs into a lock timeout: an invalid index is left. */
  async function stopped(slug: string, name: string, verified = true, more = '') {
    const t = await w.registerTarget(slug, 'nonprod')
    await apply(t, name, { up: `${table(name)}${more}` })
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
  it.each([
    ['exp-ga', 'ga', 'clean'],
    ['exp-gb', 'gb', 'drifted'],
  ])(
    'leaves nothing unexpected when it is given up, unless somebody changed more (%s, %s)',
    async (slug, name, status) => {
      const { t, id } = await stopped(slug, name)
      if (status === 'drifted') await byHand(t, `CREATE TABLE public.${name}_hand (id int)`)
      const plan = await w.h.serve.transaction('test.expected.give_up', (tx) =>
        planMigrationGiveUp(tx, w.ctx, w.a, t.record.targetId, id),
      )
      expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })
      const r = await check(t)
      expect(r.check.status).toBe(status)
      // What stays of the migration is not accepted together with a change nobody approved.
      expect(drifted(r)).toEqual(
        status === 'clean' ? [] : [`public.${name}_hand`, `public.${name}_side`],
      )
      await apply(t, `${name}_next`)
      expect((await check(t)).check.status).toBe(status)
    },
  )

  it('leaves nothing accepted when another index went while it removed its own', async () => {
    const { t, id } = await stopped(
      'exp-gc',
      'gc',
      true,
      'CREATE TABLE public.gc_more (id int);\nCREATE INDEX gc_other ON public.gc_more (id);\n',
    )
    const plan = await w.h.serve.transaction('test.expected.give_up', (tx) =>
      planMigrationGiveUp(tx, w.ctx, w.a, t.record.targetId, id),
    )
    const holder = await superuserClient(pg17, t.database)
    // Within a transaction the view keeps showing what it showed first.
    const watcher = await superuserClient(pg17, t.database)
    try {
      // The removal waits for this lock, and somebody drops another index meanwhile.
      await holder.query('BEGIN')
      await holder.query('LOCK TABLE public.gc IN SHARE UPDATE EXCLUSIVE MODE')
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
      await byHand(t, 'DROP INDEX public.gc_other')
      await holder.query('ROLLBACK')
      expect(await running).toMatchObject({ state: 'succeeded' })
    } finally {
      await holder.end()
      await watcher.end()
    }
    expect((await check(t)).check.status).toBe('drifted')
  })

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

  it('is not adopted when somebody put the schema back to where the operation had started', async () => {
    const t = await w.registerTarget('exp-s', 'nonprod')
    await apply(t, 's_one')
    // A change by hand first: no earlier snapshot shows the schema the operation starts from.
    await byHand(t, 'CREATE TABLE public.s_hand (id int)')
    const id = w.ulid()
    const plan = await w.plan(t, {
      bundles: [
        w.bundle({
          id,
          name: 'two-steps',
          transactional: false,
          verify: checks('s_one', true),
          up: 'ALTER TABLE public.s_one SET (fillfactor = 70);\nCREATE INDEX CONCURRENTLY s_idx ON public.s_one (id);\n',
        }),
      ],
    })
    const holder = await superuserClient(pg17, t.database)
    try {
      await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await holder.query('SELECT 1')
      expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await holder.end()
    }
    await byHand(t, 'DROP INDEX public.s_idx', 'ALTER TABLE public.s_one RESET (fillfactor)')
    const again = await w.h.serve.transaction('test.expected.resume_start', (tx) =>
      planMigrationResume(tx, w.ctx, w.a, t.record.targetId, id, {}),
    )
    expect(await w.apply(again)).toMatchObject({ state: 'succeeded' })
    expect(drifted(await check(t))).toEqual(
      expect.arrayContaining(['public.s_hand', 'public.s_idx']),
    )
  })

  it('is not adopted when no snapshot of the interruption was kept', async () => {
    keep = false
    const { t, id } = await stopped('exp-o', 'o_one').finally(() => {
      keep = true
    })
    await resume(t, id)
    expect((await check(t)).check.status).toBe('drifted')
    // Undone by hand it is missing: only a person may decide that this is fine.
    await byHand(t, 'DROP TABLE public.o_one_side', 'DROP INDEX IF EXISTS public.o_one_idx')
    await expectUnknown(t)
    const undo = await apply(t, 'o_two', { down: true })
    expect((await check(t)).check.status).toBe('drifted')
    // Nor does a rollback adopt it.
    await rollback(t, undo)
    expect((await check(t)).check.status).toBe('drifted')
  })

  it('is not expected when its verification failed: undone by hand nothing is left', async () => {
    keep = false
    const { t, id } = await stopped('exp-y', 'y_one', false).finally(() => {
      keep = true
    })
    await resume(t, id, 'verification_failed')
    expect((await check(t)).check.status).toBe('drifted')
    await byHand(t, 'DROP TABLE public.y_one_side', 'DROP INDEX IF EXISTS public.y_one_idx')
    expect((await check(t)).check.status).toBe('clean')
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

  it.each([
    ['exp-ra', 'ra', 0, 'clean'],
    ['exp-rb', 'rb', 0, 'drifted'],
    // With a statement before it: the later resumes write no start of their own.
    ['exp-rc', 'rc', 1, 'clean'],
    ['exp-rd', 'rd', 1, 'drifted'],
  ])(
    'is expected only when nothing was changed between its attempts (%s, %s, after %i statements)',
    async (slug, x, before, status) => {
      const t = await w.registerTarget(slug, 'nonprod')
      await apply(t, `${x}_one`)
      const id = w.ulid()
      await byHand(t, `INSERT INTO public.${x}_one VALUES (1), (1)`)
      const plan = await w.plan(t, {
        bundles: [
          w.bundle({
            id,
            name: 'unique',
            transactional: false,
            declared: 'potentially_breaking',
            verify: checks(`${x}_one`, true),
            up: `${before === 0 ? '' : `CREATE TABLE public.${x}_side (id int);\n`}CREATE UNIQUE INDEX CONCURRENTLY ${x}_key ON public.${x}_one (id);\n`,
          }),
        ],
      })
      expect(await w.apply(plan)).toMatchObject({ applyOutcome: 'partially_applied' })
      expect(await resumeAt(t, id, true)).toMatchObject({ applyOutcome: 'partially_applied' })
      if (status === 'drifted') await byHand(t, `CREATE TABLE public.${x}_hand (id int)`)
      expect(await resumeAt(t, id, true)).toMatchObject({ applyOutcome: 'partially_applied' })
      await byHand(
        t,
        `DELETE FROM public.${x}_one a USING public.${x}_one b WHERE a.id = b.id AND a.ctid > b.ctid`,
      )
      expect(await resumeAt(t, id, true)).toMatchObject({ state: 'succeeded' })
      const r = await check(t)
      expect(r.check.status).toBe(status)
      if (status === 'drifted') expect(drifted(r)).toContain(`public.${x}_hand`)
    },
  )

  it.each([
    ['exp-n', 'n', 'partially_applied'],
    // What a person who releases a stuck operation may state about it (operation.force_release).
    ['exp-r', 'r', 'not_applied'],
  ])(
    'is not adopted when what the first resume did was undone by hand (%s, %s, recorded %s)',
    async (slug, x, recorded) => {
      const t = await w.registerTarget(slug, 'nonprod')
      await apply(t, `${x}_one`)
      const id = w.ulid()
      const plan = await w.plan(t, {
        bundles: [
          w.bundle({
            id,
            name: 'three-steps',
            transactional: false,
            verify: checks(`${x}_side`, true),
            up: `CREATE TABLE public.${x}_side (id int);\nALTER TABLE public.${x}_one SET (fillfactor = 70);\nCREATE INDEX CONCURRENTLY ${x}_idx ON public.${x}_one (id);\n`,
          }),
        ],
      })
      const lock = ['BEGIN', `LOCK TABLE public.${x}_one IN SHARE UPDATE EXCLUSIVE MODE`]
      expect(await held(t, lock, () => w.apply(plan))).toMatchObject({
        applyOutcome: 'partially_applied',
      })
      const snapshot = ['BEGIN ISOLATION LEVEL REPEATABLE READ', 'SELECT 1']
      const first = await held(t, snapshot, () => resumeAt(t, id, false))
      expect(first).toMatchObject({ applyOutcome: 'partially_applied' })
      await w.h.db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query('SET LOCAL session_replication_role = replica')
        await c.query(
          'UPDATE operations.operations SET apply_outcome = $2 WHERE operation_id = $1',
          [first.operationId, recorded],
        )
        await c.query('COMMIT')
      })
      // Back to the schema of the first interruption: its snapshot alone would vouch for the resume.
      await byHand(
        t,
        `DROP INDEX public.${x}_idx`,
        `ALTER TABLE public.${x}_one RESET (fillfactor)`,
      )
      expect(await resumeAt(t, id, false)).toMatchObject({ state: 'succeeded' })
      expect((await check(t)).check.status).toBe('drifted')
    },
  )
})

describe('a rolled back migration', () => {
  it('is passed over, and what follows it is expected', async () => {
    const t = await w.registerTarget('exp-f', 'nonprod')
    const failed = await apply(t, 'f_one', { verified: false })
    const undo = await apply(t, 'f_two', { down: true })
    await rollback(t, undo)
    await apply(t, 'f_three')
    expect(drifted(await check(t))).toEqual(['public.f_one'])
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

describe('a production plan after a change by hand', () => {
  const rule = (plan: PlanRecord) =>
    (plan.body['policy'] as { rules: { id: string; message: string }[] }).rules.find(
      (r) => r.id === 'migration.fingerprint-lineage',
    )?.message

  it('tells the work on the rows there, and how long the evidence target took', async () => {
    const staging = await w.registerTarget('exp-w-stg', 'nonprod')
    const production = await w.registerTarget('exp-w-prd', 'prod', 'exp-w-stg')
    await apply(staging, 'w_one')
    await byHand(
      production,
      'CREATE TABLE public.w_one (id int)',
      'INSERT INTO public.w_one SELECT generate_series(1, 50000)',
      'ANALYZE public.w_one',
    )
    const second = w.ulid()
    const plan = await w.plan(staging, {
      bundles: [
        w.bundle({
          id: second,
          name: 'w-two',
          up: 'ALTER TABLE public.w_one ADD COLUMN n bigserial;\n',
          declared: 'data_rewrite',
          verify: checks('w_one', true),
        }),
      ],
    })
    expect(plan.body['analysis']).toMatchObject({
      perMigration: [{ rowWork: { items: [{ work: 'rewrite', extraBytes: 0 }], more: 0 } }],
    })
    expect(JSON.stringify(plan.body['analysis'])).not.toContain('evidenceRun')
    expect(await w.apply(plan)).toMatchObject({ state: 'succeeded' })

    const analysis = MigrationPlanAnalysisSchema.parse(
      (await w.plan(production, { migrationIds: [second] })).body['analysis'],
    )
    const [migration] = analysis.perMigration
    const [work] = migration?.rowWork?.items ?? []
    expect(work).toMatchObject({
      statement: 1,
      relation: 'public.w_one',
      work: 'rewrite',
      rows: 50_000,
      blocks: 'everything',
    })
    expect(work?.bytes).toBeGreaterThan(1_000_000)
    expect(work?.extraBytes).toBe(work?.bytes)
    expect(migration?.evidenceRun?.durationMs).toBeGreaterThan(0)
    // The table is empty there: the time says little about this one, and the sizes show it.
    expect(migration?.evidenceRun?.bytes).toBeLessThan(100_000)
  })

  it('names the changed objects of production, and how many the evidence target has', async () => {
    const staging = await w.registerTarget('exp-l-stg', 'nonprod')
    const production = await w.registerTarget('exp-l-prd', 'prod', 'exp-l-stg')
    const id = await apply(staging, 'l_one')
    const plan = () => w.plan(production, { migrationIds: [id] })
    await check(production)

    // Known to nobody yet: the plan says how to find out.
    await byHand(production, 'CREATE TABLE public.extra (id int)')
    const unknown = await plan()
    expect(rule(unknown)).toMatch(/something changed outside of migrations \(drift\)\.$/)

    await check(production)
    const known = await plan()
    expect(rule(known)).toContain(
      'production had 2 open drift findings: table public.extra, column public.extra.id.',
    )
    expect(rule(known)).not.toContain('The evidence target had')
    expect(
      (known.body['content'] as { facts: JsonObject }).facts['lineageDifference'],
    ).toMatchObject({
      openDrift: {
        here: 2,
        objects: ['table public.extra', 'column public.extra.id'],
        evidence: 0,
      },
    })

    await byHand(staging, 'CREATE TABLE public.secret_try (id int)')
    await check(staging)
    const both = rule(await plan())
    expect(both).toContain('The evidence target had 2 open drift findings at its last check.')
    expect(both).not.toContain('secret_try')
  })
})

describe('partitions an application adds between migrations', () => {
  const part = (n: number) =>
    `CREATE TABLE public.log_${n} PARTITION OF public.log FOR VALUES FROM (${n}) TO (${n + 1})`
  /** Adds a partition as the owner of the table, as an application does. */
  const add = (t: Target, n: number | 'rest') =>
    byHand(
      t,
      n === 'rest' ? 'CREATE TABLE public.log_rest PARTITION OF public.log DEFAULT' : part(n),
      `DO $$ BEGIN EXECUTE format('ALTER TABLE public.log_${n} OWNER TO %I',
         (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.log'::regclass)); END $$`,
    )
  const codes = async (t: Target) =>
    (await openFindings(w.h.worker, t.record.targetId, 'drift')).map((f) => f.code)

  it('stay no deviation when a migration changes them with their siblings, and may go again', async () => {
    const t = await w.registerTarget('exp-parts', 'nonprod')
    await apply(t, 'log', {
      up: `CREATE TABLE public.log (id bigint NOT NULL, note text, PRIMARY KEY (id)) PARTITION BY RANGE (id);\n${part(1)};\n${part(2)};\n`,
    })
    await add(t, 3)
    expect((await check(t)).check).toMatchObject({ status: 'clean', opened: 1 })

    await apply(t, 'grown', {
      up: 'CREATE TABLE public.grown (id int);\nALTER TABLE public.log ADD COLUMN later text;\nCREATE INDEX log_note_idx ON public.log (note);\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO pg_monitor;\n',
    })
    const after = await check(t)
    expect(drifted(after)).toEqual([])
    expect(after.check).toMatchObject({ status: 'clean', drifted: 0 })
    expect(after.partitions).toHaveLength(1)
    expect(await codes(t)).toEqual(['partition_added'])

    await add(t, 4)
    await apply(t, 'more')
    // It got no right from the migration before it: that is a difference, and only its own.
    expect(drifted(await check(t))).toContain('public.log_4')
    await byHand(t, 'GRANT SELECT ON public.log_4 TO pg_monitor')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0 })

    await byHand(t, 'DROP TABLE public.log_3')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0 })
    expect(await codes(t)).toEqual(['partition_added'])
    await byHand(t, 'DROP TABLE public.log_2')
    expect(drifted(await check(t))).toContain('public.log_2')
  })

  it('are told as a deviation when changed by hand before the migration, never as both', async () => {
    const t = await w.registerTarget('exp-parts-hand', 'nonprod')
    await apply(t, 'log', {
      up: `CREATE TABLE public.log (id bigint NOT NULL, note text) PARTITION BY RANGE (id);\n${part(1)};\n`,
    })
    await add(t, 3)
    await check(t)
    expect(await codes(t)).toEqual(['partition_added'])
    await byHand(t, 'GRANT SELECT ON public.log_3 TO pg_signal_backend')
    await apply(t, 'opened', {
      up: 'CREATE TABLE public.opened (id int);\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO pg_monitor;\n',
    })
    expect(drifted(await check(t))).toContain('public.log_3')
    expect(await codes(t)).not.toContain('partition_added')
  })

  const START = `CREATE TABLE public.log (id bigint NOT NULL, note text) PARTITION BY RANGE (id);\n${part(1)};\n${part(2)};\n`

  it('are a deviation when a migration secured their siblings by name only', async () => {
    const t = await w.registerTarget('exp-parts-left', 'nonprod')
    await apply(t, 'log', { up: START })
    await add(t, 3)
    expect((await check(t)).check).toMatchObject({ status: 'clean', opened: 1 })
    await apply(t, 'secured', {
      declared: 'potentially_breaking',
      up: 'CREATE TABLE public.secured (id int);\nALTER TABLE public.log_1 ENABLE ROW LEVEL SECURITY;\nALTER TABLE public.log_2 ENABLE ROW LEVEL SECURITY;\n',
    })
    expect(drifted(await check(t))).toEqual(['public.log_3'])
    expect(await codes(t)).not.toContain('partition_added')
    await byHand(t, 'ALTER TABLE public.log_3 ENABLE ROW LEVEL SECURITY')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0 })
    expect(await codes(t)).toEqual(['partition_added'])
  })

  it('leave nothing behind when a migration changed one that was a deviation, and it is dropped', async () => {
    const t = await w.registerTarget('exp-parts-gone', 'nonprod')
    await apply(t, 'log', { up: START })
    await add(t, 3)
    await byHand(t, 'CREATE INDEX by_hand ON public.log_3 (note)')
    expect(drifted(await check(t))).toContain('public.log_3')
    await apply(t, 'wider', {
      up: 'CREATE TABLE public.wider (id int);\nALTER TABLE public.log ADD COLUMN later text;\n',
    })
    expect(drifted(await check(t))).toContain('public.log_3')
    await byHand(t, 'DROP INDEX public.by_hand')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0 })
    await byHand(t, 'DROP TABLE public.log_3')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0 })
    expect(await codes(t)).toEqual([])
  })

  it('are told once when the rest of the expected schema is not known', async () => {
    const t = await w.registerTarget('exp-parts-unknown', 'nonprod')
    await apply(t, 'log', { up: START })
    await add(t, 3)
    await byHand(
      t,
      'GRANT SELECT ON public.log_3 TO pg_monitor',
      'CREATE POLICY open_all ON public.log_3 USING (true)',
      'CREATE INDEX by_hand ON public.log_3 (note)',
    )
    keep = false
    await apply(t, 'lost').finally(() => {
      keep = true
    })
    await apply(t, 'later')
    expect(drifted(await check(t))).toContain('public.log_3')
    await byHand(
      t,
      'REVOKE SELECT ON public.log_3 FROM pg_monitor',
      'DROP POLICY open_all ON public.log_3',
      'DROP INDEX public.by_hand',
    )
    await check(t)
    const objects = (await openFindings(w.h.worker, t.record.targetId, 'drift')).filter((f) =>
      /log_3|by_hand/.test(f.summary),
    )
    expect(objects.map((f) => f.code)).toEqual(['partition_added'])
  })

  it('stay calm beside one that deviates, whose own index a migration replaced', async () => {
    const t = await w.registerTarget('exp-parts-beside', 'nonprod')
    await apply(t, 'log', {
      up: `${START}CREATE INDEX log_note_idx ON public.log (note);\n`,
    })
    await add(t, 3)
    await add(t, 4)
    await byHand(t, 'GRANT SELECT ON public.log_4 TO pg_monitor')
    expect((await check(t)).partitions).toHaveLength(1)
    await apply(t, 'replaced', {
      declared: 'potentially_breaking',
      up: 'CREATE TABLE public.replaced (id int);\nDROP INDEX public.log_note_idx;\nCREATE INDEX log_note_idx ON public.log (lower(note));\n',
    })
    const after = await check(t)
    expect(after.partitions.map((p) => p.partition.table.key[1])).toEqual(['log_3'])
    expect(drifted(after).some((name) => name.startsWith('public.log_3'))).toBe(false)
    await byHand(t, 'DROP TABLE public.log_4')
    expect((await check(t)).partitions).toHaveLength(1)
  })

  it('leave nothing of a default partition that was added by hand and is gone', async () => {
    const t = await w.registerTarget('exp-parts-rest', 'nonprod')
    await apply(t, 'log', { up: START })
    await add(t, 'rest')
    await apply(t, 'extended', {
      up: 'CREATE TABLE public.extended (id int);\nALTER TABLE public.log ADD COLUMN later text;\n',
    })
    expect(drifted(await check(t))).toEqual(['public.log_rest'])
    await byHand(t, 'DROP TABLE public.log_rest')
    expect((await check(t)).check).toMatchObject({ status: 'clean', drifted: 0 })
  })

  it('follow no partition that was changed by hand and then renamed by a migration', async () => {
    const t = await w.registerTarget('exp-parts-renamed', 'nonprod')
    await apply(t, 'log', { up: START.replace(`${part(2)};\n`, '') })
    await byHand(t, 'GRANT SELECT ON public.log_1 TO pg_monitor')
    await apply(t, 'renamed', {
      declared: 'potentially_breaking',
      up: 'CREATE TABLE public.renamed (id int);\nALTER TABLE public.log_1 RENAME TO log_old;\n',
    })
    await add(t, 5)
    await byHand(t, 'GRANT SELECT ON public.log_5 TO pg_monitor')
    const r = await check(t)
    expect(r.partitions).toEqual([])
    expect(drifted(r)).toContain('public.log_5')
  })

  it('follow no partition that went out and in again with a change made by hand', async () => {
    const t = await w.registerTarget('exp-parts-again', 'nonprod')
    await apply(t, 'log', { up: START.replace(`${part(2)};\n`, '') })
    await byHand(t, "ALTER TABLE public.log_1 ALTER note SET DEFAULT 'x'")
    await apply(t, 'out_1', {
      declared: 'destructive',
      up: 'CREATE TABLE public.out_1 (id int);\nALTER TABLE public.log DETACH PARTITION public.log_1;\nALTER TABLE public.log_1 RENAME TO log_old;\n',
    })
    await add(t, 5)
    await apply(t, 'in_1', {
      declared: 'potentially_breaking',
      up: 'CREATE TABLE public.in_1 (id int);\nALTER TABLE public.log ATTACH PARTITION public.log_old FOR VALUES FROM (1) TO (2);\n',
    })
    await add(t, 6)
    await byHand(t, "ALTER TABLE public.log_6 ALTER note SET DEFAULT 'x'")
    const r = await check(t)
    expect(r.partitions).toEqual([])
    expect(drifted(r)).toContain('public.log_6')
  })

  it('follow no partition whose place a table changed by hand took', async () => {
    const t = await w.registerTarget('exp-parts-place', 'nonprod')
    await apply(t, 'log', { up: START })
    await byHand(
      t,
      `CREATE TABLE public.log_fix (LIKE public.log); ALTER TABLE public.log_fix ALTER note SET DEFAULT 'x'; ALTER TABLE public.log_fix OWNER TO ${OWNER}`,
    )
    await apply(t, 'fix_1', {
      declared: 'destructive',
      up: 'CREATE TABLE public.fix_1 (id int);\nALTER TABLE public.log DETACH PARTITION public.log_2;\nALTER TABLE public.log_2 RENAME TO log_old;\nALTER TABLE public.log_fix RENAME TO log_2;\nALTER TABLE public.log ATTACH PARTITION public.log_2 FOR VALUES FROM (2) TO (3);\n',
    })
    await add(t, 6)
    await byHand(t, "ALTER TABLE public.log_6 ALTER note SET DEFAULT 'x'")
    const r = await check(t)
    expect(r.partitions).toEqual([])
    expect(drifted(r)).toContain('public.log_6')
  })
})
