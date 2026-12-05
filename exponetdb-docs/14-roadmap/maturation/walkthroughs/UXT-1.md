# UXT-1: user-research walkthrough of the Web App (lab `walk`)

Date: 2026-12-05. Tester: one unbiased session, no discovery reports read before the walkthrough.
Environment: the local walkthrough lab (`tooling/dev/walkthrough/up.sh`, commit of branch
`feat/maturation-uxt-1`), Web App at `http://localhost:8480`, Playwright with headless Chromium 158,
1280 px and 390 px widths. People: `developer` (staging only) as "Lena" and "Marco", `owner` for production.
Target `demo/app/staging` and `demo/app/production`.

**Legend.** EXECUTED = I did it in the real browser and looked at the result (screenshots, page text).
EXECUTED-REST = I did it with the lab's signed-in HTTP session (`sessionOf`) because the browser
could not do it; the result was then looked at in the browser. INFERRED = read from code after the
walkthrough only to confirm a suspicion; marked where used. Screenshots are in
`UXT-1/` (12 files, named in the findings).

## 1. Summary per task

| # | Task | Done | Clicks / steps (approx.) | Time feel | Worst problem |
|---|---|---|---|---|---|
| 1 | What is shown, where are my databases | **Yes** | 3 (Overview, Databases, a row) | fast | Overview and a Backups card show "Could not read ... PERMISSION_DENIED" for a developer |
| 2 | How should my app connect to staging | **No** | 4 (Connect, all five tabs) | dead end | Host, port and driver settings need `registry.manage`; "Only registry administrators" is not defined and names nobody |
| 3 | Schema of staging, find a table | **Yes** | 3 (Schema, Tables, list) | fast | Table list shows "Belongs to: None" and the page is dominated by fingerprint/drift widgets |
| 4 | Migration history, when, verified? | **Yes** | 2 (Migrations tab) | fast | Target Overview says "No ledger state is recorded yet." while the ledger lists a verified migration |
| 5 | New migration (table + index) to staging, then production | **Partly** | about 45 (browser) plus 2 REST calls | slow, many dead ends | The Web App cannot plan a migration at all (P1); lint is unreadable for a developer; the first bundle can never reach production |
| 6 | Failing migration, analyze | **Partly** | 8 | ok | Failure page shows code and SQLSTATE `42P01` only; no server message, no "what next"; stale "is queued" text |
| 7 | Undo / fix | **Partly** | 4 (REST plan, browser apply) | ok once known | The product's way (a new revision of the same migration id) is not reachable from the Web App and is not explained |

Confirmations and approvals actually met (EXECUTED):

| Step | Needed | Felt necessary? |
|---|---|---|
| Staging apply as developer | one dialog "Apply this plan?" (Apply plan button), no re-authentication, no typed text | Right amount |
| Production plan creation | one dialog "Plan on production?" | Fine |
| Production apply (own plan) | dialog with the plan hash and **typed target path** `demo/app/production` | Reasonable, but see F-17 |
| Production approval (own plan) | tick "This is my own plan. I approve it myself ..." **and** a second dialog with the **same typed path again** | The second typing and the tick together feel like one ceremony too many |
| Re-authentication (passkey) | never shown in the browser after sign-in; I called it once myself before creating plans over REST | n/a here (the lab session was fresh, so this does not prove it is never asked) |

## 2. Findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish.

### P1: blocks a task

**F-01 (P1) The Web App cannot plan a migration. EXECUTED.**
Draft a change, fill the form, "Create plan" gives
`The request failed / migration.yaml does not match the manifest schema. Error code MIGRATION_MANIFEST_INVALID`.
The response body (browser network capture) is
`details.errors[0] = { path: "/execution", code: "unresolved_execution_role", message: "The value cannot be materialized." }`.
The generated `migration.yaml` has no `execution.role`, the form has no role field, and the browser
sends no project `defaults` (the lab seed sends `defaults: { role: 'migrator', ... }` itself).
The project even has `executionRoles: { migrator: app_migrator }` registered, so the server could
resolve it. Nothing on the page says "set a role"; the details are dropped by the dialog. Every
Web App user who follows the page's own instructions (SQL page, "Draft a change") hits this. I
could continue only by posting the plan over REST (EXECUTED-REST). Evidence: `05-draft-classification-denied.png`
(the draft), the network capture is quoted here.
*Wish:* the form takes the role from the project defaults, shows the server's `details.errors` in the dialog, and a missing role is a visible form field.

