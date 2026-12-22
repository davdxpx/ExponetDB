import type { ProxiedStatement, StatementFault } from '@exponetdb/testkit'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { expiredServerCertificate } from './support/certificate.ts'
import { type DrillWorld, drillWorld, eventually } from './support/drill-world.ts'
import type { WorkerProcess } from './support/worker-process.ts'

/**
 * The connection to the target breaks before, while and after a change is applied.
 */
let d: DrillWorld
let worker: WorkerProcess

/** Hits the migrator's first COMMIT, once. */
function onCommit(fault: StatementFault): () => boolean {
  let hit = false
  d.target.onStatement((s: ProxiedStatement) => {
    if (hit || s.user !== 'exponetdb_migrator' || s.text !== 'COMMIT') return undefined
    hit = true
    return fault
  })
  return () => hit
}

beforeAll(async () => {
  d = await drillWorld('exdb_drill_connection')
  worker = await d.startWorker()
})

afterEach(() => {
  d.target.onStatement(undefined)
  d.target.setMode({ kind: 'pass' })
  d.target.presentCertificate()
})

afterAll(async () => {
  await d?.close()
})

describe('the connection to the target', () => {
  it('is gone before the change starts: nothing runs, and the answer says so', async () => {
    const change = await d.plan()
    // Asked for while the line is already cut: refused with the cause, and the plan is not spent.
    d.target.setMode({ kind: 'refuse' })
    d.target.cut()
    expect(await d.refusedApply(change)).toBe('TARGET_UNAVAILABLE')
    d.target.setMode({ kind: 'pass' })
    // Accepting reads the target too, so the operation is accepted first and the line cut behind it.
    worker.freeze()
    const id = await d.apply(change)
    d.target.setMode({ kind: 'refuse' })
    d.target.cut()
    worker.thaw()
    expect(await d.settle(id, change)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_started',
      errorCode: 'TARGET_UNAVAILABLE',
    })
    d.target.setMode({ kind: 'pass' })
    await d.expectUsable()
  })

  it('breaks in the middle of the change: all of it is rolled back and shown as not applied', async () => {
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      d.target.cut()
      expect(await d.settle(id, change)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
      })
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('goes silent in the middle of the change, without a word to either side', async () => {
    const change = await d.plan()
    const open = await d.closeGate()
    try {
      const id = await d.apply(change)
      await d.atGate()
      d.target.setMode({ kind: 'partition' })
      await open()
      // The server ran the last statement; the worker never hears of it and never sends COMMIT.
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      expect((await d.truth(change)).effects).toBe(0)
      d.target.cut()
      d.target.setMode({ kind: 'pass' })
      expect(await d.settle(id, change)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
      })
    } finally {
      await open()
    }
    await d.expectUsable()
  })

  it('breaks before the COMMIT arrives: not applied', async () => {
    const change = await d.plan()
    const hit = onCommit('cut_before')
    expect(await d.settle(await d.apply(change), change)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(hit()).toBe(true)
    await d.expectUsable()
  })

  it('breaks after the COMMIT, so its answer is lost: found applied, verified, never run again', async () => {
    const change = await d.plan()
    const hit = onCommit('cut_after')
    expect(await d.settle(await d.apply(change), change)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
    })
    expect(hit()).toBe(true)
    await d.expectUsable()
  })

  it('is gone while the change is verified: applied, never called verified until it is', async () => {
    const change = await d.plan({ verify: true })
    d.target.onStatement((s) => (s.user === 'exponetdb_verifier' ? 'cut_before' : undefined))
    const shown = await d.settle(await d.apply(change), change)
    expect(shown).toMatchObject({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
    })
    // The line is back; a person asks for the verification again.
    d.target.onStatement(undefined)
    await d.verifyAgain(shown.id)
    expect(await d.settle(shown.id, change)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    await d.expectUsable()
  })
})

describe('the certificate of the target', () => {
  it('has expired before the change starts: nothing runs, and a new certificate is enough', async () => {
    const change = await d.plan()
    d.target.presentCertificate(expiredServerCertificate())
    d.target.cut()
    expect(await d.refusedApply(change)).toBe('TARGET_TLS_FAILED')
    d.target.presentCertificate()
    worker.freeze()
    const id = await d.apply(change)
    d.target.presentCertificate(expiredServerCertificate())
    d.target.cut()
    worker.thaw()
    expect(await d.settle(id, change)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_started',
      errorCode: 'TARGET_TLS_FAILED',
    })
    d.target.presentCertificate()
    await d.expectUsable()
  })

  it('expires while the answer to the COMMIT is lost: unknown until it is renewed, then applied', async () => {
    const change = await d.plan()
    const expired = expiredServerCertificate()
    let hit = false
    d.target.onStatement((s) => {
      if (hit || s.user !== 'exponetdb_migrator' || s.text !== 'COMMIT') return undefined
      hit = true
      d.target.presentCertificate(expired)
      return 'cut_after'
    })
    const id = await d.apply(change)
    await eventually('the outcome is shown as unknown', async () => {
      const shown = await d.show(id)
      d.expectShownIsTrue(shown, await d.truth(change))
      return shown.applyOutcome === 'unknown'
    })
    expect((await d.truth(change)).effects).toBe(1)
    d.target.presentCertificate()
    expect(await d.settle(id, change)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
    })
    await d.expectUsable()
  })
})
