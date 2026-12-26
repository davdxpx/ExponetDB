import type { ControlStore } from '@exponetdb/control-store'
import { newId, systemClock } from '@exponetdb/kernel'
import {
  KindRegistry,
  processNextOperation,
  readOperation,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import { CONNECTION_RULES, REGISTRY_RULES, RuleRegistry } from '@exponetdb/policy'
import type { TargetSession } from '@exponetdb/postgres'
import {
  applyRegistryPlan,
  type Connector,
  findTarget,
  planEnvironmentCreate,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  type RegistryActor,
  type RegistryPolicyContext,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  loginClient,
  runAsSuperuser,
  serverFor,
  testRolePassword,
  withSuperuser,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  actor,
  type Harness,
  harness,
  operationError,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  submit,
  targetDatabase,
  verifyCredentials,
} from '../../registry/test/harness.ts'
import {
  connectionKinds,
  planTerminate,
  RegistrationSnapshotStore,
  signalDeadline,
  signalSession,
} from '../src/index.ts'

/**
 * Terminating a session while the worker loses its lease or the way to the target is slow, on
 * PostgreSQL 17: what the operation says must be what happened to the session.
 */
const slug = `sig${Date.now().toString(36)}`
const role = `signal_app_${slug}`
const server = serverFor(17)
let h: Harness
let a: RegistryActor
let policy: RegistryPolicyContext
let target: TargetRecord

beforeAll(async () => {
  h = await harness('exdb_it_signal', {
    snapshots: (input) =>
      new RegistrationSnapshotStore({
        store: input.worker,
        connector: input.workerConnector,
        installationId: input.installationId,
      }),
  })
  a = actor()
  policy = {
    registry: new RuleRegistry([...REGISTRY_RULES, ...CONNECTION_RULES]),
    codeVersion: '0.1.0+test',
    clock: systemClock,
  }
  const product = await run(h, a, (tx) =>
    planProductCreate(tx, h.context, a, { slug, displayName: 'Signal' }),
  )
  const productId = String((await planContent(h, product.plan.planId))['productId'])
  const project = await run(h, a, (tx) =>
    planProjectCreate(tx, h.context, a, { product: slug, slug: 'app', displayName: 'App' }),
  )
  const environment = await run(h, a, (tx) =>
    planEnvironmentCreate(tx, h.context, a, productId, {
      slug: 'staging',
      displayName: 'Staging',
      tier: 'nonprod',
    }),
  )
  const cluster = await readyCluster(h, a, server)
  await submit(h, a, cluster, 'operator')
  await verifyCredentials(h)
  const database = await targetDatabase(server, 'signal')
  const databaseId = await registerDatabase(h, a, cluster, database)
  const registered = await run(h, a, async (tx) =>
    planTargetRegister(tx, h.context, a, {
      projectId: (await planContent(h, project.plan.planId))['projectId'] as never,
      environmentId: (await planContent(h, environment.plan.planId))['environmentId'] as never,
      databaseId: databaseId as never,
    }),
  )
  const found = await findTarget(
    h.worker,
    String((await planContent(h, registered.plan.planId))['targetId']),
  )
  if (found === undefined) throw new Error('target not registered')
  target = found
  await runAsSuperuser(server, 'postgres', [
    `CREATE ROLE ${role} LOGIN PASSWORD '${testRolePassword(role)}'`,
    `GRANT CONNECT ON DATABASE ${database} TO ${role}`,
  ])
}, 120_000)

afterAll(async () => {
  await h?.close()
})

/** Something the worker does later than it should: `reached` settles there, `go` lets it on. */
function hold() {
  let reach = () => {}
  let go = () => {}
  const reached = new Promise<void>((resolve) => {
    reach = resolve
  })
  const released = new Promise<void>((resolve) => {
    go = resolve
  })
  return {
    reached,
    go,
    here: async () => {
      reach()
      await released
    },
  }
}

interface Way {
  readonly store?: ControlStore
  readonly connector?: Connector
  readonly leaseMs?: number
}

function work(way: Way = {}) {
  const store = way.store ?? h.worker
  return processNextOperation(store, {
    workerId: newId('prc', Date.now()),
    kinds: new KindRegistry(
      connectionKinds({
        store,
        connector: way.connector ?? h.workerConnector,
        installationId: h.db.installationId,
        clock: systemClock,
      }),
    ),
    clock: systemClock,
    ...(way.leaseMs === undefined ? {} : { leaseMs: way.leaseMs, renewMs: way.leaseMs / 3 }),
  })
}

/** The worker's store, stopped right before the transaction `name`. */
function storeStoppedAt(name: string, here: () => Promise<void>): ControlStore {
  return {
    query: h.worker.query.bind(h.worker),
    transaction: async (label: string, ...rest: unknown[]) => {
      if (label === name) await here()
      return Reflect.apply(h.worker.transaction, h.worker, [label, ...rest])
    },
  } as unknown as ControlStore
}

/** The worker's connector whose operator session does `instead` of sending the signal. */
function atSignal(instead: () => Promise<never>): Connector {
  return {
    forTarget: async (...args: Parameters<Connector['forTarget']>) => {
      const opened = await h.workerConnector.forTarget(...args)
      if (args[1] !== 'operator') return opened
      const session = {
        facts: opened.session.facts,
        role: opened.session.role,
        close: () => opened.session.close(),
        query: (...query: Parameters<TargetSession['query']>) =>
          query[0].text.includes('pg_terminate_backend')
            ? instead()
            : opened.session.query(...query),
      } as unknown as TargetSession
      return { ...opened, session }
    },
  } as unknown as Connector
}

/** A session to end and the accepted operation that ends it. */
async function planned(name: string) {
  const client = await loginClient(server, role, testRolePassword(role), databaseName())
  client.on('error', () => undefined)
  const { rows } = await client.query(
    `SELECT pid, to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS bs
       FROM pg_stat_activity WHERE pid = pg_backend_pid()`,
  )
  const session = rows[0] as { pid: number; bs: string }
  const plan = await h.serve.transaction('test.signal.plan', (tx) =>
    planTerminate(tx, { policy, observation: serveDeps() }, a, target.targetId, {
      pid: session.pid,
      backendStart: session.bs,
      condition: 'any',
      reason: name,
    }),
  )
  const accepted = await h.serve.transaction('test.signal.apply', (tx) =>
    applyRegistryPlan(
      tx,
      {
        policy,
        kinds: new KindRegistry(connectionKinds({ ...serveDeps(), clock: systemClock })),
        systemActor: WORKER_ACTOR,
      },
      a,
      plan.planId,
    ),
  )
  if (accepted.status !== 'accepted') throw new Error(accepted.error.code)
  return {
    operationId: accepted.operation.operationId,
    binding: { pid: session.pid, backendStart: session.bs, condition: 'any' as const },
    alive: () =>
      withSuperuser(server, 'postgres', async (c) => {
        const r = await c.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [session.pid])
        return r.rows.length === 1
      }),
    end: () => client.end().catch(() => undefined),
  }
}

