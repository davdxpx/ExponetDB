# Discovery: break-glass

| | |
|---|---|
| Status | Discovery report (analysis and design only; no code or existing document was changed) |
| Date | 2026-12-05 |
| Baseline | `main` at `f7e630c4` |
| Scope | Every layer of break-glass: Control Store bundles, registry, application, policy, operations, migration engine, auth, contracts, server, Web App, CLI, MCP, tests, docs |
| Method | Code read first, docs second. Labels: `[OBSERVED]` read in code, `[EXECUTED]` run in this session, `[INFERRED]` follows from code, not run, `[DOC]` stated only in a document, `[PROPOSED]` design, `[OPEN: OD-n]` owner decision. Paths are relative to `/home/user/ExponetDB`. |
| Owner goal | Break-glass as a usable, professional emergency system that works when regular systems are degraded, never silent, never a permanent backdoor |

## 1. Summary

**Verdict.** The core is sound and conservative: a grant is a frozen, append-only row that names exact rules on one target for at most two hours, it is human-only and owner-only, the policy engine overrides only rules flagged overridable and only for a person outside MCP, every use is counted atomically at acceptance and audited, and the review is once-only and enforced by the database. But as an emergency system it is **not usable and not complete**:

1. **Unavailable on every real installation.** Activation is refused without a notification channel (`packages/application/src/breakglass.ts:93-97`), and no channel implementation exists outside tests (`apps/server/src/composition/access.ts:175` injects `testing.channel`; `:363` passes `undefined`). [OBSERVED]
2. **No revocation at all.** The column `revoked_at` exists and `exdb_serve` may write it (bundle `up.sql:59`), but no code writes it (grep: the only `UPDATE breakglass.grants` are use and review, `packages/registry/src/breakglass.ts:129,306`). [OBSERVED]
3. **Expiry and revocation do not stop accepted work.** The dispatch re-check evaluates the plan's stored `breakGlass` without reading the grant (`packages/registry/src/apply.ts:91-109`, `packages/application/src/dispatch.ts:62`, `packages/policy/src/recheck.ts:14-24`); an operation waiting up to 4 h for an approval still runs after its 2-hour grant ended. [OBSERVED]
4. **Using a grant needs no fresh proof.** `migration.apply` has no re-authentication (`packages/contracts/src/actions.ts:983-992`, helper `:283`), and `plan.apply` inherits the kind's rule; a stolen session inside an active grant can plan and apply overridden production changes without a passkey. [OBSERVED]
5. **A reason over 256 characters makes activation fail with 500.** The audit event copies `reason` (contract: up to 2,000) into `changes`, whose strings are capped at 256 (`packages/contracts/src/audit.ts:144-153`); the writer refuses (`packages/audit/src/writer.ts:101-103`) and maps to `INTERNAL` (`apps/server/src/interfaces/http/request.ts:205-230`). [EXECUTED: schema check, §12]
6. **Narrow reach.** Only `migration.apply` plans can carry a grant (`packages/migrations-engine/src/planner.ts:1029-1042`); rollback (`MigrationRollbackRequestSchema` is `{}`, `packages/contracts/src/rest/migrations.ts:784-786`), resume and connection plans cannot, so `connections.replication-protect` (overridable, `packages/policy/src/catalog/connections.ts:40`) and the documented "rollback needs a backup or break-glass" (`packages/migrations-engine/src/rollback.ts:77-78`) are unreachable. [OBSERVED]
7. **Missing professional features:** no incident reference, no multi-target activation, no risk tiers, no rate or concurrency limits, no idempotency (C-12), no review deadline or escalation, no independent review, no in-product inbox, no delivery retry, no activation UI, no CLI activation (the step-up allowlist excludes it, `packages/auth/src/stepup.ts:22`), and grants survive sign-out, identity disable and role removal. [OBSERVED]

**Recommended design (§8).** Keep the frozen grant row as the core and add one additive bundle family: activation context (incident reference, risk tier, notification mode, session), revocations, a use and plan index, lifecycle events, and a general notification outbox with in-product inbox, retries, webhook and email channels and acknowledgements. "Never silent" becomes "durably recorded, visible in the product to every owner, and actively delivered", not "an SMTP server is configured". A grant ends everything it has not yet started when it is revoked or expires. Use requires a fresh proof. Agents can see that break-glass is needed and hand over to a person, but never activate or use a grant.

## 2. What exists, layer by layer [OBSERVED]

