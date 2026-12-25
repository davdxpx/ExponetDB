import { createHash } from 'node:crypto'
import { appendAuditEvent } from '@exponetdb/audit'
import {
  AuthError,
  type BreakGlassFacts,
  type NotificationChannel,
  type PendingDelivery,
  recordNotification,
} from '@exponetdb/auth'
import {
  BREAK_GLASS_OBJECTION_MINUTES,
  BreakGlassActivationSchema,
  type BreakGlassActivation as BreakGlassActivationView,
  type BreakGlassAvailability,
  BreakGlassAvailabilitySchema,
  type BreakGlassGrantDetail,
  BreakGlassGrantDetailSchema,
  type BreakGlassGrantList,
  BreakGlassGrantListSchema,
  type BreakGlassGrantRecord,
  BreakGlassGrantRecordSchema,
  type BreakGlassGrantState,
  type BreakGlassRevokeAllResult,
  BreakGlassRevokeAllResultSchema,
  type BreakGlassTargetSummary,
  type BreakGlassTimelineEntry,
  type ErrorCode,
  errorDefinition,
  type NotificationChannelList,
  NotificationChannelListSchema,
  type NotificationList,
  NotificationListSchema,
  NotificationSchema,
  type PlanView,
} from '@exponetdb/contracts'
import { EXDB_LOCK_NAMESPACE, lockKey2, type Queryable, type Tx } from '@exponetdb/control-store'
import { canonicalBytes, type IdentityId, type JsonObject, newId } from '@exponetdb/kernel'
import {
  beginIdempotent,
  completeIdempotent,
  type OperationActor,
  type PlanRecord,
  readPlan,
  readPolicySettings,
} from '@exponetdb/operations'
import { highestRiskTier } from '@exponetdb/policy'
import {
  acknowledgeNotification,
  type BreakGlassGrant,
  type BreakGlassRevocationCause,
  type BreakGlassRevocationKind,
  type BreakGlassRiskTier,
  decodeCursor,
  deliveriesOf,
  enabledExternalChannels,
  encodeCursor,
  evaluateRegistryPolicy,
  eventsOfGrant,
  findTarget,
  holdRows,
  listBreakGlassGrants,
  listChannels,
  listInbox,
  type NotificationSubject,
  objectionWindowApplies,
  openBreakGlassGrants,
  opensAtOf,
  ownersAndAdmins,
  type PageRequest,
  planChannelChange,
  planChannelCreate,
  plansUnderGrant,
  queueExternal,
  RegistryError,
  type RowHold,
  readBreakGlassGrant,
  readBreakGlassRecord,
  recordBreakGlassActivation,
  recordBreakGlassEvent,
  recordBreakGlassGrant,
  recordInProduct,
  releaseBreakGlassGrant,
  reviewBreakGlassGrant,
  reviewOverdueDays,
  revokeBreakGlassGrant,
  siblingGrants,
  stopWorkUnderGrant,
  usesOfGrant,
  WINDOW_OPEN,
} from '@exponetdb/registry'
import type { CallerLike, Idempotency, RegistryHost } from './registry.ts'

/** What activation needs besides the registry host: the e-mail path (OD-21) and its dispatch. */
export interface BreakGlassNotifier {
  readonly channel: NotificationChannel | undefined
  dispatch(pending: readonly PendingDelivery[]): Promise<ReadonlyMap<number, 'sent' | 'failed'>>
}

export interface BreakGlassDeps {
  readonly notifier: BreakGlassNotifier
  /** The idempotency principal of a caller (`idn:<id>`). */
  principal(caller: CallerLike): string
  /**
   * The credential a caller came with (REV-BG N-2): its Web App session, or the OAuth grant of a
   * person's delegated client; null for both for anything else.
   */
  credential(caller: CallerLike): { readonly session: string | null; readonly grant: string | null }
  /** The installation's public origin, for the webhook payload and the agents' hint. */
  readonly publicOrigin: string
}

export interface BreakGlassActivation {
  readonly rules: readonly string[]
  readonly reason: string
  readonly durationMinutes?: number | undefined
  readonly maxUses?: number | undefined
  readonly incidentRef?: string | undefined
  readonly basedOnPlanId?: string | undefined
  readonly acknowledgeDegradedNotification?: boolean | undefined
}

export interface BreakGlassGrantView extends Omit<BreakGlassGrant, 'identityId'> {
  readonly notifications: {
    readonly recorded: number
    readonly sent: number
    readonly failed: number
  }
  readonly activationId: string
  readonly riskTier: BreakGlassRiskTier
  readonly notificationMode: 'external' | 'degraded_acknowledged'
  readonly incidentRef: string | null
}

const INSTALLATION = { kind: 'installation' } as const

/** The default duration and uses of a grant (break-glass.md §8.6). */
const DEFAULT_MINUTES = 30
const DEFAULT_USES = 1

/** A refusal of an activation after authorization: audited (`breakglass.activation_refused`). */
class ActivationRefused extends Error {
  readonly code: ErrorCode
  readonly details: JsonObject | undefined
  constructor(code: ErrorCode, details?: JsonObject) {
    super(code)
    this.code = code
    this.details = details
  }
}

/** Which refusal a failing activation rule maps to. */
function refusalOf(ruleId: string, facts: JsonObject): ActivationRefused {
  switch (ruleId) {
    case 'breakglass.one-active':
      return new ActivationRefused('BREAK_GLASS_ALREADY_ACTIVE', {
        grantIds: Array.isArray(facts['grantIds']) ? facts['grantIds'].slice(0, 5) : [],
      })
    case 'breakglass.review-backlog':
      return new ActivationRefused('BREAK_GLASS_REVIEW_OVERDUE', {
        grantIds: Array.isArray(facts['grantIds']) ? facts['grantIds'].slice(0, 32) : [],
      })
    case 'breakglass.notification-minimum':
      return new ActivationRefused('BREAK_GLASS_NOTIFICATION_DEGRADED', {
        enabledChannels:
          typeof facts['enabledChannels'] === 'number' ? facts['enabledChannels'] : 0,
        degradedAllowed: facts['degradedAllowed'] !== false,
      })
    case 'breakglass.rate':
    case 'breakglass.scope': {
      const limit = typeof facts['limit'] === 'string' ? facts['limit'] : undefined
      const max = typeof facts['max'] === 'number' ? facts['max'] : undefined
      if (limit !== undefined && max !== undefined) {
        return new ActivationRefused('BREAK_GLASS_LIMIT_REACHED', {
          limit,
          max,
          ...(typeof facts['riskTier'] === 'string' ? { riskTier: facts['riskTier'] } : {}),
        })
      }
      return new ActivationRefused('POLICY_DENIED')
    }
    default:
      return new ActivationRefused('POLICY_DENIED')
  }
}

/**
 * Break-glass (operations-engine.md §8; break-glass v2, maturation BG 2026-12,
 * discovery report break-glass.md §8): a person with `breakglass.activate` on
 * each named target (1 to 5), re-authenticated in the Web App within 120
 * seconds or through a CLI step-up (the central engine enforces both), names
 * the overridable rules, a reason, optionally an incident reference, a
 * duration and uses within the caps of the rules' risk tier. The activation
 * rules of the policy engine decide the limits (one active grant per target,
 * the daily rate, overdue reviews, the notification minimum and the tier
 * caps; decisions D-2, D-5). In one transaction: the activation, one frozen
 * grant per target, the audit event of each, an in-product notification to
 * the person and every active owner, and the external deliveries of the
 * outbox (decision D-1). Nothing waits for a delivery. Revocation (own, by an
 * owner or admin, all at once, or by the database when the person's access
 * ends) stops everything under a grant that has not started.
 */
export class BreakGlassUseCases {
  readonly #h: RegistryHost
  readonly #d: BreakGlassDeps

  constructor(host: RegistryHost, deps: BreakGlassDeps) {
    this.#h = host
    this.#d = deps
  }

  // ----- activation -----

  /** The single-target activation (`POST /targets/{target}/break-glass-grants`). */
  async activate(
    caller: CallerLike,
    ref: string,
    request: BreakGlassActivation,
    idempotency?: Idempotency,
  ): Promise<BreakGlassGrantView> {
    const result = await this.#activate(caller, [ref], request, idempotency)
    const grant = result.grants[0]
    if (grant === undefined) throw new AuthError('INTERNAL')
    return grant
  }

  /** The activation on 1 to 5 targets (`POST /break-glass-activations`). */
  async activateOnTargets(
    caller: CallerLike,
    request: BreakGlassActivation & { readonly targets: readonly string[] },
    idempotency?: Idempotency,
  ): Promise<BreakGlassActivationView> {
    const result = await this.#activate(caller, request.targets, request, idempotency)
    return BreakGlassActivationSchema.parse({
      activationId: result.activationId,
      riskTier: result.riskTier,
      notificationMode: result.notificationMode,
      incidentRef: result.incidentRef,
      grants: result.grants,
      notifications: { inProduct: result.inProduct, deliveriesQueued: result.deliveriesQueued },
    })
  }

