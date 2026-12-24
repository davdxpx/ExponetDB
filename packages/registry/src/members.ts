import type { ClusterMemberRequest, Tier } from '@exponetdb/contracts'
import type { Queryable, Row, Tx } from '@exponetdb/control-store'
import type {
  ChangedBinding,
  ExecutionContext,
  ExecutionOutcome,
  PlanRecord,
} from '@exponetdb/operations'
import { Body } from './content.ts'
import { conflict, RegistryError } from './errors.ts'
import { compareStandby, type FollowsComparison, type ReplicationAnswer } from './follows.ts'
import { RegistryKind } from './kind-base.ts'
import { changedFacts, nodeBindings, reportingNode } from './node-report.ts'
import {
  ADOPTION_OFFLINE_AFTER_MS,
  adoptionNode,
  clusterRegistryTier,
  type RegistryPlanContext,
  storeRegistryPlan,
} from './plans.ts'
import type { RegistryActor } from './policy.ts'
import { getCluster, getServer } from './reads.ts'
import { type ClusterRecord, ts } from './records.ts'
import { standbyMember } from './standby.ts'

/**
 * The members of a cluster (ADR-0043 §1, registry.md §4.6): the servers that
 * hold a standby. The primary is `registry.clusters.server_id` and never a
 * member. Both changes write the registry only; nothing on a host changes.
 */

/** Members a list names; a cluster has a handful. */
export const MEMBER_LIST_LIMIT = 100

/** Answers of one server that are compared: enough to see whether the replay moved. */
const COMPARED_ANSWERS = 5

const LIVE_NODE = `n.state IN ('active', 'degraded')`

export interface ClusterMemberRecord {
  readonly clusterId: string
  readonly serverId: string
  readonly serverName: string
  readonly addedAt: string
  readonly addedByOperationId: string
  /** The live node of the server; null when it has none now. */
  readonly nodeId: string | null
  /**
   * What that node last said about itself since the server is a member
   * (`replication.inspect@1`): the same system identifier alone does not prove
   * that a server follows, a copied data directory carries it too.
   */
  readonly replication: 'not_checked' | 'streaming' | 'not_streaming'
  /** When the node was asked; null when it never was. */
  readonly checkedAt: string | null
}

/**
 * When the server was read. A node that was cut off delivers its answer late, so the time the
 * answer was recorded can make an old one look fresh; the earlier of the two never does.
 * The latest answer is the one that was asked for last: neither a late delivery nor a host's
 * clock changes that.
 */
const CHECKED_AT = `LEAST(o.observed_at, (o.result ->> 'readAt')::timestamptz)`
/**
 * Asked before this, the server was no member, or another copy was in its place (registry.md
 * §4.7). By when it was asked, because an answer can arrive much later than it was read.
 */
const SINCE = 'GREATEST(m.added_at, m.state_changed_at)'
const ASKED = 'JOIN operations.operations asked ON asked.operation_id = o.operation_id'
const MEMBER_COLUMNS = `m.cluster_id, m.server_id, s.display_name, ${ts('m.added_at')}, m.added_by_operation_id,
  n.node_id, x.streaming, ${ts('x.observed_at')}`
const MEMBER_FROM = `registry.cluster_members m
  JOIN registry.servers s ON s.server_id = m.server_id
  LEFT JOIN nodes.nodes n ON n.server_id = m.server_id AND ${LIVE_NODE}
  LEFT JOIN LATERAL (
    SELECT ${CHECKED_AT} AS observed_at,
           o.result ->> 'role' = 'standby'
             AND o.result #>> '{standby,receiver,status}' IS NOT DISTINCT FROM 'streaming' AS streaming
      FROM nodes.observations o ${ASKED}
     WHERE o.node_id = n.node_id AND o.cluster_id = m.cluster_id
       AND o.capability = 'replication.inspect@1' AND asked.created_at >= ${SINCE}
     ORDER BY asked.created_at DESC, o.observed_at DESC LIMIT 1) x ON true`

