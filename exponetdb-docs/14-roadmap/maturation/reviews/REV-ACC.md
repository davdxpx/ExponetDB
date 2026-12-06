# REV-ACC: independent review of workstream ACC

| | |
|---|---|
| Reviewed | `feat/maturation-access-lifecycle` at `8648e96`, ACC's own commits only (`ef69751`, `2dbb46d`, `5395e97`, `abfa8e5`, `8648e96`; base `origin/feat/maturation-web-patterns`) |
| Author's report | [`reports/ACC.md`](../reports/ACC.md) |
| Reviewer | REV-ACC (adversarial, did not write the code) |
| Date | 2026-12-05 |
| Accepts | nothing; no gate is passed by this review |

## Verdict

**Merge after fixes.** Fix before merge:

- **P1 · R-1** Access operations are not re-checked against the applier's live authority at dispatch, so a queued access change (create or delete a binding, policy setting, enable or erase an identity) still runs after the applier's time-bound binding lapses. ACC's main claim, "a lapsed binding grants nothing from that instant", does not hold for these operations. CONFIRMED.
- **P1 · R-2** `GET /access-review` drops results silently. The contract admits `limit` up to 500, but the handler turns any value above 200 into 50, and the response always says `nextCursor: null`. The Web App asks for 500, so the review page shows at most 50 bindings as if that were the complete list. CONFIRMED.

The rest of ACC holds up under probing:

- The database clock is used throughout, and the boundary at the end instant is consistent (`>` for live, `<=` for lapsed and the expiry mark).
- Every `loadGrants` caller sees the end: the authorization engine, `planAuthorityHolds`, approvals at release and at dispatch, consent, machine authority and the views.
- The bounds and the incident preset are enforced on the server.
- The bundle is additive and the guard is sound.
- No secret reaches audit or the review.
- Frozen formats are unchanged.

The P2 and P3 items below can follow.

## Checks run (this container, PostgreSQL 17 test containers)

