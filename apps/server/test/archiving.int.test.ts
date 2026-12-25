import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { computeProtection, protectionFacts } from '@exponetdb/backups'
import {
  ArchivingMemory,
  DEFAULT_THRESHOLDS,
  type HealthDeps,
  RegistrationSnapshotStore,
  runAdvisors,
  sampleTarget,
} from '@exponetdb/diagnostics'
import { readArchiving } from '@exponetdb/postgres'
import {
  type Connector,
  findTarget,
  planEnvironmentCreate,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  type RegistryActor,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  loginClient,
  runAsSuperuser,
  serverFor,
  superuserClient,
  TEST_TARGETS_ENV,
  type TestServer,
  withSuperuser,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { open } from '../../../packages/postgres/test/targets.ts'
import {
  actor,
  type Harness,
  harness,
  password,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  targetDatabase,
} from '../../../packages/registry/test/harness.ts'

/**
 * Archiving that stands still (health.md §3.1), end to end without a node agent: a server of its
 * own with archiving on, the real observer login, the health sampler, the advisor and the backup
 * protection. The shared test servers keep archiving off, and a server whose archive command hangs
 * would collect WAL for every other suite.
 */
const exec = promisify(execFile)
const docker = async (...args: string[]) =>
  (await exec('docker', args, { timeout: 90_000 })).stdout.trim()

/** Seconds without progress that count here; ten minutes in the product. */
const LIMIT = 4
const wait = (seconds: number) => new Promise((r) => setTimeout(r, seconds * 1000))

async function startServer(major: 16 | 17 | 18, name: string): Promise<TestServer> {
  const like = serverFor(major).container
  if (like === undefined) throw new Error(`${TEST_TARGETS_ENV} names no container`)
  const image = await docker('inspect', '--format', '{{.Config.Image}}', like)
  const certs = dirname(process.env[TEST_TARGETS_ENV] ?? '')
  const { stdout } = await exec('docker', ['exec', like, 'printenv', 'POSTGRES_PASSWORD'])
  await exec(
    'docker',
    [
      ...['run', '-d', '--pull=never', '--name', name, '-e', 'POSTGRES_PASSWORD'],
      ...['-v', `${certs}:/certs:ro`, '-p', '127.0.0.1::5432', '--entrypoint', 'bash', image, '-c'],
      'cp /certs/server.crt /certs/server.key /certs/pg_hba.conf /tmp/ && chown postgres /tmp/server.crt /tmp/server.key /tmp/pg_hba.conf && chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key -c hba_file=/tmp/pg_hba.conf -c archive_mode=on',
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: stdout.trim() } },
  )
  const port = Number((await docker('port', name, '5432/tcp')).split(':').pop())
  const server: TestServer = { major, host: '127.0.0.1', port, container: name }
  await vi.waitFor(async () => (await superuserClient(server)).end(), {
    timeout: 60_000,
    interval: 500,
  })
  return server
}

/**
 * Each suite has a server and a Control Store of its own and mostly waits, so all four run at once;
 * the cases of one suite follow each other. The rule has to hold on every version. The behavior of
 * ExponetDB itself is the same on all of them: one server proves it.
 */
const SUITES = [
  { about: 'the rule on PostgreSQL 16', major: 16, own: false },
  { about: 'the rule on PostgreSQL 17', major: 17, own: false },
  { about: 'the rule on PostgreSQL 18', major: 18, own: false },
  { about: 'the reads of ExponetDB', major: 17, own: true },
] as const

const IN_ORDER = { concurrent: false }