/** The live members of a cluster, the longest one first. */
export async function listClusterMembers(
  q: Queryable,
  clusterId: string,
): Promise<ClusterMemberRecord[]> {
  const { rows } = await q.query(
    'registry.members.list',
    `SELECT ${MEMBER_COLUMNS} FROM ${MEMBER_FROM}
      WHERE m.cluster_id = $1 AND m.removed_at IS NULL ORDER BY m.added_at, m.server_id
      LIMIT ${MEMBER_LIST_LIMIT + 1}`,
    [clusterId],
  )
  return rows.map((row) => {
    const checkedAt = row.textOrNull('observed_at')
    return {
      clusterId: row.text('cluster_id'),
      serverId: row.text('server_id'),
      serverName: row.text('display_name'),
      addedAt: row.text('added_at'),
      addedByOperationId: row.text('added_by_operation_id'),
      nodeId: row.textOrNull('node_id'),
      replication:
        checkedAt === null
          ? 'not_checked'
          : row.boolOrNull('streaming') === true
            ? 'streaming'
            : 'not_streaming',
      checkedAt,
    }
  })
}

/** A server of the cluster with the last answer of its own node to `replication.inspect@1`. */
export interface ClusterServerRecord {
  readonly serverId: string
  readonly serverName: string
  readonly heldAs: 'primary' | 'member'
  readonly nodeId: string | null
  readonly state:
    | 'not_checked'
    | 'primary'
    | 'streaming'
    | 'other_timeline'
    | 'not_streaming'
    | 'unexpected_role'
  /** Beside the primary's own answers (`follows.ts`); null for the primary. */
  readonly comparison: FollowsComparison | null
  readonly observation: {
    readonly observedAt: string
    readonly role: 'primary' | 'standby'
    readonly timeline: number
    readonly positionLsn: string | null
    readonly replayPaused: boolean
    readonly lagBytes: number | null
    readonly lagMilliseconds: number | null
  } | null
}

/** The primary, then the members: what the registry says of each beside what its node last said. */
export async function clusterReplication(
  q: Queryable,
  clusterId: string,
): Promise<ClusterServerRecord[]> {
  const { rows } = await q.query(
    'registry.members.replication',
    `SELECT sc.server_id, s.display_name, sc.held_as, n.node_id, x.answers
       FROM registry.server_clusters sc
       JOIN registry.servers s ON s.server_id = sc.server_id
       LEFT JOIN registry.cluster_members m
         ON m.cluster_id = sc.cluster_id AND m.server_id = sc.server_id AND m.removed_at IS NULL
       LEFT JOIN nodes.nodes n ON n.server_id = sc.server_id AND ${LIVE_NODE}
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(a.result || to_jsonb(a) - 'result' ORDER BY a."askedAt" DESC, a."arrivedAt" DESC) AS answers
           FROM (SELECT o.result, ${ts(CHECKED_AT, '"observedAt"')}, ${ts('asked.created_at', '"askedAt"')},
                        ${ts('o.observed_at', '"arrivedAt"')}
                   FROM nodes.observations o ${ASKED}
                  WHERE o.node_id = n.node_id AND o.cluster_id = sc.cluster_id
                    AND o.capability = 'replication.inspect@1'
                    AND (m.added_at IS NULL OR asked.created_at >= ${SINCE})
                  ORDER BY asked.created_at DESC, o.observed_at DESC LIMIT ${COMPARED_ANSWERS}) a) x ON true
      WHERE sc.cluster_id = $1
      ORDER BY sc.held_as = 'primary' DESC, m.added_at, sc.server_id
      LIMIT ${MEMBER_LIST_LIMIT + 1}`,
    [clusterId],
  )
  const answersOf = (row: Row | undefined) => (row?.json('answers') ?? []) as ReplicationAnswer[]
  const said = answersOf(rows.find((row) => row.text('held_as') === 'primary'))
  return rows.map((row) => {
    const heldAs = row.text('held_as') === 'primary' ? 'primary' : 'member'
    const answers = answersOf(row)
    const last = answers[0]
    return {
      serverId: row.text('server_id'),
      serverName: row.text('display_name'),
      heldAs,
      nodeId: row.textOrNull('node_id'),
      comparison: heldAs === 'primary' ? null : compareStandby(said, answers),
      state: last === undefined ? 'not_checked' : stateOf(last, heldAs, said[0]),
      observation:
        last === undefined
          ? null
          : {
              observedAt: last.observedAt,
              role: last.role,
              timeline: last.timeline,
              positionLsn: last.positionLsn,
              replayPaused: last.standby?.replayPaused === true,
              lagBytes: last.standby?.lagBytes ?? null,
              lagMilliseconds: last.standby?.lagMilliseconds ?? null,
            },
    }
  })
}

