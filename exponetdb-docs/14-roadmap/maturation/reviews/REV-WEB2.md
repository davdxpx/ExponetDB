# REV-WEB2: adversarial review of WEB-2 (Web App resource patterns)

| | |
|---|---|
| Reviewer | REV-WEB2 (maturation initiative, own session) |
| Reviewed | `feat/maturation-web-patterns` at `0a94ff5` (checked out as `feat/maturation-review-web2`), diff against `origin/main` |
| Input | [WEB-2 report](../reports/WEB-2.md), [`discovery/web-ux.md`](../discovery/web-ux.md), CLAUDE.md, ADR-0030, [`third-party-register.md`](../../../11-ui/third-party-register.md) |
| Lab | `tooling/dev/walkthrough/up.sh` from this checkout (see F-1 for why it needed a local, uncommitted budget override), seeded owner/admin/developer/viewer; every request went to `http://localhost:8480` only |
| Accepts | nothing; no gate is passed by this review |

## Verdict

**Do not merge as is; merge after fixes.** One P1 (the production web build fails) and three P2
truthfulness defects must be fixed first. The security question asked first is answered **clean**:
after erasure nothing of a person or a service account still authenticates (§1). The rest of the
change is solid: forms, sheets, focus and keyboard behave, axe is clean on every changed screen for
all four roles at 1280 and 390 px, every suite passes, provenance checks hold.

## 1. Security check first: does anything survive an erasure? — CONFIRMED: no

Reproduction (lab, script kept outside the repository; steps reproducible with `lib.ts`):

1. Owner invites `erasee-<tag>@example.test`; the person enrolls (passkey, password, TOTP); owner
   plans and applies a `viewer` global binding.
2. The person consents `exponetdb-cli` (auth code + PKCE) and gets an access **and refresh** token.
3. Owner creates a service account, a `viewer` binding for it, and an API key (`targets.read`).
4. Before: person cookie session `GET /api/v1/me` 200; person access token `GET /api/v1/targets`
   200; API key `GET /api/v1/targets` 200.
5. Owner plans erasure of both (`POST /identities/{id}/erasure-plans`), applies; the critical plan
   is approved by `admin` (a second person). Both operations: `succeeded / applied / passed`.
6. After:

| Credential | Result after erasure |
|---|---|
| Person's web session (`GET /api/v1/me`) | 401 |
| Person's passkey sign-in | 401 `AUTHENTICATION_FAILED` |
| Person's access token (`GET /api/v1/targets`) | 401 `UNAUTHENTICATED` |
| Person's refresh token (`grant_type=refresh_token`) | 400 `invalid_grant` |
| Service account's API key (`GET /api/v1/targets`) | 401 `UNAUTHENTICATED` |
| Role bindings (`GET /role-bindings?identity=`, both) | none active |
| Grant of the person (`GET /grants?identity=`) | `state: revoked` |
| API key of the account (`GET /api-keys?serviceAccount=`) | `state: revoked`, `revokedAt` set |
| Plan enable / new API key / new binding for the erased identities | 409 `IDENTITY_STATE_INVALID` each |

