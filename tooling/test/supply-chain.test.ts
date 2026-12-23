import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { unpinnedActions } from '../boundaries/check.ts'
import {
  actionProblems,
  downloadProblems,
  imageProblems,
  lockProblems,
  manifestProblems,
  parseLock,
  type SourceFile,
  spawnProblems,
} from '../checks/supply-chain.ts'

/**
 * Foreign code enters this repository only as a fixed content (threat-model.md T17): actions by
 * commit, images by digest, packages by exact version and hash, downloads by digest. Each rule is
 * shown to find what it is for, then applied to every tracked file.
 */
const root = fileURLToPath(new URL('../..', import.meta.url))
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter(
    (path) => path !== '' && !path.startsWith('exponetdb-docs/') && existsSync(join(root, path)),
  )
const load = (match: RegExp): SourceFile[] =>
  tracked
    .filter((path) => match.test(path))
    .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))
const file = (text: string, path = 'x.yml'): SourceFile => ({ path, text })

const WORKFLOWS = /^\.github\/.*\.ya?ml$/
const SCRIPTS =
  /^\.github\/.*\.ya?ml$|\.sh$|(?:^|\/)Dockerfile[^/]*$|(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/
const PROGRAMS = /^(?:apps|packages|tooling)\/.*\.ts$/
const MANIFESTS = /^(?:(?:apps|packages)\/[^/]+\/|tooling\/)?package\.json$/
/** The programs that name what the rules look for as examples. */
const EXAMPLES = /^tooling\/(?:checks|test)\/supply-chain/
const digest = (c: string) => `sha256:${c.repeat(64)}`

/** The commands of the root's own development dependencies. */
const INSTALLED = new Set(['biome', 'turbo', 'vitest'])
/** Every call to another host in a workflow or script, and why it is fine. */
const DOWNLOADS = [
  // Two questions to the registry; the answers are read, never run.
  'https://ghcr.io/token?service=ghcr.io',
  'https://ghcr.io/v2/',
  // Node.js for a cloud container, unpacked only after its digest matched.
  'https://nodejs.org/dist/',
]
/**
 * Test tools that npm fetches in one exact version, with what they depend on unlocked: they run
 * in CI against a throwaway server, without a secret. In the lockfile their old dependencies
 * would fail the dependency audit of the product.
 */
const FETCHED_TEST_TOOLS = [
  "apps/server/test/mcp-conformance.conformance.test.ts starts 'bunx', [ SUITE",
  "apps/server/test/mcp-inspector.conformance.test.ts starts 'npx',",
  "apps/server/test/quickstart.lab.test.ts starts 'npx',",
]

describe('actions', () => {
  const commit = 'a'.repeat(40)
  it('finds a missing version and a second commit', () => {
    expect(actionProblems([file(`uses: actions/checkout@${commit}`)])).toEqual([
      'x.yml:1 actions/checkout does not say its version',
    ])
    const two = `uses: a/b@${commit} # v1.0.0\n- "uses": a/b@${'b'.repeat(40)} # v1.0.0`
    expect(actionProblems([file(two)])).toEqual(['x.yml:2 a/b is pinned to two commits'])
  })

  it.each([
    'uses: actions/checkout@v5',
    '- uses: actions/checkout@main',
    'uses: actions/checkout@fbc6f39 # v5.1.0',
    '- { uses: actions/checkout@main }',
    '- { name: x, uses: actions/checkout@v5 }',
    '- "uses": actions/checkout@v5',
  ])('finds what is not pinned: %s', (text) => {
    expect(unpinnedActions(text)).toHaveLength(1)
  })

  it('are pinned to a commit in every workflow', () => {
    const workflows = load(WORKFLOWS)
    expect(workflows.flatMap((w) => w.text.match(/uses: /g) ?? []).length).toBeGreaterThan(50)
    expect(workflows.flatMap((w) => unpinnedActions(w.text))).toEqual([])
    expect(actionProblems(workflows)).toEqual([])
  })
})

describe('container images', () => {
  const pinned = `postgres:17.11@${digest('a')}`
  it.each([
    ['a base image by tag', 'FROM node:24', 'node:24 has no digest'],
    ['a service by tag', '    image: redis', 'redis has no digest'],
    ['a job container', 'container: { image: redis:latest }', 'redis:latest'],
    ['a run without a digest', 'docker run -d \\\n  --name x redis:8', 'a docker command'],
    ['another form of run', 'docker --host x container run redis:8', 'a docker command'],
    ['a copy from an image', 'COPY --from=ghcr.io/x/uv:latest /uv /', 'ghcr.io/x/uv:latest'],
    ['a mount from an image', 'RUN --mount=type=bind,from=nginx:latest x', 'nginx:latest'],
    ['an action from an image', 'uses: docker://rhysd/actionlint:1.7.7', 'rhysd/actionlint:1.7.7'],
    ['a Dockerfile syntax', '# syntax=docker/dockerfile:1', 'docker/dockerfile:1'],
    ['a variable', 'cache_image="redis:latest"', 'redis:latest'],
    ['a second digest', `x=${pinned}\ny=postgres:17.11@${digest('b')}`, 'two digests'],
    ['a pinned image without its digest', `x=${pinned}\ny="postgres:18.1"`, 'postgres:18.1'],
  ])('finds %s', (_, text, problem) => {
    expect(imageProblems([file(text)])).toEqual([expect.stringContaining(problem)])
  })

  it('accepts a digest, a stage, an image built here and a variable', () => {
    const text = [
      `FROM ${pinned} AS Build`,
      'FROM build',
      'FROM scratch',
      'COPY --from=build /x /',
      '# docker run redis',
      'docker run --rm "$image"',
      'program=(docker run --rm --label x)',
      'docker run --rm exponetdb:ci',
      '  image: true',
      'image_tag="v1"',
      'image="exponetdb:$tag"',
      'host="postgres:5432"',
    ].join('\n')
    expect(imageProblems([file(text)])).toEqual([])
  })

  it('are pinned to a digest wherever one is named', () => {
    const files = [...load(SCRIPTS), ...load(PROGRAMS)].filter((f) => !EXAMPLES.test(f.path))
    expect(files.flatMap((f) => f.text.match(/@sha256:/g) ?? []).length).toBeGreaterThan(12)
    expect(imageProblems(files)).toEqual([])
  })
})

describe('installs and downloads', () => {
  it.each([
    ['an install that may change the lockfile', 'run: bun install', 'frozen-lockfile'],
    ['npx', 'run: npx cowsay', 'a tool'],
    ['npx in an arm of a shell case', '  *) npx cowsay ;;', 'a tool'],
    ['npx after a quoted #', 'echo " # "; npx cowsay', 'a tool'],
    ['npx in a Dockerfile', 'RUN ["npx", "cowsay"]', 'a tool'],
    ['pip', 'run: pip3 install x', 'a package'],
    ['npm from the registry', 'run: npm --prefix x install --global y', '--offline'],
    ['npm at the end of a line', 'run: npm ci', '--offline'],
    ['bunx of a package that is not installed', 'run: bunx cowsay', 'cowsay'],
    ['a Go tool at latest', 'run: go run -mod=mod example.com/tool@latest ./...', 'exact version'],
    ['a clone', 'git clone https://example.com/x', 'a clone'],
    ['a file added to an image', 'ADD https://example.com/x /x', 'into an image'],
    ['a piped script', 'curl -fsSL https://example.com/x | sudo -E bash', 'nobody listed'],
    ['a script in a substitution', 'bash <(curl -fsSL https://example.com/x)', 'nobody listed'],
    [
      'a second address beside a listed one',
      'curl https://ghcr.io/v2/x && curl https://example.com/x | sh',
      'nobody listed',
    ],
    ['a download from a variable', 'curl -o x "$url"', 'nobody listed'],
  ])('finds %s', (_, text, problem) => {
    expect(downloadProblems([file(text)], INSTALLED, DOWNLOADS)).toEqual([
      expect.stringContaining(problem),
    ])
  })

  it('accepts this host, a listed address and a mere mention', () => {
    const text = [
      "curl -fsS 'http://127.0.0.1:18080/x'",
      'code="$(curl -s http://localhost:8080/x)"',
      'token="$(curl -sS "https://ghcr.io/token?service=ghcr.io&scope=x" | jq .)"',
      'sudo apt-get install -y curl ca-certificates',
      'command -v curl >/dev/null',
      '- name: bun install',
      'run: go run example.com/tool@v0.0.0-20260101000000-abcdefabcdef ./...',
    ].join('\n')
    expect(downloadProblems([file(text)], INSTALLED, DOWNLOADS)).toEqual([])
  })

  it('come from the lockfile or are one exact content', () => {
    const manifest = load(/^package\.json$/)[0]?.text ?? ''
    for (const name of ['@biomejs/biome', 'turbo', 'vitest'])
      expect(manifest).toContain(`"${name}"`)
    const files = [...load(SCRIPTS), ...load(MANIFESTS)]
    expect(files.length).toBeGreaterThan(30)
    expect(downloadProblems(files, INSTALLED, DOWNLOADS)).toEqual([])
  })

  it('checks the digest of Node.js before it unpacks it', () => {
    const lines = (load(/^tooling\/dev\/cloud-session\.sh$/)[0]?.text ?? '').split('\n')
    const at = lines.findIndex((l) => /curl .*https:\/\/nodejs\.org\/dist\//.test(l))
    expect(lines[at + 1]).toContain('| sha256sum --check')
  })

  it('of programs too, but for the named test tools', () => {
    const programs = load(PROGRAMS).filter((f) => !EXAMPLES.test(f.path))
    expect(spawnProblems(programs, INSTALLED)).toEqual(FETCHED_TEST_TOOLS)
    for (const { path, text } of programs) {
      if (!FETCHED_TEST_TOOLS.some((t) => t.startsWith(path))) continue
      expect(text, path).toMatch(
        /const (?:SUITE|INSPECTOR) = '@modelcontextprotocol\/\w+@\d+\.\d+\.\d+/,
      )
    }
  })
})

describe('packages', () => {
  const good = ['left@1.0.0', '', {}, `sha512-${'A'.repeat(86)}==`]
  it.each([
    ['a git source', ['left@github:a/left#abc', {}, 'abc'], 'not a version'],
    ['a tarball', ['left@https://example.com/left.tgz', {}, 'x'], 'not a version'],
    ['another registry', ['left@1.0.0', 'https://example.com/', {}, good[3]], 'comes from'],
    ['a missing hash', ['left@1.0.0', '', {}, ''], 'no sha512'],
    ['a weak hash', ['left@1.0.0', '', {}, 'sha1-abc='], 'no sha512'],
    ['a foreign workspace path', ['@exponetdb/x@workspace:../x'], 'not a version'],
  ])('finds %s', (_, entry, problem) => {
    expect(lockProblems({ good, left: entry })).toEqual([expect.stringContaining(problem)])
  })

  it('are versions of the npm registry with their hash', () => {
    const packages = parseLock(readFileSync(join(root, 'bun.lock'), 'utf8'))
    expect(Object.keys(packages).length).toBeGreaterThan(500)
    expect(lockProblems(packages)).toEqual([])
  })

  it('are named by exact version in every manifest', () => {
    const range = file('{"dependencies":{"a":"^1.0.0","b":"1.0.0","c":"npm:d@1.2.3"}}')
    expect(manifestProblems(range)).toEqual([expect.stringContaining('a ^1.0.0')])
    expect(manifestProblems(file('{"packageManager":"bun@latest"}'))).toHaveLength(1)
    const manifests = load(MANIFESTS)
    expect(manifests.length).toBeGreaterThan(20)
    expect(manifests.flatMap(manifestProblems)).toEqual([])
  })

  it('come from the default registry: no tracked file names another one', () => {
    expect(
      tracked.filter((p) => /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.yml)?|bunfig\.toml)$/.test(p)),
    ).toEqual([])
  })

  it('of Go: none, so nothing to pin; the first one brings go.sum and this test with it', () => {
    const mods = load(/(?:^|\/)go\.(?:mod|work)$/)
    expect(mods.map((m) => m.path)).toEqual(['agent/node/go.mod'])
    expect(mods[0]?.text).not.toMatch(/\b(?:require|replace)\b/)
  })
})
