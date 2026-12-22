import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Which CI jobs a change needs (pull-requests.md §5). A pull request that
 * changes documentation only skips the heavy jobs (PostgreSQL, browser,
 * image, Go, host, MCP and backup labs); the TypeScript and unit test jobs always
 * run, because the unit tests read the documentation (gate records, metrics, limits).
 * A push to main always runs everything.
 *
 *   bun tooling/ci/changes.ts <base-sha> <head-sha>   → `heavy=true|false` in $GITHUB_OUTPUT
 */

/** Documents no heavy job reads; everything else counts as code. */
export function isDocsPath(path: string): boolean {
  // Shipped with the node agent release (packaging/build.sh).
  if (path === 'exponetdb-docs/12-operations/node-runbook.md') return false
  if (path.startsWith('exponetdb-docs/')) return true
  // Top-level Markdown, except the notices that the image and the CLI ship.
  if (/^[^/]+\.md$/.test(path)) return path !== 'THIRD_PARTY_NOTICES.md'
  return (
    path.startsWith('.github/ISSUE_TEMPLATE/') ||
    path === '.github/pull_request_template.md' ||
    path === '.github/labels.yml'
  )
}

/** Fails safe: no files (an unreadable diff) means "run everything". */
export function needsHeavyJobs(paths: readonly string[]): boolean {
  return paths.length === 0 || !paths.every(isDocsPath)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [base, head] = process.argv.slice(2)
  let heavy = true
  let reason = 'push or no base: everything runs'
  if (base !== undefined && base !== '' && head !== undefined && head !== '') {
    const paths = execFileSync(
      'git',
      ['diff', '--name-only', '--no-renames', `${base}...${head}`],
      {
        encoding: 'utf8',
      },
    )
      .split('\n')
      .filter((p) => p.length > 0)
    heavy = needsHeavyJobs(paths)
    reason = heavy
      ? `${paths.length} changed files include code: everything runs`
      : `${paths.length} changed files are documentation only: heavy jobs skipped`
  }
  console.log(`heavy=${heavy} (${reason})`)
  const out = process.env['GITHUB_OUTPUT']
  if (out !== undefined && out !== '') appendFileSync(out, `heavy=${heavy}\n`)
}
