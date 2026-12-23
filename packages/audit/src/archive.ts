import type { ControlStore } from '@exponetdb/control-store'
import type { InstallationId } from '@exponetdb/kernel'
import { type AcceptedGap, type CheckpointArchive, inAcceptedGap } from './checkpoints.ts'
import { parseCheckpointCopy } from './export/document.ts'
import { CheckpointExportError } from './export/error.ts'
import { AUDIT_RETENTION_MIN_DAYS } from './retention.ts'

/**
 * Compares the chain with the checkpoint copies outside the database (audit.md
 * §4.5). `verifyAuditChain` proves that the stored chain is consistent in
 * itself; only the copies prove that it is still the chain that was written:
 * whoever can bypass the database's own controls can rewrite or shorten the
 * chain, its checkpoints and the record of their export together.
 *
 * Each copy must match the hash of its event. A copy older than the oldest
 * event is covered by the retention boundary `verifyAuditChain` checks, but only
 * when it is old enough for a purge at all: a younger one has lost its event. Of the
 * newest exports the database recorded, each copy must still be there; older
 * ones may have reached the end of the storage's own retention.
 *
 * Give it the store, never a snapshot taken before: a checkpoint exported
 * meanwhile would look like a lost event.
 */
export type ArchiveVerification =
  | {
      readonly ok: true
      readonly copies: number
      readonly compared: number
      /** Copies that do not match and lie in a gap the operator accepted. */
      readonly inAcceptedGap: number
      readonly beforeRetention: number
    }
  | {
      readonly ok: false
      readonly firstFailingSeq: number
      readonly reason: 'checkpoint_mismatch' | 'checkpoint_copy_missing'
      readonly detail: ArchiveMismatch
      /** The copies that differ or are missing, the first `FAILING_NAMED` in order. */
      readonly failingSeqs: readonly number[]
    }

export type ArchiveMismatch = 'event_missing' | 'hash_differs' | 'copy_invalid' | 'copy_missing'

export interface ArchiveOptions {
  /** Compare only this many of the newest copies; absent: all of them. */
  readonly newest?: number
  readonly acceptedGaps?: readonly AcceptedGap[]
  readonly signal?: AbortSignal
  /** Told of every copy that held: it matches, or lies in an accepted gap or before retention. */
  readonly onHeld?: (seq: number) => void
}

/** Two days of hourly checkpoints. */
export const RECENT_COPIES = 48
/** More differences than this are not looked for: a rewritten chain differs in every later copy. */
export const FAILING_NAMED = 8
const BATCH = 200
const PARALLEL_READS = 8
/** No purge reaches a younger copy; a month of slack for a checkpoint made later than its event. */
const PURGEABLE_AFTER_MS = (AUDIT_RETENTION_MIN_DAYS - 30) * 86_400_000

type Copy = ReturnType<typeof parseCheckpointCopy>

async function readAll(
  archive: CheckpointArchive,
  installationId: InstallationId,
  seqs: readonly number[],
  signal: AbortSignal | undefined,
): Promise<Map<number, Copy>> {
  const out = new Map<number, Copy>()
  // One failed read among thousands is tried once more before the whole check fails.
  const read = (seq: number) =>
    archive.read(installationId, seq, signal).catch((error: unknown) => {
      if (!(error instanceof CheckpointExportError)) throw error
      return archive.read(installationId, seq, signal)
    })
  for (let i = 0; i < seqs.length; i += PARALLEL_READS) {
    signal?.throwIfAborted()
    await Promise.all(
      seqs.slice(i, i + PARALLEL_READS).map(async (seq) => {
        out.set(seq, parseCheckpointCopy(await read(seq), installationId, seq))
      }),
    )
  }
  return out
}

