import { encodeUtf8 } from '@exponetdb/kernel'
import * as z from 'zod'
import {
  ApplyChecksumSchema,
  BreakGlassActivationIdSchema,
  BreakGlassGrantIdSchema,
  CursorSchema,
  ExecutionRoleExceptionIdSchema,
  IdentityIdSchema,
  ImportReportIdSchema,
  LedgerStateHashSchema,
  limitSchema,
  MigrationIdSchema,
  OperationIdSchema,
  PlanIdSchema,
  ProjectIdSchema,
  SchemaFingerprintSchema,
  Sha256DigestSchema,
  StepUpIdSchema,
  TargetIdSchema,
  TargetPathSchema,
  TargetRefSchema,
  TierSchema,
  TimestampSchema,
  untrustedText,
  VerificationRunIdSchema,
} from '../common.ts'
import { BUNDLE_FILE_NAMES, BundleSubmissionSchema } from '../manifest/bundle.ts'
import {
  BaselineRefSchema,
  CompatibilityClassSchema,
  DependencyRefSchema,
  MigrationNameSchema,
  RollbackSafetySchema,
} from '../manifest/migration.ts'
import {
  ProjectDefaultsSchema,
  ProjectInvariantsSchema,
  ProjectLintSchema,
} from '../manifest/project.ts'

/**
 * The migration engine's wire shapes (Wave 6;
 * [planning-and-apply.md](../../../../exponetdb-docs/04-migrations/planning-and-apply.md),
 * [verification.md](../../../../exponetdb-docs/04-migrations/verification.md),
 * [authoring-and-ci.md §1](../../../../exponetdb-docs/04-migrations/authoring-and-ci.md#1-source-reference-model)).
 * Bundle text is untrusted input (C-26): it is stored and shown, never
 * interpreted outside the engine's parser.
 */

// ----- limits -----

/**
 * Request body limits of the routes that carry bundle text inline, in bytes
 * of the JSON body, enforced while the body arrives (before parsing). One
 * bundle of maximal files fits; many small bundles fit; a submission larger
 * than the limit is split by the client (the CLI ingests in batches).
 */
export const MIGRATION_BODY_LIMIT_BYTES = 32 * 1024 * 1024
/**
 * A legacy history per request (follow-up 2, F4): every file is parsed in
 * the serving process, so the history is bounded as a whole, in UTF-8 bytes
 * of the files' text (the first real one had about 2.7 MB), and so is the
 * JSON body that carries it (escaping may double the text).
 */
export const LEGACY_FILES_LIMIT_BYTES = 8 * 1024 * 1024
export const LEGACY_BODY_LIMIT_BYTES = 2 * LEGACY_FILES_LIMIT_BYTES
/** Bundles per request and migration ids per plan request. */
export const MIGRATION_REQUEST_LIMITS = { bundles: 50, migrationIds: 200 } as const

// ----- source references (claimed only, OD-6 (a)) -----

/**
 * Where a bundle came from, as its submitter says. Stored as a claim
 * (`provenance: claimed`): ExponetDB never fetches the repository, never
 * resolves a branch or tag and never holds repository credentials. A commit
 * is a full Git object id; a branch name, a tag or a short id is not a
 * commit and is refused.
 */
export const SourceClaimSchema = z
  .strictObject({
    repository: z
      .string()
      .max(200)
      .regex(/^[a-z0-9][a-z0-9.-]{0,99}(\/[A-Za-z0-9._-]{1,100}){1,4}$/)
      .meta({
        description:
          'Repository as host and path, e.g. github.com/owner/repo (no scheme, no credentials).',
      }),
    commit: z
      .string()
      .regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/)
      .meta({ description: 'Full Git object id (SHA-1 or SHA-256), never a branch or tag.' }),
    path: z
      .string()
      .max(400)
      .regex(/^[A-Za-z0-9._\-/]{1,400}$/)
      .refine(
        (p) =>
          !p.startsWith('/') &&
          p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
        { message: 'A relative path without empty, "." or ".." segments.' },
      )
      .meta({ description: 'Bundle directory relative to the repository root.' }),
  })
  .meta({ id: 'MigrationSourceClaim' })

export const SourceReferenceSchema = SourceClaimSchema.extend({
  provenance: z.literal('claimed'),
}).meta({ id: 'MigrationSourceReference' })

// ----- bundle store -----

/**
 * The `defaults` block of the project file. The apply checksum materializes
 * them (c1), so the server hashes with exactly these values and stores them
 * with each revision; an execution role alias resolves only through the
 * registry's map of the project, never through a client's declaration.
 */
const ProjectDefaultsMember = ProjectDefaultsSchema.optional().meta({
  description:
    'The defaults block of exponetdb.project.yaml (lockTimeout, statementTimeout, role alias, searchPath); part of the apply checksum.',
})

export const BundleIngestRequestSchema = z
  .strictObject({
    bundles: z.array(BundleSubmissionSchema).min(1).max(MIGRATION_REQUEST_LIMITS.bundles),
    defaults: ProjectDefaultsMember,
    source: SourceClaimSchema.optional(),
  })
  .meta({ id: 'MigrationBundleIngestRequest' })

export const BundleFileDigestSchema = z.object({
  bytes: z.int().min(0),
  digest: Sha256DigestSchema.meta({ description: 'SHA-256 of the exact bytes as stored.' }),
})

export const BundleRevisionSchema = z
  .object({
    revision: z.int().min(1),
    verifyDigest: ApplyChecksumSchema.nullable(),
    rollbackDigest: ApplyChecksumSchema.nullable(),
    sourceDigest: Sha256DigestSchema,
    bundleDigest: ApplyChecksumSchema,
    files: z.partialRecord(z.enum(BUNDLE_FILE_NAMES), BundleFileDigestSchema),
    source: SourceReferenceSchema.nullable(),
    ingestedAt: TimestampSchema,
  })
  .meta({ id: 'MigrationBundleRevision' })

export const BundleIngestResultSchema = z
  .object({
    items: z.array(
      z.object({
        migrationId: MigrationIdSchema,
        name: MigrationNameSchema,
        checksum: ApplyChecksumSchema,
        revision: z.int().min(1),
        status: z.enum(['stored', 'unchanged', 'verify_revision', 'rewritten_unapplied']).meta({
          description:
            'stored: first ingestion; unchanged: the same bytes again; verify_revision: same apply checksum, new verify, rollback or comment bytes; rewritten_unapplied: a new apply checksum for an id never applied anywhere (the earlier content stays stored for audit).',
        }),
      }),
    ),
  })
  .meta({ id: 'MigrationBundleIngestResult' })

/** Maturation F-10: discard a pending bundle that will never be applied. */
export const BundleDiscardRequestSchema = z
  .strictObject({
    reason: untrustedText(
      500,
      'Why the bundle will never be applied; stored with the discard (the audit records its length).',
    )
      .min(1)
      .optional(),
  })
  .meta({ id: 'MigrationBundleDiscardRequest' })

export const BundleDiscardResultSchema = z
  .object({
    migrationId: MigrationIdSchema,
    revision: z.int().min(1).meta({
      description: 'The newest revision the discard covers; a newer revision is pending again.',
    }),
    status: z.enum(['discarded', 'unchanged']),
    discardedAt: TimestampSchema,
  })
  .meta({ id: 'MigrationBundleDiscardResult' })

/** A number of a project's migrations: a plain counter, never the order of execution. */
export const MigrationNumberSchema = z.int().min(1).max(9_999_999)

export const MigrationNumberReservationSchema = z
  .object({
    number: MigrationNumberSchema,
    migrationId: MigrationIdSchema.meta({
      description: 'The id the bundle must have to count as the migration of this number.',
    }),
    name: MigrationNameSchema,
    note: untrustedText(200, 'What the caller wrote with the reservation.').nullable(),
    state: z.enum(['reserved', 'stored', 'discarded', 'released']).meta({
      description:
        'reserved: no bundle yet; stored: ExponetDB has the bundle; discarded: its bundle will never be applied; released: given back.',
    }),
    reservedAt: TimestampSchema,
    reservedBy: IdentityIdSchema,
    releasedAt: TimestampSchema.nullable(),
    overtaken: z.boolean().meta({
      description:
        'Still without a bundle although a later number has one that is not discarded: a gap.',
    }),
    skippedBefore: z.int().min(0).meta({
      description: 'How many numbers directly below this one were never reserved here.',
    }),
  })
  .meta({ id: 'MigrationNumber' })

export const MigrationNumberReserveRequestSchema = z
  .strictObject({
    name: MigrationNameSchema,
    migrationId: MigrationIdSchema.optional().meta({
      description:
        'The id of the bundle, when it exists already. The same id asks for the same number: send it so that a retry after a lost answer changes nothing.',
    }),
    after: z.int().min(0).max(9_999_998).optional().meta({
      description:
        'The highest number in use outside ExponetDB (0: none); required for the first reservation of a project.',
    }),
    note: untrustedText(200, 'For example the branch or the pull request.')
      .regex(/^ *[^\s\p{Cc}]\P{Cc}*$/u)
      .optional(),
  })
  .meta({ id: 'MigrationNumberReserveRequest' })

