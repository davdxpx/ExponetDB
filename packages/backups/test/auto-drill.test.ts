import { describe, expect, it } from 'vitest'
import {
  type DrillFacts,
  discardDue,
  drillDue,
  drillTurn,
  verificationDue,
} from '../src/auto-drill.ts'

const NIGHT = Date.parse('2026-12-22T01:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const facts = (over: Partial<DrillFacts> = {}): DrillFacts => ({
  lastProvenAt: null,
  attempts: [],
  cadenceDays: 30,
  ...over,
})
const ago = (ms: number) => new Date(NIGHT - ms)
const drill = (ms: number) => ({ kind: 'drill', repositoryId: 'a', at: ago(ms) }) as const
const verify = (ms: number, repositoryId = 'a') =>
  ({ kind: 'verify', repositoryId, at: ago(ms) }) as const

describe('when the drill that runs by itself is due', () => {
  it('runs for a cluster nothing ever proved, at night only', () => {
    expect(drillDue(facts(), NIGHT)).toBe(true)
    expect(drillDue(facts(), NIGHT + 4 * HOUR)).toBe(false)
    expect(drillDue(facts(), NIGHT - 2 * HOUR)).toBe(false)
  })

  it('repeats weekly in the same night, whatever longer cadence the policy allows', () => {
    expect(drillDue(facts({ lastProvenAt: ago(6 * DAY) }), NIGHT)).toBe(false)
    expect(drillDue(facts({ lastProvenAt: ago(7 * DAY - 2 * HOUR) }), NIGHT)).toBe(true)
    // A policy that asks for more gets more.
    expect(drillDue(facts({ lastProvenAt: ago(2 * DAY), cadenceDays: 2 }), NIGHT)).toBe(true)
    expect(drillDue(facts({ lastProvenAt: ago(7 * DAY), cadenceDays: null }), NIGHT)).toBe(true)
  })

  it('tries again the next night, three times a week at most', () => {
    expect(drillDue(facts({ attempts: [drill(3 * HOUR)] }), NIGHT)).toBe(false)
    expect(drillDue(facts({ attempts: [drill(DAY)] }), NIGHT)).toBe(true)
    const three = [drill(DAY), drill(2 * DAY), drill(3 * DAY)]
    expect(drillDue(facts({ attempts: three }), NIGHT)).toBe(false)
    expect(
      drillDue(facts({ attempts: [drill(5 * DAY), drill(6 * DAY), drill(8 * DAY)] }), NIGHT),
    ).toBe(true)
    // The attempts of a week that ended with a proof do not count against the next one.
    const proven = { lastProvenAt: ago(6.9 * DAY), attempts: [drill(6.95 * DAY)] }
    expect(drillDue(facts(proven), NIGHT)).toBe(true)
  })

  it('verifies a repository once a day and three times a week at most, each on its own', () => {
    expect(verificationDue([], 'a', NIGHT)).toBe(true)
    expect(verificationDue([verify(3 * HOUR)], 'a', NIGHT)).toBe(false)
    expect(verificationDue([verify(3 * HOUR)], 'b', NIGHT)).toBe(true)
    expect(verificationDue([verify(DAY), verify(2 * DAY)], 'a', NIGHT)).toBe(true)
    // No drill ever followed: not one more checksum read of a whole backup every night.
    const three = [verify(DAY), verify(2 * DAY), verify(3 * DAY)]
    expect(verificationDue(three, 'a', NIGHT)).toBe(false)
    // A verification is no attempt of a drill.
    expect(drillDue(facts({ attempts: three }), NIGHT)).toBe(true)
  })

  it('takes the newest backup, a random point and an older backup in turn', () => {
    expect([0, 1, 2, 3].map(drillTurn)).toEqual([
      ['latest'],
      ['pitr_random', 'latest'],
      ['older', 'latest'],
      ['latest'],
    ])
  })
})

describe('the copy a drill left behind', () => {
  it('is discarded at once, then after an hour and ever later, at least once a day', () => {
    const HOUR = 3_600_000
    const now = Date.UTC(2026, 9, 27, 12)
    const ago = (hours: number) => new Date(now - hours * HOUR)
    expect(discardDue(0, null, now)).toBe(true)
    expect(discardDue(1, ago(0.9), now)).toBe(false)
    expect(discardDue(1, ago(1), now)).toBe(true)
    expect(discardDue(3, ago(3), now)).toBe(false)
    expect(discardDue(3, ago(4), now)).toBe(true)
    expect(discardDue(30, ago(23), now)).toBe(false)
    expect(discardDue(30, ago(24), now)).toBe(true)
  })
})
