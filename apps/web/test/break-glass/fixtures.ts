import type { ResponseOf } from '../../src/lib/api/client.ts'
import { ME, OTHER, PLAN, T0, TARGET, World } from '../admin/support.tsx'
import { hostilePlan } from '../plans/support.tsx'

/**
 * Fixtures of the break-glass v2 screens (maturation BG-UI): the answers of
 * the availability read, the grant list and detail, the notifications and
 * the channels, shaped as the contract (`rest/breakglass.ts`) defines them.
 */
export type Availability = ResponseOf<'getMyBreakGlassAvailability'>
export type GrantRecord = ResponseOf<'listBreakGlassGrants'>['items'][number]
export type GrantDetail = ResponseOf<'getBreakGlassGrant'>
export type Notification = ResponseOf<'listMyNotifications'>['items'][number]

export const BGA = 'bga_01JZ0000000000000000000001'
export const GRANT = 'bgl_01JZ0000000000000000000001'
export const GRANT2 = 'bgl_01JZ0000000000000000000002'
export const NOTE = 'ntf_01JZ0000000000000000000001'
export const NOTE2 = 'ntf_01JZ0000000000000000000002'
export const CHANNEL = 'nch_01JZ0000000000000000000001'
export const NEW_PLAN = 'pln_01JZ0000000000000000000009'
export const OP2 = 'op_01JZ0000000000000000000002'
export const PATH = 'shop/app/production'
export const LATER = '2026-10-13T09:30:00Z'

/** A world with an owner: the admin world's permissions plus `breakglass.activate`. */
export function ownerWorld(): World {
  const world = new World()
  world.permissions = [...world.permissions, 'breakglass.activate']
  return world
}

/** A production migration plan of the person, denied by the overridable staging-evidence rule. */
export function deniedPlan(over: Record<string, unknown> = {}) {
  return hostilePlan({
    id: PLAN,
    state: 'denied',
    decision: 'deny',
    requirements: [],
    approvals: { required: 0, given: 0 },
    operationId: null,
    actor: { identityId: ME, kind: 'human', via: 'web' },
    subject: { targetId: TARGET, targetPath: PATH, clusterId: null, nodeId: null, tier: 'prod' },
    policyRules: [
      {
        id: 'migration.staging-evidence',
        result: 'unknown',
        severity: 'deny',
        message: 'The evidence target could not be read; evidence is not assumed.',
        remediation: 'Apply and verify the same bundles on the evidence target first.',
        overridableByBreakGlass: true,
      },
    ],
    ...over,
  } as never)
}

export function availability(over: Partial<Availability> = {}): Availability {
  return {
    target: { targetId: TARGET, path: PATH, tier: 'prod' },
    permitted: true,
    rules: [
      { id: 'migration.staging-evidence', overridable: true, applicable: true, riskTier: 'high' },
    ],
    riskTier: 'high',
    notification: { enabledChannels: 1, degradedAllowed: true },
    modes: {
      external: { possible: true, refusals: [] },
      degraded: { possible: true, refusals: [] },
    },
    caps: { maxMinutes: 60, maxUses: 5, degradedMaxMinutes: 30, degradedMaxUses: 3 },
    usableGrant: null,
    replan: {
      method: 'POST',
      path: `/api/v1/targets/${TARGET}/migrations/plans`,
      body: { migrationIds: ['01M4S9000000000000000000AB'], breakGlassGrantId: null },
    },
    activateUrl: `https://db.example.test/settings/break-glass?target=${TARGET}&plan=${PLAN}`,
    observedAt: T0,
    ...over,
  }
}

/** No external channel: only the degraded mode is possible. */
export function degradedAvailability(over: Partial<Availability> = {}): Availability {
  return availability({
    notification: { enabledChannels: 0, degradedAllowed: true },
    modes: {
      external: {
        possible: false,
        refusals: [
          {
            code: 'BREAK_GLASS_NOTIFICATION_DEGRADED',
            details: { enabledChannels: 0, degradedAllowed: true },
          },
        ],
      },
      degraded: { possible: true, refusals: [] },
    },
    ...over,
  })
}