| Layer | Evidence | What it does |
|---|---|---|
| Control Store | `packages/control-store/migrations/01M4QN37EYQ6X0NFPAQRPK5FAG_break-glass/up.sql:13-59`; frozen in `frozen-bundles.json:112` | Schema `breakglass`, table `grants` (one `target_id`, `rules[]` 1..32, `reason` 20..2000, `expires_at <= created_at + 2 h`, `max_uses` 1..100, `uses`, `revoked_at`, review columns). Guard trigger: only `uses` grows, `revoked_at` and the review are set once, no delete or truncate. Serve: INSERT, UPDATE of `uses, revoked_at, review*`; worker: SELECT. |
| Registry | `packages/registry/src/breakglass.ts:70-83` (`grantUsable`), `:121-137` (atomic use count at DB clock), `:172-175` (derived state), `:220-267` (list), `:300-318` (review once, only when not active), `:321-329` (`planBreakGlass` from plan content) | Reads, use, list, review. No revoke, no expiry writer. |
| Application | `packages/application/src/breakglass.ts:73-162` (activate), `:171-199` (list), `:213-263` (review), `:267-287` (recipients: activator plus active global owners) | Activation checks permission, re-auth (central engine), rule overridability, channel presence; records grant, notifications and audit in one transaction; dispatches after commit. |
| Policy | `packages/policy/src/engine.ts:76-85` (honored only for `human` and not `mcp`), `:225-256` (overrides `fail` and `unknown` of named overridable rules, adds a `break_glass` requirement) | Five rules are overridable: `migration.staging-evidence` (`catalog/migrations.ts:248`), `migration.staging-verify-digest` (`:281`), `migration.dependencies-verified` (`:310`), `migration.destructive-backup` (`:430`), `connections.replication-protect` (`catalog/connections.ts:40`). Approval rules are not. |
| Operations | `packages/operations/src/accept.ts:252-266` | Unmet `break_glass` requirement refuses with `BREAK_GLASS_REQUIRED`. |
| Acceptance | `packages/registry/src/apply.ts:139-157` (requirement met: grant is the acceptor's, same target, names every rule, usable), `:195-202` (use counted in the same transaction, else acceptance undone), `:204-227` (`breakglass.used` with `actor.viaBreakGlass`, `refs.planId/operationId`) | Tested in `apps/server/test/http-migrations.int.test.ts:883-959`. |
| Dispatch | `packages/application/src/dispatch.ts:33-69`; `packages/operations/src/driver.ts:210-228`; per-migration re-check `packages/migrations-engine/src/kind.ts:461-467,529-538` | Re-checks authority, policy and approvals; does not read the grant. |
| Planner | `packages/migrations-engine/src/planner.ts:1029-1042,1071,1115-1121` | `breakGlassGrantId` only on migration plans; refuses non-human, MCP, unusable grant (`grant_not_usable`). |
| Notifications | `packages/auth/src/notifications.ts:17-26` (kinds), `:41-44` (channel type is `'email'` only), `:56-92` (record), `:95-130` (one attempt, no retry) | `auth.notifications` rows: `pending/sent/failed/unavailable` (`01M46VP9A1J9EGS4ZYVCFC16NQ_auth-identity/up.sql:570-584,654-655`). |
| Contracts | actions `actions.ts:899-911` (activate: human, reauth 120 s, `control_record`), `:2001-2023` (list, review), `:2416` (activation denial audited); errors `errors.ts:260-283`; routes `rest/routes.ts:2535-2577`; request `rest/migrations.ts:1129-1142`; permission `permissions.ts:40`; owner-only `roles.ts:19,77`; scope `scopes.ts:140-143` | Three routes: activate, list, review. |
| MCP | `packages/contracts/src/mcp/tools.ts:881,908` (forbidden tool names), `:923` (forbidden input names `breakGlass*`); `mcp/protocol.ts:143` | Excluded; adversarial test `apps/server/test/mcp-adversarial.int.test.ts:420-428`, `mcp-plans.int.test.ts:666-670`. |
| Web App | `apps/web/src/features/settings/break-glass-page.tsx:81-84` (activation shown as "not available yet"), list and review on the same page; banner `settings-frame.tsx:49,56-97` (settings pages only, owners and admins); plan note `packages/ui-data/src/plan/plan-evidence-block.tsx:174-200` | No activation, no revoke, no plan-under-grant choice, no app-wide banner. |
| CLI | `apps/cli/src/commands/migration.ts:598-599,625-628` (`--break-glass <bgl_…>` on plan) | No activate, list, revoke or review command. |
| Worker | `apps/server/src/composition/worker-tasks.ts:198-376` | No break-glass task (no expiry event, no reminder). |

## 3. Capability matrix

| Capability | State | Evidence and note |
|---|---|---|
| Activation | implemented+tested, **unreachable in production** | Tested with a test channel (`http-migrations.int.test.ts:883-902`); refused on real installations (OD-21, `breakglass.ts:93-97`; `http-breakglass.int.test.ts:572`). |
| Self-revoke | missing | No route, action or writer. |
| Owner/admin revoke, emergency stop | missing | Same. |
| Emergency access (rule override) | partial | `migration.apply` only (§1 item 6). |
| Temporary permission elevation | not provided (by design) | Break-glass overrides policy rules for someone who already holds the permission; it never grants a permission. Keep it so (§8.1). |
| Scope: one target | implemented+tested | `grants.target_id NOT NULL`. |
| Scope: several targets, cluster | documented-not-implemented | "the target(s)" (`operations-engine.md:607`); code takes one target. |
| Time box | implemented+tested | DB CHECK `up.sql:27`; request 1..120 min, default 30. |
| Automatic expiry | partial | State derived on read; acceptance refuses. No `breakglass.expired` event (listed in `audit.md:108`), plans of an expired grant stay `active` but unacceptable (doc says "invalid", `operations-engine.md:622`), accepted operations still start (§1 item 3). |
| Overridable rule set | implemented+tested, **docs disagree** | Docs claim approvals, fingerprint, compatibility, maintenance windows are overridable (`operations-engine.md:609-611`, `staging-production-policy.md:258-266`); code does not (§5). |
| Risk levels | missing | No tiers; all rules share the same limits. |
| Authentication at activation | implemented+tested (Web App) | Passkey/TOTP within 120 s (`packages/auth/src/authorization/engine.ts:411-445,819-824`); CLI activation impossible: step-up actions are `plan.apply` and `node.enrollment_token.reveal` only (`stepup.ts:22`, bundle `01M4QT02…/up.sql:18`), although `authorization.md:443` says CLI. |
| Authentication at use | missing | No proof needed to plan or apply under a grant (§1 item 4). |
| Identity and accountability | implemented | `identity_id`, audit actor with `reauthAt`; session, client and factor of the activation are not stored with the grant. |
| Reason | implemented, **defective** | 20..2000 chars; > 256 breaks the audit write (§1 item 5). |
| Incident reference | missing | |
| Audit | partial | `breakglass.activated`, `.used`, `.reviewed` exist; `.expired`, `.revoked` missing; `BREAK_GLASS_UNAVAILABLE` refusals leave no audit (only authorization denials are audited, `actions.ts:2416`). |
| Traceability of actions under a grant | partial | `breakglass.used` links plan and operation; no grant-to-plans index, no audit filter by grant (`routes.ts:1093-1105`), operation events do not carry the grant, no grant detail endpoint. |
| Notifications | implemented-untested in production | One email attempt after commit, no retry, no escalation, no inbox; recipients are global owners plus the activator (in a one-owner installation: only the activator); admins never told. |
| Session and credential lifecycle | missing | Grants survive sign-out, identity disable and owner-role removal (`grantUsable` checks no permission). |
| Abuse prevention | partial | Human-only, owner-only, MCP blocked, rule allowlist (all tested). Missing: concurrency and rate limits, idempotency (route lists `IDEMPOTENCY_KEY_REUSED`, handler ignores the key, `api.ts:1495-1503`), independent review, co-sign. |
| Agent-related | implemented+tested (exclusion) | Agents see `policyRules[].overridableByBreakGlass`; no remediation pointing to a human (`BREAK_GLASS_REQUIRED` has none, `errors.ts:260-267`). |
| Behavior on dependency failure | partial | See §6. |
| Post-incident review | implemented+tested | Once, reauth 300 s, note digest in audit (`http-breakglass.int.test.ts:391-569`). Missing: deadline, overdue escalation, independent reviewer; a `used_up` grant can be reviewed while its operation is still pending. |
| Restoration of the regular posture | partial | The grant ends by time or uses; the E16 finding `hotfix_without_evidence` is built (`staging-production-policy.md:221-246`); the ledger mark is not (VC-087). Nothing confirms that no grant is active and every review done. |
| UI | UI-only for review; activation missing | List, review, settings banner tested (`apps/web/test/settings/break-glass.test.tsx`). |
| CLI | partial | Plan flag only. |

## 4. Defects and gaps by severity

| Id | Sev | Finding | Evidence |
|---|---|---|---|
| BG-1 | P0 (product) | Break-glass cannot be activated on any real installation; the strategic feature does not exist for the owner. | §1 item 1 |
| BG-2 | P1 (security) | No revocation: a mistaken or compromised activation cannot be stopped for up to 2 h. | §1 item 2 |
| BG-3 | P1 (security) | Revocation (once built) and expiry would not stop accepted operations: dispatch ignores the grant; approval window 4 h > grant 2 h (`operations-engine.md` §3.3). | §1 item 3 |
| BG-4 | P1 (security) | Using a grant needs no fresh proof; a session thief inside the window applies overridden production changes. | §1 item 4 |
| BG-5 | P1 (defect) | Reason > 256 chars: activation fails with 500 after re-authentication, in an emergency. | §1 item 5 |
| BG-6 | P2 | Grants survive identity disable and owner-role removal. | `breakglass.ts:70-83` |
| BG-7 | P2 | Activation not idempotent (C-12): a network retry creates a second grant and second notifications. | `api.ts:1495-1503` |
| BG-8 | P2 | Overridable rule unreachable (`connections.replication-protect`), rollback and resume cannot use a grant. | §1 item 6 |
| BG-9 | P2 | No review deadline or escalation (`incident-model.md:119` promises 7 days); self-review is allowed and indistinguishable. | `breakglass.ts:300-318` |
| BG-10 | P2 | Notification delivery is one attempt; failure is recorded but never retried or escalated; the activation succeeds with `sent: 0`. So today's rule blocks on configuration, not on anyone being told. | `notifications.ts:95-130` |
| BG-11 | P3 | Activation accepts rules that cannot apply (a nonprod target where every overridable rule is `not_applicable`; the connection rule). | `breakglass.ts:85-92` |
| BG-12 | P3 | `registry === undefined` is reported as `rule_not_overridable`. | `breakglass.ts:86-92` |

## 5. Documentation drift

| Document | Says | Code |
|---|---|---|
| `operations-engine.md:609-611`, `staging-production-policy.md:258-266` | approvals, fingerprint lineage, compatibility, lock risk, `agent-production`, maintenance windows overridable | none of these is overridable; the code's stricter set is the safer one (owner to confirm, §10) |
| `operations-engine.md:607` | "the target(s)" | one target |
| `operations-engine.md:619` | banner in every interface | settings pages only, for owners and admins |
| `operations-engine.md:622` | unused plans become invalid at expiry | they stay `active`, unacceptable |
| `audit.md:108` | `breakglass.expired` | not emitted |
| `authorization.md:443`, `scopes.ts:142` | activation from the first-party CLI | impossible (step-up allowlist) |
| `policy-engine.md:239` | `node.packages-soak` require (break-glass) | rule does not exist |
| `rollback.ts:77-78` | lossy rollback needs a backup or break-glass | rollback cannot carry a grant |
| `incident-model.md:118-119` | incident record; review within 7 days | no incident record, no reminder |

## 6. Dependencies and circularity

| Dependency | Activation | Use (plan, accept, run) | Can it be the emergency? | Today | Target behavior |
|---|---|---|---|---|---|
| Web App session, passkey/TOTP (ExponetDB is its own IdP) | required | session only (no proof) | yes (lost factor) | recovery session cannot activate (correct) | unchanged; TOTP as fallback; fresh proof at use |
| Notification channel (SMTP) | **configuration required** | none | **yes** (mail outage, provider not decided) | blocks every real activation | never awaited: outbox plus in-product record; §8.2 |
| Control Store | required | required | yes (disk full, down) | nothing works | unchanged by design: out-of-band runbook, retroactive declaration (§8.10) |
| Audit chain | required (same transaction) | required | yes (missing partition, clock skew) | `CONTROL_PLANE_DEGRADED` | **unchanged: invariant "if audit cannot be written, mutations stop"**; out-of-band |
| Worker | none (serve dispatches mail) | needed to run | yes | grant and acceptance work, nothing runs | retries by worker, first attempt by serve; in-product path independent of worker |
| Evidence target (staging) | none | read at planning | **yes** (main use case) | `unknown` is overridable (`packages/policy/src/engine.ts:225-233`) | unchanged |
| Backup catalog and storage | none | `backup` requirement | **yes** | `migration.destructive-backup` overridable | unchanged; `critical` risk tier |
| Production target | none | required | yes | break-glass cannot help an unreachable target | node or out-of-band path |
| Node gateway and agent | none | node kinds only | yes | no node rule overridable | unchanged |
| A second approver | none | approval rules not overridable | **yes** (night) | single owner may self-approve (OD-9); a "distinct approver" setting blocks | keep approvals non-overridable; co-sign veto window (§8.4) |

Circularity: break-glass must never depend on the thing that is broken in the emergency it is for. Today the notification dependency is circular (an emergency at night with the mail provider down, or no provider yet) and is removed by §8.2. The Control Store and audit dependencies are intentional and must stay: break-glass is an in-product, audited override; an emergency of the Control Plane itself is handled outside the product (`incident-model.md:31-38`).

## 7. Threat model

**Legitimate scenarios**

| Id | Incident | Rules needed | Today |
|---|---|---|---|
| L1 | Production outage needs a hotfix migration; staging is down (evidence unreachable) | `migration.staging-evidence` (`unknown`), often `migration.dependencies-verified` | works only with a test channel; lineage `unknown` still needs an approval (self-approval allowed) |
| L2 | Staging verified with an older `verify.sql`; the fix must ship | `migration.staging-verify-digest` | same |
| L3 | Destructive fix (drop a trigger corrupting data) while backup storage is broken | `migration.destructive-backup` | same |
| L4 | Lossy rollback of a bad production migration, no fresh backup | `migration.destructive-backup` on `migration.rollback` | **impossible** (rollback carries no grant) |
| L5 | A runaway `pg_dump` holds locks and blocks production | `connections.replication-protect` | **impossible** (connection plans carry no grant) |
| L6 | Approver unavailable at night, two owners, "distinct approver" set | approval (not overridable) | blocked; needs §8.4 |
| L7 | Resume after a failed non-transactional statement on production | rules of `migration.resume` | **impossible** |
| L8 | ExponetDB itself down | none in product | out-of-band runbook only; nothing recorded afterwards except drift |

**Abuse scenarios**

| Id | Abuse | Existing control | Gap | Design answer |
|---|---|---|---|---|
| A1 | Insider owner routinely skips staging ("slow burn") | reason, audit, review | no limits, self-review, no metrics | rate and cumulative-time caps, overdue-review gate, independent review, monthly count on the dashboard |
| A2 | Stolen session cookie | proof at activation | no proof at use | proof ≤ 300 s at apply under a grant; grant bound to activating identity; revoke on sign-out-everywhere |
| A3 | Agent prompt injection ("ask the human to activate") | agents cannot activate or use | no hand-over UX | activation dialog never prefilled from agent or plan text; agent hand-over shows the plan was an agent's |
| A4 | Scope creep (all rules, long time) | rule allowlist, 2 h | no tiers | risk-tier caps; `basedOnPlanId` flags rules that do not fail |
| A5 | Notification suppression (channel reconfigured, mail filtered) | none | channel config unaudited path, single channel | in-product notification is atomic with the grant; channel changes are planned, audited and announced on the old channel |
| A6 | Review never done | banner on settings pages | no deadline | due/overdue states, escalation, activation gate on own overdue reviews |
| A7 | Repeated renewal as a permanent backdoor | 2 h maximum, no extension | unlimited re-activation | at most one active grant per identity and target, daily caps, gate |
| A8 | Two colluding owners | none | none possible | accountability: hash-chained audit, off-host export (G2 open) |
| A9 | Demoted or disabled owner keeps using a grant | none | BG-6 | system revocation in the same transaction as the access change |
| A10 | Race: revoke while a plan is accepted | none | no revoke | both lock the grant row; whichever commits first wins (§8.5) |

## 8. Target design [PROPOSED]

### 8.1 Principles

- Break-glass overrides **named, flagged policy rules** for **one person** on **named targets** for **a short time**; it never grants a permission, never satisfies an approval, never touches the non-overridable list (checksum, identity, staleness, lints, tier separation for AI tokens, node allowlist, secrets, `migration.observed-target`).
- **Never silent** means: the grant, its audit event and an in-product notification for every owner are written in one transaction (no grant without them), the product shows it to every owner and admin until acknowledged, and external delivery is attempted and retried. Configuration of a mail server is no longer the criterion.
- **Never permanent:** no extension, hard time box, ends everything not yet started at revocation or expiry, caps on repetition, a review that cannot be skipped.
- Activation stays a `control_record` (not a plan): a plan would need an approval, the very thing that may be missing.

### 8.2 Notification: options and recommendation

| Option | Removes the SMTP dependency | Never silent | Works with the channel down | Verdict |
|---|---|---|---|---|
| (a) Status quo: refuse without configured mail | no | yes (configuration only) | yes (delivery not awaited) | blocks the feature |
| (b) Require a delivered mail | no | yes | **no** | circular |
| (c) Durable outbox: in-product inbox for every owner (atomic), retries with backoff, escalation to owners and admins | **yes** | yes | yes | **minimum** |
| (d) Webhook channel (HMAC-signed POST to an owner-chosen endpoint, e.g. a self-hosted push or chat service) | yes | yes | yes | recommended first external channel: no provider or legal decision like OD-21's SMTP |
| (e) Acknowledged degraded mode: no external channel configured, the activator acknowledges, stricter caps, independent review | yes | yes (in product, audited) | yes | for installations without any channel; **owner decision** (`PRE-WAVE-11-REVIEW.md:417` says "no notification shortcut") |

**Recommendation:** (c) plus (d), with email (OD-21) as a second channel on the same outbox; (e) behind an owner decision. Activation requires **at least one enabled external channel (webhook or email) or, if the owner allows it, an explicit degraded acknowledgement**; it never waits for delivery. Why this is not a backdoor: the grant cannot exist without its audit event and its in-product notifications (same transaction, audit invariant intact); every owner and admin sees a persistent banner on every page until they acknowledge; deliveries are retried until acknowledged; degraded activations get the shortest caps and an independent review; changing a channel is a planned, audited operation announced on the old channel; and the setting itself is owner-only (`access.policy-safety`).

Webhook payload: event kind, grant id, target path and tier, rules, `expiresAt`, activator pseudonym label, installation URL. Never the reason or review text (untrusted, may hold personal data) and never a secret.

### 8.3 Data model: one new additive bundle `breakglass-lifecycle` (plus `notify`)

The frozen `breakglass.grants` stays the core and is never altered in place. New objects (owner `exdb_migrate`, guard triggers in the style of `01M4V2CT4N8PJ6GZ3YQ1RWK7HD_cluster-declared-tier/up.sql`):

| Table | Columns (abridged) | Rules |
|---|---|---|
| `breakglass.activations` | `activation_id` (`bga_`), `identity_id`, `incident_ref` (nullable, `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,63}$`), `risk_tier` (`elevated`, `high`, `critical`), `notification_mode` (`external`, `degraded_acknowledged`), `client_kind` (`web`, `cli`), `session_id`, `reauth_method`, `reauth_at`, `based_on_plan_id`, `reason_sha256`, `co_sign` (`none`, `approved`, `veto_window_elapsed`), `created_at` | insert-only |
| `breakglass.grant_activation` | `grant_id` PK → grants, `activation_id` | insert-only; a deferred constraint trigger on new `grants` rows requires it (rows from before the bundle are exempt) |
| `breakglass.revocations` | `grant_id` PK, `revoked_by` (null = system), `kind` (`self`, `owner`, `admin`, `system`), `cause` (`manual`, `emergency_stop`, `identity_disabled`, `role_removed`, `sessions_revoked`), `reason` (1..500, untrusted), `recorded_at` | insert-only; deferred trigger: `grants.revoked_at` set ⇔ row exists |
| `breakglass.plans` | `plan_id` PK, `grant_id` | written in the planning transaction: grant → plans |
| `breakglass.uses` | `grant_id`, `use_no`, `plan_id`, `operation_id` UNIQUE, `used_at` | written with the existing use count |
| `breakglass.events` | `event_id`, `grant_id`, `kind` (`expired`, `review_due`, `review_overdue`, `escalated`, `plans_invalidated`, `operations_stopped`), `at`, bounded `detail` | worker-written, append-only |
| `breakglass.requests` (only if co-sign is decided) | `request_id` (`bgr_`), requester, targets, rules, reason, incident ref, duration, max uses, `state` (`requested`, `approved`, `vetoed`, `withdrawn`, `lapsed`), `veto_until`, `decided_by`, `decided_at` | forward-only state |
| `notify.channels` | `channel_id` (`nch_`), `kind` (`email`, `webhook`), `endpoint_host`, `secret_id` → secrets store, `state`, `changed_by_operation_id` | changed only by a planned operation |
| `notify.deliveries` | `delivery_id`, `notification_id` → `auth.notifications`, `channel_id` (null = in-product), `status` (`pending`, `sent`, `failed`, `abandoned`), `attempts`, `next_attempt_at`, `last_error_code` | serve inserts, worker updates |
| `notify.acknowledgements` | `notification_id`, `identity_id`, `acknowledged_at` | insert-only |

Also in the same bundle family: replace the step-up action CHECK (`stepup.step_ups`, its `verify.sql` does not pin the list) to add `breakglass.activate` and `breakglass.revoke`, so the CLI can activate with a browser-confirmed step-up (ADR-0026 pattern). Settings use the existing `policy-settings` mechanism: activation is evaluated by the policy engine like `approval.approve` (rules with `appliesTo: ['breakglass.activate']`, see §8.7), so limits are rule parameters, loosening is owner-only, and the decision with `policyVersion` lands in the activation's audit event.

### 8.4 Grant state machine and activation variants

```
co-sign only:  requested ─approve─▶ [activation] ; requested ─veto window elapsed, not vetoed─▶ [activation]
               requested ─veto/withdraw─▶ vetoed/withdrawn ; requested ─TTL─▶ lapsed
grant:         active ─uses = max─▶ used_up
               active, used_up ─revoke (self, owner, admin, system)─▶ revoked
               active, used_up ─expires_at ≤ now (DB clock)─▶ expired
review track:  ended ─▶ review open ─grant end─▶ due ─+7 d─▶ overdue ─review─▶ reviewed (terminal)
```

- Display precedence stays `revoked > expired > used_up > active` (`breakglass.ts:172-175`). The review is accepted only when the grant is not active **and** no operation under it is non-terminal.
- **Single-owner installation:** the owner activates alone (fresh proof ≤ 120 s), self-review allowed and shown as `selfReviewed`.
- **Two or more owners:** recommended default: no co-sign before activation (break-glass is the path for when others are unreachable), independent review after (reviewer ≠ activator, owner or admin). Owner option (OD-75, decided and built as D-33 on 2026-12-22): for `critical` grants, a **veto window**: the request notifies the other owners, any of them may approve at once or veto; without a veto the activation proceeds after 10 minutes. It works at night and turns the notification into a real control.
- **Plan approvals:** break-glass never satisfies or overrides an approval requirement (keep the code); a plan under a grant still needs its approvals, with OD-9 self-approval.
- **Several targets:** one activation names 1 to 5 targets explicitly (no cluster wildcard; the dialog can preselect a cluster's targets) and creates one frozen grant per target, linked by `activation_id`.

### 8.5 Use, expiry and revocation semantics

| State of work under the grant | Revoked | Expired | Used up |
|---|---|---|---|
| Plan `active` | invalidated in the revoke transaction (`plan.invalidated`, reason `break_glass_revoked`) | invalidated by the worker within a minute (`breakglass.expired`, `plans_invalidated`) | cannot be accepted (as today) |
| Operation `awaiting_approval` | canceled in the revoke transaction, nothing ran (`BREAK_GLASS_GRANT_ENDED`) | dispatch refuses: fails, nothing ran | runs (its use was counted) |
| Operation `queued` | same | same | runs |
| Operation `running`, several migrations | current transaction finishes; the next migration does not start (E27 hook) | same | runs |
| Operation `running`, single transaction | not interrupted (partial state risk) | not interrupted | runs |

Implementation point: one check in the dispatch admission (`packages/application/src/dispatch.ts`): a plan carrying `breakGlass` needs its grant not revoked and `now < expires_at` (DB clock); it returns a binding `break_glass`, mapped by the driver (`driver.ts:210-228`) and by `#authorityRevoked` (`kind.ts:461-467`, extended beyond `authorization`) to `BREAK_GLASS_GRANT_ENDED`. Because the admission runs at dispatch, at execution start and before each further migration, this one change covers all rows above. Races: revocation and use both update the grant row, so they serialize; revocation then sees and stops any operation accepted before it committed.

Further use rules: a `break_glass` requirement is met only with the activator's fresh proof (Web App ≤ 300 s or a CLI step-up) in `requirementMet` (`apply.ts:139-157`); the use requires the activator to still hold `breakglass.activate` on the target. Identity disable, erase, owner-role removal and "sign out everywhere" revoke the person's grants (`kind: system`) in the same transaction.

### 8.6 Scope and risk tiers

| Rule | Tier | Max duration | Default and max uses |
|---|---|---|---|
| `migration.staging-verify-digest` | elevated | 120 min | 1 / 10 |
| `migration.staging-evidence`, `migration.dependencies-verified`, `connections.replication-protect` | high | 60 min | 1 / 5 |
| `migration.destructive-backup` | critical | 30 min | 1 / 3 |

The grant's tier is the highest of its rules. Degraded notification mode caps any tier at 30 minutes and 3 uses. A rule is a policy property (`Rule.breakGlassRisk` in `packages/policy`), not data. Activation refuses rules that cannot apply to the target (all `prodOnly` rules on a nonprod target) and rules no plan kind can carry. Reach: add `breakGlassGrantId` to rollback, resume and connection plan requests, the same planner check.

### 8.7 Abuse controls (activation rules, parameters only stricter for non-owners)

| Rule (`appliesTo: breakglass.activate`) | Default `[PROPOSED]` | Refusal |
|---|---|---|
| `breakglass.one-active` | one active grant per identity and target | `BREAK_GLASS_ALREADY_ACTIVE` (names it; revoke or use it) |
| `breakglass.rate` | 4 activations per identity per 24 h; 6 h cumulative grant time per target per 24 h | `BREAK_GLASS_LIMIT_REACHED`; with a second owner: co-sign required; single owner: allowed once more with `exceeds_cap` and immediate escalation |
| `breakglass.review-backlog` | no overdue review of the activator's own grants | `BREAK_GLASS_REVIEW_OVERDUE` (lists them) |
| `breakglass.notification-minimum` | one enabled external channel; `degraded_acknowledged` only if the owner allows it | `BREAK_GLASS_NOTIFICATION_DEGRADED` (channel states; remediation) |
| Idempotency | `Idempotency-Key` honored (C-12) | `IDEMPOTENCY_KEY_REUSED` |

Every refusal of an activation is audited (`breakglass.activation_refused`), not only authorization denials.

### 8.8 Review queue and escalation

Worker task `breakglass.lifecycle` (every minute): writes `breakglass.expired` once per grant, invalidates its active plans, moves review states (`due` at grant end, `overdue` after 7 days, `incident-model.md:119`), retries deliveries (1, 2, 5, 10, 30, 60 min, then hourly; `abandoned` after 72 h with a finding), escalates an activation no other owner acknowledged within 15 minutes to all owners and admins, and re-notifies overdue reviews daily. The review shows a checklist built from data: operations under the grant with outcomes, the E16 finding of the target (staging catch-up), deliveries and acknowledgements, revocation.

### 8.9 Interfaces

**REST (additive, `packages/contracts`, then `bun run generate`).** Extend the activate body with optional `incidentRef`, `basedOnPlanId`, `acknowledgeDegradedNotification`; new: `POST /break-glass-activations` (1 to 5 targets), `GET /break-glass-grants/{grant}` (detail and timeline: plans, uses with operations and outcomes, deliveries, revocation, review), `POST /break-glass-grants/{grant}/revoke` (`{ reason }`), `POST /break-glass-grants/revoke-all`, `GET /me/break-glass-grants`, `GET /notifications`, `POST /notifications/{id}/acknowledge`, channel management through planned operations, and a `breakGlass` summary (active count, until) on target reads. Optional: `POST /break-glass-requests/{id}/approve|veto` (OD-75).

**Actions.** `breakglass.revoke_own` (permission `breakglass.activate`, human, no re-auth: reducing privilege must never be blocked), `breakglass.revoke` (`policy.manage`, admins included), `breakglass.read` (`policy.manage`), `notifications.read` and `.acknowledge` (own, human session). The permission catalog is unchanged.

**Errors (new codes, no widening of existing enums).** `BREAK_GLASS_GRANT_ENDED` (details: `grantId`, `state`), `BREAK_GLASS_ALREADY_ACTIVE`, `BREAK_GLASS_LIMIT_REACHED`, `BREAK_GLASS_REVIEW_OVERDUE`, `BREAK_GLASS_NOTIFICATION_DEGRADED`, `BREAK_GLASS_REVIEW_NOT_INDEPENDENT`, `BREAK_GLASS_RULE_NOT_APPLICABLE`; remediation on `BREAK_GLASS_REQUIRED`: "only a person can activate break-glass, in the Web App".

**Audit (open action set, `ac1` unchanged).** `breakglass.activated` (now with `activationId`, `incidentRef`, `riskTier`, `notificationMode`, `decision`, and `reasonSha256` plus `reasonLength` in `changes`; the top-level `reason` field verbatim only up to its 1,000-char limit, `audit.ts:158-161`), `breakglass.activation_refused`, `breakglass.requested`, `breakglass.request_decided`, `breakglass.planned` (plan under grant), `breakglass.used` (as today), `breakglass.revoked`, `breakglass.expired`, `breakglass.operation_stopped`, `breakglass.review_overdue`, `breakglass.escalated`, `breakglass.reviewed`, `notification.acknowledged`, `notification.delivery_abandoned`.

**Web App.** (1) Activation dialog from a denied plan's policy block ("Break-glass can override: …"), the target page and `/settings/break-glass`: targets, rules with tier and what each protects (preselected from the plan), incident reference, reason with counter and personal-data warning (never prefilled from plan or agent text), duration and uses within the tier caps, a channel status panel with the degraded acknowledgement when needed, typed target path for production, then passkey/TOTP. (2) App-wide banner: for the activator ("active on X until T, n of m uses", Revoke), for every owner and admin ("break-glass active", Acknowledge, "reviews overdue"), and on the target's pages for anyone who can read it. (3) Grants list with revoke, filters for due and overdue, a detail timeline. (4) Review with the checklist and the independence indicator. (5) Notification inbox. (6) "Re-plan under my grant" on an agent's or own denied plan (same bundles, new human plan).

**CLI.** `exponetdb break-glass activate|list|show|revoke` (activation and revoke through step-up, confirmed in the browser), `migration plan|rollback|resume --break-glass` (exit code for `BREAK_GLASS_*` as today, `apps/cli/src/cli/exit.ts:42-43`).

**MCP.** Agents never activate or use a grant: a human-granted, agent-usable grant is rejected. The grant binds rules and target, not content, so a prompt-injected agent could spend it on any change; binding it to a plan hash makes it a human-approved plan, which the "re-plan under my grant" flow already gives without new risk. Agents see: `overridableByBreakGlass` per rule (exists), the new remediation, a `breakGlass` hint on denied plans (`possible`, `rules`, a Web App URL for the human), and the active-grant summary on `target_get`, never the reason. Tool inputs stay free of `breakGlass*` (`tools.ts:923`).

### 8.10 When the Control Plane itself is down

Break-glass stays an in-product mechanism and never weakens the audit invariant. With the Control Store or the audit chain down, the incident model's out-of-band path applies (`incident-model.md:31-38`). New `[PROPOSED]`: after recovery, an owner records an **out-of-band declaration** (incident reference, targets, time window, what was done) that enters the same review queue and links the `drift.accept` or `ledger.reconcile` plans that bring the record back in line.

## 9. Tests that must exist

| Area | Test (real PostgreSQL where the database decides) |
|---|---|
| State machine | every transition and refusal of §8.4, DB guards: no revoke without a revocation row, no second revocation, review only when ended and nothing pending, request states forward-only |
| Use counting | N parallel acceptances under `max_uses = k`: exactly k operations, k `breakglass.uses` rows, k `breakglass.used` events |
| Expiry | DB clock past `expires_at`: planning, acceptance and dispatch refuse; worker writes `breakglass.expired` once and invalidates plans; an operation awaiting approval fails without running |
| Revocation races | revoke against accept (both orders), revoke during a multi-migration run (the next migration does not start), revoke-all, system revocation on disable, role removal and sign-out-everywhere |
| Fresh proof | apply under a grant refused without proof ≤ 300 s; CLI step-up path |
| Reason | 20, 256, 257, 1,000, 1,001, 2,000 characters: activation succeeds and the audit binds the digest (regression for BG-5) |
| Idempotency | retried activation with the same key returns the same grant; another body is `IDEMPOTENCY_KEY_REUSED` |
| Dependency failures | channel down (activation succeeds, retries, escalation); no channel (refused, or degraded with acknowledgement and caps); audit write failure (no grant, `CONTROL_PLANE_DEGRADED`); worker stopped (grant and in-product notification exist, deliveries resume); evidence target down (override of `unknown`) |
| Abuse limits | one-active, rate, cumulative time, overdue-review gate, independent review |
| Reach | rollback, resume and connection plans under a grant; rules that cannot apply refused |
| Agents | MCP cannot pass a grant, cannot read reasons; hint and remediation present; adversarial suite extended |
| UI | activation dialog, banners, revoke, review checklist, truthful failed reads |

## 10. Owner decisions needed (numbers provisional; assign them in `../decisions.md`)

| Proposed | Question | Recommendation |
|---|---|---|
| OD-74 | May break-glass activate with no external channel configured (acknowledged degraded mode, §8.2 (e))? | Yes, with the caps and independent review; webhook first, email (OD-21) on the same outbox |
| OD-75 | Co-sign for `critical` grants with two or more owners: off, veto window, or required approval? | Veto window of 10 minutes |
| OD-76 | Confirm the code's overridable set and correct the documents (§5) | Confirm; never approvals |
| OD-77 | Numeric defaults of §8.6 and §8.7 | As proposed |
| OD-21 | Email provider | Independent of break-glass once OD-74 is decided |

## 11. Suggested phasing

1. **P0/P1 without an owner decision:** BG-5 fix; revocation (self, owner, admin, system) with the `breakglass.revocations` table; the dispatch and E27 grant check; fresh proof at use; idempotency; expiry worker and events; app-wide active-grant banner; refusal audit; documentation drift fixed.
2. **Notification outbox:** `notify` schema, inbox, acknowledgements, retries, escalation, webhook channel; activation becomes possible with a webhook (and degraded mode after OD-74).
3. **Professional features:** activation dialog, incident reference, multi-target, risk tiers, limits, review deadlines and independent review, detail timeline, CLI commands, rollback, resume and connection reach, agent hints.
4. **After decisions:** co-sign veto window (OD-75), out-of-band declaration.

## 12. What was executed in this session

| Command or check | Result |
|---|---|
| `bun run --cwd apps/server vitest run --config vitest.integration.config.ts test/http-breakglass.int.test.ts` | 13 of 13 passed `[EXECUTED]` |
| Same config, `test/http-migrations.int.test.ts` (whole file; the break-glass block depends on its setup) | 25 of 25 passed, including "break-glass over REST" (4) `[EXECUTED]` |
| `bun run --cwd packages/policy vitest run test/engine.test.ts test/migration-rules.test.ts test/connection-rules.test.ts` | 56 of 56 passed `[EXECUTED]` |
| `bun run --cwd packages/contracts vitest run test/breakglass-review.test.ts test/errors.test.ts` | 21 of 21 passed `[EXECUTED]` |
| `AuditEventInputSchema.safeParse` of the activation event with reasons of 20, 256, 257 and 2,000 characters (a script in the session scratchpad, not in the repository) | valid, valid, **invalid** (`changes.reason`), **invalid** `[EXECUTED]`; the HTTP 500 is `[INFERRED]` from `writer.ts:101-103` and `request.ts:205-230` |

Nothing was run against a real host, and no ExponetDB or Coolify MCP tool was used.
