# Discovery: human interruptions, approvals and re-authentication

| | |
|---|---|
| Status | Discovery report (analysis only; no code or document was changed) |
| Date | 2026-12-05 |
| Scope | Web App, REST, CLI and MCP: every point where a person is stopped, asked again, or made to wait |
| Method | Read the code paths (not the documents) and the Web App features; documents are cited only where they state intent. Statements are marked `[OBSERVED]` (read in code), `[INFERRED]` (follows from the code, not run) or `[PROPOSED]`. Nothing was run against a host. |
| Owner goal | Smarter, not weaker: server-enforced scoped authorization instead of per-click ceremony |

All paths are relative to `/home/user/ExponetDB`.

## 1. Summary

**Where the friction comes from [OBSERVED].** Three mechanisms stack on one plan:

1. **Per-kind static ceremony.** Each action kind carries a fixed `reauthentication`/`reauthWithinSeconds` and each plan class a fixed typed-confirmation rule. Ceremony follows the kind, not the risk of this plan. Example: a production `migration.apply` of class `high` needs no re-authentication (`packages/contracts/src/actions.ts:983-992`), but a `registry.cluster.confirm` of class `standard` does (`:1654-1659`, `REAUTH`), and a restore drill into scratch does (`:1255-1270`).
2. **Apply, then approve, for the same person and the same hash.** The order is fixed in `packages/operations/src/accept.ts:269-296`: accept creates the operation in `awaiting_approval`. A self-approval then needs its own acknowledgement, dialog, typed path and (after 5 minutes) another proof (`packages/auth/src/approvals.ts:444-543`).
3. **No batching anywhere.** One plan holds one kind. One approval decides one operation (`approvals.ts:444`, `application.ts:2719-2750`). The approvals page lists items that link out to a per-plan page (`apps/web/src/features/approvals/approvals-page.tsx:119+`). The only batch is the migration planner, which takes up to 200 bundle ids in one plan (`apps/web/src/features/migrations/bundle-model.ts:32`).

**What already works well [OBSERVED].**
- Re-authentication is reactive. The page only prompts when the server says `REAUTH_REQUIRED`, then retries once (`apps/web/src/lib/api/reauth.ts:15-31`). A proof is session-wide for 300 s, so one passkey touch serves every action inside the window, including several approvals (the approval table does not make the reauth event single-use: `packages/control-store/migrations/01M46VP9A3AH63EHFZB448Y6MA_plan-approvals/up.sql:70-80`).
- The security bindings are all server-side: plan hash binding, `PLAN_STALE`, live re-check at dispatch (`approvalsHold`, `approvals.ts:~200`), self-approval acknowledgement (`approvals.ts:457-459`), DB trigger `EXR01` for approvals.
- Staging is frictionless for people and agents: `migration.apply` on nonprod has no reauth, no approval.

**Worst friction points (ranked).**
1. Critical recovery path (`restore.execute`, recovery): reauth at apply, self-approval (ack, typed path and effect, reauth), a fixed 600 s cooling period, then apply again with a proof newer than the cooling end and the typed path and effect again. Sole owner, during an outage. [OBSERVED] `approvals.ts:479`, `:635-690`, `access.ts:236`.
2. Same typed target path asked up to four times for one change (plan dialog, apply dialog, approve dialog, release dialog), all in the Web App only, none enforced by the server.
3. A confirmation dialog on effect-free plan creation (`plan-bundles.tsx:121-150`, `rotate-credential.tsx:51`, `lifecycle-section.tsx:214`), followed by the real apply dialog.
4. Retiring a server with its clusters: eight separate plans, each with plan dialog, review page, apply dialog, typed path on the critical ones.
5. Unknown tier means production approval, even on a brand-new staging cluster that has no target yet (`packages/nodes/src/capability-plans.ts:249-285` reads only the derived tier; the declared tier is ignored).
6. Agent plans: N plans mean N page visits and N approve dialogs; the queue cap of 20 (`accept.ts:165`) bounds the agent but not the person's work.

**Top proposals** (details in section 6): (P1) operation authorization window (a scoped, hash-bound, time-boxed approval and proof for a set of plans); (P2) batch approval of identical-class plans in one decision; (P3) apply-and-self-approve in one step; (P4) risk-based confirmation ladder computed server-side and returned in the plan; (P5) drop confirmations from effect-free plan creation; (P6) tier-aware presence proof for CLI/agent production applies instead of the local `--yes` prompt.

## 2. Inventory of human interruptions

Legend: **E** = enforced by the server (file:line); **S** = only shown by the interface. Interfaces: W Web, R REST, C CLI, M MCP.

### 2.1 Re-authentication ("proof of presence")

