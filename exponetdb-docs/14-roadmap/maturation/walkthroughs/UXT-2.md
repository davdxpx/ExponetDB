# UXT-2: administrator walkthrough (Petra and Tom)

| | |
|---|---|
| Tester | user-research session UXT-2 (no product code changed, discovery reports not read before the walkthrough) |
| Date | 2026-12-05 |
| Build | walkthrough lab `walk` from `bash tooling/dev/walkthrough/up.sh` on branch `feat/maturation-uxt-2` (Web App at `http://localhost:8480`, image `db6540fea916`) |
| Method | Real Chromium (Playwright 1.56.1, virtual passkey), signed in as `owner`, 1280 px and 390 px wide. One extra disposable PostgreSQL 17 container (`analytics`, TLS, on the lab network) acted as the "new server". The CLI was not used (no profile existed; it needs a browser login) |
| Legend | **EXECUTED** = I did it in the browser and saw the result. **INFERRED** = read from a page, a doc or code, not run. Every finding below says which |

Screenshots are in [`UXT-2/`](./UXT-2/) (12 files). Other states were viewed
and judged but are not committed.

## 1. Summary per task

| # | Task | Done | Steps (EXECUTED) | Confirmations on the way |
|---|---|---|---|---|
| 1 | Petra: connect a new server, cluster, database and target | **Yes**, through the Web App only, plus one `psql` session by hand | 7 plans (server, cluster, confirm cluster, database, project, tier, target) and 5 credential forms; about 60 clicks, 8 form fills, about 25 page loads | 7 apply dialogs, 1 extra "create plan" dialog (target), 1 typed string (tier), 0 re-authentications (session was fresh) |
| 2 | Petra: manage the database (roles, rotation, settings, health, locks, sessions, statistics, advisors, SQL editor) | **Partly** | Read every target page; ran advisors; ran about 25 SQL statements; rotated one credential | Rotation: 0 confirmations. Reads: none |
| 3 | Petra: backup and restore | **No** (nothing can be created in this lab; the product says so truthfully but gives no way forward) | Backups page, target backups tab, "Adopt a repository" form opened, not submitted | n/a |
| 4 | Tom: remove a server/cluster that still has databases | **Yes**, bottom-up, 4 plans | Read the dependency panel, decommissioned the target, retired the database record, retired the cluster, retired the server | 8 dialogs (4 at plan creation, 4 at apply), 6 typed strings, 6 ticked checkboxes, 0 re-authentications (fresh session) |
| 5 | Tom: node-agent enrollment | **No**: the enrollment operation failed with `PRECONDITION_FAILED` and no reason | Planned and applied `node.enroll`, tried to reveal the token | 1 typed string (plan id) |
| 6 | Tom: two databases, declared tier, credential rotation, policy setting, by hand | **Yes** (databases registered, tier declared, one credential rotated, one policy changed) | 2 + 1 + 1 + 1 plans, one credential form | 4 apply dialogs, 2 typed strings, 1 re-authentication (only because the session had been idle 6 minutes), 0 for the rotation |

Counting rules: "apply dialog" is the modal "Apply this plan?" or "Create the ... plan?". Typed strings are the
"To confirm, type ..." fields. Whenever I signed in fresh, **no re-authentication was asked at all**; I only
saw one after the session had been idle for six minutes ([screenshot 11](./UXT-2/11-reauth-after-idle.png)),
so the number of re-authentications a real person meets depends on how long the tab was open.

## 2. What worked well (EXECUTED)

- The registration chain is honest and ordered: the cluster page says "Run the script below... Set each login
  password... Enter the same password once on the credentials page... Confirm the cluster", and every step
  worked as written. Cluster went from "Pending confirmation" to "Active" with the system identifier pinned.
