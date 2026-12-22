import * as z from 'zod'
import {
  BreakGlassActivationIdSchema,
  BreakGlassGrantIdSchema,
  CursorSchema,
  IdentityIdSchema,
  limitSchema,
  NotificationChannelIdSchema,
  NotificationDeliveryIdSchema,
  NotificationIdSchema,
  OperationIdSchema,
  PlanIdSchema,
  TargetIdSchema,
  TargetPathSchema,
  TargetRefSchema,
  TierSchema,
  TimestampSchema,
  untrustedText,
} from '../common.ts'
import { InstallationAlertSchema } from './alerts.ts'
import {
  BreakGlassActivateRequestSchema,
  BreakGlassGrantRecordSchema,
  BreakGlassGrantSchema,
  BreakGlassGrantStateSchema,
  BreakGlassIncidentRefSchema,
  BreakGlassNotificationModeSchema,
  BreakGlassRiskTierSchema,
} from './migrations.ts'

/**
 * Break-glass v2 (maturation BG, 2026-12; discovery report break-glass.md
 * §8.9): activation on 1 to 5 explicit targets, revocation (own, by an owner
 * or admin, all at once), the grant detail with its timeline, the caller's
 * own grants, the in-product notifications and the external channels of
 * the notification outbox. No route here is an MCP tool: agents never
 * activate, use or revoke a grant and never read a reason (decision D-6).
 */

// ----- activation on several targets -----

export const BREAK_GLASS_MAX_TARGETS = 5

export const BreakGlassActivationRequestSchema = BreakGlassActivateRequestSchema.extend({
  targets: z.array(TargetRefSchema).min(1).max(BREAK_GLASS_MAX_TARGETS).meta({
    description:
      'The targets, named explicitly (1 to 5; no cluster or wildcard): one frozen grant per target, linked by the activation.',
  }),
}).meta({ id: 'BreakGlassActivationRequest' })

export const BreakGlassActivationSchema = z
  .object({
    activationId: BreakGlassActivationIdSchema,
    riskTier: BreakGlassRiskTierSchema,
    notificationMode: BreakGlassNotificationModeSchema,
    incidentRef: BreakGlassIncidentRefSchema.nullable(),
    grants: z.array(BreakGlassGrantSchema).min(1).max(BREAK_GLASS_MAX_TARGETS),
    notifications: z.object({
      inProduct: z.int().min(0).meta({
        description: 'In-product notifications written in the activation transaction.',
      }),
      deliveriesQueued: z.int().min(0).meta({
        description: 'External deliveries queued in the outbox (retried until delivered).',
      }),
    }),
  })
  .meta({ id: 'BreakGlassActivation' })

// ----- revocation -----

export const BreakGlassRevokeRequestSchema = z
  .strictObject({
    reason: untrustedText(500, 'Why the grant is revoked (1 to 500 characters).').min(1).optional(),
  })
  .meta({ id: 'BreakGlassRevokeRequest' })

export const BreakGlassRevokeAllRequestSchema = z
  .strictObject({
    reason: untrustedText(500, 'Why every active grant is revoked (1 to 500 characters).').min(1),
    target: TargetRefSchema.optional().meta({
      description: 'Only the grants on this target; all targets when absent.',
    }),
  })
  .meta({ id: 'BreakGlassRevokeAllRequest' })

export const BreakGlassRevokeAllResultSchema = z
  .object({
    revoked: z.array(BreakGlassGrantIdSchema).max(10_000),
    plansInvalidated: z.int().min(0),
    operationsStopped: z.int().min(0),
    observedAt: TimestampSchema,
    replayed: z.boolean().optional().meta({
      description:
        'True when the Idempotency-Key was used before with the same body. An emergency stop always runs: a retry revokes what is open now and answers that, never the earlier answer (REV-BG R3-1).',
    }),
  })
  .meta({ id: 'BreakGlassRevokeAllResult' })

// ----- the caller's own grants -----

export const MyBreakGlassGrantListQuerySchema = z.strictObject({
  state: BreakGlassGrantStateSchema.optional(),
  limit: limitSchema(200, 50).optional(),
  cursor: CursorSchema.optional(),
})

// ----- detail and timeline -----

export const BREAK_GLASS_TIMELINE_KINDS = [
  'activated',
  'planned',
  'used',
  'revoked',
  'expired',
  'plans_invalidated',
  'operations_stopped',
  'review_due',
  'review_overdue',
  'escalated',
  'notified',
  'delivered',
  'delivery_failed',
  'delivery_abandoned',
  'acknowledged',
  'reviewed',
] as const