| # | Interruption | Where enforced (E) | Where shown (S) | Interfaces | Protects | Lasts | Asked twice? |
|---|---|---|---|---|---|---|---|
| R1 | Generic action window (`reauthentication` on the action, 300 s) | `packages/auth/src/authorization/engine.ts:819-824` (`freshProof`, `:417-445`) | `apps/web/src/features/reauth/reauth.tsx` dialog, `lib/api/reauth.ts:15` | W; C through step-up; R/M never (a delegated principal never has one, `engine.ts:422-431`) | access changes, node lifecycle, registry cluster/endpoint/database/server/cluster retire and adopt, target decommission, restore execute, credential reveal, API keys, `operation.force_release`, purge | 300 s from the last proof, not sliding, session-wide | Yes: the same proof serves every action inside the window; a new prompt appears only after it expires |
| R2 | Policy `reauth` requirement on production kinds (`migration.nontransactional`, `.rollback-production`, `.baseline-production`, `.ledger-reconcile-production`, `.verify-supersedes-production`, `target.register-prod-approval`, `drift.accept-prod`, backup and restore rules, `node.lifecycle-reauth`) | `engine.ts:469-515` (`withPolicy` drops it when `freshProof` holds); `accept.ts:249-262` (`requirementMet`) | plan review page lists the requirement (`packages/ui-data/src/plan/policy-decision-block.tsx`) | W, C | same kinds on production | rule parameter `reauthWithinSeconds` 1 to 900 (default 300) | Overlaps R1 for kinds that also set the action flag |
| R3 | Approval re-authentication | `approvals.ts:395-405` (`record` needs `reauthEventId`); DB trigger EXR01 `plan-approvals/up.sql:76-80` (300 s, hard-coded) | same dialog | W only (`approval.approve` clientKinds `['web']`, `actions.ts:870-884`) | an approver is present | 300 s | The approver's proof may be the very proof used for the apply seconds earlier |
| R4 | Release after cooling: proof must be newer than the cooling end | `approvals.ts:635-690` | `decision-actions.tsx:117-126` | W | critical self-approval | one proof, newer than `not_before` | By design a second, separate proof |
| R5 | CLI step-up (ADR-0026) for `plan.apply` and `node.enrollment_token.reveal` | `packages/auth/src/stepup.ts:21,29-30` (600 s request, 120 s receipt, 5 code attempts, binding digest), `application.ts:1750-1790`, `:2607+` | `apps/cli/src/cli/stepup.ts`, `apps/web/src/features/step-up/step-up-page.tsx` | C only (own first-party CLI grant) | CLI cannot carry a proof | one receipt, one request, one plan id and hash | Per plan; also needs R1 in the browser (`step_up.confirm`, `actions.ts:1469`) plus the typed code |
| R6 | OAuth consent for production write scopes | `packages/auth/src/oauth/consent.ts:55,173-180,246-249` | `apps/web/src/features/consent/consent-form.tsx:141-149` (production acknowledgement) | W | grant of prod write authority to CLI/MCP | consent window 300 s; grant itself up to 90 days | Once per grant |
| R7 | Break-glass activation | `actions.ts:900-912` (120 s); `packages/application/src/breakglass.ts` (refused while OD-21 is open) | `apps/web/src/features/settings/break-glass-page.tsx` | W, C (HUMAN) | override named rules | 120 s proof; grant time-boxed | n/a |
| R8 | Raw statement view | `actions.ts:1985-1998` (900 s) | `features/connections/raw-statement.tsx` | W | secret-bearing text | 15 min, one statement per call, audited | Per statement within window no new proof |
| R9 | Session limits | `packages/auth/src/sessions.ts:43-46` (30 min idle, 12 h absolute) | sign-in | W | session theft | fixed | Re-login after idle |

### 2.2 Approvals, plans and confirmations

