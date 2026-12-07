# Report BG-UI: break-glass v2 in the Web App and the CLI

| | |
|---|---|
| Workstream | BG-UI (BG-B in [`../status.md`](../status.md)): the interfaces of [`../discovery/break-glass.md`](../discovery/break-glass.md) §8.9 over the backend of [`BG.md`](BG.md) |
| Branch | `feat/maturation-break-glass-ui` (not merged; the orchestrating session integrates); `feat/maturation-break-glass` merged in at `0fdde92` (REV-BG fixes) |
| Decisions applied | D-1, D-2, D-3, D-4, D-6 of [`../decisions.md`](../decisions.md); no new decision |
| Accepts | nothing; every gate stays the owner's |
| Labels | IMPLEMENTED, TESTED LOCALLY, EXECUTED (end to end on the lab), NOT DONE |
| Commits | `228a8b8` (Web App), `073eba9` (CLI), `2cf88bd` (step-up page), `1a02c09` (walk fixes and the walk script), this report |

## 1. Screens (IMPLEMENTED, TESTED LOCALLY)

All new code is under `apps/web/src/features/break-glass/`; shared files
changed additively: `shell/app-shell.tsx` (one banner line), `plans/plan-page.tsx`
(one panel line), `plans/plan-title.ts` (two plan kinds), `shell/navigation.ts`
(notifications no longer waits for OD-21), `step-up/*` (the activation summary).
Messages are typed keys in `lib/i18n/messages/break-glass.ts`.