export const BreakGlassTimelineEntrySchema = z
  .object({
    at: TimestampSchema,
    kind: z.enum(BREAK_GLASS_TIMELINE_KINDS),
    actor: z
      .object({
        identityId: IdentityIdSchema,
        label: z
          .string()
          .regex(/^(human|service) #[0-9]+$/)
          .nullable()
          .optional()
          .meta({ description: 'The person as the audit names them: human #n (UXT-4 N6).' }),
      })
      .nullable()
      .meta({
        description: 'The person, or null for the system (the worker, a database trigger).',
      }),
    planId: PlanIdSchema.nullable(),
    operationId: OperationIdSchema.nullable(),
    detail: z
      .record(
        z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
        z.union([z.string().max(256), z.number(), z.boolean(), z.null()]),
      )
      .meta({ description: 'Bounded facts of the entry (states, counts, codes); never a reason.' }),
  })
  .meta({ id: 'BreakGlassTimelineEntry' })

export const BreakGlassGrantDetailSchema = z
  .object({
    grant: BreakGlassGrantRecordSchema,
    siblings: z.array(BreakGlassGrantIdSchema).max(4).meta({
      description: 'The other grants of the same activation (one per further target).',
    }),
    plans: z
      .array(
        z.object({
          planId: PlanIdSchema,
          kind: z.string().max(128),
          state: z.string().max(32),
          createdAt: TimestampSchema,
        }),
      )
      .max(200),
    uses: z
      .array(
        z.object({
          useNo: z.int().min(1),
          planId: PlanIdSchema,
          operationId: OperationIdSchema,
          usedAt: TimestampSchema,
          operation: z.object({
            state: z.string().max(32),
            applyOutcome: z.string().max(32),
            verificationOutcome: z.string().max(32),
            errorCode: z.string().max(64).nullable(),
          }),
        }),
      )
      .max(100),
    deliveries: z
      .array(
        z.object({
          deliveryId: NotificationDeliveryIdSchema,
          channelId: NotificationChannelIdSchema,
          event: z.string().max(64),
          status: z.enum(['pending', 'sent', 'failed', 'abandoned']),
          attempts: z.int().min(0),
          lastErrorCode: z.string().max(64).nullable(),
          sentAt: TimestampSchema.nullable(),
        }),
      )
      .max(200),
    acknowledgements: z
      .array(z.object({ identityId: IdentityIdSchema, acknowledgedAt: TimestampSchema }))
      .max(200),
    timeline: z.array(BreakGlassTimelineEntrySchema).max(1000),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'BreakGlassGrantDetail' })

/** The active-grant summary on a target read (never the reason; agents see it too). */
export const BreakGlassTargetSummarySchema = z
  .object({
    activeGrants: z.int().min(0),
    until: TimestampSchema.nullable().meta({
      description: 'The latest end of an active grant on the target, or null.',
    }),
    rules: z.array(z.string().max(128)).max(32).meta({
      description: 'The rules overridden by the active grants on the target.',
    }),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'BreakGlassTargetSummary' })

// ----- availability: what an activation would answer now -----

export const BreakGlassAvailabilityQuerySchema = z
  .strictObject({
    target: TargetRefSchema.optional(),
    plan: PlanIdSchema.optional().meta({
      description:
        'A denied plan: its target and the overridable rules that failed are taken from it, and the answer carries the re-plan request.',
    }),
  })
  .refine((q) => (q.target === undefined) !== (q.plan === undefined), {
    message: 'Name either a target or a plan.',
  })

const RefusalSchema = z.object({
  code: z.string().max(64),
  details: z.record(z.string(), z.unknown()).optional(),
  remediation: z.string().max(1024).optional(),
})

const BreakGlassTierCapsSchema = z.object({
  maxMinutes: z.int().min(1),
  maxUses: z.int().min(1),
})

export const BreakGlassAvailabilitySchema = z
  .object({
    target: z.object({ targetId: TargetIdSchema, path: TargetPathSchema, tier: TierSchema }),
    permitted: z.boolean().meta({
      description:
        'The caller holds breakglass.activate on the target through a human session (an owner); false for everyone else, who hands over to an owner.',
    }),
    rules: z
      .array(
        z.object({
          id: z.string().max(128),
          overridable: z.boolean(),
          applicable: z.boolean().meta({ description: "The rule can apply on the target's tier." }),
          riskTier: BreakGlassRiskTierSchema.nullable(),
        }),
      )
      .max(32),
    riskTier: BreakGlassRiskTierSchema.nullable(),
    notification: z.object({
      enabledChannels: z.int().min(0),
      degradedAllowed: z.boolean(),
    }),
    modes: z
      .object({
        external: z.object({
          possible: z.boolean(),
          refusals: z.array(RefusalSchema).max(8),
        }),
        degraded: z.object({
          possible: z.boolean(),
          refusals: z.array(RefusalSchema).max(8),
        }),
      })
      .meta({
        description:
          'What an activation with the default duration and uses would answer now: without the degraded acknowledgement (external) and with it (degraded). Each refusal is the code and details the activation would return.',
      }),
    caps: z
      .object({
        maxMinutes: z.int().min(1),
        maxUses: z.int().min(1),
        degradedMaxMinutes: z.int().min(1),
        degradedMaxUses: z.int().min(1),
      })
      .nullable()
      .meta({ description: 'The caps of the highest risk tier among the overridable rules.' }),
    capsByRiskTier: z
      .object({
        elevated: BreakGlassTierCapsSchema.nullable(),
        high: BreakGlassTierCapsSchema.nullable(),
        critical: BreakGlassTierCapsSchema.nullable(),
        degraded: BreakGlassTierCapsSchema.nullable(),
      })
      .optional()
      .meta({
        description:
          'The caps of every risk tier and of the degraded mode, from the policy parameters, so a client shows the caps of the rules the person chooses (the activation takes the highest tier of the chosen rules, and in degraded mode the lower of that tier and the degraded caps).',
      }),
    usableGrant: z
      .object({
        grantId: BreakGlassGrantIdSchema,
        expiresAt: TimestampSchema,
        usesLeft: z.int().min(0).nullable(),
      })
      .nullable()
      .meta({
        description:
          'An active grant of the caller on the target that already names every rule: re-plan under it instead of activating again.',
      }),
    replan: z
      .object({
        method: z.literal('POST'),
        path: z.string().max(512),
        body: z.object({
          migrationIds: z.array(z.string().max(26)).max(500),
          defaults: z.record(z.string(), z.unknown()).optional(),
          breakGlassGrantId: z.string().max(64).nullable(),
        }),
      })
      .nullable()
      .meta({
        description:
          'For a denied migration plan: the request that plans the same bundles again under a grant (breakGlassGrantId is the usable grant, or null until one is activated).',
      }),
    activateUrl: z
      .string()
      .max(512)
      .meta({ description: 'Where a person activates in the Web App.' }),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'BreakGlassAvailability' })

export type BreakGlassAvailability = z.infer<typeof BreakGlassAvailabilitySchema>

// ----- in-product notifications -----

export const NOTIFICATION_KINDS_V2 = [
  'breakglass.activated',
  'breakglass.escalated',
  'breakglass.revoked',
  'breakglass.review_due',
  'breakglass.review_overdue',
  'notification.delivery_abandoned',
  // Self-monitoring (2026-12): an alert opened (or rose), and one that is over.
  'installation.alert',
  'installation.alert_resolved',
] as const

export const NotificationSchema = z
  .object({
    notificationId: NotificationIdSchema,
    kind: z.enum(NOTIFICATION_KINDS_V2),
    createdAt: TimestampSchema,
    acknowledgedAt: TimestampSchema.nullable(),
    subject: z.object({
      grantId: BreakGlassGrantIdSchema.nullable(),
      activationId: BreakGlassActivationIdSchema.nullable(),
      targetId: TargetIdSchema.nullable(),
      targetPath: TargetPathSchema.nullable(),
      tier: TierSchema.nullable(),
      rules: z.array(z.string().max(128)).max(32),
      expiresAt: TimestampSchema.nullable(),
      activatedBy: z
        .object({
          identityId: IdentityIdSchema,
          label: z
            .string()
            .regex(/^(human|service) #[0-9]+$/)
            .nullable()
            .optional()
            .meta({ description: 'The person as the audit names them: human #n (UXT-4 N6).' }),
        })
        .nullable(),
      riskTier: BreakGlassRiskTierSchema.nullable(),
      notificationMode: BreakGlassNotificationModeSchema.nullable(),
      alert: InstallationAlertSchema.optional().meta({
        description:
          'Only on `installation.alert` and `installation.alert_resolved`: the alert as it was when the notification was written.',
      }),
    }),
  })
  .meta({ id: 'Notification' })

export const NotificationListQuerySchema = z.strictObject({
  state: z.enum(['unacknowledged', 'all']).optional().meta({
    description: 'unacknowledged (default) or all.',
  }),
  limit: limitSchema(200, 50).optional(),
  cursor: CursorSchema.optional(),
})

export const NotificationListSchema = z
  .object({
    items: z.array(NotificationSchema),
    unacknowledged: z.int().min(0),
    nextCursor: CursorSchema.nullable(),
    source: z.literal('live'),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'NotificationList' })

// ----- external channels of the outbox -----

/**
 * A webhook endpoint: an https URL with a DNS host name; no credentials, no fragment, no IP
 * literal and no `localhost` (the server posts to it, so it must not name an internal address).
 */
/** Host suffixes of internal names and wildcard DNS services that resolve to any address (REV-BG F-5). */
export const WEBHOOK_REFUSED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.lan',
  '.home.arpa',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.localtest.me',
  '.lvh.me',
] as const

/** Whether a webhook host name is acceptable before resolution: no internal or metadata name. */
export function webhookHostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  if (h === 'localhost' || h.startsWith('metadata') || h.includes('.metadata.')) return false
  return !WEBHOOK_REFUSED_HOST_SUFFIXES.some((s) => h.endsWith(s) || h === s.slice(1))
}

