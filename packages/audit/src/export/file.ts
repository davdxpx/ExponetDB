import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CheckpointArchive, CheckpointDocument, ExportedCheckpoint } from '../checkpoints.ts'
import {
  anchorsSame,
  CHECKPOINT_BYTES_LIMIT,
  checkpointBytes,
  checkpointFolder,
  checkpointKey,
  checkpointSeqOf,
} from './document.ts'
import { CheckpointExportError } from './error.ts'

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
const failure = (error: unknown): CheckpointExportError => {
  const code = codeOf(error)
  return new CheckpointExportError(typeof code === 'string' ? code : 'io')
}

/** The first bytes of a file, one more than a checkpoint may have. */
async function readBounded(path: string): Promise<Uint8Array> {
  const file = await open(path, 'r')
  try {
    const buffer = new Uint8Array(CHECKPOINT_BYTES_LIMIT + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

/**
 * Writes checkpoints as files under a directory. Off-host only when the
 * directory is a mount of another host or an append-only store; otherwise a
 * development and test sink. Never overwrites a different checkpoint. A file appears under its name
 * only when it is complete, by a hard link, which the file system must support.
 */
export function fileCheckpointExporter(directory: string): CheckpointArchive {
  return {
    sink: 'file',
    async export(document: CheckpointDocument): Promise<ExportedCheckpoint> {
      const key = checkpointKey(document)
      const path = join(directory, key)
      const partial = join(dirname(path), `.${randomUUID()}.partial`)
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        try {
          const file = await open(partial, 'wx', 0o600)
          try {
            await file.writeFile(checkpointBytes(document))
            await file.sync()
          } finally {
            await file.close()
          }
          await link(partial, path)
          // The name must survive a power loss as well: a recorded export is never made again.
          const folder = await open(dirname(path), 'r')
          try {
            await folder.sync()
          } finally {
            await folder.close()
          }
        } finally {
          await rm(partial, { force: true })
        }
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw failure(error)
        const existing = await readBounded(path).catch((e: unknown) => {
          throw failure(e)
        })
        if (!anchorsSame(existing, document)) throw new CheckpointExportError('conflict')
      }
      return { location: `file:${key}` }
    },
    locationOf: (installationId, seq) => `file:${checkpointKey({ installationId, seq })}`,
    async list(installationId) {
      try {
        // The directory itself must be there: a mount that is gone is not an empty archive.
        await readdir(directory)
        const names = await readdir(join(directory, checkpointFolder(installationId))).catch(
          (error: unknown) => {
            if (codeOf(error) === 'ENOENT') return []
            throw error
          },
        )
        return names.flatMap((n) => checkpointSeqOf(n) ?? []).sort((a, b) => a - b)
      } catch (error) {
        throw failure(error)
      }
    },
    async read(installationId, seq) {
      try {
        return await readBounded(join(directory, checkpointKey({ installationId, seq })))
      } catch (error) {
        throw failure(error)
      }
    },
  }
}
