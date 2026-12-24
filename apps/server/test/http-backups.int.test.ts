import { operationView } from '@exponetdb/application'
import { backupDependencies, maintainDrillFindings, RestoreDrillKind } from '@exponetdb/backups'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { canonicalize, type JsonObject, newId, systemClock } from '@exponetdb/kernel'
import { computePlanHash, sha256Hex } from '@exponetdb/kernel/hash'
import { initPki, nodePolicySubject } from '@exponetdb/nodes'
import { createLogger, MetricsRegistry } from '@exponetdb/observability'
import {
  type DispatchAdmission,
  KindRegistry,
  type OperationKind,
  processNextOperation,
  readPlan,
} from '@exponetdb/operations'
import { registryChains } from '@exponetdb/registry'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  composeAccess,
  POLICY_RULES,
  workerDispatchAdmission,
  workerKinds,
} from '../src/composition/access.ts'
import { workerObservation } from '../src/composition/registry.ts'
import { WORKER_TASKS } from '../src/composition/worker-tasks.ts'
import type { BackupExecutionConfig, ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'
import { createCursorCodec } from '../src/interfaces/mcp/cursor.ts'
import { mcpMetrics } from '../src/interfaces/mcp/edge.ts'
import { createToolHost } from '../src/interfaces/mcp/registry.ts'
import { createRequestStateCodec } from '../src/interfaces/mcp/request-state.ts'
import { createResourceHost } from '../src/interfaces/mcp/resources.ts'
import { mcpGrant } from './support/mcp-grant.ts'
import { McpCaller } from './support/mcp-int-world.ts'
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
 * Wave 9 Part B end to end (ADR-0036 to ADR-0038): the REST API of `serve`,
 * the worker's kinds and dispatch admission as `runWorker` composes them,
 * and a simulated node that answers the backup capabilities and signs what
 * it answers. Real PostgreSQL 17. No engine runs here: the node's answers
 * are fixtures; `packages/backups/test/runbook.lab.test.ts` runs pgBackRest.
 *
 * Installation activation: backups on nonprod, restores into scratch only, the weekly drill.
 */

let db: MigratedTestDatabase
let keyring: Keyring
/** Every line the serve logger wrote (TC-013: a 5xx must say why). */
const logLines: string[] = []
let app: ReturnType<typeof createPublicApp>
let owner: Person
let registry: KindRegistry
let admit: DispatchAdmission
let kinds: readonly OperationKind[]

const EXECUTION: BackupExecutionConfig = {
  backups: 'nonprod',
  restores: 'scratch',
  drills: 'weekly',
}

const STATUS = {
  running: true,
  acceptingConnections: true,
  version: '17.6',
  postmasterStartTime: '2026-10-01T03:12:44Z',
  inRecovery: false,
  dataDirectory: '/var/lib/postgresql/17/main',
}

const FULL = '20261020-010000F'
const INCREMENTAL = '20261020-010000F_20261027-010000I'

/** What the simulated host's engine knows: its backups and the runs it started. */
interface Host {
  /** Free bytes where a restore would write. */
  available?: number
  systemIdentifier: string
  labels: string[]
  runs: Map<string, { purpose: string; startJobId: string; label: string | null }>
  calls: string[]
  /** The label the next backup run reports (an existing one simulates engine-user state naming an old backup). */
  runLabel: string
  /** VC-061: the repository's key was changed, or the repository was deleted. */
  damage?: 'wrong_key' | 'deleted' | undefined
  /** What the listing says of the stanza and the engine (default: not encrypted, 2.60.0). */
  cipher?: string
  engineVersion?: string
  /** `labels` are restic snapshots of logical backups. */
  logical?: boolean
  /** WAL gaps the repository has; an agent of backup.list@1 reports the newest 64 of them. */
  gaps?: number
  /** Backups besides `labels`, older than them. */
  older?: number
  /** The agent refuses every job because its journal cannot be written. */
  journalCorrupt?: boolean
  /** The engine's list cannot be read. */
  listRefused?: boolean
  /** What a verification finds; null: the backup was not read to its end. */
  verifyErrors?: number | null
  /** Every run still runs. */
  busy?: boolean
  /** A restore runs without an end until it is canceled; it started this long ago. */
  restoreHangs?: number | undefined
  /** Such a restore fails by itself before anybody cancels it. */
  restoreBreaks?: boolean
  /** A restore still runs at this many looks at it. */
  restoreLooks?: number
  /** A backup verification runs without an end until it is canceled. */
  verifyHangs?: boolean
  canceled?: boolean
  /** No cancel arrives. */
  cancelLost?: boolean
  /** The records say that no cancel was sent: the run ended without one. */
  cancelUnsent?: boolean
  /** The cancel stops the run, but the agent states a failure. */
  cancelInterrupted?: boolean
  /** The scratch directory cannot be removed. */
  discardFails?: boolean
  copyInUse?: boolean
}

const walSegment = (n: number) => `0000000100000000${n.toString(16).toUpperCase().padStart(8, '0')}`

/** VC-061: what the agent states when the helper refuses at once (the run never started). */
function damaged(host: Host, capability: string): JsonObject | NodeFailure | undefined {
  if (host.listRefused === true && capability.startsWith('backup.list@'))
    return new NodeFailure([], 'helper refused (repository_unreadable): the list is not readable')
  if (host.damage === undefined) return undefined
  const code = host.damage === 'wrong_key' ? 'repository_unreadable' : 'repository_missing'
  switch (capability) {
    case 'backup.list@1':
    case 'backup.list@2':
      return host.damage === 'wrong_key'
        ? new NodeFailure([], `helper refused (${code}): pgBackRest's catalog is not readable`)
        : {
            ...(capability === 'backup.list@2'
              ? pagedListing({ ...host, labels: [] }, { backupOffset: 0, gapOffset: 0 })
              : listing(host)),
            stanza: {
              status: 'missing',
              message: 'missing stanza path',
              systemIdentifier: null,
              cipher: 'unknown',
            },
            backups: [],
            archive: [],
          }
    case 'backup.run@1':
    case 'backup.verify@1':
    case 'restore.execute@1':
    case 'restore.execute@2':
      return new NodeFailure(
        ['start_run:running'],
        `start_refused (${code}): the repository cannot be used`,
      )
    case 'restore.prepare@1':
      return {
        runId: 'x',
        scratchFree: true,
        port: 55401,
        spaceAvailableBytes: 10_000_000_000,
        spaceRequiredBytes: null,
        engineCanRead: false,
        walContinuous: null,
        refusals: [host.damage === 'wrong_key' ? 'engine_cannot_read' : 'repository_missing'],
      }
  }
  return undefined
}

/** `backup.list@2` of the same host: a page of the whole list. */
function pagedListing(host: Host, args: JsonObject): JsonObject {
  const { archive, truncated: _, ...whole } = listing({ ...host, gaps: 0 })
  const gaps = Array.from({ length: host.gaps ?? 0 }, (_unused, i) => ({
    archiveId: '17-1',
    before: walSegment(0x10 + 2 * i),
    after: walSegment(0x12 + 2 * i),
  }))
  const backups = whole['backups'] as JsonObject[]
  const from = Number(args['backupOffset'])
  const gapFrom = Number(args['gapOffset'])
  return {
    ...whole,
    catalogDigest: `sha256:${'ab'.repeat(32)}`,
    backupsTotal: backups.length,
    gapsTotal: gaps.length,
    unreadBackups: 0,
    unreadArchives: 0,
    backups: backups.slice(from, from + 500),
    archive: (archive as JsonObject[]).map(({ gapEnds: _ends, ...a }) => ({ ...a, listed: true })),
    gaps: gaps.slice(gapFrom, gapFrom + 2000),
  }
}

function listing(host: Host): JsonObject {
  const gapEnds = Array.from({ length: host.gaps ?? 0 }, (_, i) => walSegment(0x12 + 2 * i))
  const older = Array.from({ length: host.older ?? 0 }, (_, i) => {
    const at = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()
    return {
      label: `${at.slice(0, 10).replaceAll('-', '')}-${at.slice(11, 13)}0000F`,
      kind: 'full',
      startedAt: at,
      finishedAt: at,
      lsnStart: '0/2000028',
      lsnStop: '0/2000100',
      walStart: walSegment(2),
      sizeBytes: 1,
      repositorySizeBytes: 1,
      postgresMajor: 17,
      error: false,
    }
  })
  return {
    engineVersion: host.engineVersion ?? '2.60.0',
    stanza: {
      status: 'ok',
      message: 'ok',
      systemIdentifier: host.systemIdentifier,
      cipher: host.cipher ?? 'none',
    },
    backups: [
      ...older,
      ...host.labels.map((label, i) => ({
        label,
        kind: host.logical ? 'logical' : label.endsWith('I') ? 'incremental' : 'full',
        startedAt: new Date(Date.UTC(2026, 9, 20 + i, 1)).toISOString(),
        finishedAt: new Date(Date.UTC(2026, 9, 20 + i, 1, 10)).toISOString(),
        lsnStart: host.logical ? null : '0/3000028',
        lsnStop: host.logical ? null : '0/3000100',
        walStart: host.logical ? null : `00000001000000000000000${3 + i}`,
        sizeBytes: 100_000_000 + i,
        repositorySizeBytes: 10_000_000,
        postgresMajor: 17,
        error: false,
      })),
    ],
    // The node listed the archive and found no hole (VC-005: an unlisted archive is not continuous).
    archive: [
      {
        id: '17-1',
        min: '000000010000000000000003',
        max: gapEnds.at(-1) ?? '000000010000000000000009',
        gapEnds: gapEnds.slice(-64),
      },
    ],
    // As backup.list@1 states it: one flag for whatever was cut.
    truncated: gapEnds.length > 64,
  }
}

function started(args: JsonObject): JsonObject {
  return {
    runId: args['runId'] as string,
    unit: `exponetdb-run-${String(args['runId'])}.service`,
    startedAt: new Date().toISOString(),
  }
}

function answer(host: Host) {
  return (
    capability: string,
    args: JsonObject,
    job: { readonly jobId: string },
  ): JsonObject | NodeFailure => {
    host.calls.push(capability)
    const runId = String(args['runId'] ?? '')
    const refused = damaged(host, capability)
    if (refused !== undefined) {
      return refused instanceof NodeFailure || capability !== 'restore.prepare@1'
        ? refused
        : { ...refused, runId }
    }
    switch (capability) {
      case 'postgres.status@1':
        return STATUS
      case 'backup.list@1':
        return listing(host)
      case 'backup.list@2':
        return pagedListing(host, args)
      case 'wal.archive_status@1':
        // The archiver's last segment is the repository's newest (the listing's archive max).
        return {
          archiveMode: 'on',
          archivedCount: 9,
          failedCount: 0,
          lastArchivedWal: '000000010000000000000009',
          lastArchivedAt: new Date(Date.now() - 60_000).toISOString(),
          lastFailedWal: null,
          lastFailedAt: null,
        }
      case 'backup.run@1':
        host.runs.set(runId, { purpose: 'backup', startJobId: job.jobId, label: host.runLabel })
        return started(args)
      case 'backup.verify@2':
        verifiedSnapshot = args
        host.runs.set(runId, { purpose: 'verify', startJobId: job.jobId, label: null })
        return started(args)
      case 'backup.verify@1':
        host.runs.set(runId, { purpose: 'verify', startJobId: job.jobId, label: null })
        return started(args)
      case 'restore.prepare@1':
        return {
          runId,
          scratchFree: true,
          port: 55401,
          spaceAvailableBytes: host.available ?? 10_000_000_000,
          spaceRequiredBytes: 200_000_000,
          engineCanRead: true,
          walContinuous: true,
          refusals: [],
        }
      case 'restore.execute@1':
      case 'restore.execute@2':
        startedRowCounts = args['rowCounts']
        host.runs.set(runId, { purpose: 'restore', startJobId: job.jobId, label: null })
        return {
          ...started(args),
          startedAt: new Date(Date.now() - (host.restoreHangs ?? 0)).toISOString(),
        }
      case 'run.cancel@1':
        if (
          (host.restoreHangs === undefined && host.verifyHangs !== true) ||
          host.canceled === true
        )
          return { runId, state: 'already_finished' }
        if (host.cancelLost === true)
          return new NodeFailure([], 'helper refused (failed): no answer')
        host.canceled = true
        if (host.cancelInterrupted === true)
          return new NodeFailure(['stop_unit:running'], 'the agent was interrupted')
        return { runId, state: 'stopping' }
      case 'restore.discard@1':
        // The agent journals the step before it asks the helper: every refusal may have had an effect.
        if (host.copyInUse === true)
          return new NodeFailure(
            ['remove_scratch:running'],
            "helper refused (failed): the process in the scratch directory's postmaster.pid may be a server on it; nothing was removed",
          )
        if (host.discardFails === true || (host.restoreHangs !== undefined && !host.canceled))
          return new NodeFailure(
            ['remove_scratch:running'],
            'helper refused (failed): it was not removed completely',
          )
        return { runId, removed: true, wasRunning: true }
      case 'run.status@1':
      case 'run.status@2': {
        const run = host.runs.get(runId)
        if (run === undefined) {
          return forMajor(capability, statusOf(runId, null, 'not_found', null))
        }
        if (run.purpose === 'backup' && run.label !== null && !host.labels.includes(run.label)) {
          host.labels.push(run.label)
        }
        if (run.purpose === 'restore' && (host.restoreLooks ?? 0) > 0) {
          host.restoreLooks = (host.restoreLooks ?? 0) - 1
          const ended = statusOf(runId, run, 'succeeded', args)
          return { ...ended, finishedAt: null, exitCode: null, state: 'running', outcome: null }
        }
        const status = forMajor(capability, statusOf(runId, run, 'succeeded', args))
        const hangs =
          (run.purpose === 'restore' && host.restoreHangs !== undefined) ||
          (run.purpose === 'verify' && host.verifyHangs === true)
        if (hangs && host.restoreBreaks === true)
          return { ...status, state: 'failed', exitCode: 41, excerpt: 'ERROR: [041]: file-open' }
        if (hangs && host.canceled === true) {
          const excerpt =
            host.cancelUnsent === true
              ? ''
              : 'stopped on a cancel request after the engine began its effect'
          return { ...status, state: 'failed', exitCode: 1, excerpt }
        }
        if (host.busy === true || hangs) {
          return { ...status, state: 'running', finishedAt: null, exitCode: null, outcome: null }
        }
        if (
          run.purpose !== 'verify' ||
          ((host.verifyErrors ?? 0) === 0 && host.verifyErrors !== null)
        )
          return status
        return {
          ...status,
          state: 'failed',
          outcome: {
            ...(status['outcome'] as JsonObject),
            verifyErrors: host.verifyErrors ?? null,
          },
        }
      }
      case 'postgres.census@1':
        censusArgs = args
        return sourceCensus
      default:
        throw new Error(`no answer for ${capability}`)
    }
  }
}

/** What the simulated node reports for the amcheck check of a restore (TC-010). */
let amcheckOutcome: 'passed' | 'not_run' | 'failed' = 'passed'
/**
 * Where the simulated replay stops: inside the newest archived segment
 * (000000010000000000000009), as a real replay of it does. VC-004: exactly at
 * its start means that segment was never replayed (deleted or unreadable).
 */
let replayReached = '0/9000060'
/** The row-count bounds the last restore start carried (VC-004). */
let startedRowCounts: unknown
const AMCHECK_DETAIL = '497 indexes checked in 3 of 5 databases; amcheck is missing in the others'

/** The arguments of the last verification of a restic snapshot. */
let verifiedSnapshot: JsonObject | undefined

/** What the simulated node counts in the restored cluster; null: it could not finish. */
let census: JsonObject | null
let censusOutcome: 'passed' | 'failed'
/** What the running source cluster states (`postgres.census@1`), and what it was asked. */
let sourceCensus: JsonObject | NodeFailure
let censusArgs: JsonObject | undefined
const sourceOf = (tablesBefore: number): JsonObject => ({
  nextTransactionId: 50_000,
  roles: 4,
  rolesBefore: 3,
  databases: [
    {
      name: 'app',
      before: true,
      tables: 14,
      tablesBefore,
      estimatedRows: 3600,
      estimatedRowsBefore: 3500,
      grants: 5,
      grantsBefore: 4,
      policies: 1,
      policiesBefore: 1,
    },
  ],
})
const counted = (tables: number, rows: number): JsonObject => ({
  nextTransactionId: 48_211,
  roles: 3,
  databases: [{ name: 'app', tables, emptyTables: 0, rows, grants: 4, policies: 1 }],
})

/** `run.status@2` states the census of a restore; `run.status@1` knows neither it nor its check. */
function forMajor(capability: string, status: JsonObject): JsonObject {
  const outcome = status['outcome'] as JsonObject | null
  if (capability !== 'run.status@2' || outcome === null) return status
  const restore = status['purpose'] === 'restore'
  return {
    ...status,
    outcome: {
      ...outcome,
      census: restore ? census : null,
      checks: restore
        ? [
            ...(outcome['checks'] as JsonObject[]),
            { check: 'census', outcome: censusOutcome, detail: null },
          ]
        : [],
    },
  }
}

function statusOf(
  runId: string,
  run: { purpose: string; startJobId: string; label: string | null } | null,
  state: 'succeeded' | 'not_found',
  args: JsonObject | null,
): JsonObject {
  const at = new Date().toISOString()
  const earlier = new Date(Date.now() - 90_000).toISOString()
  return {
    runId,
    found: run !== null,
    startJobId: run === null ? null : String(args?.['startJobId']),
    startArgsHash: run === null ? null : String(args?.['startArgsHash']),
    purpose: (run?.purpose ?? null) as never,
    state,
    startedAt: run === null ? null : earlier,
    finishedAt: run === null ? null : at,
    exitCode: run === null ? null : 0,
    progress: null,
    excerpt: '',
    outcome:
      run === null
        ? null
        : {
            label: run.label,
            verifyErrors: run.purpose === 'verify' ? 0 : null,
            recoveryReachedLsn: run.purpose === 'restore' ? replayReached : null,
            recoveryReachedAt: run.purpose === 'restore' ? at : null,
            timeline: 1,
            port: run.purpose === 'restore' ? 55401 : null,
            checks:
              run.purpose === 'restore'
                ? [
                    'recovery_target_reached',
                    'probe_simple',
                    'probe_extended',
                    'amcheck',
                    // The node counts the tables it was given (VC-004).
                    ...(Array.isArray(startedRowCounts) && startedRowCounts.length > 0
                      ? ['row_counts']
                      : []),
                  ].map((check) =>
                    check === 'amcheck' && amcheckOutcome !== 'passed'
                      ? { check, outcome: amcheckOutcome, detail: AMCHECK_DETAIL }
                      : { check, outcome: 'passed', detail: null },
                  )
                : [],
            phases:
              run.purpose === 'restore'
                ? [
                    { name: 'restore', startedAt: earlier, finishedAt: at, outcome: 'passed' },
                    { name: 'recover', startedAt: at, finishedAt: at, outcome: 'passed' },
                  ]
                : [],
          },
  } as JsonObject
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_backups')
  const parsed = parseKeyring(generateKeyringText('test-key'))
  if (!parsed.ok) throw new Error('keyring')
  keyring = parsed.value
  const worker = storeOf(db, 'exdb_worker')
  await registerActiveKey(worker, keyring)
  await worker.transaction('test.pki', (tx) =>
    initPki(tx, keyring, systemClock, {
      gatewayUrl: 'https://10.8.2.2:7443',
      serverName: 'gateway.exdb.test',
    }),
  )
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
    backupExecution: EXECUTION,
  }
  const logger = createLogger({
    role: 'serve',
    level: 'warn',
    write: (line) => {
      logLines.push(line)
      if (process.env['EXDB_TEST_LOGS'] === '1') process.stderr.write(`${line}\n`)
    },
  })
  const access = composeAccess(
    config,
    { store: storeOf(db, 'exdb_serve'), keyring },
    { clock: systemClock },
  )
  expect((await access.roleCatalogCheck.run()).status).toBe('pass')
  expect((await access.scopeCatalogCheck.run()).status).toBe('pass')
  const metrics = new MetricsRegistry()
  const cursors = createCursorCodec(() => access.auth.keys.mcpKey('mcp.cursor_key'))
  app = createPublicApp(
    {
      readiness: () => ({ status: 'ready', evaluatedAt: new Date().toISOString(), checks: [] }),
      version: '0.0.0-test',
      logger,
      metrics: httpMetrics(metrics),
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
      mcp: {
        application: access.application,
        tools: createToolHost(access.application, logger, {
          cursors,
          states: createRequestStateCodec(() => access.auth.keys.mcpKeys('mcp.request_state_key')),
        }),
        resources: createResourceHost(access.application, logger, cursors),
        publicOrigin: ORIGIN,
        extraOrigins: [],
        version: '0.0.0-test',
        logger,
        metrics: mcpMetrics(metrics),
        available: access.available,
        pseudonymizer: () => access.auth.keys.pseudonymizer(),
      },
    },
  )
  owner = await enrollOwner(db, (input, init) => app.request(input, init))
  kinds = workerKinds(
    { store: worker, keyring },
    { clock: systemClock },
    db.installationId,
    EXECUTION,
  )
  registry = new KindRegistry(kinds)
  admit = workerDispatchAdmission(kinds, { clock: systemClock })
}, 180_000)

