import { ApiError } from '../../lib/api/errors.ts'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { inlineName } from '../consent/inline-name.ts'
import type { Availability, GrantDetail, GrantRecord, InProductNotification } from './keys.ts'

/**
 * The pure rules of the break-glass screens (maturation BG-UI): what each
 * overridable rule protects, what the availability read means for the
 * person (activate, activate in degraded mode, re-plan under a grant they
 * hold, or not available with the reasons and what to do), the input rules
 * of the activation (the contract's: reason 20 to 2,000 characters,
 * incident reference grammar, duration and uses within the caps), and the
 * review checklist built from the grant's record. The server decides every
 * request again; nothing here allows anything.
 */

export const REASON_MIN = 20
export const REASON_MAX = 2000
export const REVOKE_REASON_MAX = 500
export const MAX_TARGETS = 5
export const INCIDENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,63}$/
export const GRANT_ID_PATTERN = /^bgl_[0-9A-HJKMNP-TV-Z]{26}$/
export const PLAN_ID_PATTERN = /^pln_[0-9A-HJKMNP-TV-Z]{26}$/
export const TARGET_ID_PATTERN = /^tgt_[0-9A-HJKMNP-TV-Z]{26}$/

export type RiskTier = 'elevated' | 'high' | 'critical'

const RULE_KEYS: Readonly<Record<string, MessageKey>> = {
  'migration.staging-evidence': 'breakGlass.rule.migration.staging-evidence',
  'migration.staging-verify-digest': 'breakGlass.rule.migration.staging-verify-digest',
  'migration.dependencies-verified': 'breakGlass.rule.migration.dependencies-verified',
  'migration.destructive-backup': 'breakGlass.rule.migration.destructive-backup',
  'connections.replication-protect': 'breakGlass.rule.connections.replication-protect',
}

/** What a rule protects, in one sentence. */
export function ruleProtects(id: string): string {
  const key = Object.hasOwn(RULE_KEYS, id) ? RULE_KEYS[id] : undefined
  return t(key ?? 'breakGlass.rule.unknown')
}

export function riskLabel(tier: string | null | undefined): string | undefined {
  switch (tier) {
    case 'elevated':
      return t('breakGlass.risk.elevated')
    case 'high':
      return t('breakGlass.risk.high')
    case 'critical':
      return t('breakGlass.risk.critical')
    default:
      return undefined
  }
}

const RISK_ORDER: readonly RiskTier[] = ['elevated', 'high', 'critical']

/** The highest risk tier of the rules (the grant's tier), or null for none. */
export function highestRisk(tiers: readonly (string | null)[]): RiskTier | null {
  let best = -1
  for (const tier of tiers) {
    const at = RISK_ORDER.indexOf(tier as RiskTier)
    // A rule whose tier is not known counts as critical (fails closed).
    best = Math.max(best, at === -1 ? 2 : at)
  }
  return best === -1 ? null : (RISK_ORDER[best] ?? null)
}

export function modeLabel(mode: string | null | undefined): string {
  return mode === 'external'
    ? t('breakGlass.mode.external')
    : mode === 'degraded_acknowledged'
      ? t('breakGlass.mode.degraded_acknowledged')
      : (mode ?? '')
}

// ----- refusals -----

export interface RefusalView {
  readonly code: string
  readonly text: string
  readonly fix: string
}

function list(value: unknown): string {
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string').join(', ') : ''
}

function limitText(details: Readonly<Record<string, unknown>>): string {
  const limit = typeof details['limit'] === 'string' ? details['limit'] : ''
  const max = typeof details['max'] === 'number' ? details['max'] : '?'
  switch (limit) {
    case 'activations_per_day':
    case 'grant_minutes_per_target':
    case 'tier_duration':
    case 'tier_uses':
    case 'degraded_duration':
    case 'degraded_uses':
      return t(`breakGlass.limit.${limit}`, { max })
    default:
      return t('breakGlass.limit.other', { limit, max })
  }
}

/**
 * A refusal (of the availability read or of an activation) as one sentence
 * and what to do. `acknowledgeable` says the degraded mode is allowed and
 * only the acknowledgement is missing.
 */
