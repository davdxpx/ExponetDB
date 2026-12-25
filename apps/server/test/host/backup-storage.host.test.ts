import { chown, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_DIR, eventually, hostScenario, run } from '../support/host-world.ts'
import { ENGINE, ETC, installedAgent } from '../support/installed-agent.ts'
import { ObjectStorage } from '../support/object-storage.ts'

/**
 * Host scenario and fault drills (exponetdb-docs/14-roadmap/fault-drills.md): the storage of the
 * backups fails while the real pgBackRest writes, checks or lists backups in it, started through
 * ExponetDB on a host with the shipped units. After every fault, what ExponetDB shows is compared
 * with what lies in the storage: no backup is claimed that is not there, none is given up that is,
 * and once the storage is back, one look at it is enough.
 */
const w = hostScenario({
  scenario: 'backup-storage',
  enroll: false,
  backups: true,
  setup: () => setup(),
})
const host = installedAgent(w)
const STANZA = 'lab'
let storage: ObjectStorage
let repositoryId = ''
let config = ''

/** pgBackRest as the operator of the host runs it. */
const engine = (...args: string[]) =>
  run('runuser', [
    ...['-u', 'postgres', '--', 'pgbackrest', `--config=${config}`, `--stanza=${STANZA}`],
    ...args,
  ])

/** A cluster that archives into the storage, one full backup there, and ExponetDB allowed to add to it. */
async function setup(): Promise<void> {
  await host.prepare()
  storage = await ObjectStorage.start(w.dir)
  const uid = Number((await run('id', ['-u', 'postgres'])).stdout.trim())
  const gid = Number((await run('id', ['-g', 'postgres'])).stdout.trim())
  for (const dir of ['log', 'lock', 'spool']) {
    await mkdir(join(w.dir, dir), { mode: 0o750 })
    await chown(join(w.dir, dir), uid, gid)
  }
  config = join(w.dir, 'pgbackrest.conf')
  await writeFile(
    config,
    `[global]
repo1-type=s3
repo1-path=/repo
repo1-s3-bucket=${storage.bucket}
repo1-s3-region=drill
repo1-s3-uri-style=path
repo1-s3-endpoint=127.0.0.1
repo1-storage-port=${storage.port}
repo1-storage-ca-file=${storage.caFile}
repo1-s3-key=drill
repo1-s3-key-secret=drill
io-timeout=5
archive-timeout=30
log-path=${w.dir}/log
lock-path=${w.dir}/lock
spool-path=${w.dir}/spool
start-fast=y
job-retry=0
[${STANZA}]
pg1-path=${w.instance.dataDirectory}
pg1-socket-path=${w.instance.socketDirectory}
pg1-port=${w.instance.port}
`,
    { mode: 0o644 },
  )
  await w.psql('ALTER SYSTEM SET archive_mode = on')
  await w.psql(
    `ALTER SYSTEM SET archive_command = 'pgbackrest --config=${config} --stanza=${STANZA} archive-push %p'`,
  )
  const [major = '', name = ''] = w.instance.localName.split('/')
  await run('pg_ctlcluster', [major, name, 'restart'])
  await w.psql('CREATE TABLE public.accounts (x text)')
  await engine('stanza-create')
  await engine('--type=full', 'backup')

  await host.copy(await host.build('0.0.0-drill'), join(AGENT_DIR, 'packaging/systemd'))
  await mkdir(ENGINE, { mode: 0o711 })
  await host.enroll({ pgbackrestConfig: config })
  await w.inspect('postgres.status@1')
  await change(`/api/v1/clusters/${w.clusterId}/backup-repositories`, {
    layer: 'l1_physical',
    engine: 'pgbackrest',
    provider: 's3_compatible',
    cipher: 'none',
    location: {
      endpointHost: 'objects.storage-lab.net',
      region: 'drill',
      bucket: 'exdb-lab-backups',
      prefix: 'repo/',
      stanza: STANZA,
      repoIndex: 1,
    },
  })
  repositoryId = (await catalog()).repositories[0].id
  await change(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
    to: 'adopted_runs',
    acknowledge: { hostConfigurationUnchanged: true },
  })
  // The host's own yes (ADR-0036).
  const files = join(ETC, 'repositories', repositoryId)
  await mkdir(files, { recursive: true, mode: 0o755 })
  await writeFile(join(files, 'mode'), 'adopted_runs\n', { mode: 0o644 })
  await writeFile(join(files, 'pgbackrest'), `stanza=${STANZA}\nrepo=1\n`, { mode: 0o644 })
}

