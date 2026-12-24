import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { collect } from '../checks/licenses.ts'
import { baseImages, billOfMaterials, imageContents, lockClosure } from '../release/sbom.ts'

/** The bill of materials of the Control Plane (versioning.md §8). */

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8')
const HASH = `sha512-${'A'.repeat(86)}==`
const COMMIT = 'c'.repeat(40)

const pkg = (id: string, info: object = {}, hash: string | null = HASH) =>
  hash === null ? [id, '', info] : [id, '', info, hash]

function lock(packages: Record<string, unknown[]>, server: object = {}): string {
  return JSON.stringify({
    workspaces: {
      '': { name: 'root', devDependencies: { tool: '1' } },
      'apps/server': { name: '@x/server', dependencies: { '@x/lib': 'workspace:*' }, ...server },
      'packages/lib': { name: '@x/lib', dependencies: { a: '1' }, devDependencies: { tool: '1' } },
    },
    packages: { '@x/lib': ['@x/lib@workspace:packages/lib'], tool: pkg('tool@1.0.0'), ...packages },
  })
}
const closure = (packages: Record<string, unknown[]>, cpus = ['x64']) =>
  lockClosure(lock(packages), ['apps/server'], cpus)

describe('the packages of a lockfile', () => {
  it('are what the shipped apps need at runtime, through workspaces, without their tools', () => {
    const { packages, direct } = closure({
      a: pkg('a@1.0.0', { dependencies: { '@s/b': '^2' } }),
      '@s/b': pkg('@s/b@2.0.0'),
      unused: pkg('unused@9.0.0'),
    })
    expect([...packages.keys()].sort()).toEqual(['@s/b@2.0.0', 'a@1.0.0'])
    expect(direct).toEqual(['a@1.0.0'])
    expect(packages.get('a@1.0.0')?.uses).toEqual(['@s/b@2.0.0'])
    expect(packages.get('a@1.0.0')?.sha512).toBe('0'.repeat(128))
  })

  it('takes the version next to the package that needs it, else the one above', () => {
    const { packages } = closure({
      a: pkg('a@1.0.0', { dependencies: { '@s/b': '1', c: '1' } }),
      '@s/b': pkg('@s/b@1.0.0', { dependencies: { c: '2', d: '1' } }),
      '@s/b/c': pkg('c@2.0.0', { dependencies: { d: '2' } }),
      '@s/b/d': pkg('d@2.0.0'),
      c: pkg('c@1.0.0'),
      d: pkg('d@1.0.0'),
    })
    expect([...packages.keys()].sort()).toEqual([
      '@s/b@1.0.0',
      'a@1.0.0',
      'c@1.0.0',
      'c@2.0.0',
      'd@2.0.0',
    ])
  })

  it('counts platform packages for Linux on the given processors only', () => {
    const native = {
      a: pkg('a@1.0.0', { optionalDependencies: { x: '1', arm: '1', win: '1', any: '1' } }),
      x: pkg('x@1.0.0', { os: 'linux', cpu: 'x64' }),
      arm: pkg('arm@1.0.0', { os: ['linux', 'android'], cpu: 'arm64' }),
      win: pkg('win@1.0.0', { os: 'win32', cpu: 'x64' }),
      any: pkg('any@1.0.0', { cpu: 'none' }),
    }
    expect([...closure(native).packages.keys()].sort()).toEqual(['a@1.0.0', 'x@1.0.0'])
    const both = closure(native, ['x64', 'arm64']).packages
    expect([...both.keys()].sort()).toEqual(['a@1.0.0', 'arm@1.0.0', 'x@1.0.0'])
    expect(both.get('arm@1.0.0')?.platform).toBe('linux/arm64')
  })

  it('reads a platform that is excluded, not named', () => {
    const { packages } = closure({
      a: pkg('a@1.0.0', { optionalDependencies: { b: '1', c: '1' } }),
      b: pkg('b@1.0.0', { os: '!win32', cpu: ['!arm64'] }),
      c: pkg('c@1.0.0', { os: ['!linux'] }),
    })
    expect([...packages.keys()].sort()).toEqual(['a@1.0.0', 'b@1.0.0'])
  })

  it('joins what one version uses at each of its places', () => {
    const { packages } = closure({
      a: pkg('a@1.0.0', { dependencies: { b: '1', c: '1' } }),
      b: pkg('b@1.0.0', { dependencies: { c: '1', d: '2' } }),
      'b/c': pkg('c@1.0.0', { dependencies: { d: '*' } }),
      'b/d': pkg('d@2.0.0'),
      c: pkg('c@1.0.0', { dependencies: { d: '*' } }),
      d: pkg('d@1.0.0'),
    })
    expect(packages.get('c@1.0.0')?.uses).toEqual(['d@1.0.0', 'd@2.0.0'])
  })

  it('ends in cycles, and may lack an optional package, never a required one', () => {
    const { packages } = closure({
      a: pkg('a@1.0.0', {
        dependencies: { b: '1' },
        peerDependencies: { gone: '1' },
        optionalPeers: ['gone'],
      }),
      b: pkg('b@1.0.0', { dependencies: { a: '1' }, optionalDependencies: { gone: '1' } }),
    })
    expect(packages.size).toBe(2)
    for (const kind of ['dependencies', 'peerDependencies']) {
      expect(() => closure({ a: pkg('a@1.0.0', { [kind]: { gone: '1' } }) }), kind).toThrow(
        'a needs gone: missing',
      )
    }
    const mac = {
      a: pkg('a@1.0.0', { dependencies: { b: '1' } }),
      b: pkg('b@1.0.0', { os: 'darwin' }),
    }
    expect(() => closure(mac)).toThrow('a needs b: other platform')
    expect(() => closure({ a: pkg('a@1.0.0', {}, null) })).toThrow('a@1.0.0 has no sha512 hash')
    expect(() => lockClosure(lock({}), ['apps/web'], ['x64'])).toThrow('apps/web is missing')
  })

  it('are the packages that are really installed for the whole product', () => {
    const text = read('bun.lock')
    const { workspaces } = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as {
      workspaces: Record<string, unknown>
    }
    const product = Object.keys(workspaces).filter((w) => /^(?:apps|packages)\//.test(w))
    const cpu = process.arch === 'arm64' ? 'arm64' : 'x64'
    const listed = lockClosure(text, product, [cpu]).packages
    const installed = [...collect(ROOT).shipped.keys()]
    // A package left over from an earlier install is not in the lockfile.
    const locked = installed.filter((id) => text.includes(`["${id}"`))
    expect(locked.length).toBeGreaterThan(100)
    expect(locked.filter((id) => !listed.has(id))).toEqual([])
    if (process.platform === 'linux') {
      expect([...listed.keys()].filter((id) => !installed.includes(id))).toEqual([])
    }
  })
})

describe('the base images', () => {
  const build = `reg.example/build:1.4@sha256:${'d'.repeat(64)}`
  const run = `reg.example:5000/run:24-slim@sha256:${'e'.repeat(64)}`
  const read = (text: string) => baseImages(text).map((b) => [b.name, b.tag, b.final])

  it('are every image a stage starts from, once, and which one the result stands on', () => {
    expect(read(`FROM ${build} AS build\nFROM build AS more\n  from ${run}\n`)).toEqual([
      ['reg.example/build', '1.4', false],
      ['reg.example:5000/run', '24-slim', true],
    ])
    const text = `FROM ${build} AS Base\nFROM ${run} AS tool\nFROM ${build} AS again\nFROM base\nCOPY --from=tool /a /a\nCOPY --chown=a --from=1 /b /b\n`
    expect(read(text)).toEqual([
      ['reg.example/build', '1.4', true],
      ['reg.example:5000/run', '24-slim', false],
    ])
  })

  it('are refused without a digest, from outside the stages, and when there is none', () => {
    const pinned = 'not name:tag@sha256:digest'
    expect(() => baseImages('FROM reg.example/run:24 AS runtime\n')).toThrow(pinned)
    expect(() => baseImages('ARG BASE\nFROM $BASE\n')).toThrow(pinned)
    expect(() => baseImages(`FROM ${run} AS a b\n`)).toThrow(pinned)
    expect(() => baseImages('RUN true\n')).toThrow('no base image')
    for (const line of [
      `COPY --from=${build} /a /a`,
      `RUN --mount=type=bind,from=${build} true`,
      'COPY --from=1 /a /a',
      `RUN --mount=type=bind,from=0,target=/a --mount=type=bind,from=${build},target=/b true`,
      `COPY --chown=a \\ \n# why\n  --from=${build} /a /a`,
      `RUN --mount="type=bind,from=${build}" true`,
      `COPY --chown=a \\\r\n  --from=${build} /a /a`,
      `RUN --mount=type=bind,\\\nfrom=${build} true`,
    ]) {
      expect(() => baseImages(`FROM ${run}\n${line}\n`), line).toThrow('which is no stage')
    }
    for (const line of [`ONBUILD COPY --from=${build} /a /a`, '# escape=`']) {
      expect(() => baseImages(`${line}\nFROM ${run}\n`), line).toThrow('not supported')
    }
  })
})

describe('the document', () => {
  const subject = { version: '1.2.3.4', commit: COMMIT, time: 1_797_000_000 }
  const contents = imageContents(
    'distro\tdebian-12\narchitecture\tamd64\nagent-package\tnone\nlibc6\t2.36-9+deb12u10\tamd64\nadduser\t1:3.134\tall\n',
  )
  interface Document {
    serialNumber: string
    metadata: { timestamp: string; component: { type: string; version: string } }
    components: { 'bom-ref': string; type: string; name: string; scope?: string }[]
    dependencies: { ref: string; dependsOn: string[] }[]
  }
  const parse = (text: string) => JSON.parse(text) as Document

  it('is the same for the same commit and names every reference once', () => {
    const text = billOfMaterials(subject, read)
    expect(billOfMaterials(subject, read)).toBe(text)
    const doc = parse(text)
    expect(doc.metadata.component).toMatchObject({ type: 'application', version: '1.2.3.4' })
    expect(doc.metadata.timestamp).toBe(
      new Date(1_797_000_000_000).toISOString().replace('.000', ''),
    )
    expect(doc.serialNumber).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    const refs = doc.components.map((c) => c['bom-ref'])
    expect(new Set(refs).size).toBe(refs.length)
    const known = new Set([...refs, 'exponetdb@1.2.3.4'])
    for (const d of doc.dependencies) {
      expect(known.has(d.ref), d.ref).toBe(true)
      for (const on of d.dependsOn) expect(known.has(on), on).toBe(true)
    }
    const other = parse(billOfMaterials({ ...subject, commit: 'a'.repeat(40) }, read))
    expect(other.serialNumber).not.toBe(doc.serialNumber)
  })

  it('names the parser, the password hash and the runtime image, and no test tool', () => {
    const doc = parse(billOfMaterials(subject, read))
    const names = doc.components.map((c) => c.name)
    for (const name of ['libpg-query', '@node-rs/argon2', 'react', 'node']) {
      expect(names).toContain(name)
    }
    for (const tool of ['vitest', 'turbo', '@biomejs/biome']) expect(names).not.toContain(tool)
    expect(doc.components.find((c) => c.name === 'oven/bun')?.scope).toBe('excluded')
    expect(doc.components.find((c) => c.name === 'node')?.scope).toBe('required')
  })

  it('adds what a built image says about itself', () => {
    const doc = parse(billOfMaterials(subject, read, contents))
    expect(doc.metadata.component.type).toBe('container')
    expect(doc.components.map((c) => c['bom-ref'])).toContain(
      'pkg:deb/debian/libc6@2.36-9%2Bdeb12u10?arch=amd64&distro=debian-12',
    )
    // The colon of an epoch stays, as the package URL rules ask.
    expect(doc.components.map((c) => c['bom-ref'])).toContain(
      'pkg:deb/debian/adduser@1:3.134?arch=all&distro=debian-12',
    )
    const native = doc.components.filter((c) => c.name.startsWith('@node-rs/argon2-linux'))
    expect(native.length).toBeGreaterThan(0)
    for (const c of native) expect(c.name).toContain('x64')
    for (const c of native) expect(c.scope).toBeUndefined()
  })

  it('names the node agent release the image serves, file by file, or that there is none', () => {
    const digest = (n: number) => String(n).repeat(64)
    const files = (program: string) => [
      { path: 'exponetdb-node-1.2.3.cdx.json', sha256: digest(1) },
      { path: 'exponetdb-node', sha256: program },
    ]
    const manifest = JSON.stringify({
      version: '1.2.3',
      commit: COMMIT,
      architectures: { amd64: { files: files(digest(2)) }, arm64: { files: files(digest(3)) } },
    })
    const image = (held: readonly (readonly [string, string])[], text = manifest) =>
      imageContents(
        [
          'distro\tdebian-12',
          'architecture\tamd64',
          `agent-package\t${text === 'none' ? text : Buffer.from(text).toString('base64')}`,
          ...held.map(([name, sum]) => `agent-file\t${name}\t${sum}`),
          'libc6\t2.36\tamd64',
        ].join('\n'),
      )
    const all = [1, 2, 3].map((n) => [digest(n), digest(n)] as const)
    const doc = JSON.parse(billOfMaterials(subject, read, image(all)))
    const agent = doc.components.find((c: { name: string }) => c.name === 'exponetdb-node')
    expect(agent).toMatchObject({ version: '1.2.3', 'bom-ref': 'exponetdb-node@1.2.3' })
    expect(agent.components).toHaveLength(4)
    expect(agent.components[3]).toMatchObject({
      'bom-ref': 'exponetdb-node@1.2.3/arm64/exponetdb-node',
      hashes: [{ alg: 'SHA-256', content: digest(3) }],
    })
    expect(agent.externalReferences[0].hashes).toEqual([{ alg: 'SHA-256', content: digest(1) }])
    const root = doc.dependencies.find((d: { ref: string }) => d.ref === 'exponetdb@1.2.3.4')
    expect(root.dependsOn).toContain('exponetdb-node@1.2.3')
    expect(billOfMaterials(subject, read, image([], 'none'))).toContain('"value": "none"')

    expect(() => image(all.slice(1))).toThrow('is missing or has other content')
    expect(() => image([...all.slice(1), [digest(1), digest(9)]])).toThrow('has other content')
    expect(() => image([...all, [digest(9), digest(9)]])).toThrow('does not name')
    expect(() => image([[`${digest(1)}\t${digest(1)}`, digest(9)], ...all.slice(1)])).toThrow(
      'not a file',
    )
    expect(() => image(all, 'none')).toThrow('without its manifest')
    expect(() => image([], '{}')).toThrow('no version and commit')
    expect(() => image([], `{"version":"1.2.3","commit":"${COMMIT}"}`)).toThrow('names no file')
  })

  it('fails instead of leaving something out', () => {
    expect(() => billOfMaterials({ ...subject, version: '' }, read)).toThrow('version is not')
    expect(() => billOfMaterials({ ...subject, commit: 'abc' }, read)).toThrow('not a full hash')
    expect(() => billOfMaterials({ ...subject, time: Number.NaN }, read)).toThrow('no commit time')
    expect(() => billOfMaterials(subject, () => undefined)).toThrow('bun.lock is missing')
    expect(() => billOfMaterials(subject, read, { ...contents, architecture: 'riscv64' })).toThrow(
      'unknown architecture riscv64',
    )
    for (const text of [
      '',
      'architecture\tamd64\n',
      'distro\tdebian-12\n',
      'distro\tdebian-12\narchitecture\tamd64\nagent-package\tnone\n',
      'distro\tdebian-12\narchitecture\tamd64\nagent-package\tnone\nlibc6\t\tamd64\n',
      // An answer that does not say whether there is an agent package.
      'distro\tdebian-12\narchitecture\tamd64\nlibc6\t2.36\tamd64\n',
    ]) {
      expect(() => imageContents(text), text).toThrow("the image's contents")
    }
  })
})
