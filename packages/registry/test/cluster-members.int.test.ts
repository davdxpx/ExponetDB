import { newId } from '@exponetdb/kernel'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ClusterMemberAddKind,
  clusterReplication,
  clusterRetirement,
  getServer,
  listClusterMembers,
  noBackupEngine,
  planClusterMemberAdd,
  planClusterMemberRemove,
  planServerCreate,
  planServerRetire,
  type RegistryActor,
  registryChains,
  serverRetirement,
} from '../src/index.ts'
import {
  accept,
  actor,
  drive,
  type Harness,
  harness,
  operationError,
  plan,
  planContent,
  run,
  targets,
} from './harness.ts'

/**
 * The members of a cluster (ADR-0043 §1, registry.md §4.6): planned, applied
 * and read. What the database refuses whatever a process sends is proven in
 * the Control Store's own suite (`cluster-members.int.test.ts`).
 */
let h: Harness
let a: RegistryActor
let made = 0

beforeAll(async () => {
  h = await harness('exdb_it_members')
  a = actor()
}, 120_000)

afterAll(() => h?.close())

/** Rows past the guards: how a cluster or a node comes to be is proven elsewhere. */
async function seed(sql: string, params: readonly unknown[]) {
  await h.db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query("SET LOCAL session_replication_role = 'replica'")
    await c.query(sql, [...params])
    await c.query('COMMIT')
  })
}

async function newServer(name: string): Promise<string> {
  const r = await run(h, a, (tx) =>
    planServerCreate(tx, h.context, a, { displayName: name, provider: 'other' }),
  )
  return String((await planContent(h, r.plan.planId))['serverId'])
}

async function node(serverId: string, identifiers: readonly string[]): Promise<string> {
  const id = newId('nod', Date.now())
  const key = (salt: string) => Buffer.from(`${salt}${id}`.slice(-32).padEnd(32, '0'))
  await seed(
    `INSERT INTO nodes.nodes (node_id, server_id, token_id, state, tls_key, node_signing_key, node_encryption_key,
       bound_at, certificate, certificate_expires_at, host, agent_version, protocol_major, capabilities, clusters,
       in_flight, last_hello_at, last_heartbeat_at, enrolled_at, state_changed_at, trusted_job_keys)
     VALUES ($1, $2, $3, 'active', $4, $5, $6, now(), decode(repeat('ab', 100), 'hex'), now() + interval '30 days',
       '{}', '1.0.0', 1, '[]', $7::jsonb, '[]', now(), now(), now(), now(), '["k1"]')`,
    [
      id,
      serverId,
      newId('ent', Date.now()),
      Buffer.from(newId('ent', Date.now()).slice(-26).padEnd(32, 't')),
      Buffer.from(newId('ent', Date.now()).slice(-26).padEnd(32, 's')),
      key(''),
      JSON.stringify(
        identifiers.map((systemIdentifier, i) => ({ localName: `17/c${i}`, systemIdentifier })),
      ),
    ],
  )
  return id
}

interface Pair {
  readonly clusterId: string
  readonly primary: string
  readonly standby: string
  readonly standbyNode: string
  readonly identifier: string
}

/** An agent-managed cluster on one server, and a second server whose node reports a copy of it. */
async function pair(
  declared: 'prod' | 'nonprod' | null = 'nonprod',
  mode = 'agent',
): Promise<Pair> {
  const identifier = String(7_600_000_000_000_000_000n + BigInt(++made))
  const [primary, standby] = [await newServer('primary'), await newServer('standby')]
  const clusterId = newId('cls', Date.now())
  await seed(
    `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, system_identifier,
       server_version_num, ca_bundle, created_at, created_by_operation_id, confirmed_at, confirmed_by_operation_id,
       declared_tier, declared_tier_at, declared_tier_by_operation_id)
     SELECT $1, $2, $3, 'main', 'active', $4, 170011, $5, now(), o.id, now(), o.id, $6::text,
            CASE WHEN $6 IS NOT NULL THEN now() END, CASE WHEN $6 IS NOT NULL THEN o.id END
       FROM (SELECT created_by_operation_id AS id FROM registry.servers WHERE server_id = $2) o`,
    [clusterId, primary, mode, identifier, targets().caPem, declared],
  )
  return { clusterId, primary, standby, standbyNode: await node(standby, [identifier]), identifier }
}

