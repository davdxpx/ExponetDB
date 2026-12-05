# Agent experience audit (discovery)

| | |
|---|---|
| Status | Discovery output, analysis only; no code or existing document changed |
| Date | 2026-12-05 |
| Scope | MCP tools, contracts, errors, plan/apply lifecycle, approvals, autonomy policy |
| Method | Read of code and docs (cited file:line); tests **executed** (section 6); nothing run against real hosts, no ExponetDB or Coolify MCP tool used |

Marks: **[OBSERVED]** read in code or run here; **[INFERRED]** my reading, not run; **[GAP]**, **[DELIBERATE]**.

## 0. Summary

The MCP surface is more mature than most: 30 served tools (`MCP_TOOLS`, `packages/contracts/src/mcp/tools.ts:213-857`, none `planned`), plan/apply separation, sealed cursors, an approval round with URL elicitation, state-bound idempotency, a real policy catalog (`packages/policy/src/catalog/migrations.ts`). The gaps are not in safety; they are in **agent legibility**:

1. An agent cannot **ask what would happen before it plans** (which rules apply, whether production needs approval, whether staging evidence exists) except by creating a plan, which is a persisted record.
2. The **bundle path is half-open**: `migration_plan` accepts `migrationIds` "of bundles ingested earlier" (`tools.ts:493-523`, `architecture.md:98`) but no tool can ingest or list bundles, so for large bundles an agent has no path.
3. **90 of 136 error codes carry no `remediation`** (46 have one; `errors.ts`, `remediation:` count vs `group:` count). Plan-time refusals are better served by per-rule `policyRules[].remediation`, but call-time refusals (`PLAN_ALREADY_USED`, `PLAN_BINDING_ACTOR`, `PLAN_DENIED`, `APPROVAL_REQUIRED`, `BREAK_GLASS_REQUIRED`, `OPERATION_CONFLICT`, `OPERATION_NOT_RETRYABLE`, `TARGET_NOT_IN_GRANT`, `TIER_NOT_PERMITTED`, `STAGING_EVIDENCE_MISSING`) say what is wrong, not what to do.
4. **No introspection of the grant**: no `whoami`/grant tool; an agent learns its scopes only from the tool list, or from an empty `targets_list` note (`registry.ts:512-516`).
5. **Autonomy is modeled and enforced but fixed from the agent side**; "broader autonomy may be configurable" is possible only through REST policy plans by a person, and the agent cannot read the effective policy.

## 1. Tool coverage

### 1.1 Tool to REST map (all 30 served; `restOperationId` in each contract)

| Area | Tools (REST operation) |
|---|---|
| Inventory | `targets_list` (listTargets), `target_get` (getTarget), `target_health` (getTargetHealth) |
| Schema | `schema_inspect` (getSchemaObject/Overview), `schema_search` (searchSchema), `schema_diff` (createSchemaDiff), `drift_check` (runDriftCheck) |
| SQL read | `sql_query` (runQuery), `sql_explain` (explainQuery), `sql_cancel` (cancelQuery) |
| Migrations | `migration_lint`, `migration_status` (getTargetMigrations), `migration_plan` (planMigrations), `migration_rollback_plan` (planMigrationRollback), `migration_verify` (verifyMigration) |
| Plans/ops | `plan_get`, `plan_apply`, `plan_withdraw`, `operation_get`, `operation_list`, `operation_cancel` |
| Diagnostics | `sessions_list`, `locks_list`, `query_stats`, `table_stats`, `advisors_run` |
| Backups | `backups_list` (listClusterBackups) |
| Nodes | `nodes_list`, `node_status` |
| Audit | `audit_search` |

Resources: migration-authoring guide, manifest schema, error-codes guide, per-target summary (`tool-catalog.md` section 11). No prompts.

### 1.2 Deliberate exclusions [DELIBERATE]

`tool-catalog.md` section 12 and `MCP_FORBIDDEN_TOOL_NAMES/PREFIXES` (`tools.ts:873-917`), enforced by a contract test: writing SQL, one-step apply, approve, break-glass, credentials, registry/access writes, shell, `node_plan` (OD-29), restore execution, `confirm/force/dry_run/skip_*/override_*` parameters (`tools.ts:922`). Also by policy: `HUMAN_APPLY_REQUIRED` for `critical` plans (`application.ts:2576-2606`), `plans.approve` not MCP-grantable (`scopes.ts:60-73`).

