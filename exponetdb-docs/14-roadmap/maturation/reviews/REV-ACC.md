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
