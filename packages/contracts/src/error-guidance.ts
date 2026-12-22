import { ERRORS, type ErrorCode, type ErrorDefinition } from './errors.ts'
import type { Resolution, ResolutionKind } from './resolution.ts'

export interface ErrorGuidance {
  readonly resolution: ResolutionKind
  /**
   * The remediation of a code whose catalog entry (`ERRORS`) has none. A code
   * has exactly one remediation source; the completeness test enforces it.
   */
  readonly remediation?: string
  /** For `retry` and `wait`: a default poll interval when details give none. */
  readonly pollAfterSeconds?: number
  /**
   * Guidance that replaces the above when `details.reason` names a cause
   * with a different fix (maturation AGT): the remediation and the class of
   * that cause. The catalog's own remediation stays the text for no reason.
   */
  readonly byReason?: Readonly<
    Record<string, { readonly resolution: ResolutionKind; readonly remediation: string }>
  >
  /**
   * Where the cause for `byReason` is read (maturation round 2): `details.reason` by default,
   * `details.state` (the state that refused it), or `issue` (the first `details.errors[].code`
   * that `byReason` names).
   */
  readonly reasonFrom?: 'state' | 'issue'
}

const ADMIN = 'ask_admin' as const
const HUMAN = 'ask_human' as const

/**
 * Resolution class and the missing remediation texts of every catalog code
 * (maturation AGT; error-model.md §3.1). Kept beside `ERRORS` instead of in
 * it so the catalog entries stay unchanged; `satisfies Record<ErrorCode, …>`
 * makes a new code without guidance a type error.
 */