| # | Interruption | E (server) | S (UI only) | Interfaces | Lasts | Notes |
|---|---|---|---|---|---|---|
| A1 | Plan creation (record, no effect) | `*.plan` actions are `record` (`actions.ts:240-262`), no reauth | Confirm dialogs before creating a plan: `plan-bundles.tsx:121-150`, `rotate-credential.tsx:51-58`, `lifecycle-section.tsx:214-222` (typed path for decommission), `node-detail.tsx:418-460` (typed node id), `cluster-roles.tsx:290-309`, `retirement.tsx` (WarningConfirm) | W | n/a | The dialog guards a record that can be withdrawn; the real gate is A2 |
| A2 | Apply = accept plan | `application.ts:2607-2715`, `accept.ts:186-296`: actor and client binding, expiry, live bindings, policy re-check, requirements | `decision-actions.tsx:160-231` `ApplyAction` with `PlanConfirmDialog` | W, R, C, M (class `critical` human only: `engine.ts:381-408`) | plan lifetime 5/30/15/15 min by class (`packages/operations/src/plans.ts:33-42`) | Typed path for `high`/`critical`, typed effect for `critical` (`plan-confirm-dialog.tsx:100-125`): **S only** |
| A3 | Approval | `approvals.ts:444-543`; plan hash must equal (`:452-455`); policy `approval.self-approval` (`access.ts:227-275`, default allowed, cooling 600 s) | `ApprovalsBlock` checkbox (`plan-page.tsx:254-300`), `PlanConfirmDialog` again (`decision-actions.tsx:90-110`) | W only | approval window 4 h (`packages/operations/src/approval-window.ts:14`) | One decision per approver and operation (UNIQUE in the DB); no batch |
| A4 | Self-approval acknowledgement | `approvals.ts:457-459` `SELF_APPROVAL_UNACKNOWLEDGED` | checkbox | W | per approval | Server enforced; fine |
| A5 | Critical self-approval cooling (600 s) then re-apply | `approvals.ts:479`, `:635-690`, `application.ts:2640-2660` | `decision-actions.tsx:117-126` | W | 10 min fixed per policy parameter 0 to 86400 s | Applies only where an approval is required for a critical plan (restore recovery, identity erase) |
| A6 | Which plans require approval | policy rules: `node.prod-apply-approval` (`nodes.ts:36-70`), `migration.lock-risk`, `.nontransactional`, `.agent-production`, `.agent-procedural`, `.rollback-production`, `.baseline-production`, `.verify-consumer-code`, `target.register-prod-approval`, `drift.accept-prod`, `registry.cluster-adopt-agent-approval`, backup and restore rules, `access.erase-approval` | plan review page | all | | Plain human production `migration.apply` with low lock risk needs **no** approval |
| A7 | Pending cap | `accept.ts:165-183` 20 awaiting approvals per actor and client | none | R, C, M, W | | Bounds agents, not the approver's workload |
| A8 | Withdraw plan | `application.ts:2718` area, `plan.withdraw` | `withdraw-action.tsx` ConfirmDialog | W, R, C, M | | A confirm to cancel a harmless plan |
| A9 | Staging evidence (C-15) | `migration.staging-evidence`, `.staging-verify-digest` (`migrations.ts:241-296`) | `promote-panel.tsx`, `plan-bundles.tsx` EvidenceNote | all | until the checksum changes | Server gate, no human click; it makes the person wait and order work |
| A10 | OAuth consent screen | `consent.ts` (client active, scopes held, lifetime) | `consent-form.tsx` (where/what/how long, production opt-in) | W | up to 90 days | Once per client |
| A11 | Device flow, step-up page | `packages/auth/src/oauth/device.ts`, `stepup.ts` | `device-page.tsx`, `step-up-page.tsx` | W for CLI | | User code typing |
| A12 | CLI local confirm | none | `apps/cli/src/cli/apply.ts:37-56` (prod only; `--yes` skips) | C | per apply | Not a security control; `--yes` never replaces reauth (`apply.ts:71-87`) |
| A13 | Break-glass, two-person | `actions.ts:900-912`; no two-person rule exists in code for break-glass; self-approval is the only multi-person-shaped rule | | | | No second human is ever required (single-person installation by design) |

### 2.3 Where a gate is only an interface convenience

- Typed target path, typed effect, warning checklists, "Plan on X" confirm dialogs, withdraw confirm: **S only**. The server does not require them and REST/CLI/MCP callers skip them. They are misclick guards; the binding that matters is the plan hash, which the server checks (`approvals.ts:452`, `accept.ts` live bindings). This is correct under principle 7, but it means ceremony differs by interface for the same risk (Web: typed path; CLI: skippable prompt; REST: nothing).
- The "Approve" button visibility comes from the queue; the server re-authorizes (`application.ts:2719-2740`): fine.

## 3. Walkthroughs of realistic multi-step tasks

Counting convention: one **click-level interruption** is a dialog confirm, a typed field, a checkbox, a re-authentication prompt, an approval decision or a forced page change. Re-authentication is counted once per 300 s window ("R" in the table assumes the person works continuously; add one per further 5 minutes). Counts are estimates from the code paths; I did not run the flows.

### (a) Apply a 5-bundle stream to staging, then production (person, Web App)

1. Migrations page: select bundles; "Plan on staging" opens a ConfirmDialog (I1), confirm creates one plan for all five (`plan-bundles.tsx:105-150`; one plan, the server orders by `dependsOn`).
2. Plan review page (navigation N1). Apply (I2, class standard: no typed text). No reauth, no approval on nonprod. Wait for verification.
3. Same for production: "Plan on production" (I3), review page (N2), Apply with typed target path because class `high` (I4, I5). No reauth (the kind has none) and no approval unless lock risk is high, the bundle is non-transactional, or procedural; then approval (ack I6, dialog I7, typed path I8) and reauth R.
4. Evidence: server gate; no click, but a person must have verified staging first.

Total: 5 clicks to staging; 5 to production when no approval is needed; up to 9 plus R when it is. The first confirm of each environment (I1, I3) guards only plan creation.

### (b) Register server, cluster, database and target

