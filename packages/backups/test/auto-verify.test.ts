import { describe, expect, it } from 'vitest'
import { checksDue } from '../src/auto-verify.ts'
import { type BackupTime, quietSlot as slotIn, startTime } from '../src/quiet.ts'
import { needsMs, SCHEDULE_HOURS } from '../src/schedule.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const at = (iso: string) => Date.parse(`2027-01-${iso}Z`)
/** At any hour, unless the test is about the hours. */
const quietSlot = (backups: readonly BackupTime[], now: number, need: number) =>
  slotIn(backups, now, need, { from: 0, to: 24 })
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

  it('starts at night only, but at any hour where backups fill the whole night', () => {
    expect(startTime([], at('11T04:59'), SCHEDULE_HOURS)).toBe(true)
    expect(startTime([], at('11T05:00'), SCHEDULE_HOURS)).toBe(false)
    expect(startTime([], at('11T23:59'), SCHEDULE_HOURS)).toBe(false)
    expect(slotIn([], at('11T12:00'), MINUTE, SCHEDULE_HOURS)).toBeUndefined()
    const allNight = [ran('08T00:20', 300)]
    expect(startTime(allNight, at('11T12:00'), SCHEDULE_HOURS)).toBe(true)
    expect(slotIn(allNight, at('11T12:00'), HOUR, SCHEDULE_HOURS)?.until).toEqual(
      new Date(at('11T23:50')),
    )
  })

  it('starts whichever minute the schedule looks, also with hardly any chance in the night', () => {
    // A hole of two minutes at night, and a long gap that is hardly longer than the need.
    const holed = [ran('08T00:20', 160), ran('08T03:37', 100)]
    const tight = [ran('08T01:00', 60), ran('08T07:00')]
    for (let phase = 0; phase < 10; phase++) {
      const looks = (backups: BackupTime[], need: number) =>
        Array.from({ length: 144 }, (_, i) =>
          slotIn(backups, at('11T00:00') + (phase + i * 10) * MINUTE, need, SCHEDULE_HOURS),
        ).filter((slot) => slot !== undefined).length
      expect(looks(holed, 30 * MINUTE)).toBeGreaterThan(0)
      expect(looks(tight, 263 * MINUTE)).toBeGreaterThan(0)
    }
  })

  it('starts by day when backups leave the night no real gap', () => {
    const everyThreeQuarters = Array.from({ length: 7 }, (_, i) =>
      ran(
        `08T${String(Math.floor((30 + i * 45) / 60)).padStart(2, '0')}:${String((30 + i * 45) % 60).padStart(2, '0')}`,
      ),
    )
    const starts = Array.from({ length: 1440 }, (_, m) =>
      slotIn(everyThreeQuarters, at('11T00:00') + m * MINUTE, 30 * MINUTE, SCHEDULE_HOURS),
    ).filter((slot) => slot !== undefined)
    expect(starts.length).toBeGreaterThan(0)
  })

  it('is given half as much time again as the longest one, and more after one that was stopped', () => {
    expect(needsMs([], 30 * MINUTE)).toBe(30 * MINUTE)
    expect(needsMs([{ ms: MINUTE, complete: true }], HOUR)).toBe(10 * MINUTE)
    expect(
      needsMs(
        [
          { ms: 20 * MINUTE, complete: true },
          { ms: 40 * MINUTE, complete: false },
        ],
        HOUR,
      ),
    ).toBe(80 * MINUTE)
  })
})
