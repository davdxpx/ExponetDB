# Review REV-WEB1: Web App lifecycle completeness (WEB-1)

| | |
|---|---|
| Reviewer | REV-WEB1 (independent, adversarial; did not write the change) |
| Change under review | `feat/maturation-web-lifecycle`, reviewed on `feat/maturation-review-web1` at `38f42f2`; diff `origin/xolo/eloquent-archimedes-17t124...HEAD` (67 files, +4632/−641) |
| Implementer's report | [`reports/WEB-1.md`](../reports/WEB-1.md) |
| Date | 2026-12-05 |
| Accepts | **nothing**: a review passes no gate |

## Verdict

**Merge after fixes.** Nothing found is P0: no server text is rendered as
markup, no secret-submitting flow lost its dialog, and every one of the five
P5 dialog removals is safe on the server side (plan creation stores a plan and
its audit event only, and the typed confirmations moved to the Apply dialog
where the server class demands them). The fixes asked before merge are the
three P1 findings: recovery actions offered where the backend predictably
refuses them (with a refusal that then breaks the ledger table), a page and a
header link offered to a role that cannot read it, and dialogs that drop focus
on cancel. The P2 and P3 findings can follow.

Labels: **CONFIRMED** (reproduced in the browser lab or in code with the
evidence named), **PLAUSIBLE** (read from code, not reproduced).

## What was checked and holds

- **Untrusted text (review item 1).** `FailureReport`
  (`packages/ui-patterns/src/confirmations/failure-report.tsx:111-151`) draws
  every server value through `UntrustedName`/`UntrustedText`; message and
  remediation are React text (no `dangerouslySetInnerHTML` anywhere in the
  diff); a link is built only by `planPath`/`operationPath`, which check the
  id grammar (`plans/plan-model.ts:54`, `target-ops/ids.ts:30`).
  `problemOf` drops `details` and `remediation` for an `UNKNOWN` body and
  bounds remediation at 1,024 characters (`lib/api/errors.ts:61-77`). Tests
  cover markup-as-text and a U+202E code point
  (`ui-patterns/test/confirmations/failure-report.test.tsx:56`). Holds.
- **P5 safety (review item 2), all five places.** Plan creation has no side
  effect:
  - target suspend/resume/decommission: `planTargetStateChange` only calls
    `store` (`packages/registry/src/plans.ts:1507-1560`; no `UPDATE`/`INSERT`
    outside `store` in the file); decommission is `critical`
    (`plans.ts:1449`), so the Apply dialog asks for the typed target path and
    effect (`plans/plan-model.ts:340-359`, subject `targetPath` is set at
    `plans.ts:1528`);
  - node revoke/decommission: stored plans, `high`, subject carries `nodeId`
    (`packages/nodes/src/plans.ts:157`), so Apply asks for the node id typed;
  - role changes: `roleStepClass` makes `createrole`/`replication`/`bypassrls`
    and privileged memberships `critical`
    (`packages/nodes/src/capability-plans.ts:454-488`), which is a superset of
    the web's `DANGEROUS_ATTRIBUTES` (`infrastructure/model.ts:179`); the
    grants are now named next to the button before the plan is made
    (`cluster-roles.tsx:275-294`);
  - credential rotation: the worker generates the password at apply; the page
    sends none;
  - plan bundles: `planMigrations` is a `record` action.
  The role verifier form still submits only a SCRAM verifier and never had a
  dialog; no credential submission lost a dialog. Holds.
- **Contracts.** Every new request body matches its schema:
  `planBackupRepositoryOwnership` (`rest/backups.ts:242`), retirement
  (`:254`), attestation including the client copy of the key-like rule
  (`repository-lifecycle.tsx:105-112` equals `rest/backups.ts:267-270`),
  `planExecutionRoleBindings`/`Exception`/`Revocation`
  (`rest/registry.ts:702-743`), `planLedgerReconcile`
  (`rest/migrations.ts:1051`), `planMigrationResume` (`:788`). Permissions in
  the page match `actions.ts` (`migration.rollback.plan` and
  `migration.resume.plan` → `migrations.plan`, `migration.verify` →
  `migrations.apply`, `ledger.reconcile.plan` and `migration.import.analyze`
  → `migrations.import`, `migration.revisions.purge.plan` →
  `operations.recover`, registry plans → `registry.manage`).
- **Truthful states.** A failed read of the execution roles is an error with
  its code, never an empty page; stale, empty and partial are tested
  (`test/projects/execution-roles.test.tsx:248-283`).
- **Visual check in the browser lab** (built from this checkout): execution
  roles, project home, migration centre (history, import, timeline), cluster
  administration, backups and configuration as owner, developer and viewer at
  1280 px, owner at 390 px. No horizontal page scroll at 390 px
  (`scrollWidth` 390 on every page). A bindings plan created from the page
  opened its review page (`/changes/plans/pln_…`, production frame).

## Findings

### P1-1 Ledger row "Plan rollback" offered for every applied migration; the refusal then breaks the table — CONFIRMED

- **Where.** `apps/web/src/features/migrations/recovery.tsx:72-74`
  (`canRollBack`: any non-reverted `exponetdb` row), the refusal drawn inside
  the table cell at `recovery.tsx:163-165`, the cell at
  `ledger-section.tsx:540-557`.
- **Scenario.** Owner, `demo/app/staging`, migration centre, the seeded
  `customers-and-orders` bundle (no `down.sql`). Row menu → "Plan rollback".
  The server refuses `MIGRATION_ROLLBACK_BLOCKED`, reason `no_down_sql`.
- **Evidence.** [`REV-WEB1/2-rollback-refusal-in-cell-1280.png`](./REV-WEB1/2-rollback-refusal-in-cell-1280.png):
  the alert sits in the last column, the migration id wraps one or two
  characters per line, the Applied column breaks into five lines, the row grows
  to several screens of height. At 390 px
  ([`REV-WEB1/3-rollback-refusal-390.png`](./REV-WEB1/3-rollback-refusal-390.png))
  the alert pushes the row columns out of view. The machine word is drawn as
  "No down sql". The catalog's next step ("Roll back the later or dependent
  migrations first, or write a forward migration") does not fit the
  `no_down_sql` reason (server catalog text, outside WEB-1, but the page makes
  it prominent).
- **Why P1.** The task asked for recovery actions "only offered when the
  backend would accept them". The most common case (a bundle without
  `down.sql`) is offered, then refused, and the refusal degrades the table for
  every following row.
