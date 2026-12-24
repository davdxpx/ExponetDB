import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkManifest, type ReleaseKey, signManifest, verifyManifest } from './agent-signature.ts'
import type { GitHub, Release, ReleaseAsset } from './github.ts'
import { compareVersions, mustParseVersion, parseVersion } from './semver.ts'

/**
 * The package of a node agent release (versioning.md §8): which published
 * releases still lack it, and attaching the files `agent/node/packaging/build.sh`
 * built. An attached file is never replaced: the build is reproducible, so a
 * second run finds the same content or stops.
 */

const COMMIT = /^[0-9a-f]{40}$/
const TAG = /^node-agent@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** The version of a node agent release tag, or `undefined` for any other tag. */
export function agentVersion(tag: string): string | undefined {
  const version = TAG.exec(tag)?.[1]
  return version !== undefined && parseVersion(version) !== undefined ? version : undefined
}

/** Whether the version of tag `a` is above that of tag `b` (`undefined`: nothing to compare with). */
export function newerAgentRelease(a: string, b: string | undefined): boolean {
  const at = agentVersion(a)
  const than = b === undefined ? undefined : agentVersion(b)
  if (at === undefined || than === undefined) return at !== undefined
  return (
    compareVersions(mustParseVersion(at, 'node-agent'), mustParseVersion(than, 'node-agent')) > 0
  )
}

/** The tag of the newest published node agent release. */
export function newestAgentRelease(releases: readonly Release[]): string | undefined {
  let newest: string | undefined
  for (const { tag_name: tag, draft } of releases) {
    if (!draft && newerAgentRelease(tag, newest)) newest = tag
  }
  return newest
}

/** Releases built before the manifest existed have none; without release keys nothing is signed. */
export interface PackageParts {
  readonly manifest: boolean
  readonly signature: boolean
}

const manifestName = (version: string) => `exponetdb-node-${version}.manifest.json`
const signatureName = (version: string) => `${manifestName(version)}.sig`

/** The files of a release, in upload order: the checksums last, so they mark a complete package. */
export function packageFiles(version: string, parts: PackageParts): readonly string[] {
  return [
    `exponetdb-node-${version}-linux-amd64.tar.gz`,
    `exponetdb-node-${version}-linux-arm64.tar.gz`,
    `exponetdb-node-${version}.cdx.json`,
    ...(parts.manifest ? [manifestName(version)] : []),
    ...(parts.signature ? [signatureName(version)] : []),
    `exponetdb-node-${version}.SHA256SUMS`,
  ]
}

const uploaded = (r: Release, name: string): ReleaseAsset | undefined =>
  r.assets?.find((a) => a.name === name && a.state === 'uploaded')

export interface PackageState {
  /** The newest published release, when it lacks its package and can build one. */
  readonly due: string | undefined
  /** Whether that package has to be signed. */
  readonly sign: boolean
  /** Every other published release without a complete package, newest first. */
  readonly without: readonly string[]
}

/**
 * Which published node agent releases lack a complete package. Only the newest
 * is built (and retried by every cut run): a tag never moves, so an older one
 * that cannot be built would make every later run red. The others are named.
 * `partsAt` says what a tag's package consists of, `undefined` when the tag
 * cannot build one.
 */
export function packageState(
  releases: readonly Release[],
  partsAt: (tag: string) => PackageParts | undefined,
): PackageState {
  const published = releases
    .flatMap((release) => {
      const version = agentVersion(release.tag_name)
      return release.draft || version === undefined ? [] : [{ release, version }]
    })
    .sort((a, b) =>
      compareVersions(
        mustParseVersion(b.version, 'node-agent'),
        mustParseVersion(a.version, 'node-agent'),
      ),
    )
  const newest = published[0]?.release.tag_name
  let due: string | undefined
  let sign = false
  const without: string[] = []
  for (const { release, version } of published) {
    const tag = release.tag_name
    const complete = (parts: PackageParts) =>
      packageFiles(version, parts).every((f) => uploaded(release, f) !== undefined)
    if (tag !== newest) {
      // Judged by what every package has: a release from before the manifest or
      // the first key is not incomplete.
      if (!complete({ manifest: false, signature: false })) without.push(tag)
      continue
    }
    const base = complete({ manifest: false, signature: false })
    const parts = partsAt(tag)
    if (parts === undefined) {
      if (!base) without.push(tag)
    } else if (!complete(parts)) {
      due = tag
      sign = parts.signature
    }
  }
  return { due, sign, without }
}

const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex')

/**
 * Reads a built package and checks it is complete, matches its own checksums
 * and, from the first release with a manifest on, its manifest. `signed` says
 * whether its signature must lie next to it.
 */
export function readPackage(
  dir: string,
  version: string,
  signed = false,
): ReadonlyMap<string, Uint8Array> {
  const found = readdirSync(dir).sort()
  const manifest = found.includes(manifestName(version))
  const names = packageFiles(version, { manifest, signature: signed })
  if (found.join('\n') !== [...names].sort().join('\n')) {
    throw new Error(`${dir} holds ${found.join(', ') || 'nothing'}; expected ${names.join(', ')}`)
  }
  const files = new Map(names.map((n) => [n, new Uint8Array(readFileSync(join(dir, n)))]))
  const sums = names[names.length - 1] ?? ''
  // The signature is made later, from the finished package: the checksums do not name it.
  const expected = names
    .slice(0, -1)
    .filter((n) => n !== signatureName(version))
    .map((n) => `${sha256(files.get(n) ?? new Uint8Array())}  ${n}\n`)
    .join('')
  if (Buffer.from(files.get(sums) ?? []).toString('utf8') !== expected) {
    throw new Error(`${sums} does not match the files next to it`)
  }
  if (manifest) checkManifest(contentOf(files, manifestName(version)), version, archivesOf(files))
  return files
}

