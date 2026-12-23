import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generateRunbook } from '../src/runbook.ts'

/**
 * Which history the offline script restores (ADR-0047 §6), against real engines: a promotion starts
 * a new timeline, and a restore from a backup before it can end in the old history without an error.
 * Two worlds, each with its own encrypted repository:
 *
 * - `byHand`: somebody recovered a copy to a point without archiving, as a restore of ExponetDB
 *   does, and opened it. The archive has no history file and lacks the first WAL of the change.
 * - `promoted`: an ordinary promotion with archiving on. The archive holds the whole change.
 *
 * Needs root, pgBackRest and PostgreSQL 17 or 16 (`vitest.lab.config.ts`).
 */
const PG = ['17', '16']
  .map((major) => `/usr/lib/postgresql/${major}/bin`)
  .find((dir) => existsSync(`${dir}/initdb`))
const available = process.getuid?.() === 0 && PG !== undefined && existsSync('/usr/bin/pgbackrest')

const lab = mkdtempSync('/var/tmp/exdb-history-lab-')
const PASS = 'lab-only-passphrase'

const run = (cmd: string, args: readonly string[], env: Record<string, string> = {}) =>
  spawnSync(
    'runuser',
    [
      '-u',
      'postgres',
      '--',
      'env',
      ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
      cmd,
      ...args,
    ],
    { encoding: 'utf8', cwd: lab },
  )
const ok = (cmd: string, args: readonly string[]) => {
  const r = run(cmd, args)
  expect(r.status, `${cmd} ${args.join(' ')}\n${r.stdout}\n${r.stderr}`).toBe(0)
  return r.stdout.trim()
}

class World {
  readonly dir: string
  readonly port: number
  readonly script: string
  /** The label of the backup before the change, and of the one after it. */
  before = ''
  after = ''
  #n = 0

  constructor(name: string, port: number) {
    this.dir = join(lab, name)
    this.port = port
    this.script = join(this.dir, 'runbook.sh')
    mkdirSync(join(this.dir, 'repo'), { recursive: true })
    for (const data of ['source', 'copy']) {
      writeFileSync(
        join(this.dir, `${data}.conf`),
        `[global]\nrepo1-path=${this.dir}/repo\nrepo1-cipher-type=aes-256-cbc\nrepo1-cipher-pass=${PASS}\nrepo1-retention-full=9\nlog-path=${this.dir}\nlock-path=${this.dir}\n[main]\npg1-path=${this.dir}/${data}\npg1-port=${port}\npg1-socket-path=${this.dir}\n`,
      )
    }
    writeFileSync(join(this.dir, 'pass'), PASS)
    writeFileSync(
      this.script,
      generateRunbook({
        repositoryId: 'bkr_01M60000000000000000000001',
        revision: 1,
        clusterId: 'cls_01M60000000000000000000002',
        engine: 'pgbackrest',
        provider: 'posix',
        endpointHost: null,
        region: null,
        bucket: null,
        prefix: `${this.dir}/repo`.slice(1),
        stanza: 'main',
        repoIndex: 1,
        cipher: 'aes-256-cbc',
        pinnedEngineVersion: null,
        postgresMajor: null,
      }).script,
    )
    execFileSync('chown', ['-R', 'postgres', this.dir])
  }

  engine(data: string, ...args: string[]) {
    return ok('pgbackrest', [`--config=${this.dir}/${data}.conf`, '--stanza=main', ...args])
  }

  sql(text: string, socket = this.dir, port = this.port) {
    return ok(`${PG}/psql`, ['-h', socket, '-p', String(port), '-d', 'postgres', '-Atc', text])
  }

  server(data: string, action: 'start' | 'stop', settings = '') {
    ok(`${PG}/pg_ctl`, [
      '-D',
      join(this.dir, data),
      '-l',
      join(this.dir, `${data}.log`),
      '-w',
      ...(settings === '' ? [] : ['-o', settings]),
      action,
    ])
  }

  row(text: string) {
    this.sql(`INSERT INTO history (what) VALUES ('${text}')`)
  }