| Check | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check` | pass. A first run failed only on the reviewer's own untracked probe file, which was then removed. |
| `bun run boundaries`, `secrets`, `verify:generated`, `golden:check` | pass |
| `bun run golden:history origin/main` (`5a49f2b`) | pass: 453 vectors unchanged, 0 new; 21 frozen bundles byte-identical; 41 MCP tool versions unchanged, 1 newly pinned (`audit_search` 3) |
| `packages/auth` unit / integration | 125 / 159 passed. The integration count includes the reviewer's 4 probes, which were run and then removed. |
| `packages/control-store` integration | 118 passed |
| `packages/application` unit | 79 passed |
| `apps/server` unit | 218 passed |
| `apps/server` integration: `http-auth`, `http-migrations`, `server` | 72 passed |
| `apps/web` | 2550 passed (171 files) |

The reviewer's probes are not committed, because this review does not change ACC's code. They were `packages/auth/test/zz-rev-acc-probe.int.test.ts` and `apps/server/test/zz-rev-acc-http.int.test.ts`, run against the test containers. Their scenarios and output are quoted below.

## Findings

### R-1 · P1 · CONFIRMED: a lapsed applier's queued access operation still executes

- **Where:**
  - `apps/server/src/composition/access.ts` `workerDispatchAdmission`: its list of covered kinds has no `access.*` kind.
  - `packages/auth/src/access/operations.ts`: `checkBindings` of the access kinds checks the content bindings, not the applier's authority.
  - `packages/auth/src/approvals.ts` `releaseIfReady`: re-checks the approvers, not the applier.
  - `reevaluateAccessPlan` runs only at apply (`access/apply.ts:100`).
- **Scenario:**
  1. An admin holds `admin` with `validForMinutes: 60`.
  2. They plan and apply a role binding for someone else. It is queued, or it waits for an approval.
  3. Their binding lapses.
  4. The worker then dispatches the operation. Nothing re-reads the admin's authority, so the binding is created.
  5. Under F-3 the completion event now names the lapsed admin as `actor`.

  The approval wait makes the window as long as the approval takes. The same gap exists for a binding revoked by an operation; it predates ACC. ACC is what makes it a designed, routine path: incident access and time-bound admins exist to end, and the report promises that they end at once.
- **Evidence:** PROBE-5 (auth harness; same `KindRegistry` of access kinds as production; the production worker's admission does not cover them either):
  1. The admin gets `admin`, global, 60 minutes.
  2. The admin plans a `viewer` binding for a third person, and `apply` returns `accepted queued`.
  3. `lapse(adminBinding)` moves the end into the past.
  4. `work()` returns `{"kind":"access.role_binding.create","state":"succeeded","applyOutcome":"applied","verificationOutcome":"passed"}`, and the third person holds 1 binding.

  The approval-release variant was traced, not run: PLAUSIBLE.
- **Fix:** add the worker-executed access kinds (`access.role_binding.create/delete`, `access.policy_settings.update`, `access.identity.enable/erase`) to the dispatch admission's `planAuthorityHolds` set, which already uses `loadGrants` and therefore `liveBinding`. Alternatively, make those kinds' `checkBindings` re-run `reevaluateAccessPlan` for the operation's actor. Either way the outcome should be `GRANT_REVOKED`. Add a regression test that lapses the applier between apply and dispatch, and one where an approval arrives after the lapse.

### R-2 · P1 · CONFIRMED: the access review is silently truncated

- **Where:**
  - `packages/contracts/src/rest/routes.ts` `listAccessReview`: `page(500, 200)`.
  - `apps/server/src/interfaces/http/api.ts` `limitOf`: anything not in 1..200 becomes 50.
  - `packages/auth/src/access/review.ts`: `LIMIT $2` and always `nextCursor: null`.
  - `apps/web/src/features/access/access-review-page.tsx:31`: `limit: 500`.
- **Scenario:** an installation with more than 50 live bindings opens `/access/review`. It sees 50 rows and no sign that more exist. Rows are ordered `no_end DESC, binding_id`, so the cut first drops time-bound bindings, then the newest no-end ones. Below 200 bindings, any `limit` smaller than the true count also cuts silently, again with `nextCursor: null`. The Web App's truthful-state registry exempts "partial" for this page on the claim that the API answers one complete page, and that claim is false. This breaks principle 5 (truthful reads) on a security review surface.
- **Evidence:**
  - HTTP probe over the real public app: 74 live bindings, `reach=all`.

    | Query | Items | `nextCursor` |
    |---|---|---|
    | default | 74 | `null` |
    | `limit=200` | 74 | `null` |
    | `limit=201` | 50 | `null` |
    | `limit=500` | 50 | `null` |

  - PROBE-1 (service level): 4 production-reaching bindings with `limit: 2` return 2 items, `nextCursor: null`.
- **Fix:** give the handler the contract's bounds; `limitOf` is shared, so give it a per-route maximum. Fetch `limit + 1` rows, and either return a real cursor or a `truncated: true` flag that the page renders as partial. Then drop the "partial" exemption in `apps/web/test/truthful-states/registry.ts`. Add a REST test with more rows than the limit.

### R-3 · P2 · CONFIRMED (code): the review is not "read at one database instant"

- **Where:** `review.ts` runs two statements outside a transaction: the review query, then `listRoleBindings`. `authorization.md` §3.3 says "read at one database instant (`observedAt`)".
- **Scenario:** a binding created between the two reads is missing, and one that ends between them is skipped. Skipping is handled and is safe. The risk is that the documented guarantee is untrue, and `observedAt` is taken from the first statement only.
- **Fix:** run both reads in one `REPEATABLE READ` read-only transaction, or derive the binding view from the first query. Otherwise correct the document.

### R-4 · P2 · PLAUSIBLE: F-3 changes who the audit names as actor of access completions, and `audit_search` filters see it

- **Where:** `AccessKind.audit`.
- **Scenario:** completion events of access kinds used to have actor `system:worker`. They now have the human applier, and `client.kind` is `web`/`cli`. An actor filter (`actor=`) or a client filter on audit search now returns these worker-written events under the person. This is intended by F-3, and the worker is kept as `changes.executor`. However:
  - Combined with R-1, an event can name as actor a person who held no authority when the change ran.
  - The value of `actor` changes for an existing action across versions (before and after this change). Consumers counting "human actions" (UI, exports, the planned external audit export) need to know. `audit.md` §2 states the new rule, but no note in the API change log or the MCP tool's `toolVersion` 3 description says the actor semantics changed, only that the output gained `access`.
- **Fix:** fix R-1 first. Say in `audit.md`, and in the `audit_search` description, that from the ACC release on, the completion events of worker-executed access kinds name the applier, so the read surface has one stated rule.

### R-5 · P3 · CONFIRMED: an incident reason of invisible characters passes

- **Where:** `checkBindingTerms` uses `reason.trim() === ''`.
- **Evidence:** PROBE-4. A reason of `'​'` (zero-width space) is accepted for `purpose: incident`. All other bounds are refused with `VALIDATION_FAILED`: 0, −5, 15.5, 14, 525601, NaN, ∞, incident on global scope, incident as admin, incident at 1441 minutes, incident without an end, whitespace-only reason, owner with an end.
- **Fix:** require at least one letter or digit (`/[\p{L}\p{N}]/u`), or strip `\p{Cf}` before the emptiness check.

### R-6 · P3 · PLAUSIBLE: Web App binding form blocks silently when the role is switched to owner with incident checked

- **Where:** `binding-form.tsx` and `binding-terms.tsx`.
- **Scenario:** check "Incident access", then select the role `owner`. `incidentProblem` returns a problem, so submit returns early. That problem is rendered only in the reason field, and `BindingTermsFields` renders no reason field for `owner`. The person clicks submit and nothing happens.
- **Fix:** reset `terms` to `NO_TERMS` when the role becomes `owner` (the body already omits the terms for owner), or show the terms error next to the submit button.

### R-7 · P3 · CONFIRMED (code): the 15-minute minimum end equals the plan lifetime

A binding planned with `validForMinutes: 15` and applied or approved near the end of the plan's 15 minutes lives for seconds. This is safe: a plan applied after its end is `PLAN_STALE`, and the guard refuses an insert with a past end. It is surprising to the person granting. Consider a minimum measured from apply, or state it in the UI hint.

### R-8 · P3 · CONFIRMED (code): permanent audit now stores free text a person typed

`service_account.created` now carries `name` (the account display name), and `api_key.created`/`revoked` carry `label`. These are written into the append-only chain and cannot be erased. Identity erase does not reach them. `AuditReasonSchema` already warns "must not contain personal data", but the key-label and account-name inputs in the Web App carry no such warning. The incident reason field does show `audit.reason.warning`. Add the same warning to those inputs, or keep only generated labels in audit.

## Verified and found sound

- **Clock.** Every end and liveness test uses `clock_timestamp()`:
  - `endAfter`, `liveBinding`, the sweep, the guard and the apply-time `expiresAt` check.
  - The app clock is used only for ids and the audit writer.
  - The boundary is consistent: live iff `expires_at > now`; lapsed and markable iff `<= now`.
- **All readers of authority.**
  - `loadGrants` covers the engine, `planAuthorityHolds` (E27 for the covered kinds), `approvalsHold`/`liveApprovals` (an approver whose binding lapsed stops counting), consent and machine authority.
  - Owner-only queries (`facts.isOwner`, `operator.ts`, `failures.ts`, `breakglass.ts`, `callerIsOwner`) are unaffected, because the owner role cannot carry an end (CHECK `role_bindings_owner_never_expires`).
  - Access tokens carry no cached role grants.
- **Bounds and preset.**
  - Planning refuses every out-of-range or non-integer value, the incident preset on other roles or scopes, and an end over 24 h (PROBE-4).
  - The content is server-built and hash-bound, so a tampered body cannot add an end or a purpose.
  - `purpose: incident` confers no privilege; it only restricts. A client that is not web or CLI cannot reach `planRoleBinding` (HUMAN client kinds).
  - An end cannot be extended or removed: the guard refuses any change of `expires_at`, and the frozen `role_binding_guard` allows only active → revoked.
- **Bundle.**
  - Additive: one nullable column, a wider reason check, two constraints, an index, a new guard. It depends on the latest bundle (`01M6VGR6HJW1C82CC3N1ADVWVK`).
  - No new grants: the existing worker INSERT/UPDATE column grants suffice, and `verify.sql` asserts that `serve` cannot write.
  - Frozen bundles are byte-identical, and the upgrade test lists the new id.
  - The trigger order (`role_bindings_expiry_guard` before `role_bindings_guard`) is harmless, because the CHECK against `created_at` runs after both.
- **Audit.**
  - The actor comes from `operations.operations` (server-written), so it cannot be forged by a caller.
  - No key secret or verifier is in the events or the review: `api_key.created` has `apiKeyId`, label, scopes, tiers and lifetime only.
  - The chain verifies in the tests. `audit/v1` and `ac1` are unchanged (golden history).
  - The read projection's `access` member is filtered member by member through the contract schema.
- **Contracts.** Additive. Generated artifacts are current. `audit_search` toolVersion 3 is pinned with a new digest (the output schema changed), and the catalog digests are re-pinned.
- **Reads.**
  - `/access-review` and `/policy-settings` need `access.read` / `policy_settings.get` from a person.
  - Errors stay errors: an unresolvable rule raises `CONTROL_PLANE_DEGRADED`, and stored oddities raise `INTERNAL`.
  - Untrusted labels are rendered through `UntrustedName`. No `dangerouslySetInnerHTML` was found.

## Re-review after the fixes (2026-12-05, ACC head `669d0b1`)

Scope: ACC's own commits since `8648e96`. These are `d80f44a` (R-1), `8fd1e48` (R-2, R-3, R-5, R-6, R-7) and `669d0b1` (report). Content from `origin/main` (merge `fa6fc0b`) and WEB-2 (`f32719f`) is excluded, except where it meets ACC's changes. The reviewer's probes were run and then removed, as before.

### Verdict

**Merge after fixes.** Two items block the merge:

- **R-9 · P1 · CONFIRMED: `audit_search` toolVersion 3 now collides with `main`.** After ACC merged `main` at `fa6fc0b` (base `5a49f2b`), `origin/main` moved to `4e672e0`. That commit merged AGT (`57e17d4`, `ee7a25f`, `a4ca0ba`), and AGT pinned its own `audit_search` **v3** as `sha256:83ecb69d…`. ACC pins v3 as `sha256:d3ea6ee6…`.
  - `bun run golden:history 5a49f2b` passes: 41 tool versions unchanged, 1 newly pinned.
  - `bun run golden:history origin/main` fails with `audit_search version 3 names another digest; a changed definition is a higher toolVersion`. It also reports that the branch lacks main's newer pins, because the branch is behind.

  The premise "v3 was never released and is not on main" no longer holds. Fix: merge current `main`, then put ACC's `access` member on top of AGT's v3 definition as **toolVersion 4**, with a new pin. Re-pin the catalog digests and the MCP replay. Then run `golden:history origin/main` again. ACC's report §4 anticipated exactly this.
- **R-10 · P2 · CONFIRMED: `bun run boundaries` fails.** `apps/web/src/features/access/binding-terms.tsx` imports the runtime function `meaningfulText` from `@exponetdb/contracts`. That breaks the rule `web-contracts-types-only`. The failure reproduces on the clean tree at `669d0b1` plus this review file: `apps/web/src/features/access/binding-terms.tsx → packages/contracts/src/index.ts: web-contracts-types-only`. CI's boundaries step would be red. Fix: move `meaningfulText` to a package the Web App may import at runtime, or keep a web-side copy that a test pins to the contract's behavior.

The earlier findings are resolved as follows.

| Finding | Status | Evidence |
|---|---|---|
| R-1 | **Fixed** | See below. |
| R-2 | **Fixed** | Keyset paging, `limit + 1`, real cursor, the handler honors `page(500, 200)`, the Web App loads more and shows partial. |
| R-3 | **Fixed** | One statement per page; `now` is a CTE referenced twice, so it is materialized once; `observedAt` belongs to that page. |
| R-4 | **Fixed in docs** | `audit.md` and the `audit_search` description now state the rule that the actor is the applier. The pin is superseded by R-9. |
| R-5 | **Fixed**, residual R-12 | See below. |
| R-6 | **Fixed** | The form resets the incident terms for `owner` (web tests). |
| R-7 | **Fixed**, residual R-13 | Minimum 30 minutes, against a plan lifetime of 15 minutes. |
| R-8 | open (P3) | Unchanged; can follow. |

### R-1 (`d80f44a`): verified

The production `workerDispatchAdmission` now passes the five access kinds as `authorityOnly`. For those kinds it runs `planAuthorityHolds` (live bindings through `loadGrants`) and `approvalsHold`, and skips `recheckAtDispatch`. A refusal gives `GRANT_REVOKED`/`not_started`. Probes appended temporarily to `apps/server/test/http-auth.int.test.ts` used the real public app, the production admission and PostgreSQL 17. 38 of 38 passed, including ACC's own three new tests.

| Probe | Result |
|---|---|
| Normal path, `access.role_binding.delete` by an admin | `succeeded` |
| Normal path, `access.identity.enable` by an admin | `succeeded` |
| Normal path, `access.policy_settings.update` (tightening `data.read`) by an admin | `succeeded` |
| Applier lapses between apply and dispatch | `GRANT_REVOKED`, nothing applied (ACC test) |
| Approval arrives after the applier lapsed | `GRANT_REVOKED` (ACC test) |
| **Approver's own binding lapses** after approving and before dispatch: an admin plans an erase, a time-bound admin approves (queued), the approver lapses, the worker runs | `failed`, `not_started`, `PLAN_STALE`. The approval no longer counts. |

- **API key or service account:** all five kinds are `humanOnly` with `HUMAN` client kinds, so a service actor cannot apply them. `planAuthorityHolds` would also re-check the client grant.
- **Resume or retry:** the admission runs at `start`. A worker that dies after `start` leaves the operation `running`, and it goes to reconciliation (`needs_reconciliation` → `reconcile`). It is never re-executed. No path reaches `execute` without the admission.
- **Residual window:** `start` and `execute` are separate transactions, so a lapse in the milliseconds between them is not caught. This is acceptable and true of every covered kind.
- **Skipping the registry policy re-check:** that check never evaluated access plans; the old exemption text says it "refused every one". So nothing is lost relative to before. The access engine's own policy (`reevaluateAccessPlan`) still runs only at apply. See R-11 for what that leaves open.

### New findings

- **R-11 · P3 · PLAUSIBLE: the dispatch re-check covers the base permission only.**
  - `planAuthorityHolds` checks `access.manage` (or `policy.manage`) on the plan's subject. It does not repeat the access engine's apply-time rules: owner-only loosening (`access.policy-safety`) and the escalation check (`grantsNotHeld`).
  - Example: a person who is both owner and admin applies a loosening of `approval.self-approval` that waits for an approval, and loses the owner binding before dispatch. The person still holds `policy.manage` through admin, so the change runs.
  - This needs two bindings and an approval wait. Re-running `reevaluateAccessPlan` at dispatch for the access kinds would close it, and it is OD-85's remaining option. It can follow.
- **R-12 · P3 · CONFIRMED: `meaningfulText` residuals.**
  - Refused: zero-width space and joiners, bidi controls (U+202E, U+2066, U+200F), combining marks only, NBSP, ideographic space, Braille blank, tag characters, variation selectors, a lone `.`, emoji only.
  - **Accepted although invisible:** the Hangul fillers U+3164, U+115F and U+FFA0 (category `Lo`).
  - Mixed text such as `U+202E` + `abc` is accepted, with the control removed.
  - Fix: also reject the Default_Ignorable code points, or treat letters in that set as empty.
- **R-13 · P3 · CONFIRMED (code): the minimum end holds only without an approval wait.** A time-bound grant that waits for approval reaches dispatch at whatever time the approval arrives. With a 30-minute end and an approval at minute 29, the binding lives about a minute. It is safe, because a passed end is `PLAN_STALE` and the guard refuses it. The doc comment "at least 15 minutes" should say "when applied without an approval wait".

**Reason fields not guarded by `meaningfulText` (follow-ups, not ACC's scope):**

- Required, `trim()` only, so zero-width text passes:
  - `POST /operations/{id}/force-release` `reason` (`application.ts` `planForceRelease`)
  - `POST /projects/{id}/bundle-revisions/purge` `reason` (`planRevisionPurge`)
  - out-of-band recovery `reason` (`auth/operator.ts`)
- Required, length check only:
  - break-glass activation `reason` (`z.string().min(20)`: twenty zero-width spaces pass)
  - restore/recovery `reason` (`backups.ts`, `untrustedText(1000)`)
  - execution-role exception `reason` (`registry.ts`)
- Optional:
  - identity disable `reason`
  - OAuth grant and client revoke `reason` (`oauth/views.ts`)
  - API key revoke `reason`
  - backup repository detach `reason`

### Paging (R-2/R-3), probed

- **Ties are impossible:** binding ids are unique, and the order is `no_end DESC, binding_id ASC`. The cursor predicate (`no_end < c OR (no_end = c AND id > x)`) matches that order.
- **Crossing the no-end/time-bound boundary:** a probe with 10 live bindings (6 without an end, 4 with one) paged at `limit: 1` gave 10 pages. Their concatenation equals the single 500-row read, in order (`zz-rr-paging`, passed).
- **Bounds:**
  - A malformed cursor is `VALIDATION_FAILED`.
  - The cursor is not bound to `reach`; switching `reach` mid-way only filters. Harmless.
  - The handler applies `max 500 / default 200`; values outside are refused by the contract first.
  - ACC's own test pages 520 or more rows over 2 pages with no loss.
- **Bindings changing between pages:**
  - Each page is its own instant, as documented.
  - New bindings get larger, time-ordered ids, so they appear on later pages.
  - A binding that lapses between pages simply does not appear.
  - The Web App labels the combined list with the first page's `observedAt`, the older instant, which is the conservative choice.

### Bundle after the merge

`01M9426BME9AS2JV2C8Y5PZYD2_role-binding-expiry` now depends on `01M93WHEXTQ6JKYEVVJ236EH20` (`operation-expired-lease-cancel`), the newest bundle on `origin/main` (`4e672e0` adds none). ACC changed only that line since `8648e96`. `up.sql` and `verify.sql` are unchanged. Frozen bundles are byte-identical against `5a49f2b`.

### Checks run (re-review)

| Check | Result |
|---|---|
| `typecheck`, `golden:check`, `secrets`, `verify:generated` | pass |
| `check` | pass on the clean tree |
| `boundaries` | **fail (R-10)** |
| `golden:history 5a49f2b` | pass |
| `golden:history origin/main` (`4e672e0`) | **fail (R-9)** |
| `packages/auth` unit / integration | 125 / 157 passed (integration includes the 1 removed probe) |
| `packages/control-store` integration | 119 passed |
| `packages/contracts` | 222 passed |
| `packages/application` | 79 passed |
| `apps/server` unit | 223 passed |
| `apps/server` integration: `http-auth`, `http-migrations`, `server`, `http-audit-export` | 84 passed (separately 38 of 38 for `http-auth` with the probes) |
| `apps/web` | 2552 passed |

## Round 3 (2026-12-06, ACC head `614e343`)

Scope:
- The merge `0a10dc8` (current `origin/main` `b7a3355` into ACC).
- `614e343`.

The ACC delta was isolated by comparing two diffs, line numbers ignored:
- ACC's own diff against its old base, `git diff 5a49f2b 669d0b1`.
- ACC's diff against `main` now, `git diff origin/main 614e343`.

### Verdict

**Merge.** R-9, R-10, R-12 and R-13 are fixed and verified. No new P0 to P2 finding. R-8 and R-11 remain open as P3 and can follow; R-11 is now recorded under OD-85.

### What changed since `669d0b1`, beyond `main`

Only these hand-written changes:

- **R-9:** `packages/contracts/mcp-tool-versions.json` keeps AGT's `audit_search` v3 pin (`sha256:83ecb69d…`) unchanged and appends **v4** (`sha256:4b7cef6f…`). This is append-only, and ACC's earlier v3 pin `d3ea6ee6…` is gone.
  - `tools.ts` sets `toolVersion: 4`, and the description says "since v4".
  - The four catalog digests are re-pinned in `mcp-catalog.test.ts`, with a dated note.
  - `resources.md` names toolVersion 4.
  - The replay fixture `plan-staging.modern.jsonl` differs from `main` only in `subject.targetPath`: 2 exchanges, the staging path and null.
- **R-10:**
  - `apps/web/src/lib/text/meaningful.ts` is a Web App copy of `meaningfulText`, and `binding-terms.tsx` imports it.
  - `apps/web/test/text/meaningful.test.ts` checks that both copies give the same answer on 16 inputs: empty, blank, format-only, bidi, soft hyphen, real reasons and Hangul fillers.
  - The two regexes are textually identical.
- **R-12:** both copies strip `\p{Cf}` and U+115F, U+1160, U+3164 and U+FFA0 before the letter-or-digit test. `binding-expiry.int.test.ts` refuses an incident reason made only of fillers.
- **R-13:** `authorization.md` §3.2 and the Web App hint say the end counts from planning, also during an approval wait. A long wait shortens access, and an operation released after the end creates nothing.
- **R-11:** recorded as the remainder of OD-85 in `open-decisions.md`: the base permission only at dispatch, and `reevaluateAccessPlan` for the recorded actor would close it. This is a documentation change; the behavior is unchanged.
- `actions.ts`: the wave label of `access_review.list` changed from `'maturation'` to `'M'`. This follows `main`'s convention, which already uses `'M'` twice.
- **Unchanged from `669d0b1`:**
  - `api.ts`, `application.ts`, `views.ts`, `routes.ts`, `resources.ts` (contracts), `common.ts` (apart from R-12), `operations-engine.md` and `decisions.md` carry the same ACC delta as before.
  - The bundle is unchanged.
  - The generated artifacts are regenerated (`verify:generated` passes).

**Process note (P3):** the R-9 and R-10 changes were made inside the merge commit `0a10dc8`, not in their own commit. The review isolated them as described above. In `git log` without `--cc`, a reader does not see them as ACC changes. If the PR template's provenance check reads only non-merge commits, they would be missed. A separate commit is preferable next time.

### Checks (round 3, this container)

| Check | Result |
|---|---|
| `typecheck`, `check`, `golden:check`, `secrets`, `verify:generated` | pass |
| `boundaries` | **pass** (44 components) |
| `golden:history origin/main` (`b7a3355`) | **pass**: 453 vectors unchanged, 21 frozen bundles byte-identical, 80 MCP tool versions unchanged, 1 newly pinned (`audit_search` 4) |
| `packages/contracts` | 231 passed |
| `apps/server` unit | 227 passed (including `mcp-catalog`) |
| `apps/server` integration: `mcp-replay`, `http-auth` | 41 passed |
| `packages/auth` integration: `binding-expiry`, `access-review`, `access` | 33 passed |
| `apps/web` | 2553 passed (including the parity test) |

The integration suites were re-run after the test containers had stopped; the first attempt failed only with `ECONNREFUSED`.
