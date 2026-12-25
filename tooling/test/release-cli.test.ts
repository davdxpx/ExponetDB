import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { main, REFUSED_STEP } from '../release/main.ts'

/**
 * The release train end to end against a throwaway git repository (a bare
 * `origin` and a clone) and an in-memory GitHub: bootstrap, a bundled cut with
 * a retry after main moved, the CI gate, the hold, the fallback identity, an
 * interrupted cut, and the red run of a missing base tag.
 */

let dir: string
let origin: string
let work: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  }).trim()
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(work, path)), { recursive: true })
  writeFileSync(join(work, path), text)
}

function commit(subject: string, files: Record<string, string>): string {
  for (const [p, t] of Object.entries(files)) write(p, t)
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', subject)
  git(work, 'push', '-q', 'origin', 'HEAD:main')
  return git(work, 'rev-parse', 'HEAD')
}

const pkg = (name: string, version: string, deps: Record<string, string> = {}) =>
  `${JSON.stringify({ name, version, dependencies: deps }, null, 2)}\n`

/** A minimal bun.lock: Bun records each workspace's version, which a cut keeps in step. */
const lock = (cli: string, sdk = '1.0.0-alpha.1') =>
  `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "apps/cli": {\n      "name": "@x/cli",\n      "version": "${cli}",\n    },\n    "packages/sdk": {\n      "name": "@x/sdk",\n      "version": "${sdk}",\n    },\n  },\n  "packages": {},\n}\n`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exdb-release-'))
  origin = join(dir, 'origin.git')
  work = join(dir, 'work')
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin)
  git(dir, 'clone', '-q', origin, work)
  git(work, 'checkout', '-q', '-b', 'main')
  commit('chore: initial layout', {
    'package.json': '{ "name": "root", "private": true }\n',
    'apps/server/package.json': pkg('@x/server', '0.0.0'),
    // The four-part product version; the legacy base tag exponetdb@0.2.0 stands for it.
    'apps/server/version.json': '{\n  "version": "0.9.5.1"\n}\n',
    'bun.lock': lock('0.6.0'),
    'apps/web/package.json': pkg('@x/web', '0.0.0', { '@x/sdk': 'workspace:*' }),
    'apps/cli/package.json': pkg('@x/cli', '0.6.0', { '@x/sdk': 'workspace:*' }),
    'apps/cli/src/version.ts': "export const CLI_VERSION = '0.6.0'\n",
    'packages/sdk/package.json': pkg('@x/sdk', '1.0.0-alpha.1'),
    'packages/sdk/src/client.ts': "export const SDK_VERSION = '1.0.0-alpha.1'\n",
    'agent/node/VERSION': '0.7.1\n',
    Dockerfile: 'FROM a\nARG EXPONETDB_VERSION=0.9.5.1\n',
  })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

interface Call {
  method: string
  path: string
  body: unknown
}

