import { type Queryable, readMarks, setMark, settleMarks } from '@exponetdb/control-store'
import type { ArchiveVerification } from './archive.ts'
import type { ChainFailureReason } from './verify.ts'

/**
 * Breaks a worker check found in the audit log, kept until a full check has looked at the place
 * and found it whole (audit.md §4.5). The outcome of a check is replaced by its next run, which
 * may fail to finish or may not look there again; neither says that the log is whole.
 *
 * - `chain`: the stored chain, settled by a full walk that passes and reaches the sequence.
 * - `copies`: the exported copies, settled by a full comparison in which that copy held.
 */
export type BreakScope = 'chain' | 'copies'
export type BreakFinder = 'incremental' | 'full'
export type CopiesBreakReason = Extract<ArchiveVerification, { readonly ok: false }>['reason']

export type FoundBreak =
  | {
      readonly scope: 'chain'
      readonly foundBy: BreakFinder
      readonly reason: Exclude<ChainFailureReason, 'empty_chain'>
      readonly seq: number
    }
  | {
      readonly scope: 'copies'
      readonly foundBy: BreakFinder
      readonly reason: CopiesBreakReason
      readonly seq: number
    }

export interface StandingBreak {
  readonly scope: BreakScope
  readonly foundBy: BreakFinder
  /** A reason of the check; a word this build does not know stays as it was recorded. */
  readonly reason: string
  /** The sequence of the event or copy. */
  readonly seq: number
  readonly foundAt: Date
  /** The last check that found it again. */
  readonly confirmedAt: Date
}

const PREFIX = 'audit_break.'
const NAME = /^audit_break\.(incremental|full)\.(chain|copies\.(?:mismatch|missing))\.(\d{1,16})$/
const KIND: Readonly<Record<CopiesBreakReason, string>> = {
  checkpoint_mismatch: 'mismatch',
  checkpoint_copy_missing: 'missing',
}

async function readStanding(q: Queryable): Promise<(StandingBreak & { readonly name: string })[]> {
  return (await readMarks(q, PREFIX)).flatMap((mark) => {
    const match = NAME.exec(mark.name)
    if (match === null) return []
    const foundBy: BreakFinder = match[1] === 'full' ? 'full' : 'incremental'
    return [
      {
        name: mark.name,
        scope: match[2] === 'chain' ? ('chain' as const) : ('copies' as const),
        foundBy,
        reason: mark.reason,
        seq: Number(match[3]),
        foundAt: mark.setAt,
        confirmedAt: mark.confirmedAt,
      },
    ]
  })
}

/** The breaks that stand, oldest first. */
export async function standingBreaks(q: Queryable): Promise<StandingBreak[]> {
  return (await readStanding(q)).map(({ name: _name, ...found }) => found)
}

/**
 * Records a break; since when it stands. A full check records each place on its own. The hourly
 * one only calls it, and its window moves, so while a break of the same scope and reason that it
 * found stands, it confirms that one instead of recording a second.
 */
export async function recordBreak(q: Queryable, found: FoundBreak): Promise<Date> {
  const kind = found.scope === 'chain' ? 'chain' : `copies.${KIND[found.reason]}`
  const same =
    found.foundBy === 'full'
      ? undefined
      : (await readStanding(q)).find((b) => b.name.startsWith(`${PREFIX}${found.foundBy}.${kind}.`))
  return setMark(q, same?.name ?? `${PREFIX}${found.foundBy}.${kind}.${found.seq}`, found.reason)
}

/**
 * Settles the chain breaks up to `lastSeq` after a full walk that passed, reached it and started
 * at `since`. A chain that ends before the place of a break was shortened, not repaired.
 */
export async function settleChainBreaks(
  q: Queryable,
  lastSeq: number,
  since: Date,
): Promise<number> {
  const names = (await readStanding(q))
    .filter((b) => b.scope === 'chain' && b.seq <= lastSeq)
    .map((b) => b.name)
  return settleMarks(q, names, since)
}

/**
 * Settles the copies breaks whose place held in a full comparison that started at `since`, both at
 * the database's clock; a break found later stays. A copy exported to this place since the break was
 * found was written from the log in question and proves nothing about it, so it settles nothing; a
 * sequence the operator accepted needs no copy.
 */
export async function settleCopiesBreaks(
  q: Queryable,
  place: {
    readonly sink: string
    readonly held: (seq: number) => boolean
    readonly accepted: (seq: number) => boolean
  },
  since: Date,
): Promise<number> {
  const names: string[] = []
  for (const b of await readStanding(q)) {
    if (b.scope !== 'copies') continue
    if (
      place.accepted(b.seq) ||
      (place.held(b.seq) && (await exportedBefore(q, place.sink, b.seq, b.foundAt)))
    ) {
      names.push(b.name)
    }
  }
  return settleMarks(q, names, since)
}

async function exportedBefore(
  q: Queryable,
  sink: string,
  seq: number,
  time: Date,
): Promise<boolean> {
  const { rows } = await q.query(
    'audit.verify.exported_before',
    `SELECT EXISTS (SELECT FROM audit.checkpoint_exports
                     WHERE checkpoint_seq = $1 AND sink = $2 AND exported_at < $3::timestamptz) AS present`,
    [seq, sink, time.toISOString()],
  )
  return rows[0]?.bool('present') === true
}

/**
 * The first stored checkpoint whose hash is not its event's, or undefined. The walk over the
 * events does not read the checkpoints, except the one an incremental check starts from.
 */
export async function firstCheckpointMismatch(q: Queryable): Promise<number | undefined> {
  const { rows } = await q.query(
    'audit.verify.checkpoints',
    `SELECT min(c.seq) AS seq
       FROM audit.audit_chain_checkpoints c LEFT JOIN audit.audit_events e ON e.seq = c.seq
      WHERE c.seq >= (SELECT min(seq) FROM audit.audit_events)
        AND e.hash IS DISTINCT FROM c.hash`,
  )
  return rows[0]?.intOrNull('seq') ?? undefined
}
