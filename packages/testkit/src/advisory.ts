import type pg from 'pg'

/**
 * The advisory locks the suites coordinate with on the shared test servers, taken without a
 * lock wait.
 *
 * A session blocked in `pg_advisory_lock` waits on a heavyweight lock (`wait_event_type =
 * 'Lock'`), and the health sampler reads `pg_stat_activity` of the whole server: a suite that
 * waited 10 s for its turn (the verifier-password lock while the rotation suite holds it for its
 * file, the role lock, the cluster turn) was a `lock_waits` condition, and every target sampled
 * on that server meanwhile read `degraded` (up to 50 s of such waits seen on one full local run,
 * 2026-12-07). A waiter here polls `pg_try_advisory_lock*` and sleeps between tries, so it is an
 * idle session, never a lock wait.
 *
 * Polling loses the queue order of a blocking wait, which the shared/exclusive pairs rely on:
 * once an exclusive request waits, a later shared one must wait behind it, or a steady stream of
 * shared holders starves it. An exclusive request therefore first takes the key's gate (the same
 * number in the two-`int4` key space, which PostgreSQL keeps apart from the `bigint` one) and
 * keeps it until it holds the key; a shared request passes the gate (takes it shared and lets it
 * go) before it tries the key, so no new shared holder enters while an exclusive one waits.
 */
export type AdvisoryMode = 'exclusive' | 'shared'

const POLL_MS = 100

function gate(key: number): [number, number] {
  const k = BigInt(key)
  return [Number(BigInt.asIntN(32, k >> 32n)), Number(BigInt.asIntN(32, k))]
}

async function tried(c: pg.Client, statement: string, params: readonly number[]): Promise<boolean> {
  const { rows } = await c.query<{ ok: boolean }>(statement, [...params])
  return rows[0]?.ok === true
}

const pause = () => new Promise((r) => setTimeout(r, POLL_MS / 2 + Math.random() * POLL_MS))

/** Takes the session advisory lock `key` on `c`, waiting as an idle session until it is free. */
export async function acquireAdvisory(
  c: pg.Client,
  key: number,
  mode: AdvisoryMode = 'exclusive',
): Promise<void> {
  const [hi, lo] = gate(key)
  if (mode === 'exclusive') {
    while (!(await tried(c, 'SELECT pg_try_advisory_lock($1::int, $2::int) AS ok', [hi, lo]))) {
      await pause()
    }
    try {
      while (!(await tried(c, 'SELECT pg_try_advisory_lock($1::bigint) AS ok', [key]))) {
        await pause()
      }
    } finally {
      await c.query('SELECT pg_advisory_unlock($1::int, $2::int)', [hi, lo])
    }
    return
  }
  for (;;) {
    if (await tried(c, 'SELECT pg_try_advisory_lock_shared($1::int, $2::int) AS ok', [hi, lo])) {
      const held = await tried(c, 'SELECT pg_try_advisory_lock_shared($1::bigint) AS ok', [key])
      await c.query('SELECT pg_advisory_unlock_shared($1::int, $2::int)', [hi, lo])
      if (held) return
    }
    await pause()
  }
}

/** Releases what {@link acquireAdvisory} took on `c`. */
export async function releaseAdvisory(
  c: pg.Client,
  key: number,
  mode: AdvisoryMode = 'exclusive',
): Promise<void> {
  await c.query(
    mode === 'exclusive'
      ? 'SELECT pg_advisory_unlock($1::bigint)'
      : 'SELECT pg_advisory_unlock_shared($1::bigint)',
    [key],
  )
}
