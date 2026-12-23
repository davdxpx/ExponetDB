import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, type OperationId, systemClock } from '@exponetdb/kernel'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  acceptPlan,
  type ExecutionContext,
  heldLocks,
  KindRegistry,
  type OperationKind,
  processNextOperation,
  readOperation,
  readSliceRun,
  type SliceOutcome,
} from '../src/index.ts'
import {
  expireLease,
  human,
  newPlan,
  serveActor,
  stores,
  syntheticKind,
  target,
} from './support.ts'

/**
 * An operation that runs in slices (ADR-0049 §5): between them it stays `running`, no worker holds
 * it, and only the mark its worker left on purpose lets it go on. Without the mark an ended lease
 * is a vanished worker, as for every other operation.
 */
let db: MigratedTestDatabase
let as: ReturnType<typeof stores>

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_slices')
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

const run = (...k: OperationKind[]) =>
  processNextOperation(as('exdb_worker'), {
    workerId: newId('prc', Date.now()),
    kinds: new KindRegistry(k),
    clock: systemClock,
  })

const set = (operationId: string, change: string) =>
  db.asSuperuser((c) =>
    c.query(`UPDATE operations.operation_slices SET ${change} WHERE operation_id = $1`, [
      operationId,
    ]),
  )

/** Ends its first slices with `continue`, then applies; keeps what each slice was given. */
function sliced(name: string, slices: number, afterMs = 0) {
  const seen: ExecutionContext[] = []
  const kind = syntheticKind(name, {
    execute: async (ctx): Promise<SliceOutcome> => {
      seen.push(ctx)
      return seen.length < slices
        ? { outcome: 'continue', afterMs, progress: { done: seen.length } }
        : 'applied'
    },
  })
  return Object.assign(kind, { seen })
}