  recovered(port = this.port) {
    for (let i = 0; i < 100; i++) {
      if (this.sql('SELECT pg_is_in_recovery()', this.dir, port) === 'f') return
      execFileSync('sleep', ['0.2'])
    }
    throw new Error('the recovery did not end')
  }

  /** Everything written so far is in the archive. */
  archived() {
    const segment = this.sql('SELECT pg_walfile_name(pg_switch_wal())')
    for (let i = 0; i < 100; i++) {
      const last = this.sql(`SELECT coalesce(max(last_archived_wal), '') FROM pg_stat_archiver`)
      if (last >= segment) return
      execFileSync('sleep', ['0.2'])
    }
    throw new Error(`${segment} was not archived`)
  }

  label() {
    const info = JSON.parse(this.engine('source', '--output=json', 'info')) as {
      backup: { label: string }[]
    }[]
    return info[0]?.backup.at(-1)?.label ?? ''
  }

  settings(data: string) {
    writeFileSync(
      join(this.dir, data, 'postgresql.auto.conf'),
      `port = ${this.port}\nlisten_addresses = ''\nunix_socket_directories = '${this.dir}'\narchive_mode = on\narchive_command = 'pgbackrest --config=${this.dir}/${data}.conf --stanza=main archive-push %p'\n`,
      { flag: 'a' },
    )
  }

  /** A server with a backup, one row in it, one after it, and one that a copy leaves out. */
  source(): string {
    ok(`${PG}/initdb`, ['-D', join(this.dir, 'source'), '--auth=peer', '--no-sync'])
    this.settings('source')
    this.server('source', 'start')
    this.engine('source', 'stanza-create')
    this.sql('CREATE TABLE history (n serial, what text)')
    this.row('in backup')
    this.engine('source', '--type=full', '--start-fast', 'backup')
    this.before = this.label()
    this.row('before point')
    // The engine knows when a backup ended in whole seconds, and wants the point after it.
    execFileSync('sleep', ['1.2'])
    const point = this.sql('SELECT clock_timestamp()')
    execFileSync('sleep', ['0.2'])
    this.row('given up')
    this.archived()
    this.server('source', 'stop')
    return point
  }

  /** Runs the offline script; the rows it brought back, or its refusal. */
  restore(env: Record<string, string> = {}): string {
    const target = join(this.dir, `restored${++this.#n}`)
    const port = this.port + 1
    const r = run('sh', [this.script], {
      TARGET_DIR: target,
      PG_BIN: PG ?? '',
      PORT: String(port),
      CIPHER_PASS_FILE: join(this.dir, 'pass'),
      ...env,
    })
    if (r.status !== 0) {
      // A refusal never leaves a server behind.
      expect(existsSync(join(target, 'postmaster.pid'))).toBe(false)
      return r.stderr
    }
    const rows = this.sql(
      `SELECT string_agg(what, ', ' ORDER BY n, what) FROM history`,
      `${target}.exponetdb/socket`,
      port,
    )
    ok(`${PG}/pg_ctl`, ['-D', target, '-m', 'immediate', '-w', 'stop'])
    return rows
  }

  stop() {
    for (const data of ['source', 'copy']) {
      if (existsSync(join(this.dir, data, 'postmaster.pid')))
        run(`${PG}/pg_ctl`, ['-D', join(this.dir, data), '-m', 'immediate', 'stop'])
    }
  }
}

let byHand: World
let promoted: World

beforeAll(() => {
  if (!available) {
    throw new Error(
      'the history lab test needs root, /usr/bin/pgbackrest and PostgreSQL 17 or 16 (it is never skipped)',
    )
  }
  execFileSync('chown', ['postgres', lab])
  chmodSync(lab, 0o755)

  byHand = new World('byhand', 55481)
  const point = byHand.source()
  byHand.engine('copy', '--type=time', `--target=${point}`, '--target-action=promote', 'restore')
  byHand.settings('copy')
  byHand.server('copy', 'start', '-c archive_mode=off')
  byHand.recovered()
  // Looked at for a while before anybody lets it archive: its first WAL never reaches the archive.
  byHand.row('new')
  byHand.sql('SELECT pg_switch_wal()')
  byHand.server('copy', 'stop')
  byHand.server('copy', 'start')
  byHand.row('newer')
  byHand.archived()

  promoted = new World('promoted', 55483)
  promoted.source()
  promoted.engine('copy', '--type=default', 'restore')
  promoted.settings('copy')
  promoted.server('copy', 'start')
  promoted.recovered()
  promoted.row('new')
  promoted.archived()
}, 120_000)