- The removal panel ([screenshot 12](./UXT-2/12-cluster-removal-dependencies.png)) is the best page I used:
  it says what is blocking ("1 database is registered on this cluster"), how to resolve it ("Decommission the
  target on each database, then retire the database record. The database on the cluster is not touched."),
  what goes with it, and "Plan removal of this cluster" stays disabled ("Resolve the items above first.")
  until it is resolved. It also tells me nothing in PostgreSQL is dropped.
- Every read says where it comes from and when ("Live", "Sampled", "just now (2026-12-05 20:22 UTC)"),
  "Unknown" is never shown as healthy, and the overview counts "UNKNOWN 3" backups instead of pretending.
- The SQL editor refuses `create table t(a int)` with "This text changes data or the schema... Nothing was
  run." and offers "Draft a change". Qualified catalog queries (`pg_catalog.pg_settings`, `pg_catalog.pg_roles`,
  `pg_catalog.pg_stat_activity`) work and return real data.
- Keyboard focus is clearly visible (green ring, checked by Tab screenshot). One `h1` per page, `lang="en"`,
  `main` landmark, skip link present, no image without `alt`.
- Credential rotation works and is fast: new password set in PostgreSQL, one form, verified by the worker
  within about 25 seconds, old version shown as "retired".

## 3. Findings

Severity: **P0** broken or security, **P1** blocks the task, **P2** painful, **P3** polish.

### P1

**F1. Typing `gs` in the SQL editor leaves the page (shortcut chord leaks out of the editor). EXECUTED**

- Reproduction: `/t/demo/shop/staging/sql`, click into the editor, type `select name from pg_settings`. At the
  final `gs` the app navigates to `/settings/products`. The same happens for `gs` alone and for a comment such
  as `-- going to settings`; `g s`, `g_s` and `setting` do not trigger it. Evidence:
  [screenshot 04](./UXT-2/04-sql-gs-chord-lands-on-settings.png) (the page I landed on while typing).
- Cause (INFERRED from `apps/web/src/shell/commands.tsx:34-55` and `navigation.ts:82-156`): each main section
  registers a two-key "go to" chord (`nav.settings` and eight more); the editor's focused element is not
  treated as a text input by the chord handler. Other chords (`g` + the other section keys) are probably
  affected the same way; I only confirmed `gs`.
- Impact: a person who types the very common word `settings`, `logs`, `msgs`, `tags` or `flags` in a query is thrown to
  another page mid-sentence. I did not verify whether the unsent text survives (the tab state); the
  query was gone on the page I could see.

**F2. Node enrollment fails with `PRECONDITION_FAILED`, no reason, and the server page keeps offering "Reveal token". EXECUTED**

- `Servers > analytics-host-1 > Plan enrollment`, apply with the typed plan id. The operation ends
  `FAILED`, "Error code PRECONDITION_FAILED. This version of the Web App does not know this code. Look it up
  in the error catalog." ([screenshot 06](./UXT-2/06-node-enrollment-failed.png)); the plan page repeats it and
  the "Verification" row says "Not applicable... That proves nothing about its effect."
- The server page then still shows "Planned just now" with a **Reveal token** button; pressing it returns
  `No such resource is visible to the caller. (NOT_FOUND)` (POST `/api/v1/enrollment-tokens/ent_…/reveal` 404).
  There is no link between the failed operation and the dead token.
- Probable cause (INFERRED): the lab's agent PKI is not initialized, as `Infrastructure > Certificates` says
  ("Agent root CA: not initialized in the Control Store yet", all four authorities). The product never connects
  the two pages, so a person cannot tell a lab limitation from a defect.
- Tom's question "what do I have to do on a real host" is not answered anywhere in the Web App. The Nodes page
  says only "Open a server and plan its enrollment to add a node agent." The install and `exponetdb-node enroll
  --token-file -` steps exist only in `exponetdb-docs/07-node-agent/enrollment.md` (INFERRED, read, not run).

**F3. Backups: no path to create or restore anything, and nothing says what to do first. EXECUTED (reads), INFERRED (flow)**

- `/backups` and the target "Backups" tab say, correctly: "No backup repository is registered", "No repository
  allows ExponetDB to start runs", "No observed repository to restore from". "Plan a backup run", "Plan a
  drill", "Plan a recovery" and "Record an offline drill" are disabled, each with a one-line reason.
