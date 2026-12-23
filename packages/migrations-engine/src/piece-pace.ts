import type { JsonObject, JsonValue } from '@exponetdb/kernel'
import type { TargetLoad } from '@exponetdb/postgres'

/**
 * The brake and the pace of a change in pieces
 * ([ADR-0049 §6](../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md#6-the-brake)):
 * what is measured before each piece, when the run waits, and how large the next piece is. Pure: the
 * runner (piece-runner.ts) reads the target and the time.
 */
export const PACE = {
  /** A run feels its way up from one row: how long a row takes is not known before. */
  start: 1,
  smallest: 50,
  largest: 10_000,
  /** A piece faster than this lets the next one double, one slower than `slowMs` halves it. */
  fastMs: 250,
  slowMs: 1000,
  /** A piece slower than this may shrink below the smallest one: the next could reach the time limit. */
  tooSlowMs: 2000,
  /**
   * From this size on, or this much slower than the fastest piece, a piece says how long a row takes:
   * the time of the fastest one is what every piece costs, however few its rows.
   */
  tellingSize: 500,
  tellingMs: 50,
  /** One run writes at most this many events into the target's log. */
  events: 20_000,
  sliceMs: 10_000,
  /** A longer wait gives the worker back. */
  holdMs: 2000,
  /** Less than this for a row is not told apart from nothing. */
  leastRowMs: 0.01,
  /** So long without a piece, and the run pauses itself. */
  idleLimitMs: 30 * 60_000,
  lockTimeoutMs: 1000,
  statementTimeoutMs: 5000,
} as const

export const HOLD_REASONS = [
  'locks_refused',
  'sessions_waiting',
  'standby_behind',
  'archiving_behind',
  'connections_used',
  'slower_than_before',
  /** Whether somebody waits cannot be read: the one measurement the run does not go on without. */
  'waiting_unknown',
  'target_unavailable',
  'target_suspended',
  'schema_locked',
] as const
export type HoldReason = (typeof HOLD_REASONS)[number]

/** What the run keeps from one piece and one slice to the next. */
export interface PaceState {
  readonly size: number
  /** Milliseconds for each row of the first ten pieces that tell it, and of the last three. */
  readonly first: readonly number[]
  readonly recent: readonly number[]
  /** Milliseconds of the fastest piece so far. */
  readonly fastest: number | null
  readonly refused: number
  /** Time since the last piece in which the run had the worker or waited on purpose. */
  readonly idleMs: number
  readonly holds: readonly HoldReason[]
  /** How often in a row a measurement held the run back: it looks again after 2, 4, 8 … 30 s. */
  readonly held: number
  /** What could not be read. */
  readonly unknown: readonly string[]
  /** Where the write-ahead log stood when: a standby that has not written it yet is that far behind. */
  readonly positions: readonly (readonly [at: number, position: string])[]
  /** Until when it rests because the pieces became slow. */
  readonly slowUntil: number | null
}

export const START: PaceState = {
  size: PACE.start,
  first: [],
  recent: [],
  fastest: null,
  refused: 0,
  idleMs: 0,
  holds: [],
  held: 0,
  unknown: [],
  positions: [],
  slowUntil: null,
}

const clamp = (size: number, smallest: number) =>
  Math.min(PACE.largest, Math.max(smallest, Math.round(size)))

/** The smallest piece of a table of that size: pieces of it stay below the largest number of events. */
export const smallestPiece = (rows: number | null): number =>
  clamp(Math.ceil((rows ?? 0) / (PACE.events * 0.9)), PACE.smallest)

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
}

/** After a piece of `size` rows (what really ran, not what the state would have allowed) that took `ms`. */
export function afterPiece(
  state: PaceState,
  size: number,
  ms: number,
  smallest: number,
  now: number,
): PaceState {
  const fastest = Math.min(ms, state.fastest ?? ms)
  const each = Math.max(PACE.leastRowMs, (ms - fastest) / Math.max(1, size))
  const tells = size >= PACE.tellingSize || ms - fastest >= PACE.tellingMs
  const first = tells && state.first.length < 10 ? [...state.first, each] : state.first
  const recent = tells ? [...state.recent, each].slice(-3) : state.recent
  const slower =
    first.length === 10 && ms > PACE.fastMs && median(recent) > 3 * median(first.slice(0, 10))
  // Pieces that became much faster: a baseline from a slow phase would hide the next one.
  const faster = first.length === 10 && recent.length === 3 && 3 * median(recent) < median(first)
  // Up to the smallest piece it grows also when that is not fast: with smaller ones for long, a run
  // over a large table would reach the largest number of events before its end.
  const grown = Math.min(size * 2, smallest)
  const next = slower
    ? size / 4
    : ms < PACE.fastMs
      ? size * 2
      : grown > size && fastest + ((ms - fastest) * grown) / size <= PACE.tooSlowMs
        ? grown
        : ms > PACE.slowMs
          ? size / 2
          : size
  return {
    ...state,
    // Below the smallest piece only on the way up, or when even that one is too slow.
    size: clamp(next, ms > PACE.tooSlowMs ? 1 : Math.min(size, smallest)),
    // Both measured anew after the rest. Rows that need no change can stand at the start: compared
    // with them for good, the run would rest after nearly every piece to its end.
    first: slower || faster ? [] : first,
    fastest,
    recent: slower ? [] : recent,
    refused: 0,
    idleMs: 0,
    held: 0,
    slowUntil: slower ? now + 30_000 : null,
  }
}

