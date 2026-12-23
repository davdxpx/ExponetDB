import { describe, expect, it } from 'vitest'
import type { ObservationCost } from '../src/index.ts'
import { connectingShare, isSlow, judgeCost } from '../src/observation-cost.ts'

const HOUR = 3_600_000
const measured = (executionMs: number, elapsedMs = 24 * HOUR): ObservationCost['database'] => ({
  state: 'measured',
  since: '2026-12-01T00:00:00.000Z',
  elapsedMs,
  calls: 1,
  executionMs,
  blocksRead: 0,
  blocksHit: 0,
  allExecutionMs: executionMs,
  atLeast: false,
})
const recent = (executionMs: number) => ({ executionMs, coveredMs: 24 * HOUR })
const quiet = [{ slow: false }]

describe('the verdict on what observing costs', () => {
  it('says light only when PostgreSQL counted, also in the last day', () => {
    expect(judgeCost(quiet, 0, measured(60_000), recent(60_000))).toEqual({
      verdict: 'light',
      reasons: [],
    })
    expect(judgeCost(quiet, 0, measured(60_000), null).verdict).toBe('not_measured')
    expect(judgeCost(quiet, 0, { state: 'extension_missing' }, null).verdict).toBe('not_measured')
    expect(judgeCost(quiet, 0, { state: 'not_permitted' }, recent(0)).verdict).toBe('not_measured')
    expect(judgeCost([], 0, { state: 'extension_missing' }, null).verdict).toBe('not_measured')
  })

  it('calls one percent of one processor noticeable, in the counters or in the last day alone', () => {
    const percent = 0.24 * HOUR
    expect(judgeCost(quiet, 0, measured(percent), recent(0)).reasons).toEqual(['database_time'])
    expect(judgeCost(quiet, 0, measured(percent - 1), recent(percent - 1)).verdict).toBe('light')
    // A year of counters hides what began yesterday.
    expect(judgeCost(quiet, 0, measured(percent, 8760 * HOUR), recent(percent))).toEqual({
      verdict: 'noticeable',
      reasons: ['database_time'],
    })
    // Counters of a few minutes judge nothing, whatever the samples from before the reset say.
    expect(judgeCost(quiet, 0, measured(60_000, HOUR / 12), recent(0)).verdict).toBe('not_measured')
    expect(judgeCost(quiet, 0, measured(HOUR / 4, HOUR - 1), null).verdict).toBe('not_measured')
  })

  it('adds the estimate for connections', () => {
    const half = 0.12 * HOUR
    expect(judgeCost(quiet, 0.00499, measured(half), recent(half)).verdict).toBe('light')
    expect(judgeCost(quiet, 0.005, measured(0), recent(half)).reasons).toEqual(['database_time'])
    expect(judgeCost(quiet, 0.01, { state: 'not_permitted' }, null).reasons).toEqual([
      'database_time',
    ])
  })

  it('spreads connections over the time in which health checks ran', () => {
    const health = (runs: number) => [{ name: 'health' as const, runs }]
    expect(connectingShare(health(5760), 86_400)).toBeCloseTo(0.001)
    // Two hours of a day: the same number of connections is twelve times the rate.
    expect(connectingShare(health(480), 86_400)).toBeCloseTo(0.012)
    expect(connectingShare(health(1), 3600)).toBeCloseTo(0.001)
    expect(connectingShare([], 86_400)).toBeCloseTo(0.001)
  })

  it('names a slow collection without any counter', () => {
    expect(judgeCost([{ slow: true }], 0, { state: 'extension_missing' }, null)).toEqual({
      verdict: 'noticeable',
      reasons: ['slow_sampler'],
    })
  })

  it('calls a read slow only for repeated runs', () => {
    expect(isSlow(1, 4)).toBe(false)
    expect(isSlow(2, 4)).toBe(true)
    expect(isSlow(2, 41)).toBe(false)
    expect(isSlow(3, 60)).toBe(true)
    expect(isSlow(0, 0)).toBe(false)
  })
})