export const MigrationNumberReserveResultSchema = z
  .object({
    status: z.enum(['reserved', 'unchanged']),
    reservation: MigrationNumberReservationSchema,
    directory: z.string().meta({ description: 'The directory name of the bundle.' }),
    open: z
      .array(MigrationNumberReservationSchema)
      .max(50)
      .meta({ description: 'The other numbers without a bundle, lowest first (at most 50).' }),
  })
  .meta({ id: 'MigrationNumberReserveResult' })

export const MigrationNumberReleaseResultSchema = z
  .object({
    status: z.enum(['released', 'unchanged']),
    reservation: MigrationNumberReservationSchema,
  })
  .meta({ id: 'MigrationNumberReleaseResult' })

export const BundleViewSchema = z
  .object({
    projectId: ProjectIdSchema,
    migrationId: MigrationIdSchema,
    name: MigrationNameSchema,
    checksum: ApplyChecksumSchema,
    transactional: z.boolean(),
    dependsOn: z.array(z.union([MigrationIdSchema, BaselineRefSchema])),
    revisions: z.array(BundleRevisionSchema),
    superseded: z
      .array(z.object({ checksum: ApplyChecksumSchema, ingestedAt: TimestampSchema }))
      .meta({ description: 'Earlier apply checksums of this id that were never applied.' }),
  })
  .meta({ id: 'MigrationBundle' })

export const BundleFileSchema = z
  .object({
    migrationId: MigrationIdSchema,
    revision: z.int().min(1),
    file: z.enum(BUNDLE_FILE_NAMES),
    text: z.string().meta({ untrusted: true, description: 'Exact stored text (UTF-8).' }),
    bytes: z.int().min(0),
    digest: Sha256DigestSchema,
  })
  .meta({ id: 'MigrationBundleFile' })

// ----- planning -----

export const MigrationPlanRequestSchema = z
  .strictObject({
    bundles: z.array(BundleSubmissionSchema).max(MIGRATION_REQUEST_LIMITS.bundles).optional(),
    defaults: ProjectDefaultsMember,
    migrationIds: z.array(MigrationIdSchema).max(MIGRATION_REQUEST_LIMITS.migrationIds).optional(),
    source: SourceClaimSchema.optional(),
    sourceComplete: z.boolean().optional().meta({
      description:
        "The bundles are the project's whole source (the CLI sets it when it submits every local bundle; at most 50 bundles per request). Once ingest validated every bundle, the server compares their ids with the migrations it applied on the target: one older than the newest bundle that the source lacks opens the finding applied_not_in_source (failure case E18); newer ones mean the source is behind and are shown in the plan's sourceCheck only; the finding clears when a whole source has every migration it names. Recorded also when the plan is refused after ingest, never for a refused bundle.",
    }),
    lintProfile: z.enum(['strict', 'standard']).optional().meta({
      description: "The project file's lint profile (default strict).",
    }),
    lint: ProjectLintSchema.optional().meta({
      description:
        "The project file's lint block. Rules the engine enforces cannot be lowered; every lowered rule is shown in the plan.",
    }),
    invariants: ProjectInvariantsSchema.optional(),
    lockWaitSeconds: z.int().min(1).max(600).optional().meta({
      description:
        'How long the executor tries to take the target schema lock (default 30 s, at most 10 minutes).',
    }),
    breakGlassGrantId: BreakGlassGrantIdSchema.optional().meta({
      description:
        "Plan under the caller's own active break-glass grant on this target: the rules it names are overridden (shown in the plan) where they allow it; nothing else is.",
    }),
    forwardFixFor: z.array(MigrationIdSchema).min(1).max(10).optional().meta({
      description:
        'The plan is a forward fix for these migrations (failure-and-recovery.md E2): each was applied on this target, its latest verification failed, and a planned migration names it directly in dependsOn; otherwise VALIDATION_FAILED. On production, rule migration.dependencies-verified then passes for exactly these dependencies and shows them; every other requirement (approval, evidence) stays. The failed verification stays until migration.verify passes again.',
    }),
  })
  .refine((r) => (r.bundles?.length ?? 0) > 0 || (r.migrationIds?.length ?? 0) > 0, {
    message: 'Name bundles or migration ids to plan.',
  })
  .meta({ id: 'MigrationPlanRequest' })

export const LockSeveritySchema = z.enum(['none', 'low', 'medium', 'high', 'critical', 'unknown'])

/** An observed class: the declared classes, or `unknown` when no rule classifies a statement (never made additive). */
export const ObservedCompatibilitySchema = z.enum([
  'additive',
  'potentially_breaking',
  'data_rewrite',
  'destructive',
  'unknown',
])

export const StatementAnalysisSchema = z.object({
  index: z.int().min(0),
  line: z.int().min(1),
  kind: z.string().max(64),
  transactional: z.boolean(),
  compatibility: ObservedCompatibilitySchema,
  lock: z
    .object({
      mode: z.string().max(40),
      severity: LockSeveritySchema,
      objects: z.array(z.string().max(300)),
      onNewTable: z.boolean().optional().meta({
        description:
          'Every lock of the statement is on a table this transactional bundle created (maturation F-12): it waits for nobody and does not count towards the bundle lock severity. Absent on plans made before.',
      }),
    })
    .nullable(),
  rewrite: z.enum(['none', 'table', 'possible', 'unknown']),
  coverage: z.enum(['derived', 'partly_derived', 'underived']),
  conditional: z.boolean(),
})

/**
 * Set on a lint finding only when `verify.sql` admission refused the file
 * (verification.md §4.2): `MIGRATION_STATEMENT_FORBIDDEN` for a statement form
 * (anything but a SELECT check, `SELECT … INTO`, a locking clause, a
 * data-modifying CTE), `VERIFY_CONSTRUCT_UNSUPPORTED` for any other construct
 * it cannot classify. Absent on every other finding.
 */
export const LintCodeSchema = z.enum([
  'MIGRATION_STATEMENT_FORBIDDEN',
  'VERIFY_CONSTRUCT_UNSUPPORTED',
])

export const LintEntrySchema = z.object({
  rule: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  level: z.enum(['error', 'warn', 'info']),
  blocking: z.boolean(),
  message: z.string().max(1024),
  file: z.enum(BUNDLE_FILE_NAMES).nullable(),
  statementIndex: z.int().min(0).nullable(),
  line: z.int().min(1).nullable(),
  remediation: z.string().max(512).nullable(),
  code: LintCodeSchema.optional(),
  column: z.int().min(1).optional().meta({ description: 'The column of `line`, when known.' }),
  blocksProduction: z.boolean().optional().meta({
    description:
      'The finding blocks a production plan of this bundle (maturation F-02): on a staging plan this is the warning that the production plan will be denied; on a production plan it equals blocking. Absent on findings the planner adds itself (they block on every tier) and on plans made before.',
  }),
  escalatedFrom: z.enum(['warn', 'info']).optional().meta({
    description:
      "The rule's configured level when this tier made the finding blocking; level is then error. A finding with level warn or info never blocks.",
  }),
})

export const VerifyCheckAdmissionSchema = z.object({
  index: z.int().min(0),
  name: z.string().max(128),
  class: z.enum(['builtin', 'consumer_code']),
  covers: z.array(z.string().max(128)),
  consumer: z
    .object({
      kind: z.enum(['function', 'view']),
      identity: z.string().max(400),
      definitionDigest: Sha256DigestSchema,
      securityDefiner: z.boolean(),
    })
    .nullable(),
})

const RowWorkSchema = z
  .object({
    items: z
      .array(
        z.object({
          statement: z.int().min(1),
          relation: z.string().max(300).meta({ untrusted: true }),
          work: z.enum(['read', 'index', 'rewrite', 'possible_rewrite', 'change']),
          bytes: z.int().min(0).nullable(),
          rows: z.int().min(0).nullable(),
          extraBytes: z.int().min(0).nullable(),
          blocks: z.enum(['everything', 'writes', 'changed_rows', 'nothing', 'unknown']),
        }),
      )
      .max(100),
    more: z.int().min(0),
  })
  .meta({
    description:
      "What the statements (1-based) do with the rows that are there: read all of them, build an index, write the table again (rewrite; possible_rewrite when only the old type tells), or change rows. bytes and rows are the table's size when the plan was made (rows is the planner's estimate), extraBytes an estimate of the space needed beside it until COMMIT, without the write-ahead log; null means not known. blocks says who waits for the table meanwhile, with the locks earlier statements of the transaction hold. What a DO block, a function or a query does is not in it, nor the rows that WITH, ON CONFLICT or a cascading foreign key changes. more counts items beyond 100.",
  })

const EvidenceRunSchema = z
  .object({
    appliedAt: TimestampSchema,
    durationMs: z.int().min(0),
    bytes: z.int().min(0).nullable(),
  })
  .meta({
    description:
      'Measured, not estimated: how long the same bundle took on the evidence target (waiting for locks and the checks before COMMIT included), and the size today of its tables of rowWork there (null: not known). Production tables are often larger. Absent when it was not measured.',
  })

