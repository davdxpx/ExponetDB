/**
 * The checks of the import-analysis form before it asks for a plan
 * (`ImportAnalysisRequest.files`): the server checks again; these only spare
 * a round trip with up to 16 MiB of SQL. Unit-tested.
 */
export interface LegacyFile {
  readonly name: string
  readonly text: string
}

/** The contract's limits: 1,000 files, 4 MiB each, 8 MiB of UTF-8 in all. */
export const LEGACY_FILE_LIMIT = 1000
export const LEGACY_FILE_BYTES = 4 * 1024 * 1024
export const LEGACY_TOTAL_BYTES = 8 * 1024 * 1024
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,195}\.sql$/

/** The files in the order they are replayed: by name, code point by code point (a timestamp prefix orders them). */
export function sortLegacyFiles(files: readonly LegacyFile[]): readonly LegacyFile[] {
  return [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

export type LegacyFilesProblem = 'none' | 'name' | 'tooMany' | 'tooLarge'

export function legacyFilesProblem(files: readonly LegacyFile[]): LegacyFilesProblem | undefined {
  if (files.length === 0) return 'none'
  if (files.length > LEGACY_FILE_LIMIT) return 'tooMany'
  if (files.some((file) => !NAME.test(file.name))) return 'name'
  const encoder = new TextEncoder()
  let total = 0
  for (const file of files) {
    const bytes = encoder.encode(file.text).length
    if (bytes > LEGACY_FILE_BYTES) return 'tooLarge'
    total += bytes
  }
  return total > LEGACY_TOTAL_BYTES ? 'tooLarge' : undefined
}
