# Web App UX discovery (maturation initiative)

Status: discovery, analysis only. Nothing in code or existing docs was changed.
Date: 2026-12-05. Scope: `apps/web`, `packages/ui`, `packages/ui-patterns`, against
`packages/contracts/src/rest/routes.ts` and `actions.ts`. Paths are relative to the
repository root unless they start with `src/` (that is `apps/web/src/`).
Marks: [OBSERVED] verified in code today, [INFERRED] reasoned from code, not run in a browser.
No browser was started; no host was contacted.

## 0. Summary

1. The IA is sound and data-driven (`src/shell/navigation.ts`), but **only three resource
   families have real detail pages with their own URL** (target, server/cluster/node, plan/operation).
   Everything under Access and Settings (products, projects, environments, people, service accounts,
   OAuth clients, policies, break-glass) is a list with inline cards or an inline edit toggle and no
   deep link, no URL state (no `validateSearch` in any `access/*`, `settings/*`, `infrastructure/*`
   route).
2. **Lifecycle coverage is uneven.** Server and cluster removal is the reference (preflight with
   blockers, links, resolution order). Every other removal (target decommission, endpoint, database
   record, node, identity erasure, OAuth client, API key, grant) is a bare confirm dialog with no
   dependency read. Product, project and environment have no retire at all (backend also has none).
   Backup repository retire, ownership change and offline-key attestation exist in the backend and
   have no Web entry. Execution roles have no Web entry (backend has five operations).
3. **Create forms are always-visible sections at the bottom of list pages** (products, projects,
   environments, servers, clusters) and a separate page for targets: four different create
   patterns (inline bottom form, sheet, `FormDialog`, page). The Studio-like pattern (primary button
   top right opening a sheet or dialog) is used only for Connect and the wave 9 backup actions.
4. **Visual noise is systemic, not incidental**: 104 `border`-wrapped blocks, 82 badge/chip
   instances (51 `TierChip`, 31 `Badge`), a 9 px uppercase bordered `Badge` base style, a hand-rolled
   `RetiredBadge`, middots as separators in 5 places, and explanatory `Card`s around single sentences.
5. Test baseline: 169 files and 2513 tests, all green (section 6); a full run takes about 17 minutes.

## 1. Information architecture

### 1.1 Router and shell [OBSERVED]
- TanStack Router with file routes; generated tree `src/routeTree.gen.ts`; router factory
  `src/app/router.ts`. Layouts: `routes/__root.tsx`, `_session.tsx` (credentials, step-up, OAuth
  consent/device: signed-in but interstitial), `_app.tsx` (shell). Public: `login`, `setup`,
  `recover`, `invite`, `oauth/error`.
- Shell: icon rail + section menu + header with breadcrumb path (`src/shell/app-shell.tsx:78-260`,
  `rail.tsx`, `app-header.tsx`, `levels.ts`). Three levels: fleet, target (`/t/...`), account
  (`/account/*`). Rail sections (`src/shell/navigation.ts:56-125`): Overview, Projects, Databases,
  Changes, Infrastructure, Backups, Access, Audit, Settings (blocks 1 to 4). Page list `GLOBAL_NAV`
  at `navigation.ts:140-352`; target sections `TARGET_NAV` at `navigation.ts:~370`.
- Skip link (`app-shell.tsx:166`), `<main>` landmark (`:141`), `aria-current` on rail and section
  menu (`rail.tsx:132,142,189`), mobile uses a sheet via `SidebarTrigger` (`app-header.tsx:39`).

### 1.2 Route inventory (grouped)
| Area | Routes |
|---|---|
| Fleet | `/`, `/findings`, `/projects`, `/p/$product/$project`, `/targets`, `/targets/register`, `/connect` |
| Target (`/t/$product/$project/$environment`) | index, `schema`, `schema/$kind`, `sql`, `migrations`, `compare`, `drift`, `connections`, `locks`, `performance`, `advisors`, `findings`, `activity`, `backups`, `configuration` |
| Changes | `/changes`, `/changes/plans`, `/changes/plans/$planId`, `/changes/operations`, `/changes/operations/$operationId`, `/changes/promotion`, `/approvals` |
| Infrastructure | `/infrastructure/{servers,clusters,nodes}` each with `$id` detail; `/infrastructure/certificates`; no index page content beyond redirect |
| Backups | `/backups` (fleet) and per-target `backups` |
| Access | `/access/{people,roles,service-accounts,oauth-clients,connected-apps}`; `/admin/clients`, `/admin/service-accounts` (legacy aliases) |
| Audit | `/audit` |
| Settings | `/settings/{products,projects,environments,policies,notifications,installation,break-glass}` |
| Account | `/account` (index, preferences, security, activity, applications) |
| Session | `/credentials`, `/step-up`, `/oauth/consent`, `/oauth/device` |

