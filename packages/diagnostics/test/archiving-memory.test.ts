import type { ArchivingRead } from '@exponetdb/postgres'
import { describe, expect, it, vi } from 'vitest'
import { ArchivingMemory } from '../src/index.ts'

/** What a worker remembers of a server's archiving (health.md §3.1), with a clock of the test. */
const value = { active: true, waitingFiles: 3, stalledSeconds: 700 } as ArchivingRead
const good = { status: 'ok', value } as const
const failed = { status: 'failed', errorClass: 'statement_timeout' } as const

function world() {
  const clock = { ms: 0 }
  const memory = new ArchivingMemory(() => clock.ms)
  const read = vi.fn(async (): Promise<typeof good | typeof failed> => good)
  return { clock, read, ask: (target = 'a', cluster = 'c') => memory.sample(cluster, target, read) }
}

describe('ArchivingMemory', () => {
  it('asks a cluster once a minute, whichever of its databases comes', async () => {
    const { clock, read, ask } = world()
    expect(await ask('a')).toEqual({ ...good, ageSeconds: 0 })
    clock.ms = 59_000
    expect(await ask('b')).toEqual({ ...good, ageSeconds: 59 })
    expect(read).toHaveBeenCalledTimes(1)
    await ask('a', 'another cluster')
    expect(read).toHaveBeenCalledTimes(2)
    clock.ms = 60_000
    expect(await ask('b')).toEqual({ ...good, ageSeconds: 0 })
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('starts one read when eight databases come at once', async () => {
    const { read, ask } = world()
    const all = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((t) => ask(t)))
    expect(read).toHaveBeenCalledTimes(1)
    // The others do not wait for it and say nothing this time.
    expect(all.filter((s) => s !== undefined)).toHaveLength(1)
  })

  it('keeps the last answer through failed reads for three minutes, then it is not known', async () => {
    const { clock, read, ask } = world()
    await ask()
    read.mockResolvedValue(failed)
    clock.ms = 60_000
    expect(await ask()).toEqual({ ...good, ageSeconds: 60 })
    clock.ms = 179_000
    expect(await ask()).toMatchObject({ status: 'ok', ageSeconds: 179 })
    clock.ms = 180_000
    expect(await ask()).toMatchObject({ status: 'failed' })
  })

  it('lets another database try after a failure, and the same one only a minute later', async () => {
    const { clock, read, ask } = world()
    read.mockResolvedValueOnce(failed)
    expect(await ask('a')).toMatchObject({ status: 'failed' })
    clock.ms = 15_000
    expect(await ask('a')).toMatchObject({ status: 'failed' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(await ask('b')).toMatchObject({ status: 'ok' })
    expect(await ask('a')).toMatchObject({ status: 'ok' })
    expect(read).toHaveBeenCalledTimes(2)
  })
})
