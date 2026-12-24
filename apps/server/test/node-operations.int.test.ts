import { readFileSync } from 'node:fs'
import { type Application, type Caller, operationView } from '@exponetdb/application'
import { remediationOf } from '@exponetdb/contracts'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import {
  type ClusterId,
  type GrantId,
  type IdentityId,
  type JsonObject,
  newId,
  type OAuthClientId,
  systemClock,
} from '@exponetdb/kernel'
import {
  argsHashOf,
  initPki,
  mapDrillNode,
  nodePolicySubject,
  planNodeOperation,
  standbyPreCheck,
} from '@exponetdb/nodes'
import { createLogger, MetricsRegistry } from '@exponetdb/observability'
import {
  claimNextOperation,
  type DispatchAdmission,
  type ExecutionContext,
  KindRegistry,
  type OperationKind,
  processNextOperation,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import { applyRegistryPlan, registryChains } from '@exponetdb/registry'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  codeVersion,
  composeAccess,
  POLICY_RULES,
  workerDispatchAdmission,
  workerKinds,
} from '../src/composition/access.ts'
import { operationalGauges, readOperationalCounts } from '../src/composition/ops-metrics.ts'
import { registryPolicy } from '../src/composition/registry.ts'
import { liveWorkerCheck } from '../src/composition/role.ts'
import type { ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'
import {
  enrollOwner,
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
 * Wave 5 correction F2: a change through the node agent on a production (or
 * unknown-tier) cluster runs only after a human approval, through the real
 * plan, apply, approval and worker path: the REST API of `serve`, the
 * worker's kinds and dispatch admission as `runWorker` composes them, and a
 * simulated node that signs what it answers. Real PostgreSQL 17.
 */

let db: MigratedTestDatabase
let keyring: Keyring
let app: ReturnType<typeof createPublicApp>
let application: Application
let owner: Person
let kinds: readonly OperationKind[]
let registry: KindRegistry
let admit: DispatchAdmission

const STATUS = {
  running: true,
  acceptingConnections: true,
  version: '17.6',
  postmasterStartTime: '2026-10-01T03:12:44Z',
  inRecovery: false,
  dataDirectory: '/var/lib/postgresql/17/main',
}

/** Holds the node's next answer of one capability until the test releases it. */
let gate:
  | { readonly capability: string; readonly reached: () => void; readonly released: Promise<void> }
  | undefined

async function respond(capability: string): Promise<JsonObject> {
  const g = gate
  if (g !== undefined && g.capability === capability) {
    gate = undefined
    g.reached()
    await g.released
  }
  return answers(capability)
}

/** What the simulated node answers to `postgres.status@1`; a test flips `running` for one case. */
let running = true

const PG_TRGM = { name: 'pg_trgm', version: '1.6', schema: 'public' }
let extensionInstalled = false
/** What the simulated node says about the event triggers of the inspected database. */
let eventTriggers = { eventTriggersHeld: true, enabledEventTriggers: [] as string[] }

/** A standby whose receiver is gone: it does not know how far it is behind. */
const CUT_OFF_STANDBY = {
  readAt: '2026-12-24T05:10:00Z',
  role: 'standby',
  timeline: 2,
  positionLsn: '0/3000060',
  standby: {
    upstreamConfigured: true,
    receiver: null,
    receivedLsn: '0/3000060',
    replayPaused: false,
    lastReplayedCommitAt: '2026-12-24T04:00:00Z',
    lagBytes: null,
    lagMilliseconds: null,
  },
  followers: [],
  followersTotal: 0,
  slots: [],
  slotsTotal: 0,
  settings: {
    walLevel: 'replica',
    hotStandby: true,
    maxConnections: 100,
    maxWorkerProcesses: 8,
    maxWalSenders: 10,
    maxPreparedTransactions: 0,
    maxLocksPerTransaction: 64,
    maxSlotWalKeepBytes: null,
  },
}

function answers(capability: string): JsonObject {
  switch (capability) {
    case 'replication.inspect@1':
      return CUT_OFF_STANDBY
    case 'postgres.status@1':
      return { ...STATUS, running }
    case 'postgres.reload@2':
      return { reloadedAt: new Date().toISOString(), pendingRestart: [], fileErrors: [] }
    case 'postgres.roles.inspect@2':
      return {
        rolesDigest: `kd1:${'c'.repeat(64)}`,
        roles: [],
        memberships: [],
        settings: [],
        expectations: [],
      }
    case 'postgres.roles.apply@2':
      return { rolesDigest: `kd1:${'d'.repeat(64)}`, appliedSteps: 1 }
    case 'postgres.extensions.inspect@2':
      return {
        extensionsDigest: `sha256:${(extensionInstalled ? 'f' : 'e').repeat(64)}`,
        installed: extensionInstalled ? [PG_TRGM] : [],
        available: [{ name: 'pg_trgm', defaultVersion: '1.6', versions: ['1.6'] }],
        ...eventTriggers,
      }
    case 'postgres.extensions.apply@2':
      extensionInstalled = true
      return {
        extensionsDigest: `sha256:${'f'.repeat(64)}`,
        installed: [PG_TRGM],
        eventTriggersNotRun: eventTriggers.enabledEventTriggers,
      }
    default:
      throw new Error(`no answer for ${capability}`)
  }
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_node_approval')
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
  }
  const logger = createLogger({
    role: 'serve',
    level: 'warn',
    write: (line) => {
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
  app = createPublicApp(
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
  application = access.application
  owner = await enrollOwner(db, (input, init) => app.request(input, init))
  // The worker as runWorker composes it: its kinds and its dispatch admission.
  kinds = workerKinds({ store: worker, keyring }, { clock: systemClock }, db.installationId)
  registry = new KindRegistry(kinds)
  admit = workerDispatchAdmission(kinds, { clock: systemClock })
}, 180_000)

afterAll(async () => {
  await db?.drop()
})

/** Runs the worker until it is idle (each step of a node operation waits for the simulated node). */
async function drive(options: { readonly admit?: DispatchAdmission | null } = {}) {
  for (let i = 0; i < 20; i++) {
    const r = await processNextOperation(storeOf(db, 'exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: registry,
      clock: systemClock,
      ...(options.admit === null ? {} : { admit: options.admit ?? admit }),
    })
    if (r.status === 'idle') return
  }
}

async function view(operationId: string) {
  return operationView(storeOf(db, 'exdb_serve'), operationId, ORIGIN)
}

async function jobsOf(operationId: string): Promise<string[]> {
  const { rows } = await db.asSuperuser((c) =>
    c.query('SELECT capability FROM nodes.jobs WHERE operation_id = $1 ORDER BY created_at', [
      operationId,
    ]),
  )
  return rows.map((r) => String(r.capability))
}

/** A world, its node, and a fresh node-signed status observation of the cluster. */
async function setup(tier: 'prod' | 'nonprod' | 'unknown'): Promise<{
  w: World
  node: SimulatedNode
}> {
  const w = await registryWorld(db)
  if (tier !== 'unknown') {
    await placeTarget(db, w, tier)
  }
  const node = await simulatedNode(db, keyring, w, respond)
  node.start()
  const inspected = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
    capability: 'postgres.status@1',
    clusterId: w.clusterId,
    args: {},
  })
  expect([inspected.status, inspected.body?.code]).toEqual([202, undefined])
  await drive()
  expect((await view(inspected.body.id)).state).toBe('succeeded')
  return { w, node }
}

async function planReload(w: World, node: SimulatedNode) {
  const planned = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/plans`, {
    clusterId: w.clusterId,
    change: { kind: 'postgres.reload' },
  })
  expect([planned.status, planned.body?.code]).toEqual([201, undefined])
  return planned.body as { id: string; planHash: string; decision: string; requirements: unknown[] }
}

async function approve(operationId: string, planHash: string) {
  await owner.reauth()
  return owner.browser.call('POST', `/api/v1/approvals/${operationId}/approve`, {
    planHash,
    acknowledgeSelfApproval: true,
  })
}

/** Test-only change of stored evidence the guards forbid (replica mode skips triggers). */
async function asReplica(sql: string, params: unknown[]) {
  await db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query('SET LOCAL session_replication_role = replica')
    await c.query(sql, params)
    await c.query('COMMIT')
  })
}

/** The first-party CLI client the Control Store seeds. */
const FIRST_PARTY_CLI = 'cli_01M47XTGSDXW4ASYC2ZX7YK0X0'

/**
 * A live delegated grant of the owner to the first-party CLI, as consent
 * creates it: the dispatch admission re-checks it for every operation the
 * CLI applied (failure case E27).
 */
async function cliGrant(scopes: readonly string[]): Promise<GrantId> {
  const grantId = newId('grt', Date.now())
  await asReplica(
    `INSERT INTO oauth.grants (grant_id, kind, identity_id, client_id, client_kind, resource, scopes, tiers,
                               created_by_identity_id, created_at, consent_at, expires_at, state)
     VALUES ($1, 'delegated', $2, $3, 'cli', 'api', $4, ARRAY['prod', 'nonprod'], $2,
             clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 day', 'active')`,
    [grantId, owner.identityId, FIRST_PARTY_CLI, scopes],
  )
  return grantId
}

describe('production approval of node operations (F2)', () => {
  it('holds a production reload for a human approval and creates no job before it', async () => {
    const { w, node } = await setup('prod')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([{ kind: 'approval', count: 1, permission: 'plans.approve' }])
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    await drive()
    expect((await view(applied.body.id)).state).toBe('awaiting_approval')
    expect(await jobsOf(applied.body.id)).toEqual([])
    // A wrong plan hash approves nothing.
    const wrong = await approve(applied.body.id, `sha256:${'0'.repeat(64)}`)
    expect(wrong.status).not.toBe(200)
    expect(await jobsOf(applied.body.id)).toEqual([])
    expect((await approve(applied.body.id, plan.planHash)).status).toBe(200)
    expect((await view(applied.body.id)).state).toBe('queued')
    await drive()
    expect((await view(applied.body.id)).state).toBe('succeeded')
    expect(await jobsOf(applied.body.id)).toEqual([
      'postgres.status@1',
      'postgres.reload@2',
      'postgres.status@1',
    ])
    await node.stop()
  })

  it('releases a critical production change a person approved themself once its cooling ends (OD-9)', async () => {
    const { w, node } = await setup('prod')
    const inspected = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.roles.inspect@2',
      clusterId: w.clusterId,
      args: { expectSettings: [] },
    })
    expect([inspected.status, inspected.body?.code]).toEqual([202, undefined])
    await drive()
    // A role setting of a parameter only a superuser may set: critical.
    const planned = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/plans`, {
      clusterId: w.clusterId,
      change: {
        kind: 'postgres.roles.apply',
        steps: [
          {
            op: 'set_role_setting',
            role: 'app_user',
            attributes: null,
            verifier: null,
            member: null,
            admin: null,
            inherit: null,
            set: null,
            database: null,
            setting: 'lo_compat_privileges',
            value: 'on',
          },
        ],
      },
    })
    expect([planned.status, planned.body?.code], JSON.stringify(planned.body)).toEqual([
      201,
      undefined,
    ])
    const plan = planned.body as { id: string; planHash: string }
    const { rows } = await db.asSuperuser((c) =>
      c.query('SELECT action_class FROM operations.plans WHERE plan_id = $1', [plan.id]),
    )
    expect(rows[0]?.action_class).toBe('critical')
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    const approved = await approve(applied.body.id, plan.planHash)
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body).toMatchObject({ selfApproval: true })
    // Before the cooling ends the apply is refused; the operation waits.
    await owner.reauth()
    const early = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(early.body?.code).toBe('APPROVAL_COOLING_PERIOD')
    expect((await view(applied.body.id)).state).toBe('awaiting_approval')
    // The cooling period over (moved back), a fresh apply releases it.
    await asReplica(
      `UPDATE approvals.plan_approvals
          SET decided_at = decided_at - interval '11 minutes', not_before = not_before - interval '11 minutes'
        WHERE operation_id = $1`,
      [applied.body.id],
    )
    await owner.reauth()
    const released = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect([released.status, released.body?.state], JSON.stringify(released.body)).toEqual([
      202,
      'queued',
    ])
    await drive()
    expect(await jobsOf(applied.body.id)).toContain('postgres.roles.apply@2')
    await node.stop()
  })

  it('releases a critical change a person planned through the CLI and approved themself in the Web App (OD-9)', async () => {
    const { w, node } = await setup('prod')
    const inspected = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.roles.inspect@2',
      clusterId: w.clusterId,
      args: { expectSettings: [] },
    })
    expect([inspected.status, inspected.body?.code]).toEqual([202, undefined])
    await drive()
    const { rows } = await db.asSuperuser((c) =>
      c.query('SELECT label_number FROM auth.identities WHERE identity_id = $1', [
        owner.identityId,
      ]),
    )
    const cli: Caller = {
      kind: 'bearer',
      principal: {
        kind: 'delegated',
        identityId: owner.identityId as IdentityId,
        identityKind: 'human',
        label: `human #${rows[0]?.label_number}`,
        client: 'cli',
        delegation: {
          credential: {
            type: 'access_token',
            grantId: await cliGrant(['nodes.read', 'nodes.plan', 'nodes.operate:prod']),
            clientId: FIRST_PARTY_CLI as OAuthClientId,
            grantKind: 'delegated',
          },
          resource: 'api',
          scopes: new Set(['nodes.read', 'nodes.plan', 'nodes.operate:prod'] as const),
          restrictions: { targets: { kind: 'all' }, tiers: ['prod', 'nonprod'] },
        },
      },
      resource: 'api',
    }
    const plan = await application.nodes.planOperation(cli, node.nodeId, {
      clusterId: w.clusterId,
      change: {
        kind: 'postgres.roles.apply',
        steps: [
          {
            op: 'set_role_setting',
            role: 'app_user',
            attributes: null,
            verifier: null,
            member: null,
            admin: null,
            inherit: null,
            set: null,
            database: null,
            setting: 'lo_compat_privileges',
            value: 'on',
          },
        ],
      },
    })
    // Maturation D-12: a production apply from the CLI without a proof of presence is refused.
    await expect(application.apply(cli, plan.id)).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' })
    // With the proof a redeemed step-up receipt gives the request (ADR-0026), it is accepted.
    const attended: Caller = {
      ...cli,
      principal: {
        ...cli.principal,
        stepUp: { reauthAt: new Date().toISOString(), reauthAgeSeconds: 0 },
      },
    } as Caller
    const applied = await application.apply(attended, plan.id)
    expect(applied.state).toBe('awaiting_approval')
    const approved = await approve(applied.id, plan.planHash)
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body).toMatchObject({ selfApproval: true })
    await asReplica(
      `UPDATE approvals.plan_approvals
          SET decided_at = decided_at - interval '11 minutes', not_before = not_before - interval '11 minutes'
        WHERE operation_id = $1`,
      [applied.id],
    )
    // The CLI cannot give the fresh proof: the operation keeps waiting.
    expect((await application.apply(cli, plan.id)).state).toBe('awaiting_approval')
    // The same person in the Web App, freshly re-authenticated, releases it.
    await owner.reauth()
    const released = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect([released.status, released.body?.state], JSON.stringify(released.body)).toEqual([
      202,
      'queued',
    ])
    await drive()
    expect(await jobsOf(applied.id)).toContain('postgres.roles.apply@2')
    await node.stop()
  })

  it('counts a server with a cluster of unknown tier as unknown for a node-wide change', async () => {
    const w = await registryWorld(db)
    await placeTarget(db, w, 'nonprod')
    const store = storeOf(db, 'exdb_worker')
    expect(await nodePolicySubject(store, { serverId: w.serverId })).toEqual({ tier: 'nonprod' })
    // A second cluster on the server, with no live target yet.
    await db.asSuperuser((c) =>
      c.query(
        `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, ca_bundle,
                                        created_by_operation_id)
         SELECT $1, server_id, 'agent', 'second', 'pending', ca_bundle, created_by_operation_id
           FROM registry.clusters WHERE cluster_id = $2`,
        [newId('cls', Date.now()), w.clusterId],
      ),
    )
    expect(await nodePolicySubject(store, { serverId: w.serverId })).toEqual({})
  })

  // Without a target on that cluster: `registry.server_tiers` alone would already know a target's tier.
  it.each([
    ['membership', 'prod'],
    ['membership', null],
    ['drill policy', 'prod'],
    ['drill policy', null],
  ] as const)(
    'counts a server as production by its %s alone, wherever its tier is asked for (declared %s)',
    async (reason, declared) => {
      const production = await registryWorld(db)
      await asReplica(
        `UPDATE registry.clusters SET declared_tier = $2::text,
                declared_tier_at = CASE WHEN $2::text IS NOT NULL THEN now() END,
                declared_tier_by_operation_id = CASE WHEN $2::text IS NOT NULL THEN created_by_operation_id END
          WHERE cluster_id = $1`,
        [production.clusterId, declared],
      )
      const { w, node } = await setup('nonprod')
      const store = storeOf(db, 'exdb_serve')
      const tiers = async () => [
        (await owner.browser.call('GET', `/api/v1/servers/${w.serverId}`)).body.derivedTier,
        (await registryChains(store).server(w.serverId))?.tier,
        (await nodePolicySubject(store, { serverId: w.serverId })).tier,
      ]
      const drillThere = () =>
        mapDrillNode(store, production.clusterId, node.nodeId, systemClock.nowMs(), '17/main')
      expect(await tiers()).toEqual(['nonprod', 'nonprod', 'nonprod'])
      expect((await drillThere()).node.serverId).toBe(w.serverId)
      if (reason === 'membership') {
        await asReplica(
          `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
           SELECT created_by_operation_id, cluster_id, $2, now() FROM registry.clusters WHERE cluster_id = $1`,
          [production.clusterId, w.serverId],
        )
        // Its agent reports no copy, as while PostgreSQL is down there: still no place for a drill.
        await expect(drillThere()).rejects.toMatchObject({
          details: { reason: 'drill_node_holds_cluster' },
        })
      } else {
        await asReplica(
          `INSERT INTO backups.policies (policy_id, cluster_id, revision, state, body, operation_id)
           SELECT $3, cluster_id, 1, 'active', jsonb_build_object('drillNodeId', $2::text), created_by_operation_id
             FROM registry.clusters WHERE cluster_id = $1`,
          [production.clusterId, node.nodeId, newId('bpl', Date.now())],
        )
      }
      // The policy keeps a tier nobody gave apart (undefined), and asks for what production asks.
      expect(await tiers()).toEqual(['prod', 'prod', declared ?? undefined])
      await node.stop()
    },
  )

  it('creates no apply job when the cluster became production while the operation ran its reads', async () => {
    const { w, node } = await setup('nonprod')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([])
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'queued' })
    // The operation starts (nonprod: admitted) and reads the fresh basis;
    // meanwhile a production target is placed on the cluster.
    let reached: () => void = () => undefined
    let release: () => void = () => undefined
    const atBasis = new Promise<void>((r) => {
      reached = r
    })
    gate = {
      capability: 'postgres.status@1',
      reached,
      released: new Promise<void>((r) => {
        release = r
      }),
    }
    const run = drive()
    await atBasis
    await placeTarget(db, w, 'prod')
    release()
    await run
    expect(await view(applied.body.id)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'PLAN_STALE',
    })
    expect(await jobsOf(applied.body.id)).toEqual(['postgres.status@1'])
    // The changed bindings are named as a list, as at the start of an
    // operation (correction review, round 2).
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT detail -> 'changedBindings' AS changed FROM operations.operation_events
          WHERE operation_id = $1 AND detail ? 'changedBindings'`,
        [applied.body.id],
      ),
    )
    expect(rows.map((r) => r.changed)).toEqual([['policy']])
    await node.stop()
  })

  it('treats a cluster of unknown tier as production', async () => {
    const { w, node } = await setup('unknown')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([{ kind: 'approval', count: 1, permission: 'plans.approve' }])
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    await drive()
    expect(await jobsOf(applied.body.id)).toEqual([])
    await node.stop()
  })

  /** A declared cluster tier as the `registry.cluster.declare_tier` kind records it (test-only shortcut). */
  async function declareTier(clusterId: string, tier: 'prod' | 'nonprod') {
    await asReplica(
      `UPDATE registry.clusters SET declared_tier = $2, declared_tier_at = clock_timestamp(),
              declared_tier_by_operation_id = created_by_operation_id
        WHERE cluster_id = $1`,
      [clusterId, tier],
    )
  }

  it('runs a reload on a declared nonprod cluster without a target without approval (D-10)', async () => {
    const { w, node } = await setup('unknown')
    await declareTier(w.clusterId, 'nonprod')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([])
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'queued' })
    await drive()
    expect((await view(applied.body.id)).state).toBe('succeeded')
    // The server's only cluster is declared nonprod: a node-wide change is nonprod too.
    expect(await nodePolicySubject(storeOf(db, 'exdb_worker'), { serverId: w.serverId })).toEqual({
      tier: 'nonprod',
    })
    await node.stop()
  })

  it('takes the stricter of derived and declared tier (D-10)', async () => {
    // Declared production over nonprod targets: production.
    const { w, node } = await setup('nonprod')
    await declareTier(w.clusterId, 'prod')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([{ kind: 'approval', count: 1, permission: 'plans.approve' }])
    await node.stop()
    // Declared nonprod with a production target: production.
    const prod = await setup('prod')
    await declareTier(prod.w.clusterId, 'nonprod')
    const prodPlan = await planReload(prod.w, prod.node)
    expect(prodPlan.requirements).toEqual([
      { kind: 'approval', count: 1, permission: 'plans.approve' },
    ])
    await prod.node.stop()
  })

  it('makes a declared-nonprod plan stale once a production target is placed (D-10)', async () => {
    const { w, node } = await setup('unknown')
    await declareTier(w.clusterId, 'nonprod')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([])
    await placeTarget(db, w, 'prod')
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body?.code).toBe('PLAN_STALE')
    await node.stop()
  })

  it('runs a nonprod reload without approval', async () => {
    const { w, node } = await setup('nonprod')
    const plan = await planReload(w, node)
    expect(plan.requirements).toEqual([])
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'queued' })
    await drive()
    expect((await view(applied.body.id)).state).toBe('succeeded')
    await node.stop()
  })

  it('states the tier, the impact and the re-authentication of a node revocation (TC-019)', async () => {
    for (const tier of ['nonprod', 'prod'] as const) {
      const { node } = await setup(tier)
      const planned = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/revoke`, {})
      expect([planned.status, planned.body?.code], tier).toEqual([201, undefined])
      expect(planned.body.subject, tier).toMatchObject({ tier })
      expect(planned.body.requirements, tier).toContainEqual({ kind: 'reauth', withinSeconds: 300 })
      expect(planned.body.change.analysis.impact, tier).toMatchObject({
        waitingJobs: 0,
        runningJobs: 0,
        openOperations: 0,
      })
      await node.stop()
    }
  })

  it('makes a plan stale when its cluster became production before apply', async () => {
    const { w, node } = await setup('nonprod')
    const plan = await planReload(w, node)
    await placeTarget(db, w, 'prod')
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ code: 'PLAN_STALE' })
    await node.stop()
  })

  it('stops a queued operation whose cluster became production before it started', async () => {
    const { w, node } = await setup('nonprod')
    const plan = await planReload(w, node)
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'queued' })
    await placeTarget(db, w, 'prod')
    await drive()
    const after = await view(applied.body.id)
    expect(after).toMatchObject({ state: 'failed', applyOutcome: 'not_started' })
    expect(after.errorCode).toBe('PLAN_STALE')
    expect(await jobsOf(applied.body.id)).toEqual([])
    await node.stop()
  })

  it('starts nothing when an approval no longer holds at dispatch', async () => {
    for (const change of ['approver', 'hash', 'cooling'] as const) {
      const { w, node } = await setup('prod')
      const plan = await planReload(w, node)
      const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
      expect((await approve(applied.body.id, plan.planHash)).status).toBe(200)
      expect((await view(applied.body.id)).state).toBe('queued')
      const restore: (() => Promise<void>)[] = []
      switch (change) {
        case 'approver':
          // The approver lost plans.approve after approving.
          await asReplica(
            `UPDATE auth.role_bindings SET state = 'revoked', revoked_at = now(), revoke_reason = 'identity_erased'
              WHERE identity_id = $1 AND state = 'active'`,
            [owner.identityId],
          )
          restore.push(() =>
            asReplica(
              `UPDATE auth.role_bindings SET state = 'active', revoked_at = NULL, revoke_reason = NULL
                WHERE identity_id = $1 AND state = 'revoked'`,
              [owner.identityId],
            ),
          )
          break
        case 'hash':
          await asReplica(
            `UPDATE approvals.plan_approvals SET plan_hash = $2 WHERE operation_id = $1`,
            [applied.body.id, `sha256:${'1'.repeat(64)}`],
          )
          break
        case 'cooling':
          await asReplica(
            `UPDATE approvals.plan_approvals SET cooling_seconds = 600, not_before = decided_at + interval '600 seconds'
              WHERE operation_id = $1`,
            [applied.body.id],
          )
          break
      }
      await drive()
      for (const r of restore) await r()
      const after = await view(applied.body.id)
      expect(after, change).toMatchObject({ state: 'failed', applyOutcome: 'not_started' })
      // The approver here is also the person who applied the plan: with their
      // bindings revoked, the authority re-check (E27) names that first.
      expect(after.errorCode, change).toBe(change === 'approver' ? 'GRANT_REVOKED' : 'PLAN_STALE')
      expect(await jobsOf(applied.body.id), change).toEqual([])
      await node.stop()
    }
  })

  it('never starts an operation accepted before the production rule existed', async () => {
    const { w, node } = await setup('prod')
    // serve as it was: the same planning and acceptance without the node rule.
    const before = registryPolicy(
      POLICY_RULES.filter((r) => r.id !== 'node.prod-apply-approval'),
      codeVersion(),
      systemClock,
    )
    const actor = {
      identityId: owner.identityId as never,
      label: 'human #1',
      reauthAt: null,
      client: 'web' as const,
      clientId: null,
    }
    const serve = storeOf(db, 'exdb_serve')
    const accepted = await serve.transaction('test.legacy', async (tx) => {
      const plan = await planNodeOperation(tx, { policy: before }, actor, node.nodeId, {
        clusterId: w.clusterId,
        change: { kind: 'postgres.reload' },
      })
      return applyRegistryPlan(
        tx,
        { policy: before, kinds: registry, systemActor: WORKER_ACTOR },
        actor,
        plan.planId,
      )
    })
    if (accepted.status !== 'accepted') throw accepted.error
    expect(accepted.operation.state).toBe('queued')
    // The old worker would have run it; the corrected one refuses before anything starts.
    await drive()
    const after = await view(accepted.operation.operationId)
    expect(after).toMatchObject({ state: 'failed', applyOutcome: 'not_started' })
    expect(after.errorCode).toBe('PLAN_STALE')
    expect(await jobsOf(accepted.operation.operationId)).toEqual([])

    // A plan made before the rule and applied after it is stale at apply.
    const legacy = await serve.transaction('test.legacy_plan', (tx) =>
      planNodeOperation(tx, { policy: before }, actor, node.nodeId, {
        clusterId: w.clusterId,
        change: { kind: 'postgres.reload' },
      }),
    )
    const applied = await owner.browser.call('POST', `/api/v1/plans/${legacy.planId}/apply`, {})
    expect(applied.body).toMatchObject({ code: 'PLAN_STALE' })
    await node.stop()
  })
})

