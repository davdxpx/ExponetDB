import { randomInt } from 'node:crypto'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { acquireAdvisory, releaseAdvisory } from '../src/advisory.ts'
import { serverFor, superuserClient } from '../src/index.ts'

/**
 * The coordination locks of the suites on the shared test servers wait without a lock wait, so a
 * suite waiting for its turn is never a `lock_waits` condition of the health probe, which reads
 * `pg_stat_activity` of the whole server (the flaky `http-registry` health case, 2026-12-06).
 * Real PostgreSQL 17.
 */
const pg17 = serverFor(17)
// A key no suite uses, fresh per run.
const KEY = 0x45584442_7000 + randomInt(0, 0x0fff)
const clients: pg.Client[] = []
const next = async () => {
  const c = await superuserClient(pg17, 'postgres')
  clients.push(c)
  return c
}
const pid = async (c: pg.Client): Promise<number> =>
  (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

let observer: pg.Client

beforeAll(async () => {
  observer = await next()
})

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end().catch(() => undefined)))
})

describe('advisory locks of the test kit', () => {
  it('waits for a held lock as an idle session, never as a lock wait, and then gets it', async () => {
    const holder = await next()
    const waiter = await next()
    await acquireAdvisory(holder, KEY)
    let got = false
    const waiting = acquireAdvisory(waiter, KEY).then(() => {
      got = true
    })
    const waiterPid = await pid(waiter)
    for (let i = 0; i < 10; i++) {
      await tick(100)
      const { rows } = await observer.query<{ wait_event_type: string | null; state: string }>(
        'SELECT wait_event_type, state FROM pg_stat_activity WHERE pid = $1',
        [waiterPid],
      )
      expect(rows[0]?.wait_event_type).not.toBe('Lock')
    }
    expect(got).toBe(false)
    await releaseAdvisory(holder, KEY)
    await waiting
    expect(got).toBe(true)
    await releaseAdvisory(waiter, KEY)
  })

  it('keeps shared holders together and an exclusive one apart', async () => {
    const [a, b, x] = [await next(), await next(), await next()]
    await acquireAdvisory(a, KEY, 'shared')
    await acquireAdvisory(b, KEY, 'shared')
    let exclusive = false
    const waiting = acquireAdvisory(x, KEY).then(() => {
      exclusive = true
    })
    await tick(500)
    expect(exclusive).toBe(false)
    await releaseAdvisory(a, KEY, 'shared')
    await tick(300)
    expect(exclusive).toBe(false)
    await releaseAdvisory(b, KEY, 'shared')
    await waiting
    expect(exclusive).toBe(true)
    await releaseAdvisory(x, KEY)
  })

  it('lets no new shared holder in while an exclusive one waits, as a blocking wait would', async () => {
    const [first, x, late] = [await next(), await next(), await next()]
    const order: string[] = []
    await acquireAdvisory(first, KEY, 'shared')
    const exclusive = acquireAdvisory(x, KEY).then(() => order.push('exclusive'))
    await tick(300)
    const shared = acquireAdvisory(late, KEY, 'shared').then(() => order.push('late shared'))
    await tick(500)
    expect(order).toEqual([])
    await releaseAdvisory(first, KEY, 'shared')
    await exclusive
    await tick(300)
    expect(order).toEqual(['exclusive'])
    await releaseAdvisory(x, KEY)
    await shared
    expect(order).toEqual(['exclusive', 'late shared'])
    await releaseAdvisory(late, KEY, 'shared')
  })
})
