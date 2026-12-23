import { randomBytes } from 'node:crypto'
import {
  dropDatabase,
  FaultProxy,
  matrix,
  superuserClient,
  testTargets,
  withHealthCondition,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  probeExtended,
  probeIdentity,
  probeSimple,
  readActivity,
  readCapacity,
  readDatabaseLimit,
  sql,
  type TargetSession,
} from '../src/index.ts'
import { ACTIVITY_NOTES } from '../src/probes.ts'
import { endpoint, open, prepareDatabase } from './targets.ts'

/**
 * G4 item 4, adapter side: both probe protocols reported separately (the
 * 2026-09-24 signature: simple queries pass, parameterized ones hang),
 * timeouts as `timeout`, failures with their class, the capacity
 * denominators and the activity summary's named rules on real sessions.
 */
describe.each(matrix().map((s) => [s.major, s] as const))(
  'probes on PostgreSQL %i',
  (_m, server) => {
    let db = ''
    let proxy: FaultProxy

    beforeAll(async () => {
      db = await prepareDatabase(server, `probe_${server.major}`, undefined, [
        'CREATE TABLE public.locked (id integer PRIMARY KEY)',
        'INSERT INTO public.locked VALUES (1)',
        'GRANT SELECT, UPDATE ON public.locked TO PUBLIC',
      ])
      proxy = await FaultProxy.start(testTargets(), server)
    })

    afterAll(async () => {
      await proxy.stop()
      await dropDatabase(server, db)
    })

    const viaProxy = (options = {}) =>
      open(server, db, 'observer', options, {
        endpoint: endpoint(server, { host: '127.0.0.1', port: proxy.port }),
      })

    it("refuses an activity read for a role that cannot see other roles' sessions", async () => {
      // A login like the observer but without pg_monitor (so without pg_read_all_stats):
      // PostgreSQL would show other sessions with NULL state, which would count as none.
      const role = `exdb_nostats_${server.major}`
      const secret = `p${randomBytes(18).toString('hex')}`
      const admin = await superuserClient(server)
      try {
        await admin.query(`DROP ROLE IF EXISTS ${role}`)
        await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}'`)
        await admin.query(`GRANT CONNECT ON DATABASE "${db}" TO ${role}`)
      } finally {
        await admin.end()
      }
      const s = await open(server, db, 'observer', {}, { user: role, password: secret })
      try {
        await expect(readActivity(s)).rejects.toMatchObject({
          code: 'PERMISSION_DENIED',
          reason: 'insufficient_privilege',
        })
      } finally {
        await s.close()
        const cleanup = await superuserClient(server)
        try {
          await cleanup.query(`REVOKE CONNECT ON DATABASE "${db}" FROM ${role}`)
          await cleanup.query(`DROP ROLE ${role}`)
        } finally {
          await cleanup.end()
        }
      }
      const observer = await open(server, db, 'observer')
      try {
        expect((await readActivity(observer)).clientBackends).toBeGreaterThanOrEqual(0)
      } finally {
        await observer.close()
      }
    })

    it("reads the database's own connection limit and who else holds it", async () => {
      const s = await open(server, db, 'observer')
      const second = await open(server, db, 'observer')
      const admin = await superuserClient(server)
      const other = await superuserClient(server, db)
      try {
        expect(await readDatabaseLimit(s)).toBeNull()
        for (const limit of [0, 7]) {
          await admin.query(`ALTER DATABASE "${db}" CONNECTION LIMIT ${limit}`)
          // The observer's two sessions are ExponetDB's own.
          expect(await readDatabaseLimit(s)).toEqual({ limit, others: 1 })
        }
      } finally {
        await admin.query(`ALTER DATABASE "${db}" CONNECTION LIMIT -1`)
        await other.end()
        await admin.end()
        await second.close()
        await s.close()
      }
    })

    it('passes both probes through a healthy path (TLS verified end to end)', async () => {
      proxy.setMode({ kind: 'pass' })
      const s = await viaProxy()
      try {
        expect((await probeSimple(s)).status).toBe('ok')
        expect((await probeExtended(s)).status).toBe('ok')
      } finally {
        await s.close()
      }
    })

    it('reports simple ok and extended timeout when only parameterized queries hang', async () => {
      proxy.setMode({ kind: 'pass' })
      const s = await viaProxy()
      proxy.setMode({ kind: 'hang_extended' })
      try {
        const simple = await probeSimple(s, 2000)
        const extended = await probeExtended(s, 800)
        expect(simple.status).toBe('ok')
        expect(extended.status).toBe('timeout')
        expect(s.usable).toBe(false)
      } finally {
        await s.close()
        proxy.setMode({ kind: 'pass' })
      }
    })

    it('fails an open within the connect deadline when the path hangs the extended protocol from the start', async () => {
      proxy.setMode({ kind: 'hang_extended' })
      try {
        const started = performance.now()
        await expect(viaProxy({ limits: { connectTimeoutMs: 700 } })).rejects.toMatchObject({
          code: 'TARGET_UNAVAILABLE',
          reason: 'connect_timeout',
        })
        expect(performance.now() - started).toBeLessThan(5000)
      } finally {
        proxy.setMode({ kind: 'pass' })
      }
    })

    it('opens a probe session over the simple protocol on such a path, and the probes tell it apart', async () => {
      proxy.setMode({ kind: 'hang_extended' })
      try {
        const s = await viaProxy({ guardProtocol: 'simple', limits: { connectTimeoutMs: 2000 } })
        try {
          expect(s.facts.major).toBe(server.major)
          expect((await probeSimple(s, 2000)).status).toBe('ok')
          expect((await probeExtended(s, 800)).status).toBe('timeout')
        } finally {
          await s.close()
        }
      } finally {
        proxy.setMode({ kind: 'pass' })
      }
    })

    it('reports an unreachable path as a failed connect, never as zero sessions', async () => {
      proxy.setMode({ kind: 'refuse' })
      await expect(viaProxy()).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' })
      proxy.setMode({ kind: 'blackhole' })
      await expect(viaProxy({ limits: { connectTimeoutMs: 500 } })).rejects.toMatchObject({
        code: 'TARGET_UNAVAILABLE',
      })
      proxy.setMode({ kind: 'pass' })
    })

    it('loses an established session on a network cut and says so', async () => {
      proxy.setMode({ kind: 'pass' })
      const s = await viaProxy()
      proxy.cut()
      const outcome = await probeSimple(s, 1000)
      expect(outcome.status === 'failed' || outcome.status === 'timeout').toBe(true)
      await s.close()
    })

    it('reads the identity probe as absent on an unregistered database', async () => {
      const s = await open(server, db, 'observer')
      try {
        const probe = await probeIdentity(s)
        expect(probe.outcome.status).toBe('ok')
        expect(probe.marker).toEqual({ status: 'absent' })
      } finally {
        await s.close()
      }
    })

    it('reads the capacity denominators', async () => {
      const s = await open(server, db, 'observer')
      try {
        const c = await readCapacity(s)
        expect(c.maxConnections).toBe(200)
        expect(c.usableSlots).toBe(c.maxConnections - c.superuserReserved - c.reserved)
        expect(Math.floor(c.serverVersionNum / 10000)).toBe(server.major)
      } finally {
        await s.close()
      }
    })

    it(
      'names idle-in-transaction sessions and lock waits with the blocking pid',
      () =>
        withHealthCondition(server, async () => {
          const holder = await superuserClient(server, db)
          const waiter = await superuserClient(server, db)
          const late = await superuserClient(server, db)
          let observer: TargetSession | undefined
          try {
            await holder.query("SET application_name = 'holder'")
            await holder.query('BEGIN')
            await holder.query('UPDATE public.locked SET id = id')
            await waiter.query("SET application_name = 'waiter'")
            await waiter.query('BEGIN')
            const waiting = waiter.query('UPDATE public.locked SET id = id').catch(() => undefined)
            // Its statement runs as long as the other's wait, but it has waited for a few seconds only.
            await late.query("SET application_name = 'late'")
            const lateWait = late
              .query('DO $$ BEGIN PERFORM pg_sleep(8); UPDATE public.locked SET id = id; END $$')
              .catch(() => undefined)
            await new Promise((r) => setTimeout(r, 11_000))
            observer = await open(server, db, 'observer')
            const a = await readActivity(observer)
            const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid
            expect(a.idleInTransactionLong.some((n) => n.applicationName === 'holder')).toBe(true)
            const wait = a.lockWaits.find((n) => n.applicationName === 'waiter')
            expect(wait?.blockedBy).toContain(holderPid)
            expect(a.lockWaits.some((n) => n.applicationName === 'late')).toBe(false)
            expect(a.clientBackends).toBeGreaterThanOrEqual(2)
            expect(a.xidAge).toBeGreaterThan(0)
            await holder.query('ROLLBACK')
            await waiting
            await waiter.query('ROLLBACK')
            await lateWait
          } finally {
            await observer?.close()
            await holder.end()
            await late.end()
            await waiter.end()
          }
        }),
      240_000,
    )

    it.each([
      ['idle in transaction', 'Client', 'ClientRead', 'is_idle_tx'],
      ['active', 'IO', 'DataFileRead', 'is_long'],
    ])(
      'lists at most 50 sessions "%s", also when some of them wait for nothing',
      async (state, type, event, flag) => {
        // Hand-made sessions: every second one has no wait event, as PostgreSQL reports a session
        // between two waits.
        const observer = await open(server, db, 'observer')
        try {
          const rows = await observer.query(
            sql`WITH waits AS (
            SELECT -n AS pid, 120::bigint AS wait_age FROM pg_catalog.generate_series(1, 60) n
          ), a AS (
            SELECT -n AS pid, $1::text AS state,
                   CASE WHEN n % 2 = 0 THEN $2::text END AS wait_event_type,
                   CASE WHEN n % 2 = 0 THEN $3::text END AS wait_event,
                   pg_catalog.clock_timestamp() - interval '2 minutes' AS query_start,
                   120::bigint AS query_age, 120::bigint AS state_age
              FROM pg_catalog.generate_series(1, 60) n
          ), ${ACTIVITY_NOTES}
          SELECT (SELECT count(*) FROM notes WHERE rank <= 50) AS listed,
                 (SELECT count(*) FROM notes) AS matching,
                 (SELECT count(*) FROM marked WHERE is_stalled IS NULL OR is_idle_tx IS NULL
                     OR is_long IS NULL OR is_lock_wait IS NULL) AS unknown,
                 (SELECT string_agg(DISTINCT concat_ws(',', CASE WHEN is_stalled THEN 'is_stalled' END,
                     CASE WHEN is_idle_tx THEN 'is_idle_tx' END, CASE WHEN is_long THEN 'is_long' END,
                     CASE WHEN is_lock_wait THEN 'is_lock_wait' END), ';') FROM notes) AS flags`,
            [state, type, event],
          )
          const row = rows[0]
          expect(row?.int('matching')).toBe(60)
          expect(row?.int('listed')).toBe(50)
          expect(row?.int('unknown')).toBe(0)
          expect(row?.text('flags')).toBe(flag)
        } finally {
          await observer.close()
        }
      },
    )

    it(
      'counts every matching session exactly and says when the list is capped (C-28)',
      () =>
        withHealthCondition(server, async () => {
          // 60 sessions idle in a transaction for more than 10 s: one flag combination,
          // so the list keeps 50 of them while the count must say 60.
          const clients = await Promise.all(
            Array.from({ length: 60 }, () => superuserClient(server, db)),
          )
          let observer: TargetSession | undefined
          try {
            for (const c of clients) {
              await c.query("SET application_name = 'idle-tx'")
              await c.query('BEGIN')
              await c.query('SELECT 1')
            }
            await new Promise((r) => setTimeout(r, 11_000))
            observer = await open(server, db, 'observer')
            const a = await readActivity(observer)
            expect(a.counts.idleInTransactionLong).toBeGreaterThanOrEqual(60)
            // The cap is per flag combination, and the read covers the whole server: this counts only
            // the sessions of this test. They all meet the same one condition, whether or not they
            // wait for something at this moment (the test above).
            const ours = a.idleInTransactionLong.filter((n) => n.applicationName === 'idle-tx')
            expect(ours.length).toBeLessThanOrEqual(50)
            expect(a.truncated).toBe(true)
            expect(a.oldestIdleInTransactionSeconds).toBeGreaterThanOrEqual(10)
          } finally {
            await observer?.close()
            await Promise.all(clients.map((c) => c.end()))
          }
        }),
      240_000,
    )
  },
)
