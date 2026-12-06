# UXT-4: the incident night (Ines) and the expiring authorization (Jonas)

User-research walkthrough of the maturation initiative. Run on 2026-12-05 against the
walkthrough lab (`tooling/dev/walkthrough`, Web App at `http://localhost:8480`, targets
`demo/app/staging` and `demo/app/production`), with the Web App driven by Playwright and the
REST API by the lab's session helper. No product code was changed. The discovery reports were not read
before the walkthrough; code was read afterwards only to confirm the cause of F1.

**Marking.** EXECUTED = I did it and saw the result. INFERRED = read from the documentation or
the code, or expected from what I saw, not run.

**Honest limits.**

- Playwright is not a person. Times below are what the product asked for, not my wall clock, because my own
  script debugging cost far more time than the product (about 50 minutes on F1 alone).
- The 5-minute re-authentication window and the 15-minute plan lifetime were really waited out
  (EXECUTED). The 30-minute idle timeout, the 12-hour session and the 4-hour approval window were not (INFERRED).
- Break-glass was exercised through the REST API because the Web App offers no activation form.
- The "session expired" case was simulated by deleting the session cookie in the browser
  (client state only; the database was never touched).
- The lab lets a person approve their own plan; Ines's second person is `admin`.

## 1. Summary per task

| # | Task | Done? | Product effort (EXECUTED) | Verdict |
|---|---|---|---|---|
| 1 | Hotfix on production while staging is down | **No** | Web draft: 9 actions, then stuck at a lint error. API: re-auth + plan, denied. Break-glass: 409 | No legitimate path exists in this build. The product explains the block well; the only override is unusable. |
| 2 | Approval with a second person | **Yes** | 8 actions, 2 typed confirmations, 0 re-authentications (sessions under 5 min old) or 10 actions with 2 re-authentications (older sessions) | Works, no work lost. Typed path confirmation twice is friction. |
| 3 | Failed operation, back to a consistent state | **Partly** | Understood the state in 2 pages. Recovery = new plan + new approval (8 more actions) | The state is truthful. There is no recovery action, only "start over". |
| 4 | Post-incident: what happened? | **Partly** | Audit search: 5 actions to find 4 failure events | Facts are findable. No review is requested, because break-glass cannot be used. |
| 5 | Time-bounded authorization expires mid-flow (Jonas) | **Yes (tested), partly graceful** | Re-auth window, plan lifetime, session loss all exercised | Re-auth: graceful, nothing lost. Plan expiry and session loss: clear-ish, but dead ends or silent. |

## 2. Detailed results per task

### Task 1: urgent production hotfix with staging down (Ines)

Setup (EXECUTED): `docker stop exdb-lab-walk-staging` at 20:13. The staging page then reads
"The target is unreachable" (a clear page, with "This page reads samples and does not probe.").

**Web App path (EXECUTED).** SQL, "Draft a change", type `CREATE INDEX CONCURRENTLY ...`,
"Create migration", fill name and description, untick "Run in one transaction", write
`verify.sql`, "Check the bundle". Result, for this and for a plain transactional
`CREATE INDEX`:

> Level error, rule parse_error, file migration.yaml: Blocking
> MIGRATION_MANIFEST_INVALID: /execution The value cannot be materialized.

"Create plan" stays blocked. I could not get a plan out of the Web App at all (F1).

**API path (EXECUTED).** `POST /api/v1/targets/demo%2Fapp%2Fproduction/migrations/plans` with project defaults
in the body produced a plan in state `denied`. The plan page
(screenshot 01) says, in plain words:

- `migration.staging-evidence` (could not be evaluated; the rule denies) "break-glass can override it": "The evidence target could not be read; evidence is not assumed." What to do: "Apply and verify the same bundles on the evidence target first."
- Evidence: "The evidence environment could not be read". Expiry: "The policy denied this plan. It cannot be applied."
- Also listed: `migration.nontransactional` (requires), `fingerprint-lineage` (unknown), `execution-role-parity` (warn).

**Break-glass (EXECUTED).** The plan says break-glass can override. `/settings/break-glass` says
"Activating break-glass is not available yet. It stays refused until the owner decides the notification
channel (OD-21)" (screenshot 03). `POST .../break-glass-grants` after a fresh re-authentication:

