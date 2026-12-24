import { operationView } from '@exponetdb/application'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { type JsonObject, newId, systemClock } from '@exponetdb/kernel'
import {
  type AgentRelease,
  type CapabilityKindDeps,
  initPki,
  NodeAgentUpdateKind,
} from '@exponetdb/nodes'
import { createLogger, MetricsRegistry } from '@exponetdb/observability'
import {
  type DispatchAdmission,
  type ExecutionContext,
  KindRegistry,
  processNextOperation,
  readPlan,
} from '@exponetdb/operations'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeAccess, workerDispatchAdmission, workerKinds } from '../src/composition/access.ts'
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
  type SimulatedNodeOptions,
  simulatedNode,
  storeOf,
  type World,
} from './support/node-world.ts'

/**
 * `node.agent.update` (ADR-0042) from the REST plan to the verified outcome:
 * the program of `serve`, the worker's kinds and dispatch admission, and a
 * simulated node that signs what a host with an update record would say. No
 * host is switched here; the update lab of the agent proves that part.
 */

let db: MigratedTestDatabase
let keyring: Keyring
let app: ReturnType<typeof createPublicApp>
let owner: Person
let registry: KindRegistry
let admit: DispatchAdmission
let deps: CapabilityKindDeps

const NEXT: AgentRelease = {
  version: '1.1.0',
  commit: 'c'.repeat(40),
  protocolMajors: [1],
  manifestDigest: `sha256:${'5a'.repeat(32)}`,
  download: {
    amd64: 'a1'.repeat(32),
    arm64: 'a2'.repeat(32),
    manifest: '5a'.repeat(32),
    signature: '5b'.repeat(32),
  },
}
/** What the image carries; a test replaces it. */
let release: AgentRelease | undefined = NEXT
const followMs = 1_800_000
/** Runs after the start job of the next update ended, instead of following it (a lost worker). */
let loseWorker = false
/** Another worker: the first one hangs right after the start and its lease runs out. */
let hangWorker = false

/** The worker's kind, looking often, and able to lose its hold right after the start. */
class TestKind extends NodeAgentUpdateKind {
  override async execute(ctx: ExecutionContext) {
    if (hangWorker) {
      hangWorker = false
      await this.job(ctx, 'agent.update.start@1', {
        version: NEXT.version,
        manifestDigest: NEXT.manifestDigest,
      })
      return new Promise<never>(() => undefined)
    }
    if (!loseWorker) return super.execute(ctx)
    loseWorker = false
    const lost = new AbortController()
    const watch = setInterval(async () => {
      if ((await jobsOf(ctx.operationId, 'completed')).includes('agent.update.start@1'))
        lost.abort()
    }, 5)
    return super.execute({ ...ctx, signal: lost.signal }).finally(() => clearInterval(watch))
  }
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_node_agent_update')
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
  const logger = createLogger({ role: 'serve', level: 'warn', write: () => undefined })
  const agentRelease = async () => release
  const access = composeAccess(
    config,
    { store: storeOf(db, 'exdb_serve'), keyring },
    { clock: systemClock },
    { agentRelease },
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
  owner = await enrollOwner(db, (input, init) => app.request(input, init))
  deps = {
    store: worker,
    keyring,
    clock: systemClock,
    installationId: db.installationId,
    agentRelease,
    pollMs: 10,
    followMs,
  }
  const kinds = workerKinds(
    { store: worker, keyring },
    { clock: systemClock },
    db.installationId,
    undefined,
    agentRelease,
  ).map((k) => (k.kind === 'node.agent.update' ? new TestKind(deps) : k))
  registry = new KindRegistry(kinds)
  admit = workerDispatchAdmission(kinds, { clock: systemClock })
}, 180_000)

afterAll(async () => {
  await db?.drop()
})

beforeEach(() => {
  release = NEXT
  loseWorker = false
  hangWorker = false
})

