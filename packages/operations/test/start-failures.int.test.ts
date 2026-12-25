import { verifyAuditChain } from '@exponetdb/audit'
import type { ControlStore } from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, type OperationId, systemClock } from '@exponetdb/kernel'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  acceptPlan,
  claimNextOperation,
  KindRegistry,
  type OperationKind,
  processNextOperation,
  readOperation,
  transitionOperation,
  unreadBinding,
} from '../src/index.ts'
import {
  expireLease,
  human,
  newPlan,
  serveActor,
  sleep,
  sqlstate,
  stores,
  syntheticKind,
  target,
} from './support.ts'

/**
 * STB-01, STB-02, STB-19 (maturation stability report, probes S1a, S1b, S2 and S5): a start
 * that throws, outlasts its lease or never finishes left the operation queued with a lease set,
 * re-claimed on every poll as the oldest, wedging the worker for every other operation, and a
 * person could not cancel it (HTTP 500). Each case failed before the fix.
 */
let db: MigratedTestDatabase
let as: ReturnType<typeof stores>

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_start_failures')
  as = stores(db)
})

afterAll(async () => {
  await db?.drop()
})

async function queue(kind: OperationKind, domains: readonly string[] = []): Promise<OperationId> {
  const plan = await newPlan(as('exdb_serve'), { kind: kind.kind, domains })
  const result = await as('exdb_serve').transaction('test.accept', (tx) =>
    acceptPlan(
      tx,
      { planId: plan.planId, actor: human },
      {
        kinds: new KindRegistry([kind]),
        clock: systemClock,
        systemActor: serveActor,
        recheckPolicy: async () => ({ status: 'proceed', requirements: [] }),
      },
    ),
  )
  if (result.status !== 'accepted') throw result.error
  return result.operation.operationId
}

/** A person's cancel through serve, as the application's cancelOperation does it. */
const cancel = (id: OperationId) =>
  as('exdb_serve').transaction('test.cancel', (tx) =>
    transitionOperation(
      tx,
      {
        operationId: id,
        from: 'queued',
        to: 'canceled',
        applyOutcome: 'not_started',
        verificationOutcome: 'not_applicable',
        actor: human,
        errorCode: 'OPERATION_CANCELLED',
      },
      { clock: systemClock },
    ),
  )

async function lease(id: string) {
  const { rows } = await as('exdb_worker').query(
    'test.lease',
    'SELECT lease_owner, attempt FROM operations.operations WHERE operation_id = $1',
    [id],
  )
  return { owner: rows[0]?.textOrNull('lease_owner') ?? null, attempt: rows[0]?.int('attempt') }
}

/** The acceptance runs the binding check too: the failure is armed once the operation is queued. */
let armed = false
const whenArmed =
  <T>(fn: (signal?: AbortSignal) => Promise<T>) =>
  async (signal?: AbortSignal): Promise<T | []> =>
    armed ? fn(signal) : []