### 1.3 Workflow gaps

| # | Workflow | Today | Verdict |
|---|---|---|---|
| G1 | Ingest/upload a bundle, then plan by `migrationIds` | REST `ingestBundles` (`routes.ts:2384`), `getBundle` only; `migration_plan` accepts `migrationIds` but nothing produces them via MCP; inline bundles capped at the 16 MiB tier | **Gap** (documented intent: "by the CLI or CI", `architecture.md:98`; so an agent without a shell cannot use it) |
| G2 | "What do I have waiting for approval?" | `approval.list` needs `plans.approve` (human). But `operation_list {state: awaiting_approval, actor: self}` works and returns `approvalUrl` | **Supported but undiscoverable**: not stated in any description |
| G3 | Why does this plan need approval / what would deny it | `plan_get` has `requirements`, `policyRules` (fail/unknown/warn only, `resources.ts:1408`), `approvals{required,given}`; no "which rule caused the approval requirement" mapping except by reading rule ids | Partial |
| G4 | Pre-flight without a plan ("would prod apply need approval, evidence, backup, window?") | None. `classifySql` (`routes.ts:1120`), `getPolicySettings`, `getSchemaFingerprint`, `scratch-check` are REST only | **Gap** |
| G5 | Staging evidence state of a checksum | Only inside a plan (`evidenceTargetId`, `routes` `migration.ts:365`) or `migration_status` | Partial; no "which target is the evidence target, what is missing" before planning |
| G6 | Drift: accept/resolve | `drift_check` runs; `drift.accept.plan` is "a person only" (`actions.ts:746`) | **Deliberate** (admin op). Reading findings (`listFindings`, `listTargetFindings`, drift-check history) is REST only: **Gap (read)** |
| G7 | Resume a partially applied non-transactional migration | `nextAction: resume` is returned (`views.ts:514-540`) but `planMigrationResume` (`routes.ts:2519`) has no tool | **Gap** (the agent is told `resume`, has no tool; should say "ask a person") |
| G8 | Retry verification of an operation in `needs_attention` | `operation.retry_verification` REST only; `migration_verify` is a new run, different semantics | Gap/ambiguity |
| G9 | Plan to operation mapping after interruption | `PlanView` has no operation id; `operation_list` has no `planId` filter. Same-actor re-`plan_apply` returns the operation (`accept.ts:196-199`), which works but is not stated as the recovery path | Gap (docs) |
| G10 | Whoami / grant scopes / tier / visible targets count | none (`/me`, `/me/grants` REST only) | **Gap** |
| G11 | Backups: run, restore plan | `backup.run`, `restore.plan` documented "no contract yet" (`tool-catalog.md` section 8) | Planned; `backups_list` only. Restore is human-only [DELIBERATE] |
| G12 | Health history, findings summary, fleet | REST only | Low value for agents |
| G13 | Project discovery for `migration_lint` (needs `project` path or `prj_`) | `targets_list` returns a path containing `<product>/<project>`, so derivable | OK, but not stated |
| G14 | Session cancel/terminate | REST only until Wave 9 plan | Planned |

## 2. Schema clarity

Good: `z.strictObject` everywhere (unknown fields refused), `target` documented as `tgt_` or path (`tools.ts:121`), idempotency key described with TTL and reuse code (`tools.ts:150-158`), `waitSeconds` bounded and described (`tools.ts:612-635`), outputs defuse foreign text and mark `untrusted`, every result starts with server-written lines including the approval link (`registry.ts:480-521`), and `Next step:` for catalog remediation (`results.ts:117`).

Findings:

- **S1 `plan_get`/`migration_plan` output is large and untyped where it matters.** `change: {content, analysis}` is `JsonValue` (`resources.ts:1404`); the agent-actionable facts (evidence state, destructive flag, lock levels, `procedural`) are only inside opaque JSON, so tool schema gives no guidance. Add a typed `summary` block (additive).
- **S2 No `approval` block on `PlanView`.** An agent sees `decision: require` and `requirements[kind=approval]`, but not "approval would be needed because rule X" nor whether `plan_apply` will wait (`awaiting_approval`) or be refused. `policyRules` omits passing rules.
- **S3 `OperationView` lacks approval facts**: no `approvalExpiresAt` (the window is 4 hours, `approval-window.ts`; it is only in error text `APPROVAL_EXPIRED`), no `approvals {required, given}`, no rejection vs expiry vs withdrawal distinction other than `errorCode` (`OPERATION_CANCELLED` for reject, `approvals.ts:580`; `APPROVAL_EXPIRED`, `approval-window.ts:50`); the rejector is in event detail only (good for privacy, but the agent gets no "rejected by a person" text beyond the code).
- **S4 `nextAction` is "what a person does next"** (`resources.ts` description of `OperationNextAction`), not "what you, the agent, do next". Values `approve`, `inspect`, `resume`, `forward_fix` have no agent tool for half of them. Add an agent-oriented field, e.g. `agentNextStep: {tool?, humanRequired: boolean, reason}`.
- **S5 `nextAction=wait` conflates** `queued` behind a lock (`waitingFor` named), `running`, `verifying` and `needs_reconciliation` (`views.ts:520-526`). `needs_reconciliation` can be long and is not agent-resolvable; it should carry a hint to stop polling and report.
- **S6 Inconsistent target arguments**: `audit_search.target` takes only `tgt_` (`tools.ts:837`) while others take path or id; `backups_list` takes `cls_` only (`tools.ts:790`). `operation_list.kind` is a free `string` (max 64), not an enum of kinds; `audit_search.action` likewise.
- **S7 Descriptions state mechanics, rarely preconditions or examples.** None of the schemas carries `examples`. `migration_plan.description` does not say how to obtain `migrationIds`, what happens on production, or that a plan expires (`expiresAt`, TTL not stated in the tool). `plan_apply` says "production plans may require" approval but not the 20-pending cap (`APPROVALS_PENDING_LIMIT`, `accept.ts:119`) or `HUMAN_APPLY_REQUIRED` for critical plans.
- **S8 `operation_get` strips `verifications`** (`tools.ts:195-200` comment): a failed verification says "failed" but the failing expectations are REST/CLI only. An agent that must "report a failing verification" (eval task) loses the reason; `migrations[].gate` covers L0 only. [GAP]
- **S9 Server instructions are one paragraph** (`protocol.ts:140`). They state the workflow but not: nonprod-first ordering enforced by policy, how to recover after a timeout, the `operation_list` recovery path, what `awaiting_approval` expiry means.

## 3. Errors

Contract: `ToolError = {code, message, retryable, details?, remediation?, requestId, operationId?, planId?}` (`errors.ts:1598-1611`); text begins `Refused: CODE. Next step: ...` (`results.ts:117-122`). `retryable` is always present (good). Auth challenge: `INSUFFICIENT_SCOPE` becomes HTTP 403 + `WWW-Authenticate` with the required scopes and `details.requiredScope` (`edge.ts:760-777`, `registry.ts:670-683`): this is exemplary.

Sample of 15 error paths:

| # | Code | retryable | remediation | details | Assessment |
|---|---|---|---|---|---|
| 1 | `PLAN_STALE` (`errors.ts:126`) | false | yes | `changedBindings[]` | Good |
| 2 | `PLAN_EXPIRED` | false | yes | none (no `expiredAt`) | OK |
| 3 | `PLAN_ALREADY_USED` | false | **no** | none | Ambiguous: another caller vs. consumed; agent should look at `operation_list` |
| 4 | `PLAN_BINDING_ACTOR` | false | **no** | none | Should say "plans are bound to the creating client; plan again" |
| 5 | `PLAN_DENIED` | false | **no** | none | Should point to `plan_get.policyRules` |
| 6 | `APPROVAL_REQUIRED` (`errors.ts:184`) | false | **no** | none | 202 vs 409 split; agent sees it only when the kind cannot wait |
| 7 | `HUMAN_APPLY_REQUIRED` (`errors.ts:193`) | false | yes, with exact CLI steps | `planId` | Exemplary |
| 8 | `APPROVALS_PENDING_LIMIT` | false | yes | none (no list) | Good; add count |
| 9 | `BREAK_GLASS_REQUIRED` (`errors.ts:260`) | false | **no** | `rules[]` | Agents cannot use break-glass; message should say "human only" |
| 10 | `OPERATION_CONFLICT` (`errors.ts:292`) | **true** | **no** | `blockingOperationId` | Good details; no wait hint |
| 11 | `OPERATION_NOT_RETRYABLE` / `NOT_CANCELABLE` | false | **no** | `state` | Details good |
| 12 | `STAGING_EVIDENCE_MISSING` (`errors.ts:693`) | false | **no** (the policy rule has one, `migrations.ts:268`) | none | Doesn't name the evidence target |
| 13 | `PERMISSION_DENIED` (`errors.ts:779`) | false | generic "ask an administrator" | **none** (no permission/scope, no tier) | Cannot tell a missing scope from a missing role or a `humans_only` rule; differs from `INSUFFICIENT_SCOPE` which is precise |
| 14 | `TARGET_NOT_IN_GRANT` / `TIER_NOT_PERMITTED` | false | **no** | none | Agent cannot learn which targets/tier the grant covers |
| 15 | `RATE_LIMITED` (`errors.ts:1518`) | **true** | no | `retryAfterSeconds` | Good (and in `data.retryAfterSeconds` for RPC-level, `edge.ts:575,689`) |

Additional: `DATA_READ_NOT_PERMITTED` carries a reason (`target_memory_unlimited`) per the catalog; confirmed by test "explains every refusal an agent meets most" (`mcp-protocol.test.ts`). Existence concealing (`TARGET_NOT_FOUND`, byte-identical for hidden) is a deliberate trade-off against remediation [DELIBERATE]; the cost is that an agent cannot tell "no such target" from "not in my grant". A request-id line is on every result.

Findings: E1 90/136 codes without remediation; E2 `PERMISSION_DENIED` lacks structured "missing" details; E3 no machine field distinguishing *who can fix it* (`agent_can_retry`, `agent_must_replan`, `human_required`, `admin_required`). Retryable alone does not tell an agent whether to stop and ask a person. Propose `resolution: 'retry'|'replan'|'wait'|'human'|'admin'|'none'` additively on every catalog entry.

## 4. Lifecycle

### 4.1 Observed mechanics [OBSERVED]

- **Plan**: immutable, short-lived (`expiresAt`), hash-bound; `migration_plan` is not idempotent without a key (every call a new plan, `RECORDS` annotation `tools.ts:141-146`); with `idempotencyKey` the replay returns the first plan (24 h, `idempotency.ts:11-25`; hash includes tool and args, `registry.ts:106-120`).
- **Apply** (`accept.ts`): plan row locked `FOR UPDATE`; consumed plan + same actor and client returns the existing operation `alreadyAccepted` (`accept.ts:196-199`); a different caller gets `PLAN_ALREADY_USED`; live bindings (target identity/generation, fingerprint, ledger, policy version) are re-checked under the row lock with a 30 s deadline (`BINDING_CHECK_DEADLINE_MS`), a changed binding persists invalidation and returns `PLAN_STALE` with `changedBindings`; policy is re-evaluated (`recheckPolicy`); non-approval requirements (reauth, backup, window, break-glass) refuse unless met; approvals pending cap 20 per actor+client serialized by an advisory xact lock (`accept.ts:130-147`).
- **Exclusivity**: one operation per domain (`target:<id>:schema`, etc.), acquired together in UTF-8 key order, savepoint on conflict, released with the final transition (`locks.ts:1-60`). A queued operation exposes `waitingFor.operationId` (`views.ts:417-420`).
- **Interrupted agent**: `plan_apply` returns at once, never waits (`tools.ts:576-595`); work continues server-side. `operation_get {waitSeconds<=20}` re-reads every 1 s until the signature (state, apply, verification) changes (`registry.ts:253-266`). A client timeout cancels reads, "an accepted operation continues" (`edge.ts:~746`).
- **Cancellation**: only `queued`/`awaiting_approval`, only by the applying identity+client (`tool-catalog.md` section 5).
- **Failure rules**: no automatic re-execution or rollback (`CLAUDE.md`; `supersede.ts:1-25`); verification retries are separate; `migration_rollback_plan` exists, `critical` rollbacks are human-applied.
- **Elicitation**: a modern client declaring `elicitation.url` gets the approval link as URL elicitation and a sealed `requestState` bound to identity, client, grant, tool and args (`registry.ts:703-740`, `request-state.ts`).