/** What a host says of its update, as the agent and the helper of the update lab do. */
class Host {
  version = '1.0.0'
  update: JsonObject | null = null
  /** The states the record goes through, one per status read, after a start. */
  script: { state: string; reason?: string }[] = []
  onStart: (jobId: string) => JsonObject | NodeFailure | 'hold' | Promise<JsonObject> = (id) =>
    this.began(id)
  /** Status reads that fail, as one the switch cuts off does. */
  interrupted = 0
  confirms: 'recorded' | 'lost_once' = 'recorded'
  /** Which helper answers after a failed return, until a person repairs the host. */
  helperLeft: string | undefined
  nodeId = ''

  began(updateId: string): JsonObject {
    this.update = {
      updateId,
      state: 'prepared',
      fromVersion: '1.0.0',
      toVersion: NEXT.version,
      manifestDigest: NEXT.manifestDigest,
      reason: null,
      closed: false,
    }
    return { updateId, fromVersion: '1.0.0', toVersion: NEXT.version }
  }

  /** The version that runs now says hello. */
  private async runs(version: string) {
    this.version = version
    await db.asSuperuser((c) =>
      c.query('UPDATE nodes.nodes SET agent_version = $2 WHERE node_id = $1', [
        this.nodeId,
        version,
      ]),
    )
  }

  private async step() {
    const next = this.script.shift()
    if (this.update === null || next === undefined) return
    const closed = ['abandoned', 'returned', 'return_failed'].includes(next.state)
    this.update = { ...this.update, state: next.state, reason: next.reason ?? null, closed }
    if (next.state === 'watching') await this.runs(NEXT.version)
    if (closed) await this.runs('1.0.0')
  }

  answer = async (capability: string, args: JsonObject, job: { readonly jobId: string }) => {
    switch (capability) {
      case 'agent.update.status@1':
        if (this.interrupted > 0) {
          this.interrupted--
          return new NodeFailure(['read:failed'], 'the agent stopped')
        }
        await this.step()
        return {
          agentVersion: this.version,
          helperVersion:
            this.update?.['closed'] === true ? (this.helperLeft ?? this.version) : this.version,
          update: this.update,
        }
      case 'agent.update.start@1':
        expect(args).toEqual({ version: NEXT.version, manifestDigest: NEXT.manifestDigest })
        return this.onStart(job.jobId)
      case 'agent.update.confirm@1':
        expect(args).toEqual({
          updateId: this.update?.['updateId'],
          manifestDigest: NEXT.manifestDigest,
        })
        if (this.confirms === 'lost_once') {
          this.confirms = 'recorded'
          return new NodeFailure(['confirm:failed'], 'helper unavailable: connection refused')
        }
        this.update = { ...this.update, state: 'confirmed', closed: true }
        return { updateId: String(this.update['updateId']), version: this.version }
      default:
        throw new Error(`no answer for ${capability}`)
    }
  }
}

const WATCHED = [{ state: 'prepared' }, { state: 'switching' }, { state: 'watching' }]

async function setup(
  tier: 'prod' | 'nonprod',
  options: SimulatedNodeOptions = {},
): Promise<{ w: World; node: SimulatedNode; host: Host }> {
  const w = await registryWorld(db)
  await placeTarget(db, w, tier)
  const host = new Host()
  const node = await simulatedNode(db, keyring, w, host.answer, options)
  host.nodeId = node.nodeId
  node.start()
  return { w, node, host }
}

const plan = (node: SimulatedNode) =>
  owner.browser.call('POST', `/api/v1/nodes/${node.nodeId}/agent-updates`, {})

async function drive() {
  for (let i = 0; i < 20; i++) {
    const r = await processNextOperation(storeOf(db, 'exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: registry,
      clock: systemClock,
      admit,
    })
    if (r.status === 'idle') return
  }
}

async function apply(node: SimulatedNode): Promise<string> {
  const planned = await plan(node)
  expect([planned.status, planned.body?.code]).toEqual([201, undefined])
  await owner.reauth()
  const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  return applied.body.id
}

const view = (operationId: string) => operationView(storeOf(db, 'exdb_serve'), operationId, ORIGIN)

async function jobsOf(operationId: string, state?: string): Promise<string[]> {
  const { rows } = await db.asSuperuser((c) =>
    c.query(
      `SELECT capability FROM nodes.jobs
        WHERE operation_id = $1 AND ($2::text IS NULL OR state = $2) ORDER BY created_at`,
      [operationId, state ?? null],
    ),
  )
  return rows.map((r) => String(r.capability))
}