function stateOf(
  last: ReplicationAnswer,
  heldAs: 'primary' | 'member',
  primary: ReplicationAnswer | undefined,
): Exclude<ClusterServerRecord['state'], 'not_checked'> {
  if ((last.role === 'primary') !== (heldAs === 'primary')) return 'unexpected_role'
  if (last.role === 'primary') return 'primary'
  if (last.standby?.receiver?.status !== 'streaming') return 'not_streaming'
  return primary?.role === 'primary' && primary.timeline !== last.timeline
    ? 'other_timeline'
    : 'streaming'
}

/** The operation that made the server a member it still is, or null. */
async function membership(
  q: Queryable,
  clusterId: string,
  serverId: string,
): Promise<string | null> {
  const { rows } = await q.query(
    'registry.members.live',
    `SELECT added_by_operation_id FROM registry.cluster_members
      WHERE cluster_id = $1 AND server_id = $2 AND removed_at IS NULL`,
    [clusterId, serverId],
  )
  return rows[0]?.text('added_by_operation_id') ?? null
}

/** The operation that added the member the cluster has now, whichever server it is, or null. */
async function anyMembership(q: Queryable, clusterId: string): Promise<string | null> {
  const { rows } = await q.query(
    'registry.members.any',
    `SELECT added_by_operation_id FROM registry.cluster_members
      WHERE cluster_id = $1 AND removed_at IS NULL ORDER BY added_at LIMIT 1`,
    [clusterId],
  )
  return rows[0]?.text('added_by_operation_id') ?? null
}

/** The cluster whose members change; the tier of its data is what the member's server gets. */
async function memberCluster(tx: Tx, clusterId: string): Promise<ClusterRecord> {
  const cluster = await getCluster(tx, clusterId)
  if (cluster === undefined) throw new RegistryError('NOT_FOUND')
  if (cluster.state === 'retired') throw conflict('cluster_retired')
  return cluster
}

/** `registry.cluster.member.add`: a server that holds a copy of the cluster becomes its member. */
export async function planClusterMemberAdd(
  tx: Tx,
  context: Pick<RegistryPlanContext, 'policy'>,
  actor: RegistryActor,
  clusterId: string,
  input: ClusterMemberRequest,
): Promise<PlanRecord> {
  const cluster = await memberCluster(tx, clusterId)
  if (cluster.managementMode !== 'agent') throw conflict('cluster_not_agent_managed')
  if (cluster.state !== 'active' || cluster.systemIdentifier === null) {
    throw conflict('cluster_not_confirmed')
  }
  const serverId: string = input.serverId
  const server = await getServer(tx, serverId)
  if (server === undefined) throw new RegistryError('NOT_FOUND')
  if (server.state === 'retired') throw conflict('server_retired')
  if (cluster.serverId === serverId) throw conflict('member_is_primary')
  if ((await membership(tx, clusterId, serverId)) !== null) throw conflict('member_exists')
  // One for now (ADR-0043 §7); the guard refuses the second whatever a process sends.
  if ((await anyMembership(tx, clusterId)) !== null) throw conflict('cluster_has_member')
  const node = await adoptionNode(
    tx,
    { serverId, systemIdentifier: cluster.systemIdentifier },
    null,
    context.policy.clock.nowMs(),
  )
  const tier = clusterRegistryTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'registry.cluster.member.add',
    actionClass: 'high',
    subject: { clusterId, serverId, ...(tier === undefined ? {} : { tier }) },
    content: {
      clusterId,
      serverId,
      nodeId: node.nodeId,
      localName: node.localName,
      systemIdentifier: cluster.systemIdentifier,
    },
    expectedState: {
      managementMode: 'agent',
      clusterState: 'active',
      clusterServerId: cluster.serverId,
      clusterTier: tier ?? null,
      systemIdentifier: cluster.systemIdentifier,
      serverState: 'active',
      membership: null,
      nodeId: node.nodeId,
      nodeServerId: node.serverId,
      localName: node.localName,
    },
    analysis: {
      primaryServerId: cluster.serverId,
      node: { nodeId: node.nodeId, localName: node.localName, reportedAt: node.lastHelloAt },
      systemIdentifier: cluster.systemIdentifier,
      serverTier: { before: server.derivedTier, after: raised(server.derivedTier, cluster) },
      // A server that holds the cluster is no place for its drills (`drill_node_holds_cluster`).
      restoreDrillsRefused: await drillsRunOn(tx, clusterId, node.nodeId),
      host: 'unchanged: only the registry is written',
      notProven:
        'the same system identifier shows a common origin, not that the server follows the primary',
    },
  })
}

