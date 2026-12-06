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
import { BundleSubmissionSchema } from '../manifest/bundle.ts'
import { DependencyRefSchema, MigrationNameSchema } from '../manifest/migration.ts'
import { ProjectDefaultsSchema } from '../manifest/project.ts'
import { ResolutionSchema } from '../resolution.ts'
import { ClientKindSchema, ScopeSchema } from '../scopes.ts'
import { MigrationLintResultSchema } from './resources.ts'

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
      description: 'Own operations through this client awaiting approval (at most 20).',
    }),
  })
  .meta({
    id: 'CallerCredential',
    description: 'The calling credential; what is allowed is still decided per call.',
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
      'person: approve, re-authenticate or break-glass; admin: e.g. a verified backup; agent: the caller can.',
  }),
  howToSatisfy: z.string().max(512),
  // UXT-5 F10, on an approval: may the person behind the plan approve it themselves (null:
  // unknown), apply before when, and how long the operation then waits.
  selfApproval: z.boolean().nullable().optional(),
  applyBefore: TimestampSchema.optional(),
  approvalWindowSeconds: z.int().min(1).optional(),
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
          findings: z
            .array(
              z.object({
                migrationId: z.string().max(210),
                rule: z.string().max(64),
                message: z.string().max(1024).meta({ untrusted: true }),
                remediation: z.string().max(512).nullable(),
                file: z.string().max(32).nullable(),
                statementIndex: z.int().min(0).nullable(),
              }),
            )
            .max(20)
            .optional()
            .meta({
              description:
                "For migration.lint-errors (maturation round 2, UXT-5 N9): the blocking findings themselves, from the plan's stored analysis (at most 20; the message quotes the bundle's text: untrusted).",
            }),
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
    description: "Why a stored plan's decision is what it is, and the next step.",
  })
export type PlanExplanation = z.infer<typeof PlanExplanationSchema>

/**
 * `POST /targets/{target}/migrations/validate` (maturation AGT, UXT-5 F1): what
 * an agent needs to write a bundle for a target, decided on the target (so a
 * grant restricted to targets or a tier can use it): the execution role
 * aliases the target's environment resolves, and optionally the lint of
 * bundles with every finding at once. Reads no target database, stores nothing.
 */
export const MigrationValidateRequestSchema = z
  .strictObject({
    bundles: z.array(BundleSubmissionSchema).max(50).optional(),
    defaults: ProjectDefaultsSchema.optional(),
    postgresMajor: z.union([z.literal(16), z.literal(17), z.literal(18)]).optional(),
  })
  .meta({ id: 'MigrationValidateRequest' })

export const MigrationValidationSchema = z
  .object({
    targetId: TargetIdSchema,
    executionRoleAliases: z.array(z.string().max(63)).max(64).meta({
      description: 'Aliases this target resolves; name one as defaults.role or execution.role.',
    }),
    lint: MigrationLintResultSchema.nullable(),
  })
  .meta({ id: 'MigrationValidation' })
export type MigrationValidation = z.infer<typeof MigrationValidationSchema>
export type MigrationValidateRequest = z.infer<typeof MigrationValidateRequestSchema>
