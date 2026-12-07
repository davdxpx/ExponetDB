## Outcome

The Web App completes the lifecycle of what it shows. Plans, migrations, backups, clusters, nodes and access can be acted on from their pages. Every refusal says what the server says and what to do next. A person is offered only the navigation and actions their permissions allow. The migration pages render MIG's round-2 fields (failure kind, strongest lock, rollback analysis, verify revisions).

## Changes

- **Lifecycle actions (Web App):**
  - Execution roles page.
  - Backup repository lifecycle (adopt, allow runs, retire).
  - Cluster administration plans and the revision purge.
  - Migration recovery: Verify again, Plan rollback, Plan resume, Revise and Discard.
  - "Correct verify.sql": a verify revision with the applied execution read-only.
  - An optional `down.sql` with a safety class in the SQL draft and in Revise.
  - Creating a plan no longer asks for confirmation (approval-ux P5).
- **Refusals:**
  - One `FailureReport` with labeled details.
  - The server's remediation and `resolution` next step for every error code.
  - The server's message for a code the Web App has no words for.
  - An error-code catalog checked against the contract's list.
- **Operations and migrations:**
  - Verification counts per layer, with a next step.
  - The retry is worded by the server's `failureKind`.
  - The lock behind "Strongest lock", with the new-table case explained.
  - Relation sizes that were not read.
  - The rollback-plan analysis, opened by what the plan declares: its safety class (`analysis.safety`: safe, lossy, unsafe, or "not declared by the bundle" when null) and its dependents (`analysis.dependents`). A rollback has no declared/observed agreement, so it no longer prints "(agreement not known)"; other plan kinds keep it (REV-WEB1 R5-1, R5-2).
  - The meaning of the `prepare` step.
  - Rolled-back migrations are counted apart from applied ones.
- **Access by permission:**
  - The rail, section menus and command menu leave out pages the person cannot read (Audit, Access, Policies, Notifications, Break-glass, Infrastructure).
  - SQL disables Run and Explain without `data.read`.
  - Registration actions only with `registry.manage`.
  - Quiet notes instead of red "Could not read (PERMISSION_DENIED)" for the overview health and the backups fact, the approvals-queue box on the plan page, and the Promotion page.
- **Shell and performance:**
  - The message catalog is split into per-area chunks with budget ceilings.
  - Entry bundle 228.4 of 260 kB.
  - The PageNav scroll cue.
  - Tab spacing.
  - The audit layout at 1440 px.
  - Future times read "in 29 min".
  - The draft's execution role comes from the target's validate read.
- **Docs:** `exponetdb-docs/11-ui/information-architecture.md` and `exponetdb-docs/11-ui/design-system.md` (the [DECIDED] entries for each item above).

## Database / Control Store bundles

None.

## Contracts

None changed by this branch; it renders fields MIG added (`failureKind`, `strongestLock`, `sizes`, the rollback analysis). Frozen versions untouched.

## Gates

- bun run check: green (2702 files)
- bun run typecheck: green (29 of 29)
- bun run boundaries: green (44 components)
- bun run golden:history origin/main: green (453 vectors unchanged, 21 frozen bundles byte-identical, 6 MCP tool versions newly pinned by MIG)
- bun run verify:generated: green (10 files)
- bun run secrets: green
- Web App unit: 2829 passed (197 files)
- tooling: 303 passed
- ui-patterns: 1164 passed
- ui-data: 787 passed
- Build budgets: all within ceilings (entry 228.5/260 kB, catalog-changes 9.0/10 kB, catalog-app 35.8/40 kB)
- bun run test:e2e: 53 passed (10 files)
- Not run: `bun run test:integration`. The branch changes no server code, apart from one added Web App accessibility test in `apps/server/test/web-axe.e2e.test.ts`, which the e2e run covers.
- Verified again by the orchestrating session: on `c0082e8d` (gates, web 2828, ui-data 781, ui-patterns 1164, tooling 303, e2e 53, budgets) and on `52d8627d`, with MIG `607284af` merged (gates against main `ddab23ea`, web 2829, ui-data 787, ui-patterns 1164, tooling 303, e2e 53, budgets).

## Docs

- `exponetdb-docs/11-ui/information-architecture.md`: [DECIDED] entries for UXT-1, UXT-3 and UXT-4 rounds 1 and 2, and REV-WEB1 rounds 1 to 4.
- `exponetdb-docs/11-ui/design-system.md`: refusals, times, verification failures.
- Open decisions referenced, not decided:
  - OD-87: promotion for a target-bound person.
  - OD-93 and OD-94: approvals.

## Rollback

Revert the merge. The branch changes the Web App, its UI packages and tests only; no data, bundles or contracts are migrated.

## Evidence

- Unit and render tests for every item: `apps/web/test/**`, `packages/ui-data/test/plan/*`, `packages/ui-patterns/test/*`, axe on the changed pages.
- `tooling/test/web-draft-bundles.test.ts` runs the server's bundle validation over the bundles the draft and Revise write.
- e2e in Chromium: the Policies buttons are named in the accessibility tree.
- Independent review REV-WEB1 rounds 1 to 6 (`exponetdb-docs/14-roadmap/maturation/reviews/REV-WEB1.md`, landed with the final report): MERGE. Round 5 checked the delta after round 4 (MIG's fields, the verify-mode execution, the merges and their conflict resolutions: nothing of #103 or #104 lost); round 6 checked the fix of R5-1 and R5-2, whose tests fail without it.

## Open

- Server follow-ups reported to the orchestrator:
  - F-6: a refusal does not name the required permission or the policy rule id.
  - A remediation that misleads for `no_down_sql`.
- UXT-2 P3s not done: PEM hidden characters, settings units, the CSP inline style on the SQL page, F-N12 to F-N15.
- The editor's auto-closing bracket (UXT-1 N-10) is left as standard behavior.
- REV-WEB1 R6-1 (P3): a rollback plan from a server older than MIG reads "Not declared" instead of "not known"; the Web App and the server ship in one image.
