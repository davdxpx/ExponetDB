import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type AgentRelease, agentSetup, setupCommand } from '../src/index.ts'

/** The line for a new server (node-runbook.md §2.1), run by a real shell with a stand-in for the download. */

const VERSION = '1.3.0'
const NAME = `exponetdb-node-${VERSION}`
const hex = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

let dir = ''
let release: AgentRelease

const program = (path: string, script: string) => {
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'exdb-agent-setup-'))
  for (const d of ['bin', 'files', 'root', 'pack']) mkdirSync(join(dir, d))
  for (const arch of ['amd64', 'arm64']) {
    const unpacked = `${NAME}-linux-${arch}`
    mkdirSync(join(dir, 'pack', unpacked))
    program(
      join(dir, 'pack', unpacked, `exponetdb-node-helper-${VERSION}-linux-${arch}`),
      `echo "${arch}: $*"; ls .; read -r typed; echo "typed $typed"; exit 7`,
    )
    execFileSync('tar', [
      '-czf',
      join(dir, 'files', `${unpacked}.tar.gz`),
      '-C',
      join(dir, 'pack'),
      unpacked,
    ])
  }
  writeFileSync(join(dir, 'files', `${NAME}.manifest.json`), '{}')
  writeFileSync(join(dir, 'files', `${NAME}.manifest.json.sig`), 'signature')
  const file = (name: string) => hex(join(dir, 'files', `${NAME}${name}`))
  release = {
    version: VERSION,
    commit: 'c'.repeat(40),
    protocolMajors: [1],
    manifestDigest: `sha256:${file('.manifest.json')}`,
    download: {
      amd64: file('-linux-amd64.tar.gz'),
      arm64: file('-linux-arm64.tar.gz'),
      manifest: file('.manifest.json'),
      signature: file('.manifest.json.sig'),
    },
  }
  // sudo needs a password somewhere, curl would need the network.
  program(join(dir, 'bin', 'sudo'), 'exec "$@"')
  program(
    join(dir, 'bin', 'curl'),
    `while [ $# -gt 1 ]; do [ "$1" = -o ] && file=$2; shift; done
echo "$1" >> ${dir}/asked; cp "${dir}/files/$(basename "$1")" "$file"`,
  )
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Runs the line as it is, but for root's directory, which a test has not. */
function paste(arch: string, more = '') {
  program(join(dir, 'bin', 'uname'), `echo ${arch}`)
  const line = setupCommand(release).replace('/root/', `${dir}/root/`)
  return spawnSync('bash', ['-c', `${line} ${more}`], {
    encoding: 'utf8',
    input: 'token\n',
    env: { ...process.env, PATH: `${dir}/bin:${process.env['PATH']}` },
  })
}
const left = () => readdirSync(join(dir, 'root'))

describe('the line that sets a server up', () => {
  it('is one line for any shell and names only its own release', () => {
    const line = setupCommand(release)
    expect(line).not.toMatch(/[\n!]|\s\s/)
    expect(line.split("'")).toHaveLength(3)
    expect(line).toContain('/releases/download/node-agent%401.3.0/')
    // A terminal takes at most 4096 bytes of one line.
    expect(line.length).toBeLessThan(2000)
    for (const version of ["1.3.0'; id; '", '1.3', '']) {
      expect(() => setupCommand({ ...release, version })).toThrow('cannot be named')
    }
  })

  it('is the line the setup lab pastes on a server (agent/node/packaging/setup-lab)', () => {
    const line = setupCommand({
      ...release,
      version: '0.0.0',
      download: {
        amd64: 'a1'.repeat(32),
        arm64: 'a2'.repeat(32),
        manifest: 'a3'.repeat(32),
        signature: 'a4'.repeat(32),
      },
    })
    const lab = new URL('../../../agent/node/packaging/setup-lab/one-line.txt', import.meta.url)
    expect(`${line}\n`).toBe(readFileSync(lab, 'utf8'))
  })

  it.each([
    ['x86_64', 'amd64'],
    ['aarch64', 'arm64'],
  ])(
    'on %s it starts the setup of that package, passes options and the keyboard on, and tidies up',
    (machine, arch) => {
      const r = paste(machine, '--cluster 17/main')
      expect(r.stdout, r.stderr).toContain(`${arch}: setup --cluster 17/main`)
      expect(r.stdout).toContain(`${NAME}.manifest.json.sig`)
      expect(r.stdout).toContain('typed token')
      expect(r.status).toBe(7)
      expect(left()).toEqual([])
      expect(readFileSync(join(dir, 'asked'), 'utf8')).toMatch(
        /^https:\/\/github\.com\/davdxpx\/ExponetDB\/releases\/download\/node-agent%401\.3\.0\//,
      )
    },
  )

  it.each(['-linux-amd64.tar.gz', '.manifest.json', '.manifest.json.sig'])(
    'runs nothing when %s is not the file of the release',
    (name) => {
      writeFileSync(join(dir, 'files', `${NAME}${name}`), 'something else')
      const r = paste('x86_64')
      expect(r.status).not.toBe(0)
      expect(r.stdout).not.toContain('amd64: setup')
      expect(r.stderr).toContain('Not installed: this download is not the release')
      expect(left()).toEqual([])
    },
  )

  it('runs nothing when a download fails or the machine has no package', () => {
    rmSync(join(dir, 'files', `${NAME}.manifest.json.sig`))
    const missing = paste('x86_64')
    expect([missing.status, missing.stdout]).toEqual([1, ''])
    expect(missing.stderr).toMatch(/Not installed: https:.*\.manifest\.json\.sig could not be/)
    const r = paste('riscv64')
    expect([r.status, r.stdout]).toEqual([1, ''])
    expect(r.stderr).toContain('Not installed: there is no node agent for riscv64')
    expect(left()).toEqual([])
  })
})

describe('what a person is told', () => {
  it('is the line, or why there is none', async () => {
    expect(await agentSetup(async () => release)).toEqual({
      state: 'available',
      version: VERSION,
      command: setupCommand(release),
    })
    expect(await agentSetup(async () => ({ ...release, version: '0.9.0' }))).toEqual({
      state: 'too_old',
      version: '0.9.0',
      command: null,
    })
    for (const missing of ['amd64', 'arm64']) {
      const download = { ...release.download, [missing]: null }
      const incomplete = async (version = VERSION) => ({ ...release, version, download })
      expect(await agentSetup(() => incomplete())).toEqual({
        state: 'incomplete',
        version: VERSION,
        command: null,
      })
      expect((await agentSetup(() => incomplete('0.9.0'))).state).toBe('too_old')
    }
    for (const none of [undefined, async () => undefined]) {
      expect((await agentSetup(none)).state).toBe('no_release')
    }
    const strange = async () => ({ ...release, version: `1.3.0-${'x'.repeat(64)}` })
    expect(await agentSetup(strange)).toEqual({ state: 'unreadable', version: null, command: null })
    const damaged = () => Promise.reject(new Error('damaged'))
    expect(await agentSetup(damaged)).toEqual({ state: 'unreadable', version: null, command: null })
  })
})
