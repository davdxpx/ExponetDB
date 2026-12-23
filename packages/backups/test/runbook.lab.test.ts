import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generateRunbook } from '../src/runbook.ts'

/**
 * A local rehearsal of the C-35 drill on a disposable lab: a PostgreSQL 17
 * cluster archives into an encrypted pgBackRest repository on a local
 * directory (posix), a full backup is taken, then the generated runbook,
 * with no ExponetDB process involved, restores it into a new directory and
 * starts it on a localhost port. The source keeps its configuration outside
 * the data directory (as Debian's /etc/postgresql does), and rows written
 * after the backup reach the restore only through the archived WAL: the
 * restore must replay all of it before the script ends (review findings
 * C-1/A-2, C-5). Needs root, pgBackRest and PostgreSQL 17
 * binaries on the machine (`vitest.lab.config.ts`). It proves the script
 * works against a real engine; it is not the owner's C-35 drill (offline
 * keys, real storage, Control Plane stopped on the installation).
 */
/** CI has 17; PostgreSQL 16 has no `event_triggers` setting and takes another way through the script. */
const PG =
  ['17', '16'].map((v) => `/usr/lib/postgresql/${v}/bin`).find((d) => existsSync(d)) ??
  '/usr/lib/postgresql/17/bin'
const MAJOR = Number(PG.split('/')[4])
const available =
  process.getuid?.() === 0 && existsSync(`${PG}/initdb`) && existsSync('/usr/bin/pgbackrest')

const lab = mkdtempSync('/var/tmp/exdb-runbook-lab-')
const asPostgres = (cmd: string, args: readonly string[], env: Record<string, string> = {}) =>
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
    {
      encoding: 'utf8',
      cwd: lab,
    },
  )

const data = join(lab, 'source')
const repo = join(lab, 'repo')
const conf = join(lab, 'pgbackrest.conf')
const passFile = join(lab, 'cipher-pass')
const restored = join(lab, 'restored')
const etc = join(lab, 'etc')
/** Rows in the full backup, and rows written afterwards (only in the archived WAL). */
const IN_BACKUP = 1234
const AFTER_BACKUP = 200_000
const port = 55471
const restoredPort = 55472

