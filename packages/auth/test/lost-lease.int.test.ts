import type { ControlStore } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import { KindRegistry, processNextOperation, readOperation } from '@exponetdb/operations'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { accessKinds, planRoleBindingCreate, type SessionContext } from '../src/index.ts'
import {
  type AccessHarness,
  accessHarness,
  apply,
  idn,
  invitePerson,
  signIn,
  work,
} from './support/access.ts'
import { type Enrolled, enrollFirstOwner, type Harness, harness } from './support/flows.ts'

/**
 * Two workers and one operation, against PostgreSQL 17. The first worker's renewals get no answer
 * (a connection that went silent), so its lease runs out while it still works and the second one
 * takes the operation over. Whatever the operation then says must be what is there: a role that is
 * given after the operation ended as not applied would be access nobody can see in its record.
 */
const LEASE = { leaseMs: 60_000, renewMs: 1000 }
/** Runs out by itself: the operation row cannot be changed while the first worker writes. */
const SHORT_LEASE = { leaseMs: 4000, renewMs: 1000 }
let h: Harness
let a: AccessHarness
let ownerSession: SessionContext
let person: Enrolled

beforeAll(async () => {
  h = await harness('exdb_it_auth_lost_lease')
  a = accessHarness(h)
  ownerSession = await signIn(h, await enrollFirstOwner(h))
  person = await invitePerson(h, ownerSession, 'dev@example.test')
})

afterAll(async () => {
  await h?.db.drop()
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

function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

/** The worker's store as the first worker has it: no renewal is ever answered. */
function silent(store: ControlStore, beforeWrite: () => Promise<void> = async () => {}) {
  return {
    query: (name: string, ...rest: [string, (readonly unknown[])?]) =>
      name === 'operations.lease.renew'
        ? new Promise<never>(() => undefined)
        : store.query(name as never, ...rest),
    transaction: async (name: string, ...rest: unknown[]) => {
      if (name === 'auth.kind.access.role_binding.create') await beforeWrite()
      return Reflect.apply(store.transaction, store, [name, ...rest])
    },
  } as unknown as ControlStore
}

async function accepted(roleId: 'viewer' | 'developer' | 'operator'): Promise<string> {
  const plan = await h.deps.store.transaction('test.plan', (tx) =>
    planRoleBindingCreate(tx, a.context, ownerSession, {
      identityId: idn(person.identityId),
      roleId,
      scope: { kind: 'global' },
    }),
  )
  const applied = await apply(h, a, ownerSession, plan)
  if (applied.status !== 'accepted') throw new Error(applied.error.code)
  return applied.operation.operationId
}

const first = (store: ControlStore, lease = LEASE) =>
  processNextOperation(store, {
    workerId: newId('prc', Date.now()),
    kinds: new KindRegistry(accessKinds(store, h.clock)),
    clock: h.clock,
    ...lease,
  })

async function given(operationId: string) {
  const { rows } = await a.worker.query(
    'test.binding',
    'SELECT 1 FROM auth.role_bindings WHERE created_by_operation_id = $1',
    [operationId],
  )
  const events = await h.db.asSuperuser((c) =>
    c.query(
      `SELECT 1 FROM audit.audit_events WHERE action = 'access.role_binding.create' AND operation_id = $1`,
      [operationId],
    ),
  )
  return { bindings: rows.length, events: events.rows.length }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('a worker that lost its lease', () => {
  it('gives no role once another worker recorded the operation as not applied', async () => {
    const reached = gate()
    const go = gate()
    const operationId = await accepted('viewer')
    const late = first(
      silent(a.worker, async () => {
        reached.open()
        await go.opened
      }),
    )
    await Promise.race([reached.opened, late])
    await runOut(operationId)
    expect(await work(h, a, operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    go.open()
    expect(await late).toEqual({ status: 'lease_lost', operationId })
    expect(await given(operationId)).toEqual({ bindings: 0, events: 0 })
  })

  it('that already writes is waited for: the operation ends as applied', async () => {
    const operationId = await accepted('developer')
    const locked = gate()
    const go = gate()
    const holder = h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SELECT 1 FROM auth.identities WHERE identity_id = $1 FOR UPDATE', [
        person.identityId,
      ])
      locked.open()
      await go.opened
      await c.query('COMMIT')
    })
    await locked.opened
    const late = first(silent(a.worker), SHORT_LEASE)
    await pause(SHORT_LEASE.leaseMs + 500)
    const successor = work(h, a, operationId)
    await pause(500)
    go.open()
    await holder
    expect(await late).toEqual({ status: 'lease_lost', operationId })
    await successor
    await work(h, a, operationId)
    expect(await readOperation(a.worker, operationId)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    expect(await given(operationId)).toEqual({ bindings: 1, events: 1 })
  })
})
