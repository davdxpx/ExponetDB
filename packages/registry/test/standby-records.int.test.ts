import type { Tx } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import { acquireLocks } from '@exponetdb/operations'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  beginStandby,
  bindStandbyCopyJob,
  getServer,
  openStandbyCopy,
  planClusterMemberAdd,
  planClusterMemberRemove,
  recordStandbyCopy,
  replicationDomain,
  type StandbyStep,
  standbyBuilt,
  standbyCopy,
  standbyGone,
  standbyKept,
  standbyMember,
  standbyStopped,
  takeEpoch,
} from '../src/index.ts'
import { actor, type Harness, harness, plan, targets } from './harness.ts'

/**
 * What the Control Store records before, while and after a standby is built
 * (ADR-0043 §7), and what it refuses whatever a process sends. The worker's own
 * role writes; nothing here touches a host.
 */
let h: Harness
let made = 0

beforeAll(async () => {
  h = await harness('exdb_it_standby')
}, 120_000)

afterAll(() => h?.close())

/** Rows past the guards: how a cluster, a server or a node comes to be is proven elsewhere. */
async function seed(sql: string, params: readonly unknown[]) {
  await h.db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query("SET LOCAL session_replication_role = 'replica'")
    await c.query(sql, [...params])
    await c.query('COMMIT')
  })
}

async function op(kind: string): Promise<string> {
  const id = newId('op', Date.now())
  await seed(
    `INSERT INTO operations.operations (operation_id, kind, kind_version, state, apply_outcome, verification_outcome,
                                        actor_kind, client_kind)
     VALUES ($1, $2, 1, 'queued', 'not_started', 'pending', 'system', 'system')`,
    [id, kind],
  )
  return id
}

async function server(clusters: readonly object[] = []) {
  const serverId = newId('srv', Date.now())
  const nodeId = newId('nod', Date.now())
  await seed(
    `INSERT INTO registry.servers (server_id, display_name, provider, state, created_at, created_by_operation_id)
     VALUES ($1, 'host', 'other', 'active', now(), $2)`,
    [serverId, await op('registry.test')],
  )
  const key = () => Buffer.from(newId('ent', Date.now()).slice(-26).padEnd(32, 'k'))
  await seed(
    `INSERT INTO nodes.nodes (node_id, server_id, token_id, state, tls_key, node_signing_key, node_encryption_key,
       bound_at, certificate, certificate_expires_at, host, agent_version, protocol_major, capabilities, clusters,
       in_flight, last_hello_at, last_heartbeat_at, enrolled_at, state_changed_at, trusted_job_keys)
     VALUES ($1, $2, $3, 'active', $4, $5, $6, now(), decode(repeat('ab', 100), 'hex'), now() + interval '30 days',
       '{}', '1.0.0', 1, '[]', $7::jsonb, '[]', now(), now(), now(), now(), '["k1"]')`,
    [nodeId, serverId, newId('ent', Date.now()), key(), key(), key(), JSON.stringify(clusters)],
  )
  return { serverId, nodeId }
}

interface World {
  readonly clusterId: string
  readonly identifier: string
  readonly primary: string
  readonly serverId: string
  readonly nodeId: string
}

/** A production cluster, and an empty server whose node reports nothing of it. */
async function world(mode = 'agent'): Promise<World> {
  const identifier = String(7_700_000_000_000_000_000n + BigInt(++made))
  const clusterId = newId('cls', Date.now())
  const primary = (await server()).serverId
  await seed(
    `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, system_identifier,
       server_version_num, ca_bundle, created_at, created_by_operation_id, confirmed_at, confirmed_by_operation_id,
       declared_tier, declared_tier_at, declared_tier_by_operation_id)
     VALUES ($1, $2, $3, 'main', 'active', $4, 170011, $5, now(), $6, now(), $6, 'prod', now(), $6)`,
    [clusterId, primary, mode, identifier, targets().caPem, await op('registry.test')],
  )
  return { clusterId, identifier, primary, ...(await server()) }
}

