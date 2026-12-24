/**
 * Whether a standby follows the primary the registry names (ADR-0043 §7), from
 * what both servers last said of themselves (`replication.inspect@1`). "Streaming"
 * alone does not say from whom. The system identifier needs no comparison here: the
 * node agent refuses the question for a server that has another one.
 *
 * Two answers are never of one moment, and the clocks of two hosts differ. So their
 * order is taken from the Control Store's own clock: an answer that had arrived before
 * the other server was asked is the older one, and nothing else is.
 *
 * `failed` means that the WAL comes from somewhere else, or that the primary was put back
 * to an earlier state. A standby that is behind, waits, is paused or still streams an
 * earlier timeline can follow all the same: `unknown`. `yes` is about where the standby
 * reads from and never proves that both have the same data.
 */

/** An answer further away than this says nothing about the other. */
export const COMPARABLE_MS = 10 * 60_000
/** A standby stops replaying, or does not start, when one of these is lower than on its primary. */
const NEEDED = {
  max_connections: 'maxConnections',
  max_worker_processes: 'maxWorkerProcesses',
  max_wal_senders: 'maxWalSenders',
  max_prepared_transactions: 'maxPreparedTransactions',
  max_locks_per_transaction: 'maxLocksPerTransaction',
} as const
export type StandbySetting = keyof typeof NEEDED

/**
 * A stored answer: what `NodeCapReplicationInspectResult` guarantees and is read here, with
 * the three times. All are UTC in one fixed format, so they compare as text.
 */
export interface ReplicationAnswer {
  /** When the server was read, by its own clock; for people, and never later than it arrived. */
  readonly observedAt: string
  /** The Control Store's clock: the server was read between these two. */
  readonly askedAt: string
  readonly arrivedAt: string
  readonly role: 'primary' | 'standby'
  readonly timeline: number
  readonly positionLsn: string | null
  readonly standby: {
    readonly receiver: { readonly status: string; readonly slot: string | null } | null
    readonly replayPaused: boolean
    readonly lagBytes: number | null
    readonly lagMilliseconds: number | null
  } | null
  readonly followers: readonly { readonly slot: string | null; readonly state: string | null }[]
  readonly slots: readonly {
    readonly name: string
    readonly physical: boolean
    readonly active: boolean
    readonly walStatus: string | null
  }[]
  readonly slotsTotal: number
  readonly settings: Readonly<Record<(typeof NEEDED)[StandbySetting], number>>
}

export type Check = 'passed' | 'failed' | 'unknown'

export interface FollowsComparison {
  readonly follows: 'yes' | 'no' | 'unknown'
  /** When the primary was read; null when its last answer cannot be compared. */
  readonly primaryObservedAt: string | null
  readonly timeline: Check
  readonly slot: Check
  readonly replay: Check
  /** Settings lower than on the primary; null when they were not compared. */
  readonly lowerSettings: StandbySetting[] | null
}

/** An LSN as a number, or null for anything else. */
function position(answer: ReplicationAnswer | undefined): bigint | null {
  const m = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/.exec(answer?.positionLsn ?? '')
  return m === null ? null : (BigInt(`0x${m[1]}`) << 32n) + BigInt(`0x${m[2]}`)
}

/** `a` was read before `b`, for certain. */
const before = (a: ReplicationAnswer, b: ReplicationAnswer) => a.arrivedAt <= b.askedAt
/** Even their furthest moments are close. */
const near = (a: ReplicationAnswer, b: ReplicationAnswer) =>
  Math.max(
    Date.parse(b.arrivedAt) - Date.parse(a.askedAt),
    Date.parse(a.arrivedAt) - Date.parse(b.askedAt),
  ) <= COMPARABLE_MS
const slotOf = (standby: ReplicationAnswer) =>
  standby.standby?.receiver?.status === 'streaming' ? standby.standby.receiver.slot : null

/** Both lists are the last answers of a server, the one asked last first. */
export function compareStandby(
  primary: readonly ReplicationAnswer[],
  standby: readonly ReplicationAnswer[],
): FollowsComparison {
  const now = standby[0]
  // What the standby says of itself alone. The rest needs the primary's last word, not an earlier one.
  const streams = now?.role === 'standby' && now.standby?.receiver?.status === 'streaming'
  const source = primary[0]
  if (now === undefined || source?.role !== 'primary' || !near(source, now)) {
    return {
      follows: now === undefined || streams ? 'unknown' : 'no',
      primaryObservedAt: null,
      timeline: 'unknown',
      slot: 'unknown',
      replay: 'unknown',
      lowerSettings: null,
    }
  }
  const history = {
    now,
    primary: primary.filter(
      (p) => p.role === 'primary' && p.timeline === now.timeline && near(p, now),
    ),
    standby: standby
      .slice(1)
      .filter((s) => s.role === 'standby' && s.timeline === now.timeline && near(s, now)),
  }
  // A primary streams its earlier timelines too, up to where it left them: a lower one proves nothing.
  const timeline: Check = source.timeline === now.timeline ? 'passed' : 'unknown'
  const slot = slotCheck(source, history)
  const replay = replayCheck(history)
  const checks = [timeline, slot, replay]
  return {
    follows:
      !streams || checks.includes('failed') ? 'no' : checks.includes('unknown') ? 'unknown' : 'yes',
    primaryObservedAt: source.observedAt,
    timeline,
    slot,
    replay,
    lowerSettings: (Object.keys(NEEDED) as StandbySetting[]).filter(
      (name) => now.settings[NEEDED[name]] < source.settings[NEEDED[name]],
    ),
  }
}

/** What was said within reach of the standby's last answer, all on its timeline. */
interface History {
  readonly now: ReplicationAnswer
  readonly primary: readonly ReplicationAnswer[]
  /** The standby's answers before the last one. */
  readonly standby: readonly ReplicationAnswer[]
}

function slotCheck(primary: ReplicationAnswer, { now, standby }: History): Check {
  const name = slotOf(now)
  // Without a slot the primary names nobody who could be this standby.
  if (name === null) return 'unknown'
  const slot = primary.slots.find((s) => s.name === name)
  if (slot?.physical === true && slot.active) {
    return primary.followers.some((f) => f.slot === name && f.state === 'streaming')
      ? 'passed'
      : 'unknown'
  }
  // It is there and nobody is connected now, or the list was cut.
  if (slot === undefined ? primary.slotsTotal > primary.slots.length : slot.physical)
    return 'unknown'
  // The slot may have been made since. Not when the standby streamed through it before the
  // primary was read, too (unless somebody dropped it and made it again within these minutes).
  return before(primary, now) && standby.some((s) => slotOf(s) === name && before(s, primary))
    ? 'failed'
    : 'unknown'
}

function replayCheck({ now, primary, standby }: History): Check {
  const here = position(now)
  if (here === null) return 'unknown'
  // It had more than the primary had written later: from another server, or from this primary
  // before it was put back.
  const ahead = (s: ReplicationAnswer) =>
    primary.some((p) => before(s, p) && isBeyond(position(s), position(p)))
  if (ahead(now)) return 'failed'
  // It was so once: somebody may have built it anew since, or this primary has caught up.
  if (standby.some(ahead)) return 'unknown'
  const written = position(primary.find((p) => before(p, now)))
  if (written !== null && here >= written) return 'passed'
  // Behind: it follows if it got further, and nobody stopped it since.
  const replayed = position(standby.find((s) => before(s, now)))
  return isBeyond(here, replayed) && now.standby?.replayPaused === false ? 'passed' : 'unknown'
}

const isBeyond = (a: bigint | null, b: bigint | null) => a !== null && b !== null && a > b
