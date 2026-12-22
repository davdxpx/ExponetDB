import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GitHub, Release, ReleaseAsset } from './github.ts'
import { compareVersions, mustParseVersion } from './semver.ts'

/**
 * The package of a node agent release (versioning.md §8): which published
 * releases still lack it, and attaching the files `agent/node/packaging/build.sh`
 * built. An attached file is never replaced: the build is reproducible, so a
 * second run finds the same content or stops.
 */

const TAG = /^node-agent@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** The version of a node agent release tag, or `undefined` for any other tag. */
export function agentVersion(tag: string): string | undefined {
  return TAG.exec(tag)?.[1]
}

/** The files of a release, in upload order: the checksums last, so they mark a complete package. */
export function packageFiles(version: string): readonly string[] {
  return [
    `exponetdb-node-${version}-linux-amd64.tar.gz`,
    `exponetdb-node-${version}-linux-arm64.tar.gz`,
    `exponetdb-node-${version}.cdx.json`,
    `exponetdb-node-${version}.SHA256SUMS`,
  ]
}

const uploaded = (r: Release, name: string): ReleaseAsset | undefined =>
  r.assets?.find((a) => a.name === name && a.state === 'uploaded')

export interface PackageState {
  /** The newest published release, when it lacks its package and can build one. */
  readonly due: string | undefined
  /** Every other published release without a complete package, newest first. */
  readonly without: readonly string[]
}

/**
 * Which published node agent releases lack a complete package. Only the newest
 * is built (and retried by every cut run): a tag never moves, so an older one
 * that cannot be built would make every later run red. The others are named.
 */
export function packageState(
  releases: readonly Release[],
  buildsPackage: (tag: string) => boolean,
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
  const lacking = published
    .filter((p) => !packageFiles(p.version).every((f) => uploaded(p.release, f) !== undefined))
    .map((p) => p.release.tag_name)
  const newest = published[0]?.release.tag_name
  const due = lacking.find((tag) => tag === newest && buildsPackage(tag))
  return { due, without: lacking.filter((tag) => tag !== due) }
}

const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex')

/** Reads a built package and checks it is complete and matches its own checksums. */
export function readPackage(dir: string, version: string): Map<string, Uint8Array> {
  const names = packageFiles(version)
  const found = readdirSync(dir).sort()
  if (found.join('\n') !== [...names].sort().join('\n')) {
    throw new Error(`${dir} holds ${found.join(', ') || 'nothing'}; expected ${names.join(', ')}`)
  }
  const files = new Map(names.map((n) => [n, new Uint8Array(readFileSync(join(dir, n)))]))
  const sums = names[names.length - 1] ?? ''
  const expected = names
    .slice(0, -1)
    .map((n) => `${sha256(files.get(n) ?? new Uint8Array())}  ${n}\n`)
    .join('')
  if (Buffer.from(files.get(sums) ?? []).toString('utf8') !== expected) {
    throw new Error(`${sums} does not match the files next to it`)
  }
  return files
}

/**
 * Attaches a built package to its published release; returns what it did per
 * file. With `checkOnly` it makes every check and writes nothing.
 */
export async function attachPackage(
  gh: GitHub,
  tag: string,
  dir: string,
  checkOnly = false,
): Promise<string[]> {
  const version = agentVersion(tag)
  if (version === undefined) throw new Error(`${tag} is not a node agent release tag`)
  const files = readPackage(dir, version)
  const release = (await gh.listReleases()).find((r) => !r.draft && r.tag_name === tag)
  if (release === undefined) throw new Error(`${tag} is not a published release`)
  // Compare everything before the first write: a release never mixes two builds.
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
