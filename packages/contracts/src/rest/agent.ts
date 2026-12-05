import * as z from 'zod'
import {
  ApplyChecksumSchema,
  GrantIdSchema,
  IdentityIdSchema,
  MigrationIdSchema,
  OAuthClientIdSchema,
  PlanIdSchema,
  TargetIdSchema,
  TierSchema,
  TimestampSchema,
} from '../common.ts'
import { DependencyRefSchema, MigrationNameSchema } from '../manifest/migration.ts'
import { ResolutionSchema } from '../resolution.ts'
import { ClientKindSchema, ScopeSchema } from '../scopes.ts'

/*
 * Reads an agent needs to know where it stands (maturation AGT, 2026-12-05;
 * tool-catalog.md §13). Each is also a REST read, so the CLI and the Web App
 * see the same facts (C-9).
 */

/**
 * `GET /me/credential`: the calling credential as the server sees it. No
 * secret, no token, no other identity: the caller's own identity id, its
 * client, the grant or key id, the scopes, the tier and target restrictions,
 * and how many of its own operations through this client wait for a person.
 */
export const CallerCredentialSchema = z
  .object({
    identity: z.object({
      identityId: IdentityIdSchema,
      kind: z.enum(['human', 'service']),
    }),
    client: z.object({
      kind: ClientKindSchema,
      clientId: OAuthClientIdSchema.nullable(),
    }),
    credential: z.object({
      type: z.enum(['access_token', 'api_key', 'session']),
      grantId: GrantIdSchema.nullable(),
    }),
    resource: z.enum(['mcp', 'api', 'web']),
    scopes: z.array(ScopeSchema).max(64),
    restrictions: z.object({
      tiers: z.array(TierSchema).max(2),
      targets: z.union([
        z.object({ kind: z.literal('all') }),
        z.object({ kind: z.literal('list'), targetIds: z.array(TargetIdSchema).max(200) }),
      ]),
    }),
    awaitingApproval: z.int().min(0).meta({
      description:
        "This caller's operations through this client that wait for a person's approval (list them with operation_list {state: awaiting_approval, actor: self}); at most 20 may wait at once.",
    }),
  })
  .meta({
    id: 'CallerCredential',
    description:
      'The calling credential: identity, client, grant, scopes and restrictions. What is allowed is still decided per call by the roles, the grant and the policy.',
  })
export type CallerCredential = z.infer<typeof CallerCredentialSchema>

/** `GET /projects/{projectId}/bundles`: the stored bundles of a project, newest revision each. */
export const BundleSummarySchema = z
  .object({
    migrationId: MigrationIdSchema,
    name: MigrationNameSchema,
    checksum: ApplyChecksumSchema,
    revision: z.int().min(1),
    transactional: z.boolean(),
    dependsOn: z.array(DependencyRefSchema).max(64),
    ingestedAt: TimestampSchema,
  })
  .meta({ id: 'MigrationBundleSummary' })
export type BundleSummary = z.infer<typeof BundleSummarySchema>

/** One requirement of a plan, explained: who imposed it and who can satisfy it. */
const ExplainedRequirementSchema = z.object({
  kind: z.enum(['approval', 'reauth', 'backup', 'maintenance_window', 'break_glass']),
  imposedBy: z.array(z.string().max(128)).max(32).meta({
    description: 'The policy rules whose failure imposes it.',
  }),
  satisfiedBy: z.enum(['person', 'admin', 'agent']).meta({
    description:
      'person: a person must act (approve, re-authenticate, use break-glass); admin: an administrator must provide something (a verified backup); agent: the caller can (apply inside the window).',
  }),
  howToSatisfy: z.string().max(512),
})

/**
 * `plan_explain` (a read of `GET /plans/{id}`): why the stored decision of a
 * plan is what it is, and what would satisfy it. Built from the plan's own
 * stored policy evaluation; it evaluates nothing again and stores nothing.
 */
export const PlanExplanationSchema = z
  .object({
    planId: PlanIdSchema,
    kind: z.string().max(64),
    state: z.string().max(32),
    decision: z.enum(['allow', 'require', 'deny']),
    tier: TierSchema.nullable(),
    expiresAt: TimestampSchema,
    operationId: z.string().max(64).nullable(),
    requirements: z.array(ExplainedRequirementSchema).max(16),
    denials: z
      .array(
        z.object({
          rule: z.string().max(128),
          result: z.enum(['fail', 'unknown']),
          message: z.string().max(1024),
          remediation: z.string().max(1024).optional(),
          overridableByBreakGlass: z.boolean(),
        }),
      )
      .max(64),
    warnings: z
      .array(z.object({ rule: z.string().max(128), message: z.string().max(1024) }))
      .max(64),
    resolution: ResolutionSchema,
  })
  .meta({
    id: 'PlanExplanation',
    description:
      "Why a stored plan's decision is allow, require or deny, which rules caused each requirement, who can satisfy it, and the next step. Read only; evaluates nothing again.",
  })
export type PlanExplanation = z.infer<typeof PlanExplanationSchema>