export function refusalView(code: string, details: unknown, remediation?: string): RefusalView {
  const d =
    typeof details === 'object' && details !== null
      ? (details as Readonly<Record<string, unknown>>)
      : {}
  switch (code) {
    case 'PERMISSION_DENIED':
    case 'BREAK_GLASS_UNAVAILABLE':
    case 'REAUTH_REQUIRED':
    case 'POLICY_DENIED':
      return {
        code,
        text: t(`breakGlass.refusal.${code}`),
        fix: t(`breakGlass.refusal.${code}.fix`),
      }
    case 'BREAK_GLASS_RULE_NOT_APPLICABLE':
      return {
        code,
        text: t('breakGlass.refusal.BREAK_GLASS_RULE_NOT_APPLICABLE', { rules: list(d['rules']) }),
        fix: t('breakGlass.refusal.BREAK_GLASS_RULE_NOT_APPLICABLE.fix'),
      }
    case 'BREAK_GLASS_ALREADY_ACTIVE':
      return {
        code,
        text: t('breakGlass.refusal.BREAK_GLASS_ALREADY_ACTIVE', { grants: list(d['grantIds']) }),
        fix: t('breakGlass.refusal.BREAK_GLASS_ALREADY_ACTIVE.fix'),
      }
    case 'BREAK_GLASS_REVIEW_OVERDUE':
      return {
        code,
        text: t('breakGlass.refusal.BREAK_GLASS_REVIEW_OVERDUE', { grants: list(d['grantIds']) }),
        fix: t('breakGlass.refusal.BREAK_GLASS_REVIEW_OVERDUE.fix'),
      }
    case 'BREAK_GLASS_LIMIT_REACHED':
      return {
        code,
        text: t('breakGlass.refusal.BREAK_GLASS_LIMIT_REACHED', { limit: limitText(d) }),
        fix: t('breakGlass.refusal.BREAK_GLASS_LIMIT_REACHED.fix'),
      }
    case 'BREAK_GLASS_NOTIFICATION_DEGRADED':
      return {
        code,
        text:
          d['degradedAllowed'] === false
            ? t('breakGlass.refusal.BREAK_GLASS_NOTIFICATION_DEGRADED')
            : t('breakGlass.refusal.BREAK_GLASS_NOTIFICATION_DEGRADED.ack'),
        fix: t('breakGlass.refusal.BREAK_GLASS_NOTIFICATION_DEGRADED.fix'),
      }
    default:
      return {
        code,
        text: t('breakGlass.refusal.other', { code }),
        fix: remediation ?? t('breakGlass.refusal.other.fix'),
      }
  }
}

/** A failed activation as a refusal (code, sentence, what to do); `undefined` for other failures. */
export function refusalOfError(error: unknown): RefusalView | undefined {
  if (!(error instanceof ApiError)) return undefined
  if (
    !error.code.startsWith('BREAK_GLASS_') &&
    error.code !== 'PERMISSION_DENIED' &&
    error.code !== 'POLICY_DENIED'
  ) {
    return undefined
  }
  return refusalView(error.code, error.details)
}

// ----- what the availability means -----

export type AvailabilityStatus =
  | {
      readonly kind: 'usable'
      readonly grantId: string
      readonly expiresAt: string
      readonly usesLeft: number | null
    }
  | { readonly kind: 'available'; readonly degraded: false }
  | { readonly kind: 'available'; readonly degraded: true }
  | { readonly kind: 'required' }
  | { readonly kind: 'unavailable'; readonly refusals: readonly RefusalView[] }

/**
 * What the person can do now. A grant they hold that names every rule
 * comes first (re-plan under it). Then activation with an external
 * channel, then in degraded mode (acknowledged in the dialog), then
 * "required": only the degraded mode is possible but the policy demands a
 * channel. Otherwise the refusals the server would return, without the
 * acknowledgement step itself (it is not a reason, it is a checkbox).
 */
export function availabilityStatus(av: Availability): AvailabilityStatus {
  if (av.usableGrant !== null) {
    return {
      kind: 'usable',
      grantId: av.usableGrant.grantId,
      expiresAt: av.usableGrant.expiresAt,
      usesLeft: av.usableGrant.usesLeft,
    }
  }
  if (av.modes.external.possible) return { kind: 'available', degraded: false }
  if (av.modes.degraded.possible) return { kind: 'available', degraded: true }
  const refusals = (
    av.notification.enabledChannels > 0 ? av.modes.external.refusals : av.modes.degraded.refusals
  ).map((r) => refusalView(r.code, r.details, r.remediation))
  if (refusals.length === 0 && av.rules.every((rule) => !rule.overridable || !rule.applicable)) {
    return {
      kind: 'unavailable',
      refusals: [refusalView('BREAK_GLASS_UNAVAILABLE', {})],
    }
  }
  return { kind: 'unavailable', refusals }
}

