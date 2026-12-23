import { createHash } from 'node:crypto'
import type { PlanSetImpact, PlanSetItem } from '@exponetdb/contracts'
import { canonicalBytes, isId, isJsonObject, type JsonValue } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import { AuthError } from './errors.ts'
import { requiredApprovals } from './plan-requirements.ts'

/**
 * Sets of stored plans (maturation P7, D-8, D-9): the combined impact a
 * person reviews before one decision on several plans, the digest that
 * decision names, and whether the set is alike enough to be decided at
 * once. Derived only from stored plan bodies; nothing is read live and no
 * text from a body other than registry paths and ids is returned.
 */

/** The version tags of a set digest: a decision on a set names the digest of its purpose. */
export type PlanSetPurpose = 'exponetdb/approval-batch/v1' | 'exponetdb/authorization-window/v1'

export const PLAN_SET_LIMIT = 25

export interface PlanSetEntry {
  readonly plan: PlanRecord
  readonly operationId: string | null
  /** The operation's state (approval batches); null for a plan set without operations. */
  readonly operationState: string | null
}

/** sha256 over the JCS of the sorted (planId, planHash) pairs with the purpose tag. */
export function planSetDigest(
  purpose: PlanSetPurpose,
  pairs: readonly { readonly planId: string; readonly planHash: string }[],
): string {
  const sorted = [...pairs]
    .map((p) => [p.planId, p.planHash])
    .sort((a, b) => ((a[0] ?? '') < (b[0] ?? '') ? -1 : (a[0] ?? '') > (b[0] ?? '') ? 1 : 0))
  const bytes = canonicalBytes({ v: purpose, plans: sorted })
  if (!bytes.ok) throw new AuthError('INTERNAL')
  return `sha256:${createHash('sha256').update(bytes.value).digest('hex')}`
}

/**
 * The family a kind belongs to for batching: its first segment (`migration`, `target`,
 * `postgres`, …), except access changes, whose family is the whole kind (REV-APR P3-6): a
 * batch of role grants never carries a policy change or an identity erasure among them.
 */
export function kindFamily(kind: string): string {
  if (kind.startsWith('access.')) return kind
  return kind.split('.')[0] ?? kind
}

/** Kinds an authorization window never covers: a policy change asks for its own proof (REV-APR P3-6). */
export const NOT_WINDOWABLE: ReadonlySet<string> = new Set(['access.policy_settings.update'])

const TARGET_PATH = /^[a-z][a-z0-9-]{0,38}\/[a-z][a-z0-9-]{0,38}\/[a-z][a-z0-9-]{0,38}$/
const LOCKS = ['none', 'low', 'medium', 'high', 'critical', 'unknown'] as const
type Lock = (typeof LOCKS)[number]

function member(value: JsonValue | undefined, name: string): JsonValue | undefined {
  return isJsonObject(value) ? value[name] : undefined
}

function actorOf(plan: PlanRecord): PlanSetItem['actor'] {
  const { kind, identityId, client } = plan.actor
  if (kind === 'system') return { identityId: null, kind: 'system', via: 'system' }
  if (identityId === null || client === 'system') throw new AuthError('INTERNAL')
  return { identityId, kind, via: client }
}

/**
 * Whether a plan deletes data or objects. The analysis' flag counts only the objects it drops by
 * name, so a plan of the class `destructive` (a DELETE, a TRUNCATE) or with a statement that
 * deletes inside another one (`WITH DELETE`, a MERGE) says yes too, and one that
 * could not be classified is not stated, never a no.
 */
function deletes(analysis: JsonValue | undefined): boolean | null {
  const summary = member(analysis, 'summary')
  const dropped = member(summary, 'destructive')
  const compatibility = member(summary, 'compatibility')
  if (compatibility === 'destructive' || dropped === true) return true
  const migrations = member(analysis, 'perMigration')
  const inside = (Array.isArray(migrations) ? migrations : []).some((m: JsonValue) => {
    const statements = member(m, 'statements')
    return (Array.isArray(statements) ? statements : []).some((s: JsonValue) =>
      /\bWITH DELETE\b/.test(String(member(s, 'kind') ?? '')),
    )
  })
  if (inside) return true
  if (compatibility === 'unknown') return null
  return typeof dropped === 'boolean' ? dropped : null
}