// ----- F9: the authorized caller stays itself through node operations -----

async function bearer(token: string, path: string, method = 'GET', body?: unknown) {
  const response = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) }
}

/** A service account bound to a role, through the planned access change the owner applies. */
async function serviceAccount(
  name: string,
  roleId: string,
): Promise<{ id: string; binding: string }> {
  await owner.reauth()
  const created = await owner.browser.call('POST', '/api/v1/service-accounts', {
    displayName: name,
  })
  expect(created.status).toBe(201)
  const planned = await owner.browser.call('POST', '/api/v1/role-bindings', {
    identityId: created.body.id,
    roleId,
    scope: { kind: 'global' },
  })
  expect(planned.status).toBe(201)
  await owner.reauth()
  expect(
    (await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})).status,
  ).toBe(202)
  await drive()
  const { rows } = await db.asSuperuser((c) =>
    c.query(
      `SELECT binding_id FROM auth.role_bindings WHERE identity_id = $1 AND state = 'active'`,
      [created.body.id],
    ),
  )
  return { id: String(created.body.id), binding: String(rows[0]?.binding_id) }
}

async function apiKey(
  account: string,
  scopes: string[],
  tiers: ('prod' | 'nonprod')[] = ['prod', 'nonprod'],
): Promise<{ secret: string; id: string }> {
  await owner.reauth()
  const key = await owner.browser.call('POST', `/api/v1/service-accounts/${account}/api-keys`, {
    scopes,
    restrictions: { tiers, targets: { kind: 'all' } },
    lifetimeDays: 30,
    // Production authority (the prod tier, a prod scope) is confirmed explicitly.
    ...(tiers.includes('prod') ? { acknowledgeProductionWrite: true } : {}),
  })
  expect(key.status, JSON.stringify(key.body)).toBe(201)
  return { secret: String(key.body.secret), id: String(key.body.apiKey.id) }
}

