# WEB-2 report: consistent resource patterns in the Web App

| | |
|---|---|
| Workstream | WEB-2 (maturation initiative, ordered 2026-12-05) |
| Branch | `feat/maturation-web-patterns` (no pull request; the orchestrating session integrates) |
| Input | [`discovery/web-ux.md`](../discovery/web-ux.md) §1, §2, §4, §7: P1-4, P1-5, P1-6, P2-1, P2-2, P2-4, P2-5, P2-8, P3-1 |
| Accepts | nothing; no gate is passed by this work |

Labels as in the initiative's [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **PLANNED**.

## 1. What was done

### 1.1 Earlier attempt, reviewed

- `72bb8c9` (ResourceSheet, RowLink, quieter Badge and TierChip): **kept unchanged**. Its tests
  pass, `packages/ui-patterns` typechecks, the Badge text colors stay pairs the contrast sweep
  checks (`foreground-light on muted (surface-200)`), and the change of the Supabase-derived
  `badge.tsx` is recorded in its register row (ADR-0030 allows changes after the copy).
- `dc652e4` (WIP: `CreateButton`, `ListView.emptyAction`, `SettingsFrame.actions`, resource-form
  messages): **kept and finished**; every piece is used below, the messages were completed and
  obsolete ones removed.

### 1.2 One create/edit pattern (P1-4) — IMPLEMENTED, TESTED LOCALLY

