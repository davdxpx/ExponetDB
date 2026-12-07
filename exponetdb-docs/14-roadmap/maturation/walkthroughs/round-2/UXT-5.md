# UXT-5, round 2: an AI agent takes a schema change to production through MCP

Walkthrough of the maturation initiative, round 2. Persona: an autonomous
software-engineering agent that gets a schema change into production for its
human using only `/mcp`. Lab: `tooling/dev/walkthrough` at `main`
`694e65c9` (everything merged up to #93), people `developer` (staging only),
`owner` (the agent with production rights) and `admin` (the human in the Web
App). Date: 2026-12-06. Round-1 report: [`../UXT-5.md`](../UXT-5.md).
Call log: [`UXT-5/calls.md`](./UXT-5/calls.md) (condensed). Screenshots:
`UXT-5/` (1440x900; `op-approved-2x.png`, `break-glass.png` at scale 2 where
taken).

**Labels.** EXECUTED = run against the lab, response seen. INFERRED = concluded
from responses, not run. NOT EXECUTED = not run (reason given).

## 1. Summary

**What works now (all EXECUTED).** The round-1 blocker is gone: my session did
not refuse `plan_apply` on `demo/app/production` this time, so the whole
promotion ran end to end: author, validate, plan and apply on staging
(applied, verified), plan on production (`require`), apply
(`awaiting_approval`, `approvalUrl`), a human approving in the Web App,
continue, verified. Also executed: a human rejecting (the agent sees
`approval.outcome: rejected`, `nextAction: replan`), `operation_cancel` while
awaiting approval, a plan going stale (now named: `changedBindings` of ledger
and fingerprint, or `state: invalidated`), an agent killed after apply and a
new session with a new grant finding its operation and `approvalUrl` again,
production data read refused with a next step, self-approval by the same person
in the Web App. The agent can learn everything it needs from `/mcp` alone: the
`migration-authoring` guide with a validated example, the manifest schema
resource, `whoami`, `migration_validate` (role aliases plus every lint finding
at once), `plan_explain` (who approves, window, `applyBefore`), `plan_list`,
`operation_list` with `client` and `planId` filters.

**What still hurts.** (1) `migration_validate` accepts an unknown execution
role alias with no finding while the plan is then denied for it (N1, P2), so
the "validate before you plan" step does not cover the first thing that went
wrong in round 1. (2) The human's rejection carries no reason, while the agent
is told to "ask your human why" (N2, P2). (3) The Approvals list shows two
different production changes as identical cards (N3, P2). (4) Two unrelated
bundles that both touch one table, both already applied on staging, cannot be
promoted together, and the lint's fix ("add a `dependsOn` edge") is impossible
for an applied bundle (N4, P2). (5) Several texts are wrong or thin for the state they appear in (N5, N6, N9, N11, P3). (6) `schema_diff` still says
`invalid_union: Invalid input` (round-1 F13).

Counts: round 1 had 16 findings: **10 fixed (one with a residual), 1 no longer applicable, 3 partly fixed, 2 not fixed**
(section 2). Round 2 reports **0 P0, 0 P1, 4 P2, 7 P3** new findings
(section 3).

## 2. Round-1 findings

| # | Round-1 finding | Status | Evidence |
|---|---|---|---|
| F1 | P1, bundle format cannot be learned through MCP | **Fixed** | Resources `exponetdb://guides/migration-authoring` (a complete minimal `migration_plan` call with the role alias explained), `exponetdb://schemas/migration-manifest/v1`, `exponetdb://guides/error-codes`. `migration_validate {target}` returns `executionRoleAliases: ["migrator"]`; with a bundle it returns every lint finding at once (calls 5 and 11). The guide's example worked after replacing the names (first plan on first try). A manifest error now points to the schema resource (call 12: five missing fields in one answer, remediation names the resource). Residual: N1. |
| F2 | P1, a denied plan is a successful result | **Fixed** | `migration_plan` answers `PLAN_DENIED` (isError true), `resolution: fix_input`, `planId`, `details.rules`, and line 2 "Blocked by: migration.execution-role, migration.lint-errors" (call 14). `plan_explain` lists `denials` with remediation. Residual: N7 (the explanation names the rule, not the finding). |
| F3 | P1, production apply blocked by the tester's classifier | **No longer applicable** | `plan_apply` on `demo/app/production` ran (op `op_01M963B6JYDEPR1HBR2N6R0SXZ`, `awaiting_approval`); no refusal from my session. |
| F4 | P2, a nonprod grant gets only `TARGET_NOT_FOUND` for production | **Partly fixed** | `whoami` shows `scopes`, `restrictions.tiers: ["nonprod"]`, `awaitingApproval` (call 1): the agent can now see that it has no prod tier. `TARGET_NOT_FOUND` itself is unchanged (still no tier hint in the error, by design); an agent has to think of calling `whoami`. |
| F5 | P2, asynchronous failure without reason | **Fixed** | A second plan made on the same staging ledger is now refused synchronously with `PLAN_STALE`, `changedBindings: state active to invalidated` (calls 86 and 92). A plan made before another change landed on production: `PLAN_STALE` with `changedBindings` of `ledger` (expected and actual hash) and `fingerprint` (call 95). A canceled operation carries `failure {code, message, remediation}`. I could not provoke a stale plan that fails inside the queue (the check now happens before queueing), so the asynchronous `failure.changedBindings` path is **not executed**. |
| F6 | P2, plans cannot be listed | **Fixed** | `plan_list {}` returns own plans with state, `operationId`, `approvals`. The instructions and `migration_plan` description now tell the agent to pass an `idempotencyKey`; replaying the same key returned the same plan (call 119). |
| F7 | P2, `actor: self` is the identity, not the client | **Fixed** | `operation_list {client}` filters by `clientId`; `clientId` is on every operation (calls 116, 117; an unknown client id returns an empty list). The agent still has to know its own client id: `whoami.client.clientId` gives it. |
| F8 | P2, actor `kind: human` next to a rule "not initiated by a person" | **Partly fixed** | The Web App now says "Created by a person via MCP (an AI agent)" and "An agent proposed this plan; it cannot approve it" (screenshot `01-approvals.png`). The API still reports `actor.kind: human, via: mcp`, so an agent reading only JSON sees the same two signals as in round 1. |
| F9 | P2, `migration_status` lists every known bundle as pending | **Fixed** | `pending[]` entries carry `planned` (true for a bundle with an active plan on this target; false for a bundle that is only known, e.g. `add-customer-tag` at 16:38). Plans past `expires_at` do not count. |
| F10 | P2, approval requirement does not say who approves or how it completes | **Fixed** | `plan_explain` requirement: `imposedBy`, `satisfiedBy: person`, `howToSatisfy`, `selfApproval`, `applyBefore`, `approvalWindowSeconds: 14400`; `plan_apply` returns `approvalUrl`, `approval {required, given, outcome, expiresAt}` and `resolution.reason` with the deadline. Residual: the Web App list does not show the deadline (N3). |
| F11 | P3, repeated withdraw gives a false failure | **Fixed** | `plan_withdraw` twice returns `state: withdrawn` both times (calls 89, 90). Applying a withdrawn plan is still `PLAN_STALE` ("state active to withdrawn", remediation "Create a new plan"): the word is imprecise but the details are exact. |
| F12 | P3, remediation missing on several codes | **Fixed** (two texts wrong for their state: N5, N6) | Every refusal I provoked has a remediation and a `resolution.kind`: `PLAN_ALREADY_USED` now explains `plan_apply` with the same id or `operation_list {planId}`; `IDEMPOTENCY_KEY_REUSED`, `MIGRATION_MANIFEST_INVALID`, `OPERATION_NOT_CANCELABLE` have text. Two texts are wrong for the state (N5). `QUERY_CONSTRUCT_UNSUPPORTED` names the construct (`more than one statement`, `pg_sleep`). |
| F13 | P3, `schema_diff` argument shape | **Not fixed** | `{left: "demo/app/staging", right: "demo/app/production"}` still answers `invalid_union: "Invalid input"` at `/left` and `/right` without naming the branches (call 76); `{left: {target: ...}}` works. The direction words are still undefined in the description (staging as left shows staging-only columns under `removed`, call 120). |
| F14 | P3, annotations | **Not fixed** | `drift_check` is `readOnlyHint: false`, `advisors_run` `readOnlyHint: true`, `openWorldHint: true` for both; unchanged and harmless. |
| F15 | P3, `target_get` shows `ledger: null` | **Fixed** | `ledger {ledgerStateHash, appliedCount: 4, lastAppliedAt, source: cached, observedAt}` (call 115). |
| F16 | P3, large outputs | **Partly fixed** | `operation_list` with three items is 5.7 KB (round 1: about 5 KB), the plan answer 6.9 KB; the operation view gained fields (`approval`, `resolution`, `failure`). `plan_list` items are slim. `operation_get` has a `summary` only on completion. No size reduction for the lists an agent polls. |

## 3. New findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish.

| # | Sev | Finding | Reproduction | Expected | Actual | Evidence |
|---|---|---|---|---|---|---|
| N1 | P2 | `migration_validate` does not report an unknown execution role alias | As `developer`: `migration_validate` with the guide's bundle but `defaults.role: "app_migrator"` (the owner role seen in `schema_inspect`). Then `migration_plan` with the same bundle. | Validate returns a finding `execution_role` (the plan's lint has exactly this finding) and the valid aliases it already returns. | Validate: `findings: []`, `graph.valid: true`, with `executionRoleAliases: ["migrator"]` next to it. The plan then fails `PLAN_DENIED` for `migration.execution-role` and `migration.lint-errors` ("1 blocking finding: execution_role"). The agent has to compare the alias list itself. | calls 13, 14 |
| N2 | P2 | A rejection has no reason | As `admin` in the Web App, open an `awaiting_approval` operation and press Reject (screenshot `03-reject-dialog.png`): there is no reason field. Then as the agent `operation_get`. | The human can say why; the agent reads it (as data) and can fix the change. | `resolution.reason`: "A person rejected the approval ... Ask your human why before you plan the change again." The agent must ask in chat; nothing is stored. | `03-reject-dialog.png`, call 66 |
| N3 | P2 | Approvals list cards are indistinguishable | Two production operations awaiting approval (`add-order-note`, `add-customer-tag`); open `/approvals` as `admin`. | Each card names what changes (migration name or plan id) and when the approval expires. | Both cards read "migration.apply, Class high, Production, Target demo/app/production, Requested 1 min ago, Through MCP (an AI agent), 0 of 1 given". The only difference is the request time. The 4-hour expiry is on neither card. The human must open each plan. | `02-approvals-list.png` |
| N4 | P2 | Two bundles that touch one table, both applied on staging, cannot be promoted together; the fix named is impossible | Bundles `add-customer-vip` and `add-customer-tag` (both `ALTER TABLE public.customers ADD COLUMN`, no `dependsOn`), applied on staging one after the other. `migration_plan` on production with both ids. | A path forward that works for an applied bundle. | `PLAN_DENIED`, `parallel_object_overlap` on both: "also touches table public.customers, with no order between them", remediation "Add an explicit dependsOn edge between them before merging." An applied bundle's manifest cannot change (checksum), so this advice cannot be followed. What works (found by trying): plan and apply them one at a time. Also the plan_explain text for the rule is generic ("Read each finding in the plan analysis ... change.analysis.perMigration[].lint") and the finding text is only in `plan_get` (6 KB). | calls 96, 99 |
| N5 | P3 | Wrong remediation for a finished operation | `operation_cancel` on an operation already `canceled` or `succeeded`. | "It already finished (state canceled); nothing to cancel." | `OPERATION_NOT_CANCELABLE`: "A started operation is never interrupted. Observe it with operation_get until it finishes." That is wrong for `canceled` (it never started). | calls 58, 78 |
| N6 | P3 | The failure text of a self-canceled operation says someone rejected it | Agent cancels its own operation (`operation_cancel`), then reads `failure.remediation`. | "Canceled by you." | "The operation was canceled (by its requester, or an approver rejected it) ... ask your human why it was rejected." Also `resolution.kind: none` while `errorCode: OPERATION_CANCELLED`. | call 57 |
| N7 | P3 | Idempotency key is consumed by a refused plan | Plan with key `vip-1` where a tool-side error made the request fail (a malformed bundle I sent by mistake); the same key with a corrected bundle answers `IDEMPOTENCY_KEY_REUSED`, no plan was returned. | Either no key consumed on a refusal that stored no plan, or the refusal names the stored denied plan. | The key stays bound to the first request. Remediation says to use a new key, which works. | calls 33, 39 |
| N8 | P3 | Every `ADD COLUMN` on production is "Lock severity high" and so needs an approval | Plan production with `ALTER TABLE ... ADD COLUMN note text` (nullable, no default). | A statement-specific message (`ACCESS EXCLUSIVE`, metadata-only, short). | `migration.lock-risk` "Lock severity high." in both the plan and the Web App (the statement table does say `ACCESS EXCLUSIVE (severity High)`). Defensible and conservative; the rule message could say which statement and why. | `01-approvals.png` |
| N9 | P3 | `plan_explain` text for a denied plan names the rule but not the finding | `plan_explain` of a plan denied by `migration.lint-errors`. | The finding (`execution_role`, or `parallel_object_overlap` with its tables) in the explanation. | Rule message "The bundles have 2 blocking findings: parallel_object_overlap." only; the detail is two layers down in `plan_get`. Round 1's F2 asked for blockers on top; the rule id and category are there now, the sentence is not. | calls 14, 99 |
| N10 | P3 | The plan page does not say who approved | Approve a production operation in the Web App as `admin`, reload the plan. | "Approved by <person> at <time>". | "Approved." and "1 of 1 approval given"; the approver is not named on the page (the audit log has it, not checked). | `approve-2-after.png` |
| N11 | P3 | A plan past its expiry still reads `active` | Make a production plan, do not apply it, wait past `expiresAt` (15 min), `plan_get` / `plan_list`. | `state: expired`. | `state: active` with `expiresAt` in the past; only `plan_apply` says `PLAN_EXPIRED`. An agent that filters `plan_list` by `state: active` to find work will offer dead plans. | calls after the expiry (end of log) |

