import { createHash } from 'node:crypto'
import { compareFourPart, parseFourPart } from './fourpart.ts'
import type { GitHub, Release } from './github.ts'

/**
 * The bill of materials of an exponetdb release (versioning.md §8): which
 * published release still lacks it, and attaching it. The document itself is
 * made by sbom.ts from the text at the tag.
 */

const PREFIX = 'exponetdb@'

/** The version of an exponetdb release tag, or `undefined` for any other tag. */
export function serverVersion(tag: string): string | undefined {
  const version = tag.startsWith(PREFIX) ? tag.slice(PREFIX.length) : ''
  return parseFourPart(version) === undefined ? undefined : version
}

export const sbomName = (version: string) => `exponetdb-${version}.cdx.json`

const uploaded = (r: Release, name: string) =>
  r.assets?.find((a) => a.name === name && a.state === 'uploaded')

/**
 * The newest published release when it has no bill of materials yet. Only the
 * newest: each cut run tries it again, and an older one that cannot be
 * described would make every later run red.
 */
export function releaseWithoutSbom(releases: readonly Release[]): string | undefined {
  const newest = releases
    .flatMap((release) => {
      const version = serverVersion(release.tag_name)
      const parsed = version === undefined ? undefined : parseFourPart(version)
      return release.draft || version === undefined || parsed === undefined
        ? []
        : [{ release, version, parsed }]
    })
    .sort((a, b) => compareFourPart(b.parsed, a.parsed))[0]
  return newest === undefined || uploaded(newest.release, sbomName(newest.version)) !== undefined
    ? undefined
    : newest.release.tag_name
}

/** Attaches the document to its published release; one that is there is never replaced. */
export async function attachSbom(gh: GitHub, tag: string, content: Uint8Array): Promise<string> {
  const version = serverVersion(tag)
  if (version === undefined) throw new Error(`${tag} is not an exponetdb release tag`)
  const document = JSON.parse(Buffer.from(content).toString('utf8')) as {
    metadata?: { component?: { name?: string; version?: string } }
  }
  const { name, version: described } = document.metadata?.component ?? {}
  if (name !== 'exponetdb' || described !== version) {
    throw new Error(`the bill of materials describes ${name} ${described}, not ${tag}`)
  }
  const file = sbomName(version)
  const release = (await gh.listReleases()).find((r) => !r.draft && r.tag_name === tag)
  if (release === undefined) throw new Error(`${tag} is not a published release`)
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`
  const existing = uploaded(release, file)
  if (existing !== undefined) {
    if (existing.digest === digest) return `${file}: already attached`
    throw new Error(
      `${tag} already carries ${file} with other content (${existing.digest ?? 'no digest'}); an attached file is never replaced`,
    )
  }
  const broken = release.assets?.find((a) => a.name === file)
  if (broken !== undefined) await gh.deleteAsset(broken.id)
  const asset = await gh.uploadAsset(release.id, file, content)
  if (asset.state !== 'uploaded' || asset.size !== content.length) {
    throw new Error(`${file}: GitHub stored ${asset.size} of ${content.length} bytes`)
  }
  return `${file}: attached (${digest})`
}