/** Whether the backup policy of the cluster names this node for its restore drills (ADR-0044). */
async function drillsRunOn(q: Queryable, clusterId: string, nodeId: string): Promise<boolean> {
  const { rows } = await q.query(
    'registry.members.drills',
    `SELECT 1 FROM backups.policies
      WHERE cluster_id = $1 AND state = 'active' AND body ->> 'drillNodeId' = $2`,
    [clusterId, nodeId],
  )
  return rows.length > 0
}

/** The tier of a server once it holds the cluster's data too, by the rule of `server-tier.ts`. */
function raised(server: Tier | null, cluster: ClusterRecord): Tier | null {
  const { derivedTier, declaredTier } = cluster
  return server === 'prod' || [derivedTier ?? declaredTier ?? 'prod', declaredTier].includes('prod')
    ? 'prod'
    : (server ?? derivedTier)
}

/**
 * Whether the server's live node named the cluster when it last connected
 * (`reportedAt`; heartbeats do not renew that list). It is for the person who
 * decides and never refuses: a dead server stays removable. `not_reported`
 * does not prove that the data is gone: PostgreSQL may have been stopped then,
 * or started since.
 */
async function clusterReport(
  q: Queryable,
  serverId: string,
  systemIdentifier: string | null,
  nowMs: number,
) {
  const { rows } = await q.query(
    'registry.members.report',
    `SELECT n.node_id, n.clusters @> jsonb_build_array(jsonb_build_object('systemIdentifier', $2::text)) AS reported,
            n.last_heartbeat_at, ${ts('n.last_hello_at')}
       FROM nodes.nodes n WHERE n.server_id = $1 AND ${LIVE_NODE}`,
    [serverId, systemIdentifier],
  )
  const row = rows[0]
  const heartbeat = row?.dateOrNull('last_heartbeat_at') ?? null
  if (
    row === undefined ||
    heartbeat === null ||
    nowMs - heartbeat.getTime() > ADOPTION_OFFLINE_AFTER_MS
  ) {
    return { state: 'unknown', nodeId: row?.text('node_id') ?? null, reportedAt: null }
  }
  return {
    state: row.boolOrNull('reported') === true ? 'reported' : 'not_reported',
    nodeId: row.text('node_id'),
    reportedAt: row.textOrNull('last_hello_at'),
  }
}

/**
 * Whether a person may end the membership by record, as the guard decides. Yes for a standby
 * that somebody else made. One that ExponetDB copied has to be stopped, and no live node may be
 * left that could erase its data.
 */
async function endsByRecord(q: Queryable, clusterId: string, serverId: string): Promise<boolean> {
  const member = await standbyMember(q, clusterId, serverId)
  if (member === undefined) return true
  if (member.state === 'building') return false
  const { rows } = await q.query(
    'registry.members.ends_by_record',
    member.state === 'stopped'
      ? `SELECT 1 FROM nodes.nodes n WHERE n.server_id = $2 AND ${LIVE_NODE} AND $1::text IS NOT NULL`
      : `SELECT 1 FROM registry.standby_copies r JOIN nodes.nodes n ON n.node_id = r.node_id
           JOIN registry.cluster_members m ON m.cluster_id = r.cluster_id AND m.server_id = n.server_id
          WHERE r.cluster_id = $1 AND n.server_id = $2 AND r.state = 'succeeded'
            AND m.removed_at IS NULL AND r.created_at >= m.added_at`,
    [clusterId, serverId],
  )
  return rows.length === 0
}