describe.concurrent.each(SUITES)('archiving, $about', ({ major, own }) => {
  let h: Harness
  let a: RegistryActor
  let server: TestServer
  let container = ''
  let clusterId = ''
  let target: TargetRecord
  let database = ''

  const deps = (over: Partial<HealthDeps> = {}): HealthDeps => ({
    store: h.worker,
    connector: h.workerConnector,
    installationId: h.db.installationId,
    thresholds: { ...DEFAULT_THRESHOLDS, archivingStalledSeconds: LIMIT },
    suspend: () => Promise.reject(new Error('nothing here is suspended')),
    ...over,
  })
  const sample = async (over?: Partial<HealthDeps>) => {
    const found = await findTarget(h.worker, target.targetId)
    const o = await sampleTarget(deps(over), found ?? target)
    if (o === undefined) throw new Error('not sampled')
    return o.result
  }
  /** What a person sees: the health of the database and the protection of its server's backups. */
  const seen = async (over?: Partial<HealthDeps>) => {
    const { state, conditions } = await sample(over)
    const facts = await protectionFacts(h.serve, clusterId, Date.now())
    return {
      state,
      condition: conditions.find((c) => c.condition === 'wal_archive_failing'),
      others: conditions.filter((c) => c.condition !== 'wal_archive_failing'),
      reasons: computeProtection(facts).reasons.filter((r) => r.startsWith('wal_archive')),
      known: facts.archiving !== null,
    }
  }
  const calm = { state: 'healthy', condition: undefined, others: [], reasons: [], known: true }
  const asSuperuser = (...statements: string[]) => runAsSuperuser(server, 'postgres', statements)
  const archiveWith = async (command: string) => {
    await asSuperuser(`ALTER SYSTEM SET archive_command = '${command}'`, 'SELECT pg_reload_conf()')
    await wait(1)
  }
  const segments = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await asSuperuser(`SELECT pg_logical_emit_message(false, 'x', 'y')`, 'SELECT pg_switch_wal()')
    }
  }
  const waiting = () =>
    docker(
      'exec',
      container,
      'bash',
      '-c',
      'ls $PGDATA/pg_wal/archive_status | grep -c ready$ || true',
    )
  const drained = () =>
    vi.waitFor(async () => expect(await waiting()).toBe('0'), { timeout: 90_000, interval: 500 })
  const endCommand = () =>
    docker(
      ...['exec', container, 'bash', '-c'],
      'for p in $(grep -las "^sleep" /proc/[0-9]*/cmdline); do kill "$(echo "$p" | cut -d/ -f3)"; done; true',
    )

  beforeAll(async () => {
    // Named first: a start that fails half way is removed as well.
    container = `exdb-archiving-${major}-${randomUUID().slice(0, 8)}`
    server = await startServer(major, container)
    await archiveWith('cp %p /tmp/%f')
    h = await harness(own ? 'exdb_it_archiving' : `exdb_it_archiving${major}`, {
      snapshots: (input) =>
        new RegistrationSnapshotStore({
          store: input.worker,
          connector: input.workerConnector,
          installationId: input.installationId,
        }),
    })
    a = actor()
    const slug = `arch${major}${Date.now().toString(36)}`
    const product = await run(h, a, (tx) =>
      planProductCreate(tx, h.context, a, { slug, displayName: 'Archiving' }),
    )
    const productId = String((await planContent(h, product.plan.planId))['productId'])
    const project = await run(h, a, (tx) =>
      planProjectCreate(tx, h.context, a, {
        product: slug,
        slug: 'platform',
        displayName: 'Platform',
      }),
    )
    const projectId = String((await planContent(h, project.plan.planId))['projectId'])
    clusterId = await readyCluster(h, a, server)
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, productId, {
        slug: 'staging',
        displayName: 'staging',
        tier: 'nonprod',
      }),
    )
    const environmentId = String((await planContent(h, env.plan.planId))['environmentId'])
    database = await targetDatabase(server, 'archiving')
    const databaseId = await registerDatabase(h, a, clusterId, database)
    const r = await run(h, a, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: projectId as never,
        environmentId: environmentId as never,
        databaseId: databaseId as never,
      }),
    )
    const found = await findTarget(
      h.worker,
      String((await planContent(h, r.plan.planId))['targetId']),
    )
    if (found === undefined) throw new Error('target not registered')
    target = found
  }, 300_000)

  afterAll(async () => {
    await h?.close()
    await docker('rm', '-f', '-v', container)
  })

  if (!own) {
    it('says nothing about a quiet server whose last success is long ago', IN_ORDER, async () => {
      await segments(1)
      await drained()
      await wait(LIMIT + 1)
      expect(await seen()).toEqual(calm)
    })

    it(
      'says nothing about a busy server with a backlog, as long as files leave',
      IN_ORDER,
      async () => {
        await archiveWith('sleep 2; cp %p /tmp/%f')
        await segments(6)
        await wait(LIMIT + 1)
        expect(Number(await waiting())).toBeGreaterThan(0)
        expect(await seen()).toEqual(calm)
        await archiveWith('cp %p /tmp/%f')
        await drained()
      },
    )

    it('names a command that hangs, until that command has ended', IN_ORDER, async () => {
      await archiveWith('sleep 1000')
      await segments(3)
      const early = await seen({ thresholds: DEFAULT_THRESHOLDS })
      expect(early.condition, 'not before the limit').toBeUndefined()
      await wait(LIMIT + 1)
      const hanging = await seen()
      expect(hanging).toMatchObject({
        state: 'degraded',
        others: [],
        reasons: ['wal_archive_stalled'],
      })
      expect(hanging.condition).toMatchObject({
        severity: 'warning',
        count: 3,
        values: { attemptFailed: false, commandRunning: true },
      })
      // The proof that PostgreSQL itself counted nothing.
      await withSuperuser(server, 'postgres', async (c) => {
        const r = await c.query('SELECT failed_count::int AS n FROM pg_stat_archiver')
        expect(r.rows[0]?.n).toBe(0)
      })

      // A corrected setting alone changes nothing.
      await archiveWith('cp %p /tmp/%f')
      await wait(2)
      expect((await seen()).reasons).toEqual(['wal_archive_stalled'])
      await endCommand()
      await drained()
      expect(await seen()).toEqual(calm)
    })

    it('names an empty command and a failing one, each for what it is', IN_ORDER, async () => {
      await archiveWith('')
      await segments(1)
      await wait(LIMIT + 1)
      const empty = await seen()
      expect(empty.condition?.values).toMatchObject({ attemptFailed: false, commandRunning: false })
      expect(empty.reasons).toEqual(['wal_archive_stalled'])

      await archiveWith('false')
      await wait(LIMIT)
      const failing = await seen()
      expect(failing.condition?.values).toMatchObject({ attemptFailed: true })
      expect(failing.reasons).toEqual(['wal_archive_failing'])
      await archiveWith('cp %p /tmp/%f')
      await drained()
      expect(await seen()).toEqual(calm)
    })
    return
  }

  it('asks a server once a minute, and one failed read ends no warning', IN_ORDER, async () => {
    let ms = 0
    const archiving = new ArchivingMemory(() => ms)
    expect(await seen({ archiving })).toEqual(calm)
    await archiveWith('')
    await segments(1)
    await wait(LIMIT + 1)
    expect(await seen({ archiving }), 'the answer from before').toEqual(calm)
    ms += 60_000
    expect((await seen({ archiving })).reasons).toEqual(['wal_archive_stalled'])
    const function_ = 'EXECUTE ON FUNCTION pg_catalog.pg_ls_archive_statusdir()'
    await runAsSuperuser(server, database, [`REVOKE ${function_} FROM pg_monitor`])
    ms += 60_000
    expect(await seen({ archiving })).toMatchObject({
      state: 'degraded',
      reasons: ['wal_archive_stalled'],
    })
    ms += 120_000
    expect(await seen({ archiving })).toEqual({ ...calm, known: false })
    await runAsSuperuser(server, database, [`GRANT ${function_} TO pg_monitor`])
    await archiveWith('cp %p /tmp/%f')
    await drained()
  })

  /** Everything but archiving is as in a calm sample, and the sample took no longer than its share. */
  async function undisturbed(over: Partial<HealthDeps> = {}) {
    const started = performance.now()
    const o = await seen(over)
    const seconds = (performance.now() - started) / 1000
    expect(o).toEqual({ ...calm, known: false })
    return seconds
  }

  it('is not held up by a read that is locked, denied or slow', IN_ORDER, async () => {
    const locker = await superuserClient(server, database)
    try {
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE pg_catalog.pg_stat_archiver IN ACCESS EXCLUSIVE MODE')
      expect(await undisturbed()).toBeLessThan(4)
    } finally {
      await locker.end()
    }

    await runAsSuperuser(server, database, [
      'REVOKE EXECUTE ON FUNCTION pg_catalog.pg_ls_archive_statusdir() FROM pg_monitor',
    ])
    expect(await undisturbed()).toBeLessThan(2)
    await runAsSuperuser(server, database, [
      'GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_archive_statusdir() TO pg_monitor',
    ])

    // A directory that does not answer: the read outlasts its deadline of 2 s.
    const slow = `SET allow_system_table_mods = on;
      ALTER FUNCTION pg_catalog.pg_ls_archive_statusdir() RENAME TO pg_ls_archive_statusdir_real;
      CREATE FUNCTION pg_catalog.pg_ls_archive_statusdir(OUT name text, OUT size bigint, OUT modification timestamptz)
        RETURNS SETOF record LANGUAGE sql AS 'SELECT ''x'', 0::bigint, now() FROM (SELECT pg_catalog.pg_sleep(20)) s'`
    await runAsSuperuser(server, database, [slow])
    const slowly = await undisturbed()
    expect(slowly).toBeGreaterThan(1.9)
    expect(slowly).toBeLessThan(4)
    await withSuperuser(server, 'postgres', async (c) => {
      const r = await c.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'exponetdb_observer' AND state = 'active'`,
      )
      expect(r.rows[0]?.n, 'the server ended the read').toBe(0)
    })
    await runAsSuperuser(server, database, [
      `SET allow_system_table_mods = on;
       DROP FUNCTION pg_catalog.pg_ls_archive_statusdir();
       ALTER FUNCTION pg_catalog.pg_ls_archive_statusdir_real() RENAME TO pg_ls_archive_statusdir`,
    ])
    expect((await seen()).known).toBe(true)

    // One the server cannot end, because it waits for the disk: nobody starts another beside it.
    const stuck = await loginClient(server, 'exponetdb_observer', password('observer'), database)
    const reading = stuck.query('SELECT pg_sleep(6) /* pg_ls_archive_statusdir */')
    await wait(3)
    expect(await undisturbed()).toBeLessThan(1.5)
    await reading
    await stuck.end()
    expect((await seen()).known).toBe(true)
  })

  it('gives the advisor the same rule, and a read it may not do is no pass', IN_ORDER, async () => {
    const advise = () =>
      runAdvisors(
        {
          store: h.worker,
          connector: h.workerConnector as Connector,
          installationId: h.db.installationId,
        },
        target,
        ['operations'],
        { kind: 'schedule' },
      )
    expect((await advise()).skipped).toEqual([])
    await runAsSuperuser(server, database, [
      'REVOKE EXECUTE ON FUNCTION pg_catalog.pg_ls_archive_statusdir() FROM pg_monitor',
    ])
    expect((await advise()).skipped).toContainEqual({
      rule: 'wal_archive_failing',
      reason: 'not_permitted',
    })
    await runAsSuperuser(server, database, [
      'GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_archive_statusdir() TO pg_monitor',
    ])
  })

  it('says nothing about files on a standby that does not archive', IN_ORDER, async () => {
    await archiveWith('')
    await segments(2)
    await docker('exec', container, 'bash', '-c', 'touch $PGDATA/standby.signal')
    await docker('restart', container)
    const port = Number((await docker('port', container, '5432/tcp')).split(':').pop())
    const standby = { ...server, port }
    await vi.waitFor(async () => (await superuserClient(standby)).end(), {
      timeout: 60_000,
      interval: 500,
    })
    expect(Number(await waiting()), 'left from its time as a primary').toBeGreaterThan(0)
    const session = await open(standby, database, 'observer')
    try {
      expect(await readArchiving(session)).toMatchObject({
        active: false,
        waitingFiles: 0,
        stalledSeconds: null,
      })
      await wait(LIMIT + 1)
      // Its old files waited long, but nobody could archive them before the promotion.
      await withSuperuser(standby, 'postgres', (c) => c.query('SELECT pg_promote()'))
      const promoted = await readArchiving(session)
      expect(promoted).toMatchObject({ active: true, waitingFiles: expect.any(Number) })
      expect(promoted.waitingFiles).toBeGreaterThan(2)
      expect(promoted.stalledSeconds).toBeLessThan(LIMIT)
    } finally {
      await session.close()
    }
  })
})