/** Test-only: the start job lies far enough back that nothing about it can still happen. */
async function ageStart(node: SimulatedNode) {
  await db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query('SET LOCAL session_replication_role = replica')
    await c.query(
      `UPDATE nodes.jobs SET completed_at = completed_at - interval '30 minutes',
              state_changed_at = state_changed_at - interval '30 minutes',
              started_at = started_at - interval '30 minutes',
              lease_expires_at = lease_expires_at - interval '30 minutes'
        WHERE node_id = $1 AND capability = 'agent.update.start@1'`,
      [node.nodeId],
    )
    await c.query('COMMIT')
  })
}

/** Test-only: the start job was made half an hour ago. */
async function ageCreation(node: SimulatedNode) {
  await db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query('SET LOCAL session_replication_role = replica')
    await c.query(
      `UPDATE nodes.jobs SET created_at = created_at - interval '30 minutes'
        WHERE node_id = $1 AND capability = 'agent.update.start@1'`,
      [node.nodeId],
    )
    await c.query('COMMIT')
  })
}

describe('an update planned before its server got a copy of production data (ADR-0043 §1)', () => {
  /** Test-only: the server of `w` becomes a member of a production cluster in one statement. */
  async function joinsProduction(w: World, node: SimulatedNode) {
    const primary = await registryWorld(db)
    await placeTarget(db, primary, 'prod')
    const operationId = newId('op', Date.now())
    await db.asSuperuser(async (c) => {
      // Ended already, so that the worker of the test has nothing to do with it.
      await c.query('SET session_replication_role = replica')
      await c.query(
        `INSERT INTO operations.operations (operation_id, kind, kind_version, state, apply_outcome, verification_outcome,
                                            actor_kind, client_kind)
         VALUES ($1, 'registry.cluster.member.add', 1, 'succeeded', 'applied', 'passed', 'system', 'system')`,
        [operationId],
      )
      await c.query('SET session_replication_role = origin')
      await c.query(
        `UPDATE nodes.nodes SET clusters = clusters || jsonb_build_array(jsonb_build_object('localName', '17/copy',
                'systemIdentifier', $2::text)) WHERE node_id = $1`,
        [node.nodeId, primary.systemIdentifier],
      )
      await c.query(
        `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
         VALUES ($1, $2, $3, now())`,
        [operationId, primary.clusterId, w.serverId],
      )
    })
  }

  it('is refused when it is applied; a new plan waits for a person', async () => {
    const { w, node } = await setup('nonprod')
    const planned = await plan(node)
    expect(planned.body).toMatchObject({ requirements: [], subject: { tier: 'nonprod' } })
    await joinsProduction(w, node)
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([applied.status, applied.body?.code]).toEqual([409, 'PLAN_STALE'])
    // Nothing else the plan bound has changed.
    expect(applied.body.details.changedBindings).toMatchObject([{ binding: 'policy' }])
    const again = await plan(node)
    expect(again.body).toMatchObject({
      subject: { tier: 'prod' },
      requirements: [{ kind: 'approval', count: 1, permission: 'plans.approve' }],
    })
    // The clusters whose jobs it holds up are the ones that run here.
    expect(again.body.change.content.clusterIds).toEqual([w.clusterId])
    await node.stop()
  })

  it('does not start when it already waits for the worker', async () => {
    const { w, node } = await setup('nonprod')
    const operationId = await apply(node)
    expect((await view(operationId)).state).toBe('queued')
    await joinsProduction(w, node)
    await drive()
    expect(await view(operationId)).toMatchObject({ state: 'failed', applyOutcome: 'not_started' })
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT detail FROM operations.operation_events WHERE operation_id = $1 AND detail ? 'errorCode'`,
        [operationId],
      ),
    )
    expect(rows).toMatchObject([
      { detail: { errorCode: 'PLAN_STALE', changedBindings: ['policy'] } },
    ])
    expect(await jobsOf(operationId)).toEqual([])
    await node.stop()
  })
})

describe('node.agent.update', () => {
  it('starts the update, follows it, confirms the new version and verifies it', async () => {
    const { w, node, host } = await setup('nonprod')
    host.script = [{ state: 'ignored' }, ...WATCHED]
    const planned = await plan(node)
    expect([planned.status, planned.body?.code]).toEqual([201, undefined])
    expect(planned.body).toMatchObject({
      kind: 'node.agent.update',
      class: 'high',
      requirements: [],
      change: {
        content: {
          nodeId: node.nodeId,
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
          commit: NEXT.commit,
          manifestDigest: NEXT.manifestDigest,
          clusterIds: [w.clusterId],
        },
        analysis: { postgres: 'not_touched', confirmWithinMinutes: 15 },
      },
    })
    const fresh = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    let operationId = fresh.body?.id
    if (fresh.status !== 202) {
      expect(fresh.body?.code).toBe('REAUTH_REQUIRED')
      await owner.reauth()
      const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
      operationId = applied.body.id
    }
    host.confirms = 'lost_once'
    await drive()
    expect(await view(operationId)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    const jobs = await jobsOf(operationId)
    expect(jobs.slice(0, 2)).toEqual(['agent.update.status@1', 'agent.update.start@1'])
    expect(jobs.filter((j) => j === 'agent.update.start@1')).toHaveLength(1)
    // The lost confirmation was sent again while the host still watched.
    expect(jobs.filter((j) => j === 'agent.update.confirm@1')).toHaveLength(2)
    expect(jobs.at(-1)).toBe('agent.update.status@1')
    // The node now runs the release this image carries.
    expect((await plan(node)).body).toMatchObject({
      code: 'REGISTRY_CONFLICT',
      details: { reason: 'agent_release_not_newer' },
    })
    await node.stop()
  })

  it('holds the node and the configuration and backups of its clusters, and waits for them', async () => {
    const { w, node, host } = await setup('nonprod')
    host.script = [{ state: 'ignored' }, ...WATCHED]
    const operationId = await apply(node)
    const other = newId('op', Date.now())
    const blocked = `cluster:${w.clusterId}:backup`
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `INSERT INTO operations.operation_locks (domain_key, operation_id) VALUES ($1, $2)`,
        [blocked, other],
      )
      await c.query('COMMIT')
    })
    const waits = await processNextOperation(storeOf(db, 'exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: registry,
      clock: systemClock,
      admit,
    })
    expect(waits.status).toBe('waiting')
    // Each domain is asked for: the update takes all of them in one step or none.
    const { rows } = await storeOf(db, 'exdb_worker').query(
      'test.plan',
      `SELECT p.plan_id FROM operations.plans p JOIN operations.operations o USING (plan_id)
        WHERE o.operation_id = $1`,
      [operationId],
    )
    const stored = await readPlan(storeOf(db, 'exdb_worker'), rows[0]?.text('plan_id') as never)
    expect([...new TestKind(deps).exclusivity(stored as never)].sort()).toEqual([
      `cluster:${w.clusterId}:backup`,
      `cluster:${w.clusterId}:config`,
      `node:${node.nodeId}:packages`,
    ])
    expect(await jobsOf(operationId)).toEqual([])
    await db.asSuperuser((c) =>
      c.query(
        `WITH replica AS (SELECT set_config('session_replication_role', 'replica', true))
         DELETE FROM operations.operation_locks USING replica WHERE operation_id = $1`,
        [other],
      ),
    )
    for (let i = 0; i < 100 && (await view(operationId)).state !== 'succeeded'; i++) {
      await drive()
      await new Promise((r) => setTimeout(r, 100))
    }
    expect((await view(operationId)).state).toBe('succeeded')
    await node.stop()
  })

  it('needs a human approval on production, and then runs to its end', async () => {
    const { node, host } = await setup('prod')
    const planned = await plan(node)
    expect(planned.body.requirements).toEqual([
      { kind: 'approval', count: 1, permission: 'plans.approve' },
    ])
    await owner.reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    await drive()
    expect(node.claimed).toEqual([])
    host.script = [{ state: 'ignored' }, ...WATCHED]
    await owner.reauth()
    const approved = await owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/approve`,
      { planHash: planned.body.planHash, acknowledgeSelfApproval: true },
    )
    expect(approved.status, approved.text).toBe(200)
    await drive()
    expect(await view(applied.body.id)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    await node.stop()
  })

  it.each([
    ['returned', 'not_confirmed_in_time', /15 minutes/],
    ['abandoned', 'run_active', /backup or a restore/],
  ])('says why the host %s the update', async (state, reason, words) => {
    const { node, host } = await setup('nonprod')
    host.script = [{ state: 'ignored' }, { state: 'prepared' }, { state, reason }]
    const operationId = await apply(node)
    await drive()
    const v = await view(operationId)
    expect(v).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      failure: { code: 'NODE_AGENT_UPDATE_NOT_KEPT', reason },
    })
    expect(v.failure?.remediation).toMatch(words)
    expect(await jobsOf(operationId)).not.toContain('agent.update.confirm@1')
    await node.stop()
  })

  it('goes on after the worker was lost, without a second start', async () => {
    const { node, host } = await setup('nonprod')
    host.script = [{ state: 'ignored' }, ...WATCHED]
    loseWorker = true
    const operationId = await apply(node)
    await drive()
    expect(await view(operationId)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    const jobs = await jobsOf(operationId)
    expect(jobs.filter((j) => j === 'agent.update.start@1')).toHaveLength(1)
    expect(jobs).toContain('agent.update.confirm@1')
    await node.stop()
  })

  it('is taken over by another worker, which confirms the update although its first look fails', async () => {
    const { node, host } = await setup('nonprod')
    host.interrupted = 1
    host.script = [...WATCHED]
    hangWorker = true
    const operationId = await apply(node)
    const worker = () => ({
      workerId: newId('prc', Date.now()),
      kinds: registry,
      clock: systemClock,
      admit,
    })
    void processNextOperation(storeOf(db, 'exdb_worker'), {
      ...worker(),
      leaseMs: 1500,
      renewMs: 60_000,
    }).catch(() => undefined)
    await vi.waitFor(async () => {
      expect(await jobsOf(operationId, 'completed')).toContain('agent.update.start@1')
    }, 10_000)
    await new Promise((r) => setTimeout(r, 1600))
    expect(await processNextOperation(storeOf(db, 'exdb_worker'), worker())).toMatchObject({
      status: 'done',
      takenOver: true,
      operation: { operationId, state: 'succeeded', verificationOutcome: 'passed' },
    })
    const jobs = await jobsOf(operationId)
    expect(jobs.filter((j) => j === 'agent.update.start@1')).toHaveLength(1)
    await node.stop()
  })

  it('asks the host when the answer to the start got lost in the switch', async () => {
    const { node, host } = await setup('nonprod')
    host.script = [{ state: 'ignored' }, ...WATCHED]
    host.onStart = (id) => {
      host.began(id)
      setTimeout(() => void ageStart(node), 50)
      return 'hold'
    }
    const operationId = await apply(node)
    await drive()
    expect(await view(operationId)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    await node.stop()
  })

  it.each(['precondition_failed', 'failed'])(
    'reports a start the host refused (%s) as not applied once nothing can follow',
    async (code) => {
      const { node, host } = await setup('nonprod')
      const before: string[] = []
      host.onStart = () => {
        setTimeout(async () => {
          before.push((await view(operationId)).state)
          await ageStart(node)
        }, 700)
        return new NodeFailure(['prepare:failed'], `helper refused (${code}): no room`)
      }
      const operationId = await apply(node)
      await drive()
      expect(await view(operationId)).toMatchObject({
        state: 'failed',
        applyOutcome: 'not_applied',
        failure: { code: 'NODE_CAPABILITY_FAILED', reason: 'agent_update_refused' },
      })
      // Not before the time was over in which the helper could still have begun.
      expect(before).toEqual(['needs_reconciliation'])
      await node.stop()
    },
  )

  it('leaves the outcome open when the way back failed, until the node came back after all', async () => {
    const { node, host } = await setup('nonprod')
    host.helperLeft = NEXT.version
    host.script = [{ state: 'ignored' }, { state: 'return_failed', reason: 'agent_restarts' }]
    const failed = await apply(node)
    await drive()
    const v = await view(failed)
    expect(v).toMatchObject({
      state: 'needs_attention',
      applyOutcome: 'unknown',
      failure: { code: 'OUTCOME_UNKNOWN', reason: 'agent_return_failed' },
    })
    expect(v.failure?.remediation).toMatch(/PostgreSQL is not affected/)
    // A person repairs the host; the next automatic look finds the earlier version whole.
    host.helperLeft = undefined
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET updated_at = updated_at - interval '1 day'
          WHERE operation_id = $1`,
        [failed],
      )
      await c.query('COMMIT')
    })
    await drive()
    expect(await view(failed)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      failure: { code: 'NODE_AGENT_UPDATE_NOT_KEPT', reason: 'agent_restarts' },
    })
    expect((await jobsOf(failed)).filter((j) => j === 'agent.update.start@1')).toHaveLength(1)
    const held = await db.asSuperuser((c) =>
      c.query('SELECT 1 FROM operations.operation_locks WHERE operation_id = $1', [failed]),
    )
    expect(held.rows).toEqual([])
    await node.stop()
  })

  it('leaves the outcome open when the host never says an end, and holds the worker no longer', async () => {
    const open = await setup('nonprod')
    open.host.onStart = async (id) => {
      await ageCreation(open.node)
      return open.host.began(id)
    }
    const operationId = await apply(open.node)
    await drive()
    expect(await view(operationId)).toMatchObject({
      state: 'needs_attention',
      applyOutcome: 'unknown',
      failure: { code: 'OUTCOME_UNKNOWN', reason: 'agent_update_open' },
    })
    // The time counts from the start job: one look before it, one to follow it, two of the
    // reconciliation. A new half hour each time would look for as long as the test runs.
    const looks = (await jobsOf(operationId)).filter((j) => j === 'agent.update.status@1')
    expect(looks).toHaveLength(4)
    await open.node.stop()
  })

  it('is stale when the image, the installed version or the state of the host changed', async () => {
    const { node, host } = await setup('nonprod')
    const planned = await plan(node)
    release = { ...NEXT, version: '1.2.0', manifestDigest: `sha256:${'6b'.repeat(32)}` }
    await owner.reauth()
    const stale = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(stale.body).toMatchObject({
      code: 'PLAN_STALE',
      details: {
        changedBindings: [{ binding: 'agentRelease', expected: '1.1.0', actual: '1.2.0' }],
      },
    })
    release = NEXT
    // The helper is another version than the agent: the host is not what the plan was made for.
    const operationId = await apply(node)
    host.version = '1.0.1'
    await drive()
    expect(await view(operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      failure: { code: 'PLAN_STALE' },
    })
    expect(await jobsOf(operationId)).toEqual(['agent.update.status@1'])
    await node.stop()
  })

  it('refuses a plan that could not be carried out, and says what to do', async () => {
    const { node } = await setup('nonprod')
    const refusal = async (offered: AgentRelease | undefined, at = node) => {
      release = offered
      const r = await plan(at)
      return [r.body?.code, r.body?.details?.reason]
    }
    expect(await refusal(undefined)).toEqual(['REGISTRY_CONFLICT', 'agent_release_missing'])
    expect(await refusal({ ...NEXT, version: '1.0.0' })).toEqual([
      'REGISTRY_CONFLICT',
      'agent_release_not_newer',
    ])
    expect(await refusal({ ...NEXT, protocolMajors: [2] })).toEqual([
      'REGISTRY_CONFLICT',
      'agent_release_incompatible',
    ])
    const old = await setup('nonprod', {
      without: ['agent.update.start@1', 'agent.update.status@1', 'agent.update.confirm@1'],
    })
    expect(await refusal(NEXT, old.node)).toEqual([
      'CAPABILITY_UNAVAILABLE',
      'agent_update_by_hand',
    ])
    await node.stop()
    await old.node.stop()
  })
})
