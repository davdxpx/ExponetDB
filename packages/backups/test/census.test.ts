import { describe, expect, it } from 'vitest'
import { censusChecks, countsOf } from '../src/census.ts'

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
