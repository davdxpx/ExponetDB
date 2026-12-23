/**
 * When a host is quiet: the times of day at which its backups ran, whoever started them. A timer
 * of the host is nothing the Control Plane knows, but what it made stands in the catalog. Pure.
 */

const MINUTE = 60_000
const DAY_MINUTES = 1440
/** A check is over this long before the time a backup starts, and starts this long after its end. */
const BEFORE = 30
const AFTER = 5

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

/**
 * Whether something that needs `needMs` may start now, and by when it has to be over: not beside a
 * backup, and not when the next one comes too soon. Where the day has no gap as long as that, it may
 * start in any gap and runs on (`until` null), because it would otherwise never run.
 */
export function quietSlot(
  backups: readonly BackupTime[],
  nowMs: number,
  needMs: number,
): { readonly until: Date | null } | undefined {
  const busy = busyMinutes(backups)
  if (!busy.includes(true) || !busy.includes(false)) return { until: null }
  const now = Math.floor(nowMs / MINUTE)
  const free = freeFrom(busy, now % DAY_MINUTES)
  if (free === 0) return undefined
  if (free * MINUTE >= needMs) return { until: new Date((now + free) * MINUTE) }
  const longest = Math.max(...busy.map((b, m) => (b ? 0 : freeFrom(busy, m))))
  return longest * MINUTE >= needMs ? undefined : { until: null }
}