const write = <T>(fn: (tx: Tx) => Promise<T>) => h.worker.transaction('test.standby', fn)
/** The SQLSTATE and message of what the database refused. */
async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn()
  } catch (error) {
    const e = error as { sqlstate?: string; message: string; cause?: { message?: string } }
    return `${e.sqlstate} ${e.cause?.message ?? e.message}`
  }
  return 'accepted'
}

const step = async (w: World, verb: string): Promise<StandbyStep> => ({
  operationId: await op(`cluster.standby.${verb}`),
  clusterId: w.clusterId,
  serverId: w.serverId,
})
const member = (w: World) => standbyMember(h.serve, w.clusterId, w.serverId)
const begin = (s: StandbyStep, how: 'create' | 'rebuild') => write((tx) => beginStandby(tx, s, how))
const open = (w: World, s: StandbyStep, epoch: number, over: object = {}) =>
  write((tx) =>
    openStandbyCopy(tx, {
      runId: newId('run', Date.now()),
      clusterId: w.clusterId,
      epoch,
      nodeId: w.nodeId,
      operationId: s.operationId,
      ...over,
    }),
  )
const job = () => ({ jobId: newId('job', Date.now()), argsHash: `sha256:${'a'.repeat(64)}` })
const report = (runId: string, status: Parameters<typeof recordStandbyCopy>[2]) =>
  write((tx) => recordStandbyCopy(tx, runId, status))

/** Epoch, copy, place, follow: a standby from nothing. */
async function built(w: World, how: 'create' | 'rebuild' = 'create') {
  const s = await step(w, how)
  const epoch = await begin(s, how)
  const copy = await open(w, s, epoch)
  await write((tx) => bindStandbyCopyJob(tx, copy.runId, job()))
  expect(await report(copy.runId, { state: 'succeeded' })).toBe(true)
  await write((tx) => standbyBuilt(tx, s))
  return { s, epoch, copy }
}

describe('the epochs of a cluster', () => {
  it('only grow, one per operation, and each cluster counts for itself', async () => {
    const [w, other] = [await world(), await world()]
    const [first, second] = [await step(w, 'create'), await step(w, 'stop')]
    expect(await write((tx) => takeEpoch(tx, first))).toBe(1)
    expect(await write((tx) => takeEpoch(tx, second))).toBe(2)
    // Asked again, also with what a host said since: the number does not change.
    expect(await write((tx) => takeEpoch(tx, first, 40))).toBe(1)
    const elsewhere = await step(other, 'create')
    expect(await write((tx) => takeEpoch(tx, elsewhere))).toBe(1)
  })

  it('go on above what a host recorded, within a bound', async () => {
    const w = await world()
    const s = await step(w, 'rebuild')
    expect(await write((tx) => takeEpoch(tx, s, 17))).toBe(18)
    const far = await step(w, 'rebuild')
    expect(await refusal(() => write((tx) => takeEpoch(tx, far, 1_000_018)))).toMatch(
      /^EXG07 .*at most a million/,
    )
    expect(await write((tx) => takeEpoch(tx, far, 1_000_017))).toBe(1_000_018)
  })

  it('are different for operations that meet', async () => {
    const w = await world()
    const steps = await Promise.all([1, 2, 3, 4].map(() => step(w, 'rebuild')))
    const taken = await Promise.all(steps.map((s) => write((tx) => takeEpoch(tx, s))))
    expect([...taken].sort()).toEqual([1, 2, 3, 4])
  })

  it('are refused to another kind of operation, a lower number, an older snapshot and a cluster without an agent', async () => {
    const w = await world()
    const foreign = { ...(await step(w, 'create')), operationId: await op('registry.test') }
    expect(await refusal(() => write((tx) => takeEpoch(tx, foreign)))).toMatch(
      /^EXG07 .*an operation on a standby/,
    )
    await write(async (tx) => takeEpoch(tx, await step(w, 'create'), 4))
    const late = await step(w, 'stop')
    const insert = (tx: Tx, epoch: number) =>
      tx.query(
        'test.epoch',
        'INSERT INTO registry.cluster_epochs (cluster_id, epoch, operation_id) VALUES ($1, $2, $3)',
        [w.clusterId, epoch, late.operationId],
      )
    for (const epoch of [4, 5]) {
      expect(await refusal(() => write((tx) => insert(tx, epoch)))).toMatch(/^EXG07 .*follows/)
    }
    expect(
      await refusal(() =>
        h.worker.transaction('test.standby', (tx) => insert(tx, 6), {
          isolation: 'repeatable read',
        }),
      ),
    ).toMatch(/^EXG07 .*READ COMMITTED/)
    const external = await world('external')
    const there = await step(external, 'create')
    expect(await refusal(() => write((tx) => takeEpoch(tx, there)))).toMatch(
      /^EXG07 only an active cluster/,
    )
  })
})

