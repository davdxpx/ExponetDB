import { fixedClock, type JsonObject } from '@exponetdb/kernel'
import { describe, expect, it } from 'vitest'
import {
  BACKUP_RULES,
  BREAKGLASS_RULES,
  CONNECTION_RULES,
  DATA_RULES,
  highestRiskTier,
  MIGRATION_RULES,
  NODE_RULES,
  PolicyEngine,
  REGISTRY_RULES,
  RuleRegistry,
} from '../src/index.ts'

/**
 * The break-glass activation rules (maturation BG; break-glass.md §8.6, §8.7,
 * decisions D-2 and D-5), combined by the real engine: one active grant per
 * person and target, the daily rate and grant minutes, overdue reviews, the
 * notification minimum with the acknowledged degraded mode, and the caps of
 * the risk tiers. Malformed content denies.
 */
const ok: JsonObject = {
  riskTier: 'high',
  durationMinutes: 30,
  maxUses: 1,
  targetIds: ['tgt_A'],
  activeGrants: [],
  activationsLast24h: 0,
  grantMinutesLast24h: 30,
  unreviewedEnded: [],
  enabledChannels: 1,
  degradedAcknowledged: false,
}

async function decide(
  content: JsonObject,
  settings: { ruleId: string; params: JsonObject }[] = [],
) {
  const engine = new PolicyEngine({
    registry: new RuleRegistry(BREAKGLASS_RULES),
    providers: [],
    codeVersion: '0.1.0+test',
    clock: fixedClock(Date.UTC(2026, 11, 5)),
  })
  const result = await engine.evaluate({
    request: {
      kind: 'breakglass.activate',
      principal: { kind: 'human', identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', client: 'web' },
      subject: {},
      content,
    },
    settings: settings.map((s) => ({
      scopeKind: 'installation',
      scopeId: 'installation',
      revision: 1,
      ...s,
    })) as never,
  })
  const failed = result.rules.filter((r) => r.result === 'fail' || r.result === 'unknown')
  return { decision: result.decision, failed: failed.map((r) => r.id), facts: failed[0]?.facts }
}

describe('break-glass activation rules', () => {
  it('allows a modest activation with an external channel', async () => {
    expect(await decide(ok)).toMatchObject({ decision: 'allow', failed: [] })
  })

  it('denies malformed content (fail closed)', async () => {
    expect((await decide({})).decision).toBe('deny')
    expect((await decide({ ...ok, riskTier: 'extreme' })).failed).toContain('breakglass.scope')
  })

  it('allows one active grant per person and target', async () => {
    const r = await decide({
      ...ok,
      activeGrants: [{ grantId: 'bgl_X', targetId: 'tgt_A' }],
    })
    expect(r).toMatchObject({ decision: 'deny', failed: ['breakglass.one-active'] })
    expect(r.facts).toMatchObject({ grantIds: ['bgl_X'] })
    // A grant on another target does not block.
    expect(
      (await decide({ ...ok, activeGrants: [{ grantId: 'bgl_Y', targetId: 'tgt_B' }] })).decision,
    ).toBe('allow')
  })

  it('caps activations per day and grant minutes per target', async () => {
    expect(await decide({ ...ok, activationsLast24h: 4 })).toMatchObject({
      failed: ['breakglass.rate'],
      facts: { limit: 'activations_per_day', max: 4 },
    })
    expect(await decide({ ...ok, grantMinutesLast24h: 361 })).toMatchObject({
      failed: ['breakglass.rate'],
      facts: { limit: 'grant_minutes_per_target', max: 360 },
    })
    expect(
      (await decide({ ...ok, activationsLast24h: 3, grantMinutesLast24h: 360 })).decision,
    ).toBe('allow')
  })

  it('refuses a person with overdue reviews of their own grants', async () => {
    expect(
      await decide({ ...ok, unreviewedEnded: [{ grantId: 'bgl_O', endedDaysAgo: 7 }] }),
    ).toMatchObject({ failed: ['breakglass.review-backlog'], facts: { grantIds: ['bgl_O'] } })
    expect(
      (await decide({ ...ok, unreviewedEnded: [{ grantId: 'bgl_D', endedDaysAgo: 6 }] })).decision,
    ).toBe('allow')
  })

  it('needs an external channel or the acknowledged degraded mode (D-2), which an owner can forbid', async () => {
    const none = { ...ok, enabledChannels: 0 }
    expect(await decide(none)).toMatchObject({
      failed: ['breakglass.notification-minimum'],
      facts: { degradedAllowed: true },
    })
    expect((await decide({ ...none, degradedAcknowledged: true })).decision).toBe('allow')
    expect(
      await decide({ ...none, degradedAcknowledged: true }, [
        { ruleId: 'breakglass.notification-minimum', params: { degradedAllowed: false } },
      ]),
    ).toMatchObject({ decision: 'deny', facts: { degradedAllowed: false } })
  })

  it('caps duration and uses by risk tier and, in degraded mode, at 30 minutes and 3 uses', async () => {
    expect(await decide({ ...ok, durationMinutes: 61 })).toMatchObject({
      facts: { limit: 'tier_duration', max: 60, riskTier: 'high' },
    })
    expect(await decide({ ...ok, maxUses: 6 })).toMatchObject({
      facts: { limit: 'tier_uses', max: 5 },
    })
    expect(await decide({ ...ok, riskTier: 'critical', durationMinutes: 31 })).toMatchObject({
      facts: { limit: 'tier_duration', max: 30 },
    })
    expect(
      (await decide({ ...ok, riskTier: 'elevated', durationMinutes: 120, maxUses: 10 })).decision,
    ).toBe('allow')
    const degraded = {
      ...ok,
      riskTier: 'elevated',
      enabledChannels: 0,
      degradedAcknowledged: true,
    }
    expect(await decide({ ...degraded, durationMinutes: 31 })).toMatchObject({
      facts: { limit: 'degraded_duration', max: 30 },
    })
    expect(await decide({ ...degraded, durationMinutes: 30, maxUses: 4 })).toMatchObject({
      facts: { limit: 'degraded_uses', max: 3 },
    })
    expect((await decide({ ...degraded, durationMinutes: 30, maxUses: 3 })).decision).toBe('allow')
  })

  it('names the highest risk tier', () => {
    expect(highestRiskTier(['elevated'])).toBe('elevated')
    expect(highestRiskTier(['high', 'elevated'])).toBe('high')
    expect(highestRiskTier(['elevated', 'critical', 'high'])).toBe('critical')
  })
})

describe('overridable rules', () => {
  it('each declare a risk tier and the subject tiers they apply to (break-glass.md §8.6)', () => {
    const all = [
      ...MIGRATION_RULES,
      ...CONNECTION_RULES,
      ...BACKUP_RULES,
      ...DATA_RULES,
      ...NODE_RULES,
      ...REGISTRY_RULES,
      ...BREAKGLASS_RULES,
    ]
    const overridable = all.filter((r) => r.overridableByBreakGlass)
    expect(overridable.map((r) => r.id).sort()).toEqual([
      'connections.replication-protect',
      'migration.dependencies-verified',
      'migration.destructive-backup',
      'migration.staging-evidence',
      'migration.staging-verify-digest',
    ])
    for (const r of overridable) {
      expect(r.breakGlass, r.id).toBeDefined()
      expect(r.breakGlass?.tiers.length, r.id).toBeGreaterThan(0)
    }
    expect(all.find((r) => r.id === 'migration.destructive-backup')?.breakGlass?.risk).toBe(
      'critical',
    )
    // No activation rule can itself be overridden by break-glass.
    expect(BREAKGLASS_RULES.every((r) => !r.overridableByBreakGlass)).toBe(true)
  })
})
