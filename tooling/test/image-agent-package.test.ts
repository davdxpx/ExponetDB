import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { packageFiles } from '../release/agent-package.ts'
import { type ReleaseKey, signManifest } from '../release/agent-signature.ts'
import { imageAgentPackage, type Source } from '../release/image-agent-package.ts'

/** The node agent release in the image (ADR-0042 §3), from an in-memory GitHub and real archives. */

const VERSION = '1.2.3'
const NAMES = packageFiles(VERSION, { manifest: true, signature: true })
const [AMD64 = '', , , MANIFEST = '', SIGNATURE = '', SUMS = ''] = NAMES
const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')

let dir: string
let key: ReleaseKey
let seed: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exdb-image-agent-test-'))
  const { d = '', x = '' } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
  seed = d
  key = { keyId: `sha256:${sha256(Buffer.from(x, 'base64url'))}`, publicKey: x }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** The files of a signed release. `packed` changes what an archive holds without the manifest knowing. */
function releaseFiles(packed: (root: string) => void = () => {}): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>()
  const architectures: Record<string, unknown> = {}
  for (const arch of ['amd64', 'arm64']) {
    const name = `exponetdb-node-${VERSION}-linux-${arch}`
    const root = join(dir, 'build', name)
    mkdirSync(join(root, 'systemd'), { recursive: true })
    const contents = { [name]: `program ${arch}`, 'systemd/unit.service': 'the same unit' }
    for (const [path, content] of Object.entries(contents)) {
      writeFileSync(join(root, path), content)
    }
    packed(root)
    const archive = join(dir, `${name}.tar.gz`)
    execFileSync('tar', ['-czf', archive, '-C', join(dir, 'build'), name])
    const bytes = readFileSync(archive)
    files.set(`${name}.tar.gz`, bytes)
    architectures[arch] = {
      files: Object.entries(contents).map(([path, content]) => ({
        path,
        sha256: sha256(content),
        size: content.length,
      })),
      name: `${name}.tar.gz`,
      sha256: sha256(bytes),
      size: bytes.length,
    }
  }
  const manifest = Buffer.from(
    JSON.stringify({ architectures, schema: 'exponetdb.agent-release/v1', version: VERSION }),
  )
  files.set(`exponetdb-node-${VERSION}.cdx.json`, Buffer.from('{}'))
  files.set(MANIFEST, manifest)
  files.set(SIGNATURE, Buffer.from(signManifest(manifest, seed)))
  const sums = NAMES.filter((n) => n !== SIGNATURE && n !== SUMS)
  files.set(SUMS, Buffer.from(sums.map((n) => `${sha256(files.get(n) ?? '')}  ${n}\n`).join('')))
  return files
}

/** GitHub with these files; `after` runs at each pause, and time passes only there. */
function github(
  files: ReadonlyMap<string, Uint8Array>,
  options: { published?: string | null; status?: () => number; pause?: () => void } = {},
) {
  let now = Date.parse('2026-01-01T12:00:00Z')
  const asked: string[] = []
  const source: Source = {
    downloads: 'https://downloads.test',
    api: 'https://api.test/tags',
    now: () => now,
    waitMs: 15 * 60_000,
    sleep: async (ms) => {
      now += ms
      options.pause?.()
    },
    fetch: (async (input: string) => {
      const url = new URL(input)
      asked.push(url.host === 'api.test' ? 'api' : (url.pathname.split('/').at(-1) ?? ''))
      expect(decodeURIComponent(url.pathname)).toContain(`/node-agent@${VERSION}`)
      if (url.host === 'api.test') {
        const { published = '2026-01-01T11:59:00Z' } = options
        return published === null
          ? new Response('', { status: 404 })
          : new Response(JSON.stringify({ published_at: published }))
      }
      const status = options.status?.() ?? 200
      if (status !== 200) return new Response('', { status })
      const content = files.get(url.pathname.split('/').at(-1) ?? '')
      return content === undefined
        ? new Response('', { status: 404 })
        : new Response(Uint8Array.from(content))
    }) as typeof fetch,
  }
  return { source, asked, waited: () => now - Date.parse('2026-01-01T12:00:00Z') }
}

const out = () => join(dir, 'agent-package')
const fetchInto = (source: Source, keys: readonly ReleaseKey[] = [key]) =>
  imageAgentPackage(source, VERSION, keys, out())

