# Error model

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 1 (contracts), every interface |
| Read before | [`../06-rest-api/architecture.md`](../06-rest-api/architecture.md), [`../05-mcp/architecture.md`](../05-mcp/architecture.md) |

## 1. Principles

**[DECIDED]**

- One error catalog for every interface. REST, MCP, SDK, CLI and Web App use the
  same stable `code` strings, defined in `packages/contracts/errors`.
- Codes are `UPPER_SNAKE_CASE`, never renamed, never reused for a different
  meaning. Deprecation keeps the old code working.
- Every error carries: `code`, `message` (English, human-readable, no secrets,
  no raw PostgreSQL `DETAIL`), `retryable` (boolean), optional `details`
  (code-specific, schema-defined), optional `remediation`, `requestId`, and for
  operations `operationId`/`planId`.
- PostgreSQL errors are wrapped, never passed through raw. The SQLSTATE, the
  position and the hint are kept; `DETAIL` is dropped by default because it can
  contain row values (for example the conflicting key of a unique violation). The
  `detail` is available only in the operation record to identities with
  `diagnostics.read_sensitive`, and only redacted (see
  [`../03-database-model/statement-redaction.md`](../03-database-model/statement-redaction.md)).
  This follows REOSA's measured lesson that logging only `error.message` hid the
  real cause, while logging `detail` would leak values
  (`REOSA/.claude/rules/portability.md`).
- A refusal explains itself (P-5): which precondition failed and what to do.

## 2. Envelope per interface

### REST

RFC 9457 `application/problem+json`, extended:

```json
{
  "type": "https://db.exponet.cloud/errors/plan-stale",
  "title": "Plan is stale",
  "status": 409,
  "code": "PLAN_STALE",
  "message": "The plan no longer matches the target. Create a new plan.",
  "retryable": false,
  "details": { "planId": "pln_…", "changedBindings": [ … ] },
  "remediation": "Call POST /api/v1/targets/{id}/migrations/plans again.",
  "requestId": "req_01JB…"
}
```

### MCP

A domain refusal is a **tool execution error**, not a protocol error: the tool
result has `isError: true` and a text block with a server line (`Refused:
<CODE>. Next step: <remediation>`) and the problem body without HTTP fields
(`code`, `message`, `details`, `remediation`, `retryable`, `requestId`).
**[DECIDED]** (Wave 7) The body is not sent as `structuredContent`:
clients validate `structuredContent` against the tool's success schema
(order §22, §35.2 item 9), so it stays in the text until a real client
test shows otherwise. Protocol errors (JSON-RPC) are reserved for
malformed requests, unknown tools and the version ladder; authentication
is the transport's (HTTP status and challenge).