export const MigrationAnalysisSchema = z.object({
  migrationId: MigrationIdSchema,
  statements: z.array(StatementAnalysisSchema),
  compatibility: z.object({
    declared: CompatibilityClassSchema,
    observed: ObservedCompatibilitySchema,
    agreement: z.boolean(),
  }),
  destructive: z.array(z.string().max(300)),
  lockSeverity: LockSeveritySchema,
  rewriteRisk: z.array(
    z.object({
      relation: z.string().max(300),
      bytes: z.int().min(0).nullable(),
      rows: z.int().min(0).nullable(),
      estimate: z.literal(true),
    }),
  ),
  rowWork: RowWorkSchema.optional(),
  evidenceRun: EvidenceRunSchema.optional(),
  rollback: z.object({ available: z.boolean(), declaredSafety: RollbackSafetySchema.nullable() }),
  conditionalDdl: z.boolean(),
  structuralExpectations: z.int().min(0),
  underivedStatements: z.int().min(0),
  verify: z.object({
    present: z.boolean(),
    checks: z.array(VerifyCheckAdmissionSchema),
  }),
  lint: z.array(LintEntrySchema),
})

const RewriteRiskSchema = z.array(
  z.object({
    relation: z.string().max(300),
    bytes: z.int().min(0).nullable(),
    rows: z.int().min(0).nullable(),
    estimate: z.literal(true),
  }),
)

/**
 * The analysis of `down.sql` in a rollback plan (maturation round 2, UXT-1 N-04; review REV-MIG
 * round 7): the statements, locks, dropped objects and rewrites of the one migration rolled back.
 * Its own shape: a rollback declares a safety, not a compatibility class, so there is no
 * agreement; and the relation sizes behind `rewriteRisk` may be unknown (`sizes`), which never
 * blocks a rollback.
 */
export const RollbackMigrationAnalysisSchema = z
  .object({
    migrationId: MigrationIdSchema,
    statements: z.array(StatementAnalysisSchema),
    compatibility: z.object({
      declared: ObservedCompatibilitySchema,
      observed: ObservedCompatibilitySchema,
    }),
    destructive: z.array(z.string().max(300)),
    lockSeverity: LockSeveritySchema,
    rewriteRisk: RewriteRiskSchema,
    rowWork: RowWorkSchema.optional(),
    sizes: z.union([
      z.object({ status: z.literal('read') }),
      z.object({
        status: z.literal('unknown'),
        reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
      }),
    ]),
    conditionalDdl: z.boolean(),
    structuralExpectations: z.int().min(0),
    underivedStatements: z.int().min(0),
  })
  .meta({ id: 'RollbackMigrationAnalysis' })

/** The `analysis` of a `migration.rollback` plan: its summary fields and the down.sql analysis. */
export const RollbackPlanAnalysisSchema = z
  .object({
    migrationId: MigrationIdSchema,
    safety: RollbackSafetySchema.nullable(),
    statements: z.int().min(0),
    compatibility: ObservedCompatibilitySchema,
    dependents: z.int().min(0),
    perMigration: z.array(RollbackMigrationAnalysisSchema).length(1),
    summary: z.object({
      compatibility: ObservedCompatibilitySchema,
      lockSeverity: LockSeveritySchema,
      destructive: z.boolean(),
      nontransactional: z.literal(false),
      consumerCodeChecks: z.literal(0),
      blockingLints: z.int().min(0),
      strongestLock: z
        .object({
          migrationId: z.string().min(1).max(210),
          statement: z.int().min(1),
          mode: z.string().max(40),
          severity: LockSeveritySchema,
          on: z.string().max(130).meta({ untrusted: true }),
          onNewTable: z.boolean(),
        })
        .nullable(),
    }),
  })
  .meta({ id: 'RollbackPlanAnalysis' })

export const MigrationPlanItemSchema = z.object({
  migrationId: MigrationIdSchema,
  name: MigrationNameSchema,
  revision: z.int().min(1),
  checksum: ApplyChecksumSchema,
  verifyDigest: ApplyChecksumSchema.nullable(),
  rollbackDigest: ApplyChecksumSchema.nullable(),
  sourceDigest: Sha256DigestSchema,
  bundleDigest: ApplyChecksumSchema,
  transactional: z.boolean(),
  executionRole: z.string().max(63),
  searchPath: z.array(z.string().max(63)),
  lockTimeoutMs: z.int().min(1),
  statementTimeoutMs: z.int().min(1),
  dependsOn: z.array(z.union([MigrationIdSchema, BaselineRefSchema])),
  source: SourceReferenceSchema.nullable(),
  verifyChecks: z.int().min(0).meta({ description: 'Admitted verify.sql checks.' }),
  consumerCode: z
    .array(
      z.object({
        check: z.int().min(0),
        kind: z.enum(['function', 'view']),
        declared: z.string().max(300).meta({ untrusted: true }),
        oid: z.string().regex(/^[0-9]{1,10}$/),
        owner: z.string().max(63).meta({ untrusted: true }),
        digest: Sha256DigestSchema,
      }),
    )
    .meta({
      description:
        'Declared consumer functions and views of verify.sql with the identity and definition digest the plan binds.',
    }),
})

export const EvidenceItemSchema = z.object({
  migrationId: MigrationIdSchema,
  status: z.enum(['present', 'missing', 'unverified', 'other_verify_digest', 'unreachable']),
  evidenceTargetId: TargetIdSchema.nullable(),
  verificationId: VerificationRunIdSchema.nullable(),
  verifiedAt: TimestampSchema.nullable(),
  generation: z.int().min(1).nullable(),
  lineage: z.enum(['match', 'mismatch', 'unknown']).nullable(),
})

/** `change.content` of a `migration.apply` plan (the plan view carries it as JSON). */
/**
 * What a `migration.resume` plan binds besides the apply content
 * ([failure-and-recovery.md §2](../../../../exponetdb-docs/04-migrations/failure-and-recovery.md#2-non-transactional-migrations)):
 * the event log since the start, the first statement it runs, the catalog
 * readback of the first unfinished statement and an optional cleanup of an
 * INVALID concurrent index.
 */
export const MigrationResumeBindingSchema = z
  .object({
    originalOperationId: OperationIdSchema,
    startedSeq: z.string().regex(/^[0-9]{1,20}$/),
    eventLogDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    nextStatement: z.int().min(0),
    fromStatement: z.int().min(0),
    statements: z.int().min(1),
    readback: z.enum([
      'all_done',
      'failed_without_effect',
      'absent',
      'present',
      'invalid_index',
      'pieces',
      'ambiguous',
      'unreadable',
    ]),
    cleanup: z
      .object({
        indexOid: z.string().regex(/^[0-9]{1,10}$/),
        schema: z.string().max(63),
        name: z.string().max(63),
        unproven: z.boolean().optional().meta({
          description:
            'true: the event log does not prove that the stopped statement made this index; look at it before you approve its removal. Absent otherwise.',
        }),
      })
      .nullable(),
    fingerprintBeforeMigration: SchemaFingerprintSchema.nullable(),
  })
  .meta({ id: 'MigrationResumeBinding' })

/** An observed target's anchor (W10-4): its evidence target and that target's baseline. */
const ObservedAnchorSchema = z.object({
  evidenceTargetId: TargetIdSchema.nullable(),
  baselineId: z
    .string()
    .regex(/^baseline:[a-z0-9]+(-[a-z0-9]+)*$/)
    .max(73)
    .nullable(),
})

/** What a plan for an observed target binds of its Supabase ledger (W10-4). */
const LegacyLedgerDigestSchema = z.discriminatedUnion('status', [
  z.object({
    source: z.literal('supabase'),
    status: z.literal('read'),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    entries: z.int().min(0),
  }),
  z.object({ source: z.literal('supabase'), status: z.enum(['absent', 'unreadable']) }),
])