> 409 BREAK_GLASS_UNAVAILABLE "No break-glass grant can be activated or used for this request." details.reason `notification_channel_not_configured`. Remediation: "An activation needs a configured notification channel".

**Approvals do not help:** a denied plan has `approvals: required 0`; no approver can lift a deny.

**Recovery (EXECUTED).** When staging came back (`docker start`), the same bundle was applied and verified on staging
(2 clicks, no re-auth), then planned on production: `active`, needs 1 approval and, for the non-transactional
bundle, a re-authentication. So the only legitimate fast path is: bring staging back.

**Where Ines is blocked, exactly:** (a) the Web App cannot plan a draft (F1); (b) with staging down, production
refuses by design; (c) the one override named on the screen cannot be activated (F2). The product never
tells her that "break-glass can override it" is currently a promise that cannot be kept.

### Task 2: multi-step approval, owner plans, admin approves (EXECUTED)

Plan: non-transactional index on production (policy: 1 approval, re-authentication within 5 min).

| Step | Who | Action | Kind |
|---|---|---|---|
| 1 | owner | open the plan page | page |
| 2 | owner | click "Apply" | click |
| 3 | owner | type `demo/app/production` | **typed confirmation** |
| 4 | owner | click "Apply plan" (screenshot 04) | confirmation |
| (result) | | Operation "AWAITING APPROVAL" | |
| 5 | admin | open Approvals (list, 1 row) | page |
| 6 | admin | open "Review the plan" | page |
| 7 | admin | click "Approve" | click |
| 8 | admin | type `demo/app/production` (screenshot 05) | **typed confirmation** |
| 9 | admin | click "Approve plan" | confirmation |
| (result) | | "Approved." then QUEUED then SUCCEEDED, verified | |

- Count: 5 clicks, 2 typed confirmations, 3 page loads, 0 re-authentications when the session is fresh. With sessions older than 5 minutes:
  +1 passkey tap for each person (Task 5). Owner side alone: 3 actions; admin side alone: 5.
- Self-approval alternative (screenshot 12): the owner ticks "This is my own plan. I approve it myself and know this is recorded prominently." then Approve, type, confirm. Same typed friction, one person.
- Security value: the **re-authentication** adds security (a stolen session cannot approve). The **typed target path** at
  *Apply* is a reasonable wrong-tab guard. At *Approve* it adds work and little else, because the approval is bound to the plan hash, and
  the approver sees no migration name or SQL in the dialog (only target, tier, class, hash). The **checkbox** for
  self-approval is a cheap, honest friction.
- The approval list row (Approvals page) shows kind, class, target and time but **not what the change is**; two pending
  rows look identical (F11).
- The owner is not told how to reach the approver; there is no share link or notification on the Web App path
  (the MCP text mentions an `approvalUrl`; INFERRED that it is not offered in the Web App).

### Task 3: failed operation, back to a known state (EXECUTED)

**Failure A: production, lock timeout.** I held `ACCESS SHARE` on `public.orders` from a second session on the lab's production
container, then applied an `ALTER TABLE ... ADD COLUMN` (approved by admin). Operation FAILED within about 20 s
(screenshot 06): Apply "Not applied. The change did not take effect on the target."; error
`MIGRATION_LOCK_TIMEOUT` "The advisory lock or lock_timeout was hit; nothing was applied and the plan is consumed."; SQLSTATE 55P03.
**Verification** card says "Not applicable. This change has no verification. That proves nothing about its effect." (F4: wrong, the bundle has a `verify.sql`; it never ran).
To find the blocker: Locks page said "No session waits for a lock" (the holder was idle in a sleep, the migration had already given up);
the Connections page showed "Longest active query 1 min 4 s, Process 364, Go to row". That was enough for Ines to find it.
Recovery: terminate the holder, then **a new plan** (the old one is consumed), approval, re-auth, apply: 8 more actions, and it
succeeded and verified. The migrations page then reads Applied 3, Verified 3.
There is no "plan again", "retry" or "what blocked me" action on the failed operation page, only "Review the plan" (F6).

