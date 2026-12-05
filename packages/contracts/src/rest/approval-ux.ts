import * as z from 'zod'
import { ActionClassSchema, ActionIdSchema } from '../actions.ts'
import {
  ClusterIdSchema,
  NodeIdSchema,
  OAuthClientIdSchema,
  OperationIdSchema,
  PlanIdSchema,
  Sha256DigestSchema,
  TargetIdSchema,
  TargetPathSchema,
} from '../common.ts'
import { ApprovalViewSchema } from './access.ts'
import { LockSeveritySchema } from './migrations.ts'
import { ActorSchema, OperationStateSchema } from './resources.ts'

/*
 * Approval and confirmation UX of the 2026-12 maturation initiative
 * (workstream APR): the combined impact of a set of stored plans (P7), batch
 * approval (D-9). Everything here is derived from stored plan bodies and the
 * Control Store; no live read of a target, no new data. Response objects
 * are open; request objects are strict.
 */

/** At most this many operations in one batch approval and plans in one window (D-8, D-9). */
export const PLAN_SET_MAX = 25

const count = z.int().min(0)

/** One plan of a set, as stored: no content, no statement text (the plan page shows those). */
export const PlanSetItemSchema = z
  .object({
    planId: PlanIdSchema,
    planHash: Sha256DigestSchema,
    operationId: OperationIdSchema.nullable(),
    kind: ActionIdSchema,
    class: ActionClassSchema,
    tier: z.enum(['prod', 'nonprod']).nullable().meta({
      description: 'The tier the plan recorded; null when unknown (treated as production).',
    }),
    actor: ActorSchema,
    clientId: OAuthClientIdSchema.nullable(),
    targetId: TargetIdSchema.nullable(),
    targetPath: TargetPathSchema.nullable().meta({
      description: 'Registry data recorded in the plan; render as untrusted text.',
    }),
    clusterId: ClusterIdSchema.nullable(),
    nodeId: NodeIdSchema.nullable(),
    lockSeverity: LockSeveritySchema.nullable().meta({
      description: 'A migration plan: the strongest lock its analysis found; null for other kinds.',
    }),
    destructive: z.boolean().nullable().meta({
      description:
        'A migration plan: whether its analysis found a destructive change; null when the plan does not say.',
    }),
    evidence: z.string().max(64).nullable().meta({
      description:
        'A production migration plan: the evidence state it recorded (`present`, `missing`, ...); null when not recorded.',
    }),
    requiredApprovals: count,
  })
  .meta({ id: 'PlanSetItem' })

/** The union of what a set of plans affects (P7), and whether it is one alike batch. */
export const PlanSetImpactSchema = z
  .object({
    count: count,
    digest: Sha256DigestSchema.meta({
      description:
        'sha256 over the JCS of the sorted (planId, planHash) pairs with the version tag of the purpose; a decision on the set names it, so it decides exactly what was shown.',
    }),
    items: z.array(PlanSetItemSchema).max(PLAN_SET_MAX),
    targets: z
      .array(z.object({ id: TargetIdSchema, path: TargetPathSchema.nullable() }))
      .max(PLAN_SET_MAX),
    clusters: z.array(ClusterIdSchema).max(PLAN_SET_MAX),
    nodes: z.array(NodeIdSchema).max(PLAN_SET_MAX),
    classes: z.record(ActionClassSchema, count),
    tiers: z.object({ prod: count, nonprod: count, unknown: count }),
    kinds: z.array(z.object({ kind: ActionIdSchema, count })).max(PLAN_SET_MAX),
    lockSeverities: z.record(LockSeveritySchema, count),
    destructive: z.object({ yes: count, no: count, unknown: count }),
    evidence: z.record(z.string().max(64), count),
    actors: z
      .array(
        z.object({
          actor: ActorSchema,
          clientId: OAuthClientIdSchema.nullable(),
          count,
        }),
      )
      .max(PLAN_SET_MAX),
    alike: z
      .object({
        ok: z.boolean(),
        reasons: z
          .array(
            z.enum([
              'critical_plan',
              'kind_families_differ',
              'classes_differ',
              'tiers_differ',
              'not_awaiting_approval',
              'too_many',
            ]),
          )
          .max(8),
      })
      .meta({
        description:
          'Whether the server would decide this set in one action (one kind family, class and tier; no critical plan; at most 25). The server checks it again when deciding.',
      }),
  })
  .meta({ id: 'PlanSetImpact' })

const OperationIdListSchema = z
  .array(OperationIdSchema)
  .min(1)
  .max(PLAN_SET_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'Each operation once.' })

/** `GET /approvals/impact?operations=op_…,op_…` */
export const ApprovalImpactQuerySchema = z.strictObject({
  operations: z
    .string()
    .max(PLAN_SET_MAX * 40)
    .meta({
      description: 'Comma-separated operation ids (at most 25) awaiting approval.',
    }),
})

export const ApprovalBatchRequestSchema = z.strictObject({
  items: z
    .array(z.strictObject({ operationId: OperationIdSchema, planHash: Sha256DigestSchema }))
    .min(1)
    .max(PLAN_SET_MAX)
    .refine((items) => new Set(items.map((i) => i.operationId)).size === items.length, {
      message: 'Each operation once.',
    }),
  digest: Sha256DigestSchema.meta({
    description: 'The digest of the combined impact the person reviewed (`PlanSetImpact.digest`).',
  }),
  acknowledgeSelfApproval: z.literal(true).optional().meta({
    description: 'Required when the batch holds a plan of the caller (OD-9).',
  }),
  acknowledgeActors: z.literal(true).optional().meta({
    description: 'Required when the plans come from more than one requesting actor or client.',
  }),
})

export const ApprovalBatchResultSchema = z
  .object({
    digest: Sha256DigestSchema,
    items: z
      .array(
        z.object({
          operationId: OperationIdSchema,
          state: OperationStateSchema,
          approval: ApprovalViewSchema,
        }),
      )
      .max(PLAN_SET_MAX),
  })
  .meta({ id: 'ApprovalBatchResult' })

export { OperationIdListSchema }

export type PlanSetItem = z.infer<typeof PlanSetItemSchema>
export type PlanSetImpact = z.infer<typeof PlanSetImpactSchema>
export type ApprovalBatchRequest = z.infer<typeof ApprovalBatchRequestSchema>
export type ApprovalBatchResult = z.infer<typeof ApprovalBatchResultSchema>