/** Neither mode is possible, for these refusals. */
export function refusedAvailability(
  refusals: Availability['modes']['external']['refusals'],
  over: Partial<Availability> = {},
): Availability {
  return availability({
    modes: {
      external: { possible: false, refusals },
      degraded: { possible: false, refusals },
    },
    ...over,
  })
}

export function grantRecord(over: Partial<GrantRecord> = {}): GrantRecord {
  return {
    grantId: GRANT,
    target: { targetId: TARGET, path: PATH, tier: 'prod' },
    state: 'active',
    activatedBy: { identityId: ME },
    rules: ['migration.staging-evidence'],
    reason: 'Staging is down; the hotfix for the checkout outage cannot wait.',
    createdAt: T0,
    expiresAt: LATER,
    maxUses: 3,
    uses: 0,
    revokedAt: null,
    review: null,
    activation: {
      activationId: BGA,
      incidentRef: 'INC-4711',
      riskTier: 'high',
      notificationMode: 'degraded_acknowledged',
      clientKind: 'web',
      targetCount: 1,
    },
    revocation: null,
    reviewState: 'pending',
    reviewOverdueAt: null,
    independentReviewRequired: true,
    ...over,
  }
}

export function grantList(items: readonly GrantRecord[], nextCursor: string | null = null) {
  return { items, nextCursor, source: 'live' as const, observedAt: new Date().toISOString() }
}

export function grantDetail(over: Partial<GrantDetail> = {}): GrantDetail {
  return {
    grant: grantRecord({
      state: 'revoked',
      revokedAt: LATER,
      reviewState: 'due',
      uses: 1,
      revocation: {
        kind: 'self',
        cause: 'manual',
        revokedBy: { identityId: ME },
        recordedAt: LATER,
        reason: null,
      },
    }),
    siblings: [],
    plans: [{ planId: NEW_PLAN, kind: 'migration.apply', state: 'consumed', createdAt: T0 }],
    uses: [
      {
        useNo: 1,
        planId: NEW_PLAN,
        operationId: OP2,
        usedAt: T0,
        operation: {
          state: 'succeeded',
          applyOutcome: 'applied',
          verificationOutcome: 'verified',
          errorCode: null,
        },
      },
    ],
    deliveries: [],
    acknowledgements: [{ identityId: OTHER, acknowledgedAt: T0 }],
    timeline: [
      {
        at: T0,
        kind: 'activated',
        actor: { identityId: ME },
        planId: null,
        operationId: null,
        detail: {},
      },
      {
        at: T0,
        kind: 'notified',
        actor: null,
        planId: null,
        operationId: null,
        detail: { owners: 2 },
      },
      {
        at: T0,
        kind: 'planned',
        actor: { identityId: ME },
        planId: NEW_PLAN,
        operationId: null,
        detail: {},
      },
      {
        at: T0,
        kind: 'used',
        actor: { identityId: ME },
        planId: NEW_PLAN,
        operationId: OP2,
        detail: { useNo: 1 },
      },
      {
        at: LATER,
        kind: 'revoked',
        actor: { identityId: ME },
        planId: null,
        operationId: null,
        detail: {},
      },
    ],
    observedAt: T0,
    ...over,
  }
}

export function notification(over: Partial<Notification> = {}): Notification {
  return {
    notificationId: NOTE,
    kind: 'breakglass.activated',
    createdAt: T0,
    acknowledgedAt: null,
    subject: {
      grantId: GRANT,
      activationId: BGA,
      targetId: TARGET,
      targetPath: PATH,
      tier: 'prod',
      rules: ['migration.staging-evidence'],
      expiresAt: LATER,
      activatedBy: { identityId: OTHER },
      riskTier: 'high',
      notificationMode: 'degraded_acknowledged',
    },
    ...over,
  }
}

export function notificationList(items: readonly Notification[], nextCursor: string | null = null) {
  return {
    items,
    unacknowledged: items.filter((n) => n.acknowledgedAt === null).length,
    nextCursor,
    source: 'live' as const,
    observedAt: new Date().toISOString(),
  }
}