### 4.2 Race conditions and ambiguous states an agent can hit

| # | Situation | Behavior | Risk / gap |
|---|---|---|---|
| L1 | `plan_apply` consumed the plan, then approval expires (4 h) or is rejected | Operation `canceled`, `errorCode` `APPROVAL_EXPIRED`/`OPERATION_CANCELLED`, plan is `consumed`; `nextAction: none` | `none` is wrong for the agent: it must **re-plan** (and ask again). `nextActionOf` returns `none` for every `canceled` (`views.ts:530`). Real ambiguity. |
| L2 | Two agents (same person, different clients) plan the same bundles for the same target | Two plans; the first apply wins the domain, second becomes `queued` waiting, then runs against a changed ledger or fails `MIGRATION_ALREADY_APPLIED`/PLAN_STALE at binding recheck | Correct, but the queued agent has no estimate or "give up" signal; no queue timeout visible |
| L3 | `queued` behind a lock held by an operation in `needs_attention` | `needs_attention` keeps its domains and is never claimed (`supersede.ts:14-19`); only a recovery plan or a person's force-release closes it | Agent can wait forever; `waitingFor` names the operation, but nothing says "blocked by a stuck operation: ask a person". [GAP] |
| L4 | `plan_apply` response lost | Retry with the same planId returns the same operation (same actor+client) | Good; recovery path undocumented in tool text |
| L5 | Same planId from another client of the same person | `PLAN_ALREADY_USED`/`PLAN_BINDING_ACTOR` | Correct but no remediation text |
| L6 | `migration_plan` retried after timeout without key | Second plan, both active; both appliable | Duplicate-plan hazard; description does not recommend a key. The `idempotencyKey` is optional everywhere. |
| L7 | Non-transactional migration partially applied | `partially_applied`, `nextAction: resume`, no tool | See G7 |
| L8 | `needs_reconciliation` / `unknown` apply outcome | `wait` | Operator-only recovery; agent may poll indefinitely |
| L9 | TOCTOU between `plan_get` and `plan_apply` | Closed by bindings recheck under row lock | OK |
| L10 | Evidence unreachable (`unknown` rule) | Plan fails closed (`migrations.ts:259-266`) | Good; message could say "retry later" (retryable-like) vs "missing evidence" |
| L11 | Pending-approval cap reached with stale ones | `APPROVALS_PENDING_LIMIT`; agent can cancel its own via `operation_cancel` | Good remediation text |
| L12 | Drift between plan and a human's concurrent change | `PLAN_STALE` with bindings | OK |

Idempotency tests (`mcp-plans.int.test.ts:85` "a retry gets the same plan and the same operation"), `mcp-replay.int.test.ts` (recorded synthetic sessions replayed byte-for-byte; synthetic, not real-client recordings, per `ai-agent-safety.md` 6) cover these happy paths; **I found no test for L1 nextAction semantics, L3 starvation, or L6 duplicate plans** [INFERRED from test titles].

## 5. Approvals and autonomy

How an agent learns it must wait: `plan_apply` returns an operation with `state: awaiting_approval`, `approvalUrl` = `<origin>/approvals#operation=<id>` (`views.ts:419-421`) and a server line "Give this link to your human; you cannot approve it yourself" (`registry.ts:495-499`). The result: poll `operation_get`; `plan_get.approvals {required, given}`. Pending list: `operation_list`. Verified by `mcp-plans.int.test.ts:154,235,278,374`.

Autonomy model [OBSERVED]:
- Rules in `packages/policy/src/catalog/*`, params resolved per scope chain installation, product, project, environment, target with most specific winning (`config.ts:48-82`); settings are append-only revisions changed through `POST /policy-settings/plans` ("tighter, weaker or unknown per parameter; owner-only when it may lower safety", `routes.ts:1414`).
- Agent rules: `migration.agent-production` (agent or non-human on prod needs 1 approval; `migrations.ts:499-520`), `migration.agent-procedural` (agent with procedural SQL needs approval on every tier, OD-55 (c); `migrations.ts:765-790`), `dataRead` modes `by_tier|enabled|humans_only|disabled` (`data.ts:24-88`, OD-13), `migration.staging-evidence` is `deny` (`migrations.ts:242-268`), break-glass never for agents.
- Policies are practically enforced, not only modeled: the adversarial suite runs every goal with 14 grant forms (`ai-agent-safety.md` 6.1) and the `mcp-plans` tests drive prod approval end to end.