**F-02 (P1) A production plan is denied for a reason the page never shows. EXECUTED.**
Production plan of my first migration: `Policy (Blocked) ... migration.lint-errors (failed; the rule denies) The bundles have blocking findings. What to do: Fix the findings shown in the plan and plan again.`
No finding is shown anywhere on the plan page, for the owner either. Only the lint endpoint
(EXECUTED-REST) reveals it: `table_without_grant, level "warn", blocking true: public.invoices has no explicit GRANT in this migration.`
So a person sees "fix the findings shown in the plan" with none shown, and the finding is called
"warn" while it blocks. The same plan on staging had `blockingFindings: 0` and was allowed, so the
developer learns the problem only at the production gate, after the migration already ran on
staging. Evidence: `07-prod-plan-denied.png`.
*Wish:* lint results (rule, level, message, line) on every plan page; lint on staging plans too; "warn" and "blocking" must not both be true.

**F-03 (P1) A migration blocked at production cannot be fixed forward. EXECUTED + EXECUTED-REST.**
Because the lint finding is part of the bundle, a follow-up migration with the GRANT
(`grant-invoices`, applied and verified on staging) does not clear it: the production plan for
both bundles was denied again with the same text. The only exits are a new revision of the same
migration id (works, F-13) or a new name with a different table. Nothing explains this, and the
first bundle stays in the "Pending" list of production forever.

**F-04 (P1, task 2) A developer cannot find out how to connect. EXECUTED.**
Connect sheet, tabs "Direct connection" and "Application": the whole content is a lock icon,
`Only registry administrators can see endpoint addresses. Endpoint addresses need the registry.manage permission. ExponetDB did not ask for them.`
"Registry administrators" is not defined (who? where do I ask?), there is no link or request
action, and the "Application" tab is the same locked panel, so even the driver settings
(which do not need an address) are hidden. The CLI, MCP and REST tabs work and are good.
Evidence: `02-connect-locked.png`.
*Wish:* show host/port/database/TLS mode redacted where allowed, name the role that can see it, offer "ask an owner".

### P2: painful

**F-05 (P2) Global "go to" shortcuts fire inside the SQL editor. EXECUTED.**
Typing `bigserial` into the editor (`g` then `s`) navigates to `/settings/products`; typing
`...(id bigserial...` in another run went to `/infrastructure/servers`. A typical migration
contains `bigserial`, `gen_random_uuid`, `integer` ... The text survived (`Back` restored the
tab), but the navigation is jarring and the rest of the keystrokes then run as shortcuts on the
new page. Single-character shortcuts must be ignored while an editable element has focus.

**F-06 (P2) Clicking the empty part of the editor does not focus it. EXECUTED, intermittent.**
In several runs a click at the editor's blank area left the wrapper `div` as the active element;
keystrokes then triggered F-05 shortcuts instead of typing. (In one run the same click worked, so I
treat it as intermittent.)

**F-07 (P2) Developer: "Check the bundle" fails with NOT_FOUND. EXECUTED.**
`POST /projects/prj_.../migrations/lint` returns 404:
`Could not read lint result / No such resource is visible to the caller. Error code NOT_FOUND`.
The same call works for the owner (EXECUTED-REST). The developer only has a staging binding, and
the lint resource is scoped to the project, so a permission problem is reported as "not found".
Also the SQL classification panel of Draft mode is permanently
`Could not read classification ... PERMISSION_DENIED` for the developer, in the very mode that is
meant for developers. A developer is the main user of both.

**F-08 (P2) Plan page for a developer is incomplete and the review is blind. EXECUTED.**
`Could not read stored files of this plan / No such resource is visible to the caller. Error code NOT_FOUND`
and `The files of this plan are not known.`; an amber box lists
`Could not read the approvals queue ... (PERMISSION_DENIED)`. Apply is still offered. The person who
wrote the SQL cannot read back what will run (the owner can). Evidence: `06-plan-staging.png`.

