import { NODE_PROTOCOL_LIMITS } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { isJsonObject, type JsonValue } from '@exponetdb/kernel'
import type { DiskUsage } from './reducer.ts'

/** An agent that missed four heartbeats is offline (health.md §8); its last figures are history. */
const REPORT_VALID_SECONDS = 4 * NODE_PROTOCOL_LIMITS.heartbeatIntervalSeconds

const percent = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(100, v) : null

/** The usage of one reported mount; `null` when its bytes were not reported. */
export function mountUsage(mount: JsonValue): DiskUsage | null {
  if (!isJsonObject(mount)) return null
  const used = mount['usedBytes']
  const total = mount['totalBytes']
  if (typeof used !== 'number' || typeof total !== 'number' || !(total > 0)) return null
  const usedPercent = percent((100 * used) / total)
  return usedPercent === null
    ? null
    : { usedPercent, inodesUsedPercent: percent(mount['inodesUsedPercent']) }
}

/**
 * How full the filesystem under a cluster's data directory is, from the last heartbeat of the node
 * agent on the cluster's server. The agent names the data directory of each cluster when it connects
 * and reports the filesystem of that path with every heartbeat. `null` when there is no such report
 * or it is too old, judged in database time.
 */
export async function clusterDiskUsage(q: Queryable, clusterId: string): Promise<DiskUsage | null> {
  const { rows } = await q.query(
    'observation.health.disk',
    `SELECT m.mount
       FROM registry.clusters c
       JOIN nodes.nodes n ON n.server_id = c.server_id AND n.state IN ('active', 'degraded')
        AND n.last_heartbeat_at > clock_timestamp() - make_interval(secs => $2)
      CROSS JOIN LATERAL jsonb_array_elements(
              CASE jsonb_typeof(n.clusters) WHEN 'array' THEN n.clusters ELSE '[]' END) AS l(entry)
      CROSS JOIN LATERAL jsonb_array_elements(
              CASE jsonb_typeof(n.heartbeat #> '{host,mounts}')
                WHEN 'array' THEN n.heartbeat #> '{host,mounts}' ELSE '[]' END) AS m(mount)
      WHERE c.cluster_id = $1
        AND l.entry ->> 'systemIdentifier' = c.system_identifier
        AND m.mount ->> 'path' = l.entry ->> 'dataDirectory'`,
    [clusterId, REPORT_VALID_SECONDS],
  )
  // More than one only when a server holds two copies of the cluster: the fuller one counts.
  return rows
    .flatMap((r) => mountUsage(r.json('mount') as JsonValue) ?? [])
    .reduce<DiskUsage | null>(
      (worst, u) =>
        worst === null ||
        Math.max(u.usedPercent, u.inodesUsedPercent ?? 0) >
          Math.max(worst.usedPercent, worst.inodesUsedPercent ?? 0)
          ? u
          : worst,
      null,
    )
}