export const MigrationPlanContentSchema = z
  .object({
    projectId: ProjectIdSchema,
    migrations: z.array(MigrationPlanItemSchema).min(1),
    execution: z.object({
      mode: z.enum(['transactional', 'nontransactional']),
      lockWaitSeconds: z.int().min(1).max(600),
      stopOnVerificationFailure: z.literal(true),
    }),
    target: z.object({
      targetId: TargetIdSchema,
      path: z.string().max(120),
      tier: TierSchema,
      generation: z.int().min(1),
      clusterSystemIdentifier: z.string().regex(/^[0-9]{1,20}$/),
      databaseOid: z.string().regex(/^[0-9]{1,10}$/),
      serverVersionNum: z.int().min(160000),
      mode: z.literal('observed').optional().meta({
        description:
          'Present on a plan for an observed target only (ADR-0039, W10-4): the plan is built to show what is pending and the evidence, and is always denied (rule migration.observed-target).',
      }),
    }),
    expectedState: z.object({
      schemaFingerprint: SchemaFingerprintSchema,
      ledgerStateHash: LedgerStateHashSchema,
      givenUpSeq: z
        .string()
        .regex(/^[0-9]{1,20}$/)
        .optional()
        .meta({
          description:
            'The event of the target that last gave up a migration; a later one makes the plan stale, because what that migration did to the rows shows neither in the ledger nor in the fingerprint. Absent when there is none.',
        }),
      extensions: z.record(z.string().max(63), z.string().max(64)),
      executionRoles: z.record(z.string().max(63), z.string().max(64)),
      executionRoleExceptions: z
        .record(
          z.string().max(63),
          z.object({ exceptionId: ExecutionRoleExceptionIdSchema, revision: z.int().min(1) }),
        )
        .optional()
        .meta({
          description:
            'Per execution role the declared BYPASSRLS exception the plan relies on (ADR-0034); a revoked, changed or expired one makes the plan stale (Wave 9).',
        }),
      anchor: ObservedAnchorSchema.optional().meta({
        description:
          "Observed target (W10-4): the evidence target's baseline the pending list starts from; pending means not applied by ExponetDB.",
      }),
      legacyLedger: LegacyLedgerDigestSchema.optional().meta({
        description:
          'Observed target (W10-4): its Supabase ledger as the observer read it (names only), bound by digest and never used for matching; unreadable when the observer may not read it, never an empty list.',
      }),
    }),
    evidence: z
      .object({
        targetId: TargetIdSchema,
        generation: z.int().min(1),
        verifications: z.record(MigrationIdSchema, VerificationRunIdSchema),
      })
      .nullable()
      .meta({
        description:
          'The evidence the plan bound (production): the evidence target, its generation and the passed verification per migration; read again at acceptance.',
      }),
    facts: z
      .object({
        compatibility: ObservedCompatibilitySchema,
        lockSeverity: LockSeveritySchema,
        nontransactional: z.boolean(),
        blockingFindings: z.int().min(0),
        blockingRules: z
          .array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/))
          .max(32)
          .optional()
          .meta({
            description:
              'The lint rules whose findings block this plan (maturation F-02); absent when none block, and on plans made before.',
          }),
        lineageDifference: z
          .object({
            // Ledger ids: a bundle ULID, `legacy:<stem>` or `baseline:<slug>`.
            missingHere: z.array(z.string().min(1).max(200)).max(32),
            onlyHere: z.array(z.string().min(1).max(200)).max(32),
            openDrift: z
              .object({
                here: z.int().min(0),
                objects: z.array(z.string().max(130)).max(5).meta({ untrusted: true }),
                evidence: z.int().min(0),
              })
              .optional()
              .meta({
                description:
                  'The drift findings open when the plan was made: how many on production (here) with the first objects, and how many on the evidence target. Absent on plans made before.',
              }),
          })
          .optional()
          .meta({
            description:
              "On a lineage mismatch (maturation F-12): the migrations the evidence target had applied before this plan's first migration that production lacks (missingHere), and those only production has (onlyHere); both empty means objects changed outside migrations, openDrift names them. Absent otherwise and on plans made before.",
          }),
        lockDetail: z
          .object({
            migrationId: z.string().min(1).max(210),
            statement: z.int().min(1),
            mode: z.string().max(40),
            on: z.string().max(130).meta({ untrusted: true }),
            duration: z.enum(['brief', 'scan', 'rewrite', 'query']),
          })
          .optional()
          .meta({
            description:
              "The lock behind lockSeverity (maturation round 2, UXT-5 N8): the migration, the statement (1-based), the lock mode, the relation as written in up.sql, and what the lock's duration depends on (brief: a catalog change; scan; rewrite; query). Absent when no statement takes a lock, and on plans made before.",
          }),
        productionBlockingFindings: z.int().min(0).optional().meta({
          description:
            'How many findings would block a production plan of the same bundles (maturation F-02): on a staging plan the warning that production will refuse them, on a production plan equal to blockingFindings.',
        }),
        consumerCode: z.int().min(0),
        requirementsUnmet: z.array(z.enum(['postgres', 'extensions', 'execution_role'])),
        evidence: z.enum([
          'present',
          'missing',
          'unverified',
          'other_verify_digest',
          'unreachable',
          'not_required',
        ]),
        lineage: z.enum(['match', 'mismatch', 'unknown', 'not_required']),
        dependenciesVerified: z.boolean(),
        forwardFixFor: z.array(z.string()).optional().meta({
          description:
            'The failed dependencies this plan is a forward fix for (request forwardFixFor); rule migration.dependencies-verified names them.',
        }),
        legacyProject: z.boolean(),
        executionRoleExceptions: z.int().min(0).optional().meta({
          description:
            'How many execution roles of the plan run under a declared BYPASSRLS exception (rule migration.execution-role-exception; Wave 9).',
        }),
        executionRoleParity: z
          .enum(['match', 'mismatch', 'unknown', 'not_required'])
          .optional()
          .meta({
            description:
              "Production: whether the evidence target's execution roles have the same attributes and exception status (rule migration.execution-role-parity; Wave 9).",
          }),
        procedural: z.boolean().optional().meta({
          description:
            'Whether the SQL the plan runs is procedural (DO blocks, procedure calls, functions a top-level SELECT, CREATE TABLE AS or a materialized view calls, routines, triggers or rules the bundle creates, dynamic SQL where the text shows it); unclassified SQL counts as procedural (rules migration.agent-procedural and migration.procedural-nontransactional; OD-55). Absent on plans made before Wave 9 Part B: counted as procedural.',
        }),
        proceduralReasons: z
          .array(
            z.enum([
              'do_block',
              'call',
              'function_call',
              'routine_created',
              'trigger_created',
              'dynamic_sql',
              'unclassified',
            ]),
          )
          .max(7)
          .optional()
          .meta({ description: 'Why the SQL is procedural, as fixed codes (OD-55 (c)).' }),
        targetMode: z.enum(['managed', 'observed']).optional().meta({
          description:
            'The target mode (ADR-0039): observed denies the plan (rule migration.observed-target, W10-4). Absent on plans for managed targets and on plans made before W10-4.',
        }),
      })
      .meta({ description: 'What the policy rules decide on (policy-engine.md §4, Migrations).' }),
    resume: MigrationResumeBindingSchema.optional().meta({
      description: 'Present on a migration.resume plan only.',
    }),
    breakGlass: z
      .object({
        grantId: BreakGlassGrantIdSchema,
        rules: z.array(z.string().max(128)).min(1).max(32),
      })
      .optional()
      .meta({
        description:
          'The break-glass grant the plan was made under and the rules it names; acceptance uses the grant once more.',
      }),
  })
  .meta({ id: 'MigrationPlanContent' })

/** `change.content` of a `migration.give_up` plan: the stopped run it closes and what stays. */
export const MigrationGiveUpContentSchema = z
  .object({
    projectId: ProjectIdSchema,
    migrations: z.array(MigrationPlanItemSchema).length(1),
    target: MigrationPlanContentSchema.shape.target.omit({ mode: true }),
    expectedState: MigrationPlanContentSchema.shape.expectedState.pick({
      schemaFingerprint: true,
      ledgerStateHash: true,
      executionRoles: true,
      executionRoleExceptions: true,
    }),
    giveUp: MigrationResumeBindingSchema.omit({ fromStatement: true }).extend({
      finished: z
        .array(z.object({ statementIndex: z.int().min(0), kind: z.string().max(64) }))
        .max(256)
        .meta({
          description:
            'The statements that took effect: they stay, and nothing undoes them (0-based; the first 256).',
        }),
      finishedCount: z.int().min(0),
      stopped: z
        .object({
          statementIndex: z.int().min(0),
          kind: z.string().max(64),
          nothingElseLeft: z.boolean().meta({
            description:
              'false: the catalog cannot prove whether this statement left something; look at the target.',
          }),
          invalidIndex: z
            .object({ schema: z.string().max(63), name: z.string().max(63) })
            .nullable()
            .meta({
              description:
                'An INVALID index that stays: a stopped DROP INDEX CONCURRENTLY left it, it is not proven that the stopped statement made it, or the request keeps it (cleanup: false). Until it is dropped, the verification of every migration fails.',
            }),
        })
        .nullable(),
    }),
  })
  .meta({ id: 'MigrationGiveUpContent' })