export const ERROR_GUIDANCE = {
  // ----- Plans and operations -----
  PLAN_STALE: { resolution: 'replan' },
  PLAN_EXPIRED: { resolution: 'replan' },
  ORDER_DIVERGES_FROM_EVIDENCE: { resolution: HUMAN },
  PLAN_ALREADY_USED: {
    resolution: 'replan',
    remediation:
      'The plan was consumed. If you applied it yourself through this client, plan_apply with the same planId returns its operation; otherwise list operations with operation_list {planId} to find it, or make a new plan.',
  },
  PLAN_NOT_FOUND: { resolution: 'fix_input' },
  PLAN_BINDING_ACTOR: {
    resolution: 'replan',
    remediation:
      'A plan is bound to the identity and client that created it. Make a new plan with your own client and apply that one.',
  },
  PLAN_DENIED: {
    resolution: 'fix_input',
    remediation:
      'The plan is stored but can never be applied. Read why with plan_explain (the planId of this refusal; details.rules names the denying rules), change the bundle or the order of work so they pass, and plan again. A rule plan_explain marks overridableByBreakGlass can be overridden only by a person, never by you: give your human the plan link; they may activate break-glass and plan again under the grant.',
  },
  APPROVAL_REQUIRED: {
    resolution: HUMAN,
    remediation:
      'A person must approve this change in the Web App. Give your human the approval link of the operation; you cannot approve it yourself.',
  },
  HUMAN_APPLY_REQUIRED: { resolution: HUMAN },
  APPROVALS_PENDING_LIMIT: { resolution: HUMAN },
  REAUTH_REQUIRED: {
    resolution: HUMAN,
    remediation:
      'A person must prove presence again (passkey or TOTP) in the Web App or the CLI, then repeat the request. An agent cannot satisfy it.',
  },
  APPROVAL_COOLING_PERIOD: {
    resolution: 'retry',
    remediation:
      'Only a person meets this code (an agent never applies a critical plan): after the time in details, the person applies again with a fresh re-authentication.',
  },
  SELF_APPROVAL_UNACKNOWLEDGED: {
    resolution: 'fix_input',
    remediation: 'Confirm in the request that you approve your own plan, then send it again.',
  },
  // Maturation APR (D-7, D-9, D-8): the catalog carries the remediation; each is
  // fixed by changing the request (apply alone, leave a plan out of the set).
  SELF_APPROVAL_TWO_STEP: { resolution: 'fix_input' },
  APPROVAL_BATCH_REFUSED: { resolution: 'fix_input' },
  AUTHORIZATION_WINDOW_REFUSED: { resolution: 'fix_input' },
  APPROVAL_NOT_PENDING: {
    resolution: 'none',
    remediation:
      'Read the operation (operation_get): it was decided, canceled, expired or never needed an approval.',
  },
  APPROVAL_EXPIRED: { resolution: 'replan' },
  APPROVAL_DUPLICATE: {
    resolution: 'none',
    remediation:
      'Your decision is recorded already; another approver must decide if more are needed.',
  },
  BREAK_GLASS_REQUIRED: {
    resolution: HUMAN,
    remediation:
      'Only a person with a break-glass grant can override the listed rules (an agent never can). Report the rules to your human, or change the plan so the rules pass.',
  },
  BREAK_GLASS_UNAVAILABLE: { resolution: HUMAN },
  // Break-glass v2 (maturation BG): only a person activates, revokes or reviews; an agent that
  // meets one of these hands over. The catalog entries carry the remediation.
  BREAK_GLASS_GRANT_ENDED: { resolution: HUMAN },
  BREAK_GLASS_ALREADY_ACTIVE: { resolution: HUMAN },
  BREAK_GLASS_LIMIT_REACHED: { resolution: HUMAN },
  BREAK_GLASS_REVIEW_OVERDUE: { resolution: HUMAN },
  BREAK_GLASS_NOTIFICATION_DEGRADED: { resolution: HUMAN },
  BREAK_GLASS_REVIEW_NOT_INDEPENDENT: { resolution: HUMAN },
  BREAK_GLASS_RULE_NOT_APPLICABLE: { resolution: 'fix_input' },
  OPERATION_NOT_FOUND: { resolution: 'fix_input' },
  OPERATION_CONFLICT: {
    resolution: 'retry',
    pollAfterSeconds: 15,
    remediation:
      'Another operation holds the same exclusivity domain (details.blockingOperationId). Observe it with operation_get and send the request again once it finished.',
  },
  OPERATION_NOT_CANCELABLE: {
    resolution: 'none',
    remediation:
      'A started operation is never interrupted. Observe it with operation_get until it finishes.',
    // Round-2 UXT-5 N5: the text follows the state that refused the cancel.
    reasonFrom: 'state',
    byReason: {
      canceled: {
        resolution: 'none',
        // AGT's wording (UXT-5 N5, merged): a canceled operation never started.
        remediation: 'It was already canceled and never ran; nothing to cancel.',
      },
      succeeded: {
        resolution: 'none',
        remediation:
          'It already finished (succeeded); nothing to cancel. operation_get shows its outcome.',
      },
      failed: {
        resolution: 'none',
        remediation:
          'It already finished (failed); nothing to cancel. Read it with operation_get and follow its resolution.',
      },
      verification_failed: {
        resolution: 'none',
        remediation:
          'It already finished (verification failed); nothing to cancel. Read it with operation_get and follow its resolution.',
      },
      needs_attention: {
        resolution: 'none',
        remediation:
          'It already ran and needs attention; nothing to cancel. Read it with operation_get and follow its resolution.',
      },
      needs_reconciliation: {
        resolution: 'none',
        remediation:
          'It already ran and needs reconciliation; nothing to cancel. Read it with operation_get and follow its resolution.',
      },
    },
  },

  OPERATION_NOT_RETRYABLE: {
    resolution: 'none',
    remediation:
      'Read the operation (operation_get) and follow its resolution: only an operation that needs attention after an applied change can be verified again.',
  },
  OPERATION_NOT_RELEASABLE: { resolution: 'none' },
  OPERATION_CANCELLED: {
    resolution: 'replan',
    remediation:
      'The operation was canceled (by its requester, or an approver rejected it) and nothing ran; its plan is consumed. Make a new plan if the change is still wanted, and ask your human why it was rejected.',
    // Maturation round 2 (UXT-5 N6): say who ended it.
    byReason: {
      approval_rejected: {
        resolution: 'replan',
        remediation:
          'An approver rejected it and nothing ran; its plan is consumed. Read approval.reason for why (when given); change the plan accordingly or ask your human, then plan again.',
      },
      canceled_by_requester: {
        resolution: 'none',
        remediation:
          'Its requester canceled it before it started and nothing ran; its plan is consumed. Make a new plan only if the change is still wanted.',
      },
    },
  },
  OUTCOME_UNKNOWN: {
    resolution: HUMAN,
    pollAfterSeconds: 60,
    remediation:
      'Do not retry: the outcome is being reconciled. Stop polling in a tight loop and report the operation id to your human; a person resolves it if reconciliation does not.',
  },
  PRECONDITION_FAILED: {
    resolution: 'fix_input',
    // Maturation DBX: a missing setup step is named by details.reason, its fix by failure.remediation.
    remediation:
      'When details.reason names a missing setup step of the installation, complete that step (a failed operation names the fix in failure.remediation); otherwise read the object again and repeat the request with its current state.',
  },
  IDEMPOTENCY_KEY_REUSED: {
    resolution: 'fix_input',
    remediation:
      'Use a new idempotency key for a different request, or repeat the original arguments to get the first answer.',
  },
  // ----- Migrations -----
  MIGRATION_CHECKSUM_MISMATCH: { resolution: 'fix_input' },
  MIGRATION_DEPENDENCY_MISSING: {
    resolution: 'fix_input',
    remediation:
      'Plan the missing dependency together with this migration, or apply it first (migration_status lists what is applied).',
  },
  MIGRATION_DEPENDENCY_UNVERIFIED: {
    resolution: 'replan',
    remediation: 'Verify the dependency on this target first (migration_verify), then plan again.',
  },
  MIGRATION_DEPENDENCY_CYCLE: {
    resolution: 'fix_input',
    remediation: 'Remove the cycle from dependsOn in the manifests and plan again.',
  },
  MIGRATION_DEPENDENCY_UNKNOWN: {
    resolution: 'fix_input',
    remediation:
      'Correct dependsOn, or include the named bundle in the request (or ingest it first with bundle_ingest).',
  },
  MIGRATION_MANIFEST_INVALID: {
    resolution: 'fix_input',
    remediation:
      'Correct migration.yaml against the manifest schema (resource exponetdb://schemas/migration-manifest/v1) and send it again.',
    // Round-2 UXT-4 F1: a missing execution value is set by the project defaults (a SQL draft has
    // no migration.yaml of its own), so the remediation names them and where they are sent.
    reasonFrom: 'issue',
    byReason: {
      unresolved_execution_role: {
        resolution: 'fix_input',
        remediation:
          'Name an execution role alias: send the project defaults with the request (REST and MCP: defaults.role, an alias migration_validate lists for the target, with defaults.searchPath; CLI: the defaults block of exponetdb.project.yaml), or set execution.role in migration.yaml.',
      },
      unresolved_search_path: {
        resolution: 'fix_input',
        remediation:
          'Give a search path: send the project defaults with the request (REST and MCP: defaults.searchPath, for example ["public"]; CLI: the defaults block of exponetdb.project.yaml), or set execution.searchPath in migration.yaml.',
      },
    },
  },
  MIGRATION_BUNDLE_INVALID: {
    resolution: 'fix_input',
    remediation: 'Correct the bundle named in details (layout, encoding, files) and send it again.',
  },
  MIGRATION_LINT_BLOCKED: {
    resolution: 'fix_input',
    remediation:
      'Run migration_lint, fix the blocking findings in the bundle (the authoring guide shows the safe patterns) and plan again.',
  },
  MIGRATION_ALREADY_APPLIED: {
    resolution: 'none',
    remediation:
      'Nothing to do: the migration is applied. Check migration_status for its verification.',
  },
  VERIFY_CONSTRUCT_UNSUPPORTED: { resolution: 'fix_input' },
  MIGRATION_STATEMENT_FORBIDDEN: { resolution: 'fix_input' },
  MIGRATION_LOCK_TIMEOUT: { resolution: 'replan', pollAfterSeconds: 60 },
  MIGRATION_EXECUTION_FAILED: {
    resolution: 'fix_input',
    remediation:
      'Nothing was committed for a transactional bundle. Read the operation for the SQLSTATE, fix the bundle under a new migration id or revision, and plan again.',
  },
  MIGRATION_REQUIREMENT_UNMET: {
    resolution: ADMIN,
    remediation:
      'An administrator must provide the PostgreSQL version or extension the manifest requires, or change the requirement in the bundle.',
  },
  MIGRATION_INCOMPLETE: { resolution: 'replan' },
  MIGRATION_REVERTED: { resolution: 'fix_input' },
  MIGRATION_ROLLBACK_BLOCKED: {
    resolution: HUMAN,
    // Round-2 UXT-1 N-09: the catalog text fits dependents_applied only; each reason its own.
    byReason: {
      dependents_applied: {
        resolution: HUMAN,
        remediation:
          'Migrations that depend on it are applied: roll those back first (newest first), or write a forward migration.',
      },
      not_latest: {
        resolution: HUMAN,
        remediation:
          'Only the newest applied migration can be rolled back: roll back the later ones first, or write a forward migration.',
      },
      no_down_sql: {
        resolution: 'fix_input',
        remediation:
          'No stored revision with this applied checksum has a down.sql. Store one (the same id, up.sql and execution fields with a down.sql and rollback in migration.yaml: the apply checksum does not change) and plan the rollback again, or undo it with a forward migration.',
      },
    },
  },
  // Maturation F-10: the catalog's remediation names the step per details.reason.
  MIGRATION_BUNDLE_NOT_DISCARDABLE: { resolution: HUMAN },
  VERIFICATION_FAILED: {
    resolution: HUMAN,
    remediation:
      'The change is applied but its verification failed; nothing is rolled back automatically. Read the failing expectations (operation_get). If verify.sql is wrong, store a verify revision (same migration id and up.sql, corrected verify.sql) and verify again (migration_verify); if the change is wrong, a forward fix is a new migration that depends on it.',
  },
  VERIFICATION_ERROR: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation:
      'Verification could not run. Run migration_verify again later, or ask a person to retry the verification of the operation (Web App or CLI).',
  },
  SCHEMA_FINGERPRINT_MISMATCH: {
    resolution: 'replan',
    remediation:
      'The schema changed since it was observed. Check drift (drift_check), then plan again on the current state.',
  },
  LEDGER_DIVERGENCE: { resolution: ADMIN },
  LEDGER_NOT_INITIALIZED: {
    resolution: ADMIN,
    remediation:
      'An administrator must initialize the target (a baseline or a legacy import) before migrations can be planned.',
  },
  LEGACY_IMPORT_AMBIGUOUS: {
    resolution: HUMAN,
    remediation: 'A person must decide the listed import items in the Web App or the CLI.',
  },
  LEGACY_IMPORT_TRUNCATED: { resolution: HUMAN },
  LEGACY_IMPORT_ANALYSIS_OUTDATED: { resolution: HUMAN },
  // ----- Evidence and policy -----
  STAGING_EVIDENCE_MISSING: {
    resolution: 'replan',
    remediation:
      'Apply and verify the same checksum on the evidence target first (normally staging: migration_plan and plan_apply there), then plan production again.',
  },
  STAGING_VERIFICATION_FAILED: {
    resolution: 'fix_input',
    remediation:
      'Verification on the evidence target failed or is pending. Resolve it there (operation_get on its operation), then plan production again.',
  },
  STAGING_EVIDENCE_UNREACHABLE: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation:
      'The evidence target could not be read. Plan again later; if it persists, report it.',
  },
  EVIDENCE_CHAIN_MISCONFIGURED: {
    resolution: ADMIN,
    remediation:
      'An administrator must correct the evidence configuration of the project or environment.',
  },
  POLICY_DENIED: {
    resolution: 'fix_input',
    remediation:
      'Read the denying rules (details, plan_get or plan_explain) and change the request so they pass; policy settings are changed only by people.',
  },
  MAINTENANCE_WINDOW_REQUIRED: {
    resolution: 'replan',
    remediation:
      'Plan and apply inside the maintenance window, or ask a person to schedule it for the window.',
  },
  BACKUP_REQUIRED: {
    resolution: ADMIN,
    remediation:
      'A verified backup newer than the required age must exist first; ask an administrator to run and verify one, then plan again.',
  },
  BACKUP_NOT_VERIFIED: {
    resolution: ADMIN,
    remediation: 'Ask an administrator to verify the backup, or use a verified one.',
  },
  // ----- Authentication and authorization -----
  UNAUTHENTICATED: {
    resolution: HUMAN,
    remediation: 'Sign in again (a new OAuth authorization for an MCP client).',
  },
  TOKEN_EXPIRED: {
    resolution: 'fix_input',
    remediation: 'Refresh the access token, then send the request with the new one.',
  },
  INSUFFICIENT_SCOPE: { resolution: HUMAN },
  PERMISSION_DENIED: {
    resolution: ADMIN,
    byReason: {
      // REV-AGT P2-1: no role makes a people-only action possible for an agent.
      human_only: {
        resolution: HUMAN,
        remediation:
          'Only a person through the Web App or the CLI can do this; no role or consent lets this client do it. Tell your human.',
      },
      client_kind: {
        resolution: HUMAN,
        remediation:
          'This client kind may not do this; a person through the Web App or the CLI can. Tell your human.',
      },
      grant_restriction: {
        resolution: HUMAN,
        remediation:
          'This grant excludes it (whoami lists its scopes and restrictions). Report it to your human; a wider consent is their decision.',
      },
      tier_unknown: {
        resolution: ADMIN,
        remediation:
          "The target's tier is not known, so nothing tier-bound is allowed; an administrator must place it in an environment with a tier.",
      },
    },
  },
  TARGET_NOT_IN_GRANT: {
    resolution: HUMAN,
    remediation:
      'This grant does not cover the target (whoami lists its restrictions). Report it to your human; a wider consent is their decision, and only if the task needs it.',
  },
  TIER_NOT_PERMITTED: {
    resolution: HUMAN,
    remediation:
      'This grant does not cover this tier (whoami lists its tiers). Report it to your human; a wider consent is their decision, and only if the task needs it.',
  },
  GRANT_REVOKED: {
    resolution: HUMAN,
    remediation: 'The grant was revoked. Your human must authorize the client again.',
  },
  CLIENT_NOT_APPROVED: {
    resolution: ADMIN,
    remediation: 'An administrator must approve the OAuth client before it can be used.',
  },
  AUTHORIZATION_REQUEST_INVALID: { resolution: HUMAN },
  USER_CODE_INVALID: { resolution: HUMAN },
  SCOPE_NOT_DELEGABLE: {
    resolution: ADMIN,
    remediation:
      'Request only scopes whose permission the person holds and the client may receive; an administrator grants missing roles.',
  },
  PRODUCTION_CONFIRMATION_REQUIRED: {
    resolution: 'fix_input',
    remediation: 'Confirm production authority explicitly in the request, then send it again.',
  },
  CLIENT_METADATA_INVALID: {
    resolution: 'retry',
    remediation:
      'Retry the authorization later; if it fails again, the client metadata document must be corrected or republished.',
  },
  AUTHENTICATION_FAILED: {
    resolution: HUMAN,
    remediation: 'Check what was entered and start the sign-in again.',
  },
  SESSION_EXPIRED: { resolution: HUMAN, remediation: 'Sign in again.' },
  AMBIGUOUS_CREDENTIALS: {
    resolution: 'fix_input',
    remediation: 'Send either the session cookie or the bearer credential, not both.',
  },
  CSRF_FAILED: {
    resolution: 'fix_input',
    remediation:
      'Reload the page to get a fresh CSRF token and send the request from the Web App origin.',
  },
  AUTH_CHALLENGE_EXPIRED: { resolution: HUMAN, remediation: 'Start the ceremony again.' },
  AUTH_CHALLENGE_INVALID: { resolution: HUMAN, remediation: 'Start the ceremony again.' },
  LINK_INVALID: { resolution: HUMAN, remediation: 'Ask for a new link.' },
  RECOVERY_REQUIRED: {
    resolution: HUMAN,
    remediation: 'Set up a new passkey and authenticator in the Web App first.',
  },
  PASSWORD_REJECTED: {
    resolution: 'fix_input',
    remediation: 'Choose a longer, uncommon fallback credential.',
  },
  ENROLLMENT_INCOMPLETE: {
    resolution: HUMAN,
    remediation: 'Finish enrollment (passkey, fallback credential, authenticator) in the Web App.',
  },
  IDENTITY_EXISTS: {
    resolution: 'fix_input',
    remediation: 'Use the existing identity, or another e-mail address.',
  },
  IDENTITY_STATE_INVALID: {
    resolution: ADMIN,
    remediation: 'Read the identity and change its state first.',
  },
  BINDING_EXISTS: { resolution: 'none', remediation: 'Nothing to do: the role is held already.' },
  LAST_FACTOR: {
    resolution: 'fix_input',
    remediation: 'Add another passkey first, then remove this one.',
  },
  OWNER_INVARIANT: {
    resolution: ADMIN,
    remediation: 'Make another identity an active owner first.',
  },
  // ----- Targets, clusters, nodes -----
  TARGET_NOT_FOUND: { resolution: 'fix_input' },
  TARGET_SUSPENDED: {
    resolution: ADMIN,
    remediation:
      'An administrator must resolve the suspension (identity check, registry state) before writes resume; reads keep working.',
  },
  TARGET_OBSERVED_ONLY: { resolution: 'none' },
  TARGET_UNAVAILABLE: {
    resolution: 'retry',
    pollAfterSeconds: 30,
    remediation: 'Retry later; check target_health. If it persists, report it to an administrator.',
  },
  TARGET_CREDENTIAL_INVALID: {
    resolution: ADMIN,
    remediation: 'An administrator must rotate or repair the target credential.',
  },
  TARGET_TLS_FAILED: {
    resolution: ADMIN,
    remediation:
      'An administrator must correct the TLS configuration or the pinned trust of the target.',
  },
  TARGET_IDENTITY_MISMATCH: {
    resolution: ADMIN,
    remediation:
      'Stop: the database is not the registered target. An administrator must investigate before any write.',
  },
  TARGET_READ_ONLY: { resolution: ADMIN },
  CLUSTER_IDENTITY_MISMATCH: { resolution: ADMIN },
  TARGET_REGISTRATION_REFUSED: {
    resolution: 'fix_input',
    byReason: {
      // UXT-2 round 2 F-N1: the cluster's bootstrap SQL grants CREATE per registered database.
      ledger_owner_cannot_create: {
        resolution: ADMIN,
        remediation:
          "The ledger owner role may not create the exponetdb schema in this database: the cluster's bootstrap SQL grants that per registered database. Run the cluster's bootstrap SQL again as the cluster administrator (cluster page, Bootstrap SQL; it lists every registered database), then plan the registration again. Nothing was written to the database.",
      },
      stamp_failed: {
        resolution: 'fix_input',
        remediation:
          'Writing the identity marker and the ledger failed before it was committed and was rolled back; nothing in the database changed. The target and its placement stay recorded as registered (not active) on purpose, so the registration can resume: fix the cause on the database, then plan the registration of the same database with the same product, project and environment (the same target path) again. Another path for this database is refused while it is placed there.',
      },
    },
  },
  REGISTRY_CONFLICT: {
    resolution: 'fix_input',
    remediation:
      'Read the current registry state and choose another name, path or address, or change the object state first.',
    byReason: {
      // UXT-2 round 2 F-N8: the adoption's own reasons, not the naming advice.
      node_not_served: {
        resolution: ADMIN,
        remediation:
          "The node agent of this cluster's server is not live: it is not active, or its last heartbeat is older than four heartbeat intervals. Start the agent on the host, wait until the node page shows it active with a recent heartbeat and this cluster among its reported clusters, then plan the adoption again.",
      },
      cluster_unmapped: {
        resolution: ADMIN,
        remediation:
          "No live node of this cluster's server reports this cluster's system identifier. Enroll a node agent on the cluster's host (server page), wait until its status lists this cluster, then plan the adoption again.",
      },
      cluster_ambiguous: {
        resolution: ADMIN,
        remediation:
          'More than one node, or one node twice, reports this cluster (a standby or a copied data directory). Name the node to adopt the cluster with, or remove the copy, then plan the adoption again.',
      },
      cluster_not_confirmed: {
        resolution: 'fix_input',
        remediation:
          "The cluster is not confirmed yet, so its system identifier is not pinned. Hand over the observer credential on the cluster's credentials page and wait for the confirmation, then plan again.",
      },
    },
  },
  NODE_OFFLINE: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation:
      'Retry once the node sends heartbeats again; if it stays offline, report it to an administrator.',
  },
  NODE_REVOKED: { resolution: ADMIN, remediation: 'An administrator must enroll the node again.' },
  CAPABILITY_UNAVAILABLE: { resolution: ADMIN },
  JOB_EXPIRED: {
    resolution: 'replan',
    remediation: 'The job was never claimed. Check the node (node_status), then plan again.',
  },
  NODE_PROTOCOL_UNSUPPORTED: { resolution: ADMIN },
  NODE_ENROLLMENT_REFUSED: { resolution: ADMIN },
  NODE_PROOF_INVALID: {
    resolution: ADMIN,
    remediation:
      'The node identity does not verify; an administrator must check the node and enroll it again.',
  },
  NODE_ALREADY_ENROLLED: { resolution: ADMIN },
  NODE_CERTIFICATE_REFUSED: {
    resolution: ADMIN,
    remediation: 'An administrator must check the node state and its current certificate.',
  },
  NODE_CAPABILITY_FAILED: { resolution: HUMAN },
  HBA_WOULD_LOCK_OUT: { resolution: 'fix_input' },
  NODE_OBSERVATION_STALE: { resolution: 'replan' },
  // ----- Backup and restore -----
  BACKUP_FAILED: {
    resolution: ADMIN,
    remediation: 'Read the operation for the failing step and report it to an administrator.',
  },
  BACKUP_REPOSITORY_UNAVAILABLE: {
    resolution: 'retry',
    pollAfterSeconds: 300,
    remediation: 'Retry later; if the repository stays unreachable, report it to an administrator.',
  },
  RESTORE_TARGET_MISMATCH: {
    resolution: 'replan',
    remediation: 'Plan the restore again for the destination as it is now.',
  },
  RESTORE_SOURCE_INVALID: {
    resolution: 'fix_input',
    remediation:
      'Choose a complete backup or a point in time inside the recoverable window (backups_list).',
  },
  RESTORE_FAILED: {
    resolution: HUMAN,
    remediation: 'Read the operation for the failing step; a person decides the next attempt.',
  },
  FEATURE_NOT_ACTIVATED: { resolution: ADMIN },
  // ----- Queries and diagnostics -----
  QUERY_NOT_READ_ONLY: { resolution: 'fix_input' },
  QUERY_CONSTRUCT_UNSUPPORTED: {
    resolution: 'fix_input',
    remediation:
      'Rewrite the query without the unsupported construct (plain SELECT, no side-effecting functions).',
  },
  QUERY_TIMEOUT: {
    resolution: 'retry',
    pollAfterSeconds: 10,
    remediation:
      'Retry once later; if it times out again, narrow the query (filters, LIMIT, an index) or explain it with sql_explain first.',
  },
  QUERY_FAILED: { resolution: 'fix_input' },
  QUERY_CANCELED: { resolution: 'none' },
  QUERY_RESULT_TOO_LARGE: {
    resolution: 'fix_input',
    remediation: 'Select fewer columns or rows (a narrower SELECT or a LIMIT).',
  },
  QUERY_PARSE_ERROR: {
    resolution: 'fix_input',
    remediation: 'Correct the SQL syntax (one statement, PostgreSQL dialect) and send it again.',
  },
  DATA_READ_NOT_PERMITTED: {
    resolution: HUMAN,
    byReason: {
      // OD-68 (b): the policy allows the read; the cluster has no declared memory limit.
      target_memory_unlimited: {
        resolution: ADMIN,
        remediation:
          "Not a policy decision: agents read no rows of a cluster without a declared memory limit (OD-68). An administrator declares the cluster's memory limit (cgroup or overcommit) with `exponetdb cluster declare-memory-limit <cluster>` or on the cluster page; until then a person can run the read.",
      },
      columns_not_granted: {
        resolution: 'fix_input',
        remediation:
          "Agents read only the columns this target grants to the role exponetdb_agent; everything else (personal data, free text, JSON, columns not yet classified) is refused wherever the statement uses it, SELECT * included. List the readable columns with: SELECT table_name, column_name FROM information_schema.column_privileges WHERE grantee = 'exponetdb_agent'. Ask a person if you need another column.",
      },
      agent_role_unfit: {
        resolution: ADMIN,
        remediation:
          "The target's cluster has no fit role exponetdb_agent (NOLOGIN, BYPASSRLS, member of no role, SET granted to exponetdb_reader). An administrator runs the cluster's bootstrap script again.",
      },
    },
  },
  STATEMENT_NOT_AVAILABLE: { resolution: 'none' },
  SAMPLE_STALE: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation: 'Retry later; the sampler or the target is behind.',
  },
  // ----- Generic -----
  VALIDATION_FAILED: { resolution: 'fix_input' },
  NOT_FOUND: { resolution: 'fix_input' },
  CONFLICT: {
    resolution: 'fix_input',
    remediation: 'Read the resource again and repeat the change against its current version.',
  },
  SECRET_KEY_UNAVAILABLE: {
    resolution: ADMIN,
    remediation:
      'An administrator must load the named key into the keyring (RB-14) and restart the server.',
  },
  CONTROL_STORE_VOLUME_FULL: {
    resolution: ADMIN,
    remediation: 'An administrator must free or grow the Control Store volume (RB-17).',
  },
  RATE_LIMITED: {
    resolution: 'retry',
    remediation:
      'Wait for the time in details.retryAfterSeconds (or Retry-After), then repeat the request.',
  },
  AUDIT_CLOCK_SKEW: { resolution: 'retry', pollAfterSeconds: 300 },
  CONTROL_PLANE_DEGRADED: {
    resolution: 'retry',
    pollAfterSeconds: 30,
    remediation:
      'Retry later; ExponetDB itself is starting or degraded (the targets are not affected).',
  },
  INTERNAL: {
    resolution: 'retry',
    pollAfterSeconds: 30,
    remediation: 'Retry once; if it fails again, report the request id.',
  },
} as const satisfies Record<ErrorCode, ErrorGuidance>

