# UXT-1, round 2: newcomer and application developer (lab `walk`)

Date: 2026-12-06. Tester: one session playing UXT-1. Environment: `main` at `53eceba3`, the walkthrough
lab (`up.sh`), Web App `http://localhost:8480`, Playwright with Chromium 158 (1440x900 and 390x844;
three screenshots at deviceScaleFactor 2, named `hq-*`, the rest at 1). People: `developer`
(staging only) for everything; `owner` only to see the production side of a refusal.
Screenshots: `UXT-1/`. Data written in the lab: bundles `add-invoices`, `add-refund-reason` (revision 2),
`add-notes`, `grant-invoices`, `add-tags` (MCP) on staging; one production plan (`Active`, never applied).

**Legend.** EXECUTED = done in the real browser. EXECUTED-MCP / EXECUTED-REST = done with the lab's
`mcp.ts` or a developer API token (`token.ts`), as that person's client would. Nothing was INFERRED
from code.

## 1. Summary

**What works now.** The round-1 blocker is gone: a developer drafts a change in the SQL editor, pastes SQL,
checks the bundle, creates a plan on staging, applies it and sees it verified, all in the browser, in under
two minutes. The plan page shows lint findings (level, rule, place, message, "what to do"), says whether each
one blocks this plan or only the production plan, and shows lock facts per statement. A failed migration shows
SQLSTATE with its meaning and a "What to do next" block; the pending list offers Revise and Discard; Revise
produced revision 2, applied and verified. The ledger menu offers "Verify again" and "Plan rollback" (with the
reason when there is no `down.sql`). Typing `bigserial` in the editor no longer navigates away. The target
overview agrees with the Migrations tab. A dependent GRANT bundle planned together with the blocked one clears
the production lint gate (checked as owner). Production is hidden from the developer with an explained 404 in
Web, REST and MCP.

**What still hurts.** (1) Failure and recovery guidance is partly wrong or missing: the not-applied failure page
tells the developer an `undefined_table` error is "transient"; a verification failure says "0 of 4 expectations
failed" while one failed and offers no next step. (2) A developer cannot reach project-level reads (execution
roles, cross-environment migrations, the promotion stream): empty "Execution role" fields to guess, and a
`NOT_FOUND` page on Promotion; there is no hand-off for "I need this on production". (3) The Web draft cannot
author `down.sql`, so "Plan rollback" exists only for bundles written with the CLI or an agent. (4) Connect still
gives no address (OD-41 is open). (5) Polish items from round 1 (tab bar, SELECT 1 warning, mobile tab strip,
actions a developer cannot use) are unchanged.

Counts: round 1 had 20 findings. Round 2: 10 fixed, 7 partly fixed, 2 not fixed, 1 not retested.
New: 0 P0, 0 P1, 5 P2, 6 P3.

## 2. Round-1 findings

