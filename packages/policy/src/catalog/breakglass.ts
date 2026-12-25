import { isJsonArray, isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import type { Rule, RuleEvaluation } from '../rules.ts'

/**
 * Break-glass activation rules (maturation BG, 2026-12; discovery report
 * break-glass.md §8.6, §8.7; decisions D-2 and D-5). They apply to the
 * `breakglass.activate` action, are evaluated by the policy engine like
 * `approval.approve`, and read only the request content, which the
 * application computes from the Control Store under the activation's lock
 * (dependency inversion: this package queries nothing). Every numeric limit
 * is a parameter; a settings change of these rules has no known direction
 * here (`lowersSafety` answers null), so it needs an owner
 * (`access.policy-safety`). Malformed content or parameters are `unknown`,
 * which denies: an activation is never allowed by default.
 *
 * The activation content:
 *
 * | Member | Meaning |
 * |---|---|
 * | `riskTier` | the highest risk tier of the named rules |
 * | `durationMinutes`, `maxUses` | what is asked for |
 * | `targetIds` | the named targets |
 * | `activeGrants` | the person's grants not yet ended: `{ grantId, targetId }` |
 * | `activationsLast24h` | the person's activations in the last 24 hours (without those somebody else stopped before use) |
 * | `grantMinutesLast24h` | per named target, the minutes of grants on it in the last 24 hours plus the asked duration (the largest) |
 * | `unreviewedEnded` | the person's ended, unreviewed grants: `{ grantId, endedDaysAgo }` |
 * | `enabledChannels` | enabled external channels (webhook, e-mail) |
 * | `degradedAcknowledged` | the person acknowledged the degraded notification mode |
 */
const ACTIVATE = ['breakglass.activate'] as const
const none = () => []

const RISK_TIERS = ['elevated', 'high', 'critical'] as const
type RiskTier = (typeof RISK_TIERS)[number]

function content(value: JsonValue | undefined): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined
}