/** `registry.cluster.member.remove`: the server is no longer a member; its data stays where it is. */
export async function planClusterMemberRemove(
  tx: Tx,
  context: Pick<RegistryPlanContext, 'policy'>,
  actor: RegistryActor,
  clusterId: string,
  serverId: string,
): Promise<PlanRecord> {
  const cluster = await memberCluster(tx, clusterId)
  const added = await membership(tx, clusterId, serverId)
  if (added === null) throw conflict('member_not_found')
  if (!(await endsByRecord(tx, clusterId, serverId))) throw conflict('member_has_standby')
  const tier = clusterRegistryTier(cluster)
  return storeRegistryPlan(tx, context, actor, {
    kind: 'registry.cluster.member.remove',
    actionClass: 'high',
    subject: { clusterId, serverId, ...(tier === undefined ? {} : { tier }) },
    content: { clusterId, serverId, addedByOperationId: added },
    expectedState: { membership: added, clusterTier: tier ?? null },
    analysis: {
      primaryServerId: cluster.serverId,
      clusterOnServer: await clusterReport(
        tx,
        serverId,
        cluster.systemIdentifier,
        context.policy.clock.nowMs(),
      ),
      host: 'unchanged: a standby on the server keeps running and keeps the data; remove it there first',
      serverTier: 'no longer counts this membership',
    },
  })
}

const staleOutcome = (stale: readonly ChangedBinding[]): ExecutionOutcome => ({
  outcome: 'not_applied',
  errorCode: 'PLAN_STALE',
  detail: { changedBindings: stale.map((b) => b.binding).slice(0, 32) },
})

export class ClusterMemberAddKind extends RegistryKind {
  readonly kind = 'registry.cluster.member.add'
  readonly actionClass = 'high'

  bindings(_plan: PlanRecord, c: Body, expected: Body) {
    return this.#changed(this.deps.store, c, expected)
  }

  async #changed(q: Queryable, c: Body, expected: Body, lock = false): Promise<ChangedBinding[]> {
    const serverId = c.text('serverId')
    const cluster = await getCluster(q, c.text('clusterId'))
    const server = await getServer(q, serverId)
    const changed = changedFacts([
      ['managementMode', expected.text('managementMode'), cluster?.managementMode ?? null],
      ['clusterState', expected.text('clusterState'), cluster?.state ?? null],
      ['clusterServerId', expected.textOrNull('clusterServerId'), cluster?.serverId ?? null],
      ['systemIdentifier', expected.text('systemIdentifier'), cluster?.systemIdentifier ?? null],
      ['clusterTier', expected.textOrNull('clusterTier'), tierNow(cluster)],
      ['serverState', expected.text('serverState'), server?.state ?? null],
      ['membership', null, await anyMembership(q, c.text('clusterId'))],
    ])
    if (changed.length > 0) return changed
    const node = await reportingNode(
      q,
      { serverId, systemIdentifier: expected.text('systemIdentifier') },
      c.text('nodeId'),
      this.deps.clock.nowMs(),
      { lock },
    )
    return nodeBindings(expected, node)
  }

  async run(ctx: ExecutionContext, c: Body) {
    const clusterId = c.id('cls', 'clusterId')
    const serverId = c.id('srv', 'serverId')
    const nodeId = c.id('nod', 'nodeId')
    const expected = Body.expected(ctx.plan)
    let stale: ChangedBinding[] = []
    const outcome = await this.effect(async (tx) => {
      // The row lock first, then the checks: the guard takes the same one (EXG07 decides again).
      await tx.query(
        'registry.kind.member.lock_cluster',
        'SELECT 1 FROM registry.clusters WHERE cluster_id = $1 FOR UPDATE',
        [clusterId],
      )
      // A re-run of this operation after its commit: nothing is written twice.
      if ((await membership(tx, clusterId, serverId)) === ctx.operationId) return true
      stale = await this.#changed(tx, c, expected, true)
      if (stale.length > 0) return false
      await tx.query(
        'registry.kind.member.add',
        `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
         VALUES ($1, $2, $3, clock_timestamp())`,
        [ctx.operationId, clusterId, serverId],
      )
      await this.audit(
        tx,
        ctx,
        { clusterId, serverId, nodeId, localName: c.text('localName'), member: 'added' },
        { clusterId, serverId },
      )
      return true
    })
    return outcome === 'not_applied' && stale.length > 0 ? staleOutcome(stale) : outcome
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'registry.kind.member_add.verify',
      `SELECT 1 FROM registry.server_clusters v JOIN registry.cluster_members m
           ON m.cluster_id = v.cluster_id AND m.server_id = v.server_id AND m.removed_at IS NULL
        WHERE v.held_as = 'member' AND m.added_by_operation_id = $1 AND m.cluster_id = $2 AND m.server_id = $3`,
      [ctx.operationId, c.text('clusterId'), c.text('serverId')],
    )
  }

  applied(ctx: ExecutionContext) {
    return this.exists(
      'registry.kind.member_add.reconcile',
      'SELECT 1 FROM registry.cluster_members WHERE added_by_operation_id = $1',
      [ctx.operationId],
    )
  }
}