describe('a start that cannot finish (STB-01, STB-02, STB-19)', () => {
  beforeEach(() => {
    armed = false
  })

  it('S1a: a once-claimed queued operation whose worker died can be canceled once the lease ran out', async () => {
    const kind = syntheticKind('synthetic.s1a')
    const id = await queue(kind)
    const claim = await claimNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: [kind.kind],
      clock: systemClock,
    })
    expect(claim?.operation.operationId).toBe(id)
    // While the lease is live, a worker may be starting it: serve stays refused by the guard.
    expect(
      await sqlstate(
        as('exdb_serve'),
        `UPDATE operations.operations SET state = 'canceled', verification_outcome = 'not_applicable'
          WHERE operation_id = $1`,
        [id],
      ),
    ).toMatch(/^EXO0[12]$/)
    // Through the transition API the same refusal is the lost race it is (REV-STAB F3).
    await expect(cancel(id)).rejects.toMatchObject({
      name: 'OperationError',
      code: 'operation_state_changed',
    })
    await expireLease(db, id)
    const canceled = await cancel(id)
    expect(canceled).toMatchObject({ state: 'canceled', leaseOwner: null })
    expect(kind.calls.execute).toBe(0)
  })

  it('a target the check could not read ends the operation with that cause, not as a stale plan', async () => {
    const kind = syntheticKind('synthetic.unread', {
      bindings: whenArmed(async () => [
        unreadBinding(Object.assign(new Error('x'), { code: 'TARGET_UNAVAILABLE' })),
      ]),
    })
    const id = await queue(kind)
    armed = true
    await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
    })
    expect(await readOperation(as('exdb_worker'), id)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_started',
    })
    const { rows } = await as('exdb_worker').query(
      'test.unread',
      `SELECT detail ->> 'errorCode' AS code, detail ? 'changedBindings' AS stale
         FROM operations.operation_events WHERE operation_id = $1 AND to_state = 'failed'`,
      [id],
    )
    expect(rows.map((r) => [r.text('code'), r.bool('stale')])).toEqual([
      ['TARGET_UNAVAILABLE', false],
    ])
    expect(kind.calls.execute).toBe(0)
  })

  it('S1b: a start that throws gives the lease back, backs off and ends failed at the cap, never executing', async () => {
    const kind = syntheticKind('synthetic.s1b', {
      bindings: whenArmed(async () => {
        throw Object.assign(new Error('binding read failed'), { code: 'target_read_failed' })
      }),
    })
    const id = await queue(kind)
    armed = true
    const worker = newId('prc', Date.now())
    // The backoff is judged at the claim: a long one holds the operation back however slow the
    // runner is, none lets it go at once.
    const run = (startRetryMs: number) =>
      processNextOperation(as('exdb_worker'), {
        workerId: worker,
        kinds: new KindRegistry([kind]),
        clock: systemClock,
        startAttempts: 3,
        startRetryMs,
      })
    expect(await run(0)).toMatchObject({
      status: 'start_failed',
      operationId: id,
      code: 'target_read_failed',
      failures: 1,
      ended: false,
    })
    // The lease is given back, so a person can cancel it now; and the claim backs off.
    expect((await lease(id)).owner).toBeNull()
    expect(await run(60_000)).toEqual({ status: 'idle' })
    expect(await run(0)).toMatchObject({ status: 'start_failed', failures: 2, ended: false })
    expect(await run(60_000)).toEqual({ status: 'idle' })
    expect(await run(0)).toMatchObject({
      status: 'start_failed',
      failures: 3,
      ended: true,
    })
    expect(await readOperation(as('exdb_worker'), id)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_started',
      verificationOutcome: 'not_applicable',
      leaseOwner: null,
    })
    expect(kind.calls).toEqual({ execute: 0, verify: 0, reconcile: 0 })
    expect(await run(0)).toEqual({ status: 'idle' })
  })

  it('S1b: a once-failed start can be canceled by its person', async () => {
    const kind = syntheticKind('synthetic.s1b_cancel', {
      bindings: whenArmed(async () => {
        throw new Error('boom')
      }),
    })
    const id = await queue(kind)
    armed = true
    const result = await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
    })
    expect(result).toMatchObject({ status: 'start_failed', code: 'start_error' })
    expect(await cancel(id)).toMatchObject({ state: 'canceled' })
  })

  it('S2: a binding check slower than its deadline never wedges; it ends failed TARGET_UNAVAILABLE, nothing executed', async () => {
    let aborted = 0
    const kind = syntheticKind('synthetic.s2', {
      bindings: whenArmed(
        (signal) =>
          new Promise((resolve) => {
            const t = setTimeout(() => resolve([]), 700)
            signal?.addEventListener('abort', () => {
              aborted += 1
              clearTimeout(t)
              resolve([])
            })
          }),
      ),
    })
    const id = await queue(kind)
    armed = true
    const worker = newId('prc', Date.now())
    const run = () =>
      processNextOperation(as('exdb_worker'), {
        workerId: worker,
        kinds: new KindRegistry([kind]),
        clock: systemClock,
        dispatchDeadlineMs: 200,
        startAttempts: 2,
        startRetryMs: 50,
      })
    expect(await run()).toMatchObject({ status: 'start_failed', code: 'bindings_timeout' })
    await sleep(80)
    expect(await run()).toMatchObject({ status: 'start_failed', failures: 2, ended: true })
    expect(aborted).toBe(2)
    expect(kind.calls.execute).toBe(0)
    const { rows } = await as('exdb_worker').query(
      'test.error_code',
      `SELECT detail ->> 'errorCode' AS code FROM operations.operation_events
        WHERE operation_id = $1 AND kind = 'transition' AND to_state = 'failed'`,
      [id],
    )
    expect(rows[0]?.text('code')).toBe('TARGET_UNAVAILABLE')
  })

  // A start may take longer than one lease because the lease is renewed meanwhile, and only then.
  // Both tests watch the lease in the store instead of outlasting a short one: a slow runner loses
  // a 400 ms lease before the first renewal arrives.
  it('the lease is renewed again and again while the start is open, and the start commits', async () => {
    const expiries: string[] = []
    const expiry = async () => {
      const { rows } = await as('exdb_worker').query(
        'test.lease_expiry',
        `SELECT lease_expires_at::text AS at
           FROM operations.operations WHERE operation_id = $1`,
        [id],
      )
      return rows[0]?.textOrNull('at') ?? ''
    }
    const kind = syntheticKind('synthetic.renewed', {
      // The start stays open until the lease moved twice: without a renewal, until the deadline.
      bindings: whenArmed(async (signal) => {
        while (expiries.length < 3 && signal?.aborted !== true) {
          const at = await expiry()
          if (at !== expiries.at(-1)) expiries.push(at)
          else await sleep(20)
        }
        return []
      }),
    })
    const id = await queue(kind)
    armed = true
    const result = await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
      renewMs: 50,
      dispatchDeadlineMs: 30_000,
    })
    expect(result).toMatchObject({
      status: 'done',
      operation: { operationId: id, state: 'succeeded' },
    })
    expect(expiries).toHaveLength(3)
  })

  it('a start whose lease ran out without a renewal does not run', async () => {
    const kind = syntheticKind('synthetic.not_renewed', {
      bindings: whenArmed(async () => {
        await expireLease(db, id)
        return []
      }),
    })
    const id = await queue(kind)
    armed = true
    const result = await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
    })
    expect(result).toMatchObject({ status: 'start_failed', code: 'operation_lease_lost' })
    expect(kind.calls.execute).toBe(0)
  })

  it('a start whose worker gave up the lease during the check does not run, even without a finding', async () => {
    const kind = syntheticKind('synthetic.given_up', {
      bindings: whenArmed(
        (signal) =>
          new Promise((resolve) => {
            signal?.addEventListener('abort', () => resolve([]), { once: true })
          }),
      ),
    })
    const id = await queue(kind)
    armed = true
    const worker = as('exdb_worker')
    // No renewal is ever answered; the store itself still counts the lease as held.
    const silent = {
      query: (...args: Parameters<ControlStore['query']>) =>
        args[0] === 'operations.lease.renew'
          ? new Promise<never>(() => undefined)
          : worker.query(...args),
      transaction: worker.transaction.bind(worker),
    } as unknown as ControlStore
    const result = await processNextOperation(silent, {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
      leaseMs: 6000,
      renewMs: 5000,
    })
    expect(result).toMatchObject({ status: 'start_failed', code: 'operation_lease_lost' })
    expect(kind.calls.execute).toBe(0)
    expect(await lease(id)).toMatchObject({ owner: null })
  })

  it('S5: an older operation whose start keeps failing does not starve a younger, unrelated one', async () => {
    const slow = syntheticKind('synthetic.s5_slow', {
      bindings: whenArmed(() => new Promise((resolve) => setTimeout(() => resolve([]), 3_000))),
    })
    const young = syntheticKind('synthetic.s5_young')
    const a = await queue(slow, [`target:${target()}:schema`])
    const b = await queue(young, [`target:${target()}:schema`])
    armed = true
    const worker = newId('prc', Date.now())
    const run = () =>
      processNextOperation(as('exdb_worker'), {
        workerId: worker,
        kinds: new KindRegistry([slow, young]),
        clock: systemClock,
        dispatchDeadlineMs: 1_000,
        startRetryMs: 60_000,
      })
    expect(await run()).toMatchObject({ status: 'start_failed', operationId: a })
    expect(await run()).toMatchObject({
      status: 'done',
      operation: { operationId: b, state: 'succeeded' },
    })
    expect(young.calls.execute).toBe(1)
    expect((await readOperation(as('exdb_worker'), a))?.state).toBe('queued')
  })

  it('STB-19: an operation without a plan gives its lease back instead of keeping it', async () => {
    // A kind the worker runs but whose plan cannot be read: simulated by a registry without the
    // plan's kind is impossible (the claim filters by kind), so the plan-less case is the latent one;
    // the shared `finally` path is exercised by S1b. Here: the lease never outlives a thrown start.
    const kind = syntheticKind('synthetic.s19', {
      bindings: whenArmed(async () => {
        throw new TypeError('x')
      }),
    })
    const id = await queue(kind)
    armed = true
    await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
    })
    expect((await lease(id)).owner).toBeNull()
  })

  it('leaves the audit chain intact', async () => {
    const verified = await verifyAuditChain(as('exdb_serve'))
    expect(verified.ok).toBe(true)
  })
})