Plans needed: `registry.server.create` (standard), `node.enroll` (optional), `registry.cluster.register` (standard, reauth, production authority), `registry.cluster.confirm` (reauth), `registry.endpoint.add` (reauth), credential submission, `registry.database.register` (standard), `target.register` (standard; production adds approval and reauth). Each is: form dialog (1), create plan, review page (N), Apply dialog (1), reauth where flagged. Estimated 5 to 6 plans, 12 to 15 clicks, 1 to 3 reauth prompts if the person takes more than 5 minutes, one page change per plan, plus an approval for a production target (ack, dialog, typed path if high). The sequence is a fixed chain the server already knows (each plan binds to the previous one's result), yet each link is a separate review. Risk-equivalent redundancy: the intermediate plans of a chain on a cluster that has no target are the same person, same tier, same scope.

Observation: until a target is placed, the cluster has no derived tier, so node changes on it (credential rotate, config apply) require a production-style approval (`capability-plans.ts:249-285`, `registry.cluster_tiers`, `01M48WRFNFYAY62E1146END05N_registry/up.sql:599-610`). Onboarding a staging server therefore meets self-approvals before anything is production.

### (c) Rotate credentials of a cluster

One plan per role (`planCredentialRotation` per role). Each: ConfirmDialog (1), review page (N), Apply with typed path (class high, 2), production cluster: approval (ack, dialog, typed path, 3) and reauth. A cluster with three roles on production: about 3 times (1 + 1 + 2 + 3) = 21 clicks plus one reauth per 5 minutes. Rotations of different roles of one cluster are identical in kind, class, tier and scope.

### (d) Enroll a node agent and update its config

`node.enroll.plan` (dialog) then review then Apply (high: typed path, reauth, `registryOperation` + `REAUTH`, `actions.ts:1271-1275`), then "Reveal token" (`node.enrollment_token.reveal`, reauth, `enrollment.tsx:80-100`; one reveal within 30 min, `packages/nodes/src/tokens.ts:17`). CLI: a step-up for the apply (browser visit, code entry, passkey) and a second for the reveal (R5). Config update: `node.config.update` plan, apply (high, reauth), and on a production or unknown-tier server a self-approval (`node.prod-apply-approval`). Estimated 10 to 14 clicks for enrollment, 8 to 12 per config change, 2 reauth prompts.

### (e) Remove a server that has clusters and databases (retirement)

By the bottom-up rule (`exponetdb-docs/02-control-plane/registry.md:424-459`), for one server with one cluster and two registered databases that are placed as targets: `target.decommission` x2 (critical), `registry.database.retire` x2, `registry.cluster.retire`, `node.revoke`, `node.decommission`, `registry.server.retire` = 8 plans. Each critical decommission has a typed path in the plan dialog (`lifecycle-section.tsx:214`) and typed path plus typed effect in the apply dialog, with reauth. Estimated 50 to 70 clicks and typed strings, 2 to 4 reauth prompts, 8 page changes. Per-plan content differs, but the intent ("retire server X") is one decision, and the retirement read (`retirement.tsx`) already knows the whole list.

### (f) Approve a set of plans created by an agent

Per plan: open the queue (or the `approvalUrl`, ADR-0029), follow the link (N), read, approve dialog with typed path if `high` (2), ack if the person also made the plan (1). Reauth once per 5 minutes. Ten agent plans on production: 30 to 40 clicks and 10 page loads. No multi-select, no "approve these N identical-class plans", no summary of the union of affected objects. The cap of 20 pending (`accept.ts:165`) makes 20 the worst realistic queue.

### (g) Restore a backup

- Drill into scratch (class standard): plan (`restore.plan`), review, Apply with reauth (the kind has `reauthentication` for every class, `actions.ts:1262-1269`), policy: no approval for a drill. Roughly 5 clicks plus R.
- Clone into a new nonprod target (high): add typed path.
- Recovery (critical, `restore.recovery-approval`, `backups.ts:100-120`): plan, Apply (typed path and effect, R), approval (ack, typed path and effect, R), 10 minutes cooling, Apply again (typed path and effect, a proof newer than the cooling end). About 20 typed or click interruptions across three proofs and at least 10 minutes of enforced waiting, for a sole owner with a database down. No break-glass override exists for the rule (`overridableByBreakGlass: false`).

### (h) One person, ten related admin changes in one sitting

Ten role bindings, say (`access.role_binding.create`, reauth, `actions.ts:1407-1415`): ten forms (1 each), ten plans, ten review pages, ten Apply dialogs (typed path when the scope covers prod: class high), R every 5 minutes. About 30 to 50 clicks, 2 reauth prompts for a 10-minute sitting. Same actor, same kind, same class, same scope family each time.

### Summary table

| Task | Plans | Steps (clicks, estimated) | Reauth prompts | Approvals | Redundant or risk-equivalent items |
|---|---|---|---|---|---|
| (a) 5 bundles staging, then prod | 2 | 10 to 18 | 0 to 1 | 0 or 1 | plan-creation confirm x2; typed path at apply and approve |
| (b) server, cluster, database, target | 5 to 6 | 12 to 15 | 1 to 3 | 0 (nonprod) or 1 (prod target) | chained plans of one intent; per-plan review pages |
| (c) rotate 3 roles, prod | 3 | 21 | 1 to 2 | 3 self | one plan per role; typed path x2 each |
| (d) enroll node, change config | 3 | 18 to 26 | 2 | 0 to 1 | two reauth (apply, reveal) one minute apart; step-up per CLI action |
| (e) retire server (2 DBs) | 8 | 50 to 70 | 2 to 4 | 0 | 8 reviews of one intent; typed strings repeated |
| (f) approve 10 agent plans | 10 | 30 to 40 | 1 to 2 | 10 | identical-class plans one by one |
| (g) recovery restore | 1 | about 20 | 3 | 1 self | apply + approve by the same person; cooling for a sole owner |
| (h) ten admin changes | 10 | 30 to 50 | 2 | 0 | same kind, class, scope each time |

## 4. Redundancy patterns

1. **Confirm on a record.** Dialogs before creating a plan (A1) guard something with no effect that `plan.withdraw` can discard. The decommission plan dialog even asks for the typed path that the apply dialog asks for again.
2. **Apply, then approve, by the same person.** Same hash, same person, same session; the DB already marks it `self_approval` (`plan-approvals/up.sql:81-83`). The second ceremony (checkbox, dialog, typed path, possibly a proof) adds a record, not a new fact, except where cooling is meant to force reflection.
3. **Same proof, asked as separate prompts.** A person who re-authenticated 20 seconds ago does not get prompted again (good), but a 5-minute fixed window that is not sliding means a long review of a large plan (reading SQL for 6 minutes) makes the person prove presence at the last second anyway. That is intended, but combined with approval and release it yields the sequence in (g).
4. **Per-item approvals of an identical batch** (f), and per-role plans of one rotation (c).
5. **Chained plans of one intent** (b), (e): the registry already computes the chain; the person approves every link.
6. **Risk-inconsistent ceremony.** A restore drill (standard, scratch) needs reauth; a production `migration.apply` of class high does not (it needs only the typed path). A node change on a cluster without a target is treated as production; a production cluster with a declared tier but no target is the same. A `registry.cluster.confirm` (pins a system identifier, standard) needs reauth; `registry.project.update` that changes the managed schema scope (high) does not.
7. **Unknown tier equals production for onboarding.** Fail-closed is right for safety, but declared nonprod (OD-22, `declared_tier`) is ignored by the node policy subject (`capability-plans.ts:249-285`; the same function ignores `declaredTier` while `packages/backups/src/plans.ts:57-61` uses it). [OBSERVED]
8. **Fixed cooling for a sole owner.** `criticalCoolingSeconds` is one global value (`access.ts:236`), applied to every critical self-approval regardless of whether any other person exists or whether the system is already down.
9. **CLI step-up per plan.** Every `plan.apply` that needs a proof is one step-up with a browser visit and a typed code (ADR-0026); a script applying five such plans does it five times. The step-up request is refused for any plan not made by the same CLI actor (`application.ts:1816-1826`).
10. **Interface asymmetry.** Same plan: Web asks typed path (S only); CLI asks a skippable local prompt (`apply.ts:37-56`); REST and MCP ask nothing. The server-side requirements are identical, so people pay ceremony in the interface that adds no enforcement.

### Human versus agent needs

| Need | Human | Agent (MCP, REST, CI) |
|---|---|---|
| Fast path | staging and low-risk production apply with typed path only | staging apply with no human; production plans wait for a human |
| Where the proof comes from | passkey or TOTP in the Web App (R1), or step-up through the browser for the CLI | none; a delegated principal never has a proof (`engine.ts:422-431`) |
| What slows them | repeated dialogs, per-plan approval | the human approval queue (cap 20), no group approval |
| What must not change | server-side binding to hash, tier, actor and class | `humanOnly` actions, production approval by default, no self-approval by an agent client |
| Information the approver needs | impact of the **set** of plans, not N single views | a stable "waiting for approval" answer with what is needed (exists: `approvalUrl`) |

## 5. Weaknesses found in the current flows

1. **CLI as an agent channel [INFERRED].** The policy treats an agent as "not a person through web or cli" (`packages/policy/src/model.ts:19-22`; `migrationAgentProduction`, `migrations.ts:498-517`: `client === 'mcp' || kind !== 'human'`). A coding agent that runs the user's logged-in CLI is a `human`/`cli` principal, so the "agent production needs a human approval" rule does not apply to it. A production `migration.apply` of class high with low lock risk then needs only the local prompt, which `--yes` skips (`apply.ts:37-56`), and no server-side proof of presence (the kind has no reauth, `actions.ts:983`). The CLI grant has up to 90 days of production authority after one consent (R6). The documentation tells agents to use `agent-help`, but the server cannot tell. This is a design gap, not a bypass of a stated rule; flag it for the owner. Fix ties to proposal P6 (a server-enforced presence requirement bound to the grant, not to the client's self-description).
2. **Typed confirmations are interface-only.** Correct as a misclick guard, but the documentation presents them as a ladder (`design-system.md:154`); they add no enforcement. The binding that protects is the plan hash. Any plan proposal in section 6 must keep the hash as the binding and not shift duty onto the dialog.
3. **Approval re-authentication window is fixed in a frozen DB trigger** (`plan-approvals/up.sql:78`, 300 s) while the policy parameter `reauthWithinSeconds` allows up to 900 s for other rules. Any longer window for approvals needs an additive bundle that replaces the function (the bundle is frozen; a new bundle may `CREATE OR REPLACE` it).
4. **Approval guard accepts any session reauth within 300 s, not one tied to the plan.** The proof is "this person is present", not "this person saw this plan". That is consistent with the design, but it means a proof given for plan A can approve plan B. It is acceptable when the plan hash is shown and sent, as it is (`decision-actions.tsx:63-85`), but it makes the "proof for one bound action" model of ADR-0026 uneven: the CLI path binds a receipt to one hash, the Web path does not.
5. **`approval.approve` is Web-only and per operation**, so a person on the CLI who made a plan that needs approval must switch interfaces (the CLI prints the `approvalUrl`). Not a flaw; a friction source.
6. **Cap of 20 pending approvals per actor and client** (`accept.ts:165-183`) is per `(actor, client)`; many service identities or clients multiply the queue. [INFERRED]
7. **Policy kind `restore.execute` has reauth on every class** while rules for production already require it where needed; the static flag over-asks for drills and under-describes nothing. Minor; listed for proportionality.
8. **Nothing found that is enforced only in the frontend where it should be server-side.** Re-authentication, approval eligibility, self-approval acknowledgement, hash binding, tier and class are all checked on the server. The Web code says so in comments (`reauth.ts:1-12`, `decision-actions.tsx:14-22`), and the paths I read match.

