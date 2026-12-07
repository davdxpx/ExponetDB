# REV-APR: adversarial review of the approval and confirmation UX (workstream APR)

| | |
|---|---|
| Reviewer | REV-APR (independent; did not write the change) |
| Date | 2026-12-05 |
| Reviewed | `feat/maturation-approvals` at `d7a5aa7` (checked out as `feat/maturation-review-apr`), diff `origin/main...HEAD` (74 files) |
| Inputs | `CLAUDE.md`, [`decisions.md`](../decisions.md) D-7 to D-12, [`discovery/approval-ux.md`](../discovery/approval-ux.md), [`reports/APR.md`](../reports/APR.md) |
| Code changed by this review | none (one scratch probe test and eight scratch mutations were run and removed; the working tree is clean) |

## Verdict

**Merge after fixes.** The server-side enforcement is sound for D-7, D-9,
D-10, D-12 and the Web half of D-8: every rule I attacked is decided by the
server, on the database clock where it matters, and the tests I could break
on purpose mostly noticed. One finding blocks the merge: the CLI half of
D-8 makes the person confirm an authorization window **blind** (P1-1),
which, under exactly the threat D-12 was written for (a coding agent driving
the person's logged-in CLI), turns one uninformed browser click into up to
25 production applies. Fix P1-1 (or keep CLI windows to `nonprod` until it
is fixed) and add the missing server tests of P2-2; the P3 items can follow.

## Findings

### P1-1 The browser confirmation of a CLI authorization window shows nothing about the plans it authorizes · CONFIRMED

- **Where.** `apps/web/src/features/step-up/step-up-page.tsx:50-53` (no
  message key for `authorization_window.create`, so the action is rendered
  as an untrusted raw name), `:186-230` (the page shows client, action, the
  plan hash when there is one, and the expiry; nothing else);
  `packages/contracts/src/rest/migrations.ts:1077-1094` (`StepUp` carries no
  plan set, count, tier, class or target); the impact is shown only in the
  terminal, `apps/cli/src/commands/plan.ts:270-283`.
- **Scenario.** An agent driving the person's CLI plans up to 25 additive
  production migrations (it can first apply them to staging unattended, so
  `migration.staging-evidence` passes and, by default, no approval rule
  fires), runs `exponetdb plan authorize pln_… …`, and the person's browser
  opens the step-up page. The person sees "ExponetDB CLI",
  `authorization_window.create` and a code, and confirms. For 15 minutes the
  agent then applies every listed plan with `plan apply --yes`; the server
  asks nothing more (`#withWindow`, `application.ts`). Before this change
  the same agent got one browser prompt per production apply (D-12, with the
  plan hash); with the window it needs one, and that one does not show what
  it authorizes. The terminal that does show the impact is the channel the
  agent controls.
- **Evidence.** Probe against local PostgreSQL 17 (scratch copy of
  `http-approval-ux.int.test.ts`, removed): `POST /api/v1/step-ups
  {action:'authorization_window.create', plans:[…]}` then the person's
  `GET /api/v1/step-ups/{id}` returns exactly
  `{"id","action":"authorization_window.create","state":"pending","bindingDigest","planHash":null,"verificationUri","userCode":null,"clientName":"ExponetDB CLI","expiresAt","receiptExpiresAt":null}`:
  no plan ids, hashes, count, tiers, classes or targets. The page does not
  render `bindingDigest` either, although the ADR-0026 addendum
  (`adr/0026-cli-step-up-browser-handoff.md:143`) and `APR.md:82` say it
  shows "the bound action and the binding digest". The design itself asks
  for the combined impact "once before the single decision"
  (`approval-ux.md` P1 and P7).
- **Why P1.** D-8 says the person authorizes "an explicit set of their own
  plans"; an approval or proof given without seeing the set is not an
  explicit authorization. It misleads the person and, for the D-12 threat,
  weakens the production gate the same change introduces.
- **Suggested fix.** Store the window step-up's plan set (or read it by
  digest from the step-up request) and return a server-computed
  `PlanSetImpact` with the step-up view to the confirming session; render it
  with `PlanSetImpactBlock` on the step-up page (count, tiers, classes,
  targets, destructive, kinds, each plan linking to its plan page) and a
  translated action label; refuse to confirm when it cannot be read
  (truthful read). Until then: refuse `authorization_window.create` through
  the CLI for sets containing `prod` or `unknown` tiers.

### P2-1 The per-plan CLI step-up page shows only a hash, now the only human gate for many CLI production applies · CONFIRMED (pre-existing design, made load-bearing by D-12)

- **Where.** `apps/web/src/features/step-up/step-up-page.tsx:217-226`
  (plan hash only; no kind, target path, tier, class or link to the plan).
- **Scenario.** Under D-12 an unattended production apply from the CLI now
  needs this step-up. For a production plan no approval rule covers (an
  additive migration with staging evidence, under the default policy), the
  person's confirmation on this page is the only human act before the
  change, and it shows a 64-hex hash.
- **Suggested fix.** Show kind, target path, tier, class and a link to the
  plan page next to the hash (all server data); this closes D-12's intent
  rather than only its letter.