beforeAll(() => {
  if (!available) {
    throw new Error(
      'the runbook lab test needs root, /usr/bin/pgbackrest and PostgreSQL 17 under /usr/lib/postgresql/17 (it is never skipped)',
    )
  }
  execFileSync('chown', ['postgres', lab])
  chmodSync(lab, 0o755)
  const pass = randomBytes(24).toString('base64url')
  writeFileSync(passFile, pass)
  chownSync(passFile, Number(execFileSync('id', ['-u', 'postgres']).toString()), 0)
  chmodSync(passFile, 0o600)
  mkdirSync(repo)
  execFileSync('chown', ['postgres', repo])
  writeFileSync(
    conf,
    `[global]\nrepo1-path=${repo}\nrepo1-cipher-type=aes-256-cbc\nrepo1-cipher-pass=${pass}\nlog-path=${lab}\nlock-path=${lab}\n[main]\npg1-path=${data}\npg1-port=${port}\npg1-socket-path=${lab}\n`,
  )
  execFileSync('chown', ['postgres', conf])
  chmodSync(conf, 0o600)
  expect(asPostgres(`${PG}/initdb`, ['-D', data, '--auth=peer']).status).toBe(0)
  // Debian's layout: the configuration lives outside the data directory, so no backup holds it.
  mkdirSync(etc)
  for (const f of ['postgresql.conf', 'pg_hba.conf', 'pg_ident.conf']) {
    execFileSync('mv', [join(data, f), join(etc, f)])
  }
  writeFileSync(
    join(etc, 'postgresql.conf'),
    `hba_file = '${join(etc, 'pg_hba.conf')}'\nident_file = '${join(etc, 'pg_ident.conf')}'\n`,
  )
  execFileSync('chown', ['-R', 'postgres', etc])
  writeFileSync(
    join(data, 'postgresql.auto.conf'),
    `port = ${port}\nlisten_addresses = ''\nunix_socket_directories = '${lab}'\narchive_mode = on\narchive_command = 'pgbackrest --config=${conf} --stanza=main archive-push %p'\nwal_level = replica\n`,
  )
  expect(
    asPostgres(`${PG}/pg_ctl`, [
      '-D',
      data,
      '-l',
      join(lab, 'source.log'),
      '-o',
      `-c config_file=${join(etc, 'postgresql.conf')}`,
      '-w',
      'start',
    ]).status,
  ).toBe(0)
  const psql = (sql: string) =>
    asPostgres(`${PG}/psql`, ['-h', lab, '-p', String(port), '-d', 'postgres', '-Atc', sql])
  expect(
    psql(`CREATE TABLE drill_rows AS SELECT g AS id FROM generate_series(1, ${IN_BACKUP}) g`)
      .status,
  ).toBe(0)
  expect(
    asPostgres('pgbackrest', [`--config=${conf}`, '--stanza=main', 'stanza-create']).status,
  ).toBe(0)
  const backup = asPostgres('pgbackrest', [
    `--config=${conf}`,
    '--stanza=main',
    '--type=full',
    'backup',
  ])
  expect(backup.status, backup.stderr).toBe(0)
  // Written after the backup: only the archived WAL carries these rows to the restore.
  expect(
    psql(
      `INSERT INTO drill_rows SELECT g FROM generate_series(${IN_BACKUP + 1}, ${IN_BACKUP + AFTER_BACKUP}) g`,
    ).status,
  ).toBe(0)
  // Whoever owns a database can store code in it that a later session of a superuser would run: a
  // function behind an event trigger, and an operator that the settings of the database prefer.
  const planted = psql(`
    CREATE ROLE app; CREATE TABLE ran (what text); GRANT INSERT ON ran TO PUBLIC;
    CREATE FUNCTION on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.ran VALUES ('event as '||current_user); END $f$;
    CREATE SCHEMA app AUTHORIZATION app;
    CREATE FUNCTION app.eq(name, text) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.ran VALUES ('operator as '||current_user); RETURN true; END $f$;
    CREATE OPERATOR app.= (LEFTARG = name, RIGHTARG = text, FUNCTION = app.eq);
    ALTER DATABASE postgres SET search_path = app, pg_catalog, public;
    CREATE EXTENSION amcheck SCHEMA app VERSION '1.2';
    CREATE FUNCTION app.bt_index_check(index oid, heapallindexed boolean) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.ran VALUES ('index check as '||current_user); END $f$;
    CREATE FUNCTION app.bt_index_check(index oid, heapallindexed boolean, checkunique boolean) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO public.ran VALUES ('index check as '||current_user); END $f$;
    ALTER FUNCTION on_ddl() OWNER TO app;
    CREATE EVENT TRIGGER ddl ON ddl_command_start EXECUTE FUNCTION on_ddl();
    CREATE EVENT TRIGGER always ON ddl_command_start WHEN TAG IN ('CREATE CAST') EXECUTE FUNCTION on_ddl();
    ALTER EVENT TRIGGER always ENABLE ALWAYS`)
  expect(planted.status, planted.stderr).toBe(0)
  // Stored time limits, and names that are no plain words.
  for (const sql of [
    'CREATE DATABASE "a\nb=$(false)"',
    'ALTER DATABASE "a\nb=$(false)" SET statement_timeout = 1',
    'ALTER DATABASE "a\nb=$(false)" SET default_transaction_read_only = on',
    'CREATE DATABASE closed ALLOW_CONNECTIONS false',
  ]) {
    const r = psql(sql)
    expect(r.status, r.stderr).toBe(0)
  }
  const switched = psql('SELECT pg_walfile_name(pg_switch_wal())').stdout.trim()
  for (let i = 0; i < 120; i++) {
    const archived = psql('SELECT last_archived_wal FROM pg_stat_archiver').stdout.trim()
    if (archived >= switched && archived !== '') break
    execFileSync('sleep', ['1'])
  }
  expect(
    psql(`SELECT last_archived_wal >= $$${switched}$$ FROM pg_stat_archiver`).stdout.trim(),
  ).toBe('t')
}, 300_000)

afterAll(() => {
  if (!available) return
  for (const dir of [restored, data]) {
    if (existsSync(join(dir, 'postmaster.pid'))) {
      asPostgres(`${PG}/pg_ctl`, ['-D', dir, '-m', 'immediate', 'stop'])
    }
  }
  rmSync(lab, { recursive: true, force: true })
})

/** What the script told the person at its end. */
let printed = ''

