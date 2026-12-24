import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { type DrillWorld, drillWorld, eventually } from './support/drill-world.ts'

/**
 * The worker dies, is restarted or freezes at the worst moments of a change. The next worker takes
 * the operation over once the lease ran out (30 s) and finds out what happened; it never runs the
 * change again.
 */
let d: DrillWorld

/** Hides the answer to the migrator's next COMMIT, or holds the COMMIT back, once. */
function atCommit(fault: 'hide_reply' | 'hold'): () => boolean {
  let hit = false
  d.target.onStatement((s) => {
    if (hit || s.user !== 'exponetdb_migrator' || s.text !== 'COMMIT') return undefined
    hit = true
    return fault
  })
  return () => hit
}

beforeAll(async () => {
  d = await drillWorld('exdb_drill_worker')
})

afterEach(async () => {
  d.target.onStatement(undefined)
  await d.stopWorkers()
})

afterAll(async () => {
  await d?.close()
})

describe('the worker', () => {
  it('is killed before it picks the operation up: the next one runs it once', async () => {
    const first = await d.startWorker()
    const change = await d.plan()
    await first.kill()
    const id = await d.apply(change)
    await d.startWorker()
    expect(await d.settle(id, change)).toMatchObject({ state: 'succeeded' })
  })

  it('is killed in the middle of the change: rolled back, shown as not applied', async () => {
    const first = await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      await first.kill()
      await d.startWorker()
      expect(await d.settle(id, change)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
      })
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('is killed after the COMMIT, before it noted anything: found applied, never run again', async () => {
    const first = await d.startWorker()
    const change = await d.plan()
    const hit = atCommit('hide_reply')
    const id = await d.apply(change)
    await eventually('the change is committed', async () => (await d.truth(change)).effects === 1)
    expect(hit()).toBe(true)
    await first.kill()
    // Nobody knows yet, and nobody claims to.
    expect((await d.show(id)).state).toBe('running')
    await d.startWorker()
    expect(await d.settle(id, change)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
    })
    await d.expectUsable()
  })

  it('is stopped for an update in the middle of the change: the change ends in a true state', async () => {
    const first = await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      const stopped = first.terminate()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      await open()
      expect(await stopped).toBe(0)
      await d.startWorker()
      expect(await d.settle(id, change)).toMatchObject({
        state: 'succeeded',
        applyOutcome: 'applied',
      })
    } finally {
      await open()
    }
  })

  it('is killed by its container before its long drain is over: a true state, and the next worker says so', async () => {
    const first = await d.startWorker({ drainMs: 120_000 })
    // The worker says it right after it started.
    await eventually('the worker warns of its long stop', async () =>
      first.logged('process.stop_window_long'),
    )
    expect(first.logged('set_the_stop_grace_period_of_the_container_above_it')).toBe(true)
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      const stopped = first.terminate()
      // The container gives less time than the drain needs.
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      expect(first.running).toBe(true)
      await first.kill()
      await stopped
      const second = await d.startWorker()
      expect(await d.settle(id, change)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
      })
      await eventually(
        'the next worker tells of the unfinished stop',
        async () => second.logged('silent_without_a_complete_stop'),
        120_000,
      )
      // It has long passed the point where the first one warned.
      expect(second.logged('process.stop_window_long')).toBe(false)
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('freezes until another one took over, then wakes up: its COMMIT and its report count for nothing', async () => {
    const first = await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      first.freeze()
      // The statement is done now, but the frozen worker neither hears of it nor commits.
      await open()
      await d.startWorker()
      const shown = await d.settle(id, change)
      first.thaw()
      await new Promise((resolve) => setTimeout(resolve, 10_000))
      const after = await d.show(id)
      expect(after).toMatchObject({ state: shown.state, applyOutcome: shown.applyOutcome })
      d.expectShownIsTrue(after, await d.truth(change))
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('runs twice at the same time: every operation runs once', async () => {
    const three = await Promise.all([d.startWorker(), d.startWorker(), d.startWorker()])
    for (let i = 0; i < 4; i++) {
      const change = await d.plan()
      // All of them asleep until each one's next look (every 2 s) is overdue, then awake at once.
      for (const worker of three) worker.freeze()
      const id = await d.apply(change)
      await new Promise((resolve) => setTimeout(resolve, 2_500))
      for (const worker of three) worker.thaw()
      expect(await d.settle(id, change)).toMatchObject({ state: 'succeeded' })
    }
  })
})
