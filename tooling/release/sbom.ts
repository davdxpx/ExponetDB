import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The bill of materials of the Control Plane (CycloneDX 1.6, versioning.md
 * §8): the npm packages its program is built from, each with the hash the
 * lockfile holds it to, and the base images of the Dockerfile with their
 * digests. For a built image also the node agent release it serves (ADR-0042
 * §3) and the Debian packages found in it.
 *
 * It reads only text (`bun.lock`, `Dockerfile`), installs and runs nothing,
 * so `main`'s tool can describe the code of any tag. The output depends only
 * on its input: the same commit gives the same document.
 *
 *   bun tooling/release/sbom.ts image <source dir> <version> <commit> <commit time> <contents> <out>
 *
 * `<contents>` is what the image says about itself (`imageContents`).
 */

/** The workspaces whose program and files are in the image (apps/server/scripts/bundle.ts). */
export const SHIPPED_APPS: readonly string[] = ['apps/server', 'apps/web']

interface PackageInfo {
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly optionalPeers?: readonly string[]
  readonly os?: string | readonly string[]
  readonly cpu?: string | readonly string[]
}

interface Lock {
  readonly workspaces: Readonly<Record<string, PackageInfo & { readonly name: string }>>
  /** By place: `name`, or `parent/name` where a parent needs another version. */
  readonly packages: Readonly<Record<string, readonly unknown[]>>
}

export interface LockedPackage {
  readonly name: string
  readonly version: string
  readonly sha512: string
  /** Installed only on this platform, e.g. `linux/x64`. */
  readonly platform: string | undefined
  /** `name@version` of what it uses. */
  readonly uses: readonly string[]
}

export interface Closure {
  readonly packages: ReadonlyMap<string, LockedPackage>
  /** What the workspaces themselves use, as `name@version`. */
  readonly direct: readonly string[]
}

/** Whether a package's `os` or `cpu` field, which can also exclude (`!win32`), allows `value`. */
function allows(field: string | readonly string[] | undefined, value: string): boolean {
  const all = typeof field === 'string' ? [field] : (field ?? [])
  const only = all.filter((v) => !v.startsWith('!'))
  return !all.includes(`!${value}`) && (only.length === 0 || only.includes(value))
}

/** The place above `a/@b/c` is `a`; above `a` there is none. */
function above(place: string): string | undefined {
  const parts = place.split('/')
  parts.pop()
  if (parts.at(-1)?.startsWith('@') === true) parts.pop()
  return parts.length === 0 ? undefined : parts.join('/')
}

/**
 * Every npm package the given workspaces need at runtime, read from the
 * lockfile alone. Platform packages count when they are for Linux on one of
 * `cpus`. A required package without a place or a hash, or for other platforms
 * only, is an error: a bill of materials with a hole would look complete.
 */