afterAll(() => {
  byHand?.stop()
  promoted?.stop()
  rmSync(lab, { recursive: true, force: true })
})

describe('the offline script and a change of timeline (lab)', () => {
  it('the engine alone brings the given up rows back and says nothing', () => {
    const target = join(byHand.dir, 'engine')
    byHand.engine('copy', `--pg1-path=${target}`, 'restore')
    ok(`${PG}/pg_ctl`, [
      '-D',
      target,
      '-l',
      join(byHand.dir, 'engine.log'),
      '-w',
      '-o',
      '-c port=55489 -c archive_mode=off',
      'start',
    ])
    byHand.recovered(55489)
    expect(
      byHand.sql(`SELECT string_agg(what, ', ' ORDER BY n, what) FROM history`, byHand.dir, 55489),
    ).toBe('in backup, before point, given up')
    ok(`${PG}/pg_ctl`, ['-D', target, '-m', 'immediate', '-w', 'stop'])
  }, 60_000)

  it('refuses a backup older than the change and says what to do', () => {
    const refusal = byHand.restore()
    expect(refusal).toContain(`${byHand.before} 00000001`)
    expect(refusal).toContain('the backup is of timeline 1, and the archive went on to timeline 2')
    expect(refusal).toContain('Prefer a backup of timeline 2 (BACKUP_SET)')
    expect(byHand.restore({ TIMELINE: '7' })).toContain('TIMELINE must be 1 or 2 for this backup')
    expect(byHand.restore({ TIMELINE: '01' })).toContain('TIMELINE must be a number')
    expect(byHand.restore({ BACKUP_SET: 'nothing' })).toContain('no backup named by BACKUP_SET')
  }, 60_000)

  it('gives the old history when a person names it, and never a mixture for the new one', () => {
    expect(byHand.restore({ TIMELINE: '1' })).toBe('in backup, before point, given up')
    expect(byHand.restore({ TIMELINE: '2' })).toContain(
      'the archive has no history file of timeline 2',
    )
    // The history file alone is not enough: the first WAL of the new timeline is missing.
    const wal = join(byHand.dir, 'copy', 'pg_wal', '00000002.history')
    byHand.engine('copy', 'archive-push', wal)
    expect(byHand.restore({ TIMELINE: '2' })).toMatch(
      /the archive lacks 00000002[0-9A-F]{16}, the first WAL of timeline 2/,
    )
  }, 60_000)

  it('reaches the new history from an old backup when the archive holds the whole change', () => {
    expect(promoted.restore()).toContain('the archive went on to timeline 2')
    expect(promoted.restore({ TIMELINE: '2' })).toBe('in backup, before point, given up, new')
    expect(promoted.restore({ TIMELINE: '1' })).toBe('in backup, before point, given up')
  }, 60_000)

  it('asks nothing for a backup taken after the change', () => {
    byHand.engine('copy', '--type=full', '--start-fast', 'backup')
    byHand.after = byHand.label()
    byHand.row('newest')
    byHand.archived()
    expect(byHand.restore()).toBe('in backup, before point, new, newer, newest')
    expect(byHand.restore({ BACKUP_SET: byHand.before })).toContain('Prefer a backup of timeline 2')
    // A time with backups of several timelines: the engine would choose one by itself.
    const time = { RESTORE_TYPE: 'time', RESTORE_TARGET: '2026-01-01 00:00:00+00' }
    expect(byHand.restore(time)).toContain('the backups are of several timelines')
  }, 60_000)
})