  async #activate(
    caller: CallerLike,
    refs: readonly string[],
    request: BreakGlassActivation,
    idempotency: Idempotency | undefined,
  ): Promise<{
    activationId: string
    riskTier: BreakGlassRiskTier
    notificationMode: 'external' | 'degraded_acknowledged'
    incidentRef: string | null
    grants: BreakGlassGrantView[]
    inProduct: number
    deliveriesQueued: number
  }> {
    // The person's sign-out epoch when the request began (REV-BG R3-2): a sign-out everywhere or
    // a recovery committed after it refuses this activation at its lock, even when it came from
    // the very session that is activating (that session stays live).
    const signoutEpoch = await readSignoutEpoch(this.#h.store, this.#h.identityOf(caller))
    await this.#h.admit(this.#h.store, 'breakglass.activate', caller)
    const targets: NonNullable<Awaited<ReturnType<typeof findTarget>>>[] = []
    for (const ref of refs) {
      const target = await findTarget(this.#h.store, ref)
      if (target === undefined || target.state === 'decommissioned') {
        throw new RegistryError('TARGET_NOT_FOUND')
      }
      if (!targets.some((t) => t.targetId === target.targetId)) targets.push(target)
    }
    // A CLI request carries a step-up receipt (ADR-0026) that is matched in the transaction; the
    // engine sees its proof only then, so such a request is authorized there.
    const viaStepUp = (caller as { readonly stepUpId?: string }).stepUpId !== undefined
    if (!viaStepUp) {
      for (const target of targets) {
        await this.#h.authorize(this.#h.store, 'breakglass.activate', caller, {
          kind: 'target',
          targetId: target.targetId,
        })
      }
    }
    let actor = this.#h.planActor(caller)
    const identityId = this.#h.identityOf(caller)
    const rules = [...new Set(request.rules)].sort()
    const reasonSha256 = sha256Text(request.reason)
    const policy = this.#h.services?.plans.policy
    if (policy === undefined) throw new RegistryError('INTERNAL')
    const refusalContext = {
      caller,
      identityId,
      targets: targets.map((t) => ({ targetId: t.targetId, path: t.path, tier: t.tier })),
      rules,
      reasonSha256,
      reasonLength: [...request.reason].length,
    }
    try {
      // Only rules flagged overridable, and only rules that can apply to each named target.
      const definitions = rules.map((id) => policy.registry.get(id))
      if (
        definitions.some((r) => r?.overridableByBreakGlass !== true || r.breakGlass === undefined)
      ) {
        throw new ActivationRefused('BREAK_GLASS_UNAVAILABLE', { reason: 'rule_not_overridable' })
      }
      const notApplicable = rules.filter((id) => {
        const tiers = policy.registry.get(id)?.breakGlass?.tiers ?? []
        return targets.some((t) => !tiers.includes(t.tier as 'prod' | 'nonprod'))
      })
      if (notApplicable.length > 0) {
        throw new ActivationRefused('BREAK_GLASS_RULE_NOT_APPLICABLE', { rules: notApplicable })
      }
      const riskTier = highestRiskTier(definitions.map((r) => r?.breakGlass?.risk ?? 'critical'))
      const durationMinutes = request.durationMinutes ?? DEFAULT_MINUTES
      const maxUses = request.maxUses ?? DEFAULT_USES
      const incidentRef = request.incidentRef ?? null
      const emailChannel = this.#d.notifier.channel
      const result = await this.#h.store.transaction(
        'application.breakglass.activate',
        async (tx) => {
          // A CLI receipt is bound to exactly this activation's content (REV-BG F-3).
          const digest = activationDigest(
            targets.map((t) => t.targetId),
            request,
          )
          const stepUp = await this.#h.withStepUp(tx, caller, {
            action: 'breakglass.activate',
            planId: null,
            planHash: digest,
            tokenId: null,
          })
          for (const target of targets) {
            await this.#h.authorize(tx, 'breakglass.activate', stepUp.caller, {
              kind: 'target',
              targetId: target.targetId,
            })
          }
          actor = this.#h.planActor(stepUp.caller)
          if (idempotency !== undefined) {
            const started = await beginIdempotent(tx, {
              principal: this.#d.principal(caller),
              key: idempotency.key,
              requestHash: idempotency.requestHash,
            })
            if (started.status === 'replay') {
              return { replay: started.response }
            }
          }
          // A Web App activation needs a proof bound to exactly this content, made within the
          // window and not used before (REV-BG F-3, Web): a session's general re-authentication
          // window is not enough.
          const webSession = this.#d.credential(caller).session
          const proof =
            webSession === null ? undefined : await claimWebProof(tx, webSession, digest)
          if (webSession !== null && proof === undefined) {
            throw new AuthError('REAUTH_REQUIRED')
          }
          // One activation of a person at a time, so the limits see every earlier one.
          await tx.query(
            'application.breakglass.activate_lock',
            'SELECT pg_advisory_xact_lock($1::int, $2::int)',
            [EXDB_LOCK_NAMESPACE, lockKey2(`breakglass/activate/${identityId}`)],
          )
          // Every owner and admin is told in the product (D-1, REV-BG F-2). Their identity rows
          // (the person's among them) are held in id order before the person's own lock and the
          // first audit event, so the notifications written after it wait for nothing a
          // sign-out, recovery, erasure or binding change holds while it wants the chain
          // (REV-BG R9-1).
          const owners = await ownersAndAdmins(tx, { admins: true })
          const recipients = [...new Set([identityId, ...owners])]
          const hold = await holdRows(tx, { identities: recipients })
          if (!(await lockActiveOwner(tx, this.#d.credential(caller), identityId, signoutEpoch))) {
            throw new AuthError('PERMISSION_DENIED')
          }
          const external =
            (await enabledExternalChannels(tx)) + (emailChannel === undefined ? 0 : 1)
          const degradedAcknowledged = request.acknowledgeDegradedNotification === true
          const content = await activationContent(tx, {
            identityId,
            targetIds: targets.map((t) => t.targetId),
            riskTier,
            durationMinutes,
            maxUses,
            enabledChannels: external,
            degradedAcknowledged,
          })
          const decision = await evaluateRegistryPolicy(tx, policy, {
            kind: 'breakglass.activate',
            actor: {
              identityId,
              reauthAt: actor.reauthAt,
              client: actor.client ?? 'web',
            } as never,
            subject: {},
            content,
          })
          if (decision.decision !== 'allow') {
            const failed = decision.rules.find((r) => r.result === 'fail' || r.result === 'unknown')
            throw failed === undefined
              ? new ActivationRefused('POLICY_DENIED')
              : refusalOf(failed.id, failed.facts)
          }
          const notificationMode: 'external' | 'degraded_acknowledged' =
            external > 0 ? 'external' : 'degraded_acknowledged'
          const activationId = newId('bga', this.#h.clock.nowMs())
          await recordBreakGlassActivation(tx, hold, {
            activationId,
            identityId,
            incidentRef,
            riskTier,
            notificationMode,
            clientKind: actor.client ?? 'web',
            reauthAt: actor.reauthAt,
            basedOnPlanId: request.basedOnPlanId ?? null,
            reasonSha256,
            targetCount: targets.length,
          })
          if (proof !== undefined) {
            await tx.query(
              'application.breakglass.proof_used',
              `UPDATE breakglass.activation_proofs SET used_at = clock_timestamp(), activation_id = $2
                WHERE reauth_event_id = $1 AND used_at IS NULL`,
              [proof, activationId],
            )
          }
          const grants: BreakGlassGrant[] = []
          let inProduct = 0
          const pending: PendingDelivery[] = []
          for (const target of targets) {
            const grant = await recordBreakGlassGrant(tx, hold, {
              grantId: newId('bgl', this.#h.clock.nowMs()),
              identityId,
              targetId: target.targetId,
              rules,
              reason: request.reason,
              durationMinutes,
              maxUses,
              activationId,
            })
            grants.push(grant)
            inProduct += await recordInProduct(tx, hold, this.#h.clock, {
              kind: 'breakglass.activated',
              recipients,
              subject: subjectOf(
                grant,
                target,
                activationId,
                riskTier,
                notificationMode,
                actor.label,
              ),
            })
            await appendAuditEvent(
              tx,
              {
                action: 'breakglass.activated',
                phase: 'completed',
                actor: {
                  kind: 'human',
                  identityId,
                  label: actor.label as never,
                  reauthAt: actor.reauthAt,
                },
                client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
                subject: {
                  targetId: target.targetId,
                  targetPath: target.path,
                  tier: target.tier,
                } as never,
                decision: {
                  decision: decision.decision,
                  rules: decision.rules.map((r) => r.id),
                  policyVersion: decision.policyVersion,
                },
                // The reason is bound by its digest and length (BG-5): it is up to 2,000
                // characters of untrusted text kept with the grant, while a change value holds at
                // most 256.
                changes: {
                  grantId: grant.grantId,
                  activationId,
                  rules: [...grant.rules],
                  reasonLength: [...grant.reason].length,
                  reasonSha256,
                  expiresAt: grant.expiresAt,
                  opensAt: grant.objectionWindow?.opensAt ?? null,
                  maxUses: grant.maxUses,
                  riskTier,
                  notificationMode,
                  incidentRef,
                  targetCount: targets.length,
                },
                result: { status: 'succeeded' },
              },
              { clock: this.#h.clock },
            )
          }
          const deliveriesQueued = await queueExternal(tx, hold, this.#h.clock, {
            event: 'breakglass.activated',
            grantId: null,
            activationId,
            payload: webhookPayload(this.#d.publicOrigin, {
              activationId,
              grants: grants.map((g) => {
                const t = targets.find((x) => x.targetId === g.targetId)
                return {
                  grantId: g.grantId,
                  targetId: g.targetId,
                  targetPath: t?.path ?? null,
                  tier: t?.tier ?? null,
                  expiresAt: g.expiresAt,
                  opensAt: g.objectionWindow?.opensAt ?? null,
                }
              }),
              rules,
              riskTier,
              notificationMode,
              activatedBy: actor.label,
              incidentRef,
            }),
          })
          // E-mail stays behind OD-21: with a configured channel, the earlier per-person path.
          if (emailChannel !== undefined) {
            const facts: BreakGlassFacts = {
              activatedBy: personLabel(actor.label),
              grants: grants.map((g) => ({
                target: targets.find((t) => t.targetId === g.targetId)?.path ?? g.targetId,
                url: grantUrl(this.#d.publicOrigin, g),
              })),
              rules,
              opensAt: grants[0]?.objectionWindow?.opensAt ?? null,
              expiresAt: grants[0]?.expiresAt ?? null,
            }
            for (const recipient of await emailRecipients(tx, recipients)) {
              const delivery = await recordNotification(tx, emailChannel, {
                kind: 'breakglass.activated',
                recipientIdentityId: recipient.identityId,
                subjectIdentityId: identityId,
                to: recipient.email,
                breakGlass: facts,
              })
              if (delivery !== undefined) pending.push(delivery)
            }
          }
          const grantViews = grants.map((grant) => {
            const { identityId: _owner, ...view } = grant
            return {
              ...view,
              notifications: { recorded: pending.length, sent: 0, failed: 0 },
              activationId,
              riskTier,
              notificationMode,
              incidentRef,
            } satisfies BreakGlassGrantView
          })
          const fresh = {
            activationId,
            riskTier,
            notificationMode,
            incidentRef,
            grants: grantViews,
            inProduct,
            deliveriesQueued,
          }
          if (idempotency !== undefined) {
            await completeIdempotent(tx, {
              principal: this.#d.principal(caller),
              key: idempotency.key,
              response: JSON.parse(JSON.stringify(fresh)),
            })
          }
          await stepUp.redeem()
          return { fresh, pending }
        },
      )
      if ('replay' in result) {
        return result.replay as never
      }
      const outcomes = await this.#d.notifier.dispatch(result.pending)
      const sent = [...outcomes.values()].filter((o) => o === 'sent').length
      return {
        ...result.fresh,
        grants: result.fresh.grants.map((g) => ({
          ...g,
          notifications: { recorded: result.pending.length, sent, failed: outcomes.size - sent },
        })),
      }
    } catch (error) {
      if (!(error instanceof ActivationRefused)) throw error
      await this.#auditRefusal(refusalContext, actor, error)
      throw new RegistryError(error.code, error.details)
    }
  }

  /** Every refusal of an activation after authorization is audited (break-glass.md §8.7). */
  async #auditRefusal(
    context: {
      readonly identityId: IdentityId
      readonly targets: readonly { targetId: string; path: string; tier: string }[]
      readonly rules: readonly string[]
      readonly reasonSha256: string
      readonly reasonLength: number
    },
    actor: ReturnType<RegistryHost['planActor']>,
    refusal: ActivationRefused,
  ): Promise<void> {
    const first = context.targets[0]
    await this.#h.store.transaction('application.breakglass.refused', (tx) =>
      appendAuditEvent(
        tx,
        {
          action: 'breakglass.activation_refused',
          phase: 'completed',
          actor: {
            kind: 'human',
            identityId: context.identityId,
            label: actor.label as never,
            reauthAt: actor.reauthAt,
          },
          client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
          ...(first === undefined
            ? {}
            : {
                subject: {
                  targetId: first.targetId,
                  targetPath: first.path,
                  tier: first.tier,
                } as never,
              }),
          changes: {
            targetIds: context.targets.map((t) => t.targetId),
            rules: [...context.rules],
            reasonLength: context.reasonLength,
            reasonSha256: context.reasonSha256,
            ...(refusal.details === undefined ? {} : { refusal: boundedDetails(refusal.details) }),
          },
          result: { status: 'denied', errorCode: refusal.code },
        },
        { clock: this.#h.clock },
      ),
    )
  }

  // ----- availability -----

  /**
   * `me.breakglass.availability` (walkthrough UXT-4): whether the caller could activate on a
   * target, or for a denied plan, right now, with the refusals the activation's own rules would
   * return with and without the degraded acknowledgement, and the re-plan request of a denied
   * migration plan. Reads only (one transaction that writes nothing).
   */
  async availability(
    caller: CallerLike,
    query: { readonly target?: string | undefined; readonly plan?: string | undefined },
  ): Promise<BreakGlassAvailability> {
    const identityId = this.#h.identityOf(caller)
    await this.#h.admit(this.#h.store, 'me.breakglass.availability', caller)
    const policy = this.#h.services?.plans.policy
    if (policy === undefined) throw new RegistryError('INTERNAL')
    const q = this.#h.store
    let plan: PlanRecord | undefined
    let ref = query.target
    if (query.plan !== undefined) {
      plan = await readPlan(q, query.plan)
      const subject = plan?.body['subject']
      const targetId =
        subject !== null && typeof subject === 'object' && !Array.isArray(subject)
          ? (subject as JsonObject)['targetId']
          : undefined
      // Only the person's own plans: anything else answers like an unknown plan.
      if (
        plan === undefined ||
        plan.actor.identityId !== identityId ||
        typeof targetId !== 'string'
      ) {
        throw new RegistryError('PLAN_NOT_FOUND')
      }
      ref = targetId
    }
    const target = ref === undefined ? undefined : await findTarget(q, ref)
    if (target === undefined) throw new RegistryError('TARGET_NOT_FOUND')
    // Anyone who may read the target may ask; `permitted` answers whether they could activate.
    await this.#h.authorize(q, 'me.breakglass.availability', caller, {
      kind: 'target',
      targetId: target.targetId,
    })
    const permitted = await this.#h.allowed(q, 'breakglass.revoke_own', caller, {
      kind: 'target',
      targetId: target.targetId,
    })
    // The rules: the overridable rules that failed in the plan, else every overridable rule.
    const failed = plan === undefined ? [] : failedOverridable(plan)
    const ids =
      failed.length > 0
        ? failed
        : [...overridableIds(policy.registry)].filter((id) =>
            (policy.registry.get(id)?.breakGlass?.tiers ?? []).includes(
              target.tier as 'prod' | 'nonprod',
            ),
          )
    const rules = ids.map((id) => {
      const r = policy.registry.get(id)
      return {
        id,
        overridable: r?.overridableByBreakGlass === true && r.breakGlass !== undefined,
        applicable: (r?.breakGlass?.tiers ?? []).includes(target.tier as 'prod' | 'nonprod'),
        riskTier: r?.breakGlass?.risk ?? null,
      }
    })
    const usable = rules.filter((r) => r.overridable && r.applicable)
    const riskTier =
      usable.length === 0 ? null : highestRiskTier(usable.map((r) => r.riskTier ?? 'critical'))
    return q.transaction('application.breakglass.availability', async (tx) => {
      const external =
        (await enabledExternalChannels(tx)) + (this.#d.notifier.channel === undefined ? 0 : 1)
      const settings = await readPolicySettings(tx, {})
      const param = (rule: string, key: string): JsonObject[string] | undefined =>
        settings.filter((r) => r.ruleId === rule).at(-1)?.params[key] ??
        policy.registry.get(rule)?.defaults[key]
      const degradedAllowed = param('breakglass.notification-minimum', 'degradedAllowed') !== false
      const actor = this.#h.planActor(caller)
      const evaluate = async (ack: boolean) => {
        const refusals: { code: string; details?: JsonObject; remediation?: string }[] = []
        if (!permitted) refusals.push(refusal('PERMISSION_DENIED'))
        if (rules.some((r) => !r.overridable)) {
          refusals.push(refusal('BREAK_GLASS_UNAVAILABLE', { reason: 'rule_not_overridable' }))
        }
        const notApplicable = rules.filter((r) => r.overridable && !r.applicable).map((r) => r.id)
        if (notApplicable.length > 0) {
          refusals.push(refusal('BREAK_GLASS_RULE_NOT_APPLICABLE', { rules: notApplicable }))
        }
        if (riskTier !== null && rules.length > 0) {
          const content = await activationContent(tx, {
            identityId,
            targetIds: [target.targetId],
            riskTier,
            durationMinutes: DEFAULT_MINUTES,
            maxUses: DEFAULT_USES,
            enabledChannels: external,
            degradedAcknowledged: ack,
          })
          const decision = await evaluateRegistryPolicy(tx, policy, {
            kind: 'breakglass.activate',
            actor: { identityId, reauthAt: actor.reauthAt, client: actor.client ?? 'web' } as never,
            subject: {},
            content,
          })
          for (const r of decision.rules) {
            if (r.result === 'fail' || r.result === 'unknown') {
              const mapped = refusalOf(r.id, r.facts)
              refusals.push(refusal(mapped.code, mapped.details))
            }
          }
        }
        return {
          possible: refusals.length === 0 && usable.length > 0,
          refusals: refusals.slice(0, 8),
        }
      }
      const caps = (tier: string | null) => {
        const scope = (key: string) => param('breakglass.scope', key)
        const t = tier === null ? undefined : scope(tier)
        const d = scope('degraded')
        const num = (o: unknown, k: string) =>
          o !== null && typeof o === 'object' && typeof (o as JsonObject)[k] === 'number'
            ? ((o as JsonObject)[k] as number)
            : undefined
        const maxMinutes = num(t, 'maxMinutes')
        const maxUses = num(t, 'maxUses')
        const dm = num(d, 'maxMinutes')
        const du = num(d, 'maxUses')
        return maxMinutes === undefined ||
          maxUses === undefined ||
          dm === undefined ||
          du === undefined
          ? null
          : { maxMinutes, maxUses, degradedMaxMinutes: dm, degradedMaxUses: du }
      }
      const tierCaps = (key: string) => {
        const o = param('breakglass.scope', key)
        if (o === null || typeof o !== 'object') return null
        const m = (o as JsonObject)['maxMinutes']
        const u = (o as JsonObject)['maxUses']
        return typeof m === 'number' && typeof u === 'number' ? { maxMinutes: m, maxUses: u } : null
      }
      const held = (
        await openBreakGlassGrants(tx, {
          targetId: target.targetId,
          identityId,
          usableByHolder: true,
        })
      ).filter(
        (g) =>
          (g.maxUses === null || g.uses < g.maxUses) && usable.every((r) => g.rules.includes(r.id)),
      )
      const own = held.find((g) => g.objectionWindow?.waiting !== true)
      const waiting = held.find((g) => g.objectionWindow?.waiting === true)
      const migrationIds = plan === undefined ? [] : planMigrationIds(plan)
      const { rows } = await tx.query(
        'application.breakglass.availability_now',
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
      )
      return BreakGlassAvailabilitySchema.parse({
        target: { targetId: target.targetId, path: target.path, tier: target.tier },
        permitted,
        rules,
        riskTier,
        notification: { enabledChannels: external, degradedAllowed },
        modes: { external: await evaluate(false), degraded: await evaluate(true) },
        caps: caps(riskTier),
        capsByRiskTier: {
          elevated: tierCaps('elevated'),
          high: tierCaps('high'),
          critical: tierCaps('critical'),
          degraded: tierCaps('degraded'),
        },
        usableGrant:
          own === undefined
            ? null
            : {
                grantId: own.grantId,
                expiresAt: own.expiresAt,
                usesLeft: own.maxUses === null ? null : own.maxUses - own.uses,
              },
        waitingGrant:
          waiting === undefined || waiting.objectionWindow === null
            ? null
            : {
                grantId: waiting.grantId,
                opensAt: waiting.objectionWindow.opensAt,
                expiresAt: waiting.expiresAt,
              },
        objectionWindow:
          permitted &&
          usable.some((r) => r.riskTier === 'critical') &&
          (await objectionWindowApplies(tx, identityId))
            ? { minutes: BREAK_GLASS_OBJECTION_MINUTES, riskTiers: ['critical'] }
            : null,
        replan:
          plan === undefined || migrationIds.length === 0
            ? null
            : {
                method: 'POST',
                path: `/api/v1/targets/${target.targetId}/migrations/plans`,
                body: {
                  migrationIds,
                  ...(planDefaults(plan) === undefined ? {} : { defaults: planDefaults(plan) }),
                  breakGlassGrantId: own?.grantId ?? null,
                },
              },
        activateUrl: `${this.#d.publicOrigin}/settings/break-glass?target=${encodeURIComponent(target.targetId)}${
          plan === undefined ? '' : `&plan=${encodeURIComponent(plan.planId)}`
        }`,
        observedAt: rows[0]?.text('now'),
      })
    })
  }

  // ----- the objection window -----

  /**
   * Another owner ends the wait of a critical grant (`breakglass.release`, OD-75 (b)): a Web App
   * session re-authenticated within 300 seconds, never the holder, and only while both were
   * active owners since 24 hours before the activation. Objecting is the revocation below. The audit event
   * `breakglass.released` and the external deliveries are written in the same transaction.
   */
  async release(caller: CallerLike, grantId: string): Promise<BreakGlassGrantRecord> {
    await this.#h.admit(this.#h.store, 'breakglass.release', caller)
    const seen = await readBreakGlassGrant(this.#h.store, grantId)
    if (seen === undefined) throw new AuthError('NOT_FOUND')
    const resource = { kind: 'target', targetId: seen.targetId } as const
    await this.#h.authorize(this.#h.store, 'breakglass.release', caller, resource)
    const identityId = this.#h.identityOf(caller)
    const actor = this.#h.planActor(caller)
    return this.#h.store.transaction('application.breakglass.release', async (tx) => {
      // The releaser and the holder, then the grant row for update, before any other lock: a
      // release and a revocation of the grant serialize (the order of a revocation, REV-BG R7-1).
      const hold = await holdRows(tx, {
        identities: [identityId, seen.identityId],
        grants: [grantId],
        grantMode: 'update',
      })
      await this.#h.authorize(tx, 'breakglass.release', caller, resource)
      const outcome = await releaseBreakGlassGrant(tx, hold, { grantId, releasedBy: identityId })
      if (outcome === 'not_found') throw new AuthError('NOT_FOUND')
      if (outcome === 'not_waiting') throw new AuthError('CONFLICT')
      if (outcome === 'not_independent') {
        throw new RegistryError('BREAK_GLASS_RELEASE_NOT_INDEPENDENT')
      }
      const record = await readBreakGlassRecord(tx, grantId)
      if (record === undefined) throw new AuthError('NOT_FOUND')
      await appendAuditEvent(
        tx,
        {
          action: 'breakglass.released',
          phase: 'completed',
          actor: {
            kind: 'human',
            identityId,
            label: actor.label as never,
            reauthAt: actor.reauthAt,
          },
          client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
          subject: {
            targetId: record.target.targetId,
            targetPath: record.target.path,
            tier: record.target.tier,
          } as never,
          changes: {
            grantId,
            activatedBy: record.activatedBy.identityId,
            opensAt: record.objectionWindow?.opensAt ?? null,
          },
          result: { status: 'succeeded' },
        },
        { clock: this.#h.clock },
      )
      await queueExternal(tx, hold, this.#h.clock, {
        event: 'breakglass.released',
        grantId,
        activationId: record.activation?.activationId ?? null,
        payload: webhookPayload(this.#d.publicOrigin, {
          activationId: record.activation?.activationId ?? null,
          grants: [
            {
              grantId,
              targetId: record.target.targetId,
              targetPath: record.target.path,
              tier: record.target.tier,
              expiresAt: record.expiresAt,
              // Released: it can be used now, so there is no later instant to name.
              opensAt: null,
            },
          ],
          rules: [...record.rules],
          riskTier: record.activation?.riskTier ?? null,
          notificationMode: record.activation?.notificationMode ?? null,
          activatedBy: record.activatedBy.label,
          incidentRef: record.activation?.incidentRef ?? null,
        }),
      })
      return BreakGlassGrantRecordSchema.parse(record)
    })
  }

  // ----- revocation -----

  /** An owner or admin revokes a grant (`breakglass.revoke`); never needs a re-authentication. */
  async revoke(
    caller: CallerLike,
    grantId: string,
    request: { readonly reason?: string | undefined },
    idempotency?: Idempotency,
  ): Promise<BreakGlassGrantRecord> {
    await this.#h.authorize(this.#h.store, 'breakglass.revoke', caller, INSTALLATION)
    return this.#revoke(caller, grantId, request.reason ?? null, 'any', idempotency)
  }

  /** The person revokes their own grant (`breakglass.revoke_own`). */
  async revokeOwn(
    caller: CallerLike,
    grantId: string,
    request: { readonly reason?: string | undefined },
    idempotency?: Idempotency,
  ): Promise<BreakGlassGrantRecord> {
    await this.#h.admit(this.#h.store, 'breakglass.revoke_own', caller)
    const grant = await readBreakGlassGrant(this.#h.store, grantId)
    if (grant === undefined || grant.identityId !== this.#h.identityOf(caller)) {
      throw new AuthError('NOT_FOUND')
    }
    await this.#h.authorize(this.#h.store, 'breakglass.revoke_own', caller, {
      kind: 'target',
      targetId: grant.targetId,
    })
    return this.#revoke(caller, grantId, request.reason ?? null, 'own', idempotency)
  }

  async #revoke(
    caller: CallerLike,
    grantId: string,
    reason: string | null,
    mode: 'any' | 'own',
    idempotency: Idempotency | undefined,
  ): Promise<BreakGlassGrantRecord> {
    const identityId = this.#h.identityOf(caller)
    const actor = this.#h.planActor(caller)
    return this.#h.store.transaction('application.breakglass.revoke', async (tx) => {
      const replay = await this.#beginIdempotent(tx, caller, idempotency)
      if (replay !== undefined) return BreakGlassGrantRecordSchema.parse(replay)
      const seen = await readBreakGlassGrant(tx, grantId)
      if (seen === undefined) throw new AuthError('NOT_FOUND')
      // The identity rows of the revoker, the holder and everyone told, then the grant row for
      // update, before any other lock (REV-BG R7-1, R9-1): the order an approval, an acceptance,
      // a sign-out everywhere and a recovery take.
      const told = await ownersAndAdmins(tx, { admins: true })
      const hold = await holdRows(tx, {
        identities: [identityId, seen.identityId, ...told],
        grants: [grantId],
        grantMode: 'update',
      })
      const grant = await readBreakGlassGrant(tx, grantId)
      if (grant === undefined || (mode === 'own' && grant.identityId !== identityId)) {
        throw new AuthError('NOT_FOUND')
      }
      const kind: BreakGlassRevocationKind =
        grant.identityId === identityId
          ? 'self'
          : (await ownersAndAdmins(tx, { admins: false })).includes(identityId)
            ? 'owner'
            : 'admin'
      const outcome = await this.#revokeOne(tx, hold, grant, {
        identityId,
        actor,
        kind,
        cause: 'manual',
        reason,
        told,
      })
      if (outcome === undefined) throw new AuthError('CONFLICT')
      const record = await readBreakGlassRecord(tx, grantId)
      if (record === undefined) throw new AuthError('NOT_FOUND')
      const result = BreakGlassGrantRecordSchema.parse(record)
      await this.#completeIdempotent(tx, caller, idempotency, result)
      return result
    })
  }

  /** Starts an idempotent request; the earlier answer when it is a replay. */
  async #beginIdempotent(
    tx: Tx,
    caller: CallerLike,
    idempotency: Idempotency | undefined,
  ): Promise<unknown> {
    if (idempotency === undefined) return undefined
    const started = await beginIdempotent(tx, {
      principal: this.#d.principal(caller),
      key: idempotency.key,
      requestHash: idempotency.requestHash,
    })
    return started.status === 'replay' ? started.response : undefined
  }

  async #completeIdempotent(
    tx: Tx,
    caller: CallerLike,
    idempotency: Idempotency | undefined,
    response: unknown,
  ): Promise<void> {
    if (idempotency === undefined) return
    await completeIdempotent(tx, {
      principal: this.#d.principal(caller),
      key: idempotency.key,
      response: JSON.parse(JSON.stringify(response)),
    })
  }

  /** Emergency stop: every grant that has not ended (optionally on one target) is revoked. */
  async revokeAll(
    caller: CallerLike,
    request: { readonly reason: string; readonly target?: string | undefined },
    idempotency?: Idempotency,
  ): Promise<BreakGlassRevokeAllResult> {
    await this.#h.authorize(this.#h.store, 'breakglass.revoke', caller, INSTALLATION)
    let targetId: string | undefined
    if (request.target !== undefined) {
      const target = await findTarget(this.#h.store, request.target)
      if (target === undefined) throw new RegistryError('TARGET_NOT_FOUND')
      targetId = target.targetId
    }
    const identityId = this.#h.identityOf(caller)
    const actor = this.#h.planActor(caller)
    return this.#h.store.transaction('application.breakglass.revoke_all', async (tx) => {
      await this.#h.authorize(tx, 'breakglass.revoke', caller, INSTALLATION)
      // An emergency stop always runs (REV-BG R3-1): a retry with the same key revokes what is
      // open now, never answers the earlier result; another body is still refused.
      const replayed = (await this.#beginIdempotent(tx, caller, idempotency)) !== undefined
      const isOwner = (await ownersAndAdmins(tx, { admins: false })).includes(identityId)
      const revoked: string[] = []
      let plansInvalidated = 0
      let operationsStopped = 0
      // Every grant row first, in grant-id order, before any work is stopped or any audit event
      // is written (REV-BG R7-1): an approval holds its grant for share and then needs the audit
      // chain, so revoking grant after grant while holding the chain could close a cycle.
      // The identity rows of the revoker, every holder and everyone told come before the grant
      // rows (REV-BG R9-1): a sign-out everywhere or a recovery holds a person for update and
      // then revokes that person's grants and wants the chain.
      const open = await openBreakGlassGrants(tx, { targetId })
      const told = await ownersAndAdmins(tx, { admins: true })
      const hold = await holdRows(tx, {
        identities: [identityId, ...open.map((g) => g.identityId), ...told],
        grants: open.map((g) => g.grantId),
        grantMode: 'update',
      })
      for (const grant of open) {
        const outcome = await this.#revokeOne(tx, hold, grant, {
          identityId,
          actor,
          kind: grant.identityId === identityId ? 'self' : isOwner ? 'owner' : 'admin',
          cause: 'emergency_stop',
          reason: request.reason,
          told,
        })
        if (outcome !== undefined) {
          revoked.push(grant.grantId)
          plansInvalidated += outcome.plansInvalidated
          operationsStopped += outcome.operationsStopped
        }
      }
      const { rows } = await tx.query(
        'application.breakglass.now',
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
      )
      const result = BreakGlassRevokeAllResultSchema.parse({
        revoked,
        plansInvalidated,
        operationsStopped,
        observedAt: rows[0]?.text('now'),
        ...(replayed ? { replayed: true } : {}),
      })
      // Only that the key was used is ever read; the list of grants could outgrow the key's row, and
      // an emergency stop must not fail on that.
      if (!replayed) {
        await this.#completeIdempotent(tx, caller, idempotency, { revoked: revoked.length })
      }
      return result
    })
  }

  /**
   * One revocation in the caller's transaction: the revocation row (its trigger sets the frozen
   * `revoked_at`), the work under the grant stopped, the audit event, the in-product notification
   * of the person and the owners, and the external deliveries. Undefined when the grant had
   * already ended.
   */
  async #revokeOne(
    tx: Tx,
    hold: RowHold,
    grant: BreakGlassGrant,
    by: {
      readonly identityId: IdentityId
      readonly actor: ReturnType<RegistryHost['planActor']>
      readonly kind: BreakGlassRevocationKind
      readonly cause: BreakGlassRevocationCause
      readonly reason: string | null
      /** The owners and admins told, read before the hold that covers them. */
      readonly told: readonly string[]
    },
  ): Promise<{ plansInvalidated: number; operationsStopped: number } | undefined> {
    const outcome = await revokeBreakGlassGrant(tx, hold, {
      grantId: grant.grantId,
      revokedBy: by.identityId,
      kind: by.kind,
      cause: by.cause,
      reason: by.reason,
    })
    if (outcome === 'not_found') throw new AuthError('NOT_FOUND')
    if (outcome === 'ended') return undefined
    const operationActor: OperationActor = {
      kind: 'human',
      identityId: by.identityId,
      label: by.actor.label,
      client: by.actor.client ?? 'web',
      clientId: by.actor.clientId ?? null,
    } as OperationActor
    const stopped = await stopWorkUnderGrant(tx, {
      grantId: grant.grantId,
      targetId: grant.targetId,
      state: 'revoked',
      actor: operationActor,
      clock: this.#h.clock,
    })
    await recordBreakGlassEvent(tx, hold, grant.grantId, 'revocation_audited', { kind: by.kind })
    if (stopped.plansInvalidated > 0) {
      await recordBreakGlassEvent(tx, hold, grant.grantId, 'plans_invalidated', {
        count: stopped.plansInvalidated,
      })
    }
    if (stopped.operationsStopped > 0) {
      await recordBreakGlassEvent(tx, hold, grant.grantId, 'operations_stopped', {
        count: stopped.operationsStopped,
      })
    }
    const record = await readBreakGlassRecord(tx, grant.grantId)
    await appendAuditEvent(
      tx,
      {
        action: 'breakglass.revoked',
        phase: 'completed',
        actor: {
          kind: 'human',
          identityId: by.identityId,
          label: by.actor.label as never,
          reauthAt: by.actor.reauthAt,
        },
        client: { clientId: by.actor.clientId ?? null, kind: by.actor.client ?? 'web' },
        ...(record === undefined
          ? {}
          : {
              subject: {
                targetId: record.target.targetId,
                targetPath: record.target.path,
                tier: record.target.tier,
              } as never,
            }),
        changes: {
          grantId: grant.grantId,
          activatedBy: grant.identityId,
          kind: by.kind,
          cause: by.cause,
          plansInvalidated: stopped.plansInvalidated,
          operationsStopped: stopped.operationsStopped,
          ...(by.reason === null
            ? {}
            : { reasonLength: [...by.reason].length, reasonSha256: sha256Text(by.reason) }),
        },
        result: { status: 'succeeded' },
      },
      { clock: this.#h.clock },
    )
    if (record !== undefined) {
      const subject = recordSubject(record)
      await recordInProduct(tx, hold, this.#h.clock, {
        kind: 'breakglass.revoked',
        recipients: [grant.identityId, ...by.told],
        subject,
      })
      await queueExternal(tx, hold, this.#h.clock, {
        event: 'breakglass.revoked',
        grantId: grant.grantId,
        activationId: record.activation?.activationId ?? null,
        payload: webhookPayload(this.#d.publicOrigin, {
          activationId: record.activation?.activationId ?? null,
          grants: [
            {
              grantId: grant.grantId,
              targetId: record.target.targetId,
              targetPath: record.target.path,
              tier: record.target.tier,
              expiresAt: record.expiresAt,
              opensAt: opensAtOf(record),
            },
          ],
          rules: [...record.rules],
          riskTier: record.activation?.riskTier ?? null,
          notificationMode: record.activation?.notificationMode ?? null,
          activatedBy: null,
          incidentRef: record.activation?.incidentRef ?? null,
          revocation: { kind: by.kind, cause: by.cause },
        }),
      })
    }
    return stopped
  }

  // ----- reads -----

  /**
   * `breakglass.list` (Wave 8): every grant of the installation, newest
   * first, for an owner or admin (`policy.manage` at the installation, a
   * human session). The state of each is derived at one database clock
   * reading (`observedAt`); the reason and the review note are untrusted
   * data. A target filter that names no target is `TARGET_NOT_FOUND`.
   */
  async list(
    caller: CallerLike,
    query: {
      readonly state?: BreakGlassGrantState | undefined
      readonly review?: 'open' | 'done' | undefined
      readonly reviewState?: 'pending' | 'due' | 'overdue' | 'done' | undefined
      readonly target?: string | undefined
    } & PageRequest,
  ): Promise<BreakGlassGrantList> {
    await this.#h.authorize(this.#h.store, 'breakglass.list', caller, INSTALLATION)
    let targetId: string | undefined
    if (query.target !== undefined) {
      const target = await findTarget(this.#h.store, query.target)
      if (target === undefined) throw new RegistryError('TARGET_NOT_FOUND')
      targetId = target.targetId
    }
    return this.#page({ ...query, targetId })
  }

  /** `me.breakglass.list`: the caller's own grants. */
  async listOwn(
    caller: CallerLike,
    query: { readonly state?: BreakGlassGrantState | undefined } & PageRequest,
  ): Promise<BreakGlassGrantList> {
    await this.#h.authorize(this.#h.store, 'me.breakglass.list', caller, INSTALLATION)
    return this.#page({ ...query, identityId: this.#h.identityOf(caller) })
  }

  async #page(
    query: {
      readonly state?: BreakGlassGrantState | undefined
      readonly review?: 'open' | 'done' | undefined
      readonly reviewState?: 'pending' | 'due' | 'overdue' | 'done' | undefined
      readonly targetId?: string | undefined
      readonly identityId?: string | undefined
    } & PageRequest,
  ): Promise<BreakGlassGrantList> {
    const page = await listBreakGlassGrants(this.#h.store, {
      state: query.state,
      review: query.review,
      reviewState: query.reviewState,
      targetId: query.targetId,
      identityId: query.identityId,
      after: decodeCursor(query.cursor),
      limit: query.limit,
      overdueDays: await reviewOverdueDays(this.#h.store),
    })
    return BreakGlassGrantListSchema.parse({
      items: page.items,
      nextCursor: page.more && page.last !== null ? encodeCursor(page.last) : null,
      source: 'live',
      observedAt: page.observedAt,
    })
  }

  /** `breakglass.read`: one grant with its plans, uses, deliveries and timeline. */
  async detail(caller: CallerLike, grantId: string): Promise<BreakGlassGrantDetail> {
    await this.#h.authorize(this.#h.store, 'breakglass.read', caller, INSTALLATION)
    const q = this.#h.store
    const record = await readBreakGlassRecord(q, grantId, await reviewOverdueDays(q))
    if (record === undefined) throw new AuthError('NOT_FOUND')
    const [siblings, plans, uses, events, notify] = await Promise.all([
      siblingGrants(q, grantId),
      plansUnderGrant(q, grantId, record.target.targetId),
      usesOfGrant(q, grantId),
      eventsOfGrant(q, grantId),
      deliveriesOf(q, grantId, record.activation?.activationId ?? null),
    ])
    const timeline: BreakGlassTimelineEntry[] = [
      entry(record.createdAt, 'activated', record.activatedBy.identityId, {
        riskTier: record.activation?.riskTier ?? null,
        notificationMode: record.activation?.notificationMode ?? null,
      }),
      ...plans.map((p) =>
        entry(
          p.createdAt,
          'planned',
          record.activatedBy.identityId,
          { kind: p.kind, state: p.state },
          p.planId,
        ),
      ),
      ...uses.map((u) =>
        entry(
          u.usedAt,
          'used',
          record.activatedBy.identityId,
          { useNo: u.useNo, state: u.operation.state, errorCode: u.operation.errorCode },
          u.planId,
          u.operationId,
        ),
      ),
      ...events
        .filter((e) => e.kind !== 'revocation_audited')
        .map((e) => entry(e.at, e.kind as BreakGlassTimelineEntry['kind'], null, flat(e.detail))),
      ...notify.notified.map((n) =>
        entry(n.at, 'notified', null, { kind: n.kind, recipients: n.recipients }),
      ),
      ...notify.deliveries.flatMap((d) =>
        d.status === 'sent' && d.sentAt !== null
          ? [entry(d.sentAt, 'delivered', null, { event: d.event, channelId: d.channelId })]
          : d.status === 'abandoned'
            ? [
                entry(d.createdAt, 'delivery_abandoned', null, {
                  event: d.event,
                  attempts: d.attempts,
                }),
              ]
            : d.status === 'failed'
              ? [
                  entry(d.createdAt, 'delivery_failed', null, {
                    event: d.event,
                    attempts: d.attempts,
                    errorCode: d.lastErrorCode,
                  }),
                ]
              : [],
      ),
      ...notify.acknowledgements.map((a) =>
        entry(a.acknowledgedAt, 'acknowledged', a.identityId, { kind: a.kind }),
      ),
      ...(record.revocation === null
        ? []
        : [
            entry(
              record.revocation.recordedAt,
              'revoked',
              record.revocation.revokedBy?.identityId ?? null,
              { kind: record.revocation.kind, cause: record.revocation.cause },
            ),
          ]),
      ...(record.review === null
        ? []
        : [entry(record.review.reviewedAt, 'reviewed', record.review.reviewedBy.identityId, {})]),
    ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    return BreakGlassGrantDetailSchema.parse({
      grant: record,
      siblings,
      plans,
      uses,
      deliveries: notify.deliveries.map(({ createdAt: _c, ...d }) => d),
      acknowledgements: notify.acknowledgements.map(({ kind: _k, ...a }) => a),
      timeline: await withLabels(q, timeline.slice(0, 1000)),
      observedAt: record.observedAt,
    })
  }

  /**
   * The active-grant summary of a target (REST and MCP target reads): how many grants can be used
   * now (one still in its objection window is not counted), until when, which rules; never a
   * reason, never who.
   */
  async targetSummary(q: Queryable, targetId: string): Promise<BreakGlassTargetSummary> {
    const { rows } = await q.query(
      'application.breakglass.target_summary',
      `SELECT count(*)::int AS n,
              to_char(max(expires_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS until,
              coalesce(jsonb_agg(DISTINCT r) FILTER (WHERE r IS NOT NULL), '[]'::jsonb) AS rules,
              to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now
         FROM breakglass.grants g LEFT JOIN LATERAL unnest(g.rules) r ON true
        WHERE g.target_id = $1 AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
          AND (g.max_uses IS NULL OR g.uses < g.max_uses)
          AND ${WINDOW_OPEN('g')}`,
      [targetId],
    )
    const row = rows[0]
    const rules = row?.json('rules')
    return {
      activeGrants: row?.int('n') ?? 0,
      until: row?.textOrNull('until') ?? null,
      rules: Array.isArray(rules) ? rules.filter((r): r is string => typeof r === 'string') : [],
      observedAt: row?.text('now') ?? new Date(this.#h.clock.nowMs()).toISOString(),
    }
  }

  // ----- review -----

  /**
   * `breakglass.review` (Wave 8): the post-incident review of a grant that
   * is no longer active, by an owner or admin re-authenticated within 300
   * seconds in the Web App (the central engine enforces both). Written once
   * into the review columns of the frozen bundle (a second review, also a
   * concurrent one, is `CONFLICT`; so is a review of a grant that can still
   * be used, or one whose operations have not finished), with the audit event
   * `breakglass.reviewed` in the same transaction. A v2 grant is reviewed by
   * someone other than its activator when another owner or admin exists
   * (`BREAK_GLASS_REVIEW_NOT_INDEPENDENT`, break-glass.md §8.4). The audit
   * event binds the note by its SHA-256 and length and does not copy its text.
   */
  async review(
    caller: CallerLike,
    grantId: string,
    request: { readonly note: string },
  ): Promise<BreakGlassGrantRecord> {
    await this.#h.authorize(this.#h.store, 'breakglass.review', caller, INSTALLATION)
    const actor = this.#h.planActor(caller)
    const reviewerId = this.#h.identityOf(caller)
    return this.#h.store.transaction('application.breakglass.review', async (tx) => {
      await this.#h.authorize(tx, 'breakglass.review', caller, INSTALLATION)
      // The reviewer's identity row before the grant row the review updates (REV-BG R10-1): a
      // sign-out of the reviewer holds it for update and then revokes that person's grants.
      const reviewHold = await holdRows(tx, { identities: [reviewerId] })
      const before = await readBreakGlassRecord(tx, grantId)
      if (before === undefined) throw new AuthError('NOT_FOUND')
      if (before.independentReviewRequired && before.activatedBy.identityId === reviewerId) {
        throw new RegistryError('BREAK_GLASS_REVIEW_NOT_INDEPENDENT')
      }
      if ((await usesOfGrant(tx, grantId)).some((u) => !TERMINAL.has(u.operation.state))) {
        throw new AuthError('CONFLICT')
      }
      const outcome = await reviewBreakGlassGrant(tx, reviewHold, {
        grantId,
        reviewerId,
        note: request.note,
      })
      if (outcome === 'not_found') throw new AuthError('NOT_FOUND')
      if (outcome !== 'reviewed') throw new AuthError('CONFLICT')
      const record = await readBreakGlassRecord(tx, grantId)
      if (record === undefined) throw new AuthError('NOT_FOUND')
      await appendAuditEvent(
        tx,
        {
          action: 'breakglass.reviewed',
          phase: 'completed',
          actor: {
            kind: 'human',
            identityId: reviewerId,
            label: actor.label as never,
            reauthAt: actor.reauthAt,
          },
          client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
          subject: {
            targetId: record.target.targetId,
            targetPath: record.target.path,
            tier: record.target.tier,
          } as never,
          changes: {
            grantId,
            grantState: record.state,
            activatedBy: record.activatedBy.identityId,
            selfReviewed: record.activatedBy.identityId === reviewerId,
            noteLength: [...request.note].length,
            noteSha256: sha256Text(request.note),
          },
          result: { status: 'succeeded' },
        },
        { clock: this.#h.clock },
      )
      return BreakGlassGrantRecordSchema.parse(record)
    })
  }

  // ----- the in-product inbox -----

  async notifications(
    caller: CallerLike,
    query: { readonly state?: 'unacknowledged' | 'all' | undefined } & PageRequest,
  ): Promise<NotificationList> {
    await this.#h.authorize(this.#h.store, 'me.notifications.list', caller, INSTALLATION)
    const page = await listInbox(this.#h.store, this.#h.identityOf(caller), {
      state: query.state ?? 'unacknowledged',
      after: decodeCursor(query.cursor),
      limit: query.limit,
    })
    const last = page.items.at(-1)?.notificationId ?? null
    return NotificationListSchema.parse({
      items: page.items,
      unacknowledged: page.unacknowledged,
      nextCursor: page.more && last !== null ? encodeCursor(last) : null,
      source: 'live',
      observedAt: page.observedAt,
    })
  }

  async acknowledge(caller: CallerLike, notificationId: string) {
    await this.#h.authorize(this.#h.store, 'me.notifications.acknowledge', caller, INSTALLATION)
    const identityId = this.#h.identityOf(caller)
    const actor = this.#h.planActor(caller)
    return this.#h.store.transaction('application.notifications.acknowledge', async (tx) => {
      const result = await acknowledgeNotification(tx, identityId, notificationId)
      if (result === undefined) throw new AuthError('NOT_FOUND')
      if (result.outcome === 'acknowledged') {
        await appendAuditEvent(
          tx,
          {
            action: 'notification.acknowledged',
            phase: 'completed',
            actor: {
              kind: 'human',
              identityId,
              label: actor.label as never,
              reauthAt: actor.reauthAt,
            },
            client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
            changes: {
              notificationId,
              kind: result.item.kind,
              grantId: result.item.subject.grantId,
              activationId: result.item.subject.activationId,
            },
            result: { status: 'succeeded' },
          },
          { clock: this.#h.clock },
        )
      }
      return NotificationSchema.parse(result.item)
    })
  }

  // ----- channels of the outbox -----

  async channels(caller: CallerLike): Promise<NotificationChannelList> {
    await this.#h.authorize(this.#h.store, 'notify.channel.list', caller, INSTALLATION)
    const { items, observedAt } = await listChannels(this.#h.store)
    return NotificationChannelListSchema.parse({
      items,
      enabledExternal:
        items.filter((c) => c.state === 'enabled').length +
        (this.#d.notifier.channel === undefined ? 0 : 1),
      source: 'live',
      observedAt,
    })
  }

  planChannel(
    caller: CallerLike,
    body: { readonly name: string; readonly webhookEndpoint: string; readonly secret: string },
    idempotency?: Idempotency,
  ): Promise<PlanView> {
    const context = this.#h.services?.plans
    if (context === undefined) throw new RegistryError('INTERNAL')
    return this.#h.plan(
      caller,
      'notify.channel.create.plan',
      idempotency,
      async () => INSTALLATION,
      (tx, actor) => planChannelCreate(tx, context, this.#h.keyring as never, actor, body),
    )
  }

  planChannelChange(
    caller: CallerLike,
    channelId: string,
    body: {
      readonly state?: 'enabled' | 'disabled' | undefined
      readonly webhookEndpoint?: string | undefined
      readonly secret?: string | undefined
    },
    idempotency?: Idempotency,
  ): Promise<PlanView> {
    const context = this.#h.services?.plans
    if (context === undefined) throw new RegistryError('INTERNAL')
    return this.#h.plan(
      caller,
      'notify.channel.change.plan',
      idempotency,
      async () => INSTALLATION,
      (tx, actor): Promise<PlanRecord> =>
        planChannelChange(tx, context, this.#h.keyring as never, actor, channelId, body),
    )
  }
}

const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'verification_failed', 'superseded'])

