import {
  claimDueTask,
  databaseNowMs,
  EXDB_LOCK_NAMESPACE,
  finishTask,
  lockKey2,
  registerProcess,
  registerTasks,
  taskStates,
} from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { type HealthSample, reduceHealth } from '@exponetdb/diagnostics'
import { type JsonObject, newId, systemClock } from '@exponetdb/kernel'
import { initPki } from '@exponetdb/nodes'
import {
  AUDIT_BROKEN_KEY,
  createLogger,
  evaluateWatch,
  MetricsRegistry,
  silentLogger,
  type WatchCondition,
  type WatchFacts,
} from '@exponetdb/observability'
import {
  type DispatchAdmission,
  KindRegistry,
  type OperationKind,
  processNextOperation,
} from '@exponetdb/operations'
import type { ActivitySummary, CapacitySettings } from '@exponetdb/postgres'
import {
  applyAlertEvaluation,
  attemptDueDeliveries,
  MailRefused,
  remindOfAlerts,
  sendWeekly,
} from '@exponetdb/registry'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  composeAccess,
  POLICY_RULES,
  workerDispatchAdmission,
  workerKinds,
} from '../src/composition/access.ts'
import { operationsLoop } from '../src/composition/operations-loop.ts'
import { type ObservationTasks, workerObservation } from '../src/composition/registry.ts'
import type { RoleServices } from '../src/composition/role.ts'
import type { Runtime } from '../src/composition/runtime.ts'
import { nextBackupDue, ranOutUnfetched, readWatchFacts } from '../src/composition/self-watch.ts'
import { alarmPathWorks, maintenanceLoop, WORKER_TASKS } from '../src/composition/worker-tasks.ts'
import type { ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'
import {
  enrollOwner,
  NodeFailure,
  ORIGIN,
  type Person,
  placeTarget,
  registryWorld,
  type SimulatedNode,
  simulatedNode,
  storeOf,
  type World,
} from './support/node-world.ts'

/**
 * Silent failures end to end (self-observability.md §8): a simulated server
 * agent fails the way real ones did without anyone noticing, the worker's own
 * tasks run as `runWorker` composes them, and an alert in words reaches the
 * people and the webhook. Real PostgreSQL 17; the agent and the receiver of
 * the webhook are stand-ins. A later moment is simulated in the facts the
 * rules judge, never by changing what is stored.
 */

let db: MigratedTestDatabase
let keyring: Keyring
let owner: Person
let kinds: readonly OperationKind[]
let admit: DispatchAdmission
let world: World
let node: SimulatedNode
const PGBACKREST_ERROR = 'helper refused (repository_unreadable): the catalog is not readable'
/** Whether the simulated storage and archiver can be read. */
let storageReadable = true
let storageError = PGBACKREST_ERROR
let archiveReadable = true
/** Since when the archiver's attempts fail, and what it archived last. */
let archiveFails: { readonly since: number } | undefined
/** Whether the agent's privileged helper answers. */
let helperRuns = true
/** Entries of the list the agent cannot read. */
let unreadBackups = 0
/** Whether the agent answers for more than the first page of the list; without it there are two. */
let laterPages = true

const HOUR = 3_600_000
const worker = () => storeOf(db, 'exdb_worker')

const POSTGRES_STATUS = {
  running: true,
  acceptingConnections: true,
  version: '17.6',
  postmasterStartTime: '2026-10-01T03:12:44Z',
  inRecovery: false,
  dataDirectory: '/var/lib/postgresql/17/main',
}

function answer(capability: string, args: JsonObject): JsonObject | NodeFailure {
  switch (capability) {
    case 'postgres.status@1':
      return POSTGRES_STATUS
    case 'wal.archive_status@1':
      return archiveReadable
        ? {
            archiveMode: 'on',
            archivedCount: 9,
            failedCount: archiveFails === undefined ? 0 : 3,
            lastArchivedWal: '000000010000000000000009',
            lastArchivedAt: new Date((archiveFails?.since ?? Date.now()) - 60_000).toISOString(),
            lastFailedWal: archiveFails === undefined ? null : '00000001000000000000000A',
            lastFailedAt: archiveFails === undefined ? null : new Date().toISOString(),
          }
        : new NodeFailure([], 'the archiver view is not readable')
    case 'backup.list@2':
      if (!helperRuns || (Number(args['backupOffset']) > 0 && !laterPages))
        return new NodeFailure([], 'the helper cannot be reached')
      return storageReadable
        ? {
            engineVersion: '2.60.0',
            stanza: {
              status: 'ok',
              message: 'ok',
              systemIdentifier: world.systemIdentifier,
              cipher: 'none',
            },
            backups: [
              {
                label: '20260101-010000F',
                kind: 'full',
                startedAt: new Date(Date.now() - 6 * HOUR).toISOString(),
                finishedAt: new Date(Date.now() - 5 * HOUR).toISOString(),
                lsnStart: '0/3000028',
                lsnStop: '0/3000100',
                walStart: '000000010000000000000003',
                sizeBytes: 100_000_000,
                repositorySizeBytes: 10_000_000,
                postgresMajor: 17,
                error: false,
              },
            ],
            archive: [
              {
                id: '17-1',
                min: '000000010000000000000003',
                max: '000000010000000000000009',
                listed: true,
              },
            ],
            catalogDigest: `sha256:${'ab'.repeat(32)}`,
            backupsTotal: laterPages ? 1 : 2,
            gapsTotal: 0,
            unreadBackups,
            unreadArchives: 0,
            gaps: [],
          }
        : new NodeFailure([], storageError)
    default:
      throw new Error(`no answer for ${capability}`)
  }
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_selfwatch')
  const parsed = parseKeyring(generateKeyringText('test-key'))
  if (!parsed.ok) throw new Error('keyring')
  keyring = parsed.value
  await registerActiveKey(worker(), keyring)
  await worker().transaction('test.pki', (tx) =>
    initPki(tx, keyring, systemClock, {
      gatewayUrl: 'https://10.8.2.2:7443',
      serverName: 'gateway.exdb.test',
    }),
  )
  const execution = { backups: 'nonprod', restores: 'scratch' } as const
  const config: ServeConfig = {
    role: 'serve',
    logLevel: 'warn',
    otlpEndpoint: undefined,
    controlStoreUrl: db.url('exdb_serve'),
    installationId: db.installationId,
    keyringEnv: {},
    internalListen: { host: '127.0.0.1', port: 0 },
    shutdownTimeoutMs: 10_000,
    listen: { host: '127.0.0.1', port: 0 },
    publicUrl: ORIGIN,
    webauthnRpId: undefined,
    trustedProxies: [],
    egressAddresses: [],
    mcpAllowedOrigins: [],
    clientRegistration: 'review',
    backupExecution: execution,
  }
  const access = composeAccess(
    config,
    { store: storeOf(db, 'exdb_serve'), keyring },
    { clock: systemClock },
  )
  expect((await access.roleCatalogCheck.run()).status).toBe('pass')
  expect((await access.scopeCatalogCheck.run()).status).toBe('pass')
  const logger = createLogger({ role: 'serve', level: 'error', write: () => undefined })
  const app = createPublicApp(
    {
      readiness: () => ({ status: 'ready', evaluatedAt: new Date().toISOString(), checks: [] }),
      version: '0.0.0-test',
      logger,
      metrics: httpMetrics(new MetricsRegistry()),
      clock: systemClock,
    },
    {
      api: {
        application: access.application,
        publicOrigin: ORIGIN,
        trustedProxies: [],
        logger,
        available: access.available,
      },
    },
  )
  owner = await enrollOwner(db, (input, init) => app.request(input, init))
  kinds = workerKinds(
    { store: worker(), keyring },
    { clock: systemClock },
    db.installationId,
    execution,
  )
  admit = workerDispatchAdmission(kinds, { clock: systemClock })
  for (const role of ['serve', 'gateway'] as const) {
    await registerProcess(storeOf(db, `exdb_${role}`), {
      processId: newId('prc', Date.now()),
      role,
      buildVersion: '0.0.0-test',
      buildCommit: 'unknown',
    })
  }
  world = await registryWorld(db)
  await placeTarget(db, world, 'nonprod')
  node = await simulatedNode(db, keyring, world, (capability, args) => answer(capability, args))
  node.start()
  // The system identifier of the cluster has to be known before a repository is adopted.
  const inspected = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
    capability: 'postgres.status@1',
    clusterId: world.clusterId,
    args: {},
  })
  expect(inspected.status, inspected.text).toBe(202)
  await drive()
  await planAndApply(`/api/v1/clusters/${world.clusterId}/backup-repositories`, {
    layer: 'l1_physical',
    engine: 'pgbackrest',
    provider: 's3_compatible',
    location: {
      endpointHost: 'objects.storage-lab.net',
      region: 'eu-central',
      bucket: 'exdb-lab-backups',
      prefix: 'main/',
      stanza: 'main',
      repoIndex: 1,
    },
  })
  await planAndApply('/api/v1/notification-channels', {
    kind: 'webhook',
    name: 'on call',
    webhookEndpoint: 'https://hooks.storage-lab.net/exdb',
    secret: 'w'.repeat(40),
  })
}, 180_000)

