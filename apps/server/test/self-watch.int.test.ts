import { registerProcess } from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { type JsonObject, newId, systemClock } from '@exponetdb/kernel'
import { initPki } from '@exponetdb/nodes'
import {
  createLogger,
  evaluateWatch,
  MetricsRegistry,
  silentLogger,
  type WatchFacts,
} from '@exponetdb/observability'
import {
  type DispatchAdmission,
  KindRegistry,
  type OperationKind,
  processNextOperation,
} from '@exponetdb/operations'
import { applyAlertEvaluation, attemptDueDeliveries } from '@exponetdb/registry'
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
import { workerObservation } from '../src/composition/registry.ts'
import type { Runtime } from '../src/composition/runtime.ts'
import { nextBackupDue, readWatchFacts } from '../src/composition/self-watch.ts'
import { WORKER_TASKS } from '../src/composition/worker-tasks.ts'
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
/** Whether the simulated storage and archiver can be read. */
let storageReadable = true
let archiveReadable = true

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

function answer(capability: string): JsonObject | NodeFailure {
  switch (capability) {
    case 'postgres.status@1':
      return POSTGRES_STATUS
    case 'wal.archive_status@1':
      return archiveReadable
        ? {
            archiveMode: 'on',
            archivedCount: 9,
            failedCount: 0,
            lastArchivedWal: '000000010000000000000009',
            lastArchivedAt: new Date(Date.now() - 60_000).toISOString(),
            lastFailedWal: null,
            lastFailedAt: null,
          }
        : new NodeFailure([], 'the archiver view is not readable')
    case 'backup.list@1':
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
                gapEnds: [],
              },
            ],
            truncated: false,
          }
        : new NodeFailure([], 'helper refused (repository_unreadable): the catalog is not readable')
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
  node = await simulatedNode(db, keyring, world, (capability) => answer(capability))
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
}

/** The same facts some minutes later; ExponetDB's own processes went on. */
function minutesLater(f: WatchFacts, minutes: number): WatchFacts {
  const nowMs = f.nowMs + minutes * 60_000
  const alive = { lastSeenMs: nowMs, liveSinceMs: 0 }
  return { ...f, nowMs, web: alive, gateway: alive }
}

/** Ends what is over: a first round starts the all-clear, a second one finishes it. */
async function clearNow() {
  await watchWith()
  await watchWith()
}

interface Alert {
  readonly code: string
  readonly severity: string
  readonly cause: string
  readonly consequence: string
  readonly nextStep: string
}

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
  archiveReadable = true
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

  it('a job ExponetDB runs by itself that does not succeed any more', async () => {
    archiveReadable = false
    await refreshAndWatch()
    expect(await openCodes()).toEqual([])
    await refreshAndWatch()
    expect(await openCodes()).toEqual(['capability_failing'])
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
      gateway: { lastSeenMs: f.nowMs, liveSinceMs: 0 },
    })
    await watchWith(silent)
    await watchWith(silent)
    expect((await openCodes()).toSorted()).toEqual(['node_refuses_jobs', 'node_unreachable'])
    expect((await deliver()).map((s) => s.alert.code)).toEqual(['node_unreachable'])
  })
})

describe('the alarm path', () => {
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
})

describe('when the next backup is due', () => {
  const DAY = 24 * HOUR
  const start = Date.UTC(2026, 0, 15, 1, 0)

  it('follows the policy, else the rhythm seen, and a planned day off is part of it', () => {
    expect(nextBackupDue([], [])).toBeNull()
    expect(nextBackupDue([start], ['0 1 * * *', '0 3 * * 0'])).toBe(start + DAY)
    // Every day but Sunday: the pause of two days is usual.
    const starts = Array.from({ length: 21 }, (_, i) => start - i * DAY)
      .filter((ms) => new Date(ms).getUTCDay() !== 0)
      .slice(0, 15)
    expect(nextBackupDue(starts, [])).toBe(start + 2.5 * DAY)
    // One outage of five days does not make five days usual.
    expect(
      nextBackupDue(
        [0, 1, 2, 7, 8, 9, 10].map((d) => start - d * DAY),
        [],
      ),
    ).toBe(start + 1.25 * DAY)
    // Too few backups to see a rhythm.
    expect(nextBackupDue([start, start - DAY], [])).toBe(start + 8.75 * DAY)
  })
})