describe('building a standby', () => {
  it('makes the server production before anything is copied, though its node reports nothing yet', async () => {
    const w = await world()
    expect((await getServer(h.serve, w.serverId))?.derivedTier).toBeNull()
    const s = await step(w, 'create')
    const epoch = await begin(s, 'create')
    expect(await member(w)).toEqual({
      serverId: w.serverId,
      addedByOperationId: s.operationId,
      state: 'building',
      epoch,
      stateOperationId: s.operationId,
    })
    expect(await standbyCopy(h.serve, s.operationId)).toBeUndefined()
    expect((await getServer(h.serve, w.serverId))?.derivedTier).toBe('prod')
    expect(await begin(s, 'create')).toBe(epoch)
  })

  it('goes from the copy to an active member, and every write can be repeated', async () => {
    const w = await world()
    const { s, epoch, copy } = await built(w)
    expect(await member(w)).toMatchObject({ state: 'active', epoch })
    await write((tx) => standbyBuilt(tx, s))
    expect(await open(w, s, epoch)).toEqual({
      ...copy,
      startJobId: expect.any(String),
      state: 'succeeded',
    })
    // A late answer about a finished copy changes nothing.
    expect(await report(copy.runId, { state: 'failed', errorCode: 'LATE' })).toBe(false)
    expect(await standbyCopy(h.serve, s.operationId)).toMatchObject({ state: 'succeeded' })
  })

  it('is not active without a copy of its own epoch that succeeded', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const epoch = await begin(s, 'create')
    const active = () => refusal(() => write((tx) => standbyBuilt(tx, s)))
    expect(await active()).toMatch(/no copy of this operation succeeded/)
    const copy = await open(w, s, epoch)
    expect(await active()).toMatch(/no copy of this operation succeeded/)
    await report(copy.runId, { state: 'failed', errorCode: 'STANDBY_SLOT_LOST' })
    expect(await active()).toMatch(/no copy of this operation succeeded/)
    const direct = () =>
      write((tx) =>
        tx.query(
          'test.state',
          `UPDATE registry.cluster_members SET state = 'active' WHERE cluster_id = $1 AND removed_at IS NULL`,
          [w.clusterId],
        ),
      )
    expect(await refusal(direct)).toMatch(/^EXG07 .*operation of that step/)
    // The copy of an earlier epoch does not count for a later one.
    const again = await world()
    await built(again)
    const next = await step(again, 'rebuild')
    await begin(next, 'rebuild')
    expect(await refusal(() => write((tx) => standbyBuilt(tx, next)))).toMatch(/no copy/)
  })

  it('refuses a server without a live node, the primary, and a second standby', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const on = (serverId: string) => refusal(() => begin({ ...s, serverId }, 'create'))
    expect(await on(w.primary)).toMatch(/^EXG07 .*its primary/)
    const bare = await server()
    await seed(`UPDATE nodes.nodes SET state = 'revoked' WHERE node_id = $1`, [bare.nodeId])
    expect(await on(bare.serverId)).toMatch(/^EXG07 .*a live node/)
    await begin(s, 'create')
    const second = { ...(await step(w, 'create')), serverId: (await server()).serverId }
    expect(await refusal(() => begin(second, 'create'))).toMatch(/^EXG07 .*one member for now/)
    const recorded = await server([{ localName: '17/c', systemIdentifier: w.identifier }])
    const a = actor()
    await expect(
      plan(h, (tx) =>
        planClusterMemberAdd(tx, h.context, a, w.clusterId, {
          serverId: recorded.serverId as never,
        }),
      ),
    ).rejects.toMatchObject({
      code: 'REGISTRY_CONFLICT',
      details: { reason: 'cluster_has_member' },
    })
  })
})

