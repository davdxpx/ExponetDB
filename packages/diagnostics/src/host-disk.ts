import { NODE_PROTOCOL_LIMITS } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { isJsonObject, type JsonValue } from '@exponetdb/kernel'
import type { DiskReading, DiskUsage } from './reducer.ts'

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
 * and reports the filesystem of that path with every heartbeat. `null` when no agent is enrolled
 * there. `unknown`, never a guess, when its last heartbeat is too old (judged in database time),
 * when it did not list the cluster or the filesystem, and when it lists two data directories with
 * the cluster's system identifier (a copy or a standby beside it): which one is meant is not known.
 *
 * A cluster has one server today. Once it can have members (ADR-0043), this must follow the primary.
 */
export async function clusterDisk(q: Queryable, clusterId: string): Promise<DiskReading | null> {
  const { rows } = await q.query(
    'observation.health.disk',
    `SELECT floor(extract(epoch FROM clock_timestamp() - n.last_heartbeat_at))::int AS age,
            coalesce(n.heartbeat #> '{host,mounts}', '[]') AS mounts,
            (SELECT coalesce(jsonb_agg(l.entry -> 'dataDirectory'), '[]')
               FROM jsonb_array_elements(
                      CASE jsonb_typeof(n.clusters) WHEN 'array' THEN n.clusters ELSE '[]' END) AS l(entry)
              WHERE l.entry ->> 'systemIdentifier' = c.system_identifier) AS directories
       FROM registry.clusters c
       JOIN nodes.nodes n ON n.server_id = c.server_id AND n.state IN ('active', 'degraded')
      WHERE c.cluster_id = $1`,
    [clusterId],
  )
  const row = rows[0]
  if (row === undefined) return null
  const age = row.intOrNull('age')
  if (age === null || age >= REPORT_VALID_SECONDS) return { status: 'unknown', agentSilent: true }
  const mounts = row.json('mounts') as JsonValue
  const directories = row.json('directories') as JsonValue
  const directory =
    Array.isArray(directories) && directories.length === 1 ? directories[0] : undefined
  const mount =
    typeof directory === 'string' && Array.isArray(mounts)
      ? mounts.find((m) => isJsonObject(m) && m['path'] === directory)
      : undefined
  const usage = mount === undefined ? null : mountUsage(mount)
  return usage === null
    ? { status: 'unknown', agentSilent: false }
    : { status: 'ok', reportAgeSeconds: Math.max(0, age), ...usage }
}
