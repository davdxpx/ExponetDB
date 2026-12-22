import { afterAll, describe, expect, it } from 'vitest'
import { serverFor, superuserClient, withHealthCondition, withQuietServer } from '../src/index.ts'
import { SERVER_ACTIVITY_LOCK } from '../src/servers.ts'

/**
 * A suite that asserts a target's health and the suites that hold health conditions on the shared
 * test server on purpose never overlap (local-development.md §5, "Health of a target"). Other
 * packages use the same server meanwhile, so the order is asserted on this file's own steps.
 *
 * On PostgreSQL 16, where no suite samples health: the undeclared session below stays open while
 * its test waits for the lock, and a suite that got the lock first would fail by its name.
 */
const pg16 = serverFor(16)
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

const idle = await superuserClient(pg16, 'postgres')

/** Until an exclusive request holds the gate, so that a later shared one must queue behind it. */
async function gateHeld(): Promise<void> {
  for (;;) {
    const { rowCount } = await idle.query(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND mode = 'ExclusiveLock'
          AND classid = 0 AND objid = $1 AND objsubid = 2`,
      [SERVER_ACTIVITY_LOCK],
    )
    if (rowCount !== 0) return
    await tick(50)
  }
}

afterAll(async () => {
  await idle.end()
})

describe('a health sample and the declared health conditions of other suites', () => {
  it('begins after a declared condition ended, and holds off the next one until it returned', async () => {
    const steps: string[] = []
    let holding: () => void = () => undefined
    const held = new Promise<void>((r) => {
      holding = r
    })
    let waiting: () => void = () => undefined
    const sampleWaits = new Promise<void>((r) => {
      waiting = r
    })
    const first = withHealthCondition(pg16, async () => {
      await idle.query("SET application_name = 'quiet-server-test'")
      await idle.query('BEGIN')
      holding()
      // Near a condition (idle in a transaction for over 2 s), and over only once the sample waits.
      await Promise.all([tick(4_000), sampleWaits])
      await idle.query('ROLLBACK')
      steps.push('first condition over')
    })
    await held
    const sample = withQuietServer(pg16, async () => {
      steps.push('sample begins')
      await tick(1_000)
      steps.push('sample ends')
    })
    // A sample that failed instead of waiting is reported as its own error, not as a timeout.
    await Promise.race([gateHeld(), sample])
    waiting()
    const second = withHealthCondition(pg16, async () => {
      steps.push('second condition begins')
    })
    await Promise.all([first, sample, second])
    expect(steps).toEqual([
      'first condition over',
      'sample begins',
      'sample ends',
      'second condition begins',
    ])
  }, 240_000)

  it('fails by name when a session nobody declared keeps the server busy', async () => {
    await idle.query("SET application_name = 'quiet-server-undeclared'")
    await idle.query('BEGIN')
    try {
      await tick(2_500)
      await expect(withQuietServer(pg16, async () => 'sampled', 500)).rejects.toThrow(
        /PostgreSQL 16 stayed busy: .*quiet-server-undeclared/,
      )
    } finally {
      await idle.query('ROLLBACK')
    }
    // The lock is free again: a declared condition starts at once.
    await expect(withHealthCondition(pg16, async () => 'ran')).resolves.toBe('ran')
  }, 240_000)

  it('lets declared conditions run together', async () => {
    let inside = 0
    let most = 0
    const one = () =>
      withHealthCondition(pg16, async () => {
        most = Math.max(most, ++inside)
        await tick(1_500)
        inside--
      })
    await Promise.all([one(), one(), one()])
    expect(most).toBeGreaterThan(1)
  }, 240_000)
})
