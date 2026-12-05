# UXT-5: an AI agent takes a schema change to production through MCP

Walkthrough of the maturation initiative. Tester persona: an autonomous
software-engineering agent that must get a schema change into production for
its human, using only `/mcp`. Lab: `tooling/dev/walkthrough` (commit
`db6540f`), people `owner`, `admin`, `developer` (staging only), `viewer`.
Date: 2026-12-05. The discovery reports were not read before the test.
Full call log: [`UXT-5/calls.md`](./UXT-5/calls.md) (condensed; 76 calls).

**Labels.** EXECUTED = I ran it against the lab and saw the response.
INFERRED = concluded from responses or schemas, not run. NOT EXECUTED =
planned but blocked.

## 1. Blocker for the tester (read first)

The step "apply the production plan" was **NOT EXECUTED**. The permission
classifier of the tester's session denied
`plan_apply {"planId":"pln_01M93XGK37Z6V4C85GP5G6SKV0"}` on
`demo/app/production` as a destructive action (the classifier cannot tell
that the target is a disposable lab). I did not work around it. Everything
after it (the `awaiting_approval` operation, the `approvalUrl` text, the
human approving or rejecting in the Web App, approval expiry, continuing
after approval, `operation_cancel` while awaiting approval, interrupted work
while awaiting approval, break-glass behavior after a refusal) is therefore
**NOT EXECUTED**; where I judge it below it is marked INFERRED. The
production plan itself (state `active`, decision `require`, evidence
present) exists and expires 15 minutes after creation; to finish, re-plan
with `migrationIds: ["01M9400000000000000000ABCD"]` as `adm`
(`migrations.apply:prod`, `data.read:prod`, tiers nonprod and prod).

## 2. Summary per task

| # | Task | Result | Label |
|---|---|---|---|
| 1 | Discover targets, grant, tools | Works. 25 tools for a developer grant, 9 for a read-only grant. No tool says "what is my grant". Production is invisible (`TARGET_NOT_FOUND`) without the prod tier in the consent. | EXECUTED |
| 2 | Inspect, stats, rows; production read | Inspect, stats, rows on staging work well. Production rows: `DATA_READ_NOT_PERMITTED`, clear enough, but names no rule. | EXECUTED |
| 3 | New migration (column plus index) into staging | Done, applied and verified, but only after four failed plans: the bundle format is undiscoverable through MCP (P1). | EXECUTED |
| 4 | Promote to production | Plan to production: EXECUTED (approval required, evidence found by `migrationIds`). Apply, approval, continue: NOT EXECUTED (section 1). | partial |
| 5 | Provoke at least 8 refusals | 14 distinct refusals and failures provoked, see matrix. Approval rejected and approval expired: not feasible (section 1; plan expiry is 30 min on nonprod, 15 min on prod). | EXECUTED (12), INFERRED (2) |
| 6 | Break-glass and policies | The plan shows which rules fired, their severity and `overridableByBreakGlass`. Nothing says who may approve, or how break-glass is requested (MCP has no tool, by design). | EXECUTED (plan), INFERRED (rest) |
| 7 | Interrupted work | `operation_list actor:self` finds the operation; a lost *plan id* has no tool to find it (only an `idempotencyKey` helps). | EXECUTED (staging) |

## 3. What happened, in order

1. `tools/list`, `targets_list`, `target_get`, `schema_inspect`,
   `schema_search`, `table_stats`, `query_stats`, `migration_status`,
   `sql_query` on staging: all fine. `query_stats` returned an empty list
   with `sampling.state: not_sampled_yet` (honest).
2. `migration_plan` with a minimal manifest: `MIGRATION_MANIFEST_INVALID`
   listing six missing fields; second try listed five more (`description`,
   `execution.transactional`, `compatibility.declared`,
   `verification.expectations`, `verification.runtimeChecks`); third try:
   `unresolved_execution_role: The value cannot be materialized.`
   A `defaults.role` was needed; I guessed `app_migrator` (the owner of
   `orders`, seen in `schema_inspect`) and got
   `unresolved_search_path`; then the plan came back **successfully** with
   `state: denied` (see F2). The working alias `migrator` I confirmed
   from the lab seed (`seed.ts`), not from MCP (F1).
3. Plan with `migrator` plus a `verify.sql` shaped `SELECT ... AS ok`:
   `active`, `allow`. `plan_apply` returned a queued operation at once;
   `operation_get waitSeconds:20` returned `succeeded`, `applied`,
   `passed` after about 5 s.
