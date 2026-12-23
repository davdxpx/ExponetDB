import { randomBytes } from 'node:crypto'
import { newId } from '@exponetdb/kernel'
import type { TargetRecord } from '@exponetdb/registry'
import { loginClient, runAsSuperuser, serverFor, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Harness } from '../../registry/test/harness.ts'
import { roleLimits } from '../src/index.ts'
import { statementTarget } from './statement-target.ts'

/**
 * The limits per role (performance.md §8) on PostgreSQL 16, 17 and 18: real roles, real sessions
 * and written samples. Each proposal is run as the administrator would run it, taken back, and
 * PostgreSQL is asked what it stored; the refusal of one connection too many is seen as well.
 */
const DAY = 86_400_000

describe.each([16, 17, 18] as const)('limits per role on PostgreSQL %i', (major) => {
  const server = serverFor(major)
  const id = randomBytes(4).toString('hex')
  const app = `rl_app_${id}`
  const odd = `rl "Odd" ${id}`
  const oddQuoted = `"${odd.replaceAll('"', '""')}"`
  const password = randomBytes(16).toString('hex')
  let h: Harness
  let target: TargetRecord
  let db: string

  const deps = () => ({
    store: h.worker,
    connector: h.workerConnector,
    installationId: h.db.installationId,
  })
  const read = async () => {
    const answer = await roleLimits(deps(), target)
    const of = (name: string) => {
      const role = answer.roles.find((r) => r.name === name)
      if (role === undefined) throw new Error('the role is missing')
      return role
    }
    return { answer, app: of(app), odd: of(odd) }
  }
  const stored = (role: string) =>
    withSuperuser(server, 'postgres', async (c) => {
      const { rows } = await c.query(
        `SELECT r.rolconnlimit AS "limit", (SELECT s.setconfig FROM pg_db_role_setting s
                 WHERE s.setrole = r.oid AND s.setdatabase = 0) AS settings
           FROM pg_roles r WHERE r.rolname = $1`,
        [role],
      )
      return rows[0]
    })

  beforeAll(async () => {
    const made = await statementTarget(`exdb_it_role_limits_${major}`, server, 'rolelimits', [])
    h = made.h
    target = made.target
    db = made.databaseName
    await runAsSuperuser(server, 'postgres', [
      `CREATE ROLE ${app} LOGIN PASSWORD '${password}'`,
      `CREATE ROLE ${oddQuoted} LOGIN CONNECTION LIMIT 3`,
      `ALTER ROLE ${app} SET statement_timeout = '30s'`,
      `ALTER ROLE ${app} IN DATABASE "${db}" SET statement_timeout = '20s'`,
      `ALTER ROLE ${app} IN DATABASE postgres SET lock_timeout = '9s'`,
      `ALTER ROLE ${app} SET app.token = 'do-not-show'`,
      `ALTER DATABASE "${db}" SET lock_timeout = '7s'`,
    ])
  }, 300_000)

  afterAll(async () => {
    await runAsSuperuser(server, 'postgres', [
      `DROP ROLE IF EXISTS ${app}`,
      `DROP ROLE IF EXISTS ${oddQuoted}`,
    ])
    await h?.close()
  })

  it('shows limits, sessions and the time limit in force, and proposes nothing without history', async () => {
    const session = await loginClient(server, app, password, db)
    try {
      const seen = await read()
      expect(seen.answer).toMatchObject({
        targetId: target.targetId,
        managementMode: 'external',
        history: { from: null, samples: 0, sampling: { state: 'not_sampled_yet' } },
        source: 'live',
      })
      expect(seen.answer.server.usableConnections).toBeLessThan(seen.answer.server.maxConnections)
      expect(seen.answer.server.connectionsNow).toBeGreaterThanOrEqual(1)
      expect(seen.app).toEqual({
        name: app,
        connectionLimit: -1,
        connectionsNow: 1,
        connectionsHereNow: 1,
        peak: null,
        timeouts: [
          { name: 'statement_timeout', value: '20s', setFor: 'role_in_database' },
          { name: 'lock_timeout', value: '7s', setFor: 'database' },
        ],
        verdict: 'not_enough_samples',
        connectionLimitProposal: null,
        idleTransactions: 0,
        idleTransactionProposal: null,
      })
      // What the answer says is what the session has.
      const { rows } = await session.query(
        "SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l",
      )
      expect(rows[0]).toEqual({ s: '20s', l: '7s' })
      expect(seen.odd).toMatchObject({ connectionLimit: 3, verdict: 'not_enough_samples' })
      expect(JSON.stringify(seen.answer)).not.toContain('do-not-show')
    } finally {
      await session.end()
    }
  }, 60_000)

  it('proposes from written samples; the proposals run and can be taken back', async () => {
    await h.db.asSuperuser(async (c) => {
      const now = Date.now()
      for (let d = 0; d <= 9; d += 1) {
        const day = Math.floor(now / DAY) * DAY - d * DAY
        const text = new Date(day).toISOString().slice(0, 10)
        await c.query(
          `CREATE TABLE IF NOT EXISTS observation.activity_samples_d${text.replaceAll('-', '')}
             PARTITION OF observation.activity_samples
             FOR VALUES FROM ('${new Date(day).toISOString()}') TO ('${new Date(day + DAY).toISOString()}')`,
        )
      }
      const samples = Array.from({ length: 1700 }, (_, i) => {
        const entry = (application: string, role: string, connections: number, idle: number) => ({
          application,
          role,
          connections,
          active: 0,
          idleInTransaction: idle,
          lockWaits: 0,
        })
        return {
          id: newId('smp', now),
          at: new Date(now - 8 * DAY + i * 400_000).toISOString(),
          // Two programs of one role in one sample count together: 12 at the most.
          list: [
            entry('web', app, i === 500 ? 8 : 2, i < 5 ? 1 : 0),
            entry('jobs', app, i === 500 ? 4 : 1, 0),
            entry('', odd, i === 700 ? 3 : 1, i === 4 ? 1 : 0),
          ],
          // Two samples show whose the long transaction is. In the third it is a short one, in the
          // fourth a statement was running, in the fifth another role was idle in one as well.
          longest: i === 2 || i > 4 ? 100 : 400_000,
          active: i === 3 ? 1 : 0,
          idle: i === 4 ? 2 : i < 4 ? 1 : 0,
        }
      })
      await c.query(
        `INSERT INTO observation.activity_samples
           (sample_id, target_id, generation, sampled_at, outcome, duration_ms, connections, active,
            idle_in_transaction, lock_waits, longest_transaction_ms, server_connections, max_connections,
            deadlocks, applications, applications_truncated)
         SELECT s->>'id', $1, $2, (s->>'at')::timestamptz, 'ok', 5, 3, (s->>'active')::int, (s->>'idle')::int, 0, (s->>'longest')::bigint, 5, 100,
                0, s->'list', false
           FROM jsonb_array_elements($3::jsonb) s`,
        [target.targetId, target.generation, JSON.stringify(samples)],
      )
    })
    const before = await read()
    expect(before.answer.history).toMatchObject({ samples: 1700, incompleteSamples: 0 })
    expect(before.app).toMatchObject({
      peak: { connections: 12 },
      verdict: 'set_limit',
      connectionLimitProposal: { value: '25' },
      idleTransactions: 2,
      idleTransactionProposal: { value: '5min' },
    })
    expect(before.odd).toMatchObject({
      peak: { connections: 3 },
      verdict: 'raise_limit',
      connectionLimitProposal: { value: '10' },
      idleTransactionProposal: null,
    })

    const changes = [
      before.app.connectionLimitProposal,
      before.app.idleTransactionProposal,
      before.odd.connectionLimitProposal,
    ].flatMap((c) => (c === null ? [] : [c]))
    expect(changes).toHaveLength(3)
    const was = [await stored(app), await stored(odd)]
    await runAsSuperuser(
      server,
      'postgres',
      changes.map((c) => c.sql),
    )
    const after = await read()
    expect(after.app).toMatchObject({
      connectionLimit: 25,
      verdict: 'limit_fits',
      connectionLimitProposal: null,
      idleTransactionProposal: null,
    })
    expect(after.app.timeouts).toContainEqual({
      name: 'idle_in_transaction_session_timeout',
      value: '5min',
      setFor: 'role',
    })
    expect(after.odd).toMatchObject({ connectionLimit: 10, verdict: 'limit_fits' })
    await runAsSuperuser(
      server,
      'postgres',
      changes.map((c) => c.rollbackSql),
    )
    expect([await stored(app), await stored(odd)]).toEqual(was)
  }, 60_000)

  it('counts sessions in other databases and what a limit then does', async () => {
    const elsewhere = await loginClient(server, app, password, 'postgres')
    try {
      expect((await read()).app).toMatchObject({
        connectionsNow: 1,
        connectionsHereNow: 0,
        verdict: 'used_elsewhere',
        connectionLimitProposal: null,
      })
      await runAsSuperuser(server, 'postgres', [`ALTER ROLE ${app} CONNECTION LIMIT 1`])
      await expect(loginClient(server, app, password, db)).rejects.toMatchObject({ code: '53300' })
    } finally {
      await elsewhere.end()
      await runAsSuperuser(server, 'postgres', [`ALTER ROLE ${app} CONNECTION LIMIT -1`])
    }
  }, 60_000)
})