## 6. Proposals (server-enforced, no weaker security)

Common design rules for all proposals:

- Server decides; the interface only displays. Every new check lives in `packages/auth` / `packages/operations` / `packages/policy` and is covered by the engine (`Authorizer`, `withPolicy`).
- Authorization is a record bound to **who** (identity and session or grant), **what** (the set of plan ids and hashes, or a class and scope selector), **where** (subject chain, tier), **how long** (validity window on the database clock), **which actions** (a closed list of action ids), and **how many** uses. Any change of hash, scope, class or tier outside the record makes it not apply and the normal ceremony returns (automatic re-authorization on scope or risk change).
- Frozen items stay frozen: `c1`, `ls1`, plan-hash construction, `fp1`, `ac1`, `se1`, `pv1` and all listed Control Store bundles (`packages/control-store/frozen-bundles.json`). New concepts go into **new additive bundles** and **additive contract fields**; the plan body and its hash are not extended (authorization records reference the hash, they are not part of it). A new policy rule version changes the policy version string, which is allowed (it is how rules evolve).

### P1. Operation authorization window ("one proof, one named set of plans")

- **What.** A person, in the Web App with one fresh proof, authorizes an explicit, named set of plans (or all their active plans that match a selector) for a short window: "these 5 plans, production, class at most high, 15 minutes, apply only". While it is valid, the apply of a listed plan skips the per-plan reauth requirement and the typed text is not asked again; the plan hash, class, tier and actor must still match.
- **Bound to.** identity, session id, `reauth_event_id` of the proof, list of `(plan_id, plan_hash)`, max class, subject chain, allowed actions (`plan.apply`, optionally `approval.approve` for self-approval), `expires_at` (cap 15 min), `max_uses` equal to the list size, state.
- **Where.** New package area `packages/auth/src/authorization/window.ts` (record, check, revoke), consumed by `Authorizer.decide` near `engine.ts:819-824` (accepts a matching window in place of `freshProof`) and by `acceptPlan`'s `requirementMet` (`accept.ts:249-262`). New additive Control Store bundle `authorization-windows` (table, append-only audit via `appendAuditEvent`, guard trigger that checks the reauth event age at creation and uses the DB clock; grants as for `approvals.plan_approvals`). New contracts: `AuthorizationWindow` view, `POST /api/v1/authorization-windows`, `GET`, `DELETE` (revoke), action ids with human-only and a fresh proof; additive in `packages/contracts/src/actions.ts`, REST, SDK.
- **Automatic re-authorization.** Any apply whose plan is not in the list, whose hash changed (`PLAN_STALE` already invalidates), whose class exceeds the max, or whose tier differs from the window's, ignores the window and asks as today. A new plan created by someone else never matches.
- **Interfaces.** Web creates it (one dialog listing the plans and the union of affected objects). CLI uses it via the same step-up receipt model (one step-up for the set, not one per plan, extending `stepup.ts` bindings to a list digest, `se1`/`pv1`-style frozen digests are unaffected; the binding digest gets a new version tag `exponetdb/step-up/v2` for set bindings, leaving `v1` untouched). MCP and REST callers never create windows; they can only run inside one made by their person only if the plan actor is that person, which they are not (agent plans keep the approval path, P2).
- **Value.** Removes (b), (c), (e), (h) repetition: one dialog and one proof for N plans.

