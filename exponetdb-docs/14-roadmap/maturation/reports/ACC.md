# ACC report: access lifecycle and audit attribution

| | |
|---|---|
| Workstream | ACC (maturation initiative, ordered 2026-12-05) |
| Branch | `feat/maturation-access-lifecycle`, started from the WEB-2 branch (PR `davdxpx/ExponetDB#81`, not merged when this report was written; `origin/main` was not merged in) |
| Input | [UXT-3 walkthrough](../walkthroughs/UXT-3.md) findings F-2, F-3, F-10, F-14, F-16 (F-9, F-13 read, not in scope) |
| Accepts | nothing; no gate is passed by this work |
| Numbering | OD-95 opened (defaults taken); no ADR was needed |

Labels as in the initiative's [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **PLANNED**. Every change is server-enforced, contracts first, additive.

## 1. What was done

### 1.1 F-2 time-bound access — IMPLEMENTED, TESTED LOCALLY (PostgreSQL 17)

- **Control Store**: new additive bundle `01M9426BME9AS2JV2C8Y5PZYD2_role-binding-expiry`
  (depends on `offline-key-attestation`; no frozen bundle touched; `golden:history` reports the
  21 frozen bundles byte-identical): `auth.role_bindings.expires_at`, revoke reason `expired`,
  `role_bindings_owner_never_expires`, `role_bindings_expiry_after_creation`, partial index for
  the sweep, guard `auth.role_binding_expiry_guard()` (end fixed after insert, at most 366 days
  ahead, `expired` only after the end and without an operation).
- **Planning**: `POST /role-bindings` takes `validForMinutes` (30 to 525,600; 15 before REV-ACC R-7), `purpose:
  incident`, `reason`. The end is computed on the database clock and stored in the plan content
  (`expiresAt`), so the hash, the review and the audit name the instant. The owner role never
  ends. A plan applied after its end is `PLAN_STALE` (binding `expiresAt`).
- **Incident preset** (server-enforced): one target, `viewer`/`operator`/`developer`, at most
  24 hours, a reason. No narrower "data reader" role exists (OD-95 item 2).
- **Authority**: `liveBinding()` (active and not past its end, `clock_timestamp()`) in
  `loadGrants`, the binding-exists check, the binding list; a lapsed binding grants nothing from
  that instant and reads as `revoked`/`endReason: expired`, `revokedAt` = its end, before the
  sweep. Owner checks are unaffected (owners never end).
- **Worker**: task `access.bindings_expire` (every minute, 500 per run) marks lapsed bindings and
  writes `access.role_binding.expired` per binding; creating a binding in the slot of a lapsed one
  marks it first in the same transaction.
- **Access review**: `GET /access-review` (`access_review.list`, `access.read`, people only):
  live bindings reaching production with who, role, scope name, granted by, since, until,
  covered production targets, flags (`no_end` first, `global_scope`, `owner_role`,
  `service_account`); last use is `null` with `lastUseRecorded: false` (not recorded, said so).
  Production-reaching bindings without an end stay possible and are flagged.
