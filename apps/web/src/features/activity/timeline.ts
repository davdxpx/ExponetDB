import type { FleetFinding, OperationRead, TargetHealthHistory } from '@exponetdb/sdk/operations'

/**
 * What happened to one database, put together from three reads of the Control Store: its changes
 * (operations), its problems (findings) and its sampled health. Pure functions of those reads, so
 * every rule is a table test. The list never claims more than was read: each read that has older
 * pages says how far back it reaches, and the list ends at the nearest of those points, so a
 * change is never shown beside problems that nobody asked for yet.
 */

export const SHOWS = ['changes', 'problems'] as const
/** One part of the timeline, or everything when absent. */
export type Show = (typeof SHOWS)[number]

export interface TimelineSearch {
  readonly show?: Show
}

/** `validateSearch` of `/t/…/activity`: one of the known parts, or everything. */
export function timelineSearch(search: Readonly<Record<string, unknown>>): TimelineSearch {
  return { show: SHOWS.find((candidate) => candidate === search['show']) }
}

type HealthState = TargetHealthHistory['buckets'][number]['worst']

/** A stretch of time an entry stands for. */
export interface Span {
  readonly fromMs: number
  readonly toMs: number
  /** It began at the start of the range that was read, so it can have begun earlier. */
  readonly fromStart: boolean
  /** It reaches the time of the read: nothing says that it is over. */
  readonly toNow: boolean
}

/** A stretch of neighboring history buckets that were not all healthy. */
export interface Unwell extends Span {
  readonly worst: HealthState
  /** Samples in the stretch that were not healthy, of all its samples. */
  readonly notHealthy: number
  readonly samples: number
}

/** A stretch without a health sample; the server names one cause for each part of it. */
export interface Pause extends Span {
  readonly causes: readonly string[]
}

/** `atMs` is the moment an entry is listed at; a stretch of time is listed where it ends. */
export type TimelineEntry =
  | { readonly kind: 'change'; readonly atMs: number; readonly operation: OperationRead }
  | { readonly kind: 'problem_found'; readonly atMs: number; readonly finding: FleetFinding }
  | { readonly kind: 'problem_ended'; readonly atMs: number; readonly finding: FleetFinding }
  | { readonly kind: 'unwell'; readonly atMs: number; readonly stretch: Unwell }
  | { readonly kind: 'pause'; readonly atMs: number; readonly pause: Pause }

/** Shorter pauses of the sampling are counted, not listed: a restart of ExponetDB makes one. */
const LISTED_PAUSE_MS = 600_000

export function changeEntries(operations: readonly OperationRead[]): readonly TimelineEntry[] {
  return operations.map((operation) => ({
    kind: 'change',
    atMs: Date.parse(operation.createdAt),
    operation,
  }))
}

/** A finding is two events: when it was found, and when it ended. */
export function problemEntries(findings: readonly FleetFinding[]): readonly TimelineEntry[] {
  return findings.flatMap((finding): readonly TimelineEntry[] => {
    const found = {
      kind: 'problem_found',
      atMs: Date.parse(finding.firstSeenAt),
      finding,
    } as const
    if (finding.resolvedAt === null) return [found]
    return [found, { kind: 'problem_ended', atMs: Date.parse(finding.resolvedAt), finding }]
  })
}

/** Neighboring buckets that hold a sample that is not healthy, as one stretch each. */
export function unwellStretches(history: TargetHealthHistory): readonly Unwell[] {
  const sizeMs = history.bucketSeconds * 1_000
  const endMs = Date.parse(history.to)
  const startMs = Date.parse(history.from)
  const stretches: Unwell[] = []
  for (const bucket of history.buckets) {
    if (bucket.worst === 'healthy') continue
    const bucketMs = Date.parse(bucket.start)
    const last = stretches.at(-1)
    const joined = last !== undefined && last.toMs === bucketMs ? last : undefined
    const stretch: Unwell = {
      worst: joined === undefined ? bucket.worst : worse(joined.worst, bucket.worst),
      fromMs: joined?.fromMs ?? Math.max(bucketMs, startMs),
      toMs: Math.min(bucketMs + sizeMs, endMs),
      fromStart: joined?.fromStart ?? bucketMs <= startMs,
      toNow: bucketMs + sizeMs >= endMs,
      notHealthy: (joined?.notHealthy ?? 0) + bucket.samples - bucket.counts.healthy,
      samples: (joined?.samples ?? 0) + bucket.samples,
    }
    if (joined === undefined) stretches.push(stretch)
    else stretches[stretches.length - 1] = stretch
  }
  return stretches
}