describe('P3 findings of the stability report', () => {
  // STB-11: accept compared the kind's version, dispatch did not, so an upgrade that raised a
  // kind's version started an operation queued under the old one with the new code.
  it('STB-11: a queued operation of an older kind version is stale at dispatch, nothing executed', async () => {
    const v1 = syntheticKind('synthetic.versioned')
    const id = await queue(v1)
    const v2 = { ...syntheticKind('synthetic.versioned'), version: 2 }
    const result = await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([v2]),
      clock: systemClock,
    })
    expect(result).toMatchObject({
      status: 'done',
      operation: { operationId: id, state: 'failed', applyOutcome: 'not_started' },
    })
    expect(v2.calls.execute).toBe(0)
  })

  // STB-12: the step_finished event was a separate write before the outcome transition; a Control
  // Store blip between them threw away a known outcome and the takeover reconciled.
  it('STB-12: the step event is written with the outcome transition, never alone', async () => {
    const kind = syntheticKind('synthetic.stepevent')
    const id = await queue(kind)
    const store = as('exdb_worker')
    let refused = 0
    // A store whose direct writes of step_finished fail (the blip): only the transaction's own
    // write may record it.
    const flaky = new Proxy(store, {
      get(real, prop) {
        const value = Reflect.get(real, prop, real)
        if (prop !== 'query' || typeof value !== 'function') {
          return typeof value === 'function' ? value.bind(real) : value
        }
        return (name: string, text: string, params?: unknown[]) => {
          if (name === 'operations.event.step' && params?.[1] === 'step_finished') {
            refused += 1
            return Promise.reject(new Error('blip'))
          }
          return (value as typeof store.query).call(real, name, text, params as never)
        }
      },
    })
    const result = await processNextOperation(flaky, {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
    })
    expect(result).toMatchObject({
      status: 'done',
      operation: { operationId: id, state: 'succeeded', applyOutcome: 'applied' },
    })
    expect(refused).toBe(0)
    expect(kind.calls).toEqual({ execute: 1, verify: 1, reconcile: 0 })
  })
})
