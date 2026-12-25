import type { ControlStore } from '@exponetdb/control-store'
import { newId, systemClock } from '@exponetdb/kernel'
import {
  KindRegistry,
  type PlanRecord,
  processNextOperation,
  readOperation,
} from '@exponetdb/operations'
import { serverFor, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  noBackupEngine,
  planEnvironmentCreate,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  type RegistryActor,
  registryKinds,
} from '../src/index.ts'
import {
  accept,
  actor,
  drive,
  type Harness,
  harness,
  plan,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  targetDatabase,
} from './harness.ts'

/**
 * A worker whose renewals get no answer (a connection that went silent) loses its lease while it
 * still works; a second worker takes the operation over and records what it finds. The first one
 * then commits neither to the registry nor to the target: the record of the operation stays true.
 */
const LEASE = { leaseMs: 60_000, renewMs: 1000 }
const slug = `lease${Date.now().toString(36)}`
let h: Harness
let a: RegistryActor

beforeAll(async () => {
  h = await harness('exdb_it_registry_lost_lease')
  a = actor()
})

afterAll(async () => {
  await h?.close()
})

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

/**
 * Runs the operation of `p` on a worker that stalls right before the Control Store call named
 * `at`, lets its lease run out, has a second worker finish the operation, then goes on.
 */
async function overtaken(p: PlanRecord, at: string) {
  const { operationId } = await accept(h, p, a)
  let reach = () => {}
  let go = () => {}
  const reached = new Promise<void>((resolve) => {
    reach = resolve
  })
  const released = new Promise<void>((resolve) => {
    go = resolve
  })
  const call =
    (method: 'query' | 'transaction') =>
    async (name: string, ...rest: unknown[]) => {
      if (name === 'operations.lease.renew') return new Promise<never>(() => undefined)
      if (name === at) {
        reach()
        await released
      }
      return Reflect.apply(h.worker[method], h.worker, [name, ...rest])
    }
  const store = {
    query: call('query'),
    transaction: call('transaction'),
  } as unknown as ControlStore
  const late = processNextOperation(store, {
    workerId: newId('prc', Date.now()),
    kinds: new KindRegistry(
      registryKinds({
        store,
        clock: systemClock,
        connector: h.workerConnector,
        installationId: h.db.installationId,
        controlStoreSystemIdentifier: async () => h.controlStoreSystemIdentifier,
        snapshots: h.snapshots,
        backupBindings: noBackupEngine,
      }),
    ),
    clock: systemClock,
    ...LEASE,
  })
  await Promise.race([reached, late])
  await runOut(operationId)
  await drive(h)
  const recorded = await readOperation(h.worker, operationId)
  go()
  expect(await late).toEqual({ status: 'lease_lost', operationId })
  expect(await readOperation(h.worker, operationId)).toEqual(recorded)
  return recorded
}

describe('a worker that lost its lease', () => {
  it('changes nothing in the registry afterwards', async () => {
    const p = await plan(h, (tx) =>
      planProductCreate(tx, h.context, a, { slug: `${slug}x`, displayName: 'Late' }),
    )
    expect(await overtaken(p, 'registry.kind.registry.product.create')).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    const { rows } = await h.worker.query(
      'test.product',
      'SELECT 1 FROM registry.products WHERE slug = $1',
      [`${slug}x`],
    )
    expect(rows).toEqual([])
  })

  it('writes no marker into the target afterwards', async () => {
    const pg17 = serverFor(17)
    const product = await run(h, a, (tx) =>
      planProductCreate(tx, h.context, a, { slug, displayName: 'Acme' }),
    )
    const productId = (await planContent(h, product.plan.planId))['productId'] as string
    const environment = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, productId, {
        slug: 'staging',
        displayName: 'Staging',
        tier: 'nonprod',
      }),
    )
    const project = await run(h, a, (tx) =>
      planProjectCreate(tx, h.context, a, {
        product: slug,
        slug: 'platform',
        displayName: 'Platform',
      }),
    )
    const cluster = await readyCluster(h, a, pg17)
    const name = await targetDatabase(pg17, 'lostlease')
    const databaseId = await registerDatabase(h, a, cluster, name)
    const environmentId = (await planContent(h, environment.plan.planId))['environmentId']
    const projectId = (await planContent(h, project.plan.planId))['projectId']
    const p = await plan(h, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: projectId as never,
        environmentId: environmentId as never,
        databaseId: databaseId as never,
      }),
    )
    // Asked on its own right before the marker is committed; every other question is in a transaction.
    expect(await overtaken(p, 'operations.lease.held')).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    const schema = await withSuperuser(pg17, name, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(schema.rows[0]?.present).toBe(false)
  })
})
