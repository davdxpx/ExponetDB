# UXT-4, round 2: the incident night (Ines) and the expiring authorization (Jonas)

Persona walkthrough of the maturation initiative, round 2. Run on 2026-12-06 against
`main` at `694e65c9` (everything merged up to #93; the Web lifecycle branch WEB-1 is not in it),
on the local walkthrough lab (`tooling/dev/walkthrough`, Web App `http://localhost:8480`, targets
`demo/app/staging` and `demo/app/production`). Web App driven by Playwright/Chromium (1440x900;
screenshots at scale 1, the four `hi-*` ones at scale 2), REST with the lab's session helper, the CLI
(`exponetdb`, profile `local`, signed in through the browser consent), MCP with the lab's
`mcp.ts` (the lab's own client; none of the ExponetDB, Coolify, Supabase or REOSA connectors were
used). Only lab data and `@example.test` identities. No product code was changed.

Round-1 report: [`../UXT-4.md`](../UXT-4.md). Workstream reports read:
`reports/BG.md`, `BG-UI.md`, `APR.md`, `ACC.md`, `MIG.md`, `STAB.md`.

**Marking.** EXECUTED = I did it and saw the result. INFERRED = read from code or documents, or
concluded from something I saw, not run. Times are UTC from the lab clock.

**People.** Ines = lab `owner` (Olivia Owner) with `admin` (Adam Admin) as the second person.
Jonas = lab `developer` (Dana Developer; the lab names differ from the persona names).

**Honest limits.**

- Playwright is not a person. Counts below are the actions the product asked for, not wall-clock effort.
- The grant, binding and plan windows were really waited out (EXECUTED). The 30-minute idle timeout,
  the 12-hour session and the 4-hour approval window were not (not waited; see section 6).
- The session-loss case was simulated by clearing the browser's cookies (client state only).
- `admin` can approve `owner`'s plan in this lab, which is the second-person setting of the persona.
- After an owner re-authentication the session cookie is replaced; a saved browser state of the old
  cookie then reads as signed out. That is how my script lost one session; it is not a product defect.

## 1. Summary

**What works now (EXECUTED).**

- The hotfix night has a way through. With staging stopped, a production plan is `denied`; the plan page now
  has a "Break-glass" block that says what can be overridden, that the grant would be in degraded
  notification mode (no channel), and the caps (30 min, 3 uses). Activation from the Web App took one dialog
  (incident reference, reason with counter, duration, uses, who is told, typed production path, then the
  passkey), "Re-plan under this grant" produced a plan marked "Overridden by break-glass", the owner applied it,
  `admin` approved it, and the operation ended `succeeded`, apply `applied`, verification `passed`
  (grant `bgl_01M963JDFGV…`). From "Activated" to "Used" was 21 s in the audit chain (scripted clicks).
- The break-glass block is honest: another person without the right (admin) reads "Only an owner of this target can
  activate break-glass. (PERMISSION_DENIED)" with "Hand the incident to an owner" (round-1 F2 was a promise that
  could not be kept; now it can be kept, or the refusal is explained).
- The banner shows the grant and its uses ("1 of 2 uses") on every page; revoking from the banner needs no
  re-authentication; the revoke dialog says what it cancels. The other person sees the activation in the banner and the inbox
  and recorded an independent review (checklist built from the record, "You are not the activator: your review is independent").
- The CLI path works end to end: `break-glass availability --plan`, `activate` (a bound step-up page in the browser with the
  typed terminal code), `migration plan --stored --break-glass`, `plan apply --yes` (second step-up, and an error that names the missing
  scope and the exact `login` command), `list`, `show`, `revoke`. The token refreshed itself past 10 minutes.
- Revoking a grant while its operation waits for approval cancels the operation with `BREAK_GLASS_GRANT_ENDED` and a remediation
  ("Plan the change again without the grant, or have the person activate a new grant"). A grant that lapsed 30 s before the approval
  also stops the operation at dispatch (nothing applied, nothing half-done).
