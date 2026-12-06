import type { VersionFile } from './components.ts'

/**
 * Reading and writing the version of a component in its files, as pure text
 * transforms: only the version literal changes, so formatting, key order and
 * comments stay byte-identical (Biome stays green after a release commit).
 */

const PACKAGE_JSON = /^(\s*"version"\s*:\s*")([^"]*)(")/m

function tsConst(name: string): RegExp {
  return new RegExp(`^(export const ${name} = ')([^']*)(')`, 'm')
}

function dockerArg(name: string): RegExp {
  return new RegExp(`^(ARG ${name}=)(\\S+)()$`, 'gm')
}

function pattern(file: VersionFile): RegExp {
  switch (file.kind) {
    case 'package-json':
      return PACKAGE_JSON
    case 'ts-const':
      return tsConst(file.name)
    case 'dockerfile-arg':
      return dockerArg(file.name)
    case 'plain':
      return /^()(\S+)()\n?$/
    case 'bun-lock-workspace':
      return new RegExp(
        `^( {4}"${file.workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}": \\{\\n {6}"name": "[^"]*",\\n {6}"version": ")([^"]*)(")`,
        'm',
      )
  }
}

/** The version a file declares; for a Dockerfile every `ARG` line must agree. */
export function readVersion(file: VersionFile, text: string): string {
  const re = pattern(file)
  if (re.global) {
    const found = [...text.matchAll(re)].map((m) => m[2] ?? '')
    const distinct = [...new Set(found)]
    if (distinct.length !== 1) {
      throw new Error(
        `${file.path}: expected one version in ARG ${file.kind === 'dockerfile-arg' ? file.name : ''}, found ${found.length === 0 ? 'none' : distinct.join(', ')}`,
      )
    }
    return distinct[0] ?? ''
  }
  const m = re.exec(text)
  if (m === null) throw new Error(`${file.path}: no version found (${file.kind})`)
  return m[2] ?? ''
}

export function writeVersion(file: VersionFile, text: string, version: string): string {
  readVersion(file, text)
  if (file.kind === 'plain') return `${version}\n`
  return text.replace(
    pattern(file),
    (_all, a: string, _v: string, c: string) => `${a}${version}${c}`,
  )
}

export const CHANGELOG_HEADER = (title: string) =>
  `# Changelog: ${title}\n\nWritten by the release train (exponetdb-docs/12-operations/versioning.md); newest first.\nEvery entry is the title of a merged pull request.\n`

/** Inserts a released section below the header (the file is created when missing). */
export function prependChangelog(
  existing: string | undefined,
  title: string,
  section: string,
): string {
  const header = CHANGELOG_HEADER(title)
  const body =
    existing === undefined
      ? ''
      : existing.startsWith(header)
        ? existing.slice(header.length)
        : existing
  return `${header}\n${section.trimEnd()}\n${body.length > 0 ? `\n${body.replace(/^\n+/, '')}` : ''}`
}
