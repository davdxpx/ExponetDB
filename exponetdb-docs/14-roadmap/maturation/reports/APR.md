# Workstream APR: approval and confirmation UX

| | |
|---|---|
| Status | Done for the ordered scope (items 1 to 6); P9 (plan sets) not built |
| Date | 2026-12-05 |
| Branch | `feat/maturation-approvals` (no pull request; the orchestrating session integrates) |
| Input | [`discovery/approval-ux.md`](../discovery/approval-ux.md), decisions D-7 to D-12 of [`decisions.md`](../decisions.md) |
| Accepts | nothing; every gate stays the owner's |

Labels as in the initiative README: **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **PLANNED**.

## 1. What changed

Every rule is enforced by the server; the interfaces only render the
server's answers.

| Item | Decision | What | Where | State |
|---|---|---|---|---|
| 1 | D-7 / P3 | Apply and self-approve in one request: `POST /plans/{id}/apply` takes `selfApprove { planHash, acknowledgeSelfApproval }`; the operation is accepted and the self-approval recorded in one transaction with one proof; the approval guard (EXR01) checks the row as before; `approval.approve` is authorized for the same caller and subject; `operation.accepted`, `approval.approve` and `approval.self_approval` are audited. Only for the plan's own person in a Web App session, a non-critical plan and exactly one required approval; otherwise `SELF_APPROVAL_TWO_STEP` (409, reason) before anything is accepted; a refused approval undoes the acceptance. Critical plans keep the two-step path and the cooling. The Web apply dialog offers "Also approve it as myself" only when the server says `selfApproveInOneStep` | `packages/auth/src/approvals.ts` (`oneStepSelfApproval`, `oneStepPlanRefusal`), `packages/application/src/application.ts` `apply()`, contracts `ApplyPlanRequestSchema`, `apps/web/src/features/plans/decision-actions.tsx` | IMPLEMENTED, TESTED LOCALLY |
| 2 | D-10 / P8 | Node policy subjects use the cluster's effective tier, the stricter of derived and declared: a declared `nonprod` cluster without a live target is nonprod; a declared `prod` cluster is prod whatever its targets; a server is nonprod only when every cluster is. Rule `node.prod-apply-approval` is version 3 | `packages/nodes/src/capability-plans.ts` (`effectiveClusterTier`, `nodePolicySubject`, `serverTier`), `packages/policy/src/catalog/nodes.ts` | IMPLEMENTED, TESTED LOCALLY |
| 3 | D-9 / P2 + P7 | Batch approval: `GET /approvals/impact?operations=…` (combined impact from stored plan bodies only: targets, clusters, nodes, classes, tiers, kinds, lock severities, destructive, evidence, actors, hashes, `alike`, `digest`) and `POST /approvals/batch-approve` (human, Web only, one proof): alike set (one kind family, class and tier, never critical), each hash and the digest of the shown impact named, own plans and several requesters acknowledged; all or nothing (`APPROVAL_BATCH_REFUSED` names the first operation and the reason); every operation authorized at its subject and approved exactly as a single approval (frozen trigger checks every row); operations locked in id order; cap is rule `approval.batch-limits` (`maxItems` 25, raising is owner-only). Web: queue selection, combined preview, one warning dialog | `packages/auth/src/plan-sets.ts`, `approveBatch` in `approvals.ts`, `apps/web/src/features/approvals/batch-approve.tsx`, `packages/ui-data/src/plan/plan-set-impact-block.tsx` | IMPLEMENTED, TESTED LOCALLY |
| 4 | P4 | `GET /plans/{id}` carries `confirmation` (REST plan read only; not MCP, not lists): proof (window, sources `action`/`policy`/`cli_production`), approvals, a critical self-approval's cooling, human-only, the typed misclick guard, `selfApproveInOneStep`, `why` codes, `ruleIds`. Derived from the stored decision, the kind, the class and the current self-approval policy; unknown inputs make it stricter. The Web plan confirm takes the stricter of the server's `typed` and the class; the apply dialog lists the requirements; the CLI prints them on `plan apply` | `packages/application/src/confirmation.ts`, `PlanReadSchema` in `packages/contracts/src/rest/resources.ts`, `packages/ui-patterns/src/confirmations/plan-confirm-dialog.tsx` (`typed` prop), `packages/ui-data/src/plan/confirmation-requirements.tsx`, `apps/cli/src/cli/apply.ts` | IMPLEMENTED, TESTED LOCALLY |
| 5 | D-8 / P1 | Authorization windows: new additive bundle `01M93Y8Y45Z9G5RCGX6NM0VH4E_authorization-windows` (windows and their plan lists in `approvals`; guards on the database clock: proof of at most 300 s at creation, live session or active CLI grant with a confirmed window step-up, at most 15 min and 25 plans, plans written only in the creating transaction, own active plans at their hash through the same client, one use at a time before expiry and while unrevoked, never deleted; wider `stepup.step_ups` action check). Contracts: list, preview, create, revoke (`own_grant`, Web and own CLI); `AUTHORIZATION_WINDOW_REFUSED`; rule `authorization.window-limits`. The apply use case matches a window only when the request has no proof of its own and the plan needs one; the window then stands for the proof in `freshProof` and in both `requirementMet` paths (access, registry); the use is counted and audited (`authorization_window.used`) in the same transaction. CLI: step-up binding v2 (`exponetdb/step-up/v2`, adds the set digest; v1 byte for byte unchanged, pinned by a test) and `exponetdb plan authorize pln_… pln_…`. Web: "Authorize several of your plans at once" on the approvals page with the combined preview and revoke | `packages/auth/src/authorization/windows.ts`, `engine.ts` (`WindowProof`), `packages/auth/src/access/apply.ts`, `packages/registry/src/{policy,apply}.ts` (one field, one line), `packages/auth/src/stepup.ts`, `apps/web/src/features/approvals/authorization-windows.tsx`, `apps/cli/src/commands/plan.ts` | IMPLEMENTED, TESTED LOCALLY |
| 6 | D-12 / P6 | A person's CLI grant without a proof of presence is unattended for production writes: `plan.apply` of an active plan whose tier is production, or that names a target, cluster, node or server of unknown tier, from the person's CLI needs a redeemed step-up receipt or a matching window (`REAUTH_REQUIRED`); `--yes` never suffices; the step-up request accepts such plans; nonprod CLI flows unchanged; a repeat of an accepted plan only answers its operation | `application.ts` `apply()` and `requestStepUp()`, `confirmation.ts` (`productionWrite`) | IMPLEMENTED, TESTED LOCALLY |

