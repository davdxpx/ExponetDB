import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkSetup,
  createKeys,
  ENVIRONMENT,
  KeySetupError,
  keysMatch,
  offlineTarget,
  PUBLIC_KEYS_FILE,
  type RunGh,
  runGh,
  SECRET_NAME,
} from '../release/agent-release-keys.ts'

/** A stand-in for GitHub: these tests never reach the real one. */
class FakeGitHub {
  policies: { name: string; type?: string }[] | undefined
  custom = true
  secret: string | undefined
  setFails: 'before' | 'after' | 'unlisted' | undefined
  readonly calls: { args: readonly string[]; input: string | undefined }[] = []

  readonly run: RunGh = (args, input) => {
    this.calls.push({ args, input })
    const path = args.find((a) => a.startsWith('repos/')) ?? ''
    if (args[0] === 'secret') {
      if (this.setFails === 'before') throw new KeySetupError('set failed')
      this.secret = input
      if (this.setFails === 'after') throw new KeySetupError('connection lost')
      return ''
    }
    if (args.includes('PUT')) {
      this.policies = []
      return '{}'
    }
    if (args.includes('POST')) {
      this.policies?.push(JSON.parse(input ?? '{}'))
      return '{}'
    }
    if (path.includes('/environments?')) {
      const environments = this.policies === undefined ? [] : [{ name: ENVIRONMENT }]
      return JSON.stringify({ total_count: environments.length, environments })
    }
    if (path.includes('/secrets')) {
      const hidden = this.secret === undefined || this.setFails === 'unlisted'
      return JSON.stringify({ secrets: hidden ? [] : [{ name: SECRET_NAME }] })
    }
    if (path.endsWith('/deployment-branch-policies')) {
      return JSON.stringify({
        total_count: this.policies?.length,
        branch_policies: this.policies,
      })
    }
    return JSON.stringify({ deployment_branch_policy: { custom_branch_policies: this.custom } })
  }

  get writes(): number {
    return this.calls.filter(
      (c) => c.args[0] === 'secret' || c.args.includes('PUT') || c.args.includes('POST'),
    ).length
  }
}

let base: string
let root: string
let offlineKey: string
let github: FakeGitHub

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agent-keys-'))
  root = join(base, 'repo')
  mkdirSync(root)
  offlineKey = join(base, 'offline.json')
  github = new FakeGitHub()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true })
})

const publicFile = () => join(root, PUBLIC_KEYS_FILE)

describe('createKeys', () => {
  it('stores each private key in its one place and only public keys in the repository', () => {
    const keys = createKeys({ root, gh: github.run, offlineKey })
    const seed = github.secret ?? ''
    const offline = JSON.parse(readFileSync(offlineKey, 'utf8')) as Record<string, string>
    const text = readFileSync(publicFile(), 'utf8')
    const [release, second] = keys

    expect(keysMatch(seed, release?.publicKey ?? '')).toBe(true)
    expect(keysMatch(offline['privateKey'] ?? '', second?.publicKey ?? '')).toBe(true)
    expect(keysMatch(seed, second?.publicKey ?? '')).toBe(false)
    expect(JSON.parse(text)).toEqual({ schema: 'exponetdb.agent-release-keys/v1', keys })
    expect(text).not.toContain(seed)
    expect(text).not.toContain(offline['privateKey'])
    expect(readFileSync(offlineKey, 'utf8')).not.toContain(seed)
    expect(github.policies).toEqual([{ name: 'main', type: 'branch' }])
    if (process.platform !== 'win32') {
      expect(statSync(offlineKey).mode & 0o777).toBe(0o600)
    }
  })

  it('hands the private key to gh by standard input only', () => {
    createKeys({ root, gh: github.run, offlineKey })
    const seed = github.secret ?? ''
    expect(seed).toHaveLength(43)
    expect(github.calls.filter((c) => c.args.join(' ').includes(seed))).toEqual([])
    expect(github.calls.filter((c) => c.input === seed)).toHaveLength(1)
  })

  it.each([
    ['another branch', [{ name: 'main' }, { name: 'dev' }], true],
    ['a pattern', [{ name: '*' }], true],
    ['a tag named main', [{ name: 'main', type: 'tag' }], true],
    ['no policy', [], true],
    ['every branch', [{ name: 'main' }], false],
  ])('refuses an environment open to %s and changes nothing', (_, policies, custom) => {
    github.policies = policies
    github.custom = custom
    expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow(/not limited/)
    expect(github.writes).toBe(0)
    expect(existsSync(offlineKey)).toBe(false)
    expect(existsSync(publicFile())).toBe(false)
  })

  it('never replaces a key', () => {
    github.policies = [{ name: 'main' }]
    github.secret = 'old'
    expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow(/lists no key\. Update/)
    expect(github.secret).toBe('old')

    mkdirSync(join(publicFile(), '..'), { recursive: true })
    writeFileSync(publicFile(), 'old')
    expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow(/created before/)
    github.secret = undefined
    expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow(/did not finish/)
    expect(readFileSync(publicFile(), 'utf8')).toBe('old')
    expect(github.writes).toBe(0)
  })

  it('removes its files when GitHub refused the key, so it can run again', () => {
    github.setFails = 'before'
    expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow('set failed')
    expect(existsSync(offlineKey)).toBe(false)
    expect(existsSync(publicFile())).toBe(false)
    github.setFails = undefined
    expect(createKeys({ root, gh: github.run, offlineKey })).toHaveLength(2)
  })

  it('replaces the empty list of keys and puts it back when it fails', () => {
    const empty = '{"schema":"exponetdb.agent-release-keys/v1","keys":[]}\r\n'
    mkdirSync(join(publicFile(), '..'), { recursive: true })
    writeFileSync(publicFile(), empty)
    checkSetup({ root, gh: github.run })
    github.setFails = 'before'
    expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow('set failed')
    expect(readFileSync(publicFile(), 'utf8')).toBe(empty)
    github.setFails = undefined
    const keys = createKeys({ root, gh: github.run, offlineKey })
    expect(JSON.parse(readFileSync(publicFile(), 'utf8')).keys).toEqual(keys)
  })

  it('never deletes a file another run created meanwhile', () => {
    const gh: RunGh = (args, input) => {
      if (args.includes('POST')) writeFileSync(offlineKey, 'other run')
      return github.run(args, input)
    }
    expect(() => createKeys({ root, gh, offlineKey })).toThrow(/EEXIST/)
    expect(readFileSync(offlineKey, 'utf8')).toBe('other run')
    expect(github.secret).toBeUndefined()
  })

  it('reports no success when a key file vanished before the end', () => {
    const gh: RunGh = (args, input) => {
      if (args[0] === 'secret') rmSync(offlineKey)
      return github.run(args, input)
    }
    expect(() => createKeys({ root, gh, offlineKey })).toThrow(/Do not use these keys/)
  })

  it.each(['after', 'unlisted'] as const)(
    'keeps its files when GitHub may hold the key (%s)',
    (how) => {
      github.setFails = how
      expect(() => createKeys({ root, gh: github.run, offlineKey })).toThrow(/not certain/)
      expect(existsSync(offlineKey)).toBe(true)
      expect(existsSync(publicFile())).toBe(true)
    },
  )
})

