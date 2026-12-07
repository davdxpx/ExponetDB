import type pg from 'pg'
import { acquireAdvisory, releaseAdvisory } from './advisory.ts'
import { superuserClient, TEST_TARGETS_ENV, type TestServer, testTargets } from './servers.ts'

/**
 * The verifier's password on the shared PostgreSQL 17 test server, between
 * the one suite that rotates it (`node-credential-rotation.int`, through
 * the product's `credential.rotate`) and every suite that logs in as the
 * verifier (each verification with a `verify.sql`). A rotation sets another
 * password for the whole file and puts the test kit's back after it; a
 * verifier login meanwhile failed (`password authentication failed`), so a
 * verification read as `error` in another package running at the same time.
 *
 * The suites against the target servers hold a shared advisory lock
 * (`vitest.target-setup.ts`) from before a file's own `beforeAll` (where
 * its worlds log in as the verifier to check the credential) until its
 * first test ended, and then for each test. The rotation holds it
 * exclusively for its file, so it starts once those ended, and what starts
 * meanwhile waits for it (the hook timeout of `targetIntegrationConfig`
 * covers the wait). The rotation takes this lock before the role lock, and a
 * file takes it before any role lock it takes, so the two locks are always
 * taken in the same order. A session opened before the rotation lives on.
 */
const VERIFIER_PASSWORD_LOCK = 0x45584442_0006 // 'EXDB', the verifier's test password

/** The test server whose verifier password a suite rotates. */
export const VERIFIER_ROTATION_MAJOR = 17

// On the global object, not in this module: the setup file and the test file
// may hold this module twice; both run in the same worker.
const ROTATING = Symbol.for('exponetdb.testkit.verifierRotating')
const flags = globalThis as { [ROTATING]?: boolean }

/**
 * Declares, when the test file is imported (before the setup file's hooks
 * run), that this file rotates the verifier's password: it never takes the
 * shared lock, which its own exclusive one would wait for.
 */
export function rotatesVerifierPassword(): void {
  flags[ROTATING] = true
}

/** Runs `fn` while no test of another suite logs in as the verifier on `s`. */
export async function withVerifierPasswordHeld<T>(s: TestServer, fn: () => Promise<T>): Promise<T> {
  if (flags[ROTATING] !== true) {
    throw new Error('call rotatesVerifierPassword() when the rotating test file is imported')
  }
  if (s.major !== VERIFIER_ROTATION_MAJOR) {
    throw new Error(
      `only the PostgreSQL ${VERIFIER_ROTATION_MAJOR} test server rotates the verifier`,
    )
  }
  const c = await superuserClient(s, 'postgres')
  try {
    await acquireAdvisory(c, VERIFIER_PASSWORD_LOCK)
    try {
      return await fn()
    } finally {
      await releaseAdvisory(c, VERIFIER_PASSWORD_LOCK)
    }
  } finally {
    await c.end()
  }
}

/** One file's turn on the verifier password: shared, from its `beforeAll` to its first test's end, then per test. */
export interface VerifierLoginTurn {
  enter(): Promise<void>
  leave(): Promise<void>
  close(): Promise<void>
}

/**
 * The shared side for one test file. Without the target servers described
 * it does nothing (the suites fail on their own with the explanation); in
 * the rotating file itself it does nothing (it holds the lock).
 */
export function verifierLoginTurn(
  open: () => Promise<pg.Client | null> = async () => {
    if (process.env[TEST_TARGETS_ENV] === undefined) return null
    const s = testTargets().servers.find((x) => x.major === VERIFIER_ROTATION_MAJOR)
    return s === undefined ? null : await superuserClient(s, 'postgres')
  },
): VerifierLoginTurn {
  let client: Promise<pg.Client | null> | null = null
  let held = false
  const session = () => {
    client ??= open()
    return client
  }
  // A session given up on is ended, never only forgotten: a live one would keep the shared lock
  // it may still hold, and the rotation's exclusive request would wait for ever (REV-CIR P3-1).
  const drop = async () => {
    const old = client
    client = null
    const c = old === null ? null : await old.catch(() => null)
    await c?.end().catch(() => undefined)
  }
  return {
    async enter() {
      if (flags[ROTATING] === true || held) return
      const lock = async () => {
        const c = await session()
        if (c === null) return false
        await acquireAdvisory(c, VERIFIER_PASSWORD_LOCK, 'shared')
        return true
      }
      held = await lock().catch(async () => {
        await drop()
        return lock()
      })
    },
    async leave() {
      if (!held) return
      held = false
      const c = await session()
      if (c === null) return
      // A session a test ended released its lock with it: the next test opens another.
      await releaseAdvisory(c, VERIFIER_PASSWORD_LOCK, 'shared').catch(drop)
    },
    async close() {
      const c = client === null ? null : await client.catch(() => null)
      client = null
      held = false
      // A worker may run another file next: it declares itself again if it rotates.
      flags[ROTATING] = false
      await c?.end().catch(() => undefined)
    },
  }
}