### 1.3 Resource hierarchy as reachable in the UI
- Installation -> products -> projects -> environments -> targets: **the hierarchy exists in the
  data and in the path (`/t/<product>/<project>/<env>`), but products/projects/environments are
  managed on three separate flat Settings pages**, not as a tree. `/projects` and `/p/$product/$project`
  are read portfolios; the project page links to `/settings/projects` for management
  (`src/features/projects/projects-page.tsx:109`) and has no edit, no environment add, no
  lifecycle action itself. There is no product page at all.
- Infrastructure: servers -> clusters -> databases -> nodes exist as pages and cross-link
  (`server-detail.tsx` lists nodes and clusters; `cluster-detail.tsx` lists placements, endpoints,
  roles, credentials). A cluster's "registered databases" are a section of the cluster page, not a
  list of their own; the link to the target (`Databases`) is via the placements table.
- Servers, clusters, nodes pages are single-page reads capped at 200 items with a "more exist"
  notice and no Load more, no search, no filter (`src/features/infrastructure/servers-page.tsx:53-56`,
  `clusters-page.tsx:39`, `nodes-page.tsx:38`; U4 #33 is **still open**).

### 1.4 Deep links and URL state [OBSERVED]
- Search schemas exist (`validateSearch`) on 14 routes: audit, targets, projects, changes
  plans/operations/promotion, findings, backups, connect, and the target pages schema `$kind`,
  migrations, compare, findings, connections. They are the good pattern.
- **No URL state** for: people filter (`useState` text and state, `src/features/access/people-page.tsx:76-77`),
  service-account/API-key filter (`api-keys-overview.tsx:75`), OAuth client state filter
  (`oauth-clients-page.tsx:74`), break-glass filter (`break-glass-page.tsx:68`), every infrastructure
  list, every Settings list.
- **No deep link to a single person, service account, OAuth client, policy, product, project or
  environment.** The audit, approvals and plan pages cannot link "the actor" or "the client" to a
  place where it is managed.
- Detail pages with stable URLs: target, server, cluster, node, plan, operation, project home.

## 2. Lifecycle matrix (verified against code)

Legend: C create, V view/detail page, E edit, D disable/suspend, R remove/retire/revoke,
Re restore/enable. "Web" = what a person can do in the Web App today. "BE" = what the backend
(REST route + action) offers beyond the Web. `-` = not applicable by design; `none` = neither exists.
Verification method: every `operationId` of `rest/routes.ts` was grepped against `src/` (non-test).
These 32 operations have **no caller in the Web App**: `getProduct`, `getProject`, `planRevisionPurge`,
`updateMyProfile`/`setMyAvatar`/`deleteMyAvatar` (used by raw path in `account/profile-model.ts:44-45`,
so not a gap), `getIdentity`, `getIdentityAvatar`, `getRole`, `getOAuthClient`, `getServiceAccount`,
`getProjectExecutionRoles`, `planExecutionRoleBindings`, `planExecutionRoleException`,
`planExecutionRoleExceptionRevocation`, `planClusterMemoryLimit`, `planClusterAgentAdoption`,
`ingestBundles`, `checkScratchTarget(ForFiles)`, `verifyMigration`, `planMigrationRollback`,
`planMigrationResume`, `activateBreakGlass`, `planImportAnalysis`, `planLedgerReconcile`,
`requestStepUp`, `planBackupRepositoryOwnership`, `planBackupRepositoryRetirement`,
`planBackupRepositoryOfflineKeyAttestation`, `getFindingSummary`.

| Resource | C | V | E | D | R | Re | Notes and gaps |
|---|---|---|---|---|---|---|---|
| Product | Web (`settings/products-page.tsx:132`) | list only (no page, `getProduct` unused) | none (EXG01 by design) | none | none | none | BE: no retire action exists. Needs ADR and backend if wanted. |
| Project | Web (`settings/projects-page.tsx:431`) | portfolio + home page | Web (`:278`, inline toggle `:134`) | none | none | none | BE has no retire; project home has no manage entry. |
| Environment | Web (`settings/environments-page.tsx:295`) | via project/targets | Web (`:308`, toggle `:185`) | none | none | none | BE: no retire. Environment state is shown (`target/context-bar.tsx:291`) but not changeable except via `planEnvironmentChange`. |
| Target | Web register page (`targets/register-page.tsx`) | Web | settings only (configuration page) | Web suspend/resume (`configuration/lifecycle-section.tsx:92-94`) | Web decommission (typed path, `:143`) | Web resume | Move/restore/recreate not built (schema only). No dependency read before decommission. |
| Server | Web inline form (`servers-page.tsx:165`) | Web | none (EXG06) | - | Web retire (preflight, `retirement.tsx:101`) | - | Reference implementation of dependency handling. No rename. |
| Cluster | Web inline register (`register-cluster.tsx`), confirm, declared tier | Web | tier only (`cluster-detail.tsx`); `planClusterMemoryLimit` and `planClusterAgentAdoption` have **no Web entry** | - | Web retire (preflight) | - | Rename and CA change: none in BE. |
| Registered database | Web (`database-registration.tsx`) | in cluster page | - | - | Web "Retire record" (`retirement.tsx`, `planDatabaseRetirement`) | - | Listed only as a section of the cluster page. |
| Endpoint | Web (`endpoint-actions.tsx`) | in cluster page | none by design | - | Web retire (`:129`, confirm + reason, no preflight) | - | - |
| Node agent | Web enroll (`infrastructure/enrollment.tsx`) | Web | Web config update (`node-detail.tsx`) | - | Web revoke, decommission (`:420,438`, `planNodeDecommissioning` `:450`) | - | Dependencies of decommission (running jobs, which cluster roles) not previewed. |
| Enrollment token | with enroll; reveal | in enrollment section | - | - | expires only | - | BE: no revoke action (`actions.ts` has none). Gap in BE. |
| Credential | Web submit (`credentials/`), rotate (`rotate-credential.tsx`) | metadata | - | - | implicit | - | - |
| Role verifier | Web submit (`cluster-roles.tsx`) | Web | - | - | implicit | - | - |
| Execution roles | **none in Web** | none | none | - | none | - | BE: `getProjectExecutionRoles`, `planExecutionRoleBindings`, `planExecutionRoleException`, `...Revocation`. Highest-value missing Web entry (CLI only). U5 confirmed. |
| Identity (person) | Web invite, reissue | list cards (no detail page) | own profile only (`account/profile-section.tsx`) | Web disable (`person-card.tsx:302`) | Web erasure plan (`:344`) | Web enable (`:318`) | Erasure is a plain `ConfirmDialog` (`:333`), not typed, no impact preview. |
| Role / binding | Web (`binding-form.tsx`) | Web roles page | - | - | Web removal plan (`person-card.tsx`) | - | Roles page binding read is cut (U4 #2 fixed with notice; `role` filter on `listRoleBindings` absent, `routes.ts:1365-1375` only `identity`, `state`). |
| Service account | Web (`service-create-form.tsx`) | cards | public keys (`public-keys-form.tsx`) | Web disable/enable | Web erasure | Web enable | No detail page; `getServiceAccount` unused. |
| API key | Web (`service-account-card.tsx`) | in overview | - | - | Web revoke | - | One-time secret handled (`api-key-secret.tsx`). |
| OAuth client | Web CIMD register (`cimd-form.tsx`), approve/reject | cards | refresh metadata | Web disable (`client-card.tsx:402`) | - | **none** (no enable route in BE either) | A disabled client is final; UI does not say that or what happens to its grants. |
| Connected app (grant) | via consent | Web | - | - | Web revoke (own and admin) | - | Person filter not in URL (U4 #7). |
| Policy | - | Web (`settings/policies-page.tsx`) | Web plan (`planPolicySettings`) | - | - | - | Per-target select cut at 200 (U4 #9 fixed). |
| Saved query | Web (`sql/side-panel.tsx`) | Web | Web rename (`saved-menu.tsx:194`) | - | Web delete | - | U5 says edit yes; verified. |
| Migration | Web plan (`plan-bundles.tsx`), baseline, import | Web | - | - | rollback, resume, verify: **no Web caller** (`planMigrationRollback`, `planMigrationResume`, `verifyMigration`, `planLedgerReconcile`, `planImportAnalysis`) | - | Bundle sheet only displays digests (`migrations/bundle-sheet.tsx:279-282`). |
| Plan / operation | - | Web | - | - | Web withdraw, cancel, retry verify, force release | - | - |
| Approval | - | Web queue (`approvals/`) | - | - | approve, reject (`plans/decision-actions.tsx`) | - | - |
| Backup repository | Web adopt (`wave9/repositories.tsx`) | Web table | none | - | **no Web entry** (`planBackupRepositoryRetirement`, `...Ownership`, `...OfflineKeyAttestation` unused) | - | Retired state is filtered in selects but cannot be reached from the UI. |
| Backup run / restore / drill | Web (`wave9/backup-actions.tsx`) | Web | - | - | restore discard (Web) | - | - |
| Break-glass grant | **blocked**: `activateBreakGlass` unused (OD-21: no notification channel) | Web list (`settings/break-glass-page.tsx`) | - | - | review after end (Web) | - | Activation card renders `NotAvailableYetState` (`:81`). |
| Notifications | - | placeholder page (`settings/notifications-page.tsx:17`) | - | - | - | - | Nav item with a "not available yet" body; see P2-9. |

U5 verdict: the table in `PRE-WAVE-11-REVIEW.md` is **accurate for the registry rows** and slightly
outdated for these: saved-query edit exists; "Web entry for removal" of execution roles is correct
(still absent); backup repositories are listed there as "Wave 9" but the backend retire, ownership
and attestation plans now exist (`routes.ts:2746-2780`) while the Web has none; `listClusterBackups`
and the other "five routes served as 404" were not re-verified here.

## 3. Dependency handling per removal

| Action | Dependency read before action? | When blocked by a dependency | Quality |
|---|---|---|---|
| Server retire | yes, `getServerRetirement` (`retirement.tsx:168-215`) | disabled "Plan removal" with bottom-up blocker groups, each a link, hint text, "what is retired with it", providers state | Reference. |
| Cluster retire | yes, `getClusterRetirement` | same component | Reference. |
| Database record retire | partly: the cluster preflight lists registered databases; the per-database button depends on "no current placement" | server refusal text | Good, link to placements table. |
| Target decommission | **no** (no preflight route exists) | server refusal shown as message + code in the dialog (`plans/failure.ts:15-45`) | Opaque for dependents (open plans, backups, other environments promoted from it). |
| Target suspend/resume | no | same | Acceptable (reversible). |
| Endpoint retire | no | same; warning dialog with two ticks (`endpoint-actions.tsx:166-185`) | Last-active-endpoint consequence is a checkbox sentence, not computed. |
| Node revoke / decommission | no | same | Does not say which jobs, clusters or roles depend on the node. |
| Identity disable / erasure | no | same; plain confirm | A person who is the last owner, or holds API keys and grants, is not told. |
| Service account erasure | no | same | Keys and grants not listed. |
| OAuth client disable | no | same | Does not show how many grants and sessions it ends. |
| API key / grant revoke | no | immediate plan or action | Fine. |
| Role binding removal | no | plan | "Last admin" case not previewed. |
| Backup repository retire | **not in Web** | - | Gap. |
| Product / project / environment retire | not in BE | - | Needs decision (OD) and a retirement preflight modeled on `RetirementPreflight`. |

Mechanism facts: `ApiError.details` is kept (`src/lib/api/errors.ts:30-50`) but **no page renders it**
except the SQL page (`features/sql/sql-page.tsx:363`); `actionError` passes the server catalog message
and code through (`features/plans/failure.ts`). So any structured conflict a backend adds
(`details` with blockers) is invisible in every dialog today. The reusable asset is
`RetirementPreflight` with `RetirementGroup` kinds in `@exponetdb/sdk/operations`, and the group
renderer in `retirement.tsx:160-475`.

## 4. Consistency audit

### 4.1 Create patterns (four variants) [OBSERVED]
- Inline section at the page bottom: products (`products-page.tsx:104-110`), projects, environments
  (`environments-page.tsx:254`), servers (`servers-page.tsx:165`, below the list as `InfraSection
  server-register`), clusters (`clusters-page.tsx:53`). On a long list the form is below the fold,
  and the page has no primary action in the header.
- Separate page: targets (`/targets/register`, six cards, `register-page.tsx`).
- Sheet: Connect (`connect/target-connect-sheet.tsx`), bundle view (`migrations/bundle-sheet.tsx`).
  Only two sheets in the whole app.
- Dialog with form: wave 9 `FormDialog` (`wave9/form-dialog.tsx`), 32 files use a confirm/dialog.
Recommendation: one rule. "New X" primary button in the page header; sheet for creation and
editing of a resource with more than three fields; dialog for confirmations only.

### 4.2 Edit pattern
Projects and environments use an inline toggle that expands a form inside the row
(`projects-page.tsx:134,157,174`, `environments-page.tsx:185,217`). Products cannot be edited.
People, service accounts and clients expand cards in place (`person-card.tsx` 349 lines,
`service-account-card.tsx` 489, `client-card.tsx` 421). There is no "detail page" level for
Access/Settings resources, so there is nothing to link to (see 1.4).

### 4.3 Detail page structure
- Infrastructure: `InfraPage` with header + stack of `InfraSection`s (`infrastructure/parts.tsx`).
  Cluster detail has **nine** stacked sections (`cluster-detail.tsx:105-280`: overview, bootstrap,
  confirm, tier, placements, endpoints, roles, credentials, retire). No tabs, no
  section anchor menu; "Remove from ExponetDB" is the last block of a long scroll.
- Target pages: layout + context bar + section pages (consistent, has a rail).
- Settings pages: `SettingsFrame` (`settings/settings-frame.tsx`). Different frame from `InfraPage`
  and `PageContainer` pages (project home). Three header/frames for similar list-and-form pages.
- Plans/operations: own structure with `PlanHeading` and a production frame.

### 4.4 Tables and lists
- Good: every `Table` carries `TableCaption sr-only` and `scope="col"` in the checked files
  (`servers-page.tsx:106-115`, `products-page.tsx:78-83`); `ListView`/`ReadableView` gives truthful
  loading/failed/empty/partial states everywhere I read.
- Paging: three mechanisms. "Load more" (`access/people-keys.ts:66`, `access/keys.ts:43`,
  18 files), a "more exist" notice with no action (infrastructure, settings, products
  `settings/products-page.tsx:33-35`), and cursor paging in audit. Same list type, different behavior.
- Search/filter: targets, audit, plans, operations have URL-backed filters. People has client-side
  text search over the first 200 identities (U4 #6 **still open**: `listIdentities` accepts only
  `state` + page, `routes.ts:1247-1255`). OAuth clients: no name search (`routes.ts:1553`: `state`
  only; U4 #8 open). `listServers`, `listClusters`, `listNodes` accept paging only
  (`routes.ts:991-1070`): any search needs a backend `q`.
- Row actions: only the targets list has a row action menu (`targets/targets-page.tsx:639-728`,
  `DropdownMenu`). Servers, clusters, nodes, people, clients show text-link-style actions or none.
- Sorting: no sortable column headers except the schema browse panel (`schema/browse-panel.tsx`).

### 4.5 Badges and hairlines
- `Badge` base is 9 px uppercase with a border for every variant (`packages/ui/src/badge.tsx:8-15`):
  small and bordered, below comfortable reading size (WCAG not violated by size alone, but weak).
- 82 chip/badge usages: 51 `TierChip`, 31 `Badge`, 7 `HealthChip`; concentrated in
  `wave9/performance-page.tsx` (5), `settings/policies-page.tsx` (5), `consent/consent-form.tsx` (4),
  `plans/plan-heading.tsx`, `access/person-card.tsx`, `access/api-keys-overview.tsx` (3 each).
- `RetiredBadge` is hand-built `rounded-md border border-strong` (`retirement.tsx:32-41`), a
  different shape from `Badge` and `StateBadge`: three badge dialects.
- Tier appears twice per row in several lists: a "Tier" column plus the chip (`servers-page.tsx:113,147`),
  while the design doc says no block repeats a chip (`exponetdb-docs/11-ui/design-system.md:193-199`).
- Hairlines: 131 `border` utility uses, 104 `rounded-md border` wrappers in features; 64 files have
  `border border-default|strong`. Section blocks such as the lifecycle plan
  (`configuration/lifecycle-section.tsx:~190`: `rounded-md border border-default p-card`),
  `Effects` card in `retirement.tsx:132-148`, and `Retired` message (`:152-158`) box a single
  sentence. The design doc itself says surface tone should do the separating
  (`design-system.md:130`), which is not applied in these blocks.
- Middot separators: 5 in `features`/`shell` (e.g. `servers-page.tsx:87`), plus document titles
  (`app/title.ts`).

### 4.6 Text links inside cards
- Whole-card links exist and are the model: `fleet/kpi-cards.tsx`, `LinkCard` (34 uses).
- Remaining cards that contain separate text links instead of being interactive: `targets/register-page.tsx`
  (6 cards, 4 links), `targets/targets-page.tsx` (grid view cards with 6 links), `changes/changes-page.tsx`,
  `wave9/fleet-backup-health.tsx`, `infrastructure/retirement.tsx` (blocker rows link out per item,
  acceptable as list rows). `projects/projects-page.tsx:109` links to `/settings/projects` as a stray
  text link in a header.

### 4.7 Empty / loading / error / success states
- Consistent via `StateMessage`, `ReadableView`, `NotAvailableYetState`, `NotPermittedState`
  (`packages/ui-patterns/src/states`), `StatusLines` for success lines on Access/Settings
  (`access/status.tsx`). Strength of the app. Weaknesses:
  - Success feedback differs: Access/Settings use inline `StatusLine`; plan creations navigate to the
    plan page; toasts are used rarely (`packages/ui/src/toast.tsx` exists). A person disabling a
    client gets an inline line that can sit far from the button on a long page.
  - Placeholder surfaces: `/settings/notifications` is a nav item whose entire body is
    "not available yet" (`settings/notifications-page.tsx:17`), the break-glass activation card
    likewise (`break-glass-page.tsx:81`), target sections gated by `wave9` render the same
    (`target/content-wrapper.tsx:159,167`). These read as unfinished product.
  - Empty states offer no primary action in most lists (products, servers, clusters show text only;
    the create form is somewhere below).

### 4.8 Dialogs vs sheets
Confirmations use `ConfirmDialog`, `WarningConfirmDialog` (ticks), `TypedConfirmDialog`
(packages/ui-patterns/src/confirmations). The ladder is documented and respected for server, cluster,
target decommission, endpoint. Not respected for: identity erasure and service-account erasure
(plain `ConfirmDialog`, `person-card.tsx:333`) although they are "critical" plans.

### 4.9 Accessibility
Good: skip link, landmarks, `aria-current`, 176 `aria-label` uses, captions and `scope="col"`,
`role="alert"` on form failures (`endpoint-actions.tsx:106`), status roles
(`retirement.tsx:~187`), color never the only signal for state (words in badges), no click handlers on
`div`s (U4 note). Weak: only 3 `focus-visible` in feature files (relies on component defaults;
unverified), 9 px badges, `tabIndex={-1}` used for programmatic focus in a few places without a
documented focus policy, expanding cards on Access without an obvious disclosure semantics
[INFERRED], form errors rely on `aria-describedby` in some forms and on `Field` in others.
No automated a11y test (axe) found in `apps/web/test`.

### 4.10 Responsive
Shell is responsive (`md:` breakpoint, mobile sheet, resizable section menu `app-shell.tsx:197-256`).
In pages: 98 responsive class uses over the whole feature tree, mostly `sm:` grid splits; tables
scroll inside their area. Target header hides the path step on small screens (`app-header.tsx:55`).
Audit detail below `xl` is an open P2 (U4 #31). Nothing was visually verified.

## 5. U4 open items re-checked (code state 2026-12-05)

Fixed (confirmed by code): #1 audit cursor, #2 binding cut notice, #3 ledger paging, #5 migration
views, #7 grants Load more, #9 policy target select, #10/47 stat cards, #100 expandable.

Still open [OBSERVED]:
| U4 # | Status today | Evidence |
|---|---|---|
| 6 people `q`/`kind` | open | `routes.ts:1247-1255` accepts `state` only; client search over first 200 (`people-page.tsx:61-85`) |
| 8 OAuth clients name search | open | `routes.ts:1553-1555` `state` only |
| 2b roles page exact read | open | `routes.ts:1368-1372` has no `role` filter |
| 4 / 46 `/changes/promotion` renders up to 1,000 timeline rows | not rechecked in detail; promotion route still exists (`routes/_app/changes/promotion.tsx`) | |
| 33, 34 infrastructure lists without Load more | open | `servers-page.tsx:53-56`, `clusters-page.tsx:37-40`, `nodes-page.tsx:36-39` |
| 35 infrastructure name links | partly (`ObjectLink` exists in `parts.tsx`) | |
| filters in `useState` | open on people, API keys, OAuth clients, break-glass | see 1.4 |
| 52-114 P3 polish (pager counts, enum labels, focus moves) | open | `lib/ui/pager-text.ts` exists but infra/settings use fixed "more exist" text |
| `listServers`/`listClusters`/`listNodes` q | backend absent | `routes.ts:991-1070` |
| `listOperations` `target` filter (#45) | present now | `routes.ts:790-799` has `target` |
| REST `reason` dropped by `planDatabaseRetirement` and `planEndpointRetirement` handlers (U5 defect) | not rechecked; UI sends a reason (`endpoint-actions.tsx:130-143`) so a dropped reason would be silent | verify in `packages/rest` |

## 6. Test baseline
`cd apps/web && bunx vitest run` (2026-12-05): **169 test files passed (169), 2513 tests passed (2513), 0 failed, 0 skipped.**
Duration about 1,038 s on this machine (import 40 percent of tracked time; vitest suggests `isolate: false`
could save about 400 s). The first run with `| tail -30` and a 500 s timeout was cut off by the timeout,
so a full run needs more than 500 s. Noisy but harmless stderr: jsdom "Not implemented: scrollTo /
navigation", and `<search>` unrecognized tag. No a11y (axe) suite exists in `apps/web/test`.

## 7. Prioritized improvements

Each item: files to change; backend need (B = new read/action/filter required, none = UI only).

### P1 (trust and completeness; do first)

P1-1. **Generic dependency/impact preview for every removal.** Generalize `RetirementSection`
(`src/features/infrastructure/retirement.tsx`) into a shared `ImpactPreflight` pattern in
`packages/ui-patterns` (groups, ordered blockers, link per item, "what stays", disabled action with
reason) and use it for target decommission, node revoke/decommission, endpoint retire, identity and
service-account erasure, OAuth client disable, repository retire.
Files: new `packages/ui-patterns/src/preflight/*`, then `configuration/lifecycle-section.tsx`,
`infrastructure/node-detail.tsx`, `infrastructure/endpoint-actions.tsx`, `access/person-card.tsx`,
`access/service-account-card.tsx`, `access/client-card.tsx`.
Backend: **B** per kind: `GET .../decommission-preflight` (target), node, identity (keys, grants,
last-owner), client (grant count). Contracts-first (`routes.ts`, `actions.ts`).
Interim UI-only step: render `ApiError.details` blockers when a refusal carries them
(`src/lib/api/errors.ts`, `features/plans/failure.ts`, dialogs); needs the backend to emit
structured `details` (check `packages/contracts/src/problem.ts`).

P1-2. **Execution roles Web page** (project-level; per environment bindings and exceptions with
revoke). Files: new `src/features/projects/execution-roles-*.tsx`, route under
`/p/$product/$project/execution-roles` or a tab, `getProjectExecutionRoles`, `planExecutionRoleBindings`,
`planExecutionRoleException`, `planExecutionRoleExceptionRevocation`. Backend: none (routes exist).

P1-3. **Backup repository lifecycle in the Web**: retire, change ownership, offline-key attestation.
Files: `src/features/wave9/repositories.tsx`, `wave9/backup-actions.tsx`, `wave9/model.ts`.
Backend: none (`planBackupRepositoryRetirement`, `...Ownership`, `...OfflineKeyAttestation`,
`routes.ts:2746-2780`); preflight (open runs, policies referencing the repository) is **B** but the
action can ship first with the server refusal visible.

P1-4. **One create/edit pattern.** Page header with a primary "New ..." button opening a sheet (edit
opens the same sheet); remove bottom-of-page forms on products, projects, environments, servers,
clusters. Add the primary action to each empty state. Files: `settings/{products,projects,environments}-page.tsx`,
`infrastructure/{servers,clusters}-page.tsx`, `register-cluster.tsx`, shared `ResourceSheet` in
`packages/ui-patterns` (builds on `packages/ui/src/sheet.tsx`). Backend: none.

P1-5. **Resource detail pages for Access and Settings** (person, service account, OAuth client,
product, project, environment, policy) with a URL, so that audit, approvals and plans can link to
them and lifecycle actions live in one "Danger / Lifecycle" block. Start with person, service
account, client (largest cards: `access/person-card.tsx`, `service-account-card.tsx`,
`client-card.tsx`) and project (extend `projects/project-page.tsx` with Edit and a manage menu).
Files: new routes `routes/_app/access/people/$identityId.tsx` etc., use `getIdentity`, `getOAuthClient`,
`getServiceAccount`, `getProduct`, `getProject` (all exist, all unused). Backend: none.

P1-6. **Fix inconsistent confirmation rung.** Erasure plans (identity, service account) are
critical but use plain `ConfirmDialog`; use `TypedConfirmDialog` with the name and show what the
erasure removes. Files: `access/person-card.tsx:333`, `access/service-account-card.tsx`. Backend: none.

### P2 (consistency and scale)

P2-1. **Badge and chip diet.** Define a rule: one state indicator per object per view; tier shown once
(chip in header or a column, not both); retired/disabled objects dimmed with a word, no border.
Replace `RetiredBadge` with `StateBadge`; raise `Badge` base size to 11-12 px, sentence case, no border
for `default`. Files: `packages/ui/src/badge.tsx:8-15`, `packages/ui-patterns/src/badges/*`,
`infrastructure/retirement.tsx:32`, `infrastructure/servers-page.tsx:113,147`,
`wave9/performance-page.tsx`, `settings/policies-page.tsx`, `access/*`. Backend: none.
Note: `badge.tsx` is a Supabase-derived file (register row `third-party-register.md:110`): record the
modification in the register.

P2-2. **Hairline diet.** Replace single-sentence boxed blocks by plain text or tone surface:
`configuration/lifecycle-section.tsx` (`section ... border border-default p-card`),
`retirement.tsx` `Effects` and `Retired`, `projects` and `settings` forms. Keep borders only on
tables and inputs. Add a lint-like test in `apps/web/test` for `rounded-md border` count ratchet.
Backend: none.

P2-3. **Server-side `q` on lists, then search UI**: `listIdentities` (`q`, `kind`), `listOAuthClients`
(`q`), `listServers`, `listClusters`, `listNodes` (`q`), `listRoleBindings` (`role`), `listTargets` (`q`).
Files: `packages/contracts/src/rest/routes.ts`, handlers, then `access/people-keys.ts`,
`access/keys.ts`, `infrastructure/keys.ts`, pages. Backend: **B**.

P2-4. **One paging component**: replace the "more exist" notice on infra and settings lists with
the Load more used on Access (`access/paged-list.ts`, `lib/ui/pager-text.ts`). Files:
`infrastructure/keys.ts` (infinite queries), `servers/clusters/nodes-page.tsx`,
`settings/*-page.tsx`. Backend: none (cursor exists).

P2-5. **URL state for every filter** (people, API keys, OAuth clients, break-glass, infra lists after
P2-3) via `validateSearch` as in `routes/_app/audit.tsx:7`. Files: routes under `access/`, `settings/`,
`infrastructure/`. Backend: none.

P2-6. **Row action menu pattern** (kebab `DropdownMenu`) on servers, clusters, nodes, people, clients,
keys, repositories, following `targets/targets-page.tsx:639`. Includes lifecycle entries
(Disable, Remove) so removal is discoverable from lists. Files: `packages/ui-patterns` shared
`RowActions`, each list. Backend: none.

P2-7. **Cluster page restructure**: header with the state and a "..." menu (Retire), anchored section
nav or tabs (Overview, Databases, Endpoints, Access (roles and credentials), Backups, History) instead
of ten stacked sections. Files: `infrastructure/cluster-detail.tsx`, `parts.tsx`. Backend: none.

P2-8. **Unify page frames**: `SettingsFrame`, `InfraPage`, project `PageContainer` into one
`ResourcePage` (title, status, primary action, secondary menu). Files: `settings/settings-frame.tsx`,
`infrastructure/parts.tsx:InfraPage`, `projects/*`. Backend: none.

P2-9. **Remove or finish placeholders**: hide `Notifications` from the Settings menu until OD-21 is
decided (keep the route for deep links), same for break-glass activation card; collapse `wave9`-gated
target sections out of the rail when not available instead of rendering a "not available" page.
Files: `shell/navigation.ts:315-322`, `settings/notifications-page.tsx`, `target/content-wrapper.tsx`.
Backend: none.

P2-10. **Client-state-last-owner and similar safety previews** for role binding removal and disable
(P1-1 family). Backend **B**.

P2-11. **Disabled OAuth client semantics**: say it is final (no enable route) and show grant impact; or
add `enableOAuthClient` if reversal is wanted. Files: `access/client-card.tsx:389-410`. Backend: **B** if reversal.

P2-12. **Product, project, environment retirement** (decision first: OD entry, then
contracts, registry guard like EXG06/EXG07, `RetirementPreflight`, UI via P1-1). Backend **B**.

### P3 (polish)

- P3-1. Replace remaining middots (`servers-page.tsx:87` and four more) with the shared meta
  component; keep titles. UI only.
- P3-2. Whole-card links on `targets/register-page.tsx`, `changes/changes-page.tsx`,
  `wave9/fleet-backup-health.tsx`, target grid cards (`targets-page.tsx`); `projects-page.tsx:109`
  becomes a header button. UI only.
- P3-3. Success feedback: one rule (toast for in-place actions, plan page for plans); toast near the
  focused control; focus returns to the row after a dialog closes. Files: `access/status.tsx`,
  `packages/ui/src/toast.tsx`.
- P3-4. Add axe-based a11y tests for the shell and three representative pages; document the focus
  policy next to `tabIndex={-1}` uses; verify `focus-visible` ring on every interactive primitive.
- P3-5. Column sorting for tables over 25 rows (targets, people, operations) once server order keys
  exist (**B** if server-sorted).
- P3-6. Bump the `Badge` token, add tooltips with source and time for state badges (design-system
  states already require it), unify `TableCaption` and empty-title wording through message keys.
- P3-7. Move "Projects" and "Databases" duplicate entry points: Databases list (`/targets`) and
  project portfolio both browse the same hierarchy; consider one tree switcher in the header.
- P3-8. Verify (and fix) the REST handlers that drop `reason` for `planDatabaseRetirement` and
  `planEndpointRetirement` (U5 defect) before relying on reason codes in the UI. **B** (REST).

## 8. Constraints to respect in every item
- Copy messages through typed keys in `src/lib/i18n/messages/*` (CLAUDE.md, Wave 8 order); neutral brand.
- New Supabase-derived files need provenance header and `third-party-register.md` row; clean-room
  for anything security relevant (ADR-0030).
- Every mutation stays Plan, Apply, Verify, Audit: dialogs create a plan and navigate to its page;
  no "do it now" action (principle 2, C-9).
- Contracts first: filters and preflights are added in `packages/contracts` before UI.
- Frozen bundles: any Control Store change is a new additive bundle.