async function recorded(operationId: string) {
  const { rows } = await db.asSuperuser((c) =>
    c.query(
      `SELECT p.actor_kind AS plan_kind, p.actor_id AS plan_actor, p.client_kind AS plan_client, p.client_id AS plan_client_id,
              o.actor_kind, o.actor_id, o.client_kind, o.client_id,
              (SELECT a.actor_kind || '/' || coalesce(a.actor_id, '') FROM audit.audit_events a
                WHERE a.action = 'operation.accepted' AND a.event::jsonb -> 'refs' ->> 'operationId' = o.operation_id) AS audit
         FROM operations.operations o JOIN operations.plans p USING (plan_id) WHERE o.operation_id = $1`,
      [operationId],
    ),
  )
  return rows[0]
}

describe('the servers of a cluster side by side (ADR-0043 §8)', () => {
  it('needs nodes.read, and shows no name or node of a server the caller may not read', async () => {
    const { w, node } = await setup('nonprod')
    const path = `/api/v1/clusters/${w.clusterId}/replication`
    const account = await serviceAccount('Replication reader', 'operator')
    const other = await apiKey(account.id, ['targets.read'], ['nonprod'])
    const refused = await bearer(other.secret, path)
    expect([refused.status, refused.body.code]).toEqual([403, 'INSUFFICIENT_SCOPE'])
    const key = await apiKey(account.id, ['nodes.read'], ['nonprod'])
    const seen = await bearer(key.secret, path)
    expect(seen.body.servers).toMatchObject([
      { serverId: w.serverId, readable: true, serverName: expect.any(String), nodeId: node.nodeId },
    ])
    // The same server now also holds a production cluster, so the server is production.
    const production = await registryWorld(db)
    await placeTarget(db, production, 'prod')
    await asReplica(`UPDATE registry.clusters SET server_id = $1 WHERE cluster_id = $2`, [
      w.serverId,
      production.clusterId,
    ])
    expect((await bearer(key.secret, `/api/v1/servers/${w.serverId}`)).status).toBe(403)
    const hidden = await bearer(key.secret, path)
    expect(hidden.status).toBe(200)
    expect(hidden.body.servers).toMatchObject([
      { serverId: w.serverId, heldAs: 'primary', readable: false, serverName: null, nodeId: null },
    ])
    expect(JSON.stringify(hidden.body)).not.toContain(node.nodeId)

    // A standby beside it, both asked a moment ago: the answer has the form of the contract, and
    // the comparison, which says something about both, is there only for who may read both.
    const second = await setup('nonprod')
    const operation = `(SELECT operation_id FROM operations.operations ORDER BY created_at DESC LIMIT 1)`
    await asReplica(
      `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
       VALUES (${operation}, $1, $2, now() - interval '1 day')`,
      [w.clusterId, second.w.serverId],
    )
    for (const [nodeId, answer] of [
      [node.nodeId, { ...CUT_OFF_STANDBY, role: 'primary', standby: null }],
      [second.node.nodeId, CUT_OFF_STANDBY],
    ] as const) {
      await asReplica(
        `INSERT INTO nodes.observations (job_id, node_id, cluster_id, capability, args_hash, operation_id, result, observed_at)
         VALUES ($1, $2, $3, 'replication.inspect@1', 'sha256:' || repeat('0', 64), ${operation}, $4::jsonb, clock_timestamp())`,
        [newId('job', Date.now()), nodeId, w.clusterId, JSON.stringify(answer)],
      )
    }
    const both = await owner.browser.call('GET', path)
    expect(both.status, JSON.stringify(both.body)).toBe(200)
    expect(both.body.servers).toMatchObject([
      { heldAs: 'primary', comparison: null },
      {
        heldAs: 'member',
        comparison: { primaryObservedAt: expect.any(String), lowerSettings: [] },
      },
    ])
    expect((await bearer(key.secret, path)).body.servers).toMatchObject([
      { heldAs: 'primary', readable: false },
      { heldAs: 'member', readable: true, comparison: null },
    ])
    await second.node.stop()
    await node.stop()
  })
})