- Re-authentication is announced and graceful: the plan page and the Apply dialog list "A passkey or authenticator confirmation of
  at most 5 min (asked only if yours is older)" (round-1 F7), the confirmation stacks over the dialog and the apply resumes.
- An agent sees `overridableByBreakGlass: true` in `plan_explain`, and MCP offers no break-glass, approval or credential tool.
- Audit events of the incident now name the person (`human #1`/`#2`) rather than `system:worker` (round-1 F12, partly).

**What still hurts.**

1. **A SQL draft still cannot be planned in the Web App** (round-1 F1, P1): the same
   `MIGRATION_MANIFEST_INVALID: /execution The value cannot be materialized.` The break-glass route only works because I planned
   through REST with execution defaults the lab project does not store. The first thing Ines does at night (draft in SQL) is still a dead end.
2. **The Web App does not show what the server tells it** when an incident step ends: `BREAK_GLASS_GRANT_ENDED` reads "This version of the Web App
   does not know this code", the server's remediation and `nextAction: replan` are not shown (N3, N4); the verification card still says "This change has no
   verification" on operations that never ran (F4).
3. **Approvers are not told the grant is about to end**, and the Approvals row names neither the change nor break-glass (F11, N3).
4. **Time-bound access is invisible to the person who holds it**: Jonas's account shows "operator (target)" with no end; after the end the page
   reads "Page not found" (N2). The Web form offers 1 hour as the shortest end while the server accepts 30 minutes (N1).
5. **People are raw ids** (`idn_01M96345…`) in the banner, the grant detail and the CLI, where an incident reviewer needs a name (N6).
6. Session loss is still silent (F8); there is still no "plan again" (F6, F9, owner decision OD-94 pending).

Counts: of the 13 round-1 findings **2 are fixed (F2, F7), 3 partly fixed (F9, F12, F13) and 8 not fixed (F1, F3, F4, F5, F6, F8, F10, F11)**.
New findings: **0 P0, 0 P1, 6 P2 (N1 to N6), 9 P3 (N7 to N15)**.

## 2. Round-1 findings

