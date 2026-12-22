import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  COMPONENTS,
  closure,
  componentsForPaths,
  isShippedPath,
  LOCK_PATH,
  lockClosure,
  parseLock,
  pathRules,
  readPathRules,
  readWorkspaces,
  type Workspace,
} from '../release/components.ts'
import { isReleaseSubject, parseTitle } from '../release/conventional.ts'
import { prependChangelog, readVersion, writeVersion } from '../release/files.ts'
import {
  applyStep,
  applySteps,
  compareFourPart,
  formatFourPart,
  parseFourPart,
} from '../release/fourpart.ts'
import { lockKeys } from '../release/git.ts'
import { isVersionOf, tagVersion } from '../release/scheme.ts'
import { bump, compareVersions, formatVersion, parseVersion } from '../release/semver.ts'
import {
  type Change,
  classify,
  decideCut,
  entryText,
  escapeText,
  isUrgent,
  type Pending,
  pendingFor,
  renderPlan,
  renderRelease,
  unattributed,
} from '../release/train.ts'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const v = (s: string) => {
  const parsed = parseVersion(s)
  if (parsed === undefined) throw new Error(s)
  return parsed
}
const next = (s: string, level: Parameters<typeof bump>[1], forceMajor = false) =>
  formatVersion(bump(v(s), level, { forceMajor }))

describe('semantic versions', () => {
  it('parses and formats releases and pre-releases, refuses build metadata', () => {
    expect(formatVersion(v('0.2.0'))).toBe('0.2.0')
    expect(formatVersion(v('1.0.0-alpha.1'))).toBe('1.0.0-alpha.1')
    expect(parseVersion('1.0.0+build')).toBeUndefined()
    expect(parseVersion('01.0.0')).toBeUndefined()
    expect(parseVersion('1.0')).toBeUndefined()
  })

  it('orders by SemVer precedence', () => {
    const sorted = ['1.0.0', '0.10.0', '1.0.0-alpha.2', '0.9.1', '1.0.0-alpha.10', '1.0.0-beta']
      .map(v)
      .sort(compareVersions)
      .map(formatVersion)
    expect(sorted).toEqual([
      '0.9.1',
      '0.10.0',
      '1.0.0-alpha.2',
      '1.0.0-alpha.10',
      '1.0.0-beta',
      '1.0.0',
    ])
  })

  it('raises the minor version for a breaking change while 0.x, the major from 1.0', () => {
    expect(next('0.2.3', 'major')).toBe('0.3.0')
    expect(next('0.2.3', 'minor')).toBe('0.3.0')
    expect(next('0.2.3', 'patch')).toBe('0.2.4')
    expect(next('0.2.3', 'none')).toBe('0.2.3')
    expect(next('1.4.2', 'major')).toBe('2.0.0')
    expect(next('1.4.2', 'minor')).toBe('1.5.0')
    expect(next('1.4.2', 'patch')).toBe('1.4.3')
  })

  it('leaves 0.x only through the deliberate major label', () => {
    expect(next('0.9.3', 'patch', true)).toBe('1.0.0')
    expect(next('0.9.3', 'none', true)).toBe('1.0.0')
    // On a pre-release the deliberate step is the release itself, never the next major.
    expect(next('1.0.0-alpha.1', 'none', true)).toBe('1.0.0')
    expect(next('1.0.0-alpha.1', 'major', true)).toBe('1.0.0')
  })

  it('counts a pre-release up instead of leaving it', () => {
    expect(next('1.0.0-alpha.1', 'major')).toBe('1.0.0-alpha.2')
    expect(next('1.0.0-alpha.1', 'patch')).toBe('1.0.0-alpha.2')
    expect(next('1.0.0-rc', 'patch')).toBe('1.0.0-rc.1')
    expect(next('1.0.0-alpha.1', 'none')).toBe('1.0.0-alpha.1')
  })
})