- "Adopt a repository" opens a form (layer "Physical (L1)", engine, storage provider, endpoint host, bucket,
  stanza, repository index...) that adopts an **existing** pgBackRest repository for read-only observation.
  Nothing in the product says: you need a node agent, a configured engine and a repository first; here is the
  order. For an external cluster without a node, backups are effectively out of reach; the page never states
  that as a fact.
- Grade: honest, but a person asking "can I create a backup and restore it?" gets only "no, because ...",
  never "to get there do A, B, C". Task 3 is **No**.

### P2

**F4. The SQL editor's main refusal message hides the reason. EXECUTED**

- `select * from customers`, `select relname from pg_class limit 2`, `select count(*) from pg_stat_activity`,
  `select * from pg_roles`, `select datname from pg_database` all fail with: "Could not read query result. The
  query uses a construct the admission cannot classify as free of side effects. This does not mean there is
  no query result. Error code QUERY_CONSTRUCT_UNSUPPORTED."
- The real reason (unqualified table names) is only visible after opening "Show how the server classifies this
  text": "Not admitted on the read path: QUERY_CONSTRUCT_UNSUPPORTED (relation_unqualified)"
  ([screenshot 03](./UXT-2/03-sql-relation-unqualified.png)). With `public.customers` or
  `pg_catalog.pg_stat_activity` the same query runs. `pg_sleep()` is refused even when qualified.
- For a PostgreSQL administrator, `select * from pg_stat_activity` is the first query she types; the product
  answers in jargon ("admission", "construct") and hides the one hint that fixes it. The error should say
  "Write schema-qualified table names, for example public.customers."
- Also: with two statements in the editor (`select ... ; select 2`) the run button sent "statement 2 of 2" and
  returned only that result, without asking which one was meant (EXECUTED).

**F5. Confirmation weight is inconsistent and sometimes wrong. EXECUTED**

- Plans with no target tier are labeled **Production** with "This changes a production target." in the apply
  dialog even when they only create a server record ([screenshot 02](./UXT-2/02-server-record-says-production.png)),
  a project, a cluster registration or a policy change. "Target" in that dialog is a plan id (`pln_…`).
- Declaring a *non-production* tier for a cluster is class `high` and needs a typed confirmation of the raw
  cluster id, with the id wrapping mid-string ([screenshot 01](./UXT-2/01-tier-declaration-typed-confirm.png)).
  The plan expires in 15 minutes instead of 30.
- Decommissioning a **non-production** target is class `critical: Replaces or destroys data or identity` and
  asks for two typed strings at apply ("target path" and "effect target.decommission demo/shop/staging") after
  a third typed string at plan creation ([screenshot 07](./UXT-2/07-decommission-critical-two-typed.png)),
  although the same page says it "changes nothing in the database".
- By contrast, rotating an ExponetDB role credential (which can take the observer or migrator offline if the
  new value is wrong) needed no confirmation and no plan at all. Registering a database on a cluster is
  `standard`: one click and one confirm.
- The label says "type the target path" while the string to type is a cluster id or a plan id for most of the
  plans I had to type for.

**F6. The credential form cannot be used without a terminal and its errors are vague. EXECUTED**

- After saving: "Submitted version 1 of the observer password: pending until the worker verifies it. Your
  terminal shows when it is active." A Web App person has no terminal; the page does not refresh itself. It
  turned to "Version 2 is active" only after I reloaded ([screenshot 08](./UXT-2/08-credential-form-terminal-text.png)).
- Submitting the `reader` password before the cluster was confirmed returned: "The registry does not allow this
  change in its current state: the name, path or address is taken, or an object is in the wrong state.
  (REGISTRY_CONFLICT)". Nothing says "confirm the cluster first" or that `observer` goes first, and the
  cluster page lists all five roles as equal "Set the ... password" links.
- The credentials page is a bare card without the app frame, shows only the cluster **id**, and keeps the
  previously selected role's state when I switched roles by URL hash (a reload was needed).
- Minimum password length (16) is shown only on that page. A person following the cluster page's own advice
  (`psql \password`) can choose a shorter one and learns at the form.

**F7. Rotation is a manual two-step with an outage window and no guidance. EXECUTED**

