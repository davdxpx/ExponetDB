import { newId } from '@exponetdb/kernel'
import type { TargetRecord } from '@exponetdb/registry'
import { runAsSuperuser, serverFor, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Harness } from '../../registry/test/harness.ts'
import { historyRead } from '../src/history/sampling.ts'
import {
  activityHistory,
  ensureHistoryPartitions,
  maintainHistoryPartitions,
  sampleActivity,
  sampleStorage,
  storageHistory,
  tableHistory,
} from '../src/index.ts'
import { statementTarget } from './statement-target.ts'

/**
 * The history of activity and growth (performance.md §7) on PostgreSQL 16, 17 and 18: real
 * samples of sessions, a real lock wait and real tables; written rows for the days a test cannot
 * wait for.
 */
const DAY = 86_400_000
const NOW = Date.now()
const TODAY = Math.floor(NOW / DAY) * DAY
const iso = (ms: number) => new Date(ms).toISOString()
const dayOf = (ms: number) => iso(ms).slice(0, 10)

const depsOf = (h: Harness) => ({
  store: h.worker,
  connector: h.workerConnector,
  installationId: h.db.installationId,
})

describe.each([16, 17, 18] as const)('what one sample reads on PostgreSQL %i', (major) => {
  const server = serverFor(major)
  let h: Harness
  let target: TargetRecord
  let db: string

  beforeAll(async () => {
    const made = await statementTarget(`exdb_it_db_history_${major}`, server, 'dbhistory', [
      'CREATE TABLE public.items (id bigint PRIMARY KEY, note text)',
      'CREATE INDEX items_note_idx ON public.items (note)',
      "INSERT INTO public.items SELECT i, repeat('x', 100) FROM generate_series(1, 5000) i",
      'CREATE SCHEMA "odd ""name"""',
      'CREATE TABLE "odd ""name"""."line\nbreak" (id int)',
      'CREATE MATERIALIZED VIEW public.items_view AS SELECT id FROM public.items',
    ])
    h = made.h
    target = made.target
    db = made.databaseName
    await runAsSuperuser(server, db, ['VACUUM ANALYZE public.items'])
  }, 300_000)

  afterAll(async () => {
    await h?.close()
  })

  it('counts connections, a lock wait and an open transaction, per application', async () => {
    await withSuperuser(server, db, async (holder) => {
      await holder.query("SET application_name = 'billing'")
      await holder.query('BEGIN')
      await holder.query('LOCK TABLE public.items IN ACCESS EXCLUSIVE MODE')
      await withSuperuser(server, db, async (waiter) => {
        await waiter.query("SET application_name = 'report'")
        const waiting = waiter.query('SELECT count(*) FROM public.items')
        try {
          await expect
            .poll(
              async () =>
                (
                  await holder.query(
                    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()",
                  )
                ).rows[0]?.['n'],
              { timeout: 10_000 },
            )
            .toBe(1)
          const read = await sampleActivity(depsOf(h), target)
          expect(read).toMatchObject({
            outcome: 'ok',
            value: { connections: 2, active: 1, idleInTransaction: 1, lockWaits: 1 },
          })
          if (read.outcome !== 'ok') return
          expect(read.value.longestLockWaitMs).toBeGreaterThanOrEqual(0)
          expect(read.value.longestTransactionMs).toBeGreaterThan(0)
          expect(read.value.serverConnections).toBeGreaterThanOrEqual(2)
          expect(read.value.applications).toEqual([
            expect.objectContaining({ application: 'billing', idleInTransaction: 1, lockWaits: 0 }),
            expect.objectContaining({ application: 'report', active: 1, lockWaits: 1 }),
          ])
        } finally {
          await holder.query('ROLLBACK')
          await waiting
        }
      })
    })
    const history = await activityHistory(h.serve, target, { range: '24h' })
    const last = history.points.filter((p) => p.state === 'measured')
    expect(last).toHaveLength(1)
    expect(last[0]).toMatchObject({
      samples: 1,
      failedSamples: 0,
      connectionsMax: 2,
      lockWaitsMax: 1,
      samplesWithLockWaits: 1,
      // One sample has none before it to count from.
      deadlocks: null,
    })
    expect(history.applications.map((a) => [a.application, a.connectionsMax])).toEqual([
      ['billing', 1],
      ['report', 1],
    ])
    expect(history.sampling).toMatchObject({ state: 'active', lastErrorCode: null })
  }, 120_000)

  it('measures the database, its tables and their indexes', async () => {
    const read = await sampleStorage(depsOf(h), target)
    expect(read.outcome).toBe('ok')
    const history = await storageHistory(h.serve, target, {})
    expect(history.points).toHaveLength(30)
    expect(history.points.at(-1)).toMatchObject({ day: dayOf(Date.now()), state: 'measured' })
    expect(history.points[0]).toEqual({
      day: dayOf(Date.now() - 29 * DAY),
      state: 'no_sample',
      databaseBytes: null,
    })
    const items = history.tables.find((t) => t.table === 'items')
    expect(items).toMatchObject({ schema: 'public', liveRows: 5000, deadRows: 0, vacuums: null })
    expect(items?.sizeBytes).toBeGreaterThan(500_000)
    expect(items?.lastBytes).toBe((items?.sizeBytes ?? 0) + (items?.indexBytes ?? 0))
    expect(items?.lastVacuumAt).not.toBeNull()
    expect(history.tables.map((t) => `${t.schema}/${t.table}`)).toEqual(
      expect.arrayContaining(['odd "name"/line\nbreak', 'public/items_view']),
    )
    expect(history.tables.some((t) => t.schema === 'exponetdb')).toBe(false)
    expect(history.indexes.map((i) => [i.index, i.enforces, i.unusedSince])).toEqual(
      expect.arrayContaining([
        ['items_pkey', true, null],
        ['items_note_idx', false, null],
      ]),
    )
    const table = await tableHistory(h.serve, target, { schema: 'public', table: 'items' })
    expect(table.points.at(-1)).toMatchObject({ state: 'measured', liveRows: 5000 })
    expect(table.indexes.map((i) => i.index).sort()).toEqual(['items_note_idx', 'items_pkey'])
    // A second sample of the day replaces the first; it adds no row.
    await runAsSuperuser(server, db, [
      'INSERT INTO public.items SELECT i FROM generate_series(5001, 9000) i',
    ])
    await sampleStorage(depsOf(h), target)
    const again = await tableHistory(h.serve, target, { schema: 'public', table: 'items' })
    expect(again.points.filter((p) => p.state === 'measured')).toHaveLength(1)
    expect(again.points.at(-1)?.sizeBytes).toBeGreaterThan(table.points.at(-1)?.sizeBytes ?? 0)
  }, 120_000)

  it('records a table it may not lock as a failed sample, and waits at most a second', async () => {
    await withSuperuser(server, db, async (holder) => {
      await holder.query('BEGIN')
      await holder.query('LOCK TABLE public.items IN ACCESS EXCLUSIVE MODE')
      const read = await sampleStorage(depsOf(h), target)
      await holder.query('ROLLBACK')
      expect(read).toMatchObject({ outcome: 'failed' })
      expect(read.durationMs).toBeLessThan(4000)
    })
    const history = await storageHistory(h.serve, target, {})
    expect(history.sampling.state).toBe('failing')
    expect(history.sampling.lastErrorCode).toMatch(/^[A-Z_]+$/)
    // What was measured before stays.
    expect(history.points.at(-1)?.state).toBe('measured')
  }, 60_000)
})