export async function verifyAgainstArchive(
  store: ControlStore,
  installationId: InstallationId,
  archive: CheckpointArchive,
  options: ArchiveOptions = {},
): Promise<ArchiveVerification> {
  const gaps = options.acceptedGaps ?? []
  // Read before the list: a copy is written before its export is recorded.
  const { rows: exports } = await store.query(
    'audit.archive.recorded',
    `SELECT checkpoint_seq, location FROM audit.checkpoint_exports
      WHERE sink = $1 ORDER BY checkpoint_seq DESC LIMIT $2`,
    [archive.sink, RECENT_COPIES],
  )
  const { rows: anywhere } = await store.query(
    'audit.archive.last_export',
    'SELECT max(checkpoint_seq) AS seq FROM audit.checkpoint_exports',
  )
  const lastExport = anywhere[0]?.intOrNull('seq') ?? null
  const listed = await archive.list(installationId, options.signal)
  if (listed.length === 0 && lastExport !== null) {
    // Exports were made, here or to another place, and this one holds none of them: a changed
    // bucket, folder or installation id, or an emptied storage. It proves nothing.
    return {
      ok: false,
      firstFailingSeq: lastExport,
      reason: 'checkpoint_copy_missing',
      detail: 'copy_missing',
      failingSeqs: [lastExport],
    }
  }
  const copies = options.newest === undefined ? listed : listed.slice(-options.newest)
  const purgeableBefore = Date.now() - PURGEABLE_AFTER_MS
  let compared = 0
  let accepted = 0
  let beforeRetention = 0
  const differ: { readonly seq: number; readonly detail: ArchiveMismatch }[] = []
  for (let i = 0; i < copies.length && differ.length < FAILING_NAMED; i += BATCH) {
    const seqs = copies.slice(i, i + BATCH)
    const stated = await readAll(archive, installationId, seqs, options.signal)
    const { rows } = await store.query(
      'audit.archive.events',
      `SELECT s.seq, a.hash, (SELECT min(seq) FROM audit.audit_events) AS oldest
         FROM unnest($1::bigint[]) AS s(seq) LEFT JOIN audit.audit_events a ON a.seq = s.seq
        ORDER BY s.seq`,
      [seqs],
    )
    for (const row of rows) {
      const seq = row.int('seq')
      const oldest = row.intOrNull('oldest')
      const copy = stated.get(seq)
      if (
        oldest !== null &&
        seq < oldest &&
        copy !== undefined &&
        copy.createdAt.getTime() < purgeableBefore
      ) {
        beforeRetention += 1
        options.onHeld?.(seq)
        continue
      }
      const hash = row.textOrNull('hash')
      if (copy !== undefined && copy.hash === hash) {
        compared += 1
        options.onHeld?.(seq)
      } else if (inAcceptedGap(gaps, seq)) {
        accepted += 1
        options.onHeld?.(seq)
      } else if (differ.length < FAILING_NAMED) {
        differ.push({
          seq,
          detail:
            hash === null ? 'event_missing' : copy === undefined ? 'copy_invalid' : 'hash_differs',
        })
      }
    }
  }
  const [first] = differ
  if (first !== undefined) {
    return {
      ok: false,
      firstFailingSeq: first.seq,
      reason: 'checkpoint_mismatch',
      detail: first.detail,
      failingSeqs: differ.map((d) => d.seq),
    }
  }
  const present = new Set(listed)
  const missing = exports
    // An export to an earlier folder of the same bucket is not looked for here.
    .filter(
      (r) => r.text('location') === archive.locationOf(installationId, r.int('checkpoint_seq')),
    )
    .map((r) => r.int('checkpoint_seq'))
    .filter((seq) => !present.has(seq) && !inAcceptedGap(gaps, seq))
  if (missing.length > 0) {
    return {
      ok: false,
      failingSeqs: missing.toSorted((a, b) => a - b).slice(0, FAILING_NAMED),
      firstFailingSeq: Math.min(...missing),
      reason: 'checkpoint_copy_missing',
      detail: 'copy_missing',
    }
  }
  return {
    ok: true,
    copies: listed.length,
    compared,
    inAcceptedGap: accepted,
    beforeRetention,
  }
}
