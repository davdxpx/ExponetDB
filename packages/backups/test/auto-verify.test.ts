import { describe, expect, it } from 'vitest'
import { checkHour, checkNeedsMs, checksDue } from '../src/auto-verify.ts'
import { quietSlot } from '../src/quiet.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const at = (iso: string) => Date.parse(`2027-01-${iso}Z`)
const ran = (from: string, minutes = 1) => ({
  startedAt: new Date(at(from)),
  finishedAt: new Date(at(from) + minutes * MINUTE),
})

describe('when a check may start (architecture.md §6)', () => {
  // A daily backup at 02:30 and a monthly one at 03:30, as the catalog lists them.
  const host = [ran('01T03:30'), ran('08T02:30'), ran('09T02:33'), ran('10T02:31')]

  it('is over half an hour before the time a backup starts, and never beside one', () => {
    expect(quietSlot(host, at('11T00:10'), 90 * MINUTE)?.until).toEqual(new Date(at('11T02:00')))
    expect(quietSlot(host, at('11T01:10'), 90 * MINUTE)).toBeUndefined()
    for (const busy of ['11T02:00', '11T02:30', '11T02:38', '11T03:05', '11T03:35']) {
      expect(quietSlot(host, at(busy), MINUTE)).toBeUndefined()
    }
    expect(quietSlot(host, at('11T02:39'), 20 * MINUTE)?.until).toEqual(new Date(at('11T03:00')))
    expect(quietSlot(host, at('11T03:36'), HOUR)?.until).toEqual(new Date(at('12T02:00')))
  })

  it('a backup that runs over midnight blocks both days', () => {
    const over = [ran('08T23:50', 30)]
    expect(quietSlot(over, at('11T00:20'), MINUTE)).toBeUndefined()
    expect(quietSlot(over, at('11T00:25'), MINUTE)?.until).toEqual(new Date(at('11T23:20')))
  })

  it('without a gap that is long enough it starts in any gap; without any gap, at any time', () => {
    const hourly = Array.from({ length: 24 }, (_, h) =>
      ran(`08T${String(h).padStart(2, '0')}:00`, 5),
    )
    expect(quietSlot(hourly, at('11T01:45'), 2 * HOUR)).toBeUndefined()
    expect(quietSlot(hourly, at('11T01:15'), 2 * HOUR)).toEqual({ until: null })
    expect(quietSlot(hourly, at('11T01:12'), 10 * MINUTE)?.until).toEqual(new Date(at('11T01:30')))
    const always = Array.from({ length: 48 }, (_, i) =>
      ran(`08T${String(i >> 1).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`),
    )
    expect(quietSlot(always, at('11T01:15'), HOUR)).toEqual({ until: null })
    expect(quietSlot([], at('11T01:15'), HOUR)).toEqual({ until: null })
  })
})

describe('what is checked (architecture.md §6)', () => {
  const now = at('11T03:00')
  const backup = (id: string, ageMs: number, over: object = {}) => ({
    backupId: id,
    finishedAt: new Date(now - ageMs),
    newestOfRepository: false,
    attempts: 0,
    lastAttemptAt: null as Date | null,
    ...over,
  })
  const ids = (...backups: ReturnType<typeof backup>[]) =>
    checksDue(backups, now).map((b) => b.backupId)

  it('the newest first; an old one only while its repository has none newer', () => {
    expect(
      ids(
        backup('old', 4 * DAY),
        backup('yesterday', DAY),
        backup('monthly', 20 * DAY, { newestOfRepository: true }),
        backup('today', HOUR),
      ),
    ).toEqual(['today', 'yesterday', 'monthly'])
  })

  it('a check without a result is repeated after an hour, three times at most', () => {
    const tried = (attempts: number, ago: number) => ({
      attempts,
      lastAttemptAt: new Date(now - ago),
    })
    expect(ids(backup('a', HOUR, tried(1, 59 * MINUTE)))).toEqual([])
    expect(ids(backup('a', HOUR, tried(2, 60 * MINUTE)))).toEqual(['a'])
    expect(ids(backup('a', HOUR, tried(3, DAY)))).toEqual([])
  })

  it('starts at night only', () => {
    expect(checkHour(at('11T04:59'))).toBe(true)
    expect(checkHour(at('11T05:00'))).toBe(false)
    expect(checkHour(at('11T23:59'))).toBe(false)
  })

  it('is given half as much time again as the longest one, and more after one that was stopped', () => {
    expect(checkNeedsMs([])).toBe(30 * MINUTE)
    expect(checkNeedsMs([{ ms: MINUTE, complete: true }])).toBe(10 * MINUTE)
    expect(
      checkNeedsMs([
        { ms: 20 * MINUTE, complete: true },
        { ms: 40 * MINUTE, complete: false },
      ]),
    ).toBe(80 * MINUTE)
  })
})
