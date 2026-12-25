import type { ArchivingRead } from '@exponetdb/postgres'
import type { ArchivingSample, ReadSample } from './reducer.ts'

/**
 * How often one server is asked for its waiting files. The list grows with a backlog (60 ms at
 * 20,000 files), and all databases of a server give the same answer.
 */
export const ARCHIVING_EVERY_MS = 60_000
/** An answer counts this long when later reads fail: one slow read must not end a warning. */
export const ARCHIVING_KEEP_MS = 180_000

interface Remembered {
  /** A read is under way: whoever comes meanwhile does not start another. */
  reading: boolean
  /** When a target last failed to read. Grants and locks are per database: another one may try. */
  readonly failed: Map<string, number>
  good?: { readonly at: number; readonly value: ArchivingRead }
  error?: Extract<ReadSample<ArchivingRead>, { status: 'failed' }>
}

/** What is known of the archiving of each cluster, between the samples of one worker. */
export class ArchivingMemory {
  readonly #clusters = new Map<string, Remembered>()
  readonly #now: () => number

  constructor(now: () => number = () => performance.now()) {
    this.#now = now
  }

  /** The answer for a sample: the one at hand, or a new read when that is due. */
  async sample(
    clusterId: string,
    targetId: string,
    read: () => Promise<ReadSample<ArchivingRead>>,
  ): Promise<ArchivingSample | undefined> {
    let known = this.#clusters.get(clusterId)
    if (known === undefined) {
      known = { reading: false, failed: new Map() }
      this.#clusters.set(clusterId, known)
    }
    const within = (at: number | undefined, ms: number) => at !== undefined && this.#now() - at < ms
    if (
      !known.reading &&
      !within(known.good?.at, ARCHIVING_EVERY_MS) &&
      !within(known.failed.get(targetId), ARCHIVING_EVERY_MS)
    ) {
      known.reading = true
      try {
        const found = await read()
        if (found.status === 'ok') {
          known.good = { at: this.#now(), value: found.value }
          known.failed.clear()
        } else if (found.status === 'failed') {
          known.failed.set(targetId, this.#now())
          known.error = found
        }
      } finally {
        known.reading = false
      }
    }
    const { good, error } = known
    if (good !== undefined && within(good.at, ARCHIVING_KEEP_MS)) {
      const ageSeconds = Math.round((this.#now() - good.at) / 1000)
      return { status: 'ok', value: good.value, ageSeconds }
    }
    return error === undefined ? undefined : { ...error, ageSeconds: 0 }
  }
}