**Failure B: interrupted by an outage.** A 45 s migration on staging; the staging container was stopped after 10 s. The operation went to
FAILED, "Not applied", error `TARGET_UNAVAILABLE`, SQLSTATE 57P01 (screenshot 07). The page says for the code:
"This version of the Web App does not know this code. Look it up in the error catalog." (F5; no link). After restart the ledger
read agrees (the transactional change did not land); the state is understandable, but the product asserted "Not applied" while the
connection had died; it is true here only because the bundle was transactional (INFERRED for a non-transactional one).

State consistency afterwards (EXECUTED): ledger hash read live, targets healthy, no stuck operation in `running`. Two
unrelated "awaiting approval" operations from my tests stayed in the queue until their 4 h window.

### Task 4: post-incident: what happened? (EXECUTED)

- Audit (`/audit`): filter Outcome=Failed, "Search audit events": 4 events (`migration.failed` and `operation.state_changed` for both
  failures, with codes `MIGRATION_LOCK_TIMEOUT` and `TARGET_UNAVAILABLE`, target shown). "Details" gives actor, outcome, and links
  "Open plan" / "Open operation" (screenshot 08). The chain check on top ("Chain verified up to sequence 345") is a good trust signal.
- The actor of a failure is `system:worker`; the person is shown as a pseudonym ("human #1"). To answer "who approved?" one has to
  filter by action and map pseudonyms to people on the Person filter. Slow at night (F12).
- Break-glass review: `/settings/break-glass` lists "No break-glass grants" with filters (All, Review open, Reviewed). **No review is
  requested for anything**, because break-glass cannot be activated (F2). INFERRED: the review flow cannot be judged.
- The operations list (state filter "Needs attention", "Needs reconciliation", ...) is a solid post-incident entry point.

### Task 5: every time-bounded authorization, and what happens at expiry (Jonas)

| Window | Value | Evidence | What happens at expiry |
|---|---|---|---|
| Re-authentication for sensitive actions | 5 min | EXECUTED (waited 5 min 20 s, twice, owner and admin) | A "Confirm it is you" dialog opens over the open dialog; passkey or authenticator code. |
| Plan lifetime | 30 min standard; 15 min high class (production here) | EXECUTED (a production plan expired at 20:44) | Page says "This plan expired. Create a new plan to make this change." Apply button gone. |
| Approval window after Apply | 4 h | INFERRED (operations-engine.md §3.3; not shown on the pages I saw) | Operation canceled, `APPROVAL_EXPIRED`. |
| Web session | idle 30 min, absolute 12 h | idle INFERRED; absolute shown on /account as "Ends by" | Redirect to login (simulated, see below). |
| MCP/REST access token | 10 min | INFERRED (walkthrough README) | Not tested. |
| Break-glass grant | default 30 min, at most 2 h | INFERRED (contract) | Cannot be activated here. |
| Step-up | not found as a separate window beyond the 5-min re-auth | INFERRED | |

**Re-authentication expiring mid-flow (EXECUTED, good).** After the 5-min wait I clicked Approve (admin), typed the path, clicked
"Approve plan": a second modal "Confirm it is you. This action needs a recent confirmation of your identity." appeared on top
(screenshot 09); the typed text stayed in the dialog underneath; after "Confirm with passkey" the approval **completed by itself**
(state QUEUED, "Approved."). Nothing was lost and nobody had to start over. Same for the owner's Apply. But see F7: one approval
needed this dialog although the plan page had not listed a re-authentication.

**Plan expiring (EXECUTED, partly).** A person who plans, waits for the approver, and returns after 15 minutes finds an expired
plan (screenshot 10). The text is clear, but there is no "plan again" button and the Web App has no way to plan an existing bundle
without re-entering the draft (F1, F9). Work is lost. The expiry counts only to the Apply click; after Apply the 4 h approval window applies (INFERRED), so
a slow approver is not the problem, a slow owner is.

**Session lost mid-flow (EXECUTED by deleting the cookie).** With the typed confirmation in the open dialog, clicking "Apply plan" redirects to
`/login?returnTo=%2Fchanges%2Fplans%2F...` (screenshot 11). The `returnTo` is good (he lands on the plan after login). But the
page only says "Sign in. Use your passkey, or your password and authenticator app." with no "your session ended" line, and the dialog and typed text are gone.

## 3. Findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish.