describe('a refused node plan names its cause (TC-056)', () => {
  it('names the field of an inspection that is not accepted', async () => {
    const { w, node } = await setup('nonprod')
    const asked = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.roles.inspect@2',
      clusterId: w.clusterId,
      args: {
        expectSettings: [{ role: 'app', database: null, name: 'app.token', value: 'a guess' }],
      },
    })
    expect([asked.status, asked.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    expect(asked.body.details.errors[0]).toMatchObject({ path: '/args/expectSettings' })
    expect(asked.body.details.errors[0].message).not.toBe('The request is not valid.')
    await node.stop()
  })

  it('answers a long unknown argument key with the 422, not a 500 (the review of group I)', async () => {
    const { w, node } = await setup('nonprod')
    const asked = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.roles.inspect@2',
      clusterId: w.clusterId,
      args: { ['k'.repeat(600)]: 1 },
    })
    expect([asked.status, asked.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    expect(asked.body.details.errors[0].message.length).toBeLessThanOrEqual(200)
    await node.stop()
  })

  it('names the capability to inspect first when no observation is recent enough', async () => {
    const { w, node } = await setup('nonprod')
    const planned = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/plans`, {
      clusterId: w.clusterId,
      change: {
        kind: 'postgres.config.apply',
        changes: [{ name: 'work_mem', value: '8MB' }],
        reload: true,
      },
    })
    expect([planned.status, planned.body?.code]).toEqual([409, 'NODE_OBSERVATION_STALE'])
    expect(planned.body.details).toEqual({ capability: 'postgres.config.plan@2' })
    await node.stop()
  })

  it('gives a reload of a stopped server its own reason, not the generic CONFLICT', async () => {
    const { w, node } = await setup('nonprod')
    running = false
    try {
      const inspected = await owner.browser.call(
        'POST',
        `/api/v1/nodes/${node.nodeId}/inspections`,
        {
          capability: 'postgres.status@1',
          clusterId: w.clusterId,
          args: {},
        },
      )
      expect(inspected.status).toBe(202)
      await drive()
      const planned = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/plans`, {
        clusterId: w.clusterId,
        change: { kind: 'postgres.reload' },
      })
      expect([planned.status, planned.body?.code]).toEqual([409, 'REGISTRY_CONFLICT'])
      expect(planned.body.details).toEqual({ reason: 'postgres_not_running' })
    } finally {
      running = true
      await node.stop()
    }
  })
})

