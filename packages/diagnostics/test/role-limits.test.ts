import { describe, expect, it } from 'vitest'
import {
  judgeLimit,
  proposeIdleLimit,
  type RoleFacts,
  type RoleUse,
  roomFor,
  timeoutsInForce,
} from '../src/role-limits.ts'

const role = (over: Partial<RoleFacts> = {}): RoleFacts => ({
  name: 'app',
  superuser: false,
  replication: false,
  connectionLimit: -1,
  connectionsNow: 0,
  connectionsHereNow: 0,
  timeouts: [],
  ...over,
})
const use = (peak: number, idleTransactions = 0): RoleUse => ({
  peak: peak === 0 ? null : { connections: peak, at: '2026-12-01T00:00:00.000Z' },
  days: peak === 0 ? 0 : 14,
  idleTransactions,
})
const enough = { days: 14, recentSamples: 2000, incompleteSamples: 0, usableConnections: 97 }

describe('the connection limit of a role', () => {
  it('leaves room: twice the peak, at least five more, in steps of five', () => {
    expect([1, 2, 5, 6, 12, 20].map(roomFor)).toEqual([10, 10, 10, 15, 25, 40])
  })

  it('proposes a first limit only from enough history of this database alone', () => {
    expect(judgeLimit(role(), use(12), enough)).toEqual({ verdict: 'set_limit', limit: 25 })
    expect(judgeLimit(role(), use(0), { ...enough, days: 6.9 }).verdict).toBe('not_enough_samples')
    // A role that is new on a target with a long history, and sampling that stopped.
    expect(judgeLimit(role(), { ...use(12), days: 6.9 }, enough).verdict).toBe('not_enough_samples')
    expect(judgeLimit(role(), use(12), { ...enough, recentSamples: 1007 }).verdict).toBe(
      'not_enough_samples',
    )
    expect(judgeLimit(role(), use(12), { ...enough, incompleteSamples: 1 }).verdict).toBe(
      'applications_truncated',
    )
    const elsewhere = role({ connectionsNow: 5, connectionsHereNow: 3 })
    expect(judgeLimit(elsewhere, use(12), enough).verdict).toBe('used_elsewhere')
    expect(judgeLimit(role(), use(0), enough).verdict).toBe('never_seen')
  })

  it('counts the connections of this moment when they are more than any sample', () => {
    const busy = role({ connectionsNow: 20, connectionsHereNow: 20 })
    expect(judgeLimit(busy, use(12), enough).limit).toBe(40)
  })

  it('proposes nothing that is no protection for the server', () => {
    expect(judgeLimit(role(), use(47), enough).limit).toBe(95)
    expect(judgeLimit(role(), use(48), enough)).toEqual({
      verdict: 'close_to_server_limit',
      limit: null,
    })
  })

  it('sees at once, without a week of history, that a limit is nearly used up', () => {
    const none = { days: 0, recentSamples: 0, incompleteSamples: 0, usableConnections: 97 }
    const limited = (now: number) =>
      role({ connectionLimit: 10, connectionsNow: now, connectionsHereNow: now })
    expect(judgeLimit(limited(7), use(0), none).verdict).toBe('not_enough_samples')
    expect(judgeLimit(limited(7), use(7), enough)).toEqual({ verdict: 'limit_fits', limit: null })
    expect(judgeLimit(limited(8), use(0), none)).toEqual({ verdict: 'raise_limit', limit: 20 })
    expect(judgeLimit(role({ connectionLimit: 60 }), use(55), enough).verdict).toBe(
      'limit_nearly_used',
    )
  })

  it('leaves alone what a limit does not reach or must not touch', () => {
    expect(judgeLimit(role({ superuser: true }), use(12), enough).verdict).toBe('superuser')
    expect(judgeLimit(role({ replication: true }), use(12), enough).verdict).toBe('replication')
    expect(judgeLimit(role({ name: 'exponetdb_reader' }), use(12), enough).verdict).toBe('own_role')
    // 0 locks the role out on purpose: never "raise" it.
    expect(judgeLimit(role({ connectionLimit: 0 }), use(3), enough).verdict).toBe('login_blocked')
  })
})

describe('the time limits of a role', () => {
  const stored = (name: string, value: string, forRole: boolean, inDatabase: boolean) => ({
    name,
    value,
    role: forRole,
    database: inDatabase,
  })

  it('shows the value PostgreSQL uses and where it is stored', () => {
    expect(
      timeoutsInForce([
        stored('statement_timeout', '1s', false, false),
        stored('statement_timeout', '2s', false, true),
        stored('statement_timeout', '3s', true, false),
        stored('lock_timeout', '4s', false, true),
        stored('lock_timeout', '5s', true, true),
        stored('work_mem', '1GB', true, true),
        stored('idle_session_timeout', '5000', true, false),
        stored('transaction_timeout', '0', true, false),
      ]),
    ).toEqual([
      { name: 'statement_timeout', value: '3s', setFor: 'role' },
      { name: 'lock_timeout', value: '5s', setFor: 'role_in_database' },
      { name: 'idle_session_timeout', value: '5000ms', setFor: 'role' },
      { name: 'transaction_timeout', value: '0', setFor: 'role' },
    ])
  })

  it('proposes an end for forgotten transactions only when seen twice and not decided', () => {
    expect(proposeIdleLimit(role(), use(3, 1))).toBeNull()
    expect(proposeIdleLimit(role({ name: 'web"app' }), use(3, 2))).toEqual({
      value: '5min',
      sql: `ALTER ROLE "web""app" SET idle_in_transaction_session_timeout = '5min';`,
      rollbackSql: `ALTER ROLE "web""app" RESET idle_in_transaction_session_timeout;`,
    })
    const decided = role({
      timeouts: [{ name: 'idle_in_transaction_session_timeout', value: '0', setFor: 'all_roles' }],
    })
    expect(proposeIdleLimit(decided, use(3, 9))).toBeNull()
    expect(proposeIdleLimit(role({ superuser: true }), use(3, 9))).toBeNull()
  })
})