| # | Round-1 finding | State | Evidence |
|---|---|---|---|
| F1 | P1: the Web App cannot create a plan from a SQL draft | **Not fixed** | EXECUTED: SQL, "Draft a change", `ALTER TABLE public.orders ADD COLUMN hotfix_note text;`, name and description, "Check the bundle" gave `Level error, rule parse_error, file migration.yaml: Blocking MIGRATION_MANIFEST_INVALID: /execution The value cannot be materialized.` ([01](UXT-4/01-web-draft-lint-error.png)); "Create plan" stays blocked. REST without `defaults` answers 422 with the same text; the server's `details.errors[0].code` is now `unresolved_execution_role`, but its remediation says "Correct migration.yaml against the manifest schema", which is wrong (the fix is the project's execution defaults). Same through MCP `migration_plan` (EXECUTED). With `defaults` in the body REST and MCP plan fine. No workstream report claims a fix; `draft-panel.tsx` unchanged. |
| F2 | P1: the named override (break-glass) is unusable and the plan page does not say so | **Fixed** | EXECUTED: the plan page block ([02](UXT-4/02-denied-plan-break-glass-block.png), [hi-01](UXT-4/hi-01-denied-plan-break-glass-block-2x.png)), activation in the Web App and the CLI, re-plan, apply, approval, verified operation (section 4). Remaining polish: N7, N8, N14. |
| F3 | P2: cryptic and late guidance in the draft form | **Not fixed** (partly not retested) | EXECUTED: the message names no field or remedy ([01](UXT-4/01-web-draft-lint-error.png)); the lint still runs only on "Check the bundle" (about 3 s). Not retested: the default-ticked "Run in one transaction" for a `CONCURRENTLY` statement. |
| F4 | P2: verification card says "no verification" after a failed apply | **Not fixed** | EXECUTED: a canceled and a failed operation of a bundle that has a `verify.sql` both read "Verification: Not applicable. This change has no verification. That proves nothing about its effect." ([36](UXT-4/36-canceled-operation.png), [hi-03](UXT-4/hi-03-operation-failed-grant-ended-2x.png)). |
| F5 | P2: unknown error code in the product's own UI | **Not fixed** | EXECUTED for `BREAK_GLASS_GRANT_ENDED`: "This version of the Web App does not know this code. Look it up in the error catalog." with no link ([hi-03](UXT-4/hi-03-operation-failed-grant-ended-2x.png)). INFERRED for `TARGET_UNAVAILABLE`: `apps/web/src/lib/i18n/messages/changes.ts` still has a key for `MIGRATION_LOCK_TIMEOUT` only (outage run not repeated). |
| F6 | P2: no recovery action after a failure | **Not fixed** (decision pending) | EXECUTED: failed and canceled operations offer only "Review the plan". The server now sends `nextAction: "replan"` and a `resolution`; the Web App does not use them. APR recorded "Plan this again" as OD-94 (owner). Only the denied-plan case has a one-click re-plan ("Re-plan under this grant"). |
| F7 | P2: a re-authentication the plan page did not announce | **Fixed** | EXECUTED: the plan page "Before you start" and the Apply dialog list the applier's confirmation of at most 5 min "(asked only if yours is older)", and for the approver "confirms their identity ... at most 5 min old"; with a 5-minute-old session Apply and Approve each showed the stacked "Confirm it is you" and then completed ([29](UXT-4/29-reauth-over-apply-dialog.png), [40](UXT-4/40-reauth-at-approve.png)). |
| F8 | P2: session loss is silent | **Not fixed** | EXECUTED (cookies cleared with the typed confirmation open, then "Apply plan"): redirect to `/login?returnTo=%2Fchanges%2Fplans%2F…` and only "Sign in. Use your passkey…" ([33](UXT-4/33-session-loss-login.png)); no "your session ended" line; `/account` shows no idle limit. |
| F9 | P2/P3: expired plan page (badge, no new-plan action, lifetime) | **Partly fixed** | EXECUTED: the badge reads "Expired" now ([43](UXT-4/43-expired-plan.png)) and the Expiry row reads "This plan expired. Create a new plan to make this change." Still no action to plan again; the 15-minute lifetime of a production plan is unchanged and the page does not say how long an approval may wait after Apply. |
| F10 | P3: two typed confirmations of the same string; approver sees only a hash | **Not fixed** | EXECUTED: the Approve dialog shows target, tier, class, plan hash and the typed path, no migration name or SQL summary ([11](UXT-4/11-approve-dialog.png)); the plan page does have an "In words" summary. Apply gained "Also approve it as myself now" for a one-approval plan. OD-93 (second typed path) is pending. |
| F11 | P3: approvals list rows are anonymous | **Not fixed** | EXECUTED: the row reads `migration.apply`, "Class high", Production, target, "3 min ago", "Through CLI", "0 of 1 given" ([26](UXT-4/26-approvals-list-pending.png)). "Through" is new; the change, and that it runs under break-glass ending at a given time, are not named. |
| F12 | P3: audit attribution and the pseudonym | **Partly fixed** | EXECUTED (REST audit read): `breakglass.activated/used/revoked/reviewed` and `access.role_binding.create` name the person (`human #1`, `#2`), not `system:worker`. The Web audit page still says "Actors are shown by pseudonym"; the banner, the grant detail and the CLI show the raw `idn_…` id (N6). The Web audit filter "Action" is an exact string with a hint "Such as migration.apply" (I first typed a prefix and got "No match"). |
| F13 | P3: small inconsistencies | **Partly fixed** | Fixed (EXECUTED): the overview reads "Ledger 2 applied" and agrees with Migrations. Not fixed (EXECUTED): the SQL tabs still read "SavedHistoryTemplates" with no spacing and draft mode still prints "Not admitted on the read path: QUERY_NOT_READ_ONLY" for a write draft ([01b](UXT-4/01b-web-draft-tabs-and-read-path-note.png)). Not retested: the "Not applied" counter. |