describe('the node agent release in the image', () => {
  it('is laid out as the gateway serves it: manifest, signature, every file by digest', async () => {
    const files = releaseFiles()
    expect(await fetchInto(github(files).source)).toBeUndefined()
    expect(readFileSync(join(out(), 'manifest.json'))).toEqual(files.get(MANIFEST))
    expect(readFileSync(join(out(), 'manifest.json.sig'))).toEqual(files.get(SIGNATURE))
    const expected = ['program amd64', 'program arm64', 'the same unit']
    expect(readdirSync(join(out(), 'files')).sort()).toEqual(expected.map(sha256).sort())
    for (const content of expected) {
      expect(readFileSync(join(out(), 'files', sha256(content)), 'utf8')).toBe(content)
    }
  })

  it('is left out, without a request, as long as this checkout has no release key', async () => {
    const { source, asked } = github(releaseFiles())
    expect(await fetchInto(source, [])).toMatch('no release key')
    expect(asked).toEqual([])
  })

  it('is left out at once when the release has everything but a signature', async () => {
    const files = releaseFiles()
    files.delete(SIGNATURE)
    const { source, waited } = github(files)
    expect(await fetchInto(source)).toMatch('is not signed')
    expect(waited()).toBe(0)
    expect(existsSync(out())).toBe(false)
  })

  it('waits for the package of a release that was just published', async () => {
    const files = new Map<string, Uint8Array>()
    let pauses = 0
    const { source } = github(files, {
      pause: () => {
        pauses++
        if (pauses === 3) for (const [name, content] of releaseFiles()) files.set(name, content)
      },
    })
    expect(await fetchInto(source)).toBeUndefined()
    expect(pauses).toBe(3)
  })

  it('goes on without a package that never comes, and does not wait for an old release', async () => {
    const young = github(new Map())
    expect(await fetchInto(young.source)).toMatch('has no package')
    expect(young.waited()).toBe(15 * 60_000)
    // Not published yet: the cut that made this commit is still running.
    const cutting = github(new Map(), { published: null })
    expect(await fetchInto(cutting.source)).toMatch('has no package')
    expect(cutting.waited()).toBe(15 * 60_000)
    // CI does not wait at all, whatever the state of the release.
    for (const published of [null, '2026-01-01T11:59:00Z']) {
      const ci = github(new Map(), { published })
      expect(await fetchInto({ ...ci.source, waitMs: 0 })).toMatch('has no package')
      expect(ci.waited()).toBe(0)
    }
    const old = github(new Map(), { published: '2025-12-31T00:00:00Z' })
    expect(await fetchInto(old.source)).toMatch('has no package')
    expect(old.waited()).toBe(0)
  })

  it('survives a failure that passes, and goes on without the package for one that stays', async () => {
    const files = releaseFiles()
    let failures = 2
    const passing = github(files, { status: () => (failures-- > 0 ? 503 : 200) })
    expect(await fetchInto(passing.source)).toBeUndefined()
    rmSync(out(), { recursive: true })
    expect(await fetchInto(github(files, { status: () => 503 }).source)).toMatch('HTTP 503')
    const offline: Source = {
      ...github(files).source,
      fetch: (async () => {
        throw new TypeError('no network')
      }) as unknown as typeof fetch,
    }
    expect(await fetchInto(offline)).toMatch('no network')
    files.delete(AMD64)
    expect(await fetchInto(github(files).source)).toMatch(`lacks ${AMD64}`)
    expect(existsSync(out())).toBe(false)
  })

  it('is left out when this checkout no longer lists the key it was signed with', async () => {
    const other = { ...key, keyId: `sha256:${'0'.repeat(64)}` }
    expect(await fetchInto(github(releaseFiles()).source, [other])).toMatch('does not list')
    expect(existsSync(out())).toBe(false)
  })

  it('does not wait when GitHub does not say how old the release is', async () => {
    const { source, waited } = github(new Map())
    const silent: Source = {
      ...source,
      fetch: (async (input: string) =>
        new Response('', {
          status: input.startsWith(source.api) ? 403 : 404,
        })) as unknown as typeof fetch,
    }
    expect(await fetchInto(silent)).toMatch('has no package')
    expect(waited()).toBe(0)
  })

  it('takes a web page in place of a file for an outage, not for a changed package', async () => {
    const { source } = github(releaseFiles())
    const portal = async () =>
      new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
    expect(await fetchInto({ ...source, fetch: portal as unknown as typeof fetch })).toMatch(
      'a web page',
    )
  })

  it('downloads a damaged package again before it counts as wrong', async () => {
    const files = releaseFiles()
    const intact = files.get(AMD64) ?? new Uint8Array()
    files.set(AMD64, intact.slice(0, intact.length - 1))
    let pauses = 0
    const { source, asked } = github(files, {
      pause: () => {
        pauses++
        files.set(AMD64, intact)
      },
    })
    expect(await fetchInto(source)).toBeUndefined()
    expect(pauses).toBe(1)
    expect(asked.filter((name) => name === AMD64)).toHaveLength(2)

    files.set(AMD64, Buffer.from('changed for good'))
    rmSync(out(), { recursive: true })
    const wrong = github(files)
    await expect(fetchInto(wrong.source)).rejects.toThrow('does not match the files')
    expect(wrong.asked.filter((name) => name === AMD64)).toHaveLength(3)
  })

  it('stops the build for a forged signature, a changed archive and a file the manifest does not name so', async () => {
    const forged = releaseFiles()
    const named = JSON.parse(Buffer.from(forged.get(SIGNATURE) ?? []).toString('utf8'))
    named.signature = Buffer.alloc(64).toString('base64url')
    forged.set(SIGNATURE, Buffer.from(JSON.stringify(named)))
    await expect(fetchInto(github(forged).source)).rejects.toThrow('does not match the manifest')
    const changed = releaseFiles()
    changed.set(AMD64, Buffer.from('another archive'))
    await expect(fetchInto(github(changed).source)).rejects.toThrow('does not match the files')
    const unit = (root: string) => join(root, 'systemd', 'unit.service')
    const swapped = releaseFiles((root) => writeFileSync(unit(root), 'another unit!'))
    await expect(fetchInto(github(swapped).source)).rejects.toThrow('is not the file')
    const linked = releaseFiles((root) => {
      // Even one that leads to the right content.
      renameSync(unit(root), join(root, 'systemd', 'copy'))
      symlinkSync('copy', unit(root))
    })
    await expect(fetchInto(github(linked).source)).rejects.toThrow('is not the file')
    expect(existsSync(out())).toBe(false)
  })
})