- **Suggested fix.** Offer "Plan rollback" only when the bundle has a
  `down.sql` (the bundle read the "View SQL" panel already uses knows its
  files), or label it as "Plan rollback (needs down.sql)" with the reason on
  the disabled item. Draw a row refusal outside the table (a status region
  above the table naming the row, or the plan-failure panel used by
  `CreatePlanButton` placed under the table), not inside a cell. Word
  `no_down_sql` as "No down.sql" (a `refusal.reason.*` label instead of
  `wordsOf`, `plans/failure.ts:203-207`).

### P1-2 "Execution roles" link and page offered to a person who cannot read them — CONFIRMED

- **Where.** `apps/web/src/features/projects/project-page.tsx` (header link,
  diff lines +31), `execution-roles-page.tsx:205-230`.
- **Scenario.** `developer` (developer on the staging environment only) opens
  `/p/demo/app`: the header shows "Execution roles"
  ([`REV-WEB1/4-developer-project-home-link.png`](./REV-WEB1/4-developer-project-home-link.png)).
  Following it, the read of `getProjectExecutionRoles` fails with
  `NOT_FOUND`, drawn as "Could not read Execution roles … This does not mean
  there is no Execution roles." with "Try again"
  ([`REV-WEB1/5-developer-execution-roles-not-found.png`](./REV-WEB1/5-developer-execution-roles-not-found.png)).
- **Why P1.** The task's bar: no action offered to roles that cannot use it.
  A retry button on a permanent visibility refusal invites a pointless retry,
  and the sentence is ungrammatical (the capitalized `what` word inside a
  sentence).
- **Suggested fix.** Show the link only when the session holds the read
  permission at project scope (`migrations.read` on the project, the action
  `project.execution_roles.get`), and draw a `NotPermittedState` instead of
  the read error when the read is refused as not visible. Make
  `executionRoles.what` lowercase ("execution roles"), as the shared error
  sentence expects.

### P1-3 Every new form dialog loses focus on cancel — CONFIRMED

- **Where.** `apps/web/src/features/wave9/form-dialog.tsx:73-110` (a
  controlled `Dialog` with no `DialogTrigger` and no `onCloseAutoFocus`), used
  by all new dialogs: `cluster-admin.tsx`, `recovery.tsx` (verify, resume,
  reconcile, import analysis, purge), `repository-lifecycle.tsx` (three),
  `execution-roles-page.tsx` (three).
- **Scenario.** Owner, cluster `lab production`, Administration → "Declare
  memory limit" → Escape. `document.activeElement` is `BODY`
  (Playwright, 1280 px); keyboard users restart from the top of the page.
- **Why P1.** Focus return is in the review bar and WCAG 2.4.3. The pattern
  predates WEB-1 (wave9 dialogs) but this change spreads it to twelve new
  dialogs on long pages (cluster detail, execution roles).
- **Suggested fix.** In `FormDialog`, remember the element focused at open
  and restore it in `onCloseAutoFocus` (or take a `trigger` prop and use
  `DialogTrigger`); add one test that closes a dialog with Escape and asserts
  focus on the trigger.

### P2-1 Viewer sees a row menu of disabled items and a permission sentence in every ledger row — CONFIRMED

- **Where.** `recovery.tsx:112-162`.
- **Scenario.** `viewer`, `demo/app/production`, migration centre.
- **Evidence.** [`REV-WEB1/1-viewer-ledger-row-actions.png`](./REV-WEB1/1-viewer-ledger-row-actions.png):
  each row carries "Actions" plus "Needs the permission migrations.plan."; with
  50 rows per page the sentence repeats 50 times and squeezes the Applied and
  Verification columns. When only one of the two permissions is missing, the
  disabled menu item gives no reason at all (`recovery.tsx:131-147`; the
  sentence is drawn only when both are missing).
- **Suggested fix.** Hide the menu when neither action is permitted and say
  the missing permission once above the table; give a disabled item its
  reason (a description line in the item, or a tooltip).

### P2-2 Removed typed-confirmation tests have no replacement at the Apply step — CONFIRMED (test gap)

- **Where.** Deleted in `test/target-pages/configuration-lifecycle.test.tsx`
  (near-miss, wrong case and prefix of the target path; cancel sends nothing;
  production frame), `test/infrastructure/nodes.test.tsx` (node id typed),
  `test/infrastructure/clusters.test.tsx` (cluster name with U+202E).
- **Scenario.** The report's safety argument for P5 is "the Apply dialog asks
  for the typed subject". No web test proves it for a plan whose subject has
  no `targetPath`: `test/plans/plan-model.test.ts:57-70` covers a target plan
  only; nothing renders the Apply dialog of a `node.revoke` plan (subject
  `nodeId`) or a `critical` role plan (subject `clusterId`, typed effect).
- **Suggested fix.** Add `confirmFactsOf` cases for node and cluster subjects
  and one plan-page test that applies a `high` node plan and a `critical`
  `postgres.roles.apply` plan, asserting the typed field, the near misses, and
  that nothing is sent before the match. That restores the deleted coverage
  where the confirmation now lives.

### P2-3 Permission checks ignore scope and tier — PLAUSIBLE

- **Where.** `cluster-admin.tsx:43-48`, `recovery.tsx:51-57`,
  `execution-roles-page.tsx:386-391`, all through `holds()`
  (`features/access/fields.tsx:65`: "at any scope").
- **Scenario.** A person with `registry.manage` on nonprod only sees "Declare
  memory limit" and "Adopt with the node agent" enabled, although both need
  `registry.manage:prod` "whatever the cluster's tier" (the section's own
  description says so); a person with `migrations.apply` on staging sees
  "Verify again" enabled on production. The server refuses; the page offered
  it. Not reproduced: the lab has no nonprod-only `registry.manage` person;
  `developer` cannot open the production target at all.
- **Suggested fix.** A scoped `holdsAt(me, permission, {tier, environmentId})`
  helper (the `effectivePermissions` entries carry the scope) for the new
  actions; at least for the two cluster administration actions, which are
  production-only by definition.

### P2-4 "Declare memory limit" preselects a value that may be the current one — PLAUSIBLE

- **Where.** `cluster-admin.tsx:62-73` (always `cgroup`), server
  `registry/src/plans.ts:771-777` (`no_change` refusal).
- **Scenario.** A cluster already declared `cgroup`: opening the dialog and
  pressing "Create plan" gets a validation refusal. The report names the
  missing `memoryLimit` read (gap 3.1); until it exists the dialog should not
  preselect, or should say the current value is unknown to the page.

### P2-5 Legacy import analysis opens with no usable scratch target — CONFIRMED

