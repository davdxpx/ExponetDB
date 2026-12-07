import { randomInt } from 'node:crypto'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { acquireAdvisory, releaseAdvisory } from '../src/advisory.ts'
import { serverFor, superuserClient } from '../src/index.ts'
import { verifierLoginTurn } from '../src/verifier-password.ts'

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

/** The advisory locks a backend holds now (bigint keys and gates), as `mode:objid` strings. */
const advisoryHeld = async (backend: number): Promise<string[]> =>
  (
    await observer.query<{ l: string }>(
      `SELECT mode || ':' || objsubid || ':' || objid AS l FROM pg_locks
        WHERE locktype = 'advisory' AND pid = $1 AND granted ORDER BY 1`,
      [backend],
    )
  ).rows.map((r) => r.l)

/**
 * The client with one statement failing once, on its live session: what a broken try or release
 * looks like to the caller, while PostgreSQL still holds what the session took.
 */
function failingOnce(c: pg.Client, pattern: RegExp): pg.Client {
  let failed = false
  return new Proxy(c, {
    get(target, prop, receiver) {
      if (prop !== 'query') return Reflect.get(target, prop, receiver)
      return (text: unknown, ...rest: unknown[]) => {
        if (!failed && typeof text === 'string' && pattern.test(text)) {
          failed = true
          return Promise.reject(new Error('injected failure'))
        }
        return (target.query as (...a: unknown[]) => unknown).call(target, text, ...rest)
      }
    },
  })
}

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

  it('lets one of two waiting exclusive requests in at a time, neither as a lock wait', async () => {
    const [holder, w1, w2] = [await next(), await next(), await next()]
    await acquireAdvisory(holder, KEY)
    const got: string[] = []
    const one = acquireAdvisory(w1, KEY).then(() => got.push('w1'))
    const two = acquireAdvisory(w2, KEY).then(() => got.push('w2'))
    await tick(400)
    const waiting = await observer.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY($1) AND wait_event_type = 'Lock'`,
      [[await pid(w1), await pid(w2)]],
    )
    expect(waiting.rows[0]?.n).toBe(0)
    expect(got).toEqual([])
    await releaseAdvisory(holder, KEY)
    await Promise.race([one, two])
    await tick(400)
    expect(got).toHaveLength(1)
    const first = got[0] === 'w1' ? w1 : w2
    await releaseAdvisory(first, KEY)
    await Promise.all([one, two])
    expect([...got].sort()).toEqual(['w1', 'w2'])
    await releaseAdvisory(first === w1 ? w2 : w1, KEY)
  })

  it('lets the gate go when the shared try fails on a live session (REV-CIR P3-1)', async () => {
    const c = await next()
    const broken = failingOnce(c, /pg_try_advisory_lock_shared\(\$1::bigint\)/)
    await expect(acquireAdvisory(broken, KEY, 'shared')).rejects.toThrow('injected failure')
    expect(await advisoryHeld(await pid(c))).toEqual([])
    // An exclusive request is not held up by a leaked gate.
    const x = await next()
    await acquireAdvisory(x, KEY)
    await releaseAdvisory(x, KEY)
  })

  it('lets the gate go when the exclusive try fails on a live session', async () => {
    const c = await next()
    const broken = failingOnce(c, /pg_try_advisory_lock\(\$1::bigint\)/)
    await expect(acquireAdvisory(broken, KEY)).rejects.toThrow('injected failure')
    expect(await advisoryHeld(await pid(c))).toEqual([])
  })

  it('ends a verifier-login session it gives up on, so it holds no lock (REV-CIR P3-1)', async () => {
    const opened: pg.Client[] = []
    const turn = verifierLoginTurn(async () => {
      const c = await next()
      opened.push(c)
      // The first session's shared try fails once; the release of the second fails once.
      return opened.length === 1
        ? failingOnce(c, /pg_try_advisory_lock_shared\(\$1::bigint\)/)
        : failingOnce(c, /pg_advisory_unlock_shared\(\$1::bigint\)/)
    })
    try {
      await turn.enter()
      const [first, second] = opened
      if (first === undefined || second === undefined) throw new Error('expected two sessions')
      const firstPid = (first as unknown as { processID: number }).processID
      const secondPid = await pid(second)
      expect(await advisoryHeld(secondPid)).toHaveLength(1)
      const alive = async (p: number) =>
        (await observer.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [p])).rowCount
      await tick(200)
      expect(await alive(firstPid)).toBe(0)
      await turn.leave()
      await tick(200)
      // The release failed on a live session: the session was ended, and its lock with it.
      expect(await alive(secondPid)).toBe(0)
      expect(await advisoryHeld(secondPid)).toEqual([])
    } finally {
      await turn.close()
    }
  })
})