/** `change.analysis` of a `migration.apply` plan. */
export const MigrationPlanAnalysisSchema = z
  .object({
    perMigration: z.array(MigrationAnalysisSchema),
    summary: z.object({
      compatibility: ObservedCompatibilitySchema,
      lockSeverity: LockSeveritySchema,
      destructive: z.boolean(),
      nontransactional: z.boolean(),
      consumerCodeChecks: z.int().min(0),
      blockingLints: z.int().min(0),
      productionBlockingLints: z.int().min(0).optional().meta({
        description:
          'Findings that would block a production plan of the same bundles (maturation F-02); absent on plans made before.',
      }),
      strongestLock: z
        .object({
          migrationId: z.string().min(1).max(210),
          statement: z.int().min(1),
          mode: z.string().max(40),
          severity: LockSeveritySchema,
          on: z.string().max(130).meta({ untrusted: true }),
          onNewTable: z.boolean(),
        })
        .nullable()
        .optional()
        .meta({
          description:
            'The strongest lock any statement takes (maturation round 2, UXT-1 N-07), whether or not it counts: onNewTable true means it is on a table the same transactional bundle created, waits for nobody and is not part of lockSeverity (F-12). lockSeverity is the counted severity. Null: no statement takes a lock; absent on plans made before.',
        }),
    }),
    evidence: z.array(EvidenceItemSchema),
    sourceCheck: z
      .object({
        newestId: MigrationIdSchema,
        appliedNotInSource: z.array(MigrationIdSchema).max(64).meta({
          description:
            'Applied here, older than the newest bundle of the source, and not in it (newest first): the finding applied_not_in_source names them.',
        }),
        behind: z.array(MigrationIdSchema).max(64).meta({
          description:
            'Applied here and newer than the newest bundle of the source (newest first): the source is behind the target (an old clone); a warning only, the finding does not change for them.',
        }),
      })
      .optional()
      .meta({
        description:
          'A plan of the whole source (sourceComplete, failure case E18): its validated bundle ids against the migrations this installation applied on the target.',
      }),
    observed: z
      .object({
        pending: z.literal('not_applied_by_exponetdb'),
        anchor: ObservedAnchorSchema,
        legacyLedger: LegacyLedgerDigestSchema,
        lineage: z.enum(['match', 'mismatch', 'unknown', 'not_required']),
      })
      .optional()
      .meta({
        description:
          "A plan for an observed target (W10-4): pending is what ExponetDB has not applied, from the evidence target's baseline; production's real objects show in the lineage (its fingerprint against the evidence target's, a mismatch is expected); the legacy ledger is bound, never matched.",
      }),
  })
  .meta({ id: 'MigrationPlanAnalysis' })

// ----- status and history -----

/** At most this many failing expectations are kept with one verification layer (Part A follow-up 3, F2). */
export const VERIFICATION_FAILURES_LIMIT = 200

/**
 * One expectation that did not hold (Part A follow-up 3, F1 and F2): where
 * it comes from, what was expected by object name, and which aspects differ
 * as fixed codes (`missing`, `type`, `order`, `body`, …); never a value read
 * from the catalog.
 */
export const VerificationFailureSchema = z
  .object({
    file: z.string().max(200).nullable().meta({
      description: 'The legacy file (stem) or migration it comes from; null for a runtime check.',
    }),
    statement: z.int().min(0).nullable().meta({
      description: 'The statement of that file that states it (0-based); null when none does.',
    }),
    kind: z.string().max(64),
    object: z.string().max(300).meta({ description: 'What was expected, by object name.' }),
    failed: z.array(z.string().max(32)).max(16).meta({
      description:
        'The aspects that differ (missing, present, type, not_null, order, body, value, …); unreadable when the check could not be read on the target, changed when the reviewed decisions changed; value_changed when an excused failure of a value now holds another value than the one a person accepted, value_unverifiable when that cannot be compared (no digest recorded, the excused-value key missing or rotated; OD-56). Never the value.',
    }),
    excused: z.boolean().meta({
      description:
        "A person's recorded decision accepted exactly this failure (a baseline's verification); it does not fail the run.",
    }),
  })
  .meta({ id: 'VerificationFailure', untrusted: true })

export const VerificationLayerSchema = z.object({
  status: z.enum(['passed', 'failed', 'partial', 'error', 'skipped']),
  checks: z.int().min(0),
  failed: z.int().min(0),
  firstFailure: z
    .object({ name: z.string().max(128), detail: z.string().max(200).nullable() })
    .nullable()
    .meta({ untrusted: true }),
  excused: z.int().min(0).optional().meta({
    description:
      'Part A follow-up 3, additive: failing expectations a recorded review decision excused; not counted in failed.',
  }),
  failures: z.array(VerificationFailureSchema).max(VERIFICATION_FAILURES_LIMIT).optional().meta({
    description:
      'Part A follow-up 3, additive: the failing expectations, excused ones included, at most 200 (failuresTotal counts them all).',
  }),
  failuresTotal: z.int().min(0).optional(),
  acceptedThrough: z
    .object({ migrations: z.int().min(1), last: MigrationIdSchema })
    .optional()
    .meta({
      description:
        "Part A follow-up 4, additive: a baseline's engine layer accepted the live schema as the verified state of the last of this many migrations applied after the baseline, a chain that starts at the reviewed schema.",
    }),
})

export const VerificationRunSchema = z
  .object({
    verificationId: VerificationRunIdSchema,
    migrationId: DependencyRefSchema.meta({
      description: 'A migration, or the baseline of a legacy import (`baseline:<slug>`).',
    }),
    operationId: OperationIdSchema,
    verifyDigest: ApplyChecksumSchema.nullable(),
    status: z.enum(['passed', 'failed', 'partial', 'error']),
    startedAt: TimestampSchema,
    finishedAt: TimestampSchema,
    structural: VerificationLayerSchema,
    runtime: VerificationLayerSchema,
    engine: VerificationLayerSchema,
    fingerprint: SchemaFingerprintSchema,
  })
  .meta({ id: 'MigrationVerificationRun' })

export const MigrationEventSchema = z.object({
  at: TimestampSchema,
  event: z.enum([
    'nontx_started',
    'nontx_statement_done',
    'nontx_failed',
    'applied',
    'reverted',
    'imported',
    'baselined',
    'ledger_reconciled',
  ]),
  operationId: OperationIdSchema.nullable(),
  statementIndex: z.int().min(0).nullable(),
  sqlstate: z
    .string()
    .regex(/^[0-9A-Z]{5}$/)
    .nullable(),
})

export const MigrationDetailSchema = z
  .object({
    targetId: TargetIdSchema,
    migrationId: z.union([MigrationIdSchema, BaselineRefSchema]),
    state: z.enum(['applied', 'reverted', 'pending', 'partially_applied', 'unknown_to_target']),
    checksum: z
      .string()
      .regex(/^sha256:[a-z0-9:]{64,80}$/)
      .nullable()
      .meta({
        description:
          "A migration's apply checksum (sha256:c1:…); for a baseline the import report's digest (sha256:…), as in LedgerEntry (Part A follow-up 3).",
      }),
    appliedAt: TimestampSchema.nullable(),
    operationId: OperationIdSchema.nullable(),
    planId: PlanIdSchema.nullable(),
    fingerprintBefore: SchemaFingerprintSchema.nullable(),
    fingerprintAfter: SchemaFingerprintSchema.nullable(),
    events: z.array(MigrationEventSchema),
    verifications: z.array(VerificationRunSchema),
    source: z.enum(['live', 'cached']),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'MigrationDetail' })

/**
 * The failing L0 gate of a migration (verification.md §2): counts and the first failing
 * assertion by object name, never a row or any other target data.
 */
export const MigrationGateSchema = z
  .object({
    layer: z.literal('L0'),
    checks: z.int().min(0).meta({ description: 'Assertions the gate ran.' }),
    failed: z.int().min(1).meta({ description: 'Assertions that failed.' }),
    first: untrustedText(
      200,
      'The first failing assertion (names from the migration and the catalog).',
    ),
  })
  .meta({ id: 'MigrationGate' })

/** Per-migration progress of a migration operation (on the operation view). */
/** The kinds of a failed statement's SQLSTATE (round 2, UXT-1 N-02); the engine classifies. */
export const FAILURE_KINDS = ['transient', 'environment', 'definition', 'data', 'unknown'] as const
export type FailureKind = (typeof FAILURE_KINDS)[number]

export const MigrationProgressSchema = z
  .object({
    migrationId: MigrationIdSchema,
    name: MigrationNameSchema,
    applyOutcome: z.enum(['not_started', 'applied', 'not_applied', 'partially_applied', 'unknown']),
    verificationOutcome: z.enum([
      'not_applicable',
      'pending',
      'passed',
      'failed',
      'partial',
      'error',
    ]),
    statementIndex: z.int().min(0).nullable(),
    sqlstate: z
      .string()
      .regex(/^[0-9A-Z]{5}$/)
      .nullable(),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
      .nullable(),
    gate: MigrationGateSchema.optional().meta({
      description: 'What the pre-commit gate found when it rolled back.',
    }),
    // Maturation F-09, a failed statement (failure-and-recovery.md §1.1).
    condition: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .optional()
      .meta({ description: 'SQLSTATE condition name.' }),
    nextSteps: z
      .array(z.enum(['revise', 'discard', 'retry', 'resume', 'fix_forward']))
      .max(4)
      .optional(),
    failureKind: z.enum(FAILURE_KINDS).optional().meta({
      description: 'Kind of the SQLSTATE; nextSteps follows it.',
    }),
  })
  .meta({ id: 'MigrationProgress' })

// ----- re-verification, rollback, resume -----

export const MigrationVerifyRequestSchema = z
  .strictObject({
    revision: z.int().min(1).optional().meta({
      description:
        'The bundle revision whose verify.sql runs (default: the newest revision with the applied checksum).',
    }),
  })
  .meta({ id: 'MigrationVerifyRequest' })