describe('an operation in slices', () => {
  it('goes on where it was, stays running and locked between them, and is one attempt', async () => {
    const kind = sliced('synthetic.sliced', 3)
    const domain = `target:${target()}:schema`
    const id = await queue(kind, [domain])
    expect(await run(kind)).toEqual({ status: 'continued', operationId: id })
    expect(await readOperation(as('exdb_serve'), id)).toMatchObject({
      state: 'running',
      applyOutcome: 'not_started',
      attempt: 1,
    })
    expect((await heldLocks(as('exdb_serve'), id)).length).toBe(1)
    expect((await readSliceRun(as('exdb_serve'), id))?.progress).toEqual({ done: 1 })
    expect(await run(kind)).toEqual({ status: 'continued', operationId: id })
    expect(await run(kind)).toMatchObject({
      status: 'done',
      takenOver: false,
      operation: { state: 'succeeded', attempt: 1 },
    })
    expect(kind.calls).toEqual({ execute: 3, verify: 1, reconcile: 0 })
    expect(kind.seen.map((c) => c.slice?.progress)).toEqual([undefined, { done: 1 }, { done: 2 }])
  })

  it('waits until it is due, and lets an operation that waits for its start go first', async () => {
    const long = sliced('synthetic.long', 2)
    const id = await queue(long)
    expect(await run(long)).toMatchObject({ status: 'continued' })
    const short = syntheticKind('synthetic.short')
    const younger = await queue(short)
    expect(await run(long, short)).toMatchObject({ operation: { operationId: younger } })
    await set(id, `next_at = clock_timestamp() + interval '1 hour'`)
    expect(await run(long, short)).toEqual({ status: 'idle' })
    await set(id, `next_at = clock_timestamp()`)
    expect(await run(long, short)).toMatchObject({ operation: { operationId: id } })
  })

  it('shares the worker between two of them, and one that is to stop goes first', async () => {
    const order: string[] = []
    const kind = (name: string) =>
      syntheticKind(name, {
        execute: async (ctx) => {
          order.push(name.at(-1) as string)
          return ctx.slice?.stopRequested == null
            ? { outcome: 'continue', afterMs: 0, progress: {} }
            : 'applied'
        },
      })
    const kinds = [kind('synthetic.a'), kind('synthetic.b'), kind('synthetic.c')]
    const ids: OperationId[] = []
    for (const k of kinds) ids.push(await queue(k))
    for (let i = 0; i < 9; i++) await run(...kinds)
    expect(order.join('')).toBe('abcabcabc')
    const stop = `stop_requested_at = clock_timestamp(), stop_requested_by = '${human.identityId}'`
    await set(ids[2] as string, stop)
    await run(...kinds)
    expect(order.at(-1)).toBe('c')
    for (const id of ids.slice(0, 2)) await set(id, stop)
    for (let i = 0; i < 2; i++) await run(...kinds)
  })

  it('tells a newer version of its kind that the plan is an old one', async () => {
    const kind = sliced('synthetic.newer', 2)
    await queue(kind)
    await run(kind)
    await run(Object.assign(Object.create(kind), { version: kind.version + 1 }))
    const asked = await as('exdb_worker').transaction('test.readmit', async (tx) =>
      kind.seen[1]?.readmit?.(tx),
    )
    expect(asked).toEqual([{ binding: 'kindVersion', actual: String(kind.version + 1) }])
  })

  it('a worker that vanished in a slice leaves no mark: reconciled, never executed again', async () => {
    const kind = syntheticKind('synthetic.vanished', {
      execute: async () => ({ outcome: 'continue', afterMs: 0, progress: {} }),
      reconcile: async () => 'partially_applied',
      verify: async () => 'partial',
    })
    const id = await queue(kind)
    expect(await run(kind)).toMatchObject({ status: 'continued' })
    // The next worker takes the slice up (that removes the mark) and dies: its lease runs out.
    await as('exdb_worker').transaction('test.take_up', async (tx) => {
      const { takeSliceUp } = await import('../src/slices.ts')
      await takeSliceUp(tx, id)
    })
    await expireLease(db, id)
    expect(await run(kind)).toMatchObject({
      status: 'done',
      takenOver: true,
      operation: { state: 'verification_failed', applyOutcome: 'partially_applied', attempt: 2 },
    })
    expect(kind.calls).toEqual({ execute: 1, verify: 1, reconcile: 1 })
  })

  it('gives nothing back once another worker may hold it', async () => {
    const kind = syntheticKind('synthetic.late', {
      execute: async (ctx) => {
        await expireLease(db, ctx.operationId)
        return { outcome: 'continue', afterMs: 0, progress: {} }
      },
      reconcile: async () => 'unknown',
    })
    const id = await queue(kind)
    expect(await run(kind)).toEqual({ status: 'lease_lost', operationId: id })
    expect(await readSliceRun(as('exdb_serve'), id)).toBeUndefined()
    expect(await run(kind)).toMatchObject({
      takenOver: true,
      operation: { state: 'needs_attention' },
    })
  })

  it('is not taken up while it is paused; a stop or a day of pause takes it up', async () => {
    const kind = syntheticKind('synthetic.paused', {
      execute: async (ctx) =>
        ctx.slice?.stopRequested != null || ctx.slice?.paused?.tooLong === true
          ? 'partially_applied'
          : { outcome: 'continue', afterMs: 0, progress: {}, pause: true },
      verify: async () => 'partial',
    })
    for (const change of [
      `stop_requested_at = clock_timestamp(), stop_requested_by = '${human.identityId}'`,
      `paused_at = clock_timestamp() - interval '25 hours'`,
    ]) {
      const id = await queue(kind)
      expect(await run(kind)).toMatchObject({ status: 'continued' })
      expect((await readSliceRun(as('exdb_serve'), id))?.paused).toMatchObject({
        by: null,
        reason: 'no_progress',
        tooLong: false,
      })
      expect(await run(kind)).toEqual({ status: 'idle' })
      await set(id, change)
      expect(await run(kind)).toMatchObject({
        operation: { operationId: id, state: 'verification_failed' },
      })
    }
  })
})