describe('Conventional Commit titles', () => {
  it('accepts the shapes in use on main', () => {
    for (const t of [
      'feat(migrations): declared forward fix for a dependency whose verification failed',
      'fix: plan acceptance meets a backup requirement through the backup catalog (P6)',
      'docs: REOSA production on reos-db-01 becomes a managed target (P1 to P7, OD-72)',
      'feat(cli,sdk)!: drop the v1 token store',
      'security(auth): refuse a replayed passkey assertion',
    ]) {
      expect(parseTitle(t), t).toMatchObject({ ok: true })
    }
  })

  it('reads type, scope, breaking mark and the merge suffix', () => {
    const r = parseTitle('feat(cli)!: a new flag (#77)', { merge: true })
    expect(r).toEqual({
      ok: true,
      title: { type: 'feat', scope: 'cli', breaking: true, description: 'a new flag', pr: 77 },
    })
  })

  it.each([
    ['Fix the thing', 'not "<type>'],
    ['feature: a thing', '"feature" is not a known type'],
    ['feat(CLI): a thing', 'scope'],
    ['feat: a thing.', 'punctuation'],
    ['feat: WIP a thing', 'draft'],
    ['feat: a thing (#12)', '"(#N)"'],
    ['feat:  a thing', 'surrounding spaces'],
    [`feat: ${'x'.repeat(100)}`, 'at most 100'],
  ])('refuses %j', (title, problem) => {
    const r = parseTitle(title)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toContain(problem)
  })

  it('recognizes release commits', () => {
    expect(isReleaseSubject('chore(release): exponetdb@0.3.0 [skip ci]')).toBe(true)
    expect(isReleaseSubject('chore: release notes')).toBe(false)
  })
})