| Id | Sev | Status | Evidence |
|---|---|---|---|
| F-01 Web App cannot plan a migration | P1 | **Fixed** | Draft, name, description, role `migrator`, "Create plan": plan created, no error; applied and verified (`11-plan-staging.png`, `13-after-apply.png`). Caveat: the role field starts empty, see N-03. |
| F-02 lint invisible, "warn" blocks | P1 | **Fixed** | "Check the bundle" and the plan page show `table_without_grant`, level, rule, line, remediation; "0 of them block this plan. 1 more will block the production plan". The same finding is level `error` in the check and `Warning / Will block production` on the staging plan: wording is consistent and honest (`10-lint-result.png`, `hq-plan-lint.png`). |
| F-03 blocked migration cannot be fixed forward | P1 | **Fixed** | Developer applied `grant-invoices` (dependsOn `add-invoices`) on staging; owner's production plan for both: Policy Passed, Evidence Passed, lint "found nothing" (`31-owner-prod-plan-both.png`). The single bundle alone is denied with an actionable "What to do" (`30-owner-prod-plan.png`). The developer only learns this from the staging plan's "will block production" line. |
| F-04 developer cannot find how to connect | P1 | **Partly fixed** | Connect now names the roles (`owner`, `admin`), links the open decision OD-41 and lists settings that need no address (`sslmode=verify-full`, login role). Host and port are still not shown; "Application" tab still has no driver snippet (`05-connect.png`, `hq-connect.png`). Waiting on OD-41. |
| F-05 shortcuts fire in the editor | P2 | **Fixed** | Typed `bigserial`, `gen_random_uuid`-style text and a full migration: no navigation, URL unchanged (`07-sql-typed.png`). |
| F-06 click does not focus editor | P2 | **Fixed** | A click on the blank editor area focused it in all 9 runs; not seen intermittently this time. |
| F-07 developer lint/classification refused | P2 | **Fixed for lint and classification; project reads remain** | Classification panel and "Check the bundle" work for the developer. `GET /projects/{id}/execution-roles` and `/projects/{id}/migrations` still return 404 for the developer (N-03). |
| F-08 plan page incomplete for developer | P2 | **Partly fixed** | Stored `up.sql`/`verify.sql` now render with line numbers. An amber "Showing part of Plan: Could not read the approvals queue (PERMISSION_DENIED)" box still shows on every plan page of a developer, including an applied one. |
| F-09 failure page lacks cause and next step | P2 | **Partly fixed** | SQLSTATE 42P01 with meaning and condition, statement number, "Not applied", the stale "is queued" text is gone, Verification says "Not run. Nothing was applied" (`15-failed-operation.png`). The PostgreSQL message is withheld on purpose (D-MIG-4) and the page says so. But the next-step text is wrong, N-02. |
| F-10 failed bundle stays pending, no way out | P2 | **Fixed** | Pending list: View SQL, Revise, Discard, Plan (`16-pending.png`). |
| F-11 draft form below the fold | P2 | **Fixed** | Focus moves to the Name field, "(required)" markers, a real example check in the verify skeleton (`09-draft-form-full.png`). |
| F-12 lock-risk and lineage alarms | P2 | **Partly fixed** | Lock text is now "SHARE (severity High) on a table this migration creates; waits for nobody". "Failed" rows on an approved plan are gone. Lineage message was not provoked this round. The summary still says "Strongest lock: None", N-07. |
| F-13 revision not discoverable | P2 | **Fixed** | Revise sheet explains "Revision 1 is stored. The plan stores revision 2."; revision 2 applied and verified (`17-revise-sheet.png`, `18-revision-applied.png`). |
| F-14 overview contradicts Migrations | P2 | **Partly fixed** | Overview shows "Migrations 1 applied, Last just now". The Backups tile still reads "Could not read (PERMISSION_DENIED)" for the developer, the Overview page still ends with a red Control Plane health error card. |
| F-15 mobile | P2 | **Partly fixed** | No horizontal page scroll; target name and tier now readable in the bar ("staging Non-produ…"). The Migrations tab strip is still cut ("P") with no scroll cue (`33-mobile-migrations.png`). |
| F-16 actions a developer cannot use | P3 | **Not fixed** | `/targets` still shows Register target, Add server, Register cluster, Enroll node; Overview still shows the Control Plane error card. |
| F-17 uneven production confirmation | P3 | **Not retested** | The persona cannot apply on production; not exercised here. |
| F-18 visual polish | P3 | **Not fixed (a, b)** | Left tabs still render "SavedHistoryTemplates"; `SELECT 1;` still shows a warning triangle and "1 problem: 1 warning ... Classes: read-only" (`36-sql-select1.png`). Autocomplete popup still appears while typing (`38-sql-autocomplete.png`). (d) to (g) not rechecked. |
| F-19 accessibility | P3 | **Partly fixed** | Single-key shortcut and editor focus problems are fixed. Keyboard-only walk and screen reader still not done. |
| F-20 wording | P3 | **Partly fixed** | "is queued" gone; a `CREATE TABLE` on staging is now class `standard` in the apply dialog, not the credential-rotation sentence (`12-apply-dialog.png`). "Applied is not verified" still repeats on one page. |

## 3. Tasks done this round (all as `developer` unless noted)

1. **Newcomer.** Overview, Databases, target page, Migrations, Connect: found what each is (the "Where it runs" block names server, cluster; Connect explains that applications connect directly). Migration state readable in two clicks: counts, ledger rows, "Verified just now".
2. **Draft and plan.** SQL editor paste, Draft a change, Create migration, form, Check the bundle, Create plan: works. Apply dialog: one click, no re-authentication, shows class and plan hash.
3. **Failing migration.** `ALTER TABLE public.refunds ...` on a missing table: Failed, SQLSTATE 42P01 with meaning. Recovery through Pending, Revise (role typed by hand), plan, apply, verified: works.
4. **Failing verification.** `add-notes` with a wrong check: Applied, Verification failed. Ledger menu: "Verify again" (ran, failed again, as expected), "Plan rollback" (explains there is no `down.sql`).
5. **Rollback.** Through MCP with a bundle that has `down.sql`: `migration_rollback_plan`, `plan_apply`: reverted, ledger row "Reverted, Verified".
6. **Production.** `GET /targets/{prod}`, a production plan and `migrations_status` for production: refused as not found with the remediation "ask an administrator for access or give a new consent" (REST, MCP). Web: "Page not found ... you may not have access to its environment. Ask an owner or administrator".

## 4. New findings