Not built: **P9** (server-side plan sets with an order). Windows cover plans
that exist at the same time; a chain whose next plan needs the previous one's
result (server, cluster, database, target; retirement bottom-up) still gets
one proof per link where the links are planned more than 15 minutes apart.
PLANNED for the owner's decision.

## 2. Interruption counts, walkthroughs (a) to (h)

Counted as in the discovery report (dialog confirms, typed fields,
checkboxes, re-authentications, approval decisions; R = one
re-authentication). Estimates from the code paths, as in the discovery; the
plan-creation confirms (P5) belong to WEB-1 and are counted unchanged here.

| Walkthrough | Before | After (this workstream) | What changed |
|---|---|---|---|
| (a) 5 bundles staging, then prod (with approval) | 9 + R (I1, I2; I3, I4, I5; ack, approve dialog, typed path) | 6 + R | D-7: the approval rides on the apply dialog (one checkbox) instead of ack, dialog and typed path again; one proof |
| (a) without approval | 5 to staging, 5 to prod | unchanged | nothing to remove server-side |
| (b) server, cluster, database, target | 12 to 15, 1 to 3 R; node changes on a fresh staging cluster met production self-approvals (3 each) | 10 to 13, 1 to 3 R; no production self-approval on a declared nonprod cluster | D-10; D-7 for the production target's approval |
| (c) rotate 3 roles, prod | 21, 1 to 2 R, 3 self-approvals | 12, 1 R (D-7 per plan), or 3 applies plus one batch decision (≈ 11) | D-7, D-9; with a window one proof for the three applies |
| (d) enroll node, change config | 18 to 26, 2 R | 15 to 21, 2 R (Web); on a declared nonprod cluster no self-approval | D-10, D-7 on production; CLI: unchanged per link (sequential plans) |
| (e) retire server (2 DBs) | 50 to 70, 2 to 4 R | 48 to 68, 1 to 3 R | windows cover the non-critical retirements planned together; critical decommissions unchanged by design |
| (f) approve 10 agent plans | 30 to 40, 10 page loads, 1 to 2 R | ≈ 14 (10 selections, button, 1 to 2 acknowledgements, confirm), 1 page, 1 R | D-9 with the combined preview |
| (g) recovery restore (critical) | ≈ 20, 3 R, 600 s cooling | unchanged | D-7 and D-9 exclude critical plans; D-11 keeps the cooling flat |
| (h) ten admin changes in one sitting | 30 to 50, 2 R per 10 minutes (one per 5 minutes) | ≈ 34 to 54, 1 R for up to 15 minutes whatever the pauses | D-8: one window over the ten role-binding plans; the selection adds about four clicks, the re-authentications go away |
| CLI production apply (D-12) | local prompt, skipped by `--yes`; no server-side proof | one step-up per production apply, or one per set with `plan authorize` | deliberately more ceremony for unattended production writes |

