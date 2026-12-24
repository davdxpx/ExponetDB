import * as z from 'zod'
import {
  ApplyChecksumSchema,
  BreakGlassGrantIdSchema,
  IdentityIdSchema,
  MigrationIdSchema,
  OperationIdSchema,
  PlanIdSchema,
  RequestIdSchema,
  TargetIdSchema,
  TimestampSchema,
  untrustedText,
} from './common.ts'
import {
  AGENT_UPDATE_END_REASONS,
  CATALOG_READ_REASONS,
  NODE_FAILURE_REASONS,
} from './node-failures.ts'
import { ResolutionSchema } from './resolution.ts'
import { ScopeSchema } from './scopes.ts'

/** Groups of the catalog ([error-model.md §3](../../../exponetdb-docs/02-control-plane/error-model.md#3-catalog)). */
export const ERROR_GROUPS = [
  'plans_and_operations',
  'migrations',
  'evidence_and_policy',
  'authentication_and_authorization',
  'targets_clusters_nodes',
  'backup_and_restore',
  'queries_and_diagnostics',
  'generic',
] as const
export type ErrorGroup = (typeof ERROR_GROUPS)[number]

export interface ErrorDefinition {
  readonly group: ErrorGroup
  /** HTTP status of the problem document. */
  readonly status: number
  /** Where the catalog names another status for a non-problem response. */
  readonly statusNote?: string
  /** The same request may succeed later without changes. */
  readonly retryable: boolean
  /** Short title (RFC 9457). */
  readonly title: string
  /**
   * The public message. Fixed per code: it never contains request data,
   * secrets, raw PostgreSQL DETAIL or exception text. Specific facts go into
   * schema-checked `details`.
   */
  readonly message: string
  readonly remediation?: string
  /**
   * Strict schema of `details`; absent means the code carries no details in v1.
   * A schema that accepts `undefined` (`.optional()`) makes the details optional.
   */
  readonly details?: z.ZodType
}

const BindingValueSchema = z.union([z.string().max(512), z.number(), z.boolean(), z.null()])

const ChangedBindingSchema = z.strictObject({
  binding: z.string().regex(/^[a-zA-Z][a-zA-Z0-9.]{0,63}$/),
  expected: BindingValueSchema.optional(),
  actual: BindingValueSchema.optional(),
  hint: untrustedText(
    512,
    'Human-readable hint, e.g. which migration was applied meanwhile.',
  ).optional(),
})

const IssueSchema = z
  .strictObject({
    path: z.string().max(512).meta({ description: 'JSON Pointer to the offending value.' }),
    code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    message: z.string().max(512),
  })
  .meta({ id: 'ValidationIssue' })

const RuleResultSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9-]+)+$/),
    result: z.enum(['pass', 'fail', 'not_applicable', 'unknown']),
    severity: z.enum(['deny', 'require', 'warn']),
    message: z.string().max(1024),
    remediation: z.string().max(1024).optional(),
    overridableByBreakGlass: z.boolean(),
  })
  .meta({
    id: 'PolicyRuleResult',
    description: 'A rule result without its facts.',
  })

const DependencyRefSchema = z.union([
  MigrationIdSchema,
  z.string().regex(/^baseline:[a-z0-9]+(-[a-z0-9]+)*$/),
])

/** Reasons a bundle is refused by `migrations/format` (and later by ingestion). */
export const BUNDLE_INVALID_REASONS = [
  'invalid_directory_name',
  'directory_mismatch',
  'missing_file',
  'unexpected_file',
  'file_too_large',
  'invalid_utf8',
  'bom',
  'nul',
  'unterminated_string',
  'unterminated_quoted_identifier',
  'unterminated_dollar_quote',
  'unterminated_block_comment',
  'empty_migration',
  'no_statements',
  'verify_file_mismatch',
  'rollback_file_mismatch',
  'duplicate_migration_id',
  'project_mismatch',
] as const

const VerificationCheckSchema = z.strictObject({
  name: untrustedText(128, 'Check name from verify.sql or engine-generated.'),
  layer: z.enum(['L0', 'L1', 'L2', 'L3', 'L4']),
  status: z.enum(['passed', 'failed', 'error', 'no_rows']),
  message: untrustedText(1024, 'Redacted failure description.').optional(),
})

/** Why a visible request was refused with PERMISSION_DENIED (error-model.md §4.1). */
export const PERMISSION_DENIED_REASONS = [
  'human_only',
  'client_kind',
  'role',
  'grant_restriction',
  'tier_unknown',
  'other',
] as const

const PermissionDeniedDetailsSchema = z
  .strictObject({
    action: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/),
    reason: z.enum(PERMISSION_DENIED_REASONS),
    permission: z
      .string()
      .regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/)
      .optional(),
    subjectKind: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .optional(),
  })
  .meta({
    id: 'PermissionDeniedDetails',
    description:
      'The action asked for, the class of refusal (human_only: people only; client_kind: not for this client kind; role: no role holds the permission at this scope; grant_restriction: the grant excludes it; tier_unknown: the tier is not known), the permission the action needs and the kind of subject it is checked at. Never the subject, a role binding or another identity.',
  })

/**
 * Installation preconditions a PRECONDITION_FAILED can name (maturation DBX,
 * error-model.md §4.2). Each has one fixed remediation; neither carries data
 * of the request.
 */
export const PRECONDITION_REASONS = ['node_pki_not_initialized', 'job_key_not_active'] as const
export type PreconditionReason = (typeof PRECONDITION_REASONS)[number]

/** The fixed remediation of each precondition reason (shown by every interface). */
export const PRECONDITION_REMEDIATIONS: Readonly<Record<PreconditionReason, string>> = {
  node_pki_not_initialized:
    'The agent PKI of this installation is not initialized. An operator runs `exponetdb node-pki init --gateway-url <https://host:port> --server-name <dns name> --root-key-out <new file>` once (login exdb_worker), then plans the enrollment again.',
  job_key_not_active:
    'No job-signing key is active. An operator lists the keys with `exponetdb node-pki job-key list` and activates the staged one (`node-pki job-key activate <key id>`), then tries again.',
}

/** The fix of a precondition reason, or `undefined` for a reason this catalog does not know. */
export function preconditionRemediation(reason: string | undefined): string | undefined {
  return PRECONDITION_REASONS.some((r) => r === reason)
    ? PRECONDITION_REMEDIATIONS[reason as PreconditionReason]
    : undefined
}

const PreconditionFailedDetailsSchema = z
  .strictObject({ reason: z.enum(PRECONDITION_REASONS) })
  .meta({
    id: 'PreconditionFailedDetails',
    description:
      'The installation setup step that is missing; an operation that fails with it names the fix in failure.remediation.',
  })

/**
 * The stable error catalog. Codes are never renamed or reused; deprecated codes
 * keep working (versioning.md).
 */
