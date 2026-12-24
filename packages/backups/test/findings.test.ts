import { describe, expect, it } from 'vitest'
import { drillFindings, expectedCadence } from '../src/findings.ts'

const NOW = Date.UTC(2026, 9, 27, 12)
const DAY = 86_400_000

const facts = (over: Partial<Parameters<typeof drillFindings>[0]> = {}) => ({
  clusterId: 'cls_01M5X840BJSCYX2JZ3HYCMHDBT',
  cadenceDays: 30,
  lastPassedAt: new Date(NOW - 5 * DAY),
  drillOverdueSeenAt: null,
  repositories: { all: 2, unproven: 0 },
  failedRepositories: 0,
  scratchLeft: 0,
  uncheckedSince: null,
  overdueSeenAt: null,
  checksFailed: 0,
  checksFailedAgain: 0,
  failedSeenAt: null,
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
    const old = (seenDays: number) =>
      codes(
        facts({
          lastPassedAt: new Date(NOW - 62 * DAY),
          drillOverdueSeenAt: new Date(NOW - seenDays * DAY),
        }),
      )
    expect(old(31)).toEqual(['backup_drill_overdue:critical'])
    // An old proof is no emergency on the first day somebody expects a newer one.
    expect(old(1)).toEqual(['backup_drill_overdue:warning'])
  })

  it('a failed newest drill is critical; a scratch left behind is a warning', () => {
    expect(codes(facts({ failedRepositories: 1 }))).toEqual(['backup_drill_failed:critical'])
    expect(codes(facts({ scratchLeft: 2 }))).toEqual(['restore_scratch_left:warning'])
  })
})

describe('findings of the checks that run by themselves (architecture.md §6)', () => {
  const scheduled = (over: Partial<ReturnType<typeof facts>>, on = true) =>
    drillFindings(facts(over), NOW, on).map((w) => `${w.code}:${w.severity}`)
  const HOUR = 3_600_000

  it('an old backup waits first; two nights after that was seen are a warning, a week is critical', () => {
    const open = (hours: number) =>
      scheduled({
        uncheckedSince: new Date(NOW - 400 * DAY),
        overdueSeenAt: new Date(NOW - hours * HOUR),
      })
    expect(scheduled({ uncheckedSince: new Date(NOW - 23 * HOUR) })).toEqual([])
    // The first day of an installation with years of backups nobody checked is no fault.
    expect(scheduled({ uncheckedSince: new Date(NOW - 400 * DAY) })).toEqual([
      'backup_check_overdue:info',
    ])
    expect(open(47)).toEqual(['backup_check_overdue:info'])
    expect(open(49)).toEqual(['backup_check_overdue:warning'])
    expect(open(8 * 24)).toEqual(['backup_check_overdue:critical'])
  })

  it('a problem only one check found is a warning while it is checked again', () => {
    expect(scheduled({ checksFailed: 1 })).toEqual(['backup_check_failed:warning'])
    expect(scheduled({ checksFailed: 1, checksFailedAgain: 1 })).toEqual([
      'backup_check_failed:critical',
    ])
    // Nobody is told for ever that it is being checked again.
    expect(scheduled({ checksFailed: 1, failedSeenAt: new Date(NOW - 25 * HOUR) })).toEqual([
      'backup_check_failed:critical',
    ])
  })

  it('where no check runs by itself nothing is overdue, but a failed one still counts', () => {
    expect(scheduled({ uncheckedSince: new Date(NOW - 8 * DAY) }, false)).toEqual([])
    expect(scheduled({ checksFailed: 1 }, false)).toEqual(['backup_check_failed:critical'])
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
