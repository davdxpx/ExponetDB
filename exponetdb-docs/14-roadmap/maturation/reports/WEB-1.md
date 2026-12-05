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

1. **Current memory limit is not readable.** `Cluster` (`GET /clusters/{id}`)
   has no `memoryLimit`, so the page can declare it but not show what is
   declared. Additive field on the cluster view (contracts first).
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
