import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  COMPONENTS,
  closure,
  componentsForPaths,
  isShippedPath,
  pathRules,
  readWorkspaces,
  type Workspace,
} from '../release/components.ts'
import { isReleaseSubject, parseTitle } from '../release/conventional.ts'
import { prependChangelog, readVersion, writeVersion } from '../release/files.ts'
import { bump, compareVersions, formatVersion, parseVersion } from '../release/semver.ts'
import {
  type Change,
  classify,
  decideCut,
  isUrgent,
  type Pending,
  pendingFor,
  renderRelease,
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
    expect(componentsForPaths(rules, ['bun.lock'])).toEqual(['exponetdb', 'cli'])
    expect(componentsForPaths(rules, ['packages/testkit/src/a.ts'])).toEqual([])
    expect(componentsForPaths(rules, ['exponetdb-docs/README.md', '.github/x.yml'])).toEqual([])
    expect(componentsForPaths(rules, ['apps/server/package.json.bak'])).toEqual(['exponetdb'])
    // exact paths are not prefixes
    expect(componentsForPaths(rules, ['package.json5'])).toEqual([])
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
      expect(parseVersion(versions[0] ?? ''), c.id).toBeDefined()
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
    const c = (s: string, l: string[] = []) => classify(change(s, ['apps/cli/src/a.ts'], l))
    expect(c('feat(cli): a (#1)')).toMatchObject({ level: 'minor', section: 'Features' })
    expect(c('fix: a (#2)')).toMatchObject({ level: 'patch', section: 'Fixes' })
    expect(c('perf: a (#3)')).toMatchObject({ level: 'patch', section: 'Performance' })
    expect(c('security: a (#4)')).toMatchObject({ level: 'patch', section: 'Security' })
    expect(c('fix: a (#5)', ['security'])).toMatchObject({ level: 'patch', section: 'Security' })
    expect(c('feat!: a (#6)')).toMatchObject({ level: 'major', section: 'Breaking' })
    expect(c('fix: a (#7)', ['breaking'])).toMatchObject({ level: 'major', section: 'Breaking' })
    expect(c('docs: a (#8)')).toMatchObject({ level: 'none', section: undefined })
    expect(c('refactor: a (#9)', ['version: minor'])).toMatchObject({ level: 'minor' })
    expect(c('chore: a (#10)', ['version: major'])).toMatchObject({ forceMajor: true })
    expect(c('fix: a (#11)', ['changelog: skip'])).toMatchObject({ level: 'none' })
    expect(c('Merge branch x')).toMatchObject({ level: 'none', ignored: expect.any(String) })
    expect(c('chore(release): cli@0.7.0 [skip ci]')).toMatchObject({ ignored: 'release commit' })
  })

  it('treats release: now, security labels and security titles as urgent', () => {
    expect(isUrgent(change('fix: a (#1)', [], ['release: now']))).toBe(true)
    expect(isUrgent(change('fix: a (#1)', [], ['security']))).toBe(true)
    expect(isUrgent(change('security: a (#1)', []))).toBe(true)
    expect(isUrgent(change('fix: a (#1)', []))).toBe(false)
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
    const server = pendingFor('exponetdb', '0.2.0', changes, rules)
    expect(server.next).toBe('0.3.0')
    expect(server.counted.map((c) => c.title?.pr)).toEqual([12, 13])
    const node = pendingFor('node-agent', '0.7.1', changes, rules)
    expect(node.next).toBe('0.7.1')
  })

  it('renders a grouped changelog with links, newest first per section', () => {
    const p = pendingFor(
      'exponetdb',
      '0.2.0',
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
      "## 0.3.0 (2026-12-06)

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
  ): Pending => ({
    component,
    current,
    next: nextVersion,
    level: current === nextVersion ? 'none' : 'patch',
    forceMajor: false,
    counted: [],
    uncounted: [],
  })
  const all = [
    pending('exponetdb', '0.2.0', '0.2.1'),
    pending('cli', '0.6.0', '0.6.0'),
    pending('node-agent', '0.7.1', '0.7.2'),
    pending('sdk', '1.0.0-alpha.1', '1.0.0-alpha.2'),
  ]
  const free = { held: false, reasons: [] }
  const held = { held: true, reasons: ['repository variable RELEASE_HOLD=true'] }

  it('cuts every pending automatic component once a day; the SDK only by hand', () => {
    const d = decideCut({ trigger: 'schedule' }, all, COMPONENTS, free, rules)
    expect(d).toMatchObject({ kind: 'cut', components: ['exponetdb', 'node-agent'] })
    expect(d.kind === 'cut' && d.notices.join()).toContain(
      'sdk 1.0.0-alpha.2 is pending but only cut by hand',
    )
  })

  it('says why nothing happens', () => {
    const none = all.map((p) => ({ ...p, next: p.current }))
    expect(decideCut({ trigger: 'schedule' }, none, COMPONENTS, free, rules)).toMatchObject({
      kind: 'skip',
      reason: expect.stringContaining('nothing is pending'),
    })
  })

  it('defers automatic cuts while held, never manual ones', () => {
    expect(decideCut({ trigger: 'schedule' }, all, COMPONENTS, held, rules)).toMatchObject({
      kind: 'skip',
      reason: expect.stringContaining('RELEASE_HOLD'),
    })
    const urgent = change('fix: a (#9)', ['agent/node/x.go'], ['release: now'])
    expect(decideCut({ trigger: 'immediate', urgent }, all, COMPONENTS, held, rules)).toMatchObject(
      {
        kind: 'skip',
      },
    )
    const manual = decideCut({ trigger: 'manual' }, all, COMPONENTS, held, rules)
    expect(manual).toMatchObject({ kind: 'cut', components: ['exponetdb', 'node-agent', 'sdk'] })
    expect(manual.kind === 'cut' && manual.notices.join()).toContain('hold ignored')
  })

  it('releases at once only the components an urgent merge touches', () => {
    const urgent = change('fix: a (#9)', ['agent/node/x.go'], ['release: now'])
    expect(decideCut({ trigger: 'immediate', urgent }, all, COMPONENTS, free, rules)).toMatchObject(
      {
        kind: 'cut',
        components: ['node-agent'],
      },
    )
    const calm = change('fix: a (#9)', ['agent/node/x.go'])
    expect(
      decideCut({ trigger: 'immediate', urgent: calm }, all, COMPONENTS, free, rules),
    ).toMatchObject({ kind: 'skip' })
    const docs = change('docs: a (#9)', ['exponetdb-docs/a.md'], ['release: now'])
    expect(
      decideCut({ trigger: 'immediate', urgent: docs }, all, COMPONENTS, free, rules),
    ).toMatchObject({ kind: 'refuse' })
  })

  it('refuses a manual cut of a component with nothing pending', () => {
    expect(
      decideCut({ trigger: 'manual', requested: ['cli'] }, all, COMPONENTS, free, rules),
    ).toMatchObject({
      kind: 'refuse',
      reason: expect.stringContaining('nothing is pending for cli'),
    })
    expect(
      decideCut({ trigger: 'manual', requested: ['sdk'] }, all, COMPONENTS, free, rules),
    ).toMatchObject({ kind: 'cut', components: ['sdk'] })
  })
})