/** Plans and applies; the operation goes on. */
async function start(path: string, body: object): Promise<string> {
  const planned = await w.call('POST', path, body)
  expect([planned.status, planned.body?.code], planned.text).toEqual([201, undefined])
  await w.reauth()
  const applied = await w.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect([applied.status, applied.body?.code], applied.text).toEqual([202, undefined])
  return applied.body.id
}

async function change(path: string, body: object): Promise<void> {
  const done = await w.finished(await start(path, body))
  expect(done.state, JSON.stringify(done)).toBe('succeeded')
}

async function request(path: string): Promise<string> {
  const r = await w.call('POST', path, {})
  expect([r.status, r.body?.code], r.text).toEqual([202, undefined])
  return r.body.id
}

const cluster = () => `/api/v1/clusters/${w.clusterId}`
/** `rows` make the backup larger: about 700 bytes each. */
async function startBackup(rows = 1_000): Promise<string> {
  await w.psql(
    `INSERT INTO public.accounts SELECT repeat(md5(i::text), 20) FROM generate_series(1, ${rows}) i`,
  )
  return start(`${cluster()}/backup-runs`, { repositoryId, kind: 'incremental' })
}
/** A run is looked at when it started, and then after 30, 90, 210 and 450 seconds. */
const ended = (operationId: string) => w.finished(operationId, 500_000)
const refresh = async () => w.finished(await request(`${cluster()}/backups/refresh`))

interface Shown {
  readonly engineLabel: string
  readonly id: string
  readonly state: string
  readonly divergence: string
  readonly verification: { readonly state: string }
  readonly latestCheck?: { readonly state: string; readonly reason: string | null }
}

async function catalog() {
  const r = await w.call('GET', `${cluster()}/backups`)
  expect(r.status, r.text).toBe(200)
  return r.body
}

async function shown(label: string): Promise<Shown | undefined> {
  return (await catalog()).backups.find((b: Shown) => b.engineLabel === label)
}

/** The backups that ExponetDB shows as there and finished. */
async function claimed(): Promise<string[]> {
  return ((await catalog()).backups as Shown[])
    .filter((b) => b.state === 'succeeded' && b.divergence === 'none')
    .map((b) => b.engineLabel)
    .sort()
}

async function lastRun() {
  const r = await w.call('GET', `${cluster()}/backup-runs`)
  expect(r.status, r.text).toBe(200)
  return r.body.runs[0]
}

async function findings(): Promise<string[]> {
  const r = await w.call('GET', `${cluster()}/findings?state=open`)
  expect(r.status, r.text).toBe(200)
  return r.body.items.map((f: { code: string }) => f.code)
}

/** After one look at the storage, ExponetDB shows exactly what lies there. */
async function showsTheTruth(): Promise<void> {
  const read = await refresh()
  expect(read.state, JSON.stringify(read)).toBe('succeeded')
  expect(await claimed()).toEqual(storage.held())
  const { repositories, protection } = await catalog()
  expect(repositories[0].state).toBe('active')
  expect(protection.reasons).not.toContain('repository_unreadable')
  expect(await findings()).not.toContain('backup_repository_unreadable')
}