Why: besides `bearer.ts` authenticating only an `active` identity, the Control Store trigger
`oauth.identity_left_active()` (`packages/control-store/migrations/01M47XQ56MW0JQX3J715X2GDB8_oauth-delegation/up.sql:998-1014`)
**revokes** every active grant and API key (`revoke_reason = 'identity_erased'`, or
`'identity_disabled'` on disable) and disables the service account's OAuth client in the same
transaction. No P0/P1 backend finding. (A side observation, not a defect: a critical plan self-approved
by the owner stays `awaiting_approval` until the cooling period ends and the owner applies again,
`approvals.ts:64-68`; the lab's `seed.ts` `planApply` does not handle that path.)

This makes WEB-2's dialog text and its "Backend need 1" wrong; see F-2.

## 2. Findings

### F-1 · P1 · CONFIRMED · The production web build fails (bundle budget): four routes pull their whole page into the entry

- **Where:** `apps/web/src/routes/_app/settings/projects.tsx:2`,
  `apps/web/src/routes/_app/access/service-accounts/index.tsx:2-5`,
  `apps/web/src/routes/_app/access/oauth-clients/index.tsx:2`,
  `apps/web/src/routes/_app/access/connected-apps.tsx:2-5`; transitively
  `features/settings/projects-page.tsx:39` and `environments-page.tsx:34` importing
  `DISPLAY_NAME, SLUG` from `products-page.tsx`.
- **Scenario:** `bun run --cwd apps/web build` (what the `Dockerfile`, the walkthrough lab and any
  deploy run). With `autoCodeSplitting`, only `component` is split; `validateSearch` stays in the
  route tree, which is in the entry. Each of these routes imports its search validator from the
  page module, so the page, its sheet, `ResourceSheet`, `CreateButton`, `products-page`, list and
  plan models land in the entry.
- **Evidence:** branch: `budget entry JavaScript: 345.3 kB of 308.0 kB` → `bundle budget exceeded
  … error: script "build" exited with code 1`; `origin/main` on the same machine: `293.5 kB of
  308.0 kB`. `dist/index.html` on the branch modulepreloads `products-page-*.js`,
  `settings-frame-*.js`, `sheet-*.js`, `create-button-*.js`, `row-link-*.js`, `plan-model-*.js`, …
  The `people` route does it right (`people-search.ts` is its own module). WEB-2's report lists
  typecheck, tests and lint but never a build; `up.sh` stops at "web build failed". The review lab
  ran only with `entryJs` raised locally (uncommitted, reverted afterwards).
- **Fix:** move `projectsSearch`, `serviceAccountsSearch`, `clientsSearch`, `connectedAppsSearch`
  (and `DISPLAY_NAME`/`SLUG`) into small modules without React imports, as `people-search.ts`;
  confirm `bun run --cwd apps/web build` is green and the entry back near 294 kB. Do not raise the
  budget (`budgets.ts` header forbids it "to get a build green").

### F-2 · P2 · CONFIRMED · The erasure dialog says grants and API keys are "not revoked" and "the records stay"; they are revoked

- **Where:** `apps/web/src/lib/i18n/messages/access-detail.ts:76-84`,
  `apps/web/src/features/access/erasure-impact.tsx:9-14,57-71`; the same claim in
  `exponetdb-docs/11-ui/information-architecture.md:104` and
  [WEB-2 report](../reports/WEB-2.md) §1.4 and §4 "Backend needs" 1.
- **Scenario:** open "Plan erasure" on a person or a service account. The dialog says "Stops
  working, but is not revoked", "the grant records stay", "the key records stay".
- **Evidence:** §1: after the plan, `GET /grants?identity=` shows `revoked`, `GET /api-keys`
  shows `revoked` with `revokedAt`; the trigger is in the Control Store bundle. The service
  account's OAuth client is also disabled by that trigger and the dialog does not say so.
  Screenshot: [sa-erasure-dialog-390.png](REV-WEB2/sa-erasure-dialog-390.png).
- **Why P2:** a critical, irreversible action whose impact statement is the purpose of P1-6;
  "is not revoked" invites an operator to revoke by hand or to doubt the erasure. The backend
  request it produced (revoke in the erase kind) is unnecessary.
- **Fix:** "Revoked (reason: identity erased)" for grants and API keys, plus "its OAuth client is
  disabled" for a service account; correct the doc and strike "Backend need 1" from the report.

### F-3 · P2 · CONFIRMED · An erased person's page says "This person can sign in"

- **Where:** `apps/web/src/features/access/person-card.tsx:155-157` (`Bindings`, message
  `people.bindings.none`), reached from `person-page.tsx` for any state.
- **Scenario:** owner opens `/access/people/<erased idn_>`.
- **Evidence:** Roles section: "No role. This person can sign in but see or change nothing."
  while the badge says Erased and the person cannot sign in (§1: 401).
  [erased-person-1280.png](REV-WEB2/erased-person-1280.png). The same applies to a disabled person.
- **Fix:** state-aware text (erased: "An erased identity holds no role."; disabled: "… cannot
  sign in while disabled"), or no Roles section for an erased identity.

### F-4 · P2 · CONFIRMED · A service account's page says "No role. This person can sign in…"

- **Where:** `apps/web/src/features/access/service-account-card.tsx:155` reuses `Bindings` with
  the people message.
- **Scenario:** owner opens a new service account's page (UXT-3 F-1/F-12 work).
- **Evidence:** "No role. This person can sign in but see or change nothing." under the
  service-account Roles section. A service account is not a person and never signs in
  interactively. [service-account-no-role-1280.png](REV-WEB2/service-account-no-role-1280.png).
  The service-account erasure dialog likewise lists "Every session, sign-in factor and unused
  invitation or recovery link" (`erasure-impact.tsx:49`), which a service account has none of.
- **Fix:** a `kind`-specific empty message ("No role: every request of this account is
  refused.", matching the list page's callout) and a service-specific "removes" list.

### F-5 · P2 · CONFIRMED · Clusters list: one tier cell shows "Non-production" above "Undeclared, treated as production" with no labels

- **Where:** `apps/web/src/features/infrastructure/clusters-page.tsx:160-185` (`ClusterTier`).
- **Scenario:** owner at `/infrastructure/clusters` with the seeded staging cluster.
- **Evidence:** the merged column shows the derived chip "Non-production" and directly beneath
  "Undeclared, treated as production"; without the former "derived"/"declared" labels the cell
  contradicts itself on the safety-relevant tier (production is its own tier, C-principle 6).
  [clusters-tier-1280.png](REV-WEB2/clusters-tier-1280.png). The Health column is also clipped at
  the right edge at 1280 px.
- **Fix:** label the two facts in the cell ("Targets: Non-production · Declared: none (treated as
  production)") or keep two narrow labeled columns; check the table fits at 1280.

### F-6 · P3 · CONFIRMED · Phone width: lists became tables whose State and Roles columns are off-screen

- **Where:** `people-page.tsx`, `service-accounts-page.tsx` (whole-row link tables replacing cards).
- **Evidence:** at 390 px the people table shows Name and a cut Address; State and Roles need a
  horizontal scroll with no affordance ([people-list-390.png](REV-WEB2/people-list-390.png)). The
  document itself does not overflow (axe and overflow checks clean). The cards showed state on
  phones.
- **Fix:** stack the row on narrow widths or put state and roles under the name.

### F-7 · P3 · CONFIRMED · Detail-page breadcrumbs show the raw `idn_…`/`cli_…` id

- **Where:** `apps/web/src/shell/breadcrumb-trail.ts:61-72`.
- **Evidence:** "Access › People › idn_01M940C98S12CGNHSCCJ2T05H9" above "Victor Viewer".
- **Fix:** the page's name (already read) as the last crumb, the id in the facts only.

### F-8 · P3 · CONFIRMED · Smaller UX points

- After an empty submit in every sheet, focus stays on the submit button; the field errors are
  rendered (`aria-invalid`, messages) but focus does not move to the first invalid field
  (products, projects, clusters, people, service accounts, CIMD).
- `safeReturnTo` (`links.ts:65-125`) drops query strings, so the new URL state
  (`/access/people?q=…`, `/settings/projects?edit=…`) is lost across a sign-in. Safe; just not
  what P2-4 promises. Open-redirect safety of the three new grammars is fine (anchored, typed ids;
  the tests reject other kinds, short ids, sub-paths and trailing slashes).
- The person page passes `isYou` but never uses it in `PersonDetail` (`person-card.tsx:51-60`):
  the owner's own page offers "Remove" on their own Owner binding and "Plan erasure" of themselves.
  Server guards exist (last owner); pre-existing on `main`, now more prominent on a dedicated page.
- `/settings/projects` uses `navigate({ search })` without `replace` (unlike the other URL-state
  routes), so Back reopens the edit sheet.
- A developer (staging-scoped) on `/settings/environments` sees "Could not read Environment list …
  NOT_FOUND" for the product (a truthful failure, but reads like a defect); PLAUSIBLY pre-existing.

## 3. What was checked and holds

- **Authorization of the detail pages:** developer and viewer get "You do not have access to
  Person/Service account/OAuth client — Missing permission: access.read" on every detail page and
  list (403 from the API, nothing more rendered than on `main`); `?edit=` is ignored without
  `registry.manage`; no create action is shown without it.
- **Truthful reads:** failed and refused reads render as failures, never as empty lists; an id of
  the wrong kind is "page not found" without a request (unit tests and lab).
- **Sheets:** open from the header with keyboard (Enter), focus moves into the first field, Escape
  closes and returns focus to the opener; a dirty sheet asks "Discard changes?" in-app; the project
  edit sheet opens from its URL; refusals render inside the sheet (unit tests).
- **Erasure dialog:** typed confirmation, focus in the input, Escape returns focus to "Plan
  erasure"; counts read live. Plans need a second approver as expected for `critical`.
- **axe (wcag2a/2aa/21aa) in Chromium:** 0 violations on all 18 changed screens × 4 roles × 2 widths,
  and in every sheet and both erasure dialogs at both widths. Badge and tier-chip text keep AA
  contrast (no `color-contrast` hits); the badge restyle is recorded in its register row as ADR-0030
  allows; `ui-safety` and `third-party` hold.
- **Tests:** removed `it(...)` blocks were each replaced by a page-level equivalent keeping their
  assertions (hostile names, bidi markers, secrets once, axe, first-party client not disableable);
  no assertion found weakened. `routeTree.gen.ts`: a fresh `vite build` regenerated it with no diff.

## 4. Commands and results

| Command | Result |
|---|---|
| `bash tooling/dev/walkthrough/up.sh` (unchanged tree) | **fails**: "web build failed" (F-1) |
| `bun run --cwd apps/web build` on branch / on `origin/main` | **fail 345.3 kB** / pass 293.5 kB of 308 kB entry |
| `bun run --cwd apps/web typecheck` | pass |
| `bun run check` | pass (2493 files) |
| `bun run boundaries` | pass |
| `bun run ui-safety` | pass (1105 files, 1 documented exception) |
| `bun run third-party` | pass (171 copied files registered and reviewed) |
| `apps/web` `bunx vitest run` | 170 files, 2540 tests, all pass |
| `packages/ui-patterns` `bunx vitest run` | 93 files, 1151 tests, all pass |
| `packages/ui` `bunx vitest run` | 61 files, 522 tests, all pass |
| Lab erasure probe (§1) | nothing authenticates after erasure; grants and keys revoked |
| Lab browser sweep (owner, admin, developer, viewer × 1280/390, axe, overflow, failed responses) | 0 axe violations, 0 page overflow; findings F-3 to F-8 |

Screenshots (5): [erased-person-1280](REV-WEB2/erased-person-1280.png),
[service-account-no-role-1280](REV-WEB2/service-account-no-role-1280.png),
[sa-erasure-dialog-390](REV-WEB2/sa-erasure-dialog-390.png),
[clusters-tier-1280](REV-WEB2/clusters-tier-1280.png), [people-list-390](REV-WEB2/people-list-390.png).
All data are synthetic lab data (`@example.test`).