- There is no "Rotate" action in the Web App for external clusters; the cluster page offers the same "Set the X
  password" link as for first-time setup. The honest sequence is: change the role in PostgreSQL, then tell
  ExponetDB. Between the two, the worker's old password fails. The page does not say that, does not say
  which order, and the CLI command `cluster credential rotate` is documented as "through the node" (INFERRED
  from `--help`), which an external cluster does not have.
- Good: the old version stays visible as "retired" in "Cluster roles", the new one as "active".

**F8. A cluster cannot be attached to a server from the Web App. EXECUTED**

- The register-cluster form has no server field; the cluster page says "Server: None", the server page says
  "No cluster is registered on this server." I found no control anywhere to link them (the CLI help also
  shows none). Only a node's enrollment would link them.
- Tom's scenario ("remove a server that still has databases on it") cannot be built or tested from the
  Web App: the server's removal panel said "Nothing blocks the removal now" because no cluster was ever on it.
  The dependency explanation on the **cluster** page is good (see section 2); the one on servers was
  therefore never exercised (INFERRED: it should behave the same).
- A pending enrollment (applied plan, dead token) did not block the server's removal either. The CLI help for
  `server retire` says it is allowed "only when ... no job or token is open"; I did not see the token counted
  (EXECUTED, but the failed enrollment may have created no token).

**F9. "PostgreSQL settings" and the roles of the database are missing from the target pages. EXECUTED**

- Target > Configuration: "PostgreSQL settings are not readable here yet. The Control Plane keeps no copy of
  server settings. They come from a node inspection of the host, which this page does not start." For an
  external cluster there is no node, so a settings page will never fill. The SQL editor can read the same
  data (`select name, setting from pg_catalog.pg_settings`), so the information is reachable, just not
  presented.
- "Roles" of a cluster means only ExponetDB's own five roles. There is no page to see, create or grant
  application roles; the Schema page has a "Roles" tab that I opened only as a name (not examined).
- Statistics: `Performance > Statements` shows "The pg_stat_statements extension is not available... (CAPABILITY_UNAVAILABLE)"
  on the seeded target and "Not sampled yet" on the new one. I did not switch to the "Tables and indexes" tab (NOT EXECUTED).

**F10. Plan review shows raw JSON as the change. EXECUTED**

- "What changes > Stored change" is the stored object, for a policy change
  `{"params": {"mode": "humans_only", ...}, "ruleId": "data.read", "scopeId": "tgt_01M93XA32FFRJ3ZGV1…"}`
  followed by a before/after JSON ([screenshot 09](./UXT-2/09-plan-review-raw-json.png)). The page itself
  calls it "data, not checked by ExponetDB". A person approving this has to translate a target id and a mode
  string. A one-line summary ("Rows of demo/app/staging: people only, was: by tier") is missing.
- The same page says "Production" and "This plan changes production." for a non-production policy target.

**F11. Contradicting or stale facts on pages that claim to be truthful. EXECUTED**

- Target overview (`/t/demo/app/staging`): "Migrations: No ledger state is recorded yet." while the "Migration
  head" section on the same page says "1 applied, 0 pending, Last applied: customers-and-orders".
- Target > Configuration: "Tier: staging" while every other page says "Non-production" (it shows the
  environment name in the tier field).
- Plan page of a finished operation: "Operation state: SUCCEEDED" next to "Operation op_… is queued." and
  "Apply (No verdict yet) Applied. The change ran on the target." The plan page does not refresh after apply;
  I had to reload to see the final state.
- Overview: "Control Plane ... Degraded", caused by `audit_chain: export_unconfigured` and
  `control_store_volume: volume_size_not_configured`. Both are installation facts the person cannot act on
  from the page; there is no link to what to configure.
- Cluster table: "Derived tier: No database yet" for a cluster that already had a registered database
  (right after the registration plan, before the target existed).

**F12. Register-target page: dead end and a misleading summary. EXECUTED**

- With a fresh cluster selected the page says "This cluster has no database that is free to register." with
  no link to the "Register a database" form that lives on the **cluster** page (I found it only by reading the
  cluster page in full; my first listing of its buttons had it cut off).
