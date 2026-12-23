import type { Queryable } from '@exponetdb/control-store'
import { type IdentityId, isId, isJsonObject } from '@exponetdb/kernel'
import type { ChangedBinding, PlanRecord } from '@exponetdb/operations'
import { chainAbove } from './access/reach.ts'
import {
  holds,
  INSTALLATION_SUBJECT,
  loadGrants,
  type SubjectChain,
} from './authorization/scope.ts'
import { requiredApprovals } from './plan-requirements.ts'
import { selfApprovalParams } from './self-approval.ts'

/** Who may approve a plan, and whether the approvals it has still count. */

/**
 * The scope chain an approval must cover: the plan's subject as recorded at
 * planning time from the registry (authorization.md §5: the recorded
 * subject governs, so an approval cannot be widened or narrowed by a later
 * registry change). An installation-wide plan has the empty chain.
 */
export function planSubjectChain(plan: PlanRecord): SubjectChain | undefined {
  const subject = plan.body['subject']
  if (!isJsonObject(subject)) {
    return undefined
  }
  const chain: { -readonly [K in keyof SubjectChain]: SubjectChain[K] } = {}
  for (const member of ['productId', 'projectId', 'environmentId', 'targetId'] as const) {
    const value = subject[member]
    if (value !== undefined) {
      if (typeof value !== 'string') return undefined
      chain[member] = value
    }
  }
  const tier = subject['tier']
  if (tier === 'prod' || tier === 'nonprod') {
    chain.tier = tier
  } else if (tier !== undefined) {
    return undefined
  }
  return Object.keys(chain).length === 0 ? INSTALLATION_SUBJECT : chain
}

/**
 * Whether the plan changes a role by the hand of somebody who manages access for one product or
 * project only (authorization.md §3.4): such a plan records the scope of the role as its subject,
 * the plan of an installation-wide administrator the empty one.
 */
export function isPartialRolePlan(plan: PlanRecord): boolean {
  const chain = planSubjectChain(plan)
  return (
    plan.kind.startsWith('access.role_binding.') &&
    chain !== undefined &&
    Object.keys(chain).length > 0
  )
}

/**
 * Whether a person's approval of this plan counts now: an active identity with `plans.approve` at
 * a scope covering the plan's subject. A role given by the administrator of one product or project
 * needs somebody above them (authorization.md §3.4): `plans.approve` one level further than the
 * giver manages access, and neither the giver nor the person who gets the role. Read from the live
 * bindings, so an approver who lost their role no longer counts.
 */
export async function mayApprove(
  q: Queryable,
  plan: PlanRecord,
  approver: IdentityId,
): Promise<boolean> {
  const chain = planSubjectChain(plan)
  if (chain === undefined) return false
  if (!isPartialRolePlan(plan)) {
    return holds(await loadGrants(q, approver), 'plans.approve', chain)
  }
  const content = plan.body['content']
  const giver = plan.actor.identityId
  if (
    giver === null ||
    !isId('idn', giver) ||
    approver === giver ||
    !isJsonObject(content) ||
    approver === content['identityId']
  ) {
    return false
  }
  const above = chainAbove(await loadGrants(q, giver), chain)
  return above !== undefined && holds(await loadGrants(q, approver), 'plans.approve', above)
}

/**
 * Whether the approvals a plan requires still hold when its operation is
 * about to start (the worker's dispatch admission, Wave 5 correction F2).
 * An approval counts only when it names the plan's hash, its cooling period
 * is over, its approver still is an active human holding `plans.approve` at
 * a scope covering the plan's subject, and, for a self-approval, the policy
 * still allows self-approvals; a rejection holds the operation back. A plan
 * that requires none holds trivially. The `approval` binding names what is
 * missing; undefined when they hold.
 */
export async function approvalsHold(
  q: Queryable,
  operationId: string,
  plan: PlanRecord,
): Promise<ChangedBinding | undefined> {
  const required = requiredApprovals(plan)
  if (required === 0) {
    return undefined
  }
  const chain = planSubjectChain(plan)
  if (chain === undefined) {
    return { binding: 'approval', actual: 'subject_invalid' }
  }
  const { rows } = await q.query(
    'auth.approvals.at_dispatch',
    `SELECT approver_identity_id, decision, plan_hash, self_approval,
            not_before <= clock_timestamp() AS due
       FROM approvals.plan_approvals WHERE operation_id = $1 AND plan_id = $2
      ORDER BY decided_at, approval_id`,
    [operationId, plan.planId],
  )
  if (rows.some((r) => r.text('decision') === 'rejected')) {
    return { binding: 'approval', actual: 'rejected' }
  }
  const self = await selfApprovalParams(q)
  let held = 0
  for (const row of rows) {
    const approver = row.text('approver_identity_id')
    if (
      row.text('plan_hash') !== plan.planHash ||
      !row.bool('due') ||
      (row.bool('self_approval') && !self.allowed) ||
      !isId('idn', approver)
    ) {
      continue
    }
    if (await mayApprove(q, plan, approver)) {
      held += 1
    }
  }
  return held >= Math.max(1, required)
    ? undefined
    : { binding: 'approval', expected: required, actual: held }
}