/** The facts the activation rules read (packages/policy catalog/breakglass.ts), at the DB clock. */
async function activationContent(
  tx: Tx,
  input: {
    readonly identityId: string
    readonly targetIds: readonly string[]
    readonly riskTier: BreakGlassRiskTier
    readonly durationMinutes: number
    readonly maxUses: number
    readonly enabledChannels: number
    readonly degradedAcknowledged: boolean
  },
): Promise<JsonObject> {
  const active = await tx.query(
    'application.breakglass.facts_active',
    `SELECT grant_id, target_id FROM breakglass.grants
      WHERE identity_id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
        AND (max_uses IS NULL OR uses < max_uses)
      ORDER BY grant_id`,
    [input.identityId],
  )
  // A grant that somebody else stopped before it could be used does not count: objections would
  // otherwise use up the day's activations and lock the person out of every other grant.
  const rate = await tx.query(
    'application.breakglass.facts_rate',
    `SELECT count(DISTINCT coalesce(ga.activation_id, g.grant_id))::int AS n
       FROM breakglass.grants g LEFT JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
      WHERE g.identity_id = $1 AND g.created_at > clock_timestamp() - interval '24 hours'
        AND NOT EXISTS (
          SELECT FROM breakglass.revocations r
           WHERE r.grant_id = g.grant_id AND r.kind IN ('owner', 'admin')
             AND r.revoked_by <> g.identity_id
             AND g.revoked_at < breakglass.usable_from(g.grant_id))`,
    [input.identityId],
  )
  const minutes = await tx.query(
    'application.breakglass.facts_minutes',
    `SELECT coalesce(max(m), 0)::int AS m FROM (
       SELECT t AS target_id, coalesce(sum(greatest(ceil(extract(epoch FROM
                LEAST(g.expires_at, coalesce(g.revoked_at, g.expires_at), clock_timestamp())
                - coalesce(breakglass.usable_from(g.grant_id), g.created_at)) / 60), 0)), 0) AS m
         FROM unnest($1::text[]) t
         LEFT JOIN breakglass.grants g ON g.target_id = t
              AND g.created_at > clock_timestamp() - interval '24 hours'
        GROUP BY t) x`,
    [input.targetIds],
  )
  const ended = await tx.query(
    'application.breakglass.facts_unreviewed',
    `SELECT g.grant_id,
            floor(extract(epoch FROM clock_timestamp() - CASE
              WHEN g.revoked_at IS NOT NULL THEN LEAST(g.revoked_at, g.expires_at)
              WHEN g.expires_at <= clock_timestamp() THEN g.expires_at
              ELSE coalesce((SELECT max(u.used_at) FROM breakglass.uses u WHERE u.grant_id = g.grant_id), g.created_at)
            END) / 86400)::int AS days
       FROM breakglass.grants g
      WHERE g.identity_id = $1 AND g.reviewed_at IS NULL
        AND (g.revoked_at IS NOT NULL OR g.expires_at <= clock_timestamp()
             OR (g.max_uses IS NOT NULL AND g.uses >= g.max_uses))
      ORDER BY g.grant_id LIMIT 64`,
    [input.identityId],
  )
  return {
    riskTier: input.riskTier,
    durationMinutes: input.durationMinutes,
    maxUses: input.maxUses,
    targetIds: [...input.targetIds],
    activeGrants: active.rows.map((r) => ({
      grantId: r.text('grant_id'),
      targetId: r.text('target_id'),
    })),
    activationsLast24h: rate.rows[0]?.int('n') ?? 0,
    grantMinutesLast24h: (minutes.rows[0]?.int('m') ?? 0) + input.durationMinutes,
    unreviewedEnded: ended.rows.map((r) => ({
      grantId: r.text('grant_id'),
      endedDaysAgo: r.int('days'),
    })),
    enabledChannels: input.enabledChannels,
    degradedAcknowledged: input.degradedAcknowledged,
  }
}

