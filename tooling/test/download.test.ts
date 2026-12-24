import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/** tooling/ci/download.sh with commands that hang, fail or succeed in place of a download. */
const SCRIPT = fileURLToPath(new URL('../ci/download.sh', import.meta.url))

describe('download.sh', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'exdb-download-'))
    // Never the machine's own dpkg, also where the tests run as root.
    tool('dpkg', 'exit 0')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** A command of the machine, replaced for the script. */
  const tool = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }

  /** Runs `body` as the command; every try adds a line to `tries`. */
  const run = (limits: string, body: string) => {
    const command = join(dir, 'command.sh')
    writeFileSync(command, `echo try >> "${dir}/tries"\n${body}\n`)
    const result = spawnSync('bash', [SCRIPT, limits, 'bash', command, 'an argument'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env['PATH']}`,
        // Never the machine's own list.
        APT_MIRRORS: join(dir, 'mirrors.txt'),
      },
    })
    const tries = existsSync(`${dir}/tries`)
      ? readFileSync(`${dir}/tries`, 'utf8').trim().split('\n').length
      : 0
    return { status: result.status, output: result.stdout + result.stderr, tries }
  }

  it('runs a command once that is done in time, with its arguments', () => {
    const { status, output, tries } = run('30 30', 'echo "got: $1"')
    expect({ status, tries }).toEqual({ status: 0, tries: 1 })
    expect(output).toBe('got: an argument\n')
  })

  it('tries again after a hang and says so', () => {
    const { status, output, tries } = run(
      '3 30',
      `if [ "$(wc -l < "${dir}/tries")" = 1 ]; then sleep 60; fi`,
    )
    expect({ status, tries }).toEqual({ status: 0, tries: 2 })
    expect(output).toContain('::warning::try 1 of 2 was not done after 3 s')
  })

  it('fails when no try is done in time, and leaves nothing running', () => {
    // The child is what would hold the lock of a package manager.
    const { status, output, tries } = run('2 2', `sleep 60 & echo $! >> "${dir}/children"; wait`)
    expect({ status, tries }).toEqual({ status: 1, tries: 2 })
    expect(output).toContain('::error::the download was not done in 2 tries')
    for (const pid of readFileSync(`${dir}/children`, 'utf8').trim().split('\n')) {
      // Gone, or ended and not yet collected by its new parent.
      const state = spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).stdout
      expect(state.trim()).toMatch(/^(Z.*)?$/)
    }
  })

  it('never repeats a command that fails: its error is the result', () => {
    expect(run('30 30', 'exit 7')).toMatchObject({ status: 7, tries: 1 })
  })

  it('takes a command that was killed before its limit for failed, not for slow', () => {
    // For example out of memory.
    expect(run('30 30', 'exit 137')).toMatchObject({ status: 137, tries: 1 })
  })

  it('lets apt ask its first mirror last after a try that ran out of time, and only then', () => {
    const others =
      'https://archive.example/ubuntu/\tpriority:2\nhttps://security.example/ubuntu/\tpriority:3\n'
    const first = `http://near.example/ubuntu/\tpriority:1\n${others}`
    const list = join(dir, 'mirrors.txt')
    writeFileSync(list, first)
    expect(run('30 30', 'exit 7').status).toBe(7)
    expect(readFileSync(list, 'utf8')).toBe(first)
    rmSync(join(dir, 'tries'))
    const { status, output } = run(
      '3 30',
      `if [ "$(wc -l < "${dir}/tries")" = 1 ]; then sleep 60; fi`,
    )
    expect(status).toBe(0)
    expect(output).toContain('apt now asks this mirror last: http://near.example/ubuntu/')
    expect(readFileSync(list, 'utf8')).toBe(`http://near.example/ubuntu/\tpriority:9\n${others}`)
  })

  it('as root, waits for the dpkg that outlived the first try before the second', () => {
    tool('id', 'echo 0')
    // Refuses twice, as while another dpkg holds the lock.
    tool('dpkg', `echo "$*" >> "${dir}/dpkg.log"; [ "$(wc -l < "${dir}/dpkg.log")" -ge 3 ]`)
    const { status, tries } = run(
      '3 30',
      `if [ "$(wc -l < "${dir}/tries")" = 1 ]; then sleep 60; fi; wc -l < "${dir}/dpkg.log"`,
    )
    expect({ status, tries }).toEqual({ status: 0, tries: 2 })
    expect(readFileSync(`${dir}/dpkg.log`, 'utf8')).toBe('--configure -a\n'.repeat(3))
  })
})
