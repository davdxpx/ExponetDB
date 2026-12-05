import { verifyAuditChain } from '@exponetdb/audit'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, type OperationId, systemClock } from '@exponetdb/kernel'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  acceptPlan,
  KindRegistry,
  type OperationKind,
  processNextOperation,
  readOperation,
} from '../src/index.ts'
import { human, newPlan, serveActor, sleep, stores, syntheticKind, target } from './support.ts'

let db: MigratedTestDatabase
let as: ReturnType<typeof stores>

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_audit_last')
  as = stores(db)
})

afterAll(async () => {
  await db?.drop()
})

async function queue(kind: OperationKind, domains: readonly string[] = []): Promise<OperationId> {
  const plan = await newPlan(as('exdb_serve'), { kind: kind.kind, domains })
  const result = await as('exdb_serve').transaction('test.accept', (tx) =>
    acceptPlan(
      tx,
      { planId: plan.planId, actor: human },
      {
        kinds: new KindRegistry([kind]),
        clock: systemClock,
        systemActor: serveActor,
        recheckPolicy: async () => ({ status: 'proceed', requirements: [] }),
      },
    ),
  )
  if (result.status !== 'accepted') throw result.error
  return result.operation.operationId
}

/** The acceptance runs the binding check too: the failure is armed once the operation is queued. */
let armed = false
const whenArmed =
  <T>(fn: (signal?: AbortSignal) => Promise<T>) =>
  async (signal?: AbortSignal): Promise<T | []> =>
    armed ? fn(signal) : []

/**
 * STB-03, STB-04 (probes S3, S4): a recovery start appended the close of the operation it supersedes
 * to the audit chain first, so it held the installation-wide chain lock during its target read
 * (every audited write waited) and before it took its domain rows (a deadlock with an ordinary start
 * holding one of them). The close's audit now comes last.
 */
describe('audit last in the start (STB-03, STB-04)', () => {
  beforeEach(() => {
    armed = false
  })

  async function stuck(name: string, domain: string): Promise<OperationId> {
    const kind = syntheticKind(name, { verify: async () => 'error' })
    const id = await queue(kind, [domain])
    await processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([kind]),
      clock: systemClock,
    })
    expect((await readOperation(as('exdb_worker'), id))?.state).toBe('needs_attention')
    return id
  }

  it('S3: an unrelated audited write does not wait for a recovery whose binding check is slow', async () => {
    const d = `target:${target()}:schema`
    const parked = await stuck('synthetic.s3_stuck', d)
    const fix = syntheticKind('synthetic.s3_fix', {
      bindings: whenArmed(() => new Promise((resolve) => setTimeout(() => resolve([]), 2_000))),
    })
    const fixPlan = await newPlan(as('exdb_serve'), {
      kind: fix.kind,
      domains: [d],
      supersedes: [parked],
    })
    const accepted = await as('exdb_serve').transaction('test.accept', (tx) =>
      acceptPlan(
        tx,
        { planId: fixPlan.planId, actor: human },
        {
          kinds: new KindRegistry([fix]),
          clock: systemClock,
          systemActor: serveActor,
          recheckPolicy: async () => ({ status: 'proceed', requirements: [] }),
        },
      ),
    )
    expect(accepted.status).toBe('accepted')
    armed = true
    const recovery = processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([fix]),
      clock: systemClock,
    })
    await sleep(300)
    const started = performance.now()
    await newPlan(as('exdb_serve'), { kind: 'synthetic.s3_unrelated' })
    const waited = performance.now() - started
    expect(await recovery).toMatchObject({ status: 'done', operation: { state: 'succeeded' } })
    expect(waited).toBeLessThan(1_000)
    expect((await readOperation(as('exdb_worker'), parked))?.state).toBe('verification_failed')
  })

  it('S4: a recovery and an ordinary start that share a domain do not deadlock', async () => {
    const d = `target:${target()}:schema`
    const e = `target:${target()}:schema`
    const parked = await stuck('synthetic.s4_stuck', d)
    const q = syntheticKind('synthetic.s4_q', {
      bindings: whenArmed(() => new Promise((resolve) => setTimeout(() => resolve([]), 1_500))),
    })
    const qId = await queue(q, [e])
    const r = syntheticKind('synthetic.s4_r')
    const rPlan = await newPlan(as('exdb_serve'), {
      kind: r.kind,
      domains: [d, e],
      supersedes: [parked],
    })
    const accepted = await as('exdb_serve').transaction('test.accept', (tx) =>
      acceptPlan(
        tx,
        { planId: rPlan.planId, actor: human },
        {
          kinds: new KindRegistry([r]),
          clock: systemClock,
          systemActor: serveActor,
          recheckPolicy: async () => ({ status: 'proceed', requirements: [] }),
        },
      ),
    )
    if (accepted.status !== 'accepted') throw accepted.error
    armed = true
    const runQ = processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([q]),
      clock: systemClock,
    }).catch((error: unknown) => error)
    await sleep(300)
    const runR = processNextOperation(as('exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: new KindRegistry([r]),
      clock: systemClock,
    }).catch((error: unknown) => error)
    const [resultQ, resultR] = await Promise.all([runQ, runR])
    expect(resultQ).toMatchObject({
      status: 'done',
      operation: { operationId: qId, state: 'succeeded' },
    })
    // R waits for Q's domain: its savepoint took the close back, the parked operation keeps its lock.
    expect(resultR).toMatchObject({ status: 'waiting', blockingOperationId: qId })
    expect((await readOperation(as('exdb_worker'), parked))?.state).toBe('needs_attention')
  })

  it('leaves the audit chain intact', async () => {
    const verified = await verifyAuditChain(as('exdb_serve'))
    expect(verified.ok).toBe(true)
  })
})