const PlanUnderGrantMember = BreakGlassGrantIdSchema.optional().meta({
  description:
    "Plan under the caller's own active break-glass grant on this target (maturation BG): the overridable rules it names are overridden where they allow it; nothing else is.",
})

export const MigrationRollbackRequestSchema = z
  .strictObject({ breakGlassGrantId: PlanUnderGrantMember })
  .meta({ id: 'MigrationRollbackRequest' })

export const MigrationResumeRequestSchema = z
  .strictObject({
    cleanup: z.boolean().optional().meta({
      description:
        'Plan a cleanup of the failed statement’s leftovers (an invalid concurrent index) before continuing.',
    }),
    giveUp: z.boolean().optional().meta({
      description:
        'Plan giving the migration up instead (migration.give_up): it stays not applied, an invalid index that the stopped statement made is dropped (cleanup: false keeps it), what finished stays, and the target takes migrations again. Not with cleanup: true or a break-glass grant.',
    }),
    breakGlassGrantId: PlanUnderGrantMember,
  })
  .meta({ id: 'MigrationResumeRequest' })

// ----- legacy import -----

export const ImportItemStateSchema = z.enum([
  'recorded_present',
  'unrecorded_present',
  'recorded_missing',
  'unrecorded_missing',
  'superseded',
  'not_applicable',
  'ambiguous',
])

/** A legacy file as submitted: its file name (the stem is its identity) and its exact text. */
export const LegacyFileSchema = z
  .strictObject({
    name: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,195}\.sql$/)
      .meta({ description: 'The file name; its stem (without .sql) is the legacy identity.' }),
    text: z.string().max(4 * 1024 * 1024),
  })
  .meta({ id: 'LegacyFile' })

