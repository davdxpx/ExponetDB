# Workstream AGT report: agent and MCP experience

| | |
|---|---|
| Status | Done on branch `feat/maturation-agent-experience` (not merged; the orchestrating session integrates) |
| Date | 2026-12-05 |
| Input | [`../discovery/agent-experience.md`](../discovery/agent-experience.md) |
| Accepts | nothing: every decision below is provisional for the owner ([`../decisions.md`](../decisions.md)) |

Labels as in [`../README.md`](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**, **NOT EXECUTED**.

## 1. Commits

| Commit | What |
|---|---|
| `70aa0d3` | feat(agent): one next-step structure on refusals and operations (scope items 1, 2, 4, 7) |
| `2f86c19` | feat(mcp): orientation tools and the agent bundle path (items 3, 5) |
| `fdfcaa7` | docs(mcp): recovery path, idempotency keys and resolution in descriptions and instructions (item 6) |
| last commit | fix(agent): VC-056-safe body cast, explicit gates in the new use cases; this report |

## 2. What changed (IMPLEMENTED, TESTED LOCALLY)

1. **`Resolution`** `{kind, pollAfterSeconds?, reason?}` with kinds `retry`,
   `wait`, `replan`, `fix_input`, `ask_human`, `ask_admin`, `none`
   (`packages/contracts/src/resolution.ts`). Designed once, used on refusals
   (`ToolError`, `Problem`) and on `OperationView.resolution` and
   `PlanExplanation.resolution`. Doc: `error-model.md` §3.1,
   `operations-engine.md` §13.
2. **Error catalog:** all 136 codes have a resolution class and exactly one
   remediation (`error-guidance.ts`, `satisfies Record<ErrorCode, …>`: a new
   code without guidance does not compile; `test/error-guidance.test.ts`
   checks completeness, one source, no secret-like text, retryable ⇒
   retry/wait). The `errors.ts` entries are unchanged; the guidance is a
   separate map, to keep parallel edits of `errors.ts` conflict-free.
3. **`PERMISSION_DENIED` details** `{action, reason, permission?, subjectKind?}`
   attached in the application (`denials.ts`) only to a non-concealed
   denial at `#admit`/`#authorize`. Concealment rule written down in
   `error-model.md` §4.1: only public catalog facts and the class of the
   caller's own refusal, never the subject, a binding or another identity.
4. **Lifecycle:** `approval` (`pending|approved|rejected|expired|withdrawn`,
   `expiresAt` while pending), `blockedBy` (queued behind `needs_attention`
   → `person`, `needs_reconciliation` → `operator`), `resolution`;
   `nextAction` is `replan` (was `none`) after a rejected or expired approval;
   plans carry `operationId` over MCP; `operation_list` and
   `GET /operations` filter by `planId`; `operation_get` carries bounded
   `verificationResults` (5 runs × 10 failures, `object` untrusted).
5. **Tools (wave `M`, 30 → 37 served):** `whoami` (new read
   `credential.current.get`, `GET /me/credential`), `plan_explain`,
   `bundle_ingest`, `bundles_list` (new `GET /projects/{id}/bundles`),
   `migration_resume_plan`, `findings_list`, `drift_checks_list`
   (`tool-catalog.md` §10a; `ai-agent-safety.md` §7).
6. **Descriptions and server instructions:** recovery after a lost answer,
   `idempotencyKey` advice, own pending approvals, the 4-hour window, how
   to read `resolution`.

## 3. Decisions taken (provisional, for the owner)

| Id | Decision | Reason |
|---|---|---|
| AGT-1 | Agent bundle ingest is offered (`bundle_ingest`) | `migration.bundle.ingest` was already MCP-callable in the action registry and inline `migration_plan` already stores bundles; ingest stores untrusted content under the same validation, quota and audit, and plans nothing |
| AGT-2 | No verification-retry tool | Not a plan but a direct action; on production it would run `verify.sql` against production data without the approval `migration_verify` needs from an agent |
| AGT-3 | `whoami` needs `targets.read` (a new read action, not a new permission kind) | Avoids an engine change; every useful grant holds it; a missing scope answers `INSUFFICIENT_SCOPE` with the step-up |
| AGT-4 | Wave 7 tool-list budget raised 150 000 → 175 000 characters; whole served list newly bounded at 220 000 | The baseline stood at 148 023; the new operation fields alone needed ~10 000. Net coverage is stronger (the whole list had no bound) |
| AGT-5 | `PERMISSION_DENIED` details only after the concealment step, catalog facts only | Answers the discovery's open question without weakening existence concealment |
| AGT-6 | A nonprod-only grant is not offered the project tools (`bundle_ingest`, `bundles_list`) | Existing rule: a restricted grant never covers a project subject; such agents keep inline bundles. Changing it is an authorization decision (open for the owner) |

## 4. Tests

| Command | Result |
|---|---|
| `bun run typecheck` | 29/29 pass |
| `bun run check`, `verify:generated`, `boundaries`, `golden:check`, `golden:history origin/main`, `secrets` | pass (16 tool versions newly pinned, nothing released changed) |
| `packages/contracts` unit | 229 pass |
| `apps/server` unit | 218 pass |
| `bun run test` (turbo, `--continue`) | 28 of 29 packages pass; `@exponetdb/tokens` fails before any assertion because this container lacks the Playwright browser build it asks for (`chromium_headless_shell-1194`); no file of that package was changed |
| `tooling` unit (incl. the VC-056 guard against a bare `body::jsonb`, which caught the first version of the approval query) | 192 pass |
| `apps/server` integration (all 37 files incl. `mcp-adversarial`, `mcp-evals`, `mcp-replay`, new `mcp-lifecycle`, `mcp-agent-tools`) | 444 pass |
| New: rejected / expired / withdrawn approval, queued behind `needs_attention`, plan idempotency (`mcp-lifecycle.int.test.ts`) | pass |
| New: the seven tools over the real program (`mcp-agent-tools.int.test.ts`) | pass |

**Changed tests (deliberate, explained in each):** the internal-problem key
list gained `remediation`/`resolution`; `mcp.int` now expects `operationId`
on the MCP plan (it asserted the gap); `wave8` expects `listDriftChecks` to
be served by `drift_checks_list`; the served-wave allowlist and the Wave 6
route list gained `M` and `listBundles`; the text-free tool list gained the
new text-free tools; catalog digests and replay transcripts re-recorded
(additive answer changes). No test was skipped or disabled.

**NOT EXECUTED:** conformance, lab, `mcp-approval.e2e`, model evals
(`mcp-evals.model`), CI.

## 5. Open for the owner / follow-ups

- Pre-flight without a stored plan (`plan_preview`, discovery G4/P1-5) and
  named autonomy profiles (P2-11): not built; they need an owner decision.
- AGT-6: whether a nonprod-only grant may ingest into a project.
- `migration_plan` replay with an idempotency key does not yet return the
  plan's `operationId` when it was applied meanwhile (`plan_get` does).
- Shared files touched minimally (appended): `errors.ts` (one details
  schema), `actions.ts` (one action), `routes.ts` (`AGENT_ROUTES`, `planId`
  query), `application.ts`, `api.ts`. A code added to `ERRORS` by another
  workstream needs an `ERROR_GUIDANCE` entry (the type check says so).

## 6. Follow-up after the CI hand-over and UXT-5 (2026-12-05)

Integration branch `xolo/eloquent-archimedes-17t124` merged in (no conflict).
IMPLEMENTED, TESTED LOCALLY:

| Input | Change |
|---|---|
| CI: misleading `DATA_READ_NOT_PERMITTED` text for OD-68 (b) | Guidance by `details.reason` (`byReason`): `target_memory_unlimited` → `ask_admin`, remediation names `exponetdb cluster declare-memory-limit`; without a reason it stays the `data.read` rule's text (contract test, `mcp-data.int`) |
| UXT-5 F1 bundle format | The authoring-guide resource has a complete minimal `migration_plan` call and explains the execution role alias (`packages/migrations/test/guide-example.test.ts` validates it with the shared validator) |
| UXT-5 F2 denied plan | Second line of the result text: `Blocked by: <rule ids>. Resolution fix_input: …`; a `require` plan names its requirements and rules. Stays a result (a denied plan is stored for explanation) |
| UXT-5 F5 async failure | `OperationView.failure` `{code, message, remediation, changedBindings}` (a plan that went stale in the queue says what changed) |
| UXT-5 F6 lost plan id | `plan_list` (over `GET /plans`, slim items: no change or rule texts) |
| UXT-5 F11 repeated withdraw | Withdrawing again what its creator withdrew returns the plan (no audit write) instead of `PLAN_STALE` |
| UXT-5 F12, item 10 | already covered: remediation on every code, `whoami` |

Tests: `bun run typecheck` 29/29; check, boundaries, verify:generated, golden
check/history (17 newly pinned tool versions), secrets pass; contracts 230,
server unit 218, server integration 37 files / 447 pass (new cases in
`mcp-lifecycle.int`); turbo test 28/29 (tokens: missing browser, as before).
The whole-list budget (220 000) holds after shortening the wave M
descriptions.

**Not done, for the owner or other workstreams:** a project-defaults read
(the execution role aliases; F1 says agents cannot learn them; `migration_lint`
is offered only to grants covering both tiers, AGT-6), `migration_status`
listing every known bundle as `pending` (F9, migrations engine), a client
filter and `clientId` on operations (F7), `schema_diff` argument shape (F13),
`target_get` ledger null (F15), plan-time approver and self-approval facts
(F10, approval workstream).

## 7. Review REV-AGT and the remaining UXT-5 items (2026-12-05)

`origin/main` (#79) was already contained. Every finding of
[REV-AGT](../reviews/REV-AGT.md) and every open UXT-5 item the orchestrator
listed, with its resolution:

| Finding | Resolution | Where | Test |
|---|---|---|---|
| REV P1-1 whoami refuses project-scoped people | `credential.current.get` passes the engine's admission (permission at any scope) instead of installation scope | `application.ts` `currentCredential` | `mcp-agent-tools.int` (project-bound developer, MCP and REST) |
| REV P2-1 PERMISSION_DENIED always ask_admin | `byReason`: `human_only`, `client_kind`, `grant_restriction` → `ask_human`; `tier_unknown` → `ask_admin`; `role` keeps `ask_admin` | `error-guidance.ts` | `error-guidance.test` |
| REV P2-2 missing unit tests, weak assertions | unit tests for `explainedDenial`, `approvalOf`, `nextActionOf` (canceled), `resolutionOfOperation`, `failureOf`, `explainPlan`, `withVerificationResults`; real production plan for the cross-tier case; exact resume code (`NOT_FOUND`) | `packages/application/test/agent-views.test.ts`, `apps/server/test/mcp-verification-results.test.ts`, `mcp-agent-tools.int` | as named |
| REV P2-3 classes contradicting remediation or `retryable` | `MIGRATION_DEPENDENCY_UNVERIFIED`, `MIGRATION_INCOMPLETE`, `NODE_OBSERVATION_STALE`, `MAINTENANCE_WINDOW_REQUIRED` → `replan`; `OPERATION_CONFLICT`, `AUDIT_CLOCK_SKEW` → `retry`; `TOKEN_EXPIRED` → `fix_input`; `APPROVAL_COOLING_PERIOD`, `CLIENT_METADATA_INVALID` keep `retry` with corrected text | `error-guidance.ts` | `retryable ⇔ kind ∈ {retry, wait}` for every code and reason, no whitelist; no "repeat" in a `wait` |
| REV P3-1 consent-widening wording | "Report it to your human; a wider consent is their decision, and only if the task needs it" | `error-guidance.ts` | — |
| REV P3-2 plan_explain `none` for "apply now" | kept `none` (nothing blocks); the reason says "Apply it with plan_apply", documented | `views.ts`, tool-catalog §10a | `agent-views.test` |
| REV P3-3 tool-list headroom | shared descriptions shortened; `plan_list` items slim; served list 208 484 / 220 000 (5.2 %), Wave 7 147 825; cap not raised | contracts | `mcp-tools.test` |
| REV P3-4 duplicate window SQL, summary on every tool, bundle cursor, nextAction change | `approvalWindowStart()` shared by the expiry job and the read; summary only on `operation_get`; malformed cursor `VALIDATION_FAILED`; the `nextAction` change is stated here and in resources.md | `approval-window.ts`, `registry.ts`, `migrations.ts` | operations integration, unit |
| UXT-5 F1 bundle format undiscoverable | `migration_validate` (target-scoped, so restricted grants may use it): execution role aliases and every lint finding at once; the guide has a validated minimal bundle | new route `POST /targets/{id}/migrations/validate` | `mcp-agent-tools.int`, `guide-example.test` |
| UXT-5 F2 denied plan as a success | the creating tool answers `PLAN_DENIED` with `planId`, `details.rules`, `fix_input`; blockers on line 2 | `registry.ts` | `mcp-plans.int`, `mcp-lifecycle.int` |
| UXT-5 F5 failed operation without reason | `failure {code, message, remediation, changedBindings}` | `views.ts` | `mcp-lifecycle.int` |
| UXT-5 F6 lost plan id | `plan_list` | `tools.ts` | `mcp-lifecycle.int` |
| UXT-5 F7 clients indistinguishable | `clientId` on operations, `client` filter (MCP and REST) | `views.ts`, `application.ts` | `mcp-agent-tools.int` |
| UXT-5 F9 every bundle pending | `pending[].planned` | `migrations-engine/reads.ts` | `mcp-agent-tools.int` |
| UXT-5 F10 approval facts at plan time | `selfApproval`, `applyBefore`, `approvalWindowSeconds` on the approval requirement of `plan_explain` | `application.ts`, `views.ts` | `agent-views.test`, `mcp-agent-tools.int` |
| UXT-5 F11 repeated withdraw | idempotent for the creator | `application.ts` | `mcp-lifecycle.int` |

Behavior changes to state in the pull request: `nextAction` of an operation
canceled by a rejected or expired approval is `replan` (was `none`);
`migration_plan` and its siblings answer a denied plan as `PLAN_DENIED`
over MCP (REST unchanged); a repeated withdraw returns the plan. Still
open: who approves stays a permission, not people (no identities listed);
`migration_lint` itself stays project-scoped (AGT-6); F13 and F15 are outside
this workstream.

Tests at this head: typecheck, check, boundaries, verify:generated, golden
check and history, secrets; contracts 231, application 90, server unit 221,
server integration 37 files / 451, all pass.

## 8. Re-review addendum R-1 to R-7 (2026-12-05)

`origin/main` (the release train, #80) merged in without conflict.

| Finding | Resolution |
|---|---|
| R-1 `plan_list` `actor: self` covers the whole identity | new `client` filter (MCP `plan_list`, REST `GET /plans?client=`); the description says exactly what `self` covers (every client and the Web App) and how to narrow to one client |
| R-2 guide says no tool lists aliases | the guide names `migration_validate` for the aliases and for the lint |
| R-3 descriptions cut too far | the `nextAction` values are back in the schema the agent reads (one line); served list 210 076 / 220 000 |
| R-4 `migration_validate` vs AGT-6 | recorded as decision **AGT-7** in [`decisions.md`](../decisions.md), owner check **yes** |
| R-5 planned ids from expired plans | the planned query counts an active plan only before its `expires_at` |
| R-6 withdrawn plan text "Apply it with plan_apply" | the plan line says "It is <state> and can no longer be applied" for anything not active |
| R-7 lint messages | `LintFinding.message` is untrusted; `migration_lint` and `migration_validate` are open-world and say so |

## 9. Round 2 (2026-12-06)

The branch was fast-forwarded to `origin/main` (`694e65c9`, after #82). Every tool
whose definition changed is one `toolVersion` above main's pins; MIG and APR re-pin
above main again at merge time.

| Finding | Resolution |
|---|---|
| F13 `schema_diff` answered `invalid_union` | each side takes a bare target (`tgt_` id or path), `{target}` or `{fingerprint}`; a wrong shape is `VALIDATION_FAILED` naming the three shapes; the description says the diff reads left to right (added exists only on right) with an example |
| F14 annotations | `readOnlyHint` is true exactly for a read that records nothing (`recordsHistory`): `advisors_run` stores a findings run and is no longer read-only; `openWorldHint` is true exactly when the output has untrusted fields (`plan_explain` now does); a contract test checks both rules for every tool; the Claude Code allow-list drops `advisors_run`. OD-57 is not decided by this |
| F4 hidden target | the `TARGET_NOT_FOUND` remediation names `whoami` (the consent's tiers and targets) and stays the same text as for an unknown target, so nothing is revealed |
| F8 who acted | `actor.agent` on plans and operations: `false` only for a person through the Web App or the CLI; the field is optional in `ActorSchema`, which APR's approval views share, so they can fill it too |
| F16 list size | `operation_list` items carry no `migrations`/`verifications`; `operation_get` has them |
| N5 cancel of a finished operation | `OPERATION_NOT_CANCELABLE` guides by `details.state` (already canceled, succeeded, failed: nothing to cancel, resolution `none`) |
| N6 self-cancel text | a requester's own cancel says so; no approval-rejection text |
| N9 lint denial | `plan_explain.findings`: the blocking lint findings (migration, rule, message, remediation; untrusted; at most 20) |
| N11 expired plan read as active | the plan read and the `plan_list` state filter treat an active plan past `expiresAt` as `expired` |

Tests: `apps/server/test/mcp-agent-tools.int.test.ts` "UXT-5 round 2" (both protocol eras for
`schema_diff` and `tools/list`), `packages/contracts/test/interfaces.test.ts` (annotation rules),
`packages/contracts/test/error-guidance.test.ts` (N5). Replay transcripts re-recorded.

Shared contract changes (additive): `ActorSchema.agent` (also read by APR's approval views) and
`PlanExplanation.findings`. The served tool list is 213 322 of 220 000 characters (about 3 %
headroom); further growth of operation schemas needs trimming or an owner decision on the cap.

## 10. Review REV-AGT round 2 (2026-12-06)

| Finding | Resolution |
|---|---|
| P2-1 requester-cancel text on executor aborts | the "Canceled by its requester … nothing ran" text is given only when the state is `canceled` and the cancel event names the requester (`canceledBy` = the operation's actor). `OPERATION_CANCELLED` written by the executor after a lost lease gets a text by its apply outcome: nothing applied (plan again), partially applied (resume with `migration_resume_plan` or reconcile; nothing was rolled back), applied (check with `migration_verify` or fix forward), unknown (a person inspects and reconciles). APR's `failure.reason` variant is kept apart; at APR's merge one implementation stays, and this one is right in every state |
| P3-2 `sql_cancel` read-only | kept, and documented as a rule in `tool-catalog.md`: it ends only the caller's own read and changes no data or record |
| P3-3 hints | `migration_verify` is no longer `idempotentHint` (a call without a key is a new operation); `operation_cancel` and `plan_withdraw` stay non-destructive by the documented rule (destructive = changes a target database) |
| P3-5 `operation_list` row | updated |

Follow-ups (not done here):

- **P3-1** `recordsHistory` is set by hand on the tool contract; a future read that
  records history without the flag would pass the annotation test. Proposal: an
  action-level marker (`recordsHistory` on the action catalog) that the use case's
  write path asserts, so the flag cannot drift from the code.
- **P3-4** the Web App approvals page warns on `actorClient === 'mcp'`
  (`apps/web/src/features/approvals/approvals-page.tsx`); it should key on
  `actor.agent`, so a REST API-key or service request gets the same note. Web
  workstream, after WEB-1; AGT does not edit `apps/web`.