describe('checkSetup', () => {
  it('changes nothing', () => {
    checkSetup({ root, gh: github.run })
    expect(github.writes).toBe(0)
  })
})

describe('offlineTarget', () => {
  it('refuses a relative path, a missing folder, an existing file and the repository', () => {
    expect(() => offlineTarget('key.json', root)).toThrow(/absolute/)
    expect(() => offlineTarget(join(base, 'none', 'key.json'), root)).toThrow(/does not exist/)
    writeFileSync(offlineKey, '')
    expect(() => offlineTarget(offlineKey, root)).toThrow(/exists already/)
    expect(() => offlineTarget(join(root, 'key.json'), root)).toThrow(/inside the repository/)
    expect(() => offlineTarget(join(root, '..key.json'), root)).toThrow(/inside the repository/)
  })

  it('refuses another git repository and a folder OneDrive uploads', () => {
    const other = join(base, 'other', 'sub')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(base, 'other', '.git'), 'gitdir: elsewhere')
    expect(() => offlineTarget(join(other, 'key.json'), root)).toThrow(/git repository/)
    const synced = join(base, 'synced')
    mkdirSync(synced)
    vi.stubEnv('OneDrive', synced)
    expect(() => offlineTarget(join(synced, 'key.json'), root)).toThrow(/OneDrive/)
    expect(offlineTarget(offlineKey, root)).toContain('offline.json')
  })

  it.skipIf(process.platform === 'win32')('sees through a link into the repository', () => {
    symlinkSync(root, join(base, 'link'))
    expect(() => offlineTarget(join(base, 'link', 'key.json'), root)).toThrow(/inside/)
  })
})

describe.skipIf(process.platform === 'win32')('runGh with a stand-in program', () => {
  const install = (script: string) => {
    const bin = join(base, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${script}\n`)
    chmodSync(join(bin, 'gh'), 0o755)
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH']}`)
  }

  it('passes the input and returns the output', () => {
    install('printf "%s|" "$@"; cat')
    expect(runGh(['secret', 'set'], 'value')).toBe('secret|set|value')
  })

  it('says so when gh is not installed', () => {
    vi.stubEnv('PATH', join(base, 'nowhere'))
    expect(() => runGh(['api'])).toThrow(/not found/)
  })

  it('reports a failure without the input or the output of the call', () => {
    install('cat; exit 1')
    let caught: unknown
    try {
      runGh(['secret', 'set'], 'private-value')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(KeySetupError)
    expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught))).not.toContain('private')
    expect((caught as Error).cause).toBeUndefined()
  })
})
