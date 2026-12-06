import { isJsonArray, isJsonObject } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'

/** The approvals a plan requires (0 when none), from its stored decision. */
export function requiredApprovals(plan: PlanRecord): number {
  const policy = plan.body['policy']
  const list = isJsonObject(policy) ? policy['requirements'] : undefined
  if (!isJsonArray(list)) {
    return 0
  }
  let count = 0
  for (const item of list) {
    if (isJsonObject(item) && item['kind'] === 'approval' && typeof item['count'] === 'number') {
      count = Math.max(count, item['count'])
    }
  }
  return count
}