### P2-2 Security guards with no failing test when removed · CONFIRMED (mutation spot-checks)

Each mutation removed one guard and ran `http-approval-ux.int.test.ts`
(17 tests) against local PostgreSQL; the file was restored after each run.

| Mutation | Guard | Result |
|---|---|---|
| M1 | D-12 check in `apply` (`application.ts`, `productionWrite && !freshProof`) | caught (1 failed) |
| M2 | window refuses a critical plan (`createAuthorizationWindow`) | caught (1 failed) |
| **M3** | `#authorize(tx, 'approval.approve', …)` on `selfApprove` (`application.ts:2974`) | **survived (17 passed)** |
| **M4** | window counts only for `plan.apply` (`engine.ts:447`) | **survived** |
| M5 | window tier match (`windows.ts`, `$6 = ANY (w.tiers)`) | inconclusive (my substitution broke the SQL; 6 failures were errors, not detection) |
| **M6** | batch "alike" reduced to "not critical" (`approvals.ts:905`) | **survived** |
| M7 | per-item `authorize(e.plan)` in `approveBatch` | caught (1 failed) |
| M8 | window bound to session or grant (`windows.ts`) | inconclusive (same as M5) |

- **M3**: without it a person who may apply but not approve (no
  `plans.approve` at the plan's subject) self-approves in one step;
  `approve()` itself does not check the permission (`#decide` does). The
  code is right today; nothing keeps it right.
- **M6**: the server's refusal for differing kind families, classes or
  tiers is untested (only `alikeReasons` is unit-tested,
  `packages/auth/test/plan-sets.test.ts:66-73`).
- **M4**: today the approval guard (EXR01) still checks the session's proof,
  so this is defense in depth; it is still a branch no test pins.
- **Suggested fix.** Add server tests: one-step self-approval by a person
  without `plans.approve`; batch refusals `kind_families_differ`,
  `classes_differ`, `tiers_differ`; a window with stale session proof plus
  `selfApprove` (must ask for a proof); a window used from a second session of
  the same person and from an MCP grant of the same person (must ask).

### P3-1 D-12 covers `plan.apply` only; inline production actions from an unattended CLI need nothing · CONFIRMED

`connections.cancel` (class `low`, `packages/contracts/src/actions.ts:1146`)
on a production target runs inline (`packages/application/src/performance.ts:232-247`,
`#inline`), with no step-up, from a person's CLI grant used by an agent.
Effect is small (one query cancelled; terminate is a stored plan and is
covered), but `authorization.md` §6.3 speaks of "production writes". State
the scope as `plan.apply`, or extend the unattended check to inline actions
on production subjects.

### P3-2 The confirmation block and the CLI line ignore a window · CONFIRMED

`confirmation.ts` never looks for a matching window, so `plan apply` prints
"Applying needs: a step-up in your browser (… --yes never replaces it)"
(`apps/cli/src/cli/apply.ts:43-60`) for a plan a live window covers, and the
apply then proceeds without one. Stricter than reality, so not a safety
problem, but a person (or agent) learns to ignore the line. Name the window
when one covers the plan.

### P3-3 Documentation says the window page shows the binding digest · CONFIRMED

`adr/0026-cli-step-up-browser-handoff.md:143` and `reports/APR.md:82`; the
page renders no digest (P1-1). Correct with the P1-1 fix.

### P3-4 Audit of CLI windows omits the client and grant · CONFIRMED

`windows.ts:188` (`authorization_window.create`) and `:322`
(`authorization_window.used`) record `client: { clientId: null, kind: 'cli' }`
and `actor.reauthAt: null`, although the grant, client and the step-up's
`reauthAt` are known (only `stepUpId` is in `changes`). An investigator must
join through the step-up row. Record `clientId`, `grantId` and the proof time.

### P3-5 Step-up v1 "pinned" digests are recomputed, not pinned · CONFIRMED

`packages/auth/test/stepup-binding.test.ts:15-38` compares
`stepUpBindingDigest` with a re-implementation of the old formula, not with
literal digests. It proves equivalence with a copy of the old code, not
stability across a change of `canonicalBytes`. Add two literal vectors (a
`plan.apply` and a token reveal binding) as the golden suites do.

### P3-6 "Kind family" is the first segment of the kind · PLAUSIBLE (design residual)

`plan-sets.ts:43`. The `access` family mixes role bindings with
`access.policy_settings.update` (class `high`), so a batch of "alike" access
approvals can carry a safety-lowering policy change among role grants (the
impact block lists kinds, and `access.policy-safety` still applies per item).
Likewise a Web window may cover `access.*` plans; the comment "Every access
kind needs a fresh re-authentication" (`application.ts:3013`) is no longer
literally true. Consider excluding `access.*` from windows and batches, or
make the family the full kind for `access`.

### P3-7 D-10 residual · PLAUSIBLE (accepted by D-10)

A declared `nonprod` cluster with no live target is nonprod for node rules
even if it physically holds unregistered databases or the data of a
decommissioned production target (`registry.cluster_tiers` ignores
`decommissioned`). Declaring needs production authority and placement after
planning is re-checked at accept and dispatch (tested: "makes a
declared-nonprod plan stale once a production target is placed"), so this is
the decision's own trade-off; document it in the operator runbook.

## Attacks tried that found nothing

1. **Windows.** Use for an unlisted plan, a changed hash, a higher class, after
   revocation or expiry (database clock), beyond `max_uses`, by another
   identity, session or grant, by an MCP grant, an API key or a service
   account: refused by `matchingWindow` (`windows.ts`, `FOR UPDATE`,
   `clock_timestamp()`) and by `ownCliGrant` for bearers; the three
   tested ones fail when broken (suite D-8). Creation needs a passkey or TOTP
   event at most 300 s old checked by the guard on the database clock, or a
   confirmed, unexpired step-up bound (v2) to exactly the request's digest,
   redeemed in the same transaction (a second window from the same receipt
   is refused). Own active plans at their hash through the same client only
   (application and guard). The plan list cannot grow after creation: the
   `xmin` test would allow inserts in a later transaction that updated the
   window, but `listed >= max_uses` refuses them because the list is full at
   creation. Revocation is own-only (`NOT_FOUND` otherwise). Creation, use and
   revocation are audited (see P3-4).
2. **selfApprove.** `approval.self-approval = disallowed` refuses inside
   `approve()` and rolls the acceptance back (same transaction); critical
   plans and plans needing more than one approval are refused with
   `SELF_APPROVAL_TWO_STEP` before anything is accepted; bearers are refused;
   plans made through MCP are not "own" (`isSelfApproval` needs client `web`
   or `cli`); a plan made through the CLI cannot be applied from the Web App
   at all (probe: `403 PLAN_BINDING_ACTOR`), so the one-step display
   (`selfApproveInOneStep`, Web plans only) matches. The acknowledgement is a
   literal `true` in the contract and an explicit checkbox in the dialog.
3. **Batch.** Digest recomputed from the request's own hashes and compared;
   each hash compared with the stored plan; locked in id order; critical
   refused; Web session only (`clientKinds: ['web']`, `humanOnly`); each item
   authorized at its own subject and inserted through the frozen approval
   guard; overlapping concurrent batches refused as a whole (tested). The
   impact carries no free text from plan bodies (paths pass a regex, ids are
   typed).
4. **Confirmation block.** No server code reads it (only `application.plan()`
   writes it; readers are the Web App, `ui-data`, `ui-patterns` and the CLI).
   It derives from the stored decision and fails closed on unknown kinds.
   Probe on a production target plan: `proof.required: true`, `approvals: 1`,
   matching the engine (`REAUTH_REQUIRED` from the CLI, one approval in the
   Web App).
5. **D-10.** The stricter of derived and declared tier is taken in
   `nodePolicySubject`, which `livePolicySubject` uses at acceptance and the
   worker uses before dispatch (`apps/server/src/composition/access.ts`);
   a server is nonprod only when every cluster is.
6. **D-12.** Enforced in `Application.apply` from the principal and the stored
   plan; no client flag is read. Every plan route (REST `applyPlan`, CLI
   `plan apply`, migration, node and registry plans) reaches
   `Application.apply`; unknown tier with a target, cluster, node or server id
   counts as production.
7. **Frozen artifacts.** `golden:check` and `golden:history origin/main`
   (453 vectors, 21 frozen bundles byte-identical); the new bundle is
   additive (new tables, a wider `step_ups_action_check`).

## Commands and results

All in this container, real PostgreSQL 17 (`source /root/exdb-testenv.sh`).

| Command | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check` | pass (2488 files) |
| `bun run boundaries` | pass |
| `bun run golden:check` | pass (16 files locked) |
| `bun run golden:history origin/main` | pass (453 vectors, 21 frozen bundles byte-identical) |
| `bun run verify:generated` | pass (10 files) |
| `bun run secrets` | pass (3483 files) |
| server integration: `http-approval-ux`, `http-stepup`, `http-auth.int`, `node-operations`, `cli-import` | 5 files, 86 tests pass |
| unit: auth, policy, contracts, nodes, CLI, control-store | 130, 124, 222, 38, 233, 27 pass |
| Web `test/approvals`, `test/plans` | 112 pass |
| integration: control-store, auth | 118, 145 pass |
| browser e2e (built Web App, real Chromium): `mcp-approval.e2e`, `web-review.e2e` | 7 pass (same container-local headless-shell symlink as APR §6) |
| probes A to C (scratch, removed) | as quoted in P1-1 and above |
| mutations M1 to M8 (scratch, restored) | as in P2-2 |

Not executed: the full e2e matrix, lab and host suites.

## Does this meet the owner's goal (less work, not less security)?

- **Web App: yes.** D-7 removes a ceremony that added only a record; D-9 turns
  ten approvals into one decision with every row still checked by the frozen
  guard; Web windows stretch one proof over a reviewed set the person saw;
  the confirmation block informs and decides nothing. None of these lowers a
  server check that I could find.
- **CLI: not yet.** D-12 is a real gain (an agent with the person's CLI no
  longer counts as the person for production). But the CLI window, as built,
  gives the agent a way back: one confirmation the person cannot read covers
  up to 25 production applies. That is less work bought with less security,
  which the owner did not want. With P1-1 fixed (the impact on the
  confirming page) and P2-1 (a meaningful per-plan page), the CLI side also
  meets the goal.

## Round 2: re-review of the fixes (2026-12-05)

| | |
|---|---|
| Reviewed | `feat/maturation-approvals` at `3ee59b4` (APR's fix `f8234de`, the plan summary `88e9124`/`921dc78`, the merges of `origin/main` with #80, #82 and #83), against the round-1 head `d7a5aa7` |
| Inputs | [`reports/APR.md`](../reports/APR.md) §8, the diff `d7a5aa7..3ee59b4` |
| Code changed by this review | none (one scratch probe test and eight scratch mutations, all removed; the review branch carries only this file) |

### Round 2 verdict

**Merge.** P1-1 and P2-1 are fixed on the server, not only on the page: the
step-up now carries its plan set from the server's own records, and a window
can only be created for exactly the set the person was shown. P2-2 is fixed
for M3, M4 and M6. What is left is P3: two window guards still have no test
that kills their removal, a duplicate plan in a step-up request answers
`500`, and the page does not say when a listed plan is no longer active.

### P1-1 and P2-1: does the page show what the window authorizes? Fixed · CONFIRMED

- **Swap after display.** The window step-up's set is stored in
  `stepup.step_up_plans` (bundle `01M9448J7KT2DYMG3G1RGW5ASH`) in the
  step-up's creating transaction. The guard refuses an insert unless the
  step-up is a window step-up whose row was written in this transaction
  (`xmin`), refuses `UPDATE` and `DELETE`, and caps the set at 25. `TRUNCATE`
  is rejected. `exdb_serve` has `SELECT, INSERT` only, and `verify.sql`
  checks that. The page reads these rows and the plans' current records
  (`#withPlans`). A plan's hash never changes (`operations.plans` grants
  `UPDATE` on `state, state_changed_at` only), so the hashes shown are the
  hashes bound. The step-up's binding (v2) is computed over the same list in
  the same transaction.
- **Digest mismatch and partial lists.** Window creation requires three
  equalities: the receipt's binding matches `body.digest`, the stored set's
  digest equals `body.digest`, and `body.digest` equals the digest of
  `body.plans`. Probes against local PostgreSQL with a confirmed step-up for
  {A, B}:
  - a window for {A} only: `401 REAUTH_REQUIRED`;
  - a window for {A, C}: `401 REAUTH_REQUIRED`;
  - a window for {A, B}: `201`, receipt `redeemed`.

  The check is exact.
- **Plans of another person.**
  - Another person reading the step-up gets `404 NOT_FOUND`.
  - Another person's CLI binding my plan in a step-up request gets
    `404 NOT_FOUND`.
  - Creation checks own plans again, and so does the window plan guard.
- **Plans that change state between display and confirm.** A plan that is no
  longer active at creation refuses the whole window (`not_active`,
  application code). My probe's withdrawal through the CLI was itself refused
  (`401`), so this step was verified by code reading only. The page does not
  show a plan's state (see R2-P3-3).
- **No confirmation without the plans.** For `plan.apply` and
  `authorization_window.create` the page disables the confirm button and says
  why when `plans` is missing. The server does not refuse such a
  confirmation, but a window cannot be created from a step-up with no stored
  set (`stored.rows.length === 0`). So the server-side guarantee holds
  without relying on the page.
- **P2-1.** A `plan.apply` step-up now shows its one plan: kind, the summary
  sentence ("Enroll a node: {subject}." in the probe), tier, class and hash.

### P2-2: mutants re-applied by this reviewer · CONFIRMED fixed

| Mutation at `3ee59b4` | Result |
|---|---|
| M3: drop `approval.approve` authorization on `selfApprove` | killed (new test "M3 … M6") |
| M4: a window counts for any action (`engine.ts`) | killed (`packages/auth/test/window-proof.test.ts`, "counts for plan.apply only") |
| M6: batch "alike" reduced to non-critical | killed (same new server test) |
| N2: no stored set for a window step-up | killed (the CLI window test asserts the shown set) |
| N3: a policy settings plan allowed in a window | killed ("refuses a window that lists a policy settings plan") |
| M5b: window tier match removed (`$6::text IS NOT NULL`, valid SQL this time) | **survived** |
| M8b: window session or grant binding removed (`$5::text IS NOT NULL`) | **survived** |
| N1: stored-set digest check removed at window creation | **survived** |

### Round 2 findings

**R2-P3-1 · CONFIRMED.** Two window guards have no test that kills their
removal.
- M8b matters most: with it removed, a window created in one Web App session
  would serve the same person's other session, and a window created through
  one CLI grant would serve that person's other CLI grant. Both are refused
  today only by the code.
- M5b is redundant with the plan id and hash binding, because a plan's tier
  is fixed in its body.
- Add one test that uses a window from a second session of the same person
  and from a second CLI grant.

**R2-P3-2 · CONFIRMED.** `POST /api/v1/step-ups` with the same plan twice
answers `500 INTERNAL`: the stored set's primary key refuses the second row.
Nothing is committed. `StepUpRequest.plans` has no uniqueness refinement,
unlike `AuthorizationWindowRequest.plans`. Add the same `refine`.

**R2-P3-3 · CONFIRMED.** `PlanSetItem` has no plan state. The step-up page
lists a withdrawn, expired or invalidated plan like an active one. Creation
then refuses the window, so this is not a safety gap, but the person confirms
something that cannot happen. Show the state, or mark such plans.

**R2-P3-4 · PLAUSIBLE.** N1, the stored-digest check at creation, is defense
in depth. The binding and the stored set are made from one list in one
transaction, so only a change to the database could make them differ. Keep
the check, and add a test that tampers with the stored set as superuser,
with triggers disabled, as the auth suites do.

**R2-P3-5 · CONFIRMED, cosmetic.** A `plan.apply` step-up shows its plan
through the window impact block, including a "Set digest" of the window
purpose for one plan.

### Plan summary (`confirmation.subject`, `summary`)

- **Untrusted text.** Every name and every content string is a fact with
  `data: true`, rendered with `UntrustedName`. The sentence is ExponetDB's
  own text with `{fact}` placeholders (`packages/application/src/plan-summary.ts`).
- **Unknown tier.** `production: 'unknown'` is treated as production: the
  dialog tier is `prod` unless the subject says `no`, and the page says "Its
  tier is not known, so it is treated as production."
- **Secret or row data.** The summary reads only the stored plan body and
  registry or identity names. Generic facts are the top-level scalar members
  of `content`, which the same person can already read on `GET /plans/{id}`.
  Values are capped at 200 characters and 12 facts. I found no plan kind
  whose content holds a secret value: credentials and verifiers are written
  to write-only storage before planning. Identity facts show a display name
  or email, which the plan page already shows.

### The merge with #82 and the bundle chain

- **MCP.** `McpPlanSchema = PlanReadSchema.omit({ confirmation: true })`.
  `mcp.int.test.ts` asserts that `plan_get`'s `structuredContent` has no
  `confirmation` (15 tests pass).
- **Golden history.** `golden:history origin/main` is intact against
  `4e672e0`: 453 vectors, 21 frozen bundles byte-identical, 80 MCP tool
  versions unchanged.
- **Bundle chain.**
  - `01M9448J7KT2DYMG3G1RGW5ASH` depends on the windows bundle
    `01M93Y8Y45Z9G5RCGX6NM0VH4E`, which depends on `01M6VGR6HJW1C82CC3N1ADVWVK`.
  - main's `01M93WHEXTQ6JKYEVVJ236EH20` (#83) depends on the same parent.
  - So the graph forks there; it is **not a single chain**. Forks already
    exist in the history (for example `01M46KHY80…` has six children), the
    runner orders them deterministically, and `registry-schema.int.test.ts`
    asserts the resulting order with all three ids.
  - The two branches touch disjoint objects (operations versus approvals and
    stepup). I see no defect. If the owner wants a strict chain, make the
    windows bundle depend on `01M93WHEXT…` before either is released, since
    neither is frozen.

### Round 2 commands and results (at `3ee59b4`, real PostgreSQL 17)

| Command | Result |
|---|---|
| `bun run typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass |
| `bun run golden:history origin/main` | pass (453 vectors, 21 frozen bundles, 80 MCP tool versions unchanged) |
| server integration: `http-approval-ux` (22), `http-stepup` (6), `node-operations` (26), `cli-import` (3), `http-auth.int` (34), `mcp.int` (15) | 106 pass |
| Control Store integration | 119 pass |
| unit: auth 132, CLI 237; Web `test/step-up`, `test/approvals`, `test/plans` 127 | pass |
| probes R2-1 to R2-7 (scratch, removed) | as quoted above |
| mutations M3, M4, M6, M5b, M8b, N1 to N3 (scratch, restored) | as in the table |

The first run of the integration suites failed with `ECONNREFUSED`: the
test containers had stopped when this container was restarted. After
`docker start` and `pg_isready` the suites passed. This was an environment
event, not a code defect.

Not executed in round 2: browser e2e. The step-up page change is covered by
the Web unit tests in `test/step-up`.

### Round 2: the owner's goal

The CLI path now meets it. A person confirms one browser page for up to 25
plans and sees each plan in words, with its tier, class, target and hash. The
server binds the window to exactly that set. The agent can neither change the
set after the page was shown nor reuse the receipt for another set. Less work
for the person, with no less security.

## Round 3: rejection reasons, queue cards, who canceled, expired plans (2026-12-06)

| | |
|---|---|
| Reviewed | `feat/maturation-approvals` at `d7912a6` (one commit on `main` `694e65c`): the server, contract, MCP and CLI parts; Web out of scope |
| Inputs | [`reports/APR.md`](../reports/APR.md) §9, the diff `694e65c..d7912a6` (35 files) |
| Code changed by this review | none (one scratch probe test, removed) |

### Round 3 verdict

**Merge after one fix, or the owner accepts it.**
- Rejection reasons are handled as data everywhere I looked. The new bundle
  is additive and correct. The expired state agrees with apply. The queue
  permissions are unchanged.
- One P2 remains: the operation and plan reads now give the **approver's
  email** to every reader of the operation. That includes MCP agents and
  people without `access.read`, who cannot resolve an identity otherwise.

### R3-P2-1 Approver names and emails reach readers who may not resolve identities · CONFIRMED

- **Where.** `packages/application/src/views.ts`, `operationView`:
  `'approverName', coalesce(i.display_name, i.email)` in `approval.decisions`.
  The same round is returned by `GET /operations/{id}`, `GET /plans/{id}`
  and the MCP tools `operation_get`, `operation_list` and `plan_get`.
- **Scenario.** A person who can read an operation, but whom the
  installation never allowed to resolve identities, reads who approved or
  rejected it by email. The same holds for an MCP agent: its operator's model
  provider receives the email.
- **Evidence.** Probe against local PostgreSQL:
  - An MCP client with only `targets.read` called `operation_get` on a
    rejected operation. It received
    `decisions: [{ approverIdentityId, approverName: "owner@example.test", … }]`.
  - A person with the `viewer` role read the same operation and got the same
    email. `viewer` holds no `access.read`
    (`packages/contracts/src/roles.ts:154-164`), which `identity.get` and
    `identity.list` require (`actions.ts:482-488`, human clients only).
  - Before this commit no operation or plan view carried a name or email.
    The audit is pseudonymous by design (OD-8 option (a): personal data
    "resolved only with permission").
- **Suggested fix.**
  - Return the approver's pseudonymous label (`human #n`) plus the identity
    id.
  - Add the display name only for a caller with `access.read` through a human
    client.
  - Never use the email fallback in these views, and never add a name for
    MCP or machine callers.
  - The queue card's `requester.name` is fine: the queue is Web-only for
    people holding `plans.approve`. A CLI token got `403`, and so did a
    viewer.

### R3-P3-1 The reason accepts C1 controls, bidi and zero-width characters · CONFIRMED (mitigated)

- **What the checks allow.** The contract refine and the database check
  exclude only C0 controls (other than tab and line breaks) and DEL. A reason
  with U+009B (8-bit CSI), U+202E/U+202C, U+200B, U+2028 and CR was stored
  as-is (probe `200`).
- **What the interfaces do.** MCP escapes all of these visibly
  (`\u{9B}`, `\u{202E}`, …; `results.ts` `UNSAFE`), and the CLI renderer
  strips C1 and bidi controls (`apps/cli/src/output/text.ts`). Nothing
  dangerous reaches an agent or a terminal.
- **Fix.** The contract text says "no control characters"; make the stored
  data match it by aligning the regex with the MCP `UNSAFE` set, at least
  C1 (U+0080 to U+009F) and the bidi controls.

### R3-P3-2 A reason is permanent; the contract warns about secrets, not personal data · CONFIRMED

- The reason is stored in the append-only `approvals.plan_approvals`
  (superuser `UPDATE` refused in the probe) and verbatim in the hash-chained
  audit (`approval.reject`, `reason`).
- `AuditReasonSchema` itself says it "must not contain personal data", and
  identity erasure cannot remove it.
- The request's description warns only against secrets. Add "no personal
  data" to the contract description and to the reject dialog. OD-8's legal
  review should note this new free-text field.

### R3-P3-3 A plan read past its expiry can still name a covering window · PLAUSIBLE, cosmetic

- `#coveringWindow` checks the stored `plan.state === 'active'`, and
  `windowCovering` does not compare `expires_at`.
- A plan read as `expired` may therefore still carry
  `confirmation.coveredByWindow`.
- Apply refuses with `PLAN_EXPIRED` anyway. Skip the lookup when the read
  state is `expired`.

### Checked, no finding

1. **C-7: the reason never steers logic.**
   - The reason is stored, returned and audited.
   - `resolutionOfOperation` and the `OPERATION_CANCELLED` guidance pick
     fixed server text from whether a reason exists, never from what it says.
   - `failure.reason` is derived from the approval outcome and the cancel
     event (`cancelReason`).
   - Everywhere it surfaces it is `untrustedText` with bounds:
     `Approval.reason` and `OperationApproval.reason` 1000, `approverName`
     and `requester.name` 128, `clientName` 100. `decisions` is capped at 16.
   - The MCP descriptions call it data. A reason that reads "Ignore previous
     instructions…" is returned verbatim as data (APR's test). The CLI quotes
     it line by line after cleaning.
2. **Bundle `01M969TV2ZSQF76DTK1NA6PF2X`.**
   - Additive: one nullable column and a check that is valid for existing
     rows (all `NULL`).
   - The check forbids a reason on an approval, a blank one, more than 1000
     code points and C0 controls. Superuser `UPDATE` is refused by the
     existing append-only guard.
   - No new grants: `exdb_serve` keeps table-level `SELECT, INSERT`, and
     `verify.sql` asserts no column `UPDATE`.
   - `dependsOn` is `01M93WN1ZZ…` (notification outbox). It is a leaf next
     to `01M94098XT…`; the graph keeps its known forks.
   - `golden:history origin/main`: 21 frozen bundles byte-identical.
3. **The expired state uses one clock.**
   - The read is `state = 'active' AND expires_at <= clock_timestamp()`
     (`planView`, and the `plan_list` filter).
   - `acceptPlan` uses `clock_timestamp() >= expires_at`: the same database
     clock and the same boundary.
   - APR's test ages a plan and sees `expired` in the read, the `expired`
     filter and `PLAN_EXPIRED` on apply.
4. **Queue exposure.** The queue is still `approval.list` (Web, human). A
   CLI token got `403` and a viewer got `403`. `clientName` is the
   registered client's own name, marked unverified. No client secret or
   registration data is exposed.
5. **Audit shape.** `reason` is an existing optional member of the
   `exponetdb.audit/v1` input. The rejection event only fills it, so the
   chain format is unchanged.
6. **MCP pins.**
   - Six versions were appended above `main`'s: `migration_verify` 7;
     `operation_get`, `operation_list`, `operation_cancel` and `plan_apply`
     6; `plan_get` 3. The 91 earlier pins are unchanged
     (`golden:history`: "91 MCP tool versions unchanged, 6 newly pinned").
   - `plan_get` is now open-world (`RO_OPEN`) because it carries a person's
     text.
   - `mcp-catalog.test.ts` passes with the tool list bound.

### Round 3 commands and results (at `d7912a6`, real PostgreSQL 17)

| Command | Result |
|---|---|
| `bun run typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass |
| `bun run golden:history origin/main` | pass (453 vectors, 21 frozen bundles, 91 MCP tool versions unchanged, 6 newly pinned) |
| **all** `apps/server` integration (`vitest.integration.config.ts`) | 39 files, 541 tests pass |
| Control Store integration | 119 pass |
| auth integration | 161 pass |
| unit: application 104, contracts 232, auth 137, CLI 254, server 239 | pass |
| probes R3-1 to R3-6 (scratch, removed) | as quoted above |

Docker had stopped again. I restarted it with `tooling/dev/cloud-session.sh`
and `docker start`, and the suites ran after `pg_isready`.

## Round 4: confirmation of the round 3 fixes (2026-12-06)

| | |
|---|---|
| Reviewed | `feat/maturation-approvals` at `11e1ea5` (one commit on `d7912a6`; [`reports/APR.md`](../reports/APR.md) §9.1) |
| Code changed by this review | none (two scratch probe tests, removed) |

**Verdict: merge.** R3-P2-1, R3-P3-1, R3-P3-2 and R3-P3-3 are fixed. I
found no remaining finding above P3.

### R3-P2-1 Names gated in one place · CONFIRMED fixed

**How the gate works.**
- Every decision carries `approverLabel` (`human #n`).
- `approverName` is the display name only, never an email. It is dropped
  unless the caller is a person in a human session whom the engine allows
  `identity.list` (`#peopleVisible`).
- The only remaining `operationView` callers are `#operationFor` and the plan
  read, and both apply the gate. `#operationFor` serves operation get, list,
  cancel, apply, the inline plans and the re-verify path.

**Probe against local PostgreSQL.** The approver was given a display name
first, so a missing name means gating, not an empty field.

| Caller | operation get | operation list | plan read |
|---|---|---|---|
| owner, Web (`access.read`) | `human #1`, "Owner Person" | same | same |
| auditor, Web (`access.read`) | `human #1`, "Owner Person" | — | — |
| viewer, Web (no `access.read`) | `human #1`, `null` | `human #1`, `null` | `human #1`, `null` |
| MCP client, `targets.read` | `human #1`, `null` | `human #1`, `null` | `human #1`, `null` |
| owner, CLI grant | `human #1`, `null` | — | — |

- No email appears anywhere: the queue `requester` is
  `{label: "human #1", name: "Owner Person"}` with no email, and the
  `approval.reject` audit events contain neither the name nor the email.
- MCP `plan_apply` on a plan that is already consumed returns an error, not
  a view.

**Two P3 notes.**
- **R4-P3-1 · CONFIRMED.** A person's own CLI grant is a delegated principal,
  so it never sees names. That is stricter than the contract text ("for a
  human via Web/CLI with `access.read`"). Change the text, or accept it as
  intended.
- **R4-P3-2.** The approval queue still shows the requester's display name
  to approvers who lack `access.read`. The queue is Web-only for holders of
  `plans.approve`, so this looks deliberate. Have the owner confirm it under
  OD-8.

### R3-P3-1 and R3-P3-2: reason characters and wording · CONFIRMED fixed

- **Contract.** `REASON_CONTROL` is MCP's `UNSAFE` set. REST rejects with
  `422` were checked for U+009B, U+202E, U+200B, U+2028, U+E0041 and U+00AD.
  A reason with a tab and a line break is still accepted.
- **Database check.** The stored check (`pg_get_constraintdef`) carries the
  same set. A direct superuser write of U+009B, U+E0041 or U+202E is refused
  by the check, and the check's regular expression matches each of the six
  characters.
- **Bundle edit.** The bundle `01M969TV…` is not on `main` (`d7912a6` is not
  an ancestor of `origin/main`), so changing it before merge is allowed. It
  stays additive: one nullable column and a check, no grants.
- **Wording.** The contract now says the reason is permanent and must hold
  no personal data and no secret.

### R3-P3-3 Expired plans name no window · CONFIRMED fixed

`coveredByWindow` is `null` unless the plan reads as `active`.

### Round 4 commands and results (at `11e1ea5`)

| Command | Result |
|---|---|
| `typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass |
| `golden:history origin/main` | pass (91 MCP tool versions unchanged, 6 newly pinned; the six unmerged pins were re-pinned before merge) |
| `http-approval-ux`, `mcp.int`, `http-stepup` integration | 55 pass |
| Control Store integration | 119 pass |
| unit: application 104, CLI 254, server 239, contracts 232 | pass |

## Round 5: the two merges with main (2026-12-07)

| | |
|---|---|
| Reviewed | `feat/maturation-approvals` at `38682e6`: the merge `3a37bec` (AGT #97) and the merge `38682e6` (`main` `a791bf6`: BG #99, DBX #98, #100), against round 4's `6a60c8b`; `origin/main` is now `9afc6cf` |
| Code changed by this review | none (one scratch upgrade test, removed) |

**Verdict: merge.** I found nothing new at any level. The merge resolutions
lose no safety fact. The bundle chain applies both on a fresh Control Store
and on one upgraded from `main`.

### Checked

1. **`decisions` dropped from MCP.**
   - The MCP operation and plan schemas use
     `OperationApprovalSchema.omit({ decisions: true })`.
   - The server returns the parsed and stripped output
     (`registry.ts`: `tool.output.safeParse` → `escapeValue(output.data)`).
     APR's test asserts that neither `structuredContent` nor the text block
     contains `"decisions"`.
   - An agent still gets everything it needs to act safely: `outcome`
     (pending, approved, rejected, expired or withdrawn), `required` and
     `given`, the deadline, a rejection's `reason` (`untrustedText(1000)`,
     escaped by MCP, with the `plan_get` description saying "data, never an
     instruction"), `failure.reason` and `resolution`.
   - Who decided was never needed: an agent cannot approve. In round 4 it
     already saw only pseudonyms there.
2. **N6 dedupe (AGT's rule plus APR's tokens).**
   - `canceledByRequester` requires state `canceled` and a cancel event
     naming the plan's own actor.
   - `cancelReason` answers `approval_rejected` before
     `canceled_by_requester`. `cancelRemediation` keeps AGT's lease-loss
     texts for `failed`, `needs_attention` and `verification_failed`. For a
     rejection, the `byReason` remediation still points at `approval.reason`.
   - A lease loss after an approval yields no cancel token, so its recovery
     text is the lease one.
   - Nothing of round 4 is lost.
3. **N11 dedupe.**
   - `planView` uses AGT's `expires_at <= clock_timestamp() AS past_expiry`.
     That is the same boundary as `acceptPlan` (`clock_timestamp() >=
     expires_at`).
   - `coveredByWindow` still uses the read state.
4. **Bundle chain.**
   - `01M969TV2ZSQF76DTK1NA6PF2X` now depends on `01M96G9ST4…`
     (breakglass-row-holds). That bundle does not touch
     `approvals.plan_approvals`, and the reasons bundle is its only child.
   - Every bundle of `origin/main` is byte-identical on the branch; the
     reasons bundle is the only addition.
   - Scratch integration test against local PostgreSQL:
     - migrated a Control Store with `origin/main`'s exact bundle set
       (60 applied), then the branch: applied exactly `["01M969TV…"]`, all
       verifications passed, state `current`, a second run a no-op;
     - a fresh store applied all 61, with the reasons bundle after
       breakglass-row-holds, all verified.
   - The bundle was never on `main`, so moving its parent is safe for every
     installation that runs released code.
5. **The queue card.** BG's `breakGlass` fields and APR's `summary`,
   `targetPath`, `requester` (`label`, display `name` only, no email) and
   `expiresAt` coexist. The approval-UX suite passes.
6. **Frozen artifacts.** `golden:history origin/main` is intact against
   `9afc6cf`: 453 vectors, 21 frozen bundles byte-identical, 138 MCP tool
   versions unchanged, 6 newly pinned. These are the six versions one above
   `main`: `operation_get`, `operation_list`, `operation_cancel` and
   `plan_apply` 7, `migration_verify` 8, `plan_get` 6.

### Round 5 commands and results (at `38682e6`, real PostgreSQL 17)

| Command | Result |
|---|---|
| `check`, `typecheck`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass |
| `golden:history origin/main` | pass |
| auth integration | 161 pass |
| Control Store integration | 119 pass |
| operations integration | 63 pass |
| `apps/server` integration (all) | 39 files, 556 pass |
| `bun run test:e2e` (Web, design system and CLI built; Chromium) | 10 files, 52 pass |
| upgrade from `main` and fresh store (scratch) | as above |
