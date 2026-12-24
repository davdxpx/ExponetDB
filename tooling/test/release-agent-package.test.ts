import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentVersion,
  attachPackage,
  packageFiles as filesOf,
  packageState,
  readPackage,
  signPackage,
} from '../release/agent-package.ts'
import { releaseKeys, signManifest, verifyManifest } from '../release/agent-signature.ts'
import { Git } from '../release/git.ts'
import { GitHub, type Release, type ReleaseAsset } from '../release/github.ts'

/** The package of a node agent release (versioning.md §8), against an in-memory GitHub. */

const TAG = 'node-agent@1.2.3'
const COMMIT = 'ab'.repeat(20)
const AT = { tag: TAG, commit: COMMIT }
const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')

/** A package from before the manifest; most rules are the same for both. */
const OLD = { manifest: false, signature: false }
const packageFiles = (version: string) => filesOf(version, OLD)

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

function fake(
  initial: Release,
  options: { failUploadOf?: string; status?: string; tagNames?: string } = {},
) {
  const assets: ReleaseAsset[] = [...(initial.assets ?? [])]
  const writes: string[] = []
  let id = 100
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.pathname === '/repos/o/r/releases') {
      return new Response(JSON.stringify([{ ...initial, assets }]))
    }
    if (
      method === 'GET' &&
      url.pathname === `/repos/o/r/commits/${encodeURIComponent(`tags/${TAG}`)}`
    ) {
      return new Response(JSON.stringify({ sha: options.tagNames ?? COMMIT }))
    }
    if (method === 'GET' && url.pathname === `/repos/o/r/compare/main...${COMMIT}`) {
      return new Response(JSON.stringify({ status: options.status ?? 'behind' }))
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

describe('whether a release is on main, in the clone', () => {
  it('says no for a commit beside main, and nothing for one it does not have', () => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
      }).trim()
    git('init', '-q')
    const commit = (...parent: string[]) => {
      const tree = git('hash-object', '-w', '-t', 'tree', '/dev/null')
      return git(
        'commit-tree',
        tree,
        '-m',
        `c${parent.length}`,
        ...parent.flatMap((p) => ['-p', p]),
      )
    }
    const base = commit()
    const main = commit(base)
    const beside = commit(base, main)
    const clone = new Git(dir)
    expect(clone.isAncestor(base, main)).toBe(true)
    expect(clone.isAncestor(beside, main)).toBe(false)
    expect(() => clone.isAncestor('ab'.repeat(20), main)).toThrow()
  })
})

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
    expect(packageState(releases, () => OLD)).toEqual({
      due: 'node-agent@1.2.10',
      sign: false,
      without: ['node-agent@1.2.9', 'node-agent@0.8.0'],
    })
  })

  it('names a newest release that cannot build a package instead of calling it complete', () => {
    expect(packageState([release()], () => undefined)).toEqual({
      due: undefined,
      sign: false,
      without: [TAG],
    })
    expect(packageState([], () => OLD)).toEqual({
      due: undefined,
      sign: false,
      without: [],
    })
  })

  it('counts a package only when every file is uploaded completely', () => {
    const all = () => OLD
    expect(packageState([release({ assets: complete })], all)).toEqual({
      due: undefined,
      sign: false,
      without: [],
    })
    const broken = complete.map((a, i) => (i === 3 ? { ...a, state: 'starter' } : a))
    expect(packageState([release({ assets: broken })], all).due).toBe(TAG)
    expect(packageState([release({ assets: complete.slice(0, 3) })], all).due).toBe(TAG)
  })

  it('asks for the manifest and the signature of the newest release only', () => {
    const signed = { manifest: true, signature: true }
    const older = release({ tag_name: 'node-agent@1.2.2', assets: [] })
    const olderComplete = filesOf('1.2.2', OLD).map((name, id) => ({ ...complete[0], id, name }))
    const releases = [
      release({ assets: complete }),
      { ...older, assets: olderComplete as ReleaseAsset[] },
    ]
    expect(packageState(releases, () => signed)).toEqual({ due: TAG, sign: true, without: [] })
    const all = filesOf('1.2.3', signed).map((name, id) => ({
      id,
      name,
      state: 'uploaded',
      size: 1,
    }))
    expect(packageState([release({ assets: all })], () => signed).due).toBeUndefined()
  })

  it('accepts only node agent release tags', () => {
    expect(agentVersion('node-agent@1.2.3-rc.1')).toBe('1.2.3-rc.1')
    for (const t of [
      'node-agent@1.2',
      'cli@1.2.3',
      'node-agent@1.2.3/../x',
      'node-agent@1.2.3\n',
      'node-agent@01.2.3',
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
    await attachPackage(f.gh, AT, dir, [])
    expect(f.writes).toEqual(packageFiles('1.2.3').map((n) => `upload ${n}`))
  })

  it('finishes an upload that broke off, without touching complete files', async () => {
    const [, arm64 = ''] = packageFiles('1.2.3')
    const broken = fake(release(), { failUploadOf: arm64 })
    await expect(attachPackage(broken.gh, AT, dir, [])).rejects.toThrow('502')
    expect(broken.assets).toHaveLength(1)
    const again = fake(
      release({ assets: [...broken.assets, { id: 7, name: arm64, state: 'starter', size: 0 }] }),
    )
    await attachPackage(again.gh, AT, dir, [])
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
    await expect(attachPackage(f.gh, AT, dir, [])).rejects.toThrow('never replaced')
    expect(f.writes).toEqual([])
  })

  it('checks without writing when asked to', async () => {
    const f = fake(release())
    expect(await attachPackage(f.gh, AT, dir, [], true)).toEqual(
      packageFiles('1.2.3').map((n) => `${n}: to attach`),
    )
    expect(f.writes).toEqual([])
  })

  it('refuses a commit that is not on main, and a tag that moved, before any write', async () => {
    for (const status of ['ahead', 'diverged']) {
      const f = fake(release(), { status })
      await expect(attachPackage(f.gh, AT, dir, [])).rejects.toThrow('is not on main')
      expect(f.writes).toEqual([])
    }
    const moved = fake(release(), { tagNames: 'cd'.repeat(20) })
    await expect(attachPackage(moved.gh, AT, dir, [])).rejects.toThrow('names cdcd')
    expect(moved.writes).toEqual([])
    await expect(attachPackage(moved.gh, { ...AT, commit: '' }, dir, [])).rejects.toThrow('missing')
    expect(
      await attachPackage(fake(release(), { status: 'identical' }).gh, AT, dir, [], true),
    ).toHaveLength(4)
  })

  it('refuses a draft and a tag of another component', async () => {
    await expect(attachPackage(fake(release({ draft: true })).gh, AT, dir, [])).rejects.toThrow(
      'not a published release',
    )
    await expect(
      attachPackage(fake(release()).gh, { ...AT, tag: 'cli@1.2.3' }, dir, []),
    ).rejects.toThrow('not a node agent release')
  })
})

