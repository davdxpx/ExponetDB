import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codeLines } from '../checks/supply-chain.ts'

/** tooling/ci/pull-images.sh with a stand-in for Docker, and that everything in CI goes through it. */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SCRIPT = `${ROOT}tooling/ci/pull-images.sh`
const image = (name: string, digit = 'a') => `${name}@sha256:${digit.repeat(64)}`

describe('pull-images.sh', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'exdb-pull-'))
    tool('sleep', `echo "sleep $1" >> "${dir}/calls"`)
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const tool = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }

  /** `pull` is what `docker pull` does; `n` in it is the number of the try. Nothing is here yet. */
  const run = (pull: string, args: string[], script = SCRIPT) => {
    tool(
      'docker',
      `if [ "$1 $2" = "image inspect" ]; then grep -qxF "$3" "${dir}/here" 2>/dev/null; exit; fi
echo "$*" >> "${dir}/calls"
n=$(grep -c "^pull" "${dir}/calls")
${pull}`,
    )
    const result = spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` },
    })
    const calls = existsSync(`${dir}/calls`)
      ? readFileSync(`${dir}/calls`, 'utf8').trim().split('\n')
      : []
    return { status: result.status, output: result.stdout + result.stderr, calls }
  }

  it('fetches an image once, by its digest', () => {
    const pg = image('example/db:1.0')
    const { status, calls } = run('exit 0', [pg])
    expect({ status, calls }).toEqual({ status: 0, calls: [`pull --quiet ${pg}`] })
  })

  it('asks for nothing that is here already', () => {
    const pg = image('example/db:1.0')
    writeFileSync(join(dir, 'here'), `${pg}\n`)
    expect(run('exit 1', [pg])).toMatchObject({ status: 0, calls: [] })
  })

  it('tries again after a pause when the registry answers with something else', () => {
    const pg = image('example/db:1.0')
    const page = `denied: <!DOCTYPE html>\n<title>Just a moment...</title>${'x'.repeat(5000)}`
    const { status, output, calls } = run(
      `if [ "$n" -lt 3 ]; then echo '${page}' >&2; exit 1; fi`,
      [pg],
    )
    const pull = `pull --quiet ${pg}`
    expect({ status, calls }).toEqual({
      status: 0,
      calls: [pull, 'sleep 10', pull, 'sleep 20', pull],
    })
    expect(output).toContain(`::warning::try 1 to fetch ${pg} failed, again in 10 s: denied:`)
    expect(output.length).toBeLessThan(1500)
  })

  it('fails after the fourth try with the reason, and goes no further', () => {
    const [first, second] = [image('a:1'), image('b:1')]
    const { status, output, calls } = run('echo no route >&2; exit 1', [first, second])
    expect(status).toBe(1)
    expect(calls.filter((c) => c.startsWith('pull'))).toEqual(
      Array(4).fill(`pull --quiet ${first}`),
    )
    expect(output).toContain(
      `::error::${first} could not be fetched in 4 tries, no test has run: no route`,
    )
  })

  it('ends a try that hangs, and all tries before the limit of the step', () => {
    // The same script with seconds in place of minutes.
    const text = readFileSync(SCRIPT, 'utf8')
    const [total, perTry] = ['total', 'per_try'].map((n) =>
      Number(new RegExp(`^${n}=(\\d+)$`, 'm').exec(text)?.[1]),
    )
    expect(total).toBeLessThanOrEqual(200)
    expect(perTry).toBeLessThan(total ?? 0)
    const fast = join(dir, 'fast.sh')
    writeFileSync(
      fast,
      text
        .replace(/^pauses=.*$/m, 'pauses=(1 1 1)')
        .replace(/^total=.*$/m, 'total=4')
        .replace(/^per_try=.*$/m, 'per_try=1'),
    )
    tool('sleep', 'exec /bin/sleep "$1"')
    const started = Date.now()
    const { status, output, calls } = run('exec /bin/sleep 60', [image('a:1')], fast)
    expect(status).toBe(1)
    expect(output).toContain('not done in time')
    // Two as a rule; one where the machine is slow.
    expect(calls.length).toBeLessThanOrEqual(3)
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it('starts no try when the time is over, because `timeout 0` has no end', () => {
    const late = join(dir, 'late.sh')
    writeFileSync(late, readFileSync(SCRIPT, 'utf8').replace(/^total=.*$/m, 'total=0'))
    const { status, output, calls } = run('exit 0', [image('a:1')], late)
    expect({ status, calls }).toEqual({ status: 1, calls: [] })
    expect(output).toContain('::error::no time was left to fetch')
  })

  it('takes the images a file names, each once', () => {
    const file = join(dir, 'Dockerfile')
    const [bun, node] = [image('example/build:1.0'), image('reg.example:5000/library/node', 'b')]
    writeFileSync(file, `FROM ${bun} AS build\nFROM build\nFROM ${node}\nFROM ${bun}\n`)
    const { status, calls } = run('exit 0', [file])
    expect({ status, calls }).toEqual({
      status: 0,
      calls: [`pull --quiet ${bun}`, `pull --quiet ${node}`],
    })
  })

  it('refuses an image without a digest, a file that names none, and nothing at all', () => {
    const empty = join(dir, 'empty')
    writeFileSync(empty, 'FROM example/run:1.0\n')
    for (const args of [['example/db:1.0'], [`${image('a:1')}0`], [empty], []]) {
      expect(run('exit 0', args), args.join()).toMatchObject({ status: 2, calls: [] })
    }
  })
})

describe('container images in the workflows', () => {
  const read = (path: string) => ({ path, text: readFileSync(`${ROOT}${path}`, 'utf8') })
  const workflows = readdirSync(`${ROOT}.github/workflows`).map((f) => `.github/workflows/${f}`)
  /** What the workflows start that needs a foreign image itself. */
  const scripts = [
    'tooling/dev/targets.sh',
    'tooling/smoke/roles.sh',
    'tooling/smoke/restore-check.sh',
    'agent/node/packaging/setup-lab/run.sh',
    'agent/node/packaging/update-lab/run.sh',
  ]

  it('no container start fetches one, and the fetching comes first', () => {
    // Each job of a workflow is a machine of its own, and so is each script.
    const machines = [...workflows, ...scripts].flatMap((path) =>
      path.endsWith('.yml')
        ? read(path)
            .text.split(/^(?= {2}[\w-]+:$)/m)
            .map((text) => codeLines({ path, text }))
        : [codeLines(read(path))],
    )
    const starts = machines.flatMap((lines) =>
      lines.flatMap(({ at, text }, i) => {
        if (!/\bdocker (?:run|build)\s/.test(text)) return []
        // An image made or given in this run: the one under test, or the lab's own.
        if (/docker run/.test(text) && /"\$image"/.test(text) && !/--pull=never/.test(text))
          return []
        const before = lines.slice(0, i).some((line) => /ci\/pull-images\.sh/.test(line.text))
        const never = /docker build/.test(text) || /docker run -d --pull=never /.test(text)
        return [{ at, before, never }]
      }),
    )
    // Seven in the workflows, two builds, two servers of targets.sh, two of the smokes, two labs.
    expect(starts).toHaveLength(15)
    expect(starts.filter((s) => !s.before || !s.never)).toEqual([])
  })

  it('the images that a lab test starts by itself are fetched before it', () => {
    const ci = readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8')
    for (const [images, test] of [
      ['apps/cli/src/lab/state.ts', 'apps/cli test:lab'],
      ['apps/server/test/traefik.lab.test.ts', 'test:lab test/traefik.lab.test.ts'],
    ] as const) {
      const fetched = ci.search(new RegExp(`ci/pull-images\\.sh .*${images}$`, 'm'))
      expect(fetched, images).toBeGreaterThan(0)
      const between = ci.slice(fetched, ci.indexOf(test))
      expect(ci.indexOf(test), test).toBeGreaterThan(fetched)
      expect(between, `${test} is in another job`).not.toMatch(/^ {2}[\w-]+:$/m)
    }
  })

  it('no workflow names one that the start of a container would fetch', () => {
    const runs = workflows
      .flatMap((path) => codeLines(read(path)))
      .filter(({ text }) => /\bdocker (?:run|pull|create)\s/.test(text))
    expect(runs.length).toBeGreaterThan(0)
    for (const { at, text } of runs) expect(text, at).toContain('docker run -d --pull=never ')
  })
})
