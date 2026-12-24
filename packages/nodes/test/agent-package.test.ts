import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NODE_PROTOCOL_LIMITS } from '@exponetdb/contracts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentSetup, loadAgentPackage, setupCommand } from '../src/index.ts'

/** The release a Control Plane offers, read from its image (ADR-0042 §3). */

const PIECE = NODE_PROTOCOL_LIMITS.packagePieceBytes
const hex = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const program = randomBytes(PIECE + 3)
const empty = Buffer.alloc(0)

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'exdb-agent-package-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const manifest = Buffer.from(
  JSON.stringify({
    version: '1.3.0',
    commit: 'c'.repeat(40),
    protocolMajors: [1],
    architectures: {
      arm64: { sha256: 'a2'.repeat(32), files: [] },
      amd64: {
        sha256: 'a1'.repeat(32),
        files: [program, empty].map((f) => ({ path: 'x', sha256: hex(f), size: f.length })),
      },
    },
  }),
)

async function release(content = manifest): Promise<void> {
  await mkdir(join(dir, 'files'))
  await writeFile(join(dir, 'manifest.json'), content)
  await writeFile(join(dir, 'manifest.json.sig'), 'signature')
  for (const f of [program, empty]) {
    await writeFile(join(dir, 'files', hex(f)), f)
  }
}

describe('the agent release of the image', () => {
  it('is none when the image carries none, and an error when it is damaged', async () => {
    expect(await loadAgentPackage(join(dir, 'absent'))).toBeUndefined()
    await release()
    await rm(join(dir, 'manifest.json.sig'))
    await expect(loadAgentPackage(dir)).rejects.toThrow('signature is missing')
    for (const damaged of [
      '{',
      '[]',
      '{"version":"1.3.0"}',
      '{"version":1,"commit":"c","protocolMajors":[1],"architectures":{}}',
      '{"version":"1.3.0","commit":"c","architectures":{}}',
      '{"version":"1.3.0","commit":"c","protocolMajors":[1],"architectures":{}}',
      '{"version":"1.3.0","commit":"c","protocolMajors":[1],"architectures":{"amd64":{"files":[]}}}',
      ...['null', '""', '1', `"${'A1'.repeat(32)}"`, `"${'a1'.repeat(32)}\\n"`].map(
        (digest) =>
          `{"version":"1.3.0","commit":"c","protocolMajors":[1],"architectures":{"amd64":{"files":[],"sha256":${digest}}}}`,
      ),
    ]) {
      await writeFile(join(dir, 'manifest.json'), damaged)
      await writeFile(join(dir, 'manifest.json.sig'), 'signature')
      await expect(loadAgentPackage(dir), damaged).rejects.toThrow('agent package')
    }
    await writeFile(join(dir, 'manifest.json'), Buffer.alloc(64 * 1024 + 1, 32))
    await expect(loadAgentPackage(dir)).rejects.toThrow('larger than allowed')
  })

  it('serves its own parts in pieces and nothing else', async () => {
    await release()
    const p = await loadAgentPackage(dir)
    if (p === undefined) throw new Error('no release')
    expect(p.version).toBe('1.3.0')
    expect(p.manifestDigest).toBe(`sha256:${hex(manifest)}`)
    expect(p.download).toEqual({
      amd64: 'a1'.repeat(32),
      arm64: 'a2'.repeat(32),
      manifest: hex(manifest),
      signature: hex(Buffer.from('signature')),
    })
    const bytes = (r: { data: string } | undefined) => Buffer.from(r?.data ?? '!', 'base64url')

    const whole = await p.read({ part: 'manifest', digest: p.manifestDigest, offset: 0 })
    expect(bytes(whole).equals(manifest)).toBe(true)
    const signature = await p.read({ part: 'signature', digest: p.manifestDigest, offset: 0 })
    expect(bytes(signature).toString()).toBe('signature')

    const digest = `sha256:${hex(program)}`
    const first = await p.read({ part: 'file', digest, offset: 0 })
    const second = await p.read({ part: 'file', digest, offset: PIECE })
    expect(first?.size).toBe(program.length)
    expect(bytes(first).length).toBe(PIECE)
    expect(Buffer.concat([bytes(first), bytes(second)]).equals(program)).toBe(true)
    expect(await p.read({ part: 'file', digest, offset: program.length })).toMatchObject({
      data: '',
    })
    expect(await p.read({ part: 'file', digest: `sha256:${hex(empty)}`, offset: 0 })).toEqual({
      size: 0,
      data: '',
    })

    const other = `sha256:${'0'.repeat(64)}`
    expect(await p.read({ part: 'file', digest, offset: program.length + 1 })).toBeUndefined()
    expect(await p.read({ part: 'file', digest: other, offset: 0 })).toBeUndefined()
    expect(await p.read({ part: 'manifest', digest: other, offset: 0 })).toBeUndefined()
    expect(await p.read({ part: 'signature', digest: other, offset: 0 })).toBeUndefined()
    // The manifest is not a file of the release.
    expect(await p.read({ part: 'file', digest: p.manifestDigest, offset: 0 })).toBeUndefined()
  })

  it.each([
    ['amd64', 'arm64'],
    ['arm64', 'amd64'],
  ])('serves updates with %s alone, held to the same checks', async (listed, absent) => {
    const files = [program, empty].map((f) => ({ path: 'x', sha256: hex(f), size: f.length }))
    const content = Buffer.from(
      JSON.stringify({
        version: '1.3.0',
        commit: 'c'.repeat(40),
        protocolMajors: [1],
        architectures: { [listed]: { sha256: 'a1'.repeat(32), files } },
      }),
    )
    await release(content)
    const p = await loadAgentPackage(dir)
    if (p === undefined) throw new Error('no release')
    expect(p.download).toMatchObject({ [listed]: 'a1'.repeat(32), [absent]: null })
    expect(p.manifestDigest).toBe(`sha256:${hex(content)}`)
    const part = { part: 'file', digest: `sha256:${hex(program)}`, offset: 0 } as const
    expect((await p.read(part))?.size).toBe(program.length)
    // Only the line for a new server needs both.
    expect(await agentSetup(async () => p)).toEqual({
      state: 'incomplete',
      version: '1.3.0',
      command: null,
    })
    expect(() => setupCommand(p)).toThrow('cannot be named')

    await truncate(join(dir, 'files', hex(program)), PIECE + 1)
    await expect(loadAgentPackage(dir)).rejects.toThrow('missing or has another size')
    await writeFile(join(dir, 'files', hex(program)), program)
    await rm(join(dir, 'manifest.json.sig'))
    await expect(loadAgentPackage(dir)).rejects.toThrow('signature is missing')
  })

  it('never serves a part it cannot read whole', async () => {
    await release()
    const p = await loadAgentPackage(dir)
    const digest = `sha256:${hex(program)}`
    await truncate(join(dir, 'files', hex(program)), PIECE + 1)
    await expect(p?.read({ part: 'file', digest, offset: PIECE })).rejects.toThrow('shorter')
    await expect(loadAgentPackage(dir)).rejects.toThrow('missing or has another size')
    await rm(join(dir, 'files', hex(program)))
    await expect(p?.read({ part: 'file', digest, offset: 0 })).rejects.toThrow('missing')
    await expect(loadAgentPackage(dir)).rejects.toThrow('missing or has another size')
  })
})