/** A new backup that ExponetDB made, checked, and counts. */
async function checkedBackup(): Promise<Shown> {
  const before = storage.held()
  const made = await ended(await startBackup())
  expect(made.state, JSON.stringify(made)).toBe('succeeded')
  const label = storage.held().find((l) => !before.includes(l)) ?? ''
  const backup = await shown(label)
  expect(backup?.state).toBe('succeeded')
  const checked = await ended(await request(`${cluster()}/backups/${backup?.id}/verify`))
  expect(checked.state, JSON.stringify(checked)).toBe('succeeded')
  expect((await catalog()).protection.lastVerifiedBackupAt).not.toBeNull()
  return (await shown(label)) as Shown
}

/** Waits until the backup of `operationId` stores files; the storage must be slow for that. */
async function halfway(operationId: string): Promise<void> {
  await eventually(
    'files of the backup in the storage',
    async () => storage.received,
    (n) => n >= 3,
    60_000,
  )
  await eventually(
    'the run to be shown',
    () => lastRun(),
    (r) => r.operationId === operationId && r.state === 'running',
    60_000,
  )
}

beforeEach(() => {
  storage.received = 0
  storage.refused = 0
})
afterEach(() => {
  storage.fault = undefined
  storage.awayAfter = undefined
  storage.delayMs = 0
})
afterAll(() => storage?.stop())

