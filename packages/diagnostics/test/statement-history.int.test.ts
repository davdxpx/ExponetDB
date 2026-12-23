import { newId } from '@exponetdb/kernel'
import { sha256Hex } from '@exponetdb/kernel/hash'
import {
  findTarget,
  planEnvironmentCreate,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  runAsSuperuser,
  serverFor,
  withStatementStatistics,
  withSuperuser,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  actor,
  type Harness,
  harness,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  targetDatabase,
  verifyCredentials,
} from '../../registry/test/harness.ts'
import {
  queryStats,
  RegistrationSnapshotStore,
  statementHistory as readHistory,
  type StatementHistoryRequest,
  sampleStatements,
} from '../src/index.ts'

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
  h = await harness('exdb_it_stmt_history', {
    snapshots: (input) =>
      new RegistrationSnapshotStore({
        store: input.worker,
        connector: input.workerConnector,
        installationId: input.installationId,
      }),
  })
  const a = actor()
  const slug = `hist${NOW.toString(36)}`
  const product = await run(h, a, (tx) =>
    planProductCreate(tx, h.context, a, { slug, displayName: 'History' }),
  )
  const productId = String((await planContent(h, product.plan.planId))['productId'])
  const project = await run(h, a, (tx) =>
    planProjectCreate(tx, h.context, a, { product: slug, slug: 'app', displayName: 'App' }),
  )
  const projectId = String((await planContent(h, project.plan.planId))['projectId'])
  const env = await run(h, a, (tx) =>
    planEnvironmentCreate(tx, h.context, a, productId, {
      slug: 'staging',
      displayName: 'Staging',
      tier: 'nonprod',
    }),
  )
  const environmentId = String((await planContent(h, env.plan.planId))['environmentId'])
  const clusterId = await readyCluster(h, a, server, 'ip', 'history pg17')
  await verifyCredentials(h)
  const name = await targetDatabase(server, 'history', [
    'CREATE EXTENSION IF NOT EXISTS pg_stat_statements',
    'CREATE TABLE public.history_items (id bigint PRIMARY KEY)',
  ])
  const databaseId = await registerDatabase(h, a, clusterId, name)
  const r = await run(h, a, (tx) =>
    planTargetRegister(tx, h.context, a, {
      projectId: projectId as never,
      environmentId: environmentId as never,
      databaseId: databaseId as never,
    }),
  )
  const found = await findTarget(
    h.worker,
    String((await planContent(h, r.plan.planId))['targetId']),
  )
  if (found === undefined) throw new Error('target not registered')
  target = found
}, 300_000)

afterAll(async () => {
  await h?.close()
})

/** Writes one successful sample at a time, with the deltas of the given statements. */
async function wrote(
  atMs: number,
  deltas: readonly { key: string; queryId: string; role: string; calls: number; ms: number }[],
  generation = target.generation,
): Promise<void> {
  const sampleId = newId('smp', atMs)
  await h.db.asSuperuser(async (c) => {
    const day = iso(atMs).slice(0, 10)
    const next = iso(Math.floor(atMs / DAY) * DAY + DAY).slice(0, 10)
    await c.query(
      `CREATE TABLE IF NOT EXISTS observation.statement_deltas_d${day.replaceAll('-', '')}
         PARTITION OF observation.statement_deltas
         FOR VALUES FROM ('${day}T00:00:00Z') TO ('${next}T00:00:00Z')`,
    )
    await c.query(
      `INSERT INTO observation.statement_samples
         (sample_id, target_id, generation, outcome, discontinuity, statements, duration_ms, sampled_at)
       VALUES ($1, $2, $3, 'ok', 'none', $4, 1, $5)`,
      [sampleId, target.targetId, generation, deltas.length, iso(atMs)],
    )
    for (const d of deltas) {
      await c.query(
        `INSERT INTO observation.statement_deltas
           (sample_id, target_id, statement_key, sampled_at, from_at, queryid, database_name, role_name,
            normalized_text, text_redacted, calls, total_time_ms, rows, blks_hit, blks_read)
         VALUES ($1, $2, $3, $4, $5, $6, 'app', $7, 'select $1', false, $8, $9, 1, 2, 3)`,
        [
          sampleId,
          target.targetId,
          d.key,
          iso(atMs),
          iso(atMs - 300_000),
          d.queryId,
          d.role,
          d.calls,
          d.ms,
        ],
      )
    }
  })
}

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
