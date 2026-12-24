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
 * The update lab runs only when the node agent or the CI itself changed.
 *
 *   bun tooling/ci/changes.ts <base-sha> <head-sha>
 *     → `heavy=true|false` and `agent=true|false` in $GITHUB_OUTPUT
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

/** The node agent, or what decides whether its lab runs. Fails safe like the heavy jobs. */
export function needsUpdateLab(paths: readonly string[]): boolean {
  return (
    paths.length === 0 ||
    paths.some(
      (p) =>
        p.startsWith('agent/node/') ||
        p === '.github/workflows/ci.yml' ||
        p === 'tooling/ci/changes.ts' ||
        p === 'tooling/ci/pull-images.sh',
    )
  )
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [base, head] = process.argv.slice(2)
  let heavy = true
  let agent = true
  let reason = 'push or no base: everything runs'
  if (base !== undefined && base !== '' && head !== undefined && head !== '') {
    // -z: without it git quotes names with special characters, and no prefix matches.
    const paths = execFileSync(
      'git',
      ['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`],
      {
        encoding: 'utf8',
      },
    )
      .split('\0')
      .filter((p) => p.length > 0)
    heavy = needsHeavyJobs(paths)
    agent = needsUpdateLab(paths)
    reason = heavy
      ? `${paths.length} changed files include code: everything runs`
      : `${paths.length} changed files are documentation only: heavy jobs skipped`
  }
  console.log(`heavy=${heavy} agent=${agent} (${reason})`)
  const out = process.env['GITHUB_OUTPUT']
  if (out !== undefined && out !== '') appendFileSync(out, `heavy=${heavy}\nagent=${agent}\n`)
}
