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
