import type { Queryable } from '@exponetdb/control-store'
import { type ClusterMapping, mapCluster, mapDrillNode, type ServedNode } from '@exponetdb/nodes'
import { conflict } from './errors.ts'
import { activePolicy, type PolicyRecord } from './records.ts'

/**
 * Where a cluster's drills run (ADR-0044): on the node its backup policy
 * names, else on the node of its own server. A drill never moves to the
 * cluster's own server because the named node cannot run it.
 */
export async function mapDrill(
  q: Queryable,
  clusterId: string,
  nowMs: number,
  /** The node a request or a plan names: it has to be the one the policy means. */
  nodeId?: string,
): Promise<{ readonly mapping: ClusterMapping; readonly node: ServedNode }> {
  const policy = await activePolicy(q, clusterId)
  const named = policy?.body.drillNodeId ?? null
  if (named === null) {
    return mapCluster(q, clusterId, nowMs, nodeId === undefined ? {} : { nodeId })
  }
  if (nodeId !== undefined && nodeId !== named) throw conflict('drill_node_not_named')
  return mapDrillNode(q, clusterId, named, nowMs, await drillClusterName(q, policy))
}

/**
 * The cluster's name on its own server as it was when the policy was set. The
 * agent there reports no cluster while its PostgreSQL is down, which is when a
 * drill elsewhere counts most.
 */
export async function drillClusterName(
  q: Queryable,
  policy: PolicyRecord | undefined,
): Promise<string | null> {
  if (policy === undefined) return null
  const { rows } = await q.query(
    'backups.policies.drill_cluster_name',
    `SELECT replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'content' ->> 'drillClusterName' AS name
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE o.operation_id = $1`,
    [policy.operationId],
  )
  return rows[0]?.textOrNull('name') ?? null
}
