import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GitHub, Release, ReleaseAsset } from './github.ts'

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

/** The tags of published node agent releases without a complete package, oldest first. */
export function releasesWithoutPackage(
  releases: readonly Release[],
  buildsPackage: (tag: string) => boolean,
): string[] {
  return releases
    .filter((r) => {
      const version = agentVersion(r.tag_name)
      return (
        !r.draft &&
        version !== undefined &&
        !packageFiles(version).every((f) => uploaded(r, f) !== undefined) &&
        buildsPackage(r.tag_name)
      )
    })
    .map((r) => r.tag_name)
    .reverse()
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

/** Attaches a built package to its published release; returns what it did per file. */
export async function attachPackage(gh: GitHub, tag: string, dir: string): Promise<string[]> {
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