afterAll(async () => {
  await db?.drop()
})

async function drive() {
  for (let i = 0; i < 30; i++) {
    const r = await processNextOperation(storeOf(db, 'exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: registry,
      clock: systemClock,
      admit,
    })
    if (r.status === 'idle') return
  }
}

/** The detail of the operation's last event that names an error code (VC-061). */
async function errorDetail(operationId: string): Promise<JsonObject | undefined> {
  const r = await db.asSuperuser((c) =>
    c.query(
      `SELECT detail FROM operations.operation_events WHERE operation_id = $1 AND detail ? 'errorCode'
        ORDER BY event_id DESC LIMIT 1`,
      [operationId],
    ),
  )
  // The transition writes the outcome's detail beside its errorCode.
  return r.rows[0]?.detail as JsonObject | undefined
}

async function view(operationId: string) {
  return operationView(storeOf(db, 'exdb_serve'), operationId, ORIGIN)
}

/** A world on a tier, its node, a fresh status observation and the simulated host. */
async function setup(
  tier: 'prod' | 'nonprod',
  without: readonly string[] = [],
): Promise<{ w: World; node: SimulatedNode; host: Host }> {
  const w = await registryWorld(db)
  await placeTarget(db, w, tier)
  census = counted(12, 3400)
  censusOutcome = 'passed'
  sourceCensus = sourceOf(12)
  censusArgs = undefined
  const host: Host = {
    systemIdentifier: w.systemIdentifier,
    labels: [FULL],
    runs: new Map(),
    calls: [],
    runLabel: INCREMENTAL,
  }
  const node = await simulatedNode(db, keyring, w, answer(host), {
    without,
    rejects: () => (host.journalCorrupt ? 'journal_corrupt' : undefined),
  })
  node.start()
  const inspected = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
    capability: 'postgres.status@1',
    clusterId: w.clusterId,
    args: {},
  })
  expect([inspected.status, inspected.body?.code]).toEqual([202, undefined])
  await drive()
  return { w, node, host }
}

/** Plans, re-authenticates, applies and drives the worker; returns the operation's view. */
async function planAndApply(path: string, body: unknown) {
  const planned = await owner.browser.call('POST', path, body)
  expect([planned.status, planned.body?.code], JSON.stringify(planned.body)).toEqual([
    201,
    undefined,
  ])
  await owner.reauth()
  const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect([applied.status, applied.body?.code], JSON.stringify(applied.body)).toEqual([
    202,
    undefined,
  ])
  await drive()
  if ((await view(applied.body.id)).state === 'awaiting_approval') {
    // Production: the person approves (one-person organization, OD-9), then the worker runs it.
    await owner.reauth()
    const approved = await owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/approve`,
      {
        planHash: planned.body.planHash,
        acknowledgeSelfApproval: true,
      },
    )
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    await drive()
  }
  return { plan: planned.body, operation: await view(applied.body.id) }
}

async function verifyBackup(clusterId: string, backupId: string): Promise<void> {
  const verified = await owner.browser.call(
    'POST',
    `/api/v1/clusters/${clusterId}/backups/${backupId}/verify`,
    {},
  )
  expect(verified.status, JSON.stringify(verified.body)).toBe(202)
  await drive()
}

/** One run of the worker's own task (VC-038): the generator had no caller outside this test. */
async function findingsPass(execution?: BackupExecutionConfig) {
  const task = WORKER_TASKS.find((t) => t.name === 'backups.findings')
  if (task === undefined) throw new Error('the worker has no task backups.findings')
  await task.run({
    store: storeOf(db, 'exdb_worker'),
    runtime: { clock: systemClock },
    ...(execution === undefined ? {} : { observation: { backupExecution: execution.backups } }),
  } as never)
}

/** Takes every other cluster out of the schedule: those of the other tests have no node any more. */
async function scheduleOnly(w: World): Promise<void> {
  await db.asSuperuser(async (c) => {
    await c.query('SET session_replication_role = replica')
    await c.query(
      `UPDATE registry.clusters SET state = 'pending', system_identifier = NULL, confirmed_at = NULL
        WHERE cluster_id <> $1`,
      [w.clusterId],
    )
  })
}

function observationAt(at: number, execution = EXECUTION) {
  // The hour of the schedule is moved, not the day: plans live by the database's clock.
  const clock = { ...systemClock, nowMs: () => at }
  return {
    clock,
    observation: workerObservation(
      { store: storeOf(db, 'exdb_worker'), keyring, clock, installationId: db.installationId },
      kinds,
      POLICY_RULES,
      '0.0.0-test',
      createLogger({ role: 'worker', level: 'warn', write: (line) => logLines.push(line) }),
      execution,
    ),
  }
}

/** One pass of the nightly checks at `at`, composed as `runWorker` composes it; no drill goes first. */
async function checkPass(
  at: number,
  execution: typeof EXECUTION = { ...EXECUTION, restores: 'disabled' },
): Promise<string | undefined> {
  const task = WORKER_TASKS.find((t) => t.name === 'backups.scheduled_checks')
  if (task === undefined) throw new Error('the worker has no task backups.scheduled_checks')
  const { clock, observation } = observationAt(at, execution)
  return task.run({
    store: storeOf(db, 'exdb_worker'),
    runtime: { clock },
    observation,
  } as never)
}

async function openFindings(clusterId: string): Promise<string[]> {
  const listed = await owner.browser.call(
    'GET',
    `/api/v1/clusters/${clusterId}/findings?state=open`,
  )
  expect(listed.status, JSON.stringify(listed.body)).toBe(200)
  return listed.body.items.map((f: { code: string }) => f.code)
}

const ADOPT = {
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
}

async function adopt(w: World, provider = ADOPT.provider): Promise<string> {
  const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-repositories`, {
    ...ADOPT,
    provider,
  })
  expect(operation.state).toBe('succeeded')
  const list = await owner.browser.call(
    'GET',
    `/api/v1/clusters/${w.clusterId}/backup-repositories`,
  )
  expect(list.status).toBe(200)
  const repo = list.body.repositories[0]
  expect(repo).toMatchObject({
    ownership: 'adopted_observed',
    state: 'observing',
    secretSource: 'host_config',
    lock: { capability: 'unknown' },
  })
  return repo.id as string
}

async function refresh(w: World) {
  const refreshed = await owner.browser.call(
    'POST',
    `/api/v1/clusters/${w.clusterId}/backups/refresh`,
    {},
  )
  expect([refreshed.status, refreshed.body?.code], JSON.stringify(refreshed.body)).toEqual([
    202,
    undefined,
  ])
  await drive()
  return view(refreshed.body.id)
}

/** One pass of the worker's schedule of drills at `at`, composed as `runWorker` composes it. */
async function drillPass(at: number, execution = EXECUTION): Promise<string | undefined> {
  const task = WORKER_TASKS.find((t) => t.name === 'backups.scheduled_drills')
  if (task === undefined) throw new Error('the worker has no task backups.scheduled_drills')
  const { clock, observation } = observationAt(at, execution)
  return task.run({
    store: storeOf(db, 'exdb_worker'),
    runtime: { clock },
    observation,
  } as never)
}

/** One pass of the worker's own catalog refresh (OD-73), composed as `runWorker` composes it. */
async function systemRefreshPass(): Promise<string | undefined> {
  const task = WORKER_TASKS.find((t) => t.name === 'backups.catalog_refresh')
  if (task === undefined) throw new Error('the worker has no task backups.catalog_refresh')
  const worker = storeOf(db, 'exdb_worker')
  const observation = workerObservation(
    { store: worker, keyring, clock: systemClock, installationId: db.installationId },
    kinds,
    POLICY_RULES,
    '0.0.0-test',
    createLogger({ role: 'worker', level: 'warn', write: (line) => logLines.push(line) }),
  )
  return task.run({ store: worker, runtime: { clock: systemClock }, observation } as never)
}

async function systemRefreshes(clusterId: string) {
  const r = await db.asSuperuser((c) =>
    c.query(
      `SELECT o.operation_id, o.state, o.actor_kind, o.client_kind
         FROM operations.operations o JOIN operations.plan_bodies b USING (plan_id)
        WHERE o.kind = 'backup.catalog.refresh' AND (b.body::jsonb #>> '{content,clusterId}') = $1
        ORDER BY o.operation_id`,
      [clusterId],
    ),
  )
  return r.rows as {
    operation_id: string
    state: string
    actor_kind: string
    client_kind: string
  }[]
}

// First in the file: the task refreshes every cluster of the database with an observed repository.
describe("the worker's own catalog refresh (OD-73)", () => {
  it('refreshes a production cluster as the system without an approval, one open refresh at a time', async () => {
    const { w, node } = await setup('prod')
    // Nothing to refresh before a repository is adopted.
    expect(await systemRefreshPass()).toBe('none_due')
    await adopt(w)
    const before = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(before.body.protection.state).toBe('unknown')

    expect(await systemRefreshPass()).toBeUndefined()
    // A second pass while the first is queued plans nothing.
    expect(await systemRefreshPass()).toBe('none_due')
    const queued = await systemRefreshes(w.clusterId)
    expect(queued.map((o) => [o.state, o.actor_kind, o.client_kind])).toEqual([
      ['queued', 'system', 'system'],
    ])

    await drive()
    const done = await view(queued[0]?.operation_id ?? '')
    expect([done.state, done.verificationOutcome]).toEqual(['succeeded', 'passed'])
    const after = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(after.body.backups.map((b: { engineLabel: string }) => b.engineLabel)).toEqual([FULL])
    // The mirror is read: the state is no longer unknown for want of a fresh catalog.
    expect(after.body.protection.state).not.toBe('unknown')

    // Once it is done, the next pass refreshes again.
    expect(await systemRefreshPass()).toBeUndefined()
    await drive()
    expect((await systemRefreshes(w.clusterId)).map((o) => o.state)).toEqual([
      'succeeded',
      'succeeded',
    ])
    await node.stop()
  })
})

