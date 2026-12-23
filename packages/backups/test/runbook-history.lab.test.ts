import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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
 * - `promoted`: two ordinary promotions with archiving on, both in one WAL segment. The archive holds
 *   the whole change.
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
  /** The label of the backup before the change. */
  before = ''
  /** What the script said about the last restore. */
  said = ''
  /** A point in the new history. */
  point = ''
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

  server(data: string, action: 'start' | 'stop', settings = '', mode = 'fast') {
    ok(`${PG}/pg_ctl`, [
      '-D',
      join(this.dir, data),
      '-l',
      join(this.dir, `${data}.log`),
      '-w',
      ...(action === 'stop' ? ['-m', mode] : []),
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
    const target = env['TARGET_DIR'] ?? join(this.dir, `restored${++this.#n}`)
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
    this.said = r.stdout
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

  byHand = new World('byhand', 55501)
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

  promoted = new World('promoted', 55503)
  promoted.source()
  promoted.engine('copy', '--type=default', 'restore')
  promoted.settings('copy')
  promoted.server('copy', 'start')
  promoted.recovered()
  promoted.row('between')
  // Again before the first segment is full: timeline 2 never archives it whole.
  promoted.server('copy', 'stop', '', 'immediate')
  writeFileSync(join(promoted.dir, 'copy', 'recovery.signal'), '')
  promoted.server('copy', 'start', '-c restore_command=false')
  promoted.recovered()
  promoted.row('new')
  execFileSync('sleep', ['0.2'])
  promoted.point = promoted.sql('SELECT clock_timestamp()')
  execFileSync('sleep', ['0.2'])
  promoted.row('after point')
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
      '-c port=55509 -c archive_mode=off',
      'start',
    ])
    byHand.recovered(55509)
    expect(
      byHand.sql(`SELECT string_agg(what, ', ' ORDER BY n, what) FROM history`, byHand.dir, 55509),
    ).toBe('in backup, before point, given up')
    ok(`${PG}/pg_ctl`, ['-D', target, '-m', 'immediate', '-w', 'stop'])
  }, 60_000)

  it('asks which history is meant, and takes the answer in the same directory', () => {
    const TARGET_DIR = join(byHand.dir, 'asked')
    const question = byHand.restore({ TARGET_DIR })
    expect(question).toContain(`${byHand.before} 00000001 1`)
    expect(question).toContain('of timeline 1, and the archive also holds timeline 2')
    expect(question).toContain('say which history you mean with TIMELINE or BACKUP_SET')
    expect(byHand.restore({ TARGET_DIR, TIMELINE: '7' })).toContain('TIMELINE must be from 1')
    expect(byHand.restore({ TARGET_DIR, TIMELINE: '01' })).toContain('TIMELINE must be a number')
    const huge = byHand.restore({ TARGET_DIR, TIMELINE: '99999999999999999999' })
    expect(huge).toContain('TIMELINE must be a number')
    expect(byHand.restore({ TARGET_DIR, BACKUP_SET: 'no' })).toContain('named by BACKUP_SET')
    expect(byHand.restore({ TARGET_DIR, TIMELINE: '2' })).toContain(
      'the archive has no history file of timeline 2',
    )
    expect(byHand.restore({ TARGET_DIR, TIMELINE: '1' })).toBe('in backup, before point, given up')
  }, 60_000)

  it('starts nothing when the archive lacks the WAL of the change', () => {
    byHand.engine('copy', 'archive-push', join(byHand.dir, 'copy', 'pg_wal', '00000002.history'))
    // An exported variable of the caller changes nothing.
    const refusal = byHand.restore({ TIMELINE: '2', STEPS: '9:0/100000' })
    expect(refusal).toMatch(/the archive lacks 00000002[0-9A-F]{16}, the WAL of the change/)
    expect(refusal).toContain('or TIMELINE=1 for the end of the history before the change')
  }, 60_000)

  it('reaches the new history from an old backup, also over two changes in one segment', () => {
    expect(promoted.restore()).toContain('the archive also holds timeline 3')
    expect(promoted.restore({ TIMELINE: '3' })).toBe(
      'in backup, before point, given up, between, new, after point',
    )
    expect(promoted.said).toContain('the replay ended on timeline 3')
    expect(promoted.restore({ TIMELINE: '1' })).toBe('in backup, before point, given up')
    expect(promoted.said).toContain('the replay ended on timeline 1')
    // Timeline 2 ended inside its first segment, which was never archived whole.
    expect(promoted.restore({ TIMELINE: '2' })).toContain('the archive lacks 00000002')
    // A point in time in the new history, from the old backup.
    const time = { RESTORE_TYPE: 'time', RESTORE_TARGET: promoted.point }
    expect(promoted.restore(time)).toContain('the archive also holds timeline 3')
    expect(promoted.restore({ ...time, TIMELINE: '3' })).toBe(
      'in backup, before point, given up, between, new',
    )
  }, 60_000)

  it('stops the cluster when a hole before the change kept it in the old history', () => {
    const archive = join(promoted.dir, 'repo/archive/main')
    const files = execFileSync('find', [archive, '-name', '00000001*-*'], { encoding: 'utf8' })
    const segments = files.trim().split('\n').sort()
    // The last segment of the old timeline: the change itself lies in a later one.
    const last = segments.at(-1) ?? ''
    renameSync(last, `${promoted.dir}/hidden`)
    try {
      const refusal = promoted.restore({ TIMELINE: '3' })
      expect(refusal).toContain('ended on timeline 1 and never reached timeline 3')
    } finally {
      renameSync(`${promoted.dir}/hidden`, last)
    }
  }, 60_000)

  it('never stops a correct restore because the timeline cannot be read any more', () => {
    // A checkpoint right after the recovery, as on a slow disk, before the script asks.
    const bin = join(promoted.dir, 'bin')
    mkdirSync(bin)
    for (const name of readdirSync(PG ?? '')) {
      if (name !== 'psql') symlinkSync(`${PG}/${name}`, join(bin, name))
    }
    writeFileSync(
      join(bin, 'psql'),
      `#!/bin/sh\ncase "$*" in *prev_timeline_id*) ${PG}/psql -h "$2" -p "$4" -d postgres -qc CHECKPOINT ;; esac\nexec ${PG}/psql "$@"\n`,
      { mode: 0o755 },
    )
    expect(promoted.restore({ TIMELINE: '3', PG_BIN: bin })).toContain('given up, between, new')
    expect(promoted.said).toContain('could not be read: compare the position above')
  }, 60_000)

  it('asks nothing for a backup taken after the change', () => {
    byHand.engine('copy', '--type=full', '--start-fast', 'backup')
    byHand.row('newest')
    byHand.archived()
    expect(byHand.restore({ BACKUP_SET: 'latest' })).toBe(
      'in backup, before point, new, newer, newest',
    )
    // With a time the engine would choose among backups of several timelines by itself.
    const time = { RESTORE_TYPE: 'time', RESTORE_TARGET: '2026-01-01 00:00:00+00' }
    expect(byHand.restore(time)).toContain('the backups are of several timelines')
    expect(byHand.restore({ BACKUP_SET: byHand.before, RESTORE_TYPE: 'immediate' })).toBe(
      'in backup',
    )
  }, 60_000)
})
