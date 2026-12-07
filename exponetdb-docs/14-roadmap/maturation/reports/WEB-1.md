# Report of workstream WEB-1: Web App lifecycle completeness

| | |
|---|---|
| Workstream | WEB-1 of the maturation initiative ([README](../README.md), [status](../status.md)) |
| Branch | `feat/maturation-web-lifecycle` (not merged; the orchestrating session integrates) |
| Date | 2026-12-05 |
| Accepts | **nothing**: no gate is passed by this work |
| Inputs | [web-ux discovery](../discovery/web-ux.md), [implementation-truth](../discovery/implementation-truth.md) §4, §6, §9, [approval-ux](../discovery/approval-ux.md) §6 P5 |

Labels as in the [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **NOT PROVEN**.

## 1. What was built

Every item is **IMPLEMENTED** and **TESTED LOCALLY** (vitest, testing-library
and axe against the real route tree with a fake server; no browser run, no
real host).

| # | Scope item | Commit | Where | Tests |
|---|---|---|---|---|
| 5 | Structured refusal details in every failure display. Finished the unverified partial commit `bfac490` (kept: `FailureReport`, `refusalFacts`, `ApiError.remediation`; fixed lint, added tests). | `3d87cc6` | `packages/ui-patterns/src/confirmations/failure-report.tsx`, `apps/web/src/features/plans/failure.ts`, `lib/api/errors.ts`, keys `refusal.*` | `ui-patterns/test/confirmations/failure-report.test.tsx`, `apps/web/test/plans/failure.test.ts` |
| 1 | Execution roles of a project: project map, per environment the role used and where it comes from, "Change roles", BYPASSRLS exceptions in force (`?show=all` adds revoked), "Declare an exception", "Revoke". Linked from the project home header; breadcrumb. | `3798807` | route `/p/<product>/<project>/execution-roles`, `features/projects/execution-roles-*.ts(x)`, keys `executionRoles.*` | `test/projects/execution-roles.test.tsx` (13) |
| 2 | Backup repository lifecycle: "Allow runs" (adopted_observed only), "Attest offline key" (not for `none`; key-like statements refused client-side like the contract), "Retire" (two acknowledgements, optional reason). Retired records hidden by default, `?repositories=all` on the backups page. | `8db668d` | `features/wave9/repository-lifecycle.tsx`, `repositories.tsx`, `backups-page.tsx`, backups route, keys `wave9.repositoryLifecycle.*` | `test/wave9/repository-lifecycle.test.tsx` (11) |
| 3 | Cluster "Administration" section: "Declare memory limit" (OD-68), "Adopt with the node agent" for external clusters (OD-54; one-way acknowledgement, optional node of the cluster's server). | `f2ccd2a` | `features/infrastructure/cluster-admin.tsx`, keys `clusterAdmin.*` | `test/infrastructure/cluster-admin.test.tsx` (5) |
| 3, 4 | Migration recovery in the migration centre: row menu "Verify again" (operation, after a dialog, then its operation page) and "Plan rollback" (created at once; refusal details in the row); "Plan resume of <id>" on the stopped non-transactional warning (optional cleanup); "Plan ledger reconciliation" on the mirror warning (`adopt_target` only, see §3); "Plan an import analysis" in the import view (scratch target, baseline, `.sql` files read in the browser and sent in name order, legacy ledgers); "Purge unused revisions" under the timeline (OD-70). | `b30d952` | `features/migrations/recovery*.ts(x)`, `ledger-section.tsx`, `legacy-import.tsx`, `migrations-page.tsx`, keys `migrationRecovery.*` | `test/target-pages/migration-recovery.test.tsx` (11) |
| 6 | P5: no confirmation dialog before creating an effect-free plan: plan bundles, credential rotation, target suspend/resume/decommission, node revoke/decommission, role changes. Shared `CreatePlanButton`; refusals below the control. | `8bc82df` | `features/plans/create-plan-button.tsx` and the five files | updated `configuration-lifecycle`, `registration`, `nodes`, `clusters`, `migration-actions` tests |
| 1 | Truthful-state tests (stale, empty, partial) and registry entry of the execution roles page; promotion test without the dialog. | `7b45efc` | `test/projects/execution-roles.test.tsx`, `test/truthful-states/registry.ts` | — |
| 7 | Dead code: the `wave9` gate, its copy and requirement word; the unreachable "not built" `SectionBody` default and its key. | `1d65425` | `features/target/{gate,content-wrapper,section-page}`, `shell/navigation.ts` | `test/target/*`, `test/shell/navigation.test.ts` |

### 1.1 P5 verification (no side effects at plan creation)

Checked in `packages/application` and `packages/nodes` before each dialog was
removed: every creation stores a plan and its audit event and nothing else.
`credential.rotate` and `postgres.roles.apply` read the **latest stored**
observation (`basisObservation` → `latestObservation`) and start no node job;
`planNodeRevoke`/`planNodeDecommission` store a plan with a computed impact.
The typed confirmations were not lost but are where the server enforces the
class: target decommission is `critical`, node revoke and decommission are
`high`, a role plan with a powerful grant is `critical` (its Apply dialog
asks for the typed subject and, for critical, the typed effect). The role
verifier form never had a dialog (it submits only the SCRAM verifier), so no
dialog was kept for secret material. Inline operations that start work
(re-verification) keep a dialog.

## 2. Checks run (this container)

| Check | Result |
|---|---|
| `bun run --cwd apps/web typecheck` | pass |
| `bunx biome check` on all 56 changed TS/TSX files | pass |
| `packages/ui-patterns` typecheck and tests | pass (§2.1) |
| Full web suite (`apps/web`, `vitest run`) | pass (§2.1) |
| `bun run ui-safety` | holds (1102 files, 1 documented exception) |
| `bun run third-party` | holds (171 copied files registered and reviewed) |
| `bun run boundaries` | holds (44 components) |
| Browser (Playwright) visual check | **NOT EXECUTED** (no server and seeded lab started in this session; the walkthrough lab of LAB can cover it) |

### 2.1 Suite results

- `apps/web` full suite, first run after merging the integration branch
  (`xolo/eloquent-archimedes-17t124` at `6e01db9`): 2 failures out of 2554
  (the execution roles page had no truthful-state registry entry; a
  promotion test still expected the removed plan dialog). Fixed in
  `7b45efc`.
- `apps/web` full suite, second run: **174 files, 2557 tests, all pass**.
- `packages/ui-patterns`: **1146 tests pass**; typecheck clean.

## 3. Gaps that need a backend or contract change (not done here)

1. ~~**Current memory limit is not readable.**~~ Resolved: the cluster read
   carries `memoryLimit` since the merge of `origin/main`; the dialog names
   the value declared today (§7).
2. **No retirement preflight for a backup repository.** Open runs and
   restores block retirement (`repository_in_use`); the page shows the
   refusal with its details but cannot list them before. A preflight read
   like `getClusterRetirement` would let the UI show blockers first
   (web-ux P1-1).
3. **`flag_untrusted` of `ledger.reconcile`** is refused as not built
   (OD-59, open). The UI offers only `adopt_target` and says so; when the
   owner decides OD-59 the decision select is a small change.
4. **Execution-role exceptions name the declaring identity by id only**
   (`declaredBy`, `revokedBy`); the page does not show a person's name.
   An additive display name (or a batch identity read) would help.
5. **Refusal detail labels.** `refusal.field.*` labels the fields the error
   catalog documents today; a field the server adds later is shown with its
   name spelled out (a hypothetical `blockingPlans` would show as "Blocking
   plans"). Adding the label is a catalog line, not a code change.
6. **Revision purge has no count before planning.** The plan lists the
   revisions; there is no read of how many would go.

## 4. Changes outside the listed file ownership (for the integrator)

- `packages/ui-patterns/src/confirmations/confirm-shell.tsx`: `ConfirmLayout`
  draws a failure with `FailureReport` (from the partial commit); APR also
  works on plan dialogs, a merge there may touch the same lines.
- `apps/web/src/shell/breadcrumb-trail.ts` (the project route id moved to
  `$project/index.tsx`; crumb for execution roles) and
  `apps/web/src/shell/navigation.ts` (`wave9` removed from `Requirement`).
- Shared test helpers: `test/fleet/support.tsx` (a `handlers` hook and an
  exported `json`), `test/wave9/support.tsx` and
  `test/infrastructure/support.tsx` (routes of the new plans).
- Message removals in shared catalog files: `promote.plan.{title,description,action,serverDecides}`
  (`changes.ts`), `infra.credential.rotate.{title,body,action}`,
  `infra.node.{revoke,decommission}.{title,action}`, `infra.roles.dangerous.action`
  (`infrastructure.ts`), `configuration.lifecycle.*.confirm.*` and
  `…decommission.typedName` (`target-pages.ts`), `target.placeholder.reason`,
  `target.state.wave9.reason` (`target.ts`). New keys live in new files
  (`refusals.ts`, `execution-roles.ts`, `repository-lifecycle.ts`,
  `cluster-admin.ts`, `migration-recovery.ts`).

## 5. Follow-ups suggested

- The baseline plan of a resolved import report (`legacy-import.tsx`) still
  asks in a `ConfirmDialog` before creating an effect-free plan; it was not in
  the P5 list and was left as it is.
- `RetiredBadge`/hairline diet in `cluster-detail.tsx` and the lifecycle
  section's bordered box (web-ux P2-1, P2-2) were not touched to avoid
  overlapping WEB-2.
- A browser walkthrough of the new screens with the LAB walkthrough.

## 6. Follow-up: findings of the persona walkthroughs UXT-1 and UXT-3

Ordered by the orchestrating session after the real-browser walkthroughs
(`feat/maturation-uxt-1`, `feat/maturation-uxt-3`). Every item below is
**IMPLEMENTED** and **TESTED LOCALLY** (vitest; no browser re-run of the
walkthrough). The full web suite after these changes: **176 files, 2570
tests, all pass**; `packages/ui-patterns` shortcuts and states and
`packages/ui-data` editor tests pass.

| Finding | Commit | What changed |
|---|---|---|
| UXT-1 F-01 (P1) no migration could be planned | `d1894c7` | The SQL draft reads the project's execution roles and sends the role alias (select, `migrator` first; typed when the roles cannot be read) and the search path (default `public`) as `defaults`, as the CLI sends the project file's defaults block, to lint and plan. Plan created without a dialog; `details.errors` shown below the button. Test asserts the exact request shape. |
| UXT-1 F-11 draft form below the fold | `d1894c7` | Focus and scroll on open, required fields marked with a word, a real `verify.sql` example in the skeleton. |
| UXT-1 F-05, F-06 shortcuts while typing | `8702521` | Root cause: the editor lives in a shadow root, so its keys reach the document with the host as target. The guard treats `[data-exdb-editor]` and the focus inside any open shadow root as text entry; a press on the blank editor area focuses the text. |
| UXT-1 F-10, F-13 no way to revise | `a710fad`, `d324e23` | "Revise" beside each pending bundle: a sheet with the newest stored revision's `up.sql`/`verify.sql` editable, planned again with the same id (the server stores the next revision). |
| UXT-1 F-09 failure page | `d410619` | SQLSTATE meaning (condition or PostgreSQL class) and a "What to do next" block (revise for not applied, resume for partially applied) on the operation page. |
| UXT-1 F-14 overview contradicts Migrations | `6e631a5` | The overview takes ledger facts from the ledger read when the target read has none; a failed read says so. |
| UXT-1 F-02 lint not shown | `b02a13c` | The plan page lists the lint findings of the plan's analysis, blocking first, with level, rule, place, message and remediation. |
| UXT-1 F-15 target bar on a phone | `f9785e3` | The environment name keeps six characters; the health chip leaves the bar below md. |
| UXT-3 F-6 inconsistent refusals | `d5ce554` | One pattern: `toReadable` carries remediation and labeled details into `ReadFailure`; `FailedReadState` shows them ("Next step: …"), so every `ReadableView` refusal names the scope, rule or blocker the server sends. |
| UXT-3 F-7 production "Page not found" | `d5ce554` | The same hint for every target path the server does not show ("you may not have access to its environment; ask an owner or administrator"); existence is never told apart. |

### 6.1 Left open, with the owner of each

- **Backend (MIG):** the target read's `ledger` summary is always `null`
  (`packages/registry/src/views.ts:152`); the PostgreSQL message of a failed
  statement is not in the operation read; lint severity semantics (a `warn`
  finding that blocks) and lint on staging plans; developer reads of lint,
  classification and stored plan files (NOT_FOUND / PERMISSION_DENIED for a
  person who may plan); the lock-risk false alarm and the lineage wording
  (F-12); discard/supersede of a pending bundle.
- **Backend (AGT):** remediation for every error code (rendered as soon as
  it is sent); a permission name or required scope in `PERMISSION_DENIED`
  details, so the refusal can name it (today only the remediation is
  generic); UXT-3 F-8, the MCP `TARGET_NOT_FOUND` text when only the consent
  tier is missing.
- **APR:** the stale "Operation … is queued." line after apply
  (`features/plans/decision-actions.tsx`, written at the moment of apply);
  UXT-1 F-17 confirmation weight.
- **WEB-2 / shell:** UXT-3 F-9 (actions and navigation a role cannot use),
  F-16; the Migrations tab strip at 390 px (`PageNav` has no scroll cue);
  the SQL page tab bar and autocomplete polish (F-18).
- **Outside my listed ownership but changed for these fixes:**
  `features/sql/{draft-panel,sql-model}.tsx`, `features/changes/operation-page.tsx`,
  `features/plans/plan-page.tsx`, `features/target-overview/*`,
  `shell/not-found.tsx`, `packages/ui-data/src/editor/sql-editor.tsx`,
  `packages/ui-patterns/src/shortcuts/dom.ts`, `.../states/failed-read-state.tsx`,
  `.../readable.ts`.

## 7. Review REV-WEB1 and walkthroughs UXT-4 and UXT-2: findings and resolution

Ordered by the orchestrating session after the independent review REV-WEB1
(verdict "merge after fixes", no P0) and the walkthroughs UXT-4 and UXT-2.
`origin/main` was merged first (`082f71b`, clean); changes to shared files
are additive. Every row is **IMPLEMENTED** and **TESTED LOCALLY** (vitest,
typecheck, Biome); nothing here was re-run in a real browser.

| Finding | Resolution | Commit |
|---|---|---|
| REV-WEB1 P1-1 "Plan rollback" on every applied migration; the refusal breaks the ledger row | The row menu reads the stored bundle when it opens and offers "Plan rollback" only when the applied revision (matched by digest, else the newest) has `down.sql`; otherwise the item is disabled with its reason. A row refusal renders as a `FailureReport` above the table, never in the cell. | `0d6a3f1` |
| REV-WEB1 P1-2 Execution roles link and page for a person who cannot read them | The project header link shows only with `migrations.read` on the project; the page shows the not-permitted state when the person holds no binding, and also on a NOT_FOUND or PERMISSION_DENIED read. | `a887234` |
| REV-WEB1 P1-3 Form dialogs lose the focus on cancel | `FormDialog` records the opening control during the render that opens it and returns the focus to it on close. The test fails without the fix. | `b1a941b` |
| REV-WEB1 P2-1 Viewer sees a menu of disabled items and a permission sentence in every row | The ledger shows the permission note once above the table. A row offers its menu only when at least one action can apply, and a disabled item states its reason inside the item. | `0d6a3f1`, `a887234` |
| REV-WEB1 P2-2 Typed-confirmation tests removed with P5 | New tests cover the Apply dialog. A high `node.revoke` applies only after its node id is typed exactly: a near miss, the wrong case and a trailing space are refused and nothing is sent. A critical `postgres.roles.apply` needs the cluster id and its effect typed. `confirmFactsOf` names the node or cluster id. | `cc12eef` |
| REV-WEB1 P2-3 Permission checks ignore scope and tier | Added `holdsAt(me, permission, subject)`. A global binding covers everything. A product, project, environment or target binding covers subjects that name that scope. An empty subject means production authority, which only a global binding covers. The cluster administration, the execution roles actions and the recovery actions use it. | `a887234` |
| REV-WEB1 P2-4 Memory limit preselects a value | Nothing is preselected and nothing can be sent until a value is chosen. The dialog names the value declared today from the cluster read's `memoryLimit` (which arrived with the main merge), says when none is declared (`null`), and says so when a server does not send it. | `a887234`, `f0522e2` |
| REV-WEB1 P2-5 Import analysis with no scratch target | The action is disabled with its reason when the project has no scratch target. A file that is not strict UTF-8 is refused before the request. | `0d6a3f1` |
| REV-WEB1 P2-6 Repository lifecycle not exercised in a browser | **Open:** this needs a lab seed with an observed repository (LAB). The unit and page tests stay. | — |
| REV-WEB1 P3-1 Polish | The ledger cell shows two outline buttons side by side. The filter is labeled "Not revoked", and "All, including …" is hidden when nothing is revoked. Added a plural key for bindings. Aliases and non-identifier refusal fields are drawn as untrusted text. Double submission is guarded with a ref. The purge says it affects every environment of the project. Its placement under a target tab stays; moving it to the project page is a WEB-2 shell question. | `a887234`, `cc12eef` |
| REV-WEB1 P3-2 Shared-file risk | Documented in §4. Since then `test/fleet/support.tsx` and `test/infrastructure/support.tsx` gained `permissionScopes`, and `test/infrastructure/support.tsx` gained an operations map, `enrollOperation` and a cluster read in `test/wave9/support.tsx`. All are additive. | — |
| UXT-4 a: a message for every error code | `messages/error-codes.ts` holds one `errorCode.<CODE>` key per code of the contracts `ERRORS` catalog (136), with the catalog's text. A test compares the keys and texts with the catalog both ways. `errorTextKey` falls back to it. | `ec0a98d` |
| UXT-4 b: verification wording after nothing was applied | When apply is not applied or failed and verification is not applicable, the checklist says "Not run: nothing was applied, so the checks did not run." | `ec0a98d` |
| UXT-4 c: revise or retry from the failed operation | The operation page shows "Revise" for each migration that was not applied. It opens the revise sheet for that migration and target and plans the next revision. | `d21bc92` |
| UXT-4 d / UXT-2 F1: shortcuts in editors | The provider also checks the key's original target (`composedPath()[0]`). No letter shortcut or sequence (such as `g s`) fires in an input, a textarea, a contenteditable, the SQL editor's shadow root or the diff editor. | `7d3c7e0` |
| UXT-4 e: session loss | When the page had a session, it leaves for `/login?returnTo=…&ended=1`. The sign-in page then says "Your session ended. Sign in again to return to the page you were on." and returns there after sign-in. | `59a35a3` |
| UXT-2 F4: unqualified name refused with a generic message | Run and explain lead with "Write the schema of every table: customers has none. For example public.customers, or pg_catalog.customers for a system view." and keep the remediation. The rule itself is unchanged. | `6a9d8c9` |
| UXT-2 F2: enrollment FAILED without a reason; "Reveal token" answers NOT_FOUND | Each applied enrollment reads its operation. "Reveal token" appears only for a succeeded enrollment within 30 minutes. A failed one shows its state, code and catalog text with a link to the operation. A running, expired or unreadable one offers no reveal. Refused plans and reveals render through `FailureReport`. The credential page no longer says "Your terminal shows when it is active". | `4df1316` |
| UXT-2 F3: no explanation of the backup prerequisites | "Before a backup can run" on the target's Backups page lists each step as in place, missing or not known: a node agent serving the server (with links), the capabilities `backup.run@1`, `run.status@1` and `backup.list@1`, a repository in use, and the execution setting. The Web App cannot read that setting, so it is never shown as in place. The page also says what is not possible yet. The global page says how a cluster gets backups. | `9398427` |

### 7.1 Left open from this round

- **LAB:** a browser run of the repository lifecycle (P2-6) and of the screens above.
- **Backend (MIG or AGT):** the server cannot read `EXPONETDB_BACKUP_EXECUTION`. A read that says which tiers may run backups would let the prerequisites panel show "in place". The operation read carries only `errorCode` for a failed enrollment and no details (for example which precondition failed).
- **WEB-2:** where the project-wide revision purge belongs.

### 7.2 Rendering the MIG server shapes (after merging `feat/maturation-migration-authoring`)

`origin/main` and `origin/feat/maturation-migration-authoring` were merged
into this branch; both merges were clean, and no `packages/*` server code was
changed. Each item below is **IMPLEMENTED** and **TESTED LOCALLY** against the
new shapes. The numbers are those of "What WEB-1 needs to render" in
[report MIG](./MIG.md).

| MIG item | Resolution | Commit |
|---|---|---|
| 1 Lint finding shape on every plan | The finding shape is drawn on every plan, staging included. A finding shows "Will block production" when it does not block here but `blocksProduction` is true, "(raised from … for this tier)" for `escalatedFrom`, and its lint code, statement, line and column. Findings are ordered blocking first, then those that will block production; the summary counts both. | `a18a3fb` |
| 2, 3 Check, classification and stored files for a staging developer | Nothing to change: the Web App does not gate these reads on its own, so the server's 200 shows up as is. | — |
| 4 Failure page | The operation page shows `condition`, and `serverMessage` as untrusted text (marked, never markup). On production, which keeps no message, it says the message is withheld and to reproduce on staging. `nextSteps` per migration: `revise` opens the revise sheet; `discard` opens the discard dialog, only with `migrations.plan`; `retry` and `resume` are links. An older server keeps the earlier sentences. | `fc74f48` |
| 5 Pending list and Discard | Each pending row offers "Discard" to a person who may plan migrations there. The dialog takes an optional reason (up to 500 characters) and shows a refusal with its reason (`applied`, `in_use`, `dependents`) and the ids. The pending list is followed by "Discarded migrations" from `discarded[]`. | `e6e3ecf` |
| 6 Lock on a new table | A lock with `onNewTable: true` says "on a table this migration creates; waits for nobody". | `6bfd3f0` |
| 7 Lineage | The plan page names `missingHere` (with a link to the promotion view) and `onlyHere` (each id linked to this target's history search). `legacy:` and `baseline:` ids stay untrusted text. | `6bfd3f0` |
| 8 Overview ledger | Already prefers the target read's `ledger`; a new test pins that the overview uses it. | `67b1e50` |
| 9 Connect sheet | Without `registry.manage`, the panel names the roles that can see addresses (owner, admin) and the settings that need no address. | `67b1e50` |
| 10 Approved plans | **Open (APR):** labeling a satisfied `require` rule "met" needs APR's `requirementMet`, which is not on this branch. | — |

Also in this round:

- The merge brought `MIGRATION_BUNDLE_NOT_DISCARDABLE`. The error-code test failed as intended until the message file had it (`a18a3fb`).
- The session-ended note (`59a35a3`) had put the entry chunk over its budget (310.6 of 308 kB) by importing the session guard. `4b4e253` moved the session query key into `session.ts`; the entry is 306.7 kB again.

### 7.3 End-to-end suite

`bun run test:e2e` runs locally after `bash tooling/dev/cloud-session.sh`, which maps the pinned Chromium. It passed at `4b4e253` and again at `aaf93c1`, with all of the MIG rendering in: **10 files, 52 tests**. The first attempt had stopped at the bundle budget (see 7.2). No e2e test or visual baseline was changed.

**Risk for the integrator:** at `aaf93c1` the entry chunk is **307.7 of 308.0 kB**, so any further import into the entry will fail the build.

### 7.4 Suites at `aaf93c1`

| Suite | Result |
|---|---|
| Web (`apps/web` vitest) | **179 files, 2610 tests, all pass** |
| `packages/ui-data` | 41 files, 777 tests, all pass |
| `packages/ui-patterns` | 1150 tests, all pass (run after the shortcut change; untouched since) |
| `bun run ui-safety`, `third-party`, `boundaries` | hold |
| Biome on `apps/web` and the UI packages | clean |
| Typecheck of `apps/web` and `packages/ui-data` | clean |
| `bun run test:e2e` | 10 files, 52 tests, all pass |

### 7.5 REV-WEB1 round 2 and the second merge

Round 2 (`reviews/REV-WEB1.md` on `feat/maturation-review-web1`, `b9dde06`) said: merge, no P0 or P1. The rows below are **IMPLEMENTED** and **TESTED LOCALLY**.

| Finding | Resolution | Commit |
|---|---|---|
| R2-1 Focus fell to `<body>` after "Verify again" from the row menu | `FormDialog` takes a `returnFocusTo` fallback, and the ledger row passes its "Actions" trigger. The test fails without the fallback. | `5f32ff4` |
| R2-2 Prerequisites counted any live repository as in place | One predicate, `runnableRepositories` (`wave9/model.ts`), now serves both "Plan a backup run" and the panel. An observed-only repository points to "Allow runs", and the restore source is its own line. A test covers the observed-only case on both the panel and the action. | `1ea913c` |
| R2-3 Entry 307.7 of 308 kB | Already resolved by the catalog commit `9d555f7` (entry 223.4 kB at this head). The catalog chunk `en` is 84.7 of 89 kB. | `9d555f7` |
| R2-4 Panel box and badges | The panel has no box and no badges: a plain state word comes before each line. | `1ea913c` |
| R2-4 Phone target bar clipped "Producti" | A production target shows a compact mark on a phone (the icon in production colors, named for a reader) and the full chip from `md` up. | `0656105` |
| R2-4 Session-ended wording with an unsafe `returnTo` | The note promises a return only when `returnTo` passes the allowlist (`returnsToPage`). | `0656105` |
| R2-4 One `role="alert"` per failed enrollment row | A past outcome is plain text with its code; live refusals keep the alert. | `0656105`, docs `aed2b9d` |
| R2-4 Reveal window counted from the operation's start | Kept as is: it closes slightly early, which fails closed, as the review accepted. | — |

**Second merge.** `origin/main` (with #82) conflicted with this branch's earlier MIG merge in server code and in a generated file. I aborted that merge. MIG had already merged `origin/main` with #82 and resolved those conflicts itself (`ca2e3bb`), so I merged `origin/feat/maturation-migration-authoring` instead (`5e57c23`, clean). This branch now contains `origin/main`, `verify:generated` is up to date, and no server code was edited here.

The merged MIG review (D-MIG-4) removed `serverMessage` from the contract on every tier and added `fix_forward` and a `partially_applied` discard reason (`1c1d124`):

- A failed statement now says on every tier that PostgreSQL's message is not kept, and where to read it.
- `fix_forward` links to a follow-up draft in the SQL editor.
- The new refusal reason has a label.

**Checks at `917d1ea`:**

| Check | Result |
|---|---|
| Root `typecheck` | 29 of 29 tasks |
| Root `check` (Biome) | clean |
| `boundaries`, `ui-safety`, `third-party` | hold |
| Web suite | **180 files, 2615 tests, all pass** |
| `ui-patterns` | 1150 tests pass |
| `ui-data` | 777 tests pass |
| `test:e2e` | **10 files, 52 tests, all pass**; budgets green, entry 223.4 kB |

The first e2e run of this round failed with `ECONNREFUSED 127.0.0.1:55432`. The container's Docker daemon had stopped, so every e2e file failed to connect: an environment fault, not a test result. After `tooling/dev/cloud-session.sh` and restarting the local test containers, the same head passed.

### 7.6 Merge of `main` after #87, #88, #89 and #90

`origin/main` (`df3215e`) merged in `0bff67b`, and every file outside `apps/web`, the UI packages and the docs now equals `main`. How each conflict was resolved:

- `i18n.ts` and `messages/core.ts` take `main`'s side: the `catalogLoaded` logic and the reduced core.
- `en.ts` is `main`'s file with this branch's seventeen feature parts added. None of them is in the core.
- `routeTree.gen.ts` was regenerated by the router plugin of the Vite build, not merged by hand.

After the merge, the error-code test failed, as it should: `main`'s contracts catalog has ten new codes. Their messages are copied in `c59cca2`. REV-WEB1's two P2s were already closed in round 2 (`5f32ff4`, `1ea913c`).

**Checks at `c59cca2`:**

| Check | Result |
|---|---|
| Root `typecheck` | 29 of 29 |
| `check` | clean |
| `boundaries` | hold |
| `golden:history origin/main` | intact |
| `verify:generated` | up to date |
| `apps/web` | **185 files, 2672 tests**, including `module-scope-keys` and the budgets |
| `ui-patterns` | 1161 tests |
| `test:e2e` | **10 files, 52 tests** |

**Budgets:** the entry is 226.3 of 260 kB. The `en` catalog chunk is **88.6 of 89 kB**: still within, but with 0.4 kB left. The next copy to land, BG-UI's included, needs the catalog split by feature rather than a higher ceiling.
