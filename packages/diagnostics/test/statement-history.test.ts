import { describe, expect, it } from 'vitest'
import { bucketsOf, HISTORY_RANGES, type HistoryRange, pointsOf } from '../src/index.ts'

/** The pure parts of a statement's history: the grid of buckets and what a point may say. */
const NOW = Date.parse('2026-12-23T04:10:16.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

describe('the buckets of a range', () => {
  it.each([
    ['24h', 96, '2026-12-22T04:15:00.000Z'],
    ['7d', 84, '2026-12-16T06:00:00.000Z'],
    ['30d', 30, '2026-11-24T00:00:00.000Z'],
    ['1y', 365, '2025-12-24T00:00:00.000Z'],
  ] as const)('%s: whole UTC steps, the last one holds now', (range, count, from) => {
    const grid = bucketsOf(range, NOW)
    expect(grid.count).toBe(count)
    expect(iso(grid.fromMs)).toBe(from)
    const last = grid.fromMs + (grid.count - 1) * grid.bucketMs
    expect(last).toBeLessThanOrEqual(NOW)
    expect(last + grid.bucketMs).toBeGreaterThan(NOW)
  })

  it('stays within the 400 points the contract allows', () => {
    for (const range of Object.keys(HISTORY_RANGES) as HistoryRange[]) {
      expect(bucketsOf(range, NOW).count).toBeLessThanOrEqual(400)
    }
  })
})

describe('the points', () => {
  const grid = { fromMs: Date.parse('2026-12-23T02:00:00Z'), count: 3, bucketMs: 3_600_000 }
  const sums = {
    calls: 4,
    totalTimeMs: 10,
    rows: 8,
    blocksHit: 3,
    blocksRead: 0,
  }

  it('says measured, not recorded or no sample, and gives a number only when measured', () => {
    const points = pointsOf(
      grid,
      new Map([[grid.fromMs, sums]]),
      new Set([grid.fromMs, grid.fromMs + grid.bucketMs]),
      NOW,
    )
    expect(points.map((p) => p.state)).toEqual(['measured', 'not_recorded', 'no_sample'])
    expect(points[0]).toMatchObject({ calls: 4, totalTimeMs: 10, meanTimeMs: 2.5, rows: 8 })
    for (const p of points.slice(1)) {
      expect([p.calls, p.totalTimeMs, p.meanTimeMs, p.rows, p.sharedBlocksRead]).toEqual([
        null,
        null,
        null,
        null,
        null,
      ])
    }
  })

  it('ends the running bucket now, not in the future', () => {
    expect(pointsOf(grid, new Map(), new Set(), NOW).at(-1)?.to).toBe(iso(NOW))
  })
})