describe('signing a package', () => {
  const newKey = () => {
    const { d = '', x = '' } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
    return {
      seed: d,
      key: { keyId: `sha256:${sha256(Buffer.from(x, 'base64url'))}`, publicKey: x },
    }
  }
  const parts = { manifest: true, signature: true }

  /** Adds the manifest build.sh writes, reduced to what the release tool reads. */
  function writeManifest(change: (m: Record<string, unknown>) => void = () => {}): void {
    const [amd64 = '', arm64 = '', sbom = '', sums = ''] = packageFiles('1.2.3')
    const archive = (name: string) => {
      const content = readFileSync(join(dir, name))
      return { name, sha256: sha256(content), size: content.length }
    }
    const manifest = {
      architectures: { amd64: archive(amd64), arm64: archive(arm64) },
      commit: COMMIT,
      schema: 'exponetdb.agent-release/v1',
      version: '1.2.3',
    }
    change(manifest)
    const name = 'exponetdb-node-1.2.3.manifest.json'
    writeFileSync(join(dir, name), JSON.stringify(manifest))
    const lines = [amd64, arm64, sbom, name].map(
      (n) => `${sha256(readFileSync(join(dir, n)))}  ${n}\n`,
    )
    writeFileSync(join(dir, sums), lines.join(''))
  }

  it('is attached with its signature, before the checksums', async () => {
    writeManifest()
    const { seed, key } = newKey()
    const { name, content } = await signPackage(
      fake(release()).gh,
      { tag: TAG, commit: COMMIT },
      dir,
      seed,
      [key],
    )
    // Without the signature nothing is attached once there is a release key.
    const unsigned = fake(release())
    await expect(attachPackage(unsigned.gh, AT, dir, [key])).rejects.toThrow('expected')
    writeFileSync(join(dir, name), content)
    const f = fake(release())
    await attachPackage(f.gh, AT, dir, [key])
    expect(f.writes).toEqual(filesOf('1.2.3', parts).map((n) => `upload ${n}`))
    expect(f.writes.at(-1)).toContain('SHA256SUMS')
    // A later run adds only what is missing and makes the same signature.
    expect(signManifest(readFileSync(join(dir, name.slice(0, -4))), seed)).toBe(content)
    // Signed with a key that is not a release key.
    const other = fake(release())
    await expect(attachPackage(other.gh, AT, dir, [newKey().key])).rejects.toThrow('not a release')
    expect([...other.writes, ...unsigned.writes]).toEqual([])
  })

  it('is refused for another commit, tag, archive or key, without naming the key', async () => {
    writeManifest()
    const { seed, key } = newKey()
    const at = { tag: TAG, commit: COMMIT }
    await expect(
      signPackage(fake(release()).gh, { ...at, commit: 'cd'.repeat(20) }, dir, seed, [key]),
    ).rejects.toThrow('not for commit')
    await expect(
      signPackage(fake(release()).gh, { ...at, commit: '' }, dir, seed, [key]),
    ).rejects.toThrow('is missing')
    await expect(
      signPackage(fake(release()).gh, { ...at, tag: 'cli@1.2.3' }, dir, seed, [key]),
    ).rejects.toThrow('not a node')
    await expect(signPackage(fake(release()).gh, at, dir, seed, [newKey().key])).rejects.toThrow(
      'not a release key',
    )
    await expect(signPackage(fake(release()).gh, at, dir, seed, [])).rejects.toThrow(
      'not a release key',
    )
    for (const bad of ['', `${seed}=`, seed.slice(1)]) {
      await expect(signPackage(fake(release()).gh, at, dir, bad, [key])).rejects.toThrow(
        /^the release key is not a 32-byte seed in base64url$/,
      )
    }
    await expect(
      signPackage(fake(release(), { status: 'ahead' }).gh, at, dir, seed, [key]),
    ).rejects.toThrow('is not on main')
    await expect(
      signPackage(fake(release(), { tagNames: 'cd'.repeat(20) }).gh, at, dir, seed, [key]),
    ).rejects.toThrow('names cdcd')
    await expect(
      attachPackage(fake(release()).gh, { ...at, commit: 'cd'.repeat(20) }, dir, []),
    ).rejects.toThrow('not for commit')
    // The release carries another build: stopped before it is signed.
    const [name = ''] = packageFiles('1.2.3')
    const other = { id: 7, name, state: 'uploaded', size: 1, digest: 'sha256:00' }
    const published = fake(release({ assets: [other] }))
    await expect(signPackage(published.gh, at, dir, seed, [key])).rejects.toThrow('never replaced')
    writeManifest((m) => {
      m['x'] = 'x'.repeat(64 * 1024)
    })
    await expect(signPackage(fake(release()).gh, at, dir, seed, [key])).rejects.toThrow('too large')
    writeManifest((m) => {
      m['version'] = '1.2.4'
    })
    await expect(signPackage(fake(release()).gh, at, dir, seed, [key])).rejects.toThrow(
      'not for version',
    )
    writeManifest((m) => {
      const { amd64 } = m['architectures'] as Record<string, unknown>
      m['architectures'] = { amd64 }
    })
    await expect(signPackage(fake(release()).gh, at, dir, seed, [key])).rejects.toThrow(
      'does not match the archives',
    )
    writeManifest((m) => {
      delete m['commit']
      m['commit'] = COMMIT // now the last member
    })
    await expect(signPackage(fake(release()).gh, at, dir, seed, [key])).rejects.toThrow('canonical')
  })

  it('has nothing to sign in a package without a manifest', async () => {
    const { seed, key } = newKey()
    await expect(
      signPackage(fake(release()).gh, { tag: TAG, commit: COMMIT }, dir, seed, [key]),
    ).rejects.toThrow('no manifest to sign')
  })
})

