import type { JsonObject } from '@exponetdb/kernel'
import { describe, expect, it } from 'vitest'
import { censusChecks, compareWithSource, countsOf } from '../src/census.ts'

const db = (name: string, tables: number, rows: number) => ({
  name,
  tables,
  emptyTables: 0,
  rows,
  grants: 0,
  policies: 0,
})
const passed = { check: 'census', outcome: 'passed', detail: null }
const outcomes = (...args: Parameters<typeof censusChecks>) =>
  censusChecks(...args).map((c) => c.outcome)

describe('the count of a restored cluster', () => {
  it('passes a counted cluster that holds the registered databases, with its numbers', () => {
    const census = { roles: 4, databases: [db('app', 12, 3400), db('postgres', 0, 0)] }
    const checks = censusChecks(passed, census, [{ name: 'app', tables: true }])
    expect(checks.map((c) => [c.check, c.outcome])).toEqual([
      ['census', 'passed'],
      ['databases_present', 'passed'],
    ])
    expect(checks[0]?.counts).toMatchObject({ tables: 12, rows: 3400, roles: 4 })
  })

  it('fails zero tables even when the node says passed', () => {
    expect(outcomes(passed, { roles: 1, databases: [db('postgres', 0, 0)] }, [])).toEqual([
      'failed',
      'passed',
    ])
    expect(outcomes(passed, { roles: 1, databases: [] }, [])[0]).toBe('failed')
  })

  it('fails when a registered database is missing, or a production one has no table', () => {
    const census = { roles: 1, databases: [db('app', 0, 0), db('other', 3, 9), db('lab', 0, 0)] }
    const [, present] = censusChecks(passed, census, [
      { name: 'app', tables: true },
      { name: 'gone', tables: true },
      // An empty nonprod database is no failure.
      { name: 'lab', tables: false },
    ])
    expect(present).toMatchObject({
      outcome: 'failed',
      detail: 'missing or not countable: gone; without a table: app',
    })
  })

  it('cuts a long list of names between characters', () => {
    const expected = Array.from({ length: 200 }, (_, i) => ({ name: `😀${i}`, tables: true }))
    const [, present] = censusChecks(passed, { roles: 1, databases: [db('app', 1, 1)] }, expected)
    expect([...(present?.detail ?? '')]).toHaveLength(512)
    for (const lead of ['', 'x']) {
      const names = expected.map((e) => ({ ...e, name: `${lead}${e.name}` }))
      const [, cut] = censusChecks(passed, { roles: 1, databases: [db('app', 1, 1)] }, names)
      expect(cut?.detail.isWellFormed()).toBe(true)
    }
  })

  it('never passes what was not counted, or not counted whole', () => {
    for (const census of [
      undefined,
      null,
      { roles: 1 },
      { databases: [] },
      { roles: 1, databases: [{ name: 'app', tables: 1 }] },
      { roles: 1, databases: [db('app', -1, 0)] },
      { roles: 1, databases: [db('app', 1.5, 0)] },
    ]) {
      expect(countsOf(census), JSON.stringify(census)).toBeUndefined()
      expect(outcomes(passed, census, [])).toEqual(['error', 'error'])
    }
    // The node's reason is kept.
    const failed = {
      check: 'census',
      outcome: 'failed',
      detail: 'table app.public.t cannot be read',
    }
    expect(censusChecks(failed, null, [])[0]).toMatchObject({
      outcome: 'failed',
      detail: 'table app.public.t cannot be read',
    })
  })
})

describe('the restored cluster against its source', () => {
  const restored = {
    nextTransactionId: 1000,
    roles: 3,
    databases: [db('app', 12, 3400), db('small', 2, 0)],
  }
  const of = (name: string, over: JsonObject = {}): JsonObject => ({
    name,
    before: true,
    tables: 12,
    tablesBefore: 12,
    estimatedRows: 3500,
    estimatedRowsBefore: 3500,
    grants: 0,
    grantsBefore: 0,
    policies: 0,
    policiesBefore: 0,
    ...over,
  })
  const source = (databases: JsonObject[], over: JsonObject = {}): JsonObject => ({
    nextTransactionId: 1500,
    roles: 5,
    rolesBefore: 3,
    databases,
    ...over,
  })
  const facts = {
    host: 'source',
    provesServerLoss: false,
    observedAt: '2026-12-22T12:00:00.000Z',
  } as const
  const compare = (s: JsonObject | undefined, unread?: string) =>
    compareWithSource(restored, s, unread === undefined ? facts : { ...facts, unread })

  it('passes when all that is older than the restored point is there, whatever came since', () => {
    const result = compare(
      source([
        of('app', { tables: 40, grants: 90, policies: 7, estimatedRows: 90_000 }),
        of('new', { before: false, tables: 5, tablesBefore: 0 }),
      ]),
    )
    expect(result).toMatchObject({
      outcome: 'passed',
      host: 'source',
      provesServerLoss: false,
      source: { tables: 45, roles: 5, databases: [{ name: 'app', tables: 40 }, { name: 'new' }] },
    })
  })

  it.each([
    ['a table', source([of('app', { tablesBefore: 13 })]), 'app tables: 12 restored, 13 expected'],
    ['a grant', source([of('app', { grantsBefore: 1 })]), 'app grants: 0 restored, 1 expected'],
    [
      'a policy',
      source([of('app', { policiesBefore: 1 })]),
      'app policies: 0 restored, 1 expected',
    ],
    ['a role', source([of('app')], { rolesBefore: 4 }), 'roles: 3 restored, 4 expected'],
    ['a database', source([of('app'), of('gone')]), 'gone: not restored'],
    [
      'every row',
      source([of('app'), of('small', { tablesBefore: 2, estimatedRowsBefore: 9000 })]),
      'small rows: none restored, about 9000 in the source',
    ],
  ])('fails when %s is missing', (_what, s, detail) => {
    expect(compare(s)).toMatchObject({ outcome: 'failed', detail })
  })

  it('never takes the growth of an old table for a loss', () => {
    expect(compare(source([of('app', { estimatedRowsBefore: 900_000 })])).outcome).toBe('passed')
  })

  it('expects no rows of a drill that stopped before they may have been written', () => {
    const s = source([of('small', { tablesBefore: 2, estimatedRowsBefore: 9000 })])
    expect(compare(s).outcome).toBe('failed')
    expect(compareWithSource(restored, s, { ...facts, pointInTime: true }).outcome).toBe('passed')
  })

  it('takes a small estimate for what it is', () => {
    expect(
      compare(source([of('small', { tablesBefore: 2, estimatedRowsBefore: 999 })])).outcome,
    ).toBe('passed')
  })

  it('never calls an unread, uncounted or earlier source a match', () => {
    expect(compare(undefined, 'the agent is old')).toMatchObject({
      outcome: 'not_run',
      detail: 'the agent is old',
      source: null,
    })
    expect(compareWithSource(null, source([of('app')]), facts).outcome).toBe('not_run')
    expect(compare(source([of('app')], { nextTransactionId: 999 }))).toMatchObject({
      outcome: 'not_run',
      source: { tables: 12 },
    })
  })
})