Unconfirmed in round 1 (typing fast into the `verify.sql` editor navigating to another environment): not retried.

## 3. New findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish. No P0 or P1 was found; the round-1 P1 (F1) is still open.

| # | Sev | Finding | Reproduction | Expected / actual | Evidence |
|---|---|---|---|---|---|
| N1 | P2 | Incident access cannot be short in the Web App; three different minimums | `/access/people`, a person, role binding form; REST `POST /role-bindings` with `validForMinutes: 15` | Expected one minimum that a night incident can use. Actual: the Web "Access ends" starts at "After 1 hour", REST refuses less than 30 minutes (`ROLE_BINDING_EXPIRY.minMinutes = 30`), and `ACC.md` says 15 to 525,600 | [25](UXT-4/25-person-page.png) |
| N2 | P2 | A person with time-bound access never sees when it ends or that it ended | As `owner`, plan and apply (REST + Web) an incident binding (operator on production, 30 min, ends 17:15:21) for `developer`; as `developer` open `/account` before and after, and `/t/demo/app/production` after | Expected the end time on the account page and, after the end, a sentence like "your access to this target ended at 17:15". Actual: `/account` shows "operator (target)" without an end ([34](UXT-4/34-jonas-account.png)); the open Connections page kept polling and the log shows 404 for `/sessions` and `/locks` with nothing on screen; opening the page after the end reads "Page not found. There is no page at this address." ([hi-04](UXT-4/hi-04-jonas-after-access-ended-2x.png)) | EXECUTED; what the open tab renders between the end and the next poll was not captured |
| N3 | P2 | The approver is not told the grant ends, and can approve after it ended | CLI: activate a 15-minute grant, plan under it, `plan apply --yes`; leave the approval; as `admin` approve at 17:09:02 (grant ended 17:08:33) | Expected the plan page to say "Break-glass grant ends 17:08 UTC; approve before" and, after the end, no Approve button or a refusal before the typed path and passkey. Actual: the page offered Approve, took the typed path and a passkey, showed "Approved." and "Queued", and 8 s later the operation was `failed`, apply `not_started`, `BREAK_GLASS_GRANT_ENDED` ([39](UXT-4/39-late-plan-page.png), [41](UXT-4/41-after-late-approve.png), [42](UXT-4/42-op-failed-grant-ended.png)). Nothing unsafe happened (the server refused at dispatch); the approver's time was wasted and the verdict was not explained | EXECUTED. The Approvals list row shows no grant end either ([26](UXT-4/26-approvals-list-pending.png)) |
| N4 | P2 | The Web App ignores the server's remediation for the incident failure codes | Same as N3, or revoke a grant with an operation waiting (CLI `break-glass revoke`) | Expected the message the API sends: "The break-glass grant this plan was made under was revoked or expired; nothing further under it starts. Plan the change again without the grant, or have the person activate a new grant if the emergency continues." (`failure.remediation`, `nextAction: replan`). Actual: "This version of the Web App does not know this code", and the operation page says "The server listed no steps for this plan" | [hi-03](UXT-4/hi-03-operation-failed-grant-ended-2x.png), [36](UXT-4/36-canceled-operation.png); REST body read EXECUTED |
| N5 | P2 | A plan page of a canceled operation still shows live-looking requirements | After the revoke in N4, open the plan as `admin` | Expected "Canceled" to reach the checklist. Actual: state "Canceled", but "Approvals (Waiting) 0 of 1 approval given", "Apply (Waiting) Not started", and the break-glass block says "Break-glass is not available to you here" (for an admin, correctly) beside "Overridden by break-glass" | [35](UXT-4/35-admin-plan-after-revoke.png) |
| N6 | P2 | The person who activated is a raw id | As `admin` read the banner, `/settings/notifications`, `/settings/break-glass/<id>`; CLI `break-glass show` | Expected a name (owners and admins see names on the People page) or at least "human #1" as the audit uses. Actual: "Activated by: idn_01M96345T6GDTZAABAPRTDDMM6" in the banner, inbox, grant detail and CLI. The grant times have no zone (the banner says UTC) | [15](UXT-4/15-approvals-list-after.png), [19](UXT-4/19-grant-detail-review.png), [20](UXT-4/20-admin-inbox.png) |
| N7 | P3 | After "Re-plan under this grant" the page still offers it and still prints the old rule advice | Open the plan under the grant | Expected the block to say "this plan is under your grant" and the rule line to drop "What to do: apply and verify on the evidence target first". Actual: panel "Re-plan under my grant" on a plan already under the grant, and the overridden rule shown twice (box and rule list) | [07](UXT-4/07-plan-under-grant.png) |
| N8 | P3 | CLI consent and scope friction | `exponetdb login --preset admin --scope "breakglass.activate migrations.plan"`; later `plan apply` | The consent page lists the requested scopes unticked (`breakglass.activate`, `policy.manage`, `access.read`) and production needs two ticks ("Production targets", then "I allow access to production"); the CLI prints "Not granted: ..." only afterwards. `plan apply` then fails `INSUFFICIENT_SCOPE` (clear, with the exact `login --scope …migrations.apply:prod`), but `break-glass activate`'s "Next" lines do not mention it | EXECUTED; CLI output read |
| N9 | P3 | Step-up page times disagree | `break-glass activate` step-up page | "Expires 2026-12-06 16:50 UTC" on the page, "it continues until 16:43 UTC" after confirming (the lab clock was 16:42). An activation step-up also labels the row "Plan hash" | [22](UXT-4/22-cli-step-up.png) |
| N10 | P3 | "Acknowledged" means two things, and the activator sees two banners | Activate as owner and open any page | The banner says "In-product only, acknowledged" (the degraded acknowledgement) next to an "Acknowledge" button, and the checklist says "Nobody acknowledged the notification". The activator also gets the own-grant banner and the own activation notice, stacked (about 90 px on every page) | [07](UXT-4/07-plan-under-grant.png), [14](UXT-4/14-owner-banner-after-use.png) |
| N11 | P3 | Agents are not told break-glass exists in the refusal | MCP `migration_plan` on production with staging down | `PLAN_DENIED`: "The plan is stored but can never be applied ... change the bundle or the order of work". `plan_explain` has `overridableByBreakGlass: true` but the refusal text does not point to a human. Also the MCP/REST manifest error for the missing execution defaults says "Correct migration.yaml" (F1) | EXECUTED |
| N12 | P3 | A one-use grant is "used up" and "review due" before anything runs | Activate with 1 use, plan, apply, leave the approval | State `used_up` and "review due" at 16:44:11, 12 s after acceptance, while the operation waits; the activator's banner and Revoke button disappear, and Revoke is only on the grants page or the CLI (which does cancel the waiting operation). CLI `show` prints "Revoked: unknown" for a used-up grant | EXECUTED (CLI list and show) |
| N13 | P3 | The plan page lists four unmet rules, three of which are not what blocks | Open any denied plan | `migration.lock-risk` (severity high, "requires") appears for a plain `ADD COLUMN`, and `fingerprint-lineage` ("could not be evaluated; the rule requires") stays unmet after the override, with no line saying which rules still matter. The "Allowed once..." list is clear; the rule list beneath it is not | [hi-01](UXT-4/hi-01-denied-plan-break-glass-block-2x.png), [07](UXT-4/07-plan-under-grant.png) |
| N14 | P3 | A binding plan has no tier or path in its subject | Plan a binding scoped to a production target | The page reads "Its tier is not known, so it is treated as production" for a production target; the plan subject has null `targetPath` and `tier` | [27](UXT-4/27-binding-plan-page.png) |
| N15 | P3 | The break-glass block is below the fold of a long plan page | Open the denied plan | The rule line says "break-glass can override it" but the block with the button is after the Expiry row, one scroll away | [02](UXT-4/02-denied-plan-break-glass-block.png) |

