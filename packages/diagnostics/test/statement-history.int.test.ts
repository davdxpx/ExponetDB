import { sha256Hex } from '@exponetdb/kernel/hash'
import type { TargetRecord } from '@exponetdb/registry'
import {
  runAsSuperuser,
  serverFor,
  withStatementStatistics,
  withSuperuser,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Harness } from '../../registry/test/harness.ts'
import {
  pruneStatementDaily,
  queryStats,
  statementHistory as readHistory,
  rollupStatements,
  type StatementHistoryRequest,
  sampleStatements,
} from '../src/index.ts'
import { statementTarget, type WrittenDelta, writeSample } from './statement-target.ts'

/**
 * The history of one statement on a real Control Store (performance.md §2):
 * a real sample of PostgreSQL 17, and written samples, deltas and daily
 * aggregates for the times a test cannot wait for.
 */
let h: Harness
const statementHistory = (
  q: Harness['serve'],
  t: TargetRecord,
  request: Omit<StatementHistoryRequest, 'mayReadMigrations'>,
) => readHistory(q, t, { mayReadMigrations: true, ...request })
let target: TargetRecord
const DAY = 86_400_000
const server = serverFor(17)
const NOW = Date.now()
const TODAY = Math.floor(NOW / DAY) * DAY
const iso = (ms: number) => new Date(ms).toISOString()
const key = (name: string) => `sha256:${sha256Hex(name)}`

beforeAll(async () => {
  const made = await statementTarget('exdb_it_stmt_history', server, 'history', [
    'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
    'CREATE TABLE public.history_items (id bigint PRIMARY KEY)',
  ])
  h = made.h
  target = made.target
}, 300_000)

afterAll(async () => {
  await h?.close()
})

const wrote = (atMs: number, deltas: readonly WrittenDelta[], generation?: number) =>
  writeSample(h, target, atMs, deltas, generation)

const wroteDay = (dayMs: number, k: string, queryId: string, calls: number, ms: number) =>
  h.db.asSuperuser((c) =>
    c.query(
      `INSERT INTO observation.statement_daily
         (target_id, day, statement_key, queryid, normalized_text, text_redacted, calls, total_time_ms, rows, samples)
       VALUES ($1, $2, $3, $4, 'select $1', false, $5, $6, 0, 1)`,
      [target.targetId, iso(dayMs).slice(0, 10), k, queryId, calls, ms],
    ),
  )

const at = <P extends { from: string }>(points: readonly P[], ms: number): P | undefined =>
  points.find((p) => p.from === iso(ms))