describe('the history of written samples', () => {
  let h: Harness
  let target: TargetRecord

  beforeAll(async () => {
    const made = await statementTarget(
      'exdb_it_db_history_rows',
      serverFor(17),
      'dbhistoryrows',
      [],
    )
    h = made.h
    target = made.target
  }, 300_000)

  afterAll(async () => {
    await h?.close()
  })

  const partition = (parent: string, name: string, from: string, to: string) =>
    h.db.asSuperuser((c) =>
      c.query(
        `CREATE TABLE IF NOT EXISTS observation.${name} PARTITION OF observation.${parent} FOR VALUES FROM ('${from}') TO ('${to}')`,
      ),
    )
  const monthPartitions = async (ms: number) => {
    const d = new Date(ms)
    const from = iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))
    const to = iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
    const suffix = `m${from.slice(0, 7).replace('-', '')}`
    await partition('storage_samples', `storage_samples_${suffix}`, from, to)
    await partition(
      'relation_daily',
      `relation_daily_${suffix}`,
      from.slice(0, 10),
      to.slice(0, 10),
    )
  }

  interface Activity {
    readonly connections: number
    readonly deadlocks?: number
    readonly since?: string | null
    readonly applications?: readonly object[]
    readonly truncated?: boolean
    readonly generation?: number
  }
  const app = (application: string, connections: number, lockWaits = 0) => ({
    application,
    role: 'app_rw',
    connections,
    active: 0,
    idleInTransaction: 0,
    lockWaits,
  })
  async function wroteActivity(atMs: number, a: Activity | 'failed'): Promise<void> {
    const day = Math.floor(atMs / DAY) * DAY
    await partition(
      'activity_samples',
      `activity_samples_d${dayOf(day).replaceAll('-', '')}`,
      iso(day),
      iso(day + DAY),
    )
    await h.db.asSuperuser((c) =>
      a === 'failed'
        ? c.query(
            `INSERT INTO observation.activity_samples (sample_id, target_id, generation, sampled_at, outcome, error_code, duration_ms)
             VALUES ($1, $2, $3, $4, 'failed', 'TARGET_UNREACHABLE', 5)`,
            [newId('smp', atMs), target.targetId, target.generation, iso(atMs)],
          )
        : c.query(
            `INSERT INTO observation.activity_samples
               (sample_id, target_id, generation, sampled_at, outcome, duration_ms, connections, active,
                idle_in_transaction, lock_waits, server_connections, max_connections, deadlocks, stats_since,
                applications, applications_truncated)
             VALUES ($1, $2, $3, $4, 'ok', 5, $5, 0, 0, 0, 50, 100, $6, $7, $8, $9)`,
            [
              newId('smp', atMs),
              target.targetId,
              a.generation ?? target.generation,
              iso(atMs),
              a.connections,
              a.deadlocks ?? 0,
              a.since ?? null,
              JSON.stringify(a.applications ?? []),
              a.truncated ?? false,
            ],
          ),
    )
  }

  it('says what is not known: a gap, a failed sample, a cut list, a restarted counter', async () => {
    const now = TODAY + 12 * 3600_000 + 60_000
    const at = (minutes: number) => TODAY + 10 * 3600_000 + minutes * 60_000
    // The sample before the window counts for the first difference.
    await wroteActivity(at(0), { connections: 4, deadlocks: 5, applications: [app('web', 4)] })
    await wroteActivity(at(5), {
      connections: 10,
      deadlocks: 7,
      applications: [app('web', 7), app('jobs', 3, 2)],
    })
    await wroteActivity(at(15), { connections: 6, deadlocks: 7, applications: [app('web', 6)] })
    await wroteActivity(at(30), {
      connections: 9,
      deadlocks: 1,
      since: iso(at(20)),
      applications: [app('web', 9)],
      truncated: true,
    })
    await wroteActivity(at(45), 'failed')
    await wroteActivity(at(60), { connections: 99, generation: target.generation + 1 })
    const history = await activityHistory(h.serve, target, { range: '24h' }, now)
    expect(history.points).toHaveLength(96)
    const point = (minutes: number) => history.points.findIndex((p) => p.from === iso(at(minutes)))
    const p = (minutes: number) => history.points[point(minutes)]
    expect(p(0)).toMatchObject({
      samples: 2,
      connectionsAverage: 7,
      connectionsMax: 10,
      deadlocks: 2,
      maxConnections: 100,
    })
    expect(p(15)).toMatchObject({ samples: 1, deadlocks: 0 })
    expect(p(30)).toMatchObject({ connectionsMax: 9, deadlocks: null })
    expect(p(45)).toMatchObject({ state: 'no_sample', failedSamples: 1, connectionsMax: null })
    expect(p(60)).toMatchObject({ state: 'no_sample', failedSamples: 0, samples: 0 })
    const jobs = history.applications.find((a) => a.application === 'jobs')
    expect(jobs).toMatchObject({ connectionsMax: 3, lockWaitsMax: 2 })
    // None in a complete list is none; none in a cut list, or without a sample, is unknown.
    expect([0, 15, 30, 45].map((m) => jobs?.connections[point(m)])).toEqual([3, 0, null, null])
    expect(history.applicationsTruncated).toBe(true)
    expect(history.sampling).toMatchObject({
      state: 'stopped',
      lastErrorCode: 'TARGET_UNREACHABLE',
    })
  })

  interface Relation {
    readonly index?: string
    readonly table?: string
    readonly size: number
    readonly scans: number
    readonly since: string
    readonly vacuums?: number
    readonly enforces?: boolean
    readonly generation?: number
    readonly oid?: number
  }
  async function wroteDay(ms: number, relations: readonly Relation[]): Promise<void> {
    await monthPartitions(ms)
    const sample = newId('smp', ms)
    await h.db.asSuperuser(async (c) => {
      await c.query(
        `INSERT INTO observation.storage_samples (sample_id, target_id, generation, sampled_at, outcome, duration_ms, database_bytes, relations, truncated)
         VALUES ($1, $2, $3, $4, 'ok', 5, $5, $6, false)`,
        [
          sample,
          target.targetId,
          target.generation,
          iso(ms),
          1_000_000 + Math.floor(ms / DAY),
          relations.length,
        ],
      )
      for (const r of relations) {
        const table = r.index === undefined
        await c.query(
          `INSERT INTO observation.relation_daily
             (target_id, generation, day, kind, schema_name, table_name, index_name, sample_id, sampled_at, stats_since,
              relation_oid, size_bytes, index_bytes, enforces, scans, sequential_scans, live_rows, dead_rows, vacuums, autovacuums, autoanalyzes)
           VALUES ($1, $2, $3, $4, 'public', $5, $6, $7, $8, $9, $16, $10, $11, $12, $13, $14, $14, $14, $15, $15, $15)`,
          [
            target.targetId,
            r.generation ?? target.generation,
            dayOf(ms),
            table ? 'table' : 'index',
            r.table ?? 'orders',
            r.index ?? '',
            sample,
            iso(ms),
            r.since,
            r.size,
            table ? 0 : null,
            table ? null : (r.enforces ?? false),
            r.scans,
            table ? 0 : null,
            table ? (r.vacuums ?? 0) : null,
            r.oid ?? 1,
          ],
        )
      }
    })
  }

  it('counts vacuums and unused days only as far as the statistics reach', async () => {
    const first = iso(TODAY - 100 * DAY)
    const reset = iso(TODAY - 3 * DAY)
    const noon = (daysAgo: number) => TODAY - daysAgo * DAY + 1000
    for (const [ago, since, scans, vacuums] of [
      [8, first, 10, 3],
      [6, first, 10, 5],
      [5, first, 12, 5],
      [2, reset, 0, 1],
      [1, reset, 0, 4],
    ] as const) {
      await wroteDay(noon(ago), [
        { size: 1000 * (10 - ago), scans: 0, since, vacuums },
        { index: 'orders_used', size: 50, scans, since },
        { index: 'orders_pkey', size: 60, scans: 0, since, enforces: true },
        { table: 'steady', size: 9_000_000, scans: 0, since },
        { table: 'gone', size: 1, scans: 0, since, generation: target.generation + 1 },
      ])
    }
    const history = await storageHistory(h.serve, target, { range: '30d' }, TODAY + 3600_000)
    expect(history.tables.map((t) => t.table)).toEqual(['orders', 'steady'])
    expect(history.tables[0]).toMatchObject({
      firstDay: dayOf(noon(8)),
      lastDay: dayOf(noon(1)),
      firstBytes: 2000,
      lastBytes: 9000,
      // 3 to 5 and 5 to 5 before the reset, 1 to 4 after it; nothing across it.
      vacuums: 5,
    })
    // Unread since the statistics began again, not since the week before; two days are not unused.
    expect(history.indexes).toMatchObject([
      { index: 'orders_pkey', enforces: true },
      { index: 'orders_used', use: 'unread', unusedSince: dayOf(noon(2)), enforces: false },
    ])
    // Counted for two days only: not known, which is not none.
    expect(history.unusedIndexes).toEqual({ afterDays: 28, count: null, bytes: null })
    const table = await tableHistory(
      h.serve,
      target,
      { schema: 'public', table: 'orders', range: '30d' },
      TODAY + 3600_000,
    )
    const day = (ago: number) => table.points.find((p) => p.day === dayOf(noon(ago)))
    expect([8, 7, 6, 5, 2, 1].map((ago) => day(ago)?.vacuums)).toEqual([null, null, 2, 0, null, 3])
    expect(day(7)).toMatchObject({ state: 'no_sample', sizeBytes: null })
    expect(table.indexes[0]).toMatchObject({ index: 'orders_pkey', enforces: true })
    await expect(
      tableHistory(h.serve, target, { schema: 'public', table: 'gone' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('never calls an index unused that was read, was created again or is gone', async () => {
    const since = iso(TODAY - 200 * DAY)
    const crash = iso(TODAY - 12 * 3600_000)
    const noon = (daysAgo: number) => TODAY - daysAgo * DAY + 2000
    // `again` was read and then created again; `crashed` lost its count with the server.
    for (const [ago, scans, oid] of [
      [80, 0, 7],
      [60, 20, 7],
      [40, 0, 8],
      [30, 0, 8],
      [0, 0, 8],
    ] as const) {
      const table = 'busy'
      await wroteDay(noon(ago), [
        { table, size: 1, scans: 0, since, vacuums: 1 },
        { table, index: 'again', size: 40, scans, since, oid },
        { table, index: 'silent_swap', size: 30, scans: 0, since, oid: ago > 20 ? 1 : 2 },
        { table, index: 'never', size: 20, scans: 0, since },
        { table, index: 'rule', size: 90, scans: 0, since, enforces: true },
        { table, index: 'read', size: 10, scans: 100 - ago, since },
        { table, index: 'crashed', size: 5, scans: 0, since: ago === 0 ? crash : since },
        ...(ago > 35 ? [{ table, index: 'gone', size: 500, scans: 0, since }] : []),
      ])
    }
    const history = await storageHistory(h.serve, target, { range: '90d' }, TODAY + 3600_000)
    const busy = history.indexes.filter((i) => i.table === 'busy')
    expect(busy.map((i) => [i.index, i.use, i.unusedSince])).toEqual([
      ['again', 'unread', dayOf(noon(40))],
      ['never', 'unread', dayOf(noon(80))],
      ['rule', 'unread', dayOf(noon(80))],
      ['silent_swap', 'not_known', null],
      ['read', 'read', null],
      ['crashed', 'not_known', null],
      ['gone', 'unread', dayOf(noon(80))],
    ])
    // Not the one that enforces a rule, not the one that is gone.
    expect(history.unusedIndexes).toEqual({ afterDays: 28, count: 2, bytes: 60 })
    // The same count whatever range is shown, also when the last sample is some days old.
    for (const range of ['30d', '1y'] as const) {
      const other = await storageHistory(h.serve, target, { range }, TODAY + 3 * DAY)
      expect(other.unusedIndexes, range).toEqual(history.unusedIndexes)
      expect(other.indexes.find((i) => i.index === 'never')).toMatchObject({
        current: true,
        unusedSince: dayOf(noon(80)),
      })
      expect(other.indexes.every((i) => i.firstDay >= other.window.from)).toBe(true)
    }
    // Dropped on the same day: the next sample does not hold it, so it no longer counts.
    await wroteDay(noon(0) + 60_000, [{ table: 'busy', index: 'later', size: 1, scans: 0, since }])
    const after = await storageHistory(h.serve, target, { range: '90d' }, TODAY + 3600_000)
    expect(after.indexes.find((i) => i.index === 'never')).toMatchObject({ current: false })
    // The only one left is new, so it is not known yet.
    expect(after.unusedIndexes).toEqual({ afterDays: 28, count: null, bytes: null })
    await wroteDay(noon(0) + 120_000, [{ table: 'lonely', size: 1, scans: 0, since }])
    // No index is left: none is unused, though older days hold some.
    const none = await storageHistory(h.serve, target, { range: '90d' }, TODAY + 3600_000)
    expect(none.unusedIndexes).toEqual({ afterDays: 28, count: 0, bytes: 0 })
  })

  it('takes its tables in the order of the partition task, so the two never wait for each other', async () => {
    const waitsFor = async () =>
      (
        await h.db.asSuperuser((c) =>
          c.query(
            `SELECT l.pid FROM pg_locks l WHERE NOT l.granted AND l.relation = 'observation.storage_samples'::regclass
                AND NOT EXISTS (SELECT 1 FROM pg_locks o WHERE o.pid = l.pid AND o.relation = 'observation.relation_daily'::regclass)`,
          ),
        )
      ).rows.length
    for (const read of [
      () => storageHistory(h.serve, target, {}),
      () => tableHistory(h.serve, target, { schema: 'public', table: 'orders' }),
    ]) {
      await h.db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query('LOCK TABLE observation.storage_samples IN ACCESS EXCLUSIVE MODE')
        const reading = read()
        try {
          await expect.poll(waitsFor, { timeout: 4000 }).toBe(1)
        } finally {
          await c.query('ROLLBACK')
          await reading
        }
      })
    }
  })

  it('reads one snapshot, and goes on sampling while a reader holds back a drop', async () => {
    const old = TODAY - 95 * DAY
    await wroteActivity(old, { connections: 1 })
    await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SELECT count(*) FROM observation.activity_samples')
      try {
        expect(await ensureHistoryPartitions(h.worker)).toBe(0)
        await expect(maintainHistoryPartitions(h.worker)).rejects.toMatchObject({
          code: 'control_store_timeout',
        })
      } finally {
        await c.query('ROLLBACK')
      }
    })
    expect(await maintainHistoryPartitions(h.worker)).toEqual({ created: 0, dropped: 1 })
    const isolation = await historyRead(h.serve, 'test.history.isolation', async (tx) =>
      (await tx.query('test.isolation', 'SHOW transaction_isolation')).rows[0]?.text(
        'transaction_isolation',
      ),
    )
    expect(isolation).toBe('repeatable read')
  })

  it('keeps partitions ahead and drops only the expired ones', async () => {
    const old = TODAY - 91 * DAY
    await wroteActivity(old, { connections: 1 })
    await wroteActivity(TODAY - 89 * DAY, { connections: 1 })
    await wroteDay(TODAY - 470 * DAY, [{ size: 1, scans: 0, since: iso(old) }])
    const names = async () =>
      (
        await h.db.asSuperuser((c) =>
          c.query(
            "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'observation' AND c.relkind = 'r'",
          ),
        )
      ).rows.map((r) => String(r['relname']))
    const activity = (ms: number) => `activity_samples_d${dayOf(ms).replaceAll('-', '')}`
    const month = (ms: number) => dayOf(ms).slice(0, 7).replace('-', '')
    expect(await names()).toEqual(expect.arrayContaining([activity(old)]))
    const kept = await maintainHistoryPartitions(h.worker)
    expect(kept).toEqual({ created: 0, dropped: 3 })
    const after = await names()
    expect(after).not.toContain(activity(old))
    expect(after).not.toContain(`relation_daily_m${month(TODAY - 470 * DAY)}`)
    expect(after).not.toContain(`storage_samples_m${month(TODAY - 470 * DAY)}`)
    expect(after).toEqual(
      expect.arrayContaining([activity(TODAY - 89 * DAY), activity(TODAY + 2 * DAY)]),
    )
    expect(await maintainHistoryPartitions(h.worker)).toEqual({ created: 0, dropped: 0 })
  })
})