/** The addresses of the recipients for the e-mail path (OD-21). */
async function emailRecipients(
  tx: Tx,
  identityIds: readonly string[],
): Promise<{ identityId: IdentityId; email: string | null }[]> {
  const { rows } = await tx.query(
    'application.breakglass.recipients',
    `SELECT identity_id, email FROM auth.identities
      WHERE state = 'active' AND identity_id = ANY($1::text[]) ORDER BY identity_id`,
    [[...identityIds]],
  )
  return rows.map((r) => ({
    identityId: r.text('identity_id') as IdentityId,
    email: r.textOrNull('email'),
  }))
}

/** A label as the contract allows it (`human #n`, `service #n`), else null. */
function personLabel(label: string | null | undefined): string | null {
  return typeof label === 'string' && /^(human|service) #[0-9]+$/.test(label) ? label : null
}

function subjectOf(
  grant: BreakGlassGrant,
  target: { readonly targetId: string; readonly path: string; readonly tier: string },
  activationId: string,
  riskTier: string,
  notificationMode: string,
  label: string | null | undefined,
): NotificationSubject {
  return {
    grantId: grant.grantId,
    activationId,
    targetId: target.targetId,
    targetPath: target.path,
    tier: target.tier,
    rules: [...grant.rules],
    expiresAt: grant.expiresAt,
    opensAt: grant.objectionWindow?.opensAt ?? null,
    // UXT-4 N6: the activator's display label (human #n), as the audit names them.
    activatedBy: { identityId: grant.identityId, label: personLabel(label) },
    riskTier,
    notificationMode,
  }
}