describe('the history of a statement', () => {
  it('shows what the sampler measured on PostgreSQL 17', async () => {
    const deps = {
      store: h.worker,
      connector: h.workerConnector,
      installationId: h.db.installationId,
    }
    const db = target.placement?.databaseName ?? ''
    const work = (times: number) =>
      withSuperuser(server, db, async (c) => {
        for (let i = 0; i < times; i++) {
          await c.query('SELECT count(*) FROM public.history_items WHERE id = $1', [i])
        }
      })
    await withStatementStatistics(server, 'reset', () =>
      runAsSuperuser(server, db, ['SELECT pg_stat_statements_reset()']),
    )
    await withStatementStatistics(server, 'sampling', async () => {
      await work(1)
      await sampleStatements(deps, target)
      await work(9)
      await sampleStatements(deps, target)
    })
    const listed = (await queryStats(h.serve, target, { limit: 500 })).statements.find((s) =>
      s.normalizedText.includes('history_items'),
    )
    expect(listed?.calls).toBe(9)
    const history = await statementHistory(h.serve, target, {
      queryId: String(listed?.queryId),
      role: String(listed?.role),
      range: '24h',
    })
    expect(history).toMatchObject({
      digest: listed?.digest,
      normalizedText: listed?.normalizedText,
      roles: [listed?.role],
      total: { calls: 9 },
      sampling: { state: 'active', lastErrorCode: null },
      source: 'sampled',
    })
    expect(history.points.filter((p) => p.state === 'measured')).toHaveLength(1)
    expect(history.points[0]).toMatchObject({ state: 'no_sample', calls: null })
  }, 120_000)

  it('adds the roles of one query id and filters by role', async () => {
    await wrote(NOW - 3 * 3_600_000, [
      { key: key('a/reader'), queryId: '-77', role: 'reader', calls: 2, ms: 10 },
      { key: key('a/writer'), queryId: '-77', role: 'writer', calls: 3, ms: 90 },
      { key: key('other'), queryId: '78', role: 'reader', calls: 1000, ms: 1 },
    ])
    const all = await statementHistory(h.serve, target, { queryId: '-77', range: '24h' })
    expect(all.total).toEqual({ calls: 5, totalTimeMs: 100, meanTimeMs: 20 })
    expect(all.roles).toEqual(['reader', 'writer'])
    const one = await statementHistory(h.serve, target, {
      queryId: '-77',
      role: 'writer',
      range: '24h',
    })
    expect(one.total).toEqual({ calls: 3, totalTimeMs: 90, meanTimeMs: 30 })
    await expect(
      statementHistory(h.serve, target, { queryId: '-77', role: 'nobody' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(statementHistory(h.serve, target, { queryId: '12345' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('joins daily aggregates with the deltas of the last days, each day counted once', async () => {
    const k = key('daily')
    await wroteDay(TODAY - 20 * DAY, k, '90', 100, 500)
    // Yesterday is aggregated already, and its deltas are still there.
    await wroteDay(TODAY - DAY, k, '90', 7, 70)
    await wrote(TODAY - DAY + 3_600_000, [{ key: k, queryId: '90', role: 'app', calls: 7, ms: 70 }])
    const month = await statementHistory(h.serve, target, { queryId: '90', range: '30d' })
    expect(month.total.calls).toBe(107)
    expect(at(month.points, TODAY - 20 * DAY)).toMatchObject({
      state: 'measured',
      calls: 100,
      meanTimeMs: 5,
      sharedBlocksRead: null,
    })
    expect(at(month.points, TODAY - DAY)).toMatchObject({ calls: 7, sharedBlocksRead: 3 })
    expect(at(month.points, TODAY - 10 * DAY)).toMatchObject({ state: 'no_sample', calls: null })
    // Never observed ledger: not "no migrations".
    expect(month).toMatchObject({ migrations: null, migrationsState: 'ledger_unknown' })
  })

  it('leaves out the days another generation of the target may have written', async () => {
    const k = key('generation')
    await wroteDay(TODAY - 40 * DAY, k, '91', 1000, 1000)
    await wroteDay(TODAY - 30 * DAY, k, '91', 5, 5)
    await wrote(TODAY - 35 * DAY, [], target.generation + 1)
    const year = await statementHistory(h.serve, target, { queryId: '91', range: '1y' })
    expect(year.total.calls).toBe(5)
    expect(at(year.points, TODAY - 40 * DAY)).toMatchObject({ state: 'no_sample', calls: null })
    // A statement only the other generation ran is not a statement of this one.
    await wroteDay(TODAY - 40 * DAY, key('gone'), '92', 1, 1)
    await expect(
      statementHistory(h.serve, target, { queryId: '92', range: '1y' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('takes each day at the border between aggregates and deltas once', async () => {
    const k = key('border')
    for (const [days, calls] of [
      [4, 1000],
      [3, 100],
      [2, 10],
    ] as const) {
      await wroteDay(TODAY - days * DAY, k, '93', calls, calls)
      await wrote(TODAY - days * DAY + 60_000, [
        { key: k, queryId: '93', role: 'app', calls, ms: calls },
      ])
    }
    const month = await statementHistory(h.serve, target, { queryId: '93', range: '30d' })
    expect(month.total.calls).toBe(1110)
    expect([4, 3, 2].map((d) => at(month.points, TODAY - d * DAY)?.calls)).toEqual([1000, 100, 10])
  })

  it('keeps the totals empty without a value, and forgets only the role with the deltas', async () => {
    await wroteDay(TODAY - 25 * DAY, key('old'), '94', 6, 60)
    const month = await statementHistory(h.serve, target, { queryId: '94', range: '30d' })
    expect(month).toMatchObject({ roles: [], total: { calls: 6 } })
    const week = await statementHistory(h.serve, target, { queryId: '94', range: '7d' })
    expect(week.total).toEqual({ calls: null, totalTimeMs: null, meanTimeMs: null })
    await expect(
      statementHistory(h.serve, target, { queryId: '94', role: 'app', range: '30d' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('adds up many roles, and says when more ran than are counted', async () => {
    const of = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        key: key(`many/${from + i}`),
        queryId: '95',
        role: `r${from + i}`,
        calls: 1,
        ms: 1,
      }))
    await wrote(NOW - 5 * 3_600_000, of(0, 70))
    const some = await statementHistory(h.serve, target, { queryId: '95', range: '24h' })
    expect(some).toMatchObject({ total: { calls: 70 }, rolesTruncated: true })
    expect(some.roles).toHaveLength(64)
    for (const role of ['r0', 'r69']) {
      const one = await statementHistory(h.serve, target, { queryId: '95', role, range: '24h' })
      expect(one).toMatchObject({ total: { calls: 1 }, roles: [role], rolesTruncated: false })
    }
    await wrote(NOW - 4 * 3_600_000, of(100, 200))
    const newest = await statementHistory(h.serve, target, { queryId: '95', range: '24h' })
    expect(newest).toMatchObject({ total: { calls: 200 }, rolesTruncated: true })
    expect(newest.roles).not.toContain('r0')
    const one = await statementHistory(h.serve, target, {
      queryId: '95',
      role: 'r299',
      range: '24h',
    })
    expect(one).toMatchObject({ roles: ['r299'], rolesTruncated: false })
  })

  it('lists the migrations and resets of the window, the newest first, and no other', async () => {
    const k = key('events')
    await wrote(NOW - 2 * 3_600_000, [{ key: k, queryId: '96', role: 'app', calls: 1, ms: 1 }])
    const event = async (kind: string, sampledMs: number, atMs: number) => {
      await wrote(sampledMs, [])
      await h.db.asSuperuser((c) =>
        c.query(
          `INSERT INTO observation.stats_reset_events (sample_id, target_id, kind, at)
           SELECT sample_id, target_id, $2, $3 FROM observation.statement_samples
            WHERE target_id = $1 AND sampled_at = $4`,
          [target.targetId, kind, iso(atMs), iso(sampledMs)],
        ),
      )
    }
    const HOUR = 3_600_000
    await event('server_restart', NOW - 6 * HOUR, NOW - 6 * HOUR - 1000)
    await event('stats_reset', NOW - 7 * HOUR, NOW - 7 * HOUR - 1000)
    await event('entries_deallocated', NOW - 8 * HOUR, NOW - 8 * HOUR - 1000)
    // Seen in the window by the first sample after it, but it happened before.
    await event('server_restart', NOW - 9 * HOUR, NOW - 60 * HOUR)
    await h.db.asSuperuser(async (c) => {
      for (const [seq, hours] of [
        [1, 48],
        [2, 5],
        [3, 3],
      ] as const) {
        await c.query(
          `INSERT INTO migrations.ledger_mirror
             (target_id, generation, migration_id, origin, name, checksum, applied_seq, applied_at, operation_id)
           VALUES ($1, $2, $3, 'exponetdb', $3, 'x', $4, $5, 'op_x')`,
          [target.targetId, target.generation, `m${seq}`, seq, iso(NOW - hours * HOUR)],
        )
      }
      await c.query(
        `INSERT INTO migrations.ledger_state (target_id, generation, ledger_state_hash, observed_at)
         VALUES ($1, $2, 'sha256:ls1:' || repeat('a', 64), now())`,
        [target.targetId, target.generation],
      )
    })
    const day = await statementHistory(h.serve, target, { queryId: '96', range: '24h' })
    expect(day.migrations?.map((m) => m.name)).toEqual(['m3', 'm2'])
    expect(day.resets).toEqual([
      { kind: 'server_restart', at: iso(NOW - 6 * HOUR - 1000) },
      { kind: 'stats_reset', at: iso(NOW - 7 * HOUR - 1000) },
    ])
    expect([day.migrationsTruncated, day.resetsTruncated]).toEqual([false, false])
    // Statistics may be read without migrations: no names then, and the answer says why.
    const without = await readHistory(h.serve, target, {
      queryId: '96',
      range: '24h',
      mayReadMigrations: false,
    })
    expect(without).toMatchObject({ migrations: null, migrationsState: 'not_permitted' })
  })

  it('finds a statement that ran only on the day the target was replaced', async () => {
    const k = key('change-day')
    await wrote(TODAY - 5 * DAY + 8 * 3_600_000, [], target.generation + 1)
    await wrote(TODAY - 5 * DAY + 9 * 3_600_000, [
      { key: k, queryId: '98', role: 'app', calls: 40, ms: 40 },
    ])
    await wroteDay(TODAY - 5 * DAY, k, '98', 500, 500)
    const week = await statementHistory(h.serve, target, { queryId: '98', range: '7d' })
    expect(week.total.calls).toBe(40)
  })

  it('counts no delta of another generation of the target', async () => {
    const k = key('replaced')
    await wrote(NOW - 60_000, [{ key: k, queryId: '97', role: 'app', calls: 3, ms: 3 }])
    await wrote(
      NOW - 30_000,
      [{ key: k, queryId: '97', role: 'app', calls: 50, ms: 50 }],
      target.generation + 1,
    )
    const day = await statementHistory(h.serve, target, { queryId: '97', range: '24h' })
    expect(day.total.calls).toBe(3)
  })
})

describe('the retention of the daily aggregates', () => {
  /** One row per number, on the day `ageDays` ago. */
  const wroteMany = (ageDays: number, rows: number) =>
    h.db.asSuperuser((c) =>
      c.query(
        `INSERT INTO observation.statement_daily
           (target_id, day, statement_key, queryid, normalized_text, text_redacted, calls, total_time_ms, rows, samples)
         SELECT $1, $2, 'sha256:' || encode(sha256(convert_to('kept ' || i, 'UTF8')), 'hex'), '1', 'select $1', false, 1, 1, 0, 1
           FROM generate_series(1, $3::int) i`,
        [target.targetId, iso(TODAY - ageDays * DAY).slice(0, 10), rows],
      ),
    )
  const rowsOn = async (ageDays: number): Promise<number> =>
    Number(
      (
        await h.db.asSuperuser((c) =>
          c.query(
            'SELECT count(*)::int AS n FROM observation.statement_daily WHERE target_id = $1 AND day = $2',
            [target.targetId, iso(TODAY - ageDays * DAY).slice(0, 10)],
          ),
        )
      ).rows[0]?.['n'],
    )

  it('removes the expired days in steps and keeps the day of the limit', async () => {
    await wroteMany(500, 3000)
    await wroteMany(401, 1500)
    await wroteMany(400, 3)
    let steps = 0
    const counted = {
      query: (...args: Parameters<Harness['worker']['query']>) => {
        steps++
        return h.worker.query(...args)
      },
    } as Harness['worker']
    expect(await pruneStatementDaily(counted)).toEqual({ removed: 4500 })
    expect(steps).toBe(3)
    expect([await rowsOn(500), await rowsOn(401), await rowsOn(400)]).toEqual([0, 0, 3])
    expect(await pruneStatementDaily(h.worker)).toEqual({ removed: 0 })
  })

  it('never removes a day of the last 90, whoever deletes', async () => {
    await wroteMany(91, 2)
    await wroteMany(90, 2)
    // A shorter retention than the lower bound is raised to it.
    await pruneStatementDaily(h.worker, 1)
    expect([await rowsOn(91), await rowsOn(90)]).toEqual([0, 2])
    await wroteMany(91, 2)
    const deleteDay = (ageDays: number) =>
      h.db.asSuperuser(async (c) => {
        // The day is judged in UTC, whatever the session's time zone says.
        await c.query("SET TimeZone = 'Pacific/Kiritimati'")
        await c.query('DELETE FROM observation.statement_daily WHERE day = $1', [
          iso(TODAY - ageDays * DAY).slice(0, 10),
        ])
      })
    await expect(deleteDay(90)).rejects.toMatchObject({ code: 'EXA01' })
    await deleteDay(91)
    expect([await rowsOn(91), await rowsOn(90)]).toEqual([0, 2])
    await expect(
      h.db.asSuperuser((c) => c.query('TRUNCATE observation.statement_daily')),
    ).rejects.toMatchObject({ code: 'EXA01' })
    // The worker may rewrite the numbers of a day, but not move them to a day that is removed.
    await expect(
      h.worker.query(
        'test.move',
        'UPDATE observation.statement_daily SET day = day - 1500 WHERE target_id = $1',
        [target.targetId],
      ),
    ).rejects.toMatchObject({ code: 'control_store_append_only' })
    expect(await rowsOn(90)).toBe(2)
    for (const args of ['89, 1', '1831, 1', '400, 0', '400, 10001', 'NULL, 1', '400, NULL']) {
      await expect(
        h.db.asSuperuser((c) => c.query(`SELECT observation.prune_statement_daily(${args})`)),
      ).rejects.toMatchObject({ code: '22023' })
    }
  })

  it('lets neither the worker nor serve delete a row', async () => {
    for (const login of [h.worker, h.serve]) {
      await expect(
        login.query(
          'test.delete',
          "DELETE FROM observation.statement_daily WHERE day < '2000-01-01'",
        ),
      ).rejects.toMatchObject({ code: 'control_store_permission_denied' })
    }
    await expect(
      h.serve.query('test.prune', 'SELECT observation.prune_statement_daily(400, 1)'),
    ).rejects.toMatchObject({ code: 'control_store_permission_denied' })
  })

  it('holds up neither a sample nor the rollup, and passes over rows another run holds', async () => {
    const yesterday = TODAY - DAY / 2
    const k = key('while pruning')
    await wroteMany(450, 10)
    await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      const step = await c.query('SELECT observation.prune_statement_daily(400, 4) AS n')
      expect(step.rows[0]?.['n']).toBe(4)
      // The step is not committed: a waiting writer would run into its lock timeout.
      await wrote(yesterday, [
        { key: k, queryId: '77', role: 'app', text: 'select $1', calls: 5, ms: 5 },
      ])
      await rollupStatements(h.worker, 3)
      expect(await pruneStatementDaily(h.worker)).toEqual({ removed: 6 })
      await c.query('COMMIT')
    })
    expect(await rowsOn(450)).toBe(0)
    expect(await rowsOn(1)).toBeGreaterThan(0)
  })
})
