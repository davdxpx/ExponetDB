import { isJsonArray, isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import type { Rule, RuleEvaluation } from '../rules.ts'

/**
 * Access and approval rules of Wave 3A ([policy-engine.md §4](../../../../exponetdb-docs/02-control-plane/policy-engine.md),
 * authorization.md §3.1, §6.1, OD-9). They read the `access` fact, which
 * the auth package computes from the Control Store for the request's
 * content (dependency inversion: this package queries nothing). A missing
 * or malformed fact is `unknown`, which denies.
 *
 * The `access` fact:
 *
 * | Member | Meaning |
 * |---|---|
 * | `actorIsOwner` | the actor holds an active global owner binding |
 * | `targetIsSelf` | the change is about the actor's own identity |
 * | `targetIsOwner` | the identity the change is about holds the owner role |
 * | `roleId` | the role being granted or removed, or null |
 * | `grantsNotHeld` | permissions of that role the actor does not hold at a scope covering the binding |
 * | `activeOwners` | active owners now |
 * | `removesOwner` | the change ends one active owner |
 * | `lowersSafety` | a policy settings change lowers safety (true, false, or null when unknown) |
 * | `managesPartly` | the actor manages access for one product or project only, not for the installation |
 * | `insideReach` | the scope of the role lies inside a scope where the actor manages access |
 * | `targetIsService` | the change is about a service account |
 * | `outlastsActor` | the new role would last longer than the roles that let the actor give it |
 * | `needsApprovalAbove` | somebody whose role reaches further than the actor's has to approve |
 */
type AccessFacts = {
  readonly actorIsOwner: boolean
  readonly targetIsSelf: boolean
  readonly targetIsOwner: boolean
  readonly roleId: string | null
  readonly grantsNotHeld: readonly string[]
  readonly activeOwners: number
  readonly removesOwner: boolean
  readonly lowersSafety: boolean | null
}

/** The facts about roles given in one product or project (authorization.md §3.4). */
type ReachFacts = {
  readonly managesPartly: boolean
  readonly insideReach: boolean
  readonly targetIsService: boolean
  readonly outlastsActor: boolean
  readonly needsApprovalAbove: boolean
}

function reachFacts(value: JsonValue | undefined): ReachFacts | undefined {
  if (!isJsonObject(value)) return undefined
  const { managesPartly, insideReach, targetIsService, outlastsActor, needsApprovalAbove } = value
  return typeof managesPartly === 'boolean' &&
    typeof insideReach === 'boolean' &&
    typeof targetIsService === 'boolean' &&
    typeof outlastsActor === 'boolean' &&
    typeof needsApprovalAbove === 'boolean'
    ? { managesPartly, insideReach, targetIsService, outlastsActor, needsApprovalAbove }
    : undefined
}

function accessFacts(value: JsonValue | undefined): AccessFacts | undefined {
  if (!isJsonObject(value)) {
    return undefined
  }
  const {
    actorIsOwner,
    targetIsSelf,
    targetIsOwner,
    roleId,
    grantsNotHeld,
    activeOwners,
    removesOwner,
    lowersSafety,
  } = value
  if (
    typeof actorIsOwner !== 'boolean' ||
    typeof targetIsSelf !== 'boolean' ||
    typeof targetIsOwner !== 'boolean' ||
    (roleId !== null && typeof roleId !== 'string') ||
    !isJsonArray(grantsNotHeld) ||
    !grantsNotHeld.every((g) => typeof g === 'string') ||
    typeof activeOwners !== 'number' ||
    !Number.isSafeInteger(activeOwners) ||
    typeof removesOwner !== 'boolean' ||
    (lowersSafety !== null && typeof lowersSafety !== 'boolean')
  ) {
    return undefined
  }
  return {
    actorIsOwner,
    targetIsSelf,
    targetIsOwner,
    roleId,
    grantsNotHeld: grantsNotHeld.map(String),
    activeOwners,
    removesOwner,
    lowersSafety,
  }
}

const UNKNOWN: RuleEvaluation = {
  result: 'unknown',
  message: 'The access facts are missing or malformed.',
}

const none = () => []

export const accessNoSelfEscalation: Rule = {
  id: 'access.no-self-escalation',
  version: 1,
  description:
    'An identity cannot bind a role to itself, and cannot grant a role with a permission it does not hold at a scope covering the binding.',
  appliesTo: ['access.role_binding.create'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: ['access'],
  defaults: {},
  requirements: none,
  evaluate({ facts }) {
    const access = accessFacts(facts.access)
    if (access === undefined) {
      return UNKNOWN
    }
    if (access.targetIsSelf) {
      return {
        result: 'fail',
        message: 'A role binding for oneself is refused; another administrator creates it.',
        facts: { targetIsSelf: true },
      }
    }
    if (access.grantsNotHeld.length > 0) {
      return {
        result: 'fail',
        message: 'The role carries permissions the actor does not hold at a covering scope.',
        facts: { grantsNotHeld: [...access.grantsNotHeld].sort().slice(0, 64) },
      }
    }
    return { result: 'pass', message: 'No escalation.', facts: { grantsNotHeld: [] } }
  },
}

export const accessWithinReach: Rule = {
  id: 'access.within-reach',
  version: 1,
  description:
    'Who manages access for one product or project gives and takes away roles only inside it, only roles whose every permission they hold there, only of other people, and never for longer than their own.',
  appliesTo: ['access.role_binding.create', 'access.role_binding.delete'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: ['access'],
  defaults: {},
  requirements: none,
  evaluate({ facts }) {
    const access = accessFacts(facts.access)
    const reach = reachFacts(facts.access)
    if (access === undefined || reach === undefined) {
      return UNKNOWN
    }
    if (!reach.managesPartly) {
      return { result: 'not_applicable', message: 'The actor manages access everywhere.' }
    }
    const refused = (message: string, named: JsonObject): RuleEvaluation => ({
      result: 'fail',
      message,
      facts: named,
    })
    if (!reach.insideReach) {
      return refused('The scope lies outside the product or project the actor looks after.', {
        insideReach: false,
      })
    }
    if (access.targetIsSelf) {
      return refused('Nobody changes their own roles here; somebody above does.', {
        targetIsSelf: true,
      })
    }
    if (reach.targetIsService) {
      return refused(
        'Roles of a service account are changed by an administrator of the installation.',
        { targetIsService: true },
      )
    }
    if (access.grantsNotHeld.length > 0) {
      return refused('The role carries permissions the actor does not hold at a covering scope.', {
        grantsNotHeld: [...access.grantsNotHeld].sort().slice(0, 64),
      })
    }
    if (reach.outlastsActor) {
      return refused("The role would last longer than the actor's own.", { outlastsActor: true })
    }
    return { result: 'pass', message: 'Inside the scope the actor looks after.' }
  },
}

/**
 * Four eyes for roles that manage access or approve (authorization.md §3.4). Without it the
 * administrator of one project could make a colleague an approver and have their own production
 * change approved by them. It has no parameter: no setting takes it away. Who counts as above is
 * judged where approvals are (packages/auth plan-approval.ts).
 */
export const accessApprovalAbove: Rule = {
  id: 'access.approval-above',
  version: 1,
  description:
    'A role that manages access or approves, given by the administrator of one product or project where it can reach production, needs the approval of somebody whose own role reaches further.',
  appliesTo: ['access.role_binding.create'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: ['access'],
  defaults: {},
  requirements: () => [{ kind: 'approval', count: 1, permission: 'plans.approve' }],
  evaluate({ facts }) {
    const reach = reachFacts(facts.access)
    if (reach === undefined) {
      return UNKNOWN
    }
    return reach.needsApprovalAbove
      ? {
          result: 'fail',
          message: 'Somebody whose own role reaches further has to approve this role.',
          facts: { needsApprovalAbove: true },
        }
      : { result: 'not_applicable', message: 'No approval from above is needed.' }
  },
}

export const accessOwnerOnly: Rule = {
  id: 'access.owner-only',
  version: 1,
  description:
    'Only an owner grants or removes the owner role and disables, enables or erases an owner.',
  appliesTo: [
    'access.role_binding.create',
    'access.role_binding.delete',
    'access.identity.disable',
    'access.identity.enable',
    'access.identity.erase',
  ],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: ['access'],
  defaults: {},
  requirements: none,
  evaluate({ facts }) {
    const access = accessFacts(facts.access)
    if (access === undefined) {
      return UNKNOWN
    }
    const ownerChange = access.roleId === 'owner' || access.targetIsOwner
    if (!ownerChange) {
      return { result: 'not_applicable', message: 'No owner is affected.' }
    }
    return access.actorIsOwner
      ? { result: 'pass', message: 'An owner changes an owner.', facts: { actorIsOwner: true } }
      : {
          result: 'fail',
          message: 'Only an owner may change the owner role or an owner identity.',
          facts: { actorIsOwner: false },
        }
  },
}

export const accessLastOwner: Rule = {
  id: 'access.last-owner',
  version: 1,
  description:
    'The last active owner cannot be removed, disabled or erased (the Control Store enforces it too, under a lock).',
  appliesTo: ['access.role_binding.delete', 'access.identity.disable', 'access.identity.erase'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: ['access'],
  defaults: {},
  requirements: none,
  evaluate({ facts }) {
    const access = accessFacts(facts.access)
    if (access === undefined) {
      return UNKNOWN
    }
    if (!access.removesOwner) {
      return { result: 'not_applicable', message: 'No active owner is removed.' }
    }
    return access.activeOwners > 1
      ? {
          result: 'pass',
          message: 'Another active owner remains.',
          facts: { activeOwners: access.activeOwners },
        }
      : {
          result: 'fail',
          message: 'The change would leave no active owner.',
          facts: { activeOwners: access.activeOwners },
        }
  },
}

export const accessPolicySafety: Rule = {
  id: 'access.policy-safety',
  version: 1,
  description:
    'A policy configuration change that lowers safety, or whose effect is not known to be a tightening, needs an owner.',
  appliesTo: ['access.policy_settings.update'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: ['access'],
  defaults: {},
  requirements: none,
  evaluate({ facts }) {
    const access = accessFacts(facts.access)
    if (access === undefined) {
      return UNKNOWN
    }
    if (access.actorIsOwner || access.lowersSafety === false) {
      return {
        result: 'pass',
        message: access.actorIsOwner ? 'An owner changes policy.' : 'The change only tightens.',
        facts: { actorIsOwner: access.actorIsOwner, lowersSafety: access.lowersSafety },
      }
    }
    return {
      result: 'fail',
      message: 'Only an owner may lower safety or make a change whose effect is unknown.',
      facts: { actorIsOwner: false, lowersSafety: access.lowersSafety },
    }
  },
}

function bool(value: JsonValue | undefined): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/** The parameters of `approval.self-approval`, or undefined when they are no values it understands. */
export function selfApprovalOf(
  params: JsonObject,
): { readonly allowed: boolean; readonly criticalCoolingSeconds: number } | undefined {
  const allowed = bool(params['allowed'])
  const cooling = params['criticalCoolingSeconds']
  return allowed === undefined ||
    typeof cooling !== 'number' ||
    !Number.isSafeInteger(cooling) ||
    cooling < 0 ||
    cooling > 86_400
    ? undefined
    : { allowed, criticalCoolingSeconds: cooling }
}

/**
 * OD-9 (resolved 2026-10-05, option a). A human may approve their own plan
 * when `allowed`; the approvals service additionally requires the explicit
 * acknowledgement and, for a `critical` plan, waits `criticalCoolingSeconds`
 * (database clock) and a fresh re-authentication at apply. An agent client
 * never approves (client kind rule of `approval.approve`).
 */
export const approvalSelfApproval: Rule = {
  id: 'approval.self-approval',
  version: 1,
  description:
    'Self-approval of a human-initiated plan is allowed with acknowledgement; a critical one waits a cooling period.',
  appliesTo: ['approval.approve'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { allowed: true, criticalCoolingSeconds: 600 },
  checkParams: (params) => selfApprovalOf(params) !== undefined,
  requirements: none,
  evaluate({ request, params }) {
    const content: JsonObject | undefined = isJsonObject(request.content)
      ? request.content
      : undefined
    const self = bool(content?.['selfApproval'])
    const setting = selfApprovalOf(params)
    if (self === undefined || setting === undefined) {
      return { result: 'unknown', message: 'The approval facts or parameters are malformed.' }
    }
    if (!self) {
      return { result: 'not_applicable', message: 'Not a self-approval.' }
    }
    return setting.allowed
      ? {
          result: 'pass',
          message: 'Self-approval is allowed by policy.',
          facts: { selfApproval: true, criticalCoolingSeconds: setting.criticalCoolingSeconds },
        }
      : {
          result: 'fail',
          message: 'Self-approval is not allowed by policy; another human must approve.',
          facts: { selfApproval: true },
        }
  },
}

/**
 * Erasing an identity destroys data that cannot be restored, so it needs
 * an approval (with OD-9, the actor may self-approve with acknowledgement,
 * the cooling period and a fresh re-authentication at apply).
 */
export const accessEraseApproval: Rule = {
  id: 'access.erase-approval',
  version: 1,
  description: 'Erasing an identity needs a human approval.',
  appliesTo: ['access.identity.erase'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements(params) {
    const count = params['approvals']
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 1
      ? [{ kind: 'approval', count, permission: 'plans.approve' }]
      : []
  },
  evaluate() {
    return { result: 'fail', message: 'Erasure needs an approval.' }
  },
}

/**
 * Maturation D-9 (2026-12-05): an approver may decide several operations
 * awaiting approval in one action, at most `maxItems` (default and ceiling
 * 25). The approvals service checks everything else per operation (hash,
 * permission, self-approval, class); this rule only bounds the set.
 */
export const approvalBatchLimits: Rule = {
  id: 'approval.batch-limits',
  version: 1,
  description: 'A batch approval decides at most maxItems operations (default 25).',
  appliesTo: ['approval.approve_batch'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { maxItems: 25 },
  requirements: none,
  evaluate({ request, params }) {
    const content: JsonObject | undefined = isJsonObject(request.content)
      ? request.content
      : undefined
    const count = content?.['count']
    const max = params['maxItems']
    if (
      typeof count !== 'number' ||
      typeof max !== 'number' ||
      !Number.isSafeInteger(max) ||
      max < 1 ||
      max > 25
    ) {
      return { result: 'unknown', message: 'The batch facts or parameters are malformed.' }
    }
    return count <= max
      ? { result: 'pass', message: 'The batch is within its size limit.', facts: { count, max } }
      : {
          result: 'fail',
          message: `A batch approval decides at most ${max} operations.`,
          facts: { count, max },
        }
  },
}

/**
 * Maturation D-8 (2026-12-05): an authorization window lets one fresh proof
 * cover the apply of an explicit set of the person's own plans; it lasts at
 * most `maxMinutes` (default and ceiling 15) and lists at most `maxPlans`
 * plans (default and ceiling 25).
 */
export const authorizationWindowLimits: Rule = {
  id: 'authorization.window-limits',
  version: 1,
  description:
    'An authorization window lasts at most maxMinutes (default 15) and lists at most maxPlans plans (default 25).',
  appliesTo: ['authorization_window.create'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { maxMinutes: 15, maxPlans: 25 },
  requirements: none,
  evaluate({ request, params }) {
    const content: JsonObject | undefined = isJsonObject(request.content)
      ? request.content
      : undefined
    const plans = content?.['plans']
    const minutes = content?.['minutes']
    const maxPlans = params['maxPlans']
    const maxMinutes = params['maxMinutes']
    if (
      typeof plans !== 'number' ||
      typeof minutes !== 'number' ||
      typeof maxPlans !== 'number' ||
      typeof maxMinutes !== 'number' ||
      !Number.isSafeInteger(maxPlans) ||
      !Number.isSafeInteger(maxMinutes) ||
      maxPlans < 1 ||
      maxPlans > 25 ||
      maxMinutes < 1 ||
      maxMinutes > 15
    ) {
      return { result: 'unknown', message: 'The window facts or parameters are malformed.' }
    }
    if (plans > maxPlans) {
      return {
        result: 'fail',
        message: `An authorization window lists at most ${maxPlans} plans.`,
        facts: { plans, maxPlans },
      }
    }
    if (minutes > maxMinutes) {
      return {
        result: 'fail',
        message: `An authorization window lasts at most ${maxMinutes} minutes.`,
        facts: { minutes, maxMinutes },
      }
    }
    return {
      result: 'pass',
      message: 'The window is within its limits.',
      facts: { plans, minutes, maxPlans, maxMinutes },
    }
  },
}

export const ACCESS_RULES: readonly Rule[] = [
  accessNoSelfEscalation,
  accessWithinReach,
  accessApprovalAbove,
  accessOwnerOnly,
  accessLastOwner,
  accessPolicySafety,
  accessEraseApproval,
  approvalSelfApproval,
  approvalBatchLimits,
  authorizationWindowLimits,
]

/**
 * Whether new parameters of a rule tighten, loosen or have an unknown
 * effect, for the `access.policy-safety` rule. Only parameters whose
 * direction is known here count as tightening; anything else is unknown.
 */
export function lowersSafety(
  ruleId: string,
  before: JsonObject,
  after: JsonObject,
): boolean | null {
  if (ruleId === approvalSelfApproval.id) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    let lowers = false
    for (const key of keys) {
      const was = before[key]
      const now = after[key]
      if (key === 'allowed' && typeof was === 'boolean' && typeof now === 'boolean') {
        lowers ||= !was && now
      } else if (
        key === 'criticalCoolingSeconds' &&
        typeof was === 'number' &&
        typeof now === 'number'
      ) {
        lowers ||= now < was
      } else {
        return null
      }
    }
    return lowers
  }
  if (ruleId === approvalBatchLimits.id || ruleId === authorizationWindowLimits.id) {
    // Larger caps loosen; every key is a numeric cap.
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    let lowers = false
    for (const key of keys) {
      const was = before[key]
      const now = after[key]
      if (
        !['maxItems', 'maxMinutes', 'maxPlans'].includes(key) ||
        typeof was !== 'number' ||
        typeof now !== 'number'
      ) {
        return null
      }
      lowers ||= now > was
    }
    return lowers
  }
  if (ruleId === 'data.read') {
    // Tighter to looser: disabled, humans_only, by_tier, enabled; fewer masked columns loosen.
    // by_tier and agents_restricted each loosen the other on one tier, so either way counts.
    const rank: Readonly<Record<string, number>> = {
      disabled: 3,
      humans_only: 2,
      by_tier: 1,
      agents_restricted: 1,
      enabled: 0,
    }
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    let lowers = false
    for (const key of keys) {
      const was = before[key]
      const now = after[key]
      if (key === 'mode' && typeof was === 'string' && typeof now === 'string') {
        const a = rank[was]
        const b = rank[now]
        if (a === undefined || b === undefined) return null
        lowers ||= b < a || (b === a && was !== now)
      } else if (key === 'sensitiveColumns' && Array.isArray(was) && Array.isArray(now)) {
        lowers ||= was.some((c) => !now.includes(c))
      } else {
        return null
      }
    }
    return lowers
  }
  return null
}
