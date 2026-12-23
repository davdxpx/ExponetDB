import { spawnSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as shared from '../../vitest.shared.ts'
import { ENTRIES } from '../checks/verify-host.ts'

/**
 * Regression guards of the test-infrastructure fixes of the first campaign (VC-131, VC-132): the
 * time zone, the model evals without a key and the names they print. CI runs in UTC and without
 * a key, so a revert of any of them used to be green.
 */
const root = new URL('../../', import.meta.url)

describe('TC-049: tests that format a time expect UTC', () => {
  it('has every shared vitest config run its tests with TZ=UTC', () => {
    const configs = Object.entries(shared).filter(
      (e): e is [string, { test: { env?: Record<string, string> } }] =>
        typeof e[1] === 'object' && e[1] !== null && 'test' in e[1],
    )
    expect(configs.length).toBeGreaterThanOrEqual(5)
    for (const [name, config] of configs) {
      expect(config.test.env?.['TZ'], name).toBe('UTC')
    }
  })
})

describe('passwords of the shared login roles', () => {
  // The usual written forms: the name itself, a template of it, ROLE_NAMES or a constant LOGIN,
  // also inside an escaping call. A text check cannot see through every variable; the rule is in
  // local-development.md §5a.
  const SETS_PASSWORD =
    /ALTER\s+(?:ROLE|USER)\s+"?(exponetdb_(?:\w+|\$\{[^}]*\})|\$\{[^}]*\b(?:ROLE_NAMES|LOGIN)\b[^}]*\})"?[^;`'"]*?\bPASSWORD\b/gi
  const rolesSet = (text: string) => [...text.matchAll(SETS_PASSWORD)].map((m) => m[1])

  it('finds the statement that broke the logins of other suites (CI 2026-12-22)', () => {
    for (const text of [
      'ALTER ROLE exponetdb_reader PASSWORD x',
      'alter user "exponetdb_reader"\n  with password x',
      `ALTER ROLE exponetdb_\${role} PASSWORD x`,
      `ALTER ROLE \${ROLE_NAMES.reader} PASSWORD x`,
      `ALTER ROLE \${c.escapeIdentifier(ROLE_NAMES[role])} PASSWORD x`,
      `ALTER ROLE \${LOGIN} NOCREATEDB PASSWORD x`,
    ]) {
      expect(rolesSet(text), text).toHaveLength(1)
    }
    for (const text of [
      `ALTER ROLE \${ROLE_NAMES.reader} SET work_mem = x`,
      `ALTER ROLE \${role} PASSWORD x`,
    ]) {
      expect(rolesSet(text), text).toEqual([])
    }
  })

  it('are changed on the rotation server only: every suite logs in with them on the others', () => {
    const files = globSync('{apps,packages}/*/test/**/*.ts', { cwd: root }).sort()
    expect(files.length).toBeGreaterThan(100)
    const setting = files
      .filter((f) => !/\.lab\.test\.ts$/.test(f)) // a lab starts servers of its own
      .flatMap((f) => rolesSet(readFileSync(new URL(f, root), 'utf8')).map((r) => `${f}: ${r}`))
    // Everyone else calls the test kit's `setRolePassword`. The rotation of the verifier (`LOGIN`)
    // holds the kit's verifier-password lock, which the integration suites against the target
    // servers take.
    const rotation = `apps/server/test/node-credential-rotation.int.test.ts: \${LOGIN}`
    expect(setting).toEqual([
      rotation,
      rotation,
      // The text of the product's statement; nothing runs it.
      'packages/postgres/test/adapter.test.ts: exponetdb_reader',
    ])
  })
})

describe('TC-050: the model evals', () => {
  const evals = readFileSync(new URL('apps/server/test/mcp-evals.model.test.ts', root), 'utf8')
  const entry = ENTRIES.find((e) => e.command.includes('mcp:evals'))

  it('names, in verify:host, the key variable the test reads', () => {
    expect(entry).toBeDefined()
    const key = /\b(EXDB_EVAL_ANTHROPIC_API_KEY)\b/.exec(entry?.needs ?? '')?.[1]
    expect(key).toBe('EXDB_EVAL_ANTHROPIC_API_KEY')
    expect(evals).toContain(`process.env['${key}']`)
    // The bare name of the vendor's own variable is not what the test reads.
    expect(entry?.needs.replace('EXDB_EVAL_ANTHROPIC_API_KEY', '')).not.toContain(
      'ANTHROPIC_API_KEY',
    )
  })

  it('skips every task without a key, with the NOT RUN message, and exits 0', () => {
    const env = { ...process.env }
    delete env['EXDB_EVAL_ANTHROPIC_API_KEY']
    const run = spawnSync('bunx', ['vitest', 'run', '--config', 'vitest.evals.config.ts'], {
      cwd: new URL('apps/server/', root),
      env,
      encoding: 'utf8',
      timeout: 120_000,
    })
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colors from the report
    const out = `${run.stdout}${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, '')
    expect(run.status, out).toBe(0)
    expect(out).toMatch(/Tests\s+\d+ skipped/)
    expect(out).not.toMatch(/Tests\s+\d+ passed/)
  }, 150_000)
})