/** The rules the person may choose in the dialog: overridable and applicable on the target. */
export function choosableRules(av: Availability): readonly Availability['rules'][number][] {
  return av.rules.filter((rule) => rule.overridable && rule.applicable)
}

export interface Caps {
  readonly maxMinutes: number
  readonly maxUses: number
}

/** The limits of the grant: the tier's caps, or the degraded caps when no channel is enabled. */
export function capsOf(av: Availability, degraded: boolean): Caps {
  const caps = av.caps
  // Without caps from the server, the strictest known defaults (critical, degraded).
  if (caps === null) return { maxMinutes: 30, maxUses: 3 }
  return degraded
    ? {
        maxMinutes: Math.min(caps.maxMinutes, caps.degradedMaxMinutes),
        maxUses: Math.min(caps.maxUses, caps.degradedMaxUses),
      }
    : { maxMinutes: caps.maxMinutes, maxUses: caps.maxUses }
}

/**
 * The limits for the chosen rules: the caps of their highest risk tier from the server's
 * `capsByRiskTier` (and, in degraded mode, the lower of those and the degraded caps), so an
 * elevated rule is not held to a critical rule's limits. Without per-tier caps (an older server)
 * or without a chosen rule, the caps of the strictest offered rule (`capsOf`).
 */
export function capsFor(
  av: Availability,
  risk: RiskTier | null,
  degraded: boolean,
): Caps & { readonly byTier: boolean } {
  const tiers = av.capsByRiskTier
  const tier = risk === null || tiers === undefined ? null : tiers[risk]
  if (tier === null || tier === undefined) return { ...capsOf(av, degraded), byTier: false }
  const down = degraded ? (tiers?.degraded ?? null) : null
  if (degraded && down === null) return { ...capsOf(av, degraded), byTier: false }
  return {
    maxMinutes: down === null ? tier.maxMinutes : Math.min(tier.maxMinutes, down.maxMinutes),
    maxUses: down === null ? tier.maxUses : Math.min(tier.maxUses, down.maxUses),
    byTier: true,
  }
}

const DURATIONS = [15, 30, 60, 90, 120] as const

/** The durations offered, within the cap; the cap itself is always offered. */
export function durationOptions(maxMinutes: number): readonly number[] {
  const options: number[] = DURATIONS.filter((d) => d <= maxMinutes)
  if (!options.includes(maxMinutes)) options.push(maxMinutes)
  return options.sort((a, b) => a - b)
}

/** The default duration: 30 minutes, or the cap when it is shorter. */
export function defaultDuration(maxMinutes: number): number {
  return Math.min(30, maxMinutes)
}

// ----- input checks (the contract's; the server checks again) -----

export function reasonProblem(reason: string): string | undefined {
  const length = reason.trim().length
  if (length < REASON_MIN) return t('breakGlass.activate.reason.short', { min: REASON_MIN })
  if (reason.length > REASON_MAX) return t('breakGlass.activate.reason.long', { max: REASON_MAX })
  return undefined
}

export function incidentProblem(incident: string): string | undefined {
  if (incident === '') return undefined
  return INCIDENT_PATTERN.test(incident) ? undefined : t('breakGlass.activate.incident.invalid')
}

export function usesProblem(uses: string, max: number): string | undefined {
  const n = Number(uses)
  return /^\d+$/.test(uses) && n >= 1 && n <= max
    ? undefined
    : t('breakGlass.activate.uses.invalid', { max })
}

// ----- grants -----

export function usesOf(grant: { readonly uses: number; readonly maxUses: number | null }): string {
  return grant.maxUses === null
    ? t('breakGlass.banner.mineUnlimited', { uses: grant.uses })
    : t('breakGlass.banner.mineUses', { uses: grant.uses, max: grant.maxUses })
}

/** A person as the break-glass reads name them: `identityId` with the audit's label when sent. */
export interface PersonRef {
  readonly identityId: string
  readonly label?: string | null | undefined
}

