import type { QuietHours } from '@exponetdb/contracts'
import type { Row } from '@exponetdb/control-store'

/** Times of day in a named time zone (self-observability.md §8.3): quiet hours and the weekly message. */

/** The wall clock of a time zone at a moment: comparable as text. */
interface WallClock {
  readonly date: string
  readonly time: string
}

/** Undefined when this runtime does not know the time zone. */
function wallClock(atMs: number, timeZone: string): WallClock | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(atMs)
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? ''
    return {
      date: `${part('year')}-${part('month')}-${part('day')}`,
      time: `${part('hour')}:${part('minute')}`,
    }
  } catch {
    return undefined
  }
}

/** The quiet hours of a row of `notify.channels`. */
export function quietHoursOf(row: Row): QuietHours | null {
  const from = row.textOrNull('quiet_from')
  return from === null ? null : { from, to: row.text('quiet_to'), timeZone: row.text('quiet_zone') }
}

export function timeZoneKnown(timeZone: string): boolean {
  return wallClock(0, timeZone) !== undefined
}

/** Whether the quiet hours hold now. A time zone that is unknown by now keeps nothing back. */
export function isQuiet(quiet: QuietHours | null, nowMs: number): boolean {
  if (quiet === null) return false
  const time = wallClock(nowMs, quiet.timeZone)?.time
  if (time === undefined) return false
  return quiet.from < quiet.to
    ? quiet.from <= time && time < quiet.to
    : quiet.from <= time || time < quiet.to
}

const WEEKLY_TIME = '08:00'
const DAY_MS = 24 * 3_600_000

export interface Week {
  /** The Monday the weekly message is for, and the next one. */
  readonly monday: string
  readonly nextMonday: string
}

/**
 * The week whose message is due: the last Monday, 08:00 in the time zone, that has passed, unless the
 * channel was added or changed after it: that was announced on it.
 */
export function weekDue(nowMs: number, changedMs: number, timeZone: string): Week | undefined {
  const zone = timeZoneKnown(timeZone) ? timeZone : 'UTC'
  const now = wallClock(nowMs, zone)
  const changed = wallClock(changedMs, zone)
  if (now === undefined || changed === undefined) return undefined
  const day = Date.parse(`${now.date}T00:00:00Z`)
  const sinceMonday = (new Date(day).getUTCDay() + 6) % 7
  const early = sinceMonday === 0 && now.time < WEEKLY_TIME
  const mondayMs = day - (sinceMonday + (early ? 7 : 0)) * DAY_MS
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const monday = date(mondayMs)
  if (`${changed.date} ${changed.time}` >= `${monday} ${WEEKLY_TIME}`) return undefined
  return { monday, nextMonday: date(mondayMs + 7 * DAY_MS) }
}