describe('the base copy', () => {
  it('is one per epoch, on the node of the member, for the operation that builds it', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const epoch = await begin(s, 'create')
    const stranger = await step(w, 'create')
    for (const over of [
      { nodeId: (await server()).nodeId },
      { epoch: epoch + 1 },
      { operationId: stranger.operationId },
    ]) {
      expect(await refusal(() => open(w, s, epoch, over)), JSON.stringify(over)).toMatch(/^EXG07 /)
    }
    const copy = await open(w, s, epoch)
    // Asked again with another run id, the first one stays.
    expect((await open(w, s, epoch)).runId).toBe(copy.runId)
    await report(copy.runId, { state: 'lost', errorCode: 'NODE_LOST' })
    expect((await open(w, s, epoch)).runId).toBe(copy.runId)
  })

  it('keeps its job, never goes back, and names why it failed', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const copy = await open(w, s, await begin(s, 'create'))
    expect(await refusal(() => report(copy.runId, { state: 'succeeded' }))).toMatch(/^23514 /)
    const start = job()
    await write((tx) => bindStandbyCopyJob(tx, copy.runId, start))
    await write((tx) => bindStandbyCopyJob(tx, copy.runId, start))
    expect(
      await refusal(() => write((tx) => bindStandbyCopyJob(tx, newId('run', Date.now()), start))),
    ).toMatch(/no such copy/)
    expect(await refusal(() => write((tx) => bindStandbyCopyJob(tx, copy.runId, job())))).toMatch(
      /^EXG07 .*job that started it/,
    )
    await report(copy.runId, { state: 'running', progress: { bytes: 1 } })
    await report(copy.runId, { state: 'unknown' })
    await report(copy.runId, { state: 'running' })
    for (const state of ['failed', 'canceled', 'lost'] as const) {
      expect(await refusal(() => report(copy.runId, { state }))).toMatch(/^23514 /)
    }
    await report(copy.runId, { state: 'failed', errorCode: 'STANDBY_SLOT_LOST' })
    const { rows } = await h.serve.query(
      'test.copy',
      `SELECT state, error_code, progress ->> 'bytes' AS bytes, finished_at IS NOT NULL AS over
         FROM registry.standby_copies WHERE run_id = $1`,
      [copy.runId],
    )
    expect(rows[0]?.text('error_code')).toBe('STANDBY_SLOT_LOST')
    expect(rows[0]?.text('bytes')).toBe('1')
    expect(rows[0]?.boolOrNull('over')).toBe(true)
  })

  it('leaves the backup run of its cluster its own place, and is never deleted', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const copy = await open(w, s, await begin(s, 'create'))
    const backup = await op('backup.run')
    await write((tx) =>
      tx.query(
        'test.backup_run',
        `INSERT INTO backups.runs (run_id, cluster_id, node_id, purpose, operation_id, state)
         VALUES ($1, $2, $3, 'discard', $4, 'starting')`,
        [newId('run', Date.now()), w.clusterId, w.nodeId, backup],
      ),
    )
    await h.db.asSuperuser(async (c) => {
      for (const sql of [
        `DELETE FROM registry.standby_copies WHERE run_id = '${copy.runId}'`,
        'TRUNCATE registry.standby_copies',
        `UPDATE registry.cluster_epochs SET epoch = epoch + 1 WHERE cluster_id = '${w.clusterId}'`,
        `DELETE FROM registry.cluster_epochs WHERE cluster_id = '${w.clusterId}'`,
        'TRUNCATE registry.cluster_epochs CASCADE',
      ]) {
        await expect(c.query(sql), sql).rejects.toThrow(/append-only|not allowed|never/i)
      }
    })
  })
})