const serveDeps = () => ({
  store: h.serve,
  connector: h.serveConnector,
  installationId: h.db.installationId,
})

const databaseName = () => target.placement?.databaseName ?? ''

/** The lease runs out now, on the database clock (test setup; triggers off in this session only). */
async function runOut(operationId: string): Promise<void> {
  await h.db.asSuperuser(async (c) => {
    await c.query('SET session_replication_role = replica')
    await c.query(
      `UPDATE operations.operations SET lease_expires_at = clock_timestamp() - interval '1 second'
        WHERE operation_id = $1`,
      [operationId],
    )
    await c.query('SET session_replication_role = DEFAULT')
  })
}

describe('a termination and the lease of its worker', () => {
  it('ends no session once another worker recorded the operation as not applied', async () => {
    const s = await planned('taken over')
    const at = hold()
    const connector = {
      forTarget: async (...args: Parameters<Connector['forTarget']>) => {
        const opened = await h.workerConnector.forTarget(...args)
        if (args[1] === 'operator') await at.here()
        return opened
      },
    } as unknown as Connector
    const late = work({ connector })
    await Promise.race([at.reached, late])
    await runOut(s.operationId)
    await work()
    expect(await readOperation(h.worker, s.operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    at.go()
    expect(await late).toEqual({ status: 'lease_lost', operationId: s.operationId })
    expect(await s.alive()).toBe(true)
    await s.end()
  }, 60_000)

  it('is not sent with too little of the lease left', async () => {
    const s = await planned('short lease')
    await work({ leaseMs: 9000 })
    expect(await readOperation(h.worker, s.operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(await operationError(h, s.operationId)).toMatchObject({ code: 'CONTROL_PLANE_DEGRADED' })
    expect(await s.alive()).toBe(true)
    await s.end()
  }, 60_000)

  it('that may have been sent is unknown, not refused, while the session still lives', async () => {
    const s = await planned('answer lost')
    // The connection breaks at the signal: whether the target got it cannot be known.
    await work({ connector: atSignal(() => Promise.reject(new Error('connection lost'))) })
    expect(await s.alive()).toBe(true)
    expect(await readOperation(h.worker, s.operationId)).toMatchObject({
      state: 'needs_attention',
      applyOutcome: 'unknown',
    })
    await s.end()
  }, 60_000)

  it('is unknown for the next worker when the first was lost at the signal', async () => {
    const s = await planned('worker lost')
    const at = hold()
    const late = work({
      connector: atSignal(async () => {
        await at.here()
        throw new Error('connection lost')
      }),
    })
    await Promise.race([at.reached, late])
    await runOut(s.operationId)
    await work()
    const recorded = await readOperation(h.worker, s.operationId)
    expect(recorded).toMatchObject({ state: 'needs_attention', applyOutcome: 'unknown' })
    at.go()
    await late
    expect(await readOperation(h.worker, s.operationId)).toEqual(recorded)
    await s.end()
  }, 60_000)

  it('that the target sent is applied and verified by the next worker', async () => {
    const s = await planned('answer recorded')
    const store = storeStoppedAt('operations.driver.executed', () =>
      Promise.reject(new Error('worker lost')),
    )
    await work({ store }).catch(() => undefined)
    await runOut(s.operationId)
    await work()
    expect(await readOperation(h.worker, s.operationId)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    await s.end()
  }, 60_000)

  it('that reaches the target too late ends nothing and does not call the plan stale', async () => {
    const s = await planned('late')
    const at = hold()
    const late = work({ store: storeStoppedAt('observation.connections.lease', at.here) })
    await Promise.race([at.reached, late])
    await new Promise((resolve) => setTimeout(resolve, 5500))
    at.go()
    await late
    expect(await readOperation(h.worker, s.operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(await operationError(h, s.operationId)).toMatchObject({ code: 'TARGET_UNAVAILABLE' })
    expect(await s.alive()).toBe(true)

    const opened = await h.workerConnector.forTarget(target, 'operator', 'test/signal')
    try {
      const signal = async (withinMs: number) =>
        signalSession(
          opened.session,
          'connections.terminate',
          s.binding,
          await signalDeadline(opened.session, withinMs),
        )
      expect(await signal(0)).toBe('too_late')
      expect(await s.alive()).toBe(true)
      expect(await signal(5000)).toBe('signaled')
    } finally {
      await opened.session.close()
    }
    await expect.poll(s.alive).toBe(false)
    await s.end()
  }, 60_000)
})