function recordSubject(
  record: BreakGlassGrantRecord | Awaited<ReturnType<typeof readBreakGlassRecord>>,
): NotificationSubject {
  const r = record as BreakGlassGrantRecord
  return {
    grantId: r.grantId,
    activationId: r.activation?.activationId ?? null,
    targetId: r.target.targetId,
    targetPath: r.target.path,
    tier: r.target.tier,
    rules: [...r.rules],
    expiresAt: r.expiresAt,
    opensAt: opensAtOf(r),
    activatedBy: { identityId: r.activatedBy.identityId, label: r.activatedBy.label ?? null },
    riskTier: r.activation?.riskTier ?? null,
    notificationMode: r.activation?.notificationMode ?? null,
  }
}

/** The page of a grant, where an owner reads it and objects (revokes) or releases it. */
function grantUrl(origin: string, grant: { readonly grantId: string }): string {
  return `${origin}/settings/break-glass/${grant.grantId}`
}

/**
 * The signed webhook body (break-glass.md §8.2): the event, the grants with their targets and
 * ends, the rules, the tier and notification mode, the activator's pseudonymous label and the
 * installation URL. A grant with an objection window also says from when it can be used
 * (`opensAt`) and, until it is revoked, where another owner objects (`objectUrl`, its page). Never
 * the reason, a note or a secret.
 */