describe('rebuilding, stopping and erasing', () => {
  it('rebuilds in a later epoch, also a standby that was stopped or whose creation failed', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const failed = await open(w, s, await begin(s, 'create'))
    await report(failed.runId, { state: 'failed', errorCode: 'STANDBY_SLOT_LOST' })
    const second = await built(w, 'rebuild')
    expect(second.epoch).toBe(2)
    // The operation of the earlier epoch has no say any more.
    expect(await refusal(() => write((tx) => standbyBuilt(tx, s)))).toMatch(/no copy/)
    const stop = await step(w, 'stop')
    await write((tx) => standbyStopped(tx, stop))
    expect((await built(w, 'rebuild')).epoch).toBe(4)
    expect(await member(w)).toMatchObject({ state: 'active', addedByOperationId: s.operationId })
  })

  it('keeps a stopped standby a production member until its data is erased', async () => {
    const w = await world()
    await built(w)
    const early = await step(w, 'erase')
    await write((tx) => takeEpoch(tx, early))
    expect(await refusal(() => write((tx) => standbyGone(tx, early)))).toMatch(
      /^EXG07 .*as a stopped standby/,
    )
    const stop = await step(w, 'stop')
    await write((tx) => standbyStopped(tx, stop))
    await write((tx) => standbyStopped(tx, stop))
    expect(await member(w)).toMatchObject({ state: 'stopped' })
    expect((await getServer(h.serve, w.serverId))?.derivedTier).toBe('prod')
    // An erasure from before the stop is of an earlier epoch; one without an epoch is none.
    expect(await refusal(() => write((tx) => standbyGone(tx, early)))).toMatch(/^EXG07 /)
    const erase = await step(w, 'erase')
    expect(await refusal(() => write((tx) => standbyGone(tx, erase)))).toMatch(/^EXG07 /)
    await write(async (tx) => {
      await takeEpoch(tx, erase)
      await standbyGone(tx, erase)
    })
    expect(await member(w)).toBeUndefined()
    expect((await getServer(h.serve, w.serverId))?.derivedTier).toBeNull()
    // Repeated after the server is a member again, it ends nothing.
    await built(w)
    await write((tx) => standbyGone(tx, erase))
    expect(await member(w)).toMatchObject({ state: 'active' })
  })

  it('does not end a membership by record while the standby has its slot, or change it beside an open copy', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const copy = await open(w, s, await begin(s, 'create'))
    const byRecord = async () => ({ ...s, operationId: await op('registry.cluster.member.remove') })
    for (const step of [s, await byRecord()]) {
      expect(await refusal(() => write((tx) => standbyGone(tx, step)))).toMatch(/copy .* is open/)
    }
    await report(copy.runId, { state: 'lost', errorCode: 'NODE_LOST' })
    const record = await byRecord()
    const ends = () => refusal(() => write((tx) => standbyGone(tx, record)))
    expect(await ends()).toMatch(/^EXG07 /)
    const stop = await step(w, 'stop')
    await write((tx) => standbyStopped(tx, stop))
    // An agent is there that can erase the data, so the record is not the way.
    expect(await ends()).toMatch(/^EXG07 /)
    const a = actor()
    const planned = () =>
      plan(h, (tx) => planClusterMemberRemove(tx, h.context, a, w.clusterId, w.serverId))
    await expect(planned()).rejects.toMatchObject({ details: { reason: 'member_has_standby' } })
    // The host is gone for good: a person ends the record.
    await seed(`UPDATE nodes.nodes SET state = 'decommissioned' WHERE node_id = $1`, [w.nodeId])
    expect((await planned()).kind).toBe('registry.cluster.member.remove')
    expect(await ends()).toBe('accepted')
    expect(await member(w)).toBeUndefined()
  })

  it('lets the creation that cleaned up take its membership back, and no other one', async () => {
    const w = await world()
    const s = await step(w, 'create')
    const epoch = await begin(s, 'create')
    const other = await step(w, 'create')
    expect(await refusal(() => write((tx) => standbyGone(tx, other)))).toMatch(/^EXG07 /)
    const copy = await open(w, s, epoch)
    await report(copy.runId, { state: 'canceled', errorCode: 'CANCELED' })
    await write((tx) => standbyGone(tx, s))
    expect(await member(w)).toBeUndefined()
    await built(w)
    const { s: done } = await built(w, 'rebuild')
    expect(await refusal(() => write((tx) => standbyGone(tx, done)))).toMatch(/^EXG07 /)
  })

  it('leaves a recorded standby alone: it is not stopped, but it can be rebuilt', async () => {
    const w = await world()
    await seed(
      `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
       VALUES ($1, $2, $3, now())`,
      [await op('registry.cluster.member.add'), w.clusterId, w.serverId],
    )
    expect(await member(w)).toMatchObject({ state: 'active', epoch: null, stateOperationId: null })
    const stop = await step(w, 'stop')
    expect(await refusal(() => write((tx) => standbyStopped(tx, stop)))).toMatch(/^EXG07 /)
    const a = actor()
    const byRecord = () =>
      plan(h, (tx) => planClusterMemberRemove(tx, h.context, a, w.clusterId, w.serverId))
    // A rebuild that failed: what is there is still the standby somebody else made.
    const failed = await step(w, 'rebuild')
    await begin(failed, 'rebuild')
    await expect(byRecord()).rejects.toMatchObject({ details: { reason: 'member_has_standby' } })
    await write((tx) => standbyKept(tx, failed, 'active'))
    expect((await byRecord()).kind).toBe('registry.cluster.member.remove')
    expect(await refusal(() => write((tx) => standbyStopped(tx, stop)))).toMatch(/^EXG07 /)
    await built(w, 'rebuild')
    await expect(byRecord()).rejects.toMatchObject({ details: { reason: 'member_has_standby' } })
    const record = { ...stop, operationId: await op('registry.cluster.member.remove') }
    expect(await refusal(() => write((tx) => standbyGone(tx, record)))).toMatch(/^EXG07 /)
  })
})