export function lockClosure(
  lockText: string,
  apps: readonly string[],
  cpus: readonly string[],
): Closure {
  const lock = JSON.parse(lockText.replace(/,(\s*[}\]])/g, '$1')) as Lock
  const found = new Map<string, LockedPackage>()
  const direct = new Set<string>()
  const workspaces = new Set<string>()

  function resolve(from: string | undefined, name: string): string | undefined {
    for (let place = from; place !== undefined; place = above(place)) {
      if (lock.packages[`${place}/${name}`] !== undefined) return `${place}/${name}`
    }
    return lock.packages[name] === undefined ? undefined : name
  }

  /** The packages one entry uses, as `name@version`; workspaces are walked, not listed. */
  function follow(from: string, info: PackageInfo): string[] {
    const uses = new Set<string>()
    const optional = new Set([
      ...Object.keys(info.optionalDependencies ?? {}),
      ...(info.optionalPeers ?? []),
    ])
    const all = { ...info.dependencies, ...info.optionalDependencies, ...info.peerDependencies }
    for (const name of Object.keys(all)) {
      const place = resolve(from, name)
      const id = place === undefined ? 'missing' : visit(place)
      if (id === 'workspace') continue
      if (id !== 'missing' && id !== 'other platform') uses.add(id)
      else if (!optional.has(name)) throw new Error(`bun.lock: ${from} needs ${name}: ${id}`)
    }
    return [...uses].sort()
  }

  function visitWorkspace(path: string): void {
    if (workspaces.has(path)) return
    workspaces.add(path)
    const workspace = lock.workspaces[path]
    if (workspace === undefined) throw new Error(`bun.lock: the workspace ${path} is missing`)
    for (const id of follow(workspace.name, workspace)) direct.add(id)
  }

  const visited = new Map<string, string>()
  function visit(place: string): string {
    const known = visited.get(place)
    if (known !== undefined) return known
    const [id, , info, integrity] = lock.packages[place] as [string, string, PackageInfo, string]
    const at = id.lastIndexOf('@')
    const [name, version] = [id.slice(0, at), id.slice(at + 1)]
    const workspace = /^.+@workspace:(.+)$/.exec(id)?.[1]
    if (workspace !== undefined) {
      visitWorkspace(workspace)
      return 'workspace'
    }
    const cpu = cpus.filter((c) => allows(info.cpu, c))
    if (!allows(info.os, 'linux') || cpu.length === 0) return 'other platform'
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
      throw new Error(`bun.lock: ${id} has no sha512 hash`)
    }
    visited.set(place, id)
    const uses = follow(place, info)
    const before = found.get(id)
    found.set(id, {
      name,
      version,
      sha512: Buffer.from(integrity.slice(7), 'base64').toString('hex'),
      platform:
        info.os === undefined && info.cpu === undefined
          ? undefined
          : `linux/${info.cpu === undefined ? '*' : cpu.join(',')}`,
      // One version can sit at several places, each with its own neighbors.
      uses: [...new Set([...(before?.uses ?? []), ...uses])].sort(),
    })
    return id
  }

  for (const app of apps) visitWorkspace(app)
  return { packages: found, direct: [...direct].sort() }
}

export interface BaseImage {
  readonly name: string
  readonly tag: string
  readonly digest: string
  /** Whether the last stage, which becomes the image, stands on it. */
  readonly final: boolean
}

/**
 * The base images of a Dockerfile, each once. One without a digest is an error,
 * and so is a `COPY --from` another image, which nothing here would list.
 */
