import { describe, expect, it } from 'vitest'
import { drillFindings, expectedCadence } from '../src/findings.ts'

const NOW = Date.UTC(2026, 9, 27, 12)
const DAY = 86_400_000

const facts = (over: Partial<Parameters<typeof drillFindings>[0]> = {}) => ({
  clusterId: 'cls_01M5X840BJSCYX2JZ3HYCMHDBT',
  cadenceDays: 30,
  lastPassedAt: new Date(NOW - 5 * DAY),
  repositories: { all: 2, unproven: 0 },
  failedRepositories: 0,
  scratchLeft: 0,
  ...over,
})

const codes = (f: ReturnType<typeof facts>) =>
  drillFindings(f, NOW).map((w) => `${w.code}:${w.severity}`)

describe('drill findings (restore.md §6)', () => {
  it('a passed drill inside the cadence raises nothing', () => {
    expect(codes(facts())).toEqual([])
  })

  it('no passed drill under a policy is a warning; without a policy nothing is asked', () => {
    expect(codes(facts({ lastPassedAt: null }))).toEqual(['backup_drill_never_run:warning'])
    expect(codes(facts({ lastPassedAt: null, cadenceDays: null }))).toEqual([])
  })

  it('overdue is a warning at the cadence and critical at twice the cadence', () => {
    expect(codes(facts({ lastPassedAt: new Date(NOW - 31 * DAY) }))).toEqual([
      'backup_drill_overdue:warning',
    ])
    expect(codes(facts({ lastPassedAt: new Date(NOW - 61 * DAY) }))).toEqual([
      'backup_drill_overdue:critical',
    ])
  })

  it('a failed newest drill is critical; a scratch left behind is a warning', () => {
    expect(codes(facts({ failedRepositories: 1 }))).toEqual(['backup_drill_failed:critical'])
    expect(codes(facts({ scratchLeft: 2 }))).toEqual(['restore_scratch_left:warning'])
  })
})

describe('repositories that take turns', () => {
  it('names one that is never drilled though the other one passes', () => {
    const [found] = drillFindings(
      facts({ cadenceDays: 9, repositories: { all: 2, unproven: 1 } }),
      NOW,
    )
    expect(found).toMatchObject({
      code: 'backup_drill_overdue',
      severity: 'warning',
      summary: '1 of 2 backup repositories had no passed restore drill in the last 20 days.',
    })
  })
})

describe('the cadence a drill is expected in', () => {
  it('is weekly with room for a second attempt where drills run by themselves, policy or not', () => {
    expect(expectedCadence(null, false)).toBeNull()
    expect(expectedCadence(30, false)).toBe(30)
    expect(expectedCadence(null, true)).toBe(9)
    expect(expectedCadence(30, true)).toBe(9)
    // The policy's days and the night in which the drill then runs.
    expect(expectedCadence(7, true)).toBe(8)
    expect(expectedCadence(3, true)).toBe(4)
  })
})
