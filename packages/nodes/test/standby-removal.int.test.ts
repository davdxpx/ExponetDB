import type { ControlStore } from '@exponetdb/control-store'
import { type IdentityId, type JsonObject, newId } from '@exponetdb/kernel'
import {
  acceptPlan,
  KindRegistry,
  type PlanRecord,
  processNextOperation,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import { operationActor, type RegistryActor, standbyMember } from '@exponetdb/registry'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  argsHashOf,
  NodeError,
  planStandbyErase,
  planStandbyStop,
  type StandbyRemovalRequest,
  standbyRemovalKinds,
} from '../src/index.ts'
import { type Pair, type StandbyWorld, standbyWorld } from './standby-hosts.ts'

/**
 * Stopping and erasing a standby (ADR-0043 §7): the two plans, accepted and run by the engine,
 * against the records of a real Control Store and two simulated agents. The question of every
 * test is what is left when a step does not go as planned.
 */
let h: StandbyWorld
const clock = { nowMs: () => Date.now() }
const UPSTREAM = { host: 'db-primary.internal', port: 5432, certificateAuthorities: ['MIIBfake'] }
const actor: RegistryActor = {
  identityId: newId('idn', Date.now()) as IdentityId,
  label: 'human #1',
  reauthAt: new Date().toISOString(),
  client: 'web',
}

beforeAll(async () => {
  h = await standbyWorld('exdb_it_removal')
}, 120_000)

afterAll(() => h?.close())