### P2. Batch approval of related plans

- **What.** An approver decides a **set** of operations in one action when the server verifies they are alike: same plan kind family, same class, same tier, same product/project scope or same requesting actor, count at most 25, all `awaiting_approval`, all hashes listed.
- **Bound to.** approver identity, session proof (300 s as today), each `(operation_id, plan_hash)` pair, a batch digest over the sorted pairs (JCS, new prefix `exponetdb/approval-batch/v1`), expiry the usual approval window.
- **Where.** `packages/auth/src/approvals.ts`: `approveBatch` that loops the existing `record()` per operation inside one transaction (the DB guard `approval_guard` still checks every row individually, so the frozen trigger is untouched). New REST route `POST /api/v1/approvals:batch` (additive), new action `approval.approve_batch` in the catalog (`clientKinds: ['web']`, human only, same permission and reauth as `approval.approve`). New approval queue UI (`apps/web/src/features/approvals/approvals-page.tsx`): select, see a **combined impact preview** (P7), one dialog.
- **Safety.** A batch is refused with the first mismatch named (hash changed, class differs, the approver does not hold `plans.approve` for one subject): all or nothing, never partial. A batch never mixes agent-origin and person-origin plans unless the person acknowledges both once. No batch for `critical` plans.
- **Value.** Fixes (f), (c) when approving.