describe('components and their paths', () => {
  const ws: Workspace[] = [
    { dir: 'apps/server', name: '@x/server', deps: ['@x/application'] },
    { dir: 'apps/web', name: '@x/web', deps: ['@x/ui', '@x/sdk'] },
    { dir: 'apps/cli', name: '@x/cli', deps: ['@x/contracts', '@x/sdk'] },
    { dir: 'packages/application', name: '@x/application', deps: ['@x/contracts'] },
    { dir: 'packages/contracts', name: '@x/contracts', deps: [] },
    { dir: 'packages/ui', name: '@x/ui', deps: [] },
    { dir: 'packages/sdk', name: '@x/sdk', deps: [] },
    { dir: 'packages/testkit', name: '@x/testkit', deps: [] },
  ]

  it('follows run-time workspace dependencies transitively', () => {
    expect(closure(ws, ['apps/server', 'apps/web'])).toEqual([
      'apps/server',
      'apps/web',
      'packages/application',
      'packages/contracts',
      'packages/sdk',
      'packages/ui',
    ])
    expect(closure(ws, ['apps/cli'])).toEqual(['apps/cli', 'packages/contracts', 'packages/sdk'])
  })

  it('maps a change to every component that ships it', () => {
    const rules = pathRules(ws)
    expect(componentsForPaths(rules, ['packages/contracts/src/a.ts'])).toEqual(['exponetdb', 'cli'])
    expect(componentsForPaths(rules, ['packages/ui/src/button.tsx'])).toEqual(['exponetdb'])
    expect(componentsForPaths(rules, ['agent/node/internal/x.go'])).toEqual(['node-agent'])
    expect(componentsForPaths(rules, ['exponetdb-docs/12-operations/node-runbook.md'])).toEqual([
      'node-agent',
    ])
    expect(componentsForPaths(rules, ['packages/sdk/src/client.ts'])).toEqual([
      'exponetdb',
      'cli',
      'sdk',
    ])
    expect(componentsForPaths(rules, ['Dockerfile'])).toEqual(['exponetdb'])
    // Root manifests and the lockfile as a whole count for nothing (see the lockfile test).
    expect(componentsForPaths(rules, ['bun.lock', 'package.json'])).toEqual([])
    expect(componentsForPaths(rules, ['packages/testkit/src/a.ts'])).toEqual([])
    expect(componentsForPaths(rules, ['exponetdb-docs/README.md', '.github/x.yml'])).toEqual([])
    expect(componentsForPaths(rules, ['apps/server/package.json.bak'])).toEqual(['exponetdb'])
    // exact paths are not prefixes
    expect(componentsForPaths(rules, ['package.json5'])).toEqual([])
  })

  it('counts a lockfile change only for the components that ship a changed package', () => {
    const wsx: Workspace[] = [
      { dir: 'apps/server', name: '@x/server', deps: [], external: ['hono'] },
      { dir: 'apps/web', name: '@x/web', deps: [], external: [] },
      { dir: 'apps/cli', name: '@x/cli', deps: [], external: ['yargs'] },
      { dir: 'packages/sdk', name: '@x/sdk', deps: [], external: [] },
    ]
    const lock = parseLock(`{
      "lockfileVersion": 1,
      "packages": {
        "hono": ["hono@4.13.23", "", {}, "sha512-a"],
        "yargs": ["yargs@18.0.0", "", { "dependencies": { "cliui": "^9", "y18n": "^5" } }, "sha512-b"],
        "yargs/cliui": ["cliui@9.0.1", "", {}, "sha512-c"],
        "cliui": ["cliui@8.0.0", "", {}, "sha512-d"],
        "y18n": ["y18n@5.0.8", "", {}, "sha512-e"],
        "vitest": ["vitest@5.0.3", "", { "dependencies": { "tinypool": "1" } }, "sha512-f"],
        "tinypool": ["tinypool@1.0.0", "", {}, "sha512-g"],
      },
    }`)
    expect([...lockClosure(lock, ['yargs'])].sort()).toEqual(['y18n', 'yargs', 'yargs/cliui'])
    const rules = pathRules(wsx, lock)
    expect(componentsForPaths(rules, [`${LOCK_PATH}hono`])).toEqual(['exponetdb'])
    expect(componentsForPaths(rules, [`${LOCK_PATH}yargs/cliui`])).toEqual(['cli'])
    // The un-nested cliui@8 belongs to nobody that ships; dev tools never count.
    expect(
      componentsForPaths(rules, [
        `${LOCK_PATH}cliui`,
        `${LOCK_PATH}vitest`,
        `${LOCK_PATH}tinypool`,
      ]),
    ).toEqual([])
    const diff = [
      '@@ -82 +82 @@',
      '-        "hono": "4.13.13",',
      '+        "hono": "4.13.23",',
      '-    "hono": ["hono@4.13.13", "", {}, "sha512-x"],',
      '+    "hono": ["hono@4.13.23", "", {}, "sha512-a"],',
      '+    "@scope/pkg": ["@scope/pkg@1.0.0", "", {}, "sha512-y"],',
      '+    "cross-spawn": "7.1.2",',
    ].join('\n')
    expect(lockKeys(diff)).toEqual(['@scope/pkg', 'hono'])
  })

  it('reads the real lockfile: shipped runtime packages count, dev tools do not', () => {
    const real = readPathRules(ROOT)
    expect(componentsForPaths(real, [`${LOCK_PATH}hono`])).toEqual(['exponetdb'])
    expect(componentsForPaths(real, [`${LOCK_PATH}vitest`, `${LOCK_PATH}@biomejs/biome`])).toEqual(
      [],
    )
  })

  it('never counts tests, fixtures or changelogs', () => {
    expect(isShippedPath('apps/server/test/a.test.ts')).toBe(false)
    expect(isShippedPath('apps/server/src/a.test.ts')).toBe(false)
    expect(isShippedPath('agent/node/internal/x_test.go')).toBe(false)
    expect(isShippedPath('agent/node/internal/testdata/a.json')).toBe(false)
    expect(isShippedPath('apps/cli/CHANGELOG.md')).toBe(false)
    expect(isShippedPath('apps/cli/src/main.ts')).toBe(true)
  })

  it('resolves the real workspaces of this repository', () => {
    const rules = pathRules(readWorkspaces(ROOT))
    const of = (id: string) => rules.find((r) => r.id === id)?.paths ?? []
    expect(of('exponetdb')).toEqual(
      expect.arrayContaining([
        'apps/server/',
        'apps/web/',
        'packages/application/',
        'packages/ui/',
        'Dockerfile',
      ]),
    )
    expect(of('exponetdb')).not.toContain('packages/testkit/')
    expect(of('exponetdb')).not.toContain('apps/cli/')
    expect(of('cli')).toEqual(expect.arrayContaining(['apps/cli/', 'packages/contracts/']))
    expect(of('cli')).not.toContain('apps/server/')
  })

  it('reads one consistent version per component from the files in the tree', async () => {
    const { readFileSync } = await import('node:fs')
    for (const c of COMPONENTS) {
      const versions = c.versionFiles.map((f) =>
        readVersion(f, readFileSync(`${ROOT}${f.path}`, 'utf8')),
      )
      expect(new Set(versions).size, c.id).toBe(1)
      expect(isVersionOf(c, versions[0] ?? ''), c.id).toBe(true)
    }
  })
})

