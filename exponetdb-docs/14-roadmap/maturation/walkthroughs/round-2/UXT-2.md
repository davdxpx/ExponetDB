# UXT-2, round 2: administrator walkthrough (DBA and infrastructure engineer)

| | |
|---|---|
| Tester | UXT-2 persona session, round 2 of the maturation initiative (no product code changed) |
| Date | 2026-12-06 |
| Build | `main` at `53eceba3c0c4df618be30b46dc28f67d1ffb157d`; walkthrough lab `walk` from `bash tooling/dev/cloud-session.sh` and `bash tooling/dev/walkthrough/up.sh` (image `exponetdb-walkthrough:53eceba3c0c4`) |
| Persona | `owner` (Web App, REST, MCP) and `owner` through the CLI with a read preset |
| Method | Chromium (Playwright 1.56.1, virtual passkey), 1440x900 at scale 1; screenshots 27 and 28 at scale 2. One extra disposable PostgreSQL 17 container (`exdb-uxt2-analytics`, TLS, on the lab network) played the "new server". The real Go node agent ran in a throwaway container on the lab network |
| Legend | **EXECUTED** = I did it and saw the result. **NOT RUN** = see section 5 |

Screenshots: [`UXT-2/`](./UXT-2/) (73 files). One screenshot that showed a one-time enrollment token was deleted. Lab data only.

## 1. Summary

**What works now.** The hardest round-1 problems are gone. I registered a
server, an external cluster attached to that server, five credentials, the
confirmation, a database, a project and a target, **entirely in the Web
App** (plus one `psql` session as the cluster administrator). Every plan
page now updates itself, says what it changes in words, and names what you
have to type (the cluster, server or environment name, no raw ids).

- **Credentials without a terminal, rotation without an outage** works as
  designed: a new version waits as `pending` while the old stays `active`, the
  page shows a `SCRAM-SHA-256` `ALTER ROLE` statement derived in the browser
  (no password in it), and 12 s after I ran it on the cluster "Version 2 is
  active" appeared **without a reload**. The MCP data read on the same role
  worked afterwards.
- **Node enrollment end to end:** plan, apply (typed server name), "Reveal
  token" (one time), host commands shown on the page, and the **real Go
  agent** redeemed it: `enrolled as nod_01M96FZM9T12WSHDHDA49SWGXR ... certificate valid until 2026-12-09`.
