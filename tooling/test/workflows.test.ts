import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  DRILL_PATHS,
  isDocsPath,
  needsDrills,
  needsHeavyJobs,
  needsUpdateLab,
} from '../ci/changes.ts'
import { REFUSED_STEP } from '../release/main.ts'

/**
 * The structure of the workflows that the process relies on (pull-requests.md
 * §5, versioning.md §5). CI also runs actionlint on every workflow; these
 * tests pin the properties a syntax check cannot see.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (name: string) => readFileSync(`${ROOT}.github/workflows/${name}`, 'utf8')
/** The workflow without comment lines. */
const code = (text: string) =>
  text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')

/** Top-level job ids and each job's text. */
function jobs(workflow: string): Map<string, string> {
  const body = workflow.slice(workflow.indexOf('\njobs:\n') + 7)
  const out = new Map<string, string>()
  const parts = body.split(/^ {2}(?=[a-z][a-z0-9-]*:$)/m).filter((p) => p.trim().length > 0)
  for (const part of parts) {
    const id = part.slice(0, part.indexOf(':'))
    out.set(id, part)
  }
  return out
}

const HEAVY = [
  'postgres',
  'browser',
  'image',
  'mcp-lab',
  'go',
  'node-pg',
  'backup-lab',
  'node-host-scenarios',
]
const ALWAYS = ['changes', 'workflows', 'typescript', 'unit']

/**
 * What `ci-ok` stands for: the steps that check something, by job. A step may move or be split only
 * when this list still names every check, so none is lost while the jobs are rearranged. New
 * checks need no entry to run, but add one: then they cannot be lost either.
 */
const CHECKS: Record<string, readonly string[]> = {
  workflows: ['actionlint', 'labels.yml'],
  typescript: [
    'Lint and format (Biome)',
    'Typecheck',
    'Build',
    'MCP conformance and Inspector (both eras)',
    'Generated artifacts are deterministic and committed',
    'Golden vectors are locked and append-only',
    'Golden history is immutable',
    'Golden history is immutable since the G4 freeze',
    'Package boundaries',
    'Secret scan',
    'Third-party register',
    'Dependency licenses',
    'UI safety',
    'Dependency audit',
    'Working tree is unchanged',
  ],
  unit: ['Unit, contract, golden and generator tests', 'Working tree is unchanged'],
  postgres: [
    'Integration tests against PostgreSQL 17 and the managed-target matrix',
    'Packed CLI installed outside the repository',
    'CLI process suite against the installed artifact',
  ],
  browser: ['Build the Web App', 'Browser end-to-end tests'],
  image: [
    'Build the image',
    'Image runs as a non-root user',
    'Bill of materials of the image',
    'Role-start smoke test (bootstrap, migrate, serve, worker, gateway, shutdown)',
    'The Control Store is gone (its export is proven, damaged ones are refused, it comes back)',
    'Local test lab from the image',
    'Quickstart acceptance run (installed CLI, lab, browser)',
  ],
  'mcp-lab': ['/mcp behind Traefik, and the stability of the stateless endpoint'],
  go: [
    'gofmt',
    'go vet',
    'Golden vectors, protocol fixtures and the node agent (race detector)',
    'Bounded fuzzing of the journal',
    'Bounded fuzzing of the root helper (requests, frames, pg_hba splicing)',
    'govulncheck',
    'Release build (archives, checksums, bill of materials, reproducible) and the systemd units',
  ],
  'update-lab': ['Every scenario', 'Setup of a new server, every scenario'],
  'node-pg': [
    'The wire client and the capabilities (race detector)',
    'Switchovers between two servers under faults (pglab)',
  ],
  'backup-lab': [
    'The helper against the real engines (pglab)',
    'The offline restore from the generated runbook (C-35)',
  ],
  'node-host-scenarios': ['Scenarios'],
}

