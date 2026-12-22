import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands/index.ts'

/**
 * The commands behind `deploy/check-control-store-dump.sh` without a server. What they find on
 * restored servers is rehearsed with the image (`tooling/smoke/restore-check.sh`).
 */
const DUMP = [
  String.raw`\connect exponetdb_control`,
  'COPY control.installation (installation_id) FROM stdin;',
  'ins_secret_row_text',
  String.raw`\.`,
  '-- PostgreSQL database cluster dump complete',
  '',
].join('\n')

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'exdb-dump-'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

async function run(argv: string[], env: Record<string, string> = {}) {
  let out = ''
  let err = ''
  const code = await runCommand(['control-store', ...argv], {
    env,
    stdout: (t) => {
      out += t
    },
    stderr: (t) => {
      err += t
    },
  })
  return { code, out, err }
}

async function inspect(name: string, content: string | Uint8Array) {
  const input = join(dir, name)
  const output = join(dir, `${name}.json`)
  await writeFile(input, content)
  const result = await run(['inspect-dump', '--input', input, '--output', output])
  return { ...result, output, report: await readFile(output, 'utf8') }
}

describe('control-store inspect-dump', () => {
  it('reads plain and compressed exports alike, by content and not by name', async () => {
    const plain = await inspect('plain.gz', DUMP)
    const packed = await inspect('packed.sql', gzipSync(DUMP))
    expect([plain.code, packed.code]).toEqual([0, 0])
    expect(packed.report).toBe(plain.report)
    expect(JSON.parse(plain.report).tables).toEqual([{ table: 'control.installation', rows: 1 }])
    expect(plain.report).not.toContain('ins_secret_row_text')
    expect((await stat(plain.output)).mode & 0o777).toBe(0o600)
  })

  it('refuses a cut-off, a damaged and an empty file with the reason', async () => {
    const packed = gzipSync(DUMP)
    const damaged = Buffer.from(packed)
    damaged.fill(0xff, 20, 40)
    for (const [name, content] of [
      ['cut.sql', DUMP.slice(0, -30)],
      ['cut.gz', packed.subarray(0, packed.length - 12)],
      ['damaged.gz', damaged],
      ['empty', ''],
    ] as const) {
      const r = await inspect(name, content)
      expect([r.code, r.err], name).toEqual([1, expect.stringContaining('dump_incomplete')])
    }
  })
})

describe('control-store check-restore', () => {
  const URLS = {
    EXPONETDB_RESTORED_STORE_URL: 'postgres://exdb_restore_check:x@127.0.0.1:1/postgres',
    EXPONETDB_REFERENCE_STORE_URL: 'postgres://exdb_restore_check:x@127.0.0.1:1/postgres',
  }

  it('never takes the address of a running Control Store', async () => {
    const r = await run(['check-restore', '--dump-report', 'x'], {
      ...URLS,
      EXPONETDB_CONTROL_STORE_URL: 'postgres://exdb_serve:x@127.0.0.1:1/exponetdb_control',
    })
    expect(r.code).toBe(2)
    expect(r.err).toContain('EXPONETDB_CONTROL_STORE_URL')
    expect(r.err).toContain('not_used_by_restore_check')
  })

  it('needs both servers, a dump report and a sensible age', async () => {
    const missing = await run(['check-restore', '--dump-report', 'x'])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('EXPONETDB_RESTORED_STORE_URL')
    const wrong = join(dir, 'wrong.json')
    await writeFile(wrong, '{"format":"another"}')
    expect((await run(['check-restore', '--dump-report', wrong], URLS)).code).toBe(2)
    const { output } = await inspect('age.sql', DUMP)
    const age = ['check-restore', '--dump-report', output, '--max-age-hours', '0']
    expect((await run(age, URLS)).code).toBe(2)
  })
})