- **PostgreSQL settings and roles** are on the target's Configuration page
  (381 settings, filter, changed only; every cluster role with attributes and
  memberships; ExponetDB's own credentials with the retired version).
- **Backups:** the "Before a backup can run" list is exact (node `Offline`,
  the three missing capabilities, no repository allowing runs). The
  repository lifecycle worked in the browser: adopt, allow runs, retire.
- The SQL editor no longer leaves the page when you type `settings` or
  `-- go to settings`, and the unqualified-name refusal says what to write.
- A cluster can be attached to a server; the server's removal panel then lists
  the cluster that blocks it.

**What still hurts (new, this build).**

1. **P1 F-N1: a failed `target.register` says only `OUTCOME_UNKNOWN`
   ("wait for reconciliation, do not retry") with no cause, then leaves a
   target stuck in `registered` that the Web App cannot re-plan** (its register
   page says "Every registered database of this cluster is already a target").
   REST can plan it again, and that worked.
2. **P2** "dated in the future" is printed where a future expiry belongs, on
   the credential rotation page and on the enrollment token ("Revealable until
   dated in the future", "must redeem it before dated in the future").
3. **P2** a `.test` object-storage host in "Adopt a repository" is refused with
   `VALIDATION_FAILED`, field `(empty)`, message "The request is not valid."
4. **P2** the clusters table still hides the Tier and Health columns at 1280 px;
   the Policies page still has 56 buttons without a name.
5. Production labels on plans that are not production (server, project,
   cluster, database registration, memory limit), and "adopt with the node
   agent" fails with a generic registry conflict text.

Counts: round-1 findings F1 to F20: 10 fixed, 6 partly fixed, 2 not fixed,
2 not retested (section 3). New findings: 1 P1, 4 P2, 10 P3 (section 4).

## 2. Tasks, as done in this session (EXECUTED)

| # | Task | Done | Where | Notes |
|---|---|---|---|---|
| 1 | Register server, external cluster, database and target; declare tier | **Yes** | Web App (+ one `psql` as superuser for the roles script) | 9 plans (server, cluster, confirm, tier, database, project, target twice because of F-N1, memory limit), 5 credential forms; no re-authentication was asked in this fresh session (apply dialogs say "asked only if yours is older") |
| 2 | Hand over credentials without a terminal; rotate one without an outage | **Yes** | Web App credentials page | Shots 08 to 10, 27, 28 |
| 3 | PostgreSQL settings and roles on the target pages | **Yes** | Target > Configuration | Shots 31, 32 |
| 4 | Enroll a node agent (lab `enroll.ts` and the real Go agent) | **Yes**, with the Web App path instead of `enroll.ts`; the Go agent only enrolled (no `run`: it needs systemd and a helper) | Web App + container | `enroll.ts` itself was not used (I did the same through the UI) |
| 5 | Backups and the repository lifecycle | **Partly**: adopt, allow runs, retire done; attest offline key and runbook download not done; no backup, drill or restore can run (no engine) | Web App | Shots 60 to 68 |
| 6 | Cluster administration: memory limit, adopt with the node agent | Memory limit **yes**; adopt **refused** (node reports no cluster; see F-N8) | Web App | Shots 50 to 53 |
| 7 | Execution roles of a project | **Read yes**; one change planned, not applied | Web App | Shots 70 to 75 |
| 8 | Health and statement statistics | Health yes; statements: only the empty state (`pg_stat_statements` not loaded on my disposable server and I could not restart it without regenerating its CA) | Web App, MCP | Shots 30-performance, 33 |

## 3. Round-1 findings

Status: **Fixed** (I saw it work), **Partly**, **Not fixed**, **N/A**.

| # | Round 1 (short) | Round 2 | Evidence |
|---|---|---|---|
| F1 | `gs` in the SQL editor navigates away | **Fixed** | Typed `select name, setting from pg_settings where name like '%settings%' -- go to settings` in the editor: the URL stayed on `/t/demo/shop/staging/sql` |
| F2 | Node enrollment `PRECONDITION_FAILED` without reason, dead "Reveal token" | **Fixed** | The lab now initializes the agent PKI; plan, apply, reveal (one time), host commands on the page; Go agent enrolled as `nod_01M96FZM9T12WSHDHDA49SWGXR`; shots 40 to 45. I could not reproduce the failed case (PKI present), so the failed-state text is NOT RUN |
| F3 | No explanation of backup prerequisites | **Fixed** | Shot 61: each prerequisite "Missing/In place/Not known" with the real node state and missing capabilities; global page says "How a cluster gets backups" and what is not possible yet |
| F4 | SQL refusal hides its reason | **Fixed** (one leftover) | Shot 34: "Write the schema of every table: pg_stat_activity has none. For example public.pg_stat_activity ...". Leftover: "Next step: Rewrite the query without the unsupported construct (plain SELECT, no side-effecting functions)" is the generic remediation and does not match (F-N14) |
| F5 | Confirmation weight inconsistent, wrong labels, ids typed | **Partly** | Fixed: the typed string is now a name (`analytics`, `analytics-host-1`, `demo staging`), the dialog "Target" row names the real subject, class text for record-only plans is `standard`. Not fixed: server, project and cluster plans still show a **Production** badge and a **Tier: Production** row ("Its tier is not known, so it is treated as production", shots 02c, 06, 20); declaring a non-production tier, a memory limit, "Allow runs" and "Retire repository" on a non-production cluster are class `high` whose text says "on production" (shots 14, 52, 67); tier plans expire in 15 min. The decommission class was not retested. Owner decisions OD-90 to OD-94 are open by design |
| F6 | Credential form needs a terminal, vague errors, bare page | **Fixed** (frame and one wording issue left) | Self-updating state ("the state above updates by itself", shot 10); cluster name and link; observer first; page no longer says "terminal". Left: the page still has no app frame (WEB-2 open item) and flips to rotation wording once the first password is active (F-N5) |
| F7 | Rotation is a manual two-step with an outage window | **Fixed** for external clusters (OD-100 option b stays open) | Staged version, derived statement, 12 s to active, old version shown as retired (shots 27, 28, 31). The CLI `cluster credential rotate` is still "through the node" (help text); `cluster credential submit` opens the Web form. Not exercised, see section 5 |
| F8 | A cluster cannot be attached to a server | **Fixed** | "Server" field in the register-cluster sheet and "Register cluster on this server" on the server page; the server's removal panel lists "1 cluster on this server is not retired" with the order to remove it (shot in the server page text) |
| F9 | PostgreSQL settings and roles missing | **Fixed** | Shots 31, 32. Left: noise (F-N9) |
| F10 | Plan review shows raw JSON | **Fixed** (one gap) | Every plan I opened has "In words" above "Technical details". Gap: the execution-roles plan does not say which alias is bound to which role (F-N12) |
| F11 | Contradicting or stale facts | **Mostly fixed** | Fixed: migrations "1 applied" on overview (`demo/app/staging`), "Tier: Non-production" vs environment name, plan page refreshes by itself (no "is queued" beside Succeeded). Not fixed: overview "Control Plane Degraded" (`audit_chain export_unconfigured`, `control_store_volume volume_size_not_configured`) still has no link or action; the cluster list/table "Derived tier" was not rechecked. Apply row still reads "No verdict yet" next to "Verification: Passed" |
| F12 | Register-target dead end | **Partly** | Fixed: empty-cluster explanation links "Register a database on the cluster page"; non-production note appears (shot 25). Not fixed: no link to create a project from the register page (I had to go to Settings > Projects); and a **new dead end** in the same place (F-N1) |
| F13 | Tables lose columns at 1280 and 390 px | **Not fixed** | `/infrastructure/clusters` at 1280: Tier and Health are clipped at the right edge with a faded edge and no scrollbar (shot 92-clusters-1280); the table is 1090 px wide inside a scroll container. At 390 px `/targets`, `/changes/plans`, `/backups` and the clusters table also scroll inside their container (checked by script: the page itself does not overflow). The scroll affordance is the shared component's |
| F14 | Unnamed controls | **Not fixed** | Policies page: 56 buttons without an accessible name (the expand buttons of every rule row, e.g. `access.no-self-escalation`); the Servers page `select` is now labeled (0 unlabeled) |
| F15 | Policy selector offers a decommissioned target | **Not retested** | No target was decommissioned in this session |
| F16 | Native selects clip text in the adopt-repository dialog | **Partly** | Shot 62: no clipped descenders seen at this size; the labels "Layer: Physical (L1)" and "Declared lock" still carry jargon without help |
| F17 | Blue outline box around the plan page body | **Fixed** | No outline visible on any plan page screenshot of this session (02, 13, 40) |
| F18 | 390 px breadcrumb and inline links | **Partly** | Target breadcrumb now shows `staging` and the tier select, with the product and project icon (shot 94). `/targets` still has "Add server / Register cluster / Enroll node" as plain underlined text links above the filters (shot 93) |
| F19 | Retired server stays listed, no "hide retired" | **Not retested** | No record was retired (the repository retire shows "Every repository of this cluster is retired (1). Show all" and a filter, which is the pattern asked for) |
| F20 | Provider select flat, "Tier" column says "No database yet" | **Partly** | Provider list is now grouped by kind (Hetzner/On premises/Other at the end); the server list "Tier" column still says "No database yet" for a server without a cluster |

## 4. New findings

Severity: **P0** broken or security, **P1** blocks the task, **P2** painful, **P3** polish.

| ID | Sev | Finding |
|---|---|---|
| F-N1 | **P1** | `target.register` fails with no cause; the stuck target cannot be re-planned in the Web App |
| F-N2 | P2 | "dated in the future" printed instead of a future time |
| F-N3 | P2 | Adopt repository: a `.test` host is refused with an empty field and "The request is not valid." |
| F-N4 | P2 | Cluster-level plans show **Production** / "tier is not known" on a cluster declared Non-production |
| F-N5 | P3 | Credentials page switches to rotation wording after the first password and still says the cluster is not confirmed |
| F-N6 | P3 | PEM "in words" lists every line break as a hidden character |
| F-N7 | P3 | Raw ids where names exist (cluster table "Server", cluster page "Server", node list, activity actor) |
| F-N8 | P2 | "Adopt with the node agent" refusal is a generic registry conflict whose next step does not apply |
| F-N9 | P3 | Settings "changed only" view is led by 14 "Not visible" rows; units shown raw (`16384 8kB`) |
| F-N10 | P3 | CSP inline-style violation in the browser console on the SQL page |
| F-N11 | P3 | Class text says "on production" for a Non-production plan |
| F-N12 | P3 | Execution-roles plan "In words" omits the alias-to-role binding; the project `demo/shop` has no alias and the page offers no way to define one |
| F-N13 | P3 | `demo/shop` project home counts a `production` environment that does not exist ("1 environment" above, a `production` row in the bundles table) |
| F-N14 | P3 | Generic remediation next to a specific SQL refusal |
| F-N15 | P3 | Overview "Control Plane Degraded": two causes, no link to what to configure (carried from F11) |

### F-N1 (P1): failed target registration has no cause and a dead end in the Web App

**Reproduce.**
1. Register an external cluster, confirm it, register a database `shop` on it (cluster page "Register a database").
2. Do **not** run the cluster's bootstrap SQL again (the page said earlier: "Register one, then run the script again: it lists every registered database"; the database registration plan's success page does not repeat it).
3. Databases > Register target > pick product, project, environment, the cluster and `shop` > Create registration plan > Apply.

**Expected.** The operation fails with the cause (the ledger owner cannot create the `exponetdb` schema because the per-database grant is missing) and a next step ("run the bootstrap SQL again"), and the Web App offers a way to plan the registration again.

**Actual.**
- Operation `op_01M96FN0CXA6TR84BF4VHGN4WG`: `failed`, `OUTCOME_UNKNOWN`, "The operation needs reconciliation. Do not retry; wait for reconciliation." The `reconcile` step is `Succeeded`, `resolution.kind` is `replan` ("Nothing was applied ... Fix the cause (errorCode) and plan again"), and `errorCode` names no cause. The two instructions contradict each other (shot 23).
- The target `demo/shop/staging` stays `registered` (shot 24). The register page now says "This cluster has no database that is free to register. Every registered database of this cluster is already a target." (shot 25). No Web App control re-plans it.
- Recovery that worked: I re-ran the bootstrap SQL (it now contained `GRANT CREATE ON DATABASE "shop" TO "exponetdb_ledger_owner"`) and called `POST /api/v1/targets` with the same body through REST; the plan reused the target id and the operation `succeeded` and verified.

I caused the failure by skipping the re-run; a DBA does this on the first day, which is why it is P1.

### F-N2 (P2): "dated in the future"

- Credentials page, a pending rotation: "Version waits for this change until dated in the future (2026-12-07 20:12 UTC)" (shot 27).
- Server page: "Revealable until dated in the future. Only you, who applied the plan, can reveal it, once."
- Reveal panel: "The host must redeem it before dated in the future (2026-12-06 20:45 UTC)".
- Expected: a time in the future reads "in 29 minutes" or just the date. The relative-time wording for a future time is wrong, and the credentials sentence also lost the version number ("Version waits").

### F-N3 (P2): adopt repository refuses a host without naming it

Web App: Backups > Adopt a repository, provider "S3-compatible", host `s3.walk.exdb-lab.test`, bucket `uxt2-backups`, prefix and stanza `analytics`. Result: "The request does not match the contract. Problems: Field (empty), Code invalid, Message The request is not valid." (shot 63-adopt-repo-refusal). REST gives the same (`details.errors[0].path ""`). With `s3.eu-central-1.example.com` the same body is accepted. Posix without host/bucket is accepted. Expected: "The host name `*.test` is a reserved name" (or whichever rule) and the field highlighted.

### F-N4 (P2): production labels on a cluster declared Non-production

After declaring `analytics` Non-production, the plan for "register a database" (dialog: `Tier: Production`, "Its tier is not known, so it is treated as production.", shot 16) and the memory-limit and "Allow runs" plans (`This change covers production`, class `high`) still say Production. The backup-adoption plan on the same cluster shows `Tier: Non-production`. Registration plans for the target itself do show the right tier. The memory-limit and tier plans being "production authority whichever value" is a decided rule, but the label "Production" next to a non-production cluster reads as an error.

### F-N5 (P3): credentials page after the first password

After saving the first observer password (version 1 active), the page turns into "Rotate the password of this role without an outage" with its three steps, and still says "This cluster is not confirmed yet: hand over the observer password first" (shot 10). A person who just set the first password is told to rotate it.

### F-N6 (P3): PEM in words

Plan "Register an external cluster", "Ca bundle": every line ends with `⟨U+000A⟩` plus the line "hidden character U+000A, line feed" (shot 06b). Newlines in a multi-line text should not be flagged.

### F-N7 (P3): raw ids

Clusters table "Server" column shows `srv_01M96F6JXH6W6G8JPWVV2NBNBF`; the cluster page "Server" row too; the nodes list "Server" column too; the target Activity tab "Actor" is `human idn_01M96EYQXKYYNJGAS4NVPXTMTM via web`. Names exist for all of them.

### F-N8 (P2): adopt with the node agent

Cluster page > "Adopt with the node agent" > tick the irreversible-confirmation > Create plan. Result in the dialog (shot 53): "The request failed. The registry does not allow this change in its current state: the name, path or address is taken, or an object is in the wrong state. Reason: Node not served. Next step: Read the current registry state and choose another name, path or address, or change the object state first. REGISTRY_CONFLICT". The reason ("the enrolled node does not report this cluster; it is offline and has no capabilities") is not given and the next step is about names. In this session the refusal itself is right (my throwaway agent was offline and reported no cluster).

### F-N9 to F-N15 (short)

- **F-N9:** with "Only settings that differ from the default" on, 14 of the first rows read "Not visible: ExponetDB's read session sets this itself" and push real settings down (shot 31); `shared_buffers` shows `16384 8kB`.
- **F-N10:** opening the SQL page and running a query logs "Applying inline style violates the following Content Security Policy directive 'style-src 'self''" (twice) in the browser console.
- **F-N11:** the apply dialog's class text for `high` reads "A structural change, restart, credential rotation or session termination on production." even with `Tier: Non-production` (shots 67, 68, 75).
- **F-N12:** the execution-roles plan I made (staging `migrator` -> `app_user`) says only "Set the execution roles of one environment ... : demo staging" and lists Environment and Project, not the binding (shot 74). The project `demo/shop` shows "The project defines no execution role alias" with no hint how to add one (the CLI has `project update`; the Web App page does not say).
- **F-N13:** project home `/p/demo/shop` says "1 environment" yet the migration bundles table has rows for `staging` and `production` (shot 70).
- **F-N14:** see F4.
- **F-N15:** overview (shot 96): `audit_chain: export_unconfigured`, `control_store_volume: volume_size_not_configured`, and `gateway: no_agent_connected` (true here: my throwaway agent exited). None links to a settings document or says who can fix it.

### Other observations (not findings)

- MCP, owner, default developer-style scopes: `tools/list` shows the diagnostic tools; `target_health` and `sql_query` (qualified `pg_catalog.pg_roles`) work on `demo/shop/staging` and returned 22 rows after the reader rotation; `query_stats` returns the right reason (`extension_missing`, `pg_stat_statements`) with a remediation; `nodes_list` is refused with `INSUFFICIENT_SCOPE` (`nodes.read`) with a next step. There is no MCP tool for settings or roles (carried from the DBX report).
- The cluster page says "Ledger/roles" ordering well: "First set the observer password, then confirm the cluster; the other roles follow after the confirmation."
- Docker Hub rate limiting (`429`) failed `cloud-session.sh` once and `up.sh` left a half-created lab once (a missing `pgvector` image); a manual `docker pull`, `down.sh --destroy` and `up.sh` fixed it. Not a product finding.

## 5. What I did not test, and why

| Not tested | Why |
|---|---|
| CLI with an admin scope (`cluster list`, `cluster credential rotate` on an external cluster, `project execution-roles`) | The device flow cannot carry administrative scopes; the browser consent for an admin-scope CLI token was declined by the session's permission classifier, so I stopped there. The read preset worked (`backup overview`, `node list`); `cluster list` was refused with `PERMISSION_DENIED` and next steps. CLI behavior for F7 is therefore from `--help` only |
| Go agent `run` (heartbeat, capabilities, cluster discovery), "adopt with node agent" success path | Needs systemd, a helper and a local PostgreSQL on the host (`dev test host:<scenario>`); I only enrolled |
| Failure text of F2 (enrollment without PKI) | The lab now initializes the PKI, so the failure cannot occur |
| Statement statistics with data, "Tables and indexes" with tables | `pg_stat_statements` is not loaded on my disposable server; a restart would regenerate its test CA |
| Attest offline key, runbook download, policy change, backup run, drill, recovery, restore | No backup engine or storage in the lab |
| Decommission, retire server/cluster/database, policy selector (F15, F19) | Out of this session's task list; the removal panel was read only |
| Execution-roles change applied | Plan created, not applied (would have changed the seeded `demo/app` staging role) |
| Other roles, dark theme, keyboard-only use, screen reader, real hosts or providers | Out of scope for this persona and lab |
| Re-authentication prompt | Fresh sessions in this run, so no prompt appeared |

Developed by @davdxpx