/** An answer of a node to `replication.inspect@1`: asked and arrived so many minutes ago. */
async function observed(
  p: Pair,
  nodeId: string,
  result: object,
  askedMinutes = 0,
  arrivedMinutes = askedMinutes,
) {
  const operationId = newId('op', Date.now())
  await seed(
    `INSERT INTO operations.operations (operation_id, kind, kind_version, state, apply_outcome, verification_outcome,
                                        actor_kind, client_kind, created_at)
     VALUES ($1, 'node.inspect', 1, 'queued', 'not_started', 'pending', 'system', 'system',
             clock_timestamp() - make_interval(mins => $2))`,
    [operationId, askedMinutes],
  )
  await seed(
    `INSERT INTO nodes.observations (job_id, node_id, cluster_id, capability, args_hash, operation_id, result, observed_at)
     VALUES ($1, $2, $3, 'replication.inspect@1', 'sha256:' || repeat('0', 64), $4, $5::jsonb,
             clock_timestamp() - make_interval(mins => $6))`,
    [
      newId('job', Date.now()),
      nodeId,
      p.clusterId,
      operationId,
      JSON.stringify(result),
      arrivedMinutes,
    ],
  )
}

const add = (p: Pick<Pair, 'clusterId'>, serverId: string) =>
  plan(h, (tx) =>
    planClusterMemberAdd(tx, h.context, a, p.clusterId, { serverId: serverId as never }),
  )
const remove = (p: Pair) =>
  plan(h, (tx) => planClusterMemberRemove(tx, h.context, a, p.clusterId, p.standby))
const conflictOf = (reason: string) => ({ code: 'REGISTRY_CONFLICT', details: { reason } })
const members = (p: Pair) => listClusterMembers(h.serve, p.clusterId)
const tierOf = async (serverId: string) => {
  const shown = (await getServer(h.serve, serverId))?.derivedTier ?? null
  // What is shown is what is allowed.
  expect((await registryChains(h.serve).server(serverId))?.tier ?? null).toBe(shown)
  return shown
}