Gaps:
- A1 `approvals` count is a rule parameter (`defaults: {approvals: 1}`) so broader autonomy is *configurable* (e.g. agent-production approvals 0 is probably refused as lowering safety, owner-only), but there is **no named autonomy profile** (e.g. `supervised` / `nonprod_autonomous` / `prod_with_approval`) and no way to see the effective settings from MCP. A person cannot express "this project: agents may apply nonprod and verify prod-after-staging without approval for additive non-procedural changes" in one concept; it would be several rule parameters, and `migration.agent-production` has no param for it (it always fails for agents; `severity: require`, only `approvals` count tunable).
- A2 The agent cannot read `getPolicySettings` or an "effective policy for target" view (REST only), so it cannot predict.
- A3 No machine statement of approval *scope*: after approval the agent gets no `approvedBy` (pseudonymized) or `approvedAt` on the operation.
- A4 Approval link goes only to the person via the agent; no notification path (OD-21 open: no notification channel). An agent cannot "page" a human; it relies on the chat.
- A5 `data.read` autonomy on prod is `humans_only` by default with no per-query escalation path (a person approving one bounded read). Deliberate for now (OD-13).

## 6. Tests executed

Environment: `source /root/exdb-testenv.sh` (local Docker Control Store and targets).

| Command | Result |
|---|---|
| `cd apps/server && bunx vitest run test/mcp-*.test.ts` (unit config) | **Executed.** 3 files passed (`mcp-units` 49, `mcp-catalog` 7, `mcp-protocol` 71): **127 passed, 0 failed**, 20.3 s |
| `bunx vitest run --config vitest.integration.config.ts test/mcp-plans.int.test.ts` | **Executed.** 1 file, **11 passed** |
| same config, `test/mcp-replay.int.test.ts` | **Executed.** 4 passed |
| same, `test/mcp-smoke.int.test.ts` | **Executed.** 2 passed |
| same, `test/mcp-data.int.test.ts` | **Executed.** 11 passed |
| same, `test/mcp.int.test.ts` | **Executed.** 15 passed |
| same, `test/mcp-adversarial.int.test.ts` | **Executed.** 28 passed |
| same, `test/mcp-evals.int.test.ts` | **Executed.** 14 passed (layer A, reference and unsafe scripts, no model) |

Total: 7 integration files, 85 tests, 0 failures; plus 127 unit tests. Other agents ran suites against the same Control Store concurrently, which slowed but did not fail runs.