### P3. Apply-and-self-approve in one step

- **What.** When the applying person also holds `plans.approve` at the plan's scope, `approval.self-approval` allows it, the plan is not `critical`, and exactly one approval is required, the Apply dialog offers "Apply and approve as myself". The server accepts one request, creates the operation and records the self-approval in the same transaction, using the same proof (R3 allows reuse within 300 s).
- **Where.** `application.ts` `apply()` (`:2607+`) with an optional `selfApprove: true` body field; implemented by calling `approve()` right after `acceptPlan` returns an `awaiting_approval` operation (the trigger needs the operation to exist first, which it does after the insert at `accept.ts:277-296`). Additive REST field; no new bundle. Audit gets both events (`approval.approve`, `approval.self_approval`) as today.
- **Automatic re-authorization.** For `critical` plans, a changed hash, or an unacknowledged self-approval, the old two-step path applies. Cooling is unchanged for critical plans.
- **Value.** Removes the second ceremony in (c), (a with approval), (d) without removing any recorded fact.

### P4. Risk-based confirmation ladder computed by the server

- **What.** The plan response carries a `confirmation` block (additive field on `PlanView`): `{ proof: 'none' | 'fresh' | 'fresh_per_plan', approvals: n, typed: 'none' | 'path' | 'path_and_effect', cooling: seconds | null, why: [...] }`, derived from the plan's actual facts (class, tier, lock risk, destructive, affected resource count, scope, whether a window covers it). The interfaces render exactly that; they stop deriving their own ladder from the class alone.
- **Where.** `packages/policy` (a pure function over the existing `PolicyDecision` and plan facts), `packages/application` (`planView`), `packages/ui-data` and `apps/web` (`confirmFactsOf`, `plan-confirm-dialog.tsx:100-125`). Because the typed path remains interface-only, the server value is advisory for the UI but is also the source for "what will be asked", so the CLI and MCP can state the same thing.
- **Risk examples.** A `high` migration on production with lock severity low, no destructive change, verified staging evidence and a recent backup: proof none, typed path none, just "Apply to production". A `critical` plan keeps typed path and effect. A restore drill into scratch: no reauth (rule-level `reauthWithinSeconds` instead of the kind flag).
- **Constraint.** Lowering a requirement is a safety change under `access.policy-safety` (`access.ts:185`), so it needs an owner and it is introduced with a new rule version. Raising is free.

### P5. Remove confirmations from effect-free plan creation

- **What.** Creating a plan (a `record` action) needs no dialog. The review page is the confirmation, with the full facts; the Apply dialog stays. Keep the dialog only where plan creation itself leaks or reserves something (a credential submission, a role verifier).
- **Where.** `apps/web/src/features/migrations/plan-bundles.tsx:121-150`, `infrastructure/rotate-credential.tsx`, `configuration/lifecycle-section.tsx:214`, `infrastructure/node-detail.tsx:418-460`, `cluster-roles.tsx`. Pure interface change; server unchanged (principle: server never relied on them).
- **Value.** Halves click counts in (a), (c), (e).

### P6. Presence requirement bound to the grant, not to the client's word

- **What.** Close the weakness of section 5.1. Add a grant attribute `attended: true | false` chosen at consent (R6). A CLI grant used without a recent attendance proof (a step-up receipt or an authorization window) is limited to `nonprod` writes and reads; production apply from the CLI needs a window or step-up. Production plans a person applies through the CLI with an `attended` grant after a one-time window for the session pay no further proof inside it.
- **Where.** `packages/auth/src/oauth/consent.ts` (grant restrictions), `packages/auth/src/authorization/delegation.ts` (a new restriction the engine already honors: `restrictionDenial`), additive grant column in a new Control Store bundle, `apps/cli/src/cli/apply.ts` (ask for a window once), `step-up` receipts reused for windows (P1).
- **Value.** Replaces the skippable `--yes` as the only barrier with something the server enforces, while letting an interactive person batch their work.

### P7. Transparent combined impact preview