describe('ci.yml', () => {
  const ci = read('ci.yml')
  const all = jobs(ci)

  it('has the expected jobs', () => {
    expect([...all.keys()].sort()).toEqual(
      [...ALWAYS, ...HEAVY, 'update-lab', 'ci-ok', 'drills'].sort(),
    )
  })

  it('makes ci-ok depend on every other job and always run', () => {
    const ok = all.get('ci-ok') ?? ''
    expect(ok).toContain('if: always()')
    const needs =
      /needs: \[(.*)\]/
        .exec(ok)?.[1]
        ?.split(',')
        .map((s) => s.trim()) ?? []
    expect(needs.sort()).toEqual(
      [...all.keys()].filter((j) => j !== 'ci-ok' && j !== 'drills').sort(),
    )
    // Only heavy jobs may be skipped, and only for documentation-only changes.
    expect(ok).toContain('changes|workflows|typescript|unit) ;;')
    expect(ok).toContain('if [ "$heavy" = false ]; then may_skip=true; fi')
  })

  it('makes ci-ok red for every result but success and the skips that changes asked for', () => {
    const ok = all.get('ci-ok') ?? ''
    expect(ok).toContain('RESULTS: $' + '{{ toJSON(needs) }}\n')
    const script = ok.slice(ok.indexOf('        run: |\n') + 15).replaceAll(/^ {10}/gm, '')
    const ids = [...all.keys()].filter((j) => j !== 'ci-ok' && j !== 'drills')
    const green = (outputs: Record<string, string>, results: Record<string, string> = {}) => {
      const needs = ids.map((j) => [
        j,
        { result: results[j] ?? 'success', outputs: j === 'changes' ? outputs : {} },
      ])
      const run = spawnSync('bash', ['-e', '-c', script], {
        env: { PATH: process.env['PATH'], RESULTS: JSON.stringify(Object.fromEntries(needs)) },
        encoding: 'utf8',
      })
      // Every job was looked at: the script did not end early.
      for (const id of ids) expect(run.stdout, run.stderr).toContain(`${id}: `)
      return run.status === 0
    }
    const everything = { heavy: 'true', agent: 'true' }
    const docs = { heavy: 'false', agent: 'false' }
    const heavySkipped = Object.fromEntries([...HEAVY, 'update-lab'].map((j) => [j, 'skipped']))
    expect(green(everything)).toBe(true)
    expect(green(docs, heavySkipped)).toBe(true)
    expect(green({ heavy: 'true', agent: 'false' }, { 'update-lab': 'skipped' })).toBe(true)
    for (const id of ids) {
      for (const result of ['failure', 'cancelled', 'skipped']) {
        expect(green(everything, { [id]: result }), `${id} ${result}`).toBe(false)
      }
      expect(green(docs, { ...heavySkipped, [id]: 'failure' }), id).toBe(false)
    }
    // Without an answer from `changes`, nothing may be skipped.
    for (const id of Object.keys(heavySkipped)) expect(green({}, { [id]: 'skipped' })).toBe(false)
  })

  it('still runs every check that ci-ok stands for', () => {
    expect(Object.keys(CHECKS).sort()).toEqual(
      [...all.keys()].filter((j) => !['changes', 'ci-ok', 'drills'].includes(j)).sort(),
    )
    for (const [id, checks] of Object.entries(CHECKS)) {
      const names = [...(all.get(id) ?? '').matchAll(/^ {6}- name: (.*)$/gm)].map((m) => m[1])
      expect(
        checks.filter((c) => !names.includes(c)),
        id,
      ).toEqual([])
    }
  })

  it('starts the fault drills of a pull request after every required job, whatever its result', () => {
    const drills = code(all.get('drills') ?? '')
    const needs = (id: string) => /needs: \[.*\]/.exec(all.get(id) ?? '')?.[0]
    // The same jobs as ci-ok, and not ci-ok: so they are listed as waiting before ci-ok is green.
    expect(needs('drills')).toBe(needs('ci-ok'))
    expect(drills).toContain(
      `if: $` +
        "{{ !cancelled() && github.event_name == 'pull_request' && needs.changes.outputs.drills != 'false' }}\n",
    )
    expect(drills).toContain('uses: ./.github/workflows/nightly-drills.yml\n')
    expect(all.get('changes')).toContain('drills: $' + '{{ steps.classify.outputs.drills }}')
    const nightly = code(read('nightly-drills.yml'))
    expect(nightly).toContain('\n  workflow_call:\n')
    // A called workflow has the caller's `github` context. In the group of ci.yml it would cancel, or
    // wait for, the run that called it; and it may not ask for more rights than ci.yml has.
    const top = (text: string, key: string) =>
      new RegExp(`^${key}:\\n((?: {2}.*\\n)+)`, 'm').exec(code(text))?.[1]
    const group = (text: string) => /^ {2}group: (.*)$/m.exec(top(text, 'concurrency') ?? '')?.[1]
    expect(group(ci)).toBe('ci-$' + '{{ github.ref }}')
    expect(group(nightly)).toBe('nightly-drills-$' + '{{ github.ref }}')
    expect(top(nightly, 'permissions')).toBe(top(ci, 'permissions'))
    expect(nightly).not.toMatch(/^ {4}(?:permissions|concurrency):/m)
    // Not a second time beside ci.yml.
    expect(nightly).not.toMatch(/^ {2}pull_request/m)
  })

  it('starts the drills for a change of the drills and of what they break', () => {
    for (const path of [
      '.github/workflows/nightly-drills.yml',
      'agent/node/internal/agent/agent.go',
      'agent/node/internal/helper/ledger_test.go',
      'apps/server/test/host/hba.host.test.ts',
      'tooling/dev/node-clusters.sh',
    ]) {
      expect(needsDrills(['README.md', path]), path).toBe(true)
    }
    expect(needsDrills(['apps/web/src/a.ts', 'agent/node/internal/helper/helper.go'])).toBe(false)
    expect(needsDrills([])).toBe(true)
    // A renamed file or directory would start nothing any more.
    for (const path of DRILL_PATHS) expect(existsSync(`${ROOT}${path}`), path).toBe(true)
    // Leaving one out stops the drills at pull requests, and ci-ok would stay green.
    expect(DRILL_PATHS).toEqual([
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
    ])
  })

  it('hands all three answers to the jobs, read from a real diff', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exdb-changes-'))
    try {
      const git = (...args: string[]) =>
        spawnSync(
          'git',
          [
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          { cwd: dir, encoding: 'utf8' },
        )
      const commit = (message: string) => {
        git('add', '-A')
        expect(git('commit', '-q', '-m', message).status).toBe(0)
        return git('rev-parse', 'HEAD').stdout.trim()
      }
      git('init', '-q')
      mkdirSync(join(dir, 'agent/node/internal/agent'), { recursive: true })
      writeFileSync(join(dir, 'agent/node/internal/agent/a.go'), 'package agent\n')
      const base = commit('base')
      writeFileSync(join(dir, 'README.md'), 'text\n')
      const docs = commit('docs')
      git('mv', 'agent/node/internal/agent/a.go', 'moved.go')
      const moved = commit('moved')
      const answers = (...args: string[]) => {
        const output = join(dir, 'output')
        writeFileSync(output, '')
        const run = spawnSync(process.execPath, [`${ROOT}tooling/ci/changes.ts`, ...args], {
          cwd: dir,
          env: { PATH: process.env['PATH'], GITHUB_OUTPUT: output },
          encoding: 'utf8',
        })
        expect(run.status, run.stderr).toBe(0)
        return readFileSync(output, 'utf8')
      }
      expect(answers(base, docs)).toBe('heavy=false\nagent=false\ndrills=false\n')
      // The old name of a moved file counts.
      expect(answers(docs, moved)).toBe('heavy=true\nagent=true\ndrills=true\n')
      // A push to main: the drills run at night.
      expect(answers('', '')).toBe('heavy=true\nagent=true\ndrills=false\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips the update lab only when nothing of the node agent changed', () => {
    expect(all.get('update-lab')).toContain(
      "needs: changes\n    if: needs.changes.outputs.agent == 'true'\n",
    )
    expect(all.get('changes')).toContain('agent: $' + '{{ steps.classify.outputs.agent }}')
    const ok = all.get('ci-ok') ?? ''
    expect(ok).toContain('update-lab) if [ "$agent" = false ]; then may_skip=true; fi ;;')
    expect(ok).toContain(`agent="$(jq -r '.changes.outputs.agent // "true"'`)
    expect(needsUpdateLab(['apps/web/src/a.ts', 'exponetdb-docs/a.md'])).toBe(false)
    expect(needsUpdateLab(['apps/web/src/a.ts', 'agent/node/go.mod'])).toBe(true)
    // Its images come through this script.
    expect(needsUpdateLab(['tooling/ci/pull-images.sh'])).toBe(true)
    expect(needsUpdateLab(['.github/workflows/ci.yml'])).toBe(true)
    expect(needsUpdateLab([])).toBe(true)
    expect(readFileSync(`${ROOT}tooling/ci/changes.ts`, 'utf8')).toContain("'--name-only', '-z',")
  })

  it('skips only the heavy jobs, and only by the changes job', () => {
    for (const id of HEAVY) {
      const job = all.get(id) ?? ''
      expect(job, id).toContain("needs: changes\n    if: needs.changes.outputs.heavy == 'true'\n")
    }
    for (const id of ALWAYS) expect(all.get(id) ?? '', id).not.toMatch(/^ {4}if:/m)
  })

  // A check split into parts runs all of it: a suite no part names would never run again.
  it('runs the unit tests of every package: the Web App in complete shards, the rest by exclusion', () => {
    const runs = [...(all.get('unit') ?? '').matchAll(/^ {12}run: (.*)$/gm)].map((m) => m[1])
    const shards = runs.filter((r) => r?.startsWith('bun run --cwd apps/web test '))
    expect(shards.length).toBeGreaterThan(0)
    expect(shards).toEqual(
      shards.map((_, i) => `bun run --cwd apps/web test --shard=${i + 1}/${shards.length}`),
    )
    expect(runs.filter((r) => !shards.includes(r))).toEqual([
      "bun run test --filter='!@exponetdb/web'",
    ])
    expect(all.get('unit')).toContain('run: $' + '{{ matrix.run }}')
  })

  it('runs the integration tests of every package: named parts, and the rest by exclusion', () => {
    const job = all.get('postgres') ?? ''
    const parts = [...job.matchAll(/^ {12}filter: (.*)$/gm)].map((m) => m[1] ?? '')
    // A package in shards names every one of them, once.
    const filters = [...new Set(parts.map((p) => p.split(' -- ')[0] ?? ''))]
    for (const f of filters) {
      const args = parts.filter((p) => p.split(' -- ')[0] === f).map((p) => p.slice(f.length))
      expect(args, f).toEqual(
        args.length === 1 ? [''] : args.map((_, i) => ` -- --shard=${i + 1}/${args.length}`),
      )
    }
    const named = filters.filter((f) => !f.includes('!'))
    const rest = filters.filter((f) => f.includes('!'))
    expect(named.length).toBeGreaterThan(0)
    // Exactly one part takes what the named parts do not.
    expect(rest).toEqual([named.map((f) => f.replace('--filter=', '--filter=!')).join(' ')])
    for (const f of named) {
      const name = f.replace('--filter=@exponetdb/', '')
      const dir = ['apps', 'packages'].find((d) => existsSync(`${ROOT}${d}/${name}/package.json`))
      expect(dir, f).toBeDefined()
      const pkg = JSON.parse(readFileSync(`${ROOT}${dir}/${name}/package.json`, 'utf8')) as {
        name: string
        scripts: Record<string, string>
      }
      expect([pkg.name, pkg.scripts['test:integration']], f).toEqual([
        `@exponetdb/${name}`,
        expect.any(String),
      ])
    }
    expect(job).toContain('PACKAGES: $' + '{{ matrix.filter }}')
    expect(job).toContain('bun run test:integration "$' + '{filter[@]}"')
    // The packed CLI runs in one part.
    expect(job.match(/^ {12}cli: true$/gm)).toHaveLength(1)
    expect(job.match(/^ {8}if: matrix\.cli$/gm)).toHaveLength(2)
  })

  it('lets no job or step fail unseen, and leaves no part of a matrix out', () => {
    for (const text of [code(ci), code(read('nightly-drills.yml'))]) {
      expect(text).not.toMatch(/continue-on-error|^ +exclude:/m)
      // One red part does not stop the others.
      expect(text.match(/^ {6}matrix:$/gm)?.length).toBe(
        text.match(/^ {6}fail-fast: false$/gm)?.length,
      )
    }
    // The steps that run only sometimes, by name: a part's own steps, and what is kept of a run.
    const conditions = [...all].flatMap(([id, job]) =>
      code(job)
        .split(/^ {6}- /m)
        .slice(1)
        .flatMap((step) => {
          const condition = /^(?: {8})?if: (.*)$/m.exec(step)?.[1]
          const name = /^(?: {8})?name: (.*)$/m.exec(step)?.[1]
          return condition === undefined ? [] : [`${id}: ${name}: ${condition}`]
        }),
    )
    expect(conditions.sort()).toEqual([
      'browser: Visual regression screenshots of a failed run: failure()',
      'node-host-scenarios: Run record: always()',
      'node-pg: Disposable clusters: matrix.clusters',
      'node-pg: The wire client and the capabilities (race detector): matrix.clusters',
      'postgres: CLI process suite against the installed artifact: matrix.cli',
      'postgres: Packed CLI installed outside the repository: matrix.cli',
      'unit: Install Chromium for the pinned Playwright: matrix.chromium',
    ])
    expect(code(ci)).not.toMatch(/\|\| (?:true|:|exit 0)\s*$|^ +(?:- )?run: (?:true|:)$/m)
  })

  it('runs all of the switchover lab in two parts, and every cluster check in one of them', () => {
    const job = code(all.get('node-pg') ?? '')
    const labs = [...job.matchAll(/^ {12}lab: (.*)$/gm)].map((m) => m[1] ?? '')
    const named = labs[0]?.replace('-run ', '') ?? ''
    // What the first part names is what the second leaves out, so a new test runs in one of them.
    expect(named).toMatch(/^TestPglab[A-Z][A-Za-z]*$/)
    expect(labs).toEqual([`-run ${named}`, `-run TestPglab -skip ${named}`])
    // Go skips nothing for a name no test has: then the first part would be green and empty.
    const dir = `${ROOT}agent/node/internal/replica`
    const tests = readdirSync(dir)
      .filter((f) => f.endsWith('_test.go'))
      .map((f) => readFileSync(`${dir}/${f}`, 'utf8'))
      .filter((text) => /^\/\/go:build .*pglab/m.test(text))
      .flatMap((text) => [...text.matchAll(/^func (Test\w+)\(/gm)])
      .map((m) => m[1] ?? '')
    expect(tests.filter((t) => t.startsWith(named)).length).toBeGreaterThan(0)
    expect(tests.filter((t) => !t.startsWith('TestPglab'))).toEqual([])
    expect(job.match(/^ {10}- part: /gm)).toHaveLength(2)
    expect(job).toContain('LAB: $' + '{{ matrix.lab }}')
    expect(job).toContain('-parallel 8 "$' + '{lab[@]}" ./internal/replica\n')
    // The clusters, and the packages that need them, in one part. A package that restarts them
    // shares no call with another that uses them.
    expect(job.match(/^ {12}clusters: true$/gm)).toHaveLength(1)
    expect(job.match(/^ {8}if: matrix\.clusters$/gm)).toHaveLength(2)
    expect([...job.matchAll(/-tags pgit (.*)$/gm)].map((m) => m[1])).toEqual([
      './internal/pgwire ./internal/capabilities',
      './internal/hostsetup',
    ])
  })

  it('runs every lab file of the server once', () => {
    const files = readdirSync(`${ROOT}apps/server/test`).filter((f) => f.endsWith('.lab.test.ts'))
    expect(files.length).toBeGreaterThan(0)
    const text = code(ci)
    // Named files only: a bare `test:lab` would run all of them again.
    expect(text).not.toMatch(/--cwd apps\/server test:lab\s*$/m)
    // A line that only fetches the images a test names runs none.
    const runs = text.replace(/^.*tooling\/ci\/pull-images\.sh.*$/gm, '')
    for (const f of files) expect(runs.split(`test/${f}`).length - 1, f).toBe(1)
  })

  it('runs every host scenario, and the capability operations end to end', () => {
    const job = all.get('node-host-scenarios') ?? ''
    const list = /scenarios:\n((?: {10}- .*\n)+)/.exec(job)?.[1] ?? ''
    const groups = [...list.matchAll(/- (.*)$/gm)].map((m) => (m[1] ?? '').split(' '))
    const scenarios = groups.flat()
    const files = readdirSync(`${ROOT}apps/server/test/host`)
      .filter((f) => f.endsWith('.host.test.ts'))
      .map((f) => f.replace('.host.test.ts', ''))
    expect([...scenarios].sort()).toEqual(['capabilities', ...files].sort())
    // The one that does not recreate the cluster runs before those that do.
    expect(groups.filter((g) => g.indexOf('capabilities') > 0)).toEqual([])
    // A failed scenario does not stop the next, and fails the job: the loop as a whole, because
    // a line in another place could lose a failure.
    const step = job.slice(job.indexOf('- name: Scenarios\n'), job.indexOf('- name: Run record\n'))
    expect(step.replaceAll(/^ {8}/gm, '')).toContain(
      `  failed=""
  read -ra scenarios <<<"$GROUP"
  for scenario in "$` +
        '{scenarios[@]}' +
        `"; do
    file="test/host/$scenario.host.test.ts"
    if [ "$scenario" = capabilities ]; then file=test/agent-capabilities.host.test.ts; fi
    sudo -E env "PATH=$PATH" "EXDB_TEST_PG_URL=$EXDB_TEST_PG_URL" "EXDB_NODE_CLUSTERS=$EXDB_NODE_CLUSTERS" \\
      EXDB_NODE_E2E_AGENT_USER=exdbagent "EXDB_LAB_RUN_DIR=$RUNNER_TEMP/lab-runs" \\
      bun run test:host "$file" || failed="$failed $scenario"
  done
  if [ -n "$failed" ]; then echo "::error::failed:$failed"; exit 1; fi
`,
    )
    expect(step).toContain('GROUP: $' + '{{ matrix.scenarios }}')
    // No other host test beside them.
    expect(
      readdirSync(`${ROOT}apps/server/test`).filter((f) => f.endsWith('.host.test.ts')),
    ).toEqual(['agent-capabilities.host.test.ts'])
  })

  it('gives every step that only downloads a short limit of its own', () => {
    const steps = [...all.values()].flatMap((job) =>
      code(job)
        .split(/^ {6}- /m)
        .slice(1),
    )
    const downloads = steps.filter(
      (step) =>
        /^uses: /.test(step) || /docker run|dev\/targets\.sh|go run |tooling\/ci\/\w+/.test(step),
    )
    expect(downloads.length).toBeGreaterThan(50)
    const limited =
      /^ {8}timeout-minutes: 5$|tooling\/ci\/(download|install-chromium)\.sh|changes\.ts/m
    expect(downloads.filter((step) => !limited.test(step))).toEqual([])
    // An install outside download.sh has no limit and no second try.
    const installs = code(ci).match(
      /^.*(bun install|apt-get|playwright-core|install-postgresql).*$/gm,
    )
    expect(installs?.length).toBeGreaterThan(0)
    for (const line of installs ?? []) expect(line).toContain('tooling/ci/download.sh "')
    // The same for Ubuntu's packages in every other workflow.
    for (const file of readdirSync(`${ROOT}.github/workflows`)) {
      for (const [line] of code(read(file)).matchAll(/^.*(apt-get|install-postgresql).*$/gm)) {
        expect(line, file).toContain('tooling/ci/download.sh "')
      }
    }
  })

  it('caches only the Bun download cache, keyed on the lockfile', () => {
    const caches = ci.match(/uses: actions\/cache@/g) ?? []
    expect(caches.length).toBeGreaterThan(0)
    expect(
      ci.match(
        /path: ~\/\.bun\/install\/cache\n {10}key: bun-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('bun\.lock'\) \}\}/g,
      ),
    ).toHaveLength(caches.length)
    expect(ci).not.toContain('restore-keys')
  })
})

describe('ports of the test servers', () => {
  // Linux lends the ports from 32768 on to outgoing connections: one of them can hold ours.
  it('publishes no container on a port that a connection can take', () => {
    const files = [
      ...readdirSync(`${ROOT}.github/workflows`).map((f) => `.github/workflows/${f}`),
      'tooling/dev/control-store.sh',
      'tooling/dev/node-clusters.sh',
      'tooling/dev/targets.sh',
    ]
    const ports = files.flatMap((file) =>
      [
        ...readFileSync(`${ROOT}${file}`, 'utf8').matchAll(
          /-p (?:127\.0\.0\.1:)?(\d+):\d+|_PORT:-(\d+)\}|port="(\d+)\$v"/g,
        ),
      ].map((m) => {
        const port = m[1] ?? m[2] ?? m[3] ?? ''
        // Two scripts name the first three digits; the version follows.
        return { file, port: Number(port.length === 3 ? `${port}99` : port) }
      }),
    )
    expect(ports.length).toBeGreaterThan(8)
    expect(ports.filter((p) => p.port >= 32768)).toEqual([])
  })
})

describe('docs-only classification', () => {
  it('treats documentation, issue forms and the PR template as docs', () => {
    expect(
      needsHeavyJobs([
        'exponetdb-docs/12-operations/versioning.md',
        'README.md',
        'CLAUDE.md',
        '.github/ISSUE_TEMPLATE/bug.yml',
        '.github/pull_request_template.md',
        '.github/labels.yml',
      ]),
    ).toBe(false)
  })

  it('runs everything for code, workflows, shipped documents or an unknown diff', () => {
    expect(isDocsPath('exponetdb-docs/12-operations/node-runbook.md')).toBe(false)
    expect(isDocsPath('THIRD_PARTY_NOTICES.md')).toBe(false)
    expect(isDocsPath('apps/cli/README.md')).toBe(false)
    expect(isDocsPath('.github/workflows/ci.yml')).toBe(false)
    expect(needsHeavyJobs(['exponetdb-docs/a.md', 'apps/server/src/a.ts'])).toBe(true)
    expect(needsHeavyJobs([])).toBe(true)
  })
})

describe('release.yml', () => {
  const release = read('release.yml')

  it('cuts daily at a fixed minute that is not :00', () => {
    const cron = /cron: '(\d+) (\d+) \* \* \*'/.exec(release)
    expect(cron).not.toBeNull()
    expect(Number(cron?.[1])).not.toBe(0)
  })

  it('separates drafts from cuts and keeps the bot credentials in the release environment', () => {
    // Drafts and cuts never share a group: a pending cut is never replaced by a drafts run.
    expect(release).toContain('group: release-drafts\n      cancel-in-progress: true')
    expect(release).toContain('group: release-cut\n      cancel-in-progress: false')
    expect(release).not.toMatch(/^concurrency:/m)
    expect(release).toContain('environment: release')
    const open = '$' + '{{'
    expect(release).toContain(`client-id: ${open} vars.BOT_CLIENT_ID }}`)
    expect(release).toContain(`private-key: ${open} secrets.BOT_APP_KEY }}`)
    expect(release).toContain(
      `RELEASE_IDENTITY: ${open} steps.app.outputs.token != '' && 'app' || 'fallback' }}`,
    )
  })

  it('refuses a missing or unprotected release environment and runs automatically only when switched on', () => {
    const pre = jobs(release).get('preflight') ?? ''
    expect(pre).not.toMatch(/^ {4}environment:/m)
    expect(pre).toContain('environments/release/deployment-branch-policies')
    expect(pre).toContain('[ "$branches" != "branch:main" ]')
    expect(pre).toContain('[ "$' + '{TRAIN:-}" != on ]')
    for (const id of ['drafts', 'cut']) {
      expect(jobs(release).get(id) ?? '', id).toContain('needs: preflight')
    }
  })

  it('takes the immediate path only after a green CI run of a push to main', () => {
    expect(release).toContain("github.event.workflow_run.conclusion == 'success'")
    expect(release).toContain("github.event.workflow_run.event == 'push'")
    expect(release).toContain("github.event.workflow_run.head_branch == 'main'")
  })

  it('marks a cut that CI refused with the step the release tool looks for', () => {
    const job = jobs(release).get('cut') ?? ''
    expect(job).toContain('- id: cut\n        name: Cut or bootstrap\n')
    expect(job).toContain(
      `- name: ${REFUSED_STEP}\n        if: ${'$'}{{ !cancelled() && steps.cut.outputs.refused == 'ci' }}\n`,
    )
    // Reading the runs and their steps needs this and nothing more.
    expect(job).toContain('      actions: read\n')
    expect(job).toContain('permission-actions: read\n')
  })

  it('passes inputs through the environment, never into the script text', () => {
    // Every `run: |` block: the lines indented deeper than its `run:` line.
    const lines = release.split('\n')
    const scripts: string[] = []
    lines.forEach((line, n) => {
      const m = /^( *)run: \|$/.exec(line)
      if (m === null) return
      const indent = (m[1] ?? '').length
      const body: string[] = []
      for (const next of lines.slice(n + 1)) {
        if (next.trim() !== '' && next.length - next.trimStart().length <= indent) break
        body.push(next)
      }
      scripts.push(body.join('\n'))
    })
    expect(scripts.length).toBe(5)
    for (const script of scripts) expect(script).not.toContain('$' + '{{')
  })

  it('builds the agent package without write access and attaches it without running it', () => {
    const all = jobs(release)
    const build = all.get('agent-package') ?? ''
    expect(build).toContain('    permissions:\n      contents: read\n    steps:')
    expect(build).toContain('ref: $' + '{{ needs.cut.outputs.agent_commit }}')
    const attach = all.get('agent-attach') ?? ''
    expect(attach.match(/attach-agent "\$TAG" "\$COMMIT"/g)).toHaveLength(2)
    expect(all.get('agent-sign')).toContain('sign-agent "$TAG" "$COMMIT"')
    expect(attach).toContain('needs: [cut, agent-package, agent-sign]')
    expect(attach).toContain('ref: main')
    expect(attach).not.toContain('packaging/')
    expect(attach).toMatch(/group: agent-attach-\S.*\n {6}cancel-in-progress: false/)
    // Checked before it is signed, signed before it is attached.
    const order = ['--dry-run', 'uses: actions/attest@', 'name: Attach to the release']
    const at = order.map((o) => attach.indexOf(o))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(at).not.toContain(-1)
    for (const job of [build, attach]) {
      expect(code(job)).not.toMatch(/^ {4}environment:/m)
      expect(code(job)).not.toContain('secrets.')
    }
  })

  it('shows the release key to one job that runs only the release tool of main', () => {
    const all = jobs(release)
    const sign = all.get('agent-sign') ?? ''
    expect(sign).toContain(
      '    environment: agent-release\n    permissions:\n      contents: read\n',
    )
    expect(sign).toContain("needs.cut.outputs.agent_sign == 'true'")
    expect(sign).toContain('ref: main')
    expect(sign).not.toContain('packaging/')
    // In the environment of its one step, after every action but the last.
    const step = sign.slice(sign.indexOf('- name: Sign the manifest'))
    expect(step.match(/secrets\./g)).toHaveLength(1)
    expect(sign.match(/secrets\./g)).toHaveLength(1)
    for (const [name, job] of all) {
      if (name === 'agent-sign') continue
      expect(code(job), name).not.toMatch(/AGENT_RELEASE_KEY|environment: agent-release/)
    }
  })

  it('gives a release its bill of materials in a job nothing waits for', () => {
    const all = jobs(release)
    const job = all.get('server-sbom') ?? ''
    expect(job).toContain('    needs: cut\n')
    expect(/^ {4}if: (.*)$/m.exec(job)?.[1]).toBe(
      `$` +
        `{{ !cancelled() && github.ref == 'refs/heads/main' && needs.cut.result != 'skipped' && inputs.dry_run != true }}`,
    )
    // Only the tool of the commit the signature names: nothing of the tag is
    // checked out, installed or run.
    expect(job.match(/actions\/checkout@/g)).toHaveLength(1)
    expect(job).toContain('ref: $' + '{{ github.sha }}')
    expect(job).not.toContain('continue-on-error')
    expect(code(job)).not.toMatch(/bun install|docker|secrets\.|^ {4}environment:/m)
    const order = ['main.ts server-sbom', 'uses: actions/attest@', 'main.ts attach-server-sbom']
    const at = order.map((o) => job.indexOf(o))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(at).not.toContain(-1)
    for (const [name, other] of all) {
      expect(/^ {4}needs: (.*)$/m.exec(other)?.[1] ?? '', name).not.toContain('server-sbom')
    }
  })

  it('never deploys or pushes an image', () => {
    expect(code(release)).not.toMatch(/docker (?:push|login)|publish-image|coolify|\bssh\b/i)
  })
})

describe('publish-image.yml', () => {
  it('stays manual', () => {
    const publish = read('publish-image.yml')
    const on = publish.slice(publish.indexOf('\non:\n'), publish.indexOf('\npermissions:'))
    expect(on).toContain('workflow_dispatch:')
    expect(on).not.toMatch(/\n {2}(?:push|workflow_run|schedule|release):/)
  })

  it('makes the bill before the push, signs the pushed digest, and sets the release tag last', () => {
    const publish = read('publish-image.yml')
    const order = [
      '- name: Role-start smoke test',
      '- name: Bill of materials',
      '- name: Push to ghcr.io',
      '- name: The package is private',
      '- name: Sign the bill of materials',
      '- name: Release tag on the signed image',
    ]
    const at = order.map((o) => publish.indexOf(o))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(at).not.toContain(-1)
    const open = '$' + '{{'
    expect(publish).toContain(`subject-digest: ${open} steps.push.outputs.digest }}`)
    // The build copies the whole folder: the tool must not lie in it yet.
    expect(publish.indexOf('path: .release-tool')).toBeGreaterThan(publish.indexOf('docker build '))
    expect(code(publish).match(/docker push .*VERSION/g)).toHaveLength(1)
    // A step that failed stops the rest: no push without a bill, no release tag without a signature.
    expect(code(publish)).not.toContain('continue-on-error')
    expect(publish.match(/^ {8}if: .*$/gm)).toEqual([
      `        if: ${open} env.VERSION != '' }}`,
      `        if: ${open} failure() && steps.push.outputs.digest != '' && steps.tag.outputs.started != 'true' }}`,
    ])
  })

  /** Runs a step with a `docker` that answers `imagetools inspect` as told and notes its calls. */
  function dockerStep(name: string, inspect: string, env: Record<string, string>, curl = 'exit 9') {
    const step = new RegExp(
      `- name: ${name.replace(/[.]/g, '\\$&')}\\n(?:(?! {6}- ).*\\n)*? {8}run: \\|\\n((?: {10}.*\\n|\\n)+)`,
    ).exec(read('publish-image.yml'))
    const dir = mkdtempSync(join(tmpdir(), 'exdb-publish-'))
    try {
      writeFileSync(
        join(dir, 'docker'),
        `#!/usr/bin/env bash\nif [ "$1" = login ]; then cat >/dev/null; fi\necho "$*" >> "$CALLS"\nif [ "$1" = buildx ]; then\n${inspect}\nfi\n`,
        { mode: 0o755 },
      )
      writeFileSync(join(dir, 'curl'), `#!/usr/bin/env bash\n${curl}\n`, { mode: 0o755 })
      const calls = join(dir, 'calls')
      const run = spawnSync(
        'bash',
        // As the runner does without `shell:`, so without pipefail.
        ['-e', '-c', (step?.[1] ?? 'exit 99').replace(/^ {10}/gm, '')],
        {
          encoding: 'utf8',
          env: {
            PATH: `${dir}:${process.env['PATH']}`,
            CALLS: calls,
            IMAGE: 'r.example/i',
            COMMIT: 'c1',
            GITHUB_ACTOR: 'a',
            REGISTRY_TOKEN: 't',
            GITHUB_OUTPUT: join(dir, 'output'),
            GITHUB_STEP_SUMMARY: join(dir, 'summary'),
            ...env,
          },
        },
      )
      const read = (name: string) =>
        existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : ''
      const pushes = read('calls')
        .split('\n')
        .filter((l) => l.startsWith('push '))
      return { status: run.status, output: run.stdout, pushes, outputs: read('output') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const DIGEST = `sha256:${'a'.repeat(64)}`

  it('pushes only when the release tag is certainly free, and never that tag itself', () => {
    const push = (inspect: string, env: Record<string, string> = { VERSION: '1.0.0.0' }) =>
      dockerStep('Push to ghcr.io', inspect, env)
    const free = push(
      `case "$*" in *:1.0.0.0*) echo "ERROR: r.example/i:1.0.0.0: not found" >&2; exit 1;; *) echo ${DIGEST};; esac`,
    )
    expect(free).toMatchObject({ status: 0, pushes: ['push r.example/i:c1'] })
    expect(push(`echo ${DIGEST}`, {})).toMatchObject({ status: 0, pushes: ['push r.example/i:c1'] })
    const taken = push(`echo ${DIGEST}`)
    expect(taken).toMatchObject({ status: 1, pushes: [] })
    expect(taken.output).toContain('is already published')
    const unclear = push('echo "ERROR: 503 Service Unavailable" >&2; exit 1')
    expect(unclear).toMatchObject({ status: 1, pushes: [] })
    expect(unclear.output).toContain('cannot tell whether')
  })

  it('refuses a release tag that is not the signed image', () => {
    const tag = (digest: string) =>
      dockerStep('Release tag on the signed image', `echo ${digest}`, {
        VERSION: '1.0.0.0',
        DIGEST,
      })
    expect(tag(DIGEST).status).toBe(0)
    const other = tag(`sha256:${'b'.repeat(64)}`)
    expect(other.status).toBe(1)
    expect(other.output).toContain('delete this version')
  })

  it('says that the release tag may exist when the registry does not answer', () => {
    const lost = dockerStep('Release tag on the signed image', 'echo "ERROR: 503" >&2; exit 1', {
      VERSION: '1.0.0.0',
      DIGEST,
    })
    expect(lost.status).toBe(1)
    expect(lost.output).toContain('cannot tell whether r.example/i:1.0.0.0 is published')
    // Keeps the message for a missing release tag from being written.
    expect(lost.outputs).toContain('started=true')
  })

  it('publishes a release only when its commit is on main', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exdb-on-main-'))
    try {
      const git = (...args: string[]) => {
        const run = spawnSync(
          'git',
          ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
          { cwd: dir, encoding: 'utf8' },
        )
        expect(run.status, run.stderr).toBe(0)
        return run.stdout.trim()
      }
      git('init', '-q', '-b', 'main')
      mkdirSync(join(dir, 'apps/server'), { recursive: true })
      writeFileSync(join(dir, 'apps/server/version.json'), '{"version":"1.0.0.0"}')
      git('add', '-A')
      git('commit', '-q', '-m', 'release')
      const released = git('rev-parse', 'HEAD')
      git('commit', '-q', '--allow-empty', '-m', 'later')
      const main = git('rev-parse', 'HEAD')
      const step = /- name: Commit and version\n[\s\S]*? {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(
        read('publish-image.yml'),
      )
      const at = (commit: string) => {
        git('checkout', '-q', '--detach', commit)
        return spawnSync('bash', ['-e', '-c', (step?.[1] ?? 'exit 99').replace(/^ {10}/gm, '')], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            PATH: process.env['PATH'],
            VERSION: '1.0.0.0',
            GITHUB_SHA: main,
            GITHUB_ENV: join(dir, 'env'),
          },
        })
      }
      expect(at(released).status).toBe(0)
      git('checkout', '-q', '--detach', released)
      git('commit', '-q', '--allow-empty', '-m', 'beside main')
      const beside = at(git('rev-parse', 'HEAD'))
      expect(beside.status).toBe(1)
      expect(beside.stdout).toContain('is not on main')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('takes the version tag of a release only from main', () => {
    const release = (GITHUB_REF: string, RELEASE = 'exponetdb@1.0.0.0') =>
      dockerStep('Release tag', '', { RELEASE, GITHUB_REF })
    expect(release('refs/heads/main')).toMatchObject({
      status: 0,
      outputs: 'ref=refs/tags/exponetdb@1.0.0.0\nversion=1.0.0.0\n',
    })
    const branch = release('refs/heads/other')
    expect(branch).toMatchObject({ status: 1, outputs: '' })
    expect(branch.output).toContain('from main')
    expect(release('refs/heads/other', '').status).toBe(0)
  })

  it('calls the package private only when the registry refused an anonymous read', () => {
    const answer = (token: string, status: string) =>
      dockerStep(
        'The package is private',
        '',
        {},
        `case "$*" in *ghcr.io/token*) ${token};; *) printf ${status};; esac`,
      ).status
    const token = `printf '{"token":"x"}\\n200'`
    // What the registry answers for a private package today.
    expect(answer(`printf '{"errors":[{"code":"DENIED"}]}\\n403'`, '500')).toBe(0)
    for (const other of ['\\n200', '{}\\n200', '\\n000', '{"errors":[]}\\n503', '<html>\\n200']) {
      expect(answer(`printf '${other}'`, '404'), other).toBe(1)
    }
    for (const status of ['401', '403', '404']) expect(answer(token, status)).toBe(0)
    for (const status of ['200', '500', '000']) expect(answer(token, status)).toBe(1)
    expect(answer('exit 6', '404')).not.toBe(0)
  })

  /** The step's own script, run as the runner does, with `release` as the input. */
  function releaseTag(release: string): { status: number | null; output: string } {
    const step = /- name: Release tag\n[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(
      read('publish-image.yml'),
    )
    const dir = mkdtempSync(join(tmpdir(), 'exdb-publish-'))
    try {
      const output = join(dir, 'output')
      writeFileSync(output, '')
      const run = spawnSync(
        'bash',
        ['-e', '-c', (step?.[1] ?? 'exit 99').replace(/^ {10}/gm, '')],
        {
          env: {
            PATH: process.env['PATH'],
            RELEASE: release,
            GITHUB_REF: 'refs/heads/main',
            GITHUB_OUTPUT: output,
          },
        },
      )
      return { status: run.status, output: readFileSync(output, 'utf8') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('takes a release tag, and the branch head without one', () => {
    for (const version of ['0.10.4.0', '1.0.0.0', '12.34.56.789']) {
      expect(releaseTag(`exponetdb@${version}`), version).toEqual({
        status: 0,
        output: `ref=refs/tags/exponetdb@${version}\nversion=${version}\n`,
      })
    }
    expect(releaseTag('')).toEqual({ status: 0, output: 'ref=\n' })
  })

  it('refuses everything else and hands nothing to the later steps', () => {
    for (const release of [
      'main',
      '0.10.4.0',
      'cli@0.9.0',
      'exponetdb@0.10.4',
      'exponetdb@0.10.4.0.1',
      'exponetdb@0.10.04.0',
      'exponetdb@0.10.4.0-rc.1',
      'exponetdb@0x10.4.0',
      ' exponetdb@0.10.4.0',
      'exponetdb@0.10.4.0 ',
      'exponetdb@0.10.4.0\n',
      // One matching line among others: `grep` took it, and the rest became outputs of the step.
      'exponetdb@0.10.4.0\nref=refs/heads/other',
      'other\nexponetdb@0.10.4.0',
    ]) {
      expect(releaseTag(release), JSON.stringify(release)).toEqual({ status: 1, output: '' })
    }
  })
})

describe('pr-quality.yml', () => {
  it('never runs the pull request code with a privileged token', () => {
    const pr = read('pr-quality.yml')
    expect(code(pr)).not.toContain('pull_request_target')
    expect(pr).toContain('name: PR checks')
  })
})

describe('the proposed ruleset (pull-requests.md §7)', () => {
  const ruleset = JSON.parse(
    readFileSync(`${ROOT}exponetdb-docs/12-operations/rulesets/main.json`, 'utf8'),
  ) as {
    bypass_actors: { actor_type: string }[]
    rules: {
      type: string
      parameters?: {
        required_status_checks?: { context: string; integration_id: number }[]
        allowed_merge_methods?: string[]
      }
    }[]
  }

  it('requires the check names the workflows really report', () => {
    const checks =
      ruleset.rules.find((r) => r.type === 'required_status_checks')?.parameters
        ?.required_status_checks ?? []
    expect(checks.map((c) => c.context)).toEqual(['ci-ok', 'PR checks'])
    expect(read('ci.yml')).toMatch(/\n {2}ci-ok:\n[\s\S]*?\n {4}name: ci-ok\n/)
    expect(read('pr-quality.yml')).toContain('name: PR checks')
    // GitHub Actions' app id: no other app can satisfy the check.
    expect(new Set(checks.map((c) => c.integration_id))).toEqual(new Set([15368]))
  })

  it('blocks deletion and force pushes, allows merge commits only, and lets only the app bypass', () => {
    const types = ruleset.rules.map((r) => r.type)
    expect(types).toEqual(expect.arrayContaining(['deletion', 'non_fast_forward', 'pull_request']))
    expect(
      ruleset.rules.find((r) => r.type === 'pull_request')?.parameters?.allowed_merge_methods,
    ).toEqual(['merge'])
    // The file grants no bypass at all: GitHub refuses to import an actor it
    // cannot resolve, and the app's id is specific to the installation. The
    // only bypass is exponet-bot, added by the owner after the import, as
    // pull-requests.md §7 says.
    expect(ruleset.bypass_actors).toEqual([])
    const doc = readFileSync(`${ROOT}exponetdb-docs/12-operations/pull-requests.md`, 'utf8')
    expect(doc).toContain('bypass: only exponet-bot')
    expect(doc).toContain('adds exponet-bot under **Bypass')
  })
})