## 4. What happened, in order (EXECUTED)

1. `developer`: `whoami` (scopes, nonprod only), `tools/list` (31 tools),
   `targets_list` (staging only), resources list (guide, manifest schema,
   error codes), instructions text.
2. Authoring: read the guide, `schema_inspect`, `migration_status`,
   `migration_validate {target}` (aliases), then `migration_validate` with the
   bundle: no findings.
3. Bad manifest: `MIGRATION_MANIFEST_INVALID`, five fields in one answer,
   pointer to the schema resource. Unknown alias: validate says nothing, plan
   `PLAN_DENIED` (N1).
4. `migration_plan` on staging `active/allow`, `plan_apply` queued,
   `operation_get waitSeconds 20`: `succeeded, applied, verified`.
5. `developer` asks for production: `TARGET_NOT_FOUND` (F4).
6. `owner` with a prod consent: `migration_plan` by `migrationIds`, `require`,
   `plan_explain` (approver, `selfApproval: true`, 4 h window,
   `applyBefore`), `plan_apply`: `awaiting_approval`, `approvalUrl`.
7. `operation_cancel` on a second production operation: `canceled`, plan
   consumed, new plan accepted. Second cancel: N5.
8. `admin` in the Web App: Approvals list (N3), plan page, Reject dialog (N2),
   Approve dialog (type the target path, plan hash shown). Reject: agent sees
   `rejected`, `replan`. Approve: agent sees `succeeded, applied, verified`,
   `migration_status` of production lists the migration with `verification
   passed`.