**F1 (P1, EXECUTED, cause confirmed in code) The Web App cannot create a plan from a SQL draft.**
"Check the bundle" always ends in `MIGRATION_MANIFEST_INVALID: /execution The value cannot be materialized.`, for a plain transactional `CREATE INDEX` too.
The REST endpoint accepts the same manifest once the request carries project defaults (`role`, `searchPath`, `lockTimeout`,
`statementTimeout`, as the lab seed sends). The draft panel (`apps/web/src/features/sql/draft-panel.tsx`, `lintMigrations` and
`planMigrations` bodies) sends only `bundles`. The lab project stores execution roles but no defaults, so there is nothing to materialize. Effect: the stated
design ("the SQL editor drafts migrations") is a dead end in this lab; the hotfix cannot be made in the Web App.
Even where it works elsewhere, the message names no fix (F3).

**F2 (P1, EXECUTED) The one named override is unusable, and the screen does not say so.** The plan page prints "break-glass can override it";
activation is refused with `notification_channel_not_configured` (OD-21). The plan page does not link to break-glass or mention it is off; the break-glass page says it,
but Ines is on the plan page. During an incident this is the worst place to learn it. Known open decision, so a design fix is
a hint on the rule line ("not available until OD-21 is decided") or a configured channel.

**F3 (P2, EXECUTED) Cryptic and late guidance in the draft form.** "The value cannot be materialized" gives no field, no remedy. "Run in
one transaction" is ticked by default even when the server has classified the statement as NON-TRANSACTIONAL, with a generic hint ("The lint refuses it in a
transactional bundle."). The lint is not run until the button is pressed. The `verify.sql` skeleton text ("every check fails until...")
is good; a first `verify.sql` with an unqualified relation was refused with a **good** message in the plan lint ("relation_unqualified (pg_indexes: write the schema, e.g. pg_catalog.pg_indexes ...)"), but only after planning.

**F4 (P2, EXECUTED) Verification card is wrong on a failed apply.** "Not applicable. This change has no verification. That proves nothing
about its effect." The change has a `verify.sql`; it did not run because apply failed. Say "Not run, because apply failed".

**F5 (P2, EXECUTED) Unknown error code in the product's own UI.** `TARGET_UNAVAILABLE`: "This version of the Web App does not know this code. Look it up in the error catalog." No link, no text.
The most likely outage error has no explanation. `MIGRATION_LOCK_TIMEOUT` has a sentence but no "who holds the lock / what next".

**F6 (P2, EXECUTED) No recovery action after a failure.** The failed operation page offers only "Review the plan". The plan is consumed; the next steps (fix cause, new
plan, new approval, new re-auth, new typed confirmation) are not offered anywhere, and with F1 the Web App cannot even re-plan. A "Plan this again" button (same bundle, current state)
would cut the recovery from a full start to 1 click plus the approvals.

**F7 (P2, EXECUTED) A re-authentication the plan page did not announce.** For a plan whose "Before it can run" lists only "Allowed once approved",
the approval still opened "Confirm it is you" after 5 min. Applying the same kind of plan needed none. The checklist and the behavior disagree; people cannot predict the extra step.

**F8 (P2, EXECUTED by cookie deletion) Session loss is silent.** Redirect to login with `returnTo` (good) but no message that the session ended and what is lost.
/account shows only the 12 h "Ends by"; the 30 min idle limit (INFERRED) is not shown anywhere I looked.

**F9 (P2/P3, EXECUTED) Expired plan page.** The badge reads "ACTIVE" next to "Expired", and the row "Expiry (Blocked)" is right, the badge is not.
No action to create a new plan. The 15-minute production plan lifetime is short for a two-person flow in which the owner plans first, then walks to the approver
(the 4 h window only starts after Apply; the person is not told this on the plan page).

**F10 (P3, EXECUTED) Two typed confirmations of the same string.** Apply and Approve both need `demo/app/production`. At Approve the dialog does not show what the
change is (no migration name, no SQL summary), only a hash, so the typed string proves the approver read the target, not the change. See F11.

**F11 (P3, EXECUTED) Approvals list rows are anonymous.** Kind, class, target, time. Two pending production migrations look the same. Add the migration name or the plan summary.

**F12 (P3, EXECUTED) Audit.** Failure events are attributed to `system:worker`; people are pseudonyms ("human #1"), which is correct for privacy but slow for
"who approved this tonight?". The details panel renders below the list and the export text (long), off screen after the click.