Products, projects, environments, servers, clusters, service accounts, people and OAuth clients (CIMD) no longer have
an always-visible create form below their list. Each page has the primary action in its header
("New product", "New project", "New environment", "Register server", "Register cluster", "New
service account", "Invite person", "Add client") and the same action in the empty state of its list; a row's
"Edit" (projects, environments) opens the same `ResourceSheet`. Refusals show inside the sheet.
The project edit sheet has its own URL (`/settings/projects?edit=<prj_…>`, read with the until
now unused `getProject`). `InfraPage` and `SettingsFrame` take a page action.
Commits `0df8110`, `9053eb4`, `f646b27`, `3bc9286`.

### 1.3 Access detail pages (P1-5) — IMPLEMENTED, TESTED LOCALLY

| Resource | URL | Read |
|---|---|---|
| Person | `/access/people/<idn_…>` | `getIdentity`, `listRoleBindings?identity=` |
| Service account | `/access/service-accounts/<idn_…>` | `getServiceAccount`, `getIdentity` (responsible person) |
| OAuth client | `/access/oauth-clients/<cli_…>` | `getOAuthClient` |

One layout (`AccessDetailFrame`, `DetailSection`, the new `LifecycleSection` pattern in
`packages/ui-patterns`): name and state as the title, key facts, the resource's sections, one
lifecycle block last. Lists are tables with one whole-row link per resource (`RowLink`); the
expanding cards are gone. An id outside the grammar is "page not found" without a request; the
three paths are sign-in return targets (`links.ts`) and have breadcrumb trails. The API key
overview links each key to its account's page; the responsible person links to their page.
Commits `f646b27`, `3bc9286`, `118b40d`.

### 1.4 Typed erasure with its impact (P1-6) — IMPLEMENTED, TESTED LOCALLY

Erasing a person was a plain `ConfirmDialog` although the plan is critical; it is now a
`TypedConfirmDialog` with the person's name, like a service account's. Both dialogs state, from
the erase kind in `packages/auth/src/access/operations.ts` and the reads the page can make:

- removed: name, e-mail, profile; sessions, factors, unused links; active role bindings (count);
- revoked in the same transaction by the Control Store trigger `oauth.identity_left_active()`
  (reason `identity_erased`): active grants (count) and, for a service account, active API keys
  (count) and its OAuth client (disabled). (Corrected after REV-WEB2 F-2: the first version
  wrongly said "not revoked"; the review's lab probe showed every credential revoked.);
- stays: audit, plans and operations with the id and a pseudonymous label; the last owner can
  never be erased.

A count that could not be read is said to be unknown, never zero.

### 1.5 URL state and paging (P2-4, P2-5) — IMPLEMENTED, TESTED LOCALLY

- URL state (validated, an unknown shape dropped and never sent): `/access/people?q=&state=`,
  `/access/oauth-clients?state=`, `/access/service-accounts?keys=` (opens the key overview),
  `/access/connected-apps?state=`, `/settings/projects?edit=`. Commits `3bc9286`, `118b40d`,
  `7cad1b6`.
- "Load more" through the server's cursor instead of a fixed "more exist" notice: products,
  projects, servers, clusters, nodes (U4 #33/#34). Commits `0df8110`, `9053eb4`, `1e28420`.

### 1.6 Visual noise (P2-1, P2-2, P3-1) — IMPLEMENTED, TESTED LOCALLY

Quiet `Badge` (12 px, sentence case, no hairline; from `72bb8c9`); `RetiredBadge` is the quiet
`Badge`; one tier column on the clusters list (the derived tier as the chip, the declared tier in
words) instead of two chip columns; middots removed (server facts, a person's factors); single
sentences unboxed (the retired note, the retirement effects Card, the service-account ceiling
callout); bordered row cards replaced by divided rows (projects, environments, installation
health). Commits `9053eb4`, `5c79e14`.

## 2. Tests and checks (this container)

| Check | Result |
|---|---|
| `bun run --cwd apps/web typecheck` | pass |
| `packages/ui-patterns` typecheck; `test/resource-sheet`, `test/row-link`, `test/badges`, new `test/lifecycle-section` | pass |
| `packages/ui` `test/badge.test.tsx` | pass |
| affected web suites (access, admin, infrastructure, settings, account, truthful-states, shell, navigation, security, targets) | pass (see §2.1 for the full suite) |
| `bun run ui-safety`, `bun run third-party`, `bun run boundaries` | hold |
| `bunx biome check` on every changed path | clean |

### 2.1 Full suites

- `apps/web` full suite (`bunx vitest run`, run on the tree at `5c79e14` plus the CIMD sheet):
  170 files, 2536 tests, **1 failure**: the catalog's sentence-case rule caught the erasure
  impact messages starting lowercase; fixed in the next commit and the i18n, access and admin
  suites rerun green (195 tests). The changes after that run (CIMD sheet, service-account roles)
  were tested with their suites (access, admin: all pass); the full suite was rerun at the end,
  see §2.2.
- `packages/ui-patterns` full suite: 93 files, 1151 tests, all pass.
- `packages/ui` full suite: 61 files, 522 tests, all pass.

### 2.2 Final full web suite

`apps/web` full suite on the tree at `118b40d`…`9248928`'s parent (after the service-account
roles commit): 170 files, **2539 tests, all pass**. The last commit (`9248928`, a cluster
registered on a server) was tested with the infrastructure suite afterwards: 140 tests, all pass.

Tests were migrated, never weakened: every list test that acted on a card now acts on the
resource's page, and keeps its assertions (hostile text, read states, proofs, secrets once, no
cache exposure); new tests cover the sheets, the empty-state actions, whole-row links, URL state
round trips and rejection of malformed values, Load more, the detail pages' read states
(`test/access/detail-pages.test.tsx`, registered in the truthful-state registry), the erasure
impact and the lifecycle block. One test fixture was corrected to the contract: an OAuth
client's id is `cli_…` (it was `ocl_…`).

No browser walkthrough was run (NOT EXECUTED): the pages were not checked visually in Chromium.

### 2.3 Walkthrough findings folded in (UXT-3, orchestrator note of 2026-12-05)

- F-1 (P1) **done**: a service account gets a role on its own page (Roles section with the
  binding form planning a binding for the account).
- F-12 **done**: the service account page and list show the account's roles; a binding read
  that failed or was cut says so, never "No role".
- F-5 **partly done**: the removal dialog names the role, the scope and the holder; scopes
  still show `env_`/`tgt_` ids where names exist (needs the registry reads in the binding list,
  or names on the binding view from the backend).
- F-9, F-14, F-15 **not done** here: F-9 (navigation and actions that only lead to refusals for
  viewers and developers) is shell and SQL work, F-15 is the audit page, both outside this
  workstream's files; F-14 (unlabeled API keys) needs a decision whether a label becomes
  required (contract) or only suggested.

### 2.4 UXT-2 (orchestrator note of 2026-12-05)

- F8 **done**: a cluster can be attached to a server. The register sheet offers the server it
  runs on (optional; `serverId` of `ClusterRegisterRequest`), and a server's page offers
  "Register cluster on this server" with the server fixed. The server's removal preflight then
  sees the cluster.
- The other UXT-2 findings (enrollment failure reason, confirmation rung of record-only plans,
  credentials page frame and order, typed raw ids) are in WEB-1's, APR's or backend areas.

## 3. Files outside the listed ownership (small, additive)

- `apps/web/src/shell/breadcrumb-trail.ts`: three trail entries for the new routes.
- `apps/web/src/features/infrastructure/parts.tsx`: `InfraPage` takes `actions`.
- `apps/web/src/features/infrastructure/retirement.tsx`: `RetiredBadge` renders `Badge`; the
  `Effects` Card and the retired note are unboxed. WEB-1 may touch this file for a generic
  impact preflight (P1-1); the changes are local to three components.
- `apps/web/src/features/infrastructure/nodes-page.tsx` and `keys.ts`: Load more and row links.
- `apps/web/src/features/infrastructure/server-detail.tsx`: the "Register cluster on this server" entry.
- `apps/web/src/routeTree.gen.ts`: regenerated by the router generator (four routes moved to
  `index.tsx`, three detail routes added).

## 4. Not done, and what it needs

- **Product/project edit entry on the project home**: `features/projects` belongs to WEB-1. The
  entry is ready to link: `/settings/projects?edit=<projectId>` opens the edit sheet for any
  project, past the first page too. WEB-1 (or the integration) can add an "Edit project" button
  that links there.
- **One page frame** (P2-8): `SettingsFrame`, `InfraPage` and the Access pages' frames still
  differ in width and header size; merging them touches WEB-1's detail pages. PLANNED.
- **Service account and people lists page through their first 200** with the existing "more
  exist" notice; `listIdentities` has no `q` (U4 #6), so a text search past the first page needs
  the backend.
- **Backend needs** (contracts and application are outside this workstream):
  1. ~~Revoke grants and API keys on erasure~~: struck, the Control Store trigger already does
     (REV-WEB2 §1, F-2).
  2. A `last owner` preflight (`GET /identities/{id}/erasure-preflight` or a field on the
     identity) so the dialog can say before the plan that this person cannot be erased.
  3. `q` on `listIdentities`, `listOAuthClients`, `listServers`, `listClusters`, `listNodes`
     (U4 #6, #8, discovery P2-3).
- **Remaining middots** outside this workstream's files: `sql/side-panel.tsx`,
  `infrastructure/cluster-detail.tsx`, `infrastructure/node-detail.tsx`,
  `targets/register-page.tsx`.

## 5. Review REV-WEB2: findings and resolution

Review at `0a94ff5`, verdict "merge after fixes". `origin/main` (PR #79) merged in first
(`2ba06b9`).

| Finding | Severity | Resolution | Commit |
|---|---|---|---|
| F-1 production build fails the entry budget (345.3 kB of 308 kB) | P1 | **fixed**: search validators and name grammars moved to React-free modules (`projects-search`, `service-accounts-search`, `clients-search`, `connected-apps-search`, `registry-names`); `bun run --cwd apps/web build` passes at 296.4 kB; budget unchanged | `f476f0a` |
| F-2 erasure dialog says grants and keys are not revoked | P2 | **fixed**: "Revoked in the same step (reason: identity erased)" with counts, plus "Its OAuth client is disabled" for a service account; document and this report corrected, backend need struck | `d51e090` |
| F-3 erased or disabled person: "This person can sign in" | P2 | **fixed**: state-aware no-role text | `d51e090` |
| F-4 service account: "This person can sign in"; person-only removals listed | P2 | **fixed**: "No role: every request of this account is refused."; sessions/factors left out of its erasure list | `d51e090` |
| F-5 clusters tier cell contradicts itself without labels | P2 | **fixed**: "Targets:" label on the derived chip, "Declared: none, treated as production" | `d51e090` |
| F-6 phone width hides state and roles | P3 | **fixed**: state and roles under the name below `sm`, address and responsible columns from `md` | `d51e090` |
| F-7 breadcrumbs show the raw id | P3 | **open**: the trail is built from route params before the read; showing the name needs the page to publish it to the shell (a small shell change, outside this workstream's files) | — |
| F-8 focus not on the first invalid field | P3 | **fixed** in `ResourceSheet` (ui-patterns test added) | `d51e090` |
| F-8 query state lost on sign-in return | P3 | **open, by design for now**: `safeReturnTo` allows no query string (open-redirect rule); allowing validated queries per route is a security-reviewed change | — |
| F-8 own page offers removing own roles, disable, erase | P3 | **fixed**: hidden on your own page, with a sentence saying another owner or administrator can | `d51e090` |
| F-8 `/settings/projects` without `replace` | P3 | **fixed** | `f476f0a` |
| F-8 developer sees NOT_FOUND on `/settings/environments` | P3 | **not changed**: a truthful failure of a scoped read; pre-existing | — |

## 6. Documents updated

- `exponetdb-docs/11-ui/design-system.md`: "Create and edit", "Whole-row links" (from
  `72bb8c9`), "Detail pages" with `LifecycleSection`, the quiet-badge rule.
- `exponetdb-docs/11-ui/information-architecture.md`: Access resource pages, erasure impact,
  URL filters, settings and infrastructure create/paging.
- `exponetdb-docs/11-ui/third-party-register.md`: the `badge.tsx` row (from `72bb8c9`).