/** The audit's pseudonym ("human #1", UXT-4 N6): exactly that shape, nothing else from the server. */
const PERSON_LABEL = /^(human|service) #[0-9]{1,12}$/

/**
 * A person in words (UXT-4 N6): "You" for the viewer, else the audit's label ("human #1") that
 * the audit page and the server use, and only when the server sent none the raw identity id.
 */
export function personText(person: PersonRef | null, viewer?: string): string {
  if (person === null) return t('breakGlass.someone')
  if (viewer !== undefined && person.identityId === viewer) return t('breakGlass.you')
  const label = person.label
  return typeof label === 'string' && PERSON_LABEL.test(label) ? label : person.identityId
}

export function grantPath(grantId: string): string | undefined {
  return GRANT_ID_PATTERN.test(grantId) ? `/settings/break-glass/${grantId}` : undefined
}

/** `/settings/break-glass?target=…&plan=…`: where an activation starts (the server's `activateUrl`). */
export function activatePath(target: string, plan?: string): string {
  const search = new URLSearchParams({ target })
  if (plan !== undefined) search.set('plan', plan)
  return `/settings/break-glass?${search.toString()}`
}

export function reviewStateText(grant: GrantRecord): string {
  switch (grant.reviewState) {
    case 'pending':
      return t('breakGlass.reviewState.pending')
    case 'due':
      return t('breakGlass.reviewState.due')
    case 'overdue':
      return t('breakGlass.reviewState.overdue', { at: grant.reviewOverdueAt ?? '' })
    case 'done':
      return t('breakGlass.reviewState.done')
    default:
      return grant.review === null
        ? t('breakGlass.list.review.open')
        : t('breakGlass.reviewState.done')
  }
}

// ----- the review checklist -----

export interface CheckItem {
  readonly id: string
  readonly ok: boolean | null
  readonly text: string
}

const TERMINAL = new Set(['succeeded', 'failed', 'verification_failed', 'canceled', 'rejected'])

/** The checklist of a review, from the grant's record only (never from the reason). */
export function reviewChecklist(detail: GrantDetail): readonly CheckItem[] {
  const { grant, uses, deliveries, acknowledgements } = detail
  const items: CheckItem[] = []
  const ended = grant.state !== 'active'
  items.push({
    id: 'ended',
    ok: ended,
    text: ended ? t('breakGlass.review.check.ended') : t('breakGlass.review.check.endedNo'),
  })
  const running = uses.some((use) => !TERMINAL.has(use.operation.state))
  items.push({
    id: 'running',
    ok: !running,
    text: running ? t('breakGlass.review.check.runningNo') : t('breakGlass.review.check.running'),
  })
  if (uses.length === 0) {
    items.push({ id: 'outcomes', ok: true, text: t('breakGlass.review.check.outcomesNone') })
  } else {
    // The operation's verification outcome is `passed` (older wording `verified` counts too).
    const verified = uses.filter((use) =>
      ['passed', 'verified'].includes(use.operation.verificationOutcome),
    ).length
    items.push({
      id: 'outcomes',
      ok: verified === uses.length,
      text: t('breakGlass.review.check.outcomes', {
        summary: t('breakGlass.review.check.verified', { verified, total: uses.length }),
      }),
    })
  }
  if (deliveries.length === 0) {
    items.push({ id: 'deliveries', ok: null, text: t('breakGlass.review.check.deliveriesNone') })
  } else {
    const counts = new Map<string, number>()
    for (const d of deliveries) counts.set(d.status, (counts.get(d.status) ?? 0) + 1)
    items.push({
      id: 'deliveries',
      ok: deliveries.every((d) => d.status === 'sent'),
      text: t('breakGlass.review.check.deliveries', {
        summary: [...counts].map(([status, n]) => `${n} ${status}`).join(', '),
      }),
    })
  }
  items.push({
    id: 'acks',
    ok: acknowledgements.length > 0,
    text:
      acknowledgements.length === 0
        ? t('breakGlass.review.check.acksNone')
        : t('breakGlass.review.check.acks', { n: acknowledgements.length }),
  })
  const revocation = grant.revocation ?? null
  items.push({
    id: 'revocation',
    ok: null,
    text:
      revocation === null
        ? t('breakGlass.review.check.noRevocation', {
            how: t(`breakGlass.endedBy.${grant.state === 'used_up' ? 'used_up' : 'expired'}`),
          })
        : t('breakGlass.review.check.revocation', { how: revocationText(revocation) }),
  })
  if (grant.rules.some((rule) => rule.startsWith('migration.staging-'))) {
    items.push({ id: 'staging', ok: null, text: t('breakGlass.review.check.staging') })
  }
  return items
}