export function planSetItem(entry: PlanSetEntry): PlanSetItem {
  const { plan } = entry
  const subject = plan.body['subject']
  const targetId = member(subject, 'targetId')
  const targetPath = member(subject, 'targetPath')
  const clusterId = member(subject, 'clusterId')
  const nodeId = member(subject, 'nodeId')
  const tier = member(subject, 'tier')
  const summary = member(plan.body['analysis'], 'summary')
  const lock = member(summary, 'lockSeverity')
  const evidence = member(member(plan.body['content'], 'facts'), 'evidence')
  const cls = plan.actionClass
  if (cls !== 'low' && cls !== 'standard' && cls !== 'high' && cls !== 'critical') {
    throw new AuthError('INTERNAL')
  }
  return {
    planId: plan.planId,
    planHash: plan.planHash,
    operationId: isId('op', entry.operationId) ? entry.operationId : null,
    kind: plan.kind as PlanSetItem['kind'],
    class: cls,
    tier: tier === 'prod' || tier === 'nonprod' ? tier : null,
    actor: actorOf(plan),
    clientId: isId('cli', plan.actor.clientId) ? plan.actor.clientId : null,
    targetId: isId('tgt', targetId) ? targetId : null,
    targetPath:
      typeof targetPath === 'string' && TARGET_PATH.test(targetPath)
        ? (targetPath as PlanSetItem['targetPath'])
        : null,
    clusterId: isId('cls', clusterId) ? clusterId : null,
    nodeId: isId('nod', nodeId) ? nodeId : null,
    lockSeverity:
      typeof lock === 'string' && (LOCKS as readonly string[]).includes(lock)
        ? (lock as Lock)
        : null,
    destructive: deletes(plan.body['analysis']),
    evidence: typeof evidence === 'string' && /^[a-z_]{1,64}$/.test(evidence) ? evidence : null,
    requiredApprovals: requiredApprovals(plan),
  }
}

/** Why a set cannot be decided in one action (empty when it can). */
export function alikeReasons(
  entries: readonly PlanSetEntry[],
  needsAwaitingApproval: boolean,
): PlanSetImpact['alike']['reasons'] {
  const reasons: PlanSetImpact['alike']['reasons'][number][] = []
  if (entries.length > PLAN_SET_LIMIT) reasons.push('too_many')
  if (entries.some((e) => e.plan.actionClass === 'critical')) reasons.push('critical_plan')
  const distinct = (f: (e: PlanSetEntry) => unknown) => new Set(entries.map(f)).size > 1
  if (distinct((e) => kindFamily(e.plan.kind))) reasons.push('kind_families_differ')
  if (distinct((e) => e.plan.actionClass)) reasons.push('classes_differ')
  if (distinct((e) => planSetItem(e).tier)) reasons.push('tiers_differ')
  if (needsAwaitingApproval && entries.some((e) => e.operationState !== 'awaiting_approval')) {
    reasons.push('not_awaiting_approval')
  }
  return reasons
}

const tally = <K extends string>(keys: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>

/** The combined impact of a set of stored plans. */
export function planSetImpact(
  purpose: PlanSetPurpose,
  entries: readonly PlanSetEntry[],
): PlanSetImpact {
  const items = entries.map(planSetItem)
  const targets = new Map<string, PlanSetItem['targetPath']>()
  const clusters = new Set<string>()
  const nodes = new Set<string>()
  const classes = tally(['read', 'low', 'standard', 'high', 'critical'] as const)
  const tiers = { prod: 0, nonprod: 0, unknown: 0 }
  const kinds = new Map<string, number>()
  const lockSeverities = tally(LOCKS)
  const destructive = { yes: 0, no: 0, unknown: 0 }
  const evidence: Record<string, number> = {}
  const actors = new Map<
    string,
    { actor: PlanSetItem['actor']; clientId: string | null; count: number }
  >()
  for (const item of items) {
    if (item.targetId !== null) targets.set(item.targetId, item.targetPath)
    if (item.clusterId !== null) clusters.add(item.clusterId)
    if (item.nodeId !== null) nodes.add(item.nodeId)
    classes[item.class] += 1
    tiers[item.tier ?? 'unknown'] += 1
    kinds.set(item.kind, (kinds.get(item.kind) ?? 0) + 1)
    if (item.lockSeverity !== null) lockSeverities[item.lockSeverity] += 1
    destructive[item.destructive === null ? 'unknown' : item.destructive ? 'yes' : 'no'] += 1
    if (item.evidence !== null) evidence[item.evidence] = (evidence[item.evidence] ?? 0) + 1
    const key = `${item.actor.kind}/${item.actor.identityId ?? ''}/${item.actor.via}/${item.clientId ?? ''}`
    const known = actors.get(key)
    if (known === undefined)
      actors.set(key, { actor: item.actor, clientId: item.clientId, count: 1 })
    else known.count += 1
  }
  const batch = purpose === 'exponetdb/approval-batch/v1'
  // A window may span kinds, classes and tiers (it records the strongest); it never lists a critical
  // plan or a policy change.
  const reasons: PlanSetImpact['alike']['reasons'][number][] = alikeReasons(entries, batch).filter(
    (r) => batch || r === 'critical_plan' || r === 'too_many',
  )
  if (!batch && entries.some((e) => NOT_WINDOWABLE.has(e.plan.kind))) reasons.push('policy_change')
  return {
    count: items.length,
    digest: planSetDigest(purpose, items),
    items,
    targets: [...targets].map(([id, path]) => ({ id, path })) as PlanSetImpact['targets'],
    clusters: [...clusters] as PlanSetImpact['clusters'],
    nodes: [...nodes] as PlanSetImpact['nodes'],
    classes,
    tiers,
    kinds: [...kinds].map(([kind, count]) => ({ kind, count })) as PlanSetImpact['kinds'],
    lockSeverities,
    destructive,
    evidence,
    actors: [...actors.values()] as PlanSetImpact['actors'],
    alike: { ok: reasons.length === 0, reasons },
  }
}