| Screen | Where | What it does |
|---|---|---|
| Break-glass block of a denied plan | `/changes/plans/<pln_…>`, `plan-panel.tsx` | Shown only when a rule of the plan is overridable (or a `break_glass` requirement). Reads `GET /me/break-glass-availability?plan=` and says one of: *activate* (external or degraded, naming the 30 min / 3 uses caps), *re-plan under my grant* (a grant the person holds names every rule), or *not available* with each refusal: sentence, code, what to do (PERMISSION_DENIED, BREAK_GLASS_UNAVAILABLE, _RULE_NOT_APPLICABLE, _ALREADY_ACTIVE, _LIMIT_REACHED, _REVIEW_OVERDUE, _NOTIFICATION_DEGRADED). A failed read says it failed, never "unavailable". Another person's (an agent's) plan falls back to the target's availability and says the person must plan the change themselves (D-6). |
| Activation dialog | from the block, a target overview ("Activate break-glass…" for an owner), `/settings/break-glass?target=&plan=` (the server's `activateUrl`) | Reads availability first and offers no form the server would refuse. Targets (1 to 5, add from the target list), rules with risk tier and what each protects (preselected from the plan), incident reference (grammar checked), reason (20 to 2,000, counter, personal-data warning, never prefilled), duration and uses within the tier caps (degraded caps when no channel), "Who is told" with the degraded acknowledgement checkbox, typed path for production, then the existing re-authentication (passkey or authenticator code; `withReauth`). Refusals keep the input and show code and remediation. Done: what was activated, how many owners were told, "Re-plan under this grant". |
| Re-plan | block and dialog | `POST /targets/{id}/migrations/plans` with the availability's `replan.body` and the grant; opens the new plan's review page, where Apply needs a fresh proof and the plan's approvals (D-4). |
| App-wide banner | under the header on every signed-in page, `banner.tsx` | Activator: each active grant "active on X until T (n of m uses)" with Revoke (no re-authentication). Owners and admins: the most urgent unacknowledged notification (escalation, activation, overdue review, …) with Acknowledge and the count of the rest. A target's pages: its active grants (count, until, rules) for owners and admins. Never a reason. A failed read says so; a 404/403 read shows nothing. Polls every 30 s. |
| Grants | `/settings/break-glass` | Owners and admins: every grant, filters state (all, active, ended) and review (due, overdue, open, done) in the address, facts (risk tier, mode, incident, client, review state, independent review, revocation and its reason, the reason as untrusted text), Revoke per active grant (optional reason), "Revoke all active grants…" (emergency stop, reason required, result counts). A person who may activate but not manage sees their own grants. |
| Grant detail and review | `/settings/break-glass/<bgl_…>` | Facts, Revoke, the uses with their operations and outcomes (links), plans under the grant, external deliveries, acknowledgements, the timeline in time order; the review: a checklist built from the record (ended, nothing running, uses verified, deliveries, acknowledgements, revocation or end, staging catch-up for staging rules), the independence indicator (the activator cannot record a review that must be independent; the button is disabled with the reason), the permanent note after a confirmation and re-authentication. |
| Notification inbox and channels | `/settings/notifications` (replaces "not available yet") | Own notifications (unacknowledged or all; partial when more than 50), Acknowledge; for owners and admins the webhook channels (name, state, host, last delivery), "Plan to disable/enable" and "Add a webhook channel…" (name, https endpoint, signing secret; the secret leaves the page when the dialog closes), each a plan opened on its review page. |
| CLI step-up confirmation | `/step-up#id=…` | A `breakglass.activate` step-up shows what its receipt is bound to (REV-BG F-3): targets with tier, rules, duration and uses, degraded mode, incident; never the reason. |

Layout: the dialog scrolls inside a bounded section on small screens, the
banner wraps, every list and form is a single column below `sm`; keyboard:
native controls, dialogs trap focus and return it, every action is a button
with a name that says the outcome.

## 2. CLI (IMPLEMENTED, TESTED LOCALLY)

`apps/cli/src/commands/breakglass.ts`, group "Break-glass"; the reference
is regenerated ([`15-cli/reference.md`](../../../15-cli/reference.md)).

| Command | Notes |
|---|---|
| `break-glass availability --target <t> \| --plan <p>` | the read above; prints the next command (activate, or plan under the usable grant) |
| `break-glass activate --target … (≤ 5) --rule … --reason … [--duration] [--uses] [--incident] [--plan] [--acknowledge-degraded]` | `REAUTH_REQUIRED` → a step-up bound to the exact activation (`activation: { targets, request }`), confirmed in the browser, then one repeat with the receipt and the same `Idempotency-Key`; `--no-input` exits 3; a missing degraded acknowledgement names `--acknowledge-degraded` |
| `break-glass list [--state] [--review] [--target] [--mine]` | `policy.manage` (owners and admins) or `--mine` (`breakglass.activate`); never prints a reason |
| `break-glass show <bgl_…>` | facts and timeline; the reason as data |
| `break-glass revoke <bgl_…> [--reason] [--admin]`, `revoke --all --reason … [--target]` | own without proof; `--admin` for another person's; `--all` is the emergency stop |
| `migration rollback\|resume --break-glass <bgl_…>` | like `migration plan --break-glass` |

Exit codes (`apps/cli/src/cli/exit.ts`): every `BREAK_GLASS_*` refusal is
4 (blocked), documented in [`15-cli/README.md`](../../../15-cli/README.md) §5.

## 3. Tests (TESTED LOCALLY)

| Command | Result |
|---|---|
| `bunx vitest run` in `apps/web` (component tests, jsdom, Testing Library, axe) | 174 files, 2559 tests passed |
| … of which `test/break-glass/*` (activation 20, banner 6, grants 5, detail 6, inbox 6), `test/settings/break-glass.test.tsx` 8, step-up 13, settings read states (stale detail, stale inbox) | passed |
| `bunx vitest run` in `apps/cli` | 13 files, 248 tests passed (`test/breakglass.test.ts` 14) |
| `bun run --cwd apps/web typecheck`, `bun run --cwd apps/cli typecheck` | pass |
| `bun run --cwd apps/web build` | pass; entry JavaScript 299.5 kB of 308.0 kB (route validators in `features/break-glass/search.ts`) |
| `bun run test:e2e` (CI's "Browser end-to-end": built Web App in Chromium against `serve` and PostgreSQL 17) | 9 of 10 files passed (37 tests: web-browser-surface, web-tour, web-axe light and dark, visual-regression 1440 and 390, csp-ui-surface, web-hostile-content, mcp-approval, …); `web.e2e` did not start because the CLI build fails in `packages/contracts/src/rest/breakglass.ts:398,403` (`Cannot find name 'URL'`, from the backend's REV-BG fix `0fdde92`, not this branch's code). With a local, uncommitted `/// <reference lib="dom" />` in that file the CLI built and `web.e2e` passed 15 of 15; the change was reverted. |
| `bun run check`, `bun run ui-safety`, `bun run third-party`, `bun run boundaries`, `bun run verify:generated` | pass |

States covered per screen: available (external, degraded), unavailable with
each reason, failed availability read, usable grant and re-plan, every
input check, degraded acknowledgement, refusal from the server with its
code, multi-target activation from the `activateUrl`, revoke (own, admin,
all), banner for the activator, for owners and admins (activation,
escalation first, acknowledge), for a target, nothing for others, failed
banner read; grants list facts, filters, failed and empty; detail timeline,
checklist, independence (activator blocked, other owner allowed), running
operation blocks the review, empty, failed, malformed id; inbox list,
acknowledge, filter, failed, partial, empty, stale; channels list, planned
change, new channel with validation and proof.

## 4. End to end on the lab (EXECUTED)

Lab: `bash tooling/dev/walkthrough/up.sh` built from this branch (image of
the working tree at `1a02c09`, after `down.sh --destroy`), then
`bun tooling/dev/walkthrough/break-glass-e2e.ts` (the walk is committed;
it stops `exdb-lab-walk-staging` and starts it again at the end). Run of
2026-12-06 (round 3 run, §11), exit 0. Screenshots in [`BG-UI/`](BG-UI/) (1440x900 at 2x,
stored at half size; 15 is a 390 px phone).

| # | Step | Who | Result | Evidence |
|---|---|---|---|---|
| 1 | `docker stop exdb-lab-walk-staging` | lab | staging unreachable | |
| 2 | Plan a production hotfix (new bundle adding a column to `orders`) | owner, REST | HTTP 201 `pln_01M944S8YM92DV5QYGN3SE9A1G`, decision `deny` (`migration.staging-evidence`, could not be evaluated) | |
| 3 | Open the denied plan | owner, Web | break-glass block: "can override: migration.staging-evidence", available in degraded mode, caps 30 min / 3 uses | [03](BG-UI/03-denied-plan-break-glass-available.png) |
| 4 | Activation dialog: reason, incident `INC-2026-1205`, 2 uses, degraded acknowledgement, typed path | owner | form filled; rule preselected from the plan | [04](BG-UI/04-activation-dialog-degraded.png) |
| 5 | Activate, passkey re-authentication | owner | active: grant `bgl_01M96GH0N18NEAZ95C0SNZDGS1`, `degraded_acknowledged`, owners told in product | [05](BG-UI/05-activated.png) |
| 6 | "Re-plan under this grant" | owner | new plan `pln_01M96GH1DQBG5YJAVP72H84FZQ`, "Overridden by break-glass: migration.staging-evidence", requires 1 approval | [06](BG-UI/06-plan-under-grant.png) |
| 7 | Apply with typed confirmation and passkey | owner | operation awaiting approval | [07](BG-UI/07-apply-confirmation.png), [08](BG-UI/08-applied-awaiting-approval.png) |
| 8 | Sign in as admin: banner "Break-glass was activated on demo/app/production …"; approve with passkey | admin | approved; before approving, the approvals row and the plan show the grant's end (round 3, §11) | [09](BG-UI/09-admin-banner-activation.png), [10](BG-UI/10-admin-approvals-grant-end.png), [11](BG-UI/11-admin-plan-grant-row.png), [12](BG-UI/12-admin-approved.png) |
| 9 | Watch the operation | | `op_01M96GH2QFAWWX3EF5CTHRHJXV`: `succeeded`, apply `applied`, verification `passed` | [13](BG-UI/13-operation-verified.png) |
| 10 | Banner for the activator on another page ("1 of 2 uses", Revoke) and the settings page at 390 px | owner | as described | [14](BG-UI/14-owner-banner.png), [15](BG-UI/15-phone-390-settings.png) |
| 11 | Revoke from the banner | owner | grant revoked (self, manual); banner gone | [16](BG-UI/16-revoke-confirmation.png), [17](BG-UI/17-revoked.png) |
| 12 | Inbox; grant page with checklist and timeline; review note, confirmation, passkey | admin | "You are not the activator: your review is independent"; checklist: ended, nothing running, 1 of 1 uses verified, in-product only, revocation by the activator, staging catch-up; review recorded | [18](BG-UI/18-admin-inbox.png), [19](BG-UI/19-grant-timeline-and-checklist.png), [20](BG-UI/20-reviewed.png) |

Found by the walk and fixed in `1a02c09` before the final run: the review
checklist counted `verified` while the server reports `passed` ("0 of 1
uses verified" for a verified use), and the dialog opened from a target
preselected every overridable rule (raising the tier to critical); it now
preselects only a denied plan's rules. An earlier run with one use showed
that a used-up grant leaves the activator's banner (correct: nothing left
to revoke); the final run asks for two uses to exercise Revoke.

Not exercised in the walk (covered by component tests only): Acknowledge
in the banner (the admin's activation notice was still unacknowledged at
the end, which the checklist shows truthfully), the webhook channel plans
(no receiver in the lab), the emergency stop, and the CLI against the lab
(the CLI was tested against the contract-checked fake API).

## 5. Open items (NOT DONE)

- **Merging `main`** conflicts in backend files
  (`packages/operations/src/driver.ts`, `apps/server/src/composition/access.ts`,
  `packages/control-store/test/registry-schema.int.test.ts`) between the BG
  backend and the stability work; left to the integration.
- **No break-glass test in `apps/server/test/*.e2e.test.ts`** yet: the
  activation flow is proven by the lab walk (`break-glass-e2e.ts`, §4) and
  the component tests; a CI e2e test needs a production target with an
  unreachable evidence target in the e2e harness.

- **The target banner for people who are not owners or admins**: the
  active-grant summary on target reads (`BreakGlassTargetSummary`) is not
  wired into `GET /targets/{t}` (BG.md §3, AGT); the Web App shows a
  target's grants only to `policy.manage`. A viewer or developer of the
  target sees the grant only through its effects. Needs the summary on the
  target read; the banner component is ready to use it.
- **Email channel**: the channel list shows `email` rows if they exist;
  creating one is not offered (OD-21, BG.md §3).
- **Co-sign / veto window** (D-3, OD-75) and the **out-of-band
  declaration** (§8.10): no UI, no backend.
- The CLI `activate` asks no local terminal confirmation of its own; the
  browser step-up shows the bound activation and is the confirmation
  (ADR-0026).
- `connections.replication-protect` is listed by the availability read as
  overridable (D-15, proposed OD-78); the dialog offers what the server
  lists, and connection plans take no grant.

## 6. Review REV-BGUI: resolution

Review: `reviews/REV-BGUI.md` on `feat/maturation-review-bgui` (`a044847`),
verdict "merge after fixes", no P0 or P1. Fixed in `e895581`; the walk
selector for the per-target typed fields followed in the next commit.
After the fixes: root `bun run typecheck` 29 of 29, Web App 2561 tests,
CLI 249 tests, `check`, `boundaries`, `ui-safety`, `third-party`,
`secrets` pass, entry bundle 299.7 of 308.0 kB. Lab rebuilt with
`up.sh --rebuild` from `e895581`, walk exit 0 (operation
`op_01M947D9APR5JCXNYTKJ4YH0CF`: succeeded, applied, verification passed);
the screenshots in `BG-UI/` were then from this run, now from round 3, §11 (05 now names the target by
path). `bun run test:e2e` still stops at the backend's contracts build
(`URL`, §5); nothing in this change touches what the nine runnable files
check.

| Finding | Resolution | Test |
|---|---|---|
| F-1 (P2) root typecheck red: DOM globals in `break-glass-e2e.ts` | The browser callback types its `document` through `globalThis`; URL waits use `waitForURL` and `page.url()`. Root `bun run typecheck`: 29 of 29 tasks pass | root typecheck |
| F-2 (P2) typed confirmation covered only the first production target | One typed field per production target, each must match its own path; nothing is sent until all match. **Server:** the activation request has no confirmation field, so the typed path is a Web App safeguard only. The server-bound proofs are the re-authentication (Web) and the step-up bound to every target (CLI, REV-BG F-3) | activation: two production targets, the first typed alone is refused |
| F-3 (P2) a deep link with someone else's plan dead-ended on PLAN_NOT_FOUND | On PLAN_NOT_FOUND the dialog asks about the link's target and says the plan is not the person's. It preselects nothing, sends no `basedOnPlanId` and offers no re-plan | activation: fallback test |
| F-4 (P3) result named targets by id | The result names targets by path (from the form) | activation: second-target test |
| F-5 (P3) CLI hard-coded degraded caps | Numbers removed; text points to `break-glass availability`, which prints the server's caps | cli: degraded refusal has no number |
| F-6 (P3) caps of the strictest offered tier | The duration hint says when the limit is the strictest offered rule's. Answered by the backend at `ba359c9` (§7) | — |
| F-7 (P3) banner not announced, could lag, lost focus | Notification and own-grant sentences are polite live regions. A strip leaves at its grant's `expiresAt` (a timer at the end, not the 30 s poll). Focus moves to the page (`#content`) after a revoke or acknowledge | banner: live region, expired strip dropped |
| F-8 (P3) no Idempotency-Key from the Web App | `ApiClient.operation` takes `idempotencyKey`. Activation sends one UUID per submission, kept across the proof repeat. Revocations: answered by the backend at `ba359c9` (§7) | activation: same key on the repeat |
| F-9 (P3) channel names as plain text; wrong scope hint on `revoke --admin/--all` | Channel names render as `UntrustedName`. A scope refusal of `--admin`/`--all` that names no scope is told `policy.manage` | inbox: bidi name shown by code point; cli: `needsManage` |


## 7. Adaptation to the backend at `ba359c9`

The backend answered three items of §6 (Web proof bound to the
activation, caps per risk tier, idempotent revocations); merged in
`9dec8cd`, adapted in the commit after it.

| Backend change | Web App / CLI |
|---|---|
| `POST /auth/reauth/passkey\|totp` take `breakGlassActivation { targets, request }`; a Web activation consumes one unused proof of the session with that digest (≤ 300 s), else `REAUTH_REQUIRED` | The dialog fixes its body once per submission and opens the re-authentication with `breakGlassActivation` set to exactly that body (`withReauth(…, binding)`; the re-authentication dialog sends the binding with the passkey or code and says what it confirms). The repeat after the proof sends the same object; an edited form is a new submission with a new proof. Test: the proof request carries the activation's targets and body, field for field |
| availability `capsByRiskTier { elevated, high, critical, degraded }` | `capsFor(av, highestRisk(chosen), degraded)`: duration options and the uses maximum follow the chosen rules (lower of tier and degraded caps in degraded mode); a duration chosen under higher caps falls back when they drop; without the field the strictest offered caps as before. Test: elevated → 120 min / 10 uses, adding a critical rule → 30 / 3 |
| revoke, revoke-own, revoke-all honor `Idempotency-Key` | Web App and CLI send a key on every revocation. Tests: Web (owner/admin revoke), CLI (own revoke) |

The CLI's activation was already bound through its step-up and is
unchanged.

Checks after the adaptation (head `ea7b9a0` plus this report): root
`bun run typecheck` 29 of 29; `check`, `boundaries`, `verify:generated`
pass; Web App 174 files / 2562 tests; CLI 249 tests; entry bundle 299.8 of
308.0 kB. **`bun run test:e2e`: 10 of 10 files, 52 of 52 tests pass**
(web, web-browser-surface, web-cross-surface, web-hostile-content,
web-axe, web-tour, web-review, csp-ui-surface, visual-regression,
mcp-approval); the first attempt after a container restart failed only
because the test Control Store container was stopped (`ECONNREFUSED
127.0.0.1:55432`), started again with `docker start`. Lab rebuilt from
`ea7b9a0`, walk exit 0: the activation passed with the proof bound to it
(the server refuses any other), the operation
`op_01M94AV5HWQ9EZ89WS24HTTX5A` succeeded, applied, verification passed.


## 8. After merging the backend head `a5b3e34` and `main` `b7a33556`

Merge `e1d3a52`. The conflicts were additive only: the message catalog
parts (`breakGlass` next to `resourceForms` and `accessDetail` of #81)
and the generated route tree, which the build regenerates. Checks on the
merged tree:

| Check | Result |
|---|---|
| `bun run typecheck` (root) | 29 of 29 tasks |
| `bun run check`, `boundaries`, `verify:generated`, `ui-safety`, `third-party`, `secrets` | pass |
| `bun run golden:history origin/main` | intact against `b7a33556`: 453 vectors unchanged, 21 frozen bundles byte-identical, 80 MCP tool versions unchanged |
| Web App `bunx vitest run` | 175 files, 2592 tests passed |
| CLI `bunx vitest run` | 249 tests passed |
| `bun run --cwd apps/web build` | entry 302.7 of 308.0 kB (includes #81) |
| `bun run test:e2e` | 10 of 10 files, 52 of 52 tests |
| Lab `up.sh --rebuild` + `break-glass-e2e.ts` | exit 0; activation with the bound proof; `op_01M94BRZ8HP2H2QX57HQ1875T6` succeeded, applied, verification passed |


## 9. Final merge: backend head `dec3d4d3` (with `main` `ee6f27f8`)

REV-BGUI round 2 verdict: merge; R2-1 (focus after a banner revoke) fixed
in `1aa5d53` (an optional `onCloseAutoFocus` on the confirm dialogs; a
test asserts `document.activeElement`). Merge `d18e17b`. The conflicts were
unions with the approvals work in `main`: the step-up target, which now
carries both `activation` and the authorization window's `plans`; the
step-up page's action names and the bound activation summary next to the
plan list; the confirm dialog's `onCloseAutoFocus` next to
`productionCue`; the plan page's break-glass block next to the
confirmation requirements list. The `notify.channel.*` plan titles are
identical on both sides, one copy each.

| Check | Result |
|---|---|
| `bun run typecheck` (root) | 29 of 29 tasks |
| `check`, `boundaries`, `verify:generated`, `ui-safety`, `third-party`, `secrets` | pass |
| `golden:history origin/main` | intact against `ee6f27f8` (453 vectors, 21 frozen bundles, 80 MCP tool versions) |
| Web App | 176 files, 2608 tests passed |
| CLI | 252 tests passed |
| ui-patterns | 1152 tests passed |
| `bun run test:e2e` | 10 of 10 files, 52 of 52 tests (after a container restart had stopped Docker; services started again) |
| Lab `up.sh --rebuild` + walk | exit 0; bound proof; `op_01M94H7GCTVS9R0Y8H9J9J836H` succeeded, applied, verification passed |


## 10. On `main` after the backend PR (#89, `b0ca5516`)

Merge `c732f4d`. The one conflict was the message catalog: `main` moved
the core messages into `messages/core.ts` and loads the catalog beside the
page (#90). Resolved by taking `main`'s `en.ts`, adding the `breakGlass`
part, and moving the one break-glass key that renders before a page's
catalog (`reauth.description.breakGlass`, in the root re-authentication
dialog) into `core.ts`. No break-glass module reads a key at module scope.
REV-BGUI R2-1 is closed (`1aa5d53`, §9).

| Check | Result |
|---|---|
| `bun run typecheck` (root) | 29 of 29 |
| `check`, `boundaries`, `verify:generated`, `ui-safety`, `third-party`, `secrets` | pass |
| `golden:history origin/main` | intact against `b0ca5516` (453 vectors, 21 frozen bundles, 81 MCP tool versions) |
| Web App build budgets | entry 219.9 of 260.0 kB; catalog chunk `en` 86.4 of 89.0 kB; all other budgets green |
| Web App tests (incl. budgets and the module-scope test) | 180 files, 2621 tests |
| CLI | 252 tests |
| ui-patterns | 1152 tests |
| `bun run test:e2e` | 10 of 10 files, 52 of 52 tests |
| Lab `up.sh --rebuild` + walk | exit 0; `op_01M95TQRD5VAFK8QAV8VJHGC00` succeeded, applied, verification passed |

Nothing was run against a real host; no ExponetDB, Coolify, Supabase or
REOSA MCP or connector tool was used.

## 11. Round 3: UXT-4 findings on break-glass (N3, N4, N6, P3s)

Base: `main` `53eceba3` (#95, per-area message catalogs), merged with the
backend head `a30d909f` (`1a0aa138`) and then with BG's R7 follow-up
`86cc914a`. Findings from walkthrough
[`round-2/UXT-4.md`](../walkthroughs/round-2/UXT-4.md) on
`feat/maturation-uxt2-4`.

| Finding | Change (IMPLEMENTED, TESTED LOCALLY) |
|---|---|
| N3 (P2): the approver is not told the grant ends | A plan made under a grant has a "Break-glass grant" row in "Before it can run", read from `PlanBreakGlass` on the queue item, falling back to the plan read. While the grant can be approved, the row shows its end, the time left and "an approval is accepted only until then". Once the server says `approvable: false`, or the end passes on the browser clock, Approve and Reject go away, the approvals row says no approval is offered, and the grant row shows the remediation of `BREAK_GLASS_GRANT_ENDED` with a link to the grant. The approvals list names the grant's end per row, and a row whose grant ended cannot be selected for a batch approval. A late approval the server refuses shows the problem's remediation, and `details.grantId` links the grant. |
| N4 (P2): the server's remediation is ignored | `errorCode.BREAK_GLASS_GRANT_ENDED` was already known after #95. The operation page now shows `failure.remediation` and the `nextAction` sentence for every `BREAK_GLASS_*` code. Before, it showed them only when the failure named a reason. |
| N6 (P2): the activator is a raw id | People are shown by the audit label (`human #n`), or "You" for the viewer. This covers the banner, the inbox, the grant cards, the detail, the review, the revocation and the timeline. The identity id stays as hover text and `data-identity`. A label of any other shape falls back to the id. CLI: `break-glass list` has a BY column; `show` prints labels for the activator (with the id), the revoker, the reviewer and the timeline actors. |
| N8 (P3): `activate` does not mention the apply scope | `break-glass activate` says that applying needs `migrations.apply:prod` on production, and how to sign in for it. |
| N10 (P3): "acknowledged" means two things; two banners | The degraded mode now reads "In-product only (degraded mode was accepted)" in the Web App and the CLI. The activator's own activation notice is not stacked under their own grant's strip; it stays in the inbox. |
| N12 (P3): `show` prints "Revoked: unknown" | It prints "Revoked: no" for a grant that was not revoked, and "Reviewed by: not yet" for an open review. |

New keys are in `breakGlassShell` (chunk `catalog-app`): the plan page and
the approvals list also load on routes without the `break-glass` chunk.
Changes in WEB's shared files only add to what is there: the `plan-checks`
row and `DecisionState.grantEnded`, the `plan-page` approvability gate,
the `failure.ts` grant link, the `operation-page` remediation, the
`approvals-page` row, and `remediation`/`details` in the plans test
fake server's `FailureSpec`.

Not done here: N5, N7, N9, N11, N13, N14 and N15 belong to the plan page,
the step-up page, MCP or the server; N1 and N2 belong to access. Missing
reads: the grant detail's `acknowledgements` carry no label, so they still
show the identity id; no read sends a person's name.

| Check | Result |
|---|---|
| `bun run typecheck` (root, after the R7 merge) | 29 of 29 |
| `check`, `boundaries`, `verify:generated` | pass |
| `golden:history origin/main` | intact against `53eceba3` (453 vectors, 21 frozen bundles) |
| Web App tests (incl. catalog-chunks, module-scope-keys, budgets) | 195 files, 2773 tests |
| CLI | 253 tests |
| ui-patterns | 1161 tests |
| Build budgets | all green; entry 228.0 of 260.0 kB, catalog-app 34.7 of 40.0 kB, catalog-break-glass 4.2 of 5.0 kB |
| `bun run test:e2e` | 10 of 10 files, 52 of 52 tests |
| Lab `up.sh --rebuild` + walk | exit 0. The walk now also waits for the grant's end in the approvals list and the grant row on the plan before approving ([10](BG-UI/10-admin-approvals-grant-end.png), [11](BG-UI/11-admin-plan-grant-row.png)). `op_01M96GH2QFAWWX3EF5CTHRHJXV` succeeded, applied, verification passed. Screenshots in `BG-UI/` are from this run: labels instead of ids in [19](BG-UI/19-grant-timeline-and-checklist.png). |

Nothing was run against a real host; no ExponetDB, Coolify, Supabase or
REOSA MCP or connector tool was used.

### 11.1 Review REV-BGUI round 3 on `0d754822`: resolution

The verdict was MERGE, with three confirmed P3s, fixed here, and one noted.

| Finding | Resolution |
|---|---|
| R3-1: at the grant's end on the clock, the queue card said an approval is refused but still offered the batch box, and an earlier selection stayed (the batch then ran through confirmation and proof before `APPROVAL_BATCH_REFUSED`) | The queue re-renders at the earliest grant end (`useRenderAt`). A card is selectable only while `grantApprovable` holds on that clock, and the selection passed to the batch keeps only such cards. Test: a card under a grant ending in 1.5 s loses its box and leaves the selection ("2 selected" becomes "1 selected"), and the other card stays selected. |
| R3-2: `approvable: false` with the grant active and its end ahead (its holder lost the owner role) read "ended 2099-… UTC" | That case has its own sentence on the plan ("can no longer be used, although its time box runs until …") and in the queue ("can no longer be used; an approval is refused"). Tests on both. |
| R3-3: the `activate` hint `exponetdb login --scope migrations.apply:prod` replaced the whole scope set (the responder would lose `breakglass.activate`, needed for their own revoke, and `targets.read`, `migrations.plan`) | The hint is built with `scopeHint(granted, ["migrations.apply:prod"], " --server …")` from the stored sign-in, so it asks for the granted scopes plus the apply scope. Nothing more is said when the scope is already granted. Without an OAuth sign-in (API key), it points to `exponetdb auth scopes` instead of a login line. Tests on both. |
| R3-4: the grant's end is compared with the browser clock, with no skew correction | Left as is. It follows the plan-expiry pattern of the plan page (`usePlanClock`); the server decides every approval again. Noted, not changed. |

### 11.2 Review REV-BGUI round 4 on `4093ade7`: resolution

The verdict was MERGE, with no P0 to P2. Two confirmed P3s are fixed here.
`6fe564d5`, after the reviewed commit, made the plan's grant row flip at
the grant's end together with the Approve gate; the full web run had found
it a tick behind.

| Finding | Resolution |
|---|---|
| R4-1: for a grant that can no longer be used while its time box runs, the approvals check still said "…has ended, so no approval is offered" | `useGrantRefusal` gives `ended` or `unusable`, and `DecisionState.grantRefused` carries it. The approvals check now reads "…can no longer be used, so no approval is offered" for `unusable`. The R3-2 test covers the check too. |
| R4-2: the CLI apply-scope hint asked for `migrations.apply:prod` on every activation, staging-only ones too | `activate` reads the person's own active grants for the activated targets' tiers and asks for `:nonprod` for `nonprod`, and `:prod` for every other tier (fail closed). If the tiers cannot be read, it asks for both. Tests on the choice of scopes and on the command output. |

### 11.3 On `main` after the backend PR (#99, `a791bf6e`)

Merge `318aa74c`, clean. Run on the merge:

| Check | Result |
|---|---|
| `bun run typecheck` (root) | 29 of 29 |
| `check`, `boundaries`, `verify:generated` | pass |
| `golden:history origin/main` | intact against `a791bf6e` (453 vectors, 21 frozen bundles, 138 MCP tool versions) |
| Web App tests | 196 files, 2781 tests |
| CLI | 256 tests |
| Build budgets | all green; entry 228.1 of 260.0 kB, catalog-app 35.0 of 40.0 kB, catalog-break-glass 4.2 of 5.0 kB |
| `bun run test:e2e` | 10 of 10 files, 52 of 52 tests |
| Lab `up.sh --rebuild` + walk | exit 0; `op_01M96Z5S0VCEEVMQ4C028FQ5KR` succeeded, applied, verification passed (the screenshots in `BG-UI/` stay from the §11 run) |
