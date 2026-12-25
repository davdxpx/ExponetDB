import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Which CI jobs a change needs (pull-requests.md §5). A pull request that
 * changes documentation only skips the heavy jobs (PostgreSQL, browser,
 * image, Go, host, MCP and backup labs); the TypeScript and unit test jobs always
 * run, because the unit tests read the documentation (gate records, metrics, limits).
 * A push to main runs everything but the fault drills.
 *
 * The update lab runs only when the node agent or the CI itself changed. The fault drills run
 * every night, and for a pull request that changes them or what they break.
 *
 *   bun tooling/ci/changes.ts <base-sha> <head-sha>
 *     → `heavy`, `agent` and `drills` (each `true` or `false`) in $GITHUB_OUTPUT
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

/**
 * Files and directories (`…/`) whose change starts the fault drills (nightly-drills.yml). Only what a
 * drill runs: `internal/hostsetup` is not here, because no drill runs `setup` or `remove`. Its own checks are
 * required ones (`update-lab`, `node-pg`).
 */
export const DRILL_PATHS: readonly string[] = [
  '.github/workflows/nightly-drills.yml',
  'apps/server/test/drills/',
  'apps/server/test/host/',
  'apps/server/test/support/',
  'apps/server/vitest.drill.config.ts',
  'packages/testkit/src/proxy.ts',
  'agent/node/internal/helper/storage_drill_test.go',
  'agent/node/internal/helper/ledger_test.go',
  'agent/node/cmd/exponetdb-node/',
  'agent/node/internal/agent/',
  'agent/node/internal/journal/',
  'agent/node/internal/testdisk/',
  'agent/node/internal/replica/',
  'agent/node/packaging/systemd/',
  'tooling/dev/agent-abilities.txt',
  'tooling/dev/mixed-versions.sh',
  'tooling/dev/node-clusters.sh',
  'tooling/dev/slow-postgres.sh',
]

/** Fails safe like the heavy jobs. */
export function needsDrills(paths: readonly string[]): boolean {
  return (
    paths.length === 0 ||
    paths.some((p) => DRILL_PATHS.some((d) => (d.endsWith('/') ? p.startsWith(d) : p === d)))
  )
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [base, head] = process.argv.slice(2)
  let heavy = true
  let agent = true
  // A push runs none: the drills run every night on main.
  let drills = false
  let reason = 'push or no base: everything but the drills runs'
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
    drills = needsDrills(paths)
    reason = heavy
      ? `${paths.length} changed files include code: everything runs`
      : `${paths.length} changed files are documentation only: heavy jobs skipped`
  }
  console.log(`heavy=${heavy} agent=${agent} drills=${drills} (${reason})`)
  const out = process.env['GITHUB_OUTPUT']
  if (out !== undefined && out !== '') {
    appendFileSync(out, `heavy=${heavy}\nagent=${agent}\ndrills=${drills}\n`)
  }
}