- Docs: [`authorization.md` §3.2, §3.3](../../../08-auth-and-security/authorization.md#32-time-bound-bindings-and-incident-access),
  [`control-database.md`](../../../02-control-plane/control-database.md), [`resources.md`](../../../06-rest-api/resources.md),
  [OD-95](../../../00-product/open-decisions.md#od-95-time-bound-access-defaults).

### 1.2 F-3 audit attribution — IMPLEMENTED, TESTED LOCALLY

- Completion events of the worker-executed access kinds (`access.role_binding.create/delete`,
  `access.policy_settings.update`, `access.identity.enable/erase`) name the **person who applied
  the plan** as `actor` (the operation's actor and client); `changes.executor` is
  `system:worker`. Role-binding events carry `identityId`, `identityLabel`, `roleId`,
  `scopeKind`, `scopeId`, `expiresAt` (and `purpose`); a target scope sets the event `subject`
  (id, path, tier); the incident reason is the event `reason`; a removal names what it ended.
- `service_account.created` names the account (`serviceAccountId`, `serviceAccountLabel`,
  `name`); `api_key.created` the key id (never the secret), account, label, scopes, tiers,
  targets, lifetime; `api_key.revoked` the key, account and label.
- REST/MCP read view: additive member `access` (`AuditAccessDetail`), null for other events;
  the rest of `changes` stays out of the view. `audit_search` raised to **toolVersion 4** (on top of AGT's 3 after `main` was merged) with its
  new pin (mechanical, the output schema changed; AGT informed through this report).
- `exponetdb.audit/v1` and `ac1` unchanged (values of existing members only); golden vectors
  untouched (453 unchanged, 0 new); the chain verifies in the tests.
- Docs: [`audit.md` §2](../../../02-control-plane/audit.md#2-what-is-audited).

### 1.3 F-10 approval rules visible — IMPLEMENTED, TESTED LOCALLY

`GET /policy-settings` carries additive `approvals`: roles holding `plans.approve` (people only),
the effective `approval.self-approval` (allowed, cooling, default or setting revision), every
`require` rule with its installation approval count and the number of targets with their own
setting, and who may change them (`policy.manage` tightens, an owner loosens; `callerIsOwner`).
The policies page shows an "Approvals" section and plans the self-approval change through the
existing policy plan; allowing it is offered to owners only (the server's
`access.policy-safety` refuses anyone else regardless). `approvals.ts` (APR) was not touched.

### 1.4 F-16 operations carry the target path — IMPLEMENTED, TESTED LOCALLY

`operationView` reads the registry path of the plan's target into `subject.targetPath` (lists
and `GET /operations/{id}`); filtering by target (`?target=` id or path) already existed. The
operations list UI is WEB-1's and was not changed.

### 1.5 F-14 API keys — IMPLEMENTED, TESTED LOCALLY

A key created without a label gets `<account name> key <UTC day> <last 4 of the key id>` (the
label stays optional in the contract, so no client breaks). The view's additive `lastUse` says
`lastUsedAt` is written at most every 300 s and that the using client is **not recorded**; the
Web App row says so. A per-key client record was not added (it would be a new write path).

### 1.6 Web App — IMPLEMENTED, TESTED LOCALLY

Binding form: "Access ends" and "Incident access" (with the reason field and the reasons a choice
cannot pass); binding rows show their end; `/access/review` page (navigation entry, return path,
truthful states: failed, stale, empty tested, partial exempted because the API answers one page);
audit details "Access change" row; policies "Approvals" section; API key "client not recorded".
New messages in their own module `messages/access-lifecycle.ts`. Entry budget holds (297.8 of
308.0 kB).

## 2. Commits

| Commit | Content |
|---|---|
| `ef69751` | time-bound bindings, incident preset, sweep, bundle, OD-95 |
| `2dbb46d` | audit attribution, `access` read member, access review endpoint, key labels |
| `5395e97` | approval rules on the policy view, target path on operations, key last-use truth |
| `abfa8e5` | Web App: binding terms, access review page, audit access row, approvals, keys |
| (last) | catalog re-pin, replay recording, wave label, this report |

## 3. Tests and checks (this container)

| Check | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check`, `bun run boundaries`, `bun run secrets` | pass |
| `bun run golden:check`, `bun run golden:history origin/main` | pass (frozen bundles identical; 1 MCP tool version newly pinned: `audit_search` 3) |
| `bun run verify:generated` | pass |
| `packages/contracts` unit | 222 passed |
| `packages/auth` unit / integration | 125 passed / 155 passed (12 files) |
| `packages/control-store` unit / integration | 27 passed / 118 passed (10 files) |
| `packages/application` unit | 79 passed (the package has no integration suite) |
| `apps/server` unit / integration | 218 passed (17 files) / 432 of 432 on the full run, see §3.1 |
| `apps/web` tests | 2550 passed (171 files) |
| `bun run --cwd apps/web build` | pass, budgets hold |

New tests: `packages/auth/test/binding-expiry.int.test.ts` (7: end in plan, row and audit; lapse
ignored at once and swept with audit; lapsed slot re-granted; owner never ends; bounds; incident
preset; Control Store guard as `exdb_worker`; removal attribution),
`packages/auth/test/access-review.int.test.ts` (3: review rows, reach, approval rules),
extended `access.int.test.ts` (applier as actor), `oauth-service.int.test.ts` (key events and
generated label), `http-migrations.int.test.ts` (operation target path), `server.int.test.ts`
(the new worker task runs), `apps/web/test/access/access-lifecycle.test.tsx` (7).

### 3.1 Final integration runs

The full `apps/server` integration run on `abfa8e5` passed 431 of 432; the one failure was the
synthetic MCP replay `plan-staging.modern`, whose recorded `operation_get`/`plan_apply` answers
had `subject.targetPath: null`: F-16 now names the path, a deliberate change, so the recording was
taken again (`EXDB_RECORD_TRANSCRIPTS=1`; the diff is exactly that member in two exchanges) and
the replay passes (4 of 4). The `apps/server` unit run on that commit had two mechanical failures,
fixed in the last commit: the MCP catalog digests of the four lists holding `audit_search` were
re-pinned (toolVersion 3, with a dated note), and the served-routes test admits the wave label
`maturation` (the label of `access_review.list`, instead of the earlier `after 9`).

## 4. Not done, open, and for other workstreams

- **OD-95** (open, defaults taken): no-end production bindings allowed and flagged; incident roles
  viewer/operator/developer (a built-in data-reader role needs a new role, bundle and `RoleId`
  change); 365-day maximum; no per-binding last use; no second person for incident access.
- **Not in scope, still open from UXT-3**: F-1/F-12 (bind a role to a service account in the Web
  App), F-4 (plan and confirm texts of access plans, WEB-1), F-6/F-7/F-8 (refusal texts, AGT and
  WEB), F-9 (actions offered to viewers), F-13 (step-up for key creation), F-S4 (second approver
  for production access grants: an approvals question, APR).
- **CLI and MCP**: no CLI flag for `validForMinutes`/incident yet (the REST body accepts them);
  MCP has no access tools (by design).
- **Integration notes**: the new bundle depends on `offline-key-attestation`; another branch
  adding a bundle on the same parent needs its `dependsOn` adjusted at integration, and the bundle
  list in `packages/control-store/test/registry-schema.int.test.ts` gets one line per bundle.
  `audit_search` toolVersion 4 is pinned in `packages/contracts/mcp-tool-versions.json`; another
  change of that tool's output on another branch needs version 4 after merging.
- **NOT EXECUTED**: the browser walkthrough lab (`tooling/dev/walkthrough`) was not run; the UI is
  covered by the web unit tests and the build only.

## 5. Review REV-ACC and its resolution

The independent review [`REV-ACC`](../reviews/REV-ACC.md) (branch
`feat/maturation-review-acc`, verdict "merge after fixes") found two P1, two P2 and four P3
items. Before the fixes, `origin/main` (with #83 STAB: `dispatch-coverage.test.ts`, OD-85 and the
bundle `operation-expired-lease-cancel`) was merged in; the new bundle now depends on
`operation-expired-lease-cancel`, so the bundle chain stays linear.

| Finding | Resolution | Proof |
|---|---|---|
| R-1 P1: a queued access operation of an applier whose binding lapsed still ran | **Fixed** (D-25, OD-85 option (a) provisionally): the dispatch admission re-checks the five access kinds for the applier's live authority (`planAuthorityHolds`) and the approvals, without the registry policy re-check that cannot evaluate access plans; refusal `GRANT_REVOKED`, `not_started`, no completion event. `DISPATCH_EXEMPT_KINDS` is empty. | `apps/server/test/http-auth.int.test.ts` "access operations at dispatch": lapse between apply and dispatch; lapse before an approval arrives; the normal path through the same admission (the suite's worker now runs with the production admission). `dispatch-coverage.test.ts` pins the empty list. |
| R-2 P1: the review cut silently (limit > 200 became 50, `nextCursor` always null) | **Fixed**: the handler takes the contract's bounds (1 to 500, default 200) through a per-route maximum of `limitOf`; `limit + 1` rows are read and `nextCursor` is a keyset cursor (no end first, then binding id) set exactly when more exist; a foreign cursor is `VALIDATION_FAILED`. The Web App loads pages ("Load more bindings") and shows "Showing part of …" while more exist; the truthful-state exemption "partial" is removed. | `packages/auth/test/access-review.int.test.ts` (520 extra bindings: two pages of at most 500, nothing lost or repeated; `limit: 2` paging; bad cursor); `apps/web/test/access/access-lifecycle.test.tsx` (partial, load more, the `limit` sent). |
| R-3 P2: the review was two statements, not one instant | **Fixed**: one statement per page, the binding views built from its rows, `observedAt` from the same snapshot; documented "per page". | same tests; `authorization.md` §3.3 |
| R-4 P2: the actor change was not stated on the read surface | **Fixed**: `audit_search` description (after merging `main`, where AGT took version 3, it is version 4) says the applier is the actor and the worker `access.executor`; `audit.md` §2 states the before and after. | contracts tests (pins, token budget); MCP catalog digests re-pinned |
| R-5 P3: a reason of zero-width characters passed | **Fixed**: `meaningfulText` in `packages/contracts` (format characters and white space removed, a letter or digit required), used by the server's incident check and the Web App form. Other reason fields belong to other workstreams and were not changed (follow-up: use the same helper there). | `binding-expiry.int.test.ts` (zero-width reason refused); web test |
| R-6 P3: the form could block silently | **Fixed**: choosing `owner` resets the terms; a terms problem the reason field does not hold is shown next to the submit button (`role=alert`). | web test "never blocks silently" |
| R-7 P3: the minimum end equalled the plan lifetime | **Fixed**: minimum 30 minutes (the access plan lives 15), so an end is always at least 15 minutes after the latest possible apply; contract, server message and docs updated. | `binding-expiry.int.test.ts` refuses 14, 15 and 29 |
| R-8 P3: free text in permanent audit without a warning | **Fixed**: the service-account name and key-label inputs say "kept permanently in the audit log. Do not enter personal data."; `audit.md` and `identity.md` note it. | web suite |

### 5.1 Results after the fixes

Runs on `8fd1e48` (this container, PostgreSQL test containers):

| Check | Result |
|---|---|
| `packages/auth` integration | 156 passed (12 files) |
| `packages/control-store` integration | 119 passed (10 files) |
| `apps/server` integration (incl. the dispatch cases) | 435 passed (35 files) |
| `apps/server` unit (incl. `dispatch-coverage`) | 223 passed |
| `packages/contracts` | 222 passed |
| `apps/web` | 2552 passed |
| `bun run test:e2e` | 52 passed (10 files) |
| `bun run --cwd apps/web build` | pass; entry 298.0 of 308.0 kB |
| typecheck, `check`, `verify:generated`, `golden:history origin/main` | pass |

## 6. Review REV-ACC round 2 and the merge of `main` after #81

`origin/main` at `b7a33556` (#81 WEB-2, #82 AGT) was merged, so the diff against `main` is ACC
only.

| Finding | Resolution |
|---|---|
| R-9 P1: `audit_search` v3 collided with AGT's v3 on `main` | **Fixed**: AGT's v3 kept; the `access` member and the actor-change description are layered on it as **toolVersion 4** (append-only pin); the four MCP catalog digests re-pinned; the replay `plan-staging.modern` re-recorded (only `subject.targetPath` differs from `main`); `golden:history origin/main` passes. |
| R-10 P2: `bun run boundaries` failed (the Web App imported runtime from contracts) | **Fixed**: the Web App has its own copy in `apps/web/src/lib/text/meaningful.ts` (the boundary admits only types from contracts); `apps/web/test/text/meaningful.test.ts` asserts both copies give the same answer on the same inputs. |
| R-12 P3: Hangul fillers passed as a reason | **Fixed**: U+115F, U+1160, U+3164 and U+FFA0 are removed with the format characters before the letter-or-digit test, in both copies; tests in `binding-expiry.int.test.ts` and the parity test. |
| R-13 P3: the minimum end and an approval wait | **Explained**: the end counts from planning also while an approval is awaited; the form's hint and `authorization.md` §3.2 say a long wait shortens the access and a release after the end creates nothing. |
| R-8 P3 | Done in round 1 (§5). |

**Follow-ups (not done here):**

- **R-11**: the dispatch re-check of the access kinds holds the base permission only; the
  owner-only, anti-escalation and policy-safety rules are not evaluated again at dispatch (an
  owner demoted to admin between apply and dispatch). Recorded as OD-85's remainder; the fix is
  `reevaluateAccessPlan` for the recorded actor in the dispatch transaction.
- **Reason fields of other workstreams** (break-glass, session cancel and terminate, drift
  acceptance, retirement, operation actions) still use `trim()`; they should use the same
  `meaningfulText` normalization.

Results after the merge and round 2 (this container): typecheck, `check`, `boundaries`,
`golden:history origin/main` (b7a33556: frozen bundles identical, 1 newly pinned tool version)
and `verify:generated` pass; `packages/contracts` 231, `packages/auth` integration 156 (plus the
re-run of `binding-expiry` 7 after R-12), `apps/server` unit 227 and integration 454, `apps/web`
2553 (the parity test re-run after R-12), `bun run test:e2e` 52, web build entry 298.0 of 308.0 kB.

## 7. Merge of `main` after #86 (approvals)

`origin/main` at `0a453454` was merged (`98732470`). APR added the bundles
`authorization-windows` and `step-up-plan-sets`; the role-binding-expiry bundle now depends on
both heads (`operation-expired-lease-cancel` and `step-up-plan-sets`), so the Control Store's
bundle order is fixed and single-headed again. Results on the final tree: typecheck, `check`,
`boundaries`, `golden:history origin/main`, `verify:generated`, `secrets` pass;
`packages/auth` integration 156, `packages/control-store` unit 28 and integration 119,
`apps/server` unit 227 and integration 481, `apps/web` 2569, `packages/contracts` 231,
`bun run test:e2e` 52, web build entry 299.7 of 308.0 kB.

## 8. Round-2 walkthroughs (UXT-3, UXT-4 on `main` 694e65c9): server, contract and CLI part

The branch was fast-forwarded to `origin/main` (`694e65c9`, after #87). The Web App part waits
for WEB-1 (catalog split).

| Finding | Server, contract and CLI resolution | Web part |
|---|---|---|
| UXT-3 N-1 (P2): the incident role that reads rows also plans and applies migrations, unsaid | The binding plan's summary carries "What the role allows there" (the role's permissions); [OD-96](../../../00-product/open-decisions.md#od-96-a-built-in-incident-role-that-reads-rows-and-nothing-more) opened (a rows-only role: options, default (b) disclosure). | the form names the permissions before planning |
| UXT-3 N-2 (P2): plan and confirmation of a time-bound grant show no end, purpose or reason | Summary sentence "… until {ends} [as incident access]" or "… with no end", facts "Access ends", "Purpose", "Reason". | rendered from the summary |
| UXT-3 N-3 (P2): "Remove the role not named … on an unknown scope" | The removal summary reads the binding's role, scope and end. | rendered from the summary |
| UXT-3 N-4 (P2), UXT-4 N2 (P2): a person never sees their access end, and after it ends sees "Page not found" | `GET /me`: own bindings with `scopeName` and `expiresAt`, `recentlyEnded` (own bindings ended in the last 7 days); every binding view carries `scopeName`; CLI `access bindings` shows the scope name and an `ENDS` column. | account page and "your access to X ended at T" in place of "not found" when `recentlyEnded` names the target |
| UXT-4 N1 (P2): three different minimum ends | One minimum, 30 minutes: contract, server and docs agree (the report said 15 before R-7). | the form's shortest end becomes 30 minutes |
| UXT-3 N-13 (P3), UXT-4 N14 (P3): a staging grant framed as production | `coversProduction` is read from the registry for target and environment scopes (`false` for nonprod, so the frame says not production); global, product and project scopes stay `true` (fail closed); removal plans carry it too. | none needed |
| UXT-3 N-7 (P3): the review shows only a pseudonym for the granter | `grantedBy.displayName` in the access review. | shown next to the label |

Tests: `apps/server/test/http-approval-ux.int.test.ts` (summary facts of a plain, an incident
and a removal plan; production flag of a production and a staging grant),
`packages/auth/test/binding-expiry.int.test.ts` (`recentlyEnded` after the end),
`packages/auth/test/access-review.int.test.ts` (own bindings with scope names, granter name),
`apps/cli/test/backups.test.ts` (bindings list with scope name and `ENDS`).

Not done, with the reason:

- **UXT-3 N-12 and UXT-4 N14 (plan subject without the target)**: putting a target-scoped
  binding's target into the plan subject would change which people may read the plan and which
  policy rules apply to it (the access plans are judged at the installation). That is a
  decision for the approvals and access owners, not a P3 fix. The frame itself is corrected by
  N-13.
- **UXT-3 N-6, N-8, N-9, N-10, N-11**: refusal texts and break-glass wording (WEB, BG, AGT).

## 9. Review REV-ACC round 5 (on `baba2ea0`: merge, no P0 to P2) and its P3s

| Finding | Resolution | Proof |
|---|---|---|
| R-16: an empty environment could be re-tiered after a plan said "production: no" | An environment scope reports its tier only while it holds a live target; otherwise `unknown` (treated as production). | `access-review.int.test.ts`: an environment with a target is `false`, an empty one is `unknown` before and after re-tiering. |
| R-17: a service account's "allows" list named human-only permissions | The list leaves out the human-only permissions for a service account. | `http-approval-ux.int.test.ts`: an operator binding for a service account lists `nodes.operate`, not `plans.approve`, `restore.execute` or `diagnostics.read_sensitive`. |
| R-18: `/me` read the whole binding history | `recentlyEndedBindings`: the 7-day window on the database clock and `LIMIT 50` in SQL. | `binding-expiry.int.test.ts`: a binding ended 8 days ago is not listed. |
| Pre-existing (Wave 3A): `GET /role-bindings` cut at `limit` with `nextCursor` always null | `pageRoleBindings`: state filter in SQL, `limit + 1`, keyset cursor `rb1_…`, foreign cursor `VALIDATION_FAILED`; the CLI `access bindings` follows it. | `access-review.int.test.ts` (more than 520 bindings over pages of 100), `http-auth.int.test.ts` (REST pages), `apps/cli/test/backups.test.ts` (`--all` reads both pages, `--limit 1` names `--cursor`). |


## 10. Round-2 walkthroughs: the Web App part (after WEB-1, `main` 53eceba3)

`origin/main` (`53eceba3`, WEB-1 #95 and #94) was merged; the messages live in the per-area
chunks (`apps/web/src/lib/i18n/chunks.ts`): the binding form and the access review in `admin`
(`accessLifecycle`), the account page in `auth` (`account`), the target page in `app` (`target`).

| Finding | Web App resolution | Proof (`apps/web/test/`) |
|---|---|---|
| UXT-4 N1: three minimum ends | The binding form offers "After 30 minutes" (the server minimum) as the shortest end. | `access/access-lifecycle.test.tsx`: the options start `''`, `30`, `60`; `validForMinutes: 30` is sent. |
| UXT-3 N-1: the role's reach unsaid before planning | "What this role allows (n permissions)": a disclosure under the role's description listing its permissions from `GET /roles`; the plan names them too. | `access/access-lifecycle.test.tsx`: the developer role lists `targets.read` and `migrations.plan`; axe clean. |
| UXT-3 N-4, UXT-4 N2: a person never sees their access or its end | The account page's "Your access": each live binding with role, scope name (untrusted-name pattern; "Everything (global)"; a scope the registry no longer names is said so) and its end or "No end"; "Recently ended" lists `recentlyEnded` with when and whether the end passed or it was removed; a server without `recentlyEnded` shows no such part. | `account/account-page.test.tsx`: two live, two ended, markup in a scope name stays text, axe clean; the empty and absent cases. |
| UXT-3 N-4, UXT-4 N2: "Page not found" after access ends | A target path the server does not show reads `/me` afresh once; when a recently ended own binding covers the path (target path, `product/environment`, `product/project`, product slug, or global) and no live own binding covers it, the page says "Your access ended" with the role, when and whether it reached its end or was removed, and links to the account page. Every other path keeps the one "Page not found" (UXT-3 F-7), so nothing is told to someone who never held access there. | `target/layout.test.tsx`: an expired target binding, removed environment, project and product bindings; a different path, a live covering binding and a server without `recentlyEnded` keep "Page not found". |
| UXT-3 N-7: only a pseudonym for the granter | The review card shows the granter's display name (untrusted-name pattern) beside the audit label; the label alone without a name; "First-owner setup" for bootstrap. | `access/access-lifecycle.test.tsx`: hostile name inert, label shown, no name falls back to the label. |

Checks on the merge plus this part: web 2771 tests (194 files, incl. `i18n/catalog-chunks` and
module-scope keys), the build with budgets (catalog-admin 16.7 of 20 kB, catalog-auth 6.4 of 8 kB,
catalog-app 34.6 of 40 kB), typecheck, check, boundaries, `golden:history origin/main` (no MCP pin
change), `verify:generated`.

### 10.1 Review REV-ACC round 6 (on `c874edb3`: merge, no P0 to P2) and its P3

| Finding | Resolution | Proof |
|---|---|---|
| R-19: an ended global or product binding made even a nonexistent path under it say "Your access ended" | Only an ended **target** binding proves the path named a database; it keeps "Your access ended". Under an ended global, product, project or environment binding the page says "Your access here may have ended": there is no database to show at this address, the role and scope kind that ended and when, and the same hint as "page not found". | `target/layout.test.tsx`: every broad scope hedges with the not-found hint; a path that never existed under an ended product binding hedges and never says "covered this database". |