describe('what a server is in a pair (ADR-0043)', () => {
  const inspect = (w: World, node: SimulatedNode) =>
    owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'replication.inspect@1',
      clusterId: w.clusterId,
      args: {},
    })

  it('keeps the answer of the node as it is: an unknown lag stays unknown', async () => {
    const { w, node } = await setup('nonprod')
    const asked = await inspect(w, node)
    expect([asked.status, asked.body?.code]).toEqual([202, undefined])
    await drive()
    expect((await view(asked.body.id)).state).toBe('succeeded')
    const seen = await owner.browser.call(
      'GET',
      `/api/v1/nodes/${node.nodeId}/observations?capability=replication.inspect%401&clusterId=${w.clusterId}`,
    )
    expect(seen.body.items).toHaveLength(1)
    expect(seen.body.items[0]).toMatchObject({
      operationId: asked.body.id,
      source: 'agent_reported',
      result: CUT_OFF_STANDBY,
    })
    await node.stop()
  })

  it('refuses it on a node whose agent cannot do it yet, and names the update', async () => {
    const w = await registryWorld(db)
    await placeTarget(db, w, 'nonprod')
    const node = await simulatedNode(db, keyring, w, respond, {
      without: ['replication.inspect@1'],
    })
    node.start()
    const refused = await inspect(w, node)
    expect([refused.status, refused.body?.code]).toEqual([409, 'CAPABILITY_UNAVAILABLE'])
    expect(refused.body.details).toEqual({ reason: 'capability_unsupported' })
    expect(refused.body.remediation).toContain('install the current node agent')
    await node.stop()
  })
})