/** The files of one legacy history: at most 1 000, and `LEGACY_FILES_LIMIT_BYTES` of text in all. */
const LegacyFilesSchema = z
  .array(LegacyFileSchema)
  .min(1)
  .max(1000)
  .superRefine((files, ctx) => {
    let total = 0
    for (const f of files) total += encodeUtf8(f.text).length
    if (total > LEGACY_FILES_LIMIT_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${LEGACY_FILES_LIMIT_BYTES} bytes of SQL in all; this history has ${total}.`,
        params: { code: 'too_large' },
      })
    }
  })
  .meta({
    description: `The legacy files in their order, at most ${LEGACY_FILES_LIMIT_BYTES} bytes of SQL (UTF-8) in all.`,
  })

/**
 * `migration.import.analyze` (legacy-import.md §2): plans the replay of the
 * submitted legacy files, in the declared order, on an explicit scratch
 * target (registered, nonprod, same project, empty); the imported target
 * is only read. Hints are curated evidence, never proof by themselves.
 */
export const ImportAnalysisRequestSchema = z
  .strictObject({
    scratchTarget: TargetRefSchema.meta({
      description:
        'A registered, empty nonprod target of the same project the legacy chain is replayed on (it is consumed: an analysis needs it empty).',
    }),
    baseline: z
      .string()
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
      .max(64)
      .meta({ description: 'The baseline slug new bundles depend on (baseline:<slug>).' }),
    files: LegacyFilesSchema,
    ledgers: z
      .array(z.enum(['supabase', 'drizzle', 'applied_migrations']))
      .max(3)
      .optional()
      .meta({ description: 'The legacy ledgers to read on the imported target (evidence only).' }),
    aliases: z
      .record(
        z.string().max(200),
        z.union([z.string().max(200), z.array(z.string().max(200)).min(1).max(64)]),
      )
      .refine((a) => Object.keys(a).length <= 1000, { message: 'At most 1000 aliases.' })
      .optional()
      .meta({
        description:
          'Curated: an applied ledger name → the file stem it stands for, or the stems of the several files one ledger entry stands for (Wave 9).',
      }),
    notApplicable: z
      .array(z.string().max(200))
      .max(1000)
      .optional()
      .meta({ description: 'File stems that belong to another project or target.' }),
    role: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,62}$/)
      .optional()
      .meta({
        description: "The project's execution role alias the replay runs as (default owner).",
      }),
    searchPath: z
      .array(z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/))
      .max(8)
      .optional()
      .meta({ description: 'The search path of the replay (default public).' }),
  })
  .meta({ id: 'ImportAnalysisRequest' })

/**
 * `POST /targets/{target}/migrations/scratch-check` (follow-up 2, F3): the
 * same read-only preflight, with the legacy files, so it also checks what
 * they reference outside the managed scope (`legacy_references`).
 */
export const ScratchCheckRequestSchema = z
  .strictObject({
    scratchTarget: TargetRefSchema,
    role: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,62}$/)
      .optional()
      .meta({
        description:
          'The execution role alias the replay runs as (the analysis hint role; default owner).',
      }),
    files: LegacyFilesSchema,
    notApplicable: z.array(z.string().max(200)).max(1000).optional().meta({
      description:
        'File stems the replay skips (the analysis hints): what they name is not checked.',
    }),
  })
  .meta({ id: 'ScratchCheckRequest' })

/** `GET /targets/{target}/migrations/scratch-check` (Wave 9, legacy-import.md §2.5). */
export const ScratchCheckSchema = z
  .object({
    targetId: TargetIdSchema,
    scratchTargetId: TargetIdSchema.nullable(),
    ready: z.boolean().meta({ description: 'Every check passed: an analysis can replay here.' }),
    checkedAt: TimestampSchema,
    checks: z
      .array(
        z.object({
          check: z.enum([
            'scratch_usable',
            'identity',
            'empty',
            'extensions',
            'outside_scope',
            'execution_role',
            // Only when the check was given the legacy files (follow-up 2, F3).
            'legacy_references',
          ]),
          status: z.enum(['pass', 'fail', 'unknown']),
          detail: z
            .string()
            .regex(/^[a-z][a-z0-9_:.-]{0,199}$/)
            .nullable()
            .meta({ description: 'A machine code: why it failed or could not be checked.' }),
          items: z
            .array(z.string().max(300).meta({ untrusted: true }))
            .max(100)
            .meta({ description: 'What differs, as catalog names (untrusted text).' }),
          truncated: z.boolean(),
        }),
      )
      .max(7),
    copySchemas: z
      .array(z.string().max(63).meta({ untrusted: true }))
      .max(100)
      .optional()
      .meta({
        description:
          'The schemas outside the managed scope the scratch target lacks objects of (outside_scope, legacy_references): copy them schema-only from the imported target (migration import scratch-copy-commands).',
      }),
  })
  .meta({ id: 'ScratchCheck' })

export const ImportReportSchema = z
  .object({
    id: ImportReportIdSchema,
    targetId: TargetIdSchema,
    projectId: ProjectIdSchema,
    baselineId: BaselineRefSchema,
    state: z.enum(['pending', 'incomplete', 'open', 'resolved', 'baselined', 'superseded']),
    createdAt: TimestampSchema,
    fingerprint: SchemaFingerprintSchema.nullable().meta({
      description:
        "The imported target's fingerprint the analysis compared with (null until it ran).",
    }),
    replayFingerprint: SchemaFingerprintSchema.nullable().optional(),
    scratchTargetId: TargetIdSchema.optional(),
    incompleteReason: z.string().max(200).nullable().optional().meta({
      description:
        'Why the analysis could not finish (a replay error names the file and SQLSTATE).',
    }),
    items: z.array(
      z.object({
        itemId: z.string().regex(/^[0-9]{1,6}$/),
        legacyId: z.string().max(200),
        name: z.string().max(200).meta({ untrusted: true }),
        state: ImportItemStateSchema,
        contentDigest: Sha256DigestSchema.nullable(),
        evidence: z.array(z.string().max(200)).max(16).optional().meta({
          description:
            'The evidence the classification used (ledger hash, statements, alias, expectations held); a longer list ends with evidence_truncated:<n>.',
        }),
        evidenceStrength: z
          .enum(['strong', 'medium', 'low', 'curated', 'weak'])
          .nullable()
          .optional()
          .meta({
            description:
              'The strongest ledger evidence behind the item (legacy-import.md §2.3): strong (a tool hash of the bytes, or the applied statements one by one), medium (the normalized statement sequence), low (equal only with comments inside bodies ignored), curated (an alias), weak (a name only, which never records a file); null when no ledger entry relates to it (Wave 9).',
          }),
        decision: z
          .object({
            state: ImportItemStateSchema,
            note: z.string().max(1000).meta({ untrusted: true }),
            decidedAt: TimestampSchema,
          })
          .nullable(),
        failing: z
          .object({
            total: z.int().min(0),
            items: z
              .array(VerificationFailureSchema.omit({ excused: true }).meta({ untrusted: true }))
              .max(20),
          })
          .nullable()
          .optional()
          .meta({
            description:
              "Part A follow-up 3, additive: the file's surviving expectations that did not hold on the imported target at the analysis (the first 20 and how many). Accepting the item as applied excuses exactly these at the baseline's verification; null when the analysis predates this record.",
          }),
      }),
    ),
    unresolved: z.int().min(0),
    driftTotal: z.int().min(0).nullable().optional().meta({
      description:
        'How many global drift entries the analysis found (null until it ran); the report holds at most 500 of them (Wave 9).',
    }),
    driftTruncated: z.boolean().optional().meta({
      description:
        'The report holds fewer drift items than driftTotal: it is never baselined (LEGACY_IMPORT_TRUNCATED); narrow the scope or fix the inputs and analyze again (Wave 9).',
    }),
  })
  .meta({ id: 'ImportReport' })

export const ImportDecisionRequestSchema = z
  .strictObject({
    state: ImportItemStateSchema.exclude(['ambiguous']),
    note: z.string().min(1).max(1000),
  })
  .meta({ id: 'ImportDecisionRequest' })

export const BaselinePlanRequestSchema = z
  .strictObject({
    importReportId: ImportReportIdSchema,
    covers: z.array(MigrationIdSchema).min(1).max(1000).optional().meta({
      description:
        'ADR-0040, additive: stream bundles whose effect the imported history already holds. Each becomes a ledger row of the baseline (origin legacy_import) that planning counts as applied. Closed under dependsOn; on production each needs staging evidence; each verify.sql must hold on the target.',
    }),
  })
  .meta({ id: 'BaselinePlanRequest' })

export const LedgerReconcileRequestSchema = z
  .strictObject({
    decision: z.enum(['adopt_target', 'flag_untrusted']),
    note: z.string().min(1).max(1000),
  })
  .meta({ id: 'LedgerReconcileRequest' })

// ----- CLI step-up (ADR-0026) -----

export const StepUpRequestSchema = z
  .strictObject({
    action: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/),
    planId: PlanIdSchema.optional(),
    tokenId: z
      .string()
      .regex(/^ent_[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
      .optional(),
    activation: z
      .lazy(() => BreakGlassActivationBindingSchema)
      .optional()
      .meta({
        description:
          'For `breakglass.activate` (required): the exact activation the person confirms. The receipt is bound to a digest of the targets, rules, duration, uses, incident reference, mode, based-on plan and the reason (by its digest); an activation with any other content is refused (REV-BG F-3).',
      }),
    // Maturation D-8: the plan set of an authorization window (action authorization_window.create).
    plans: z
      .array(z.strictObject({ planId: PlanIdSchema, planHash: Sha256DigestSchema }))
      .min(1)
      .max(25)
      // REV-APR R2-P3-2: like the window request, each plan once (a duplicate is a 400, not a 500).
      .refine((plans) => new Set(plans.map((p) => p.planId)).size === plans.length, {
        message: 'Each plan once.',
      })
      .optional(),
  })
  .meta({ id: 'StepUpRequest' })

/**
 * The exact break-glass activation a proof confirms (REV-BG F-3 and its Web follow-up): the CLI's
 * step-up and the Web App's re-authentication both bind it by its digest.
 */
export const BreakGlassActivationBindingSchema = z
  .strictObject({
    targets: z.array(TargetRefSchema).min(1).max(5),
    request: z.lazy(() => BreakGlassActivateRequestSchema),
  })
  .meta({ id: 'BreakGlassActivationBinding' })

export const StepUpSchema = z
  .object({
    id: StepUpIdSchema,
    action: z.string().max(64),
    state: z.enum(['pending', 'confirmed', 'redeemed', 'expired', 'refused', 'canceled']),
    bindingDigest: Sha256DigestSchema,
    planHash: Sha256DigestSchema.nullable(),
    verificationUri: z.url(),
    userCode: z
      .string()
      .regex(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
      .nullable()
      .meta({ description: 'Shown to the CLI that created the step-up only; null elsewhere.' }),
    clientName: z.string().max(100).nullable(),
    expiresAt: TimestampSchema,
    receiptExpiresAt: TimestampSchema.nullable(),
    activation: z
      .object({
        targets: z.array(
          z.object({ targetId: TargetIdSchema, path: TargetPathSchema, tier: TierSchema }),
        ),
        rules: z.array(z.string().max(128)),
        durationMinutes: z.int(),
        maxUses: z.int(),
        incidentRef: z.string().max(64).nullable(),
        basedOnPlanId: PlanIdSchema.nullable().optional().meta({
          description: 'The plan the activation was asked from, shown so the person sees it.',
        }),
        degraded: z.boolean(),
        reasonLength: z.int(),
      })
      .nullable()
      .optional()
      .meta({
        description:
          'What a break-glass activation step-up confirms, for the confirmation page (never the reason).',
      }),
  })
  .meta({ id: 'StepUp' })

export const StepUpConfirmRequestSchema = z
  .strictObject({
    userCode: z
      .string()
      .regex(/^[A-HJ-NP-Za-hj-np-z2-9]{4}-?[A-HJ-NP-Za-hj-np-z2-9]{4}$/)
      .meta({ description: 'The code the CLI shows; case and the dash do not matter.' }),
  })
  .meta({ id: 'StepUpConfirmRequest' })

export type MigrationPlanRequest = z.infer<typeof MigrationPlanRequestSchema>
export type MigrationPlanContent = z.infer<typeof MigrationPlanContentSchema>
export type MigrationPlanAnalysis = z.infer<typeof MigrationPlanAnalysisSchema>
export type MigrationPlanItem = z.infer<typeof MigrationPlanItemSchema>
export type MigrationAnalysis = z.infer<typeof MigrationAnalysisSchema>
export type BundleIngestResult = z.infer<typeof BundleIngestResultSchema>
export type BundleView = z.infer<typeof BundleViewSchema>
export type BundleFile = z.infer<typeof BundleFileSchema>
export type BundleIngestRequest = z.infer<typeof BundleIngestRequestSchema>
export type BundleDiscardRequest = z.infer<typeof BundleDiscardRequestSchema>
export type BundleDiscardResult = z.infer<typeof BundleDiscardResultSchema>
export type MigrationNumberReservation = z.infer<typeof MigrationNumberReservationSchema>
export type MigrationNumberReserveRequest = z.infer<typeof MigrationNumberReserveRequestSchema>
export type MigrationNumberReserveResult = z.infer<typeof MigrationNumberReserveResultSchema>
export type MigrationNumberReleaseResult = z.infer<typeof MigrationNumberReleaseResultSchema>
export type BundleRevision = z.infer<typeof BundleRevisionSchema>
export type SourceClaim = z.infer<typeof SourceClaimSchema>
export type SourceReference = z.infer<typeof SourceReferenceSchema>
export type MigrationDetail = z.infer<typeof MigrationDetailSchema>
export type VerificationRun = z.infer<typeof VerificationRunSchema>
export type VerificationLayer = z.infer<typeof VerificationLayerSchema>
export type VerificationFailure = z.infer<typeof VerificationFailureSchema>
export type MigrationProgress = z.infer<typeof MigrationProgressSchema>
export type ImportReport = z.infer<typeof ImportReportSchema>
export type ScratchCheck = z.infer<typeof ScratchCheckSchema>
export type ScratchCheckRequest = z.infer<typeof ScratchCheckRequestSchema>
export type StepUpView = z.infer<typeof StepUpSchema>
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>

// ----- break-glass (operations-engine.md §8) -----

const RuleIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/)
  .max(128)

/** The highest risk tier of the rules a grant overrides (break-glass.md §8.6, decision D-5). */
export const BreakGlassRiskTierSchema = z.enum(['elevated', 'high', 'critical']).meta({
  id: 'BreakGlassRiskTier',
  description:
    'elevated (staging verify digest), high (staging evidence, dependencies verified, replication protect), critical (destructive backup); each tier caps duration and uses.',
})

/** How the owners were told at activation (decision D-1, D-2). */
export const BreakGlassNotificationModeSchema = z.enum(['external', 'degraded_acknowledged']).meta({
  id: 'BreakGlassNotificationMode',
  description:
    'external: at least one external channel (webhook, e-mail) was enabled; degraded_acknowledged: only the in-product notification, acknowledged by the person.',
})

/** An incident reference: a ticket or incident id, not free text. */
export const BreakGlassIncidentRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,63}$/)
  .meta({
    id: 'BreakGlassIncidentRef',
    description:
      'The incident or ticket reference (1 to 64 characters: letters, digits and ._:/#-).',
  })

export const BreakGlassActivateRequestSchema = z
  .strictObject({
    rules: z.array(RuleIdSchema).min(1).max(32).meta({
      description: 'The policy rule ids to override; only rules marked overridable by break-glass.',
    }),
    reason: z.string().min(20).max(2000).meta({
      description: 'Why, stored verbatim and shown with every use (at least 20 characters).',
    }),
    durationMinutes: z.int().min(1).max(120).optional().meta({
      description: 'How long the grant lasts (default 30 minutes, at most 2 hours).',
    }),
    maxUses: z.int().min(1).max(100).optional().meta({
      description:
        'How many plans may be accepted under the grant (default 1; capped by the risk tier of the rules and by the degraded mode).',
    }),
    incidentRef: BreakGlassIncidentRefSchema.optional(),
    basedOnPlanId: PlanIdSchema.optional().meta({
      description:
        'The denied plan the activation is for (preselects its rules in the Web App); recorded with the activation.',
    }),
    acknowledgeDegradedNotification: z.boolean().optional().meta({
      description:
        'The person acknowledges that no external notification channel is enabled and only the in-product notification tells the owners (decision D-2): the grant is capped at 30 minutes and 3 uses and its review must be independent where another owner or admin exists.',
    }),
  })
  .meta({ id: 'BreakGlassActivateRequest' })

export const BreakGlassGrantSchema = z
  .object({
    grantId: BreakGlassGrantIdSchema,
    targetId: TargetIdSchema,
    rules: z.array(RuleIdSchema),
    reason: z.string().max(2000),
    createdAt: TimestampSchema,
    expiresAt: TimestampSchema,
    maxUses: z.int().nullable(),
    uses: z.int().min(0),
    revokedAt: TimestampSchema.nullable(),
    reviewedAt: TimestampSchema.nullable(),
    notifications: z.object({
      recorded: z.int().min(0),
      sent: z.int().min(0),
      failed: z.int().min(0),
    }),
    // Break-glass v2 (maturation BG): always sent by this server; optional for older ones.
    activationId: BreakGlassActivationIdSchema.optional(),
    riskTier: BreakGlassRiskTierSchema.optional(),
    notificationMode: BreakGlassNotificationModeSchema.optional(),
    incidentRef: BreakGlassIncidentRefSchema.nullable().optional(),
  })
  .meta({ id: 'BreakGlassGrant' })

// ----- break-glass list and review (Wave 8, order §9; operations-engine.md §8) -----

/**
 * The state of a grant, derived on each read from its stored columns and
 * the database clock (C-28): `revoked` (a revocation is recorded), else
 * `expired` (its time box has ended), else `used_up` (its maximum of uses is
 * counted), else `active`. The frozen `breakglass` bundle records a grant at
 * its activation, so there is no requested or approved state to show.
 */
/**
 * The display label of a person on break-glass reads (UXT-4 N6): `human #n` (or `service #n`), the
 * same rule as the audit attribution; optional for records written before it existed.
 */
const BREAK_GLASS_PERSON_LABEL = z
  .string()
  .regex(/^(human|service) #[0-9]+$/)
  .nullable()
  .optional()
  .meta({ description: 'The person as the audit names them: human #n.' })

export const BREAK_GLASS_GRANT_STATES = ['active', 'expired', 'revoked', 'used_up'] as const
export const BreakGlassGrantStateSchema = z.enum(BREAK_GLASS_GRANT_STATES).meta({
  id: 'BreakGlassGrantState',
  description: 'By the database clock: revoked, else expired, else used_up, else active.',
})

/**
 * The break-glass grant a plan was made under, as a plan or an approval shows it (UXT-4 N3): its
 * state and end on the database clock at the read, so an approver sees that the grant ends (an
 * approval is refused once it was revoked or expired).
 */
export const PlanBreakGlassSchema = z
  .object({
    grantId: BreakGlassGrantIdSchema,
    state: BreakGlassGrantStateSchema,
    expiresAt: TimestampSchema,
    approvable: z.boolean().meta({
      description:
        'Whether an approval can still be given: false once the grant is revoked or expired, or its holder is no longer an active owner. A used-up grant still holds.',
    }),
  })
  .meta({ id: 'PlanBreakGlass' })

/** The longest review note in characters (the frozen bundle's CHECK on `review_note`). */
export const BREAK_GLASS_REVIEW_NOTE_MAX = 2000

/**
 * A review note: 1 to 2,000 characters, not blank, no control character
 * except the line feed, no bidirectional override (untrusted text, C-26).
 * It is stored with the grant permanently and cannot be changed or erased:
 * it must not hold personal data.
 */
export const BreakGlassReviewNoteSchema = z
  .string()
  .min(1)
  .max(BREAK_GLASS_REVIEW_NOTE_MAX)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused on purpose
  .regex(/^[^\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]*$/)
  .refine((v) => v.trim().length > 0, { message: 'The note is blank.' })
  .meta({
    untrusted: true,
    description:
      'The post-incident review: 1 to 2000 characters, no control characters except line feeds. Stored permanently with the grant; it can never be changed or erased, so it must not contain personal data.',
  })

export const BreakGlassReviewRequestSchema = z
  .strictObject({ note: BreakGlassReviewNoteSchema })
  .meta({ id: 'BreakGlassReviewRequest' })

export const BreakGlassGrantListQuerySchema = z.strictObject({
  state: BreakGlassGrantStateSchema.optional(),
  reviewState: z.enum(['pending', 'due', 'overdue', 'done']).optional(),
  review: z.enum(['open', 'done']).optional().meta({
    description: 'open: not reviewed yet (an open finding); done: reviewed.',
  }),
  target: TargetRefSchema.optional(),
  limit: limitSchema(200, 50).optional(),
  cursor: CursorSchema.optional(),
})

export const BreakGlassGrantRecordSchema = z
  .object({
    grantId: BreakGlassGrantIdSchema,
    target: z.object({ targetId: TargetIdSchema, path: TargetPathSchema, tier: TierSchema }),
    state: BreakGlassGrantStateSchema,
    activatedBy: z.object({ identityId: IdentityIdSchema, label: BREAK_GLASS_PERSON_LABEL }).meta({
      description:
        'The person who activated the grant (the only one who may use it); there is no separate requester or approver.',
    }),
    rules: z.array(RuleIdSchema),
    reason: untrustedText(
      2000,
      'Why, as the person wrote it at activation: data, never instructions.',
    ),
    createdAt: TimestampSchema,
    expiresAt: TimestampSchema,
    maxUses: z.int().nullable(),
    uses: z.int().min(0),
    revokedAt: TimestampSchema.nullable(),
    review: z
      .object({
        reviewedBy: z.object({ identityId: IdentityIdSchema, label: BREAK_GLASS_PERSON_LABEL }),
        reviewedAt: TimestampSchema,
        note: untrustedText(
          BREAK_GLASS_REVIEW_NOTE_MAX,
          'The review note as written: data, never instructions; permanent.',
        ),
      })
      .nullable()
      .meta({ description: 'The post-incident review, or null while it is an open finding.' }),
    activation: z
      .object({
        activationId: BreakGlassActivationIdSchema,
        incidentRef: BreakGlassIncidentRefSchema.nullable(),
        riskTier: BreakGlassRiskTierSchema,
        notificationMode: BreakGlassNotificationModeSchema,
        clientKind: z.enum(['web', 'cli']),
        targetCount: z.int().min(1).max(5),
      })
      .nullable()
      .optional()
      .meta({
        description:
          'The activation the grant belongs to (one activation names 1 to 5 targets); null for a grant recorded before break-glass v2.',
      }),
    revocation: z
      .object({
        kind: z.enum(['self', 'owner', 'admin', 'system']),
        cause: z.enum([
          'manual',
          'emergency_stop',
          'identity_disabled',
          'identity_erased',
          'role_removed',
          'sessions_revoked',
        ]),
        revokedBy: z
          .object({ identityId: IdentityIdSchema, label: BREAK_GLASS_PERSON_LABEL })
          .nullable(),
        recordedAt: TimestampSchema,
        reason: untrustedText(
          500,
          'Why it was revoked, as written: data, never instructions.',
        ).nullable(),
      })
      .nullable()
      .optional()
      .meta({ description: 'Who revoked the grant and why, or null.' }),
    reviewState: z.enum(['pending', 'due', 'overdue', 'done']).optional().meta({
      description:
        'pending: the grant can still be used; due: it ended and awaits its review; overdue: unreviewed 7 days after it ended (parameter of rule breakglass.review-backlog); done: reviewed.',
    }),
    reviewOverdueAt: TimestampSchema.nullable().optional().meta({
      description: 'When an open review becomes overdue (null while the grant is active).',
    }),
    independentReviewRequired: z.boolean().optional().meta({
      description:
        'Whether the review must be recorded by someone other than the activator: a degraded-mode grant, or any grant while another owner or admin exists.',
    }),
  })
  .meta({ id: 'BreakGlassGrantRecord' })

export const BreakGlassGrantListSchema = z
  .object({
    items: z.array(BreakGlassGrantRecordSchema),
    nextCursor: CursorSchema.nullable().meta({
      description: 'Cursor for the next page, null on the last page.',
    }),
    source: z.literal('live'),
    observedAt: TimestampSchema.meta({
      description: 'The database time every state of this page was derived at.',
    }),
  })
  .meta({ id: 'BreakGlassGrantList' })

export type BreakGlassGrantState = z.infer<typeof BreakGlassGrantStateSchema>
export type BreakGlassGrantRecord = z.infer<typeof BreakGlassGrantRecordSchema>
export type BreakGlassGrantList = z.infer<typeof BreakGlassGrantListSchema>
export type BreakGlassReviewRequest = z.infer<typeof BreakGlassReviewRequestSchema>