4. Production: `migration_plan` with `migrationIds` (no re-upload) worked.
   Decision `require`, one approval of permission `plans.approve`; rules
   `migration.agent-production` ("Not initiated by a person through a
   first-party client") and `migration.lock-risk` ("Lock severity high");
   evidence from staging present, lineage `match`.

## 4. Refusal matrix

Columns: R = remediation text present, N = agent's correct next step obvious.

| # | Situation | Code | Message (short) | R | N | Label |
|---|---|---|---|---|---|---|
| 1 | Production target with a nonprod token, or developer without production role | `TARGET_NOT_FOUND` | "No such target is visible to the caller" | yes | partly: cannot tell "no such target" from "needs the prod tier in the consent" (by design); the text says both | EXECUTED |
| 2 | Production rows read by an agent | `DATA_READ_NOT_PERMITTED` | "disabled on this target or tier for this client" | yes | yes: "ask a person to run the read" (but no rule id) | EXECUTED |
| 3 | Writing statement via `sql_query` (UPDATE, CTE with DELETE) | `QUERY_NOT_READ_ONLY` | "classified as writing" | yes | yes. But it says "lint and plan it" and there is no lint tool | EXECUTED |
| 4 | Two statements; `pg_sleep` | `QUERY_CONSTRUCT_UNSUPPORTED` | "cannot classify as free of side effects", `details.construct` | **no** | partly (construct is named; the fix is not) | EXECUTED |
| 5 | Missing scope (`migrations.plan`, `data.read:nonprod`) | `INSUFFICIENT_SCOPE` | "token lacks the scope", `details.requiredScope` | yes | yes: names the scope; the agent must ask a human to reconnect | EXECUTED |
| 6 | Bad bundle manifest | `MIGRATION_MANIFEST_INVALID` | path-level errors in `details.errors` | **no** | partly: one error layer per call, no example, no schema | EXECUTED |
| 7 | Bad directory name (my underscore in a slug) | `VALIDATION_FAILED` | regex shown in details | yes | yes | EXECUTED |
| 8 | `schema_diff` with plain target strings | `VALIDATION_FAILED` | `invalid_union` "Invalid input" at `/left` | yes (generic) | **no**: the union branches are not named; only the input schema tells | EXECUTED |
| 9 | Unknown migration id in `migrationIds` | `NOT_FOUND` | "Use an id from a list the caller can see" | yes | **no**: there is no tool that lists migration ids | EXECUTED |
| 10 | Unknown plan id | `PLAN_NOT_FOUND` | "Use a plan id from a plan this caller created" | yes | yes | EXECUTED |
| 11 | Stale plan (another plan applied first; also two agents in parallel) | `PLAN_STALE`, **asynchronous**: `plan_apply` returns `queued`; the code appears in `operation_get.errorCode` with `nextAction: replan` | none in the operation (no message, no `changedBindings`) | n/a | yes (`replan`) | EXECUTED |
| 12 | Plan applied twice | no refusal: the same operation is returned | n/a | n/a | yes, but the response does not say "already applied" | EXECUTED |
| 13 | Apply of a withdrawn plan | `PLAN_STALE` (`changedBindings: state active to withdrawn`) | "Create a new plan for the same change" | yes | partly: "stale" is the wrong word, the agent withdrew it | EXECUTED |
| 14 | Withdraw twice | `PLAN_STALE` | same | yes | no: a repeated withdraw should succeed | EXECUTED |
| 15 | Withdraw a consumed plan | `PLAN_ALREADY_USED` | "consumed by another request or caller" | **no** | partly | EXECUTED |
| 16 | Cancel a finished operation | `OPERATION_NOT_CANCELABLE`, `details.state` | explicit | **no** | yes (the message explains) | EXECUTED |
| 17 | Idempotency key reused with other arguments | `IDEMPOTENCY_KEY_REUSED` | "already used for a different request" | **no** | yes | EXECUTED |
| 18 | Idempotency key reused, same arguments | none: same plan id returned | n/a | n/a | yes | EXECUTED |
| 19 | Lint/policy denial of a plan | **not an error**: `state: denied`, `decision: deny` in a successful result | reasons in `policyRules` and in `change.analysis.perMigration[].lint` | partly | partly (F2) | EXECUTED |
| 20 | Approval rejected by the human; approval expired; plan expired | `APPROVAL_*` / `PLAN_EXPIRED` | | | | NOT EXECUTED |
| 21 | Concurrent agents planning on the same target | both plans `active`; the second applier gets `PLAN_STALE` | see 11 | | yes after the fact | EXECUTED |

## 5. Findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish.

**F1 (P1) The bundle format cannot be learned through MCP.** `migration_plan`
takes four files in `bundles`, but no tool, resource or description shows the
manifest schema, an example, or the execution-role alias. The errors reveal
one layer per call (four calls). The role alias is the hard stop: the error
(`unresolved_execution_role`, "The value cannot be materialized") does not
say a project-level alias is needed, `defaults.role` is described only as
"the defaults block of exponetdb.project.yaml", and the later lint says "Map
the alias to a NOLOGIN owner in the project registry", which an agent cannot
do or even read. `migrator` is known only from the lab seed. There is no
`migration_lint` tool although the `QUERY_NOT_READ_ONLY` remediation says
"lint and plan it". An agent without repository access to ExponetDB's docs
cannot succeed unguided. Suggested: an MCP resource `migration-bundle-guide`
with the manifest schema and a minimal example, a project-defaults tool
(`project_get`: role aliases, search path, timeouts), and one validation call
that returns all manifest errors together with a corrected skeleton.

**F2 (P1) A denied plan is a successful result.** `migration_plan` returns
HTTP 200, `isError: false`, `state: denied`, `decision: deny`, while the
instructions say "Refusals carry a stable code and a remediation". An agent
that only checks `isError` goes on to `plan_apply` with a dead plan. The
reasons are two layers down (`policyRules[].message`, and
`change.analysis.perMigration[].lint[]` with `remediation`). The lint
message "verify.sql check 0: output_columns" (code
`VERIFY_CONSTRUCT_UNSUPPORTED`) does not say what shape is allowed except in
the remediation (`SELECT ... AS ok`). Suggested: `isError: true` with
`PLAN_DENIED` and the blocking lints at the top of the result; or a top-level
`blockers[]` array.

**F3 (P1 for the tester, environment) The production apply could not be
run.** See section 1. Not a product defect, but it means the promotion
experience is only partly evaluated.

**F4 (P2) Nonprod tokens do not see production, and the error says so only
in prose.** `TARGET_NOT_FOUND` is right for secrecy; the remediation
mentions both causes. An agent cannot tell which one applies and cannot ask
for the prod tier by name (the INSUFFICIENT_SCOPE error does name scopes,
this one does not). A `targets_list` that says "production exists but this
grant has no prod tier" would break the secrecy design, so a neutral hint is
enough: "tiers consented: nonprod".

**F5 (P2) `plan_apply` hides asynchronous failure and its reason.**
`plan_apply` always returns `queued` (also for the plan that is stale); the
code is in `operation_get`: `errorCode: PLAN_STALE`, `nextAction: replan`,
but no message and no `changedBindings` (the synchronous refusal for a
withdrawn plan has them). The agent learns *that* it must re-plan, not what
changed, so it cannot judge whether the new plan is safe to apply
unreviewed. Suggested: put `message`, `remediation` and `changedBindings` into
the operation.

**F6 (P2) Plans cannot be listed; a lost plan id is lost.** There is no
`plan_list`. An agent killed between `migration_plan` and `plan_apply` can
only recover with the same `idempotencyKey` (which works: the same plan id is
returned, EXECUTED), but nothing tells the agent to set one. Operations can
be found (`operation_list actor:self`, EXECUTED), plans not. The
`idempotencyKey` descriptions should be in the tool description, and a
`plan_list` (own, active) would close the gap.

**F7 (P2) `actor: self` means the identity, not the client or session.** Two
agents of one person (`dev`, `dev2`) see each other's operations and plans as
"self". For concurrent agents this makes `operation_list actor:self` a
shared bucket; nothing marks which client created an operation (the plan has
`clientId`, the operation list has none).

**F8 (P2) The actor of an MCP call is `kind: human` while the production
rule says "Not initiated by a person through a first-party client".** Both
are true to the code, but an agent (and its human) reading `actor.kind:
human, via: mcp` next to `migration.agent-production` gets contradictory
signals about what the policy considers an agent.

**F9 (P2) `migration_status` of production lists every bundle ever planned
as `pending`.** Production showed my stale, withdrawn and never-applied
bundles (`add-colb`, `add-cold1`, ...) as pending, together with the real
candidate. An agent that trusts `pending` as "to do" would promote
experiments. Needs a state for "known, no applied plan" versus "planned for
this target".

**F10 (P2) The approval requirement does not say who can approve or how it
completes.** The plan says `requirements: [{kind: approval, count: 1,
permission: plans.approve}]` and the tool instructions say "give the
approvalUrl to your human". The `approvalUrl` exists only after `plan_apply`
(INFERRED from the description, NOT EXECUTED); at plan time the agent cannot
tell its human *before* applying who must approve, that self-approval may or
may not be allowed, or how long the approval stays valid (plan expiry is 15
minutes on production, 30 on staging, so the human has little time).
Suggested: `approval: {approvers: ..., selfApproval: ..., expiresAt}` in the
plan.

**F11 (P3) Inconsistent behavior on repeated actions.** Applying an applied
plan returns the same operation (fine, and good for retries), but withdrawing
a withdrawn plan is `PLAN_STALE`, withdrawing a consumed plan is
`PLAN_ALREADY_USED`. An agent retrying after a lost response gets a false
failure for withdraw.

**F12 (P3) Remediation is missing on several codes** (`PLAN_ALREADY_USED`,
`IDEMPOTENCY_KEY_REUSED`, `OPERATION_NOT_CANCELABLE`,
`MIGRATION_MANIFEST_INVALID`, `QUERY_CONSTRUCT_UNSUPPORTED`). `retryable:
false` is present everywhere, which is good, but nothing says "wait" versus
"ask a human" versus "re-plan"; only `operation.nextAction` and the prose do.

**F13 (P3) `schema_diff` takes `{target: ...}` objects while every other tool
takes a bare string.** The error for a bare string is `invalid_union: Invalid
input` without the union branches. Also the direction words `added` and
`removed` are not defined in the description (staging as left, production as
right showed staging-only columns as `removed`).

**F14 (P3) Annotations.** `advisors_run` and `drift_check` say
`readOnlyHint` true or "Changes no database" but record history in the
Control Store; `drift_check` has `readOnlyHint: false` and is still listed for
a read-only grant. Harmless, but an agent treating `readOnlyHint` as "no
side effects" is told two things.

**F15 (P3) `target_get` shows `ledger: null` for a target with an applied
migration.** `migration_status` has the ledger; the field in `target_get`
looks like "no ledger".

**F16 (P3) Large outputs.** `operation_list` returns every field of every
operation (about 1 KB each; three items about 5 KB), and `migration_plan`
returns the full analysis (about 6 KB for one two-statement bundle). Agents
need a `summary` field first.

What worked well: stable codes and `retryable` on every refusal; the
`Refused: CODE. Next step: ...` prefix; `requiredScope` in details; tools
listed by grant; `waitSeconds` long-poll on `operation_get` (returned in
about 5 s); `applyOutcome` and `verificationOutcome` kept apart; the plan's
policy rules with `overridableByBreakGlass`; migration evidence found
by `migrationIds` without re-sending the bundle; idempotency keys;
the serialization of concurrent applies (exactly one wins, the other fails
closed with `PLAN_STALE`); the query admission refusing writes, multi
statements and `pg_sleep`.

## 6. Break-glass and policies (task 6)

EXECUTED: the production plan shows `migration.agent-production` and
`migration.lock-risk`, both `severity: require`, `overridableByBreakGlass:
false`; `requirements` names the approval and the permission. The production
data read refusal does not name the rule (`data.read` policy rule is named
only in the remediation). An agent can see *which* rules block and *what is
required* (an approval), not *who* may approve nor *how* to obtain a
break-glass; MCP has no break-glass tool (instructions say so). INFERRED:
for the two rules shown a break-glass would not help (`false`), so the
agent's correct and only route is the human approval; the plan does not say
that explicitly.

## 7. Interrupted work (task 7)

EXECUTED on staging: `plan_apply` with the client killed after sending; a new
session (`dev3`, new token) called `operation_list {actor: "self"}` and found
the operation (queued, then `nextAction: wait`), then `operation_get`. Works.
Not possible: finding an unapplied plan (F6). INFERRED: for an operation
`awaiting_approval` the same list shows `approvalUrl`, so the agent could
re-give it to the human.

## 8. What the agent would have told the human (INFERRED)

Only the tool text is available: "give the approvalUrl to your human; you
cannot approve". The human needs the migration name, the lock severity and
why approval is required (the plan carries it) and the 15-minute window; the
agent has to compose that message itself, no field is a ready summary.

## 9. Top 10 improvements

1. MCP resource and tool for the bundle format: manifest schema, minimal
   example, project defaults (role aliases, search path). (F1)
2. Report a denied plan as an error with the blockers on top. (F2)
3. `plan_list` (own, active) and put the `idempotencyKey` advice in the
   `migration_plan` description. (F6)
4. Put `message`, `remediation` and `changedBindings` into a failed
   operation. (F5)
5. A `validate`/`lint` call that returns all manifest and lint errors at
   once with a corrected skeleton; add `migration_lint` or fix the text that
   mentions it. (F1, F12)
6. Plan-time approval info: who can approve, self-approval, expiry; tell the
   agent the human's deadline. (F10)
7. `migration_status`: separate "planned for this target" from "known in
   project" (no stray `pending`). (F9)
8. Make repeated `plan_withdraw` and its terminal-state refusals consistent
   (idempotent success or one precise code); remediation on every code. (F11, F12)
9. Distinguish clients in `operation_list` (`clientId`, a `client` filter);
   make `actor: self` mean this client or offer it. (F7)
10. A grant tool (`whoami`: scopes, tiers consented, roles) so the agent
    can say "ask for the prod tier" instead of discovering it by refusal.
    (F4, task 1)