/** An in-memory GitHub with just the endpoints of the train. */
function fakeGitHub(options: {
  ci?: { status: string; conclusion: string | null }
  holdIssues?: { number: number; title: string }[]
  labels?: Record<number, string[]>
  rejectRefUpdates?: number
  /** A merge subject → its pull request (default: a subject `<title> (#N)`). */
  pulls?: Record<string, { number: number; title: string }>
  /** Refs that exist (`tags/x@1`, `heads/main`) and their commits. */
  refs?: Record<string, string>
  /** A refusal of every move of main (a ruleset), with this message. */
  refuseRefUpdates?: string
  /** The newest scheduled run of the train and its steps (default: none ran). */
  scheduled?: { head: string; steps: { name: string; conclusion: string }[] }
  /** The result of a scheduled run after that one, without the mark of a refusal. */
  scheduledLater?: string
  /** Reading the scheduled runs fails: with this status, or without any answer. */
  scheduledFails?: number | 'no answer'
  /** Releases a parallel cut published after they were listed. */
  publishedMeanwhile?: number[]
}) {
  const calls: Call[] = []
  const releases: Record<string, unknown>[] = []
  let rejections = options.rejectRefUpdates ?? 0
  // A rejected move of main stands for another merge that landed meanwhile.
  let moved = false
  let nextId = 1
  const json = (status: number, body: unknown) =>
    new Response(body === undefined ? '' : JSON.stringify(body), { status })
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const path = url.pathname.replace('/repos/o/r', '')
    calls.push({ method, path: `${path}${url.search}`, body })
    if (method === 'GET' && path.startsWith('/issues/') && path.endsWith('/labels')) {
      const n = Number(path.split('/')[2])
      return json(
        200,
        (options.labels?.[n] ?? []).map((name) => ({ name, color: '000000', description: null })),
      )
    }
    if (method === 'GET' && path === '/issues') return json(200, options.holdIssues ?? [])
    if (method === 'GET' && /^\/commits\/[0-9a-f]{40}\/pulls$/.test(path)) {
      const sha = path.split('/')[2] ?? ''
      const subject = git(work, 'log', '-1', '--format=%s', sha)
      const m = / \(#(\d+)\)$/.exec(subject)
      const pr =
        options.pulls?.[subject] ??
        (m === null ? undefined : { number: Number(m[1]), title: subject.slice(0, m.index) })
      if (pr === undefined) return json(200, [])
      return json(200, [
        {
          ...pr,
          merged_at: '2026-12-05T00:00:00Z',
          merge_commit_sha: sha,
          labels: (options.labels?.[pr.number] ?? []).map((name) => ({ name })),
        },
      ])
    }
    if (method === 'GET' && path.startsWith('/actions/workflows/ci.yml/runs')) {
      const ci = options.ci ?? { status: 'completed', conclusion: 'success' }
      return json(200, { workflow_runs: [{ ...ci, html_url: 'https://ci.example.invalid/run' }] })
    }
    if (method === 'GET' && path === '/actions/workflows/release.yml/runs') {
      if (options.scheduledFails === 'no answer') throw new TypeError('fetch failed')
      if (options.scheduledFails !== undefined) return json(options.scheduledFails, {})
      expect(url.search).toContain('?event=schedule&branch=main&')
      const s = options.scheduled
      if (s === undefined) return json(200, { workflow_runs: [] })
      const run = (id: number, conclusion: string, name: string) => ({
        id,
        conclusion,
        head_sha: s.head,
        html_url: `https://ci.example.invalid/${name}`,
      })
      const later = options.scheduledLater
      return json(200, {
        workflow_runs: [
          ...(later === undefined ? [] : [run(78, later, 'later')]),
          run(77, 'failure', 'refused'),
        ],
      })
    }
    if (method === 'GET' && path === '/actions/runs/77/jobs') {
      return json(200, { jobs: [{ steps: options.scheduled?.steps ?? [] }, {}] })
    }
    if (method === 'GET' && path === '/actions/runs/78/jobs') return json(200, { jobs: [{}] })
    if (method === 'GET' && path.startsWith('/git/commits/'))
      return json(200, { tree: { sha: 'basetree' } })
    if (method === 'POST' && path === '/git/trees') return json(201, { sha: 'newtree' })
    if (method === 'POST' && path === '/git/commits') {
      return json(201, { sha: 'c'.repeat(40), verification: { verified: true } })
    }
    if (method === 'PATCH' && path === '/git/refs/heads/main') {
      if (options.refuseRefUpdates !== undefined) {
        return json(422, { message: options.refuseRefUpdates })
      }
      if (rejections > 0) {
        rejections -= 1
        moved = true
        return json(422, { message: 'Update is not a fast forward' })
      }
      return json(200, {})
    }
    if (method === 'GET' && path.startsWith('/git/ref/')) {
      const ref = decodeURIComponent(path.slice('/git/ref/'.length))
      let sha = options.refs?.[ref]
      if (ref === 'heads/main' && sha === undefined) {
        sha = moved ? 'f'.repeat(40) : git(work, 'rev-parse', 'HEAD')
        moved = false
      }
      return sha === undefined
        ? json(404, { message: 'Not Found' })
        : json(200, { object: { sha } })
    }
    if (method === 'POST' && path === '/git/refs') return json(201, {})
    if (method === 'GET' && path === '/releases') return json(200, releases)
    if (method === 'GET' && /^\/releases\/\d+$/.test(path)) {
      const id = Number(path.split('/')[2])
      const r = releases.find((x) => x['id'] === id)
      if (r === undefined) return json(404, { message: 'Not Found' })
      return json(200, options.publishedMeanwhile?.includes(id) ? { ...r, draft: false } : r)
    }
    if (method === 'POST' && path === '/releases') {
      const r = { ...(body as object), id: nextId++, html_url: 'x' }
      releases.push(r)
      return json(201, r)
    }
    if (method === 'PATCH' && path.startsWith('/releases/')) {
      const r = releases.find((x) => x['id'] === Number(path.split('/')[2]))
      Object.assign(r ?? {}, body)
      return json(200, r)
    }
    if (method === 'DELETE' && path.startsWith('/releases/')) {
      const i = releases.findIndex((x) => x['id'] === Number(path.split('/')[2]))
      releases.splice(i, 1)
      return json(204, undefined)
    }
    return json(500, { message: `unexpected ${method} ${path}` })
  })
  return { calls, releases, fetch: fetchFn as unknown as typeof fetch }
}