export const ERRORS = {
  // ----- Plans and operations -----
  PLAN_STALE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Plan is stale',
    message: 'The plan no longer matches the target. Create a new plan.',
    remediation: 'Create a new plan for the same change.',
    details: z.strictObject({
      planId: PlanIdSchema,
      changedBindings: z.array(ChangedBindingSchema).min(1).max(32),
    }),
  },
  PLAN_EXPIRED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Plan expired',
    message: 'The plan passed its expiry time. Create a new plan.',
    remediation: 'Create a new plan.',
  },
  ORDER_DIVERGES_FROM_EVIDENCE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Order diverges from evidence',
    message:
      'Production state makes the evidence order of unordered, overlapping migrations impossible.',
    remediation: 'Add an explicit dependsOn edge or reconcile, then create a new plan.',
  },
  PLAN_ALREADY_USED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Plan already used',
    message: 'The plan was already consumed by another request or caller.',
  },
  PLAN_NOT_FOUND: {
    group: 'plans_and_operations',
    status: 404,
    retryable: false,
    title: 'Plan not found',
    message: 'No such plan is visible to the caller.',
    remediation: 'Use a plan id from a plan this caller created, or create a new plan.',
  },
  PLAN_BINDING_ACTOR: {
    group: 'plans_and_operations',
    status: 403,
    retryable: false,
    title: 'Not the plan actor',
    message: 'Only the identity and client that created the plan may use it.',
  },
  PLAN_DENIED: {
    group: 'plans_and_operations',
    status: 403,
    retryable: false,
    title: 'Plan denied',
    message: 'The policy decision for this plan is deny; the plan exists for explanation only.',
    // Maturation AGT (UXT-5 F2): the denying rule ids (catalog values) of a plan an MCP tool just
    // created and stored; its id is the error's planId.
    details: z
      .strictObject({
        rules: z.array(z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9-]+)+$/)).max(32),
      })
      .optional(),
  },
  APPROVAL_REQUIRED: {
    group: 'plans_and_operations',
    status: 409,
    statusNote:
      '202 Accepted with an operation in awaiting_approval when the request can wait; 409 when the kind cannot wait',
    retryable: false,
    title: 'Approval required',
    message: 'The plan needs a human approval before it can run.',
  },
  HUMAN_APPLY_REQUIRED: {
    group: 'plans_and_operations',
    status: 403,
    retryable: false,
    title: 'A person applies this plan',
    message:
      'The plan is critical: only a person applies it, through a Web App session or the CLI, with a fresh re-authentication.',
    remediation:
      'Tell your person what the plan does and give them its id. A plan is bound to the caller who made it, so they make it again themselves (for a rollback `exponetdb migration rollback <migration> --target <target>`), review it with `exponetdb plan show <planId>` and apply it with `exponetdb plan apply <planId>`. An agent cannot apply it.',
    details: z.strictObject({ planId: PlanIdSchema }),
  },
  APPROVALS_PENDING_LIMIT: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Too many operations wait for approval',
    message:
      'This caller already has 20 operations through this client that wait for a human approval; no further one is accepted until some are decided or canceled.',
    remediation:
      'Ask your person to decide the operations that wait (Web App, Approvals), or cancel the ones no longer needed (`operation_cancel`, `POST /operations/{operationId}/cancel`); then apply again. The plan stays active until it expires.',
  },
  REAUTH_REQUIRED: {
    group: 'plans_and_operations',
    status: 401,
    retryable: false,
    title: 'Re-authentication required',
    message: 'A fresh passkey or TOTP proof is needed.',
  },
  APPROVAL_COOLING_PERIOD: {
    group: 'plans_and_operations',
    status: 409,
    retryable: true,
    title: 'Approval cooling period',
    message:
      'A critical self-approval is in its cooling period. Apply again after the time in details, with a fresh re-authentication.',
    details: z.strictObject({ notBefore: TimestampSchema }),
  },
  SELF_APPROVAL_UNACKNOWLEDGED: {
    group: 'plans_and_operations',
    status: 422,
    retryable: false,
    title: 'Self-approval not acknowledged',
    message: 'Approving your own plan must be acknowledged explicitly in the request.',
  },
  SELF_APPROVAL_TWO_STEP: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Self-approval needs its own step',
    message:
      'This plan cannot be applied and self-approved in one request; nothing was applied. The reason is in details.',
    remediation:
      'Apply the plan without selfApprove, then approve it from the approval queue (a critical plan keeps its cooling period).',
    details: z.strictObject({
      reason: z.enum([
        'not_own_plan',
        'no_approval_required',
        'several_approvals_required',
        'critical_plan',
        'web_session_required',
      ]),
    }),
  },
  APPROVAL_BATCH_REFUSED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Batch approval refused',
    message:
      'The batch was refused as a whole; nothing was approved. Details name the first operation that did not qualify and why.',
    remediation:
      'Read the combined impact again, leave out or decide the named operation on its own, and approve the rest again.',
    details: z.strictObject({
      operationId: OperationIdSchema.nullable(),
      reason: z.enum([
        'digest_mismatch',
        'critical_plan',
        'kind_families_differ',
        'classes_differ',
        'tiers_differ',
        'actors_unacknowledged',
        'not_awaiting_approval',
        'approval_expired',
        'plan_stale',
        'permission_denied',
        'policy_denied',
        'self_approval_unacknowledged',
        'duplicate',
        'not_found',
        'break_glass_grant_ended',
      ]),
    }),
  },
  AUTHORIZATION_WINDOW_REFUSED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Authorization window refused',
    message:
      'No window was created; details name the first plan that cannot be listed (or none for the set) and why.',
    remediation:
      "Leave out the named plan (a critical plan, another person's plan, or one that is no longer active), read the combined impact again and create the window anew.",
    details: z.strictObject({
      planId: PlanIdSchema.nullable(),
      reason: z.enum([
        'digest_mismatch',
        'critical_plan',
        'not_own_plan',
        'not_active',
        'other_client',
        'plan_stale',
        'policy_change',
      ]),
    }),
  },
  APPROVAL_NOT_PENDING: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'No approval pending',
    message: 'The operation does not await an approval.',
  },
  APPROVAL_EXPIRED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Approval window passed',
    message:
      'The operation waited for an approval longer than the approval window (4 hours); it is canceled and nothing ran.',
    remediation: 'Plan the change again and approve the new plan within the window.',
  },
  APPROVAL_DUPLICATE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Already decided',
    message: 'This person already decided on this operation.',
  },
  BREAK_GLASS_REQUIRED: {
    group: 'plans_and_operations',
    status: 403,
    retryable: false,
    title: 'Break-glass required',
    message: 'Only a break-glass grant can override the listed rules.',
    details: z.strictObject({ rules: z.array(z.string().max(128)).min(1).max(32) }),
  },
  BREAK_GLASS_UNAVAILABLE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Break-glass unavailable',
    message: 'No break-glass grant can be activated or used for this request.',
    remediation:
      'An activation needs a configured notification channel; a plan needs your own active grant on this target, past its objection window.',
    details: z.strictObject({
      reason: z.enum([
        'notification_channel_not_configured',
        'grant_not_usable',
        'rule_not_overridable',
      ]),
    }),
  },
  BREAK_GLASS_GRANT_ENDED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Break-glass grant ended',
    message:
      'The break-glass grant this plan was made under was revoked or expired; nothing further under it starts.',
    remediation:
      'Plan the change again without the grant, or have the person activate a new grant if the emergency continues.',
    details: z.strictObject({
      grantId: BreakGlassGrantIdSchema,
      state: z.enum(['revoked', 'expired']),
    }),
  },
  BREAK_GLASS_ALREADY_ACTIVE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Break-glass already active',
    message: 'The person already holds an active break-glass grant on a named target.',
    remediation: 'Use the active grant, or revoke it before activating a new one.',
    details: z.strictObject({ grantIds: z.array(BreakGlassGrantIdSchema).min(1).max(5) }),
  },
  BREAK_GLASS_LIMIT_REACHED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Break-glass limit reached',
    message: 'The activation exceeds a break-glass limit of the policy.',
    remediation:
      'Ask for less (a shorter duration or fewer uses), wait until the window allows it, or ask an owner; an owner may change the limit (rule parameters).',
    details: z.strictObject({
      limit: z.enum([
        'activations_per_day',
        'grant_minutes_per_target',
        'tier_duration',
        'tier_uses',
        'degraded_duration',
        'degraded_uses',
      ]),
      max: z.int().min(0),
      riskTier: z.enum(['elevated', 'high', 'critical']).optional(),
    }),
  },
  BREAK_GLASS_REVIEW_OVERDUE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Break-glass reviews overdue',
    message: 'Post-incident reviews of earlier grants of this person are overdue.',
    remediation:
      'Have the overdue grants reviewed (Settings, Break-glass) before a new activation.',
    details: z.strictObject({ grantIds: z.array(BreakGlassGrantIdSchema).min(1).max(32) }),
  },
  BREAK_GLASS_NOTIFICATION_DEGRADED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'No external notification channel',
    message:
      'No external notification channel is enabled, so only the in-product notification would tell the owners.',
    remediation:
      'Acknowledge the degraded notification in the request (acknowledgeDegradedNotification) to activate with the shorter caps, or have an owner enable a webhook channel; an owner may require a channel (rule breakglass.notification-minimum).',
    details: z.strictObject({
      enabledChannels: z.int().min(0),
      degradedAllowed: z.boolean(),
    }),
  },
  BREAK_GLASS_REVIEW_NOT_INDEPENDENT: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Independent review required',
    message:
      'This grant must be reviewed by another owner or admin than the person who activated it.',
    remediation: 'Ask another owner or admin to record the review.',
  },
  BREAK_GLASS_RELEASE_NOT_INDEPENDENT: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Release by another owner required',
    message:
      'A waiting grant is released only by another owner, and only if they and the person who asked have both been active owners, without a change, since 24 hours before it was activated.',
    remediation:
      'Wait until the objection window ends, or ask another owner who has been one for longer.',
  },
  BREAK_GLASS_RULE_NOT_APPLICABLE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Rule does not apply',
    message: 'A named rule cannot apply to this target, so overriding it would grant nothing.',
    remediation: 'Name only rules the denied plan shows as overridable for this target.',
    details: z.strictObject({ rules: z.array(z.string().max(128)).min(1).max(32) }),
  },
  OPERATION_NOT_FOUND: {
    group: 'plans_and_operations',
    status: 404,
    retryable: false,
    title: 'Operation not found',
    message: 'No such operation is visible to the caller.',
    remediation: 'Use an operation id from the operation list.',
  },
  OPERATION_CONFLICT: {
    group: 'plans_and_operations',
    status: 409,
    retryable: true,
    title: 'Operation conflict',
    message: 'Another operation holds the exclusivity domain and the request asked not to wait.',
    details: z.strictObject({ blockingOperationId: OperationIdSchema }),
  },
  OPERATION_NOT_CANCELABLE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Operation cannot be canceled',
    message:
      'Only an operation that has not started (awaiting approval or queued) can be canceled; a running operation is never interrupted.',
    details: z.strictObject({
      state: z.enum([
        'running',
        'verifying',
        'needs_reconciliation',
        'needs_attention',
        'succeeded',
        'failed',
        'verification_failed',
        'canceled',
      ]),
    }),
  },
  OPERATION_NOT_RETRYABLE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Verification cannot be retried',
    message:
      'Only an operation that needs attention after an applied change whose verification could not run or did not finish can be verified again.',
    details: z.strictObject({
      state: z.enum([
        'awaiting_approval',
        'queued',
        'running',
        'verifying',
        'needs_reconciliation',
        'needs_attention',
        'succeeded',
        'failed',
        'verification_failed',
        'canceled',
      ]),
    }),
  },
  OPERATION_NOT_RELEASABLE: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Operation cannot be force-released',
    message:
      'Only an operation that needs attention can be force-released; any other state has its own exit or is finished.',
    remediation:
      'Read the operation: a queued or awaiting operation can be canceled, a running one finishes or is reconciled by the worker.',
    details: z.strictObject({
      state: z.enum([
        'awaiting_approval',
        'queued',
        'running',
        'verifying',
        'needs_reconciliation',
        'needs_attention',
        'succeeded',
        'failed',
        'verification_failed',
        'canceled',
      ]),
    }),
  },
  OPERATION_CANCELLED: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Operation cancelled',
    message: 'The operation was cancelled.',
    // Maturation round 2 (UXT-5 N6): who ended it, where known (an operation's failure.reason).
    details: z
      .strictObject({ reason: z.enum(['approval_rejected', 'canceled_by_requester']) })
      .optional(),
  },
  OUTCOME_UNKNOWN: {
    group: 'plans_and_operations',
    status: 409,
    retryable: false,
    title: 'Outcome unknown',
    message: 'The operation needs reconciliation. Do not retry; wait for reconciliation.',
    // Additive: why a node could not say whether its job ran.
    details: z
      .strictObject({
        reason: z.enum([
          ...NODE_FAILURE_REASONS,
          'lease_expired',
          'agent_return_failed',
          'agent_update_open',
        ]),
      })
      .optional(),
  },
  PRECONDITION_FAILED: {
    group: 'plans_and_operations',
    status: 412,
    retryable: false,
    title: 'Precondition failed',
    message:
      'A precondition of this action is not met: the object changed since it was observed, or a setup step of the installation is missing.',
    // Maturation DBX (error-model.md §4.2): which installation precondition is missing.
    details: PreconditionFailedDetailsSchema.optional(),
  },
  IDEMPOTENCY_KEY_REUSED: {
    group: 'plans_and_operations',
    status: 422,
    retryable: false,
    title: 'Idempotency key reused',
    message: 'The idempotency key was already used for a different request.',
  },
  // ----- Migrations -----
  MIGRATION_CHECKSUM_MISMATCH: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration checksum mismatch',
    message:
      'This migration id is already known with a different checksum. Applied history is immutable.',
    remediation: 'Restore the original bundle and add a new migration for the change.',
    details: z.strictObject({
      migrationId: MigrationIdSchema,
      knownChecksum: ApplyChecksumSchema,
      where: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('target_ledger'), targetId: TargetIdSchema }),
        z.strictObject({ kind: z.literal('bundle_store') }),
      ]),
    }),
  },
  MIGRATION_DEPENDENCY_MISSING: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration dependency missing',
    message: 'A dependency is neither applied on the target nor part of the plan.',
    details: z.strictObject({ missing: z.array(DependencyRefSchema).min(1).max(256) }),
  },
  MIGRATION_DEPENDENCY_UNVERIFIED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration dependency unverified',
    message: 'A dependency is applied but not verified on this production-tier target.',
  },
  MIGRATION_DEPENDENCY_CYCLE: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Migration dependency cycle',
    message: 'The declared dependencies form a cycle.',
    details: z.strictObject({ cycle: z.array(DependencyRefSchema).min(1).max(256) }),
  },
  MIGRATION_DEPENDENCY_UNKNOWN: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Migration dependency unknown',
    message: 'dependsOn names an id that is not in the project stream.',
    // The bundle that declares the dependency and the ids it lacks (TC-022); absent where the
    // code is raised without them.
    details: z
      .strictObject({
        migrationId: DependencyRefSchema,
        missing: z.array(DependencyRefSchema).min(1).max(256),
      })
      .optional(),
  },
  MIGRATION_MANIFEST_INVALID: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Migration manifest invalid',
    message: 'migration.yaml does not match the manifest schema.',
    details: z.strictObject({ errors: z.array(IssueSchema).min(1).max(100) }),
  },
  MIGRATION_BUNDLE_INVALID: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Migration bundle invalid',
    message: 'The bundle layout, encoding or file set is invalid.',
    details: z.strictObject({
      reason: z.enum(BUNDLE_INVALID_REASONS),
      file: z.enum(['migration.yaml', 'up.sql', 'verify.sql', 'down.sql']).optional(),
    }),
  },
  MIGRATION_LINT_BLOCKED: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Blocking lint findings',
    message: 'The bundle has lint findings that block it.',
    details: z.strictObject({
      findings: z
        .array(
          z.strictObject({
            rule: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
            level: z.enum(['error', 'warn', 'info']),
            message: z.string().max(1024),
          }),
        )
        .min(1)
        .max(200),
    }),
  },
  MIGRATION_ALREADY_APPLIED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration already applied',
    message: 'The same id and checksum are already applied on this target.',
  },
  VERIFY_CONSTRUCT_UNSUPPORTED: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'verify.sql construct unsupported',
    message: 'verify.sql uses a construct the admission cannot classify.',
    remediation: 'Rewrite the check with allowlisted built-ins or declare a consumer check.',
    details: z.strictObject({
      construct: untrustedText(
        256,
        'The function, operator, cast, relation or column that was refused.',
      ),
      check: untrustedText(128, 'Name of the check.'),
    }),
  },
  MIGRATION_STATEMENT_FORBIDDEN: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Statement forbidden',
    message: 'A statement class is not allowed in this context.',
    remediation:
      'Use only the statements this file allows: verify.sql holds SELECT checks that return an ok column and never changes data or settings; up.sql does not control the transaction. Remove the statement the finding or details name.',
    // Given for a verify.sql refusal (as VERIFY_CONSTRUCT_UNSUPPORTED); the members are required
    // inside the object so that no exception object can pass as details.
    details: z
      .strictObject({
        construct: untrustedText(256, 'The statement class that was refused.'),
        check: untrustedText(128, 'Name of the verify.sql check.'),
      })
      .optional(),
  },
  MIGRATION_LOCK_TIMEOUT: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration lock timeout',
    message:
      'The advisory lock or lock_timeout was hit; nothing was applied and the plan is consumed.',
    remediation: 'Create a new plan, ideally at a quieter time.',
  },
  MIGRATION_EXECUTION_FAILED: {
    group: 'migrations',
    status: 422,
    retryable: false,
    title: 'Migration execution failed',
    message: 'A migration statement failed.',
    details: z.strictObject({
      sqlstate: z.string().regex(/^[0-9A-Z]{5}$/),
      statementIndex: z.int().min(0),
      position: z.int().min(1).nullable(),
      applyOutcome: z.enum(['not_applied', 'partially_applied', 'unknown']),
    }),
  },
  MIGRATION_REQUIREMENT_UNMET: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration requirement unmet',
    message: 'The PostgreSQL version or an extension requirement is not met.',
  },
  MIGRATION_INCOMPLETE: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration incomplete',
    message:
      'A non-transactional migration on this target stopped part-way; no other schema change is planned until it is resolved.',
    remediation:
      'Look at its operation (operation_list for the target, then operation_get). Still running: wait for its end. Ended: it says why it stopped; correct that cause first, then resume the migration in details.migrationId (migration_resume_plan; CLI: migration resume), with cleanup when a failed index build left an INVALID index. If it shall not be completed, or no resume can be planned, plan giving it up (giveUp; CLI: --give-up): what finished stays, and the target takes migrations again.',
    details: z.strictObject({ migrationId: MigrationIdSchema }),
  },
  MIGRATION_REVERTED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Migration reverted',
    message:
      'The migration was rolled back on this target; its id is neither applied nor verified there again.',
    remediation: 'Write a new migration with a new id.',
    details: z.strictObject({ migrationId: MigrationIdSchema }),
  },
  MIGRATION_ROLLBACK_BLOCKED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Rollback blocked',
    message: 'The rollback cannot be planned in the current state of the target.',
    remediation: 'Roll back the later or dependent migrations first, or write a forward migration.',
    details: z.strictObject({
      migrationId: MigrationIdSchema,
      reason: z.enum(['dependents_applied', 'not_latest', 'no_down_sql']),
    }),
  },
  // Maturation F-10 (2026-12-05): a pending bundle that cannot be discarded.
  MIGRATION_BUNDLE_NOT_DISCARDABLE: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Bundle cannot be discarded',
    message:
      'The bundle is applied on a target, in use by a plan or operation, or needed by another bundle.',
    remediation:
      'applied: roll it back there first (an explicit rollback plan) or keep it and fix forward; partially_applied: resume it or give it up on that target first; in_use: withdraw the plan or let the operation finish; dependents: discard the bundles that depend on it first.',
    details: z.strictObject({
      migrationId: MigrationIdSchema,
      reason: z.enum(['applied', 'partially_applied', 'in_use', 'dependents']),
      targetIds: z.array(TargetIdSchema).max(20).optional(),
      planIds: z.array(PlanIdSchema).max(20).optional(),
      migrationIds: z.array(MigrationIdSchema).max(20).optional(),
    }),
  },
  VERIFICATION_FAILED: {
    group: 'migrations',
    status: 409,
    statusNote: '200 inside an operation record; 409 on synchronous calls',
    retryable: false,
    title: 'Verification failed',
    message: 'Verification ran and failed.',
    details: z.union([
      z.strictObject({ checks: z.array(VerificationCheckSchema).min(1).max(256) }),
      // Additive: a catalog refresh that did not read every repository's whole list (no checks
      // ran), or a backup that its verification did not prove.
      z.strictObject({
        reason: z.enum([
          'backup_check_failed',
          'backup_damaged',
          'backup_not_read',
          ...CATALOG_READ_REASONS,
          ...NODE_FAILURE_REASONS,
          'identity_mismatch',
          'read_again_since',
          // What the system started stopped for something that waited.
          'gave_way',
          // A drill that was over before it said anything about the backup.
          'time_limit',
          'space_reserve',
          'run_lost',
        ]),
      }),
    ]),
  },
  VERIFICATION_ERROR: {
    group: 'migrations',
    status: 409,
    retryable: true,
    title: 'Verification error',
    message: 'Verification could not run.',
    // Additive: a backup run ended, but the repository's list could not be read to confirm it.
    details: z.strictObject({ reason: z.enum(['backup_list_not_read']) }).optional(),
  },
  SCHEMA_FINGERPRINT_MISMATCH: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Schema fingerprint mismatch',
    message: 'The schema fingerprint differs from the expectation.',
  },
  LEDGER_DIVERGENCE: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Ledger divergence',
    message: 'The target ledger and the Control Store mirror disagree; schema changes are blocked.',
    // VC-010: after a Control Store restore (RB-10 step 6) or a hand change on the target.
    remediation:
      'If the target ledger is the truth (after a Control Store restore or a change made by hand), plan adopting it: exponetdb migration ledger reconcile --target and --note (POST /targets/{id}/ledger/reconcile-plans), apply that plan, then plan the change again.',
    details: z.strictObject({
      missing: z
        .array(untrustedText(210, 'A mirrored migration id the target ledger no longer has.'))
        .max(16),
      checksumDiffers: z
        .array(
          untrustedText(210, 'A migration id whose target ledger row differs from the mirror.'),
        )
        .max(16),
      unrecorded: z
        .array(
          untrustedText(
            210,
            'A migration id in the target ledger that no ExponetDB operation of this target wrote.',
          ),
        )
        .max(16),
    }),
  },
  LEDGER_NOT_INITIALIZED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Ledger not initialized',
    message: 'The target has no exponetdb schema or baseline yet.',
  },
  LEGACY_IMPORT_AMBIGUOUS: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Legacy import needs decisions',
    message: 'The import cannot proceed until the listed items are resolved by a human.',
    details: z.strictObject({
      items: z
        .array(z.strictObject({ itemId: z.string().regex(/^[A-Za-z0-9_:-]{1,128}$/) }))
        .min(1)
        .max(1000),
      // Wave 9 (additive): how many items wait, when more than `items` lists.
      total: z.int().min(1).optional(),
    }),
  },
  LEGACY_IMPORT_TRUNCATED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Legacy import report incomplete',
    message:
      'The import report holds fewer global drift items than exist, so it cannot become a baseline.',
    remediation:
      'Narrow the managed schema scope or correct the import inputs so that the drift fits the report, then analyze again.',
    details: z.strictObject({
      // null: the report was analyzed before drift totals were kept; analyze again.
      driftTotal: z.int().min(0).nullable(),
      held: z.int().min(0),
    }),
  },
  // Part A follow-up 3 review (additive): a report analyzed before failing expectations were
  // recorded would excuse every failure of an accepted file at the baseline's verification.
  LEGACY_IMPORT_ANALYSIS_OUTDATED: {
    group: 'migrations',
    status: 409,
    retryable: false,
    title: 'Legacy import analyzed before failures were recorded',
    message:
      'The import report was analyzed before the failing expectations of each file, or the keyed digests of the values they observed, were recorded, so a review decision would not say what it accepts.',
    remediation: 'Analyze the import again and record the decisions on the new report.',
    details: z.strictObject({
      // How many file items of the report have no recorded failures (or no digests of their values).
      items: z.int().min(1),
    }),
  },
  // ----- Evidence and policy -----
  STAGING_EVIDENCE_MISSING: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: false,
    title: 'Staging evidence missing',
    message: 'This checksum has not been applied on the evidence target.',
  },
  STAGING_VERIFICATION_FAILED: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: false,
    title: 'Staging verification failed',
    message:
      'The migration was applied on the evidence target, but verification failed or is pending.',
  },
  STAGING_EVIDENCE_UNREACHABLE: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: true,
    title: 'Staging evidence unreachable',
    message: 'The evidence target cannot be read to confirm evidence.',
  },
  EVIDENCE_CHAIN_MISCONFIGURED: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: false,
    title: 'Evidence chain misconfigured',
    message: 'The evidence configuration of the project or environment is invalid.',
  },
  POLICY_DENIED: {
    group: 'evidence_and_policy',
    status: 403,
    retryable: false,
    title: 'Policy denied',
    message: 'A policy rule denies this change.',
    details: z.strictObject({ rules: z.array(RuleResultSchema).min(1).max(64) }),
  },
  MAINTENANCE_WINDOW_REQUIRED: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: false,
    title: 'Maintenance window required',
    message: 'This change may only run inside a maintenance window.',
  },
  BACKUP_REQUIRED: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: false,
    title: 'Backup required',
    message: 'Policy requires a verified backup newer than the stated age.',
    details: z.strictObject({
      newerThan: z.string().regex(/^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/),
    }),
  },
  BACKUP_NOT_VERIFIED: {
    group: 'evidence_and_policy',
    status: 409,
    retryable: false,
    title: 'Backup not verified',
    message: 'The referenced backup has no successful verification.',
  },
  // ----- Authentication and authorization -----
  UNAUTHENTICATED: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Unauthenticated',
    message: 'Credentials are missing or invalid.',
  },
  TOKEN_EXPIRED: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Token expired',
    message: 'The access token expired. Refresh and retry.',
  },
  INSUFFICIENT_SCOPE: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Insufficient scope',
    message: 'The token lacks the scope this action needs.',
    remediation:
      'Reconnect the client and approve the scope named in requiredScope on the consent page; a client that cannot step up must be connected again with it.',
    details: z.strictObject({ requiredScope: ScopeSchema }),
  },
  PERMISSION_DENIED: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Permission denied',
    message: 'The identity lacks the permission at this scope.',
    remediation: 'Ask an administrator for a role with this permission at this scope.',
    // Maturation AGT (error-model.md §4.1): only facts of the public action catalog and the
    // caller's own grant, never the subject, another identity or a role binding. Sent only
    // where the engine already answers PERMISSION_DENIED, i.e. after its concealment step.
    details: PermissionDeniedDetailsSchema.optional(),
  },
  TARGET_NOT_IN_GRANT: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Target not in grant',
    message: "The token's grant does not include this target.",
  },
  TIER_NOT_PERMITTED: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Tier not permitted',
    message: 'The scope exists only for the other tier.',
  },
  GRANT_REVOKED: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Grant revoked',
    message: 'The grant behind this token was revoked.',
  },
  CLIENT_NOT_APPROVED: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Client not approved',
    message: 'The OAuth client is registered but not approved by an administrator.',
  },
  AUTHORIZATION_REQUEST_INVALID: {
    group: 'authentication_and_authorization',
    status: 400,
    retryable: false,
    title: 'Authorization request invalid',
    message:
      'The authorization request is unknown, expired, already decided or was started in another browser.',
    remediation: 'Start again from the application that asked for access.',
  },
  USER_CODE_INVALID: {
    group: 'authentication_and_authorization',
    status: 400,
    retryable: false,
    title: 'Code not valid',
    message: 'The code is unknown, expired or already used.',
    remediation: 'Check the code the device shows, or start the sign-in on the device again.',
  },
  SCOPE_NOT_DELEGABLE: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Scope not delegable',
    message:
      'A scope cannot be delegated: the identity does not hold its permission, or the client may never receive it.',
    details: z.strictObject({ scopes: z.array(ScopeSchema).max(64) }),
  },
  PRODUCTION_CONFIRMATION_REQUIRED: {
    group: 'authentication_and_authorization',
    status: 400,
    retryable: false,
    title: 'Production confirmation required',
    message: 'Production authority needs an explicit confirmation in the request.',
  },
  CLIENT_METADATA_INVALID: {
    group: 'authentication_and_authorization',
    status: 422,
    retryable: true,
    title: 'Client metadata invalid',
    message: 'The client metadata document could not be fetched safely or is not valid.',
    details: z.strictObject({
      reason: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,63}$/)
        .meta({ description: 'Why the document was refused (fetch or validation rule).' }),
    }),
  },
  AUTHENTICATION_FAILED: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Authentication failed',
    message: 'Sign-in failed. Check what you entered and start again.',
  },
  SESSION_EXPIRED: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Session ended',
    message: 'The session expired, was revoked or was replaced. Sign in again.',
  },
  AMBIGUOUS_CREDENTIALS: {
    group: 'authentication_and_authorization',
    status: 400,
    retryable: false,
    title: 'Ambiguous credentials',
    message: 'A request carries either a session cookie or a bearer token, never both.',
  },
  CSRF_FAILED: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'CSRF check failed',
    message: 'The request comes from another origin or lacks a valid CSRF token for this session.',
  },
  AUTH_CHALLENGE_EXPIRED: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Ceremony expired',
    message: 'The authentication ceremony expired. Start it again.',
  },
  AUTH_CHALLENGE_INVALID: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Ceremony invalid',
    message: 'The authentication ceremony is invalid or was already used. Start it again.',
  },
  LINK_INVALID: {
    group: 'authentication_and_authorization',
    status: 401,
    retryable: false,
    title: 'Link invalid',
    message: 'The link is invalid, already used or expired. Ask for a new one.',
  },
  RECOVERY_REQUIRED: {
    group: 'authentication_and_authorization',
    status: 403,
    retryable: false,
    title: 'Recovery required',
    message:
      'This session was opened with a recovery code. Set up a new passkey and authenticator first.',
  },
  PASSWORD_REJECTED: {
    group: 'authentication_and_authorization',
    status: 422,
    retryable: false,
    title: 'Credential rejected',
    message:
      'The new fallback credential does not meet the policy (length, or a commonly used value).',
    details: z.strictObject({
      reason: z.enum(['too_short', 'too_long', 'common', 'contains_email', 'control_characters']),
    }),
  },
  ENROLLMENT_INCOMPLETE: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Enrollment incomplete',
    message: 'Set up a passkey, the fallback credential and the authenticator first.',
  },
  IDENTITY_EXISTS: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Identity exists',
    message: 'An identity with this e-mail address already exists.',
  },
  IDENTITY_STATE_INVALID: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Identity state',
    message: 'The identity is not in a state that allows this change.',
  },
  BINDING_EXISTS: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Binding exists',
    message: 'The identity already holds this role at this scope.',
  },
  LAST_FACTOR: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Last factor',
    message: 'The last passkey cannot be removed. Add another passkey first.',
  },
  OWNER_INVARIANT: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Owner invariant',
    message: 'The change would leave the installation without an active owner.',
  },
  RESPONSIBILITIES_OPEN: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Responsibilities open',
    message:
      'Somebody who leaves or has left is responsible for service accounts, or set up keys, that would go on without them. Nothing was changed.',
    details: z.strictObject({
      serviceAccounts: z.int().min(0),
      credentials: z.int().min(0),
      serviceAccountIds: z.array(IdentityIdSchema).max(64),
      credentialIds: z.array(z.string().max(64)).max(64),
    }),
  },
  RESPONSIBLE_NOT_ELIGIBLE: {
    group: 'authentication_and_authorization',
    status: 409,
    retryable: false,
    title: 'Responsible person not eligible',
    message: 'This person cannot take over the service account.',
    details: z.strictObject({
      serviceAccountId: IdentityIdSchema,
      reason: z.enum(['not_active', 'same_person', 'missing_permissions']),
      permissions: z.array(z.string().max(64)).max(64),
    }),
  },
  // ----- Targets, clusters, nodes -----
  TARGET_NOT_FOUND: {
    group: 'targets_clusters_nodes',
    status: 404,
    retryable: false,
    title: 'Target not found',
    message: 'No such target is visible to the caller.',
    remediation:
      "Use a path or tgt_ id from the target list. A target outside the caller's roles or this client's consent answers exactly like an unknown one: whoami shows this consent's tiers and targets (UXT-5 F4). Access or a wider consent is your human's decision, and only if the task needs it.",
  },
  TARGET_SUSPENDED: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Target suspended',
    message: 'Writes to this target are blocked.',
    details: z.strictObject({
      reason: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,63}$/)
        .meta({ 'x-extensible-enum': ['identity_mismatch', 'ledger_divergence', 'administrator'] }),
    }),
  },
  TARGET_OBSERVED_ONLY: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Target observed only',
    message:
      'This target is observed only: ExponetDB reads its catalogs and statistics as the observer and never writes to it or reads its rows.',
    remediation:
      'Observed targets (ADR-0039) allow health, schema, drift, statistics and session reads. To change the database, register it as a managed target once it may be written to.',
    details: z.strictObject({ reason: z.enum(['recovery']) }).optional(),
  },
  TARGET_UNAVAILABLE: {
    group: 'targets_clusters_nodes',
    status: 503,
    retryable: true,
    title: 'Target unavailable',
    message: 'ExponetDB cannot connect to the target. This is never reported as empty data.',
  },
  TARGET_CREDENTIAL_INVALID: {
    group: 'targets_clusters_nodes',
    status: 503,
    retryable: false,
    title: 'Target credential invalid',
    message: 'Authentication to PostgreSQL failed; the credential needs rotation or repair.',
  },
  TARGET_TLS_FAILED: {
    group: 'targets_clusters_nodes',
    status: 503,
    retryable: false,
    title: 'Target TLS failed',
    message: 'TLS verification of the target failed.',
  },
  TARGET_IDENTITY_MISMATCH: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Target identity mismatch',
    message:
      'The database does not match the expected target (its identity marker, or its database object); a mismatched marker suspends the target.',
    // VC-071: a copy of the database carries the same marker but is another database object.
    details: z
      .strictObject({
        reason: z.enum(['database_oid']),
        recordedOid: z.string().regex(/^[0-9]{1,10}$/),
        observedOid: z.string().regex(/^[0-9]{1,10}$/),
      })
      .optional(),
  },
  TARGET_READ_ONLY: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Target is read-only',
    message:
      'The PostgreSQL behind the target is a standby (in recovery) or read-only; nothing was written.',
    remediation:
      'Check which instance the endpoints of the cluster reach: the primary is the one that is not in recovery. After a promotion, plan the change again.',
  },
  CLUSTER_IDENTITY_MISMATCH: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Cluster identity mismatch',
    message: 'The cluster system identifier does not match the pinned value.',
    remediation:
      'The address reaches another PostgreSQL instance than the one this cluster is pinned to; check the host and the port. Nothing was written.',
    // VC-074: planning an endpoint of another instance names both identifiers (not secret).
    details: z
      .strictObject({
        pinned: z.string().regex(/^[0-9]{1,20}$/),
        observed: z.string().regex(/^[0-9]{1,20}$/),
      })
      .optional(),
  },
  TARGET_REGISTRATION_REFUSED: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Target registration refused',
    message:
      'The database cannot be registered as this target; nothing in it was changed. The reason names what was found.',
    remediation:
      'A Control Store, a database marked by another installation or another target, and a database with an exponetdb schema but no marker are never adopted; register a different database.',
    details: z.strictObject({
      reason: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,63}$/)
        .meta({
          'x-extensible-enum': [
            'control_store',
            'foreign_installation',
            'other_target',
            'generation_mismatch',
            'schema_exists_without_marker',
            'marker_unreadable',
            'database_mismatch',
            'cluster_hosts_control_store',
            'unsupported_version',
            'credential_missing',
            'lock_unavailable',
            'ledger_owner_cannot_create',
            'event_trigger_function_owner',
            'stamp_failed',
          ],
        }),
    }),
  },
  REGISTRY_CONFLICT: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Registry conflict',
    message:
      'This is not possible in the current state; the reason in the details says why (for example a name, path or address that is taken, or an object in the wrong state).',
    details: z.strictObject({
      // Only with point_in_time_outside_window: the times that can be reached; null when none is proven.
      window: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }).nullable().optional(),
      reason: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,63}$/)
        .meta({
          'x-extensible-enum': [
            'slug_taken',
            'path_taken',
            'address_taken',
            'database_taken',
            'cluster_not_confirmed',
            'cluster_already_confirmed',
            'cluster_retired',
            'evidence_cycle',
            'evidence_other_product',
            'tier_in_use',
            'target_state',
            'endpoint_retired',
            'database_not_found',
            'database_retired',
            'database_in_use',
            'cluster_in_use',
            'server_retired',
            'server_in_use',
            'no_active_endpoint',
            'cluster_pooler_only',
            'observer_credential_missing',
            'system_identifier_taken',
            'credential_missing',
            'exception_active',
            'exception_not_active',
            'cluster_unmapped',
            'cluster_not_agent_managed',
            'postgres_ca_missing',
            'ca_bundle_lacks_postgres_ca',
            'role_missing',
            'cluster_ambiguous',
            'egress_addresses_unknown',
            'role_privileges',
            'role_superuser',
            'tls_name_not_registered',
            'credential_pending',
            'job_key_already_staged',
            'job_key_not_staged',
            'job_key_not_trusted',
            'job_key_trust_unproven',
            'job_key_not_retiring',
            'job_key_still_trusted',
            'job_key_not_addable',
            'job_key_not_removable',
            'job_key_overlap',
            'job_keys_invalid',
            // Node plans (TC-056): the server or the host state that refuses the change.
            'postgres_not_running',
            'config_include_missing',
            'config_parameter_conflict',
            'config_plan_changed',
            'extension_not_available',
            'extension_already_installed',
            'extension_not_installed',
            // Wave 8, drift acceptance: the finding is already resolved; the
            // target's current schema could not be read completely.
            'finding_resolved',
            'snapshot_incomplete',
            // Wave 9 Part B, backups and restores (ADR-0036 to ADR-0038).
            'repository_location_taken',
            'repository_retired',
            'repository_not_adopted_observed',
            'repository_other_cluster',
            'repository_runs_not_allowed',
            'repository_in_use',
            'run_active',
            'restore_not_discardable',
            'policy_repository_unknown',
            // ADR-0044: a restore drill on another machine.
            'policy_drill_node_omitted',
            'drill_node_not_named',
            'drill_node_is_source',
            'drill_node_holds_cluster',
            'backup_not_found',
            'backup_not_verified',
            'wal_not_continuous',
            'point_in_time_outside_window',
            'no_backup_selectable',
            'repository_engine_below_floor',
            // ADR-0036 §4: an unencrypted repository (declared or observed) has no key to attest.
            'repository_unencrypted',
            // ADR-0036 §2 and §5: a directory has no provider lock, restic no pgBackRest sub-keys.
            'check_not_applicable',
            'check_in_future',
            // The check of the sub-keys was published with pgBackRest 2.59.3 on 2026-10-04.
            'check_before_advisory',
            // Declared without a lock: only a check made after the declaration outweighs it.
            'check_before_adoption',
            // Nothing read the engine's version yet: refresh the catalog first.
            'repository_engine_unknown',
            // VC-062: no wal.archive_status@1 time for the archive yet; a catalog refresh records it.
            'archive_time_unknown',
            // ADR-0047 §6: to the end of the archive only a backup of the newest timeline leads.
            'backup_before_timeline_change',
            // OD-70 (d): no revision of the project is unreferenced and older than 90 days.
            'nothing_to_purge',
            // OD-54 (a), registry.cluster.adopt_agent: only an external cluster is adopted, by
            // an enrolled node that is live (active or degraded, with a recent heartbeat).
            'cluster_not_external',
            'node_not_served',
            // ADR-0043 §1, registry.cluster.member.add and .remove.
            'member_is_primary',
            'member_exists',
            'cluster_has_member',
            'member_not_found',
            'member_has_standby',
            // The named node serves another server than the one that answers for the cluster.
            'node_not_of_cluster',
            // ADR-0042 §8, node.agent.update: the release of this Control Plane's image.
            'agent_release_missing',
            'agent_release_not_newer',
            'agent_release_incompatible',
          ],
        }),
    }),
  },
  NODE_OFFLINE: {
    group: 'targets_clusters_nodes',
    status: 503,
    retryable: true,
    title: 'Node offline',
    message: 'No heartbeat from the node within the threshold.',
  },
  NODE_REVOKED: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Node revoked',
    message: 'The node identity was revoked.',
  },
  CAPABILITY_UNAVAILABLE: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Capability unavailable',
    message:
      'The capability is not available here: the node does not report this capability version, the cluster is external, or a required extension is missing (see details).',
    remediation:
      'When details.reason is extension_missing, install the named extension on the target (add it to shared_preload_libraries, restart, then CREATE EXTENSION) and wait for the next sample.',
    // Optional: a node without the capability and an external cluster carry no details.
    details: z
      .union([
        z.strictObject({
          reason: z.enum(['extension_missing']),
          extension: z.enum(['pg_stat_statements']),
        }),
        // Additive: the node refused the job itself.
        // agent_update_by_hand: this agent cannot be updated through ExponetDB yet (ADR-0042 §7).
        z.strictObject({
          reason: z.enum([
            'capability_unsupported',
            'capability_disabled',
            'capability_replaced',
            'agent_update_by_hand',
          ]),
        }),
      ])
      .optional(),
  },
  JOB_EXPIRED: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Job expired',
    message: 'The job did not run within its time window.',
    details: z.strictObject({ reason: z.enum(NODE_FAILURE_REASONS) }).optional(),
  },
  NODE_PROTOCOL_UNSUPPORTED: {
    group: 'targets_clusters_nodes',
    status: 400,
    retryable: false,
    title: 'Node protocol unsupported',
    message:
      'The agent and the gateway have no protocol major in common, or a protocol header is missing.',
    remediation: 'Install an agent version that speaks a protocol major the gateway supports.',
  },
  NODE_ENROLLMENT_REFUSED: {
    group: 'targets_clusters_nodes',
    status: 401,
    retryable: false,
    title: 'Enrollment refused',
    message: 'The enrollment token is unknown, expired, already used or does not match.',
    remediation: 'Create a new enrollment token for the server and enroll again.',
  },
  NODE_PROOF_INVALID: {
    group: 'targets_clusters_nodes',
    status: 400,
    retryable: false,
    title: 'Node proof invalid',
    message: 'A proof of key possession or a node signature does not verify.',
  },
  NODE_ALREADY_ENROLLED: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Node already enrolled',
    message: 'The server already has a node that is not revoked or decommissioned.',
    remediation: 'Revoke or decommission the existing node first.',
  },
  NODE_CERTIFICATE_REFUSED: {
    group: 'targets_clusters_nodes',
    status: 403,
    retryable: false,
    title: 'Node certificate refused',
    message:
      "The client certificate is not the node's current certificate, or the node's state does not allow the request.",
  },
  NODE_CAPABILITY_FAILED: {
    group: 'targets_clusters_nodes',
    status: 422,
    retryable: false,
    title: 'Node capability failed',
    message:
      'The node did not carry out a step of the operation; the reason names why. This step changed nothing on the host.',
    details: z
      .strictObject({ reason: z.enum([...NODE_FAILURE_REASONS, 'agent_update_refused']) })
      .optional(),
  },
  NODE_AGENT_UPDATE_NOT_KEPT: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Agent update not kept',
    message:
      'The new agent version did not stay: the host went back to the version that was installed before, or never left it.',
    details: z.strictObject({ reason: z.enum(AGENT_UPDATE_END_REASONS) }).optional(),
  },
  HBA_WOULD_LOCK_OUT: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'pg_hba block would lock ExponetDB out',
    message:
      'The planned pg_hba rules would cut off an access that ExponetDB needs: the first rule that matches it rejects it or answers with another method.',
    remediation:
      'Change the rules so that the named access is kept (a rule for it before any reject), or name it in protectedAccess; the agent checks the written file again and puts the previous one back.',
    details: z.strictObject({
      role: z.string().max(64).meta({ description: 'The role of the access that would be lost.' }),
      database: z.string().max(64),
      address: z
        .string()
        .max(45)
        .meta({ description: 'A client address, or local for the socket.' }),
      method: z.enum(['scram-sha-256', 'peer']),
      rule: z
        .int()
        .min(1)
        .max(64)
        .meta({ description: 'The 1-based planned rule that decides it.' }),
    }),
  },
  EVENT_TRIGGERS_ENABLED: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Event triggers are enabled',
    message:
      'The database has enabled event triggers, and its PostgreSQL version (16) cannot keep them from running for one extension change.',
    remediation:
      'As a superuser, disable the named event triggers in that database (ALTER EVENT TRIGGER <name> DISABLE), inspect and plan the extension change again, apply it, then enable them again (ALTER EVENT TRIGGER <name> ENABLE). From PostgreSQL 17 on this is not needed.',
    details: z.strictObject({
      eventTriggers: z
        .array(z.string().max(256))
        .min(1)
        .max(64)
        .meta({ description: 'The enabled event triggers by name, the first 64.' }),
    }),
  },
  NODE_OBSERVATION_STALE: {
    group: 'targets_clusters_nodes',
    status: 409,
    retryable: false,
    title: 'Node observation missing or stale',
    message:
      'No node-signed observation of this cluster is recent enough to plan against (at most 10 minutes).',
    remediation:
      'Inspect the cluster through the node (node inspect <node> --cluster <cluster> --capability <capability>), then plan again.',
    details: z.strictObject({
      capability: z
        .string()
        .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+@[1-9][0-9]{0,3}$/)
        .meta({ description: 'The capability to inspect first.' }),
    }),
  },
  // ----- Backup and restore -----
  BACKUP_FAILED: {
    group: 'backup_and_restore',
    status: 422,
    retryable: false,
    title: 'Backup failed',
    message: 'The backup failed.',
  },
  BACKUP_REPOSITORY_UNAVAILABLE: {
    group: 'backup_and_restore',
    status: 503,
    retryable: true,
    title: 'Backup repository unavailable',
    message: 'The backup repository cannot be reached.',
    details: z
      .strictObject({ reason: z.enum(['repository_missing', 'repository_unreadable', 'retired']) })
      .optional(),
  },
  RESTORE_TARGET_MISMATCH: {
    group: 'backup_and_restore',
    status: 409,
    retryable: false,
    title: 'Restore target mismatch',
    message:
      'The destination is not the target named in the plan, or its identity or tier differs.',
    details: z.strictObject({ reason: z.enum(['identity_mismatch']) }).optional(),
  },
  RESTORE_SOURCE_INVALID: {
    group: 'backup_and_restore',
    status: 409,
    retryable: false,
    title: 'Restore source invalid',
    message:
      'The backup is missing or incomplete, or the WAL range does not cover the requested point in time.',
  },
  RESTORE_FAILED: {
    group: 'backup_and_restore',
    status: 422,
    retryable: false,
    title: 'Restore failed',
    message: 'The restore failed.',
  },
  FEATURE_NOT_ACTIVATED: {
    group: 'backup_and_restore',
    status: 409,
    retryable: false,
    title: 'Not activated on this installation',
    message:
      'This installation has not activated the action for this tier: backup runs and restores stay off until the evidence they need exists.',
    remediation:
      'An operator activates it with EXPONETDB_BACKUP_EXECUTION or EXPONETDB_RESTORE_EXECUTION after the pre-Wave-11 drills passed; until then plan it only. A recovery that cannot wait runs from the offline script of the repository (exponetdb restore runbook), with RESTORE_TYPE=time and RESTORE_TARGET just before the damage.',
    details: z.strictObject({
      setting: z.enum(['EXPONETDB_BACKUP_EXECUTION', 'EXPONETDB_RESTORE_EXECUTION']),
      current: z.enum(['disabled', 'nonprod', 'scratch', 'all']),
    }),
  },
  // ----- Queries and diagnostics -----
  QUERY_NOT_READ_ONLY: {
    group: 'queries_and_diagnostics',
    status: 422,
    retryable: false,
    title: 'Query not read-only',
    message: 'The statement was classified as writing. Use a migration for changes.',
    remediation: 'Write the change as a migration bundle, lint and plan it, then apply the plan.',
  },
  QUERY_CONSTRUCT_UNSUPPORTED: {
    group: 'queries_and_diagnostics',
    status: 422,
    retryable: false,
    title: 'Query construct unsupported',
    message: 'The query uses a construct the admission cannot classify as free of side effects.',
    details: z.strictObject({
      construct: untrustedText(256, 'The function, operator, cast or relation that was refused.'),
    }),
  },
  QUERY_TIMEOUT: {
    group: 'queries_and_diagnostics',
    status: 408,
    retryable: true,
    title: 'Query timeout',
    message: 'The statement timeout was reached.',
  },
  QUERY_FAILED: {
    group: 'queries_and_diagnostics',
    status: 422,
    retryable: false,
    title: 'Query failed',
    message:
      'The statement failed on the target; only its SQLSTATE is returned (a server message can quote data).',
    remediation: 'Look up the SQLSTATE, correct the statement and run it again.',
    details: z.strictObject({ sqlstate: z.string().regex(/^[0-9A-Z]{5}$/) }),
  },
  QUERY_CANCELED: {
    group: 'queries_and_diagnostics',
    status: 409,
    retryable: false,
    title: 'Query canceled',
    message: 'The query was canceled before it finished; no rows are returned.',
    remediation: 'Run it again if you still need it, with a narrower statement or a lower row cap.',
  },
  QUERY_RESULT_TOO_LARGE: {
    group: 'queries_and_diagnostics',
    status: 413,
    retryable: false,
    title: 'Query result too large',
    message: 'The row or byte cap was reached.',
    details: z.strictObject({
      cap: z.strictObject({ kind: z.enum(['rows', 'bytes']), limit: z.int().min(1) }),
    }),
  },
  QUERY_PARSE_ERROR: {
    group: 'queries_and_diagnostics',
    status: 422,
    retryable: false,
    title: 'Query parse error',
    message: 'The parser rejected the statement.',
    details: z.strictObject({ position: z.int().min(1) }),
  },
  DATA_READ_NOT_PERMITTED: {
    group: 'queries_and_diagnostics',
    status: 403,
    retryable: false,
    title: 'Data read not permitted',
    message: 'Data reads are disabled on this target or tier for this client.',
    remediation:
      'The data.read policy rule of the target decides who reads its rows; by default production rows are for people only. Read a non-production target, or ask a person to run the read.',
    // OD-68 (b): an agent reads rows only where the cluster declared a memory limit.
    // agents_restricted: the statement names a column not granted to exponetdb_agent, or the role is missing or unfit.
    details: z
      .strictObject({
        reason: z.enum(['target_memory_unlimited', 'columns_not_granted', 'agent_role_unfit']),
      })
      .optional(),
  },
  STATEMENT_NOT_AVAILABLE: {
    group: 'queries_and_diagnostics',
    status: 404,
    retryable: false,
    title: 'Statement not available',
    message:
      'The target does not hold a statement with this digest now, or it could not be read live; no stored or invented text is returned.',
    remediation:
      'Open the raw view from a current sessions list while the statement is still running or held, and make sure the target is reachable.',
    details: z.strictObject({
      reason: z.enum(['not_held', 'target_unreachable', 'digest_mismatch', 'extension_missing']),
    }),
  },
  SAMPLE_STALE: {
    group: 'queries_and_diagnostics',
    status: 503,
    statusNote: '200 with a warning when stale data is returned and labeled as stale',
    retryable: true,
    title: 'Sample stale',
    message: 'The diagnostics are older than the freshness threshold and a live read failed.',
  },
  // ----- Generic -----
  VALIDATION_FAILED: {
    group: 'generic',
    status: 422,
    retryable: false,
    title: 'Validation failed',
    message: 'The request does not match the contract.',
    remediation: 'Correct the fields listed in details and send the request again.',
    details: z.strictObject({ errors: z.array(IssueSchema).min(1).max(100) }),
  },
  NOT_FOUND: {
    group: 'generic',
    status: 404,
    retryable: false,
    title: 'Not found',
    message: 'No such resource is visible to the caller.',
    remediation: 'Use an id from a list the caller can see.',
  },
  CONFLICT: {
    group: 'generic',
    status: 409,
    retryable: false,
    title: 'Conflict',
    message: 'The resource changed (If-Match did not match).',
  },
  SECRET_KEY_UNAVAILABLE: {
    group: 'generic',
    status: 503,
    retryable: false,
    title: 'Master key unavailable',
    message:
      'A master key this request needs is not in the keyring the server loaded; the values it protects cannot be read (RB-14).',
    // VC-011: key ids are not secret; the keyring status names the same id.
    details: z.strictObject({ keyId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/) }).optional(),
  },
  CONTROL_STORE_VOLUME_FULL: {
    group: 'generic',
    status: 507,
    retryable: false,
    title: 'Control Store volume full',
    message:
      'The Control Store fills nine tenths of its configured volume; bundles are not stored until there is room (RB-17).',
    // OD-70 (b): the database's own size and the configured volume (EXPONETDB_CONTROL_STORE_VOLUME_BYTES).
    details: z
      .strictObject({ usedBytes: z.int().min(0), volumeBytes: z.int().positive() })
      .optional(),
  },
  RATE_LIMITED: {
    group: 'generic',
    status: 429,
    retryable: true,
    title: 'Rate limited',
    message: 'Too many requests. Retry after the time in Retry-After.',
    // The same time as the Retry-After header of a REST answer, for MCP, which has no header.
    details: z.strictObject({ retryAfterSeconds: z.int().positive() }).optional(),
  },
  AUDIT_CLOCK_SKEW: {
    group: 'generic',
    status: 503,
    retryable: true,
    title: 'Audit chain ahead of the clock',
    message:
      'The newest audit event lies ahead of the database clock, so no audited change can be recorded. Nothing was changed.',
    remediation:
      'Correct the clock of the Control Store host (NTP). Audited changes resume once the database clock passes headAt; until then reads keep working. See RB-16 in incident-model.md.',
    details: z.strictObject({ headAt: TimestampSchema, databaseNow: TimestampSchema }),
  },
  CONTROL_PLANE_DEGRADED: {
    group: 'generic',
    status: 503,
    retryable: true,
    title: 'Control Plane degraded',
    message: 'ExponetDB itself is not ready. This says nothing about the target databases.',
  },
  INTERNAL: {
    group: 'generic',
    status: 500,
    retryable: true,
    title: 'Internal error',
    message: 'An unexpected error occurred. Quote the request id when reporting it.',
  },
} as const satisfies Record<string, ErrorDefinition>