- Next to "Declare a cluster tier" the page offers "Open the credentials page", which has nothing to do with it.
- The environment note says "The environment is non-production" while the summary badge next to the path says
  **Production** (undeclared cluster). The explanation is one paragraph lower.

**F13. Tables lose columns at 1280 px and 390 px. EXECUTED**

- `/infrastructure/clusters` at 1280 px: "Declared tier" and "Health" are off the right edge, there is a faded edge but no
  scrollbar ([screenshot 05](./UXT-2/05-clusters-table-clipped-1280.png)); "lab staging" wraps in a narrow
  Name column while the ID column is wide. The same pattern on `/targets`, `/changes/plans` and `/backups` at 390 px
  (checked by script: `TABLE` wider than the viewport). The page itself does not scroll sideways.

### P3

- **F14.** Policies page has **49 buttons without an accessible name** (the per-rule toggles under "Other
  rules"), found by script; the Servers page has one unlabeled `select`; the SQL page skips one heading level.
  Many small targets (under 24 px) on `/audit` (57) and `/changes/plans` (37). EXECUTED (automated), not tested
  with a screen reader.
- **F15.** The policy target selector still offers a **decommissioned** target (`demo/shop/staging`). EXECUTED.
- **F16.** Native selects in the "Adopt an existing repository" dialog clip the descenders of their text
  (`Hetzner Object Storage`, `pgbackrest`); labels such as "Layer: Physical (L1)" are jargon without help.
  EXECUTED (looked at the screenshot).
- **F17.** Plan page content has a blue outline box around the whole body (a focus ring on the container)
  right after navigation; it reads as an error frame. EXECUTED (visible in screenshots 06 and 09).
- **F18.** At 390 px the target breadcrumb shrinks to "s." plus the tier select, and the inline text links
  "Add server / Register cluster / Enroll node" on `/targets` are plain underlined text above the filter
  chips, not buttons. EXECUTED ([screenshot 10](./UXT-2/10-targets-390px.png)).
- **F19.** After retiring, the server stays in the "Servers" list with a "Retired" badge and the same
  "No database yet" cells; there is no filter "hide retired" (EXECUTED), unlike the target list's "Not decommissioned".
- **F20.** The "Provider" select lists 24 vendors in one flat list with no search; "Tier" for a server shows
  "No database yet" in a column called "Tier" (reads like a label bug, EXECUTED).

## 4. Task details

### Task 1: connect a new server, cluster, database, target (Petra)

EXECUTED order and click cost (Web App only; `psql` once; fresh session each script, so no re-authentication):

1. Infrastructure > Servers: fill 2 fields, "Plan server registration", "Apply", "Apply plan" (3 clicks, 1 dialog).
2. Infrastructure > Clusters: fill name, paste CA PEM, label, host, port, TLS name; "Create cluster registration plan", "Apply", "Apply plan".
3. Cluster page: copy the bootstrap SQL (I read it from the page; the "Copy" button exists), run it as superuser in the container, set 5 passwords in PostgreSQL, `GRANT app_migrator ...` (my own extra step from the CLI quickstart; the cluster page does not mention it).
4. Credentials page for `observer`: password twice, "Save password". Then the cluster page "Plan confirmation", "Apply", "Apply plan" (cluster becomes Active, PostgreSQL 17.11, identifier pinned). Then 4 more credential forms.
5. Cluster page "Register a database": name, create plan, apply, confirm; re-run the bootstrap SQL ("it lists every registered database").
6. Settings > Projects: product, slug, name, create, apply, confirm (a project is needed for a new target path).
7. Cluster page: tier "Non-production", "Plan tier declaration", "Apply", **typed cluster id**, "Apply plan".
8. Databases > Register target: 5 selects, "Create registration plan", dialog "Create plan", "Apply", "Apply plan".

Where I got lost: (a) step 8's database list was empty and the message did not point to step 5; (b) which
credential first; (c) that a new target path needs a new project (the form only offers existing projects, and
there is no "create project" link from it); (d) the missing "tier" decision: an undeclared cluster is "treated as
production" and the tier declaration comes with the heaviest confirmation of the chain.

Visual: forms are clean; every label is above its field; the CA bundle textarea is large; all pages render without
console errors (checked on the 8 target pages; 0 console errors).

### Task 2: manage the database (Petra)

| Need | Result | Where |
|---|---|---|
| Health | Good: "Can we reach it / Does it answer correctly / Is anything stuck", probe table, history charts, "Sampled just now" | Overview |
| Locks, sessions | Good: Connections page groups by role and application, shows blockers; "Live: reading every 15 s"; no session actions (read only, as stated) | Connections, Locks |
| Statistics | Statements need `pg_stat_statements` (not available here); tables tab not opened | Performance (partly) |
| Advisors | Ran: "No rule that ran reported anything. Some rules did not run" and names `unused_index`: "The statistics cover too short a time". Honest; nothing to judge on an empty database | Advisors |
| SQL editor | Works with schema-qualified names; refused with a poor message otherwise (F4); `gs` bug (F1) | SQL |
| Settings | Not readable on the page (F9) but readable through SQL | Configuration |
| Roles, rotation | Only ExponetDB's five roles; rotation works but is manual (F7) | Cluster page, credentials |
| Policy | One real setting (data reads by tier), shown with the rule table | Settings > Policies |

Missing for an experienced administrator (INFERRED from what exists): create or alter application roles and grants,
view or change PostgreSQL parameters on an external cluster, kill a runaway session (CLI has `session terminate`
as a plan, not tested), a `VACUUM`/bloat action (read only), extension management.

### Task 3: backups (Petra)

See F3. Everything is read-only here. Statement counts: Overview says "UNKNOWN 3" for three clusters, each with
"0 repositories". No place explains pgBackRest, the node requirement or the offline runbook. The CLI has
`restore runbook`, `backup adopt`, `drill plan` (INFERRED from `--help`), none of which the Web App links.

### Task 4: bottom-up removal (Tom)

EXECUTED on my own `analytics` cluster (target `demo/shop/staging`, database `shop`, server `analytics-host-1`):

1. Read the cluster's "Before it can be removed" panel: the instructions were correct and complete.
2. Target > Configuration > Decommission: reason code, "Plan decommission", dialog with typed path, "Create decommission plan"; plan page: "Apply", two typed strings, "Apply plan". The plan page's Class says `critical`.
3. Cluster page > Placements > "Retire record" (database): dialog with reason and **two ticked statements**, "Create plan"; plan page: "Apply", typed cluster id, "Apply plan".
4. Cluster page > "Plan removal of this cluster": dialog with two ticked statements, create, "Apply", typed cluster id, "Apply plan".
5. Server page > "Plan removal of this server": two ticks, create, "Apply", typed **plan id**, "Apply plan".

Total: 4 plans, 8 dialogs, 6 typed strings (counting each field), 6 ticks. The server stayed listed as "Retired".
Credentials: the removal panel says "5 active credentials (their secrets are not erased)". It does not say whether the
stored secrets can be erased later, or by whom.

### Task 5: node-agent enrollment (Tom)

See F2. What the Web App tells him (EXECUTED): the server page "Enroll a node: Enrollment has two steps: apply the
node.enroll plan, then reveal its token here, once, within 30 minutes. Only the person who applied the plan can reveal
it." What it does not tell him (INFERRED from `exponetdb-docs/07-node-agent/enrollment.md`): install the node package on the host,
run `exponetdb-node enroll --token-file -`, the gateway address must be reachable from the host, the host needs
the node's local PostgreSQL and a systemd unit, and each discovered cluster must then be confirmed.
The lab has no node; the Certificates page confirms "No node can connect".

### Task 6: the larger administrative job by hand (Tom)

EXECUTED on the lab `staging` cluster (databases `ledger`, `reports` created in the container by `psql`):

| Step | Actions | Confirmations |
|---|---|---|
| Register `ledger` and `reports` on the cluster | per database: field, create plan, Apply, Apply plan | 1 dialog each, class `standard`, no typed string |
| Declare tier "Non-production" on the cluster | select, "Plan tier declaration", "Apply", typed cluster id, "Apply plan" | 1 typed string; **after the tab had been open 6 minutes a "Confirm it is you" dialog appeared on top of the apply dialog** (passkey button or authenticator code) |
| Rotate the observer password | `ALTER ROLE` in PostgreSQL, open link, type twice, "Save password", wait, reload | none |
| Change a policy setting | pick target, pick mode "People only", "Create plan to change setting", "Apply", typed plan id, "Apply plan" | 1 typed string |

Counting every gate in this task: 4 apply dialogs (2 + tier + policy), 2 typed strings, 1 re-authentication
(idle only), 0 approvals. No approval was requested anywhere in my session because I was the owner (policy said
"No approval needed" on all plans); I did not test an agent or a non-owner path.

For the reauth dialog: it appears **after** the typed confirmation, over the apply dialog, with no sentence on
why now. Two modals stacked is the only time the frame looks busy ([screenshot 11](./UXT-2/11-reauth-after-idle.png)).

## 5. Accessibility observations (EXECUTED, automated and by eye; no screen reader)

- Good: skip link, visible focus ring, one `h1`, labeled inputs on forms, `aria-label="SQL query"` on the editor.
- Policies: 49 unnamed buttons (F14).
- Status is often conveyed by color plus text (badges say "Healthy", "Unknown"), good.
- Typed-confirmation fields repeat the instruction both in the label and below the field; the target string wraps
  mid-word, which makes it hard to read aloud or copy by eye (the `Copy` button on the plan hash exists, the target string
  has none).
- Native selects used in forms and the dialog work with the keyboard; the custom ones were not tested.

## 6. NOT executed (so nobody assumes otherwise)

Other roles (admin, developer, viewer), MCP, the CLI against the lab, dark theme, a production-tier approval (the
owner self-approved nothing because no plan needed it), "Tables and indexes" statistics, the Schema "Roles" tab
contents, saved queries, the audit export, keyboard-only use of the SQL editor beyond typing, real screen readers,
and any real host or provider.

## 7. Top 10 improvements by real value

1. **Fix the chord leak in the SQL editor** (F1): ignore chords when focus is inside any editable or `contenteditable`
   element. One word (`settings`) makes the product unusable for the person who types SQL.
2. **Say what is wrong in the SQL refusal** (F4): "Table names must be schema-qualified (public.customers)" in the main
   message, and accept the common unqualified form with the target's default `search_path` if the classifier can do it safely.
3. **Make enrollment failures explain themselves** (F2): translate `PRECONDITION_FAILED` into the missing precondition
   ("The agent PKI is not initialized"), hide or disable "Reveal token" when the operation failed, and link the
   Certificates page.
4. **Explain the backup prerequisites where the empty state is** (F3): a short "To get backups: node agent, engine,
   repository, then adopt" sequence on the Backups page with links; and say plainly that external clusters without a node cannot run backups.
5. **Unify confirmation weight** (F5): do not label server, project, cluster and policy plans "Production"; make
   "Declare non-production" and "decommission non-production target" lighter than their production counterparts;
   type something a person knows (a name or path, not an id) and never ask twice for the same string.
6. **Let a cluster be attached to a server and show the link** (F8), so the removal explanation for servers can
   actually be exercised and Tom's server page tells the truth about what depends on it.
7. **Credential flow for people without a terminal** (F6, F7): replace "Your terminal shows..." with live status on
   the page; a "Rotate" action that says "change the role in PostgreSQL first"; say "observer first" and explain
   `REGISTRY_CONFLICT`; give the credentials page the app frame and the cluster name.
8. **Plan review in words** (F10): one human sentence per plan above the JSON, and refresh the plan and operation pages when the state changes.
9. **Fix the contradictions** (F11): migrations "No ledger state" vs "1 applied", tier "staging" vs "Non-production",
   stale "is queued", "No database yet" on a cluster with a database.
10. **Responsive tables and a11y sweep** (F13, F14): horizontal scroll hint or card view for tables below 1280 px,
    names for the 49 policy buttons, and a settings view of `pg_settings` for external clusters (F9) that the observer
    role can already read.