describe('the signature ar1', () => {
  const root = join(import.meta.dirname, '..', '..')
  const golden = JSON.parse(
    readFileSync(join(root, 'tooling', 'golden', 'agent-release.json'), 'utf8'),
  ) as {
    trustedKeys: { keyId: string; publicKey: string }[]
    vectors: {
      id: string
      manifest: string
      seedHex: string
      keyId: string
      signature: string
      signatureValid: boolean
      accepted: boolean
    }[]
  }
  const file = (v: { keyId: string; signature: string }) =>
    `${JSON.stringify({ keyId: v.keyId, schema: 'exponetdb.agent-release-signature/v1', signature: v.signature })}\n`

  it.each(golden.vectors)('$id: verifies exactly when the vector says so', (v) => {
    const check = () => verifyManifest(Buffer.from(v.manifest), file(v), golden.trustedKeys)
    if (v.signatureValid) expect(check()).toBe(v.keyId)
    else expect(check).toThrow(/signature|key/)
  })

  it('makes the signatures of the accepted vectors', () => {
    const accepted = golden.vectors.filter((v) => v.accepted)
    expect(accepted.length).toBeGreaterThan(1)
    for (const v of accepted) {
      const seed = Buffer.from(v.seedHex, 'hex').toString('base64url')
      expect(signManifest(Buffer.from(v.manifest), seed), v.id).toBe(file(v))
    }
  })

  it('reads the public keys of this checkout and refuses a damaged list', () => {
    expect(releaseKeys(root).length).toBeLessThanOrEqual(2)
    expect(releaseKeys(dir)).toEqual([])
    const path = join(dir, 'agent/node/internal/agentrelease')
    mkdirSync(path, { recursive: true })
    const [a = { keyId: '', publicKey: '' }, b = a] = golden.trustedKeys
    const write = (keys: unknown) =>
      writeFileSync(
        join(path, 'release-keys.json'),
        JSON.stringify({ schema: 'exponetdb.agent-release-keys/v1', keys }),
      )
    write([{ ...a, use: 'release' }])
    expect(releaseKeys(dir)).toEqual([a])
    write([{ ...a, keyId: b.keyId, use: 'release' }])
    expect(() => releaseKeys(dir)).toThrow('damaged')
    write(null)
    expect(() => releaseKeys(dir)).toThrow('not a list')
  })
})
