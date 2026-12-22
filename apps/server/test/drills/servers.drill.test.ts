import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ServerContainer } from './support/containers.ts'
import { type DrillWorld, drillWorld, eventually } from './support/drill-world.ts'

/**
 * The machines fail: the target's server or the Control Store's server crashes, is unreachable or
 * runs out of disk space while a change is applied.
 */
let d: DrillWorld
let target: ServerContainer
let store: ServerContainer

beforeAll(async () => {
  target = ServerContainer.target()
  d = await drillWorld('exdb_drill_servers')
  store = await ServerContainer.controlStore(d.w.db)
})

/**
 * A full disk is not yet a full table: the pages a table already has still take rows, sometimes all
 * the worker needs. Rows of this operation, smaller than any the worker writes, use that room up
 * until PostgreSQL itself refuses the next one.
 */
async function fillEvents(operationId: string): Promise<void> {
  await d.w.db.asSuperuser(async (c) => {
    for (let i = 0; i < 10_000; i++) {
      const refused = await c
        .query(
          `INSERT INTO operations.operation_events (operation_id, kind) VALUES ($1, 'lease_acquired')`,
          [operationId],
        )
        .then(
          () => undefined,
          (error: { readonly code?: string }) => error,
        )
      if (refused?.code === '53100') return
      if (refused !== undefined) throw refused
    }
    throw new Error('the Control Store still takes rows on a full disk')
  })
}

afterEach(async () => {
  d.target.onStatement(undefined)
  d.store.restore()
  await d.stopWorkers()
})

afterAll(async () => {
  await d?.close()
})

describe('the target server', () => {
  it('crashes in the middle of the change and comes back: not applied, nothing left behind', async () => {
    await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    const id = await d.apply(change)
    await d.atGate()
    await target.crash()
    await target.start()
    await open()
    expect(await d.settle(id, change)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    await d.expectUsable()
  })

  it('crashes right after the COMMIT: the change survived and is shown as applied', async () => {
    await d.startWorker()
    const change = await d.plan()
    let hit = false
    d.target.onStatement((s) => {
      if (hit || s.user !== 'exponetdb_migrator' || s.text !== 'COMMIT') return undefined
      hit = true
      return 'hide_reply'
    })
    const id = await d.apply(change)
    await eventually('the change is committed', async () => (await d.truth(change)).effects === 1)
    await target.crash()
    d.target.cut()
    await target.start()
    expect(await d.settle(id, change)).toMatchObject({ applyOutcome: 'applied' })
    await d.expectUsable()
  })

  it('has no disk space left: not applied, and the same change goes through once there is space', async () => {
    const database = d.w.ids.stagingDatabase
    await target.moveToSmallDisk(database)
    try {
      await d.startWorker()
      const change = await d.plan()
      await target.fillDisk()
      expect(await d.settle(await d.apply(change), change)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
      })
      await target.freeDisk()
      const again = await d.planAgain(change)
      expect(await d.settle(await d.apply(again), again)).toMatchObject({ state: 'succeeded' })
    } finally {
      await target.freeDisk()
      await d.stopWorkers()
      await target.moveBack(database)
    }
  })
})

describe('the Control Store', () => {
  it('is unreachable for the worker in the middle of the change: the end is found out later', async () => {
    await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      d.store.cut()
      await open()
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      d.store.restore()
      await d.settle(id, change)
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('is gone from the COMMIT on: applied on the target, and shown so once it is back', async () => {
    await d.startWorker()
    const change = await d.plan()
    let hit = false
    d.target.onStatement((s) => {
      if (hit || s.user !== 'exponetdb_migrator' || s.text !== 'COMMIT') return undefined
      hit = true
      d.store.cut()
      return undefined
    })
    const id = await d.apply(change)
    await eventually('the change is committed', async () => (await d.truth(change)).effects === 1)
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    d.store.restore()
    expect(await d.settle(id, change)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
    })
    await d.expectUsable()
  })

  it('crashes in the middle of the change and comes back: the shown state is the true one', async () => {
    await d.startWorker()
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      await store.crash()
      await open()
      await store.start()
      await d.settle(id, change)
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('has no disk space left when the change is recorded: never lost, never claimed too early', async () => {
    const database = d.w.db.name
    await store.moveToSmallDisk(database)
    let open: (() => Promise<void>) | undefined
    try {
      const worker = await d.startWorker()
      const change = await d.plan()
      open = await d.closeGate()
      const id = await d.apply(change)
      await d.atGate()
      await store.fillDisk()
      await fillEvents(id)
      await open()
      // Recording the change really ran into it (SQLSTATE 53100, disk full).
      await eventually('the worker cannot record the change', async () =>
        worker
          .log()
          .split('\n')
          .some((line) => line.includes('"53100"') && line.includes(id)),
      )
      d.expectShownIsTrue(await d.show(id), await d.truth(change))
      await store.freeDisk()
      await d.settle(id, change)
      await d.expectUsable()
    } finally {
      await open?.()
      await store.freeDisk()
      await d.stopWorkers()
      await d.closeStores()
      await store.moveBack(database)
    }
  })
})
