import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The list of the fault drills (14-roadmap/fault-drills.md) says what is drilled every night. A
 * drill that is renamed, dropped or started by no job would leave a promise nobody keeps.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8')
const doc = read('exponetdb-docs/14-roadmap/fault-drills.md')
const nightly = read('.github/workflows/nightly-drills.yml')

const STORAGE = 'agent/node/internal/helper/storage_drill_test.go'
const DRILLS = readdirSync(`${ROOT}apps/server/test/drills`)
  .filter((f) => f.endsWith('.drill.test.ts'))
  .map((f) => `apps/server/test/drills/${f}`)

/** Each file of the list with the drills its table names. */
const listed = new Map(
  doc
    .split(/^### /m)
    .slice(1)
    .map((section): [string, string[]] => [
      /^File: `(.+)`$/m.exec(section)?.[1] ?? section,
      [...section.matchAll(/^\| \d+ \| .+ \| `(.+)` \|$/gm)].map((m) => m[1] ?? ''),
    ]),
)

/** The titles of a drill file, as the source spells them. */
function titles(path: string): string[] {
  const pattern = path.endsWith('.go')
    ? /^\tdrill\("(.+)", func/gm
    : /^ *(?:it|\]\))\((['"])(.+)\1, async/gm
  return [...read(path).matchAll(pattern)].map((m) => m.at(-1) ?? '')
}

describe('the fault drills', () => {
  it('are at least 30, numbered without a gap', () => {
    const numbers = [...doc.matchAll(/^\| (\d+) \|/gm)].map((m) => Number(m[1]))
    expect(numbers.length).toBeGreaterThanOrEqual(30)
    expect(numbers).toEqual(numbers.map((_, i) => i + 1))
    expect([...listed.values()].flat()).toHaveLength(numbers.length)
  })

  it('are all in the list, and the list names no other', () => {
    expect(DRILLS.length).toBeGreaterThan(0)
    for (const file of [...DRILLS, STORAGE]) expect(listed.get(file), file).toEqual(titles(file))
  })

  it('that other suites hold exist under the listed name', () => {
    for (const [file, drills] of listed) {
      const source = read(file)
      expect(drills.length, file).toBeGreaterThan(0)
      for (const drill of drills) expect(source, file).toContain(drill)
    }
  })

  it('are never left out: no skip, no focus', () => {
    for (const file of [...DRILLS, STORAGE]) {
      expect(read(file), file).not.toMatch(/\.(?:skip|only|todo|fails|skipIf|runIf)\b|t\.Skip/)
    }
  })

  it('all run every night, not at a full hour', () => {
    expect(Number(/cron: '(\d+) \d+ \* \* \*'/.exec(nightly)?.[1])).toBeGreaterThan(0)
    const matrix = (name: string) =>
      [
        ...(new RegExp(`${name}:\\n((?: {10}- .*\\n)+)`).exec(nightly)?.[1] ?? '').matchAll(
          /- (.*)$/gm,
        ),
      ].map((m) => m[1])
    const names = (prefix: string, suffix: string) =>
      [...listed.keys()]
        .filter((f) => f.startsWith(prefix))
        .map((f) => f.slice(prefix.length, -suffix.length))
    expect(matrix('drill').sort()).toEqual(
      names('apps/server/test/drills/', '.drill.test.ts').sort(),
    )
    expect(matrix('scenario').sort()).toEqual(
      names('apps/server/test/host/', '.host.test.ts').sort(),
    )
    expect(nightly).toContain("-tags pglab -count=1 -timeout 20m -run '^TestDrill'")
    expect(nightly).toContain(
      'go test -count=1 ./internal/agent ./internal/journal ./cmd/exponetdb-node',
    )
    expect(nightly).toContain("-run '^TestAFullDiskHealsTheLedger$' ./internal/helper")
    expect(nightly).toContain(
      "EXDB_AGENT_LOAD_JOBS=10000 go test -count=1 -timeout 20m -run '^TestManyJobsUnderFaults$'",
    )
    // No job or step is switched off.
    expect(nightly.match(/^ +if: .*$/gm)?.map((l) => l.trim())).toEqual([
      'if: always()',
      'if: always()',
    ])
    // §5 of the list: old and new versions together, and servers that start late.
    expect(matrix('mix')).toEqual(['old-agent 1', 'old-agent 2', 'old-server 1'])
    const mixed = nightly.slice(nightly.indexOf('\n  mixed-versions:'))
    for (const part of [
      'tooling/dev/mixed-versions.sh "$side" "$nth" "$RUNNER_TEMP/mixed"',
      'cd "$RUNNER_TEMP/mixed/apps/server"',
      'for scenario in test/host/*.host.test.ts; do',
      'bun run test:host "$scenario" || failed="$failed $scenario"',
      'if [ -n "$failed" ]; then echo "failed:$failed"; exit 1; fi',
    ]) {
      expect(mixed, part).toContain(part)
    }
    expect(nightly).toMatch(
      /slow-postgres\.sh 3 \\\n +go test -tags pglab .* -run TestPglab \.\/internal\/replica/,
    )
    expect([...listed.keys()].filter((f) => f.startsWith('agent/')).sort()).toEqual([
      'agent/node/cmd/exponetdb-node/main_test.go',
      'agent/node/internal/agent/agent_test.go',
      'agent/node/internal/agent/clock_test.go',
      'agent/node/internal/agent/diskfull_test.go',
      'agent/node/internal/agent/load_test.go',
      'agent/node/internal/helper/ledger_test.go',
      STORAGE,
      'agent/node/internal/journal/journal_test.go',
    ])
  })
})
