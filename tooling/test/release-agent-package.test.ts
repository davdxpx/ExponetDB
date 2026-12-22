import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentVersion,
  attachPackage,
  packageFiles,
  packageState,
  readPackage,
} from '../release/agent-package.ts'
import { GitHub, type Release, type ReleaseAsset } from '../release/github.ts'

/** The package of a node agent release (versioning.md §8), against an in-memory GitHub. */

const TAG = 'node-agent@1.2.3'
const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')

let dir: string

function writePackage(content = 'x'): void {
  const [amd64 = '', arm64 = '', sbom = '', sums = ''] = packageFiles('1.2.3')
  const lines: string[] = []
  for (const name of [amd64, arm64, sbom]) {
    writeFileSync(join(dir, name), `${content} ${name}`)
    lines.push(`${sha256(`${content} ${name}`)}  ${name}\n`)
  }
  writeFileSync(join(dir, sums), lines.join(''))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exdb-agent-package-'))
  writePackage()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const release = (over: Partial<Release> = {}): Release => ({
  id: 5,
  tag_name: TAG,
  name: null,
  body: null,
  draft: false,
  prerelease: false,
  html_url: 'x',
  assets: [],
  ...over,
})

function fake(initial: Release, options: { failUploadOf?: string } = {}) {
  const assets: ReleaseAsset[] = [...(initial.assets ?? [])]
  const writes: string[] = []
  let id = 100
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname === '/repos/o/r/releases') {
      return new Response(JSON.stringify([{ ...initial, assets }]))
    }
    if (method === 'DELETE') {
      const i = assets.findIndex((a) => url.pathname === `/repos/o/r/releases/assets/${a.id}`)
      writes.push(`delete ${assets[i]?.name}`)
      assets.splice(i, 1)
      return new Response(null, { status: 204 })
    }
    if (method === 'POST' && url.host === 'uploads.github.com') {
      expect(url.pathname).toBe('/repos/o/r/releases/5/assets')
      const name = url.searchParams.get('name') ?? ''
      if (assets.some((a) => a.name === name)) return new Response('exists', { status: 422 })
      if (name === options.failUploadOf) return new Response('broken', { status: 502 })
      const body = init?.body as Uint8Array
      const asset = {
        id: id++,
        name,
        state: 'uploaded',
        size: body.length,
        digest: `sha256:${sha256(body)}`,
      }
      assets.push(asset)
      writes.push(`upload ${name}`)
      return new Response(JSON.stringify(asset), { status: 201 })
    }
    return new Response('unexpected', { status: 500 })
  }
  const gh = new GitHub({ token: 't', repository: 'o/r', fetch: fetchFn as typeof fetch })
  return { gh, assets, writes }
}

describe('which releases lack their package', () => {
  const complete = packageFiles('1.2.3').map((name, id) => ({
    id,
    name,
    state: 'uploaded',
    size: 1,
  }))

  it('builds only the newest published release and names the others', () => {
    const releases = [
      release({ tag_name: 'node-agent@1.2.11', draft: true }),
      release({ tag_name: 'node-agent@1.2.9' }),
      release({ tag_name: 'node-agent@1.2.10' }),
      release({ assets: complete }),
      release({ tag_name: 'cli@9.0.0' }),
      release({ tag_name: 'node-agent@0.8.0' }),
    ]
    expect(packageState(releases, () => true)).toEqual({
      due: 'node-agent@1.2.10',
      without: ['node-agent@1.2.9', 'node-agent@0.8.0'],
    })
  })

  it('names a newest release that cannot build a package instead of calling it complete', () => {
    expect(packageState([release()], () => false)).toEqual({ due: undefined, without: [TAG] })
    expect(packageState([], () => true)).toEqual({ due: undefined, without: [] })
  })

  it('counts a package only when every file is uploaded completely', () => {
    const all = () => true
    expect(packageState([release({ assets: complete })], all)).toEqual({
      due: undefined,
      without: [],
    })
    const broken = complete.map((a, i) => (i === 3 ? { ...a, state: 'starter' } : a))
    expect(packageState([release({ assets: broken })], all).due).toBe(TAG)
    expect(packageState([release({ assets: complete.slice(0, 3) })], all).due).toBe(TAG)
  })

  it('accepts only node agent release tags', () => {
    expect(agentVersion('node-agent@1.2.3-rc.1')).toBe('1.2.3-rc.1')
    for (const t of [
      'node-agent@1.2',
      'cli@1.2.3',
      'node-agent@1.2.3/../x',
      'node-agent@1.2.3\n',
    ]) {
      expect(agentVersion(t), t).toBeUndefined()
    }
  })
})

describe('reading a built package', () => {
  it('refuses a missing, an additional and a changed file', () => {
    expect(readPackage(dir, '1.2.3').size).toBe(4)
    writeFileSync(join(dir, 'extra'), '')
    expect(() => readPackage(dir, '1.2.3')).toThrow('extra')
    rmSync(join(dir, 'extra'))
    const [first = ''] = packageFiles('1.2.3')
    writeFileSync(join(dir, first), 'changed')
    expect(() => readPackage(dir, '1.2.3')).toThrow('does not match')
    rmSync(join(dir, first))
    expect(() => readPackage(dir, '1.2.3')).toThrow('expected')
    mkdirSync(join(dir, first))
    expect(() => readPackage(dir, '1.2.3')).toThrow()
  })
})

describe('attaching a package', () => {
  it('uploads every file, the checksums last', async () => {
    const f = fake(release())
    await attachPackage(f.gh, TAG, dir)
    expect(f.writes).toEqual(packageFiles('1.2.3').map((n) => `upload ${n}`))
  })

  it('finishes an upload that broke off, without touching complete files', async () => {
    const [, arm64 = ''] = packageFiles('1.2.3')
    const broken = fake(release(), { failUploadOf: arm64 })
    await expect(attachPackage(broken.gh, TAG, dir)).rejects.toThrow('502')
    expect(broken.assets).toHaveLength(1)
    const again = fake(
      release({ assets: [...broken.assets, { id: 7, name: arm64, state: 'starter', size: 0 }] }),
    )
    await attachPackage(again.gh, TAG, dir)
    expect(again.writes).toEqual([
      `delete ${arm64}`,
      ...packageFiles('1.2.3')
        .slice(1)
        .map((n) => `upload ${n}`),
    ])
  })

  it('never replaces an attached file: other content stops before any write', async () => {
    const [, , , sums = ''] = packageFiles('1.2.3')
    const other = { id: 7, name: sums, state: 'uploaded', size: 1, digest: 'sha256:00' }
    const f = fake(release({ assets: [other] }))
    await expect(attachPackage(f.gh, TAG, dir)).rejects.toThrow('never replaced')
    expect(f.writes).toEqual([])
  })

  it('checks without writing when asked to', async () => {
    const f = fake(release())
    expect(await attachPackage(f.gh, TAG, dir, true)).toEqual(
      packageFiles('1.2.3').map((n) => `${n}: to attach`),
    )
    expect(f.writes).toEqual([])
  })

  it('refuses a draft and a tag of another component', async () => {
    await expect(attachPackage(fake(release({ draft: true })).gh, TAG, dir)).rejects.toThrow(
      'not a published release',
    )
    await expect(attachPackage(fake(release()).gh, 'cli@1.2.3', dir)).rejects.toThrow(
      'not a node agent release',
    )
  })
})