/**
 * The host and port of an https endpoint, read with a pattern: the contracts stay
 * platform-neutral and do not use the global URL (the worker parses and checks it again at
 * delivery).
 */
function webhookAuthority(value: string): { host: string; port: string } | undefined {
  const m = /^https:\/\/([^/?#@:[\]]+)(?::(\d{1,5}))?(?:[/?#]|$)/i.exec(value)
  return m === null ? undefined : { host: (m[1] ?? '').toLowerCase(), port: m[2] ?? '' }
}

export const WebhookEndpointSchema = z
  .url({
    protocol: /^https$/,
    hostname:
      /^(?!localhost$)(?![0-9.]+$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
  })
  .max(512)
  .refine((v) => !/^https:\/\/[^/]*@/.test(v) && !v.includes('#'), {
    message: 'No credentials or fragment in the endpoint.',
  })
  .refine(
    (v) => {
      const a = webhookAuthority(v)
      return a !== undefined && webhookHostAllowed(a.host)
    },
    {
      message: 'Internal, metadata and wildcard-DNS host names are refused.',
    },
  )
  .refine(
    (v) => {
      const port = webhookAuthority(v)?.port
      return port === '' || port === '443'
    },
    { message: 'Only port 443.' },
  )
  .meta({
    description:
      'The https endpoint the signed POST goes to: a public DNS host name on port 443 (no IP literal, no localhost or internal suffix such as .local/.internal, no metadata host, no wildcard DNS such as nip.io), no credentials, no fragment. The worker also refuses, at delivery, a name that resolves to a private, loopback, link-local, CGNAT or other special address.',
  })

const MailAddressSchema = z
  .string()
  .max(254)
  .regex(
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/,
  )

/** The mail server of an e-mail channel (OD-21, option a): any provider that speaks SMTP with TLS. */
export const MailSettingsSchema = z
  .strictObject({
    smtpHost: z
      .string()
      .max(253)
      .regex(/^(?![0-9.]+$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/)
      .refine(webhookHostAllowed, {
        message: 'Internal, metadata and wildcard-DNS host names are refused.',
      })
      .meta({ description: 'The public DNS name of the SMTP server, in lower case.' }),
    smtpPort: z.union([z.literal(465), z.literal(587)]).meta({
      description:
        '465: TLS from the start. 587: STARTTLS. Without a valid certificate nothing is sent.',
    }),
    username: z.string().min(1).max(256),
    password: z.string().min(1).max(512).meta({
      writeOnly: true,
      description: 'Sealed into the secrets store when the plan is made and never returned.',
    }),
    from: MailAddressSchema.meta({ description: 'The sender address the server accepts.' }),
    to: z.array(MailAddressSchema).min(1).max(10).meta({ description: 'Who gets the messages.' }),
  })
  .meta({ id: 'MailSettings' })

/** Webhook and e-mail carry messages; a heartbeat calls a watcher outside, which alarms by itself. */
export const NOTIFICATION_CHANNEL_KINDS = ['webhook', 'email', 'heartbeat'] as const

const TimeOfDaySchema = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)

export const QuietHoursSchema = z
  .strictObject({
    from: TimeOfDaySchema.meta({ description: 'When they begin, as HH:MM.' }),
    to: TimeOfDaySchema.meta({
      description: 'When they end, as HH:MM; before `from` when they go past midnight.',
    }),
    timeZone: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/)
      .meta({ description: 'The IANA time zone of both times, such as Europe/Berlin.' }),
  })
  .refine((v) => v.from !== v.to, { message: 'The quiet hours begin and end at the same time.' })
  .meta({
    id: 'QuietHours',
    description:
      'Every day in this time, warnings wait and are told together at the end. Critical alerts and break-glass messages always go out.',
  })

export const NotificationChannelSchema = z
  .object({
    channelId: NotificationChannelIdSchema,
    kind: z.enum(NOTIFICATION_CHANNEL_KINDS),
    name: z.string().max(64),
    endpointHost: z.string().max(255).nullable().meta({
      description:
        'The host of the endpoint or of the mail server (the URL, the addresses and the secrets are never returned).',
    }),
    state: z.enum(['enabled', 'disabled']),
    quietHours: QuietHoursSchema.nullable(),
    revision: z.int().min(1),
    changedByOperationId: OperationIdSchema,
    changedAt: TimestampSchema,
    lastDelivery: z
      .object({
        status: z.enum(['pending', 'sent', 'failed', 'abandoned']),
        at: TimestampSchema,
        errorCode: z.string().max(64).nullable(),
      })
      .nullable()
      .meta({ description: 'The last message, or the last call of a heartbeat.' }),
  })
  .meta({ id: 'NotificationChannel' })

export const NotificationChannelListSchema = z
  .object({
    items: z.array(NotificationChannelSchema).max(32),
    enabledExternal: z.int().min(0).meta({
      description: 'Enabled channels that carry messages; a heartbeat does not count.',
    }),
    source: z.literal('live'),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'NotificationChannelList' })

const ChannelNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/)
  .meta({ description: 'A label of the channel (1 to 64 characters).' })

export const WebhookSecretSchema = z
  .string()
  .regex(/^[!-~]{32,256}$/)
  .meta({
    writeOnly: true,
    description:
      'The HMAC-SHA256 signing secret (32 to 256 visible ASCII characters): sealed into the secrets store when the plan is made, never stored in the plan and never returned.',
  })

export const NotificationChannelCreateRequestSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('webhook'),
      name: ChannelNameSchema,
      webhookEndpoint: WebhookEndpointSchema,
      secret: WebhookSecretSchema,
      quietHours: QuietHoursSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('email'),
      name: ChannelNameSchema,
      mail: MailSettingsSchema,
      quietHours: QuietHoursSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('heartbeat'),
      name: ChannelNameSchema,
      heartbeatEndpoint: WebhookEndpointSchema,
    }),
  ])
  .meta({ id: 'NotificationChannelCreateRequest' })