export function baseImages(dockerfile: string): BaseImage[] {
  /** Each stage's base image, by the stage's name in lower case, as Docker compares it. */
  const stages = new Map<string, string>()
  const images = new Map<string, Omit<BaseImage, 'final'>>()
  let count = 0
  let last = ''
  // Whole instructions: Docker drops comment lines, also inside a continued one.
  const text = dockerfile
    .replaceAll('\r', '')
    .replace(/^\s*#(?!\s*escape\s*=).*\n/gim, '')
    .replace(/\\[ \t]*\n/g, '')
  if (/^\s*(?:#|ONBUILD\s)/im.test(text)) {
    throw new Error('Dockerfile: ONBUILD and another escape character are not supported')
  }
  for (const line of text.split('\n')) {
    const sources = /^\s*(?:COPY|ADD|RUN)\s/i.test(line) ? line.matchAll(/\bfrom=([^\s,]+)/gi) : []
    for (const [, name = ''] of sources) {
      const stage = name.replace(/["']/g, '').toLowerCase()
      if (!stages.has(stage) && !(/^\d+$/.test(stage) && Number(stage) < count)) {
        throw new Error(`Dockerfile: content of ${stage}, which is no stage`)
      }
    }
    if (!/^\s*FROM\s/i.test(line)) continue
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line)
    const image = from?.[1] ?? line.trim()
    const known = stages.get(image.toLowerCase())
    if (known === undefined) {
      const parts = /^([^:@]+(?::\d+\/[^:@]+)?):([^:@/]+)@sha256:([0-9a-f]{64})$/.exec(image)
      if (parts === null) throw new Error(`Dockerfile: ${image} is not name:tag@sha256:digest`)
      const [, name = '', tag = '', digest = ''] = parts
      images.set(image, { name, tag, digest })
    }
    last = known ?? image
    if (from?.[2] !== undefined) stages.set(from[2].toLowerCase(), last)
    count += 1
  }
  if (count === 0) throw new Error('Dockerfile: no base image found')
  return [...images].map(([ref, image]) => ({ ...image, final: ref === last }))
}

/** The node agent release an image serves: what its manifest names. */
export interface AgentRelease {
  readonly version: string
  readonly commit: string
  /** The digest of the manifest, which names every other file. */
  readonly sha256: string
  readonly files: readonly {
    readonly architecture: string
    readonly path: string
    readonly sha256: string
  }[]
}

/**
 * Reads the manifest and compares the files of the image with it. The build
 * checked the signature (image-agent-package.ts); here nothing may be in the
 * image that the manifest does not name, and nothing it names may be missing.
 */
function agentRelease(encoded: string, files: ReadonlyMap<string, string>): AgentRelease {
  const bytes = Buffer.from(encoded, 'base64')
  const manifest = JSON.parse(bytes.toString('utf8')) as {
    readonly version?: unknown
    readonly commit?: unknown
    readonly architectures?: Readonly<
      Record<string, { readonly files: readonly { path: string; sha256: string }[] }>
    >
  }
  const { version, commit, architectures = {} } = manifest
  if (typeof version !== 'string' || typeof commit !== 'string') {
    throw new Error("the image's agent package has no version and commit")
  }
  const named = Object.entries(architectures).flatMap(([architecture, { files }]) =>
    files.map(({ path, sha256 }) => ({ architecture, path, sha256 })),
  )
  const digests = new Set(named.map((f) => f.sha256))
  if (digests.size === 0) throw new Error("the image's agent package names no file")
  for (const digest of digests) {
    if (files.get(digest) !== digest) {
      throw new Error(`the image's agent package: ${digest} is missing or has other content`)
    }
  }
  for (const name of files.keys()) {
    if (!digests.has(name)) {
      throw new Error(`the image's agent package: the manifest does not name ${name}`)
    }
  }
  return { version, commit, sha256: createHash('sha256').update(bytes).digest('hex'), files: named }
}

export interface ImageContents {
  readonly distro: string
  readonly architecture: string
  /** `undefined` when the image serves none. */
  readonly agent: AgentRelease | undefined
  readonly debian: readonly {
    readonly name: string
    readonly version: string
    readonly arch: string
  }[]
}

/**
 * Reads what publish-image.yml asked the image: a line `distro`, a line
 * `architecture`, a line `agent-package` with the manifest (base64) or `none`,
 * one `agent-file` per file of that package, then one line per Debian package,
 * all tab-separated.
 */
export function imageContents(text: string): ImageContents {
  const lines = text.split('\n').filter((l) => l !== '')
  const field = (n: number, name: string) => {
    const [key, value = '', ...rest] = (lines[n] ?? '').split('\t')
    if (key !== name || value === '' || rest.length > 0) {
      throw new Error(`the image's contents have no ${name}`)
    }
    return value
  }
  const distro = field(0, 'distro')
  const architecture = field(1, 'architecture')
  const manifest = field(2, 'agent-package')
  const agentLines = lines.slice(3).filter((l) => l.startsWith('agent-file\t'))
  const files = new Map(
    agentLines.map((l) => {
      const [, name = '', sha256 = '', ...rest] = l.split('\t')
      if (rest.length > 0) throw new Error(`the image's contents: not a file: ${l}`)
      return [name, sha256] as const
    }),
  )
  if (manifest === 'none' && files.size > 0) {
    throw new Error("the image's contents name files of an agent package without its manifest")
  }
  const agent = manifest === 'none' ? undefined : agentRelease(manifest, files)
  const debian = lines.slice(3 + agentLines.length).map((line) => {
    const [name = '', version = '', arch = '', ...rest] = line.split('\t')
    if (name === '' || version === '' || arch === '' || rest.length > 0) {
      throw new Error(`the image's contents: not a package: ${line}`)
    }
    return { name, version, arch }
  })
  if (debian.length === 0) throw new Error("the image's contents name no Debian package")
  return { distro, architecture, agent, debian }
}

export interface Subject {
  readonly version: string
  readonly commit: string
  /** The commit's time in seconds: a document of today would differ from one of tomorrow. */
  readonly time: number
}

interface Component {
  readonly type: string
  readonly 'bom-ref': string
  readonly name: string
  readonly version: string
  readonly [field: string]: unknown
}

const property = (name: string, value: string) => ({ name: `exponetdb:${name}`, value })
const npmUrl = (id: string) => {
  const at = id.lastIndexOf('@')
  return `pkg:npm/${id.slice(0, at).replace(/^@/, '%40')}@${encodeURIComponent(id.slice(at + 1))}`
}
/** By code point, never by locale: the same order on every machine. */
const byRef = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const CPU: Readonly<Record<string, string>> = { amd64: 'x64', arm64: 'arm64' }

/** The document as text. `read` gives a file of the source tree. */
export function billOfMaterials(
  subject: Subject,
  read: (path: string) => string | undefined,
  image?: ImageContents,
): string {
  if (!/^\d+(?:\.\d+){3}$/.test(subject.version)) throw new Error('the version is not a.b.c.d')
  if (!/^[0-9a-f]{40}$/.test(subject.commit)) throw new Error('the commit is not a full hash')
  if (!Number.isSafeInteger(subject.time) || subject.time <= 0) throw new Error('no commit time')
  const source = (path: string) => {
    const text = read(path)
    if (text === undefined) throw new Error(`${path} is missing at ${subject.commit}`)
    return text
  }
  const cpus = image === undefined ? Object.values(CPU) : [CPU[image.architecture] ?? '']
  if (cpus.includes('')) throw new Error(`unknown architecture ${image?.architecture}`)
  const closure = lockClosure(source('bun.lock'), SHIPPED_APPS, cpus)

  const root: Component = {
    type: image === undefined ? 'application' : 'container',
    'bom-ref': `exponetdb@${subject.version}`,
    name: 'exponetdb',
    version: subject.version,
    licenses: [{ license: { name: 'LicenseRef-ESAL-1.0' } }],
    properties: [
      property('commit', subject.commit),
      ...(image === undefined
        ? []
        : [
            property('architecture', image.architecture),
            property('node-agent', image.agent?.version ?? 'none'),
          ]),
    ],
  }
  const components: Component[] = []
  const dependencies = new Map<string, readonly string[]>()
  const uses = closure.direct.map(npmUrl)

  for (const [id, p] of closure.packages) {
    const url = npmUrl(id)
    components.push({
      type: 'library',
      'bom-ref': url,
      name: p.name,
      version: p.version,
      // Which one is used depends on the machine. An image has decided that.
      ...(p.platform === undefined || image !== undefined ? {} : { scope: 'optional' }),
      hashes: [{ alg: 'SHA-512', content: p.sha512 }],
      purl: url,
      ...(p.platform === undefined ? {} : { properties: [property('platform', p.platform)] }),
    })
    dependencies.set(url, p.uses.map(npmUrl))
  }
  for (const b of baseImages(source('Dockerfile'))) {
    const ref = `${b.name}:${b.tag}@sha256:${b.digest}`
    components.push({
      type: 'container',
      'bom-ref': ref,
      name: b.name,
      version: b.tag,
      // Only the last stage becomes the image; the others build it.
      scope: b.final ? 'required' : 'excluded',
      hashes: [{ alg: 'SHA-256', content: b.digest }],
    })
    dependencies.set(ref, [])
    if (b.final) uses.push(ref)
  }
  if (image?.agent !== undefined) {
    const { version, commit, sha256, files } = image.agent
    const ref = `exponetdb-node@${version}`
    // What its two programs are built from is in the release's own bill, which it names by digest.
    const bill = files.find((f) => f.path === `exponetdb-node-${version}.cdx.json`)
    if (bill === undefined) throw new Error('the agent package has no bill of materials')
    components.push({
      type: 'application',
      'bom-ref': ref,
      name: 'exponetdb-node',
      version,
      licenses: [{ license: { name: 'LicenseRef-ESAL-1.0' } }],
      properties: [property('commit', commit), property('manifest-sha256', sha256)],
      externalReferences: [
        {
          type: 'bom',
          url: `https://github.com/davdxpx/ExponetDB/releases/download/node-agent%40${version}/${bill.path}`,
          hashes: [{ alg: 'SHA-256', content: bill.sha256 }],
        },
      ],
      components: files.map((f) => ({
        type: 'file',
        'bom-ref': `${ref}/${f.architecture}/${f.path}`,
        name: f.path,
        hashes: [{ alg: 'SHA-256', content: f.sha256 }],
        properties: [property('architecture', f.architecture)],
      })),
    })
    dependencies.set(ref, [])
    uses.push(ref)
  }
  for (const d of image?.debian ?? []) {
    // A package URL keeps the colon of a Debian epoch (`1:2.38`) as it is.
    const version = encodeURIComponent(d.version).replaceAll('%3A', ':')
    const url = `pkg:deb/debian/${encodeURIComponent(d.name)}@${version}?arch=${d.arch}&distro=${image?.distro}`
    components.push({
      type: 'library',
      'bom-ref': url,
      name: d.name,
      version: d.version,
      purl: url,
    })
    dependencies.set(url, [])
    uses.push(url)
  }
  components.sort((a, b) => byRef(a['bom-ref'], b['bom-ref']))
  dependencies.set(root['bom-ref'], uses)

  const body = {
    version: 1,
    metadata: {
      timestamp: new Date(subject.time * 1000).toISOString().replace('.000Z', 'Z'),
      component: root,
    },
    components,
    dependencies: [...dependencies]
      .sort(([a], [b]) => byRef(a, b))
      .map(([ref, on]) => ({ ref, dependsOn: [...on].sort(byRef) })),
  }
  // The serial number names this content: derived from it, so it is stable.
  const id = createHash('sha256').update(JSON.stringify(body)).digest().subarray(0, 16)
  id[6] = ((id[6] ?? 0) & 0x0f) | 0x80
  id[8] = ((id[8] ?? 0) & 0x3f) | 0x80
  const uuid = id.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  return `${JSON.stringify(
    { bomFormat: 'CycloneDX', specVersion: '1.6', serialNumber: `urn:uuid:${uuid}`, ...body },
    null,
    2,
  )}\n`
}

function main(args: readonly string[]): number {
  const [command, dir, version, commit, time, contents, out] = args
  if (command !== 'image' || out === undefined || dir === undefined || contents === undefined) {
    console.error(
      'usage: sbom.ts image <source dir> <version> <commit> <commit time> <contents> <out>',
    )
    return 2
  }
  const text = billOfMaterials(
    { version: version ?? '', commit: commit ?? '', time: Number(time) },
    (path) => readFileSync(join(dir, path), 'utf8'),
    imageContents(readFileSync(contents, 'utf8')),
  )
  writeFileSync(out, text)
  const parsed = JSON.parse(text) as { components: readonly unknown[] }
  console.log(`${out}: ${parsed.components.length} components of exponetdb ${version}`)
  return 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (e) {
    console.error(`the bill of materials failed: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