/** The pauses of the sampling: parts that follow each other with another cause are one pause. */
export function pauses(history: TargetHealthHistory): readonly Pause[] {
  const startMs = Date.parse(history.from)
  const endMs = Date.parse(history.to)
  const found: Pause[] = []
  for (const gap of history.gaps) {
    const fromMs = Date.parse(gap.from)
    const toMs = Date.parse(gap.to)
    const last = found.at(-1)
    const joined = last !== undefined && last.toMs === fromMs ? last : undefined
    const pause: Pause = {
      fromMs: joined?.fromMs ?? fromMs,
      toMs,
      fromStart: joined?.fromStart ?? fromMs <= startMs,
      toNow: toMs >= endMs,
      causes: [...new Set([...(joined?.causes ?? []), gap.cause])],
    }
    if (joined === undefined) found.push(pause)
    else found[found.length - 1] = pause
  }
  return found
}

const isListed = (pause: Pause): boolean => pause.toMs - pause.fromMs >= LISTED_PAUSE_MS

/** The pauses the list leaves out. */
export function shortPauses(history: TargetHealthHistory): number {
  return pauses(history).filter((pause) => !isListed(pause)).length
}

/** Worst first, the order the server uses for the worst state of a bucket. */
const WORST_FIRST: readonly HealthState[] = [
  'unreachable',
  'unhealthy',
  'degraded',
  'suspended',
  'unknown',
  'healthy',
]

function worse(a: HealthState, b: HealthState): HealthState {
  return WORST_FIRST.indexOf(a) <= WORST_FIRST.indexOf(b) ? a : b
}

export function healthEntries(history: TargetHealthHistory): readonly TimelineEntry[] {
  return [
    ...unwellStretches(history).map(
      (stretch) => ({ kind: 'unwell', atMs: stretch.toMs, stretch }) as const,
    ),
    ...pauses(history)
      .filter(isListed)
      .map((pause) => ({ kind: 'pause', atMs: pause.toMs, pause }) as const),
  ]
}

/** One read's entries and, when the server has older pages, the time it was read back to. */
export interface TimelinePart {
  readonly entries: readonly TimelineEntry[]
  readonly readBackToMs?: number | undefined
}

export interface Timeline {
  /** Newest first, nothing older than `readBackToMs`. */
  readonly entries: readonly TimelineEntry[]
  /** The list ends at this time; absent when every read reached its beginning. */
  readonly readBackToMs: number | undefined
}

export function mergeTimeline(parts: readonly TimelinePart[]): Timeline {
  const limits = parts.flatMap((part) =>
    part.readBackToMs === undefined ? [] : [part.readBackToMs],
  )
  const readBackToMs = limits.length === 0 ? undefined : Math.max(...limits)
  const entries = parts
    .flatMap((part) => part.entries)
    .filter((entry) => readBackToMs === undefined || !(entry.atMs < readBackToMs))
    .sort((a, b) => sortable(b.atMs) - sortable(a.atMs))
  return { entries, readBackToMs }
}

/** An entry whose time cannot be read is listed first, where it is seen, never dropped. */
function sortable(atMs: number): number {
  return Number.isNaN(atMs) ? Number.MAX_SAFE_INTEGER : atMs
}

export interface TimelineDay {
  /** `2026-12-23` in UTC, or `undefined` for entries whose time cannot be read. */
  readonly day: string | undefined
  readonly entries: readonly TimelineEntry[]
}

/** The entries by UTC day, the clock every time of the Web App is shown in. */
export function byDay(entries: readonly TimelineEntry[]): readonly TimelineDay[] {
  const days: { day: string | undefined; entries: TimelineEntry[] }[] = []
  for (const entry of entries) {
    const day = utcDay(entry.atMs)
    const last = days.at(-1)
    if (last !== undefined && last.day === day) last.entries.push(entry)
    else days.push({ day, entries: [entry] })
  }
  return days
}

export function utcDay(atMs: number): string | undefined {
  return Number.isNaN(atMs) ? undefined : new Date(atMs).toISOString().slice(0, 10)
}

/** `14:03`, UTC. */
export function utcClock(atMs: number): string {
  return new Date(atMs).toISOString().slice(11, 16)
}

/** A day's name: "Today", "Yesterday" or neither, against the clock given. */
export function relativeDay(day: string, nowMs: number): 'today' | 'yesterday' | undefined {
  if (day === utcDay(nowMs)) return 'today'
  return day === utcDay(nowMs - 86_400_000) ? 'yesterday' : undefined
}

/** `Wednesday, December 23, 2026`. */
export function dayName(day: string): string {
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' }).format(
    new Date(`${day}T00:00:00Z`),
  )
}