- **Where.** `recovery.tsx:350-370`, `:411-421`.
- **Scenario.** Owner, `demo/app/staging`, Legacy import → "Plan an import
  analysis": the only option is "No nonprod target of this project", the form
  can never be sent. The button should be disabled with that reason before
  the dialog opens. Also: `choose` (`:372-383`) has no `catch`; an unreadable
  file leaves an unhandled rejection and the previous file list in place; and
  `file.text()` silently replaces invalid UTF-8, so the replayed text may
  differ from the file on disk without a word.

### P2-6 Repository lifecycle not exercised in a browser — NOT PROVEN

The lab registers no backup repository, so "Allow runs", "Attest offline key",
"Retire" and the `?repositories=all` filter were seen only through the
vitest/axe tests (`test/wave9/repository-lifecycle.test.tsx`, 11 tests, pass).
The table now has nine columns, the last holding up to three stacked buttons;
at 390 px it relies on the horizontal scroller. Worth one lab seed of an
adopted repository before merge.

### P3-1 Visual and wording polish — CONFIRMED unless noted

- Ledger cell: a bordered "View SQL" button above a borderless "Actions" text
  button, right-aligned, two button dialects stacked
  (`ledger-section.tsx:540`).
- Exceptions filter: "In force" lists active exceptions whose review date
  passed, shown as "Review date passed, excuses nothing"
  (`execution-roles-model.ts:30-37`); the filter label contradicts the rows.
  "All, including 0 revoked" reads oddly when there are none
  ([`REV-WEB1/6-owner-execution-roles.png`](./REV-WEB1/6-owner-execution-roles.png)).
- `executionRoles.bindings.count` gives "1 aliases bound…" (no plural form).
- Text links in the new pages use the old underlined-light style next to the
  page header (`execution-roles-page.tsx:185-191`, the `demo/app` link) and
  for the filters, where the owner's bar prefers fewer text links; consistent
  with existing pages, so not blocking.
- "Purge unused revisions" is a project-wide action placed under a target's
  timeline tab (`migrations-page.tsx:105-109`); a person on staging purges for
  every environment of the project. The heading says "this project's", but
  the placement suggests a target scope.
- Aliases and refusal field labels are drawn as raw text (`execution-roles-page.tsx:279`,
  `failure-report.tsx:137`); the contract does not constrain the read
  record's keys (`rest/registry.ts:770`), so a control or direction character
  in an alias would not be made visible. PLAUSIBLE, low risk (aliases are
  checked at write, `manifest/migration.ts:62`).
- `PlanBundlesAction` and `ReasonedPlan` guard double submission with state,
  not a ref like `CreatePlanButton` (`plan-bundles.tsx:110`,
  `lifecycle-section.tsx:146`); the button's `loading` covers it in practice.
  PLAUSIBLE.

### P3-2 Shared-file changes other sessions must know — CONFIRMED (risk, not a defect)

- `confirm-shell.tsx`: `ActionFailure` and `actionFailureOf` moved to
  `failure-report.tsx` and are re-exported; the dialog body now renders
  `FailureReport`. APR edits the same lines.
- Route id of the project home changed from `/_app/p/$product/$project` to
  `/_app/p/$product/$project/` (file moved to `$project/index.tsx`);
  `breadcrumb-trail.ts` matches the new id. Any branch that references the old
  route id (`useParams({ from })`, `Route.fullPath`) breaks at typecheck after
  merge.
- Removed message keys (`promote.plan.*`, `infra.credential.rotate.*`,
  `infra.node.{revoke,decommission}.{title,action}`,
  `infra.roles.dangerous.action`, `configuration.lifecycle.*.confirm.*`,
  `target.placeholder.reason`, `target.state.wave9.reason`) and the `wave9`
  `Requirement`: WEB-2 must rebase before reusing them.
- `test/fleet/support.tsx` gained a `handlers` hook and exports `json`;
  harmless, but every suite using `World` now walks the handler list first.

## Commands run

| Command | Result |
|---|---|
| `bash tooling/dev/cloud-session.sh` | ready |
| `bash tooling/dev/walkthrough/up.sh` (image built from this checkout) | lab `walk` up, seed done, exit 0 |
| Playwright scripts (owner, developer, viewer at 1280 px; owner and developer at 390 px; dialogs, row menu, rollback, bindings plan) | screenshots read; findings above |
| `bun run --cwd apps/web typecheck` | pass |
| `vitest run` on the 13 touched web test files/dirs | 51 files, 787 tests, pass |
| `vitest run` in `packages/ui-patterns` | 91 files, 1146 tests, pass |
| `vitest run` full `apps/web` suite | 174 files, 2557 tests, pass |
| `bun run check` (Biome, 2497 files) | pass |
| `bun run ui-safety` | holds (1102 files, 1 documented exception) |
| `bun run third-party` | holds (171 copied files registered and reviewed) |
| `bun run boundaries` | holds (44 components) |

## Round 2: re-review of the fixes (WEB-1 head `4423d91`)

| | |
|---|---|
| Reviewed | WEB-1's own first-parent commits from `38f42f2` to `4423d91` (resolution table in [`reports/WEB-1.md`](../reports/WEB-1.md) §7). The merges of `origin/main` (`082f71b`, `950422b`) and of MIG (`02edf60`) are excluded: MIG has its own reviewer. |
| Lab | Walkthrough lab rebuilt with `up.sh --rebuild` from `4423d91` (image `exponetdb-walkthrough:4423d911fec8`). A first run silently reused the old `38f42f2` image of the existing lab: `up.sh` without `--rebuild` does not rebuild when lab state exists. Every result below comes from the rebuilt image. |
| Date | 2026-12-05 |

### Verdict (round 2)

**Merge.** No P0 or P1 is left. Every round-1 P1 is fixed and reproduced
fixed in the browser. One residual of P1-3 (the dialog opened from a
dropdown menu item) is P2. Two new P2s and some P3s can follow the merge.
The entry-chunk budget is a P2 integration risk the integrator must plan
for, not a defect of the change.

### Round-1 findings, re-checked

