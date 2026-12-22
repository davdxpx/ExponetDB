import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Person } from '../support/node-world.ts'
import { type DrillWorld, drillWorld } from './support/drill-world.ts'

/**
 * People and clocks: two operators at once, a request sent twice, a cancellation at a bad moment,
 * a worker whose clock is wrong.
 */
let d: DrillWorld
let second: Person

const DAY = 24 * 60 * 60 * 1000

beforeAll(async () => {
  d = await drillWorld('exdb_drill_operators')
  second = await d.w.invitePerson('second@example.test', 'admin', { kind: 'global' })
})

afterEach(async () => {
  await d.stopWorkers()
})

afterAll(async () => {
  await d?.close()
})

const cancel = (id: string, as: Person) =>
  as.browser.call('POST', `/api/v1/operations/${id}/cancel`, {})

describe('two operators', () => {
  it('apply two plans for the same database at the same moment: one runs, the other is refused as stale', async () => {
    const mine = await d.plan()
    const theirs = await d.plan({ as: second })
    const [a, b] = await Promise.all([d.apply(mine), d.apply(theirs, second)])
    await d.startWorker()
    const shown = [await d.settle(a, mine), await d.settle(b, theirs)]
    // Both plans were made for the state before the other one's change.
    expect(shown.map((s) => [s.state, s.applyOutcome]).sort()).toEqual([
      ['failed', 'not_started'],
      ['succeeded', 'applied'],
    ])
    await d.expectUsable()
  })

  it('send the same request many times at once: one operation, one change', async () => {
    const change = await d.plan()
    const ids = await Promise.all(Array.from({ length: 8 }, () => d.apply(change)))
    expect(new Set(ids).size).toBe(1)
    await d.startWorker()
    expect(await d.settle(ids[0] ?? '', change)).toMatchObject({ state: 'succeeded' })
    // Sent again after it is done: still the same operation.
    expect(await d.apply(change)).toBe(ids[0])
    expect((await d.truth(change)).effects).toBe(1)
  })
})

describe('a cancellation', () => {
  it('before the start: nothing runs, also when a worker comes later', async () => {
    const change = await d.plan()
    const id = await d.apply(change)
    expect((await cancel(id, d.w.owner)).status).toBe(200)
    await d.startWorker()
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    expect(await d.settle(id, change)).toMatchObject({
      state: 'canceled',
      applyOutcome: 'not_started',
    })
    await d.expectUsable()
  })

  it('in the middle of the change: refused, and the change ends as shown', async () => {
    await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      const refused = await cancel(id, d.w.owner)
      expect(refused.status, refused.text).toBe(409)
      await open()
      expect(await d.settle(id, change)).toMatchObject({ state: 'succeeded' })
    } finally {
      await open()
    }
  })

  it('races the start of the worker: canceled and untouched, or applied, never both', async () => {
    await d.startWorker()
    for (let i = 0; i < 5; i++) {
      const change = await d.plan()
      const id = await d.apply(change)
      // The worker looks for work every two seconds: spread the cancellation over that window.
      await new Promise((resolve) => setTimeout(resolve, i * 450))
      const answer = await cancel(id, d.w.owner)
      const shown = await d.settle(id, change)
      expect(shown.state).toBe(answer.status === 200 ? 'canceled' : 'succeeded')
    }
  })
})

describe('a wrong clock', () => {
  it.each([
    ['a day ahead', DAY],
    ['a day behind', -DAY],
  ])('of the worker, %s: the change runs once and is shown truthfully', async (_, clockShiftMs) => {
    await d.startWorker({ clockShiftMs })
    const change = await d.plan()
    const shown = await d.settle(await d.apply(change), change)
    expect(shown).toMatchObject({ state: 'succeeded', applyOutcome: 'applied' })
  })

  it('of one of two workers: it takes no operation away from the other', async () => {
    await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      await d.startWorker({ clockShiftMs: DAY })
      // Longer than a lease: the holder keeps renewing it in database time.
      await new Promise((resolve) => setTimeout(resolve, 35_000))
      expect((await d.show(id)).state).toBe('running')
      await open()
      expect(await d.settle(id, change)).toMatchObject({ state: 'succeeded' })
    } finally {
      await open()
    }
  })
})