export function webhookPayload(
  origin: string,
  input: {
    readonly activationId: string | null
    readonly grants: readonly {
      grantId: string
      targetId: string
      targetPath: string | null
      tier: string | null
      expiresAt: string
      opensAt: string | null
    }[]
    readonly rules: readonly string[]
    readonly riskTier: string | null
    readonly notificationMode: string | null
    readonly activatedBy: string | null
    readonly incidentRef: string | null
    readonly revocation?: { readonly kind: string; readonly cause: string }
  },
): JsonObject {
  return {
    schema: 'exponetdb.notification/v1',
    installationUrl: origin,
    activationId: input.activationId,
    grants: input.grants.map((g) => ({
      ...g,
      ...(g.opensAt === null ? {} : { objectUrl: grantUrl(origin, g) }),
    })),
    rules: [...input.rules],
    riskTier: input.riskTier,
    notificationMode: input.notificationMode,
    activatedBy: input.activatedBy === null ? null : { label: input.activatedBy },
    incidentRef: input.incidentRef,
    ...(input.revocation === undefined ? {} : { revocation: { ...input.revocation } }),
    reviewUrl: `${origin}/settings/break-glass`,
  }
}

/**
 * The timeline's people with their display labels (UXT-4 N6): `human #n`, the audit's rule, read
 * once for every person the timeline names.
 */