describe('what must not begin', () => {
  it('a step in an epoch that later ones left behind', async () => {
    const w = await world()
    const stalled = await step(w, 'create')
    await write((tx) => takeEpoch(tx, stalled))
    await built(w)
    for (const verb of ['stop', 'erase']) {
      const s = await step(w, verb)
      await write(async (tx) => {
        await takeEpoch(tx, s)
        await (verb === 'stop' ? standbyStopped(tx, s) : standbyGone(tx, s))
      })
    }
    expect(await refusal(() => begin(stalled, 'create'))).toMatch(/^EXG07 /)
    expect(await member(w)).toBeUndefined()
  })

  it('a rebuild without a live node, or beside another member', async () => {
    const w = await world()
    await built(w)
    const s = await step(w, 'rebuild')
    const other = await server()
    await seed(
      `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
       VALUES ($1, $2, $3, now())`,
      [await op('registry.cluster.member.add'), w.clusterId, other.serverId],
    )
    expect(await refusal(() => begin(s, 'rebuild'))).toMatch(/^EXG07 .*another one is there/)
    await seed(`UPDATE nodes.nodes SET state = 'revoked' WHERE node_id = $1`, [w.nodeId])
    expect(await refusal(() => begin(s, 'rebuild'))).toMatch(/^EXG07 .*a live node/)
    expect(await member(w)).toMatchObject({ state: 'active' })
  })
})