## 3. Tests (all run in this container, real PostgreSQL 17)

| Suite | Result |
|---|---|
| `apps/server/test/http-approval-ux.int.test.ts` (new, 17): D-7 one step, stale proof, changed hash, no-approval and critical plans, CLI bearer; D-9 impact and batch, all or nothing on a changed hash and on a wrong digest, missing permission on one item, two requesters, two approvers with overlapping sets at once (one wins, the other refused as a whole), bearer refused; P4 requirements; D-8 one proof for three plans with counted, audited uses, revoked / expired (database clock) / lower class fall back, fresh proof at creation, critical and another person's plan refused, DB guards (no rewrite, no late list, no delete, no stale proof); D-8 CLI step-up v2 for a set; D-12 staging unchanged, production refused without and applied with a step-up | pass |
| `node-operations.int.test.ts` (26, 3 new for D-10; one adapted for D-12: the CLI apply without proof is now asserted refused, the proof a redeemed receipt carries is given) | pass |
| `cli-import.int.test.ts` (3; A8 adapted for D-12: `--yes --no-input` asserted refused, then the step-up confirmed in the browser) | pass |
| `http-stepup`, `http-registry`, `mcp-plans`, `mcp.int` (parity helper: `confirmation` is REST-only), `http-auth.int`, `http-performance`, `http-raw-statement`, `http-registry-tier`, `mcp-adversarial`, `mcp-data`, `mcp-smoke`, `http-breakglass`, `http-drift-accept`, `http-role-verifiers`, `http-nodes`, `http-migrations`, `http-backups`, `agent-e2e`, `node-credential-rotation`, `node-lifecycle` | pass |
| Control Store integration (118, the upgrade list gains the new bundle), auth integration (145) | pass |
| Unit: contracts 222, policy 124, auth 130 (plan sets, step-up v1 stability), application 79, nodes 38, server 218, CLI 233, web 2524 (batch, windows, one-step apply with axe; truthful states), ui-patterns confirmations 81 | pass |
| `bun run typecheck` (29 tasks), `check`, `boundaries`, `golden:check`, `secrets`, `verify:generated`, `third-party`, `ui-safety` | pass |
| Browser e2e (`mcp-approval.e2e` 3, `web-review.e2e` 4), Web App built, real Chromium | pass |

Test changes to existing suites are additions or adaptations to a decided
behavior change (D-12, P4's REST-only field, a new bundle id, the window
actions in the `own_grant` allowlist); none was skipped or weakened.

## 4. Contracts, bundles, shared files

- Additive contracts: `ApplyPlanRequest`, `PlanSetImpact`, `ApprovalBatchRequest/Result`, `AuthorizationWindow*`, `ConfirmationRequirements` on `PlanRead`, `StepUpRequest.plans`; errors `SELF_APPROVAL_TWO_STEP`, `APPROVAL_BATCH_REFUSED`, `AUTHORIZATION_WINDOW_REFUSED`; actions `approval.approve_batch`, `approval.impact`, `authorization_window.{create,list,revoke,preview}`; id prefix `awn_`. No MCP tool or schema changed (MCP output schemas and tool digests are untouched).
- Frozen items untouched: `c1`, `ls1`, `ac1`, `se1`, `pv1`, `fp1`, plan hash, frozen bundles, step-up v1 digests (pinned).
- New bundle `01M93Y8Y45Z9G5RCGX6NM0VH4E_authorization-windows` depends on `01M6VGR6HJW1C82CC3N1ADVWVK`; if another workstream adds a bundle on the same parent, the DAG holds both, and `registry-schema.int.test.ts`'s applied list needs both ids at integration.
- Policy: new rules `approval.batch-limits`, `authorization.window-limits`; `node.prod-apply-approval` version 3.
- For AGT: `views.ts` is unchanged; `confirmation` is added in `application.plan()` (REST `GET /plans/{id}`) from `packages/application/src/confirmation.ts`.
- For BG and SEC: `packages/registry/src/apply.ts` gained one guarded branch in `requirementMet` (a matched window stands for the reauth proof) and `RegistryActor.windowId` in `policy.ts`.

## 5. Limits and open points for the owner