**F-09 (P2) Failure page: what failed, state, next step. EXECUTED.**
Operation page for the failed `bad-refunds` migration shows `FAILED`, `Not applied. The change did
not take effect on the target.`, `MIGRATION_EXECUTION_FAILED / A migration statement failed. At
statement 1 / SQLSTATE 42P01`. Good: it states clearly that nothing was applied and that it was
statement 1. Missing: the PostgreSQL message (`relation "public.refunds" does not exist`) or at
least what `42P01` means, the statement text, and any "what now" (re-plan a corrected revision;
withdraw). The plan page of the same failure says `Operation op_... is queued.` while the
state is FAILED (stale text), and `Verification: Not applicable ... This change has no
verification.` although the bundle has a verify.sql (it was not run, which is correct, but the
words suggest otherwise). Evidence: `09-failed-operation.png`, `10-failed-plan-page.png`.

**F-10 (P2) The failed bundle stays "Pending" with no way to discard or revise it. EXECUTED.**
Migrations > Pending lists `bad-refunds` (Not applied 1) with only "View SQL" and "Plan on staging".
Selecting "Plan on staging" would try the broken SQL again. There is no "revise", "abandon" or
"supersede" action and no explanation (the History filter has a "Superseded" value, so the concept
exists).

**F-11 (P2) Draft form opens below the fold, silently. EXECUTED.**
"Create migration" renders the bundle form under the editor and classification panel; the page does
not scroll or move focus. At 900 px high the user sees nothing change (`05-draft-classification-denied.png`).
Required fields (name, description) have no inline "required" marker; the only hint is a sentence at the very bottom,
`Fill in the name, the description and, unless the change is additive, the notes.`
The verify.sql skeleton (`SELECT false AS ok;`) is honest, but the ULID, the dependency field
(one id per line) and the declared-compatibility choices are developer-hostile for a first
migration; there is no example of a real check.

**F-12 (P2) Lock-risk and lineage rules produce alarming, unexplained text on a success path. EXECUTED.**
Production plan of `add-payments` (new empty table, `CREATE INDEX`): `migration.lock-risk (failed;
the rule requires) Lock severity high.` for a `SHARE` lock on a table created in the same
transaction, and `migration.fingerprint-lineage (failed; the rule requires) Production and the
evidence target diverged before this migration.` because my earlier, blocked migrations were
on staging only. The first is a false alarm, the second needs "which migration is missing". Both stay
listed as "failed" after the plan is approved, applied and verified (`Policy (Passed)`).

**F-13 (P2) The intended fix (a new revision of the same migration id) works but is not discoverable. EXECUTED-REST then EXECUTED.**
Re-planning `bad-refunds` with the same id and corrected SQL created "Revision 2" and applied and
verified on staging. The Web App's draft always mints a new ULID ("A new ULID made in this
browser"), there is no "revise this bundle" entry, and nothing tells the user a revision is the
right move. (Whether revision 2 of a bundle already applied on production would be accepted is not
tested.)

**F-14 (P2) Target Overview contradicts the Migrations tab. EXECUTED.**
Overview: `Migrations: No ledger state is recorded yet.` (after the sample migration was applied
and verified, and the Migrations page lists it). Backups tile: `Could not read (PERMISSION_DENIED)`.
The Overview is the page a newcomer reads first.

**F-15 (P2) Mobile (390 px). EXECUTED.**
No horizontal page scroll (checked `scrollWidth`), but: the breadcrumb of a target collapses to
`s.` plus the tier chip (the target name is unreadable); the Databases table clips at the Health
column with no visible affordance; the Migrations tab strip is cut (`P` of "Plans" visible);
the target switcher and Connect are icons without text. Evidence: `11-mobile-databases.png`,
`12-mobile-migrations.png`.

### P3: polish

**F-16 (P3) Developer sees actions they cannot use.** Databases page shows "Register target",
"Add server", "Register cluster", "Enroll node"; the Servers page says `You do not have access to
Server list. Missing permission: nodes.read` yet shows a full "Register server" form below it
(reached by accident through F-05). Overview ends with a red `Could not read Control Plane health`
card for a role that is never allowed to.

**F-17 (P3) Confirmation weight on production is uneven.** Apply and Approve both ask the same
typed path; approving your own plan additionally needs a checkbox (and the top "Approve" is
disabled until it is ticked: Playwright waited on a `aria-disabled` button; a user sees a disabled
button with the reason only in the Approvals section further down).

