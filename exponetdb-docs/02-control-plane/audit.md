# Audit

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; Wave 2 implementation (§1, §3, §4) accepted with G2 on 2026-10-05 |
| Applies to | Wave 2 (writer, immutability), every later wave (events) |
| Read before | [`operations-engine.md`](./operations-engine.md), [`data-retention.md`](./data-retention.md) |

Every consequential mutation, every authorization decision that matters, and every
access to sensitive data is recorded as an **audit event**. Audit answers: who,
what, where, when, why, how, with what result, without containing secrets.

## 1. Event shape

**[DECIDED]**

```json
{
  "schema": "exponetdb.audit/v1",
  "seq": 4711,                                // position in the chain, assigned by the writer
  "id": "aud_01JB…",
  "occurredAt": "2026-10-04T12:00:00.123456Z", // database clock, microseconds, UTC
  "action": "migration.apply",
  "phase": "completed",                       // requested | denied | accepted | completed | failed | reconciled
  "actor": {
    "kind": "human",                          // human | service | system
    "identityId": "idn_…",                    // null for system actors
    "label": "human #3",                      // pseudonymous label; names are resolved at read time, see §6
    "viaBreakGlass": "bgl_… | null",
    "reauthAt": "…"                           // when step-up was proven, if relevant
  },
  "client": {
    "clientId": "cli_…",
    "kind": "web | rest | mcp | cli | ci | system",
    "name": "Claude Code",                    // registered/metadata name, untrusted for decisions
    "grantId": "grt_… | null",
    "sessionId": "ses_… | null"
  },
  "subject": {                                // where
    "targetId": "tgt_…", "targetPath": "reosa/platform/production", "tier": "prod",
    "clusterId": "cls_…", "serverId": "srv_…", "nodeId": "nod_…"
  },
  "refs": { "planId": "pln_…", "planHash": "sha256:…", "operationId": "op_…", "jobId": null,
            "migrationIds": ["01JB…"], "checksums": ["sha256:c1:…"], "approvalIds": ["apr_…"] },
  "reason": "Inbox query slow; adds partial index",   // why: caller-supplied, untrusted text, length-capped
  "decision": { "decision": "allow", "rules": ["migration.staging-evidence:pass", "migration.agent-production:require→approved"], "policyVersion": "sha256:pv1:…" },
  "result": { "status": "succeeded | failed | denied", "errorCode": null, "applyOutcome": "applied", "verificationOutcome": "passed" },
  "request": { "requestId": "req_…", "traceId": "…", "ipHash": "hmac-sha256:…", "userAgentHash": "hmac-sha256:…" },
  "changes": { … }                            // redacted diff for registry/access changes; never secret values
}
```

**[DECIDED]** (Wave 2) The contract is `StoredAuditEventSchema` in
`packages/contracts/src/audit.ts` (`exponetdb.audit/v1`), strict at every
level: unknown members are refused, and a change of shape is a new schema
version because every event is hashed as it is shaped. `prevHash` and `hash`
are not members of the event: they are stored beside it (§4.1). Labels are
`human #<n>`, `service #<n>` or `system:<process>` (`serve`, `worker`,
`gateway`, `migrate`, `maintenance`). `reason` is at most 1,000 characters.

**[OBSERVED]** (2026-10-13) Two client-kind sets exist and are not the
same thing. The **client kinds of the authorization model** are `web`,
`cli`, `mcp`, `ci` (`CLIENT_KINDS` in `packages/contracts/src/scopes.ts`):
they decide which scopes and actions a caller may use
([`../08-auth-and-security/authorization.md`](../08-auth-and-security/authorization.md)).
The **recorded client kind** of an audit event (`client.kind`) and of a
plan or operation (`client_kind`) admits six values, `web`, `rest`, `mcp`,
`cli`, `ci`, `system` (the Wave 2 shape in `packages/contracts/src/audit.ts`
and the operations tables): a caller is recorded with its authorization
client kind, and `system` names the Control Plane's own processes
(`system:worker`). `rest` is admitted by that shape, but no code path
records it: a REST call is recorded with the kind of its credential's
client (`web` for a session, `cli`, or `ci` for a service account's API
key or machine grant).

Rules:

- **No secrets**: credentials, tokens, API keys, verifiers, private keys, OAuth
  codes, session ids in raw form never appear. Fields that reference secrets
  record their id and version only.
- **No raw SQL**: migration content is referenced by checksum and plan hash
  (the plan holds the content); query text is normalized and redacted
  ([`../03-database-model/statement-redaction.md`](../03-database-model/statement-redaction.md)).
- **Untrusted text is marked**: `reason` and client names are stored verbatim but
  are rendered escaped, length-capped and labeled as user-supplied everywhere.