/** After locks that were refused: a smaller range, and a wait that doubles up to a minute. */
export function afterRefusal(
  state: PaceState,
  smallest: number,
): { readonly state: PaceState; readonly waitMs: number } {
  return {
    state: {
      ...state,
      size: clamp(state.size / 2, Math.min(state.size, smallest)),
      refused: state.refused + 1,
    },
    waitMs: Math.min(60_000, 1000 * 2 ** Math.min(state.refused, 6)),
  }
}

/** How far the slowest standby is behind what this server wrote, in seconds; null when not known. */
function behind(load: TargetLoad, positions: PaceState['positions'], now: number): number | null {
  if (load.standbys === null) return null
  if (load.standbys.length === 0) return 0
  if (load.position === null) return null
  const end = BigInt(load.position)
  return Math.max(
    ...load.standbys.map((s) => {
      const written = BigInt(s.written)
      if (written >= end) return 0
      const missing = positions.find(([, position]) => BigInt(position) > written)
      return Math.max(missing === undefined ? 0 : (now - missing[0]) / 1000, s.lagSeconds ?? 0)
    }),
  )
}

const POSITIONS = 20

/**
 * What the measurements say before the next piece: what holds it back (nothing: go on), and what
 * could not be read. What held it back once lets go only at a lower value.
 */
export function measure(state: PaceState, load: TargetLoad, now: number): PaceState {
  const held = (reason: HoldReason) => state.holds.includes(reason)
  const holds: HoldReason[] = []
  const unknown: string[] = []
  const hold = (reason: HoldReason, value: boolean) => {
    if (value) holds.push(reason)
  }
  if (load.waiting === null || load.waitingLong === null) holds.push('waiting_unknown')
  else hold('sessions_waiting', held('sessions_waiting') ? load.waiting > 0 : load.waitingLong > 0)

  const last = state.positions.at(-1)
  const positions =
    load.position === null || (last !== undefined && now - last[0] < 1000)
      ? state.positions
      : [...state.positions, [now, load.position] as const]
  // Every second one of the older ones goes when there are too many: the oldest stays.
  const kept =
    positions.length <= POSITIONS ? positions : positions.filter((_, i) => i % 2 === 0 || i > 14)
  const lag = behind(load, kept, now)
  if (lag === null) unknown.push('standbys')
  else hold('standby_behind', lag > (held('standby_behind') ? 5 : 10))

  if (!load.archiveKnown) unknown.push('archiving')
  else if (load.archive !== null) {
    hold(
      'archiving_behind',
      load.archive.failing || load.archive.files > (held('archiving_behind') ? 49 : 100),
    )
  }
  if (load.connections === null) unknown.push('connections')
  else hold('connections_used', load.connections > (held('connections_used') ? 69 : 80))

  const resting = state.slowUntil !== null && now < state.slowUntil
  hold('slower_than_before', resting)
  return {
    ...state,
    holds,
    unknown,
    positions: kept,
    slowUntil: resting ? state.slowUntil : null,
  }
}

/** How long the run gives the worker back while a measurement holds it. */
export const holdFor = (state: PaceState): number =>
  Math.min(30_000, PACE.holdMs * 2 ** Math.min(state.held, 4))

/** With something unknown the run goes on in its smallest pieces. */
export const nextSize = (state: PaceState, smallest: number): number =>
  clamp(state.unknown.length > 0 ? Math.min(state.size, smallest) : state.size, 1)

const numbers = (value: JsonValue | undefined): number[] =>
  Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number') : []

/** The state as the last slice wrote it down; what does not read starts anew. */
export function paceFrom(stored: JsonValue | undefined): PaceState {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return START
  const o = stored as JsonObject
  const number = (key: string, otherwise: number) =>
    typeof o[key] === 'number' ? (o[key] as number) : otherwise
  const texts = (key: string) =>
    Array.isArray(o[key]) ? (o[key] as JsonValue[]).filter((v) => typeof v === 'string') : []
  return {
    size: number('size', PACE.start),
    first: numbers(o['first']),
    recent: numbers(o['recent']),
    fastest: typeof o['fastest'] === 'number' ? o['fastest'] : null,
    refused: number('refused', 0),
    idleMs: number('idleMs', 0),
    holds: texts('holds').filter((h): h is HoldReason =>
      (HOLD_REASONS as readonly string[]).includes(h),
    ),
    held: number('held', 0),
    unknown: texts('unknown'),
    positions: (Array.isArray(o['positions']) ? o['positions'] : []).flatMap((p) =>
      Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'string' && /^\d+$/.test(p[1])
        ? [[p[0], p[1]] as const]
        : [],
    ),
    slowUntil: typeof o['slowUntil'] === 'number' ? o['slowUntil'] : null,
  }
}
