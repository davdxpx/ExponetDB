import type { Queryable } from '@exponetdb/control-store'
import { type ClusterMapping, mapCluster, mapDrillNode, type ServedNode } from '@exponetdb/nodes'
import { conflict } from './errors.ts'
import { activePolicy } from './records.ts'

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
  const named = (await activePolicy(q, clusterId))?.body.drillNodeId ?? null
  if (named === null) {
    return mapCluster(q, clusterId, nowMs, nodeId === undefined ? {} : { nodeId })
  }
  if (nodeId !== undefined && nodeId !== named) throw conflict('drill_node_not_named')
  return mapDrillNode(q, clusterId, named, nowMs)
}