**[DECIDED]** (Wave 7, implemented in `apps/server/src/interfaces/mcp/`;
the full situation table is
[`../05-mcp/protocol-baseline.md` §5](../05-mcp/protocol-baseline.md#5-situation-http-status-json-rpc-code-body)):

| Code or situation | At `/mcp` |
|---|---|
| `UNAUTHENTICATED` (no token, unknown, expired, revoked, other audience, disabled client) | HTTP 401, `WWW-Authenticate` (`error="invalid_token"` when a token was sent; without one the baseline `scope`); JSON-RPC error without `id`, `data.code` `UNAUTHENTICATED`. `TOKEN_EXPIRED` and `GRANT_REVOKED` are never told apart |
| `INSUFFICIENT_SCOPE` | HTTP 403 with `error="insufficient_scope"` and `scope` = the held scopes plus the missing one (some clients replace rather than merge); `data` = the tool error with `requiredScope` |
| `RATE_LIMITED` | HTTP 429, `Retry-After`; `data.code` `RATE_LIMITED`, `data.retryAfterSeconds` |
| `CONTROL_PLANE_DEGRADED` | Outside a tool's use case (authentication, the readiness denial, `tools/list`, the endpoint's own Control Store reads; `53300` included): HTTP 503, `Retry-After: 5`, JSON-RPC `-32603`, `data.code` `CONTROL_PLANE_DEGRADED`. Inside a tool's use case the tool host turns it into a tool error: HTTP 200, `isError: true`, code `CONTROL_PLANE_DEGRADED`, no `Retry-After` header (2026-12-06, [OBSERVED]) |
| `PERMISSION_DENIED`, `TARGET_NOT_FOUND`, `TARGET_NOT_IN_GRANT`, `TIER_NOT_PERMITTED`, `PLAN_DENIED`, `PLAN_STALE`, `PLAN_ALREADY_USED`, `APPROVAL_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`, `CLIENT_NOT_APPROVED`, `CAPABILITY_UNAVAILABLE`, the `QUERY_*` codes, `DATA_READ_NOT_PERMITTED`, every other catalog code | HTTP 200, `isError: true`, the problem body in the text; never an HTTP 403 (a policy or RBAC refusal is a tool error) |
| `VALIDATION_FAILED` (invalid tool arguments, an unknown or expired list cursor) | HTTP 200, `isError: true` with the issue paths, so the model can correct its call |
| `INTERNAL` | HTTP 200, `isError: true`, code only; the cause stays in the server log under the request id (a `resources/read` that fails this way, or with `CONTROL_PLANE_DEGRADED`, is JSON-RPC `-32603` without text) |
| unknown tool, invalid list cursor of `tools/list` or `resources/list`, resource not found | JSON-RPC `-32602` (resource not found `-32002` on the legacy revisions); the tool name is not echoed |
| `-32020`, `-32021`, `-32022` | the transport's version and header ladder (not catalog codes), HTTP 400 |

**[DECIDED]** (Wave 7 follow-up) Every JSON-RPC error above carries
`error.data.requestId`, the value of the response's `x-request-id` header, so
the principle of §1 holds for protocol errors and the edge's refusals too
([`../05-mcp/protocol-baseline.md` §5](../05-mcp/protocol-baseline.md#5-situation-http-status-json-rpc-code-body)).

**[DECIDED]** (Wave 7 order §18) A refusal of a high-risk action (applying,
planning, deciding, changing access or grants, reading data) is also an
audit event, `authz.denied`, with the reason, the tool, the client and the
grant; every other refusal is a request log line and the metric
`exdb_mcp_denied_total{reason}` ([audit.md §2](./audit.md#2-what-is-audited)).
An agent applying a `critical` plan gets `HUMAN_APPLY_REQUIRED` with the
plan id and the next step for its person (make the plan again: the person
cannot apply the agent's plan id, it is bound to its caller) (the engine narrows a critical
plan to a person's session, reason `client_kind`; the refusal is translated
only when the engine allows the caller the kind's apply without the stored
class, so it reveals nothing the caller could not do otherwise).

### OAuth protocol endpoints (Wave 3B)

**[DECIDED]** (Wave 3B) The authorization server speaks OAuth, not RFC 9457
([`../05-mcp/oauth.md`](../05-mcp/oauth.md) §4 and §5):

- `/oauth/token`, `/oauth/revoke`, `/oauth/device_authorization` and
  `/oauth/register` answer errors as `{"error", "error_description"}` JSON
  (RFC 6749 §5.2, RFC 7591 §3.2.2, RFC 8628 §3.5) with `Cache-Control:
  no-store`; the description is fixed text, never request or library text.
  A rate limit is `temporarily_unavailable` with status 429 and
  `Retry-After`. Revocation answers 200 for unknown tokens and tokens of
  other clients (RFC 7009 §2.2).
- `/oauth/authorize` redirects errors to the matched redirect URI with
  `error`, `state` and `iss`; until the client and its exact redirect URI
  are established it never redirects there and sends the browser to
  `/oauth/error?reason=<fixed reason>` (no open redirector). For a client
  approved automatically under open registration it never redirects errors
  at all (`reason=request_invalid`; maturation SEC-05, [oauth.md §4](../05-mcp/oauth.md)).
- At `/api/v1` a bearer credential that is unknown, expired, revoked, of a
  disabled client or identity, or for the other resource is one answer:
  `UNAUTHENTICATED` (401) with `WWW-Authenticate: Bearer
  resource_metadata="…", error="invalid_token"`; which of these it was is
  not told (no oracle), so `TOKEN_EXPIRED` and `GRANT_REVOKED` are not
  emitted by Wave 3B. A request without a credential gets the challenge
  without `error`. `INSUFFICIENT_SCOPE` (403) carries `error=
  "insufficient_scope"` and the missing scope only when the identity's live
  role bindings would allow the action (a step-up that cannot succeed is
  `PERMISSION_DENIED`).

### SDK

`ExponetDBError` with typed `code` union, `retryable`, `details` typed per code.

## 3. Catalog

HTTP status in brackets. `R` = retryable as-is (the same request may succeed
later without changes).

### Plans and operations

| Code | Status | R | Meaning |
|---|---|---|---|
| `PLAN_STALE` | 409 | no | One or more bindings changed; `details.changedBindings`. Re-plan. |
| `PLAN_EXPIRED` | 409 | no | Plan passed `expiresAt`. Re-plan. |
| `ORDER_DIVERGES_FROM_EVIDENCE` | 409 | no | Production must apply unordered, overlapping migrations in staging's order, and production's state makes that order impossible. Add an explicit `dependsOn` edge or reconcile, then re-plan ([`../04-migrations/dependency-graph.md` §5](../04-migrations/dependency-graph.md#5-target-specific-state)). |
| `PLAN_ALREADY_USED` | 409 | no | Plan consumed by another request or caller. |
| `PLAN_NOT_FOUND` | 404 | no | Unknown plan id (or not visible to the caller). |
| `PLAN_BINDING_ACTOR` | 403 | no | Caller is not the plan's actor/client. |
| `PLAN_DENIED` | 403 | no | Policy decision at plan time was `deny`; plan exists for explanation only. |
| `APPROVAL_REQUIRED` | 202/409 | no | Apply accepted into `awaiting_approval` (202) or approval missing for a kind that cannot wait (409). |
| `HUMAN_APPLY_REQUIRED` | 403 | no | (Wave 7) A `critical` plan applied by an agent or another non-person client: only a person applies it (Web App session or CLI, fresh re-authentication); `details.planId`; the remediation says that the person makes the plan again (a plan is bound to its caller, so their apply of the agent's plan id is `PLAN_BINDING_ACTOR`) and names the CLI commands. Given only when the stored class is the sole obstacle (the engine allows the caller the kind's apply otherwise). |
| `APPROVALS_PENDING_LIMIT` | 409 | no | (Wave 7) The caller already has 20 operations through the same client (client kind and registered client) that wait for an approval; an accept that would wait is refused and the plan stays active. Decide or cancel waiting operations, then apply again. A plan that needs no approval is not counted against it. |
| `REAUTH_REQUIRED` | 401 | no | Fresh passkey/TOTP proof needed. |
| `APPROVAL_COOLING_PERIOD` | 409 | yes | A `critical` self-approval is in its cooling period ([OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization)); apply again after `details.notBefore` with a fresh re-authentication (Wave 3A). |
| `SELF_APPROVAL_UNACKNOWLEDGED` | 422 | no | An approval of one's own plan must carry the explicit acknowledgement (Wave 3A). |
| `AUTHORIZATION_WINDOW_REFUSED` | 409 | no | No authorization window was created; details name the first plan (or none for the set) and the reason (`digest_mismatch`, `critical_plan`, `not_own_plan`, `not_active`, `other_client`, `plan_stale`, `policy_change`) (maturation D-8). |
| `APPROVAL_BATCH_REFUSED` | 409 | no | A batch approval was refused as a whole, nothing approved; details name the first operation (or none for the set) and the reason (`digest_mismatch`, `critical_plan`, `kind_families_differ`, `classes_differ`, `tiers_differ`, `actors_unacknowledged`, `not_awaiting_approval`, `approval_expired`, `plan_stale`, `permission_denied`, `policy_denied`, `self_approval_unacknowledged`, `duplicate`, `not_found`) (maturation D-9). |
| `SELF_APPROVAL_TWO_STEP` | 409 | no | An apply with `selfApprove` for a plan that cannot be self-approved in one step (details `reason`: `not_own_plan`, `no_approval_required`, `several_approvals_required`, `critical_plan`, `web_session_required`); nothing was applied (maturation D-7). |
| `APPROVAL_EXPIRED` | 409 | no | [DECIDED] (VC-057, OD-64, 2026-11-02): the operation waited for an approval longer than the approval window (4 hours from the apply request); it is canceled by the worker and an approval is refused. |
| `APPROVAL_NOT_PENDING` | 409 | no | Approving or rejecting an operation that does not await approval (Wave 3A). |
| `APPROVAL_DUPLICATE` | 409 | no | The same person decides twice on one operation (Wave 3A). |
| `BREAK_GLASS_REQUIRED` | 403 | no | Only a break-glass grant can override `details.rules`. |
| `BREAK_GLASS_UNAVAILABLE` | 409 | no | `details.reason`: `notification_channel_not_configured` (an activation needs a channel that tells the owners; OD-21), `grant_not_usable` (the plan names a grant that is not the caller's, not on this target, expired, revoked, used up or still in its objection window), `rule_not_overridable` (an activation names a rule break-glass cannot override). |
| `BREAK_GLASS_GRANT_ENDED` | 409 | no | The grant a plan was made under was revoked or expired: an operation awaiting approval or queued is canceled or fails before it starts, the next migration of a running multi-migration operation does not start; `details.grantId`, `details.state` (maturation BG, 2026-12). |
| `BREAK_GLASS_ALREADY_ACTIVE` | 409 | no | Rule `breakglass.one-active`: the person holds an active grant on a named target; `details.grantIds`. |
| `BREAK_GLASS_LIMIT_REACHED` | 409 | no | Rules `breakglass.rate` and `breakglass.scope`: `details.limit` (`activations_per_day`, `grant_minutes_per_target`, `tier_duration`, `tier_uses`, `degraded_duration`, `degraded_uses`), `details.max`, `details.riskTier`. |
| `BREAK_GLASS_REVIEW_OVERDUE` | 409 | no | Rule `breakglass.review-backlog`: reviews of the person's earlier grants are overdue; `details.grantIds`. |
| `BREAK_GLASS_NOTIFICATION_DEGRADED` | 409 | no | Rule `breakglass.notification-minimum`: no external channel is enabled and the request did not acknowledge the degraded mode, or the policy requires a channel; `details.enabledChannels`, `details.degradedAllowed` (decision D-2). |
| `BREAK_GLASS_RELEASE_NOT_INDEPENDENT` | 409 | no | A grant in its objection window is released only by another owner, if both they and the holder have been active owners, without a change, since 24 hours before it was activated; the holder waits (OD-75). |
| `BREAK_GLASS_REVIEW_NOT_INDEPENDENT` | 409 | no | A grant activated in degraded mode, or any grant while another owner or admin exists, is reviewed by someone other than its activator. |
| `BREAK_GLASS_RULE_NOT_APPLICABLE` | 409 | no | An activation names a rule that cannot apply to the target (a production-only rule on a nonprod target); `details.rules`. |
| `OPERATION_NOT_FOUND` | 404 | no | |
| `OPERATION_CONFLICT` | 409 | yes | Exclusivity domain held by `details.blockingOperationId` and the request asked not to wait (`wait: false`, used by inline-plan actions); by default an accepted operation waits in `queued` with `waitingFor` instead. |
| `OPERATION_NOT_CANCELABLE` | 409 | no | Wave 6: only an operation that has not started (`awaiting_approval`, `queued`) can be canceled; `details.state` names the state it is in, and the remediation follows it: an operation already canceled, succeeded, failed or verification-failed has nothing to cancel (resolution `none`, maturation AGT, UXT-5 N5). A running operation is never interrupted. |
| `OPERATION_NOT_RETRYABLE` | 409 | no | Wave 6: only an operation in `needs_attention` whose change was applied and whose verification errored or never finished (`error`, `pending`) can be verified again; `details.state` names the state it is in. |
| `OPERATION_NOT_RELEASABLE` | 409 | no | [DECIDED] (VC-006, 2026-11-02): only an operation in `needs_attention` can be force-released (`operation.force_release`); `details.state` names the state it is in. |
| `OPERATION_CANCELLED` | 409 | no | **[DECIDED]** (maturation round 2, UXT-5 N6) on an operation's `failure`, `reason` says who ended it: `approval_rejected` (an approver rejected it; `approval.reason` holds their words when given) or `canceled_by_requester` (its requester canceled it; resolution `none`); each has its own remediation (§4.2). |
| `OUTCOME_UNKNOWN` | 409 | no | Operation in `needs_reconciliation`; do not retry, wait for reconciliation. |
| `PRECONDITION_FAILED` | 412 | no | Inline-plan precondition token no longer matches (object changed), or an installation precondition is missing; `details.reason` names it then (§4.2). |
| `IDEMPOTENCY_KEY_REUSED` | 422 | no | Same key, different request. |

### Migrations

| Code | Status | R | Meaning |
|---|---|---|---|
| `MIGRATION_CHECKSUM_MISMATCH` | 409 | no | Id known with a different checksum; `details.knownChecksum`, `details.where`. |
| `MIGRATION_DEPENDENCY_MISSING` | 409 | no | `details.missing[]` not applied and not in the plan. |
| `MIGRATION_DEPENDENCY_UNVERIFIED` | 409 | no | Dependency applied but not verified (prod tier). |
| `MIGRATION_DEPENDENCY_CYCLE` | 422 | no | `details.cycle[]`. |
| `MIGRATION_DEPENDENCY_UNKNOWN` | 422 | no | `dependsOn` names an id not in the stream; `details.migrationId` is the bundle that declares it and `details.missing[]` the ids it lacks (absent where the code is raised without them). |
| `MIGRATION_MANIFEST_INVALID` | 422 | no | Schema validation errors in `details.errors[]`. |
| `MIGRATION_BUNDLE_INVALID` | 422 | no | Missing files, bad encoding, name/id mismatch; `details.reason`, `details.file` (reason codes in `packages/contracts`). |
| `MIGRATION_LINT_BLOCKED` | 422 | no | Blocking lint findings in `details.findings[]`. |
| `MIGRATION_ALREADY_APPLIED` | 409 | no | Same id and checksum already applied on this target. |
| `MIGRATION_BUNDLE_NOT_DISCARDABLE` | 409 | no | A bundle discard is refused (maturation F-10): `details.reason` `applied` or `partially_applied` (`details.targetIds`), `in_use` (`details.planIds`) or `dependents` (`details.migrationIds`). |
| `VERIFY_CONSTRUCT_UNSUPPORTED` | 422 | no | `verify.sql` uses a function, operator, cast, relation or output column the admission cannot classify (or is too large or does not parse); `details.construct`, `details.check`. Rewrite with allowlisted built-ins or declare a consumer check. A statement form is `MIGRATION_STATEMENT_FORBIDDEN` instead. |
| `MIGRATION_STATEMENT_FORBIDDEN` | 422 | no | Statement class not allowed in this context (e.g. `COMMIT` in `up.sql`, `CREATE INDEX CONCURRENTLY` with `transactional: true`, and in `verify.sql` anything but a `SELECT` check: DML, `DO`, `CALL`, DDL, `SELECT … INTO`, a locking clause, a data-modifying CTE). For a verify plan `details.construct` and `details.check` name it ([`../04-migrations/verification.md` §4.2](../04-migrations/verification.md#42-admission-plan-time)). |
| `MIGRATION_LOCK_TIMEOUT` | 409 | no | Advisory lock or `lock_timeout` hit; nothing applied; the plan is consumed, so retrying means re-planning. |
| `MIGRATION_EXECUTION_FAILED` | 422 | no | SQL error; `details.sqlstate`, `details.statementIndex`, `details.position`; apply outcome in `details.applyOutcome`. |
| `MIGRATION_REQUIREMENT_UNMET` | 409 | no | PostgreSQL version or extension requirement not met. |
| `MIGRATION_INCOMPLETE` | 409 | no | A non-transactional migration stopped part-way (`details.migrationId`); every further schema plan on the target is refused until `migration.resume` completes it or `migration.give_up` ends it ([failure-and-recovery.md §2](../04-migrations/failure-and-recovery.md#2-non-transactional-migrations)). |
| `MIGRATION_REVERTED` | 409 | no | The id was rolled back on this target; it is neither applied nor verified there again. A fix is a new migration. |
| `MIGRATION_ROLLBACK_BLOCKED` | 409 | no | `details.reason`: `dependents_applied` (an applied migration depends on it), `not_latest` (later migrations are applied; roll them back first), `no_down_sql` (no stored revision of the applied checksum has `down.sql`). |
| `VERIFICATION_FAILED` | 200 in operation / 409 on sync calls | no | Verification ran and failed; `details.checks[]`. For `backup.catalog.refresh` `details.reason` instead: why a repository's list was not read, or not completely ([`backups`, §3](../09-backups-and-restore/architecture.md#3-catalog)). `gave_way`: a drill or check of the schedule stopped for something somebody asked for, or because the time of the next backup had come; `time_limit`, `space_reserve`, `run_lost`: a drill was over before it said anything about the backup. A migration the pre-commit gate (L0) rolled back shows the gate's counts and first failing object as `gate` on the operation's `migrations[]` entry ([`verification.md` §2](../04-migrations/verification.md#l0-pre-commit-structural-gate-transactional-bundles-only)). |
| `VERIFICATION_ERROR` | 409 | yes | Verification could not run (timeout, unreachable). `details.reason` `backup_list_not_read`: a backup run ended, but its repository's list could not be read to confirm it. |
| `SCHEMA_FINGERPRINT_MISMATCH` | 409 | no | Fingerprint differs from expectation outside plan context (drift checks, lineage). Inside plans it surfaces as `PLAN_STALE`. |
| `LEDGER_DIVERGENCE` | 409 | no | Target ledger and Control Store mirror disagree; schema changes blocked. **[DECIDED]** (OD-55 (d)) Not the code of the executor's ledger guard: a change an authored statement made to the `exponetdb` schema inside the migration's transaction is rolled back, so nothing diverges; it is `MIGRATION_EXECUTION_FAILED` with the gate `exponetdb_ledger` ([`../04-migrations/planning-and-apply.md` §4.3](../04-migrations/planning-and-apply.md#43-transactional-migration)). |
| `LEDGER_NOT_INITIALIZED` | 409 | no | Target has no `exponetdb` schema / baseline yet. |
| `LEGACY_IMPORT_AMBIGUOUS` | 409 | no | Import cannot proceed without human resolution of `details.items[]`. |
| `LEGACY_IMPORT_TRUNCATED` | 409 | no | The import report holds fewer global drift items than exist (`details.driftTotal`, `details.held`); it never becomes a baseline. Narrow the scope or fix the inputs and analyze again (Wave 9 Part A). |
| `LEGACY_IMPORT_ANALYSIS_OUTDATED` | 409 | no | The import report was analyzed before the failing expectations of each file were recorded (`details.items`: the file items without them); its decisions would excuse every failure of an accepted file, so it never becomes a baseline. Analyze again (Wave 9 Part A, follow-up 3 review). A baseline already recorded from such a report keeps the legacy rule of [`legacy-import.md` Step 7](../04-migrations/legacy-import.md#step-7-verify). **[DECIDED]** (OD-56 (a), 2026-10-26) Also for a report analyzed before the keyed digests of its values were recorded, when a file item has a failure of a value (`details.items`: those items). |

### Evidence and policy

| Code | Status | R | Meaning |
|---|---|---|---|
| `STAGING_EVIDENCE_MISSING` | 409 | no | No application of this checksum on the evidence target. |
| `STAGING_VERIFICATION_FAILED` | 409 | no | Applied on staging but verification failed or is pending. |
| `STAGING_EVIDENCE_UNREACHABLE` | 409 | yes | Evidence target cannot be read to confirm evidence (fails closed). |
| `EVIDENCE_CHAIN_MISCONFIGURED` | 409 | no | Project/environment evidence configuration invalid (I-9). |
| `POLICY_DENIED` | 403 | no | Rule results in `details.rules[]`. |
| `MAINTENANCE_WINDOW_REQUIRED` | 409 | no | |
| `BACKUP_REQUIRED` | 409 | no | Policy requires a verified backup newer than `details.newerThan`. |
| `BACKUP_NOT_VERIFIED` | 409 | no | The referenced backup has no successful verification. |

### Authentication and authorization

| Code | Status | R | Meaning |
|---|---|---|---|
| `UNAUTHENTICATED` | 401 | no | Missing/invalid credentials; REST/MCP include `WWW-Authenticate`. |
| `TOKEN_EXPIRED` | 401 | no | Refresh and retry. |
| `INSUFFICIENT_SCOPE` | 403 | no | `details.requiredScope`; MCP clients may step up. |
| `PERMISSION_DENIED` | 403 | no | Identity lacks the RBAC permission at that scope. |
| `TARGET_NOT_IN_GRANT` | 403 | no | Token's grant does not include the target of a plan or operation the caller already holds. A target itself outside the grant is `TARGET_NOT_FOUND` (§4). |
| `TIER_NOT_PERMITTED` | 403 | no | Scope exists for the other tier only (for a plan or operation the caller already holds; a target of the other tier is `TARGET_NOT_FOUND`, §4). |
| `GRANT_REVOKED` | 401 | no | |
| `CLIENT_NOT_APPROVED` | 403 | no | OAuth client registered but not approved by an admin. |
| `AUTHORIZATION_REQUEST_INVALID` | 400 | no | The consent page names an authorization request that is unknown, expired, decided or bound to another browser (Wave 3B). |
| `USER_CODE_INVALID` | 400 | no | The device verification code is unknown, expired or used; failures are rate-limited (Wave 3B). |
| `SCOPE_NOT_DELEGABLE` | 403 | no | Consent or a machine grant names a scope the identity does not hold or the client may never receive; `details.scopes[]` (Wave 3B). |
| `PRODUCTION_CONFIRMATION_REQUIRED` | 400 | no | Production authority was requested without the explicit confirmation (Wave 3B). |
| `CLIENT_METADATA_INVALID` | 422 | yes | A Client ID Metadata Document could not be fetched safely or failed validation; `details.reason` (Wave 3B). |
| `AUTHENTICATION_FAILED` | 401 | no | Sign-in failed. One generic answer for an unknown e-mail address, a wrong password, a wrong or replayed TOTP code, a used recovery code, a disabled identity and an expired sign-in step, so that a caller cannot enumerate accounts or learn which factor was right (Wave 3A). |
| `SESSION_EXPIRED` | 401 | no | A session cookie was sent but no valid session belongs to it (expired, revoked, replaced, identity disabled) (Wave 3A). |
| `AMBIGUOUS_CREDENTIALS` | 400 | no | A session cookie and a bearer token in the same request; rejected rather than choosing one (Wave 3A). |
| `CSRF_FAILED` | 403 | no | A mutating browser request without the exact `Origin` or a valid `X-CSRF-Token` for its session (Wave 3A). |
| `AUTH_CHALLENGE_EXPIRED` | 401 | no | A ceremony of an authenticated person (passkey registration, re-authentication) expired (Wave 3A). |
| `AUTH_CHALLENGE_INVALID` | 401 | no | A ceremony of an authenticated person failed verification or was already used (Wave 3A). |
| `LINK_INVALID` | 401 | no | A one-time link (setup, invitation, recovery) is unknown, used or expired; the three cases are not distinguished (Wave 3A). |
| `RECOVERY_REQUIRED` | 403 | no | A session opened with a recovery code may only set up new factors (Wave 3A). |
| `PASSWORD_REJECTED` | 422 | no | The password violates the policy; `details.reason` (Wave 3A). |
| `ENROLLMENT_INCOMPLETE` | 409 | no | Enrollment completion before passkey, password and confirmed TOTP are set (Wave 3A). |
| `IDENTITY_EXISTS` | 409 | no | An invitation names an e-mail address another identity already uses (Wave 3A). |
| `IDENTITY_STATE_INVALID` | 409 | no | The identity's lifecycle state does not allow the change, e.g. re-issuing an invitation of an active identity (Wave 3A). |
| `BINDING_EXISTS` | 409 | no | A role binding plan names a role the identity already holds at that scope (Wave 3A). |
| `LAST_FACTOR` | 409 | no | The last passkey cannot be removed without a replacement (Wave 3A). |
| `OWNER_INVARIANT` | 409 | no | The change would leave no active owner (Wave 3A). |
| `RESPONSIBILITIES_OPEN` | 409 | no | A person cannot be disabled or erased while service accounts they are responsible for, or keys and grants they set up, have no choice; or a client with a key of somebody who left would get a new grant or be approved again; `details` counts all of them and names at most 64 of each ([identity.md §5](../08-auth-and-security/identity.md#5-service-accounts)). |
| `RESPONSIBLE_NOT_ELIGIBLE` | 409 | no | The person named for a service account is not active, is the one who gives it up, or lacks a permission of the account's roles; `details.reason`, `details.permissions`. |

### Targets, clusters, nodes

| Code | Status | R | Meaning |
|---|---|---|---|
| `TARGET_NOT_FOUND` | 404 | no | The remediation names `whoami`, which shows the consent's tiers and targets: a target outside the caller's roles or consent answers exactly like an unknown one (maturation AGT, UXT-5 F4). |
| `TARGET_SUSPENDED` | 409 | no | Writes blocked; reason in details. |
| `TARGET_OBSERVED_ONLY` | 409 | no | [DECIDED] (ADR-0039) The target is observed: catalog, statistics, session and drift reads only, as the observer. Data reads, raw statements and every plan that writes (migrations, diagnostics actions, a managed registration of the same target) are refused at plan time. |
| `TARGET_UNAVAILABLE` | 503 | yes | Cannot connect (network, server down). Never reported as empty data. |
| `TARGET_CREDENTIAL_INVALID` | 503 | no | Authentication to PostgreSQL failed; credential needs rotation/repair. |
| `TARGET_TLS_FAILED` | 503 | no | TLS verification failed (expired, wrong name, unknown CA). |
| `TARGET_IDENTITY_MISMATCH` | 409 | no | Identity marker ≠ expected target/generation; target auto-suspended. A copy of the registered database that carries the same marker (another database oid) is refused with `details.reason: database_oid`, naming `recordedOid` and `observedOid` (VC-071). An observed target (ADR-0039) has no marker: its identity is the cluster's `system_identifier` and the database oid, and a different oid is refused with the same details; an observed target is never suspended. |
| `CLUSTER_IDENTITY_MISMATCH` | 409 | no | `system_identifier` ≠ pinned value; planning an endpoint of another instance (VC-074) names both identifiers in `details` (`pinned`, `observed`). |
| `TARGET_REGISTRATION_REFUSED` | 409 | no | Wave 4: `target.register` found a database it never adopts; nothing in it changed. `details.reason`: `control_store` (the Control Store's own schema signs), `cluster_hosts_control_store`, `foreign_installation`, `other_target`, `generation_mismatch`, `schema_exists_without_marker`, `marker_unreadable`, `database_mismatch`, `unsupported_version`, `credential_missing`, `lock_unavailable`, `ledger_owner_cannot_create` (the ledger owner lacks `CREATE` on the database: run the cluster's bootstrap SQL again; maturation DBX), `event_trigger_function_owner` (an enabled event trigger calls a function that a role other than a superuser owns: change its owner or disable the trigger), `stamp_failed` (the stamp transaction failed before `COMMIT` and was rolled back; the target and its placement stay `registered` on purpose and planning the same database with the same path again resumes it) (open enum). These three carry their own remediation (`byReason` in `error-guidance.ts`). |
| `REGISTRY_CONFLICT` | 409 | no | Wave 4: the registry refuses the change in its current state (`details.reason`: `slug_taken`, `path_taken`, `address_taken`, `database_taken`, `cluster_not_confirmed`, `cluster_already_confirmed`, `cluster_retired`, `evidence_cycle`, `evidence_other_product`, `tier_in_use`, `target_state`, `endpoint_retired`, `database_not_found`, `no_active_endpoint`, `observer_credential_missing`, `system_identifier_taken`, `credential_missing`; Wave 5: `cluster_unmapped`, `cluster_not_agent_managed`, `cluster_ambiguous` (two local instances with the cluster's system identifier), `postgres_ca_missing`, `ca_bundle_lacks_postgres_ca`, `role_missing`, `role_privileges` (the role is not at its documented least privilege), `egress_addresses_unknown`, `tls_name_not_registered`; Wave 8: `role_superuser` (a role verifier for a superuser role, which the agent never changes); Wave 10 (ADR-0039): `cluster_pooler_only` (the cluster is reachable through session poolers only, which serve observer sessions only); open enum). The adoption's reasons `node_not_served`, `cluster_unmapped`, `cluster_ambiguous`, `cluster_not_confirmed` and, for an agent update (ADR-0042), `agent_release_missing`, `agent_release_not_newer` and `agent_release_incompatible` carry their own remediation instead of the naming advice; so do the reasons of cluster members (ADR-0043 §1) `member_is_primary`, `member_exists`, `cluster_has_member` (one standby per cluster for now), `member_not_found`, `member_has_standby` (ExponetDB built the standby: it is stopped and erased, not removed by record) and `node_not_of_cluster` (the named node serves another server than the one that answers for the cluster) (maturation DBX, UXT-2 round 2 F-N8). |
| `NODE_OFFLINE` | 503 | yes | No heartbeat within threshold. |
| `NODE_REVOKED` | 409 | no | |
| `CAPABILITY_UNAVAILABLE` | 409 | no | Node does not report the capability/version, the cluster is external, or a required extension is missing. A node that refused the job itself is named by `details.reason` (`capability_unsupported`, `capability_disabled`); `capability_replaced` is an inspection accepted before a server update whose version is no longer used: it is started again; `agent_update_by_hand` names a node whose agent cannot be updated through ExponetDB yet. **[DECIDED]** (test campaign TC-015) Optional `details`: `{ reason: 'extension_missing', extension: 'pg_stat_statements' }` for `query_stats` on a target whose last sample found the extension missing (it was answered with the node/external message, which named the wrong cause); the catalog remediation says to add it to `shared_preload_libraries`, restart and `CREATE EXTENSION`. The CLI prints `reason:` and `extension:` lines. |
| `JOB_EXPIRED` | 409 | no | The job did not run within its time window: not claimed before `expiresAt`, or refused by the node for its clock or window (`details.reason`, for example `clock_untrusted`). |
| `NODE_PROTOCOL_UNSUPPORTED` | 400 | no | Wave 5 agent API: no protocol major in common with the gateway, or a missing or malformed `X-Exponetdb-Protocol` / `X-Exponetdb-Agent-Version` header ([`protocol.md` §1, §6](../07-node-agent/protocol.md#1-transport)). |
| `NODE_ENROLLMENT_REFUSED` | 401 | no | Wave 5: the enrollment token is unknown, expired, already used, or its redeem key does not match; one code for all four, so the answer reveals nothing about a token ([`enrollment.md` §3](../07-node-agent/enrollment.md#3-enrollment-flow)). The token is not consumed. |
| `NODE_PROOF_INVALID` | 400 | no | Wave 5: a proof of possession, a renewal signature or another node-key proof does not verify ([`protocol.md` §7.4](../07-node-agent/protocol.md#74-enrollment-and-renewal-proofs)); an enrollment token is not consumed by it. |
| `NODE_ALREADY_ENROLLED` | 409 | no | Wave 5: the server record already has a node that is not revoked or decommissioned (I-6). |
| `NODE_CERTIFICATE_REFUSED` | 403 | no | Wave 5: the client certificate is not the node's current certificate, or the node's state does not allow the request (renewal only while `active` or `degraded`). |
| `NODE_CAPABILITY_FAILED` | 422 | no | Wave 5 Phase 5: the node did not carry out a step of the operation, and that step changed nothing on the host. **[DECIDED]** (2026-12-22) `details.reason` names why (`NODE_FAILURE_REASONS`, for example `journal_corrupt`, `helper_unavailable`, `run_limit`), each with its own next step (`byReason`); the text the agent wrote is never shown, because it can name host details ([`../07-node-agent/control-plane.md` §9.4](../07-node-agent/control-plane.md#94-execution-and-outcomes)). |
| `NODE_AGENT_UPDATE_NOT_KEPT` | 409 | no | **[DECIDED]** (ADR-0042, 2026-12-22) `node.agent.update` ended without the new version: the host returned to the version installed before, or never left it. `details.reason` is the reason of the host's update record (`AGENT_UPDATE_END_REASONS`, for example `not_confirmed_in_time`, `agent_restarts`, `run_active`), each with its own next step. |
| `HBA_WOULD_LOCK_OUT` | 409 | no | **[DECIDED]** (test campaign TC-018) A `postgres.hba.apply` plan whose managed rules, first match first, would cut off ExponetDB's own access (a protected access, the Control Plane's derived network access, or the agent's peer access over the local socket): `details` names the `role`, `database`, `address` and `method` of the access and the 1-based `rule` that decides it. A network rule with `samehost` or `samenet` is not judged and is left to the agent (names are literal: the helper writes every name but `all` double-quoted), which checks the written file and puts the previous one back (§9.6). |
| `EVENT_TRIGGERS_ENABLED` | 409 | no | A `postgres.extensions.apply` plan for a database with enabled event triggers on PostgreSQL 16, which cannot keep them from running for one session. `details.eventTriggers` names them (the first 64); a superuser disables them for the change and enables them again after it ([`../07-node-agent/capabilities.md` §5](../07-node-agent/capabilities.md#5-implementation-wave-5-phase-5)). |
| `NODE_OBSERVATION_STALE` | 409 | no | Wave 5 Phase 5: no node-signed observation of the cluster is recent enough (10 minutes) to plan against; `details.capability` names what to inspect first. |

### Backup and restore

| Code | Status | R | Meaning |
|---|---|---|---|
| `BACKUP_FAILED` | 422 | no | |
| `BACKUP_REPOSITORY_UNAVAILABLE` | 503 | yes | The backup engine cannot use the repository; `details.reason`: `repository_missing`, `repository_unreadable` or `retired`, each with its own next step. |
| `RESTORE_TARGET_MISMATCH` | 409 | no | Destination is not the target named in the plan, or its identity/tier differs. |
| `RESTORE_SOURCE_INVALID` | 409 | no | Backup missing, incomplete, or WAL range insufficient for the requested point in time. |
| `RESTORE_FAILED` | 422 | no | |
| `FEATURE_NOT_ACTIVATED` | 409 | no | Wave 9: backup runs or restores are not activated on this installation for the tier (ADR-0037, ADR-0038); details name the setting and its value |

### Queries and diagnostics

| Code | Status | R | Meaning |
|---|---|---|---|
| `QUERY_NOT_READ_ONLY` | 422 | no | Statement classified as writing; use migrations. |
| `QUERY_CONSTRUCT_UNSUPPORTED` | 422 | no | The query calls a function, operator or cast, or reads a relation, that the admission cannot classify as free of side effects; `details.construct`. |
| `QUERY_TIMEOUT` | 408 | yes | `statement_timeout` reached. |
| `QUERY_FAILED` | 422 | no | (Wave 7) A data read failed at run time (division by zero, an invalid cast of a value): `details.sqlstate` only, never the server's message, which can quote a value. |
| `QUERY_CANCELED` | 409 | no | (Wave 7) The caller canceled its own running data read (`sql_cancel`, a closed stream); no rows. |
| `QUERY_RESULT_TOO_LARGE` | 413 | no | (Wave 7) Not even one row fits the byte cap, or the sealed result exceeds the data-read lane's 16 MiB; `details.cap`. A result over the row or byte cap is otherwise returned capped with `truncated: true` and `truncation` (reason, cap), not refused ([ADR-0028](../01-architecture/adr/0028-data-read-lane.md)). |
| `QUERY_PARSE_ERROR` | 422 | no | Parser rejected the statement; position given. |
| `DATA_READ_NOT_PERMITTED` | 403 | no | Data reads disabled on this target or tier for this client. |
| `STATEMENT_NOT_AVAILABLE` | 404 | no | (Wave 8, owner decision S2) The raw statement view found no text for the digest on the target at request time; `details.reason`: `not_held` (no statistics view the target offers holds a statement with this digest now), `digest_mismatch` (the named session runs another statement now), `extension_missing` (not in `pg_stat_activity`, and `pg_stat_statements` is not installed or not loaded, so the aggregated statements could not be searched), `target_unreachable` (the target could not be read: not active, no connection, credential, TLS or timeout). Never stale or invented text ([`../03-database-model/statement-redaction.md` §4](../03-database-model/statement-redaction.md#4-raw-text-access)). |
| `SAMPLE_STALE` | 200 with warning / 503 | yes | Requested diagnostics older than freshness threshold and live read failed. |

### Generic

| Code | Status | R | Meaning |
|---|---|---|---|
| `VALIDATION_FAILED` | 422 | no | Request schema violation; `details.errors[]`. |
| `NOT_FOUND` | 404 | no | |
| `CONFLICT` | 409 | no | Generic optimistic concurrency failure. (`If-Match` is not used: registry and access changes are plans bound to the resource's `revision` and fail with `PLAN_STALE`; [REST architecture §2](../06-rest-api/architecture.md).) |
| `RATE_LIMITED` | 429 | yes | `Retry-After` header. Optional `details.retryAfterSeconds` (positive whole seconds, the same wait; an MCP tool error has no header, so it carries the wait there). |
| `AUDIT_CLOCK_SKEW` | 503 | yes | The newest audit event lies more than 24 hours ahead of the database clock (a clock step forward and back): the chain guard refuses every event until the clock passes it, so no audited change can be recorded; reads keep working. Up to 24 hours an event takes the head's time with a clock-skew mark instead ([OD-69](../00-product/open-decisions.md#od-69-audit-chain-and-clock-skew) (b)). `details.headAt`, `details.databaseNow`. [DECIDED] (VC-003, 2026-11-02; RB-16). |
| `TARGET_READ_ONLY` | 409 | no | The PostgreSQL behind the target is a standby (in recovery) or read-only: a change is refused up front, before any statement, and nothing was written. [DECIDED] (VC-073, 2026-11-02) |
| `SECRET_KEY_UNAVAILABLE` | 503 | no | A master key the request needs is not in the keyring the process loaded (a lost or partial keyring): the secrets it wraps (target credentials, the job key, password verifiers) cannot be read; reads that need no secret keep working. `details.keyId` (key ids are not secret). [DECIDED] (VC-011, 2026-11-02; RB-14), before it was 500 `INTERNAL`. |
| `CONTROL_STORE_VOLUME_FULL` | 507 | no | The Control Store database fills 90 % of the configured volume (`EXPONETDB_CONTROL_STORE_VOLUME_BYTES`): bundle ingest stores nothing until there is room; everything else goes on. `details.usedBytes`, `details.volumeBytes`. [DECIDED] ([OD-70](../00-product/open-decisions.md#od-70-control-store-disk-and-bundle-ingest) (b), 2026-11-02; RB-17). |
| `CONTROL_PLANE_DEGRADED` | 503 | yes | Control Store unavailable or ExponetDB not ready. Distinct from `TARGET_UNAVAILABLE` (C-29). |
| `INTERNAL` | 500 | yes | Unexpected; `requestId` correlates with logs. Never contains stack traces. |

**[DECIDED]** (Wave 1, `packages/contracts/src/errors.ts`) `details` is
schema-checked per code and closed (unknown members refused). Codes whose row
above names no `details.*` carry no details in v1; details for them are an
additive change. `message`, `title` and `remediation` are fixed catalog text:
request data, exception text, SQL and PostgreSQL `DETAIL` never enter them.
Policy rule results in `POLICY_DENIED` omit the rule `facts`, which stay in the
plan.

**[DECIDED]** (Wave 7 follow-up) The refusals an agent meets most carry a
catalog `remediation`, so "a refusal explains itself" (§1) holds for them
and not only for the codes that happened to have one: `TARGET_NOT_FOUND`,
`PLAN_NOT_FOUND`, `OPERATION_NOT_FOUND`, `NOT_FOUND`, `VALIDATION_FAILED`,
`DATA_READ_NOT_PERMITTED` and `QUERY_NOT_READ_ONLY` (`PERMISSION_DENIED`
too). The text is fixed per code and never depends on the object, so an
unknown and a hidden object receive the same words (§4); a contract test
keeps the list, an MCP test requires `Next step:` for each, and live tests
compare a hidden with an unknown target byte for byte (apart from the
request id) on MCP and REST. **[ASSUMPTION]** The wording is for the
owner's review; a change of wording changes the replay transcripts
(`packages/testkit/fixtures/mcp-replay/`), not the tool digests.

### 3.1 Resolution class and remediation of every code (maturation AGT, 2026-12-05)

**[DECIDED]** (maturation initiative, workstream AGT; provisional per
[`decisions.md`](../14-roadmap/maturation/decisions.md)) Every catalog code
has a **resolution class** and a **remediation**, so a refusal says not only
what is wrong but who acts next:

| Kind | Meaning for a client |
|---|---|
| `retry` | the same request may succeed later unchanged (after `pollAfterSeconds`) |
| `wait` | the server or another operation is still working: observe, do not repeat |
| `replan` | the plan or operation can no longer run: make a new plan |
| `fix_input` | change the request (arguments, bundle, filters) and send it again |
| `ask_human` | only a person can continue (an approval, a human-only step, a stuck operation): stop and tell your human |
| `ask_admin` | an administrator must change configuration, roles, grants or the installation |
| `none` | nothing to do |

- The class and the remediation texts that the catalog entries lacked live
  in `packages/contracts/src/error-guidance.ts` (`ERROR_GUIDANCE`,
  `satisfies Record<ErrorCode, …>`, so a new code without guidance does not
  compile); the catalog entries of `errors.ts` are unchanged. A code has
  exactly one remediation source (`remediationOf`), checked by
  `packages/contracts/test/error-guidance.test.ts`, which also requires a
  `retry` or `wait` class for every `retryable` code (except
  `AUDIT_CLOCK_SKEW`, which an administrator resolves).
- **Wire, additive in v1:** every problem document and MCP tool error
  carries `resolution: {kind, pollAfterSeconds?}` (schema `Resolution`) next
  to `remediation`; `pollAfterSeconds` comes from `details.retryAfterSeconds`
  where the code has it, else from a catalog default. `internalProblem`
  carries both as well. The `exponetdb://guides/error-codes` resource lists
  the class per code. Kinds are an open set: a client treats an unknown kind
  as `ask_human`.
- A code may guide by `details.reason` (`byReason`): the cause's own
  remediation and class replace the code's. `DATA_READ_NOT_PERMITTED` with
  `target_memory_unlimited` (OD-68 (b)) is `ask_admin`: an administrator
  declares the cluster's memory limit; without a reason it stays the
  `data.read` rule's refusal (`ask_human`). The page of one code
  (`exponetdb://guides/error-codes/<CODE>`) lists `byReason`. **[DECIDED]** (maturation round 2, 2026-12-06) A guidance may
  read its cause elsewhere (`reasonFrom`): `OPERATION_NOT_CANCELABLE` by
  `details.state` (an operation already `canceled` says "already canceled;
  nothing to do", a finished one "already finished", a started one keeps "never
  interrupted"; UXT-5 N5), and `MIGRATION_MANIFEST_INVALID` by the first
  `details.errors[].code` with guidance (`unresolved_execution_role`,
  `unresolved_search_path`: the remediation names the project defaults
  `defaults.role` and `defaults.searchPath`, how REST, MCP and the CLI send
  them, and `execution.role` in migration.yaml; a SQL draft has no manifest of
  its own; UXT-4 F1). The issue's own message names the missing value too.
- The same `Resolution` structure is the `resolution` of an operation
  (`OperationView`, [`operations-engine.md`](./operations-engine.md)), so a
  client reads one field for refusals and for terminal or blocked states.

## 4. Visibility rule

**[DECIDED]** To avoid leaking existence, a caller who may not see a resource
receives `NOT_FOUND`-class codes for it, except where the caller already holds the
id from an earlier response they were entitled to (their own plans). Target
paths are not secret within an authenticated session, but tokens restricted to a
set of targets see only those targets.

**[DECIDED]** (Wave 4, after the G4 adversarial review) A target read or
plan checks first that the caller holds the action's permission somewhere,
through a scope its client may use, and only then looks the target up: a
caller without any such access gets `PERMISSION_DENIED` for an existing and
an unknown path alike. A caller with access elsewhere learns that a path
exists (`PERMISSION_DENIED`); lists never show it.

**[DECIDED]** (owner decision R2, 2026-10-07, G4 correction) A delegated
token restricted to a list of targets or to one tier sees only those
targets: a target outside its list or tier answers `TARGET_NOT_FOUND`,
exactly like an unknown path (same status and body apart from the request
id), and before any check that could name a tier or a scope (a
nonprod-only token used to learn `INSUFFICIENT_SCOPE` with
`requiredScope: …:prod`). The server writes why to its log
(`authz.denial_concealed`: the route template, the request id and
`target_restriction` or `tier_restriction`, never the path); it is not part
of the answer. The concealed answer is not an audit event by itself; when
the refused action is high-risk the engine records `authz.denied` (audit.md
§2, Wave 7), which only readers of the audit see (an ordinary refusal goes
to the request log and a metric).
`TARGET_NOT_IN_GRANT` and `TIER_NOT_PERMITTED` stay for plans and
operations the caller already holds.

**[DECIDED]** (Wave 7, adversarial goal 18; supersedes the last sentence of
the Wave 4 paragraph above for targets) A caller whose role bindings do not
let it read a target (`targets.read` does not cover it) gets
`TARGET_NOT_FOUND` for that target, exactly like an unknown path, whatever
the action: a developer bound to one project cannot tell another project's
targets from unknown ones, through the REST API, MCP or the CLI. The server
writes `authz.denial_concealed` with `role_scope`; the audit keeps the true
reason. A caller who can read the target and lacks only the action's
permission still gets `PERMISSION_DENIED` (it can list the target anyway).
Plans and operations of a target the caller cannot read are found by their
unguessable ids only; their refusals are not changed (a residual).

**[DECIDED]** (owner decision 2026-10-13, a Wave 7 follow-up) The same
holds for the registry levels above a target: a product, project or
environment path that no role binding of the caller lets it read
(`targets.read` does not cover it) answers `NOT_FOUND`, exactly like an
unknown path, through every interface (the case that mattered is
`migration_lint` with a project path), and the server writes
`authz.denial_concealed` with `role_scope`, never the path
(`packages/auth/src/authorization/engine.ts`; adversarial goal 18 in
`apps/server/test/mcp-adversarial.int.test.ts`). The existence floor below
applies to it like to every `*NOT_FOUND` answer.

**[DECIDED]** (Wave 7 order §30, one response-time class for existence
decisions) Every answer that an object is not there, real or concealed
(REST `404`, an MCP tool error with a `*_NOT_FOUND` code), leaves no
earlier than 50 ms after the request began (`apps/server/src/interfaces/existence.ts`).
Measured before (2026-10-13, in process against PostgreSQL 17): an unknown
target p50 6.1 ms, a target outside the grant 8.4 ms; after: 54.2 ms and
54.3 ms. A path slower than the floor (a slow database) still differs; the
rate limits bound how many samples a caller gets.

### 4.1 Details of `PERMISSION_DENIED` (maturation AGT, 2026-12-05)

**[DECIDED]** (provisional, maturation AGT) `PERMISSION_DENIED` carries
optional `details` `{action, reason, permission?, subjectKind?}`:
`reason` is one of `human_only`, `client_kind`, `role`,
`grant_restriction`, `tier_unknown`, `other`. **Concealment rule:** the
details are attached in the application at the two points where an engine
denial becomes an error (`#admit`, `#authorize`; `packages/application/src/denials.ts`),
only to a `PERMISSION_DENIED` without a `concealed` reason, i.e. after the
engine already decided that the caller may learn of the subject (a hidden
subject is a `*_NOT_FOUND` before this point). They name only facts of the
public action catalog (the action the caller asked for, its permission, its
subject kind) and the class of the caller's own refusal; never the subject,
its id or path, a role binding, a tier of a subject the caller cannot read,
or another identity. At admission (before any lookup) the details are the
same for an existing and an unknown path, so they reveal nothing the
answer did not. A code-built `PERMISSION_DENIED` elsewhere (a use case's own
`throw`) carries no details.

### 4.2 Installation preconditions of `PRECONDITION_FAILED` (maturation DBX, 2026-12-05)

**[DECIDED]** (maturation DBX, UXT-2 F2; unified with AGT's `failure` after
REV-DBX P2-3) The catalog message of `PRECONDITION_FAILED` covers both of
its meanings: an object changed since it was observed, or a setup step of
the installation is missing. In the second case the error carries
`details.reason`, and every reason has one fixed remediation
(`packages/contracts/src/errors.ts`):

| `reason` | Raised by | Remediation |
|---|---|---|
| `node_pki_not_initialized` | the `node.enroll` operation (the token record needs a job key) | an operator runs `exponetdb node-pki init` once (login `exdb_worker`), then plans the enrollment again |
| `job_key_not_active` | job creation, job-key activation, a node configuration change | an operator activates a job-signing key (`node-pki job-key list`, `activate`) |

A failing operation keeps the reason with its code: the operation kind
returns `{outcome: 'not_applied', errorCode, detail}`, the driver writes the
detail into the transition event, and the operation read carries it in the
one failure object every interface reads (AGT's `failure`, also MCP's
`operation_get`): `failure.reason` is the reason code and
`failure.remediation` is that reason's fix instead of the code's general
one. There is no second remediation field. The Web App names the reason in
words, shows the remediation and links the Certificates page for the agent
PKI. Neither field carries request data.