describe('the pre-check of a standby (ADR-0043 §7)', () => {
  const UPSTREAM = {
    host: 'db-primary.internal',
    port: 5432,
    certificateAuthorities: ['MIIBfake'],
  }
  const answerOf = (capability: string) =>
    JSON.parse(
      readFileSync(
        new URL(
          `../../../tooling/fixtures/node-capabilities/${capability}.result.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    ) as JsonObject
  const primaryOf = async (options: Parameters<typeof simulatedNode>[4] = {}) => {
    const w = await registryWorld(db)
    await placeTarget(db, w, 'prod')
    return { w, node: await simulatedNode(db, keyring, w, respond, options) }
  }
  const emptyServer = async (options: Parameters<typeof simulatedNode>[4] = {}) => {
    const w = await registryWorld(db)
    return {
      w,
      node: await simulatedNode(db, keyring, w, respond, { holdsNoCluster: true, ...options }),
    }
  }
  const preCheck = (
    clusterId: string,
    nodeId: string,
    how: 'create' | 'rebuild' = 'create',
    nowMs = Date.now(),
  ) =>
    standbyPreCheck(
      storeOf(db, 'exdb_serve'),
      { how, clusterId, nodeId, upstream: UPSTREAM, maxBytesPerSecond: 50_000_000 },
      nowMs,
    )
  const refusal = (code: string, details?: JsonObject) => expect.objectContaining({ code, details })

  it('is refused while the agent of one of the two servers cannot build a standby, as none can yet', async () => {
    const unsupported = refusal('CAPABILITY_UNAVAILABLE', { reason: 'capability_unsupported' })
    const today = await primaryOf()
    const later = await primaryOf({ buildsStandby: true })
    const second = await emptyServer()
    const able = await emptyServer({ buildsStandby: true })
    await expect(preCheck(today.w.clusterId, able.node.nodeId)).rejects.toEqual(unsupported)
    await expect(preCheck(later.w.clusterId, second.node.nodeId)).rejects.toEqual(unsupported)
    // Able alone is not enough: both have to have answered lately.
    await expect(preCheck(later.w.clusterId, able.node.nodeId)).rejects.toEqual(
      refusal('NODE_OBSERVATION_STALE', { capability: 'standby.check@1' }),
    )
  })

  it('is no question a caller can ask with an address of their own', async () => {
    const { w, node } = await primaryOf({ buildsStandby: true })
    for (const capability of [
      'standby.check@1',
      'standby.source.check@1',
      'standby.copy.status@1',
    ]) {
      const asked = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
        capability,
        clusterId: w.clusterId,
        args: {},
      })
      expect([asked.status, asked.body?.code], capability).toEqual([422, 'VALIDATION_FAILED'])
    }
  })

  it('judges the last answers of both, for the address the standby connects from', async () => {
    const { w, node } = await primaryOf({ buildsStandby: true })
    const second = await emptyServer({ buildsStandby: true })
    const operation = `(SELECT operation_id FROM operations.operations ORDER BY created_at DESC LIMIT 1)`
    const say = (nodeId: string, capability: string, args: JsonObject, over: JsonObject = {}) =>
      asReplica(
        `INSERT INTO nodes.observations (job_id, node_id, cluster_id, capability, args_hash, operation_id, result, observed_at)
         VALUES ($1, $2, $3, $4, $5, ${operation}, $6::jsonb, clock_timestamp())`,
        [
          newId('job', Date.now()),
          nodeId,
          w.clusterId,
          capability,
          argsHashOf(args),
          JSON.stringify({ ...answerOf(capability), ...over }),
        ],
      )
    const cluster = { localName: '17/main', systemIdentifier: w.systemIdentifier }
    const from = (standbyAddress: string | null) => ({ cluster, standbyAddress })
    // The standby's host tried another primary: that says nothing about this one.
    await say(second.node.nodeId, 'standby.check@1', {
      cluster,
      upstream: { ...UPSTREAM, port: 5433 },
    })
    await expect(preCheck(w.clusterId, second.node.nodeId)).rejects.toEqual(
      refusal('NODE_OBSERVATION_STALE', { capability: 'standby.check@1' }),
    )
    await say(second.node.nodeId, 'standby.check@1', { cluster, upstream: UPSTREAM })
    // The primary judged another address: that says nothing about this standby.
    await say(node.nodeId, 'standby.source.check@1', from('10.0.0.9'))
    await expect(preCheck(w.clusterId, second.node.nodeId)).rejects.toEqual(
      refusal('NODE_OBSERVATION_STALE', { capability: 'standby.source.check@1' }),
    )
    await say(node.nodeId, 'standby.source.check@1', from('10.0.0.3'), { access: 'refused' })
    expect(await preCheck(w.clusterId, second.node.nodeId)).toMatchObject({
      refusals: [{ server: 'primary', code: 'access_refused' }],
      epochAbove: 3,
    })

    // A primary nobody reaches is said to be that, with everything else that is wrong.
    await say(
      second.node.nodeId,
      'standby.check@1',
      { cluster, upstream: UPSTREAM },
      {
        upstream: { reached: 'no_answer', fromAddress: null },
      },
    )
    await say(node.nodeId, 'standby.source.check@1', from(null), { access: null, tablespaces: 1 })
    expect((await preCheck(w.clusterId, second.node.nodeId)).refusals).toMatchObject([
      { server: 'primary', code: 'tablespaces' },
      { server: 'standby', code: 'upstream_no_answer' },
    ])
    await say(second.node.nodeId, 'standby.check@1', { cluster, upstream: UPSTREAM })

    const reason = (value: string) => refusal('REGISTRY_CONFLICT', { reason: value })
    await expect(preCheck(w.clusterId, node.nodeId)).rejects.toEqual(reason('member_is_primary'))
    await expect(preCheck(w.clusterId, second.node.nodeId, 'rebuild')).rejects.toEqual(
      reason('member_not_found'),
    )
    await asReplica(
      `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
       VALUES (${operation}, $1, $2, now())`,
      [w.clusterId, second.w.serverId],
    )
    await expect(preCheck(w.clusterId, second.node.nodeId)).rejects.toEqual(
      reason('cluster_has_member'),
    )
    // A member whose place is empty is built again: there is no other way out for it.
    expect((await preCheck(w.clusterId, second.node.nodeId, 'rebuild')).refusals).toMatchObject([
      { code: 'access_refused' },
    ])
  })
})

describe('the second server of a cluster (ADR-0043 §1)', () => {
  const STREAMING: JsonObject = {
    ...CUT_OFF_STANDBY,
    standby: {
      ...(CUT_OFF_STANDBY['standby'] as JsonObject),
      receiver: {
        status: 'streaming',
        timeline: 1,
        slot: 'standby_one',
        lastMessageAt: '2026-12-24T03:00:00.000Z',
        reportedLsn: '0/5000000',
      },
    },
  }

  it('becomes a member by a plan a person approves, answers for itself, and takes no other job', async () => {
    const { w, node: primary } = await setup('prod')
    const other = await registryWorld(db)
    const answered = new Set<string>()
    const standby = await simulatedNode(
      db,
      keyring,
      { ...other, systemIdentifier: w.systemIdentifier },
      (capability) => {
        answered.add(capability)
        return STREAMING
      },
    )
    standby.start()
    const ask = (capability: string) =>
      owner.browser.call('POST', `/api/v1/nodes/${standby.nodeId}/inspections`, {
        capability,
        clusterId: w.clusterId,
        args: {},
      })
    const members = async () =>
      (await owner.browser.call('GET', `/api/v1/clusters/${w.clusterId}/members`)).body
    // The same system identifier alone gives a node no say about the cluster.
    expect((await ask('replication.inspect@1')).body).toMatchObject({
      code: 'REGISTRY_CONFLICT',
      details: { reason: 'node_not_of_cluster' },
    })

    const planned = await owner.browser.call('POST', `/api/v1/clusters/${w.clusterId}/members`, {
      serverId: other.serverId,
    })
    expect([planned.status, planned.body?.code]).toEqual([201, undefined])
    expect(planned.body).toMatchObject({
      kind: 'registry.cluster.member.add',
      class: 'high',
      requirements: expect.arrayContaining([
        { kind: 'approval', count: 1, permission: 'plans.approve' },
        { kind: 'reauth', withinSeconds: 300 },
      ]),
    })
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    await drive()
    expect((await members()).items).toEqual([])
    expect((await approve(applied.body.id, planned.body.planHash)).status).toBe(200)
    await drive()
    expect(await view(applied.body.id)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    expect((await members()).items).toMatchObject([
      {
        serverId: other.serverId,
        nodeId: standby.nodeId,
        replication: { state: 'not_checked', checkedAt: null },
      },
    ])
    const server = await owner.browser.call('GET', `/api/v1/servers/${other.serverId}`)
    expect(server.body).toMatchObject({ derivedTier: 'prod' })

    const asked = await ask('replication.inspect@1')
    expect([asked.status, asked.body?.code]).toEqual([202, undefined])
    await drive()
    expect((await view(asked.body.id)).state).toBe('succeeded')
    expect((await members()).items[0].replication).toEqual({
      state: 'streaming',
      checkedAt: expect.any(String),
    })
    const { body: sides } = await owner.browser.call(
      'GET',
      `/api/v1/clusters/${w.clusterId}/replication`,
    )
    expect(sides).toMatchObject({
      clusterId: w.clusterId,
      truncated: false,
      servers: [
        { serverId: w.serverId, heldAs: 'primary', state: 'not_checked', observation: null },
        { serverId: other.serverId, heldAs: 'member', state: 'streaming', nodeId: standby.nodeId },
      ],
    })
    const { body: holder } = await owner.browser.call('GET', `/api/v1/servers/${other.serverId}`)
    expect(holder.memberOf).toEqual([w.clusterId])
    // Every other question and every change about the cluster goes to the primary only.
    for (const capability of ['postgres.status@1', 'wal.status@1']) {
      expect((await ask(capability)).body, capability).toMatchObject({
        code: 'REGISTRY_CONFLICT',
        details: { reason: 'node_not_of_cluster' },
      })
    }
    const change = await owner.browser.call('POST', `/api/v1/nodes/${standby.nodeId}/plans`, {
      clusterId: w.clusterId,
      change: { kind: 'postgres.reload' },
    })
    expect(change.body).toMatchObject({
      code: 'REGISTRY_CONFLICT',
      details: { reason: 'node_not_of_cluster' },
    })
    // Also while the primary's node is silent: that is when somebody asks.
    await primary.stop()
    await asReplica(
      `UPDATE nodes.nodes SET last_heartbeat_at = now() - interval '10 minutes' WHERE node_id = $1`,
      [primary.nodeId],
    )
    expect((await ask('postgres.status@1')).body).toMatchObject({
      details: { reason: 'node_not_of_cluster' },
    })
    expect((await ask('replication.inspect@1')).status).toBe(202)
    await drive()
    expect([...answered]).toEqual(['replication.inspect@1'])
    await standby.stop()
  })
})

describe('an extension change and the event triggers of the database', () => {
  const inspectExtensions = (w: World, node: SimulatedNode, major = 2) =>
    owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: `postgres.extensions.inspect@${major}`,
      clusterId: w.clusterId,
      args: { database: 'app' },
    })
  const planExtension = (w: World, node: SimulatedNode) =>
    owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/plans`, {
      clusterId: w.clusterId,
      change: {
        kind: 'postgres.extensions.apply',
        database: 'app',
        steps: [{ op: 'create', name: 'pg_trgm', schema: 'public', version: '1.6' }],
      },
    })

  it('says in the plan which ones will not run, and applies', async () => {
    const { w, node } = await setup('nonprod')
    eventTriggers = { eventTriggersHeld: true, enabledEventTriggers: ['ddl_log', 'grant_new'] }
    extensionInstalled = false
    expect((await inspectExtensions(w, node)).status).toBe(202)
    await drive()
    const planned = await planExtension(w, node)
    expect([planned.status, planned.body?.code]).toEqual([201, undefined])
    const plan = (await owner.browser.call('GET', `/api/v1/plans/${planned.body.id}`)).body
    expect(plan.change.analysis.eventTriggersNotRun).toEqual(['ddl_log', 'grant_new'])
    expect(plan.confirmation.summary.facts).toContainEqual({
      name: 'eventTriggers',
      label: 'Event triggers that do not run',
      value: 'ddl_log, grant_new',
      data: true,
    })
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.status).toBe(202)
    await drive()
    expect(await view(applied.body.id)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    expect(await jobsOf(applied.body.id)).toContain('postgres.extensions.apply@2')
    await node.stop()
  })

  it('refuses while one is enabled on a server that cannot hold them back, naming them', async () => {
    const { w, node } = await setup('nonprod')
    eventTriggers = { eventTriggersHeld: false, enabledEventTriggers: ['ddl_log'] }
    extensionInstalled = false
    expect((await inspectExtensions(w, node)).status).toBe(202)
    await drive()
    const planned = await planExtension(w, node)
    expect([planned.status, planned.body?.code]).toEqual([409, 'EVENT_TRIGGERS_ENABLED'])
    expect(planned.body.details).toEqual({ eventTriggers: ['ddl_log'] })
    expect(planned.body.remediation).toMatch(/ALTER EVENT TRIGGER/)
    // Without an enabled one, such a server takes the change.
    eventTriggers = { eventTriggersHeld: false, enabledEventTriggers: [] }
    expect((await inspectExtensions(w, node)).status).toBe(202)
    await drive()
    expect((await planExtension(w, node)).status).toBe(201)
    await node.stop()
  })

  it('needs a new plan when one is enabled that the plan does not name', async () => {
    const { w, node } = await setup('nonprod')
    for (const now of [
      { eventTriggersHeld: true, enabledEventTriggers: ['rls_on_new_tables'] },
      { eventTriggersHeld: false, enabledEventTriggers: ['ddl_log'] },
    ]) {
      eventTriggers = { eventTriggersHeld: true, enabledEventTriggers: ['ddl_log'] }
      extensionInstalled = false
      expect((await inspectExtensions(w, node)).status).toBe(202)
      await drive()
      const planned = await planExtension(w, node)
      expect(planned.status).toBe(201)
      eventTriggers = now
      await owner.reauth()
      const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
      expect(applied.status).toBe(202)
      await drive()
      expect(await view(applied.body.id)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
        errorCode: 'PLAN_STALE',
      })
      expect(await jobsOf(applied.body.id)).toEqual(['postgres.extensions.inspect@2'])
    }
    await node.stop()
  })

  it('judges a change of the first version that ran across a server update by its own statement', async () => {
    const { w, node } = await setup('nonprod')
    eventTriggers = { eventTriggersHeld: true, enabledEventTriggers: [] }
    extensionInstalled = false
    expect((await inspectExtensions(w, node)).status).toBe(202)
    await drive()
    const planned = await planExtension(w, node)
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    await drive()
    const operationId = applied.body.id
    const kind = kinds.find((k) => k.kind === 'postgres.extensions.apply')
    if (kind === undefined) throw new Error('no kind')
    const reconciled = () =>
      kind.reconcile({ operationId, signal: AbortSignal.timeout(20_000) } as ExecutionContext)
    // The job as an earlier server created it: the first version, whose result names no event trigger.
    const asFirst = (change: string) =>
      db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query('SET LOCAL session_replication_role = replica')
        await c.query(
          `UPDATE nodes.jobs SET capability = 'postgres.extensions.apply@1', completion = ${change}
            WHERE operation_id = $1 AND capability LIKE 'postgres.extensions.apply@%'`,
          [operationId],
        )
        await c.query('COMMIT')
      })
    await asFirst(`completion #- '{result,eventTriggersNotRun}'`)
    expect(await reconciled()).toBe('applied')
    // It failed before anything was written: that is what the operation says, not a bad signature.
    await asFirst(
      `(completion - 'result') || '{"outcome": "failed", "steps": [], "outputExcerpt": "precondition_failed"}'`,
    )
    const failed = await reconciled()
    expect(failed).toMatchObject({ outcome: 'not_applied' })
    expect(JSON.stringify(failed)).not.toContain('statement_invalid')
    await node.stop()
  })

  it('tells who asked for the first inspection before a server update to ask again', async () => {
    const kind = kinds.find((k) => k.kind === 'node.inspect')
    const capability = 'postgres.extensions.inspect@1'
    const ctx = { plan: { body: { content: { capability, args: { database: 'app' } } } } }
    expect(await kind?.execute(ctx as unknown as ExecutionContext)).toEqual({
      outcome: 'not_applied',
      errorCode: 'CAPABILITY_UNAVAILABLE',
      detail: { capability, reason: 'capability_replaced' },
    })
    expect(remediationOf('CAPABILITY_UNAVAILABLE', { reason: 'capability_replaced' })).toContain(
      'Start the inspection again',
    )
  })

  it('refuses the change and the inspection on a node whose agent has only the first version', async () => {
    const w = await registryWorld(db)
    await placeTarget(db, w, 'nonprod')
    const node = await simulatedNode(db, keyring, w, respond, {
      without: ['postgres.extensions.inspect@2', 'postgres.extensions.apply@2'],
    })
    node.start()
    for (const refused of [await inspectExtensions(w, node), await planExtension(w, node)]) {
      expect([refused.status, refused.body?.code]).toEqual([409, 'CAPABILITY_UNAVAILABLE'])
      expect(refused.body.details).toEqual({ reason: 'capability_unsupported' })
      expect(refused.body.remediation).toContain('install the current node agent')
    }
    const first = await inspectExtensions(w, node, 1)
    expect([first.status, first.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    expect(first.body.details.errors[0]).toMatchObject({ path: '/capability' })
    expect(first.body.details.errors[0].message).toContain('postgres.extensions.inspect@2')
    await node.stop()
  })
})

describe('the operational metrics (VC-037)', () => {
  it('count what waits, the nodes by state and the soonest node certificate, from the Control Store', async () => {
    const { w, node } = await setup('nonprod')
    // A nonprod reload is queued and nothing drives it: one waiting operation.
    const plan = await planReload(w, node)
    const applied = await owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'queued' })
    // STB-09: a claim whose worker vanished leaves an expired lease, which the gauges show.
    await claimNextOperation(storeOf(db, 'exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: ['postgres.reload'],
      clock: systemClock,
      leaseMs: 1,
    })
    await new Promise((r) => setTimeout(r, 20))
    const counts = await readOperationalCounts(storeOf(db, 'exdb_worker'))
    expect(counts.expiredLeases['queued']).toBeGreaterThanOrEqual(1)
    expect(counts.oldestInStateSeconds['queued']).toBeGreaterThanOrEqual(0)
    expect(counts.catalogRefreshFailed24h).toBeGreaterThanOrEqual(0)
    expect(counts.maintenanceRunningSeconds).toBeGreaterThanOrEqual(0)
    expect(counts.operations['queued']).toBeGreaterThanOrEqual(1)
    expect(counts.oldestWaitingSeconds).toBeGreaterThanOrEqual(0)
    expect(counts.nodes['active'] ?? 0).toBeGreaterThanOrEqual(1)
    // A 72 hour certificate: more than a day left, less than four days.
    const left = counts.nodeCertificateNotAfter - Date.now() / 1000
    expect(left).toBeGreaterThan(86_400)
    expect(left).toBeLessThan(4 * 86_400)
    // The fullest journal among the nodes; one whose agent does not report it counts for nothing.
    expect(counts.nodeJournalFillRatio).toBe(0.25)
    // The worker's gauges carry the same numbers.
    const registry = new MetricsRegistry()
    operationalGauges(registry)(counts)
    const text = registry.render()
    expect(text).toContain('exdb_operations{state="queued"}')
    expect(text).toContain('exdb_node_certificate_not_after_timestamp_seconds ')
    expect(text).toContain('exdb_metrics_refreshed_timestamp_seconds ')
    expect(text).toContain('exdb_node_journal_fill_ratio 0.25')
    expect(text).toMatch(/exdb_operation_leases_expired\{state="queued"\} [1-9]/)
    expect(text).toContain('exdb_operation_oldest_seconds{state="running"} 0')
    expect(text).toContain('exdb_backup_catalog_refresh_failed_24h ')
    expect(text).toContain('exdb_maintenance_task_running_seconds ')
    // serve exports the age of the newest worker heartbeat on its own (-1: none beat here).
    await liveWorkerCheck(storeOf(db, 'exdb_serve'), registry).run()
    expect(registry.render()).toMatch(/exdb_worker_heartbeat_age_seconds -?\d+/)
    await drive()
    await node.stop()
  })
})