export class ClusterMemberRemoveKind extends RegistryKind {
  readonly kind = 'registry.cluster.member.remove'
  readonly actionClass = 'high'

  bindings(_plan: PlanRecord, c: Body, expected: Body) {
    return this.#changed(this.deps.store, c, expected)
  }

  async #changed(q: Queryable, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const clusterId = c.text('clusterId')
    return changedFacts([
      [
        'membership',
        expected.text('membership'),
        await membership(q, clusterId, c.text('serverId')),
      ],
      ['standby', null, (await endsByRecord(q, clusterId, c.text('serverId'))) ? null : 'built'],
      ['clusterTier', expected.textOrNull('clusterTier'), tierNow(await getCluster(q, clusterId))],
    ])
  }

  async run(ctx: ExecutionContext, c: Body) {
    const clusterId = c.id('cls', 'clusterId')
    const serverId = c.id('srv', 'serverId')
    const added = c.id('op', 'addedByOperationId')
    let stale: ChangedBinding[] = []
    const outcome = await this.effect(async (tx) => {
      const { rows } = await tx.query(
        'registry.kind.member.remove_before',
        `SELECT removed_by_operation_id FROM registry.cluster_members
          WHERE added_by_operation_id = $1 FOR UPDATE`,
        [added],
      )
      if (rows[0]?.textOrNull('removed_by_operation_id') === ctx.operationId) return true
      stale = await this.#changed(tx, c, Body.expected(ctx.plan))
      if (stale.length > 0) return false
      const { rowCount } = await tx.query(
        'registry.kind.member.remove',
        `UPDATE registry.cluster_members
            SET removed_at = clock_timestamp(), removed_by_operation_id = $2
          WHERE added_by_operation_id = $1 AND removed_at IS NULL`,
        [added, ctx.operationId],
      )
      if (rowCount !== 1) return false
      await this.audit(
        tx,
        ctx,
        { clusterId, serverId, addedByOperationId: added, member: 'removed' },
        { clusterId, serverId },
      )
      return true
    })
    return outcome === 'not_applied' && stale.length > 0 ? staleOutcome(stale) : outcome
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'registry.kind.member_remove.verify',
      `SELECT 1 FROM registry.cluster_members
        WHERE added_by_operation_id = $1 AND removed_by_operation_id = $2 AND removed_at IS NOT NULL`,
      [c.text('addedByOperationId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.check(ctx, c)
  }
}

function tierNow(cluster: ClusterRecord | undefined): string | null {
  return cluster === undefined ? null : (clusterRegistryTier(cluster) ?? null)
}