describe('version files', () => {
  it('changes only the version literal', () => {
    const pkg =
      '{\n  "name": "@x/cli",\n  "version": "0.6.0",\n  "dependencies": { "a": "1.0.0" }\n}\n'
    const f = { kind: 'package-json', path: 'p.json' } as const
    expect(readVersion(f, pkg)).toBe('0.6.0')
    expect(writeVersion(f, pkg, '0.7.0')).toBe(pkg.replace('0.6.0', '0.7.0'))

    const ts = "/** doc */\nexport const CLI_VERSION = '0.6.0'\nexport const X = '1'\n"
    const t = { kind: 'ts-const', path: 'v.ts', name: 'CLI_VERSION' } as const
    expect(writeVersion(t, ts, '0.6.1')).toBe(ts.replace('0.6.0', '0.6.1'))

    const docker = 'FROM a\nARG EXPONETDB_VERSION=0.2.0\nFROM b\nARG EXPONETDB_VERSION=0.2.0\n'
    const d = { kind: 'dockerfile-arg', path: 'Dockerfile', name: 'EXPONETDB_VERSION' } as const
    expect(writeVersion(d, docker, '0.3.0')).toBe(docker.replaceAll('0.2.0', '0.3.0'))
    expect(() => readVersion(d, 'ARG EXPONETDB_VERSION=1\nARG EXPONETDB_VERSION=2\n')).toThrow(
      /one version/,
    )

    const plain = { kind: 'plain', path: 'VERSION' } as const
    expect(readVersion(plain, '0.7.1\n')).toBe('0.7.1')
    expect(writeVersion(plain, '0.7.1\n', '0.7.2')).toBe('0.7.2\n')
    expect(() => readVersion(f, '{}')).toThrow(/no version/)
  })

  it('prepends released sections below one header', () => {
    const first = prependChangelog(undefined, 'CLI', '## 0.7.0 (2026-12-06)\n\n- a\n')
    const second = prependChangelog(first, 'CLI', '## 0.7.1 (2026-12-07)\n\n- b\n')
    expect(second.match(/^# Changelog/gm)).toHaveLength(1)
    expect(second.indexOf('## 0.7.1')).toBeLessThan(second.indexOf('## 0.7.0'))
    expect(second.endsWith('- a\n')).toBe(true)
  })
})

const rules = pathRules(readWorkspaces(ROOT))
function change(subject: string, files: string[], labels: string[] = []): Change {
  return { sha: createHash('sha1').update(subject).digest('hex'), subject, files, labels }
}

describe('classifying merges', () => {
  it('derives level and section from the title type and labels', () => {
    const c = (s: string, l: string[] = []) => classify(change(s, ['apps/cli/src/a.ts'], l), 'cli')
    expect(c('feat(cli): a (#1)')).toMatchObject({ level: 'minor', section: 'Features' })
    expect(c('fix: a (#2)')).toMatchObject({ level: 'patch', section: 'Fixes' })
    expect(c('perf: a (#3)')).toMatchObject({ level: 'patch', section: 'Performance' })
    expect(c('security: a (#4)')).toMatchObject({ level: 'patch', section: 'Security' })
    expect(c('fix: a (#5)', ['security'])).toMatchObject({ level: 'patch', section: 'Security' })
    expect(c('feat!: a (#6)')).toMatchObject({ level: 'major', section: 'Breaking' })
    expect(c('fix: a (#7)', ['breaking'])).toMatchObject({ level: 'major', section: 'Breaking' })
    expect(c('docs: a (#8)')).toMatchObject({ level: 'none', section: undefined })
    expect(c('refactor: a (#9)', ['version: minor'])).toMatchObject({ level: 'minor' })
    expect(c('chore: a (#10)', ['major: cli'])).toMatchObject({ forceMajor: true })
    expect(c('chore: a (#10)', ['major: exponetdb'])).toMatchObject({ forceMajor: false })
    expect(c('fix: a (#11)', ['changelog: skip'])).toMatchObject({ level: 'none' })
    expect(c('Merge branch x')).toMatchObject({ level: 'none', unattributed: true })
    expect(c('chore(release): cli@0.7.0 [skip ci]')).toMatchObject({ ignored: 'release commit' })
  })

  it('narrows a breaking change to the components named by scoped labels', () => {
    const ch = change(
      'feat(contracts)!: drop a field (#20)',
      ['packages/contracts/src/a.ts'],
      ['breaking: cli'],
    )
    expect(classify(ch, 'cli')).toMatchObject({ level: 'major', section: 'Breaking' })
    expect(classify(ch, 'exponetdb')).toMatchObject({ level: 'minor', section: 'Features' })
    const all = change('feat(contracts)!: drop a field (#21)', ['packages/contracts/src/a.ts'])
    expect(classify(all, 'cli')).toMatchObject({ level: 'major' })
    // exponetdb counts four parts: a breaking change is a major feature (versioning.md §3a).
    expect(classify(all, 'exponetdb')).toMatchObject({ step: 'major-feature', section: 'Breaking' })
  })

  it('takes title and number from the resolved pull request, whatever the merge subject says', () => {
    const merged: Change = {
      ...change('Merge pull request #35 from davdxpx/feat/x', ['apps/cli/src/a.ts'], ['security']),
      pr: { number: 35, title: 'fix(cli): refuse an expired token' },
    }
    expect(entryText(merged)).toBe('fix(cli): refuse an expired token (#35)')
    expect(classify(merged, 'cli')).toMatchObject({
      level: 'patch',
      section: 'Security',
      unattributed: false,
      title: { pr: 35, scope: 'cli' },
    })
    const unresolved = change('Merge pull request #35 from davdxpx/feat/x', ['apps/cli/src/a.ts'])
    expect(classify(unresolved, 'cli')).toMatchObject({ unattributed: true, level: 'none' })
    const badTitle: Change = { ...unresolved, pr: { number: 35, title: 'Update stuff' } }
    expect(classify(badTitle, 'cli').ignored).toContain('the title of #35 is not a changelog entry')
  })

  it('treats release: now, security labels and security titles as urgent', () => {
    const u = (s: string, l: string[]) => isUrgent(classify(change(s, [], l)))
    expect(u('fix: a (#1)', ['release: now'])).toBe(true)
    expect(u('fix: a (#1)', ['security'])).toBe(true)
    expect(u('security: a (#1)', [])).toBe(true)
    expect(u('fix: a (#1)', [])).toBe(false)
  })

  it('escapes titles before they reach a changelog', () => {
    expect(escapeText('a <!-- exponetdb-release-train:draft:sdk --> @team `x`')).toBe(
      "a &lt;!-- exponetdb-release-train:draft:sdk --&gt; @\u200bteam 'x'",
    )
  })
})

describe('pending releases', () => {
  const changes = [
    change('fix(cli): one (#10)', ['apps/cli/src/a.ts']),
    change('docs: two (#11)', ['exponetdb-docs/x.md', 'apps/cli/README.md']),
    change('feat(contracts): three (#12)', ['packages/contracts/src/x.ts']),
    change('fix(server): four (#13)', ['apps/server/src/x.ts']),
    change('test(cli): five (#14)', ['apps/cli/test/a.test.ts']),
    change('chore(release): cli@0.6.1 [skip ci]', ['apps/cli/package.json']),
  ]

  it('bundles every counted merge per component', () => {
    const cli = pendingFor('cli', '0.6.0', changes, rules)
    expect(cli.next).toBe('0.7.0')
    expect(cli.counted.map((c) => c.title?.pr)).toEqual([10, 12])
    expect(cli.uncounted.map((c) => c.change.subject)).toEqual([
      'docs: two (#11)',
      'chore(release): cli@0.6.1 [skip ci]',
    ])
    const server = pendingFor('exponetdb', '0.9.5.1', changes, rules)
    expect(server.next).toBe('0.9.6.1')
    expect(server.counted.map((c) => c.title?.pr)).toEqual([12, 13])
    const node = pendingFor('node-agent', '0.7.1', changes, rules)
    expect(node.next).toBe('0.7.1')
  })

  it('reports changes without an attributable pull request as warnings, outside the details', () => {
    const p = pendingFor(
      'cli',
      '0.6.0',
      [
        change('fix(cli): counted (#1)', ['apps/cli/src/a.ts']),
        change('Merge pull request #2 from x/y', ['apps/cli/src/b.ts']),
      ],
      rules,
    )
    expect(unattributed(p).map((c) => c.change.subject)).toEqual(['Merge pull request #2 from x/y'])
    const text = renderPlan([p], { repository: undefined })
    expect(text).toContain('**Warning: 1 change not attributed')
    expect(text.indexOf('**Warning')).toBeLessThan(
      text.indexOf('<details>') < 0 ? Infinity : text.indexOf('<details>'),
    )
  })

  it('renders a grouped changelog with links, newest first per section', () => {
    const p = pendingFor(
      'exponetdb',
      '0.9.5.1',
      [
        change('fix(server): a (#1)', ['apps/server/src/a.ts']),
        change('feat: b (#2)', ['apps/server/src/a.ts']),
        change('fix: c (#3)', ['apps/server/src/a.ts'], ['security']),
        change('fix(web): d (#4)', ['apps/web/src/a.ts']),
        change('feat!: e (#5)', ['apps/server/src/a.ts']),
        change('perf: f', ['apps/server/src/a.ts']),
      ],
      rules,
    )
    const text = renderRelease(p, '2026-12-06', { repository: 'o/r' })
    expect(text).toMatchInlineSnapshot(`
      "## 0.10.0.1 (2026-12-06)

      ### Breaking

      - e ([#5](https://github.com/o/r/pull/5))

      ### Security

      - c ([#3](https://github.com/o/r/pull/3))

      ### Features

      - b ([#2](https://github.com/o/r/pull/2))

      ### Fixes

      - **web:** d ([#4](https://github.com/o/r/pull/4))
      - **server:** a ([#1](https://github.com/o/r/pull/1))

      ### Performance

      - f ([2d70f2f](https://github.com/o/r/commit/2d70f2f8459eb242b96022acfeadc473628aa3bc))
      "
    `)
  })
})

describe('cut decisions', () => {
  const pending = (
    component: Pending['component'],
    current: string,
    nextVersion: string,
    counted: Pending['counted'] = [],
  ): Pending => ({
    component,
    current,
    next: nextVersion,
    level: current === nextVersion ? 'none' : 'patch',
    forceMajor: false,
    counted,
    uncounted: [],
  })
  const urgentFix = classify(
    change('fix: a (#9)', ['agent/node/x.go'], ['release: now']),
    'node-agent',
  )
  const calmFix = classify(change('fix: b (#10)', ['apps/server/src/a.ts']), 'exponetdb')
  const all = [
    pending('exponetdb', '0.2.0', '0.2.1', [calmFix]),
    pending('cli', '0.6.0', '0.6.0'),
    pending('node-agent', '0.7.1', '0.7.2', [urgentFix]),
    pending('sdk', '1.0.0-alpha.1', '1.0.0-alpha.2'),
  ]
  const free = { held: false, reasons: [] }
  const held = { held: true, reasons: ['repository variable RELEASE_HOLD=true'] }

  it('cuts every pending automatic component once a day; the SDK only by hand', () => {
    const d = decideCut({ trigger: 'schedule' }, all, COMPONENTS, free)
    expect(d).toMatchObject({ kind: 'cut', components: ['exponetdb', 'node-agent'] })
    expect(d.kind === 'cut' && d.notices.join()).toContain(
      'sdk 1.0.0-alpha.2 is pending but only cut by hand',
    )
  })

  it('says why nothing happens', () => {
    const none = all.map((p) => ({ ...p, next: p.current }))
    expect(decideCut({ trigger: 'schedule' }, none, COMPONENTS, free)).toMatchObject({
      kind: 'skip',
      reason: expect.stringContaining('nothing is pending'),
    })
  })

  it('defers automatic cuts while held, never manual ones', () => {
    expect(decideCut({ trigger: 'schedule' }, all, COMPONENTS, held)).toMatchObject({
      kind: 'skip',
      reason: expect.stringContaining('RELEASE_HOLD'),
    })
    expect(decideCut({ trigger: 'immediate' }, all, COMPONENTS, held)).toMatchObject({
      kind: 'skip',
    })
    const manual = decideCut({ trigger: 'manual' }, all, COMPONENTS, held)
    expect(manual).toMatchObject({ kind: 'cut', components: ['exponetdb', 'node-agent', 'sdk'] })
    expect(manual.kind === 'cut' && manual.notices.join()).toContain('hold ignored')
  })

  it('derives an immediate cut from every pending urgent merge, whichever run survives', () => {
    expect(decideCut({ trigger: 'immediate' }, all, COMPONENTS, free)).toMatchObject({
      kind: 'cut',
      components: ['node-agent'],
      reason: 'immediate release asked for by #9',
    })
    const calm = all.map((p) => ({ ...p, counted: p.counted.filter((c) => c !== urgentFix) }))
    expect(decideCut({ trigger: 'immediate' }, calm, COMPONENTS, free)).toMatchObject({
      kind: 'skip',
      reason: expect.stringContaining('no pending merge asks'),
    })
  })

  it('makes up for a refused scheduled cut, but only for what was on main then', () => {
    const url = 'https://ci.example.invalid/refused'
    const calm = all.map((p) => ({ ...p, counted: p.counted.filter((c) => c !== urgentFix) }))
    const had = (...shas: string[]) => ({ url, had: (sha: string) => shas.includes(sha) })
    const made = decideCut(
      { trigger: 'immediate', refused: had(calmFix.change.sha) },
      calm,
      COMPONENTS,
      free,
    )
    expect(made).toEqual({
      kind: 'cut',
      components: ['exponetdb'],
      reason: `makes up for the scheduled cut that CI refused (${url})`,
      notices: [expect.stringContaining('sdk')],
      onlyMakesUp: true,
    })
    // Released since then, or merged only later: nothing to make up for.
    expect(
      decideCut({ trigger: 'immediate', refused: had() }, calm, COMPONENTS, free),
    ).toMatchObject({ kind: 'skip', reason: expect.stringContaining('is still pending') })
    // The rules of the scheduled cut: the hold, and never the SDK.
    const refused = { url, had: () => true }
    expect(decideCut({ trigger: 'immediate', refused }, all, COMPONENTS, held)).toMatchObject({
      kind: 'skip',
      reason: expect.stringContaining('RELEASE_HOLD'),
    })
    const both = decideCut({ trigger: 'immediate', refused }, all, COMPONENTS, free)
    expect(both).toMatchObject({
      kind: 'cut',
      components: ['exponetdb', 'node-agent'],
      reason: expect.stringMatching(/asked for by #9; makes up for/),
    })
    expect(both).not.toHaveProperty('onlyMakesUp')
  })

  it('refuses a manual cut of a component with nothing pending', () => {
    expect(
      decideCut({ trigger: 'manual', requested: ['cli'] }, all, COMPONENTS, free),
    ).toMatchObject({
      kind: 'refuse',
      reason: expect.stringContaining('nothing is pending for cli'),
    })
    expect(
      decideCut({ trigger: 'manual', requested: ['sdk'] }, all, COMPONENTS, free),
    ).toMatchObject({ kind: 'cut', components: ['sdk'] })
  })
})

describe('four-part versions of exponetdb (owner decision of 2026-12-06)', () => {
  const v = (t: string) => {
    const p = parseFourPart(t)
    if (p === undefined) throw new Error(t)
    return p
  }

  it('parses exactly four parts without leading zeros and orders them', () => {
    expect(formatFourPart(v('0.10.4.0'))).toBe('0.10.4.0')
    for (const bad of ['0.10.4', '0.10.4.0.1', '0.01.4.0', '1.0.0.0-rc', '0.2.0', 'a.b.c.d']) {
      expect(parseFourPart(bad), bad).toBeUndefined()
    }
    expect(compareFourPart(v('0.10.0.0'), v('0.9.9.9'))).toBeGreaterThan(0)
  })

  it('applies one step per merge', () => {
    const at = (t: string, step: Parameters<typeof applyStep>[1]) =>
      formatFourPart(applyStep(v(t), step))
    expect(at('0.9.5.1', 'patch')).toBe('0.9.5.2')
    expect(at('0.9.5.1', 'feature')).toBe('0.9.6.0')
    expect(at('0.9.5.1', 'major-feature')).toBe('0.10.0.0')
    expect(at('0.9.5.1', 'major')).toBe('1.0.0.0')
    expect(at('0.9.5.1', 'none')).toBe('0.9.5.1')
  })

  it('counts per pull request in merge order, not the bundled maximum', () => {
    expect(formatFourPart(applySteps(v('0.9.5.1'), ['feature', 'feature', 'patch']))).toBe(
      '0.9.7.1',
    )
    const p = pendingFor(
      'exponetdb',
      '0.9.5.1',
      [
        change('feat(web): one (#1)', ['apps/web/src/a.ts']),
        change('feat(web): two (#2)', ['apps/web/src/b.ts']),
        change('fix(web): three (#3)', ['apps/web/src/c.ts']),
      ],
      rules,
    )
    expect(p.next).toBe('0.9.7.1')
    // The CLI keeps SemVer: two features bundle into one minor step.
    const cli = pendingFor(
      'cli',
      '0.6.0',
      [
        change('feat(cli): one (#1)', ['apps/cli/src/a.ts']),
        change('feat(cli): two (#2)', ['apps/cli/src/b.ts']),
        change('fix(cli): three (#3)', ['apps/cli/src/c.ts']),
      ],
      rules,
    )
    expect(cli.next).toBe('0.7.0')
  })

  it('maps the legacy base tag exponetdb@0.2.0 to 0.9.5.1 and counts #81 to #95 to 0.10.4.0', () => {
    expect(tagVersion('exponetdb', '0.2.0')).toBe('0.9.5.1')
    expect(tagVersion('exponetdb', '0.10.4.0')).toBe('0.10.4.0')
    expect(tagVersion('exponetdb', '0.3.0')).toBeUndefined()
    expect(tagVersion('cli', '0.6.0')).toBe('0.6.0')
    // The merges after 05996307 in first-parent order, with their real titles (test-only
    // merges #85 and #94 do not count); #89 carries the label major-feature.
    const merges: [string, string[]][] = [
      [
        'fix(operations): a bad operation can no longer wedge the worker; audit and lock order hold (#83)',
        [],
      ],
      [
        'feat(mcp): next steps after every refusal, bundle authoring tools and operation state for agents (#82)',
        [],
      ],
      [
        'feat(web): one create pattern, access detail pages, typed erasure and quieter lists (#81)',
        [],
      ],
      [
        'feat(approvals): apply and self-approve in one step, authorization windows, batch approval (#86)',
        [],
      ],
      [
        'test(registry,diagnostics): no cross-suite interference on the shared test servers (#85)',
        [],
      ],
      [
        'fix(security): settings secrets stay out of data reads; node changes stay human; safer defaults (#84)',
        [],
      ],
      ['perf(web): load the message catalog beside the page, not in the entry (#90)', []],
      [
        'feat(access): time-bound role bindings, incident access, access review and attributed audit (#87)',
        [],
      ],
      [
        'feat(break-glass): usable, loud and short-lived emergency access with revocation and review (#89)',
        ['major-feature'],
      ],
      [
        'feat(migrations): readable lint and lock facts, explained failures, bundle discard (#88)',
        [],
      ],
      [
        'fix(diagnostics,ci): a read past its deadline is QUERY_TIMEOUT; tests isolated on shared CI servers (#91)',
        [],
      ],
      [
        'feat(nodes,registry): enrollment reasons, credential rotation without outage, settings and roles (#92)',
        [],
      ],
      ['feat(web,cli): break-glass activation, banner, grants, review and notifications (#93)', []],
      [
        'test(registry,diagnostics): hold the test-role lock while a test changes a shared role (#94)',
        [],
      ],
      [
        'feat(web): lifecycle actions, structured refusals, UXT-1/UXT-3 fixes and per-area message catalogs (#95)',
        [],
      ],
    ]
    const changes = merges.map(([subject, labels]) =>
      change(subject, ['apps/server/src/a.ts'], labels),
    )
    const p = pendingFor('exponetdb', tagVersion('exponetdb', '0.2.0') ?? '', changes, rules)
    expect(p.next).toBe('0.10.4.0')
    expect(p.counted).toHaveLength(13)
    expect(p.counted.map((c) => c.step)).toEqual([
      'patch',
      'feature',
      'feature',
      'feature',
      'patch',
      'patch',
      'feature',
      'major-feature',
      'feature',
      'patch',
      'feature',
      'feature',
      'feature',
    ])
    // Labels are read at the cut: without major-feature on #89 the same merges give 0.9.14.0.
    const unlabeled = changes.map((c) => ({ ...c, labels: [] }))
    expect(pendingFor('exponetdb', '0.9.5.1', unlabeled, rules).next).toBe('0.9.14.0')
    expect(renderRelease(p, '2026-12-06', { repository: undefined })).toContain(
      '### Major features\n\n- **break-glass:** usable, loud and short-lived emergency access',
    )
  })

  it('reads breaking, version: minor, major: exponetdb and major-feature per the decision', () => {
    const step = (subject: string, labels: string[] = []) =>
      classify(change(subject, ['apps/server/src/a.ts'], labels), 'exponetdb').step
    expect(step('feat: a (#1)', ['major-feature'])).toBe('major-feature')
    expect(step('fix: a (#1)', ['major-feature'])).toBe('patch')
    expect(step('fix!: a (#1)')).toBe('major-feature')
    expect(step('docs: a (#1)', ['breaking'])).toBe('major-feature')
    expect(step('feat: a (#1)', ['breaking: cli'])).toBe('feature')
    expect(step('refactor: a (#1)', ['version: minor'])).toBe('major-feature')
    expect(step('chore: a (#1)', ['major: exponetdb'])).toBe('major')
    expect(step('fix: a (#1)', ['security'])).toBe('patch')
    expect(step('security: a (#1)')).toBe('patch')
    expect(step('revert: a (#1)')).toBe('patch')
    expect(step('feat: a (#1)', ['changelog: skip'])).toBe('none')
    for (const t of ['docs', 'chore', 'test', 'ci', 'build', 'refactor', 'style']) {
      expect(step(`${t}: a (#1)`), t).toBe('none')
    }
    expect(
      pendingFor(
        'exponetdb',
        '0.10.4.0',
        [change('chore: a (#1)', ['apps/server/src/a.ts'], ['major: exponetdb'])],
        rules,
      ).next,
    ).toBe('1.0.0.0')
  })

  it('keeps the bun.lock workspace version in step', () => {
    const lock =
      '{\n  "workspaces": {\n    "apps/cli": {\n      "name": "@x/cli",\n      "version": "0.6.0",\n    },\n  },\n}\n'
    const f = { kind: 'bun-lock-workspace', path: 'bun.lock', workspace: 'apps/cli' } as const
    expect(readVersion(f, lock)).toBe('0.6.0')
    expect(writeVersion(f, lock, '0.7.0')).toBe(lock.replace('0.6.0', '0.7.0'))
    expect(() => readVersion({ ...f, workspace: 'apps/none' }, lock)).toThrow(/no version/)
  })
})