async function joined(p: Pair) {
  const r = await run(h, a, () => add(p, p.standby))
  expect(r.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
  return r
}

describe('registry.cluster.member.add', () => {
  it('records the server, raises its tier with it, and says that nobody asked the node yet', async () => {
    const p = await pair()
    expect(await tierOf(p.standby)).toBeNull()
    const r = await joined(p)
    expect(r.plan).toMatchObject({ decision: 'allow', actionClass: 'high' })
    expect(await members(p)).toEqual([
      {
        clusterId: p.clusterId,
        serverId: p.standby,
        serverName: 'standby',
        addedAt: expect.any(String),
        addedByOperationId: r.operation.operationId,
        nodeId: p.standbyNode,
        replication: 'not_checked',
        checkedAt: null,
      },
    ])
    // Declared nonprod without a target: nothing derives a tier, and a nonprod grant is not enough by itself.
    expect(await tierOf(p.standby)).toBeNull()
    await seed(`UPDATE registry.clusters SET declared_tier = 'prod' WHERE cluster_id = $1`, [
      p.clusterId,
    ])
    expect(await tierOf(p.standby)).toBe('prod')
    const audit = await h.worker.query(
      'test.members.audit',
      `SELECT (event::jsonb)->'changes' AS changes FROM audit.audit_events
        WHERE operation_id = $1 AND action = 'registry.cluster.member.add'`,
      [r.operation.operationId],
    )
    expect(audit.rows.map((row) => row.json('changes'))).toEqual([
      {
        clusterId: p.clusterId,
        serverId: p.standby,
        nodeId: p.standbyNode,
        localName: '17/c0',
        member: 'added',
      },
    ])
    // Applying the plan again is the same operation, and a re-run writes nothing twice.
    expect((await accept(h, r.plan, a)).operationId).toBe(r.operation.operationId)
    const kind = h.kinds.get('registry.cluster.member.add') as ClusterMemberAddKind
    expect(kind).toBeInstanceOf(ClusterMemberAddKind)
    expect(
      await kind.execute({ operationId: r.operation.operationId, plan: r.plan } as never),
    ).toBe('applied')
    expect(await members(p)).toHaveLength(1)
  })

  it.each([['prod' as const], [null]])(
    'needs a person while the cluster is production or nobody gave it a tier (%s)',
    async (declared) => {
      const p = await pair(declared)
      const planned = await add(p, p.standby)
      expect(planned.decision).toBe('require')
    },
  )

  it('says when the backup policy runs the restore drills of the cluster on that server', async () => {
    const p = await pair()
    const stops = async () => (await add(p, p.standby)).body['analysis']
    expect(await stops()).toMatchObject({ restoreDrillsRefused: false })
    await seed(
      `INSERT INTO backups.policies (policy_id, cluster_id, revision, state, body, operation_id)
       SELECT $3, cluster_id, 1, 'active', jsonb_build_object('drillNodeId', $2::text), created_by_operation_id
         FROM registry.clusters WHERE cluster_id = $1`,
      [p.clusterId, p.standbyNode, newId('bpl', Date.now())],
    )
    expect(await stops()).toMatchObject({ restoreDrillsRefused: true })
  })

  it('refuses the primary, a member, and what is not an active cluster of the node agent', async () => {
    const p = await pair()
    await expect(add(p, p.primary)).rejects.toMatchObject(conflictOf('member_is_primary'))
    await expect(add(p, newId('srv', Date.now()))).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(add({ clusterId: newId('cls', Date.now()) }, p.standby)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await joined(p)
    await expect(add(p, p.standby)).rejects.toMatchObject(conflictOf('member_exists'))
    const external = await pair('nonprod', 'external')
    await expect(add(external, external.standby)).rejects.toMatchObject(
      conflictOf('cluster_not_agent_managed'),
    )
  })

  it('refuses a server whose live node does not report the cluster exactly once', async () => {
    const p = await pair()
    const without = await newServer('without a node')
    await expect(add(p, without)).rejects.toMatchObject(conflictOf('cluster_unmapped'))
    const twice = await newServer('two copies')
    await node(twice, [p.identifier, p.identifier])
    await expect(add(p, twice)).rejects.toMatchObject(conflictOf('cluster_ambiguous'))
    await seed(
      `UPDATE nodes.nodes SET last_heartbeat_at = now() - interval '10 minutes' WHERE node_id = $1`,
      [p.standbyNode],
    )
    await expect(add(p, p.standby)).rejects.toMatchObject(conflictOf('node_not_served'))
  })

  it.each([
    [
      'the tier of the cluster',
      `UPDATE registry.clusters SET declared_tier = 'prod' WHERE cluster_id = $1`,
      (p: Pair) => p.clusterId,
    ],
    [
      'what the node reports',
      `UPDATE nodes.nodes SET clusters = '[]' WHERE node_id = $1`,
      (p: Pair) => p.standbyNode,
    ],
    [
      'the server',
      `UPDATE registry.servers SET state = 'retired', retired_at = now(),
              retired_by_operation_id = created_by_operation_id WHERE server_id = $1`,
      (p: Pair) => p.standby,
    ],
  ])(
    'is stale when %s changed since the plan, before and after it was accepted',
    async (_what, sql, of) => {
      const early = await pair()
      const planned = await add(early, early.standby)
      await seed(sql, [of(early)])
      await expect(accept(h, planned, a)).rejects.toMatchObject({ code: 'PLAN_STALE' })
      const late = await pair()
      const accepted = await accept(h, await add(late, late.standby), a)
      await seed(sql, [of(late)])
      await drive(h)
      expect(await operationError(h, accepted.operationId)).toMatchObject({ code: 'PLAN_STALE' })
      expect(await members(late)).toEqual([])
    },
  )
})

it.each(['prod', 'nonprod', null] as const)(
  'the plan announces the tier the server then has (cluster declared %s)',
  async (declared) => {
    const p = await pair(declared)
    const planned = await add(p, p.standby)
    const said = (planned.body['analysis'] as { serverTier: { after: string | null } }).serverTier
    await seed(
      `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
       SELECT created_by_operation_id, $1, server_id, now() FROM registry.servers WHERE server_id = $2`,
      [p.clusterId, p.standby],
    )
    expect(said.after).toBe(await tierOf(p.standby))
  },
)

describe('what the node of a member said', () => {
  const said = (p: Pair, result: object, agoMinutes = 0) =>
    observed(p, p.standbyNode, result, agoMinutes)
  const state = async (p: Pair) => (await members(p))[0]?.replication

  it('is shown with its time; before the server became a member it does not count', async () => {
    const p = await pair()
    await joined(p)
    const streaming = { role: 'standby', standby: { receiver: { status: 'streaming' } } }
    await said(p, streaming, 5)
    expect(await state(p)).toBe('not_checked')
    await said(p, streaming)
    expect((await members(p))[0]).toMatchObject({
      replication: 'streaming',
      checkedAt: expect.any(String),
    })
    for (const other of [
      { role: 'standby', standby: { receiver: null } },
      { role: 'standby', standby: { receiver: { status: 'waiting' } } },
      { role: 'primary', standby: null },
    ]) {
      await said(p, other)
      expect(await state(p), JSON.stringify(other)).toBe('not_streaming')
    }
  })
})

describe('the servers of a cluster side by side', () => {
  const answer = (role: string, over: object = {}, receiver: string | null = null) => ({
    role,
    timeline: 3,
    positionLsn: '0/5000000',
    followers: [],
    slots: [],
    slotsTotal: 0,
    settings: {
      maxConnections: 100,
      maxWorkerProcesses: 8,
      maxWalSenders: 10,
      maxPreparedTransactions: 0,
      maxLocksPerTransaction: 64,
    },
    standby:
      role === 'primary'
        ? null
        : { receiver: receiver === null ? null : { status: receiver }, lagBytes: null, ...over },
  })
  const say = observed
  const states = async (p: Pair) =>
    (await clusterReplication(h.serve, p.clusterId)).map((s) => [s.serverId, s.heldAs, s.state])

  it('puts the primary first, says what each node said last, and keeps an unknown lag unknown', async () => {
    const p = await pair()
    const primaryNode = await node(p.primary, [p.identifier])
    expect(await states(p)).toEqual([[p.primary, 'primary', 'not_checked']])
    // An answer from before the server was a member says nothing about the member.
    await say(p, p.standbyNode, answer('standby', {}, 'streaming'), 5)
    await joined(p)
    expect(await states(p)).toEqual([
      [p.primary, 'primary', 'not_checked'],
      [p.standby, 'member', 'not_checked'],
    ])
    expect((await getServer(h.serve, p.standby))?.memberOf).toEqual([p.clusterId])
    expect((await getServer(h.serve, p.primary))?.memberOf).toEqual([])
    await say(p, primaryNode, answer('primary'))
    await say(p, p.standbyNode, answer('standby', { lagMilliseconds: 0 }, 'streaming'))
    const [first, second] = await clusterReplication(h.serve, p.clusterId)
    expect(first).toMatchObject({
      nodeId: primaryNode,
      state: 'primary',
      observation: { role: 'primary', timeline: 3, positionLsn: '0/5000000', lagBytes: null },
    })
    expect(second).toMatchObject({
      nodeId: p.standbyNode,
      state: 'streaming',
      observation: { role: 'standby', lagBytes: null, lagMilliseconds: 0 },
    })
    expect(first?.comparison).toBeNull()
    expect(second?.comparison).toMatchObject({ follows: 'unknown', slot: 'unknown' })
    await say(p, p.standbyNode, answer('standby'))
    expect((await states(p))[1]?.[2]).toBe('not_streaming')
  })

  it('says that it follows from the answers of both, and forgets those from before a rebuild', async () => {
    const p = await pair()
    const primaryNode = await node(p.primary, [p.identifier])
    await joined(p)
    const slots = [{ name: 's', physical: true, active: true, walStatus: 'reserved' }]
    const source = { ...answer('primary'), slots, slotsTotal: 1 }
    await say(p, primaryNode, { ...source, followers: [{ slot: 's', state: 'streaming' }] })
    const follower = answer('standby', { receiver: { status: 'streaming', slot: 's' } })
    await say(p, p.standbyNode, follower)
    const compared = async () => (await clusterReplication(h.serve, p.clusterId))[1]?.comparison
    expect(await compared()).toMatchObject({
      follows: 'yes',
      // The form every time on the wire has.
      primaryObservedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
      timeline: 'passed',
      slot: 'passed',
      replay: 'passed',
    })
    await seed(
      `UPDATE registry.cluster_members SET state = 'active', epoch = 1, state_operation_id = added_by_operation_id,
              state_changed_at = clock_timestamp() WHERE cluster_id = $1`,
      [p.clusterId],
    )
    expect((await states(p))[1]?.[2]).toBe('not_checked')
    expect(await compared()).toMatchObject({ follows: 'unknown' })
    // Read before the rebuild, and delivered only now.
    await observed(p, p.standbyNode, follower, 5, 0)
    expect((await states(p))[1]?.[2]).toBe('not_checked')
    expect((await members(p))[0]?.replication).toBe('not_checked')
  })

  it('names a standby on another timeline, a paused replay, and never makes an old answer fresh', async () => {
    const p = await pair()
    const primaryNode = await node(p.primary, [p.identifier])
    await joined(p)
    await say(p, primaryNode, { ...answer('primary'), timeline: 4 })
    // Read long before it was recorded: the node was cut off in between.
    await say(p, p.standbyNode, {
      ...answer('standby', { replayPaused: true }, 'streaming'),
      readAt: '2026-01-02T03:04:05Z',
    })
    const [, second] = await clusterReplication(h.serve, p.clusterId)
    expect(second).toMatchObject({
      state: 'other_timeline',
      observation: { replayPaused: true, observedAt: '2026-01-02T03:04:05.000000Z' },
    })
    expect((await listClusterMembers(h.serve, p.clusterId))[0]?.checkedAt).toBe(
      '2026-01-02T03:04:05.000000Z',
    )
    // A server whose clock runs ahead does not make its answer younger than its arrival.
    await say(p, p.standbyNode, {
      ...answer('standby', {}, 'streaming'),
      timeline: 4,
      readAt: '2999-01-01T00:00:00Z',
    })
    // An older question whose answer arrives after it does not take its place, whatever its clock says.
    await seed(
      `UPDATE registry.cluster_members SET added_at = now() - interval '1 hour' WHERE cluster_id = $1`,
      [p.clusterId],
    )
    await observed(p, p.standbyNode, { ...answer('standby'), readAt: '2999-01-01T00:00:00Z' }, 5, 0)
    expect((await listClusterMembers(h.serve, p.clusterId))[0]?.replication).toBe('streaming')
    const [, ahead] = await clusterReplication(h.serve, p.clusterId)
    expect(ahead).toMatchObject({ state: 'streaming', observation: { replayPaused: false } })
    expect(Date.parse(ahead?.observation?.observedAt ?? '')).toBeLessThan(Date.now() + 60_000)
  })

  it('names a server that is not what the registry has it for, on either side', async () => {
    const p = await pair()
    const primaryNode = await node(p.primary, [p.identifier])
    await joined(p)
    await say(p, primaryNode, answer('standby', {}, 'streaming'))
    await say(p, p.standbyNode, answer('primary'))
    expect((await states(p)).map(([, , state]) => state)).toEqual([
      'unexpected_role',
      'unexpected_role',
    ])
  })
})

describe('registry.cluster.member.remove', () => {
  it('ends the membership and the tier that came with it, and the server can come back', async () => {
    const p = await pair('prod')
    // The approval is proven above: seeded nonprod for the two operations of this test.
    await seed(`UPDATE registry.clusters SET declared_tier = 'nonprod' WHERE cluster_id = $1`, [
      p.clusterId,
    ])
    await expect(remove(p)).rejects.toMatchObject(conflictOf('member_not_found'))
    await joined(p)
    const stale = await remove(p)
    const removed = await run(h, a, () => remove(p))
    expect(removed.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect(await members(p)).toEqual([])
    expect(await tierOf(p.standby)).toBeNull()
    // A new membership is not the one the older plan named.
    await joined(p)
    await expect(accept(h, stale, a)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    expect(await members(p)).toHaveLength(1)
  })

  it('says whether the node still reports the cluster, and never refuses for it', async () => {
    const p = await pair()
    await joined(p)
    const said = async () => (await remove(p)).body['analysis']
    const node = (set: string) =>
      seed(`UPDATE nodes.nodes SET ${set} WHERE node_id = $1`, [p.standbyNode])
    const nodeId = p.standbyNode
    expect(await said()).toMatchObject({
      clusterOnServer: { state: 'reported', nodeId, reportedAt: expect.any(String) },
    })
    await node(`clusters = '[{"localName": "17/x", "systemIdentifier": "1"}]'`)
    expect(await said()).toMatchObject({ clusterOnServer: { state: 'not_reported', nodeId } })
    // What a silent node said last is not what is there now.
    await node(`last_heartbeat_at = now() - interval '10 minutes'`)
    expect(await said()).toMatchObject({
      clusterOnServer: { state: 'unknown', nodeId, reportedAt: null },
    })
    await node(`state = 'revoked'`)
    expect(await said()).toMatchObject({ clusterOnServer: { state: 'unknown', nodeId: null } })
    expect((await run(h, a, () => remove(p))).operation.state).toBe('succeeded')
  })

  it('needs a person for a production cluster, because the server loses its tier', async () => {
    const p = await pair()
    await joined(p)
    await seed(`UPDATE registry.clusters SET declared_tier = 'prod' WHERE cluster_id = $1`, [
      p.clusterId,
    ])
    expect((await remove(p)).decision).toBe('require')
  })

  it('comes before the retirement of the server and of the cluster', async () => {
    const p = await pair()
    await joined(p)
    await seed(`UPDATE nodes.nodes SET state = 'decommissioned' WHERE node_id = $1`, [
      p.standbyNode,
    ])
    const options = { backups: noBackupEngine }
    expect((await serverRetirement(h.serve, p.standby, options))?.blockers).toMatchObject([
      { kind: 'cluster_member', total: 1, items: [{ id: p.clusterId, label: 'main' }] },
    ])
    expect((await clusterRetirement(h.serve, p.clusterId, options))?.blockers).toMatchObject([
      { kind: 'cluster_member', total: 1, items: [{ id: p.standby, label: 'standby' }] },
    ])
    const retire = () =>
      plan(h, (tx) => planServerRetire(tx, h.context, a, p.standby, undefined, noBackupEngine))
    await expect(retire()).rejects.toMatchObject(conflictOf('server_in_use'))
    // The node is gone, and the record can still be ended.
    expect((await run(h, a, () => remove(p))).operation.state).toBe('succeeded')
    expect((await run(h, a, retire)).operation.state).toBe('succeeded')
  })
})
