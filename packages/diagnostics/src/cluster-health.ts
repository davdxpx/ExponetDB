import type { HealthSummary } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { healthState, healthSummary, SAMPLED_TARGET } from './health.ts'
import { STATE_SEVERITY } from './health-history.ts'

/**
 * The health of clusters: the worst health among the targets the sampler covers on them, with that
 * sample's source and time (health.md §1). A cluster is absent when no sample of it exists.
 */
export async function clusterHealth(
  q: Queryable,
  clusterIds: readonly string[],
): Promise<Map<string, HealthSummary>> {
  if (clusterIds.length === 0) return new Map()
  const { rows } = await q.query(
    'observation.health.clusters',
    `SELECT d.cluster_id, s.state,
            to_char(s.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
            (extract(epoch FROM clock_timestamp() - s.observed_at) * 1000)::bigint::text AS age_ms
       FROM registry.databases d
       JOIN registry.placements p ON p.database_id = d.database_id AND p.valid_to IS NULL
       JOIN registry.targets t ON t.target_id = p.target_id AND ${SAMPLED_TARGET}
       LEFT JOIN observation.target_status s ON s.target_id = t.target_id
      WHERE d.cluster_id = ANY($1::text[])`,
    [[...clusterIds]],
  )
  const byCluster = new Map<string, (HealthSummary | null)[]>()
  for (const r of rows) {
    const clusterId = r.text('cluster_id')
    const summaries = byCluster.get(clusterId) ?? []
    const observedAt = r.textOrNull('observed_at')
    summaries.push(
      observedAt === null
        ? null
        : healthSummary({
            state: healthState(r.text('state')),
            observedAt,
            ageMs: Math.max(0, Math.round(Number(r.text('age_ms')))),
          }),
    )
    byCluster.set(clusterId, summaries)
  }
  const out = new Map<string, HealthSummary>()
  for (const [clusterId, summaries] of byCluster) {
    const worst = worstHealth(summaries)
    if (worst !== null) out.set(clusterId, worst)
  }
  return out
}

/**
 * The worst of several healths, in the order of the history (`STATE_SEVERITY`); the oldest sample
 * among equally bad ones. `null` is a target without a sample: beside sampled ones it counts as
 * `unknown`, so what is not known is never read as healthy and never hides a known problem.
 */
export function worstHealth(summaries: readonly (HealthSummary | null)[]): HealthSummary | null {
  const oldestFirst = summaries
    .filter((s) => s !== null)
    .sort((a, b) => (a.observedAt < b.observedAt ? -1 : a.observedAt > b.observedAt ? 1 : 0))
  const oldest = oldestFirst[0]
  if (oldest === undefined) return null
  const judged =
    oldestFirst.length < summaries.length
      ? [...oldestFirst, { ...oldest, state: 'unknown' as const }]
      : oldestFirst
  return judged.reduce((worst, s) =>
    STATE_SEVERITY[s.state] > STATE_SEVERITY[worst.state] ? s : worst,
  )
}