function count(value: JsonValue | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

const UNKNOWN: RuleEvaluation = {
  result: 'unknown',
  message: 'The activation facts or the rule parameters are malformed.',
}

export const breakGlassOneActive: Rule = {
  id: 'breakglass.one-active',
  version: 1,
  description:
    'A person holds at most `maxActivePerTarget` active break-glass grants per target: use or revoke the active one.',
  appliesTo: ACTIVATE,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { maxActivePerTarget: 1 },
  requirements: none,
  checkParams: (p) => count(p['maxActivePerTarget']) !== undefined,
  evaluate({ request, params }) {
    const c = content(request.content)
    const max = count(params['maxActivePerTarget'])
    const active = c?.['activeGrants']
    const targets = c?.['targetIds']
    if (max === undefined || !isJsonArray(active) || !isJsonArray(targets)) return UNKNOWN
    const blocking: string[] = []
    for (const target of targets) {
      const onTarget = active.filter((g) => isJsonObject(g) && g['targetId'] === target)
      if (onTarget.length >= max) {
        for (const g of onTarget) {
          if (isJsonObject(g) && typeof g['grantId'] === 'string') blocking.push(g['grantId'])
        }
      }
    }
    return blocking.length === 0
      ? { result: 'pass', message: 'No active grant on the named targets.', facts: {} }
      : {
          result: 'fail',
          message: 'The person already holds an active grant on a named target.',
          facts: { limit: 'one_active', grantIds: blocking.slice(0, 5) },
          remediation: 'Use the active grant or revoke it first.',
        }
  },
}

export const breakGlassRate: Rule = {
  id: 'breakglass.rate',
  version: 1,
  description:
    'At most `activationsPerDay` activations per person in 24 hours and `grantMinutesPerTargetPerDay` grant minutes per target in 24 hours.',
  appliesTo: ACTIVATE,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { activationsPerDay: 4, grantMinutesPerTargetPerDay: 360 },
  requirements: none,
  checkParams: (p) =>
    count(p['activationsPerDay']) !== undefined &&
    count(p['grantMinutesPerTargetPerDay']) !== undefined,
  evaluate({ request, params }) {
    const c = content(request.content)
    const perDay = count(params['activationsPerDay'])
    const minutes = count(params['grantMinutesPerTargetPerDay'])
    const done = count(c?.['activationsLast24h'])
    const used = count(c?.['grantMinutesLast24h'])
    if (perDay === undefined || minutes === undefined || done === undefined || used === undefined) {
      return UNKNOWN
    }
    if (done >= perDay) {
      return {
        result: 'fail',
        message: 'The person reached the activations allowed in 24 hours.',
        facts: { limit: 'activations_per_day', max: perDay, activationsLast24h: done },
      }
    }
    if (used > minutes) {
      return {
        result: 'fail',
        message: 'The grant time on a named target in 24 hours would exceed the limit.',
        facts: { limit: 'grant_minutes_per_target', max: minutes, grantMinutesLast24h: used },
      }
    }
    return {
      result: 'pass',
      message: 'Within the activation rate.',
      facts: { activationsLast24h: done, grantMinutesLast24h: used },
    }
  },
}

export const breakGlassReviewBacklog: Rule = {
  id: 'breakglass.review-backlog',
  version: 1,
  description:
    'A person whose own ended grants are unreviewed `overdueAfterDays` after they ended cannot activate again.',
  appliesTo: ACTIVATE,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { overdueAfterDays: 7 },
  requirements: none,
  checkParams: (p) => {
    const d = count(p['overdueAfterDays'])
    return d !== undefined && d >= 1 && d <= 90
  },
  evaluate({ request, params }) {
    const c = content(request.content)
    const days = count(params['overdueAfterDays'])
    const ended = c?.['unreviewedEnded']
    if (days === undefined || !isJsonArray(ended)) return UNKNOWN
    const overdue = ended
      .filter(
        (g) =>
          isJsonObject(g) &&
          typeof g['grantId'] === 'string' &&
          typeof g['endedDaysAgo'] === 'number' &&
          g['endedDaysAgo'] >= days,
      )
      .map((g) => (isJsonObject(g) ? String(g['grantId']) : ''))
    return overdue.length === 0
      ? { result: 'pass', message: 'No overdue review.', facts: { overdueAfterDays: days } }
      : {
          result: 'fail',
          message: 'Reviews of earlier grants of this person are overdue.',
          facts: { limit: 'review_overdue', grantIds: overdue.slice(0, 32) },
        }
  },
}

export const breakGlassNotificationMinimum: Rule = {
  id: 'breakglass.notification-minimum',
  version: 1,
  description:
    'An activation needs an enabled external notification channel, or, when `degradedAllowed`, the explicit acknowledgement that only the in-product notification tells the owners (decision D-2).',
  appliesTo: ACTIVATE,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { degradedAllowed: true },
  requirements: none,
  checkParams: (p) => typeof p['degradedAllowed'] === 'boolean',
  evaluate({ request, params }) {
    const c = content(request.content)
    const channels = count(c?.['enabledChannels'])
    const acknowledged = c?.['degradedAcknowledged']
    const allowed = params['degradedAllowed']
    if (
      channels === undefined ||
      typeof acknowledged !== 'boolean' ||
      typeof allowed !== 'boolean'
    ) {
      return UNKNOWN
    }
    if (channels > 0) {
      return {
        result: 'pass',
        message: 'An external channel is enabled.',
        facts: { enabledChannels: channels },
      }
    }
    return allowed && acknowledged
      ? {
          result: 'pass',
          message: 'Degraded notification acknowledged: in-product only, with the shorter caps.',
          facts: { enabledChannels: 0, degraded: true },
        }
      : {
          result: 'fail',
          message: allowed
            ? 'No external channel is enabled and the degraded mode was not acknowledged.'
            : 'No external channel is enabled and the policy requires one.',
          facts: { limit: 'notification', enabledChannels: 0, degradedAllowed: allowed },
        }
  },
}

const TIER_DEFAULTS: JsonObject = {
  elevated: { maxMinutes: 120, maxUses: 10 },
  high: { maxMinutes: 60, maxUses: 5 },
  critical: { maxMinutes: 30, maxUses: 3 },
  degraded: { maxMinutes: 30, maxUses: 3 },
}

function caps(value: JsonValue | undefined): { maxMinutes: number; maxUses: number } | undefined {
  if (!isJsonObject(value)) return undefined
  const maxMinutes = count(value['maxMinutes'])
  const maxUses = count(value['maxUses'])
  return maxMinutes === undefined ||
    maxUses === undefined ||
    maxMinutes < 1 ||
    maxMinutes > 120 ||
    maxUses < 1 ||
    maxUses > 100
    ? undefined
    : { maxMinutes, maxUses }
}

export const breakGlassScope: Rule = {
  id: 'breakglass.scope',
  version: 1,
  description:
    'A grant lasts and is used at most what the risk tier of its rules allows (elevated 120 min / 10 uses, high 60 / 5, critical 30 / 3); in degraded notification mode at most 30 min / 3 uses whatever the tier.',
  appliesTo: ACTIVATE,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: TIER_DEFAULTS,
  requirements: none,
  checkParams: (p) =>
    RISK_TIERS.every((t) => caps(p[t]) !== undefined) && caps(p['degraded']) !== undefined,
  evaluate({ request, params }) {
    const c = content(request.content)
    const tier = c?.['riskTier']
    const minutes = count(c?.['durationMinutes'])
    const uses = count(c?.['maxUses'])
    const degraded = c?.['degradedAcknowledged'] === true && count(c?.['enabledChannels']) === 0
    if (typeof tier !== 'string' || !RISK_TIERS.includes(tier as RiskTier)) return UNKNOWN
    const tierCaps = caps(params[tier])
    const degradedCaps = caps(params['degraded'])
    if (
      minutes === undefined ||
      uses === undefined ||
      tierCaps === undefined ||
      degradedCaps === undefined
    ) {
      return UNKNOWN
    }
    if (minutes > tierCaps.maxMinutes) {
      return {
        result: 'fail',
        message: 'The duration exceeds what the risk tier allows.',
        facts: { limit: 'tier_duration', max: tierCaps.maxMinutes, riskTier: tier },
      }
    }
    if (uses > tierCaps.maxUses) {
      return {
        result: 'fail',
        message: 'The uses exceed what the risk tier allows.',
        facts: { limit: 'tier_uses', max: tierCaps.maxUses, riskTier: tier },
      }
    }
    if (degraded && minutes > degradedCaps.maxMinutes) {
      return {
        result: 'fail',
        message: 'The duration exceeds what the degraded notification mode allows.',
        facts: { limit: 'degraded_duration', max: degradedCaps.maxMinutes, riskTier: tier },
      }
    }
    if (degraded && uses > degradedCaps.maxUses) {
      return {
        result: 'fail',
        message: 'The uses exceed what the degraded notification mode allows.',
        facts: { limit: 'degraded_uses', max: degradedCaps.maxUses, riskTier: tier },
      }
    }
    return {
      result: 'pass',
      message: 'Within the caps of the risk tier.',
      facts: { riskTier: tier, maxMinutes: tierCaps.maxMinutes, maxUses: tierCaps.maxUses },
    }
  },
}

export const BREAKGLASS_RULES: readonly Rule[] = [
  breakGlassNotificationMinimum,
  breakGlassOneActive,
  breakGlassRate,
  breakGlassReviewBacklog,
  breakGlassScope,
]

/** The highest risk tier among rules (elevated < high < critical). */
export function highestRiskTier(tiers: readonly RiskTier[]): RiskTier {
  return tiers.reduce<RiskTier>(
    (a, b) => (RISK_TIERS.indexOf(b) > RISK_TIERS.indexOf(a) ? b : a),
    'elevated',
  )
}