export const NotificationChannelChangeRequestSchema = z
  .strictObject({
    state: z.enum(['enabled', 'disabled']).optional(),
    webhookEndpoint: WebhookEndpointSchema.optional(),
    secret: WebhookSecretSchema.optional(),
    mail: MailSettingsSchema.optional().meta({ description: 'Only on an e-mail channel.' }),
    heartbeatEndpoint: WebhookEndpointSchema.optional().meta({
      description: 'Only on a heartbeat channel.',
    }),
    quietHours: QuietHoursSchema.nullable().optional().meta({
      description: 'Not on a heartbeat channel; null ends the quiet hours.',
    }),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Name at least one change.',
  })
  .refine((v) => (v.webhookEndpoint === undefined) === (v.secret === undefined), {
    message: 'The endpoint and the secret are sealed together: change both or neither.',
  })
  .meta({ id: 'NotificationChannelChangeRequest' })

export type BreakGlassActivationRequest = z.infer<typeof BreakGlassActivationRequestSchema>
export type BreakGlassActivation = z.infer<typeof BreakGlassActivationSchema>
export type BreakGlassRevokeRequest = z.infer<typeof BreakGlassRevokeRequestSchema>
export type BreakGlassRevokeAllRequest = z.infer<typeof BreakGlassRevokeAllRequestSchema>
export type BreakGlassRevokeAllResult = z.infer<typeof BreakGlassRevokeAllResultSchema>
export type BreakGlassGrantDetail = z.infer<typeof BreakGlassGrantDetailSchema>
export type BreakGlassTimelineEntry = z.infer<typeof BreakGlassTimelineEntrySchema>
export type BreakGlassTargetSummary = z.infer<typeof BreakGlassTargetSummarySchema>
export type Notification = z.infer<typeof NotificationSchema>
export type NotificationList = z.infer<typeof NotificationListSchema>
export type QuietHours = z.infer<typeof QuietHoursSchema>
export type MailSettings = z.infer<typeof MailSettingsSchema>
export type NotificationChannelKind = (typeof NOTIFICATION_CHANNEL_KINDS)[number]
export type NotificationChannelView = z.infer<typeof NotificationChannelSchema>
export type NotificationChannelList = z.infer<typeof NotificationChannelListSchema>
export type NotificationChannelCreateRequest = z.infer<
  typeof NotificationChannelCreateRequestSchema
>
export type NotificationChannelChangeRequest = z.infer<
  typeof NotificationChannelChangeRequestSchema
>