/** The guidance of a code (resolution class and default poll interval). */
export function errorGuidance(code: ErrorCode): ErrorGuidance {
  return ERROR_GUIDANCE[code]
}

/** The guidance of a refusal's `details.reason`, when the code has one for it. */
function reasonGuidance(
  code: ErrorCode,
  details: Readonly<Record<string, unknown>> | undefined,
): { readonly resolution: ResolutionKind; readonly remediation: string } | undefined {
  const guidance = ERROR_GUIDANCE[code] as ErrorGuidance
  const byReason = guidance.byReason
  const reason =
    guidance.reasonFrom === 'state'
      ? details?.['state']
      : guidance.reasonFrom === 'issue'
        ? issueReason(details, byReason)
        : details?.['reason']
  return typeof reason === 'string' && byReason !== undefined && Object.hasOwn(byReason, reason)
    ? byReason[reason]
    : undefined
}

/** The first `details.errors[].code` that has its own guidance. */
function issueReason(
  details: Readonly<Record<string, unknown>> | undefined,
  byReason: ErrorGuidance['byReason'],
): string | undefined {
  const errors = details?.['errors']
  if (!Array.isArray(errors) || byReason === undefined) return undefined
  for (const e of errors) {
    const c =
      typeof e === 'object' && e !== null ? (e as Record<string, unknown>)['code'] : undefined
    if (typeof c === 'string' && Object.hasOwn(byReason, c)) return c
  }
  return undefined
}

/**
 * The one remediation of a refusal: the one of its `details.reason` when the
 * guidance has one, else the catalog's, else the guidance's.
 */
export function remediationOf(
  code: ErrorCode,
  details?: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const own: ErrorDefinition = ERRORS[code]
  return (
    reasonGuidance(code, details)?.remediation ??
    own.remediation ??
    (ERROR_GUIDANCE[code] as ErrorGuidance).remediation
  )
}

/**
 * The resolution of a refusal: the catalog class, and for `retry`/`wait` a
 * poll interval (from `details.retryAfterSeconds` when the code carries it).
 */
export function resolutionOf(
  code: ErrorCode,
  details?: Readonly<Record<string, unknown>> | undefined,
): Resolution {
  const g = ERROR_GUIDANCE[code] as ErrorGuidance
  const kind = reasonGuidance(code, details)?.resolution ?? g.resolution
  const after = details?.['retryAfterSeconds']
  const poll =
    typeof after === 'number' && Number.isInteger(after) && after >= 1
      ? Math.min(after, 3600)
      : g.pollAfterSeconds
  return { kind, ...(poll === undefined ? {} : { pollAfterSeconds: poll }) }
}