export function revocationText(revocation: NonNullable<GrantRecord['revocation']>): string {
  return t('breakGlass.revocation.by', {
    kind: t(`breakGlass.revocation.kind.${revocation.kind}`),
    cause: t(`breakGlass.revocation.cause.${revocation.cause}`),
  })
}

export type Independence = 'you-activated' | 'independent' | 'self-allowed'

/** Whether the viewer may record the review as far as independence goes (the server decides). */
export function independenceOf(grant: GrantRecord, viewer: string): Independence {
  if (grant.activatedBy.identityId !== viewer) return 'independent'
  return grant.independentReviewRequired === false ? 'self-allowed' : 'you-activated'
}

// ----- notifications -----

/** One sentence for an in-product notification; never a reason (the contract carries none). */
export function notificationText(
  n: InProductNotification,
  viewer: string,
  at: (iso: string) => string,
): string {
  const target = n.subject.targetPath ?? n.subject.targetId ?? '?'
  switch (n.kind) {
    case 'breakglass.activated': {
      const who = personText(n.subject.activatedBy, viewer)
      return t('breakGlass.banner.activated', {
        target,
        who,
        risk: riskLabel(n.subject.riskTier) ?? '?',
        mode: modeLabel(n.subject.notificationMode),
        until: n.subject.expiresAt === null ? '?' : at(n.subject.expiresAt),
      })
    }
    case 'breakglass.escalated':
      return t('breakGlass.banner.escalated', { target })
    case 'breakglass.revoked':
      return t('breakGlass.banner.revokedNote', { target })
    case 'breakglass.review_due':
      return t('breakGlass.banner.reviewDue', { target })
    case 'breakglass.review_overdue':
      return t('breakGlass.banner.reviewOverdue', { target })
    case 'notification.delivery_abandoned':
      return t('breakGlass.banner.abandoned')
    case 'installation.alert':
      return alertTitle(n) ?? t('alerts.unreadable')
    case 'installation.alert_resolved': {
      const title = alertTitle(n)
      return title === undefined ? t('alerts.unreadable') : t('alerts.banner.over', { title })
    }
  }
}

/** The title of an alert as plain text: hidden and direction characters by their code points. */
function alertTitle(n: InProductNotification): string | undefined {
  const title = n.subject.alert?.title
  return title === undefined ? undefined : inlineName(title, 240)
}

/** Whether a notification announces an alert that is not over as far as the list shows. */
export function isOpenAlert(n: InProductNotification): boolean {
  return n.kind === 'installation.alert'
}

/**
 * Without the announcements of alerts that are over by now: the banner never calls something
 * broken after its end arrived. Both notifications stay in the inbox.
 */
export function withoutSettledAlerts(
  items: readonly InProductNotification[],
): InProductNotification[] {
  const over = new Set(
    items.flatMap((n) =>
      n.kind === 'installation.alert_resolved' && n.subject.alert !== undefined
        ? [n.subject.alert.alertId]
        : [],
    ),
  )
  return items.filter(
    (n) => !(n.kind === 'installation.alert' && over.has(n.subject.alert?.alertId ?? '')),
  )
}

/** Notifications that are urgent enough for the banner first: activations and escalations. */
export function bannerOrder(items: readonly InProductNotification[]): InProductNotification[] {
  const weight = (n: InProductNotification): number =>
    n.kind === 'breakglass.escalated'
      ? 0
      : n.kind === 'breakglass.activated'
        ? 1
        : n.kind === 'installation.alert'
          ? n.subject.alert?.severity === 'critical'
            ? 2
            : 3
          : n.kind === 'breakglass.review_overdue'
            ? 4
            : n.kind === 'installation.alert_resolved'
              ? 6
              : 5
  return [...items].sort((a, b) => weight(a) - weight(b) || b.createdAt.localeCompare(a.createdAt))
}
