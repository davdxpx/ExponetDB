import { newId } from '@exponetdb/kernel'
import type { TargetRecord } from '@exponetdb/registry'
import { runAsSuperuser, serverFor, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Harness } from '../../registry/test/harness.ts'
import { observationCost, sampleStatements } from '../src/index.ts'
import { statementTarget, writeSample } from './statement-target.ts'

/**
 * What observing costs (performance.md §9) on PostgreSQL 16, 17 and 18: PostgreSQL's own counters
 * of the observer role are compared with what a superuser reads there, and the times of the
 * samplers come from written rows.
 */
const DAY = 86_400_000

describe.each([16, 17, 18] as const)('the cost of observing PostgreSQL %i', (major) => {
  const server = serverFor(major)
  let h: Harness
  let target: TargetRecord
  let db: string

  const deps = () => ({
    store: h.worker,
    connector: h.workerConnector,
    installationId: h.db.installationId,
  })
  const read = () => observationCost(deps(), target)
  const counted = () =>
    withSuperuser(server, db, async (c) => {
      const { rows } = await c.query<{ calls: string; ms: number; all: number }>(
        `SELECT coalesce(sum(s.calls) FILTER (WHERE r.rolname = 'exponetdb_observer'), 0)::text AS calls,
                coalesce(sum(s.total_exec_time) FILTER (WHERE r.rolname = 'exponetdb_observer'), 0)::float8 AS ms,
                sum(s.total_exec_time)::float8 AS all
           FROM pg_stat_statements s JOIN pg_roles r ON r.oid = s.userid
          WHERE s.toplevel AND s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      )
      const row = rows[0]
      if (row === undefined) throw new Error('no counters')
      return { calls: Number(row.calls), ms: row.ms, all: row.all }
    })

  beforeAll(async () => {
    const made = await statementTarget(`exdb_it_observation_cost_${major}`, server, 'obscost', [])
    h = made.h
    target = made.target
    db = made.databaseName
  }, 300_000)

  afterAll(async () => {
    await h?.close()
  })

  it('says what is missing instead of a zero', async () => {
    const answer = await read()
    expect(answer).toMatchObject({
      targetId: target.targetId,
      verdict: 'not_measured',
      reasons: [],
      database: { state: 'extension_missing' },
      recent: null,
    })
  }, 60_000)

  it('says that an old version of the extension cannot tell', async () => {
    await runAsSuperuser(server, db, ["CREATE EXTENSION pg_stat_statements VERSION '1.8'"])
    try {
      expect(await read()).toMatchObject({
        verdict: 'not_measured',
        database: { state: 'extension_outdated' },
      })
    } finally {
      await runAsSuperuser(server, db, ['DROP EXTENSION pg_stat_statements'])
    }
  }, 60_000)

  it("shows PostgreSQL's own count of the observer, apart from the work of others", async () => {
    await runAsSuperuser(server, db, ['CREATE EXTENSION pg_stat_statements'])
    await sampleStatements(deps(), target)
    const before = await counted()
    // Another role works for a while: that is not the cost of observing.
    await withSuperuser(server, db, (c) => c.query('SELECT pg_sleep(0.3)'))
    const { database, samplers } = await read()
    const after = await counted()
    if (database.state !== 'measured') throw new Error('not measured')
    expect(before.calls).toBeGreaterThan(0)
    expect(database.calls).toBeGreaterThanOrEqual(before.calls)
    expect(database.calls).toBeLessThanOrEqual(after.calls)
    expect(database.executionMs).toBeGreaterThanOrEqual(Math.round(before.ms))
    expect(database.executionMs).toBeLessThanOrEqual(Math.round(after.ms))
    expect(database.allExecutionMs - database.executionMs).toBeGreaterThanOrEqual(299)
    expect(database.blocksHit).toBeGreaterThan(0)
    expect(database.elapsedMs).toBeGreaterThan(0)
    expect(samplers.find((s) => s.name === 'statements')).toMatchObject({
      runs: 1,
      connections: 1,
      slow: false,
    })
    // The registration took a snapshot of the schema: that is a read as well.
    expect(samplers.find((s) => s.name === 'schema')?.runs).toBeGreaterThanOrEqual(1)
  }, 60_000)

  it('says light only when samples cover an hour without a gap', async () => {
    const quiet = {
      key: `sha256:${'c'.repeat(64)}`,
      queryId: '3',
      role: 'exponetdb_observer',
      calls: 9,
      ms: 5,
    }
    const now = Date.now()
    // Two samples almost a day apart: nobody looked in between.
    await writeSample(h, target, now - 23 * 3_600_000, [quiet])
    const gap = await read()
    expect(gap).toMatchObject({ verdict: 'not_measured', recent: null })
    // Twelve intervals of five minutes and a little more, a day ago.
    for (let i = 1; i <= 13; i += 1) {
      await writeSample(h, target, now - 23 * 3_600_000 + i * 300_000, [quiet])
    }
    const covered = await read()
    expect(covered.recent).toEqual({ executionMs: 65, coveredMs: 3_900_000 })
    // The counters of a test server that just started prove nothing yet.
    const { database } = covered
    const old = database.state === 'measured' && database.elapsedMs >= 3_600_000
    expect(covered).toMatchObject({ verdict: old ? 'light' : 'not_measured', reasons: [] })
    // A restart in between: its interval has no deltas and covers nothing.
    await h.db.asSuperuser((c) =>
      c.query(
        `INSERT INTO observation.statement_samples (sample_id, target_id, generation, outcome, discontinuity, statements, duration_ms, sampled_at)
         VALUES ($1, $2, $3, 'ok', 'server_restart', 0, 1, $4)`,
        [
          newId('smp', now),
          target.targetId,
          target.generation,
          new Date(now - 23 * 3_600_000 + 14 * 300_000).toISOString(),
        ],
      ),
    )
    expect((await read()).recent?.coveredMs).toBe(3_900_000)
  }, 60_000)

  it('adds up the runs of a day, and sees a burden that began today', async () => {
    const now = Date.now()
    const at = (ms: number) => new Date(now - ms).toISOString()
    const probe = (probeName: string, id: string, outcome: string, durationMs: number | null) => ({
      probe: probeName,
      endpoint: { id },
      outcome,
      durationMs,
    })
    await h.db.asSuperuser(async (c) => {
      for (const d of [0, 1]) {
        const day = Math.floor(now / DAY) * DAY - d * DAY
        const name = new Date(day).toISOString().slice(0, 10).replaceAll('-', '')
        const bounds = `FOR VALUES FROM ('${new Date(day).toISOString()}') TO ('${new Date(day + DAY).toISOString()}')`
        for (const table of ['health_samples', 'activity_samples']) {
          await c.query(
            `CREATE TABLE IF NOT EXISTS observation.${table}_d${name} PARTITION OF observation.${table} ${bounds}`,
          )
        }
      }
      const health = [
        [
          probe('simple', 'a', 'ok', 2),
          probe('extended', 'a', 'ok', 3),
          probe('identity', 'a', 'ok', null),
        ],
        [
          probe('simple', 'a', 'timeout', null),
          probe('extended', 'a', 'timeout', null),
          probe('simple', 'b', 'ok', 1),
        ],
      ]
      for (const [i, probes] of health.entries()) {
        await c.query(
          `INSERT INTO observation.health_samples (sample_id, target_id, observed_at, state, probes, conditions)
           VALUES ($1, $2, $3, 'healthy', $4, '[]')`,
          [newId('smp', now), target.targetId, at((i + 1) * 60_000), JSON.stringify(probes)],
        )
      }
      // Older than a day, another generation, attempts that reached nothing, and two slow runs.
      const runs = [
        { ago: 25 * 3_600_000, generation: target.generation, ms: 9000 },
        { ago: 60_000, generation: target.generation + 1, ms: 9000 },
        { ago: 90_000, generation: target.generation, ms: 5000, code: 'TARGET_UNAVAILABLE' },
        ...Array.from({ length: 21 }, (_, i) => ({
          ago: (i + 1) * 300_000,
          generation: target.generation,
          ms: i < 2 ? 4000 : 10,
        })),
      ]
      for (const run of runs) {
        if (Math.floor((now - run.ago) / DAY) < Math.floor(now / DAY) - 1) continue
        await c.query(
          `INSERT INTO observation.activity_samples (sample_id, target_id, generation, sampled_at, outcome, error_code, duration_ms)
           VALUES ($1, $2, $3, $4, 'failed', $6, $5)`,
          [
            newId('smp', now),
            target.targetId,
            run.generation,
            at(run.ago),
            run.ms,
            'code' in run ? run.code : 'QUERY_TIMEOUT',
          ],
        )
      }
    })
    // Two snapshots that ran into their timeout left no row but the failed drift check.
    await h.db.asSuperuser(async (c) => {
      for (const ago of [600_000, 1_200_000]) {
        await c.query(
          `INSERT INTO observation.drift_checks (check_id, target_id, generation, requested_by, status, error_code, started_at, finished_at)
           VALUES ($1, $2, $3, 'schedule', 'failed', 'QUERY_TIMEOUT', $4, $5)`,
          [newId('smp', now), target.targetId, target.generation, at(ago + 60_000), at(ago)],
        )
      }
    })
    const observer = {
      key: `sha256:${'a'.repeat(64)}`,
      queryId: '1',
      role: 'exponetdb_observer',
      calls: 5,
    }
    const other = { ...observer, key: `sha256:${'b'.repeat(64)}`, queryId: '2', role: 'app' }
    await writeSample(h, target, now - 600_000, [
      { ...observer, ms: 50_000 },
      { ...other, ms: 800_000 },
    ])

    const answer = await read()
    const of = (name: string) => answer.samplers.find((s) => s.name === name)
    expect(of('health')).toEqual({
      name: 'health',
      runs: 2,
      connections: 5,
      typicalMs: 5003,
      longestMs: 10_001,
      totalMs: 10_006,
      slow: false,
    })
    expect(of('activity')).toEqual({
      name: 'activity',
      runs: 22,
      connections: 22,
      typicalMs: 10,
      longestMs: 5000,
      totalMs: 13_190,
      slow: true,
    })
    expect(answer.connectionMs).toBe(12 * answer.samplers.reduce((n, s) => n + s.connections, 0))
    expect(of('schema')).toMatchObject({ longestMs: 60_000, slow: true })
    expect(answer.recent?.executionMs).toBeGreaterThanOrEqual(50_065)
    expect(answer.recent?.executionMs).toBeLessThan(60_000)
    expect(answer).toMatchObject({
      verdict: 'noticeable',
      reasons: ['database_time', 'slow_sampler'],
    })
  }, 60_000)
})