/** The rule itself comes with the interface; here one is there and lets the plan pass. */
const RULE = {
  id: 'test.standby-removal',
  version: 1,
  description: 'test',
  appliesTo: ['cluster.standby.*'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate: () => ({ result: 'pass', message: 'test' }),
}
const context = (rules: readonly object[] = [RULE]) => ({
  policy: { registry: { rulesFor: () => rules } as never, codeVersion: '1.0.0+test', clock },
})

const request = (p: Pair): StandbyRemovalRequest => ({
  clusterId: p.clusterId,
  serverId: p.serverId,
  upstream: UPSTREAM,
})

/** What both agents say now, recorded as their last answers. */
async function observe(p: Pair) {
  const { cluster, hosts } = p
  const say = async (nodeId: string, capability: string, args: JsonObject, result: unknown) =>
    h.seed(
      `INSERT INTO nodes.observations (job_id, node_id, cluster_id, capability, args_hash, operation_id, result, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, clock_timestamp())`,
      [
        newId('job', Date.now()),
        nodeId,
        p.clusterId,
        capability,
        argsHashOf(args),
        await h.operation('node.inspect'),
        JSON.stringify(result),
      ],
    )
  await say(p.nodeId, 'standby.check@1', { cluster, upstream: UPSTREAM }, hosts.standby)
  await say(
    p.primaryNodeId,
    'standby.source.check@1',
    { cluster, standbyAddress: null },
    hosts.primary,
  )
  await say(
    p.primaryNodeId,
    'replication.inspect@1',
    { cluster },
    {
      slots: hosts.slots.map((name) => ({ name })),
      slotsTotal: hosts.slotsTotal ?? hosts.slots.length,
    },
  )
}

type Plan = typeof planStandbyStop
const make = async (p: Pair, plan: Plan, rules?: readonly object[]) => {
  await observe(p)
  return h.serve.transaction('test.plan', (tx) => plan(tx, context(rules), actor, request(p)))
}
const kindsOn = (store: ControlStore) =>
  new KindRegistry(
    standbyRemovalKinds({
      store,
      keyring: h.keyring,
      clock,
      installationId: h.db.installationId,
      pollMs: 20,
    }),
  )

async function accept(plan: PlanRecord): Promise<string> {
  const accepted = await h.serve.transaction('test.accept', (tx) =>
    acceptPlan(
      tx,
      { planId: plan.planId, actor: operationActor(actor) },
      {
        kinds: kindsOn(h.serve),
        clock,
        systemActor: WORKER_ACTOR,
        recheckPolicy: async () => ({ status: 'proceed', requirements: [] }),
      },
    ),
  )
  if (accepted.status !== 'accepted') throw accepted.error
  return accepted.operation.operationId
}

async function run(operationId: string, store = h.worker) {
  await processNextOperation(store, {
    workerId: newId('prc', Date.now()),
    kinds: kindsOn(store),
    clock,
  })
  const { rows } = await h.db.asSuperuser((c) =>
    c.query(
      `SELECT state, apply_outcome AS apply, verification_outcome AS verified
         FROM operations.operations WHERE operation_id = $1`,
      [operationId],
    ),
  )
  return rows[0] as { state: string; apply: string; verified: string }
}
const carry = async (p: Pair, plan: Plan) => run(await accept(await make(p, plan)))

const member = (p: Pair) => standbyMember(h.serve, p.clusterId, p.serverId)
const jobs = (p: Pair) => p.ran.map((r) => r.capability)
const PARTLY = { state: 'verification_failed', apply: 'partially_applied', verified: 'partial' }
const DONE = { state: 'succeeded', apply: 'applied', verified: 'passed' }
const refused = async (work: Promise<unknown>) => {
  try {
    await work
    return 'made'
  } catch (error) {
    if (!(error instanceof NodeError)) throw error
    const list = error.details?.['refusals'] as { code: string }[] | undefined
    return list?.map((r) => r.code) ?? error.details?.['reason'] ?? error.code
  }
}

describe('stopping a standby', () => {
  it('stops the server, then drops its slot and locks the role, and leaves the data and the membership', async () => {
    const p = await h.pair()
    const plan = await make(p, planStandbyStop)
    expect(plan.actionClass).toBe('high')
    expect(plan.body['analysis']).toMatchObject({
      slotsDropped: ['exponetdb_standby_1'],
      data: expect.stringContaining('stays'),
      wayBack: expect.stringContaining('only a rebuild'),
    })
    expect(await run(await accept(plan))).toEqual(DONE)
    expect(p.ran).toEqual([
      { capability: 'standby.stop@1', args: { cluster: p.cluster, epoch: 2 } },
      {
        capability: 'standby.source.close@1',
        args: { cluster: p.cluster, epoch: 2, slot: 'exponetdb_standby_1', lockRole: true },
      },
    ])
    expect(p.hosts).toMatchObject({
      standby: { place: 'standby', running: false },
      slots: ['somebody_else'],
      roleLocked: true,
    })
    expect(await member(p)).toMatchObject({ state: 'stopped', epoch: 2 })
    // Once is enough.
    expect(await refused(make(p, planStandbyStop))).toBe('standby_stopped')
  })

  it('ends an attempt that never became a standby, so that no late copy takes the place', async () => {
    const p = await h.pair({ attempt: true })
    p.hosts.slots = []
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    // No slot is left, and the role is locked all the same.
    expect(p.ran.at(-1)?.args).toMatchObject({ slot: 'exponetdb_standby_1', lockRole: true })
    expect(p.hosts.standby.epoch).toBe(2)
    expect(await member(p)).toMatchObject({ state: 'stopped' })
    // What the attempt left goes with the second plan.
    expect(await carry(p, planStandbyErase)).toEqual(DONE)
    expect(await member(p)).toBeUndefined()
  })

  it('keeps the slot while the server could not be stopped', async () => {
    const p = await h.pair()
    p.faults.set('standby.stop@1', 'failed')
    expect(await carry(p, planStandbyStop)).toMatchObject({ state: 'failed', apply: 'not_applied' })
    expect(jobs(p)).toEqual([])
    expect(await member(p)).toMatchObject({ state: 'active', epoch: 1 })
  })

  it('says that a part is missing when the slot stays, and a second plan finishes it', async () => {
    const p = await h.pair()
    p.faults.set('standby.source.close@1', 'failed')
    expect(await carry(p, planStandbyStop)).toEqual({
      state: 'verification_failed',
      apply: 'partially_applied',
      verified: 'partial',
    })
    expect(await member(p)).toMatchObject({ state: 'active' })
    expect(await refused(make(p, planStandbyErase))).toBe('standby_not_stopped')
    p.faults.clear()
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    expect(await member(p)).toMatchObject({ state: 'stopped', epoch: 3 })
  })

  it('goes on without the host of the standby once its node was given up, and says what nobody can prove', async () => {
    const p = await h.pair()
    await h.seed(
      `UPDATE nodes.nodes SET last_heartbeat_at = now() - interval '1 hour' WHERE node_id = $1`,
      [p.nodeId],
    )
    // It only does not answer: its server can still run.
    expect(await refused(make(p, planStandbyStop))).toBe('NODE_OFFLINE')
    await h.seed(`UPDATE nodes.nodes SET state = 'decommissioned' WHERE node_id = $1`, [p.nodeId])
    const plan = await make(p, planStandbyStop)
    expect(plan.body['analysis']).toMatchObject({
      serverStopped: expect.stringContaining('not proven'),
    })
    // Applied, but nobody saw the server down.
    expect(await run(await accept(plan))).toEqual({ ...PARTLY, apply: 'applied' })
    expect(jobs(p)).toEqual(['standby.source.close@1'])
    expect(await member(p)).toMatchObject({ state: 'stopped' })
    // Nobody is left who could erase: the person ends the membership by record.
    expect(await refused(make(p, planStandbyErase))).toBe('NODE_REVOKED')
  })
})

describe('a stop is not one', () => {
  it('while the role on the primary can still log in', async () => {
    const p = await h.pair()
    p.hosts.lockFails = true
    expect(await carry(p, planStandbyStop)).toEqual(PARTLY)
    expect(await member(p)).toMatchObject({ state: 'active' })
  })

  it.each([
    ['the server runs again', (p: Pair) => Object.assign(p.hosts.standby, { running: true })],
    ['a slot is back', (p: Pair) => p.hosts.slots.push('exponetdb_standby_1')],
  ])('verified when %s', async (_, back) => {
    const p = await h.pair()
    p.before = (asked) => {
      if (asked === 'standby.check@1' && jobs(p).includes('standby.source.close@1')) back(p)
    }
    expect(await carry(p, planStandbyStop)).toEqual({ ...PARTLY, apply: 'applied' })
  })

  it('when the host finds no data of a standby that was built there', async () => {
    const p = await h.pair()
    p.hosts.standby = { ...p.hosts.standby, place: 'empty', running: false }
    expect(await refused(make(p, planStandbyStop))).toEqual(['place_empty'])
  })

  it('goes on above the epochs the hosts know, but not above any number', async () => {
    const p = await h.pair()
    p.hosts.standby = { ...p.hosts.standby, epoch: 5 }
    p.hosts.primary = { ...p.hosts.primary, epoch: 7 }
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    expect(p.ran.map((r) => r.args['epoch'])).toEqual([8, 8])
    const far = await h.pair()
    far.hosts.standby = { ...far.hosts.standby, epoch: Number.MAX_SAFE_INTEGER }
    expect(await refused(make(far, planStandbyStop))).toEqual(['epoch_unexpected'])
  })
})

describe('erasing a standby', () => {
  const stopped = async () => {
    const p = await h.pair()
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    p.ran.length = 0
    return p
  }

  it('needs its own plan after the stop, deletes the data and ends the membership', async () => {
    const p = await h.pair()
    expect(await refused(make(p, planStandbyErase))).toBe('standby_not_stopped')
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    expect(jobs(p)).not.toContain('standby.erase@1')
    p.hosts.standby = { ...p.hosts.standby, replacedEpochs: [1] }
    const plan = await make(p, planStandbyErase)
    expect(plan.actionClass).toBe('critical')
    expect(plan.body['analysis']).toMatchObject({
      standby: { place: 'standby', replacedEpochs: [1] },
      wayBack: 'none',
      replacedDirectories: expect.stringContaining('never had'),
    })
    expect(await run(await accept(plan))).toEqual(DONE)
    expect(p.ran.at(-1)).toEqual({
      capability: 'standby.erase@1',
      args: { cluster: p.cluster, epoch: 3 },
    })
    expect(await member(p)).toBeUndefined()
    const audited = await h.db.asSuperuser((c) =>
      c.query(
        `SELECT action FROM audit.audit_events
          WHERE event::jsonb -> 'subject' ->> 'clusterId' = $1 AND action LIKE 'cluster.standby.%' ORDER BY seq`,
        [p.clusterId],
      ),
    )
    expect(audited.rows.map((r) => r.action)).toEqual([
      'cluster.standby.stop',
      'cluster.standby.erase',
    ])
  })

  type Over = (p: Pair) => void
  const standby =
    (over: Partial<Pair['hosts']['standby']>): Over =>
    (p) => {
      p.hosts.standby = { ...p.hosts.standby, ...over }
    }
  const primary =
    (over: Partial<Pair['hosts']['primary']>): Over =>
    (p) => {
      p.hosts.primary = { ...p.hosts.primary, ...over }
    }
  it('asks for a new answer of the primary instead of blaming it for an old one', async () => {
    const p = await stopped()
    const now = p.hosts.primary
    p.hosts.primary = { ...now, walLsn: '3/5D000000' }
    await observe(p)
    // Only the standby is asked again.
    await h.seed(
      `UPDATE nodes.observations SET observed_at = observed_at - interval '1 minute' WHERE node_id = $1`,
      [p.primaryNodeId],
    )
    const plan = h.serve.transaction('test.plan', (tx) =>
      planStandbyErase(tx, context(), actor, request(p)),
    )
    expect(await refused(plan)).toBe('NODE_OBSERVATION_STALE')
    p.hosts.primary = now
    expect(await carry(p, planStandbyErase)).toEqual(DONE)
  })

  /** Every way in which the server could hold the only copy of a row. */
  const COULD_BE_PRIMARY: readonly (readonly [string, Over])[] = [
    ['place_may_be_primary', standby({ place: 'may_be_primary' })],
    ['last_step_open', standby({ lastStep: 'promoted' })],
    ['last_step_open', standby({ lastStep: 'fenced' })],
    ['other_history', standby({ recordedTimeline: 4 })],
    // The primary was restored: the standby has what was written after that point.
    ['other_history', primary({ timeline: 5 })],
    ['other_history', standby({ data: { timeline: 2, walLsn: '3/0' } })],
    // Put back on the same timeline, from a snapshot of its machine.
    ['ahead_of_primary', primary({ walLsn: '3/5E000147' })],
    ['ahead_of_primary', primary({ walLsn: '2/FF000000' })],
    ['position_unknown', standby({ data: null })],
    ['position_unknown', primary({ walLsn: null })],
    // Another machine under the same server, or an earlier state of it.
    ['step_unknown_to_host', standby({ epoch: 1 })],
    ['step_unknown_to_host', standby({ epoch: null, lastStep: 'none' })],
    ['server_running', standby({ running: true })],
    ['epoch_unexpected', standby({ epoch: 9 })],
    ['epoch_unexpected', primary({ epoch: 9 })],
    ['not_primary', primary({ role: 'standby' })],
    ['promotion_unfinished', primary({ timelineSettled: false })],
    ['place_other_cluster', standby({ place: 'other_cluster' })],
    ['place_other_files', standby({ place: 'other_files' })],
  ]

  it('never touches a server that is or could be the primary: no plan, and no job when it became one since', async () => {
    const p = await stopped()
    const calm = { ...p.hosts }
    for (const [code, change] of COULD_BE_PRIMARY) {
      Object.assign(p.hosts, calm)
      const plan = await make(p, planStandbyErase)
      change(p)
      expect(await refused(make(p, planStandbyErase)), code).toEqual([code])
      // The plan from before: the worker asks both hosts again and does not trust it.
      expect(await run(await accept(plan)), code).toMatchObject({
        state: 'failed',
        apply: 'not_applied',
      })
    }
    Object.assign(p.hosts, calm)
    expect(jobs(p)).toEqual([])
    expect(await member(p)).toMatchObject({ state: 'stopped' })
  })

  it('refuses the primary itself and a server that became it, whatever the hosts say', async () => {
    const p = await stopped()
    const plan = await make(p, planStandbyErase)
    const swapped = { ...p, serverId: p.primaryServerId }
    expect(await refused(make(swapped, planStandbyErase))).toBe('member_is_primary')
    expect(await refused(make(swapped, planStandbyStop))).toBe('member_is_primary')
    // A switchover was recorded after the plan was made.
    await h.seed('UPDATE registry.clusters SET server_id = $2 WHERE cluster_id = $1', [
      p.clusterId,
      p.serverId,
    ])
    await expect(accept(plan)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    expect(jobs(p)).toEqual([])
  })

  it('does not trust the record of a host whose last copy may never have taken its place', async () => {
    const p = await stopped()
    // The primary was restored to timeline 5. A rebuild wrote that down on the host, and then failed
    // before it exchanged the directories: the only copy of some rows still lies there.
    p.hosts.primary = { ...p.hosts.primary, timeline: 5 }
    p.hosts.standby = { ...p.hosts.standby, epoch: 3, recordedTimeline: 5 }
    await h.place(p, 3, false)
    expect(await refused(make(p, planStandbyErase))).toEqual(['other_history', 'place_open'])
    // The next one took the place; what was there lies beside it, and the plan names it.
    await h.place(p, 4, true)
    expect(await refused(make(p, planStandbyErase))).toEqual([
      'other_history',
      'step_unknown_to_host',
    ])
    const data = { timeline: 5, walLsn: '3/5E000148' }
    p.hosts.standby = { ...p.hosts.standby, epoch: 4, replacedEpochs: [4], data }
    expect((await make(p, planStandbyErase)).body['analysis']).toMatchObject({
      standby: { replacedEpochs: [4] },
    })
  })

  it('nor after steps that a restored Control Store forgot, nor in a later membership', async () => {
    const forgot = await h.pair()
    forgot.hosts.standby = { ...forgot.hosts.standby, epoch: 3 }
    // The stop goes on in epoch 4: what ran in 2 and 3 is on no record.
    expect(await carry(forgot, planStandbyStop)).toEqual(DONE)
    expect(await refused(make(forgot, planStandbyErase))).toEqual(['place_open'])
    // Or a stop without the host took the forgotten number once more.
    const twice = await h.pair()
    await h.seed(`UPDATE nodes.nodes SET state = 'decommissioned' WHERE node_id = $1`, [
      twice.nodeId,
    ])
    await carry(twice, planStandbyStop)
    await h.seed(`UPDATE nodes.nodes SET state = 'active' WHERE node_id = $1`, [twice.nodeId])
    twice.hosts.standby = {
      ...twice.hosts.standby,
      running: false,
      epoch: 2,
      data: { timeline: 3, walLsn: '3/0' },
    }
    expect(await refused(make(twice, planStandbyErase))).toEqual(['place_open'])
    const p = await stopped()
    await h.place(p, 3, false)
    p.hosts.standby = { ...p.hosts.standby, epoch: 3 }
    await h.seed(
      'UPDATE registry.cluster_members SET added_at = clock_timestamp() WHERE cluster_id = $1',
      [p.clusterId],
    )
    expect(await refused(make(p, planStandbyErase))).toEqual(['place_open'])
  })

  it('nor when the stop wrote its own epoch over one that was given twice', async () => {
    const p = await h.pair()
    // The host took part in a step of epoch 2 that a restored Control Store forgot. Epoch 2 was
    // given again, to a rebuild that ended before it reached this host.
    p.hosts.standby = { ...p.hosts.standby, epoch: 2 }
    await h.takeEpoch(p, 2)
    // A first stop leaves the slot there, so a second one finds the epoch of the first.
    p.faults.set('standby.source.close@1', 'failed')
    expect(await carry(p, planStandbyStop)).toEqual(PARTLY)
    p.faults.clear()
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    expect(p.hosts.standby.epoch).toBe(4)
    expect(await refused(make(p, planStandbyErase))).toEqual(['place_open'])
    expect(jobs(p)).not.toContain('standby.erase@1')
    // A copy that provably took the place since ends the doubt.
    await h.place(p, 5, true)
    p.hosts.standby = { ...p.hosts.standby, epoch: 5 }
    expect(await carry(p, planStandbyErase)).toEqual(DONE)
  })

  it('nor when the data was not to be seen at that stop', async () => {
    const p = await h.pair({ attempt: true })
    const { data: _, ...seen } = p.hosts.standby
    p.hosts.standby = { ...p.hosts.standby, epoch: 2 }
    await h.takeEpoch(p, 2)
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    // The volume is back, with a standby on it that no record here knows.
    p.hosts.standby = {
      ...seen,
      epoch: 3,
      place: 'standby',
      data: { timeline: 3, walLsn: '3/0' },
    }
    expect(await refused(make(p, planStandbyErase))).toEqual(['place_open'])
  })

  it('needs no more of a host than the steps it took: a stop without it asks nothing of the next one', async () => {
    const p = await h.pair()
    await h.seed(`UPDATE nodes.nodes SET state = 'decommissioned' WHERE node_id = $1`, [p.nodeId])
    await carry(p, planStandbyStop)
    await h.seed(`UPDATE nodes.nodes SET state = 'active' WHERE node_id = $1`, [p.nodeId])
    // Its server goes down with it.
    const data = { timeline: 3, walLsn: '3/5E000000' }
    p.hosts.standby = { ...p.hosts.standby, running: false, data }
    expect(await carry(p, planStandbyErase)).toEqual(DONE)
    expect(await member(p)).toBeUndefined()
  })

  it('says that the node was given up, and gives a host one minute to take the job', async () => {
    const p = await stopped()
    const id = await accept(await make(p, planStandbyErase))
    p.before = async (asked) => {
      if (asked === 'standby.check@1') {
        await h.seed(`UPDATE nodes.nodes SET state = 'revoked' WHERE node_id = $1`, [
          p.primaryNodeId,
        ])
      }
    }
    expect(await run(id)).toMatchObject({ state: 'failed', apply: 'not_applied' })
    const { rows } = await h.db.asSuperuser((c) =>
      c.query(
        `SELECT DISTINCT detail ->> 'errorCode' AS code FROM operations.operation_events
          WHERE operation_id = $1 AND detail ->> 'errorCode' IS NOT NULL`,
        [id],
      ),
    )
    expect(rows[0]).toEqual({ code: 'NODE_REVOKED' })
    const q = await stopped()
    await carry(q, planStandbyErase)
    const window = await h.db.asSuperuser((c) =>
      c.query(
        `SELECT extract(epoch FROM expires_at - not_before)::int AS s FROM nodes.jobs
          WHERE node_id = $1 AND capability = 'standby.erase@1'`,
        [q.nodeId],
      ),
    )
    expect(window.rows).toEqual([{ s: 60 }])
  })

  it('does not end the membership on the word of the job alone', async () => {
    const p = await stopped()
    p.before = (asked) => {
      if (asked === 'standby.check@1' && jobs(p).includes('standby.erase@1')) {
        p.hosts.standby = { ...p.hosts.standby, replacedEpochs: [1] }
      }
    }
    expect(await carry(p, planStandbyErase)).toEqual(PARTLY)
    expect(await member(p)).toMatchObject({ state: 'stopped' })
  })

  it('refuses a plan whose records changed, and holds the replication of the cluster alone', async () => {
    const p = await stopped()
    const plan = await make(p, planStandbyErase)
    const kinds = standbyRemovalKinds({ store: h.worker } as never)
    for (const kind of kinds)
      expect(kind.exclusivity(plan)).toEqual([`cluster:${p.clusterId}:replication`])
    await h.seed(
      'UPDATE registry.cluster_members SET state_operation_id = $2 WHERE cluster_id = $1',
      [p.clusterId, await h.operation('cluster.standby.rebuild')],
    )
    await expect(accept(plan)).rejects.toMatchObject({ code: 'PLAN_STALE' })
  })

  it('does nothing when the records change while the hosts answer', async () => {
    const p = await stopped()
    const id = await accept(await make(p, planStandbyErase))
    p.before = async (asked) => {
      if (asked !== 'standby.source.check@1') return
      await h.seed(
        'UPDATE registry.cluster_members SET state_operation_id = $2 WHERE cluster_id = $1',
        [p.clusterId, await h.operation('cluster.standby.rebuild')],
      )
    }
    expect(await run(id)).toMatchObject({ state: 'failed', apply: 'not_applied' })
    expect(jobs(p)).toEqual([])
  })

  it('does nothing when neither server can be asked, or more lies there than the plan named', async () => {
    const p = await stopped()
    for (const silent of ['standby.check@1', 'standby.source.check@1']) {
      p.faults.set(silent, 'failed')
      expect(await carry(p, planStandbyErase), silent).toMatchObject({ apply: 'not_applied' })
      p.faults.clear()
    }
    const plan = await make(p, planStandbyErase)
    p.hosts.standby = { ...p.hosts.standby, replacedEpochs: [1] }
    expect(await run(await accept(plan))).toMatchObject({ apply: 'not_applied' })
    expect(jobs(p)).toEqual([])
  })

  it('keeps the membership while one directory is left, and a second plan ends it', async () => {
    const p = await stopped()
    p.hosts.standby = { ...p.hosts.standby, replacedEpochs: [1] }
    p.hosts.undeletable = 1
    expect(await carry(p, planStandbyErase)).toEqual({
      state: 'verification_failed',
      apply: 'partially_applied',
      verified: 'partial',
    })
    expect(await member(p)).toMatchObject({ state: 'stopped' })
    p.hosts.undeletable = 0
    expect(await carry(p, planStandbyErase)).toEqual(DONE)
    expect(await member(p)).toBeUndefined()
  })
})

describe('both', () => {
  /** A worker that dies right before it writes what the hosts did. */
  const dying = (name: string): ControlStore => {
    let seen = 0
    return new Proxy(h.worker, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (key !== 'transaction') return typeof value === 'function' ? value.bind(target) : value
        return (label: string, fn: never) => {
          // The first one takes the epoch.
          if (label === name && ++seen === 2) return Promise.reject(new Error('gone'))
          return target.transaction(label, fn)
        }
      },
    })
  }

  it('are finished from what the hosts show when the worker died before the record, without a second job', async () => {
    const p = await h.pair()
    for (const [plan, how] of [
      [planStandbyStop, 'stop'],
      [planStandbyErase, 'erase'],
    ] as const) {
      p.ran.length = 0
      const id = await accept(await make(p, plan))
      let now = await run(id, dying(`nodes.kind.standby_${how}`))
      for (let i = 0; i < 3 && now.state !== 'succeeded'; i++) now = await run(id)
      expect(now, how).toEqual(DONE)
      expect(jobs(p), how).toEqual(
        how === 'stop' ? ['standby.stop@1', 'standby.source.close@1'] : ['standby.erase@1'],
      )
    }
    expect(await member(p)).toBeUndefined()
  })

  it('are judged by the host alone when an agent only says that its step began and failed', async () => {
    /** The time a job can still change its host for has passed. */
    const later = () =>
      h.seed(`UPDATE nodes.jobs SET completed_at = completed_at - interval '1 hour'`, [])
    const p = await h.pair()
    const attempt = async (plan: Plan, capability: string, then: () => void) => {
      const id = await accept(await make(p, plan))
      p.faults.set(capability, 'began')
      p.before = (asked) => {
        if (asked === capability) then()
      }
      // The worker waits in the same turn until the job can no longer change the host.
      const waiting = setInterval(() => void later().catch(() => undefined), 200)
      let now = await run(id).finally(() => clearInterval(waiting))
      if (now.state === 'verifying') now = await run(id)
      p.faults.clear()
      p.before = () => undefined
      return now
    }
    // It still runs, so nothing changed; and its slot was not touched.
    expect(await attempt(planStandbyStop, 'standby.stop@1', () => undefined)).toMatchObject({
      state: 'failed',
      apply: 'not_applied',
    })
    // It is down, but its slot is still there: that is not a stopped standby.
    const down = () => {
      p.hosts.standby = { ...p.hosts.standby, running: false }
    }
    expect(await attempt(planStandbyStop, 'standby.stop@1', down)).toMatchObject({
      state: 'verification_failed',
      apply: 'partially_applied',
    })
    expect(p.hosts.slots).toContain('exponetdb_standby_1')
    expect(await carry(p, planStandbyStop)).toEqual(DONE)
    // An erasure that left the data ends no membership; one that removed it does.
    expect(await attempt(planStandbyErase, 'standby.erase@1', () => undefined)).toMatchObject({
      state: 'verification_failed',
      apply: 'partially_applied',
    })
    expect(await member(p)).toMatchObject({ state: 'stopped' })
    const gone = () => {
      p.hosts.standby = { ...p.hosts.standby, place: 'empty' }
    }
    expect(await attempt(planStandbyErase, 'standby.erase@1', gone)).toEqual(DONE)
    expect(await member(p)).toBeUndefined()
  })

  it('are refused while the agents cannot do it, as none can yet, and without a policy rule', async () => {
    const today = await h.pair({ agents: 'none can' })
    expect(await refused(make(today, planStandbyStop))).toBe('capability_unsupported')
    const p = await h.pair()
    expect(await refused(make(p, planStandbyStop, []))).toBe('INTERNAL')
  })

  it('leave a standby alone that somebody else made, and one that is being copied', async () => {
    const p = await h.pair()
    await h.seed(
      `UPDATE registry.standby_copies SET state = 'unknown', finished_at = NULL WHERE cluster_id = $1`,
      [p.clusterId],
    )
    expect(await refused(make(p, planStandbyStop))).toBe('standby_copy_open')
    await h.seed('DELETE FROM registry.standby_copies WHERE cluster_id = $1', [p.clusterId])
    expect(await refused(make(p, planStandbyStop))).toBe('standby_not_built_here')
  })

  it('refuse when the primary does not name all its slots, or a host was asked too long ago', async () => {
    const p = await h.pair()
    p.hosts.slotsTotal = 65
    expect(await refused(make(p, planStandbyStop))).toEqual(['slots_not_listed'])
    const silent = await h.pair()
    expect(
      await refused(
        h.serve.transaction('test.plan', (tx) =>
          planStandbyStop(tx, context(), actor, request(silent)),
        ),
      ),
    ).toBe('NODE_OBSERVATION_STALE')
  })
})