it('a rebuild that failed leaves the member what the host found in the place', async () => {
  const w = await world()
  const fail = async () => {
    const s = await step(w, 'rebuild')
    const copy = await open(w, s, await begin(s, 'rebuild'))
    await report(copy.runId, { state: 'failed', errorCode: 'STANDBY_SLOT_LOST' })
    return s
  }
  const kept = (s: StandbyStep, found: 'active' | 'stopped') =>
    write((tx) => standbyKept(tx, s, found))
  await built(w)
  const first = await fail()
  await kept(first, 'active')
  await kept(first, 'active')
  expect(await member(w)).toMatchObject({ state: 'active' })
  await kept(await fail(), 'stopped')
  expect(await member(w)).toMatchObject({ state: 'stopped' })
  // A rebuild that placed its copy and died before it said so: the next one asks the host.
  const died = await step(w, 'rebuild')
  const copy = await open(w, died, await begin(died, 'rebuild'))
  await write((tx) => bindStandbyCopyJob(tx, copy.runId, job()))
  await report(copy.runId, { state: 'succeeded' })
  const next = await fail()
  expect(await refusal(() => kept(died, 'active'))).toMatch(/^EXG07 /)
  await kept(next, 'active')
  expect(await member(w)).toMatchObject({ state: 'active' })
  // Where no copy ever succeeded there is nothing to find.
  const empty = await world()
  const s = await step(empty, 'create')
  await begin(s, 'create')
  expect(await refusal(() => kept(s, 'active'))).toMatch(/^EXG07 /)
})

it('a copy does not start in an epoch that a later one left behind', async () => {
  const w = await world()
  const s = await step(w, 'create')
  const epoch = await begin(s, 'create')
  const stop = await step(w, 'stop')
  await write((tx) => takeEpoch(tx, stop))
  expect(await refusal(() => open(w, s, epoch))).toMatch(/^EXG07 .*newest epoch/)
  await write((tx) => standbyStopped(tx, stop))
  expect(await member(w)).toMatchObject({ state: 'stopped' })
})

it('a member that changes waits for a copy that is being opened, and is then refused', async () => {
  const w = await world()
  const s = await step(w, 'create')
  const epoch = await begin(s, 'create')
  const stop = await step(w, 'stop')
  let stopped: Promise<string> | undefined
  await write(async (tx) => {
    await openStandbyCopy(tx, {
      runId: newId('run', Date.now()),
      clusterId: w.clusterId,
      epoch,
      nodeId: w.nodeId,
      operationId: s.operationId,
    })
    stopped = refusal(() => write((other) => standbyStopped(other, stop)))
    for (let i = 0; ; i++) {
      const { rows } = await h.serve.query(
        'test.waits',
        `SELECT 1 FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')
            AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`,
        [],
      )
      if (rows.length > 0) break
      if (i > 200) throw new Error('the change does not wait')
      await new Promise((r) => setTimeout(r, 25))
    }
  })
  expect(await stopped).toMatch(/^EXG07 .*is open/)
})

it('one operation at a time holds the replication domain of a cluster', async () => {
  const w = await world()
  const running = async () => {
    const id = await op('cluster.standby.create')
    await seed(`UPDATE operations.operations SET state = 'running' WHERE operation_id = $1`, [id])
    return id
  }
  const [first, second] = [await running(), await running()]
  const take = (id: string) => write((tx) => acquireLocks(tx, id, [replicationDomain(w.clusterId)]))
  expect(await take(first)).toMatchObject({ acquired: true })
  expect(await take(second)).toMatchObject({ acquired: false, blockingOperationId: first })
})
