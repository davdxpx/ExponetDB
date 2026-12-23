import type { TargetSummary } from '@exponetdb/sdk/operations'
import { HEALTH_RANK, healthOf } from '../targets/model.ts'
import { PART_STALE_AFTER_MS } from './keys.ts'

/** Whether a part was counted longer ago than the page trusts (an unreadable time counts as stale). */
export function partStale(observedAt: string, now: number): boolean {
  const observed = Date.parse(observedAt)
  return Number.isNaN(observed) || now - observed > PART_STALE_AFTER_MS
}

/** The databases the overview shows as cards; the rest is one link away. */
export const DATABASE_CARDS = 6

/**
 * The databases the overview shows first: the worst health first (`unhealthy`, `unreachable`,
 * `degraded`, `unknown`, no sample at all, then suspended and healthy ones), production before
 * the rest within one state, then by path. Decommissioned ones are not shown.
 */
export function databasesByNeed(targets: readonly TargetSummary[]): readonly TargetSummary[] {
  const tier = (target: TargetSummary): number => (target.tier === 'nonprod' ? 1 : 0)
  return targets
    .filter((target) => target.state !== 'decommissioned')
    .sort(
      (a, b) =>
        (HEALTH_RANK[healthOf(a)] ?? 0) - (HEALTH_RANK[healthOf(b)] ?? 0) ||
        tier(a) - tier(b) ||
        a.path.localeCompare(b.path),
    )
}
