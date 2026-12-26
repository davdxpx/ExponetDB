import { newId, systemClock } from '@exponetdb/kernel'
import { KindRegistry, processNextOperation } from '@exponetdb/operations'
import { sql, type TargetSession } from '@exponetdb/postgres'
import type { Connector } from '@exponetdb/registry'
import { serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { migrationKinds } from '../src/index.ts'
import { migrationWorld, type Target, type World } from './world.ts'

/**
 * A worker that gives up its lease while it still checks a healthy target closes the session of
 * the check. That says nothing about the target: the start is tried again, nothing has run yet.
 */
let w: World
let staging: Target

beforeAll(async () => {
  w = await migrationWorld('exdb_it_start_lease', serverFor(17))
  staging = await w.registerTarget('staging', 'nonprod')
}, 120_000)

afterAll(async () => {
  await w?.close()
})

/** An object with some of its methods replaced. */
const having = <T extends object>(real: T, methods: Record<string, unknown>): T =>
  new Proxy(real, {
    get(_, prop) {
      if (typeof prop === 'string' && prop in methods) return methods[prop]
      const value = Reflect.get(real, prop, real)
      return typeof value === 'function' ? value.bind(real) : value
    },
  })

it('a check cut off with the lease is started again and does not blame the target', async () => {
  const plan = await w.plan(staging, {
    bundles: [w.bundle({ up: 'CREATE TABLE public.start_lease (id int);\n' })],
  })
  const { operationId } = await w.accept(plan)
  let reads = 0
  // The target answers, only slowly: the read outlasts what the worker believes of its lease.
  const slow = having(w.h.workerConnector, {
    forTarget: async (...args: Parameters<Connector['forTarget']>) => {
      const opened = await w.h.workerConnector.forTarget(...args)
      const readOnly: TargetSession['readOnly'] = (fn, options) =>
        opened.session.readOnly(async (tx) => {
          reads += 1
          await tx.query(sql`SELECT pg_catalog.pg_sleep(20)::text`)
          return fn(tx)
        }, options)
      return { ...opened, session: having(opened.session, { readOnly }) }
    },
  })
  // No renewal is answered; every other statement is.
  const store = having(w.h.worker, {
    query: (...args: Parameters<World['h']['worker']['query']>) =>
      args[0] === 'operations.lease.renew'
        ? new Promise<never>(() => undefined)
        : w.h.worker.query(...args),
  })
  const work = (connector: Connector, options: { leaseMs?: number; renewMs?: number } = {}) =>
    processNextOperation(options.leaseMs === undefined ? w.h.worker : store, {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry(
        migrationKinds({
          store: w.h.worker,
          keyring: w.h.keyring,
          clock: systemClock,
          connector,
          installationId: w.h.db.installationId,
          engineVersion: '0.1.0+test',
        }),
      ),
      clock: systemClock,
      startRetryMs: 50,
      ...options,
    })
  expect(await work(slow, { leaseMs: 6000, renewMs: 3000 })).toMatchObject({
    status: 'start_failed',
    code: 'operation_lease_lost',
    ended: false,
  })
  expect(reads).toBe(1)
  expect(await w.operation(operationId)).toMatchObject({
    state: 'queued',
    applyOutcome: 'not_started',
    leaseOwner: null,
  })
  await new Promise((resolve) => setTimeout(resolve, 200))
  await work(w.h.workerConnector)
  expect(await w.operation(operationId)).toMatchObject({
    state: 'succeeded',
    applyOutcome: 'applied',
  })
}, 60_000)