describe('backups through REST, the worker and a simulated node', () => {
  it('adopts a repository read-only, mirrors its catalog and never counts it protected', async () => {
    const { w, node, host } = await setup('nonprod')
    await adopt(w)
    // Adoption changed nothing on the host: no job ran for it.
    expect(host.calls.filter((c) => c !== 'postgres.status@1')).toEqual([])
    expect((await refresh(w)).state).toBe('succeeded')
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(catalog.status).toBe(200)
    expect(catalog.body.backups.map((b: { engineLabel: string }) => b.engineLabel)).toEqual([FULL])
    expect(catalog.body.protection.state).not.toBe('protected')
    expect(catalog.body.repositories[0]).toMatchObject({
      state: 'active',
      ownership: 'adopted_observed',
    })
    expect(JSON.stringify(catalog.body)).not.toContain('exdb-lab-backups')
    const overview = await owner.browser.call('GET', '/api/v1/backups/overview')
    expect(overview.status).toBe(200)
    expect(overview.body.clusters.map((c: { clusterId: string }) => c.clusterId)).toContain(
      w.clusterId,
    )
    await node.stop()
  })

  it('refuses a reserved endpoint host by its field and why, and adopts nothing (UXT-2 round 2 F-N3)', async () => {
    const { w, node } = await setup('nonprod')
    for (const host of ['s3.walk.exdb-lab.test', 'minio.local', 'store.example']) {
      const refused = await owner.browser.call(
        'POST',
        `/api/v1/clusters/${w.clusterId}/backup-repositories`,
        { ...ADOPT, location: { ...ADOPT.location, endpointHost: host } },
      )
      expect([refused.status, refused.body?.code], host).toEqual([422, 'VALIDATION_FAILED'])
      const [issue] = refused.body.details.errors as { path: string; message: string }[]
      expect(issue?.path, host).toBe('/location/endpointHost')
      expect(issue?.message, host).toMatch(/ends in the reserved name \.(test|local|example)/)
      expect(issue?.message, host).toMatch(/posix repository/)
    }
    const listed = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(listed.body.repositories).toEqual([])
    await node.stop()
  })

  it('refuses a run on an observed repository, then takes incremental runs only after the ownership change', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    // Observed only: the policy denies the plan.
    const denied = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/backup-runs`, {
      repositoryId,
      kind: 'incremental',
    })
    expect([denied.status, denied.body?.decision]).toEqual([201, 'deny'])
    const { operation } = await planAndApply(
      `/api/v1/backup-repositories/${repositoryId}/ownership`,
      {
        to: 'adopted_runs',
        acknowledge: { hostConfigurationUnchanged: true },
      },
    )
    expect(operation.state).toBe('succeeded')
    // A full backup would shorten the host's retention: denied on adopted_runs.
    const full = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/backup-runs`, {
      repositoryId,
      kind: 'full',
    })
    expect(full.body?.decision).toBe('deny')
    const run = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-runs`, {
      repositoryId,
      kind: 'incremental',
    })
    expect(run.operation).toMatchObject({ state: 'succeeded' })
    expect(host.calls).toContain('backup.run@1')
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(catalog.body.backups.map((b: { engineLabel: string }) => b.engineLabel)).toContain(
      INCREMENTAL,
    )
    const runs = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backup-runs`)
    expect(runs.body.runs[0]).toMatchObject({ purpose: 'backup', state: 'succeeded' })
    // `owned` needs a capability that does not exist: refused at planning.
    const owned = await owner.browser.call(
      'POST',
      `/api/v1/backup-repositories/${repositoryId}/ownership`,
      {
        to: 'owned',
        acknowledge: { hostConfigurationUnchanged: true },
      },
    )
    expect(owned.body?.code).toBe('CAPABILITY_UNAVAILABLE')
    await node.stop()
  })

  it('a run whose node names a backup that existed before it does not verify', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    await planAndApply(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
    // The node's run statement names the full backup the catalog already held.
    host.runLabel = FULL
    const run = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-runs`, {
      repositoryId,
      kind: 'incremental',
    })
    expect(run.operation.state).not.toBe('succeeded')
    expect(run.operation).toMatchObject({ applyOutcome: 'applied', verificationOutcome: 'failed' })
    await node.stop()
  })

  it('a lost worker never leaves a run row open: no start job means the run is failed (review C-4)', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    await planAndApply(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backup-runs`,
      {
        repositoryId,
        kind: 'incremental',
      },
    )
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.status).toBe(202)
    const worker = storeOf(db, 'exdb_worker')
    const plan = await readPlan(worker, planned.body.id)
    if (plan === undefined) throw new Error('plan')
    const runId = String((plan.body['content'] as Record<string, unknown>)['runId'])
    // The worker inserted the run row and died before it created the start job.
    await worker.query(
      'test.run_row',
      `INSERT INTO backups.runs (run_id, cluster_id, repository_id, node_id, purpose, kind, operation_id, state)
       VALUES ($1, $2, $3, $4, 'backup', 'incremental', $5, 'starting')`,
      [runId, w.clusterId, repositoryId, node.nodeId, applied.body.id],
    )
    const kind = registry.get('backup.run')
    if (kind === undefined) throw new Error('kind')
    const outcome = await kind.reconcile({
      plan,
      operationId: applied.body.id,
      signal: new AbortController().signal,
      leaseOwner: newId('prc', Date.now()),
    } as never)
    expect(outcome).toBe('not_applied')
    const row = await db.asSuperuser((c) =>
      c.query('SELECT state, error_code FROM backups.runs WHERE run_id = $1', [runId]),
    )
    expect(row.rows[0]).toMatchObject({ state: 'failed', error_code: 'NOT_STARTED' })
    await node.stop()
  })

  it('refuses a production backup run while only nonprod runs are activated', async () => {
    const { w, node } = await setup('prod')
    const repositoryId = await adopt(w)
    const refused = await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backup-runs`,
      {
        repositoryId,
        kind: 'incremental',
      },
    )
    expect([refused.status, refused.body?.code]).toEqual([409, 'FEATURE_NOT_ACTIVATED'])
    expect(refused.body.details).toMatchObject({
      setting: 'EXPONETDB_BACKUP_EXECUTION',
      current: 'nonprod',
    })
    await node.stop()
  })

  it('verifies a backup, drills into scratch, discards it and measures the RTO; a recovery stays refused', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    // A policy with a drill cadence: without a passed drill the worker opens a finding.
    const policy = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-policy`, {
      schedules: [],
      retention: { fullCount: 2, differentialCount: null, logicalDays: null },
      archiveTimeoutSeconds: 60,
      objectives: { rpoSeconds: 900, rtoSeconds: 3600 },
      drillCadenceDays: 30,
    })
    expect(policy.operation.state).toBe('succeeded')
    await findingsPass()
    expect(await openFindings(w.clusterId)).toContain('backup_drill_never_run')
    // Seen again by the next task run, the open finding is not written again (the review of group H).
    const version = async () =>
      (
        await db.asSuperuser((c) =>
          c.query(
            `SELECT xmin::text || '/' || xmax::text || '/' || occurrences AS v FROM observation.subject_findings
              WHERE cluster_id = $1 AND code = 'backup_drill_never_run' AND state = 'open'`,
            [w.clusterId],
          ),
        )
      ).rows[0]?.v
    const before = await version()
    expect(before).toBeDefined()
    await findingsPass()
    expect(await version()).toBe(before)
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = catalog.body.backups[0].id as string
    // A drill from an unverified backup is denied by restore.source-verified.
    const early = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect(early.body?.decision).toBe('deny')
    const verified = await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`,
      {},
    )
    expect([verified.status, verified.body?.code], JSON.stringify(verified.body)).toEqual([
      202,
      undefined,
    ])
    await drive()
    expect((await view(verified.body.id)).state).toBe('succeeded')
    const drill = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect(drill.operation.state).toBe('succeeded')
    expect(host.calls).toEqual(
      expect.arrayContaining(['restore.prepare@1', 'restore.execute@2', 'restore.discard@1']),
    )
    // The passed drill resolves the finding.
    await findingsPass()
    expect(await openFindings(w.clusterId)).not.toContain('backup_drill_never_run')
    const drills = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/drills`)
    expect(drills.body.drills[0]).toMatchObject({ mode: 'control_plane', outcome: 'passed' })
    expect(drills.body.drills[0].measuredRtoSeconds).toBeGreaterThan(0)
    const restores = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/restores`)
    const restore = restores.body.restores[0]
    expect(restore).toMatchObject({
      purpose: 'drill',
      state: 'discarded',
      counts: { tables: 12, rows: 3400, roles: 3, databases: [{ name: 'app', grants: 4 }] },
    })
    // The record of the drill holds the counted numbers, and the backup says it was restored.
    expect(drills.body.drills[0].counts).toEqual(restore.counts)
    const tested = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(tested.body.backups[0].restoreTest).toMatchObject({
      state: 'passed',
      at: drills.body.drills[0].finishedAt,
    })
    expect(catalog.body.backups[0].restoreTest).toEqual({ state: 'never', at: null })
    // The fingerprint and the ledger head are not checked in V1, and say so.
    expect(restore.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: 'fingerprint', outcome: 'not_run' }),
        expect.objectContaining({ check: 'ledger_head', outcome: 'not_run' }),
      ]),
    )
    // Restores are activated for scratch only: a recovery plan is refused.
    const target = await db.asSuperuser((c) =>
      c.query(
        `SELECT t.target_id FROM registry.targets t JOIN registry.placements p USING (target_id)
           JOIN registry.databases d USING (database_id) WHERE d.cluster_id = $1`,
        [w.clusterId],
      ),
    )
    const recovery = await owner.browser.call(
      'POST',
      `/api/v1/targets/${String(target.rows[0]?.target_id)}/restore-plans`,
      {
        purpose: 'recovery',
        repositoryId,
        source: { latest: true },
        destination: { kind: 'new_cluster', nodeId: node.nodeId },
        reason: 'incident test',
      },
    )
    // The plan can be reviewed (the data-loss window during an incident); its apply would be refused.
    expect([recovery.status, recovery.body?.code], JSON.stringify(recovery.body)).toEqual([
      201,
      undefined,
    ])
    expect(String(recovery.body.change?.analysis?.activation)).toMatch(/^not activated/)
    // This node counts, but a recovery never waits for a count.
    const recoveryPlan = await readPlan(storeOf(db, 'exdb_worker'), recovery.body.id)
    expect(recoveryPlan?.body).toMatchObject({
      content: { checks: expect.not.arrayContaining(['census']), expectedDatabases: [] },
    })
    await node.stop()
  })

  it('previews what a recovery would leave out from measured facts, and stores it in the plan', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    const rows = await db.asSuperuser((c) =>
      c.query(
        `SELECT p.target_id, p.database_id FROM registry.placements p JOIN registry.databases d USING (database_id)
          WHERE d.cluster_id = $1`,
        [w.clusterId],
      ),
    )
    const targetId = String(rows.rows[0]?.target_id)
    const read = (query: string) =>
      owner.browser.call(
        'GET',
        `/api/v1/targets/${targetId}/restore-preview?repository=${repositoryId}${query}`,
      )
    const idle = newId('dbs', Date.now())
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `INSERT INTO registry.databases (database_id, cluster_id, name, state, created_at, created_by_operation_id)
         SELECT $1, cluster_id, 'idle', 'registered', created_at, created_by_operation_id
           FROM registry.databases WHERE database_id = $2`,
        [idle, rows.rows[0]?.database_id],
      )
    })
    // Nothing was read from the engine yet: a refusal, never an empty preview.
    const early = await read('')
    expect([early.status, early.body?.code, early.body?.details?.reason]).toEqual([
      409,
      'REGISTRY_CONFLICT',
      'no_backup_selectable',
    ])
    await refresh(w)
    const latest = await read('')
    expect(latest.status, JSON.stringify(latest.body)).toBe(200)
    expect(latest.body.otherDatabases).toBe(1)
    const { backup } = latest.body
    await verifyBackup(w.clusterId, backup.id)
    // One second after the backup's end: inside what the archive below is said to reach.
    const at = new Date(Date.parse(backup.finishedAt) + 1_000).toISOString()
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE backups.wal_coverage SET max_archived_at = $2::timestamptz + interval '1 minute', gaps = '[]'
          WHERE repository_id = $1`,
        [repositoryId, at],
      )
      const entry = `INSERT INTO migrations.ledger_mirror (target_id, generation, migration_id, origin, name, checksum,
                       applied_seq, applied_at, operation_id, reverted_at)
                     SELECT target_id, generation, $2, 'exponetdb', $3, 'c', $4, $5::timestamptz + $6::interval, 'op', $7
                       FROM registry.targets WHERE target_id = $1`
      const add = (n: number, name: string, after: string, reverted: string | null) =>
        c.query(entry, [
          targetId,
          `01M6${String(n).padStart(22, '0')}`,
          name,
          n,
          at,
          after,
          reverted,
        ])
      await add(1, 'before', '-1 second', null)
      await add(2, 'after', '2 seconds', null)
      await add(3, 'taken-back', '-1 second', new Date().toISOString())
    })
    const retired = await planAndApply(
      `/api/v1/clusters/${w.clusterId}/databases/${idle}/retire`,
      {},
    )
    expect(retired.operation.state).toBe('succeeded')
    const plans = async () =>
      (await db.asSuperuser((c) => c.query('SELECT count(*)::int AS n FROM operations.plans')))
        .rows[0]?.n
    const before = await plans()
    const preview = await read(`&at=${encodeURIComponent(at)}`)
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body).toMatchObject({
      targetId,
      clusterId: w.clusterId,
      reaches: { at, basis: 'requested_time', bound: 'exact' },
      archive: { continuous: true },
      recorded: {
        migrations: {
          total: 2,
          items: [
            { name: 'taken-back', change: 'reverted' },
            { name: 'after', change: 'applied' },
          ],
        },
      },
      otherDatabases: 0,
      duration: null,
      notKnown: ['changed_rows', 'changes_outside_exponetdb', 'archive_backlog'],
    })
    const span = Date.parse(preview.body.calculatedAt) - Date.parse(at)
    expect(preview.body.missing.seconds).toBe(Math.floor(span / 1000))
    // Retiring a database changes only the registry, so the copy does not differ by it.
    expect(preview.body.recorded.changes.total).toBe(0)
    // As a password change that ran before the time and was verified again after it: in the copy.
    const rename = (ranAt: string) =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query(
          `UPDATE operations.operations SET kind = 'credential.rotate' WHERE operation_id = $1`,
          [retired.operation.id],
        )
        await c.query(
          `UPDATE operations.operation_events SET at = $2 WHERE operation_id = $1 AND from_state = 'running'`,
          [retired.operation.id, ranAt],
        )
      })
    await rename(new Date(Date.parse(at) - 1_000).toISOString())
    expect((await read(`&at=${encodeURIComponent(at)}`)).body.recorded.changes.total).toBe(0)
    const ran = new Date(Date.parse(at) + 1_000).toISOString()
    await rename(ran)
    expect((await read(`&at=${encodeURIComponent(at)}`)).body.recorded.changes).toEqual({
      total: 1,
      items: [
        {
          kind: 'credential.rotate',
          operationId: retired.operation.id,
          outcome: 'applied',
          at: ran,
        },
      ],
    })
    expect(await plans(), 'a preview plans nothing').toBe(before)

    const end = await read('')
    expect(end.body.reaches).toMatchObject({ basis: 'last_known_copy', bound: 'last_known' })
    // The end of the archive is no certain point, so the list starts at the backup.
    expect(end.body.recorded.since).toBe(backup.finishedAt)
    const both = await read(`&at=${encodeURIComponent(at)}&backup=${backup.id}`)
    expect([both.status, both.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    const outside = await read(`&at=${encodeURIComponent('2020-01-01T00:00:00Z')}`)
    expect([outside.status, outside.body?.details?.reason]).toEqual([
      409,
      'point_in_time_outside_window',
    ])

    const planned = await owner.browser.call('POST', `/api/v1/targets/${targetId}/restore-plans`, {
      purpose: 'recovery',
      repositoryId,
      source: { pointInTime: at },
      destination: { kind: 'new_cluster', nodeId: node.nodeId },
      reason: 'incident test',
    })
    expect(planned.status, JSON.stringify(planned.body)).toBe(201)
    expect(planned.body.change.analysis.preview).toMatchObject({
      reaches: preview.body.reaches,
      recorded: { migrations: { total: 2 } },
      notKnown: preview.body.notKnown,
    })

    // An agent prepares the same recovery: it gets the measured facts and a plan nobody can apply.
    const mcp = new McpCaller(
      app,
      await mcpGrant((input, init) => app.request(input, init), owner, {
        name: 'recovery-agent',
        scopes: ['targets.read', 'backups.read', 'restore.plan'],
        tiers: ['nonprod'],
      }),
    )
    const ask = { target: targetId, repositoryId, nodeId: node.nodeId, reason: 'incident test' }
    const prepared = await mcp.call('restore_plan', { ...ask, pointInTime: at })
    expect(prepared.isError, JSON.stringify(prepared)).not.toBe(true)
    expect(prepared.structuredContent).toMatchObject({
      deniedBy: ['restore.human-only'],
      activated: false,
      leavesOut: {
        backupId: backup.id,
        reachesAt: at,
        bound: 'exact',
        recordedSince: at,
        recordedChanges: 3,
        notKnown: preview.body.notKnown,
      },
    })
    expect(JSON.stringify(prepared.content)).toContain('nothing was restored')
    const planId = String(prepared.structuredContent?.['planId'])
    expect((await readPlan(storeOf(db, 'exdb_worker'), planId))?.body).toMatchObject({
      content: { purpose: 'recovery', targetId, source: { pointInTime: at } },
    })
    // Neither the agent nor a person can apply it; the person plans the same recovery again.
    const operations = async () =>
      (
        await db.asSuperuser((c) =>
          c.query('SELECT count(*)::int AS n FROM operations.operations WHERE plan_id = $1', [
            planId,
          ]),
        )
      ).rows[0]?.n
    const applied = await mcp.call('plan_apply', { planId })
    expect(applied.isError).toBe(true)
    expect(JSON.stringify(applied.content)).toMatch(/PERMISSION_DENIED.*client_kind/)
    const byPerson = await owner.browser.call('POST', `/api/v1/plans/${planId}/apply`, {})
    expect([byPerson.status, byPerson.body?.code]).toEqual([403, 'PLAN_BINDING_ACTOR'])
    expect(await operations()).toBe(0)
    const two = await mcp.call('restore_plan', { ...ask, pointInTime: at, backupId: backup.id })
    expect(JSON.stringify(two.content)).toContain('VALIDATION_FAILED')
    // The end of the archive is no certain point: what is counted starts at the backup, and says so.
    const newest = await mcp.call('restore_plan', ask)
    expect(newest.structuredContent?.['leavesOut']).toMatchObject({
      bound: 'last_known',
      recordedSince: backup.finishedAt,
    })
    // A target the grant does not cover answers as an unknown one, whatever its own state.
    const hidden = await placeTarget(db, await registryWorld(db), 'prod')
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query('DELETE FROM registry.placements WHERE target_id = $1', [hidden])
    })
    const concealed = await mcp.call('restore_plan', { ...ask, target: hidden })
    expect(concealed.content[0]?.text).toMatch(/^Refused: TARGET_NOT_FOUND\./)
    const early2020 = await mcp.call('restore_plan', {
      ...ask,
      pointInTime: '2020-01-01T00:00:00Z',
    })
    expect(JSON.stringify(early2020.content)).toContain('point_in_time_outside_window')
    // The refusal names what can be reached, and the backup list says the same.
    const { window } = preview.body
    expect(outside.body.details.window).toEqual(window)
    expect(early2020.content[0]?.text).toContain(`${window.from} to ${window.to}`)
    const listed = await mcp.call('backups_list', { cluster: targetId })
    expect(listed.structuredContent?.['repositories']).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: repositoryId, recoverable: window })]),
    )
    const explained = await mcp.call('plan_explain', { planId })
    expect(JSON.stringify(explained.content)).toContain('EXPONETDB_RESTORE_EXECUTION=all')

    // WAL missing after the backup: no copy to describe at that time; the latest point stays open.
    const gap = (...marks: string[]) =>
      db.asSuperuser((c) =>
        c.query(
          `UPDATE backups.wal_coverage
              SET gaps = (SELECT jsonb_agg(jsonb_build_object('to', max_segment) || m::jsonb) FROM unnest($2::text[]) m)
            WHERE repository_id = $1`,
          [repositoryId, marks],
        ),
      )
    await gap('{}')
    const behind = await read(`&at=${encodeURIComponent(at)}`)
    expect([behind.status, behind.body?.details?.reason]).toEqual([
      409,
      'point_in_time_outside_window',
    ])
    const denied = await owner.browser.call('POST', `/api/v1/targets/${targetId}/restore-plans`, {
      purpose: 'recovery',
      repositoryId,
      source: { pointInTime: at },
      destination: { kind: 'new_cluster', nodeId: node.nodeId },
      reason: 'incident test',
    })
    expect([denied.status, denied.body.decision]).toEqual([201, 'deny'])
    expect(denied.body.change.analysis).not.toHaveProperty('preview')
    const without = await mcp.call('restore_plan', { ...ask, pointInTime: at })
    expect(without.structuredContent).toMatchObject({ leavesOut: null })
    expect(without.structuredContent?.['deniedBy']).toHaveLength(2)
    expect(JSON.stringify(without.content)).toContain('refused for a person too')
    const broken = await read('')
    expect(broken.body).toMatchObject({
      reaches: { at: backup.finishedAt, bound: 'at_least' },
      archive: { continuous: false },
      window: null,
      notKnown: expect.arrayContaining(['replay_past_gap']),
    })
    // A gap the node saw stays one when a later listing failed at the same end.
    await gap('{}', '{"unlisted": true}')
    expect((await read('')).body.archive.continuous).toBe(false)
    await gap('{"unlisted": true}')
    const unlisted = await read('')
    expect(unlisted.body.archive.continuous).toBeNull()
    expect(unlisted.body.notKnown).toContain('archive_gaps')
    expect(unlisted.body.notKnown).not.toContain('replay_past_gap')
    await node.stop()
  })

  it('reads a list of any length completely, page by page', async () => {
    const { w, node, host } = await setup('nonprod')
    await adopt(w)
    host.gaps = 70
    host.older = 600
    const done = await refresh(w)
    expect([done.state, done.verificationOutcome, done.failure], JSON.stringify(done)).toEqual([
      'succeeded',
      'passed',
      undefined,
    ])
    expect(host.calls.filter((c) => c.startsWith('backup.list'))).toEqual([
      'backup.list@2',
      'backup.list@2',
    ])
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(catalog.body.repositories[0]).toMatchObject({ state: 'active' })
    expect(catalog.body.repositories[0].incompleteReason).toBeUndefined()
    const [coverage] = catalog.body.walCoverage
    expect([coverage.gapCount, coverage.gaps.length]).toEqual([70, 64])
    // The newest gap: from the end of 0x9A to the start of 0x9C.
    expect(coverage.gaps[63]).toEqual({ fromLsn: '0/9B000000', toLsn: '0/9C000000' })
    const stored = await db.asSuperuser((c) =>
      c.query(
        `SELECT count(*)::int AS n FROM backups.catalog k JOIN backups.repositories USING (repository_id) WHERE cluster_id = $1`,
        [w.clusterId],
      ),
    )
    expect(stored.rows[0]?.n).toBe(601)
    await node.stop()
  })

  it('says why the list of an older agent is incomplete, and what to do', async () => {
    const { w, node, host } = await setup('nonprod', ['backup.list@2'])
    const repositoryId = await adopt(w)
    host.gaps = 70
    const done = await refresh(w)
    expect(host.calls).toContain('backup.list@1')
    expect([done.state, done.verificationOutcome, done.errorCode, done.failure?.reason]).toEqual([
      'verification_failed',
      'failed',
      'VERIFICATION_FAILED',
      'wal_gaps_over_limit',
    ])
    expect(done.failure?.remediation).toMatch(/[Uu]pdate the node agent/)
    expect(done.resolution?.reason).not.toMatch(/verify\.sql/)
    const list = await owner.browser.call(
      'GET',
      `/api/v1/clusters/${w.clusterId}/backup-repositories`,
    )
    expect(
      list.body.repositories.find((r: { id: string }) => r.id === repositoryId).reconciliation,
    ).toMatchObject({ outcome: 'partial', reason: 'wal_gaps_over_limit' })
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    expect(catalog.body.repositories[0].incompleteReason).toBe('wal_gaps_over_limit')
    await node.stop()
  })

  it('names a damaged journal of the agent and the next step, not only that a step failed', async () => {
    const { w, node, host } = await setup('nonprod')
    await adopt(w)
    host.journalCorrupt = true
    const failed = await refresh(w)
    expect([failed.state, failed.errorCode, failed.failure?.reason]).toEqual([
      'failed',
      'NODE_CAPABILITY_FAILED',
      'journal_corrupt',
    ])
    expect(failed.failure?.remediation).toContain('journal')
    // A plain inspection says it too.
    const inspected = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.status@1',
      clusterId: w.clusterId,
      args: {},
    })
    await drive()
    const read = await view(inspected.body.id)
    expect([read.state, read.errorCode, read.failure?.reason]).toEqual([
      'failed',
      'NODE_CAPABILITY_FAILED',
      'journal_corrupt',
    ])
    host.journalCorrupt = false
    expect((await refresh(w)).state).toBe('succeeded')
    await node.stop()
  })

  /** A backup run whose start the node refused for so long that its outcome stays unknown. */
  async function unknownRun() {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    await planAndApply(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
    host.journalCorrupt = true
    // The refused start settles after its window: move its statement into the past meanwhile.
    const aged = setInterval(() => {
      void db
        .asSuperuser(async (c) => {
          await c.query(`SET session_replication_role = replica`)
          await c.query(
            `UPDATE nodes.jobs SET completed_at = completed_at - interval '1 hour'
              WHERE capability = 'backup.run@1' AND completed_at > now() - interval '30 minutes'`,
          )
        })
        .catch(() => undefined)
    }, 500)
    const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-runs`, {
      repositoryId,
      kind: 'incremental',
    }).finally(() => clearInterval(aged))
    host.journalCorrupt = false
    return { w, node, host, repositoryId, operation }
  }

  const runOf = async (operationId: string) =>
    (
      await db.asSuperuser((c) =>
        c.query(
          `SELECT state, error_code, finished_at IS NOT NULL AS finished FROM backups.runs WHERE operation_id = $1`,
          [operationId],
        ),
      )
    ).rows[0]

  it('says why the outcome of a run is unknown while the node refuses every job', async () => {
    const { node, operation } = await unknownRun()
    // A refused delivery proves nothing about the host: never "not applied", but why it is open.
    expect(
      [operation.state, operation.applyOutcome, operation.errorCode, operation.failure?.reason],
      JSON.stringify(operation),
    ).toEqual(['needs_attention', 'unknown', 'OUTCOME_UNKNOWN', 'journal_corrupt'])
    expect(operation.failure?.remediation).toContain('Do not start the operation again until')
    await node.stop()
  })

  it.each(['the next run', 'the worker'])(
    'a released run never holds back later runs (R-BKP-12): %s closes its row',
    async (by) => {
      const { w, node, repositoryId, operation } = await unknownRun()
      const runs = `/api/v1/clusters/${w.clusterId}/backup-runs`
      const body = { repositoryId, kind: 'incremental' }
      // Open and unreleased, it holds them back, and the worker leaves it alone.
      await findingsPass()
      expect(await runOf(operation.id)).toMatchObject({ state: 'unknown', finished: false })
      const refused = await owner.browser.call('POST', runs, body)
      expect([refused.status, refused.body.code]).toEqual([409, 'REGISTRY_CONFLICT'])

      const release = await planAndApply(`/api/v1/operations/${operation.id}/force-release`, {
        outcome: 'unknown',
        reason: 'The journal of the agent was damaged; no engine runs on the host.',
      })
      expect(release.operation.state).toBe('succeeded')
      if (by === 'the worker') {
        await findingsPass()
        expect(await runOf(operation.id)).toMatchObject({ state: 'lost', finished: true })
      }
      const next = await planAndApply(runs, body)
      expect([next.operation.state, next.operation.errorCode]).toEqual(['succeeded', null])
      expect(await runOf(operation.id)).toMatchObject({
        state: 'lost',
        error_code: 'OUTCOME_UNKNOWN',
      })
      await node.stop()
    },
    60_000,
  )

  /** The newest drill the system started, with what is left of it. */
  async function newestDrill(clusterId: string) {
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT o.operation_id AS id, o.state, x.state AS copy, d.outcome FROM backups.restores x
           JOIN operations.operations o USING (operation_id) JOIN backups.drills d USING (restore_id)
          WHERE x.cluster_id = $1 AND o.actor_kind = 'system' ORDER BY o.created_at DESC LIMIT 1`,
        [clusterId],
      ),
    )
    return rows[0] as { id: string; state: string; copy: string; outcome: string }
  }

  it('removes the copy a drill of the schedule left behind by itself, at any hour', async () => {
    const { w, node, host } = await setup('nonprod')
    await scheduleOnly(w)
    await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    const DAY = 86_400_000
    const night = Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000
    const discards = () => host.calls.filter((c) => c === 'restore.discard@1').length

    host.discardFails = true
    expect(await drillPass(night)).toBeUndefined()
    await drive()
    expect(await newestDrill(w.clusterId)).toMatchObject({ copy: 'ready', outcome: 'failed' })
    expect(discards()).toBe(1)

    // The next pass tries again at once, then not before an hour, however often it looks.
    const now = systemClock.nowMs()
    expect(await drillPass(now)).toBeUndefined()
    await drive()
    expect(discards()).toBe(2)
    await drillPass(now + 60_000)
    await drive()
    expect(discards()).toBe(2)
    host.discardFails = false
    // A server may use the copy: the operation says so and what to do, and the copy stays.
    host.copyInUse = true
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET created_at = created_at - interval '2 hours' WHERE kind = 'restore.discard'`,
      )
    })
    expect(await drillPass(now)).toBeUndefined()
    await drive()
    expect(discards()).toBe(3)
    const { rows: refused } = await db.asSuperuser((c) =>
      c.query(
        `SELECT operation_id AS id FROM operations.operations WHERE kind = 'restore.discard' ORDER BY created_at DESC LIMIT 1`,
      ),
    )
    const shown = await owner.browser.call('GET', `/api/v1/operations/${refused[0].id}`)
    expect(shown.body).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(JSON.stringify(shown.body)).toContain('copy_in_use')
    expect(JSON.stringify(shown.body)).toContain('stop it, then discard the copy again')
    expect(await newestDrill(w.clusterId)).toMatchObject({ copy: 'ready' })
    host.copyInUse = false
    // Ten hours later (the node's last sign of life moves with the clock, so the attempts move back).
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET created_at = created_at - interval '10 hours' WHERE kind = 'restore.discard'`,
      )
    })
    expect(await drillPass(now)).toBeUndefined()
    await drive()
    expect(discards()).toBe(4)
    expect(await newestDrill(w.clusterId)).toMatchObject({ copy: 'discarded', outcome: 'failed' })

    // Two nights later, the verification of a drill ends in an error in the middle: its operation
    // holds the cluster for a person. The copy is removed and the cluster is free again.
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET created_at = created_at - interval '3 days' WHERE kind = 'restore.drill'`,
      )
    })
    expect(await drillPass(night)).toBeUndefined()
    await drive()
    const { id } = await newestDrill(w.clusterId)
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET state = 'needs_attention', verification_outcome = 'error'
          WHERE operation_id = $1`,
        [id],
      )
      await c.query(
        `INSERT INTO operations.operation_locks (domain_key, operation_id) VALUES ($1, $2)`,
        [`cluster:${w.clusterId}:backup`, id],
      )
      await c.query(
        `UPDATE backups.restores SET state = 'restoring', discarded_at = NULL, finished_at = NULL WHERE operation_id = $1`,
        [id],
      )
      await c.query(
        `UPDATE backups.drills SET outcome = 'pending', finished_at = NULL, measured_rto_seconds = NULL
          WHERE restore_id = (SELECT restore_id FROM backups.restores WHERE operation_id = $1)`,
        [id],
      )
    })
    // As long as its run could still go on, a person may have it verified again.
    await drillPass(now)
    await drive()
    expect(await newestDrill(w.clusterId)).toMatchObject({ state: 'needs_attention' })
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE backups.restores SET created_at = created_at - interval '4 hours' WHERE operation_id = $1`,
        [id],
      )
    })
    // A person's discard waits for the operation that holds the cluster; it does not stop the pass.
    const copyIs = (state: string) =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query('UPDATE backups.restores SET state = $2 WHERE operation_id = $1', [id, state])
      })
    await copyIs('failed')
    const restoreId = await db.asSuperuser(
      async (c) =>
        (await c.query('SELECT restore_id FROM backups.restores WHERE operation_id = $1', [id]))
          .rows[0]?.restore_id as string,
    )
    const waiting = await planAndApply(
      `/api/v1/clusters/${w.clusterId}/restores/${restoreId}/discard`,
      {},
    )
    expect(waiting.operation.state).toBe('queued')
    await copyIs('restoring')
    // Also where the schedule and restores were switched off since.
    expect(
      await drillPass(now, { ...EXECUTION, restores: 'disabled', drills: 'disabled' }),
    ).toBeUndefined()
    await drive()
    expect(await newestDrill(w.clusterId)).toEqual({
      id,
      state: 'verification_failed',
      copy: 'discarded',
      outcome: 'aborted',
    })
    await node.stop()
  })

  it('finishes a drill of the schedule through a short failure of the Control Store', async () => {
    const { w, node } = await setup('nonprod')
    await scheduleOnly(w)
    await adopt(w)
    await refresh(w)
    const listed = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    await verifyBackup(w.clusterId, listed.body.backups[0].id)
    // Three times something fails, once each: counting the source, the lease during the discard,
    // and the write of the outcome after the copy is gone.
    await db.asSuperuser((c) =>
      c.query(`CREATE SCHEMA drill_test; CREATE SEQUENCE drill_test.census; CREATE SEQUENCE drill_test.lease;
        CREATE SEQUENCE drill_test.outcome;
        CREATE FUNCTION drill_test.fail_once() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval(TG_ARGV[0]) = 1 THEN
            IF TG_ARGV[0] = 'drill_test.lease' THEN
              UPDATE operations.operations SET lease_expires_at = clock_timestamp() - interval '1 second'
               WHERE operation_id = NEW.operation_id;
            ELSE
              RAISE EXCEPTION 'outage' USING ERRCODE = '57P01';
            END IF;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER drill_census BEFORE INSERT ON nodes.jobs FOR EACH ROW
          WHEN (NEW.capability = 'postgres.census@1') EXECUTE FUNCTION drill_test.fail_once('drill_test.census');
        CREATE TRIGGER drill_lease AFTER UPDATE ON nodes.jobs FOR EACH ROW
          WHEN (NEW.capability = 'restore.discard@1') EXECUTE FUNCTION drill_test.fail_once('drill_test.lease');
        CREATE TRIGGER drill_outcome BEFORE UPDATE ON backups.drills FOR EACH ROW
          WHEN (NEW.outcome = 'passed') EXECUTE FUNCTION drill_test.fail_once('drill_test.outcome')`),
    )
    try {
      const DAY = 86_400_000
      await drillPass(Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000)
      await drive()
      const failures = await db.asSuperuser((c) =>
        c.query(`SELECT (SELECT last_value FROM drill_test.census)::int AS census,
          (SELECT last_value FROM drill_test.lease)::int AS lease,
          (SELECT last_value FROM drill_test.outcome)::int AS outcome`),
      )
      // The outcome is written once more, never by the worker that lost the lease.
      expect(failures.rows[0]).toMatchObject({ outcome: 2 })
      expect(failures.rows[0]?.census).toBeGreaterThan(1)
      expect(failures.rows[0]?.lease).toBeGreaterThan(1)
    } finally {
      await db.asSuperuser((c) => c.query('DROP SCHEMA drill_test CASCADE'))
    }
    const drill = await newestDrill(w.clusterId)
    expect(drill).toMatchObject({ state: 'succeeded', copy: 'discarded', outcome: 'passed' })
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT p ->> 'name' AS name FROM backups.restores, jsonb_array_elements(phases) p WHERE operation_id = $1`,
        [drill.id],
      ),
    )
    const compared = await db.asSuperuser((c) =>
      c.query(
        `SELECT k ->> 'outcome' AS outcome FROM backups.restores, jsonb_array_elements(checks) k
          WHERE operation_id = $1 AND k ->> 'check' = 'source_comparison'`,
        [drill.id],
      ),
    )
    expect(compared.rows).toEqual([{ outcome: 'passed' }])
    const names = rows.map((r) => r.name)
    expect(new Set(names).size).toBe(names.length)
    await node.stop()
  })

  it('gives way to an operation somebody asked for, and says nothing about the backup', async () => {
    const { w, node, host } = await setup('nonprod')
    await scheduleOnly(w)
    await adopt(w)
    await refresh(w)
    const DAY = 86_400_000
    const night = Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    const ended = async () => {
      const { id, copy, outcome } = await newestDrill(w.clusterId)
      return {
        state: (await view(id)).state,
        reason: (await errorDetail(id))?.['reason'],
        copy,
        outcome,
      }
    }

    const { repositoryId } = (await read('backups')).backups[0]
    await planAndApply(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
    // Somebody's backup run, queued after what the system started.
    const asked = async () => {
      const calls = (name: string) => host.calls.filter((call) => call === name).length
      const before = calls('backup.run@1')
      const looks = calls('run.status@2')
      const lane = drive()
      await vi.waitFor(() => expect(calls('run.status@2')).toBeGreaterThan(looks), 20_000)
      // The worker's other lane.
      await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-runs`, {
        repositoryId,
        kind: 'incremental',
      })
      await lane
      await drive()
      expect(calls('backup.run@1')).toBe(before + 1)
    }

    // The pause between two looks, 30 seconds otherwise.
    const drillKind = kinds.find((k) => k.kind === 'restore.drill') as unknown as {
      d: { statusPollMs?: number; execution: () => BackupExecutionConfig }
    }
    drillKind.d.statusPollMs = 50
    const cancels = () => host.calls.filter((call) => call === 'run.cancel@1').length

    // Its worker is lost while the cancel is answered badly.
    await db.asSuperuser((c) =>
      c.query(`CREATE SCHEMA way_test; CREATE SEQUENCE way_test.lost;
        CREATE FUNCTION way_test.lose() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval('way_test.lost') = 1 THEN
            UPDATE operations.operations SET lease_expires_at = clock_timestamp() - interval '1 second'
             WHERE operation_id = NEW.operation_id;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER lose AFTER UPDATE ON nodes.jobs FOR EACH ROW
          WHEN (NEW.capability = 'run.cancel@1' AND NEW.state = 'completed') EXECUTE FUNCTION way_test.lose()`),
    )
    const [backup] = (await read('backups')).backups
    await verifyBackup(w.clusterId, backup.id)
    host.restoreHangs = 60_000
    host.cancelInterrupted = true
    expect(await drillPass(night)).toBeUndefined()
    await asked()
    await db.asSuperuser((c) => c.query('DROP SCHEMA way_test CASCADE'))
    host.cancelInterrupted = false
    // Its copy goes, and no finding opens.
    expect(await ended()).toEqual({
      state: 'verification_failed',
      reason: 'gave_way',
      copy: 'discarded',
      outcome: 'aborted',
    })
    await findingsPass()
    expect(await openFindings(w.clusterId)).not.toContain('backup_drill_failed')

    // A cancel that does not arrive is asked for again, until the run is over.
    const later = () =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query(
          `UPDATE operations.operations SET created_at = created_at - interval '3 days' WHERE kind = 'restore.drill'`,
        )
      })
    await later()
    host.canceled = false
    host.cancelLost = true
    const lostBefore = cancels()
    expect(await drillPass(night)).toBeUndefined()
    const gone = asked()
    await vi.waitFor(() => expect(cancels()).toBeGreaterThan(lostBefore), {
      timeout: 20_000,
      interval: 20,
    })
    host.cancelLost = false
    await gone
    expect(await newestDrill(w.clusterId)).toMatchObject({ copy: 'discarded', outcome: 'aborted' })
    await findingsPass()
    expect(await openFindings(w.clusterId)).not.toContain('backup_drill_failed')

    // What a check found before stays found.
    await later()
    host.canceled = false
    amcheckOutcome = 'failed'
    expect(await drillPass(night)).toBeUndefined()
    await asked()
    amcheckOutcome = 'passed'
    expect(await newestDrill(w.clusterId)).toMatchObject({ outcome: 'failed' })

    // A run that failed while the node never got the cancel failed by itself.
    await later()
    host.canceled = false
    host.cancelUnsent = true
    await db.asSuperuser((c) =>
      c.query(`CREATE SCHEMA way_test;
        CREATE FUNCTION way_test.unsent() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.first_dispatched_at := NULL; RETURN NEW; END $$;
        CREATE TRIGGER unsent BEFORE UPDATE ON nodes.jobs FOR EACH ROW
          WHEN (NEW.capability = 'run.cancel@1' AND NEW.state = 'completed') EXECUTE FUNCTION way_test.unsent();
        GRANT USAGE ON SCHEMA way_test TO PUBLIC`),
    )
    expect(await drillPass(night)).toBeUndefined()
    await asked()
    await db.asSuperuser((c) => c.query('DROP SCHEMA way_test CASCADE'))
    host.cancelUnsent = false
    expect(await newestDrill(w.clusterId)).toMatchObject({ outcome: 'failed' })

    // Its schedule is switched off: one that restores is stopped, one that waits does not start.
    const { execution } = drillKind.d
    const off = () => ({ ...EXECUTION, drills: 'disabled' as const })
    await later()
    host.canceled = false
    host.restoreHangs = 60_000
    expect(await drillPass(night)).toBeUndefined()
    const looks = host.calls.filter((call) => call === 'run.status@2').length
    const stopped = drive()
    await vi.waitFor(
      () =>
        expect(host.calls.filter((call) => call === 'run.status@2').length).toBeGreaterThan(looks),
      20_000,
    )
    drillKind.d.execution = off
    await stopped
    expect(await newestDrill(w.clusterId)).toMatchObject({ copy: 'discarded', outcome: 'aborted' })
    drillKind.d.execution = execution
    await later()
    host.canceled = false
    const restores = () => host.calls.filter((call) => call === 'restore.execute@2').length
    const restoresBefore = restores()
    expect(await drillPass(night)).toBeUndefined()
    drillKind.d.execution = off
    await drive()
    expect(restores()).toBe(restoresBefore)

    drillKind.d.execution = execution

    // Not for an operation that waits for a third one: it would not start any sooner.
    await later()
    host.canceled = false
    host.restoreHangs = undefined
    host.restoreLooks = 2
    expect(await drillPass(night)).toBeUndefined()
    const waiting = await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      const { rows } = await c.query(
        `SELECT operation_id AS id FROM operations.operations
          WHERE actor_kind = 'human' AND state = 'succeeded' ORDER BY created_at DESC LIMIT 2`,
      )
      const [id, holder] = rows.map((r) => r.id as string)
      await c.query(
        `UPDATE operations.operations SET state = 'queued', kind = 'backup.verify', apply_outcome = 'not_started',
           verification_outcome = 'pending' WHERE operation_id = $1`,
        [id],
      )
      await c.query(
        `INSERT INTO operations.operation_locks (domain_key, operation_id) VALUES ('node:nod_01M70000000000000000000C01:packages', $1)`,
        [holder],
      )
      await c.query(
        `INSERT INTO operations.operation_events (operation_id, kind, detail)
         VALUES ($1, 'locks_waiting', jsonb_build_object('domain', 'node:nod_01M70000000000000000000C01:packages', 'blockingOperationId', $2::text))`,
        [id, holder],
      )
      return id
    })
    const cancelsBefore = cancels()
    await drive()
    expect(cancels()).toBe(cancelsBefore)
    expect(await newestDrill(w.clusterId)).toMatchObject({ state: 'succeeded', outcome: 'passed' })
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `DELETE FROM operations.operation_locks WHERE domain_key = 'node:nod_01M70000000000000000000C01:packages'`,
      )
      await c.query(`UPDATE operations.operations SET state = 'canceled' WHERE operation_id = $1`, [
        waiting,
      ])
    })

    // Not a drill a person started, which needs no schedule; and the system never removes its copy.
    host.canceled = false
    host.restoreHangs = undefined
    host.discardFails = true
    const byHand = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId: backup.repositoryId,
      selection: { kind: 'latest' },
    })
    expect(byHand.operation.state).toBe('verification_failed')
    const before = host.calls.filter((c) => c === 'restore.discard@1').length
    host.discardFails = false
    expect(await drillPass(systemClock.nowMs())).toBe('none_due')
    await drive()
    expect(host.calls.filter((c) => c === 'restore.discard@1').length).toBe(before)
    delete drillKind.d.statusPollMs
    await node.stop()
  }, 180_000)

  it('cancels a drill of the schedule that does not end within three hours, and removes its copy', async () => {
    const { w, node, host } = await setup('nonprod')
    await scheduleOnly(w)
    await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    const DAY = 86_400_000
    host.restoreHangs = 3 * 3_600_000 + 60_000
    const later = () =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query(
          `UPDATE operations.operations SET created_at = created_at - interval '2 days' WHERE kind = 'restore.drill'`,
        )
      })
    // One that failed by itself failed, also after that time.
    host.restoreBreaks = true
    host.canceled = true
    expect(await drillPass(Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000)).toBeUndefined()
    await drive()
    expect(await newestDrill(w.clusterId)).toMatchObject({ outcome: 'failed' })
    await later()
    host.restoreBreaks = false
    host.canceled = false
    host.calls.length = 0
    await drillPass(Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000)
    await drive()
    expect(host.calls.filter((c) => /^(run.cancel|restore.discard)/.test(c))).toEqual([
      'run.cancel@1',
      'restore.discard@1',
    ])
    expect(await newestDrill(w.clusterId)).toMatchObject({
      state: 'verification_failed',
      copy: 'discarded',
      outcome: 'aborted',
    })
    // It is not tried again within the week.
    await later()
    expect(await drillPass(Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000)).toBe('refused')
    expect(logLines.filter((l) => l.includes('scheduled_drill_refused')).at(-1)).toContain(
      'drill_too_long',
    )
    await node.stop()

    // The cancel did not arrive: the run goes on on the host. The next pass ends it, then removes the copy.
    const away = await setup('nonprod')
    await scheduleOnly(away.w)
    await adopt(away.w)
    await refresh(away.w)
    const listed = await owner.browser.call('GET', `/api/v1/clusters/${away.w.clusterId}/backups`)
    await verifyBackup(away.w.clusterId, listed.body.backups[0].id)
    away.host.restoreHangs = 3 * 3_600_000 + 60_000
    away.host.cancelLost = true
    await drillPass(Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000)
    await drive()
    expect(await newestDrill(away.w.clusterId)).toMatchObject({
      state: 'verification_failed',
      copy: 'needs_attention',
      outcome: 'aborted',
    })
    away.host.cancelLost = false
    expect(await drillPass(systemClock.nowMs())).toBeUndefined()
    await drive()
    expect(away.host.calls.filter((c) => /^(run.cancel|restore.discard)/.test(c))).toEqual([
      'run.cancel@1',
      'restore.discard@1',
      'run.cancel@1',
      'run.cancel@1',
      'restore.discard@1',
    ])
    expect(await newestDrill(away.w.clusterId)).toMatchObject({ copy: 'discarded' })
    await away.node.stop()
  })

  it('judges the drills of each repository by its own', async () => {
    const { w, node } = await setup('nonprod')
    const first = await adopt(w)
    const second = 'bkr_01M4S9000000000000000000R3'
    const DAY = 86_400_000
    const now = systemClock.nowMs()
    // `drills`: repository, days before now, outcome.
    const findings = async (
      adopted: number,
      drills: readonly (readonly [string, number, 'passed' | 'failed' | 'aborted'])[],
    ) => {
      await db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query('DELETE FROM backups.drills WHERE cluster_id = $1', [w.clusterId])
        await c.query('DELETE FROM backups.repositories WHERE repository_id = $1', [second])
        await c.query(
          `UPDATE backups.repositories SET created_at = now() - interval '90 days' WHERE repository_id = $1`,
          [first],
        )
        await c.query(
          `INSERT INTO backups.repositories SELECT (jsonb_populate_record(r, jsonb_build_object(
             'repository_id', $2::text, 'repo_index', 3, 'prefix', 'third/',
             'created_at', now() - $3::int * interval '1 day'))).* FROM backups.repositories r WHERE repository_id = $1`,
          [first, second, adopted],
        )
        for (const [repositoryId, days, outcome] of drills) {
          const restoreId = newId('rst', now)
          const at = new Date(now - days * DAY).toISOString()
          await c.query(
            `INSERT INTO backups.restores (restore_id, cluster_id, purpose, state, repository_id, destination_kind, node_id,
               plan_id, checks, created_at, finished_at, discarded_at)
             VALUES ($1, $2, 'drill', 'discarded', $3, 'scratch', $5, (SELECT plan_id FROM operations.plans LIMIT 1),
               '[{"check":"census","outcome":"passed"}]', $4, $4, $4)`,
            [restoreId, w.clusterId, repositoryId, at, node.nodeId],
          )
          await c.query(
            `INSERT INTO backups.drills (drill_id, cluster_id, restore_id, repository_id, selection, mode, outcome, created_at, started_at, finished_at)
             VALUES ($1, $2, $3, $4, 'latest', 'control_plane', $5, $6, $6, $6)`,
            [newId('drl', now), w.clusterId, restoreId, repositoryId, outcome, at],
          )
        }
      })
      await storeOf(db, 'exdb_worker').transaction('test.findings', (tx) =>
        maintainDrillFindings(tx, now, 'disabled', true),
      )
      return (await openFindings(w.clusterId)).filter((f) => f.startsWith('backup_drill'))
    }
    // The pass of the first one, or a drill that was stopped, says nothing about the second one.
    const failed = [first, 9, 'passed'] as const
    expect(await findings(90, [failed, [second, 2, 'failed'], [first, 1, 'passed']])).toEqual([
      'backup_drill_failed',
    ])
    expect(
      await findings(90, [
        [first, 3, 'passed'],
        [second, 2, 'failed'],
        [second, 1, 'aborted'],
      ]),
    ).toEqual(['backup_drill_failed'])
    expect(
      await findings(90, [
        [second, 2, 'failed'],
        [second, 1, 'passed'],
      ]),
    ).toEqual([])
    // Never drilled: two turns of nine days and two more, from the cluster's first pass or its adoption.
    expect(
      await findings(90, [
        [first, 19, 'passed'],
        [first, 1, 'passed'],
      ]),
    ).toEqual([])
    expect(
      await findings(90, [
        [first, 21, 'passed'],
        [first, 1, 'passed'],
      ]),
    ).toEqual(['backup_drill_overdue'])
    expect(
      await findings(5, [
        [first, 21, 'passed'],
        [first, 1, 'passed'],
      ]),
    ).toEqual([])
    await node.stop()
  })

  it('makes the restore of a drill that ended in the middle discardable (R-BKP-12)', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    await verifyBackup(w.clusterId, catalog.body.backups[0].id)
    const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect(operation.state).toBe('succeeded')
    // As a released operation leaves them: the operation is over, its rows are still open.
    const id = String(
      (
        await db.asSuperuser(async (c) => {
          await c.query('BEGIN')
          await c.query('SET LOCAL session_replication_role = replica')
          const { rows } = await c.query(
            `UPDATE backups.restores SET state = 'restoring', discarded_at = NULL, finished_at = NULL
              WHERE operation_id = $1 RETURNING restore_id`,
            [operation.id],
          )
          await c.query(
            `UPDATE backups.drills SET outcome = 'pending', finished_at = NULL, measured_rto_seconds = NULL WHERE restore_id = $1`,
            [rows[0]?.restore_id],
          )
          await c.query('COMMIT')
          return rows
        })
      )[0]?.restore_id,
    )
    await findingsPass()
    const after = await db.asSuperuser((c) =>
      c.query(
        `SELECT x.state, d.outcome FROM backups.restores x JOIN backups.drills d USING (restore_id) WHERE restore_id = $1`,
        [id],
      ),
    )
    expect(after.rows).toEqual([{ state: 'needs_attention', outcome: 'aborted' }])
    const discard = await planAndApply(`/api/v1/clusters/${w.clusterId}/restores/${id}/discard`, {})
    expect(discard.operation.state).toBe('succeeded')
    await node.stop()
  })

  it('confirms a finished run later when its list could not be read, without another backup', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    await planAndApply(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
    host.listRefused = true
    const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-runs`, {
      repositoryId,
      kind: 'incremental',
    })
    expect(
      [operation.state, operation.errorCode, operation.failure?.reason],
      JSON.stringify(operation),
    ).toEqual(['needs_attention', 'VERIFICATION_ERROR', 'backup_list_not_read'])
    expect(operation.resolution?.reason).not.toContain('migration')
    host.listRefused = false
    // Days later, and the node no longer answers for the run: its recorded end still counts.
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE backups.runs SET started_at = started_at - interval '3 days' WHERE operation_id = $1`,
        [operation.id],
      )
      await c.query('COMMIT')
    })
    host.runs.clear()
    const started = host.calls.filter((c) => c === 'backup.run@1').length
    const retried = await owner.browser.call(
      'POST',
      `/api/v1/operations/${operation.id}/retry-verification`,
      {},
    )
    expect([retried.status, retried.body?.code]).toEqual([202, undefined])
    await drive()
    expect(await view(operation.id)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    expect(host.calls.filter((c) => c === 'backup.run@1')).toHaveLength(started)
    await node.stop()
  })

  it('offers a random point in time after a refresh alone: the refresh records the archive time (VC-062)', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    // No wal.archive_status@1 inspection before: the refresh reads it itself.
    expect((await refresh(w)).state).toBe('succeeded')
    expect(host.calls).toContain('wal.archive_status@1')
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = catalog.body.backups[0].id as string
    const verified = await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`,
      {},
    )
    expect(verified.status, JSON.stringify(verified.body)).toBe(202)
    await drive()
    expect((await view(verified.body.id)).state).toBe('succeeded')
    const planned = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'pitr_random' },
    })
    expect(
      [planned.status, planned.body?.code, planned.body?.decision],
      JSON.stringify(planned.body),
    ).toEqual([201, undefined, 'allow'])
    await node.stop()
  })

  it('ends a verification, a refresh and a drill at once with a named code on a wrong key or a deleted repository (VC-061)', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = catalog.body.backups[0].id as string
    const verifyOnce = async () => {
      const verified = await owner.browser.call(
        'POST',
        `/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`,
        {},
      )
      expect([verified.status, verified.body?.code], JSON.stringify(verified.body)).toEqual([
        202,
        undefined,
      ])
      const started = Date.now()
      await drive()
      return { operation: await view(verified.body.id), seconds: (Date.now() - started) / 1000 }
    }
    // A passed verification first: the drill below is allowed.
    expect((await verifyOnce()).operation.state).toBe('succeeded')

    for (const [damage, reason] of [
      ['wrong_key', 'repository_unreadable'],
      ['deleted', 'repository_missing'],
    ] as const) {
      host.damage = damage
      host.calls.length = 0
      const { operation, seconds } = await verifyOnce()
      expect(
        [
          operation.state,
          operation.applyOutcome,
          operation.errorCode,
          (await errorDetail(operation.id))?.['reason'],
        ],
        `${damage}: ${JSON.stringify(operation)}`,
      ).toEqual(['failed', 'not_applied', 'BACKUP_REPOSITORY_UNAVAILABLE', reason])
      // The refusal ends it: no wait for a run that never began.
      expect(seconds).toBeLessThan(20)
      expect(host.calls).not.toContain('run.status@1')
      const refreshed = await refresh(w)
      const repositories = (await errorDetail(refreshed.id))?.['repositories']
      expect(
        [refreshed.state, refreshed.errorCode, repositories],
        `${damage}: ${JSON.stringify(refreshed)}`,
      ).toEqual([
        'failed',
        'BACKUP_REPOSITORY_UNAVAILABLE',
        [{ repositoryId, errorCode: 'BACKUP_REPOSITORY_UNAVAILABLE', reason }],
      ])
    }
    // A drill on the deleted repository names it missing, not a foreign stanza.
    const drill = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect(
      [
        drill.operation.state,
        drill.operation.errorCode,
        (await errorDetail(drill.operation.id))?.['refusals'],
      ],
      JSON.stringify(drill.operation),
    ).toEqual(['failed', 'BACKUP_REPOSITORY_UNAVAILABLE', ['repository_missing']])
    host.damage = undefined
    await node.stop()
  })

  it('passes a drill whose amcheck was not run where the extension is missing, and fails one whose amcheck failed (TC-010, D-02)', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = catalog.body.backups[0].id as string
    const verified = await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`,
      {},
    )
    expect(verified.status).toBe(202)
    await drive()
    const drillOutcomes: string[] = []
    try {
      for (const outcome of ['not_run', 'failed'] as const) {
        amcheckOutcome = outcome
        const drill = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
          repositoryId,
          selection: { kind: 'latest' },
        })
        drillOutcomes.push(`${outcome}:${drill.operation.state}`)
        const restores = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/restores`)
        // The newest restore first: the amcheck check keeps its outcome and its detail, whatever the drill's.
        expect(restores.body.restores[0].checks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ check: 'amcheck', outcome, detail: AMCHECK_DETAIL }),
          ]),
        )
      }
    } finally {
      amcheckOutcome = 'passed'
    }
    expect(drillOutcomes).toEqual(['not_run:succeeded', 'failed:verification_failed'])
    const drills = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/drills`)
    expect(drills.body.drills.map((d: { outcome: string }) => d.outcome).slice(0, 2)).toEqual([
      'failed',
      'passed',
    ])
    await node.stop()
  })

  it('never passes a drill that brought back no table, was not counted, or lacks a production database', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    const backupId = (await read('backups')).backups[0].id as string
    // Files checked is not restored and counted.
    await verifyBackup(w.clusterId, backupId)
    expect((await read('backups')).backups[0]).toMatchObject({
      verification: { state: 'passed' },
      restoreTest: { state: 'never' },
    })
    // Both databases were registered after the backup, yet before the newest archived WAL, which the
    // drill replays: the restored cluster must hold them.
    await placeTarget(db, w, 'prod')
    await db.asSuperuser(async (c) => {
      await c.query(`SET session_replication_role = replica`)
      await c.query(
        `UPDATE registry.placements SET valid_from =
           (SELECT max(w.max_archived_at) FROM backups.wal_coverage w
              JOIN backups.repositories r USING (repository_id) WHERE r.cluster_id = $1)
          WHERE database_id IN (SELECT database_id FROM registry.databases WHERE cluster_id = $1)`,
        [w.clusterId],
      )
    })
    const holds = (databases: Record<string, number>): JsonObject => ({
      nextTransactionId: 48_211,
      roles: 3,
      databases: Object.entries(databases).map(([name, tables]) => ({
        name,
        tables,
        emptyTables: 0,
        rows: 10 * tables,
        grants: 0,
        policies: 0,
      })),
    })
    const present = 'databases_present'
    const cases: [string, JsonObject | null, 'passed' | 'failed', Record<string, string>][] = [
      // The node fails zero tables itself; its word alone is not believed either.
      [
        'zero tables',
        holds({ app_production: 0, app_staging: 0 }),
        'passed',
        { census: 'failed', [present]: 'failed' },
      ],
      ['not counted', null, 'failed', { census: 'failed', [present]: 'error' }],
      ['database missing', holds({ app_staging: 12 }), 'passed', { [present]: 'failed' }],
      [
        'production database empty',
        holds({ app_production: 0, app_staging: 12 }),
        'passed',
        { census: 'passed', [present]: 'failed' },
      ],
      [
        'whole',
        holds({ app_production: 12, app_staging: 0 }),
        'passed',
        { census: 'passed', [present]: 'passed' },
      ],
    ]
    // This test is about the restored side alone.
    sourceCensus = new NodeFailure([], 'the cluster cannot be reached')
    for (const [name, numbers, said, checks] of cases) {
      census = numbers
      censusOutcome = said
      const drill = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
        repositoryId,
        selection: { kind: 'latest' },
      })
      const passes = name === 'whole'
      expect([name, drill.operation.state]).toEqual([
        name,
        passes ? 'succeeded' : 'verification_failed',
      ])
      const restore = (await read('restores')).restores[0]
      const outcomes = Object.fromEntries(
        restore.checks.map((k: { check: string; outcome: string }) => [k.check, k.outcome]),
      )
      expect(outcomes, name).toMatchObject(checks)
      expect((await read('drills')).drills[0].outcome, name).toBe(passes ? 'passed' : 'failed')
      expect((await read('backups')).backups[0].restoreTest.state, name).toBe(
        passes ? 'passed' : 'failed',
      )
    }
    await node.stop()
  })

  const SNAPSHOT = 'ab'.repeat(32)
  const LOGICAL = {
    layer: 'l2_logical',
    engine: 'restic',
    provider: 's3_compatible',
    location: { ...ADOPT.location, stanza: null, repoIndex: null },
  }
  /** A cluster whose only repository holds one logical backup; returns that backup's id. */
  async function logicalWorld(without: readonly string[] = []) {
    const s = await setup('nonprod', without)
    s.host.labels = [SNAPSHOT]
    s.host.logical = true
    const adopted = await planAndApply(
      `/api/v1/clusters/${s.w.clusterId}/backup-repositories`,
      LOGICAL,
    )
    expect(adopted.operation.state).toBe('succeeded')
    expect((await refresh(s.w)).state).toBe('succeeded')
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${s.w.clusterId}/backups`)
    expect(catalog.body.backups[0]).toMatchObject({ engineLabel: SNAPSHOT, kind: 'logical' })
    return { ...s, backupId: catalog.body.backups[0].id as string }
  }
  const verifyOf = (w: World, backupId: string) =>
    owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`, {})

  it('verifies a logical backup, says why one did not pass, and claims nothing about the cluster', async () => {
    const { w, node, host, backupId } = await logicalWorld()
    for (const [errors, reason, verification] of [
      [1, 'backup_damaged', 'failed'],
      [null, 'backup_not_read', 'failed'],
      [0, undefined, 'passed'],
    ] as const) {
      host.verifyErrors = errors
      const started = await verifyOf(w, backupId)
      expect(started.status, JSON.stringify(started.body)).toBe(202)
      await drive()
      const done = await view(started.body.id)
      expect(done.verificationOutcome).toBe(verification)
      expect(done.failure?.reason).toBe(reason)
      if (reason !== undefined) expect(done.failure?.remediation).toContain('verify')
      expect(done.resolution?.reason ?? '').not.toMatch(/verify\.sql|migration/)
      const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
      expect(catalog.body.backups[0].verification.state).toBe(verification)
      expect(catalog.body.protection.reasons).toContain('no_verified_backup')
      expect(catalog.body.protection).toMatchObject({
        state: 'unprotected',
        lastVerifiedBackupAt: null,
        rpo: { basis: 'none' },
      })
    }
    expect(verifiedSnapshot).toMatchObject({ snapshot: SNAPSHOT })
    expect(host.calls).not.toContain('backup.verify@1')
    await node.stop()
  })

  it('tells beside the backup that its check waits, runs and how it ended, and never queues a second one', async () => {
    const { w, node, host } = await setup('nonprod')
    await adopt(w)
    await refresh(w)
    const entry = async () =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)).body.backups[0]
    const backupId = (await entry()).id as string
    expect((await entry()).latestCheck).toBeUndefined()
    // Two at once, as two people press the button: one operation, and both are answered with it.
    const [one, two] = await Promise.all([verifyOf(w, backupId), verifyOf(w, backupId)])
    expect([one.status, two.status]).toEqual([202, 202])
    expect(two.body.id).toBe(one.body.id)
    expect((await entry()).latestCheck).toMatchObject({
      operationId: one.body.id,
      state: 'waiting',
      reason: null,
      startedAt: null,
      finishedAt: null,
    })
    host.busy = true
    const working = drive()
    await vi.waitFor(
      async () => {
        const check = (await entry()).latestCheck
        expect(check).toMatchObject({ operationId: one.body.id, state: 'running' })
        expect(check.startedAt).not.toBeNull()
      },
      { timeout: 20_000, interval: 200 },
    )
    expect((await verifyOf(w, backupId)).body.id).toBe(one.body.id)
    host.busy = false
    await working
    expect(await entry()).toMatchObject({
      verification: { state: 'passed' },
      latestCheck: { operationId: one.body.id, state: 'passed', reason: null },
    })
    // A check that ended is no answer to the next request; one that read nothing says so.
    host.damage = 'deleted'
    const lost = await verifyOf(w, backupId)
    expect(lost.body.id).not.toBe(one.body.id)
    await drive()
    const after = await entry()
    expect(after.verification.state).toBe('passed')
    expect(after.latestCheck).toMatchObject({
      operationId: lost.body.id,
      state: 'not_finished',
      reason: 'repository_missing',
    })
    expect(after.latestCheck.finishedAt).not.toBeNull()
    // One that ran and could not read the backup proves nothing, and does not leave it checked.
    host.damage = undefined
    host.verifyErrors = null
    await verifyOf(w, backupId)
    await drive()
    expect(await entry()).toMatchObject({
      verification: { state: 'failed' },
      latestCheck: { state: 'not_finished', reason: 'backup_not_read' },
    })
    host.verifyErrors = 2
    const found = await verifyOf(w, backupId)
    await drive()
    expect((await entry()).latestCheck).toMatchObject({
      operationId: found.body.id,
      state: 'failed',
      reason: 'backup_check_failed',
    })
    await node.stop()
  })

  it('does not show an open check to a caller that may not read it, only names it', async () => {
    const { w, node } = await setup('nonprod')
    await adopt(w)
    await refresh(w)
    const listed = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = listed.body.backups[0].id as string
    const open = await verifyOf(w, backupId)
    expect(open.status).toBe(202)
    await owner.reauth()
    const account = await owner.browser.call('POST', '/api/v1/service-accounts', {
      displayName: 'check robot',
    })
    expect(account.status, account.text).toBe(201)
    const binding = await owner.browser.call('POST', '/api/v1/role-bindings', {
      identityId: account.body.id,
      roleId: 'admin',
      scope: { kind: 'global' },
    })
    expect(binding.status, binding.text).toBe(201)
    await owner.reauth()
    await owner.browser.call('POST', `/api/v1/plans/${binding.body.id}/apply`, {})
    await drive()
    const again = await verifyOf(w, backupId)
    const ask = async (scopes: string[]) => {
      await owner.reauth()
      const key = await owner.browser.call(
        'POST',
        `/api/v1/service-accounts/${account.body.id}/api-keys`,
        {
          scopes,
          restrictions: { tiers: ['nonprod'], targets: { kind: 'all' } },
          lifetimeDays: 30,
        },
      )
      expect(key.status, key.text).toBe(201)
      const answer = await app.request(
        `${ORIGIN}/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key.body.secret}`,
            'content-type': 'application/json',
          },
          body: '{}',
        },
      )
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> }
    }
    const narrow = await ask(['backups.run'])
    expect([narrow.status, narrow.body['code']]).toEqual([409, 'OPERATION_CONFLICT'])
    expect(narrow.body['details']).toEqual({ blockingOperationId: again.body.id })
    expect(JSON.stringify(narrow.body)).not.toContain('actor')
    const reads = await ask(['backups.run', 'backups.read'])
    expect([reads.status, reads.body['id']]).toEqual([202, again.body.id])
    await drive()
    await node.stop()
  })

  it('does not name the open check of another cluster', async () => {
    const { w, node } = await setup('nonprod')
    await adopt(w)
    await refresh(w)
    const listed = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = listed.body.backups[0].id as string
    expect((await verifyOf(w, backupId)).status).toBe(202)
    const other = await setup('nonprod')
    const asked = await verifyOf(other.w, backupId)
    expect([asked.status, asked.body?.code]).toEqual([404, 'NOT_FOUND'])
    await drive()
    await node.stop()
    await other.node.stop()
  })

  it('does not call a pgBackRest backup damaged when its verification only reports a problem', async () => {
    const { w, node, host } = await setup('nonprod')
    await adopt(w)
    expect((await refresh(w)).state).toBe('succeeded')
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    host.verifyErrors = 1
    const started = await verifyOf(w, catalog.body.backups[0].id as string)
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    await drive()
    const done = await view(started.body.id)
    expect(done.failure?.reason).toBe('backup_check_failed')
    expect(done.failure?.remediation).toContain('WAL')
    await node.stop()
  })

  it('records a check only where it applies, and on nonprod without an approval', async () => {
    const { w, node } = await logicalWorld()
    const { id } = (
      await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backup-repositories`)
    ).body.repositories[0]
    const record = (subject: string) =>
      owner.browser.call('POST', `/api/v1/backup-repositories/${id}/checks`, {
        subject,
        outcome: 'failed',
        checkedAt: new Date(Date.now() - 60_000).toISOString(),
        observed: 'Seen in a test.',
      })
    const reason = async (subject: string) => {
      const answer = await record(subject)
      return [answer.status, answer.body?.details?.reason]
    }
    // Only pgBackRest has these sub-keys.
    expect(await reason('encryption_subkeys')).toEqual([409, 'check_not_applicable'])
    const lock = await record('deletion_lock')
    expect([lock.status, lock.body?.approvals?.required], lock.text).toEqual([201, 0])
    const retired = await planAndApply(`/api/v1/backup-repositories/${id}/retire`, {
      acknowledge: { storageKept: true, noLongerProtectedByExponetdb: true },
    })
    expect(retired.operation.state).toBe('succeeded')
    expect(await reason('deletion_lock')).toEqual([409, 'repository_retired'])
    // The plan made before does not record anything any more.
    await owner.reauth()
    const late = await owner.browser.call('POST', `/api/v1/plans/${lock.body.id}/apply`, {})
    expect([late.status, late.body?.code]).toEqual([409, 'PLAN_STALE'])
    await node.stop()
  })

  it('lets only a check made after the adoption outweigh a repository declared without a lock', async () => {
    const { w, node } = await setup('nonprod')
    await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-repositories`, {
      ...ADOPT,
      declaredLockMode: 'none',
    })
    const reasons = async () =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)).body.protection
        .reasons as string[]
    const { id } = (
      await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backup-repositories`)
    ).body.repositories[0]
    expect(await reasons()).toContain('lock_ineffective')
    const lock = (checkedAt: number) => ({
      subject: 'deletion_lock',
      outcome: 'passed',
      checkedAt: new Date(checkedAt).toISOString(),
      observed: 'Both were refused.',
    })
    const path = `/api/v1/backup-repositories/${id}/checks`
    const old = await owner.browser.call('POST', path, lock(Date.now() - 3_600_000))
    expect([old.status, old.body?.details?.reason]).toEqual([409, 'check_before_adoption'])
    await planAndApply(path, lock(Date.now() - 1))
    expect(await reasons()).not.toContain('lock_ineffective')
    await node.stop()
  })

  it('refuses to verify a logical backup on an agent that reads only a part of it', async () => {
    const { w, node, host, backupId } = await logicalWorld(['backup.verify@2'])
    const refused = await verifyOf(w, backupId)
    expect([refused.status, refused.body?.code, refused.body?.details?.reason]).toEqual([
      409,
      'CAPABILITY_UNAVAILABLE',
      'capability_unsupported',
    ])
    expect(host.calls).not.toContain('backup.verify@1')
    await node.stop()
  })

  it('holds a drill against the running source cluster and records both sides', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    const drill = async () => {
      const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
        repositoryId,
        selection: { kind: 'latest' },
      })
      return { operation, drill: (await read('drills')).drills[0] }
    }
    const same = await drill()
    expect(censusArgs).toMatchObject({
      beforeTransactionId: 48_211,
      cluster: { systemIdentifier: w.systemIdentifier },
    })
    expect(same).toMatchObject({
      operation: { state: 'succeeded' },
      drill: {
        outcome: 'passed',
        counts: { tables: 12, rows: 3400, roles: 3 },
        // It ran on the cluster's own server, and the record says so.
        comparison: {
          outcome: 'passed',
          host: 'source',
          source: { tables: 14, estimatedRows: 3600, roles: 4 },
        },
      },
    })
    sourceCensus = sourceOf(13)
    expect((await drill()).drill).toMatchObject({
      outcome: 'failed',
      counts: { tables: 12 },
      comparison: { outcome: 'failed', detail: 'app tables: 12 restored, 13 expected' },
    })
    expect(host.calls.filter((c) => c === 'restore.discard@1')).toHaveLength(2)
    // A source that cannot be read is no fault of the backup, and never a match.
    sourceCensus = new NodeFailure([], 'the cluster cannot be reached')
    expect((await drill()).drill).toMatchObject({
      outcome: 'passed',
      comparison: { outcome: 'not_run', source: null },
    })
    await node.stop()
  })

  it('restores, counts, compares and discards every week by itself', async () => {
    const { w, node, host } = await setup('nonprod')
    // The clusters of the other tests have no node any more.
    await scheduleOnly(w)
    const repositoryId = await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    const DAY = 86_400_000
    const night = Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000
    const drills = async () => (await read('drills')).drills as Record<string, unknown>[]

    // By day, and where restores are not activated, nothing starts.
    expect(await drillPass(night + 9 * 3_600_000)).toBe('none_due')
    expect(await drillPass(night, { ...EXECUTION, restores: 'disabled' })).toBe('none_due')
    // Restores into scratch alone are for a person's drill.
    expect(await drillPass(night, { ...EXECUTION, drills: 'disabled' })).toBe('none_due')
    expect((await read('backups')).backups[0].verification.state).toBe('pending')

    // Only a backup whose files were checked is restored; the nightly check comes first, and the
    // worker's log names the reason.
    expect(await drillPass(night)).toBe('refused')
    const refusal = logLines.filter((l) => l.includes('scheduled_drill_refused')).at(-1) ?? '{}'
    expect(JSON.parse(refusal)).toMatchObject({ repositoryId, reason: 'restore.source-verified' })
    expect(refusal).not.toContain('droppedFields')

    // A refused pass leaves nothing behind, no denied plan either.
    const plans = await db.asSuperuser((c) =>
      c.query(
        `SELECT count(*)::int AS n FROM operations.plans p JOIN operations.plan_bodies b USING (plan_id)
          WHERE p.actor_kind = 'system' AND p.kind = 'restore.drill' AND strpos(b.body, $1) > 0`,
        [w.clusterId],
      ),
    )
    expect(plans.rows).toEqual([{ n: 0 }])

    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    expect(await drills()).toEqual([])

    // A production database on the cluster changes nothing: the drill reads the repository only.
    await placeTarget(db, w, 'prod')
    expect(await drillPass(night)).toBeUndefined()
    await drive()
    expect(await drills()).toMatchObject([
      {
        repositoryId,
        outcome: 'passed',
        counts: { tables: 12, rows: 3400, roles: 3 },
        comparison: { outcome: 'passed', host: 'source' },
      },
    ])
    expect(host.calls.filter((c) => c === 'restore.discard@1')).toHaveLength(1)
    expect((await read('backups')).backups[0].restoreTest.state).toBe('passed')
    // The system started it, and no approval stood in its way.
    const operations = await db.asSuperuser((c) =>
      c.query(
        `SELECT actor_kind, state FROM operations.operations WHERE kind = 'restore.drill' AND created_at > now() - interval '1 hour'
          ORDER BY created_at DESC LIMIT 1`,
      ),
    )
    expect(operations.rows).toEqual([{ actor_kind: 'system', state: 'succeeded' }])

    // A second repository whose turn has not come yet is no reason for an alarm.
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `INSERT INTO backups.repositories SELECT (jsonb_populate_record(r, jsonb_build_object(
           'repository_id', 'bkr_01M4S9000000000000000000R2', 'repo_index', 2, 'prefix', 'second/',
           'created_at', now() - interval '90 days'))).* FROM backups.repositories r WHERE repository_id = $1`,
        [repositoryId],
      )
    })
    await storeOf(db, 'exdb_worker').transaction('test.findings', (tx) =>
      maintainDrillFindings(tx, systemClock.nowMs(), 'disabled', true),
    )
    expect(await openFindings(w.clusterId)).not.toContain('backup_drill_overdue')
    expect(await openFindings(w.clusterId)).not.toContain('backup_drill_never_run')

    // Proven: nothing until the next week.
    expect(await drillPass(night)).toBe('none_due')
    expect(await drillPass(night + 6 * DAY)).toBe('none_due')
    await node.stop()
  })

  it('starts no drill by itself without room to spare, beside a left copy or on an old agent', async () => {
    const { w, node, host } = await setup('nonprod')
    await scheduleOnly(w)
    const repositoryId = await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    const DAY = 86_400_000
    const night = Math.floor(systemClock.nowMs() / DAY) * DAY + 3_600_000
    // The node would take it (the backup and a tenth fit); a person's drill runs.
    host.available = 399_000_000
    expect(await drillPass(night)).toBeUndefined()
    await drive()
    expect(host.calls).not.toContain('restore.execute@2')
    expect(await read('drills')).toMatchObject({ drills: [] })
    // The attempt counts: the next one waits for the next night.
    expect(await drillPass(night)).toBe('none_due')
    const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect(operation.state).toBe('succeeded')

    // A drill whose copy is still on the disk: nothing more is put beside it.
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE backups.restores SET state = 'failed', discarded_at = NULL WHERE cluster_id = $1`,
        [w.clusterId],
      )
      await c.query(
        `UPDATE backups.drills SET outcome = 'failed', measured_rto_seconds = NULL WHERE cluster_id = $1`,
        [w.clusterId],
      )
    })
    expect(await drillPass(night + 2 * DAY)).toBe('refused')
    expect(logLines.filter((l) => l.includes('scheduled_drill_refused')).at(-1)).toContain(
      'scratch_left',
    )
    await node.stop()

    // An agent that cannot count what it restored: no drill starts.
    const old = await setup('nonprod', ['restore.execute@2', 'run.status@2'])
    await adopt(old.w)
    await refresh(old.w)
    await scheduleOnly(old.w)
    expect(await drillPass(night)).toBe('refused')
    expect(logLines.filter((l) => l.includes('scheduled_drill_refused')).at(-1)).toContain(
      'capability_unsupported',
    )
    expect(old.host.calls).not.toContain('backup.verify@1')
    await old.node.stop()
  })

  it('says when the agent of the source cannot count it', async () => {
    const { w, node } = await setup('nonprod', ['postgres.census@1'])
    const repositoryId = await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect((await read('drills')).drills[0]).toMatchObject({
      outcome: 'passed',
      comparison: {
        outcome: 'not_run',
        detail: 'the node agent of the source cluster cannot count it; update the agent',
      },
    })
    await node.stop()
  })

  it('refuses a drill on a node that cannot count, and says what to do', async () => {
    const { w, node } = await setup('nonprod', ['restore.execute@2', 'run.status@2'])
    const repositoryId = await adopt(w)
    await refresh(w)
    const listed = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    await verifyBackup(w.clusterId, listed.body.backups[0].id)
    const drill = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect([drill.status, drill.body?.code, drill.body?.details?.reason]).toEqual([
      409,
      'CAPABILITY_UNAVAILABLE',
      'capability_unsupported',
    ])
    // A recovery does not count, so an incident never waits for an update of the agent.
    const target = await db.asSuperuser((c) =>
      c.query(
        `SELECT p.target_id FROM registry.placements p JOIN registry.databases d USING (database_id)
          WHERE d.cluster_id = $1`,
        [w.clusterId],
      ),
    )
    const recovery = await owner.browser.call(
      'POST',
      `/api/v1/targets/${String(target.rows[0]?.target_id)}/restore-plans`,
      {
        purpose: 'recovery',
        repositoryId,
        source: { latest: true },
        destination: { kind: 'new_cluster', nodeId: node.nodeId },
        reason: 'incident test',
      },
    )
    expect(recovery.status, JSON.stringify(recovery.body)).toBe(201)
    const plan = await readPlan(storeOf(db, 'exdb_worker'), recovery.body.id)
    expect(plan?.body).toMatchObject({
      content: { checks: expect.not.arrayContaining(['census']) },
    })
    await node.stop()
  })

  it('calls a drill planned before the count stale, and one that already ran then passed but no proof', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    /** The plan as an earlier release stored it: without the census, under its own valid hash. */
    const uncounted = (planId: string) =>
      db.asSuperuser(async (c) => {
        await c.query(`SET session_replication_role = replica`)
        const { rows } = await c.query(
          `SELECT body FROM operations.plan_bodies WHERE plan_id = $1`,
          [planId],
        )
        const body = JSON.parse(rows[0].body)
        body.content.checks = body.content.checks.filter((k: string) => k !== 'census')
        delete body.content.expectedDatabases
        const content = canonicalize(body.content)
        if (!content.ok) throw new Error('content')
        body.contentChecksum = `sha256:${sha256Hex(content.value)}`
        const text = canonicalize(body)
        const hash = computePlanHash(body)
        if (!text.ok || !hash.ok) throw new Error('plan')
        await c.query(`UPDATE operations.plan_bodies SET body = $2 WHERE plan_id = $1`, [
          planId,
          text.value,
        ])
        await c.query(
          `UPDATE operations.plans SET plan_hash = $2, content_checksum = $3 WHERE plan_id = $1`,
          [planId, hash.value, body.contentChecksum],
        )
      })
    const plan = async () => {
      const planned = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
        repositoryId,
        selection: { kind: 'latest' },
      })
      expect(planned.status, JSON.stringify(planned.body)).toBe(201)
      await owner.reauth()
      return planned.body.id as string
    }
    const early = await plan()
    await uncounted(early)
    const stale = await owner.browser.call('POST', `/api/v1/plans/${early}/apply`, {})
    expect([stale.status, stale.body?.code], JSON.stringify(stale.body)).toEqual([
      409,
      'PLAN_STALE',
    ])
    // The archive went on under another timeline (a promotion, a switch to a restored copy): a plan
    // to its end is stale, and a new one from the same backup is refused with what to do instead.
    const planned = await plan()
    const known = (n: number | null) =>
      db.asSuperuser((c) =>
        c.query('UPDATE backups.catalog SET timeline = $2 WHERE repository_id = $1', [
          repositoryId,
          n,
        ]),
      )
    await known(null)
    const plannedUnknown = await plan()
    await known(1)
    const timeline = (n: number) =>
      db.asSuperuser((c) =>
        c.query(
          `UPDATE backups.wal_coverage SET max_segment = lpad($2::text, 8, '0') || substr(max_segment, 9)
            WHERE repository_id = $1`,
          [repositoryId, n],
        ),
      )
    await timeline(3)
    const changed = await owner.browser.call('POST', `/api/v1/plans/${planned}/apply`, {})
    expect([changed.status, changed.body?.code]).toEqual([409, 'PLAN_STALE'])
    expect(JSON.stringify(changed.body.details)).toContain('"timeline"')
    const unknown = await owner.browser.call('POST', `/api/v1/plans/${plannedUnknown}/apply`, {})
    expect([unknown.status, unknown.body?.code]).toEqual([409, 'PLAN_STALE'])
    expect(JSON.stringify(unknown.body.details)).toContain('"timeline"')
    const older = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    expect([older.status, older.body?.details?.reason]).toEqual([
      409,
      'backup_before_timeline_change',
    ])
    expect(older.body.remediation).toContain('take a new full backup')
    await timeline(1)
    // Started by the earlier release (whose bindings knew no census), finished by this one.
    const running = await plan()
    await uncounted(running)
    const bindings = vi.spyOn(RestoreDrillKind.prototype, 'checkBindings').mockResolvedValue([])
    const applied = await owner.browser.call('POST', `/api/v1/plans/${running}/apply`, {})
    expect(applied.status, JSON.stringify(applied.body)).toBe(202)
    try {
      await drive()
    } finally {
      bindings.mockRestore()
    }
    expect(host.calls).toContain('restore.execute@1')
    expect((await view(applied.body.id)).state).toBe('succeeded')
    expect((await read('drills')).drills[0]).toMatchObject({ outcome: 'passed', counts: null })
    const after = await read('backups')
    expect(after.backups[0].restoreTest.state).toBe('never')
    expect(after.protection.reasons).toContain('drill_not_counted')
    await node.stop()
  })

  // VC-004: with the newest archived segment deleted the drill passed with committed data missing.
  it('fails a drill whose replay stopped at the start of the newest archived segment, and carries row-count bounds to the node', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    const backupId = catalog.body.backups[0].id as string
    await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backups/${backupId}/verify`,
      {},
    )
    await drive()
    try {
      replayReached = '0/9000000'
      const short = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
        repositoryId,
        selection: { kind: 'latest' },
      })
      expect(short.operation.state).toBe('verification_failed')
      // The advice of a failed drill is its own, never that of a migration.
      expect(short.operation.nextAction).toBe('inspect')
      expect(short.operation.failure?.remediation).toMatch(/plan a new drill/)
      expect(JSON.stringify([short.operation.failure, short.operation.resolution])).not.toMatch(
        /verify\.sql|migration|forward/,
      )
      const restores = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/restores`)
      expect(restores.body.restores[0].checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ check: 'recovery_target_reached', outcome: 'failed' }),
        ]),
      )
    } finally {
      replayReached = '0/9000060'
    }
    const bounds = [{ database: 'app', schema: 'public', table: 'orders', min: 1000, max: 2000 }]
    const counted = await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
      rowCounts: bounds,
    })
    expect(counted.operation.state).toBe('succeeded')
    expect(startedRowCounts).toEqual(bounds)
    // VC-004 review: bounds the node would refuse are refused at planning, never after the start.
    for (const bad of [
      { database: 'app', schema: 'public', table: 'Orders', min: 1, max: 2 },
      { database: 'app', schema: 'pub$lic', table: 'orders', min: 1, max: 2 },
      { database: 'app', schema: 'public', table: 'orders', min: 3, max: 2 },
    ]) {
      const refused = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
        repositoryId,
        selection: { kind: 'latest' },
        rowCounts: [bad],
      })
      expect([refused.status, refused.body?.code], JSON.stringify(bad)).toEqual([
        422,
        'VALIDATION_FAILED',
      ])
    }
    await node.stop()
  })

  it('records an offline drill as an attestation: 201, listed, audited, with the real role set (TC-013, D-09)', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    const runbook = await owner.browser.call(
      'GET',
      `/api/v1/clusters/${w.clusterId}/restore-runbook?repository=${repositoryId}`,
    )
    expect(runbook.status, JSON.stringify(runbook.body)).toBe(200)
    const attest = (over: Record<string, unknown> = {}) =>
      owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills/offline`, {
        repositoryId,
        runbookDigest: runbook.body.digest,
        restoredAt: new Date(Date.now() - 60_000).toISOString(),
        durationSeconds: 1800,
        outcome: 'passed',
        notes: 'Restored on a spare host from the downloaded runbook; 370 of 370 rows.',
        ...over,
      })
    await owner.reauth()
    // The digest of another repository's runbook is refused before anything is written.
    const wrong = await attest({ runbookDigest: `sha256:${'0'.repeat(64)}` })
    expect([wrong.status, wrong.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    // VC-104: a restore time ahead of the database clock is a refusal that names the member, not
    // the 500 of the database's own exception.
    const ahead = await attest({
      restoredAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    })
    expect([ahead.status, ahead.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    expect(ahead.body?.details?.errors?.[0]).toMatchObject({ path: '/restoredAt', code: 'invalid' })
    await owner.reauth()
    const passed = await attest()
    expect([passed.status, passed.body?.code], JSON.stringify(passed.body)).toEqual([
      201,
      undefined,
    ])
    expect(passed.body).toMatchObject({
      mode: 'offline_runbook',
      outcome: 'attested',
      repositoryId,
      measuredRtoSeconds: null,
    })
    await owner.reauth()
    const failed = await attest({
      outcome: 'failed',
      notes: 'The restore stopped: wrong passphrase.',
    })
    expect([failed.status, failed.body?.code]).toEqual([201, undefined])
    expect(failed.body).toMatchObject({ mode: 'offline_runbook', outcome: 'failed' })
    // Listed as an attestation, not a measured pass; the audit row names it.
    const drills = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/drills`)
    expect(
      drills.body.drills.map((d: { mode: string; outcome: string }) => `${d.mode}:${d.outcome}`),
    ).toEqual(expect.arrayContaining(['offline_runbook:attested', 'offline_runbook:failed']))
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT count(*)::int AS n FROM audit.audit_events WHERE action = 'restore.drill.offline.recorded'`,
      ),
    )
    expect(Number(audit.rows[0]?.n)).toBeGreaterThanOrEqual(2)

    // And a 5xx says why: take the function away from serve, as it was missing before, and the
    // answer is a plain INTERNAL while the log names the error, its code and the route.
    const signature =
      'backups.record_offline_drill(text, text, text, text, text, text, text, timestamptz, timestamptz)'
    await db.asSuperuser((c) => c.query(`REVOKE EXECUTE ON FUNCTION ${signature} FROM exdb_serve`))
    try {
      await owner.reauth()
      logLines.length = 0
      const broken = await attest({ notes: 'The function is gone.' })
      expect([broken.status, broken.body?.code]).toEqual([500, 'INTERNAL'])
      const logged = logLines.filter(
        (l) => l.includes('http.request_failed') && l.includes('/drills/offline'),
      )
      expect(logged, logLines.join('\n')).toHaveLength(1)
      expect(JSON.parse(logged[0] ?? '{}')).toMatchObject({
        errorName: 'ControlStoreError',
        errorCode: 'control_store_permission_denied',
        causeCode: '42501',
      })
      expect(logged[0]).not.toContain(String(runbook.body.digest))
    } finally {
      await db.asSuperuser((c) => c.query(`GRANT EXECUTE ON FUNCTION ${signature} TO exdb_serve`))
    }
    await node.stop()
  })

  it("attests a production repository's offline key copy through a plan, an approval and a step-up; never an unencrypted or retired one", async () => {
    const { w, node } = await setup('prod')
    const repositoryId = await adopt(w)
    const attestation = `/api/v1/backup-repositories/${repositoryId}/offline-key-attestation`
    const statement =
      'The passphrase is in the owner password manager; entry opened and read on 2026-11-07.'
    const reasons = async () => {
      const catalog = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
      expect(catalog.status, JSON.stringify(catalog.body)).toBe(200)
      return catalog.body.protection.reasons as string[]
    }
    expect(await reasons()).toContain('offline_key_unconfirmed')
    // A statement is required: no empty attestation.
    const empty = await owner.browser.call('POST', attestation, { statement: '' })
    expect([empty.status, empty.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    const { plan, operation } = await planAndApply(attestation, { statement })
    // Production: the risk class of the other backup record changes, a person's approval and a fresh step-up.
    expect(plan).toMatchObject({
      kind: 'backup.repository.attest_offline_key',
      class: 'high',
      approvals: { required: 1 },
    })
    expect(operation.state).toBe('succeeded')
    expect(await reasons()).not.toContain('offline_key_unconfirmed')
    const listed = await owner.browser.call(
      'GET',
      `/api/v1/clusters/${w.clusterId}/backup-repositories`,
    )
    const repo = listed.body.repositories.find((r: { id: string }) => r.id === repositoryId)
    expect(repo.revision).toBe(2)
    expect(Date.parse(repo.encryption.offlineCopyConfirmedAt)).toBeGreaterThan(Date.now() - 600_000)
    // The audit names who attested and what they stated.
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb -> 'changes' AS changes FROM audit.audit_events
          WHERE action = 'backup.repository.attest_offline_key' AND phase = 'completed' AND operation_id = $1`,
        [operation.id],
      ),
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]?.changes).toMatchObject({
      repositoryId,
      attestedBy: owner.identityId,
      statement,
      keyRead: false,
    })
    // An unencrypted repository has no key to attest.
    const plain = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-repositories`, {
      ...ADOPT,
      location: { ...ADOPT.location, prefix: 'plain/', repoIndex: 2 },
      cipher: 'none',
    })
    expect(plain.operation.state).toBe('succeeded')
    const plainId = (
      await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backup-repositories`)
    ).body.repositories.find(
      (r: { encryption: { cipher: string } }) => r.encryption.cipher === 'none',
    ).id
    const unencrypted = await owner.browser.call(
      'POST',
      `/api/v1/backup-repositories/${plainId}/offline-key-attestation`,
      { statement },
    )
    expect([unencrypted.status, unencrypted.body?.code, unencrypted.body?.details?.reason]).toEqual(
      [409, 'REGISTRY_CONFLICT', 'repository_unencrypted'],
    )
    // A retired record is attested no more.
    const retired = await planAndApply(`/api/v1/backup-repositories/${repositoryId}/retire`, {
      acknowledge: { storageKept: true, noLongerProtectedByExponetdb: true },
    })
    expect(retired.operation.state).toBe('succeeded')
    const late = await owner.browser.call('POST', attestation, { statement })
    expect([late.status, late.body?.code, late.body?.details?.reason]).toEqual([
      409,
      'REGISTRY_CONFLICT',
      'repository_retired',
    ])
    await node.stop()
  })

  it("records a person's check of the lock and of the sub-keys with who, when and what was seen, and the protection follows it", async () => {
    const { w, node, host } = await setup('prod')
    const repositoryId = await adopt(w)
    host.cipher = 'aes-256-cbc'
    const checks = `/api/v1/backup-repositories/${repositoryId}/checks`
    const read = async () => {
      const [catalog, listed] = await Promise.all([
        owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`),
        owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backup-repositories`),
      ])
      expect([catalog.status, listed.status]).toEqual([200, 200])
      const repo = listed.body.repositories.find((r: { id: string }) => r.id === repositoryId)
      return { reasons: catalog.body.protection.reasons as string[], repo }
    }
    const before = await read()
    expect(before.reasons).toContain('lock_not_proven')
    expect(before.repo.checks).toEqual([])
    const lock = {
      subject: 'deletion_lock',
      outcome: 'passed',
      checkedAt: new Date(Date.now() - 3_600_000).toISOString(),
      observed: 'Delete and overwrite of a WAL file: AccessDenied. backup.info was rewritten.',
    }
    // Nothing is recorded that says nothing, lies ahead, or carries a key.
    for (const [body, status, code, reason] of [
      [{ ...lock, observed: '  ' }, 422, 'VALIDATION_FAILED', undefined],
      [{ ...lock, observed: 'aZ09'.repeat(10) }, 422, 'VALIDATION_FAILED', undefined],
      [
        { ...lock, checkedAt: new Date(Date.now() + 3_600_000).toISOString() },
        409,
        'REGISTRY_CONFLICT',
        'check_in_future',
      ],
      [
        { ...lock, subject: 'encryption_subkeys', checkedAt: '1970-01-01T00:00:00.000Z' },
        409,
        'REGISTRY_CONFLICT',
        'check_before_advisory',
      ],
    ] as const) {
      const refused = await owner.browser.call('POST', checks, body)
      expect([refused.status, refused.body?.code, refused.body?.details?.reason]).toEqual([
        status,
        code,
        reason,
      ])
    }
    const { plan, operation } = await planAndApply(checks, lock)
    expect(plan).toMatchObject({
      kind: 'backup.repository.record_check',
      class: 'high',
      approvals: { required: 1 },
    })
    expect([operation.state, operation.verificationOutcome]).toEqual(['succeeded', 'passed'])
    const proven = await read()
    expect(proven.reasons).not.toContain('lock_not_proven')
    expect(proven.repo.lock).toMatchObject({ capability: 'proven', provenAt: lock.checkedAt })
    expect(proven.repo.checks).toEqual([
      expect.objectContaining({
        ...lock,
        recordedBy: { identityId: owner.identityId, name: expect.any(String) },
        operationId: operation.id,
      }),
    ])
    // A name, never the address the person signs in with.
    expect(proven.repo.checks[0].recordedBy.name).not.toContain('@')

    // A later check that failed counts, and a passed one after it.
    const subkeys = (outcome: string, minutesAgo: number) => ({
      subject: 'encryption_subkeys',
      outcome,
      checkedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      observed: 'Ran the published check on the host.',
    })
    // A passed one needs an engine that was read and does not write weak sub-keys itself.
    const refusedFor = async () =>
      (await owner.browser.call('POST', checks, subkeys('passed', 40))).body?.details?.reason
    expect(await refusedFor()).toBe('repository_engine_unknown')
    expect((await refresh(w)).state).toBe('succeeded')
    expect((await read()).reasons).toContain('subkey_check_missing')
    const early = await owner.browser.call('POST', checks, subkeys('passed', 40))
    expect(early.status, early.text).toBe(201)
    host.engineVersion = '2.58.0'
    expect((await refresh(w)).state).toBe('succeeded')
    expect(await refusedFor()).toBe('repository_engine_below_floor')
    await owner.reauth()
    const stale = await owner.browser.call('POST', `/api/v1/plans/${early.body.id}/apply`, {})
    expect([stale.status, stale.body?.code]).toEqual([409, 'PLAN_STALE'])
    host.engineVersion = '2.60.0'
    expect((await refresh(w)).state).toBe('succeeded')
    await planAndApply(checks, subkeys('failed', 30))
    expect((await read()).reasons).toContain('subkeys_weak')
    // An older check, recorded later, does not hide the newer one.
    await planAndApply(checks, subkeys('passed', 60))
    expect((await read()).reasons).toContain('subkeys_weak')
    await planAndApply(checks, subkeys('passed', 5))
    const after = await read()
    expect(after.reasons).not.toContain('subkeys_weak')
    expect(after.repo.checks.map((c: { subject: string }) => c.subject)).toEqual([
      'deletion_lock',
      'encryption_subkeys',
    ])
    // Of two checks with one time the failed one counts.
    const same = new Date(Date.now() - 1000).toISOString()
    await planAndApply(checks, { ...lock, outcome: 'failed', checkedAt: same })
    await planAndApply(checks, { ...lock, checkedAt: same })
    const failed = await read()
    expect(failed.reasons).toContain('lock_ineffective')
    expect(failed.repo.lock).toMatchObject({ provenAt: null })
    expect(failed.repo.lock.capability).not.toBe('proven')
    await node.stop()
  })

  it('attests a nonprod repository without an approval; refuses a key-like statement, and a plan the engine outdated is stale', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    const attestation = `/api/v1/backup-repositories/${repositoryId}/offline-key-attestation`
    // The statement stays for good in the plan and the audit: a pasted passphrase is refused.
    const keyLike = await owner.browser.call('POST', attestation, {
      statement: `cipher-pass=${'aZ09'.repeat(10)}`,
    })
    expect([keyLike.status, keyLike.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    const planned = await owner.browser.call('POST', attestation, {
      statement: 'Copy in the office safe, opened and checked today.',
    })
    expect(
      [planned.status, planned.body?.approvals?.required],
      JSON.stringify(planned.body),
    ).toEqual([201, 0])
    // The engine then reports the stanza unencrypted (this host's listing says cipher none).
    expect((await refresh(w)).state).toBe('succeeded')
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([applied.status, applied.body?.code], JSON.stringify(applied.body)).toEqual([
      409,
      'PLAN_STALE',
    ])
    const listed = await owner.browser.call(
      'GET',
      `/api/v1/clusters/${w.clusterId}/backup-repositories`,
    )
    expect(listed.body.repositories[0].encryption.offlineCopyConfirmedAt).toBeNull()
    await node.stop()
  })

  it('blocks the cluster retirement while a repository is live and gives an audited runbook without secrets', async () => {
    const { w, node } = await setup('nonprod')
    const repositoryId = await adopt(w)
    const preflight = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/retirement`)
    expect(preflight.status).toBe(200)
    const backups = preflight.body.providers.find(
      (p: { provider: string }) => p.provider === 'backups',
    )
    expect(backups.state).toBe('blocking')
    // Ids and states only: never the bucket, the prefix or a key.
    expect(backups.dependencies).toEqual([
      { kind: 'repository', id: repositoryId, state: 'observing', reason: 'repository_live' },
    ])
    expect(JSON.stringify(preflight.body)).not.toContain('exdb-lab-backups')
    const runbook = await owner.browser.call(
      'GET',
      `/api/v1/clusters/${w.clusterId}/restore-runbook?repository=${repositoryId}`,
    )
    expect(runbook.status, JSON.stringify(runbook.body)).toBe(200)
    expect(runbook.body.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(runbook.body.script).toContain('pgbackrest')
    expect(runbook.body.script).not.toMatch(/AKIA|secret_access_key\s*=/i)
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT count(*)::int AS n FROM audit.audit_events WHERE action = 'backup.runbook.downloaded'`,
      ),
    )
    expect(Number(audit.rows[0]?.n)).toBeGreaterThan(0)
    await node.stop()
  })
})

describe('a drill on another machine (ADR-0044)', () => {
  const POLICY = {
    schedules: [],
    retention: { fullCount: 2, differentialCount: null, logicalDays: null },
    archiveTimeoutSeconds: null,
    objectives: { rpoSeconds: null, rtoSeconds: null },
    drillCadenceDays: 7,
  }

  /** A node on a server of its own; `holds`: it reports this cluster besides. */
  async function secondNode(holds?: World) {
    const w = await registryWorld(db)
    const host: Host = {
      systemIdentifier: w.systemIdentifier,
      labels: [FULL],
      runs: new Map(),
      calls: [],
      runLabel: INCREMENTAL,
    }
    const node = await simulatedNode(
      db,
      keyring,
      { ...w, systemIdentifier: holds?.systemIdentifier ?? w.systemIdentifier },
      answer(host),
      holds === undefined ? { holdsNoCluster: true } : {},
    )
    node.start()
    return { node, host, serverId: w.serverId, world: w }
  }

  /** The node's last heartbeat is two days old, as after the loss of its server. */
  const silence = (nodeId: string) =>
    db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE nodes.nodes SET last_heartbeat_at = now() - interval '2 days' WHERE node_id = $1`,
        [nodeId],
      )
    })

  /** Eight days pass for the cluster's drills; the next one is due. */
  const age = (w: World) =>
    db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      for (const table of ['drills', 'restores']) {
        await c.query(
          `UPDATE backups.${table} SET created_at = created_at - interval '8 days' WHERE cluster_id = $1`,
          [w.clusterId],
        )
      }
      await c.query(
        `UPDATE backups.drills SET started_at = started_at - interval '8 days', finished_at = finished_at - interval '8 days'
          WHERE cluster_id = $1`,
        [w.clusterId],
      )
      await c.query(
        `UPDATE operations.operations SET created_at = created_at - interval '9 days'
          WHERE kind = 'restore.drill' AND operation_id IN (SELECT operation_id FROM backups.restores WHERE cluster_id = $1)`,
        [w.clusterId],
      )
    })
  const night = () => Math.floor(systemClock.nowMs() / 86_400_000) * 86_400_000 + 3_600_000

  it('runs where the policy says, also without the cluster, and never moves to the source by itself', async () => {
    // A cluster that is backed up at the hour of the schedule.
    const neighbor = await setup('nonprod')
    await adopt(neighbor.w)
    await refresh(neighbor.w)
    await neighbor.node.stop()
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE backups.catalog b SET started_at = $2, finished_at = $2 FROM backups.repositories r
          WHERE r.repository_id = b.repository_id AND r.cluster_id = $1`,
        [neighbor.w.clusterId, new Date(night() - 86_400_000)],
      )
    })
    const { w, node, host } = await setup('nonprod')
    await scheduleOnly(w)
    const repositoryId = await adopt(w, 'hetzner_object_storage')
    await refresh(w)
    const other = await secondNode()
    const standby = await secondNode(w)
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    const policyPath = `/api/v1/clusters/${w.clusterId}/backup-policy`
    const drillPath = `/api/v1/clusters/${w.clusterId}/drills`
    const refusal = async (path: string, body: unknown) => {
      const r = await owner.browser.call('POST', path, body)
      return [r.status, r.body?.details?.reason ?? r.body?.code]
    }
    const latest = { repositoryId, selection: { kind: 'latest' } }

    expect(await refusal(policyPath, { ...POLICY, drillNodeId: node.nodeId })).toEqual([
      409,
      'drill_node_is_source',
    ])
    expect(await refusal(policyPath, { ...POLICY, drillNodeId: standby.node.nodeId })).toEqual([
      409,
      'drill_node_holds_cluster',
    ])
    await standby.node.stop()
    const set = await planAndApply(policyPath, { ...POLICY, drillNodeId: other.node.nodeId })
    expect(set.operation.state).toBe('succeeded')
    expect((await read('backup-policy')).policy.drillNodeId).toBe(other.node.nodeId)
    // A client that does not know the member leaves it out.
    expect(await refusal(policyPath, POLICY)).toEqual([409, 'policy_drill_node_omitted'])

    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    expect(await refusal(drillPath, { ...latest, nodeId: node.nodeId })).toEqual([
      409,
      'drill_node_not_named',
    ])
    const drill = await planAndApply(drillPath, latest)
    expect(drill.operation.state).toBe('succeeded')
    const ran = ['restore.prepare@1', 'restore.execute@2', 'restore.discard@1']
    expect(other.host.calls).toEqual(expect.arrayContaining(ran))
    expect(host.calls.filter((call) => call.startsWith('restore.'))).toEqual([])
    expect((await read('restores')).restores[0].destination.nodeId).toBe(other.node.nodeId)
    const [first] = (await read('drills')).drills
    expect(first).toMatchObject({
      outcome: 'passed',
      comparison: { outcome: 'passed', host: 'other', provesServerLoss: true },
    })

    // The cluster's own server is gone: the weekly drill is for exactly this.
    await node.stop()
    await silence(node.nodeId)
    // Its PostgreSQL died first, and the agent reported a host without a cluster.
    await db.asSuperuser((c) =>
      c.query(`UPDATE nodes.nodes SET clusters = '[]' WHERE node_id = $1`, [node.nodeId]),
    )
    await age(w)
    // The host of the drill makes backups at that hour, then the cluster's own does: only the first counts.
    const madeOn = (serverId: string) =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query('UPDATE registry.clusters SET server_id = $2 WHERE cluster_id = $1', [
          neighbor.w.clusterId,
          serverId,
        ])
      })
    await madeOn(other.serverId)
    expect(await drillPass(night())).toBe('refused')
    await madeOn(w.serverId)
    expect(await drillPass(night())).toBeUndefined()
    await drive()
    // Its id is of the schedule's moved hour, so it is listed behind the other one.
    const { drills } = await read('drills')
    expect(drills).toHaveLength(2)
    const alone = drills.find((d: { id: string }) => d.id !== first.id)
    expect(alone).toMatchObject({
      outcome: 'passed',
      comparison: { outcome: 'not_run', host: 'other', source: null },
    })
    expect(alone.comparison.detail).toContain('node_offline')
    expect((await read('restores')).restores.map((r: { state: string }) => r.state)).toEqual([
      'discarded',
      'discarded',
    ])

    // Without the named node there is no drill, and none on the cluster's own server.
    await other.node.stop()
    await silence(other.node.nodeId)
    expect((await refusal(drillPath, latest))[1]).toBe('NODE_OFFLINE')
    await age(w)
    logLines.length = 0
    await drillPass(night())
    await drive()
    expect(logLines.join('')).toContain('NODE_OFFLINE')
    expect((await read('drills')).drills).toHaveLength(2)
    expect(host.calls.filter((call) => call.startsWith('restore.'))).toEqual([])
  })

  it('goes on at home after the other machine was given up with a copy on it', async () => {
    const { w, node, host } = await setup('nonprod')
    await scheduleOnly(w)
    await adopt(w)
    await refresh(w)
    const other = await secondNode()
    const policyPath = `/api/v1/clusters/${w.clusterId}/backup-policy`
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await planAndApply(policyPath, { ...POLICY, drillNodeId: other.node.nodeId })
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    await drillPass(night())
    await drive()
    expect(other.host.calls).toContain('restore.execute@2')
    await other.node.stop()
    await age(w)
    const sql = (text: string, id: string) =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query(text, [id])
      })
    // Its discard never came through.
    await sql(
      `UPDATE backups.restores SET state = 'ready', discarded_at = NULL WHERE cluster_id = $1`,
      w.clusterId,
    )
    await planAndApply(policyPath, { ...POLICY, drillNodeId: null })
    const left = async () => {
      await storeOf(db, 'exdb_worker').transaction('test.findings', (tx) =>
        maintainDrillFindings(tx, systemClock.nowMs()),
      )
      return (await openFindings(w.clusterId)).includes('restore_scratch_left')
    }
    expect(await left()).toBe(true)

    await sql(`UPDATE nodes.nodes SET state = 'revoked' WHERE node_id = $1`, other.node.nodeId)
    await drillPass(night())
    await drive()
    expect(host.calls).toContain('restore.execute@2')
    // The copy may still be on that disk until someone says that the server is gone.
    expect(await left()).toBe(true)
    expect(other.host.calls.filter((call) => call === 'restore.discard@1')).toHaveLength(1)

    // Enrolled again, that server does not answer; the newer copy at home goes all the same.
    const again = await simulatedNode(
      db,
      keyring,
      { ...w, serverId: other.serverId },
      answer(other.host),
      { holdsNoCluster: true },
    )
    await silence(again.nodeId)
    await sql(
      `UPDATE backups.restores SET state = 'ready', discarded_at = NULL WHERE cluster_id = $1`,
      w.clusterId,
    )
    const discards = () => host.calls.filter((call) => call === 'restore.discard@1').length
    const before = discards()
    await age(w)
    await drillPass(systemClock.nowMs())
    await drive()
    expect(discards()).toBe(before + 1)
    await sql(
      `UPDATE registry.servers SET state = 'retired', retired_at = now(),
              retired_by_operation_id = (SELECT max(operation_id) FROM operations.operations) WHERE server_id = $1`,
      other.serverId,
    )
    expect(await left()).toBe(false)
    // Nor does it keep the cluster from being retired.
    const open = await backupDependencies(storeOf(db, 'exdb_serve'), {
      kind: 'cluster',
      id: w.clusterId,
    })
    expect(open.dependencies.map((d) => d.reason)).not.toContain('restore_not_discarded')
    await node.stop()
  })

  it('clears the copy through the new node when the same server is enrolled again', async () => {
    const { w, node } = await setup('nonprod')
    await scheduleOnly(w)
    await adopt(w)
    await refresh(w)
    const other = await secondNode()
    const policyPath = `/api/v1/clusters/${w.clusterId}/backup-policy`
    const read = async (path: string) =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/${path}`)).body
    await planAndApply(policyPath, { ...POLICY, drillNodeId: other.node.nodeId })
    // The name survives a policy without a drill node, and an agent that reports no cluster.
    await planAndApply(policyPath, { ...POLICY, drillNodeId: null })
    const sql = (text: string, id: string) =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query(text, [id])
      })
    await verifyBackup(w.clusterId, (await read('backups')).backups[0].id)
    await sql(`UPDATE nodes.nodes SET clusters = '[]' WHERE node_id = $1`, node.nodeId)
    await planAndApply(policyPath, { ...POLICY, drillNodeId: other.node.nodeId })
    await drillPass(night())
    await drive()
    await sql(
      `UPDATE backups.restores SET state = 'ready', discarded_at = NULL WHERE cluster_id = $1`,
      w.clusterId,
    )
    await other.node.stop()
    await sql(`UPDATE nodes.nodes SET state = 'revoked' WHERE node_id = $1`, other.node.nodeId)

    const calls: string[] = []
    const again = await simulatedNode(
      db,
      keyring,
      { ...w, serverId: other.serverId },
      answer({ ...other.host, calls }),
      { holdsNoCluster: true },
    )
    again.start()
    await planAndApply(policyPath, { ...POLICY, drillNodeId: again.nodeId })
    await age(w)
    await drillPass(systemClock.nowMs())
    await drive()
    expect(calls).toContain('restore.discard@1')
    expect((await read('restores')).restores[0].state).toBe('discarded')
    await again.stop()
    await node.stop()
  })

  it('does not run a plan whose place the policy changed, and null brings the drills back', async () => {
    const { w, node, host } = await setup('nonprod')
    const repositoryId = await adopt(w)
    await refresh(w)
    const other = await secondNode()
    const policyPath = `/api/v1/clusters/${w.clusterId}/backup-policy`
    const drillPath = `/api/v1/clusters/${w.clusterId}/drills`
    const backups = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
    await verifyBackup(w.clusterId, backups.body.backups[0].id)
    const latest = { repositoryId, selection: { kind: 'latest' } }
    const planned = await owner.browser.call('POST', drillPath, latest)
    expect(planned.status).toBe(201)
    await planAndApply(policyPath, { ...POLICY, drillNodeId: other.node.nodeId })
    await owner.reauth()
    const stale = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([stale.status, stale.body?.code]).toEqual([409, 'PLAN_STALE'])
    await planAndApply(policyPath, { ...POLICY, drillNodeId: null })
    expect((await planAndApply(drillPath, latest)).operation.state).toBe('succeeded')
    expect(host.calls).toContain('restore.execute@2')
    expect(other.host.calls).not.toContain('restore.execute@2')
    const drills = await owner.browser.call('GET', drillPath)
    expect(drills.body.drills[0].comparison).toMatchObject({
      host: 'source',
      provesServerLoss: false,
    })
    await node.stop()
    await other.node.stop()
  })

  it('counts the server of a drill node as production when the cluster is', async () => {
    const { w, node } = await setup('prod')
    const other = await secondNode()
    const store = storeOf(db, 'exdb_serve')
    const tiers = async () => [
      (await registryChains(store).server(other.serverId))?.tier,
      (await nodePolicySubject(store, { serverId: other.serverId })).tier,
    ]
    // A cluster without a tier counts as production by itself; the second server's own is nonprod.
    await placeTarget(db, other.world, 'nonprod')
    expect(await tiers()).toEqual(['nonprod', 'nonprod'])
    await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-policy`, {
      ...POLICY,
      drillNodeId: other.node.nodeId,
    })
    expect(await tiers()).toEqual(['prod', 'prod'])
    // What a person sees is what is asked of them.
    const server = await owner.browser.call('GET', `/api/v1/servers/${other.serverId}`)
    expect(server.body.derivedTier).toBe('prod')
    const revoke = await owner.browser.call('POST', `/api/v1/nodes/${other.node.nodeId}/revoke`, {})
    expect(JSON.stringify(revoke.body)).toContain(`"drillsOfClusters":["${w.clusterId}"]`)
    await node.stop()
    await other.node.stop()
  })
})

describe("the worker's dispatch re-check", () => {
  it('stops a verification, a catalog refresh and an agent adoption whose authority is gone (review F-6)', async () => {
    const w = await registryWorld(db)
    await placeTarget(db, w, 'nonprod')
    // A person who holds nothing (a revoked grant): the covered kinds are refused before they start.
    const actor = {
      kind: 'human',
      identityId: newId('idn', Date.now()),
      client: 'web',
      clientId: null,
    }
    const decide = (kind: string) =>
      storeOf(db, 'exdb_worker').transaction('test.dispatch_admission', (tx) =>
        admit(
          tx,
          {
            planId: newId('pln', Date.now()),
            kind,
            actionClass: 'low',
            actor,
            body: { subject: { clusterId: w.clusterId, tier: 'nonprod' } },
          } as never,
          { operationId: newId('op', Date.now()) } as never,
        ),
      )
    for (const kind of [
      'backup.verify',
      'backup.catalog.refresh',
      'registry.cluster.adopt_agent',
    ]) {
      expect(await decide(kind), kind).toEqual([{ binding: 'authorization', actual: 'revoked' }])
    }
    // A kind outside the list is not re-checked here (its own apply checks hold).
    expect(await decide('registry.test')).toEqual([])
  })
})

describe('the nightly check of new backups (architecture.md §6)', () => {
  const DAY = 86_400_000
  const HOUR = 3_600_000
  /** The last night that is over: 01:00 UTC of a day whose 05:00 has passed. */
  const night = Math.floor((systemClock.nowMs() - 5 * HOUR) / DAY) * DAY + HOUR

  const systemChecks = async (clusterId: string) => {
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT o.operation_id AS id, o.state FROM operations.operations o
           JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
          WHERE o.kind = 'backup.verify' AND o.actor_kind = 'system'
            AND b.body::jsonb #>> '{content,clusterId}' = $1 ORDER BY o.created_at`,
        [clusterId],
      ),
    )
    return rows as { id: string; state: string }[]
  }
  const only = async (w: World) =>
    (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)).body.backups[0]
  /** The backup becomes one of this night, made at `madeAt`. */
  const madeAt = (backupId: string, at: number) =>
    db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE backups.catalog SET started_at = $2, finished_at = $2::timestamptz + interval '1 minute'
          WHERE backup_id = $1`,
        [backupId, new Date(at).toISOString()],
      )
    })
  const aged = (hours: number) =>
    db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET created_at = created_at - make_interval(hours => $1)
          WHERE kind = 'backup.verify' AND actor_kind = 'system'`,
        [hours],
      )
    })
  const ready = async () => {
    const world = await setup('nonprod')
    await scheduleOnly(world.w)
    await adopt(world.w)
    await refresh(world.w)
    return world
  }

  it('checks a backup nobody has checked, once, at night, where runs are activated', async () => {
    const { w, node, host } = await ready()
    expect(await checkPass(night + 5 * HOUR)).toBe('none_due')
    expect(await checkPass(night, { backups: 'disabled', restores: 'disabled' })).toBe('none_due')
    expect(await systemChecks(w.clusterId)).toEqual([])

    expect(await checkPass(night)).toBeUndefined()
    // It waits for the worker; the next pass starts no second one.
    expect(await checkPass(night)).toBe('none_due')
    await aged(30)
    expect(await checkPass(night)).toBe('refused')
    expect(await systemChecks(w.clusterId)).toMatchObject([{ state: 'queued' }])
    await drive()
    expect(await systemChecks(w.clusterId)).toMatchObject([{ state: 'succeeded' }])
    expect((await only(w)).verification.state).toBe('passed')
    expect((await only(w)).latestCheck).toMatchObject({ state: 'passed' })
    expect(await checkPass(night)).toBe('none_due')
    expect(host.calls.filter((c) => c === 'backup.verify@1')).toHaveLength(1)
    await node.stop()
  })

  it('keeps away from the time of a backup, and is stopped when that time comes', async () => {
    const { w, node, host } = await ready()
    const { id } = await only(w)
    await madeAt(id, night - DAY + 20 * 60_000)
    expect(await checkPass(night)).toBe('refused')
    expect(await systemChecks(w.clusterId)).toEqual([])

    // The next backup is due an hour and a half after the start; by now that is long over.
    await madeAt(id, night - DAY + 90 * 60_000)
    host.verifyHangs = true
    expect(await checkPass(night)).toBeUndefined()
    await drive()
    const [stopped] = await systemChecks(w.clusterId)
    expect(stopped?.state).toBe('verification_failed')
    expect((await errorDetail(stopped?.id ?? ''))?.['reason']).toBe('gave_way')
    // That says nothing about the backup: it is still unchecked, and no fault is reported.
    expect((await only(w)).verification.state).toBe('pending')
    expect((await only(w)).latestCheck).toMatchObject({ state: 'not_finished', reason: 'gave_way' })

    // It is tried again after an hour, three times a night at most.
    host.verifyHangs = false
    host.canceled = false
    host.verifyErrors = null
    // The one that gave way does not count.
    for (const tries of [2, 3, 4]) {
      expect(await checkPass(night)).toBe('none_due')
      await aged(2)
      await madeAt(id, night - DAY + 5 * HOUR)
      expect(await checkPass(night)).toBeUndefined()
      await drive()
      expect(await systemChecks(w.clusterId)).toHaveLength(tries)
    }
    await aged(2)
    expect(await checkPass(night)).toBe('none_due')
    await madeAt(id, systemClock.nowMs() - 30 * DAY)
    await findingsPass()
    expect(await openFindings(w.clusterId)).not.toContain('backup_check_overdue')
    const overdue = async () => {
      await findingsPass(EXECUTION)
      const { rows } = await db.asSuperuser((c) =>
        c.query(
          `SELECT severity FROM observation.subject_findings
            WHERE cluster_id = $1 AND code = 'backup_check_overdue' AND state = 'open'`,
          [w.clusterId],
        ),
      )
      return rows.map((r: { severity: string }) => r.severity)
    }
    // However old the backup is: first it only waits, and two nights later somebody hears of it.
    expect(await overdue()).toEqual(['info'])
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE observation.subject_findings SET first_seen_at = first_seen_at - interval '3 days' WHERE cluster_id = $1`,
        [w.clusterId],
      )
    })
    expect(await overdue()).toEqual(['warning'])
    // The next night has its own attempts.
    await aged(13)
    host.verifyErrors = null
    expect(await checkPass(night)).toBeUndefined()
    await drive()
    host.verifyErrors = 0
    await verifyBackup(w.clusterId, id)
    await findingsPass(EXECUTION)
    expect(await openFindings(w.clusterId)).not.toContain('backup_check_overdue')
    await node.stop()
  })

  it('keeps the weekly drill away from the time of a backup, and stops it when that time comes', async () => {
    const { w, node, host } = await ready()
    const { id, repositoryId } = await only(w)
    await verifyBackup(w.clusterId, id)
    // Nobody knows yet how long a restore takes, so an hour is not enough.
    await madeAt(id, night - DAY + 90 * 60_000)
    const logged = logLines.length
    expect(await drillPass(night)).toBe('refused')
    expect(logLines.slice(logged).join()).not.toContain('scheduled_drill_failed')

    // A person's drill took a moment: now an hour is plenty, and long over by now.
    await planAndApply(`/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'latest' },
    })
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(`DELETE FROM backups.drills WHERE cluster_id = $1`, [w.clusterId])
      await c.query(
        `UPDATE backups.runs SET started_at = finished_at - interval '1 minute' WHERE cluster_id = $1 AND purpose = 'restore'`,
        [w.clusterId],
      )
    })
    host.restoreHangs = 60_000
    expect(await drillPass(night)).toBeUndefined()
    await drive()
    const { body } = await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/drills`)
    expect(body.drills).toMatchObject([{ outcome: 'aborted' }])
    expect(host.calls.filter((c) => /^(run.cancel|restore.discard)/.test(c)).slice(-2)).toEqual([
      'run.cancel@1',
      'restore.discard@1',
    ])
    await findingsPass({ ...EXECUTION, restores: 'scratch' })
    expect(await openFindings(w.clusterId)).not.toContain('backup_drill_failed')
    await node.stop()
  })

  it('gives way to an operation on the same backups, and to no other', async () => {
    const { w, node, host } = await ready()
    const { id, repositoryId } = await only(w)
    await planAndApply(`/api/v1/backup-repositories/${repositoryId}/ownership`, {
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
    const kind = kinds.find((k) => k.kind === 'backup.verify') as unknown as { d: object }
    const deps = kind.d
    kind.d = { ...deps, statusPollMs: 100 }
    try {
      host.verifyHangs = true
      expect(await checkPass(night)).toBeUndefined()
      const checking = drive()
      // A second lane of the worker: a refresh does not touch the check.
      await vi.waitFor(() => expect(host.calls).toContain('run.status@1'), 10_000)
      expect((await refresh(w)).state).toBe('succeeded')
      expect(await systemChecks(w.clusterId)).toMatchObject([{ state: 'verifying' }])
      const { operation } = await planAndApply(`/api/v1/clusters/${w.clusterId}/backup-runs`, {
        repositoryId,
        kind: 'incremental',
      })
      await checking
      await drive()
      expect((await view(operation.id)).state).toBe('succeeded')
      const [check] = await systemChecks(w.clusterId)
      expect((await errorDetail(check?.id ?? ''))?.['reason']).toBe('gave_way')
      const checked = (
        await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`)
      ).body.backups.find((b: { id: string }) => b.id === id)
      expect(checked.verification.state).toBe('pending')
      await findingsPass(EXECUTION)
      expect(await openFindings(w.clusterId)).not.toContain('backup_check_failed')
    } finally {
      kind.d = deps
    }
    await node.stop()
  })

  it('reports a backup whose newest check failed', async () => {
    const { w, node, host } = await ready()
    host.verifyErrors = 2
    expect(await checkPass(night)).toBeUndefined()
    await drive()
    expect((await only(w)).verification.state).toBe('failed')
    await findingsPass(EXECUTION)
    expect(await openFindings(w.clusterId)).toContain('backup_check_failed')
    // The only check that said so is repeated once; a check that reads nothing takes nothing back.
    host.verifyErrors = null
    await aged(2)
    expect(await checkPass(night)).toBeUndefined()
    await drive()
    await findingsPass(EXECUTION)
    expect(await openFindings(w.clusterId)).toContain('backup_check_failed')
    host.verifyErrors = 2
    await aged(2)
    expect(await checkPass(night)).toBeUndefined()
    await drive()
    await aged(2)
    expect(await checkPass(night)).toBe('none_due')
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT severity FROM observation.subject_findings
          WHERE cluster_id = $1 AND code = 'backup_check_failed' AND state = 'open'`,
        [w.clusterId],
      ),
    )
    expect(rows).toEqual([{ severity: 'warning' }])
    await findingsPass(EXECUTION)
    const { rows: again } = await db.asSuperuser((c) =>
      c.query(
        `SELECT severity FROM observation.subject_findings
          WHERE cluster_id = $1 AND code = 'backup_check_failed' AND state = 'open'`,
        [w.clusterId],
      ),
    )
    expect(again).toEqual([{ severity: 'critical' }])
    await node.stop()
  })

  it('says that nothing is checked also where only one backup is ever kept', async () => {
    const { w, node, host } = await ready()
    await madeAt((await only(w)).id, systemClock.nowMs() - 5 * DAY)
    host.labels = ['20270101-010000F']
    await refresh(w)
    const { backups } = (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/backups`))
      .body
    const kept = backups.find((b: { engineLabel: string }) => b.engineLabel === '20270101-010000F')
    await madeAt(kept.id, systemClock.nowMs() - HOUR)
    await findingsPass(EXECUTION)
    expect(await openFindings(w.clusterId)).toContain('backup_check_overdue')
    await node.stop()
  })

  it('stands back for a planned restore and for a check of a person, and is no fault in the overview', async () => {
    const { w, node, host } = await ready()
    const { id: checked, repositoryId } = await only(w)
    await verifyBackup(w.clusterId, checked)
    host.labels.push(`${FULL}_20270101-020000I`)
    await refresh(w)
    const plan = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/drills`, {
      repositoryId,
      selection: { kind: 'backup', backupId: checked },
    })
    expect([plan.status, plan.body.state]).toEqual([201, 'active'])
    expect(await checkPass(night)).toBe('refused')
    await db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(`UPDATE operations.plans SET state = 'withdrawn' WHERE state = 'active'`)
    })
    host.verifyHangs = true
    expect(await checkPass(night)).toBeUndefined()
    const [open] = await systemChecks(w.clusterId)
    const asked = await owner.browser.call(
      'POST',
      `/api/v1/clusters/${w.clusterId}/backups/${checked}/verify`,
      {},
    )
    expect(asked.status, JSON.stringify(asked.body)).toBe(202)
    expect(asked.body.id).not.toBe(open?.id)
    const fleet = async () => (await owner.browser.call('GET', '/api/v1/fleet')).body.operations
    const before = await fleet()
    await drive()
    const [check] = await systemChecks(w.clusterId)
    expect((await errorDetail(check?.id ?? ''))?.['reason']).toBe('gave_way')
    // The simulated host also ends the person's own check without a result; only that one counts.
    expect((await fleet()).verification_failed_recently).toBe(
      before.verification_failed_recently + 1,
    )
    await node.stop()
  })
})