export type ErrorCode = keyof typeof ERRORS

export function isErrorCode(value: string): value is ErrorCode {
  return Object.hasOwn(ERRORS, value)
}

export const ERROR_CODES: readonly ErrorCode[] = Object.keys(ERRORS).filter(isErrorCode)

export function errorDefinition(code: ErrorCode): ErrorDefinition {
  return ERRORS[code]
}

/** The ExponetDB error code on the wire. Open: clients must handle codes they do not know. */
export const ErrorCodeSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
  .meta({ 'x-extensible-enum': ERROR_CODES, description: 'Stable ExponetDB error code.' })

/** `PLAN_STALE` → `https://db.exponet.cloud/errors/plan-stale`. */
export function errorTypeUri(code: ErrorCode): string {
  return `https://db.exponet.cloud/errors/${code.toLowerCase().replaceAll('_', '-')}`
}

const errorBody = {
  code: ErrorCodeSchema,
  message: z.string().max(1024),
  retryable: z.boolean(),
  details: z
    .record(z.string(), z.unknown())
    .optional()
    .meta({ description: 'Code-specific details; schema per code in the catalog.' }),
  remediation: z.string().max(1024).optional(),
  resolution: ResolutionSchema.optional().meta({
    description:
      'Maturation AGT, additive: who acts next (retry, wait, replan, fix_input, ask_human, ask_admin, none) and when to look again; the catalog class of the code.',
  }),
  requestId: RequestIdSchema,
  operationId: OperationIdSchema.optional(),
  planId: PlanIdSchema.optional(),
}

/** RFC 9457 problem document with the ExponetDB extensions (error-model.md §2). */
export const ProblemSchema = z
  .object({
    type: z.url(),
    title: z.string().max(128),
    status: z.int().min(400).max(599),
    ...errorBody,
  })
  .meta({
    id: 'Problem',
    description: 'application/problem+json (RFC 9457) with the ExponetDB error fields.',
  })
export type Problem = z.infer<typeof ProblemSchema>

/**
 * The MCP tool error: the problem body without HTTP fields. It is sent as text in
 * the tool result, not as `structuredContent`: clients validate `structuredContent`
 * against the tool's success schema (error-model.md §2).
 */
export const ToolErrorSchema = z.object(errorBody).meta({ id: 'ToolError' })
export type ToolError = z.infer<typeof ToolErrorSchema>

export const ValidationIssueSchema = IssueSchema
export const PolicyRuleResultSchema = RuleResultSchema
export type PolicyRuleResult = z.infer<typeof RuleResultSchema>
