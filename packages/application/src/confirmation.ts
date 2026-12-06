import { oneStepPlanRefusal } from '@exponetdb/auth'
import { actionDefinition, type ConfirmationRequirements, isActionId } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { isJsonArray, isJsonObject } from '@exponetdb/kernel'
import { type PlanRecord, readPolicySettings } from '@exponetdb/operations'
import { approvalSelfApproval, resolveParams } from '@exponetdb/policy'
import { planSubject, planSummary } from './plan-summary.ts'

/**
 * Maturation D-12: whether a plan writes to production as far as a person's
 * CLI is concerned: its recorded tier is production, or it names a target,
 * cluster, node or server whose tier is not known (unknown fails closed).
 */
export function productionWrite(plan: Pick<PlanRecord, 'body'>): boolean {
  const subject = plan.body['subject']
  if (!isJsonObject(subject)) return false
  const tier = subject['tier']
  if (tier === 'prod') return true
  if (tier === 'nonprod') return false
  return ['targetId', 'clusterId', 'nodeId', 'serverId'].some((k) => typeof subject[k] === 'string')
}

/**
 * What applying a stored plan will require (maturation P4): derived from the
 * plan's stored decision (its requirements and the rules that did not
 * pass), the kind's static re-authentication, the plan's class and the
 * current self-approval policy. It describes; it never decides. Every value
 * is at least what the server will ask: unknown or unreadable inputs make
 * it stricter (a proof, the longest cooling), never lighter.
 */
export async function confirmationOf(
  q: Queryable,
  plan: PlanRecord,
): Promise<ConfirmationRequirements> {
  const definition = isActionId(plan.kind) ? actionDefinition(plan.kind) : undefined
  const policy = plan.body['policy']
  const stored = isJsonObject(policy) ? policy['requirements'] : undefined
  let policyProof: number | null = null
  let approvals = 0
  let other = false
  for (const item of isJsonArray(stored) ? stored : []) {
    const kind = isJsonObject(item) ? item['kind'] : undefined
    if (kind === 'reauth' && isJsonObject(item) && typeof item['withinSeconds'] === 'number') {
      policyProof = Math.min(policyProof ?? item['withinSeconds'], item['withinSeconds'])
    } else if (kind === 'approval' && isJsonObject(item) && typeof item['count'] === 'number') {
      approvals = Math.max(approvals, item['count'])
    } else {
      other = true
    }
  }
  // An unknown kind asks for a proof (fail closed).
  const kindProof =
    definition === undefined
      ? 300
      : definition.reauthentication
        ? (definition.reauthWithinSeconds ?? 300)
        : null
  // D-12: a production apply through a person's CLI needs a step-up or a window, never `--yes`.
  const cliProof = plan.actor.client === 'cli' && productionWrite(plan) ? 300 : null
  const sources: ('action' | 'policy' | 'cli_production')[] = []
  if (kindProof !== null) sources.push('action')
  if (policyProof !== null) sources.push('policy')
  if (cliProof !== null) sources.push('cli_production')
  const within =
    kindProof === null && policyProof === null && cliProof === null
      ? null
      : Math.min(
          kindProof ?? Number.POSITIVE_INFINITY,
          policyProof ?? Number.POSITIVE_INFINITY,
          cliProof ?? Number.POSITIVE_INFINITY,
        )
  const critical = plan.actionClass === 'critical'
  const params = resolveParams(approvalSelfApproval, await readPolicySettings(q, {}), {})
  const allowed = params.ok && params.value['allowed'] === true
  const cooling = params.ok ? params.value['criticalCoolingSeconds'] : undefined
  const selfPossible =
    plan.actor.kind === 'human' && (plan.actor.client === 'web' || plan.actor.client === 'cli')
  const coolingSeconds =
    critical && approvals > 0 && selfPossible
      ? typeof cooling === 'number' && Number.isSafeInteger(cooling) && cooling >= 0
        ? cooling
        : 86_400
      : null
  const typed: ConfirmationRequirements['typed'] = critical
    ? 'path_and_effect'
    : plan.actionClass === 'low' || plan.actionClass === 'standard'
      ? 'none'
      : 'path'
  const why: ConfirmationRequirements['why'] = []
  if (kindProof !== null) why.push('kind_requires_proof')
  if (policyProof !== null) why.push('policy_requires_proof')
  if (cliProof !== null) why.push('cli_production_requires_proof')
  if (approvals > 0) why.push('policy_requires_approval')
  if (coolingSeconds !== null && coolingSeconds > 0) why.push('critical_self_approval_cooling')
  if (critical) why.push('critical_human_only')
  if (typed !== 'none') why.push('class_typed_path')
  if (typed === 'path_and_effect') why.push('class_typed_effect')
  if (other) why.push('policy_requires_other')
  const rules = isJsonObject(policy) ? policy['rules'] : undefined
  const ruleIds = (isJsonArray(rules) ? rules : [])
    .filter(
      (r) =>
        isJsonObject(r) &&
        (r['result'] === 'fail' || r['result'] === 'unknown') &&
        typeof r['id'] === 'string',
    )
    .map((r) => String((r as Record<string, unknown>)['id']).slice(0, 128))
    .slice(0, 64)
  return {
    proof: { required: within !== null, withinSeconds: within, sources },
    approvals,
    coolingSeconds,
    humanOnly: critical || definition?.humanOnly === true,
    typed,
    // The planner's own one-step path (D-7): a Web App plan of a person, as the apply checks it.
    selfApproveInOneStep:
      allowed &&
      plan.actor.kind === 'human' &&
      plan.actor.client === 'web' &&
      oneStepPlanRefusal(plan) === undefined,
    why,
    ruleIds,
    subject: await planSubject(q, plan),
    // An approver decides in the Web App with a fresh proof (approval.approve, EXR01: 300 s).
    approve:
      approvals > 0
        ? {
            proof: { required: true, withinSeconds: 300 },
            selfApprovalAcknowledged: selfPossible,
          }
        : null,
    summary: await planSummary(q, plan),
  }
}