async function withLabels(
  q: Queryable,
  timeline: readonly BreakGlassTimelineEntry[],
): Promise<BreakGlassTimelineEntry[]> {
  const ids = [...new Set(timeline.flatMap((e) => (e.actor === null ? [] : [e.actor.identityId])))]
  if (ids.length === 0) return [...timeline]
  const { rows } = await q.query(
    'application.breakglass.labels',
    `SELECT identity_id, kind || ' #' || label_number AS label FROM auth.identities
      WHERE identity_id = ANY ($1::text[]) AND kind IN ('human', 'service')`,
    [ids],
  )
  const labels = new Map(rows.map((r) => [r.text('identity_id'), r.text('label')]))
  return timeline.map((e) =>
    e.actor === null
      ? e
      : { ...e, actor: { ...e.actor, label: labels.get(e.actor.identityId) ?? null } },
  )
}

function entry(
  at: string,
  kind: BreakGlassTimelineEntry['kind'],
  identityId: string | null,
  detail: Record<string, string | number | boolean | null>,
  planId: string | null = null,
  operationId: string | null = null,
): BreakGlassTimelineEntry {
  return {
    at,
    kind,
    actor: identityId === null ? null : ({ identityId } as BreakGlassTimelineEntry['actor']),
    planId: planId as BreakGlassTimelineEntry['planId'],
    operationId: operationId as BreakGlassTimelineEntry['operationId'],
    detail,
  }
}

