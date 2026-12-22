import { describe, expect, it } from 'vitest'
import { isQuiet, timeZoneKnown, weekDue } from '../src/quiet-hours.ts'

const at = (iso: string) => Date.parse(iso)

describe('quiet hours', () => {
  const night = { from: '22:00', to: '07:00', timeZone: 'Europe/Berlin' }

  it('go past midnight in their own time zone, summer and winter', () => {
    expect(isQuiet(night, at('2027-01-05T20:59:00Z'))).toBe(false)
    expect(isQuiet(night, at('2027-01-05T21:00:00Z'))).toBe(true)
    expect(isQuiet(night, at('2027-01-06T05:59:00Z'))).toBe(true)
    expect(isQuiet(night, at('2027-01-06T06:00:00Z'))).toBe(false)
    expect(isQuiet(night, at('2027-07-06T04:59:00Z'))).toBe(true)
    expect(isQuiet(night, at('2027-07-06T05:00:00Z'))).toBe(false)
  })

  it('lie within one day, and may begin at midnight', () => {
    const noon = { from: '12:00', to: '13:00', timeZone: 'UTC' }
    expect(isQuiet(noon, at('2027-01-05T12:30:00Z'))).toBe(true)
    expect(isQuiet(noon, at('2027-01-05T13:00:00Z'))).toBe(false)
    const early = { from: '00:00', to: '06:00', timeZone: 'UTC' }
    expect(isQuiet(early, at('2027-01-05T00:00:00Z'))).toBe(true)
    expect(isQuiet(early, at('2027-01-05T23:59:00Z'))).toBe(false)
  })

  it('keep nothing back without them or with an unknown time zone', () => {
    expect(isQuiet(null, at('2027-01-05T02:00:00Z'))).toBe(false)
    expect(isQuiet({ ...night, timeZone: 'Europe/Nowhere' }, at('2027-01-05T02:00:00Z'))).toBe(
      false,
    )
    expect(timeZoneKnown('Europe/Nowhere')).toBe(false)
  })
})

describe('the weekly message', () => {
  const added = at('2026-12-01T00:00:00Z')

  it('is due from Monday 08:00 in the time zone until the next one', () => {
    const berlin = (iso: string) => weekDue(at(iso), added, 'Europe/Berlin')?.monday
    // 4 January 2027 is a Monday.
    expect(berlin('2027-01-04T06:59:00Z')).toBe('2026-12-28')
    expect(berlin('2027-01-04T07:00:00Z')).toBe('2027-01-04')
    expect(berlin('2027-01-10T23:30:00Z')).toBe('2027-01-04')
    expect(weekDue(at('2027-01-04T07:00:00Z'), added, 'UTC')?.monday).toBe('2026-12-28')
    expect(weekDue(at('2027-01-04T08:00:00Z'), added, 'UTC')).toEqual({
      monday: '2027-01-04',
      nextMonday: '2027-01-11',
    })
  })

  it('begins with the first Monday after the channel was added', () => {
    const channel = at('2027-01-04T09:00:00Z')
    expect(weekDue(at('2027-01-10T12:00:00Z'), channel, 'UTC')).toBeUndefined()
    expect(weekDue(at('2027-01-11T08:00:00Z'), channel, 'UTC')?.monday).toBe('2027-01-11')
  })
})