afterAll(async () => {
  await node?.stop()
  await db?.drop()
})

async function drive() {
  for (let i = 0; i < 30; i++) {
    const r = await processNextOperation(worker(), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry(kinds),
      clock: systemClock,
      admit,
    })
    if (r.status === 'idle') return
  }
}

async function planAndApply(path: string, body: unknown) {
  const planned = await owner.browser.call('POST', path, body)
  expect(planned.status, planned.text).toBe(201)
  await owner.reauth()
  const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  await drive()
}

const runtime = { clock: systemClock, logger: silentLogger } as unknown as Runtime

/** Runs one of the worker's tasks as its maintenance loop does. */
async function run(name: string): Promise<void> {
  const task = WORKER_TASKS.find((t) => t.name === name)
  if (task === undefined) throw new Error(`the worker has no task ${name}`)
  const observation = workerObservation(
    { store: worker(), keyring, clock: systemClock, installationId: db.installationId },
    kinds,
    POLICY_RULES,
    '0.0.0-test',
    silentLogger,
  )
  await task.run({ store: worker(), runtime, observation } as never)
}

/** One automatic refresh of the backup list and one round of the watch after it. */
async function refreshAndWatch() {
  await run('backups.catalog_refresh')
  await drive()
  await run('self.watch')
}

/** A round with the stored facts seen from another moment, and without the all-clear period. */
async function watchWith(change: (facts: WatchFacts) => WatchFacts = (f) => f) {
  const facts = await readWatchFacts(worker(), {
    watchingSinceMs: 0,
    processNowMs: () => Date.now(),
    tasks: [],
  })
  return applyAlertEvaluation(worker(), systemClock, evaluateWatch(change(facts)), {
    clearSeconds: 0,
  })
}

const NOTHING_WAITS: WatchFacts['operations'] = {
  oldestQueuedMs: null,
  executing: false,
  oldestLostLeaseMs: null,
  needPerson: [],
}

/** The same facts some minutes later; ExponetDB's own processes went on. */
function minutesLater(f: WatchFacts, minutes: number): WatchFacts {
  const nowMs = f.nowMs + minutes * 60_000
  const alive = { lastSeenMs: nowMs, liveSinceMs: 0, crashes: 0 }
  const databases = f.databases.map((d) => ({ ...d, lastSampleMs: nowMs }))
  return { ...f, nowMs, web: alive, gateway: alive, databases }
}

/** Ends what is over: a first round starts the all-clear, a second one finishes it. */
async function clearNow() {
  await watchWith()
  await watchWith()
}

interface Alert {
  readonly code: string
  readonly severity: string
  readonly title: string
  readonly cause: string
  readonly consequence: string
  readonly nextStep: string
}

const noMail = () => Promise.reject(new Error('no mail channel in this test'))

async function openAlerts(): Promise<readonly Alert[]> {
  const health = await owner.browser.call('GET', '/api/v1/installation/health')
  expect(health.status, health.text).toBe(200)
  return health.body.alerts
}

const openCodes = async () => (await openAlerts()).map((a) => a.code)

/** What the webhook receives now (a stand-in for the receiver). */
async function deliver() {
  const bodies: { event: string; text: string; alert: { code: string } }[] = []
  await attemptDueDeliveries(worker(), keyring, {
    mail: noMail,
    clock: systemClock,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)))
      return { status: 204 }
    },
  })
  return bodies
}

beforeEach(async () => {
  storageReadable = true
  storageError = PGBACKREST_ERROR
  archiveReadable = true
  archiveFails = undefined
  helperRuns = true
  unreadBackups = 0
  laterPages = true
  node.refusing = undefined
  await node.heartbeat()
  await refreshAndWatch()
  await clearNow()
  await deliver()
  expect(await openCodes()).toEqual([])
})