- **What.** For a batch or a window, the server returns the union: objects affected (targets, clusters, nodes), classes, lock severities, whether data is destroyed, evidence status, and the list of plan hashes, derived only from stored plan bodies (no new data, no live reads; each plan already carries `analysis`/`facts`). The Web App renders it once before the single decision.
- **Where.** `packages/application` (read model over `operations.plans`), `packages/contracts` (additive `PlanSetImpact`), `packages/ui-data` (a block beside `approvals-block.tsx`). Content from untrusted bodies is shown through the existing `UntrustedName`/`MarkedCode`.

### P8. Declared tier relieves onboarding approvals

- **What.** `nodePolicySubject` and `serverTier` use the cluster's declared tier when it is declared `nonprod` and no live production target exists (and the stricter of derived and declared otherwise). A server with a declared nonprod cluster and no target stops needing a production self-approval for its first config changes.
- **Where.** `packages/nodes/src/capability-plans.ts:249-285` and `:308-310` (plus the live re-check `livePolicySubject`, `:290-307`); no schema change (`declared_tier` exists, bundle `01M4V2CT4N8PJ6GZ3YQ1RWK7HD_cluster-declared-tier`). Policy rule version bump for `node.prod-apply-approval`.
- **Constraint.** Declaring a tier already needs production authority (`actions.ts:1691-1696`), so lowering it cannot be done by an attacker with only nonprod authority.

### P9. Chained plans for one intent ("plan set")

- **What.** A **plan set** (a server-side record, not a new plan kind) groups plans created in one go, such as register server, cluster, database and target (b), or retire server bottom-up (e), with an explicit order, one identity and one tier ceiling. One authorization window (P1) then covers apply of the set in order; each plan still binds, applies and verifies on its own.
- **Where.** `packages/operations` (`plan_sets`, referencing plan ids only), `packages/application` (the planners already know the order: `RetirementSection` preflight and registry chain), contracts (additive). Nothing changes inside any plan body or hash.
- **Constraint.** A set never widens what the individual plans allow; if a plan is invalidated, later plans in the set do not run until re-planned (consistent with C-12, C-16).

### P10. Cooling that reflects reality

- **What.** Keep cooling for critical self-approval, but make it a function of facts: waived to zero when the installation has exactly one active human with `plans.approve`, the plan is a restore recovery for a target the Control Plane observes as down, and another owner or the notification channel (OD-21) is told; kept at 600 s otherwise. This is an owner decision and goes through `access.policy-safety` and an ADR; I list it because (g) is the single worst path.
- **Where.** `packages/policy/src/catalog/access.ts:227-275` (new rule version with facts), `approvals.ts:479` (the cooling selection), facts provider for "observed down" in `packages/policy/src/facts.ts`.
- **Note.** Break-glass cannot override this rule (`overridableByBreakGlass: false`), so there is no emergency path today. [OBSERVED]

### Priority and sequencing

| Order | Proposal | Needs new bundle | Needs contract change | Risk |
|---|---|---|---|---|
| 1 | P5 remove record confirms | no | no | none |
| 2 | P3 apply and self-approve | no | additive request field | low |
| 3 | P8 declared tier in node policy | no | no | low |
| 4 | P2 batch approval + P7 impact preview | no (reuses trigger) | additive | medium |
| 5 | P1 authorization window (+ P9 sets) | yes (additive) | additive | medium; central design |
| 6 | P4 server-derived ladder | no | additive field | medium (policy lowering needs owner) |
| 7 | P6 attended grants | yes (additive) | additive | medium |
| 8 | P10 cooling | no | no | owner decision |

## 7. Open questions for the owner

1. Is "agent" meant to include any caller that uses the person's CLI grant unattended (section 5.1)? If yes, P6 becomes a requirement, not an option.
2. May a person who is the sole approver apply and approve in one step for non-critical plans (P3)? The record is kept; the second ceremony is dropped.
3. What is the longest authorization window you accept for production (suggested cap 15 minutes), and for how many plans (suggested 25)?
4. May `criticalCoolingSeconds` depend on facts (P10), or stay a flat value?
5. Should batch approval cross actors (agent plans from several agents) or only one requesting actor?

## 8. Sources read

`packages/auth/src/{approvals,stepup,ceremonies/reauth,oauth/consent}.ts`, `packages/auth/src/authorization/engine.ts`, `packages/contracts/src/actions.ts`, `packages/operations/src/{accept,plans,approval-window}.ts`, `packages/application/src/{application,breakglass,raw-statements}.ts`, `packages/policy/src/{model}.ts` and `catalog/{migrations,registry,nodes,backups,access}.ts`, `packages/nodes/src/capability-plans.ts`, `packages/control-store/migrations/01M46VP9A3AH63EHFZB448Y6MA_plan-approvals/up.sql` and `01M48WRFNFYAY62E1146END05N_registry/up.sql`, `packages/ui-patterns/src/confirmations/*`, `apps/web/src/{lib/api,features/{plans,approvals,reauth,step-up,migrations,infrastructure,configuration,consent}}`, `apps/cli/src/cli/{apply,stepup}.ts`, `exponetdb-docs/02-control-plane/{operations-engine,registry}.md`, `08-auth-and-security/identity.md`, `01-architecture/adr/0026-cli-step-up-browser-handoff.md`.