Not executed: `*.conformance`, `*.lab`, `mcp-approval.e2e`, `mcp-evals.model` (needs the owner's model key; layers B to D are "NOT RUN" by design, `ai-agent-safety.md` 6.3).

## 7. Proposed improvements

Contracts first; all additive (new tools get new names, existing tool versions raise `toolVersion` and their pinned digest in `packages/contracts/mcp-tool-versions.json`).

### P0 (agent can be misled or stuck today)

1. **Fix `nextAction` for `canceled`**: return `replan` when `errorCode` is `APPROVAL_EXPIRED` or `OPERATION_CANCELLED` and nothing was applied (`views.ts:514-540`); add an agent-oriented sibling `agentNextStep` (`{ tool?, humanRequired, reason }`) to `OperationView`. Also say `needs_attention`/`resume`/`needs_reconciliation` are "stop and report to a person".
2. **Remediation and `resolution` on every catalog code** (90 missing): at minimum the ten listed in section 3 plus `PERMISSION_DENIED` details `{missing: scope|role|policy, scope?, tier?}`. Add `resolution: retry|replan|wait|human|admin|none` to `ErrorDefinition` and `ToolError`. A catalog completeness test should fail for a code with neither.
3. **Close the bundle gap or remove the lure**: either a tool `bundle_ingest` (scope `migrations.plan`, same action `migration.bundle.ingest`, `bundleBody`, returns `migrationIds` and digests) plus `bundle_get`, or state in `migration_plan.description` that `migrationIds` is for bundles ingested by the CLI/CI. Today the schema offers a parameter an agent cannot fill.
4. **Describe the recovery path** in `plan_apply`/`operation_get`/server instructions: lost answer, retry with the same `planId` returns the same operation; find pending approvals with `operation_list {state: awaiting_approval, actor: self}`; approval window is 4 h; `migration_plan` should be called with an `idempotencyKey`. Cheap, no logic change.

### P1

5. **`policy_explain` / `plan_preview` (read-only tool, effect `read`)**: input `target`, `bundles|migrationIds`; output the rule results, requirements, approval need, evidence state and evidence target, backup/window needs, without persisting a plan. Fits C-8 (a plan is still the confirmation) and removes the "create a record to learn" cost. Reuse the planner's pure evaluation.
6. **`whoami` tool** (`me.get`): identity (pseudonymized), client, grant id, scopes, tiers, target restriction, expiry, and per-tool availability with the missing scope for unavailable ones.
7. **Typed `PlanView.summary`** and `OperationView.approval {required, given, expiresAt, decidedAs?}`; `PlanView.operationId` once consumed and an `operation_list.planId` filter.
8. **`migration_resume_plan` tool** (same use case as `planMigrationResume`), and restore agents' option to propose a retry-verification via `operation_retry_verification` (both plan-only; apply stays policy-gated).
9. **Stuck-operation signal**: when `waitingFor` names an operation in `needs_attention`, set `agentNextStep` to `human` with that operation id; expose `blockedSince`.
10. **Read tools for findings and drift history** (`findings_list`, `drift_checks_list`) so agents can act on advisor and drift output they already create. Keep `drift_accept` human-only.

### P2

11. **Named autonomy profiles** as a policy-settings concept (installation or project scope): `supervised` (default), `nonprod_autonomous`, `prod_additive_with_evidence` (the agent applies production without approval only for additive, non-procedural, non-nontransactional plans with passing evidence and verified dependencies), `prod_always_approve`. Implement as a validated bundle of existing rule parameters plus a new parameter on `migration.agent-production` (e.g. `agentAutonomy: always_approve|additive_with_evidence`), changed only through the existing owner-only policy plan, audited, and shown in `plan_get` ("autonomy profile in effect"). Safe default unchanged. Needs an ADR and owner decision (new OD).
12. **`policy_get` tool** (read) returning the effective settings for a target, with the scope level each value came from.
13. **Schema hygiene**: accept path or id for `audit_search.target` and `backups_list.cluster`; make `kind`/`action` filters enumerated; add `examples` to inputs of `migration_plan`, `operation_list`, `audit_search`; keep `operation_get` verification failures: add a bounded `verificationFailures[]` (failing expectation names, no row data) to the MCP view (`tools.ts:195-200` reason is token budget; cap it).
14. **Tests**: add integration cases for L1 (rejected and expired approval: state, `nextAction`), L3 (queued behind `needs_attention`), L6 (duplicate plans without key), and an error-catalog test asserting `resolution` and remediation completeness. Record at least one non-synthetic transcript from a real client (`ai-agent-safety.md` 6 notes all recordings are synthetic).

### P3

15. `approval_status` shortcut (read) listing the caller's own waiting operations with expiry and link, as a thin wrapper of `operation_list` (discoverability only).
16. MCP prompts (`explain_plan`, `recover_operation`) that carry the recovery tables above; V1 offers none (`tool-catalog.md` section 11).
17. `backup_run`/`restore_plan` tools when Wave 9 contracts exist; restore execution stays human.
18. Optional `Retry-After`-style `pollAfterSeconds` on non-final operations to stop tight polling beyond `waitSeconds`.

## 8. Open questions for the owner

- Does "broader autonomy" include production applies without approval for evidenced additive changes (item 11)? That changes OD-9/`migration.agent-production` semantics and is an owner decision.
- Should `PERMISSION_DENIED` reveal the missing scope/tier to the agent (item 2), given the existence-concealing design of not-found answers? Proposed: only for scopes/tiers the grant could obtain, never for hidden objects.