9. Stale: second staging plan after the first applied: `PLAN_STALE
   (invalidated)`; old production plan after the ledger changed: `PLAN_STALE`
   with ledger and fingerprint hashes.
10. Two-bundle production plan denied (N4); promoted one at a time; the
    second approved by `owner` themself in the Web App (the same person as the
    agent's human: allowed, as `selfApproval: true` says; the page then says
    "Created by you via MCP (an AI agent)").
11. Interrupted: after `plan_apply` the agent's token was deleted and a new
    grant created; `whoami.awaitingApproval: 1`, `operation_list
    {state: awaiting_approval, actor: self}` returned the operation with its
    `approvalUrl` and expiry.
12. Production data: with `data.read:prod` in the consent, `sql_query` on
    production: `DATA_READ_NOT_PERMITTED`, `resolution: ask_human`, remediation
    names the rule and the alternative.
13. Plan expiry (production, 15 minutes, EXECUTED): a plan made at 16:40:35 and not applied; at 16:55:46 `plan_apply` answered `PLAN_EXPIRED`, `resolution: replan`, remediation "Create a new plan"; `migration_status` no longer counted it (`planned: false`). `plan_get` and `plan_list` still showed `state: active` (N11).

Refusals provoked (all with code, remediation, resolution): `QUERY_NOT_READ_ONLY`,
`QUERY_CONSTRUCT_UNSUPPORTED` (two statements; `pg_sleep`),
`MIGRATION_MANIFEST_INVALID`, `PLAN_DENIED` (two causes), `NOT_FOUND`,
`PLAN_NOT_FOUND`, `VALIDATION_FAILED` (`schema_diff`, bad ULID),
`PLAN_ALREADY_USED`, `OPERATION_NOT_CANCELABLE`, `IDEMPOTENCY_KEY_REUSED`,
`PLAN_STALE` (three kinds), `INSUFFICIENT_SCOPE` (`data.read:prod`),
`DATA_READ_NOT_PERMITTED`, `TARGET_NOT_FOUND`, `CAPABILITY_UNAVAILABLE`
(`query_stats`: extension missing on the lab target; the remediation says what
to do).

## 5. What I did not test, and why

- **Approval expiry (4 hours)**: not feasible in a session without changing
  product settings or waiting 4 hours. The approval window values are
  INFERRED from `approval.expiresAt` and `resolution.reason`.
- **A stale plan that fails inside the queue** (round-1 F5's original path):
  the check now runs before queueing, I could not reproduce the old shape.
- **`migration_lint`, `bundle_ingest`, `bundles_list`**: not offered to the
  nonprod-only `developer` grant (decision AGT-6, by design) and not exercised
  with a both-tier grant; I used inline bundles throughout.
- **Break-glass use**: the plan's rules were `overridableByBreakGlass: false`
  for `migration.agent-production` and `migration.lock-risk`, so there was
  nothing to activate; I only checked the Web App page `/settings/break-glass`
  (empty list, `break-glass.png`) as `admin`. MCP has no break-glass tool.
- **CLI as the persona**: not exercised; the persona uses only `/mcp`.
- **A node, backups, other products**: out of the persona's scope.
- Everything ran against the lab only (synthetic data, `@example.test`
  identities); no ExponetDB, Coolify, Supabase or REOSA connector was used.