describe('the storage of the backups', () => {
  it('is away: nothing starts, its backups stay listed but count for nothing until it is back', async () => {
    const { engineLabel } = await checkedBackup()
    const before = await claimed()
    storage.fault = 'away'
    const read = await refresh()
    expect([read.state, read.errorCode]).toEqual(['failed', 'BACKUP_REPOSITORY_UNAVAILABLE'])
    const run = await ended(await startBackup())
    expect([run.state, run.applyOutcome, run.errorCode]).toEqual([
      'failed',
      'not_applied',
      'BACKUP_REPOSITORY_UNAVAILABLE',
    ])
    expect((await lastRun()).state).toBe('failed')
    const { protection, repositories } = await catalog()
    expect([protection.state, repositories[0].state]).toEqual(['unknown', 'degraded'])
    expect(protection.reasons).toContain('repository_unreadable')
    expect(protection.lastVerifiedBackupAt).toBeNull()
    expect(await findings()).toContain('backup_repository_unreadable')
    // Not reached is not gone: nothing is given up, and the check that passed is not taken back.
    expect(await claimed()).toEqual(before)
    expect((await shown(engineLabel))?.verification.state).toBe('passed')

    storage.fault = undefined
    await showsTheTruth()
    expect((await catalog()).protection.lastVerifiedBackupAt).not.toBeNull()
  })

  it('refuses the access key: unreadable, never shown as empty', async () => {
    const before = await claimed()
    storage.fault = 'denied'
    const read = await refresh()
    expect([read.state, read.errorCode]).toEqual(['failed', 'BACKUP_REPOSITORY_UNAVAILABLE'])
    const { protection, repositories } = await catalog()
    expect([protection.state, repositories[0].state]).toEqual(['unknown', 'degraded'])
    expect(await claimed()).toEqual(before)
    storage.fault = undefined
    await showsTheTruth()
  })

  it('goes away in the middle of a backup: the backup failed, and none is claimed', async () => {
    const before = storage.held()
    storage.awayAfter = 3
    const run = await ended(await startBackup())
    expect(storage.fault).toBe('away')
    expect([run.state, run.verificationOutcome]).toEqual(['verification_failed', 'failed'])
    expect((await lastRun()).state).toBe('failed')
    expect(await claimed()).toEqual(before)
    storage.fault = undefined
    expect(storage.held()).toEqual(before)
    await showsTheTruth()
    await checkedBackup()
  })

  it('is full: the backup failed, and the ones before it are still there', async () => {
    const before = storage.held()
    storage.delayMs = 400
    const id = await startBackup()
    await halfway(id)
    storage.fault = 'full'
    storage.delayMs = 0
    const run = await ended(id)
    expect(storage.refused).toBeGreaterThan(0)
    expect([run.state, run.verificationOutcome]).toEqual(['verification_failed', 'failed'])
    expect((await lastRun()).state).toBe('failed')
    // It can still be read.
    await showsTheTruth()
    expect(storage.held()).toEqual(before)
  })

  it('is slow: the backup is shown as running, and as done only when it lies there', async () => {
    const before = storage.held()
    storage.delayMs = 400
    const id = await startBackup()
    await halfway(id)
    expect(storage.held()).toEqual(before)
    expect(await claimed()).toEqual(before)
    storage.delayMs = 0
    const run = await ended(id)
    expect([run.state, run.verificationOutcome]).toEqual(['succeeded', 'passed'])
    expect(storage.held()).toHaveLength(before.length + 1)
    await showsTheTruth()
  })

  it('goes away right after a backup ended: not called done, and found later without a second one', async () => {
    const before = storage.held()
    storage.delayMs = 400
    const id = await startBackup()
    await halfway(id)
    // The next look must come after the storage went away.
    const { id: runId } = await eventually(
      'a look at the run that is not long ago',
      () => lastRun(),
      (r) => Date.now() - Date.parse(r.lastStatusAt) < 12_000,
      120_000,
    )
    storage.delayMs = 0
    await eventually(
      'the engine to end',
      () => run('systemctl', ['is-active', `exponetdb-run-${runId}.service`]).catch(() => null),
      (active) => active === null,
      60_000,
    )
    expect(storage.held()).toHaveLength(before.length + 1)
    storage.fault = 'away'
    const done = await ended(id)
    expect([done.state, done.verificationOutcome, done.errorCode]).toEqual([
      'needs_attention',
      'error',
      'VERIFICATION_ERROR',
    ])
    expect(await claimed()).toEqual(before)
    storage.fault = undefined
    await w.reauth()
    await request(`/api/v1/operations/${id}/retry-verification`)
    const found = await eventually(
      'the backup to be found',
      () => w.call('GET', `/api/v1/operations/${id}`),
      (r) => r.body.state === 'succeeded',
      120_000,
    )
    expect(found.body.verificationOutcome).toBe('passed')
    expect(storage.held()).toHaveLength(before.length + 1)
    await showsTheTruth()
  })

  it('goes away in the middle of a check: the backup was not read, which is not called damaged', async () => {
    const { id, engineLabel } = await checkedBackup()
    storage.delayMs = 400
    const check = await request(`${cluster()}/backups/${id}/verify`)
    await eventually(
      'the check to run',
      () => lastRun(),
      (r) => r.operationId === check && r.state === 'running',
      60_000,
    )
    storage.fault = 'away'
    const done = await ended(check)
    expect(done.state).toBe('verification_failed')
    expect((await shown(engineLabel))?.latestCheck).toMatchObject({
      state: 'not_finished',
      reason: 'backup_not_read',
    })
    storage.fault = undefined
    storage.delayMs = 0
    const again = await ended(await request(`${cluster()}/backups/${id}/verify`))
    expect(again.state).toBe('succeeded')
    expect((await shown(engineLabel))?.verification.state).toBe('passed')
    await showsTheTruth()
  })

  it('comes back with an old state: a checked backup that is missing counts for nothing', async () => {
    await checkedBackup()
    const old = new Map(storage.objects)
    const { lastVerifiedBackupAt } = (await catalog()).protection
    const { engineLabel } = await checkedBackup()
    expect((await catalog()).protection.lastVerifiedBackupAt).not.toBe(lastVerifiedBackupAt)
    const whole = new Map(storage.objects)
    storage.objects = new Map(old)
    await showsTheTruth()
    expect(storage.held()).not.toContain(engineLabel)
    expect((await shown(engineLabel))?.divergence).toBe('missing_in_engine')
    // The older one, which is there, counts again.
    expect((await catalog()).protection.lastVerifiedBackupAt).toBe(lastVerifiedBackupAt)
    expect(await findings()).toContain('backup_catalog_divergence')
    storage.objects = whole
    await showsTheTruth()
    expect((await shown(engineLabel))?.divergence).toBe('none')
    expect(await findings()).not.toContain('backup_catalog_divergence')
  })

  it('is written to by a command that hangs: the agent names the files that wait, an older one its counters', async () => {
    const [node] = await w.sql(`SELECT capabilities FROM nodes.nodes WHERE state = 'active'`)
    const offered: { name: string; major: number }[] = node?.['capabilities'] ?? []
    const knows = offered.some((c) => c.name === 'wal.archive_status' && c.major === 2)
    if (process.env['EXDB_NODE_AGENT_RELEASE'] === undefined) expect(knows).toBe(true)
    const command = async (text: string) => {
      await w.psql(`ALTER SYSTEM SET archive_command = '${text}'`)
      await w.psql('SELECT pg_reload_conf()')
    }
    const told = async () => {
      expect((await refresh()).state).toBe('succeeded')
      const [row] = await w.sql(
        `SELECT capability, result FROM nodes.observations
          WHERE capability LIKE 'wal.archive_status@%' ORDER BY observed_at DESC LIMIT 1`,
      )
      expect(row?.['capability']).toBe(`wal.archive_status@${knows ? 2 : 1}`)
      return row?.['result'] as { failedCount: number; stalledSeconds?: number | null }
    }
    const push = await w.psql('SHOW archive_command')
    const before = await told()
    try {
      await command('sleep 600')
      await w.psql('CREATE TABLE public.written_while_it_hangs (id int)')
      await w.psql('SELECT pg_switch_wal()')
      await eventually(
        'the command to hang',
        () => run('pgrep', ['-u', 'postgres', '-x', 'sleep']).catch(() => null),
        (running) => running !== null,
        30_000,
      )
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      const hanging = await told()
      // PostgreSQL itself counts nothing.
      expect(hanging.failedCount).toBe(before.failedCount)
      if (knows) {
        expect(hanging).toMatchObject({
          waitingFiles: expect.any(Number),
          oldestWaitingAt: expect.any(String),
        })
        expect(hanging.stalledSeconds).toBeGreaterThan(0)
      }
    } finally {
      await command(push)
      await run('pkill', ['-u', 'postgres', '-x', 'sleep']).catch(() => undefined)
    }
    await eventually(
      'the archive to catch up',
      () => run('bash', ['-c', `ls ${w.instance.dataDirectory}/pg_wal/archive_status`]),
      ({ stdout }) => !stdout.includes('.ready'),
      120_000,
    )
    const after = await told()
    if (knows) expect(after).toMatchObject({ waitingFiles: 0, stalledSeconds: null })
    await showsTheTruth()
  })

  it('is away while the database writes: the archive is shown as failing until it has caught up', async () => {
    const archive = async () => {
      await w.inspect('wal.archive_status@1')
      return (await catalog()).protection.reasons as string[]
    }
    expect(await archive()).not.toContain('wal_archive_failing')
    storage.fault = 'away'
    // Written first: without anything new in its WAL file the server does not end it, and there is
    // nothing to archive that could fail.
    await w.psql('CREATE TABLE public.written_meanwhile (id int)')
    const segment = await w.psql('SELECT pg_walfile_name(pg_switch_wal())')
    await eventually(
      'the archive to fail',
      // The rest says, when the time is up, whether there was anything to archive at all.
      () =>
        w.psql(`SELECT last_failed_time > last_archived_time, failed_count, last_archived_wal,
          last_archived_time, pg_current_wal_insert_lsn() FROM pg_stat_archiver`),
      (archiver) => archiver.startsWith('t|'),
      120_000,
    )
    expect(await archive()).toContain('wal_archive_failing')
    storage.fault = undefined
    await eventually(
      'the segment to be archived',
      () => w.psql(`SELECT last_archived_wal >= '${segment}' FROM pg_stat_archiver`),
      (archived) => archived === 't',
      180_000,
    )
    expect([...storage.objects.keys()].some((key) => key.includes(segment))).toBe(true)
    expect(await archive()).not.toContain('wal_archive_failing')
    await showsTheTruth()
  })
})