| Finding | Status | Evidence |
|---|---|---|
| P1-1 rollback without `down.sql`; refusal in the cell | **Fixed** (CONFIRMED) | Owner, staging: the row menu reads the bundle when it opens. "Plan rollback" is disabled with "The applied revision has no down.sql. Undo it with a new, forward migration." ([`REV-WEB1/7-round2-rowmenu-no-down.png`](./REV-WEB1/7-round2-rowmenu-no-down.png)). A row refusal is drawn above the table (`ledger-section.tsx:502-506`). Revisions are matched by `bundleDigest === entry.checksum`; both are `ApplyChecksumSchema` (`rest/migrations.ts:143`), with a fallback to the newest revision. |
| P1-2 execution roles for a person who cannot read them | **Fixed** (CONFIRMED) | Developer: no "Execution roles" link on `/p/demo/app`. A direct visit shows `NotPermittedState` ("Missing permission: migrations.read") with no retry (`execution-roles-page.tsx:209-222`). |
| P1-3 dialogs lose focus on cancel | **Fixed for buttons; one residual, P2 (R2-1 below)** (CONFIRMED) | Cluster "Declare memory limit" → Escape: focus returns to the button. |
| P2-1 per-row menu and permission sentence for viewers | **Fixed** (CONFIRMED) | Viewer, production ledger: 0 row menus and one note above the table ("Verifying again needs the permission migrations.apply; planning a rollback needs migrations.plan. You hold neither."). A disabled item shows its reason inside the item. |
| P2-2 typed confirmation tests | **Fixed** | `test/plans/plan-page.test.tsx` (+69 lines) applies a `node.revoke` plan (exact node id; near miss, wrong case and trailing space refused, nothing sent) and a critical `postgres.roles.apply` plan (cluster id and effect typed). `confirmFactsOf` cases are in `plan-model.test.ts`. |
| P2-3 scope-blind permission checks | **Fixed** | `lib/session/holds-at.ts`: global covers all; product, project, environment and target bindings cover subjects that name them; an empty subject (production authority) needs a global binding. Used by cluster administration (`{}`), execution roles (project and environment) and recovery (the target's ids). This is a client approximation. The server stays the authority. |
| P2-4 memory limit preselected | **Fixed** (code) | Nothing preselected; the dialog names today's declared value from `Cluster.memoryLimit`. |
| P2-5 import analysis without a scratch target | **Fixed** (CONFIRMED) | Disabled with "An analysis needs an empty nonprod target of this project to replay on, and there is none. Register one first." Non-UTF-8 files are refused before the request. |
| P2-6 repository lifecycle not seen in a browser | **Still open** (NOT PROVEN) | The lab still seeds no repository. |
| P3-1, P3-2 | Addressed or documented | As in the WEB-1 table. |

### New findings (round 2)

#### R2-1 (P2) "Verify again" from the row menu still drops the focus to `<body>` — CONFIRMED

- **Where.** `migrations/recovery.tsx` (`LedgerRowActions`: `onSelect={() => setVerifying(true)}` on a `DropdownMenuItem`), `wave9/form-dialog.tsx` (the `b1a941b` fix).
- **Scenario.** Owner, staging ledger, "Actions" → "Verify again" → Escape. `document.activeElement` is `BODY` (Playwright, 1280 px).
- **Why.** The fix records `document.activeElement` when the dialog opens. Here that element is the menu item, which unmounts when the menu closes, so `isConnected` is false on close and nothing gets the focus. Radix would have returned the focus to the menu trigger, but `onCloseAutoFocus` does not fall back to it.
- **Fix.** Let `FormDialog` take an explicit `returnFocusTo` (a ref to the "Actions" trigger), or fall back to the row's trigger when the recorded element is gone. Add the menu case to the focus test.

#### R2-2 (P2) Backup prerequisites count any live repository as in place — CONFIRMED (code), not seen in the browser

- **Where.** `wave9/backup-prerequisites.tsx`: `repositoryStep` is `met` for any non-retired repository.
- **Scenario.** A cluster whose only repository is `adopted_observed`. The panel says "A backup repository adopted for this cluster: in place", and its header says a backup or restore is planned only when every step is in place. A backup run still needs `adopted_runs`: the Actions row of the same page says "No repository allows ExponetDB to start runs" (round-1 screenshot of `/t/demo/app/production/backups`). The panel contradicts the action gate below it.
- **Fix.** Split the step: "for a restore: an observed repository" and "for a backup run: a repository with runs allowed (`adopted_runs`)". Link "Allow runs" when only `adopted_observed` exists.

#### R2-3 (P2, integration risk) Entry chunk at 307.7 of 308.0 kB — CONFIRMED

`bun run --cwd apps/web build`: "budget entry JavaScript: 307.7 kB of 308.0 kB". Any import added to the entry by WEB-2, APR or the integration merge fails the build. The 136-message `errorCode.*` catalog (`messages/error-codes.ts`, from `ec0a98d`) is loaded through `en.ts` and is the obvious candidate to lazy-load (it is needed only on failure). Raising the budget is an owner decision.

#### R2-4 (P3) Polish — CONFIRMED unless noted

- At 390 px the target bar clips both the environment name and the tier chip ("produ…", "Producti") ([`REV-WEB1/8-round2-backup-prerequisites-390.png`](./REV-WEB1/8-round2-backup-prerequisites-390.png)); `f9785e3` aimed at this.
- The prerequisites panel adds another bordered box and four 9 px uppercase badges ("MISSING", "NOT KNOWN"), which goes against the owner's hairline and badge diet (web-ux §4.5). Its title text wraps beside the badge.
- The "session ended" note says "return to the page you were on" whenever `returnTo` is present. When `returnTo` fails `safeReturnTo` the person lands on the account page instead (`sign-in-page.tsx:151`). The redirect itself stays allowlisted, so this is wording only.
- An enrollment list with several failed enrollments renders one `role="alert"` `FailureReport` per row on load. A screen reader announces them all at once; a status style would fit a historical outcome better (`infrastructure/enrollment.tsx:259-272`). PLAUSIBLE: no failed enrollment in the lab.
- The reveal window is counted from `operation.createdAt`. The server counts from the token insert (`nodes/src/tokens.ts:72`, later), so the page closes the reveal slightly early. That fails closed. Acceptable.

### Checked and holds (round 2)

- **Untrusted text.** The failed-migration page draws `condition` with `UntrustedName` and `serverMessage` with `UntrustedText` (`fc74f48`). Lineage keeps `legacy:` and `baseline:` ids as untrusted text. Aliases are now untrusted text. No `dangerouslySetInnerHTML` was added.
- **Error-code messages.** `test/i18n/error-codes.test.ts` checks the keys against the contracts `ERRORS` catalog both ways and copies each message exactly; a code of a newer server falls back to `undefined`.
- **Session expiry.** Clearing cookies in the lab and following a link went to `/login?returnTo=%2Ft%2Fdemo%2Fapp%2Fstaging%2Fmigrations&ended=1`, which showed "Your session ended. Sign in again to return to the page you were on." `returnTo` still goes through `safeReturnTo`; `ended=1` only selects a message.
- **Enrollment reveal.** The list is the person's own consumed `node.enroll` plans (`actor: 'self'`, `keys.ts:223-231`). "Reveal token" is offered only for a succeeded operation inside 30 minutes. A failed one shows its code and catalog text through `FailureReport` with a link to the operation. A running or unreadable one offers no reveal.
- **Backup prerequisites.** A failed read gives "not known", never "missing". The execution setting is never shown as in place. In the lab (cluster without a server) it read MISSING / NOT KNOWN / MISSING / NOT KNOWN, which matches the registry.

### Commands run (round 2, at `4423d91`)

| Command | Result |
|---|---|
| `bash tooling/dev/walkthrough/up.sh --rebuild` | lab rebuilt from `4423d91`, seeded |
| Playwright re-checks (viewer, owner, developer; 1280 and 390 px) | as above |
| `bun run --cwd apps/web typecheck` | pass |
| `bun run --cwd apps/web build` | pass; entry 307.7 of 308.0 kB |
| `vitest run`, full `apps/web` | 179 files, 2610 tests, pass |
| `vitest run`, `packages/ui-patterns` | 92 files, 1150 tests, pass |
| `vitest run`, `packages/ui-data` | 41 files, 777 tests, pass |
| `bun run test:e2e` (with `/root/exdb-testenv.sh` and the disposable servers running) | 10 files, 52 tests, pass. Earlier attempts failed only for environmental reasons (test servers down after a container restart, a stale port binding), not because of the change. |
| `bun run check` (Biome, 2545 files) | pass |
| `bun run ui-safety` | holds (1123 files, 1 documented exception) |
| `bun run third-party` | holds (171 files) |
| `bun run boundaries` | holds (44 components) |

## Round 3: re-review at `506bde3a` (round-2 walkthrough fixes)

| | |
|---|---|
| Reviewed | `feat/maturation-web-lifecycle` at `506bde3a`, fast-forwarded from `main` `53eceba3`. WEB-1's commits after `53eceba`: `5b30a34`, `d416227`, `310e63a`, `f5145e6`, `ad464c2`, `047f441`, `d063559`, `56e2db6`, `f3c3cf4`, `d74bdd4`, `8b156cd`, `a10e602`, `506bde3`, with `WEB-1.md` and `WEB-BUNDLE.md` |
| Lab | Rebuilt with `up.sh --rebuild` (image `exponetdb-walkthrough:506bde3a23c3`). The disposable test servers had to be removed and recreated after the container restart, as in round 2. |
| Date | 2026-12-06 |

### Verdict (round 3)

**Merge after fixes. One P1:** `bun run boundaries` is red because of this
change (R3-1). Two P2s and some P3s can follow. Every round-1 and round-2
finding is fixed except R2-2 (backup prerequisites) and P2-6 (repository
lifecycle in a browser), which stay open.

### Findings

#### R3-1 (P1) `bun run boundaries` fails: a web test imports server package source — CONFIRMED

- **Where.** `apps/web/test/sql/sql-model.test.ts:2`: `import { validateBundle } from '../../../../packages/migrations/src/format/bundle.ts'`, added in `8b156cd`. The import is absent at `53eceba`.
- **Evidence.** `bun run boundaries` → `apps/web/test/sql/sql-model.test.ts → packages/migrations/src/format/bundle.ts: boundary:web`, exit 1. The other repository checks pass.
- **Why P1.** A required repository check goes red on merge. The relative path also gets around the package boundary that keeps server code out of the Web App, even in tests.
- **Fix.** Keep the cross-check, but put it where the boundary allows it: a test under `packages/migrations` (or `tooling/`) that imports the web's draft builder through an allowed path, or a contracts-level fixture both sides test against. An allowlist entry for this edge, with a reason, is the alternative; the boundary owner decides.

#### R3-2 (P2) The Web App's SQLSTATE "transient" set is wider than the server's, and no test ties them — CONFIRMED

- **Where.** Web: `features/changes/operation-page.tsx` (`RETRY_KIND_BY_CODE`, `retryKind`). Classes `08`, `40`, `57`, `72` and `55006`, `55P03` read as transient; `53`, `58`, `F0`, `57P04`, `53400` as environment. Server: `packages/application/src/views.ts:1187-1189`. Only `MIGRATION_LOCK_TIMEOUT`, class `40` and `55P03` are transient, and that decides whether `retry` comes before `fix_forward` in `nextSteps`.
- **Scenario.** A migration fails with `57014` (`query_canceled`, also the code of a statement timeout) or `08006`. The server orders `fix_forward` first (not transient). The page words the retry as transient ("clears by itself"). For a statement timeout that is wrong: the same statement times out again. The commit says the table mirrors MIG's, but MIG's table is narrower, and `test/changes/operation-page.test.tsx:844-851` tests the web table alone.
- **Fix.** Until the server sends the kind, take the transient wording only for the server's own set, or derive the wording from the order of `nextSteps` (`retry` first means transient). Add a test that imports nothing from the server but pins the same codes as `views.ts`, plus a contracts-level constant both sides use when MIG adds the field. Treat `57014` as "other".

#### R3-3 (P2) "Correct verify.sql" on the operation page has no permission gate and appears for pending and errored runs — CONFIRMED (code)

- **Where.** `features/changes/operation-page.tsx:1255-1270`. The ledger's offer checks `migrations.plan` (`ledger-section.tsx`, `mayPlan`); the operation page offers `ReviseButton mode="verify"` for every run with `status !== 'passed'` and no permission check.
- **Scenario.** A viewer, or a developer without `migrations.plan` on the project, reading a failed operation is offered a sheet whose submit the server refuses (`ingestBundles` is `migration.bundle.ingest` → `migrations.plan`). A run that is still `pending` (being verified), or one that is `error` (the checks could not run, for example a lost connection), is also offered "correct verify.sql", although nothing shows that verify.sql is wrong.
- **Fix.** Gate it like the ledger (`holdsAt(me, 'migrations.plan', …)`) and offer it only for `failed` and `partial`.

#### R3-4 (P3) Polish and smaller risks

- **Verify revision.** The page cannot change what the checksum covers. In verify mode up.sql is read-only, the stored `migration.yaml` is reused unless the rollback block changes (`revise.tsx:222-249`), and the server classifies the ingest (`verify_revision` only when the apply checksum is the same, `rest/migrations.ts:159-161`) and refuses a new apply checksum for an applied id. Two loose ends: the result's `status` is not checked (an `unchanged` ingest still reads "stored as revision N", `revise.tsx:290`), and verify mode still requires the execution-role alias and search path, which a verify revision does not use. PLAUSIBLE: if `defaults` filled a manifest field the stored manifest left out, the server would refuse with `MIGRATION_CHECKSUM_MISMATCH`, with no explanation for the person.
- **Infrastructure pages for a developer.** The rail still offers Infrastructure (`requires: []`), and Clusters then shows a refusal for the developer. This is not a hidden-usable violation, just short of F-9's aim.
- **Catalog chunk headroom.** `catalog-changes` is at 9.0 of 10.0 kB and `catalog-break-glass` at 4.2 of 5.0 kB. The next screens in those areas will need a ceiling decision.
- **R2-2 still open.** The backup prerequisites panel still counts any live repository, including `adopted_observed`, as "in place" (`backup-prerequisites.tsx`).

### Focus questions answered

1. **Navigation hiding is defense in depth only — holds.** `heldPermissions(me)` is every permission in `Me.effectivePermissions` at any scope (`holds-at.ts`), and `navItemShown` hides a page only when a `permission:` requirement is held nowhere. The gated pages match their contract actions: Access pages → `access.read` (`identity.list`, `role.list`, `access_review.list`, `service_account.list`, `oauth.client.list`); Audit → `audit.read`; Policies → `access.read` (`policy_settings.get`); Notifications → `policy.manage` (`me.notifications.list`, `notify.channel.list`); Break-glass → `policy.manage` or `breakglass.activate` (`/me/break-glass-grants`). Against the six built-in roles (`contracts/src/roles.ts`), no role holds `policy.manage` without `access.read`, so nothing usable is hidden. Scoped bindings count at any scope. A time-bound binding appears once it is live in `effectivePermissions`. Direct URLs as developer and viewer (`/audit`, `/access/people`, `/settings/policies`, `/settings/notifications`, `/settings/break-glass`) each showed the refusal state (lab crawl).
2. **"Correct verify.sql" cannot change up.sql or anything the apply checksum covers.** See R3-4; the server is the guard. The ledger offers it only for a failed verification with `migrations.plan`; the operation page does not gate it (R3-3).
3. **down.sql authoring.** `rollback-draft.ts` matches failure-and-recovery §3: optional, never runs by itself (not on a failed apply, not afterwards), its own rollback plan with approval on production, forward fix preferred, the three safety classes worded as in the §3 table, and lossy or unsafe makes the plan critical. Nothing suggests an automatic rollback.
4. **Mirrored SQLSTATE table.** It drifts already, and no test catches it (R3-2).
5. **Accessibility, budgets and raw keys.** axe (WCAG 2 A/AA, 2.1 AA, 2.2 AA) found no violation on 14 pages × 3 roles at 1280 px, injected under `bypassCSP` in the test browser only: the app's strict CSP blocks inline scripts, as it should. No raw message keys were found; the dotted strings found were audit action names (data), a permission name in a "needs" sentence, and an example path. The PageNav fades are `aria-hidden`, and the Policies buttons have a named-button e2e axe test (`047f441`). Budgets: entry 228.3 of 260 kB, so R2-3 is resolved by WEB-BUNDLE's catalog split; every catalog chunk is under its ceiling. R2-1 (focus after "Verify again" from the row menu) is fixed: focus returns to "Actions for customers-and-orders".

### Commands run (round 3, at `506bde3a`)

| Command | Result |
|---|---|
| `bash tooling/dev/walkthrough/up.sh --rebuild` | lab from `506bde3a`, seeded |
| Playwright crawl with axe: owner, developer, viewer, 14 pages, 1280 px | rail per role as expected; refusals on direct URLs; axe clean; no raw keys |
| `bun run --cwd apps/web typecheck` | pass |
| `bun run --cwd apps/web build` (budgets) | pass; entry 228.3/260 kB, catalog chunks within ceilings |
| `vitest run`, full `apps/web` | 194 files, 2785 tests, pass |
| `vitest run`, `packages/ui-patterns` | 95 files, 1164 tests, pass |
| `vitest run`, `packages/ui-data` | 41 files, 778 tests, pass |
| `bun run test:e2e` | 10 files, 53 tests, pass |
| `bun run check` (Biome, 2674 files) | pass |
| `bun run ui-safety` | holds (1183 files, 1 exception) |
| `bun run third-party` | holds (171 files) |
| `bun run boundaries` | **fails** (R3-1) |

## Round 4: re-review at `f18ba850`

| | |
|---|---|
| Reviewed | `815694e` and `f18ba85` on top of `506bde3a` (14 files, +374/−77) |
| Date | 2026-12-06 |
| Browser | Not re-run this round: the two commits change a test layout, a wording table, one gate on the operation page and the `requires` of four navigation items, all checked in code and tests. The round-3 crawl stands for everything else. |

### Verdict (round 4)

**Merge.** No P0, P1 or P2 is open. Every round-3 finding is fixed, and the
one the orchestrator asked about (verify mode's role alias and search path)
is a follow-up, not a merge condition.

### Correction of round 3

Round 3 listed R2-2 (backup prerequisites) as still open. **That was wrong.**
`1ea913c` ("judge backup prerequisites by the rule of the backup-run gate")
is an ancestor of `506bde3a`. The repository step uses `runnableRepositories`,
the predicate of "Plan a backup run" (`wave9/model.ts:305-313`, `allowsRuns`).
An observed-only repository reads "missing", with its own text
(`backupPrereq.repository.observedOnly`). Restores have their own step, which
counts observed repositories. My round-3 check searched for the literal
`adopted_runs` in the file and missed the shared predicate. R2-2 has been
fixed since round 3.

### Round-3 findings, re-checked

| Finding | Status | Evidence |
|---|---|---|
| R3-1 boundary check red | **Fixed** | `bun run boundaries` → "boundaries hold (44 components …)", with no allowlist entry. The web test now compares what the draft and Revise write with `apps/web/test/sql/fixtures/draft-bundles.json` (`sql-model.test.ts:266-306`, `toEqual` on the file). `tooling/test/web-draft-bundles.test.ts` runs the server's `validateBundle` over the same file, plus one refusal to show the check has teeth: 6 tests, pass. Either side changing alone fails a test. |
| R3-2 transient set drifts from the server | **Fixed** | `TRANSIENT_FAILURE` = `MIGRATION_LOCK_TIMEOUT`, class `40`, `55P03`, the same as `statementFailure` in `views.ts:1187-1189`. The "environment" wording is gone. `57014`, `55006`, `08006` and `53100` read as neutral. `test/changes/retry-kind.test.ts` reads the server rule as text (no import, so no boundary edge), extracts every clause, checks that no clause is left over, and compares the three lists. A change on either side fails it. It is brittle against a reformatting of that expression, but it fails loudly, which is the right direction. |
| R3-3 "Correct verify.sql" ungated | **Fixed** | `operation-page.tsx`: `mayPlan = holdsAt(me, 'migrations.plan', { projectId, targetId })`, and only runs with `status === 'failed'`. `partial` is now left out too; that is acceptable, since the ledger still offers the action for a failed verification group. |
| R3-4 ingest status | **Fixed** | The sheet names `verify_revision`, `unchanged` ("same content") and any other status by its name. |
| R3-4 Infrastructure nav | **Changed; nothing usable hidden** | Servers, Clusters, Nodes and Certificates now require `nodes.read`, which `server.list`, `cluster.list` and `node.list` require (`actions.ts:711-733`). All six built-in roles hold `nodes.read` (`contracts/src/roles.ts`), so no role loses a page. The developer still sees Infrastructure through a staging-scoped binding; that is correct under the "held at any scope" rule. |
| R2-2 | **Fixed (since round 3)** | See the correction above. |

### Verify mode still asks for the role alias and search path: follow-up, not before merge (P3)

What happens: Web-made drafts do not write the execution role or the search
path into `migration.yaml`. They send them as `defaults` (`draftDefaults`,
`sql/sql-model.ts:708-712`). The server materializes the defaults into the
manifest projections that feed the apply checksum
(`migrations/src/format/digests.ts:99-107`). Verify mode starts the form at
the first alias and `public`, not at the values the stored revision was
planned with. When those differ, the verify revision's apply checksum differs
from the applied one.

Why it is not a merge condition: the server then refuses the ingest for an
id applied anywhere (a new apply checksum is `rewritten_unapplied` only for
an id never applied). up.sql stays read-only, and nothing the checksum
covers can change unnoticed. It fails closed, with the refusal shown through
`FailureReport`, so C-1 and `MIGRATION_CHECKSUM_MISMATCH` hold. The cost is
usability: for a migration planned with a non-default role or search path,
the person gets a refusal and has no field that explains it.

Follow-up: in verify mode, take the role and the search path from the stored
revision (its recorded materialized manifest or defaults), show them
read-only, and drop the two fields. Add a page test in which the stored
revision used a non-default alias.

### Commands run (round 4, at `f18ba850`)

| Command | Result |
|---|---|
| `bun run --cwd apps/web typecheck` | pass |
| `bun run check` (Biome, 2677 files) | pass |
| `bun run boundaries` | **holds** (44 components) |
| `vitest run test/web-draft-bundles.test.ts` in `tooling` | 6 tests, pass |
| `vitest run`, full `apps/web` | 195 files, 2788 tests, pass |
| `bun run test:e2e` (web build with budgets, e2e) | 10 files, 53 tests, pass; entry 228.3 of 260 kB |

## Round 5: delta review `f18ba850` → `c0082e8d`

| | |
|---|---|
| Delta | `1d490af4` (verify-mode prefill), `e6de2e63` (merge of `main`), `f06ab3ef` (merge of MIG `a1fff1de`, which carries APR #104 and BG-UI #103, with two conflict resolutions), `c0082e8d` (rendering of MIG's round-2 fields) |
| Date | 2026-12-07 |
| Browser | Not re-run: the delta is checked in code, the contracts and the tests (below). |

### Verdict (round 5)

**MERGE.** No P1. One P2 (the rollback plan does not show its declared
safety) and two P3s can follow the merge.

### (1) The two conflict resolutions lost no APR or BG-UI behavior — CONFIRMED

- **`packages/ui-data/src/plan/apply-verify-indicators.tsx` (APR).** APR's change is `3d0b6160`, inside #104 (`6905e5de`, an ancestor of the MIG parent only). Every one of its 35 added lines is in the merge result `f06ab3ef`, unchanged, and still at `c0082e8d` (checked line by line). WEB-1's "not run after nothing applied" part is kept beside it.
- **`apps/web/src/features/changes/operation-page.tsx` (BG-UI).** BG-UI's `6d9d353a` added `breakGlassCode()` to show the server remediation and `nextAction` for `BREAK_GLASS_*` codes only. WEB-1's rule (`5b30a34`) shows the remediation whenever the server sends one, the server's message for a code the catalog lacks, and `nextAction` in words for every code. That is a superset, so removing the narrower helper loses nothing. BG-UI's test ("explains an operation its break-glass grant ended before …", `test/changes/operation-page.test.tsx:429-455`) is present with all four assertions unchanged (text, no "does not know this code", remediation, next step "Create a new plan for this change."), and passes.
- **Assertions changed by the merge** (test diff of `f06ab3ef` against each parent): four `expect` lines differ. None was weakened:
  - The Promotion "failed read, not empty" test now uses a 503 `STORE_UNAVAILABLE` instead of a 403. A 403 is covered by its own test ("tells a person refused the project stream who can promote", `promotion-page.test.tsx:120-122`, round 2 N-03).
  - The Notifications nav requirement test now expects `permission:policy.manage` (round 2 F-9).
  - Two break-glass card texts follow BG-UI's newer wording: "degraded mode was accepted", and "Activated by You" with the id still checked through `title`.

### (2) Deleting `retry-kind.test.ts` drops no needed coverage — CONFIRMED

That test compared the Web's mirrored transient set with the server's rule as text. The mirror itself is gone. The retry is now worded from `MigrationProgress.failureKind`, which the server computes (`application/src/views.ts:1389`: lock timeout → transient, else `failureKindOf(sqlstate)` in `migrations-engine/src/sqlstate.ts:186`). With nothing duplicated, there is nothing to drift. The remaining tests cover each wording: `transient` (`operation-page.test.tsx:664`, `:690-693`), and `environment`, `unknown` and absent (an older server) in "words a retry by the failure kind the server sends, never transient for a server problem" (`:720-748`). `definition` and `data` take the neutral default; they are not named in a test, but they go through the same path as `unknown`. (P3: a one-line case each would pin it.)

### (3) MIG's fields are read as the contract defines them, with one gap

- **`failureKind`**: optional enum of five (`rest/migrations.ts:907`, `:945`). Absent or not worded → neutral text; nothing is invented.
- **`summary.strongestLock`**: object, `null` ("no statement takes a lock") or absent (plans made before). `strongestLockOf` keeps the three states apart (`plan-model.ts`). A malformed object counts as absent rather than guessed. `on` (untrusted in the contract) goes through `UntrustedName`. `onNewTable` gets the note that the lock waits for nobody and does not count.
- **`perMigration[].sizes`**: `{status:'read'}` or `{status:'unknown', reason}`. Unknown reads "Not known (`reason`): a rewrite estimate may be missing, never read it as 'no rewrite'". An absent value shows nothing. That is honest.
- **Step `prepare`**: "Reads the stored bundle and checks the target before the checks run; up.sql never runs here". That matches `reverify.ts:370`, the only operation kind with a step named `prepare` (restore's `prepare` is a restore phase, not an operation step). `stepMeaning` is not keyed by the operation kind (P3).

#### R5-1 (P2) A rollback plan does not show its declared safety — CONFIRMED (code)

- **Where.** `RollbackPlanAnalysisSchema` (`rest/migrations.ts:405-410`) gives a rollback plan its own `safety` (`safe`/`lossy`/`unsafe`, nullable) and `dependents`. `analysisOf` (`apps/web/src/features/plans/plan-model.ts:199-229`) reads `perMigration` and `summary` only. No code in `apps/web` or `packages/ui-data` reads `analysis.safety`; the only `declaredSafety` read is the apply plan's `rollback.available` block.
- **Why it matters.** failure-and-recovery §3: "Safety classes shown to approvers"; a lossy or unsafe rollback is the reason the plan is critical. "Reads a rollback plan like an apply plan" now draws the statements, drops and locks, but an approver does not see whether the rollback loses data written since apply. Only the raw "Technical details" show it.
- **Fix.** Read `analysis.safety` (and `dependents`) for `migration.rollback` plans. Show it at the top of the analysis with the §3 meaning (the same three texts as `rollbackDraft.safety.*`), and "not declared" for `null`. Add a page test for `lossy`.

#### R5-2 (P3) A rollback plan prints "(agreement not known)"

- **Where.** `migrationAnalysisOf` (`plan-model.ts:130-140`) derives `disagree` from `compatibility.agreement`. A rollback's per-migration compatibility has `declared` and `observed` only ("there is no agreement", contract comment at `rest/migrations.ts:374-379`), so `disagree` is `null`, and `plan-analysis-block.tsx:405-407` prints "(agreement not known)". That suggests a fact the server failed to send, when the concept does not apply.
- **Fix.** For `migration.rollback`, leave the agreement clause out, or mark it "not applicable".

### (4) Honest copy — holds

Nothing claims a verification that did not run: the apply/verify indicators still say "not run" when nothing was applied (APR and WEB-1 parts both kept). The `prepare` text says up.sql never runs. The retry text claims "transient" only when the server says so. The verify-mode prefill (`1d490af4`) takes the role, search path and timeouts from the plan that applied the migration (`applied-execution.ts`) and shows them read-only. When that plan cannot be read, or does not name them unambiguously, it stores nothing and says why. That closes my round-4 P3 and fails closed.

### Commands run (round 5, at `c0082e8d`)

| Command | Result |
|---|---|
| `bun run --cwd apps/web typecheck` | pass |
| `bun run check` (Biome, 2702 files) | pass |
| `bun run boundaries` | holds (44 components) |
| `bun run ui-safety` / `third-party` | hold (1191 files, 1 exception / 171 files) |
| `vitest run`, `packages/ui-data` | 41 files, 781 tests, pass |
| `vitest run`, `packages/ui-patterns` | 95 files, 1164 tests, pass |
| `vitest run`, full `apps/web` | 197 files, 2828 tests, pass |
| `bun run test:e2e` | 10 files, 53 tests, pass; entry 228.4 of 260 kB |

## Round 6: `afdfea6c` (the fix of R5-1 and R5-2)

| | |
|---|---|
| Reviewed | `afdfea6c` only, one commit on `c0082e8d` (6 files, +216/−2) |
| Date | 2026-12-07 |

### Verdict (round 6)

**MERGE.** R5-1 and R5-2 are fixed, and the tests prove it. One P3 note,
not a merge condition.

### R5-1: the safety class and dependents are read as the contract defines them — fixed

- `analysisOf` reads `analysis.safety` and `analysis.dependents` only for `plan.kind === 'migration.rollback'` (`plan-model.ts`). `RollbackPlanAnalysisSchema` defines `safety: RollbackSafetySchema.nullable()` (the enum `safe`/`lossy`/`unsafe`, `manifest/migration.ts:91`) and `dependents: int ≥ 0`.
- **`null` safety** → "Not declared by the bundle". That is correct, because the manifest's `rollback.safety` is optional (`manifest/migration.ts:151`).
- **The three classes** → the §3 meanings for approvers. An unknown word from a newer server is shown as itself (`Marked`), never mapped to a known class.
- **Dependents** → "None: no applied migration depends on this one", "N applied migrations depend on this one", or `NotKnown` when the number is missing.
- **Placement.** The facts appear above the analysis only on rollback plans; a test pins "no rollback facts on a plan that is not a rollback".

### R5-2: the agreement line is gone only for rollbacks — fixed

The rollback's migrations get `agreementApplies: false`, and the block then
says nothing about agreement. For every other kind the field is absent and
"(agreement not known)" stays, pinned by the same test
(`plan-analysis-block.test.tsx:320-336`).

### The tests fail without the fix — CONFIRMED

With the three source files reset to `c0082e8d` (tests kept at `afdfea6c`):

- `apps/web/test/plans/plan-model.test.ts`: 2 of 16 fail (the new "declared safety and dependents, drops its agreement" and the updated rollback reading).
- `packages/ui-data/test/plan/plan-analysis-block.test.tsx`: 5 of 15 fail (safety `safe`/`lossy`/`unsafe`, dependents, no agreement).

The negative test ("no rollback facts on a plan that is not a rollback")
passes either way, as a guard should. With the fix restored, all pass.

### R6-1 (P3) "Not declared" also covers a field the server did not send

`str(analysis['safety'])` turns an absent field into `null`, and the page then
reads "Not declared by the bundle". `RollbackPlanAnalysisSchema` arrived with
MIG round 2 (`d130cb89`), so a rollback plan made by an older server would
claim the bundle declared nothing. Plans expire quickly, so this only affects
historical plan pages. A three-state read (absent → `NotKnown`) would match how
the page already treats `strongestLock` and `sizes`.

### Commands run (round 6, at `afdfea6c`)

| Command | Result |
|---|---|
| `bun run --cwd apps/web typecheck` | pass |
| The two test files with the source reset to `c0082e8d` | 2 + 5 fail, as expected |
| `vitest run`, `packages/ui-data` | 41 files, 787 tests, pass |
| `vitest run`, `packages/ui-patterns` | 95 files, 1164 tests, pass |
| `vitest run`, full `apps/web` | 197 files, 2829 tests, pass |