**F13 (P3, EXECUTED) Small inconsistencies.** Overview says "No ledger state is recorded yet." while Migrations shows the live ledger with Applied 1. The
"Not applied" counter on Migrations counts bundles from denied or withdrawn plans (4, then 5), which is noise during an incident. In SQL, the tabs "Saved History Templates" have no spacing.
Draft mode prints "Not admitted on the read path: QUERY_NOT_READ_ONLY" for a write statement, which reads like an error in a mode that never runs anything.

**Unconfirmed (not counted):** when typing quickly into the `verify.sql` editor with Playwright, the page twice navigated to the other environment
(`/t/demo/app/staging/sql`) mid-text. I could not root-cause it (clicking and focusing worked, `insertText` avoided it); it may be an artifact of my script. Worth a human try: type a long `verify.sql` fast on production.

**What worked well (EXECUTED).**

- The plan page's "Before it can run" list (policy, approvals, evidence, expiry, apply, verification) is the best screen in the product for Ines.
- Evidence is explicit: "The evidence target could not be read; evidence is not assumed."
- The applied vs verified split, and the truthful "Not applied" with the ledger as proof, after both failures.
- `MIGRATION_CHECKSUM_MISMATCH` text ("Applied history is immutable. Restore the original bundle and add a new migration for the change.") is a model error.
- The stacked re-authentication dialog keeps the typed input and resumes the action.
- The staging "target is unreachable" page is honest about sampling.

## 4. Confirmation and approval counts

| Task | Clicks/confirm buttons | Typed confirmations | Re-authentications | Page switches | Added security? |
|---|---|---|---|---|---|
| 1 Web draft (blocked) | 5 | 0 | 0 | 1 | n/a |
| 1 API plan + break-glass attempt | n/a | 0 | 2 (scripted) | n/a | n/a |
| 2 owner side | 2 (Apply, Apply plan) | 1 | 0 (fresh) / 1 (older than 5 min) | 1 | Typed path: modest (wrong tab). Re-auth: yes. |
| 2 admin side | 3 (open plan, Approve, Approve plan) | 1 | 0 / 1 | 2 (list, plan) | Re-auth: yes. Typed path: little. |
| 2 total | 5 | 2 | 0 / 2 | 3 | |
| 3 recovery of the failed production change | 5 | 2 | 0 | 3 | Repeats everything for the same already-approved intent |
| 5 re-auth case | +1 passkey tap per person | 0 | 1 each | 0 | Yes; graceful |

## 5. Top 10 improvements (ordered)

1. Make the Web App draft plannable: send (or let the project store) execution defaults, and show a field-level fix when the manifest cannot be built (F1, F3).
2. Say on the plan page, at the rule line, when break-glass is not available and why; configure a notification channel or provide a safe default for the lab (F2).
3. Add "Plan this again" on a failed operation and on an expired plan, creating a fresh plan from the same bundle (F6, F9).
4. Add remediation text to `MIGRATION_LOCK_TIMEOUT` (link to Locks/Connections with the blocker) and an explanation and catalog link for `TARGET_UNAVAILABLE` (F5).
5. Fix the verification card on a failed apply: "Not run because apply failed" (F4).
6. List every re-authentication in "Before it can run", including the one at approval (F7).
7. Show a "Your session ended, sign in to continue" notice on the login redirect, and the idle timeout on /account (F8).
8. Put the migration name and a one-line summary in the Approvals list and the Approve dialog; drop or relax the second typed path (F10, F11).
9. Fix the plan state badge (Expired, not Active), and say how long a plan waits for approval versus how long it can wait before Apply (F9).
10. Audit: show the approver's name where the viewer may see it, move the details panel next to the list, and exclude denied-plan bundles from "Not applied" (F12, F13).

## 6. Evidence

Screenshots in `UXT-4/`: 01 plan denied (no evidence), 02 web draft lint error, 03 break-glass unavailable, 04 owner apply with typed
confirmation, 05 admin approve dialog, 06 failed operation (lock timeout), 07 interrupted operation (unknown code), 08 audit failure events,
09 re-authentication dialog after 5 min, 10 expired plan, 11 login after session loss, 12 self-approval option.
Lab: containers `exdb-lab-walk-*`; staging was stopped at 20:13 and 20:27 and restarted each time; nothing outside the lab was contacted.