## 4. The incident night, step by step (EXECUTED)

Staging stopped with `docker stop exdb-lab-walk-staging`; started again after the last wait.

| Step | Who | What | Result |
|---|---|---|---|
| 1 | owner | SQL draft in the Web App | blocked, F1 |
| 2 | owner | Plan a new bundle on production (REST with defaults) | `pln_01M963BVG3…` `denied` (`staging-evidence` could not be evaluated) |
| 3 | owner | Open the plan; read the break-glass block | "can override: migration.staging-evidence", degraded mode, 30 min / 3 uses |
| 4 | owner | CLI `break-glass availability --plan` | "Permitted: yes ... Now: can activate in degraded mode" and the exact next command |
| 5 | owner | Activate in the Web App: reason, incident `INC-2026-1206`, 2 uses, degraded acknowledgement, typed `demo/app/production`, passkey | active until 17:09:07 (30 minutes); "owners told: 2 in the product, 0 external" |
| 6 | owner | "Re-plan under this grant" | new plan, "Overridden by break-glass", 1 approval needed, valid 14 min 58 s |
| 7 | owner | Apply, typed path | operation awaiting approval (no re-authentication: session 4 min old) |
| 8 | admin | Plan page, Approve, typed path | "Approved."; operation `succeeded`, apply `applied`, verification `passed` |
| 9 | owner | Banner "1 of 2 uses" with Revoke; revoke | grant `revoked` (self, manual) at 16:40:08; review due and 3 notifications |
| 10 | admin | Grant page: checklist, review note, confirm | "Reviewed"; the note is permanent |
| 11 | owner | CLI: `activate` (15 min, 1 use), step-up in the browser, `migration plan --stored --break-glass`, `plan apply --yes` (second step-up) | operation `awaiting_approval`, approval link printed |
| 12 | owner | CLI `break-glass revoke` on that grant | operation `canceled`, `BREAK_GLASS_GRANT_ENDED` |
| 13 | owner/admin | Third grant, apply, left to lapse at 17:08:33; `admin` approves at 17:09:02 | operation `failed`, `BREAK_GLASS_GRANT_ENDED`, nothing applied (N3) |