const contentOf = (files: ReadonlyMap<string, Uint8Array>, name: string) =>
  files.get(name) ?? new Uint8Array()

const archivesOf = (files: ReadonlyMap<string, Uint8Array>) =>
  new Map([...files].filter(([name]) => name.endsWith('.tar.gz')))

/**
 * Signs the manifest of a built package (ADR-0042 §2); returns the name and
 * content of the signature file. Only for the version and commit of the tag,
 * only when that commit is part of `main` and the release carries no other
 * build, and only with a key whose public half is one of `keys`: an agent
 * would refuse any other signature.
 */
export async function signPackage(
  gh: GitHub,
  release: ReleaseCommit,
  dir: string,
  seed: string,
  keys: readonly ReleaseKey[],
): Promise<{ readonly name: string; readonly content: string }> {
  const version = agentVersion(release.tag)
  if (version === undefined) throw new Error(`${release.tag} is not a node agent release tag`)
  if (!COMMIT.test(release.commit)) throw new Error('the commit of the tag is missing')
  const files = readPackage(dir, version)
  const manifest = files.get(manifestName(version))
  if (manifest === undefined) throw new Error(`${release.tag} has no manifest to sign`)
  checkManifest(manifest, version, archivesOf(files), release.commit)
  await onMain(gh, release)
  await compareWithRelease(gh, release.tag, files)
  const content = signManifest(manifest, seed)
  verifyManifest(manifest, content, keys)
  return { name: signatureName(version), content }
}

/** A tag and the commit it named when its package was due. */
export interface ReleaseCommit {
  readonly tag: string
  readonly commit: string
}

/**
 * A signature and an attested package speak for `main`: the commit is part of
 * it, and the tag still names that commit.
 */
async function onMain(gh: GitHub, { tag, commit }: ReleaseCommit): Promise<void> {
  const now = await gh.commitOfTag(tag)
  if (now !== commit) throw new Error(`${tag} names ${now}, not ${commit}`)
  if (!(await gh.isOnBranch(commit, 'main'))) throw new Error(`${tag} is not on main`)
}

/**
 * Compares a built package with what its published release already carries.
 * Other content under an existing name stops here, before anything is signed
 * or written: a release never mixes two builds.
 */
async function compareWithRelease(
  gh: GitHub,
  tag: string,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<{ release: Release; missing: string[]; done: string[] }> {
  const release = (await gh.listReleases()).find((r) => !r.draft && r.tag_name === tag)
  if (release === undefined) throw new Error(`${tag} is not a published release`)
  const missing: string[] = []
  const done: string[] = []
  for (const [name, content] of files) {
    const existing = uploaded(release, name)
    if (existing === undefined) {
      missing.push(name)
      continue
    }
    if (existing.digest !== `sha256:${sha256(content)}`) {
      throw new Error(
        `${tag} already carries ${name} with other content (${existing.digest ?? 'no digest'}); an attached file is never replaced`,
      )
    }
    done.push(`${name}: already attached`)
  }
  return { release, missing, done }
}

/**
 * Attaches a built package to its published release; returns what it did per
 * file. With `checkOnly` it makes every check and writes nothing. `keys` are the
 * public release keys: as soon as there is one, a package with a manifest is
 * attached only with a valid signature.
 */
export async function attachPackage(
  gh: GitHub,
  { tag, commit }: ReleaseCommit,
  dir: string,
  keys: readonly ReleaseKey[],
  checkOnly = false,
): Promise<string[]> {
  const version = agentVersion(tag)
  if (version === undefined) throw new Error(`${tag} is not a node agent release tag`)
  const signed = keys.length > 0 && existsSync(join(dir, manifestName(version)))
  if (!COMMIT.test(commit)) throw new Error('the commit of the tag is missing')
  const files = readPackage(dir, version, signed)
  const manifest = files.get(manifestName(version))
  if (manifest !== undefined) checkManifest(manifest, version, archivesOf(files), commit)
  if (signed) {
    const signature = Buffer.from(contentOf(files, signatureName(version))).toString('utf8')
    verifyManifest(contentOf(files, manifestName(version)), signature, keys)
  }
  await onMain(gh, { tag, commit })
  const { release, missing, done } = await compareWithRelease(gh, tag, files)
  if (checkOnly) return [...done, ...missing.map((name) => `${name}: to attach`)]
  for (const name of missing) {
    const broken = release.assets?.find((a) => a.name === name)
    if (broken !== undefined) await gh.deleteAsset(broken.id)
    const content = files.get(name) ?? new Uint8Array()
    const asset = await gh.uploadAsset(release.id, name, content)
    if (asset.state !== 'uploaded' || asset.size !== content.length) {
      throw new Error(`${name}: GitHub stored ${asset.size} of ${content.length} bytes`)
    }
    done.push(`${name}: attached (sha256 ${sha256(content)})`)
  }
  return done
}