describe('the authorized caller through node operations (F9)', () => {
  it('lets a service account with nodes.plan inspect a node, recorded as itself', async () => {
    const { w, node } = await setup('nonprod')
    const account = await serviceAccount('Inspector', 'operator')
    const key = await apiKey(account.id, ['nodes.read', 'nodes.plan'])
    const r = await bearer(key.secret, `/api/v1/nodes/${node.nodeId}/inspections`, 'POST', {
      capability: 'postgres.status@1',
      clusterId: w.clusterId,
      args: {},
    })
    expect([r.status, r.body?.code], JSON.stringify(r.body)).toEqual([202, undefined])
    await drive()
    expect((await view(r.body.id)).state).toBe('succeeded')
    expect(await recorded(r.body.id)).toEqual({
      plan_kind: 'service',
      plan_actor: account.id,
      plan_client: 'ci',
      plan_client_id: null,
      actor_kind: 'service',
      actor_id: account.id,
      client_kind: 'ci',
      client_id: null,
      audit: `service/${account.id}`,
    })
    // The same request in a person's Web App session stays the person's.
    const own = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.status@1',
      clusterId: w.clusterId,
      args: {},
    })
    await drive()
    expect(await recorded(own.body.id)).toMatchObject({
      plan_kind: 'human',
      plan_actor: owner.identityId,
      plan_client: 'web',
      audit: `human/${owner.identityId}`,
    })
    await node.stop()
  })

  it('never lets an inspection compare role settings to values the caller names', async () => {
    const { w, node } = await setup('nonprod')
    const asked = await owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/inspections`, {
      capability: 'postgres.roles.inspect@2',
      clusterId: w.clusterId,
      args: {
        expectSettings: [{ role: 'app', database: null, name: 'app.token', value: 'a guess' }],
      },
    })
    expect([asked.status, asked.body?.code]).toEqual([422, 'VALIDATION_FAILED'])
    await node.stop()
  })

  it('refuses a key without the scope, outside its tier, revoked, or of an account that lost its role', async () => {
    const { w, node } = await setup('nonprod')
    const request = { capability: 'postgres.status@1', clusterId: w.clusterId, args: {} }
    const path = `/api/v1/nodes/${node.nodeId}/inspections`
    const account = await serviceAccount('Limited', 'operator')
    const noScope = await apiKey(account.id, ['nodes.read'])
    expect((await bearer(noScope.secret, path, 'POST', request)).status).toBe(403)
    const prodOnly = await apiKey(account.id, ['nodes.read', 'nodes.plan'], ['prod'])
    expect([403, 404]).toContain((await bearer(prodOnly.secret, path, 'POST', request)).status)
    const revoked = await apiKey(account.id, ['nodes.read', 'nodes.plan'])
    await owner.reauth()
    expect(
      (await owner.browser.call('POST', `/api/v1/api-keys/${revoked.id}/revoke`, {})).status,
    ).toBe(200)
    expect((await bearer(revoked.secret, path, 'POST', request)).status).toBe(401)
    // The role is gone: the key's scopes no longer reach anything (live permissions).
    const keyed = await apiKey(account.id, ['nodes.read', 'nodes.plan'])
    const removal = await owner.browser.call('DELETE', `/api/v1/role-bindings/${account.binding}`)
    expect(removal.status).toBe(201)
    await owner.reauth()
    expect(
      (await owner.browser.call('POST', `/api/v1/plans/${removal.body.id}/apply`, {})).status,
    ).toBe(202)
    await drive()
    expect((await bearer(keyed.secret, path, 'POST', request)).status).toBe(403)
    const { rows } = await db.asSuperuser((c) =>
      c.query(`SELECT count(*)::int AS n FROM operations.plans WHERE actor_id = $1`, [account.id]),
    )
    expect(rows[0]?.n).toBe(0)
    await node.stop()
  })

  it('never lets a machine make a human-only node change', async () => {
    const { w, node } = await setup('nonprod')
    const account = await serviceAccount('Automation', 'operator')
    const key = await apiKey(account.id, ['nodes.read', 'nodes.plan', 'nodes.operate:nonprod'])
    for (const [method, path, body] of [
      [
        'POST',
        `/api/v1/nodes/${node.nodeId}/config-updates`,
        { addJobKeys: ['k2027a'], retireJobKeys: [] },
      ],
      ['POST', `/api/v1/nodes/${node.nodeId}/revoke`, {}],
      ['POST', `/api/v1/nodes/${node.nodeId}/decommission`, {}],
      ['POST', `/api/v1/clusters/${w.clusterId}/credentials/observer/rotate`, {}],
    ] as const) {
      expect((await bearer(key.secret, path, method, body)).status, path).toBe(403)
    }
    await node.stop()
  })

  it('refuses an MCP client the apply of a node plan made in its own name (OD-29 (c), SEC-02)', async () => {
    // No MCP tool plans a node change today; this plan stands for one a later tool or a bug
    // would create. The engine must refuse its apply by the client kind, not because the plan
    // belongs to another caller.
    const { w, node } = await setup('nonprod')
    const mcpClientId = newId('cli', Date.now()) as OAuthClientId
    await asReplica(
      `INSERT INTO oauth.clients (client_id, external_id, registration, kind, state, display_name, redirect_uris,
                                    application_type, token_endpoint_auth_method, grant_types, metadata_fingerprint,
                                    approved_fingerprint, approved_at, created_at, state_changed_at)
         VALUES ($1, $2, 'dcr', 'mcp', 'active', 'Node Agent Probe', ARRAY['https://agent.example.test/cb'],
                 'web', 'none', ARRAY['authorization_code', 'refresh_token'], $3, $3, now(), now(), now())`,
      [mcpClientId, `exdb-dcr-${'s'.repeat(43)}`, `sha256:${'1'.repeat(64)}`],
    )
    const scopes = ['nodes.read', 'nodes.plan', 'nodes.operate:nonprod'] as const
    const grantId = newId('grt', Date.now()) as GrantId
    await asReplica(
      `INSERT INTO oauth.grants (grant_id, kind, identity_id, client_id, client_kind, resource, scopes, tiers,
                                 created_by_identity_id, created_at, consent_at, expires_at, state)
       VALUES ($1, 'delegated', $2, $3, 'mcp', 'mcp', $4, ARRAY['nonprod'], $2,
               clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 day', 'active')`,
      [grantId, owner.identityId, mcpClientId, scopes],
    )
    const { rows } = await db.asSuperuser((c) =>
      c.query('SELECT label_number FROM auth.identities WHERE identity_id = $1', [
        owner.identityId,
      ]),
    )
    const label = `human #${rows[0]?.label_number}`
    const mcp: Caller = {
      kind: 'bearer',
      principal: {
        kind: 'delegated',
        identityId: owner.identityId as IdentityId,
        identityKind: 'human',
        label,
        client: 'mcp',
        delegation: {
          credential: {
            type: 'access_token',
            grantId,
            clientId: mcpClientId,
            grantKind: 'delegated',
          },
          resource: 'mcp',
          scopes: new Set(scopes),
          restrictions: { targets: { kind: 'all' }, tiers: ['nonprod'] },
        },
      },
      resource: 'mcp',
    }
    // Planning itself is refused to the MCP client by the engine.
    await expect(
      application.nodes.planOperation(mcp, node.nodeId, {
        clusterId: w.clusterId,
        change: { kind: 'postgres.reload' },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    // A plan in the MCP client's name, written past the planner's authorization.
    const policy = registryPolicy(POLICY_RULES, codeVersion(), systemClock)
    const plan = await storeOf(db, 'exdb_serve').transaction('test.mcp_node_plan', (tx) =>
      planNodeOperation(
        tx,
        { policy },
        {
          identityId: owner.identityId as never,
          label,
          reauthAt: null,
          client: 'mcp',
          clientId: mcpClientId,
        },
        node.nodeId,
        { clusterId: w.clusterId, change: { kind: 'postgres.reload' } },
      ),
    )
    await expect(application.apply(mcp, plan.planId)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    await expect(application.withdraw(mcp, plan.planId)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    const { rows: operations } = await db.asSuperuser((c) =>
      c.query('SELECT count(*)::int AS n FROM operations.operations WHERE plan_id = $1', [
        plan.planId,
      ]),
    )
    expect(operations[0]?.n).toBe(0)
    await node.stop()
  })

  it('keeps a person acting through the first-party CLI a person with that client', async () => {
    const { w, node } = await setup('nonprod')
    const { rows } = await db.asSuperuser((c) =>
      c.query('SELECT label_number FROM auth.identities WHERE identity_id = $1', [
        owner.identityId,
      ]),
    )
    const clientId = FIRST_PARTY_CLI as OAuthClientId
    // What bearer authentication hands the application for a person's CLI
    // access token at the REST resource (the token itself is the OAuth suites').
    const cli: Caller = {
      kind: 'bearer',
      principal: {
        kind: 'delegated',
        identityId: owner.identityId as IdentityId,
        identityKind: 'human',
        label: `human #${rows[0]?.label_number}`,
        client: 'cli',
        delegation: {
          credential: {
            type: 'access_token',
            grantId: await cliGrant(['nodes.read', 'nodes.plan']),
            clientId,
            grantKind: 'delegated',
          },
          resource: 'api',
          scopes: new Set(['nodes.read', 'nodes.plan'] as const),
          restrictions: { targets: { kind: 'all' }, tiers: ['prod', 'nonprod'] },
        },
      },
      resource: 'api',
    }
    const op = await application.nodes.inspect(cli, node.nodeId, {
      capability: 'postgres.status@1',
      clusterId: w.clusterId as ClusterId,
      args: {},
    })
    await drive()
    expect((await view(op.id)).state).toBe('succeeded')
    expect(await recorded(op.id)).toEqual({
      plan_kind: 'human',
      plan_actor: owner.identityId,
      plan_client: 'cli',
      plan_client_id: clientId,
      actor_kind: 'human',
      actor_id: owner.identityId,
      client_kind: 'cli',
      client_id: clientId,
      audit: `human/${owner.identityId}`,
    })
    // The same person's grant without nodes.plan reaches nothing.
    const narrow: Caller = {
      ...cli,
      principal: {
        ...cli.principal,
        delegation: { ...cli.principal.delegation, scopes: new Set(['nodes.read'] as const) },
      },
    }
    await expect(
      application.nodes.inspect(narrow, node.nodeId, {
        capability: 'postgres.status@1',
        clusterId: w.clusterId as ClusterId,
        args: {},
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/PERMISSION_DENIED|SCOPE/) })
    await node.stop()
  })

  it("holds a machine's production change for a human approval, then runs it as the machine's", async () => {
    const { w, node } = await setup('prod')
    const account = await serviceAccount('Deployer', 'operator')
    const key = await apiKey(account.id, ['nodes.read', 'nodes.plan', 'nodes.operate:prod'])
    const planned = await bearer(key.secret, `/api/v1/nodes/${node.nodeId}/plans`, 'POST', {
      clusterId: w.clusterId,
      change: { kind: 'postgres.reload' },
    })
    expect([planned.status, planned.body?.code], JSON.stringify(planned.body)).toEqual([
      201,
      undefined,
    ])
    expect(planned.body.actor).toEqual({
      kind: 'service',
      identityId: account.id,
      via: 'ci',
      agent: true,
    })
    const applied = await bearer(key.secret, `/api/v1/plans/${planned.body.id}/apply`, 'POST', {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    await drive()
    expect(await jobsOf(applied.body.id)).toEqual([])
    // Not a self-approval: the owner approves what the machine proposed.
    await owner.reauth()
    const approved = await owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/approve`,
      {
        planHash: planned.body.planHash,
      },
    )
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.selfApproval).toBe(false)
    await drive()
    expect((await view(applied.body.id)).state).toBe('succeeded')
    expect(await recorded(applied.body.id)).toMatchObject({
      plan_kind: 'service',
      actor_kind: 'service',
      actor_id: account.id,
      client_kind: 'ci',
    })
    await node.stop()
  })
})