Web App action count for the successful path (clicks, typed fields and proofs the person must do): owner activation 1 click to open, 3 typed fields
(reason, incident, uses), 1 acknowledgement tick, 1 typed path, 1 submit, 1 passkey (8 actions); re-plan 1; apply 1 click + 1 typed path + 1 confirm (3, no
proof when the session is under 5 min old); admin approval 1 page, 1 click, 1 typed path, 1 confirm (4, plus a passkey when older than 5 min);
revoke 1 click + 1 confirm. Total about 19 for both people, 2 typed production paths for the change and 1 for the activation.
The activation's typed path and the apply's typed path are the same string; the approver's third one adds work and
little security (F10, OD-93).

## 5. The expiring authorization (Jonas), every window met

| Window | Value | Evidence | What happens at the end |
|---|---|---|---|
| Re-authentication for sensitive actions | 5 min | EXECUTED (Apply at 5+ min with the binding plan; Approve at 24 min) | Stacked "Confirm it is you"; the action resumes; announced on the plan page (F7 fixed) |
| Plan lifetime | 15 min (binding and migration plans on production) | EXECUTED (expired viewer binding plan, break-glass plans) | "This plan expired. Create a new plan"; badge "Expired"; no plan-again action |
| Break-glass grant | 15 or 30 min (30 max in degraded mode) | EXECUTED | revoke or lapse cancels or fails the operation with `BREAK_GLASS_GRANT_ENDED`; the Web App does not explain it (N3, N4) |
| Time-bound role binding | web 1 h minimum; REST 30 min; ends on the database clock at planning time + validity | EXECUTED (30 min; ended 17:15:21) | access vanishes; "Page not found"; no notice (N2) |
| Session lost mid-flow | cookie cleared | EXECUTED | login with `returnTo`, no explanation (F8) |
| CLI access token | 10 min | EXECUTED (list at 16:57, token valid until 17:03, refreshed as needed) | silent refresh |
| Approval window after Apply | 4 h | not waited; `approval.expiresAt` was `null` in the operation read of a waiting approval, so I could not tell what the window is from the product | not tested |
| Idle 30 min, absolute 12 h | idle: sessions list shows `idleExpiresAt` = 30 min after creation | REST read only; not waited | not tested; `/account` still does not show them (F8) |