const env = (extra: Record<string, string> = {}) => ({
  GITHUB_TOKEN: 'test-token',
  GITHUB_REPOSITORY: 'o/r',
  RELEASE_IDENTITY: 'app',
  ...extra,
})

function tagBase(): void {
  for (const t of ['exponetdb@0.2.0', 'cli@0.6.0', 'node-agent@0.7.1', 'sdk@1.0.0-alpha.1']) {
    git(work, 'tag', t, 'HEAD')
  }
  git(work, 'push', '-q', 'origin', '--tags')
}

describe('the release train', () => {
  it('fails red with an explanation when a base tag is missing, never a silent no-op', async () => {
    const gh = fakeGitHub({})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['cut', '--trigger', 'schedule'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    const out = log.mock.calls.flat().join('\n')
    log.mockRestore()
    expect(code).toBe(1)
    expect(out).toContain('exponetdb has no base tag on main')
    expect(out).toContain('release bootstrap')
    expect(gh.calls.filter((c) => c.method !== 'GET')).toEqual([])
  })

  it('bootstraps the base tags from the version files of a commit', async () => {
    const gh = fakeGitHub({})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const head = git(work, 'rev-parse', 'HEAD')
    expect(await main(['bootstrap', 'HEAD'], env(), { root: work, fetch: gh.fetch })).toBe(0)
    vi.restoreAllMocks()
    const created = gh.calls
      .filter((c) => c.method === 'POST' && c.path === '/git/refs')
      .map((c) => c.body)
    expect(created).toEqual([
      // A new base reads the four-part version.json.
      { ref: 'refs/tags/exponetdb@0.9.5.1', sha: head },
      { ref: 'refs/tags/cli@0.6.0', sha: head },
      { ref: 'refs/tags/node-agent@0.7.1', sha: head },
      { ref: 'refs/tags/sdk@1.0.0-alpha.1', sha: head },
    ])
  })

  it('bundles the merges into one verified release commit, tags and releases, retrying when main moved', async () => {
    tagBase()
    commit('feat(cli): a new flag (#2)', { 'apps/cli/src/flag.ts': 'export {}\n' })
    commit('fix(server): a fix (#3)', { 'apps/server/src/a.ts': 'export {}\n' })
    commit('docs: a note (#4)', { 'docs/a.md': 'x\n' })
    commit('fix(sdk): an sdk fix (#5)', { 'packages/sdk/src/a.ts': 'export {}\n' })
    const head = git(work, 'rev-parse', 'HEAD')
    const gh = fakeGitHub({ rejectRefUpdates: 1, labels: { 3: ['security'] } })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['cut', '--trigger', 'schedule', '--fetch'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    vi.restoreAllMocks()
    expect(code).toBe(0)

    const commits = gh.calls.filter((c) => c.path === '/git/commits' && c.method === 'POST')
    expect(commits).toHaveLength(2)
    const body = commits[1]?.body as { message: string; parents: string[]; author?: unknown }
    // The SDK fix also ships in the server (web) and the CLI; the SDK itself is cut by hand.
    // exponetdb counts per pull request from the legacy base 0.9.5.1: #3 and #5 are patches.
    expect(body.message.split('\n')[0]).toBe(
      'chore(release): exponetdb@0.9.5.3, cli@0.7.0 [skip ci]',
    )
    expect(body.parents).toEqual([head])
    expect(body.author).toBeUndefined()

    const tree = gh.calls.find((c) => c.path === '/git/trees')?.body as {
      base_tree: string
      tree: { path: string; content: string }[]
    }
    const files = Object.fromEntries(tree.tree.map((t) => [t.path, t.content]))
    expect(Object.keys(files).sort()).toEqual([
      'Dockerfile',
      'apps/cli/CHANGELOG.md',
      'apps/cli/package.json',
      'apps/cli/src/version.ts',
      'apps/server/CHANGELOG.md',
      'apps/server/version.json',
      'bun.lock',
    ])
    expect(files['apps/cli/src/version.ts']).toBe("export const CLI_VERSION = '0.7.0'\n")
    expect(files['Dockerfile']).toContain('ARG EXPONETDB_VERSION=0.9.5.3')
    expect(files['apps/server/version.json']).toBe('{\n  "version": "0.9.5.3"\n}\n')
    expect(files['bun.lock']).toBe(lock('0.7.0'))
    expect(files['apps/server/CHANGELOG.md']).toContain('### Security\n\n- **server:** a fix ([#3]')
    expect(files['apps/cli/CHANGELOG.md']).toContain('### Features\n\n- **cli:** a new flag ([#2]')
    expect(files['apps/cli/CHANGELOG.md']).not.toContain('a note')

    const tags = gh.calls
      .filter((c) => c.path === '/git/refs' && c.method === 'POST')
      .map((c) => c.body)
    expect(tags).toEqual([
      { ref: 'refs/tags/exponetdb@0.9.5.3', sha: 'c'.repeat(40) },
      { ref: 'refs/tags/cli@0.7.0', sha: 'c'.repeat(40) },
    ])
    const published = gh.releases.filter((r) => r['draft'] === false)
    expect(published.map((r) => [r['tag_name'], r['make_latest']])).toEqual([
      ['exponetdb@0.9.5.3', 'true'],
      ['cli@0.7.0', 'false'],
    ])
    // The SDK stays visible as a draft with its predicted version.
    const drafts = gh.releases.filter((r) => r['draft'] === true)
    expect(drafts.map((r) => r['tag_name'])).toEqual(['sdk@1.0.0-alpha.2'])
  })

  it('does not release while CI of main is not green', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const gh = fakeGitHub({ ci: { status: 'in_progress', conclusion: null } })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['cut', '--trigger', 'schedule'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    expect(code).toBe(1)
    expect(out).toContain('is in_progress')
    expect(gh.calls.some((c) => c.path === '/git/commits' && c.method === 'POST')).toBe(false)
  })

  describe('a scheduled cut that CI refused', () => {
    const immediate = async (options: Parameters<typeof fakeGitHub>[0]) => {
      const gh = fakeGitHub(options)
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const code = await main(['cut', '--trigger', 'immediate'], env(), {
        root: work,
        fetch: gh.fetch,
      })
      const out = log.mock.calls.flat().join('\n')
      vi.restoreAllMocks()
      const commit = gh.calls.find((c) => c.path === '/git/commits' && c.method === 'POST')
      return { code, out, message: (commit?.body as { message: string } | undefined)?.message }
    }
    const refusedSteps = [{ name: REFUSED_STEP, conclusion: 'success' }]
    const head = () => git(work, 'rev-parse', 'HEAD').trim()

    it('marks the refusal for the workflow', async () => {
      tagBase()
      commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
      const output = join(dir, 'output')
      const gh = fakeGitHub({ ci: { status: 'completed', conclusion: 'failure' } })
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const args = ['cut', '--trigger', 'schedule']
      const run = { root: work, fetch: gh.fetch }
      expect(await main(args, { ...env(), GITHUB_OUTPUT: output }, run)).toBe(1)
      vi.restoreAllMocks()
      expect(readFileSync(output, 'utf8')).toBe('refused=ci\n')
      // The scheduled cut itself never asks for an earlier one.
      expect(gh.calls.some((c) => c.path.includes('release.yml'))).toBe(false)
    })

    it('is made up for by the next green CI run, once', async () => {
      tagBase()
      commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
      const scheduled = { head: head(), steps: refusedSteps }
      commit('fix(server): after the refusal (#3)', { 'apps/server/src/a.ts': 'export {}\n' })
      const made = await immediate({ scheduled })
      expect(made.code).toBe(0)
      expect(made.message).toContain('chore(release): cli@0.6.1 [skip ci]')
      expect(made.message).toContain(
        'makes up for the scheduled cut that CI refused (https://ci.example.invalid/refused)',
      )

      // The release is on main now; the same refused run is still the newest scheduled one.
      commit('chore(release): cli@0.6.1 [skip ci]', {
        'apps/cli/package.json': pkg('@x/cli', '0.6.1', { '@x/sdk': 'workspace:*' }),
        'apps/cli/src/version.ts': "export const CLI_VERSION = '0.6.1'\n",
        'bun.lock': lock('0.6.1'),
      })
      git(work, 'tag', 'cli@0.6.1')
      commit('fix(cli): the next fix (#4)', { 'apps/cli/src/b.ts': 'export {}\n' })
      const again = await immediate({ scheduled })
      expect(again).toMatchObject({ code: 0, message: undefined })
      expect(again.out).toContain('is still pending')
    })

    it('waits, without a red run, while CI of a newer merge is not green', async () => {
      tagBase()
      commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
      const scheduled = { head: head(), steps: refusedSteps }
      const r = await immediate({ scheduled, ci: { status: 'in_progress', conclusion: null } })
      expect(r).toMatchObject({ code: 0, message: undefined })
      expect(r.out).toContain('not made up for yet')
    })

    it('stays held while an issue holds the automatic cuts', async () => {
      tagBase()
      commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
      const scheduled = { head: head(), steps: refusedSteps }
      const r = await immediate({ scheduled, holdIssues: [{ number: 40, title: 'freeze' }] })
      expect(r).toMatchObject({ code: 0, message: undefined })
      expect(r.out).toContain('automatic cuts are held')
    })

    it('is the only reason to make up: another red or a green scheduled run is not', async () => {
      tagBase()
      commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
      const steps = [
        { name: 'Cut or bootstrap', conclusion: 'failure' },
        { name: REFUSED_STEP, conclusion: 'skipped' },
      ]
      const r = await immediate({ scheduled: { head: head(), steps } })
      expect(r).toMatchObject({ code: 0, message: undefined })
      expect(r.out).toContain('no pending merge asks for an immediate release')
    })

    it.each([403, 'no answer'] as const)(
      'never holds up an urgent release when it cannot be read (%s)',
      async (scheduledFails) => {
        tagBase()
        commit('fix(cli): urgent (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
        const r = await immediate({ scheduledFails, labels: { 2: ['release: now'] } })
        expect(r.code).toBe(0)
        expect(r.message).toContain('cli@0.6.1')
        expect(r.out).toContain('whether a scheduled cut was refused is unknown')
      },
    )

    it('is settled by a later scheduled run that succeeded, not by one that was canceled', async () => {
      tagBase()
      commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
      const scheduled = { head: head(), steps: refusedSteps }
      const settled = await immediate({ scheduled, scheduledLater: 'success' })
      expect(settled).toMatchObject({ code: 0, message: undefined })
      const open = await immediate({ scheduled, scheduledLater: 'cancelled' })
      expect(open.message).toContain('makes up for')
    })
  })

  it('defers the daily cut while an issue labeled "release: hold" is open, with a stated reason', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const gh = fakeGitHub({ holdIssues: [{ number: 40, title: 'freeze for the audit' }] })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['cut', '--trigger', 'schedule'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    expect(code).toBe(0)
    expect(out).toContain('automatic cuts are held: open issue #40')
    expect(gh.calls.some((c) => c.path === '/git/commits' && c.method === 'POST')).toBe(false)
    // The pending release is still visible, marked as held.
    expect(gh.releases.map((r) => [r['tag_name'], r['draft']])).toEqual([['cli@0.6.1', true]])
    expect(String(gh.releases[0]?.['body'])).toContain('**held**')
  })

  it('cuts at once for a merge labeled "release: now", only the components it touches', async () => {
    tagBase()
    commit('fix(server): later (#2)', { 'apps/server/src/a.ts': 'export {}\n' })
    commit('fix(cli): urgent (#3)', { 'apps/cli/src/a.ts': 'export {}\n' })
    // A later merge whose run would have replaced a pending immediate run:
    // the urgent merge is still found among the pending ones.
    commit('docs: later (#4)', { 'docs/a.md': 'x\n' })
    const gh = fakeGitHub({ labels: { 3: ['release: now'] } })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['cut', '--trigger', 'immediate'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    vi.restoreAllMocks()
    expect(code).toBe(0)
    const c = gh.calls.find((x) => x.path === '/git/commits' && x.method === 'POST')?.body as {
      message: string
    }
    expect(c.message.split('\n')[0]).toBe('chore(release): cli@0.6.1 [skip ci]')
  })

  it('authors the release commit as the owner when the app credentials are missing', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const gh = fakeGitHub({})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(
      ['cut', '--trigger', 'manual', '--components', 'cli'],
      env({ RELEASE_IDENTITY: 'fallback' }),
      { root: work, fetch: gh.fetch },
    )
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    expect(code).toBe(0)
    expect(out).toContain('exponet-bot credentials are missing')
    const c = gh.calls.find((x) => x.path === '/git/commits' && x.method === 'POST')?.body as {
      author: unknown
    }
    expect(c.author).toEqual({ name: '𝕏0L0™', email: 'davdxpx@gmail.com' })
  })

  it('finishes an interrupted cut whose release commit landed without its tag', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const release = commit('chore(release): cli@0.6.1 [skip ci]', {
      'apps/cli/package.json': pkg('@x/cli', '0.6.1', { '@x/sdk': 'workspace:*' }),
      'bun.lock': lock('0.6.1'),
      'apps/cli/src/version.ts': "export const CLI_VERSION = '0.6.1'\n",
      'apps/cli/CHANGELOG.md':
        '# Changelog: CLI\n\n## 0.6.1 (2026-12-06)\n\n### Fixes\n\n- a fix\n',
    })
    const gh = fakeGitHub({})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['cut', '--trigger', 'schedule'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    vi.restoreAllMocks()
    expect(code).toBe(0)
    expect(gh.calls.filter((c) => c.path === '/git/refs').map((c) => c.body)).toEqual([
      { ref: 'refs/tags/cli@0.6.1', sha: release },
    ])
    expect(gh.releases.map((r) => [r['tag_name'], r['draft']])).toEqual([['cli@0.6.1', false]])
    expect(String(gh.releases[0]?.['body'])).toContain('- a fix')
  })

  it('refuses a version file edited outside the train', async () => {
    tagBase()
    commit('fix(cli): bump by hand (#2)', {
      'apps/cli/package.json': pkg('@x/cli', '0.9.0', { '@x/sdk': 'workspace:*' }),
      'bun.lock': lock('0.9.0'),
      'apps/cli/src/version.ts': "export const CLI_VERSION = '0.9.0'\n",
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['plan'], {}, { root: work })
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    expect(code).toBe(1)
    expect(out).toContain('apps/cli/package.json says 0.9.0 but the base tag is cli@0.6.0')
  })

  it('attributes "Merge pull request #N from …" merges through the API and warns about the rest', async () => {
    tagBase()
    commit('Merge pull request #7 from davdxpx/fix/token', { 'apps/cli/src/a.ts': 'export {}\n' })
    commit('Merge branch hotfix', { 'apps/cli/src/b.ts': 'export {}\n' })
    const gh = fakeGitHub({
      pulls: {
        'Merge pull request #7 from davdxpx/fix/token': {
          number: 7,
          title: 'fix(cli): refuse an expired token',
        },
      },
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(['drafts'], env(), { root: work, fetch: gh.fetch })
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    expect(code).toBe(0)
    expect(gh.releases.map((r) => r['tag_name'])).toEqual(['cli@0.6.1'])
    const body = String(gh.releases[0]?.['body'])
    expect(body).toContain('**cli:** refuse an expired token ([#7]')
    expect(body).toContain('**Warning: 1 change not attributed')
    expect(out).toContain('warning: cli: 1 change not attributed')
  })

  it('reports a ruleset refusal as what it is, without retrying', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const gh = fakeGitHub({ refuseRefUpdates: 'Repository rule violations found' })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const code = await main(
      ['cut', '--trigger', 'schedule', '--fetch'],
      env({ RELEASE_IDENTITY: 'fallback' }),
      {
        root: work,
        fetch: gh.fetch,
      },
    )
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    expect(code).toBe(1)
    expect(out).toContain('GitHub refused to move main')
    expect(out).toContain('Repository rule violations found')
    expect(out).toContain('github.token fallback')
    expect(gh.calls.filter((c) => c.path === '/git/commits' && c.method === 'POST')).toHaveLength(1)
  })

  it('publishes a release whose tag landed but whose release did not, and keeps its draft', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const release = commit('chore(release): cli@0.6.1 [skip ci]', {
      'apps/cli/package.json': pkg('@x/cli', '0.6.1', { '@x/sdk': 'workspace:*' }),
      'bun.lock': lock('0.6.1'),
      'apps/cli/src/version.ts': "export const CLI_VERSION = '0.6.1'\n",
      'apps/cli/CHANGELOG.md':
        '# Changelog: CLI\n\n## 0.6.1 (2026-12-06)\n\n### Fixes\n\n- a fix\n',
    })
    git(work, 'tag', 'cli@0.6.1', release)
    git(work, 'push', '-q', 'origin', 'cli@0.6.1')
    const gh = fakeGitHub({ refs: { 'tags/cli@0.6.1': release } })
    // The draft of the interrupted run is still there.
    gh.releases.push({ id: 99, tag_name: 'cli@0.6.1', draft: true, body: 'pending', html_url: 'x' })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    // A drafts run first: it must not delete the draft of a tagged version.
    expect(await main(['drafts'], env(), { root: work, fetch: gh.fetch })).toBe(0)
    expect(gh.releases.map((r) => [r['tag_name'], r['draft']])).toEqual([['cli@0.6.1', true]])
    const code = await main(['cut', '--trigger', 'schedule'], env(), {
      root: work,
      fetch: gh.fetch,
    })
    vi.restoreAllMocks()
    expect(code).toBe(0)
    expect(gh.calls.filter((c) => c.path === '/git/refs' && c.method === 'POST')).toEqual([])
    expect(gh.releases.map((r) => [r['id'], r['tag_name'], r['draft']])).toEqual([
      [99, 'cli@0.6.1', false],
    ])
    expect(String(gh.releases[0]?.['body'])).toContain('- a fix')
  })

  it('warns about a direct push even when its subject looks like a changelog entry (N-1)', async () => {
    tagBase()
    commit('fix(cli): via a pull request (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    commit('fix(cli): pushed straight to main', { 'apps/cli/src/b.ts': 'export {}\n' })
    const gh = fakeGitHub({})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await main(['drafts'], env(), { root: work, fetch: gh.fetch })).toBe(0)
    const out = log.mock.calls.flat().join('\n')
    vi.restoreAllMocks()
    const body = String(gh.releases[0]?.['body'])
    expect(body).toContain('via a pull request')
    expect(body).toContain('**Warning: 1 change not attributed')
    expect(body).toContain('a direct push to main')
    expect(out).toContain('warning: cli: 1 change not attributed')
  })

  it('never turns a release a parallel cut published back into a draft (N-3)', async () => {
    tagBase()
    commit('fix(cli): a fix (#2)', { 'apps/cli/src/a.ts': 'export {}\n' })
    const gh = fakeGitHub({ publishedMeanwhile: [7] })
    gh.releases.push({ id: 7, tag_name: 'cli@0.6.1', draft: true, body: 'old', html_url: 'x' })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await main(['drafts'], env(), { root: work, fetch: gh.fetch })).toBe(0)
    vi.restoreAllMocks()
    expect(gh.calls.filter((c) => c.method === 'PATCH' || c.method === 'DELETE')).toEqual([])
  })

  it('finds the agent release to package, and is red when its tag is missing', async () => {
    const run = async (gh: ReturnType<typeof fakeGitHub>) => {
      const output = join(dir, 'output')
      writeFileSync(output, '')
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const code = await main(['agent-packages'], env({ GITHUB_OUTPUT: output }), {
        root: work,
        fetch: gh.fetch,
      })
      const out = log.mock.calls.flat().join('\n')
      vi.restoreAllMocks()
      return { code, out, output: readFileSync(output, 'utf8') }
    }
    tagBase()
    const gh = fakeGitHub({})
    gh.releases.push({ id: 1, tag_name: 'node-agent@0.7.1', draft: false, assets: [] })
    // The tree of 0.7.1 cannot build a package: said by name, never "complete".
    const old = await run(gh)
    expect(old).toMatchObject({ code: 0, output: 'tag=\ncommit=\nsign=false\n' })
    expect(old.out).toContain(
      'Published without a package, not built by the train: node-agent@0.7.1',
    )

    gh.releases.push({ id: 2, tag_name: 'node-agent@0.8.1', draft: false, assets: [] })
    const missing = await run(gh)
    expect(missing.code).toBe(1)
    expect(missing.out).toContain('node-agent@0.8.1 has no tag')

    const packaged = commit('build(node): package (#9)', {
      'agent/node/packaging/verify-release.sh': '#!/bin/sh\n',
    })
    git(work, 'tag', 'node-agent@0.8.1', packaged)
    expect(await run(gh)).toMatchObject({
      code: 0,
      output: `tag=node-agent@0.8.1\ncommit=${packaged}\nsign=false\n`,
    })

    // Signed only with a manifest at the tag and a release key on main.
    const x = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x ?? ''
    const keyId = `sha256:${createHash('sha256').update(Buffer.from(x, 'base64url')).digest('hex')}`
    const keyed = commit('feat(node): release key (#10)', {
      'agent/node/packaging/manifest/main.go': 'package main\n',
      'agent/node/internal/agentrelease/release-keys.json': JSON.stringify({
        schema: 'exponetdb.agent-release-keys/v1',
        keys: [{ keyId, use: 'release', publicKey: x }],
      }),
    })
    expect((await run(gh)).output).toBe(`tag=node-agent@0.8.1\ncommit=${packaged}\nsign=false\n`)
    gh.releases.push({ id: 3, tag_name: 'node-agent@0.8.2', draft: false, assets: [] })
    git(work, 'tag', '-a', '-m', 'x', 'node-agent@0.8.2', keyed)
    expect((await run(gh)).output).toBe(`tag=node-agent@0.8.2\ncommit=${keyed}\nsign=true\n`)

    // A tag beside main is named and ignored; the newest release on main is still built.
    git(work, 'checkout', '-q', '--detach')
    git(work, 'commit', '-q', '--allow-empty', '-m', 'beside main')
    const beside = git(work, 'rev-parse', 'HEAD')
    git(work, 'checkout', '-q', '-')
    git(work, 'tag', 'node-agent@0.9.0', beside)
    gh.releases.push({ id: 4, tag_name: 'node-agent@0.9.0', draft: false, assets: [] })
    const ignored = await run(gh)
    expect(ignored.output).toBe(`tag=node-agent@0.8.2\ncommit=${keyed}\nsign=true\n`)
    expect(ignored.out).toContain('warning: the release node-agent@0.9.0 is not on main: ignored')
    // An older one is only listed.
    git(work, 'tag', 'node-agent@0.7.5', beside)
    gh.releases.push({ id: 5, tag_name: 'node-agent@0.7.5', draft: false, assets: [] })
    expect((await run(gh)).out).toContain('- the release node-agent@0.7.5 is not on main: ignored')
  })
})

describe('server-sbom', () => {
  const locked = (version: string) =>
    JSON.stringify({
      workspaces: {
        'apps/server': { name: '@x/server', dependencies: { left: version } },
        'apps/web': { name: '@x/web' },
      },
      packages: { left: [`left@${version}`, '', {}, `sha512-${'A'.repeat(86)}==`] },
    })
  const dockerfile =
    'FROM node:24@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'

  it('describes the commit of the tag, not the checkout, and only a commit on main', async () => {
    const released = commit('release', { 'bun.lock': locked('1.0.0'), Dockerfile: dockerfile })
    git(work, 'tag', 'exponetdb@1.2.3.4')
    commit('later', { 'bun.lock': locked('2.0.0') })
    write('bun.lock', locked('3.0.0'))
    const output = join(dir, 'output')
    const env = { GITHUB_OUTPUT: output }
    expect(await main(['server-sbom', dir, 'exponetdb@1.2.3.4'], env, { root: work })).toBe(0)
    const file = 'exponetdb-1.2.3.4.cdx.json'
    const text = readFileSync(join(dir, file), 'utf8')
    expect(text).toContain(released)
    expect(text).toContain('pkg:npm/left@1.0.0')
    expect(text).not.toMatch(/left@[23]/)
    expect(readFileSync(output, 'utf8')).toBe(`tag=exponetdb@1.2.3.4\nname=${file}\n`)

    git(work, 'commit', '-q', '-a', '-m', 'beside main')
    git(work, 'tag', 'exponetdb@1.2.3.5')
    expect(await main(['server-sbom', dir, 'exponetdb@1.2.3.5'], env, { root: work })).not.toBe(0)
    expect(existsSync(join(dir, 'exponetdb-1.2.3.5.cdx.json'))).toBe(false)
  })
})