| Id | Sev | Finding |
|---|---|---|
| N-01 | P2 | **Verification failure page contradicts itself and offers no next step.** Operation page of `add-notes`: "01M96F3...: 0 of 4 expectations failed, 0 excused" above a table row `check_0 failed`. No "What to do next" block on this page (the not-applied failure has one). For an applied bundle with a wrong `verify.sql`, Revise is not offered (only pending bundles), "Verify again" repeats the same check, and the only way out is a forward migration; nothing says that. Repro: draft `CREATE TABLE public.notes ...` with verify `SELECT to_regclass('public.notes_wrong') IS NOT NULL AS ok;`, plan, apply, open the operation (`20-verify-failed-op.png`, `22-verify-again-result.png`). Expected: counts that add up (1 failed), and a next step. |
| N-02 | P2 | **"What to do next" calls a permanent error transient.** For `42P01 undefined_table` the first paragraph says "The failure is transient (a lock timeout, deadlock or serialization failure): plan the same revision again", and below it "it is applied somewhere, so it is not revised or discarded: write a follow-up" (after revision 2 was applied). Planning the same revision again would fail the same way. Repro: failed `add-refund-reason` operation `op_01M96F07WKQF54XMBDAZFYCJGJ` (`hq-failed-op-next.png`). Expected: advice by error class; not the transient text for `undefined_table`. |
| N-03 | P2 | **A developer cannot read project-level resources, with weak fallbacks.** `GET /projects/{id}/execution-roles` and `/projects/{id}/migrations` return 404 `NOT_FOUND`. Effects: the draft form's "Execution role (required)" and the Revise sheet's role start empty ("could not be read. Enter the alias ... usually migrator"), so a newcomer must guess `migrator`; the Promotion page shows "Could not read Migration stream ... NOT_FOUND ... Use an id from a list the caller can see" (`26-promotion-project.png`) and a banner "Showing an earlier read of Projects: Source: cached". There is no way for a staging-only developer to see what is ready for production or to ask someone to promote it. Expected: roles readable for anyone who may plan; Promotion shows the staging side and says production is not visible to this role and who can promote. |
| N-04 | P2 | **The Web draft cannot author `down.sql`.** The form has up.sql, verify.sql and manifest fields only, so "Plan rollback" is only possible for bundles made with the CLI or an agent; for Web bundles the menu says "Undo it with a new, forward migration". The rollback plan page then shows "The overall analysis is not known" and "Drops: not known" for a `DROP TABLE` (`27-rollback-plan-page.png`). Expected: an optional down.sql field with a safety choice, and an analysis for a rollback. |
| N-05 | P2 | **Agent/REST manifest error does not name the field.** MCP `migration_plan` with `execution.role` but no `searchPath`: `MIGRATION_MANIFEST_INVALID`, `details.errors[0] = {path:"/execution", code:"unresolved_search_path", message:"The value cannot be materialized."}`; without role, `unresolved_execution_role`. Both only name `/execution`; the remediation points at the schema resource. An agent needs `execution.role` and `execution.searchPath` (or project defaults) found by trial. Expected: `path: /execution/searchPath` and a message that says "set it or send project defaults". |
| N-06 | P3 | **Draft mode shows a read-path refusal.** With two write statements in Draft mode the classification panel opens with "Not admitted on the read path: QUERY_CONSTRUCT_UNSUPPORTED (multiple_statements)", which is irrelevant to a draft (`08-draft-classified.png`). |
| N-07 | P3 | **Plan facts disagree.** "Strongest lock: None" in the summary and analysis block while statement 2 reads "SHARE (severity High)". The lint card also says "1 non-ASCII character underlined" for pure ASCII SQL (`11-plan-staging.png`). |
| N-08 | P3 | **Ledger counters include a reverted migration.** After the rollback the Migrations tab shows "Applied 6, Verified 5, Verification failed 1" while one row is "Reverted"; the target overview counts unreverted ones. |
| N-09 | P3 | **Rollback refusal text does not fit its reason.** `MIGRATION_ROLLBACK_BLOCKED` with `reason: no_down_sql` has the remediation "Roll back the later or dependent migrations first, or write a forward migration" and `resolution.kind: ask_human` (MCP and REST). |
| N-10 | P3 | **Editor typing quirk.** Typing a multi-line statement by keyboard leaves a stray `)` (auto-closed bracket moves to a later line), which gives a syntax error at line 8 (pasting works). Standard editor behavior but a newcomer will meet it. |
| N-11 | P3 | **Verify-again operation lists an "execute" step.** The operation started by "Verify again" shows "Step execute: Succeeded" although the dialog says up.sql never runs (`22-verify-again-result.png`). Observed; cause not investigated. |

## 5. Not tested, and why

- Production apply, approval and the typed-path dialogs (F-17): the developer has no production access; the owner side was only used to read the production plan refusal and success.
- The lineage rule text (F-12): no divergence arose between staging and production in this run.
- Keyboard-only walk and screen reader (F-19): not done; no tooling for it here.
- Break-glass, access review and incident access: not part of this persona.
- Revise on a bundle that is applied on staging but pending on production (the owner's Pending list offers it): not tried.
- Real hosts, real data: none; only the lab and `@example.test` identities. The ExponetDB, Coolify, Supabase and REOSA connectors were not used; MCP calls went through the lab's `mcp.ts`.
