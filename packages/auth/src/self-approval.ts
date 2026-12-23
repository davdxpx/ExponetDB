import type { Queryable } from '@exponetdb/control-store'
import { readPolicySettings } from '@exponetdb/operations'
import { approvalSelfApproval, resolveParams, selfApprovalOf } from '@exponetdb/policy'

/**
 * Whether a person may approve their own plan, and how long a critical one then waits: the setting
 * of the installation, whatever the target of the plan. Everything that decides, explains or shows
 * it reads it here, so an explanation never says something else than the approval does.
 */
export async function selfApprovalParams(tx: Queryable): Promise<{
  readonly allowed: boolean
  readonly criticalCoolingSeconds: number
  /** False: the stored setting is no value the rule understands, and every approval is refused. */
  readonly readable: boolean
}> {
  const params = resolveParams(approvalSelfApproval, await readPolicySettings(tx, {}), {})
  const setting = params.ok ? selfApprovalOf(params.value) : undefined
  // An unreadable configuration never weakens the rule: no self-approval.
  return setting === undefined
    ? { allowed: false, criticalCoolingSeconds: 86_400, readable: false }
    : { ...setting, readable: true }
}