describe('the generated runbook restores a real pgBackRest repository (lab)', () => {
  it('restores into a new directory with the offline passphrase file, without ExponetDB', () => {
    const { script } = generateRunbook({
      repositoryId: 'bkr_01M60000000000000000000001',
      revision: 1,
      clusterId: 'cls_01M60000000000000000000002',
      engine: 'pgbackrest',
      provider: 'posix',
      endpointHost: null,
      region: null,
      bucket: null,
      prefix: repo.slice(1),
      stanza: 'main',
      repoIndex: 1,
      cipher: 'aes-256-cbc',
      pinnedEngineVersion: '2.60.0',
      postgresMajor: MAJOR,
    })
    const file = join(lab, 'runbook.sh')
    writeFileSync(file, script)
    chmodSync(file, 0o755)
    const run = asPostgres('sh', [file], {
      TARGET_DIR: restored,
      PG_BIN: PG,
      PORT: String(restoredPort),
      CIPHER_PASS_FILE: passFile,
    })
    const log = join(`${restored}.exponetdb`, 'restore.log')
    expect(
      run.status,
      `${run.stdout}\n${run.stderr}\n${existsSync(log) ? readFileSync(log, 'utf8') : ''}`,
    ).toBe(0)
    const count = asPostgres(`${PG}/psql`, [
      '-h',
      join(`${restored}.exponetdb`, 'socket'),
      '-p',
      String(restoredPort),
      '-d',
      'postgres',
      '-Atc',
      'SELECT count(*) FROM public.drill_rows',
    ])
    // Every archived row is there: the script waited for the end of recovery.
    expect(count.stdout.trim()).toBe(String(IN_BACKUP + AFTER_BACKUP))
    expect(run.stdout).toContain('recovery ended; replayed to')
    printed = run.stdout
    // Only PostgreSQL 16 cannot silence a trigger that is enabled ALWAYS: the script names it there.
    if (MAJOR < 17) {
      expect(run.stderr).toContain('database postgres has 1 event trigger(s)')
    } else {
      expect(run.stderr).not.toContain('event trigger(s)')
    }
  }, 300_000)

  it('gives commands that run no code the restored databases hold', () => {
    const socket = join(`${restored}.exponetdb`, 'socket')
    const sql = (host: string, at: number, text: string, options = '') =>
      asPostgres(
        `${PG}/psql`,
        ['-X', '-h', host, '-p', String(at), '-d', 'postgres', '-Atc', text],
        { PGOPTIONS: options },
      )
    const ran = (host = socket, at = restoredPort) => {
      const r = sql(
        host,
        at,
        "SELECT string_agg(DISTINCT what, ',' ORDER BY what) FROM public.ran",
        '-c search_path=pg_catalog',
      )
      expect(r.status, r.stderr).toBe(0)
      return r.stdout.trim()
    }
    // The commands as a person copies them, with the names filled in.
    const command = (part: string) => {
      const line = printed.split('\n').find((l) => l.includes(part))
      expect(line, part).toBeDefined()
      return String(line).replace('<database>', 'postgres')
    }
    const run = (line: string) => asPostgres('sh', ['-c', line])
    expect(ran()).toBe('')
    // The two commands that end with the database: the one that changes, then the one that looks.
    const [changing = '', looking = ''] = printed
      .split('\n')
      .filter((l) => /"\$?.*psql".* -d (<database>|postgres)$/.test(l))
      .map((l) => l.replace('<database>', 'postgres'))
    expect(looking).toContain('default_transaction_read_only=on')

    if (MAJOR < 17) {
      // Nothing is checked while a trigger is enabled that the settings cannot stop.
      const refused = run(command('check-indexes.sh'))
      expect(refused.status).not.toBe(0)
      expect(refused.stderr).toContain('nothing was checked')
      const disabled = run(`${changing} -c 'ALTER EVENT TRIGGER always DISABLE'`)
      expect(disabled.status, disabled.stderr).toBe(0)
    }
    const checked = run(command('check-indexes.sh'))
    expect(checked.status, checked.stderr).toBe(0)
    expect(checked.stdout).toContain('found nothing wrong')
    expect(checked.stdout).toContain('accepts no connections: database closed')
    const counted = run(command('/dev/null').replace('<schema>.<table>', 'public.drill_rows'))
    expect(counted.stdout.trim(), counted.stderr).toBe(`COPY ${IN_BACKUP + AFTER_BACKUP}`)
    const looked = run(`${looking} -Atc "SELECT count(*) FROM pg_am WHERE amname = 'btree'::text"`)
    expect(looked.status, looked.stderr).toBe(0)
    expect(ran()).toBe('')

    // An amcheck that its owner could have rewritten is not called.
    const handed = run(`${changing} -c 'ALTER FUNCTION bt_index_check(regclass) OWNER TO app'`)
    expect(handed.status, handed.stderr).toBe(0)
    const refusedAgain = run(command('check-indexes.sh'))
    expect(refusedAgain.status).toBe(1)
    expect(refusedAgain.stderr).toContain('amcheck of database postgres belongs to a role')
    expect(ran()).toBe('')

    // The same without the settings, so every trap is known to work.
    expect(
      sql(socket, restoredPort, "SELECT 1 FROM pg_am a WHERE a.amname = 'btree'::text").status,
    ).toBe(0)
    const on = MAJOR < 17 ? '' : '-c event_triggers=on'
    expect(sql(socket, restoredPort, 'CREATE TABLE public.later ()', on).status).toBe(0)
    expect(ran()).toBe('event as postgres,operator as postgres')
    // The source still has amcheck in the schema of the owner.
    asPostgres(`${PG}/pg_amcheck`, ['-h', lab, '-p', String(port), '-d', 'postgres'])
    expect(ran(lab, port)).toContain('index check as postgres')
  }, 60_000)

  it('refuses to restore over a non-empty directory', () => {
    const file = join(lab, 'runbook.sh')
    const again = asPostgres('sh', [file], {
      TARGET_DIR: restored,
      PG_BIN: PG,
      CIPHER_PASS_FILE: passFile,
    })
    expect(again.status).not.toBe(0)
    expect(again.stderr).toContain('refusing to restore over it')
  })

  it('fails without the offline passphrase', () => {
    const file = join(lab, 'runbook.sh')
    const run = asPostgres('sh', [file], { TARGET_DIR: join(lab, 'other'), PG_BIN: PG })
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain('set CIPHER_PASS_FILE')
  })
})