1. ~~The browser step-up page for a window shows only the bound action~~: fixed for REV-APR P1-1 (§8); the page shows the server's combined impact of the plans, each in words, and the binding digest.
2. The batch dialog asks for no typed path (a checklist instead); the typed path is a misclick guard only and the server binds every hash and the digest of the shown impact.
3. A window covers `plan.apply` only: never an approval, never a cooling period, never a critical plan.
4. D-12 treats unknown tier as production for CLI applies (fail closed); a fresh staging cluster declared `nonprod` is nonprod.
5. P9 (ordered plan sets) not built, see §1.

## 6. Environment note

The pinned Playwright of the repository looks for
`chromium_headless_shell-1194`; this container has build 1243. The e2e run
used a container-local symlink (`/opt/pw-browsers/chromium_headless_shell-1194/chrome-linux/headless_shell`
to the installed headless shell); nothing in the repository changed for it.
The full e2e matrix (`bun run test:e2e`) and the lab and host suites were
NOT EXECUTED here.

## 7. Follow-up from the browser walkthroughs (2026-12-05, evening)

The orchestrating session forwarded findings of UXT-2, UXT-3 and UXT-4 in
this workstream's area. `origin/main` (PR #79) is merged into the branch.

| Finding | What was done | State |
|---|---|---|
| UXT-3 F-4a, UXT-2 F5: the dialog calls the plan id "Target" and asks to type it | `confirmation.subject` names the real subject (target, cluster, node, server, person, policy rule, project, product, environment, installation), its label (a record a plan creates is named by the plan's own display name) and what is typed; the dialog's row label, typed-field name and gate text come from it | IMPLEMENTED, TESTED LOCALLY |
| UXT-3 F-4b, UXT-2 F5: "This changes a production target" for a role binding, a server record or a policy | `subject.production` (yes, no, unknown; an access change uses its computed coverage); the frame and the dialog say "This changes a production target." only for a target, "This change covers production." otherwise, and "Its tier is not known, so it is treated as production." for unknown; a change the server says does not touch production loses the frame. The apply and verify indicators still say "on the target" for every kind (kept so the visual baselines stay valid; open UI item) | IMPLEMENTED, TESTED LOCALLY (indicators open) |
| UXT-3 F-4c, UXT-2 F11: "Operation … is queued" beside SUCCEEDED | the apply message names the operation without a state | IMPLEMENTED, TESTED LOCALLY |
| UXT-3 F-4d, UXT-2 F10: the change only as JSON | `confirmation.summary`: one sentence with `{fact}` placeholders and up to 12 facts, ids resolved to registry and person names, for every plan kind (dedicated wording for role bindings, policy settings, identity changes, migrations; the catalog title, the subject and the content's members otherwise); the Web App shows "In words" above "Technical details: the stored change"; names stay untrusted text | IMPLEMENTED, TESTED LOCALLY |
| UXT-4 F7, UXT-2: an approver's re-authentication nobody announced | `confirmation.approve` (proof of at most 300 s, self-approval acknowledgement); "Before you start" on the plan page lists the applier's and the approver's requirements while the plan is active | IMPLEMENTED, TESTED LOCALLY |
| UXT-3 F-13: no step-up for a production role binding and an API key | verified: with the proof aged past 300 s both answer `REAUTH_REQUIRED`, and the apply passes after a fresh proof; the walkthrough had just signed in (`http-approval-ux.int.test.ts`) | TESTED LOCALLY, no defect |
| UXT-2 F5: miscalibrated classes | recorded, not applied: OD-90 (declaring a nonprod cluster tier), OD-91 (decommissioning a nonprod target), OD-92 (a confirmation for credential submissions), OD-93 (the approver's second typed path), OD-94 ("Plan this again" after a failure); decision D-20 of [`decisions.md`](../decisions.md) | PLANNED (owner) |

Measured counts of UXT-4 (actions are clicks, typed confirmations and
re-authentications as the walkthrough counted them):

| Task | Before (UXT-4) | After |
|---|---|---|
| Two-person production approval | 8 actions, 2 typed, 0 or 2 re-authentications, the approver's unannounced | 8 actions, 2 typed, 0 or 2 re-authentications, both announced on the page before anyone starts; OD-93 would remove the second typed path |
| One person, own production change that needs one approval | apply (3) and self-approval (ack, approve, type, confirm: 4) = 7, 1 or 2 re-authentications | 4 (apply dialog, typed path, "Also approve it as myself", confirm), 1 re-authentication (D-7) |
| Recovery after a failed operation, same person | new plan, apply, self-approval: 8 | new plan and one-step apply: 4 to 5 (D-7); several re-plans share one proof with an authorization window (D-8); a second approver still decides anew (the approval binds the plan hash) |

Tests added: `http-approval-ux.int.test.ts` now 20 (subject and summary
of a role binding with an untrusted display name, a server record, a
production target; the approver's requirement; F-13); the Web plan page
test for the real subject, the summary, "Before you start" and the
apply message (axe); four page tests that pinned the replaced wording
assert the new text. Web 2525, ui-patterns 1141, ui-data 775, contracts
222 pass.

## 8. Review REV-APR: findings and resolution

Review of `d7a5aa7` ([`reviews/REV-APR.md`](../reviews/REV-APR.md) on
`feat/maturation-review-apr`), verdict "merge after fixes". Resolved in
`f8234de` (and follow-ups listed below); `origin/main` merged before.

| Finding | Resolution | Evidence |
|---|---|---|
| **P1-1** CLI window step-up confirmed blind | The window step-up's plan set is kept beside the step-up (new additive bundle `01M9448J7KT2DYMG3G1RGW5ASH_step-up-plan-sets`: written only in the step-up's creating transaction, at most 25 plans, never changed or deleted); every step-up read (`GET`, `POST`, confirm, cancel) carries `plans`, the server's `PlanSetImpact` of those plans with each plan's readable summary, from the server's records only; the page shows the action in words, the binding digest, the set digest, count, tiers, classes, targets, destructive changes and every plan in one sentence with its facts (untrusted names inert), and offers no confirmation when the plans cannot be shown; window creation checks that the stored set's digest is the request's. The CLI-window "nonprod only" fallback was not needed | `http-approval-ux.int.test.ts` "step-up binding v2" (the person's read shows both plans with summaries and the preview's digest; the stored set cannot be deleted); Web `step-up-page.test.tsx` (window set in words, digest shown, markup inert, axe; no plans means no confirmation) |
| **P2-1** per-plan step-up shows only a hash | The `plan.apply` step-up shows its plan the same way (kind, target path, tier, class, summary) | `http-approval-ux.int.test.ts` D-12 (the production plan's step-up read: one plan, prod tier, target path, migration summary); Web step-up tests (hash in the row and in the set) |
| **P2-2** M3 survives | Test: a developer (may apply, holds no `plans.approve`) applying a production non-transactional migration with `selfApprove` is refused `PERMISSION_DENIED`, the plan stays active | `http-approval-ux.int.test.ts` "REV-APR P2-2"; mutation applied (authorize removed): the test fails; reverted |
| **P2-2** M6 survives | Test: the developer's waiting migration and the owner's waiting target registration in one batch, with every acknowledgement, are refused `kind_families_differ`; no approval is recorded | same test; mutation applied (alike reduced to critical only): the test fails; reverted |
| **P2-2** M4 survives | Engine unit test: a window counts as a proof only for `plan.apply` (not `approval.approve`, `approval.approve_batch`, a reveal, window creation, an access change, or no action) and only for a person in the Web App or their own CLI (not MCP, not a service account) | `packages/auth/test/window-proof.test.ts`; mutation applied (action gate removed): the test fails; reverted |
| **P3-1** D-12 skips inline production actions | Decided: D-12's scope is stated as applies of stored plans (authorization.md §6.3); `connections.cancel` (class low, one statement) stays outside. Proposal for the owner: extend the unattended check to inline actions on production subjects (an OD number to be assigned by the orchestrating session) | documentation |
| **P3-2** confirmation and CLI ignore a window | `PlanRead.confirmation.coveredByWindow` names a live window of the caller that covers the plan (read-only; the apply matches and locks again); the CLI line and the Web requirements say "no step-up / no new confirmation: window … covers it until …" | integration (window test reads `coveredByWindow`), CLI unit test |
| **P3-3** documents claim the page shows the digest | ADR-0026 addendum and APR §5 corrected to the page as built | documentation |
| **P3-4** CLI window audit lacks client and grant | `authorization_window.create` and `.used` from the CLI record `clientId`, `grantId` and the step-up proof time | code; covered by the CLI window test's flow |
| **P3-5** v1 digests recomputed, not pinned | Two literal vectors (`plan.apply`, token reveal) added beside the equivalence check | `packages/auth/test/stepup-binding.test.ts` |
| **P3-6** kind family mixes access kinds | The family of an `access.*` kind is the whole kind (a batch of role grants never carries a policy change or an erasure); `access.policy_settings.update` is never covered by a window (`AUTHORIZATION_WINDOW_REFUSED` `policy_change`, preview `alike` names it, the CLI step-up request refuses it) | integration "REV-APR P3-6", unit `plan-sets.test.ts` |
| **P3-7** D-10 residual | Accepted residual of D-10, documented as an operator note: declare `prod` on any cluster that may hold production data | `07-node-agent/control-plane.md` |

Also from the orchestrating session: decision D-17 of this workstream is
renumbered D-20 (the range D-20 to D-24 is APR's).

Browser end-to-end (`bun run test:e2e`, built Web App and design system,
real Chromium with the container-local headless-shell link of §6): first
run 48 of 52 passed; the failures were caused by this workstream's text
changes and are fixed: `web-cross-surface` waited for the old apply message
("Operation … is …"; UXT-3 F-4c replaced it, the locator now waits for
"Applied: operation …"), and the `/visual` frame of the apply indicator
changed with "The change ran." (reverted to "The change ran on the
target.", so neither baseline set changes; the indicators' "target"
wording for plans without a target stays an open UI item);
`web-hostile-content` failed once and passed alone. Rerun of the three
files: 7 of 7 pass.

Tests after the fixes: `http-approval-ux.int.test.ts` 22, `http-stepup`,
`cli-import`, `mcp.int`, `node-operations`, `http-registry`, `mcp-plans`
(76), Control Store integration 118; unit: contracts 222, auth 132,
application 79, server 218, CLI 237, ui-data 775, web 2527.

### 8.1 Round 2 (REV-APR verdict: merge)

| Finding | Resolution | Proof |
|---|---|---|
| **R2-P3-1** M8b survives (window session or grant binding) | Two tests: a window created in one Web App session does not serve the same person's second session, nor another person; a CLI window does not serve the same person's second grant, nor another person's grant; the creating session or grant still applies every listed plan | `http-approval-ux.int.test.ts` "REV-APR M8b" (both); M8b re-applied here: both fail, then restored |
| **R2-P3-2** duplicate plan in a step-up request answers 500 | `StepUpRequest.plans` refines "each plan once" like the window request: `422 VALIDATION_FAILED` (the catalog's status for this code) | the CLI M8b test |
| **R2-P3-3** step-up page lists an inactive plan as active | `PlanSetItem.state` (additive, optional): the plan's state now, an active plan past its expiry by the database clock read as `expired`; the step-up read fills it. The impact block marks each non-active plan in words; the page disables confirm with the reason | server test (states `active`, then `consumed` after apply); web "never lists a plan that can no longer be applied as active" |
| **R2-P3-4** N1 (stored-digest check) survives | Not done in this round: defense in depth, the binding and the stored set come from one list in one transaction; open for a later test that tampers the stored set with triggers disabled | — |
| **R2-P3-5** "Set digest" on a single `plan.apply` | `PlanSetImpactBlock` takes `showDigest`; the step-up page passes `false` for `plan.apply` (the plan's hash and the binding digest stay) | web "a single plan applied on its own shows its hash, not a set digest" |

The windows bundle keeps its `dependsOn` (the fork with STB-02's bundle is
ordered deterministically and asserted in `registry-schema.int.test.ts`).

Round 2 runs (this container, real PostgreSQL 17): root `typecheck`,
`check`, `boundaries`, `golden:check`, `golden:history origin/main`
(453 vectors, 21 frozen bundles, 80 MCP tool versions unchanged),
`verify:generated`, `secrets` pass; `http-approval-ux`, `http-stepup` and
`mcp.int` 45 of 45; CLI 237, Web App 2529, ui-data plan 122; `bun run
test:e2e` 52 of 52.

## 9. Round-2 walkthrough findings in approvals (2026-12-06)

The walkthroughs on `main` at `694e65c9` (round-2 UXT-5 and UXT-4) found the
items below. This change carries the server, contract, MCP and CLI parts.
The Web App parts follow once WEB-1 has landed: the reject dialog's reason
field, the cards, the plan page of a canceled operation (UXT-4 N5) and
"Approved by" on the plan page.

| Finding | Resolution (server, contracts, MCP, CLI) | Proof |
|---|---|---|
| **UXT-5 N2** (P2) a rejection has no reason | `POST /approvals/{id}/reject` takes an optional `reason` (1 to 1000 characters, not blank, no control characters except tabs and line breaks). It is stored once with the decision: additive bundle `01M969TV2ZSQF76DTK1NA6PF2X` adds a nullable column with a check, which an approval never fills. The audit event records it verbatim as `reason`. It is returned on `Approval`, on the operation (`approval.reason`) and on `GET /plans/{id}` and `plan_get` (`approval`), always as untrusted text. The agent's `resolution.reason` points at `approval.reason` and says when no reason was given. The CLI's `operation show` quotes it line by line. | `http-approval-ux` "round 2" (REST, MCP, audit, validation), `agent-views.test.ts`, CLI `operation-views.test.ts` |
| **UXT-5 N3** (P2) identical queue cards | Each queue item carries `summary` (a migration plan names up to five migrations and counts the rest; the summary previously counted a field migration plans do not have), `targetPath`, `requester` (person, via, client id and the client's own name) and `expiresAt` (the end of the approval round, database clock) | `http-approval-ux` "N3", `plan-summary.test.ts` |
| **UXT-5 N6** (P3) a self-cancel reads as a rejection | `OPERATION_CANCELLED` on an operation's `failure` carries `reason` `approval_rejected` or `canceled_by_requester`, each with its own remediation. A requester's own cancel resolves `none` with "Its requester canceled it" | `http-approval-ux` "N6", `agent-views.test.ts` |
| **UXT-5 N10** (P3) the approver is not named | `approval.decisions` on the operation and the plan read: who decided and when, by the audit's pseudonym (`human #n`); the display name only for a person holding `access.read` in a Web App session, never an email (REV-APR rounds 3 and 4, OD-8 (a)) | `http-approval-ux` "N10" |
| **UXT-5 N11** (P3) an expired plan reads `active` | The read layer was wrong: the stored state changes only when something touches the plan. `GET /plans`, `GET /plans/{id}`, `plan_get` and `plan_list` now show `expired` past `expires_at` (database clock), and the `state` filter matches what a read shows. Apply still answers `PLAN_EXPIRED` | `http-approval-ux` "N11" |
| **UXT-4 N5** (P2) canceled operation's plan page shows live requirements | Web only: pending WEB-1 | — |

MCP: `operation_get`, `operation_list`, `operation_cancel` and `plan_apply`
are at version 6, `migration_verify` at 7 and `plan_get` at 3, all above
main's pins (golden history: 91 versions unchanged, 6 newly pinned).
`plan_get` is now open world. The other plan tools leave out the new
`approval` round, so their versions stay, and the whole served tool list
stays under its 220 000-character bound.

### 9.1 REV-APR round 3 (verdict: merge after one fix)

| Finding | Resolution | Proof |
|---|---|---|
| **P2** every reader of an operation or plan saw the approver's display name or email (OD-8 (a)) | A decision carries `approverLabel` (`human #n`, the audit's pseudonym) always. `approverName` is the identity's display name only for a person holding `access.read` (decided by the engine on `identity.list`) in a Web App session; it is null for a viewer and for every delegated principal (an agent, a service account, the person's own CLI: REV-APR round 4), and never an email. The queue's `requester` gets `label`, and its `name` is the display name only (approvers only; never an email; whether approvers without `access.read` keep seeing it is owner question [OD-97](../../../00-product/open-decisions.md#od-97-the-requesters-name-on-the-approval-queue)). `clientName` is the client's own name, not personal data | `http-approval-ux` "round 3 (OD-8 (a))": the owner with `access.read` sees the name, a viewer (REST operation and plan) and an MCP client with `targets.read` only (`operation_get`, `operation_list`, `plan_get`) see only the label, no email anywhere, including the queue |
| **P3** the reason's character check was narrower than the MCP escape set | The contract and the bundle's check refuse the same set MCP escapes (C1 including U+009B, bidi, zero-width, U+2028/2029, tag characters). The contract says the reason is permanent and must hold no personal data or secrets; the reject dialog's hint follows with the Web part | `http-approval-ux` N2 (U+009B, U+202E, U+200B, U+2028, U+E0041 refused); the PostgreSQL regex probed |
| **P3** an expired plan named a covering window | `coveredByWindow` is null unless the plan reads `active` | `http-approval-ux` "names no covering window" |

The unreleased MCP versions of round 2 (`operation_*` and `plan_apply` 6, `migration_verify` 7, `plan_get` 3) were re-pinned in place: they never reached `main`, and golden history against `main` still reports 91 unchanged and 6 newly pinned.

### 9.2 The Web App part (after WEB-1, `main` at `53eceba3`)

| Finding | Web App change | Proof |
|---|---|---|
| UXT-5 N2 | The reject dialog has a "Reason (optional)" field. Its hint says who reads it and that it is permanent (no personal data or secrets). The server's character set is refused before sending, and the reason is sent only when not blank. | `plan-page.test.tsx` "rejects with a reason in words" |
| UXT-5 N3 | Each card shows the summary sentence (facts inert), the target, "Requested by" (display name where served, else `human #n`), the client's own name marked unverified, and "Decide by" | `approvals-page.test.tsx` "tells two waiting changes apart" |
| UXT-4 N5 | For a canceled operation the plan page shows the approvals row as rejected, expired or canceled. The policy row is neutral and the apply row reads "Never ran" (`ui-data` `applyVerifyChecks`, shared with the operation page). No row waits. | `plan-page.test.tsx` "a canceled operation waits for nothing", `ui-data` `plan-checklist.test.tsx` |
| UXT-5 N10 | "Rejected by" / "Approved by" with the name or pseudonym as served, and the decision time | the same plan page test |
| Agent warning keyed on `actor.agent` | Still keyed on `actorClient === 'mcp'`, with a TODO: AGT's `ActorSchema.agent` is not on `main` yet | — |


### 9.3 WEB-1's round-2 hand-over (UXT-4 F9 to F11, authorization window time)

| Item | Resolution | Proof |
|---|---|---|
| UXT-4 F10: the approver sees only a hash | The approve dialog shows "What it changes": the plan's summary sentence (from the queue item, else the plan read), with facts inert, above the hash | `plan-page.test.tsx` "shows the approver what the plan changes in words" |
| UXT-4 F11: anonymous approval rows | Covered by N3 (the change in words, the requester, the client, the deadline). A plan that overrides rules also says on its card that it runs under break-glass. The grant's end time is not in the plan view, so the card points to the plan page, which names the grant. | `approvals-page.test.tsx` "tells two waiting changes apart", "runs under break-glass" |
| UXT-4 F9: no "plan again" action | Stays owner question OD-94 (not decided) | — |
| A window's expiry printed "dated in the future" | Waits for WEB-1's shared `formatUntil` / `DeadlineTime` (on `506bde3a`, not yet on `main`); done at the next merge of `main` | — |

### 9.4 Merge with AGT (`main` at `99815b62`): one N6 and one N11

| Finding | Kept | Dropped |
|---|---|---|
| UXT-5 N6 (a cancel by the requester read as a rejection) | AGT's rule and text. Only the cancel event naming the plan's own actor counts as the requester's own cancel (another person canceling does not), and the remediation is state-aware, lease loss included. APR's `failure.reason` tokens `approval_rejected` and `canceled_by_requester` stay on top, computed from that same rule. A rejection keeps APR's remediation pointing to `approval.reason`. | APR's second `canceled_by` column and its weaker rule (any `canceledBy` counted as the requester) |
| UXT-5 N11 (an expired plan read `active`) | AGT's `past_expiry` on the plan read and the list filter by the state a read shows, both on the database clock | APR's duplicate `effective_state` column |
| Agent note on the queue and the plan page | Keyed on the actor's `agent` fact (AGT), with the MCP client as the fallback when the fact is absent | the `actorClient === 'mcp'` TODO |

MCP: `operation_get`, `operation_list`, `operation_cancel` and `plan_apply` are at 7, `migration_verify` at 8 and `plan_get` at 4, above AGT's pins (golden history against `99815b62`: 128 unchanged, 6 newly pinned). The catalog digests and replay transcripts were re-pinned.

### 9.5 Final merge with `main` (`a791bf6e`: BG, DBX, the four-part version)

- **Bundle chain.** `01M969TV2ZSQF76DTK1NA6PF2X` (approval-rejection-reasons) now depends on BG's last bundle, `01M96G9ST4PVC4CPVXT2PFJSH8` (breakglass-row-holds). The registry-schema test lists it after that bundle.
- **Approval queue.** BG's `breakGlass` (grant, state, end, approvable) and APR's card fields sit side by side. The card now names the grant's end, or says the grant has ended, and falls back to the overridden-rules note where a plan carries no grant. A window's end is a `DeadlineTime` ("in …"), no longer "dated in the future".
- **MCP.** With BG's fields the served tool list went over its 220,000-character bound. The MCP operation and plan tools therefore carry the approval round without `decisions`: outcome, deadline and a rejection's reason (untrusted). Who decided is a Web App and REST read only. `operation_get`, `operation_list`, `operation_cancel` and `plan_apply` are at 7, `migration_verify` at 8 and `plan_get` at 6, one above main's pins (golden history: 138 unchanged, 6 newly pinned). The catalog digests and replay transcripts were re-pinned.
