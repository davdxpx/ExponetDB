/**
 * The error catalog's message for every stable error code (`packages/contracts/src/errors.ts`,
 * `ERRORS`), so a page never says it does not know a code the server sends (UXT-4 (a)).
 * Copied from the catalog in code order; `test/i18n/error-codes.test.ts` fails when the catalog
 * has a code this file lacks or a message here no longer matches it. The few codes the operation
 * page words on its own keep their `changes.code.*` keys; this is the fallback for every other.
 */
export const errorCodeMessages = {
  'errorCode.AMBIGUOUS_CREDENTIALS':
    'A request carries either a session cookie or a bearer token, never both.',
  'errorCode.APPROVALS_PENDING_LIMIT':
    'This caller already has 20 operations through this client that wait for a human approval; no further one is accepted until some are decided or canceled.',
  'errorCode.APPROVAL_BATCH_REFUSED':
    'The batch was refused as a whole; nothing was approved. Details name the first operation that did not qualify and why.',
  'errorCode.APPROVAL_COOLING_PERIOD':
    'A critical self-approval is in its cooling period. Apply again after the time in details, with a fresh re-authentication.',
  'errorCode.APPROVAL_DUPLICATE': 'This person already decided on this operation.',
  'errorCode.APPROVAL_EXPIRED':
    'The operation waited for an approval longer than the approval window (4 hours); it is canceled and nothing ran.',
  'errorCode.APPROVAL_NOT_PENDING': 'The operation does not await an approval.',
  'errorCode.APPROVAL_REQUIRED': 'The plan needs a human approval before it can run.',
  'errorCode.AUDIT_CLOCK_SKEW':
    'The newest audit event lies ahead of the database clock, so no audited change can be recorded. Nothing was changed.',
  'errorCode.AUTHENTICATION_FAILED': 'Sign-in failed. Check what you entered and start again.',
  'errorCode.AUTHORIZATION_REQUEST_INVALID':
    'The authorization request is unknown, expired, already decided or was started in another browser.',
  'errorCode.AUTHORIZATION_WINDOW_REFUSED':
    'No window was created; details name the first plan that cannot be listed (or none for the set) and why.',
  'errorCode.AUTH_CHALLENGE_EXPIRED': 'The authentication ceremony expired. Start it again.',
  'errorCode.AUTH_CHALLENGE_INVALID':
    'The authentication ceremony is invalid or was already used. Start it again.',
  'errorCode.BACKUP_FAILED': 'The backup failed.',
  'errorCode.BACKUP_NOT_VERIFIED': 'The referenced backup has no successful verification.',
  'errorCode.BACKUP_REPOSITORY_UNAVAILABLE': 'The backup repository cannot be reached.',
  'errorCode.BACKUP_REQUIRED': 'Policy requires a verified backup newer than the stated age.',
  'errorCode.BINDING_EXISTS': 'The identity already holds this role at this scope.',
  'errorCode.BREAK_GLASS_ALREADY_ACTIVE':
    'The person already holds an active break-glass grant on a named target.',
  'errorCode.BREAK_GLASS_GRANT_ENDED':
    'The break-glass grant this plan was made under was revoked or expired; nothing further under it starts.',
  'errorCode.BREAK_GLASS_LIMIT_REACHED':
    'The activation exceeds a break-glass limit of the policy.',
  'errorCode.BREAK_GLASS_NOTIFICATION_DEGRADED':
    'No external notification channel is enabled, so only the in-product notification would tell the owners.',
  'errorCode.BREAK_GLASS_RELEASE_NOT_INDEPENDENT':
    'A waiting grant is released only by another owner, and only if they and the person who asked have both been active owners, without a change, since 24 hours before it was activated.',
  'errorCode.BREAK_GLASS_REQUIRED': 'Only a break-glass grant can override the listed rules.',
  'errorCode.BREAK_GLASS_REVIEW_NOT_INDEPENDENT':
    'This grant must be reviewed by another owner or admin than the person who activated it.',
  'errorCode.BREAK_GLASS_REVIEW_OVERDUE':
    'Post-incident reviews of earlier grants of this person are overdue.',
  'errorCode.BREAK_GLASS_RULE_NOT_APPLICABLE':
    'A named rule cannot apply to this target, so overriding it would grant nothing.',
  'errorCode.BREAK_GLASS_UNAVAILABLE':
    'No break-glass grant can be activated or used for this request.',
  'errorCode.CAPABILITY_UNAVAILABLE':
    'The capability is not available here: the node does not report this capability version, the cluster is external, or a required extension is missing (see details).',
  'errorCode.CATALOG_TOO_LARGE':
    'The catalog of this database is too large to answer this in one read.',
  'errorCode.CLIENT_METADATA_INVALID':
    'The client metadata document could not be fetched safely or is not valid.',
  'errorCode.CLIENT_NOT_APPROVED':
    'The OAuth client is registered but not approved by an administrator.',
  'errorCode.CLUSTER_IDENTITY_MISMATCH':
    'The cluster system identifier does not match the pinned value.',
  'errorCode.CONFLICT': 'The resource changed (If-Match did not match).',
  'errorCode.CONTROL_PLANE_DEGRADED':
    'ExponetDB itself is not ready. This says nothing about the target databases.',
  'errorCode.CONTROL_STORE_VOLUME_FULL':
    'The Control Store fills nine tenths of its configured volume; bundles are not stored until there is room (RB-17).',
  'errorCode.CSRF_FAILED':
    'The request comes from another origin or lacks a valid CSRF token for this session.',
  'errorCode.DATA_READ_NOT_PERMITTED':
    'Data reads are disabled on this target or tier for this client.',
  'errorCode.ENROLLMENT_INCOMPLETE':
    'Set up a passkey, the fallback credential and the authenticator first.',
  'errorCode.EVENT_TRIGGERS_ENABLED':
    'The database has enabled event triggers, and its PostgreSQL version (16) cannot keep them from running for one extension change.',
  'errorCode.EVIDENCE_CHAIN_MISCONFIGURED':
    'The evidence configuration of the project or environment is invalid.',
  'errorCode.FEATURE_NOT_ACTIVATED':
    'This installation has not activated the action for this tier: backup runs and restores stay off until the evidence they need exists.',
  'errorCode.GRANT_REVOKED': 'The grant behind this token was revoked.',
  'errorCode.HBA_WOULD_LOCK_OUT':
    'The planned pg_hba rules would cut off an access that ExponetDB needs: the first rule that matches it rejects it or answers with another method.',
  'errorCode.HUMAN_APPLY_REQUIRED':
    'The plan is critical: only a person applies it, through a Web App session or the CLI, with a fresh re-authentication.',
  'errorCode.IDEMPOTENCY_KEY_REUSED':
    'The idempotency key was already used for a different request.',
  'errorCode.IDENTITY_EXISTS': 'An identity with this e-mail address already exists.',
  'errorCode.IDENTITY_STATE_INVALID': 'The identity is not in a state that allows this change.',
  'errorCode.INSUFFICIENT_SCOPE': 'The token lacks the scope this action needs.',
  'errorCode.INTERNAL': 'An unexpected error occurred. Quote the request id when reporting it.',
  'errorCode.JOB_EXPIRED': 'The job did not run within its time window.',
  'errorCode.LAST_FACTOR': 'The last passkey cannot be removed. Add another passkey first.',
  'errorCode.LEDGER_DIVERGENCE':
    'The target ledger and the Control Store mirror disagree; schema changes are blocked.',
  'errorCode.LEDGER_NOT_INITIALIZED': 'The target has no exponetdb schema or baseline yet.',
  'errorCode.LEGACY_IMPORT_AMBIGUOUS':
    'The import cannot proceed until the listed items are resolved by a human.',
  'errorCode.LEGACY_IMPORT_ANALYSIS_OUTDATED':
    'The import report was analyzed before the failing expectations of each file, or the keyed digests of the values they observed, were recorded, so a review decision would not say what it accepts.',
  'errorCode.LEGACY_IMPORT_TRUNCATED':
    'The import report holds fewer global drift items than exist, so it cannot become a baseline.',
  'errorCode.LINK_INVALID': 'The link is invalid, already used or expired. Ask for a new one.',
  'errorCode.MAINTENANCE_WINDOW_REQUIRED': 'This change may only run inside a maintenance window.',
  'errorCode.MIGRATION_ALREADY_APPLIED':
    'The same id and checksum are already applied on this target.',
  'errorCode.MIGRATION_BUNDLE_INVALID': 'The bundle layout, encoding or file set is invalid.',
  'errorCode.MIGRATION_BUNDLE_NOT_DISCARDABLE':
    'The bundle is applied on a target, in use by a plan or operation, or needed by another bundle.',
  'errorCode.MIGRATION_CHECKSUM_MISMATCH':
    'This migration id is already known with a different checksum. Applied history is immutable.',
  'errorCode.MIGRATION_DEPENDENCY_CYCLE': 'The declared dependencies form a cycle.',
  'errorCode.MIGRATION_DEPENDENCY_MISSING':
    'A dependency is neither applied on the target nor part of the plan.',
  'errorCode.MIGRATION_DEPENDENCY_UNKNOWN':
    'dependsOn names an id that is not in the project stream.',
  'errorCode.MIGRATION_DEPENDENCY_UNVERIFIED':
    'A dependency is applied but not verified on this production-tier target.',
  'errorCode.MIGRATION_EXECUTION_FAILED': 'A migration statement failed.',
  'errorCode.MIGRATION_INCOMPLETE':
    'A non-transactional migration on this target stopped part-way; no other schema change is planned until it is resolved.',
  'errorCode.MIGRATION_LINT_BLOCKED': 'The bundle has lint findings that block it.',
  'errorCode.MIGRATION_LOCK_TIMEOUT':
    'The advisory lock or lock_timeout was hit; nothing was applied and the plan is consumed.',
  'errorCode.MIGRATION_MANIFEST_INVALID': 'migration.yaml does not match the manifest schema.',
  'errorCode.MIGRATION_REQUIREMENT_UNMET':
    'The PostgreSQL version or an extension requirement is not met.',
  'errorCode.MIGRATION_REVERTED':
    'The migration was rolled back on this target; its id is neither applied nor verified there again.',
  'errorCode.MIGRATION_ROLLBACK_BLOCKED':
    'The rollback cannot be planned in the current state of the target.',
  'errorCode.MIGRATION_STATEMENT_FORBIDDEN': 'A statement class is not allowed in this context.',
  'errorCode.NODE_ALREADY_ENROLLED':
    'The server already has a node that is not revoked or decommissioned.',
  'errorCode.NODE_AGENT_UPDATE_NOT_KEPT':
    'The new agent version did not stay: the host went back to the version that was installed before, or never left it.',
  'errorCode.NODE_CAPABILITY_FAILED':
    'The node did not carry out a step of the operation; the reason names why. This step changed nothing on the host.',
  'errorCode.NODE_CERTIFICATE_REFUSED':
    "The client certificate is not the node's current certificate, or the node's state does not allow the request.",
  'errorCode.NODE_ENROLLMENT_REFUSED':
    'The enrollment token is unknown, expired, already used or does not match.',
  'errorCode.NODE_OBSERVATION_STALE':
    'No node-signed observation of this cluster is recent enough to plan against (at most 10 minutes).',
  'errorCode.NODE_OFFLINE': 'No heartbeat from the node within the threshold.',
  'errorCode.NODE_PROOF_INVALID': 'A proof of key possession or a node signature does not verify.',
  'errorCode.NODE_PROTOCOL_UNSUPPORTED':
    'The agent and the gateway have no protocol major in common, or a protocol header is missing.',
  'errorCode.NODE_REVOKED': 'The node identity was revoked.',
  'errorCode.NOT_FOUND': 'No such resource is visible to the caller.',
  'errorCode.OPERATION_CANCELLED': 'The operation was cancelled.',
  'errorCode.OPERATION_CONFLICT':
    'Another operation holds the exclusivity domain and the request asked not to wait.',
  'errorCode.OPERATION_NOT_CANCELABLE':
    'Only an operation that has not started (awaiting approval or queued) can be canceled; a running operation is never interrupted.',
  'errorCode.OPERATION_NOT_FOUND': 'No such operation is visible to the caller.',
  'errorCode.OPERATION_NOT_RELEASABLE':
    'Only an operation that needs attention can be force-released; any other state has its own exit or is finished.',
  'errorCode.OPERATION_NOT_RETRYABLE':
    'Only an operation that needs attention after an applied change whose verification could not run or did not finish can be verified again.',
  'errorCode.ORDER_DIVERGES_FROM_EVIDENCE':
    'Production state makes the evidence order of unordered, overlapping migrations impossible.',
  'errorCode.OUTCOME_UNKNOWN':
    'The operation needs reconciliation. Do not retry; wait for reconciliation.',
  'errorCode.OWNER_INVARIANT': 'The change would leave the installation without an active owner.',
  'errorCode.PASSWORD_REJECTED':
    'The new fallback credential does not meet the policy (length, or a commonly used value).',
  'errorCode.PERMISSION_DENIED': 'The identity lacks the permission at this scope.',
  'errorCode.PLAN_ALREADY_USED': 'The plan was already consumed by another request or caller.',
  'errorCode.PLAN_BINDING_ACTOR': 'Only the identity and client that created the plan may use it.',
  'errorCode.PLAN_DENIED':
    'The policy decision for this plan is deny; the plan exists for explanation only.',
  'errorCode.PLAN_EXPIRED': 'The plan passed its expiry time. Create a new plan.',
  'errorCode.PLAN_NOT_FOUND': 'No such plan is visible to the caller.',
  'errorCode.PLAN_STALE': 'The plan no longer matches the target. Create a new plan.',
  'errorCode.POLICY_DENIED': 'A policy rule denies this change.',
  'errorCode.PRECONDITION_FAILED':
    'A precondition of this action is not met: the object changed since it was observed, or a setup step of the installation is missing.',
  'errorCode.PRODUCTION_CONFIRMATION_REQUIRED':
    'Production authority needs an explicit confirmation in the request.',
  'errorCode.QUERY_CANCELED': 'The query was canceled before it finished; no rows are returned.',
  'errorCode.QUERY_CONSTRUCT_UNSUPPORTED':
    'The query uses a construct the admission cannot classify as free of side effects.',
  'errorCode.QUERY_FAILED':
    'The statement failed on the target; only its SQLSTATE is returned (a server message can quote data).',
  'errorCode.QUERY_NOT_READ_ONLY':
    'The statement was classified as writing. Use a migration for changes.',
  'errorCode.QUERY_PARSE_ERROR': 'The parser rejected the statement.',
  'errorCode.QUERY_RESULT_TOO_LARGE': 'The row or byte cap was reached.',
  'errorCode.QUERY_TIMEOUT': 'The statement timeout was reached.',
  'errorCode.RATE_LIMITED': 'Too many requests. Retry after the time in Retry-After.',
  'errorCode.REAUTH_REQUIRED': 'A fresh passkey or TOTP proof is needed.',
  'errorCode.RECOVERY_REQUIRED':
    'This session was opened with a recovery code. Set up a new passkey and authenticator first.',
  'errorCode.REGISTRY_CONFLICT':
    'This is not possible in the current state; the reason in the details says why (for example a name, path or address that is taken, or an object in the wrong state).',
  'errorCode.RESTORE_FAILED': 'The restore failed.',
  'errorCode.RESTORE_SOURCE_INVALID':
    'The backup is missing or incomplete, or the WAL range does not cover the requested point in time.',
  'errorCode.RESTORE_TARGET_MISMATCH':
    'The destination is not the target named in the plan, or its identity or tier differs.',
  'errorCode.SAMPLE_STALE':
    'The diagnostics are older than the freshness threshold and a live read failed.',
  'errorCode.SCHEMA_FINGERPRINT_MISMATCH': 'The schema fingerprint differs from the expectation.',
  'errorCode.RESPONSIBILITIES_OPEN':
    'Somebody who leaves or has left is responsible for service accounts, or set up keys, that would go on without them. Nothing was changed.',
  'errorCode.RESPONSIBLE_NOT_ELIGIBLE': 'This person cannot take over the service account.',
  'errorCode.SCOPE_NOT_DELEGABLE':
    'A scope cannot be delegated: the identity does not hold its permission, or the client may never receive it.',
  'errorCode.SECRET_KEY_UNAVAILABLE':
    'A master key this request needs is not in the keyring the server loaded; the values it protects cannot be read (RB-14).',
  'errorCode.SELF_APPROVAL_TWO_STEP':
    'This plan cannot be applied and self-approved in one request; nothing was applied. The reason is in details.',
  'errorCode.SELF_APPROVAL_UNACKNOWLEDGED':
    'Approving your own plan must be acknowledged explicitly in the request.',
  'errorCode.SESSION_EXPIRED': 'The session expired, was revoked or was replaced. Sign in again.',
  'errorCode.STAGING_EVIDENCE_MISSING':
    'This checksum has not been applied on the evidence target.',
  'errorCode.STAGING_EVIDENCE_UNREACHABLE':
    'The evidence target cannot be read to confirm evidence.',
  'errorCode.STAGING_VERIFICATION_FAILED':
    'The migration was applied on the evidence target, but verification failed or is pending.',
  'errorCode.STATEMENT_NOT_AVAILABLE':
    'The target does not hold a statement with this digest now, or it could not be read live; no stored or invented text is returned.',
  'errorCode.TARGET_CREDENTIAL_INVALID':
    'Authentication to PostgreSQL failed; the credential needs rotation or repair.',
  'errorCode.TARGET_IDENTITY_MISMATCH':
    'The database does not match the expected target (its identity marker, or its database object); a mismatched marker suspends the target.',
  'errorCode.TARGET_NOT_FOUND': 'No such target is visible to the caller.',
  'errorCode.TARGET_NOT_IN_GRANT': "The token's grant does not include this target.",
  'errorCode.TARGET_OBSERVED_ONLY':
    'This target is observed only: ExponetDB reads its catalogs and statistics as the observer and never writes to it or reads its rows.',
  'errorCode.TARGET_READ_ONLY':
    'The PostgreSQL behind the target is a standby (in recovery) or read-only; nothing was written.',
  'errorCode.TARGET_REGISTRATION_REFUSED':
    'The database cannot be registered as this target; nothing in it was changed. The reason names what was found.',
  'errorCode.TARGET_SUSPENDED': 'Writes to this target are blocked.',
  'errorCode.TARGET_TLS_FAILED': 'TLS verification of the target failed.',
  'errorCode.TARGET_UNAVAILABLE':
    'ExponetDB cannot connect to the target. This is never reported as empty data.',
  'errorCode.TIER_NOT_PERMITTED': 'The scope exists only for the other tier.',
  'errorCode.TOKEN_EXPIRED': 'The access token expired. Refresh and retry.',
  'errorCode.UNAUTHENTICATED': 'Credentials are missing or invalid.',
  'errorCode.USER_CODE_INVALID': 'The code is unknown, expired or already used.',
  'errorCode.VALIDATION_FAILED': 'The request does not match the contract.',
  'errorCode.VERIFICATION_ERROR': 'Verification could not run.',
  'errorCode.VERIFICATION_FAILED': 'Verification ran and failed.',
  'errorCode.VERIFY_CONSTRUCT_UNSUPPORTED':
    'verify.sql uses a construct the admission cannot classify.',
} as const satisfies Readonly<Record<string, string>>
