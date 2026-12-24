/**
 * When a host is quiet: the times of day at which its backups ran, whoever started them. A timer
 * of the host is nothing the Control Plane knows, but what it made stands in the catalog. Pure.
 */

const MINUTE = 60_000
const DAY_MINUTES = 1440
/** A check is over this long before the time a backup starts, and starts this long after its end. */
const BEFORE = 30
const AFTER = 5
/** The schedule looks every ten minutes, so a chance to start has to last for two looks. */
const CHANCE = 20

export interface BackupTime {
  readonly startedAt: Date
  readonly finishedAt: Date
}

/** Per minute of the day (UTC), whether a backup ran then, with room before and after. */
export function busyMinutes(backups: readonly BackupTime[]): readonly boolean[] {
  const busy = new Array<boolean>(DAY_MINUTES).fill(false)
  for (const b of backups) {
    const from = Math.floor(b.startedAt.getTime() / MINUTE) - BEFORE
    const to = Math.ceil(b.finishedAt.getTime() / MINUTE) + AFTER
    for (let m = from; m < Math.min(to, from + DAY_MINUTES); m++) {
      busy[((m % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES] = true
    }
  }
  return busy
}

/** Minutes from `minute` to the next busy one, at most a day. */
function freeFrom(busy: readonly boolean[], minute: number): number {
  let n = 0
  while (n < DAY_MINUTES && busy[(minute + n) % DAY_MINUTES] !== true) n++
  return n
}

/** The time something of the schedule has: over by `until`, or without an end. */
export interface Slot {
  readonly until: Date | null
}

/** Hours of the day (UTC) in which something may start: `from` belongs to them, `to` does not. */
export interface StartHours {
  readonly from: number
  readonly to: number
}

/**
 * The minutes of the day at which something may start: those of `hours`, or the whole day where
 * backups leave no real gap in these hours, because it would otherwise never run.
 */
function startable(busy: readonly boolean[], hours: StartHours): (minute: number) => boolean {
  const within = (m: number) => m >= hours.from * 60 && m < hours.to * 60
  let run = 0
  const gap = busy.some((b, m) => {
    run = !b && within(m) ? run + 1 : 0
    return run >= CHANCE
  })
  return gap ? within : () => true
}

const minuteOf = (ms: number) => Math.floor(ms / MINUTE) % DAY_MINUTES

/** Whether this is a time of day at which something may start at all, beside a backup or not. */
export function startTime(
  backups: readonly BackupTime[],
  nowMs: number,
  hours: StartHours,
): boolean {
  return startable(busyMinutes(backups), hours)(minuteOf(nowMs))
}

/**
 * Whether something that needs `needMs` may start now, and by when it has to be over: not beside a
 * backup, and not when the next one comes too soon. Where these hours give no real chance of
 * that, it may start in any gap and runs on (`until` null), because it would otherwise never run.
 */
export function quietSlot(
  backups: readonly BackupTime[],
  nowMs: number,
  needMs: number,
  hours: StartHours,
): Slot | undefined {
  const busy = busyMinutes(backups)
  const may = startable(busy, hours)
  if (!may(minuteOf(nowMs))) return undefined
  if (!busy.includes(true) || !busy.includes(false)) return { until: null }
  const now = Math.floor(nowMs / MINUTE)
  const free = freeFrom(busy, now % DAY_MINUTES)
  if (free === 0) return undefined
  if (free * MINUTE >= needMs) return { until: new Date((now + free) * MINUTE) }
  const chances = busy.filter((_, m) => may(m) && freeFrom(busy, m) * MINUTE >= needMs).length
  return chances >= CHANCE ? undefined : { until: null }
}