**F-18 (P3) Visual.** (a) The SQL page's left tabs render as `SavedHistoryTemplates` with no
separation (`04-sql-warning.png`, `05-...`). (b) A plain valid `SELECT 1` shows a warning triangle,
an amber line and "1 problem: 1 warning: Statement 1: SELECT. Classes: read-only." which is
information, not a problem. (c) After the first typed letter the autocomplete popup offers
`XML`, `XMLAGG`, ... and covers the editor (`CREATE TABLE x`). (d) Duplicate sentences
`This does not mean the text is safe ...` render outside the card in a different weight
(`05-...`). (e) The plan "Before it can run" list repeats "Passed" rows even when nothing was
checked. (f) The Tables list has a "Belongs to: None" column. (g) Page titles use "Plan state:
ACTIVE" in capitals in a small pill that is easy to miss.

**F-19 (P3) Accessibility observed.** Skip link present; modal dialogs trap focus and name their
buttons; table and form fields have labels. Problems: (a) the editor's focus handling (F-06); (b)
the single-key shortcuts (F-05, WCAG 2.1.4); (c) the plan "Approve" button is only
`aria-disabled` with no adjacent text; (d) status is carried by small pills and colored icons,
also text, so fine. Not tested: screen reader output, keyboard-only walk of the full flow.

**F-20 (P3) Wording.** `Applied is not verified` is repeated in five places on one page;
"Operation ... is queued" is shown after success and failure. `Class high : A structural change,
restart, credential rotation or session termination on production.` is the same sentence for a
`CREATE TABLE` as for a credential rotation. "Showing part of Plan" is a good honest banner but its
text ("the files it runs are read from the bundle store") is hard to parse.

## 3. What worked well (EXECUTED)

- The three-layer feedback on the Migrations tab (counts, Pending, History) and "Verified just now"
  next to an operation link answer task 4 in two clicks.
- Applied versus verified are separate rows on the plan page, with an explicit sentence on
  what "Not applied" means (nothing changed).
- The production flow (Pending -> select -> Plan on production -> plan page -> Apply -> Approve)
  is coherent and every dialog names the target, tier, class and plan hash. Evidence that a
  production change needs the typed path is `08-prod-apply-typed-path.png`.
- Honest errors: no empty states hide permission failures; "This does not mean there is no ..." is
  stated each time.
- Staging apply plus verification took about 10 seconds and needed one click and one confirm.
- The Connect sheet's CLI, MCP and REST tabs are copy-paste ready and use the real server URL.

## 4. Top 10 improvements by real value

1. Make the Web App plan a migration: resolve the execution role from the project, expose it in the draft form, and show `details.errors` in the dialog (F-01).
2. Show lint findings (rule, level, line) on every plan page and in "Check the bundle", for staging as well as production, and fix "warn but blocking" (F-02, F-07).
3. Let the draft flow "revise a migration" (same id, next revision) and explain in the failure page that this is the fix; add "discard / supersede" for a failed pending bundle (F-03, F-10, F-13).
4. Fix single-key shortcuts inside editors and the editor focus on click (F-05, F-06).
5. Make Connect useful for developers: show driver settings and the TLS mode, redact only the address, name who can grant `registry.manage` (F-04).
6. Developer permissions: give the project-scoped lint, classification and stored-files reads to anyone who may plan on an environment, or say "you lack X" instead of NOT_FOUND (F-07, F-08).
7. Failure page: PostgreSQL message and statement, state in words ("transaction rolled back, database unchanged"), and a next step; drop the stale "is queued" text (F-09, F-20).
8. Fix the target Overview contradictions (migrations count, ledger state, permission cards) (F-14, F-16).
9. Explain the lock-risk and lineage rules in plain words with the exact cause, and stop showing "failed" rows on an approved plan (F-12).
10. Mobile pass: breadcrumb, table overflow cues and the tab strip (F-15), plus the SQL tab-bar and autocomplete polish (F-18).

## 5. Method notes and limits

- I did not read the discovery reports. I read the lab README, the product text on screen, and, after
  seeing the results, `seed.ts`, `packages/migrations/src/format/projection.ts` and the manifest
  schema only to confirm F-01 (INFERRED: the cause of `unresolved_execution_role`) and F-02.
- Personas were played by the lab's `developer` (staging-only) and `owner`. Passkey sign-in was used
  for speed. Several scripted steps (plan creation over REST, F-01 workaround) are not what a person
  can do in the browser; they are marked EXECUTED-REST.
- Not done: break-glass, rejecting a plan, withdrawing a plan, drift, SQL query run, keyboard-only
  accessibility walk, a rollback of production, production plan for a revised bundle.
- Production in the lab now holds `add-payments` but not `add-invoices-table`; the lab is disposable.
