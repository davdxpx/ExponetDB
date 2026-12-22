import type { InstallationId } from '@exponetdb/kernel'
import {
  canonicalize,
  encodeUtf8,
  InvariantError,
  isJsonObject,
  parseJson,
  toJsonValue,
} from '@exponetdb/kernel'
import { AC1_HASH } from '../chain.ts'
import type { CheckpointDocument } from '../checkpoints.ts'

/** Canonical bytes of a checkpoint document and its object key. */
export function checkpointBytes(document: CheckpointDocument): Uint8Array {
  const json = toJsonValue(document)
  const text = json.ok ? canonicalize(json.value) : undefined
  if (text === undefined || !text.ok) {
    throw new InvariantError('checkpoint documents are JSON')
  }
  return encodeUtf8(`${text.value}\n`)
}

export function checkpointKey(
  document: Pick<CheckpointDocument, 'installationId' | 'seq'>,
  prefix = '',
): string {
  return `${checkpointFolder(document.installationId, prefix)}${String(document.seq).padStart(20, '0')}.json`
}

/** Where the checkpoints of an installation are, with a trailing slash. */
export function checkpointFolder(installationId: InstallationId, prefix = ''): string {
  const base = `${installationId}/audit-checkpoints/`
  return prefix.length === 0 ? base : `${prefix.replace(/\/+$/, '')}/${base}`
}

/** The sequence a file name in that folder stands for; anything else there is no checkpoint. */
export function checkpointSeqOf(name: string): number | undefined {
  const digits = /^([0-9]{20})\.json$/.exec(name)?.[1]
  const seq = digits === undefined ? 0 : Number(digits)
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : undefined
}

/** A checkpoint document has a few hundred bytes; more is not one, and is not read further. */
export const CHECKPOINT_BYTES_LIMIT = 4096

/** What a stored copy states, or undefined when it is not the checkpoint its name says. */
export function parseCheckpointCopy(
  bytes: Uint8Array,
  installationId: InstallationId,
  seq: number,
): { readonly hash: string; readonly createdAt: Date } | undefined {
  if (bytes.length > CHECKPOINT_BYTES_LIMIT) return undefined
  const json = parseJson(new TextDecoder().decode(bytes))
  if (!json.ok || !isJsonObject(json.value)) return undefined
  const { format, installationId: installation, seq: stated, hash, createdAt } = json.value
  const at = new Date(typeof createdAt === 'string' ? createdAt : Number.NaN)
  return format === 'exponetdb.audit-checkpoint/v1' &&
    installation === installationId &&
    stated === seq &&
    typeof hash === 'string' &&
    AC1_HASH.test(hash) &&
    !Number.isNaN(at.getTime())
    ? { hash, createdAt: at }
    : undefined
}

/**
 * Whether a copy already in the sink anchors the same event. After a restore of the Control Store
 * the same checkpoint can be made again at another time: it is exported, not a conflict.
 */
export function anchorsSame(existing: Uint8Array, document: CheckpointDocument): boolean {
  return (
    parseCheckpointCopy(existing, document.installationId, document.seq)?.hash === document.hash
  )
}