/** Scalar members of an event detail, bounded. */
function flat(detail: JsonObject): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {}
  for (const [k, v] of Object.entries(detail).slice(0, 16)) {
    if (typeof v === 'string') out[k] = v.slice(0, 256)
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v
  }
  return out
}

/** Audit change values are strings of at most 256 characters, ints, booleans and arrays. */
function boundedDetails(details: JsonObject): JsonObject {
  const out: Record<string, JsonObject[string]> = {}
  for (const [k, v] of Object.entries(details)) {
    if (typeof v === 'string') out[k] = v.slice(0, 256)
    else if (typeof v === 'number' && Number.isSafeInteger(v)) out[k] = v
    else if (typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string').slice(0, 32)
  }
  return out
}

/** `sha256:` and the hex digest of a text's UTF-8 bytes (an audit binding without the text). */
function sha256Text(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

/** A refusal as the activation would answer it, with the catalog's remediation. */
function refusal(code: ErrorCode, details?: JsonObject) {
  const remediation = errorDefinition(code).remediation
  return {
    code,
    ...(details === undefined ? {} : { details }),
    ...(remediation === undefined ? {} : { remediation }),
  }
}

function overridableIds(registry: {
  rulesFor(kind: string): readonly { id: string; overridableByBreakGlass: boolean }[]
}): string[] {
  const ids = new Set<string>()
  for (const kind of ['migration.apply', 'connections.terminate', 'connections.cancel']) {
    for (const r of registry.rulesFor(kind)) if (r.overridableByBreakGlass) ids.add(r.id)
  }
  return [...ids].sort()
}

/** The overridable rules that failed (or were unknown) in a stored plan's decision. */
function failedOverridable(plan: PlanRecord): string[] {
  const policy = plan.body['policy']
  const rules =
    policy !== null && typeof policy === 'object' && !Array.isArray(policy)
      ? (policy as JsonObject)['rules']
      : undefined
  if (!Array.isArray(rules)) return []
  return rules
    .filter(
      (r): r is JsonObject =>
        r !== null &&
        typeof r === 'object' &&
        !Array.isArray(r) &&
        (r as JsonObject)['overridableByBreakGlass'] === true &&
        ((r as JsonObject)['result'] === 'fail' || (r as JsonObject)['result'] === 'unknown'),
    )
    .map((r) => String(r['id']))
    .sort()
}

function planContent(plan: PlanRecord): JsonObject | undefined {
  const c = plan.body['content']
  return c !== null && typeof c === 'object' && !Array.isArray(c) ? (c as JsonObject) : undefined
}

/** The migration ids a migration plan names, for planning the same bundles again. */
function planMigrationIds(plan: PlanRecord): string[] {
  const migrations = planContent(plan)?.['migrations']
  if (!Array.isArray(migrations)) return []
  return migrations
    .map((m) =>
      m !== null && typeof m === 'object' && !Array.isArray(m)
        ? (m as JsonObject)['migrationId']
        : undefined,
    )
    .filter((id): id is string => typeof id === 'string')
}

function planDefaults(plan: PlanRecord): JsonObject | undefined {
  const d = planContent(plan)?.['defaults']
  return d !== null && typeof d === 'object' && !Array.isArray(d) ? (d as JsonObject) : undefined
}

/**
 * The digest a CLI step-up of an activation is bound to (REV-BG F-3): the resolved targets, the
 * rules, the effective duration and uses, the incident reference, the based-on plan, the degraded
 * acknowledgement and the reason by its digest, as JCS with a version tag. An activation whose
 * content differs from what the person confirmed finds no matching receipt.
 */
export function activationDigest(
  targetIds: readonly string[],
  request: BreakGlassActivation,
): string {
  const bytes = canonicalBytes({
    v: 'exponetdb/breakglass-activation/v1',
    targets: [...new Set(targetIds)].sort(),
    rules: [...new Set(request.rules)].sort(),
    durationMinutes: request.durationMinutes ?? DEFAULT_MINUTES,
    maxUses: request.maxUses ?? DEFAULT_USES,
    incidentRef: request.incidentRef ?? null,
    basedOnPlanId: request.basedOnPlanId ?? null,
    degraded: request.acknowledgeDegradedNotification === true,
    reasonSha256: sha256Text(request.reason),
  })
  if (!bytes.ok) throw new AuthError('INTERNAL')
  return `sha256:${createHash('sha256').update(bytes.value).digest('hex')}`
}

/** What the confirmation page shows of an activation (never the reason). */
export function activationSummary(
  targets: readonly { readonly targetId: string; readonly path: string; readonly tier: string }[],
  request: BreakGlassActivation,
): Record<string, unknown> {
  return {
    targets: targets.map((t) => ({ targetId: t.targetId, path: t.path, tier: t.tier })),
    rules: [...new Set(request.rules)].sort(),
    durationMinutes: request.durationMinutes ?? DEFAULT_MINUTES,
    maxUses: request.maxUses ?? DEFAULT_USES,
    incidentRef: request.incidentRef ?? null,
    basedOnPlanId: request.basedOnPlanId ?? null,
    degraded: request.acknowledgeDegradedNotification === true,
    reasonLength: [...request.reason].length,
  }
}

/**
 * Locks the person's owner bindings, the identity and the credential of the request (the Web App
 * session or the CLI's OAuth grant), for share, in the order the erase and sign-out paths take
 * them, and answers whether the person is still an active owner and the credential still live
 * (REV-BG F-1, N-2): an access change, a sign-out everywhere, a recovery or a grant revocation
 * either waits for this transaction and then sees (and revokes) its grants, or commits first and
 * this activation refuses. Any other principal is refused.
 */
/** Seconds a Web App activation proof stays usable (the reauthentication window of the action). */
const WEB_PROOF_SECONDS = 300

/**
 * Locks the newest unused proof of a session bound to an activation digest and made within the
 * window, on the database clock; undefined when there is none.
 */
async function claimWebProof(
  tx: Tx,
  sessionId: string,
  digest: string,
): Promise<string | undefined> {
  const { rows } = await tx.query(
    'application.breakglass.claim_proof',
    `SELECT p.reauth_event_id FROM breakglass.activation_proofs p
      WHERE p.session_id = $1 AND p.digest = $2 AND p.used_at IS NULL
        AND p.created_at > clock_timestamp() - make_interval(secs => $3)
      ORDER BY p.created_at DESC LIMIT 1 FOR UPDATE`,
    [sessionId, digest, WEB_PROOF_SECONDS],
  )
  return rows[0]?.text('reauth_event_id')
}

/** The person's sign-out epoch as committed now (0 before the first sign-out), as text. */
async function readSignoutEpoch(q: Queryable, identityId: string): Promise<string> {
  const { rows } = await q.query(
    'application.breakglass.signout_epoch',
    `SELECT coalesce((SELECT epoch FROM breakglass.signout_epochs WHERE identity_id = $1), 0)::text AS epoch`,
    [identityId],
  )
  const epoch = rows[0]?.text('epoch')
  if (epoch === undefined) throw new RegistryError('INTERNAL')
  return epoch
}

async function lockActiveOwner(
  tx: Tx,
  credential: { readonly session: string | null; readonly grant: string | null },
  identityId: string,
  signoutEpoch: string,
): Promise<boolean> {
  const { session, grant } = credential
  if ((session === null) === (grant === null)) {
    return false
  }
  // The bundle's function takes the locks: serve holds no lock right on access rows itself.
  const { rows } = await tx.query(
    'application.breakglass.lock_active_owner',
    'SELECT breakglass.lock_active_owner($1, $2, $3, $4::bigint) AS ok',
    [identityId, session, grant, signoutEpoch],
  )
  return rows[0]?.bool('ok') === true
}