describe('known silent failures raise an alert that says what to do', () => {
  it('an agent whose journal is full is connected and refuses every job', async () => {
    node.refusing = 'journal_corrupt'
    await node.heartbeat({ lastErrors: ['journal_full'] })
    await refreshAndWatch()
    const [alert, ...more] = await openAlerts()
    expect(more).toEqual([])
    expect(alert).toMatchObject({ code: 'node_refuses_jobs', severity: 'critical' })
    expect(alert?.cause).toContain('its job journal is full')
    expect(alert?.consequence).toContain('no backup check')
    expect(alert?.nextStep).toContain('Update the agent')

    // Outside: one message with the same words.
    const sent = await deliver()
    expect(sent.map((s) => [s.event, s.alert.code])).toEqual([
      ['alert.opened', 'node_refuses_jobs'],
    ])
    expect(sent[0]?.text).toContain('Next step: Update the agent')
    // Inside: the owner's inbox.
    const inbox = await owner.browser.call('GET', '/api/v1/me/notifications')
    expect(inbox.body.items[0]).toMatchObject({
      kind: 'installation.alert',
      subject: { alert: { code: 'node_refuses_jobs' } },
    })

    // It stays one alert while the failure lasts.
    await refreshAndWatch()
    expect(await openCodes()).toEqual(['node_refuses_jobs'])
    expect(await deliver()).toEqual([])

    // Repaired: one good job is no all-clear yet; once it lasted, the end is announced once.
    node.refusing = undefined
    await node.heartbeat()
    await refreshAndWatch()
    expect(await openCodes()).toEqual(['node_refuses_jobs'])
    await clearNow()
    expect(await openCodes()).toEqual([])
    expect((await deliver()).map((s) => [s.event, s.text])).toEqual([
      ['alert.resolved', expect.stringMatching(/^Over: The server .* refuses every job\.$/)],
    ])
  })

  it('a backup storage that can no longer be read', async () => {
    storageReadable = false
    await refreshAndWatch()
    expect((await openAlerts()).map((a) => [a.code, a.severity])).toEqual([
      ['backup_storage_unreadable', 'critical'],
    ])
    expect((await deliver()).map((s) => s.alert.code)).toEqual(['backup_storage_unreadable'])
    // The failing list job is the same story: no second alert, however long it lasts.
    await refreshAndWatch()
    await refreshAndWatch()
    expect(await openCodes()).toEqual(['backup_storage_unreadable'])
  })

  it.each([
    'helper refused (failed): restic could not read the repository',
    "helper refused (failed): restic's snapshot list is not readable",
  ])('a restic storage: %s', async (text) => {
    storageReadable = false
    storageError = text
    await refreshAndWatch()
    expect(await openCodes()).toEqual(['backup_storage_unreadable'])
  })

  it('a job ExponetDB runs by itself that does not succeed any more', async () => {
    archiveReadable = false
    helperRuns = false
    await refreshAndWatch()
    // The agent answered that its helper is gone: not a word about the storage.
    expect(await openCodes()).toEqual([])
    await refreshAndWatch()
    expect(new Set(await openCodes())).toEqual(new Set(['capability_failing']))
  })

  it('a list whose first page is read and whose second never is', async () => {
    laterPages = false
    await refreshAndWatch()
    expect(await openCodes()).toEqual([])
    await refreshAndWatch()
    expect(await openCodes()).toEqual(['capability_failing'])
  })

  it('a list that stays incomplete names what is missing: one alert', async () => {
    unreadBackups = 2
    await run('backups.catalog_refresh')
    await drive()
    await watchWith((f) => ({
      ...f,
      repositories: f.repositories.map((r) => ({ ...r, lastCompleteReadMs: f.nowMs - HOUR })),
    }))
    const alerts = await openAlerts()
    expect(alerts.map((a) => a.code)).toEqual(['backup_list_incomplete'])
    expect(alerts[0]?.cause).toContain('entries that the server agent cannot read')
  })

  it('an agent that stops to answer explains what follows from it: one alert', async () => {
    await watchWith((f) => ({ ...minutesLater(f, 20), operations: NOTHING_WAITS }))
    expect(await openCodes()).toEqual(['node_unreachable'])
  })

  it('a request nobody works on, although every process runs', async () => {
    // The registry fixture leaves operations of a kind no worker has: queued for good.
    await watchWith((f) => ({
      ...minutesLater(f, 20),
      nodes: [],
      repositories: [],
    }))
    expect(await openCodes()).toEqual(['operations_stuck'])
  })

  it('a change log that can no longer be archived, although the server answers', async () => {
    archiveFails = { since: Date.now() }
    await refreshAndWatch()
    expect((await openAlerts()).map((a) => [a.code, a.severity])).toEqual([
      ['wal_archive_failing', 'warning'],
    ])
    await refreshAndWatch()
    const [alert, ...more] = await openAlerts()
    expect(more).toEqual([])
    expect(alert).toMatchObject({ code: 'wal_archive_failing', severity: 'critical' })
    expect(alert?.consequence).toContain('until its disk is full')
    expect((await deliver()).map((s) => s.event)).toEqual(['alert.opened', 'alert.escalated'])
  })

  it('a database that no longer answers, or not as it should', async () => {
    // Observed only, so it can be sampled without its cluster.
    const targetId = await placeTarget(db, world, 'prod', undefined, 'observed')
    const endpoint = { endpointId: newId('end', Date.now()), kind: 'private', label: '' } as const
    const read = { status: 'ok', durationMs: 2 } as const
    const works = { ...endpoint, connect: { ok: true }, simple: read, extended: read } as const
    const refused = {
      ...endpoint,
      connect: { ok: false, code: 'TARGET_UNAVAILABLE', reason: 'connection_refused' },
    } as const
    /** What the sampler stores of these answers (packages/diagnostics health.ts). */
    const sampleWith = async (
      endpoints: HealthSample['endpoints'],
      reads: Partial<HealthSample> = {},
    ) => {
      const observedAt = new Date().toISOString()
      const result = reduceHealth({
        lifecycle: 'registered',
        endpoints,
        diagnosticEndpointId: null,
        identity: { status: 'not_run' },
        settings: { status: 'not_run' },
        activity: { status: 'not_run' },
        observedAt,
        ...reads,
      })
      const values = [
        targetId,
        result.state,
        JSON.stringify(result.conditions),
        JSON.stringify(result.probes),
        observedAt,
      ]
      await worker().query(
        'test.status',
        `INSERT INTO observation.target_status (target_id, state, conditions, probes, observed_at)
         VALUES ($1, $2, $3, $4, least($5::timestamptz, clock_timestamp()))
         ON CONFLICT (target_id) DO UPDATE SET state = EXCLUDED.state, conditions = EXCLUDED.conditions,
           probes = EXCLUDED.probes, observed_at = EXCLUDED.observed_at`,
        values,
      )
      await worker().query(
        'test.sample',
        `INSERT INTO observation.health_samples (sample_id, target_id, state, conditions, probes, observed_at)
         VALUES ($6, $1, $2, $3, $4, least($5::timestamptz, clock_timestamp()))`,
        [...values, newId('smp', Date.now())],
      )
    }
    const sample = (...endpoints: HealthSample['endpoints'][number][]) => sampleWith(endpoints)
    /** What the watch makes of the samples so far. */
    const facts = async () => {
      const { databases } = await readWatchFacts(worker(), {
        watchingSinceMs: 0,
        processNowMs: () => Date.now(),
        tasks: [],
      })
      expect(databases).toHaveLength(1)
      const [d] = databases
      if (d === undefined) throw new Error('no database')
      return { ...d, shown: Object.keys(d.sinceMs) }
    }
    /** The same samples, three minutes longer. */
    const lasting = () =>
      watchWith((f) => ({
        ...f,
        operations: NOTHING_WAITS,
        databases: f.databases.map((d) => ({
          ...d,
          sinceMs: Object.fromEntries(
            Object.entries(d.sinceMs).map(([problem, at]) => [problem, at - 180_000]),
          ),
        })),
      }))

    await sample(refused)
    await sample(works)
    await lasting()
    expect(await openCodes()).toEqual([])
    const before = Date.now()
    await sample(refused)
    const between = Date.now()
    await sample(refused)
    // Since the first failure after the last good sample, not since an older one.
    const gone = await facts()
    expect(gone.shown).toEqual(['away'])
    expect(gone.unjudged).toEqual(expect.arrayContaining(['login', 'certificate']))
    expect(gone.sinceMs.away).toBeGreaterThanOrEqual(before - 1000)
    expect(gone.sinceMs.away).toBeLessThanOrEqual(between)
    await watchWith()
    expect(await openCodes()).toEqual([])
    await lasting()
    const [alert, ...more] = await openAlerts()
    expect(more).toEqual([])
    expect(alert).toMatchObject({ code: 'database_unreachable', severity: 'critical' })
    expect(alert?.cause).toContain('no connection comes about')
    expect((await deliver()).map((s) => s.alert.code)).toEqual(['database_unreachable'])

    // One address of two: the database runs, and what goes through that address fails.
    await sample(works, { ...refused, endpointId: newId('end', Date.now() + 1) })
    await lasting()
    expect((await openAlerts()).some((a) => a.cause.includes('while another one can'))).toBe(true)

    // The limits of the server, and what a later sample can no longer tell of them.
    const reads = (clientBackends: number, xidAge: number): Partial<HealthSample> => ({
      diagnosticEndpointId: endpoint.endpointId,
      identity: { status: 'match' },
      settings: { status: 'ok', value: { usableSlots: 100 } as CapacitySettings },
      activity: {
        status: 'ok',
        value: {
          clientBackends,
          xidAge,
          plaintextRemote: 0,
          counts: { stalled: 0, idleInTransactionLong: 0, longRunning: 0, lockWaits: 0 },
        } as unknown as ActivitySummary,
      },
    })
    await sampleWith([works], reads(10, 1_300_000_000))
    const old = await facts()
    expect(old.shown).toEqual(['transactions'])
    expect(old.unjudged).toEqual([])
    // Each problem has its own beginning: that one lasts, this one only just came.
    const now = Date.now()
    await sampleWith([works], reads(95, 1_300_000_000))
    const both = await facts()
    expect(both.shown.sort()).toEqual(['connections', 'transactions'])
    expect(both.sinceMs.transactions).toBe(old.sinceMs.transactions)
    expect(both.sinceMs.connections).toBeGreaterThanOrEqual(now - 1000)
    const unread = { status: 'failed', errorClass: 'target_sql_error' } as const
    await sampleWith([works], { ...reads(95, 0), activity: unread })
    expect(await facts()).toMatchObject({
      shown: ['unread'],
      unjudged: ['connections', 'transactions'],
    })
    await sample(refused)
    expect((await facts()).shown).toEqual(['away'])
    expect((await facts()).unjudged).toEqual(expect.arrayContaining(['replaced', 'connections']))

    // Why it is away has a beginning of its own too.
    const login = { ok: false, code: 'TARGET_CREDENTIAL_INVALID', reason: 'auth_failed' } as const
    await sample({ ...endpoint, connect: login })
    const locked = await facts()
    expect(locked.shown).toEqual(['login'])
    expect(locked.unjudged).toEqual(expect.arrayContaining(['away', 'certificate']))
    expect(locked.sinceMs.login).toBeGreaterThanOrEqual(now)
    // One address refuses the login, another one does not answer at all: it is away.
    const hangs = { ...works, simple: { status: 'timeout', durationMs: 5000 } } as const
    await sample({ ...endpoint, connect: login }, hangs)
    expect((await facts()).shown).toEqual(['away'])

    // Only slow is no alert, an extended protocol that fails is one.
    await sampleWith([{ ...works, extended: { status: 'ok', durationMs: 900 } }], reads(1, 1))
    expect(await facts()).toMatchObject({ shown: [], unjudged: [] })
    const timeout = { status: 'timeout', durationMs: 5000 } as const
    await sampleWith([{ ...works, extended: timeout }], reads(1, 1))
    expect((await facts()).shown).toEqual(['partial'])

    // The other reads fail for the same reason: one alert.
    await sampleWith([{ ...works, extended: timeout }], { ...reads(1, 1), activity: unread })
    expect((await facts()).shown).toEqual(['partial'])

    // Another database, or a mark that cannot be read: nothing else is judged behind it.
    const absent = { ...reads(95, 0), identity: { status: 'absent' } } as const
    await sampleWith([works], absent)
    expect((await facts()).shown).toEqual(['replaced'])
    await sampleWith([works], { ...reads(95, 0), identity: { status: 'unreadable' } })
    expect(await facts()).toMatchObject({
      shown: ['unverified'],
      unjudged: expect.arrayContaining(['replaced', 'connections']),
    })
    await sampleWith([works], reads(10, 0))
    expect(await facts()).toMatchObject({ shown: [], unjudged: [] })
    await clearNow()
    expect(await openCodes()).toEqual([])
  })

  it('a change that ended without a clear result and blocks the next ones', async () => {
    const { items } = (await owner.browser.call('GET', '/api/v1/notification-channels')).body
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/notification-channels/${items[0].channelId}/change-plans`,
      { webhookEndpoint: 'https://hooks.storage-lab.net/exdb', secret: 'x'.repeat(40) },
    )
    expect(planned.status, planned.text).toBe(201)
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.status, applied.text).toBe(202)
    // Its check cannot run, and it holds the cluster like a change of a cluster does.
    const undecided = kinds.map(
      (kind): OperationKind =>
        kind.kind === 'notify.channel.change'
          ? {
              kind: kind.kind,
              version: kind.version,
              actionClass: kind.actionClass,
              verifies: true,
              exclusivity: () => [`cluster:${world.clusterId}:config`],
              checkBindings: (plan, options) => kind.checkBindings(plan, options),
              execute: (ctx) => kind.execute(ctx),
              verify: () => Promise.reject(new Error('the target went away')),
              reconcile: (ctx) => kind.reconcile(ctx),
            }
          : kind,
    )
    let last: string | undefined
    for (let i = 0; i < 30 && last !== 'needs_attention'; i++) {
      const r = await processNextOperation(worker(), {
        workerId: newId('prc', Date.now()),
        kinds: new KindRegistry(undecided),
        clock: systemClock,
        admit,
      })
      if (r.status === 'idle') break
      if (r.status === 'done') last = r.operation.state
    }
    expect(last).toBe('needs_attention')
    await watchWith()
    expect(await openCodes()).toEqual([])
    await watchWith((f) => ({
      ...minutesLater(f, 5),
      nodes: [],
      repositories: [],
      operations: { ...NOTHING_WAITS, needPerson: f.operations.needPerson },
    }))
    const [alert, ...more] = await openAlerts()
    expect(more).toEqual([])
    expect(alert).toMatchObject({ code: 'operation_needs_person', severity: 'warning' })
    expect(alert?.nextStep).toContain('Changes, Operations')
    // Somebody looks and says what became of it.
    await owner.reauth()
    await planAndApply(`/api/v1/operations/${applied.body.id}/force-release`, {
      outcome: 'applied',
      reason: 'The channel has its new secret; checked by hand.',
    })
    await clearNow()
    expect(await openCodes()).toEqual([])
  })

  it('a filling disk rises to critical in the same alert, and both are announced', async () => {
    await node.heartbeat({ usedPercent: 92 })
    await run('self.watch')
    await node.heartbeat({ usedPercent: 97 })
    await run('self.watch')
    expect((await openAlerts()).map((a) => [a.code, a.severity])).toEqual([
      ['disk_filling', 'critical'],
    ])
    expect((await deliver()).map((s) => s.event)).toEqual(['alert.opened', 'alert.escalated'])
  })
})

describe('no false alarm', () => {
  it('a watch that only just began does not call a silent part gone', async () => {
    const later = 20 * 60_000
    await watchWith((f) => ({
      ...f,
      nowMs: f.nowMs + later,
      watchingSinceMs: f.nowMs + later - 30_000,
    }))
    expect(await openCodes()).toEqual([])
  })

  it('an alert that cannot be judged neither ends nor is announced again', async () => {
    node.refusing = 'journal_corrupt'
    await refreshAndWatch()
    await deliver()
    const silent = (f: WatchFacts): WatchFacts => ({
      ...f,
      nodes: f.nodes.map((n) => ({ ...n, lastHeartbeatMs: f.nowMs - 3 * 60_000 })),
      gateway: { lastSeenMs: f.nowMs, liveSinceMs: 0, crashes: 0 },
    })
    await watchWith(silent)
    await watchWith(silent)
    expect((await openCodes()).toSorted()).toEqual(['node_refuses_jobs', 'node_unreachable'])
    expect((await deliver()).map((s) => s.alert.code)).toEqual(['node_unreachable'])
  })
})

describe('a job that did not get through', () => {
  it('says nothing about the storage it was to read', async () => {
    node.refusing = 'expired'
    await refreshAndWatch()
    expect(await openCodes()).toEqual([])
    // Again and again it is told as what it is: the job, and the cluster it is about.
    await refreshAndWatch()
    expect(new Set(await openCodes())).toEqual(new Set(['capability_failing']))
  })
})

const condition = (
  key: string,
  severity: WatchCondition['severity'] = 'critical',
): WatchCondition => ({
  code: 'operations_stuck',
  key,
  severity,
  subject: { kind: 'installation' },
  title: `ExponetDB does not work on its requests (${key}).`,
  cause: 'A request waits for a worker.',
  consequence: 'Nothing that was asked for starts.',
  nextStep: 'Look at the worker.',
})
const raise = (...conditions: WatchCondition[]) =>
  applyAlertEvaluation(worker(), systemClock, { conditions, undecided: new Set() })

describe('the alarm path', () => {
  it('gives a receiver that does not answer one attempt per run', async () => {
    // Three rounds, so three messages.
    await raise(condition('one'))
    await raise(condition('one'), condition('two'))
    await raise(condition('one'), condition('two'), condition('three'))
    const run = await attemptDueDeliveries(worker(), keyring, {
      mail: noMail,
      clock: systemClock,
      timeoutMs: 100,
      fetch: (_url, init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    })
    expect(run).toMatchObject({ attempted: 1, failed: 1, sent: 0 })
    // The receiver is back: the first of the other two gets through, so the one that failed follows.
    expect(await deliver()).toHaveLength(3)
  })

  it('still sends what is due when an abandoned delivery cannot be audited', async () => {
    await raise(condition('one'))
    const store = worker()
    const unaudited = new Proxy(store, {
      get(target, property) {
        if (property !== 'transaction') {
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        }
        return (name: string, fn: never) =>
          name === 'registry.notify.abandon'
            ? Promise.reject(new Error('the audit chain cannot be written'))
            : target.transaction(name, fn)
      },
    })
    const sent: string[] = []
    await expect(
      attemptDueDeliveries(unaudited, keyring, {
        mail: noMail,
        clock: systemClock,
        fetch: async (_url, init) => {
          sent.push(String(init.body))
          return { status: 204 }
        },
      }),
    ).rejects.toThrow('the audit chain cannot be written')
    expect(sent).toHaveLength(1)
  })

  it('shows characters that hide or turn text in a name, also to the outside', async () => {
    const turned = `The server a${String.fromCodePoint(0x202e)}b${String.fromCodePoint(10)}c is gone.`
    await raise({ ...condition('one'), title: turned })
    const [message] = await deliver()
    expect(message?.text).toContain('The server a<U+202E>b<U+000A>c is gone.')
  })

  it('takes only a finished check of the whole audit log as proof that it is sound', async () => {
    const full = 'audit.verify_full'
    const process = newId('prc', Date.now())
    const facts = async () =>
      (
        await readWatchFacts(worker(), {
          watchingSinceMs: 0,
          processNowMs: () => Date.now(),
          tasks: [],
        })
      ).audit
    const check = async (outcome: 'succeeded' | 'failed', reason: string | null) => {
      expect(await claimDueTask(worker(), process, [full], 60)).toBe(full)
      return () => finishTask(worker(), full, process, outcome, reason, 0)
    }
    await registerTasks(worker(), [full])
    await (await check('succeeded', null))()
    await raise({ ...condition(AUDIT_BROKEN_KEY), code: 'maintenance_failing' })
    // The check before the alert proves nothing, nor does one that only started.
    expect(await facts()).toEqual({ broken: false, provenSince: false })
    const finish = await check('succeeded', null)
    expect(await facts()).toEqual({ broken: false, provenSince: false })
    await finish()
    expect(await facts()).toEqual({ broken: false, provenSince: true })
    await (await check('failed', 'hash_mismatch'))()
    expect(await facts()).toEqual({ broken: true, provenSince: false })
    await (await check('failed', 'task_failed'))()
    expect(await facts()).toEqual({ broken: false, provenSince: false })
    await (await check('succeeded', null))()
  })

  it('reads the storages while a long operation runs', async () => {
    let release: () => void = () => undefined
    const long = new Promise<void>((resolve) => {
      release = resolve
    })
    // The registry fixture's queued operations stand for a backup of hours: they wait in checkBindings.
    const slow = {
      kind: 'registry.test',
      version: 1,
      actionClass: 'low',
      verifies: false,
      exclusivity: () => [],
      checkBindings: () => long.then(() => []),
    } as unknown as OperationKind
    const loop = operationsLoop(
      {
        store: worker(),
        processId: newId('prc', Date.now()),
        readiness: { latest: () => ({ checks: [] }) },
      } as unknown as RoleServices,
      { ...runtime, metrics: new MetricsRegistry() },
      [slow, ...kinds],
      admit,
      50,
    )
    const read = async () =>
      (
        await worker().query(
          'test.reconciliations',
          'SELECT count(*)::int AS n FROM backups.reconciliations',
        )
      ).rows[0]?.int('n') ?? 0
    const before = await read()
    loop.start()
    try {
      await run('backups.catalog_refresh')
      await expect.poll(read, { timeout: 10_000 }).toBeGreaterThan(before)
    } finally {
      release()
      await loop.stop()
    }
  }, 40_000)

  it('goes on while another background task hangs', async () => {
    let release: () => void = () => undefined
    const hanging = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined)
    })
    // Everything ExponetDB looks at hangs, but for the health of the databases.
    const observation = new Proxy({} as ObservationTasks, {
      get: (_, task) => () => (task === 'sampleHealth' ? Promise.resolve(undefined) : hanging),
    })
    const loop = maintenanceLoop(
      {
        store: worker(),
        runtime: { ...runtime, metrics: new MetricsRegistry() },
        keyring,
        installationId: db.installationId,
        exporter: undefined,
        state: {},
        observation,
      } as unknown as Parameters<typeof maintenanceLoop>[0],
      newId('prc', Date.now()),
      50,
    )
    const finished = async () => {
      const states = await taskStates(worker())
      return states.filter((t) => t.lastFinishedAt !== null)
    }
    loop.start()
    try {
      await expect
        .poll(async () => (await finished()).map((t) => t.task), { timeout: 20_000 })
        .toEqual(expect.arrayContaining(['self.watch', 'notify.deliver', 'health.sample']))
      // Its first round begins to settle, and leaves that for whichever worker takes the next.
      const watch = (await finished()).find((t) => t.task === 'self.watch')
      expect(watch?.lastReason).toMatch(/^watching_since_\d{13}$/)
      expect((await finished()).map((t) => t.task)).not.toContain('backups.catalog_refresh')
    } finally {
      release()
      await loop.stop()
    }
  }, 40_000)

  it('goes on while the look at the databases hangs, for example at one that never answers', async () => {
    const alarm = ['self.watch', 'notify.deliver', 'notify.heartbeat']
    let looks = 0
    let release: () => void = () => undefined
    const hanging = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined)
    })
    const observation = new Proxy({} as ObservationTasks, {
      get: (_, task) => () => {
        if (task !== 'sampleHealth') return Promise.resolve(undefined)
        looks++
        return hanging
      },
    })
    const loop = maintenanceLoop(
      {
        store: worker(),
        runtime: { ...runtime, metrics: new MetricsRegistry() },
        keyring,
        installationId: db.installationId,
        exporter: undefined,
        state: {},
        observation,
      } as unknown as Parameters<typeof maintenanceLoop>[0],
      newId('prc', Date.now()),
      50,
    )
    const dueNow = (tasks: readonly string[]) =>
      worker().query(
        'test.due',
        'UPDATE control.maintenance_tasks SET next_run_at = clock_timestamp() WHERE task = ANY ($1::text[])',
        [tasks],
      )
    loop.start()
    try {
      await expect
        .poll(
          async () => {
            await dueNow(['health.sample'])
            return looks
          },
          { timeout: 10_000 },
        )
        .toBe(1)
      // Two rounds of each, begun after the look began to hang.
      for (let round = 0; round < 2; round++) {
        const since = await databaseNowMs(worker())
        await dueNow(alarm)
        await expect
          .poll(
            async () =>
              (await taskStates(worker()))
                .filter((t) => (t.lastFinishedAt?.getTime() ?? 0) > since)
                .map((t) => t.task),
            { timeout: 10_000 },
          )
          .toEqual(expect.arrayContaining(alarm))
      }
      expect(looks).toBe(1)
    } finally {
      release()
      await loop.stop()
    }
  }, 40_000)

  it('tells a faulty alert as such, beside every other one of the round', async () => {
    const broken = { ...condition('broken'), code: 'disk_filling', cause: undefined }
    const faults = [
      broken,
      { ...condition('empty'), title: ' ' },
      { ...condition('k'.repeat(300)) },
      { ...condition('nul'), code: 'clock_skewed', key: 'a\u0000b' },
      { ...condition('subject'), subject: { kind: 'cluster', id: 'undefined' } },
      { ...condition('severity'), severity: 'grave' },
      undefined,
    ] as unknown as WatchCondition[]
    const round = await raise(...faults, condition('good'))
    expect(round).toMatchObject({ opened: 8, faulty: { length: 7 } })
    const alerts = await openAlerts()
    expect(alerts.some((a) => a.title === condition('good').title)).toBe(true)
    const told = alerts.find((a) => a.code === 'disk_filling')
    expect(told).toMatchObject({
      severity: 'critical',
      title: 'ExponetDB found a problem (disk_filling) but cannot describe it.',
    })
    expect(told?.cause).toContain('The text of this alert is faulty')
    expect((await deliver()).map((s) => s.event)).toEqual(['alert.summary'])
    // It stays one alert while the fault lasts, and the others still end.
    expect(await raise(...faults)).toMatchObject({ opened: 0, resolved: 0 })
    await clearNow()
    expect(await openCodes()).toEqual([])
  })

  it('reaches the outside within five minutes, whatever moment a failure begins', () => {
    const interval = (name: string) =>
      WORKER_TASKS.find((t) => t.name === name)?.intervalSeconds ?? Number.NaN
    // Each task starts up to one poll of the loop (5 s) late; the job itself takes seconds.
    const job = 10
    expect(
      interval('backups.catalog_refresh') +
        interval('self.watch') +
        interval('notify.deliver') +
        3 * 5 +
        job,
    ).toBeLessThanOrEqual(300)
  })

  it('shows the alerts to the people who manage the installation, with the health', async () => {
    storageReadable = false
    await refreshAndWatch()
    const [alert] = await openAlerts()
    for (const words of [alert?.cause, alert?.consequence, alert?.nextStep]) {
      expect(words?.length).toBeGreaterThan(20)
    }
  })

  it('calls itself alive only while the watch and the delivery work', async () => {
    const process = newId('prc', Date.now())
    const ran = async (task: string, outcome: 'succeeded' | 'failed' | 'skipped') => {
      await db.asSuperuser((c) =>
        c.query('UPDATE control.maintenance_tasks SET next_run_at = now() WHERE task = $1', [task]),
      )
      expect(await claimDueTask(worker(), process, [task], 60)).toBe(task)
      await finishTask(worker(), task, process, outcome, outcome === 'succeeded' ? null : 'test', 0)
    }
    await registerTasks(worker(), ['self.watch', 'notify.deliver'])
    await ran('notify.deliver', 'succeeded')
    // A watch that settles after a gap ends as skipped, with the end of the gap: it still works.
    await ran('self.watch', 'skipped')
    expect(await alarmPathWorks(worker())).toBe(true)
    await ran('notify.deliver', 'failed')
    expect(await alarmPathWorks(worker())).toBe(false)
    await ran('notify.deliver', 'succeeded')
    expect(await alarmPathWorks(worker())).toBe(true)
    // It hangs: nothing finished for more than two minutes.
    await db.asSuperuser((c) =>
      c.query(
        `UPDATE control.maintenance_tasks SET last_finished_at = now() - interval '121 seconds'
          WHERE task = 'self.watch'`,
      ),
    )
    expect(await alarmPathWorks(worker())).toBe(false)
  })
})

describe('fewer and better messages', () => {
  const at = (iso: string) => ({ ...systemClock, nowMs: () => Date.parse(iso) })
  const NIGHT = at('2027-01-05T02:00:00Z')
  const MORNING = at('2027-01-05T06:00:00Z')
  const round = (clock: typeof systemClock, ...conditions: WatchCondition[]) =>
    applyAlertEvaluation(worker(), clock, { conditions, undecided: new Set() }, { clearSeconds: 0 })
  /** Every alert as if it had been quiet for so long. */
  const quietFor = (seconds: number) =>
    db.asSuperuser((c) =>
      c.query(
        `UPDATE notify.alerts SET clear_since = clear_since - make_interval(secs => $1)
          WHERE clear_since IS NOT NULL AND state = 'open'`,
        [seconds],
      ),
    )

  async function setQuietHours(quietHours: unknown) {
    const list = await owner.browser.call('GET', '/api/v1/notification-channels')
    const [channel] = list.body.items
    await owner.reauth()
    const path = `/api/v1/notification-channels/${channel.channelId}/change-plans`
    await planAndApply(path, { quietHours })
    await deliver()
    const after = await owner.browser.call('GET', '/api/v1/notification-channels')
    expect(after.body.items[0].quietHours).toEqual(quietHours)
    return path
  }

  it('tells what began in one round as one message, critical first', async () => {
    await raise(condition('low', 'warning'), condition('high'))
    const [message, ...more] = await deliver()
    expect(more).toEqual([])
    expect(message).toMatchObject({ event: 'alert.summary', critical: 1, warnings: 1, over: 0 })
    expect(message?.text).toMatch(
      /^Critical, since \d{4}-\d\d-\d\d \d\d:\d\d UTC: .*\(high\).*Next step: .*\n\nWarning, since .*\(low\)/,
    )
  })

  it('stays within the size of a message with many long alerts', async () => {
    const texts = ['"ä', '"', 'ä', '漢', '\u{1F525}', '\u{202E}', '\\']
    const long = Array.from({ length: 30 }, (_, n) => {
      const text = (texts[n % texts.length] ?? '').repeat(900)
      return {
        ...condition(`long-${n}`),
        title: `${n} ${text}`,
        cause: text,
        consequence: text,
        nextStep: text,
      }
    })
    await raise(...long)
    const [message, ...more] = await deliver()
    expect(more).toEqual([])
    expect(message?.text).toMatch(/And \d+ more, in the Web App\.$/)
    // Their end is stored too, and a reminder of all of them is sent.
    expect(await remindOfAlerts(worker(), systemClock, { afterSeconds: [0, 0, 0] })).toBe(30)
    expect((await deliver())[0]?.text).toMatch(/acknowledge it in the Web App/)
    await round(systemClock)
    expect((await round(systemClock)).resolved).toBe(30)
    expect(await deliver()).toHaveLength(1)
  })

  it('keeps warnings back in quiet hours and tells them together at the end', async () => {
    const path = await setQuietHours({ from: '22:00', to: '06:30', timeZone: 'Europe/Berlin' })
    const night = [condition('a', 'warning'), condition('b', 'warning')]
    await round(NIGHT, ...night)
    expect(await deliver()).toEqual([])
    // People who look into the Web App see them at once.
    expect(await openCodes()).toHaveLength(2)
    // One of them ends in the same night.
    await round(NIGHT, condition('a', 'warning'))
    await round(NIGHT, condition('a', 'warning'))
    expect(await deliver()).toEqual([])
    // 07:00 in Berlin.
    await round(MORNING, condition('a', 'warning'))
    const [message, ...more] = await deliver()
    expect(more).toEqual([])
    expect(message).toMatchObject({ event: 'alert.summary', critical: 0, warnings: 1, over: 1 })
    expect(message?.text).toMatch(/\(a\)[\s\S]*Began .* and over since .*\(b\)/)
    await round(MORNING, condition('a', 'warning'))
    expect(await deliver()).toEqual([])

    // A critical alert goes out at night, with what waited, and so does its end.
    await round(NIGHT, condition('a', 'warning'), condition('c', 'warning'))
    expect(await deliver()).toEqual([])
    await round(NIGHT, condition('a', 'warning'), condition('c', 'warning'), condition('d'))
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.summary'])
    await round(NIGHT, condition('a', 'warning'), condition('c', 'warning'))
    await round(NIGHT, condition('a', 'warning'), condition('c', 'warning'))
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.resolved'])
    // A warning that rises is critical.
    await round(NIGHT, condition('a'), condition('c', 'warning'))
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.escalated'])

    await owner.reauth()
    const refused = await owner.browser.call('POST', path, {
      quietHours: { from: '22:00', to: '06:00', timeZone: 'Europe/Nowhere' },
    })
    expect(refused.status, refused.text).toBe(422)
    await setQuietHours(null)
  })

  it('tells a rise to critical also when the reminders run in the same moment', async () => {
    const quiet = (timeZone: string) => ({ from: '22:00', to: '06:30', timeZone })
    await setQuietHours(quiet('Europe/Berlin'))
    await round(NIGHT, condition('a', 'warning'))
    expect(await deliver()).toEqual([])
    // The night is over. The watch has noted the rise and not told it yet; now the reminders begin.
    let reminded: Promise<number> | undefined
    const pausing = new Proxy(worker(), {
      get(target, property) {
        const value = Reflect.get(target, property)
        if (property !== 'transaction') {
          return typeof value === 'function' ? value.bind(target) : value
        }
        return (name: string, fn: (tx: unknown) => unknown) =>
          target.transaction(
            name,
            (tx) =>
              Promise.resolve(
                fn({
                  query: async (label: string, sql: string, values: never) => {
                    if (label === 'registry.alerts.waiting' && reminded === undefined) {
                      reminded = remindOfAlerts(worker(), MORNING)
                      await new Promise((resolve) => setTimeout(resolve, 300))
                    }
                    return tx.query(label, sql, values)
                  },
                }),
              ) as never,
          )
      },
    })
    await applyAlertEvaluation(pausing, MORNING, {
      conditions: [condition('a')],
      undecided: new Set(),
    })
    expect(await reminded).toBe(0)
    expect((await deliver()).map((m) => m.text)).toEqual([
      expect.stringContaining('ExponetDB does not work on its requests (a).'),
    ])
    const { rows } = await db.asSuperuser((c) =>
      c.query(`SELECT payload -> 'alert' ->> 'severity' AS severity FROM notify.deliveries
                WHERE event = 'alert.opened' ORDER BY created_at DESC LIMIT 1`),
    )
    expect(rows).toEqual([{ severity: 'critical' }])
    await setQuietHours(null)
  })

  it('misses no alert that opens while a channel is being enabled', async () => {
    const [channel] = (await owner.browser.call('GET', '/api/v1/notification-channels')).body.items
    const change = `/api/v1/notification-channels/${channel.channelId}/change-plans`
    await owner.reauth()
    await planAndApply(change, { state: 'disabled' })
    await deliver()
    // The operation waits for a round that has not committed yet, and then sees what it found.
    let enabling: Promise<void> | undefined
    await owner.reauth()
    await worker().transaction('test.round', async (tx) => {
      await tx.query('test.hold', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
        EXDB_LOCK_NAMESPACE,
        lockKey2('control-store/alerts'),
      ])
      enabling = planAndApply(change, { state: 'enabled' })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const { rows } = await tx.query(
        'test.state',
        'SELECT state FROM notify.channels WHERE channel_id = $1',
        [channel.channelId],
      )
      expect(rows[0]?.text('state')).toBe('disabled')
    })
    await enabling
    await raise(condition('meanwhile'))
    expect((await deliver()).map((m) => m.event)).toEqual([
      'notify.channel_changed',
      'alert.opened',
    ])
  })

  it('tells a channel that is enabled again what is open', async () => {
    const path = await setQuietHours({ from: '22:00', to: '06:30', timeZone: 'Europe/Berlin' })
    await round(NIGHT, condition('a', 'warning'))
    await owner.reauth()
    await planAndApply(path, { state: 'disabled' })
    await round(MORNING, condition('a', 'warning'), condition('b', 'warning'))
    expect((await deliver()).map((m) => m.event)).toEqual(['notify.channel_changed'])
    await owner.reauth()
    await planAndApply(path, { state: 'enabled', quietHours: null })
    await round(MORNING, condition('a', 'warning'), condition('b', 'warning'))
    const [changed, summary, ...more] = await deliver()
    expect(more).toEqual([])
    expect(changed).toMatchObject({
      event: 'notify.channel_changed',
      quietHours: 'none',
      quietHoursBefore: '22:00 to 06:30 (Europe/Berlin)',
    })
    expect(summary).toMatchObject({ event: 'alert.summary', warnings: 2 })
  })

  it('an alert that comes and goes stays open for longer instead of ringing each time', async () => {
    const flapping = condition('flapping')
    const events = async () => (await deliver()).map((m) => m.event)
    await raise(flapping)
    await raise()
    await quietFor(121)
    await raise()
    expect(await events()).toEqual(['alert.opened', 'alert.resolved'])
    // The second time within a day: 10 minutes.
    await raise(flapping)
    await raise()
    await quietFor(121)
    await raise()
    expect(await events()).toEqual(['alert.opened'])
    // It is back: the same alert, nobody is told again.
    await raise(flapping)
    expect(await events()).toEqual([])
    await raise()
    await quietFor(601)
    await raise()
    expect(await events()).toEqual(['alert.resolved'])
  })

  it('reminds of a critical alert until somebody acknowledges it', async () => {
    const remind = (...afterSeconds: [number, number, number]) =>
      remindOfAlerts(worker(), systemClock, { afterSeconds })
    await raise(condition('open'), condition('low', 'warning'))
    await deliver()
    expect(await remindOfAlerts(worker(), systemClock)).toBe(0)
    expect(await remind(0, 3600, 3600)).toBe(1)
    const [reminder, ...more] = await deliver()
    expect(more).toEqual([])
    expect(reminder?.event).toBe('alert.reminder')
    expect(reminder?.text).toMatch(
      /^Nobody has acknowledged this since it began or came back\..*Next step: .*acknowledge it/,
    )
    // The next one is due only after its own pause.
    expect(await remind(0, 3600, 3600)).toBe(0)
    expect(await remind(3600, 0, 3600)).toBe(1)
    await deliver()

    const inbox = await owner.browser.call('GET', '/api/v1/me/notifications')
    const mine = inbox.body.items.find(
      (n: { kind: string; subject: { alert?: { title: string } } }) =>
        n.kind === 'installation.alert' && n.subject.alert?.title.includes('(open)'),
    )
    const acknowledged = await owner.browser.call(
      'POST',
      `/api/v1/me/notifications/${mine.notificationId}/acknowledge`,
      {},
    )
    expect(acknowledged.status, acknowledged.text).toBe(200)
    expect(await remind(0, 0, 0)).toBe(0)
  })

  it('reminds again when an acknowledged alert was gone and comes back', async () => {
    const back = condition('back')
    const acknowledge = async () => {
      const { body } = await owner.browser.call('GET', '/api/v1/me/notifications')
      const mine = body.items.filter(
        (n: { kind: string; subject: { alert?: { title: string } } }) =>
          n.kind === 'installation.alert' && n.subject.alert?.title.includes('(back)'),
      )
      for (const n of mine) {
        const path = `/api/v1/me/notifications/${n.notificationId}/acknowledge`
        expect((await owner.browser.call('POST', path, {})).status).toBe(200)
      }
      return mine.length
    }
    const remind = () => remindOfAlerts(worker(), systemClock, { afterSeconds: [0, 0, 0] })
    // The second opening within a day: its all-clear takes ten minutes.
    await round(systemClock, back)
    await round(systemClock)
    await round(systemClock)
    await raise(back)
    await deliver()
    expect(await acknowledge()).toBe(2)
    expect(await remind()).toBe(0)
    // Gone for seconds: the same story.
    await raise()
    await raise(back)
    expect(await remind()).toBe(0)
    expect(await acknowledge()).toBe(0)
    /** As if the last message about it had gone out so long ago. */
    const toldAgo = (minutes: number) =>
      db.asSuperuser((c) =>
        c.query(
          `UPDATE notify.alerts SET reminded_at = clock_timestamp() - make_interval(mins => $1)
            WHERE state = 'open'`,
          [minutes],
        ),
      )
    // Gone for minutes: something new to acknowledge, and a message.
    await toldAgo(61)
    await raise()
    await quietFor(130)
    await raise(back)
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.opened'])
    expect(await remindOfAlerts(worker(), systemClock)).toBe(0)
    expect(await remind()).toBe(1)
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.reminder'])
    expect(await acknowledge()).toBe(1)
    expect(await remind()).toBe(0)
    // Again within the hour: the reminder at its end tells it.
    await toldAgo(50)
    await raise()
    await quietFor(130)
    await raise(back)
    expect(await deliver()).toEqual([])
    expect(await remindOfAlerts(worker(), systemClock)).toBe(0)
    await toldAgo(61)
    expect(await remindOfAlerts(worker(), systemClock)).toBe(1)
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.reminder'])
    expect(await acknowledge()).toBe(1)
    // The same when rounds in between could not judge it, or it was away once more after them.
    const unjudged = () =>
      applyAlertEvaluation(worker(), systemClock, {
        conditions: [],
        undecided: new Set(['back']),
      })
    await toldAgo(61)
    await raise()
    await quietFor(130)
    await unjudged()
    await raise()
    await unjudged()
    expect(await remind()).toBe(0)
    await raise(back)
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.opened'])
    // A gap in the watch is no absence.
    expect(await acknowledge()).toBe(1)
    await toldAgo(61)
    await raise()
    await quietFor(130)
    const watchingSinceMs = Date.now()
    await applyAlertEvaluation(
      worker(),
      systemClock,
      { conditions: [back], undecided: new Set() },
      { watchingSinceMs },
    )
    expect(await deliver()).toEqual([])
    expect(await remind()).toBe(0)
    await raise()
    await quietFor(130)
    await raise(back)
    await deliver()
    // But an absence the watch had seen before the gap is not forgotten.
    expect(await acknowledge()).toBe(1)
    await toldAgo(61)
    await raise()
    await quietFor(130)
    await raise()
    await applyAlertEvaluation(
      worker(),
      systemClock,
      { conditions: [back], undecided: new Set() },
      { watchingSinceMs: Date.now() },
    )
    expect((await deliver()).map((m) => m.event)).toEqual(['alert.opened'])
    // Not seen for minutes, because the watch did not run: nobody is reminded of what may be over.
    await db.asSuperuser((c) =>
      c.query(
        `UPDATE notify.alerts SET seen_at = seen_at - interval '3 minutes' WHERE state = 'open'`,
      ),
    )
    expect(await remind()).toBe(0)
    await applyAlertEvaluation(
      worker(),
      systemClock,
      { conditions: [], undecided: new Set(['back']) },
      { watchingSinceMs },
    )
    expect(await remind()).toBe(0)
    // The watch runs, and only cannot judge it: the reminders go on.
    await unjudged()
    expect(await remind()).toBe(1)
  })

  it('says once a week that all is well, or what is open', async () => {
    const week = 7 * 24 * HOUR
    const later = (ms: number) => ({ ...systemClock, nowMs: () => Date.now() + ms })
    // The week the channel was added in has no message yet.
    expect(await sendWeekly(worker(), later(-week))).toBe(0)
    expect(await sendWeekly(worker(), later(2 * week))).toBe(1)
    expect(await sendWeekly(worker(), later(2 * week))).toBe(0)
    const [well] = await deliver()
    expect(well).toMatchObject({ event: 'notify.weekly', open: 0 })
    expect(well?.text).toMatch(/^All is well: [\s\S]* comes on Monday, \d+ \w+ \d{4}\./)

    await raise(condition('open'))
    await deliver()
    expect(await sendWeekly(worker(), later(3 * week))).toBe(1)
    const [open] = await deliver()
    expect(open).toMatchObject({ event: 'notify.weekly', open: 1 })
    expect(open?.text).toMatch(/1 alert is open \(as of .* UTC\):/)
    expect(open?.text).toContain('Critical: ExponetDB does not work on its requests (open).')
  })

  it('finds a channel that broke while nothing was sent: the weekly message fails on it', async () => {
    const channels = '/api/v1/notification-channels'
    await planAndApply(channels, {
      kind: 'email',
      name: 'mail',
      mail: {
        smtpHost: 'smtp.storage-lab.net',
        smtpPort: 465,
        username: 'alerts',
        password: 'p'.repeat(12),
        from: 'alerts@storage-lab.net',
        to: ['on-call@storage-lab.net'],
      },
    })
    let revoked = false
    const mails: string[] = []
    /** One run of the delivery; both receivers are stand-ins. */
    const send = async () => {
      const posts: { event: string; alert?: { code: string } }[] = []
      await attemptDueDeliveries(worker(), keyring, {
        clock: systemClock,
        fetch: async (_url, init) => {
          posts.push(JSON.parse(String(init.body)))
          return { status: 204 }
        },
        mail: async (_server, message) => {
          if (revoked) throw new MailRefused('mail_login')
          mails.push(message.text)
          return { refused: [] } as never
        },
      })
      return posts
    }
    await send()
    expect(mails).toHaveLength(1)

    // The key is revoked. Nothing is sent, so nothing can be known.
    revoked = true
    await run('self.watch')
    expect(await openCodes()).toEqual([])

    // Every message channel gets the weekly message, and the one that is broken shows.
    const weeks = { ...systemClock, nowMs: () => Date.now() + 5 * 7 * 24 * HOUR }
    expect(await sendWeekly(worker(), weeks)).toBe(2)
    expect((await send()).map((m) => m.event)).toEqual(['notify.weekly'])
    // The next logins, after the pauses the mail server is given: under four minutes in all.
    for (const seconds of [65, 125]) {
      await run('self.watch')
      expect(await openCodes()).toEqual([])
      await db.asSuperuser(async (c) => {
        await c.query(
          `UPDATE notify.channel_health
              SET last_attempt_at = last_attempt_at - make_interval(secs => $1),
                  counted_at = counted_at - make_interval(secs => $1),
                  failing_since = failing_since - make_interval(secs => $1)
            WHERE failures > 0`,
          [seconds],
        )
        await c.query(
          `UPDATE notify.deliveries
              SET next_attempt_at = next_attempt_at - make_interval(secs => $1),
                  last_attempt_at = last_attempt_at - make_interval(secs => $1)
            WHERE status = 'failed'`,
          [seconds],
        )
      })
      await send()
    }
    await run('self.watch')
    const [alert, ...more] = await openAlerts()
    expect(more).toEqual([])
    expect(alert).toMatchObject({ code: 'channel_failing', severity: 'critical' })
    expect(alert?.cause).toContain('the mail server refused the user name or the password')
    // The channel that works tells it.
    expect((await send()).map((m) => [m.event, m.alert?.code])).toEqual([
      ['alert.opened', 'channel_failing'],
    ])
    expect(mails).toHaveLength(1)

    const { items } = (await owner.browser.call('GET', channels)).body
    const { channelId } = items.find((c: { kind: string }) => c.kind === 'email')
    await planAndApply(`${channels}/${channelId}/change-plans`, { state: 'disabled' })
  })
})

describe('when the next backup is due', () => {
  const DAY = 24 * HOUR
  const start = Date.UTC(2026, 0, 15, 1, 0)

  it('follows the policy, else the rhythm seen, and a planned day off is part of it', () => {
    const took = HOUR / 2
    const runs = (starts: readonly number[]) => starts.map((ms) => [ms, ms + took] as const)
    expect(nextBackupDue([], [])).toBeNull()
    expect(nextBackupDue(runs([start]), ['0 1 * * *', '0 3 * * 0'])).toBe(start + DAY + took)
    // A backup that takes hours is not late while it usually still runs.
    expect(nextBackupDue([[start, start + 3 * HOUR]], ['0 1 * * *'])).toBe(start + DAY + 3 * HOUR)
    // Every day but Sunday: the pause of two days is usual.
    const starts = Array.from({ length: 21 }, (_, i) => start - i * DAY)
      .filter((ms) => new Date(ms).getUTCDay() !== 0)
      .slice(0, 15)
    expect(nextBackupDue(runs(starts), [])).toBe(start + 2.5 * DAY + took)
    // One outage of five days does not make five days usual.
    expect(nextBackupDue(runs([0, 1, 2, 7, 8, 9, 10].map((d) => start - d * DAY)), [])).toBe(
      start + 1.25 * DAY + took,
    )
    // Too few backups to see a rhythm.
    expect(nextBackupDue(runs([start, start - DAY]), [])).toBe(start + 8.75 * DAY + took)
  })
})

describe('jobs that ran out unfetched', () => {
  const MIN = 60_000
  const job = (createdMin: number, opensOperation = true) => ({
    createdMs: createdMin * MIN,
    endedMs: (createdMin + 5) * MIN,
    opensOperation,
  })

  it('count when the agent was connected all along, not when the server was away', () => {
    expect(ranOutUnfetched([], null, 0)).toBeNull()
    expect(ranOutUnfetched([job(100)], null, 10 * MIN)).toBe(105 * MIN)
    // It came back after the job was made.
    expect(ranOutUnfetched([job(100), job(95)], null, 104 * MIN)).toBeNull()
    // It finished another job meanwhile.
    expect(ranOutUnfetched([job(100)], 103 * MIN, 10 * MIN)).toBeNull()
  })

  it('do not count when one operation made them during an outage', () => {
    const observing = [job(120, false), job(110, false), job(100)]
    expect(ranOutUnfetched(observing, null, 127 * MIN)).toBeNull()
  })

  it('do not count when two operations that began together ran out apart', () => {
    const apply = { createdMs: 100.5 * MIN, endedMs: 115.5 * MIN, opensOperation: true }
    expect(ranOutUnfetched([apply, job(100)], null, 116 * MIN)).toBeNull()
  })

  it('count for an agent that connects again and again and never fetches', () => {
    // Two refreshes; the newest job counts, also when it does not open its operation.
    const lasting = [job(117, false), job(112), job(105, false), job(100)]
    expect(ranOutUnfetched(lasting, null, 121 * MIN)).toBe(122 * MIN)
  })
})