- **IP and user agent are pseudonymized** with a keyed hash
  (`hmac-sha256:<hex>`, HMAC-SHA-256 over
  `"exponetdb/audit-pseudonym/v1" LF kind LF value` under an
  installation-specific 256-bit key that lives outside the audit rows,
  envelope-encrypted under the keyring). A plain SHA-256 over IPv4 addresses
  could be reversed by enumeration, so it is not used
  ([OD-8](../00-product/open-decisions.md#od-8-audit-retention-and-personal-data)).
  **[DECIDED]** (Wave 7 follow-up) The kinds are `ip`, `user_agent` and
  `tool_arguments`: the last is the RFC 8785 text of a refused MCP tool call's
  `arguments`, used only for the request log's `argumentsDigest`
  ([`../10-observability/self-observability.md` §2](../10-observability/self-observability.md)),
  never stored in an audit event.

## 2. What is audited

**[DECIDED]** Minimum catalog (each with `requested/denied/accepted/completed/failed`
phases as applicable):

| Domain | Actions |
|---|---|
| Migrations | `migration.planned`, `migration.plan_denied`, `migration.apply` (per migration), `migration.verification` (per run), `migration.failed`, `migration.rollback`, `migration.given_up`, `migration.baseline`, `migration.verify_revision`, `ledger.reconcile`, `ledger.mirror_healed`, `ledger.divergence.detected`, `ledger.divergence.cleared`, `ledger.hotfix_without_evidence.detected`, `ledger.hotfix_without_evidence.cleared` (the worker, E16), `ledger.applied_not_in_source.detected`, `ledger.applied_not_in_source.cleared` (the caller of the plan, E18; Wave 10 W10-3) |
| Plans / approvals | `plan.created`, `plan.invalidated`, `plan.withdrawn`, `plan.expired`, `approval.granted`, `approval.rejected`, `operation.accepted`, `operation.state_changed` (every transition, Wave 2: completion, reconciliation and failures are transitions), `operation.force_release` |
| Break-glass | `breakglass.activated` (reason by SHA-256 and length only, BG-5), `breakglass.activation_refused`, `breakglass.used`, `breakglass.released` (another owner ended the wait of a critical grant, OD-75), `breakglass.revoked` (person or system), `breakglass.expired`, `breakglass.escalated`, `breakglass.review_overdue`, `breakglass.reviewed`, `notification.acknowledged`, `notification.delivery_abandoned`, `notify.channel.create`, `notify.channel.change` (maturation BG, 2026-12) |
| Connections | `connections.cancel`, `connections.terminate` |
| Data access | `data.read` (normalized statement, digest, rows, duration), `diagnostics.raw_statement_viewed`, `saved_query.create`, `saved_query.update`, `saved_query.delete` (Wave 8: id, scope, visibility, revision and the digest of the redacted text; never the text or the name) |
| Backups / restore | `backup.started`, `backup.completed`, `backup.verified`, `backup.failed`, `restore.planned`, `restore.executed`, `restore.verified`, `restore_drill.*` |
| Node / cluster | `node.enrolled`, `node.revoked`, `node.certificate_renewed`, `postgres.config.planned/applied`, `postgres.restart.*`, `postgres.reload`, `postgres.tls.rotated`, `postgres.roles.applied`, `postgres.hba.applied`, `postgres.extensions.applied`, `packages.update.*` |
| Registry | `target.registered`, `target.suspended`, `target.resumed`, `target.decommissioned`, `target.identity_stamped`, `placement.changed`, `cluster.confirmed`, `credential.rotated`, `credential.verified_failed` |
| Access | `identity.created`, `identity.disabled`, `login.succeeded/failed` (rate-limited aggregation for failures), `reauth.succeeded/failed`, `role_binding.changed`, `oauth.client_registered`, `oauth.client_approved`, `oauth.grant_created`, `oauth.grant_revoked`, `oauth.token_refresh_reuse_detected`, `api_key.created`, `api_key.revoked`, `policy.settings_changed`; the own profile (Wave 8, owner decision S10, [`identity.md` §12](../08-auth-and-security/identity.md#12-profile-wave-8-owner-decision-s10)): `me.profile.update` (revision and whether a name is set, never the name), `me.avatar.set` (revision, `sha256`, size in bytes, media type, width, height; never the bytes), `me.avatar.delete` (revision and the removed picture's `sha256`) |
| Maintenance | `retention.pruned` (per dropped partition: class, range, row count, boundary) |
| Audit | `audit.export` (the export itself: range and count, never content; §5.1) |
| Security signals | `target.identity_mismatch`, `cluster.identity_mismatch`, `ledger.divergence_detected`, `authz.denied` for high-risk actions (other refusals: request log and metric only) |

**[DECIDED]** (Wave 3B) The OAuth and delegation events as implemented:
`oauth.client_registered` (CIMD added for review, DCR registration,
service-account client), `oauth.client_approved` (with the approved
fingerprint), `oauth.client_rejected`, `oauth.client_disabled`,
`oauth.client_metadata_changed` (a refetched CIMD document changed security
metadata: back to review, grants ended), `oauth.client_keys_replaced`,
`oauth.grant_created` (delegated or machine: client, resource, scopes,
tiers, expiry), `oauth.grant_revoked` (with the reason),
`oauth.token_refresh_reuse_detected`, `oauth.code_replay_detected`,
`service_account.created`, `api_key.created` and `api_key.revoked`. None
carries a token, code, verifier, assertion, device or user code, API key,
client key, e-mail address or client address; a DCR requester appears only
as a keyed pseudonym. Token issuance and refresh are not audited one by one
(the grant is the unit of authority).

**[DECIDED]** (maturation initiative, 2026-12-05, finding F-3 of the UXT-3
walkthrough; no change of `exponetdb.audit/v1` or `ac1`, only values of
existing members) **Who did what to whom in access changes.**

- The completion events of access changes the worker executes
  (`access.role_binding.create`, `access.role_binding.delete`,
  `access.policy_settings.update`, `access.identity.enable`,
  `access.identity.erase`) name the **person who applied the plan** as
  `actor` (the operation's actor, `human #n`) with the operation's `client`;
  the worker is named in `changes.executor` (`system:worker`). Before, the
  actor was `system:worker` and the person appeared only in
  `operation.accepted`.
- A role-binding event carries the subject identity (`identityId`, its
  pseudonymous `identityLabel`), `roleId`, `scopeKind`, `scopeId` and
  `expiresAt`; for a target scope the event's `subject` is the target (id,
  path, tier). The incident preset's reason is the event's `reason`. A
  removal names the same facts of the binding it ended. A policy-setting
  event names the rule, the revision and its scope.
- `access.role_binding.expired` (worker, `system:worker`): a time-bound
  binding past its end was marked; the same facts as a removal
  ([`../08-auth-and-security/authorization.md` §3.2](../08-auth-and-security/authorization.md#32-time-bound-bindings-and-incident-access)).
- `service_account.created` names the account (`serviceAccountId`, its
  `serviceAccountLabel` and its `name`); `api_key.created` names the key
  (`apiKeyId`, never the key), the account (`serviceAccountId`,
  `serviceAccountLabel`), the key's `label` and its `scopes`, `tiers`,
  `targets` and `lifetimeDays`; `api_key.revoked` names the key, the
  account and the label.
- **[DECIDED]** (2026-12-23) When a person is disabled, one event each says what
  became of what they left behind, beside `access.identity.disable`:
  `service_account.responsible_changed` (account, `fromIdentityId`,
  `toIdentityId`), `service_account.ended` (account, keys and grants ended),
  `service_account.credential_ended` and `service_account.credential_kept`
  (`credentialId`, `kind`, account, `setUpByIdentityId`). A kept credential is
  recorded because somebody decided to keep it. Never a secret.
- **A changed rule for an existing action** (REV-ACC R-4): before this change
  the completion events of these access kinds named `system:worker` as actor;
  from the ACC change on they name the applier. Consumers that count human
  actions see these events under the person from then on; the `audit_search`
  description (toolVersion 4) says so. Since D-25 an applier who lost their
  authority before dispatch gets no completion event (`GRANT_REVOKED`).
- **Personal data** (REV-ACC R-8): a key's `label` and a service account's
  `name` are free text a person typed and stay in the append-only chain; an
  erasure does not reach them. The Web App says so at both inputs ("Do not
  enter personal data"); a key without a label gets a generated one.
- The REST and MCP read projection carries these facts in the additive
  member `access` (`AuditAccessDetail`: ids, pseudonymous labels, role,
  scope, end, key label, scopes, rule, executor), null for other events; the
  rest of `changes` stays out of the read projection as before (§6).

Read-only requests (listing targets, schema inspection, diagnostics) are **not**
audited individually; they are covered by request logs with shorter retention.
`data.read` and raw-statement views are the exceptions because they reveal data.

**[DECIDED]** (Wave 7 order §18, resolving the contradiction with
`error-model.md`) Which refusal goes where, for every interface:

| Event | Goes to | Content (never a value) |
|---|---|---|
| A state change (plans, operations, approvals, grants, clients) | audit, same transaction | actor (identity and pseudonymous label), client (`kind`, `clientId`, `grantId`; a client name is untrusted), action, subject, `planHash`/operation, result code |
| A data read (`sql_query`, `sql_explain`, Wave 7 Phase 8) | audit | normalized statement, digest, row count, truncation, duration, masked columns; never a row value |
| A denied **high-risk** action (`authz.denied`; a denied `data.read` is one) | audit | the denied action, the engine's reason, the MCP tool, the client and the grant, the subject when the engine resolved one, the error code, and the request id of the refusal (`request.requestId`, the id the answer and the `x-request-id` header carry; REST and MCP callers); never an argument value |
| Any other refusal (validation, unknown tool, header, Origin, rate limit, invalid token, a read without permission other than `data.read`, a missing re-authentication) | request log and metric | request id, era, version, tool, result code, duration, keyed argument digest (`argumentsDigest` of a tool call whose body was read; none before that) |

**[OBSERVED]** (Wave 7 follow-up) The two rows above used to read as if a
denied `data.read` went to the request log ("a read without permission") and
to the audit (`data.read` is high-risk) at once. The code follows the second
reading, and a live test proves it (`apps/server/test/mcp-data.int.test.ts`,
"keeps production rows for people": the refusal `DATA_READ_NOT_PERMITTED` has
one `authz.denied` event, `changes.action` `query.run`, with the refusal's own
request id and no statement text). An allowed `data.read` is the `data.read`
event of §2; a denied one is `authz.denied`, never both, and never only the
request log. **[ASSUMPTION]** The wording is for the owner's review.

High-risk is defined once, in the action catalog (`isHighRiskAction`,
`packages/contracts/src/actions.ts`): every consequential action (applying
any change; changing access, grants, keys, clients and policies), every
`*.plan` action, approvals and break-glass, and data reads (`data.read`,
and since Wave 8 the raw statement view through `diagnostics.read_sensitive`).
Ceremonies and OAuth protocol endpoints keep their own events. A denial is
a security signal when the engine names a missing permission, scope,
client kind, resource or restriction, a human-only action by an agent,
`not_self`, an unknown tier or the policy; a missing re-authentication, an
unknown subject and an unauthenticated request are ordinary refusals. The
check sits in the application's one enforcing path (`#authorize` and the
admission step before a subject is resolved), so probes that only decide
what to list (the tool list, list filters) never write one. Through MCP the
event names the tool the call came through (`changes.tool`); the read
projection shows it as `denial: { action, reason, tool }`, null for every
other event. An alarm on many refused tool calls is the metric
`exdb_mcp_denied_total{reason}` (no alerting system is built).

**[DECIDED]** (Wave 7) Attribution of an agent's work: `plan.created` and
`operation.accepted` carry the person, `client.kind: mcp`, the registered
`clientId` and the `grantId`. The worker's events of that operation
(`migration.apply`, `migration.verification`, state changes) carry no
client; they belong to the request through `refs.operationId`, whose
`operation.accepted` names client and grant. `[OBSERVED]` in
`apps/server/test/mcp-plans.int.test.ts`.

**[DECIDED]** (Wave 8, order §9) `breakglass.reviewed` is written in the
transaction that records the post-incident review
([`operations-engine.md` §8](./operations-engine.md#8-break-glass)):
`subject` is the grant's target, `changes` carries `grantId`, `grantState`
(at review), `activatedBy` (identity id), `noteLength` and `noteSha256`
(`sha256:<hex>` of the UTF-8 note). The note text itself is **not** copied
into the audit: it is free text of up to 2,000 characters, kept once and
permanently with the grant (`breakglass.grants.review_note`), and a change
value is capped at 256 characters; the digest binds the audited review to
the stored note. A refused review is an ordinary refusal (request log and
metric): `isHighRiskAction` names `breakglass.activate`, not the review,
which can neither override a rule nor change a managed system.
`[OBSERVED]` in `apps/server/test/http-breakglass.int.test.ts`.

**[DECIDED]** (Wave 8, owner decision S2) `diagnostics.raw_statement_viewed`
is written for every raw statement view
([`statement-redaction.md` §4](../03-database-model/statement-redaction.md#4-raw-text-access)),
in its own transaction **before** the answer leaves: no audit, no text. A
lookup that found nothing is audited too (`phase: failed`, `result.errorCode`
`STATEMENT_NOT_AVAILABLE`, `changes.reason`). `subject` is the target (id,
path, tier, cluster); `changes` carries `statementDigest`, `requestedPid`
when the request named a session, and on success `view`
(`pg_stat_activity` or `pg_stat_statements`), `pid`, `mode`, `removed` and
`truncated`. **Never the statement text**, redacted or not: the text is read
live and kept nowhere. A refusal by the engine (no `diagnostics.read_sensitive`,
not a person in the Web App) is `authz.denied`; a missing re-authentication
is an ordinary refusal. `[OBSERVED]` in
`apps/server/test/http-raw-statement.int.test.ts`.

## 3. Writing

**[DECIDED]**

- Audit events for state transitions are written **in the same transaction** as
  the state change in the Control Store. If the audit insert fails, the state
  change fails.
- For effects outside the Control Store (target DDL, node actions), a
  `requested`/`accepted` event is written **before** the effect and a
  `completed`/`failed` event after it. This mirrors REOSA's kernel ("blocking
  initiated audit row, then completed/failed row"), which ensures that an effect
  never happens without a prior record.
- Writers are serialized through a single sequence for the hash chain (§4); the
  chain is per installation, with a monotonically increasing `seq`.

**[DECIDED]** (Wave 2) `appendAuditEvent(tx, input)` in `packages/audit`
appends in the caller's transaction: it validates the input against the
contract, takes the transaction-level chain lock (`EXDB` namespace,
`audit-chain`), reads the head and the database clock (never earlier than the
head's time), assigns `seq`, `id` and `occurredAt`, computes `ac1` and inserts.
The lock is held until the caller commits, so the append is the last step of
a transaction. Any failure is `audit_append_failed` and the transaction rolls
back with the change it audits; an event that does not match the contract is
`audit_event_invalid` before the database is touched. Every runtime login
(`exdb_serve`, `exdb_worker`, `exdb_gateway`, `exdb_audit_maint`) may append.

**[DECIDED]** (maturation STB-03, STB-04, 2026-12-05) **Audit last, one lock
order.** Because the chain lock is installation-wide, a transaction that
also reads a target or takes operation domain rows (`operations.operation_locks`)
appends its audit events after those: domain rows first, the chain lock
last. The worker's start defers the audit event of an operation it
supersedes (`transitionOperation(..., { deferAudit })`, then
`appendDeferredAudit`) until after its locks, its binding check and its
dispatch admission, so no audited write of the installation waits on a
target's answer and a recovery start cannot deadlock with an ordinary start
over a domain row. A deadlock (`40P01`) or serialization failure (`40001`)
that still ends inside an append is rethrown as the Control Store's
`control_store_serialization_failure` (answered `CONTROL_PLANE_DEGRADED`,
retryable), not as `audit_append_failed`: the transaction lost a race, the
audit chain is fine, and nothing of the transaction was written.

## 4. Immutability and integrity

**[DECIDED] V1**, implemented in Wave 2 by the Control Store bundle
`01M46KJ06G9BHM1ZR7CDD2JZ2S_audit-chain` and `packages/audit`
([ADR-0023](../01-architecture/adr/0023-audit-chain-hash-ac1.md)).

### 4.1 Chain hash `ac1`

A stored contract from the first persisted event on: its output for an input
never changes; a change is `ac2` with its own vectors
([`../01-architecture/versioning.md`](../01-architecture/versioning.md)).

```
input = UTF8("exponetdb/audit-chain/ac1") LF
      + frame("prevHash", UTF8(prevHash))
      + frame("event",    UTF8(JCS(E)))
frame(label, b) = UTF8(label) LF decimal(len(b)) LF b LF
hash  = "sha256:ac1:" + lowercase hex(SHA-256(input))
```

- `E` is the event of §1, exactly the members of `exponetdb.audit/v1`
  (`schema`, `seq`, `id`, `occurredAt`, `action`, `phase`, `actor` required;
  `client`, `subject`, `refs`, `reason`, `decision`, `result`, `request`,
  `changes` optional), canonicalized with RFC 8785 (JCS). `JCS(E)` is also the
  stored text of the event.
- `prevHash` is the previous event's hash. For `seq` 1 it is the genesis value
  `ac1:genesis:<installation id>`, which binds the chain to its installation.
- Checks, in this order, the first failing one being the refusal:
  `invalid_prev_hash` (neither a genesis value nor an `ac1` hash),
  `not_object`, `unknown_member`, `missing_member`, `unsupported_schema`,
  `invalid_seq` (not a safe integer ≥ 1), `genesis_mismatch` (genesis value
  if and only if `seq` is 1), `invalid_event_id`, `invalid_timestamp`
  (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), then the JCS refusals.
- Golden vectors: `tooling/golden/audit-chain.json`. Implementations:
  TypeScript (`auditChainHash` in `packages/audit`) and SQL (`audit.ac1` in
  the Control Store); both reproduce every vector.

### 4.2 Privileges and triggers

1. **Privileges**: runtime roles have `INSERT` and `SELECT` only on
   `audit.audit_events`, `SELECT` on checkpoints and exports, and nothing on
   the monthly partitions themselves; `PUBLIC` has nothing.
2. **Triggers**: `BEFORE UPDATE OR DELETE` (per row) and `BEFORE TRUNCATE`
   (on the parent and on every partition) raise `EXA01` for every role,
   including the owner `exdb_migrate`. Runtime roles cannot disable triggers,
   alter, detach or drop tables, replace functions or set
   `session_replication_role` (`42501`). The owner and a superuser can
   disable triggers; the owner credential is used only by the one-shot
   `control-store migrate` and is never held by a running process, and
   exported checkpoints (§4.4) detect a rewrite by either.

Tests attempt every forbidden statement as every role
(`packages/audit/test/chain.int.test.ts`).

### 4.3 Sequence and the database chain guard

`seq` and `prevHash` are assigned under a transaction-level advisory lock so
that the chain is linear. A `BEFORE INSERT` trigger (`audit.chain_guard`)
takes the same lock and refuses, whatever the writer did:

| SQLSTATE | Refusal |
|---|---|
| `EXA02` | the row does not continue the chain: not the next `seq`, a `prev_hash` that is not the head's hash (or the genesis value of this installation for `seq` 1), a time before the head's or more than one minute ahead of the database clock, unless the head itself is at most 24 hours ahead, the event takes exactly the head's time and `audit.clock_skew_marks` holds its `seq` with a database time within a minute of the clock (OD-69 (b), bundle `audit-clock-clamp`; ac1 and `exponetdb.audit/v1` are unchanged) |
| `EXA03` | `hash` is not `audit.ac1(prev_hash, event)` |
| `EXA04` | a query column (`seq`, `event_id`, `action`, `phase`, `occurred_at`, actor, operation and plan ids) differs from the event |

Monthly range partitions on `occurred_at` (`audit.audit_events_yYYYYmMM`) hold
contiguous ranges of `seq`, because time never runs backwards along the chain.
`audit.ensure_partitions(n)` (worker, maintenance role) creates the current and
the next `n` months (1 to 24); bounds come from the database clock.

### 4.4 Checkpoints and off-host export

Every hour, and at every retention purge, the current `(seq, hash)` is written
to `audit.audit_chain_checkpoints` (the database refuses a pair that is not an
event of the chain: `EXA06`) and **exported** off-host as one object per
checkpoint (`<prefix>/<installation id>/audit-checkpoints/<seq, 20 digits>.json`,
canonical JSON `exponetdb.audit-checkpoint/v1`; no event content, no secrets).
V1 sink: the backup bucket (S3-compatible, Signature Version 4, the right to
list the bucket and read objects for §4.5, conditional
`If-None-Match: *` writes that never overwrite, optional object lock), plus
the daily Control Store backup. A superuser who rewrites history in the
database cannot rewrite exported checkpoints. Each export is recorded in
`audit.checkpoint_exports` (append-only, one row per checkpoint and sink).

An export failure never blocks audit writes: the worker retries with backoff
on its next run, the self-health turns `degraded`, and retention stops,
because a partition is dropped only when an exported checkpoint covers it.
An audit insert failure, by contrast, fails the mutation (§3).

**[OBSERVED]** (Wave 2) The export protocol is proven against an
S3-compatible test server (versitygw) in CI; export to the production bucket
is a deployment fact, recorded separately in the G2 gate record.

### 4.5 Verification

`exponetdb audit verify` recomputes the chain from the genesis value, from a
checkpoint (`--from-checkpoint <seq>`, which must match the stored event) or,
after a purge, from the boundary recorded in the `retention.pruned` event, and
reports the first failing `seq` with one of `sequence_gap`,
`prev_hash_mismatch`, `not_canonical`, `invalid_event`, `columns_mismatch`,
`hash_mismatch`, `checkpoint_mismatch`, `anchor_missing`. It is read-only;
there is no repair mode. The Web App shows "chain verified up to seq N at
time T". A scheduled incremental verification runs hourly (with the
checkpoint export) and a full verification daily.

**[OBSERVED]** (2026-10-13, Wave 8 server batch S1;
`packages/audit/src/status.ts`, `packages/application/src/audit-chain.ts`)
`GET /api/v1/audit-events/chain` (`audit.chain.get`, permission `audit.read`,
REST only) is what the Web App shows: the head, the newest checkpoints, the
export state per exporter and a verification **computed on request**. That
verification is the incremental one: from the latest checkpoint (which must
match its event) to the head, or from the oldest event when there is no
checkpoint, read-only in a repeatable-read transaction, and bounded at 10,000
events; beyond the bound nothing is walked and the answer is `not_verified`
with `too_many_events`, never a green state. A repeat at the same head and
checkpoint within 15 seconds returns the result already computed, with its
original time; concurrent requests share one run. The answer says what it
did not do: **the full verification is the worker's daily task and its
result is not persisted** (only the task's outcome, reason code and time, and
since 2026-12-23 a break it found, are kept in the maintenance table), so the page shows when the task last ran and
how it ended, not a sequence number it verified. Exporters are described by
kind (`file`, `s3`, `other`) and progress only: the sink name embeds the
bucket for S3 and the recorded location is a path, so neither is returned.
Persisting the verification result would be a new table (a new Control Store
bundle) and is not part of this change.

**[DECIDED]** (2026-12-22) **Comparison with the exported copies.** The
checks above read only the database, so they prove that the stored chain is
consistent in itself. Whoever can bypass the database's own controls (its
superuser or owner) can rewrite or shorten the chain, its checkpoints and the
record of their export together; only the copies of §4.4 still tell. Both
worker tasks therefore compare the chain with them after their own walk
(`verifyAgainstArchive`, `packages/audit/src/archive.ts`): the hourly one the
newest 48 copies, the daily one every copy. A copy must be a checkpoint of
this installation and of the sequence its name says, and its hash must be the
hash of the event.

| Task reason | Meaning |
|---|---|
| `checkpoint_mismatch` | a copy does not match the chain. The log event `audit.checkpoint_copies_differ` says how: `hash_differs`, `event_missing` or `copy_invalid`. A security incident (RB-12), unless the Control Store was restored |
| `checkpoint_copy_missing` | one of the newest 48 recorded exports is no longer in the storage. Older copies may have reached the end of the storage's own retention |
| `checkpoint_copies_unreadable` | the storage did not answer, refused, or gave something that is not a complete list. Nothing is proven, so the check fails; it is never read as "no copies" |

The hourly check runs again 5 minutes after a failure, the daily one an hour
after a failed comparison (it walks the whole chain first). Each stays failed
until the cause is settled: the daily check reads every copy, so newer copies
of a rewritten chain do not hide the older ones. Worker readiness
(`audit_chain`) judges by the recorded result of each of the two checks, also
after a restart; installation health shows the reason under `audit_chain`.
Without an export sink nothing is compared, and health says
`export_unconfigured`. A copy older than the oldest event is covered by the
retention boundary (§4.6), not compared, but only when it is at least 370 days
old: no purge reaches a younger one, so its event is missing.

**[DECIDED]** (2026-12-23) **A break stands until its place is found whole.**
The outcome of a task is replaced by its next run, and that run may fail to
finish, or may not look at the broken place again. Neither says that the log
is whole. A break is therefore kept on its own (`packages/audit/src/standing.ts`):

| Scope | Recorded when | Settled when |
|---|---|---|
| `chain`, with the sequence | the walk of either check meets a break, or the full check finds a stored checkpoint whose hash is not its event's (`checkpoint_mismatch`) | a full check that started later walks the chain past that sequence and reads every such checkpoint without a break |
| `copies`, with the sequence of the copy | either check meets `checkpoint_mismatch` or `checkpoint_copy_missing` | in a full comparison that started later, the copy of that sequence is there and matches (or lies before the retention boundary) and was exported here before the break was found, or the sequence is in an accepted gap |

- The hourly check settles nothing. While a break stands, whichever check found it,
  a run that passes or finds a break makes the daily check due at once, until
  one has started since.
- A comparison that passes because the copy is gone, has left the range that
  is looked for, or because the export moved does not settle a break. Nor does a
  copy exported here after the break was found: it was written from the log in
  question. What was exported elsewhere meanwhile (a wrong bucket, corrected
  since) does not matter. Settle a break before the export moves to a new
  place for good; after it, only an accepted gap does. **Limit:** a chain that
  was shortened and has grown past the sequence again passes the walk; only
  the copies tell. To
  settle it, bring the copy back; if it is lost for good and the cause is
  known, state its sequence in `EXPONETDB_AUDIT_ACCEPTED_GAPS`. Without an
  export sink no copies break can be settled.
- The daily check names each copy that differs or is missing, the first eight;
  more come up once those are settled. Of what the hourly check finds, one
  stands per scope and reason: a further one confirms it.
- `checkpoint_copies_unreadable`, a lost lease and any other failure to finish
  prove nothing: they neither record nor settle a break, and are shown beside
  it.
- A purge of expired partitions (§4.6) does not look at standing breaks.

While a break stands, worker readiness warns, each check sets its scope of
`exdb_audit_chain_verified` to 0 when it ends with a result (so the other scope follows with its next run), a check that passes logs `audit.break_stands`, and installation health gives
the reason and `incremental_verification_failed` or `full_verification_failed`
for the check that found it, also when that check has passed since.
`GET /api/v1/audit-events/chain` lists it in `workerVerification.standingBreaks`
with its scope, reason, sequence , the check that found it, when it
was first found and when it was last confirmed. The Web App then never shows the
chain as verified. If the break cannot be recorded, the run still ends with it
as its reason and logs `audit.break_not_kept`.

The breaks are rows of `control.maintenance_tasks` under names that begin with
`mark.`: not tasks, never due. Like the outcomes they live in the checked
database, so whoever can rewrite it can remove them; the copies outside still
tell (limits below).

`exponetdb audit verify-copies` does the full comparison on request, in the
worker's container with the worker's configuration.

**After a restore of the Control Store** events are lost for good, and the
copies of their checkpoints no longer match. The operator states the lost
sequences in `EXPONETDB_AUDIT_ACCEPTED_GAPS` (`<first>-<last>`, up to 16,
comma separated;
[control-store-runbook.md](../12-operations/control-store-runbook.md)).
Mismatches inside are counted, everything outside is compared as before, and
a new checkpoint whose sequence a lost one already used does not hold up the
exports after it. The setting is outside the database on purpose: a database
must not excuse its own gaps.

To move the export to another directory, bucket, prefix or endpoint, move the
copies first. A place that holds no copy although exports are recorded is
reported as `checkpoint_copy_missing`. The next export writes there and the
comparison may pass again; the break stands until it is settled as above. The
copies left behind are compared no more. After such a report without a move,
look for the cause at once: 48 further exports push the missing copies out of
the range that is looked for, and only the one the break names stays known.

Limits:

- The copies prove the chain up to the newest one, at most an hour back.
- They are as strong as their storage. On the Control Store's own host,
  whoever owns the host can change both. Object lock keeps every stored
  version, but does not stop a holder of the worker's storage key from adding
  a newer version of a copy, and the comparison reads the newest: after a
  suspicion, look at the oldest versions in the bucket.
- The schedule and the recorded results are in the database. Whoever can
  bypass its controls can also keep the tasks from running or change their
  result; the copies stay. `audit verify-copies` depends on neither.
- Inside an accepted gap nothing is reported, so events written after the
  restore are compared only from the first sequence after the gap.
- A removal of events old enough for a purge that also forges the
  `retention.pruned` event shows as that event, not as a mismatch.

### 4.6 Retention purge

Old partitions are dropped only after a checkpoint that covers their last
event has been exported; the purge itself is an audit event
(`retention.pruned`) that records the range, the row count and the boundary
`(droppedThroughSeq, boundaryHash)`, so that the remaining chain starts from a
verified anchor. `audit.drop_expired_partition` runs as the owner, may be
called only by `exdb_audit_maint`, and refuses (`EXA05`) a retention below 400
days, a name that is not an audit partition, a partition inside the period,
the partition that holds the chain head, a partition that is not the oldest,
and a partition no exported checkpoint covers. The default retention is
`permanent`, under which nothing is ever dropped
([`data-retention.md`](./data-retention.md#2-mechanism)).

**[DECIDED]** (Wave 7) The one exception to "same transaction": an
`authz.denied` event. A denial rolls the request's transaction back, so its
event cannot be part of it, and a second transaction awaited inside the
first would wait on the chain lock the first may hold. The application
writes it in its own transaction in the background, once the denying
transaction has ended; the denial stands either way, and a failed write is
logged (`authz.denial_audit_failed`), never retried into anything else. A
process that stops waits for pending writes (`Application.settled()`).

**[PLANNED] later:** append-only external sink (WORM storage or a transparency log)
and signed checkpoints with a key held outside the Control Plane.

## 5. Reading

- `audit.read` permission/scope. **[OBSERVED]** (2026-10-13,
  `searchAuditEvents` in `packages/contracts/src/rest/routes.ts`, the tool
  `audit_search`) `GET /api/v1/audit-events` and `audit_search` filter by
  time (`from`, `to`), `target`, `action`, `actor` (`self` or `any`),
  `result`, `client` and `grant`; there is no filter by plan or operation
  id (an event names them in `refs`). **[DECIDED]** (Wave 7) The `client`
  (a registered `cli_` id) and `grant` (a `grt_` id) filters exist so
  runbook RB-11 can list the actions of a leaked credential; both match
  the event's recorded client, the same rows through both interfaces.
  **[DECIDED]** (owner decision 2026-10-13, a Wave 7 follow-up) Both filters
  are backed by partial indexes on the event's `client.clientId` and
  `client.grantId` with `seq` (bundle `audit-client-grant-index`;
  [`control-database.md`](./control-database.md)). **[OBSERVED]**
  (2026-10-13, EXPLAIN on PostgreSQL 17) The search runs as an unnamed
  statement planned with its values, and a `client` filter is an index scan
  backward on each monthly partition's index, merged by `seq`; a generic
  plan would not use it.
- **[DECIDED]** (2026-12-24) The database of an event, for the `target` filter
  and for a reader whose `audit.read` covers some databases only: the event's
  `subject.targetId`; for an event without a `subject` the target of the plan
  in `refs` (`refs.planId`, or the plan of `refs.operationId`). It is resolved
  when read, so older events are found as well and no stored event changes; a
  plan keeps its target and is never deleted. **A reader of one database
  therefore also sees its plans, their acceptance, the steps of their
  operations, the approvals and the step-up for them, with the pseudonymous
  person, and the reason of a rejection.** That reason is free text of the
  person who rejected; it can name anything. Only readers of the whole log see
  an event that names something else in its `subject` (a cluster, a node) or
  several databases (a refused break-glass activation for more than one),
  whose plan is unknown or stores no single database (backups of a cluster,
  plans for access rules and roles), whose plan works on more than the
  database it stores (`migration.import.replay` runs in a scratch database,
  `restore.execute` and `restore.drill` bring back a cluster), whose plan and operation do not
  belong together, or which has no plan at all (an approval of several
  operations at once; the approval of each is an event of its own). The
  operation kinds that work on their plan's database only are listed by name
  (`ONE_DATABASE_KINDS`); a kind outside the list, a new one included, stays
  with the readers of the whole log, also `operation.force_release`, which can
  close an operation of any kind.
- **[OBSERVED]** (2026-12-24, 400,000 synthetic events, 60,000 plans) A page
  of a database with many events takes milliseconds. A database with few
  events reads the whole log: 2 to 4 s, growing with the log. The statement
  limit of 30 s comes near at about 3 to 5 million events. **[PLANNED]** From
  about one million events (`audit.chain.get` returns the head `seq`) the
  database is stored in a column of its own with an index, in a new bundle.
- Audit is readable by agents with `audit.read` (useful for "what happened on
  production yesterday"), with personal fields minimized (§6).
- Every audit view is paginated; no bulk export via MCP. The export of §5.1 is
  not an MCP tool either.

### 5.1 Export for offline verification

**[DECIDED]** (owner decision 2026-10-13; the earlier question "may the
search view serve offline verification" is answered no: `searchAuditEvents`
projects parts of an event away, and `ac1` hashes `JCS(E)` of the whole stored
event, so a verifier needs the stored event verbatim, behind its own gate.)

`GET /api/v1/audit-events/export?from&to&cursor&limit` (`exportAuditEvents`,
action `audit.export`, wave 8) answers `application/x-ndjson` with the stored
events unchanged.

- **Who.** Owners and admins only: the permission is `policy.manage`, held by
  exactly those two roles (`audit.read` is also held by the operator and the
  auditor and is **not** enough). Human only, a **Web App session** (`clientKinds`:
  `web`), never an MCP tool, an OAuth client, an API key or a service account.
  **Fresh re-authentication within 300 seconds** (`reauthentication`,
  `reauthWithinSeconds`), enforced by the central authorization engine like for
  any action; it works for a GET because the engine reads the session's
  re-authentication time, not the HTTP method (a browser download link with the
  session cookie is enough; a stale proof answers `REAUTH_REQUIRED`). The
  CLI is **not** admitted yet: its step-ups (ADR-0026) are bound to
  `plan.apply` and enrollment tokens only, and a new step-up action would be a
  change to a frozen bundle's vocabulary and needs its own decision.
  **[OPEN]** whether the CLI should export.
- **Warning: full events.** The export contains every member of every event
  (`changes`, `decision`, request pseudonyms, client names, refs, the
  caller-supplied `reason`), that is, the personal-data surface of
  [§6](#6-personal-data) and [OD-8](../00-product/open-decisions.md#od-8-audit-retention-and-personal-data)
  in one file. Treat the file like the audit itself: store it encrypted, keep it
  as long as the audit retention allows and no longer, and do not attach it to
  tickets. The response is `Cache-Control: no-store` and a download
  (`Content-Disposition: attachment`).
- **Audited.** Each export writes `audit.export` in the same transaction
  (`phase: completed`; `changes`: `from`, `to`, `firstSeq`, `lastSeq`, `count`,
  `more`, `paged`): the range and the count, never the content. If the event
  cannot be written, nothing is exported (§3). The export event itself is not
  part of the page it audits (the page was read before it); it is in the next
  export.
- **Range.** `from` is inclusive and `to` exclusive, each either an RFC 3339
  UTC time (`occurredAt`) or a decimal sequence number (kinds may be mixed);
  both optional. A bad value, or `to` not after `from` for the same kind, is
  `VALIDATION_FAILED` (422).
- **Paging.** At most **10,000 events per response** (`limit` may lower it),
  ordered by `seq` ascending, and at most 32 MiB of event text (an event is at
  most 64 KiB, so a page of unusually large events is shorter). `more` and
  `nextCursor` in the header continue with the same `from`/`to`
  (`cursor` = events after the last `seq` of the page). Events are append-only
  and `seq` is gapless, so pages of different requests join without overlap.

**Format** `exponetdb.audit-export/v1` (one JSON document per line, LF
separated; split on LF only, event text may contain U+2028):

1. **Header first.** The page is built before it is sent, so the counts are
   known: `{"type":"header","format":"exponetdb.audit-export/v1","chain":"ac1",
   "from":…,"to":…,"firstSeq":…,"lastSeq":…,"count":…,"more":…,"nextCursor":…,
   "checkpoints":[{"seq","hash","createdAt"}…],"generatedAt":…}`. `from`/`to` echo
   the request (null when absent); `firstSeq`/`lastSeq` are null for an empty
   page. `checkpoints` are the stored chain checkpoints with
   `firstSeq - 1 <= seq <= lastSeq`, oldest first (at most 50): anchors to compare.
   More anchors: `GET /audit-events/chain` and the off-host checkpoint objects of
   [§4.4](#44-checkpoints-and-off-host-export), which a database rewrite cannot reach.
2. **One line per event:** `{"type":"event","seq":N,"prevHash":"…","hash":"…",
   "event":{…}}` where `event` is the stored event text (its JCS form, the value
   `ac1` hashed) embedded unchanged.

**Offline verification, exactly.** A verifier needs SHA-256 and an RFC 8785
(JCS) canonicalizer, nothing from ExponetDB. For each event line, in file order:

1. Parse the line as JSON. Let `E` be its `event` member and `P` its `prevHash`.
2. `T = JCS(E)` as UTF-8 bytes (RFC 8785: members sorted by UTF-16 code unit,
   no insignificant whitespace, ES6 number and string serialization). Any change
   to `E` changes `T`.
3. Build the input bytes: `UTF8("exponetdb/audit-chain/ac1") LF`, then
   `UTF8("prevHash") LF decimal(byteLength(UTF8(P))) LF UTF8(P) LF`, then
   `UTF8("event") LF decimal(byteLength(T)) LF T LF` (LF is byte 0x0A; the length
   is the number of **bytes**).
4. `H = "sha256:ac1:" + lowercase hex(SHA-256(input))`. It must equal the line's
   `hash`; otherwise the event, `prevHash` or `hash` was altered.
5. `E.seq` must equal the line's `seq`. Across lines, `seq` rises by exactly 1,
   and each line's `prevHash` equals the previous line's `hash`. For `seq` 1,
   `prevHash` is the genesis value `ac1:genesis:<installation id>`.
6. Anchor the page: the first line's `prevHash` must equal a known hash of
   `firstSeq - 1` (a header checkpoint with that `seq`, the last line of the
   previous page, or an off-host checkpoint), or be the genesis value. Every
   header checkpoint whose `seq` falls inside the page must equal the `hash` of
   that line. A page whose events verify but match no anchor proves only
   internal consistency, not that history was not rewritten as a whole.
7. Stop at the first failure and report its `seq`. Continue with `nextCursor`
   while `more` is true; the next page's first `prevHash` must equal this page's
   last `hash`.

The reference check is the golden vectors `tooling/golden/audit-chain.json`;
**[OBSERVED]** an independent verifier written from this text only, and its
failure on a one-byte change, are in `apps/server/test/http-audit-export.int.test.ts`.


## 6. Personal data

**[DECIDED]** Audit rows are immutable and hash-chained, so they must not contain
data that may later have to be erased. Events therefore store identity **ids**
and a pseudonymous `label` (`human #3`), never names or e-mail addresses; IPs and
user agents are stored as keyed hashes. The mapping from identity id to name lives
in the `identities` table and is resolved at read time; erasing or pseudonymizing
a person in `identities` does not touch the chain, and the events then show only
the pseudonym. Free-text `reason` fields are the remaining risk: the Web App warns
that reasons are permanent and must not contain personal data. Retention periods:
[`data-retention.md`](./data-retention.md), with the legal retention question in
[OD-8](../00-product/open-decisions.md#od-8-audit-retention-and-personal-data).