## 6. What I did not test, and why

- **The 4-hour approval window and the 30-minute idle timeout**: too long for this session; the operation read reports `approval.expiresAt: null`, which I did not resolve.
- **The Web draft with a non-transactional statement** (`CONCURRENTLY`): the draft cannot be planned at all (F1), so the form's transaction default was not retested.
- **Staging catch-up** after the hotfix (the checklist asks for it): staging was brought back at the end and the same bundle was not applied there.
- **Webhook channels, the emergency stop (`revoke --all`), the banner's Acknowledge button, email channel, co-sign window, out-of-band declaration**: no receiver in the lab, or not built (BG-UI report); the CLI `revoke --admin` was not run.
- **What an already open tab renders after a binding ended** (N2): I captured the 404 polls, not a screenshot of the open page between the end and my navigation.
- **Phone width (390 px) and dark mode**: not part of this persona's walk.
- **The outage error `TARGET_UNAVAILABLE`**: not reproduced again; F5 for it is INFERRED from the message catalog.
- **Node actions and backups**: the lab has no node agent or backup configuration.
- **The audit search by action in the Web App**: I typed the wrong action names first; the facts were read with the REST audit read instead.

## 7. Evidence

Screenshots in [`UXT-4/`](UXT-4/): `01` Web draft lint error, `01b` draft tabs and read-path note, `02` denied plan and break-glass block, `03` empty
activation dialog, `04` filled dialog, `05` re-authentication prompt, `06` activated, `07` plan under grant, `08` apply dialog,
`09` awaiting approval, `11` approve dialog, `12` approved, `13` operation result, `14` owner banner after use, `15` approvals page and admin banner,
`16` revoke dialog, `17` after revoke, `18` grants list, `19` grant detail and review, `20` admin inbox, `21` reviewed, `22`/`23` CLI step-up pages,
`24` approval link from the CLI, `25` person page and binding form, `26` pending approvals row, `27` binding plan page, `29` re-authentication over Apply,
`30` binding applied, `31` Jonas with incident access, `32`/`33` session loss, `34` Jonas account, `35` plan page after revoke, `36` canceled operation,
`37` audit page, `38` overview and migrations, `39` to `42` late approval and its failure, `43` expired plan, `44` to `46` Jonas around the end of his access,
`hi-01` to `hi-04` at scale 2.

Lab: containers `exdb-lab-walk-*`; staging was stopped from the first step until the last wait ended and started again; no
real host, connector or production system was contacted. Grants created: `bgl_01M963JDFGV62CB4PWMPE14EXB` (reviewed),
`bgl_01M963QJPZ13E6JFG9JX8J3TW0` (revoked), `bgl_01M964CTXE6ZP0232VZ4E7CKB2` (lapsed; review still due).
