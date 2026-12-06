# DBX: database and node operations experience

| | |
|---|---|
| Workstream | DBX (maturation initiative), session under `session_01LmQmg8gLiqSdebuY1cBSWF` |
| Branch | `feat/maturation-db-operations` (no pull request, as ordered) |
| Base | `main` at `ba7e293b` |
| Input | [UXT-2](../walkthroughs/UXT-2.md) findings F2, F6, F7, F9, F11, F12, F13 (read from `feat/maturation-uxt-2`) |
| Accepts | nothing; every gate stays the owner's |

Labels as in the [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **PLANNED**.

## 1. Results per finding

### F2 Node enrollment: PRECONDITION_FAILED without a reason — fixed

Root cause (confirmed in code and in the lab): `node.enroll` creates its token
record only when an agent PKI job key exists; `exponetdb dev up` never ran
`node-pki init`, so the worker threw a bare `PRECONDITION_FAILED`, and the node
kinds dropped error details on the way to the operation.

- **(a) Reason and remediation** (`c626c506`, IMPLEMENTED, TESTED LOCALLY):
  `PRECONDITION_FAILED` gains an optional typed `details.reason`
  (`node_pki_not_initialized`, `job_key_not_active`) with one fixed remediation
  each (`PRECONDITION_REMEDIATIONS`, contracts). Every enrollment/job-key site in
  `packages/nodes` names its reason; `NodeKind` keeps the details with the code;
  the operation read gains the additive fields `errorReason` and
  `errorRemediation` (REST, SDK, CLI). The operation page names the reason in
  words, shows the remediation and links the Certificates page.
  Doc: [error-model.md §4.2](../../../02-control-plane/error-model.md).
- **(b) The lab initializes the PKI** (`a5079eb8`, TESTED LOCALLY):
  `dev up` runs `node-pki init` with the worker login (own minimal env file;
  its config reader refuses foreign variables, which the first lab run showed),
  keeps the root key 0600 with the lab secrets, starts the gateway with
  `EXPONETDB_GATEWAY_LISTEN` on `gateway.<lab>.exdb-lab.test:7443` (lab network
  only) and retrofits an existing lab at its next `dev up`.
  **Evidence:** a fresh walkthrough lab, `tooling/dev/walkthrough/enroll.ts`
  (server, plan, apply, one-time reveal into a 0600 file), then the real Go
  agent in a throwaway container on the lab network:
  `enrolled as nod_01M942QGT9DHP4C8KM7199PWRY … certificate valid until …`.
- **(c) State-driven "Reveal token"** (`d4f0512e`, TESTED LOCALLY): each
  applied enrollment plan's operation is read; "Reveal token" appears only after
  the operation succeeded and within its 30 minutes; a failed one shows its code,
  reason and a link to the operation; a running or unreadable one says so; a
  refused reveal explains what `NOT_FOUND` can mean. No new server action (the
  plan read already carries `operationId`).

### F6/F7 Credentials without a terminal; rotation without an outage — fixed with a documented constraint

Constraint (real, documented): ExponetDB's own roles need the *password* —
the worker signs in with it — so, unlike consumer role verifiers, a
browser-derived verifier alone cannot replace the hand-over. The password stays
inside the secret boundary exactly as before (sealed at once by `serve`, never
logged or returned).

`7cab1911` (IMPLEMENTED, TESTED LOCALLY against PostgreSQL 17 and in the lab browser):

- **Staged rotation** (server, `packages/registry/src/credentials.ts`): on an
  external cluster, while another version of the role is active (agent-managed
  clusters rotate through the node and fail a refused hand-over as before), a refused login keeps a new submission
  `pending` ("waits for the change on the cluster", at most a day) instead of
  failing it; the first verification round after the change (every 30 s)
  activates it and retires the old one. A first password still fails at once.
- **Web App**: cluster name and link back, ordered steps (first password vs
  rotation), observer-first before the confirmation (also on the cluster page,
  which now says "Rotate the … password" for a role with an active version),
  a self-updating state line instead of "your terminal shows", refusals in words
  (`cluster_not_confirmed`, `cluster_retired`), and after a rotation's
  submission the `ALTER ROLE exponetdb_<role> PASSWORD '<SCRAM verifier>'`
  statement derived in the browser (the password never enters a SQL client
  history or the server log). A fragment changed by an in-app link now reloads
  the page like a typed one (the role-switch bug of F6).
- **Browser evidence (lab)**: reader rotated through the page; the new version
  waited 35 s while version 1 stayed active; 15 s after the shown statement ran
  on the cluster the page said "Version 2 is active"; the statement did not
  contain the password.
- **Open for the owner: [OD-100](../../../00-product/open-decisions.md#od-100-rotation-of-exponetdbs-own-password-on-an-external-cluster)**
  — option (b), the worker rotating via `ALTER ROLE CURRENT_USER` (no person
  runs SQL, gap of milliseconds, scheduled rotation possible), is a new write
  path to targets and was not built.

### F9 Settings and roles on the target pages — fixed

`f8088f60`, `f4c1f2a8` (IMPLEMENTED, TESTED LOCALLY on PostgreSQL 17, REST and browser):
`GET /targets/{id}/settings` (`pg_setting.list`) and `GET /targets/{id}/roles`
(`pg_role.list`), both `diagnostics.read`, engine-authored SQL on the
identity-checked observer session with the diagnostic limits — never
`data.read`. Settings that can carry a secret (dotted custom/extension names,
`conninfo`, `_command`, `password`, `passphrase`, `secret`, `_key`, `_key_file`,
`_token`) are not read at all (`NULL` in SQL, `withheld`). Roles from `pg_roles`
without `rolpassword` or `rolconfig`. Both carry `source` and `observedAt`.
The browser check found that settings set by the read's own connection
(`default_transaction_read_only`, `lock_timeout`, …) appeared as the cluster's;
they are now `read_session` with no value ("not visible to the read").
The Configuration page shows filterable tables (changed settings first, pending
restart, when a change applies; pg_ roles on request); the former "Cluster
roles" section is renamed "ExponetDB's credentials on this cluster".

### F11 Contradicting facts — partly (my pages only)

Fixed (`92ec34ed`): Configuration "Tier: staging" (environment name in the tier
chip) → separate Environment and Tier facts. **Not done (WEB-1's pages):**
overview "No ledger state" vs "1 applied", plan page stale "is queued",
overview "Degraded" without a link, cluster table "Derived tier: No database
yet" — handed to WEB-1.

### F12 Register-target dead end — fixed

`92ec34ed`: no free database → says whether none is registered or all are
targets and links the cluster's "Register a database" section; "Declare a
cluster tier" opens that cluster's tier section; the unrelated credentials link
is gone; the environment note and a sentence next to the summary explain a
Production badge on a non-production environment.

### F13 Table widths — checked on my pages

Browser (Playwright, 1280 and 390 px, lab): no page overflows sideways on
Configuration, Credentials, Register target and cluster detail; at 390 px the
settings, roles and credential tables scroll inside their own containers (the
shared `Table` already wraps a `ShadowScrollArea`). The UXT-2 complaint "faded
edge but no visible scrollbar" is the shared component's styling (WEB-2's
visual pattern work), not changed here.

## 2. Files changed (for coordination)

- contracts: `errors.ts` (PRECONDITION_FAILED details), `rest/resources.ts`
  (Operation `errorReason`/`errorRemediation`; PgSetting/PgRole schemas),
  `rest/routes.ts` (2 routes), `actions.ts` (2 read actions, wave `M`),
  `mcp/tools.ts` (MCP operation omits the two new fields); generated artifacts.
- `packages/nodes` (tokens, pki, jobs, capability-plans, kinds),
  `packages/application` (views, registry), `packages/registry/src/credentials.ts`,
  `packages/diagnostics/src/cluster-config.ts` (new), `apps/server` (api handlers),
  `apps/cli/src/lab` (stack, state), `tooling/dev/walkthrough/enroll.ts` (new).
- Web App (additive within my lane): `changes/operation-page.tsx` (only
  `ErrorCodeBlock` props and its call), `changes/model.ts` (reason texts),
  `infrastructure/enrollment.tsx`, `infrastructure/model.ts`,
  `infrastructure/cluster-detail.tsx` (only `CredentialsHandOff`),
  `credentials/credentials-page.tsx`, `approvals/fragment-binding.ts`,
  `configuration/configuration-page.tsx`, `target-ops/keys.ts`,
  `targets/register-page.tsx`, `targets/register-model.ts`, i18n messages, tests.
- Docs: error-model §4.2, enrollment.md, 15-cli/lab.md, walkthrough README,
  credentials-and-roles §5, information-architecture, sql-execution-security §1,
  06-rest-api/resources.md, studio-parity, open-decisions OD-100.

## 3. Checks run (this container)

| Check | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass |
| contracts, auth, policy, application, registry unit | pass (222, 125, 124, 79, 12) |
| `apps/server` unit | pass (218) after adding wave `M` to the served-wave list (same line as AGT) |
| `apps/web` unit | 2528 tests; one i18n sentence-case failure fixed in `bc8aa674`, affected files re-run green |
| integration: `http-nodes`, `http-registry`, `registry.int`, `diagnostics.int`, `nodes` | pass |
| full `bun run test:integration` | first run: 5 failures in `node-credential-rotation.int` (the staged rotation also held a refused password on an agent-managed cluster); fixed in the commit after the report's first draft (staged rotation only on external clusters); re-run: **12 of 12 tasks pass**, `apps/server` integration 432/432 |
| `bun run --cwd apps/web build` | pass |
| `bun run test:e2e` (Browser end-to-end) | first run: 4 failures, a reload loop on `/approvals#operation=` caused by my fragment-binding change (the redirect to the plan changed the hash before the page unmounted); fixed (reload only for a new fragment on the same page, with a unit test); re-run **52 of 52 pass**, visual baselines unchanged |
| lab: `up.sh` fresh and `--rebuild`, enrollment with the Go agent, browser rotation, 1280/390 checks | pass |
| `bun run go:test` | not run: `agent/node` not changed |
| `apps/cli/test/dev-lab.lab.test.ts` (needs `EXDB_LAB_IMAGE`) | NOT EXECUTED; the walkthrough lab exercised the same `dev up` path twice |

## 4. Hand-offs and open items

- **AGT**: resolved by REV-DBX P2-3 (§5): the reason and its fix are in AGT's
  `failure` object, MCP included; the two new reads still have no MCP tools.
- **WEB-1**: remaining F11 items (§1).
- **WEB-2**: the credentials page still uses the interstitial layout, not the
  app frame; the `ShadowScrollArea` scroll affordance (F13).
- **Owner**: OD-100 (b) worker self-rotation.
- F8 (attach a cluster to a server) was outside this scope.

## 5. REV-DBX resolution (2026-12-06)

Review: `reviews/REV-DBX.md` on `feat/maturation-review-dbx` (`751ec48`),
verdict "merge after fixes", no P0/P1. Each finding with its commit:

| Finding | Resolution | Commit |
|---|---|---|
| **P2-1** staged steps on agent-managed clusters | One server rule `handOverMode(management_mode)` (registry) used by the verification round and named on the credential list (`handOver.mode`: `staged` external, `node` agent-managed). The page shows the staged steps and statement only for `staged`; `node` shows the node rotation and no hand-over fields; no answer, no offer. The cluster page's hand-over "Rotate" link only for `staged`. Web tests for both modes and for "unknown" | `48b843c3` |
| **P2-2** a statement outlives its version | Statement bound to its credential id, with `waitUntil` (server) as deadline; hidden with "do not run a copy" once the version is not pending (activated, superseded, expired). Expired waits fail as `cluster_change_not_seen`. Server recourse proven on PostgreSQL 17: after a stale copy breaks the active password, a new staged hand-over waits and its statement repairs the role (the frozen `registry` bundle forbids reviving a failed version, so no automatic re-activation); documented in credentials-and-roles §5 | `48b843c3` |
| **P2-3** merge onto `main`; one remediation | `main` (AGT #82, then WEB-2 #81) merged, generated files regenerated. `errorReason`/`errorRemediation` (never released) removed; AGT's `failure` gains `reason` and, for a known setup step, carries that step's fix as `remediation`; one remediation source per code (the guidance table), no constant names in catalog text. MCP sees it: `operation_get`, `operation_list`, `operation_cancel`, `plan_apply` → 4, `migration_verify` → 5, digests appended, tool-list pins re-pinned with the reason. `golden:history origin/main` intact | `b6ec6fd6`, `a84272de`, `954d0940` |
| P3-1 known-wrong login every 30 s | Staged version tried at every round for 10 min, then once per 5-min window (~300 tries/day); unit-tested schedule; the steps say so | `48b843c3` |
| P3-2 `database user` source | Added to the read-session sources; tested with `ALTER ROLE … IN DATABASE … SET` | `d4c4fb0b` |
| P3-3 "changed only" hides read-session rows | They stay, with their "not visible" note | `d4c4fb0b` |
| P3-4 reveal offered where refused | `GET /enrollment-tokens` (own tokens, server `revealUntil`, state); Reveal only when the server lists it revealable, until then, "only you"; revealed elsewhere, used, expired, applied by another person told apart; REST and web tests | `66aed902` |
| P3-5 message contradicts the reasons | `PRECONDITION_FAILED` message covers both meanings ("an object changed, or a setup step is missing") | `b6ec6fd6` |
| P3-6 fragment traps | A removed fragment reloads (same page only); the skip link focuses `#content` without changing the address (no reload of `/approvals#operation=…`); tests for both | `b4d9adaf` |
| P3-7 smaller items | Statement uses the server's `roleName` (fixture corrected to `exponetdb_reader`); lab retrofit detects a PKI in the store when the key file is missing (verified on the lab); `krb_server_keyfile` withheld (`_keyfile`); Reveal re-renders when the server's window ends | `48b843c3`, `6dbee03e`, `d4c4fb0b`, `66aed902` |

## 6. Checks after the REV-DBX fixes (branch merged with `main` at `b7a33556`, 2026-12-06)

| Check | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass |
| `bun run golden:history origin/main` | intact: 453 vectors, 21 frozen bundles, 80 MCP tool versions unchanged, 5 newly pinned |
| contracts, auth, policy unit | pass (231, 125, 124) |
| `apps/server` unit | pass (227; tool-list pins re-pinned with their reason) |
| `apps/web` unit | pass (170 files, 2568 tests) |
| `bun run test:integration` | **12 of 12 tasks pass**. On the way: the three MCP replay transcripts re-recorded (`EXDB_RECORD_TRANSCRIPTS=1`; diff = `failure.reason`, tool versions, catalog digest only) and the settings test moved to the target's own database (it passed alone, failed in the full run) |
| `bun run test:e2e` | **52 of 52 pass**, visual baselines unchanged |
| lab | PKI retrofit with the key file removed: detected, gateway healthy, enrollment works |
| `bun run go:test` | not run: `agent/node` not changed |

## 7. REV-DBX round 2 (2026-12-06): merge, two fixes

| Finding | Resolution | Commit |
|---|---|---|
| R2-2 a late `ALTER ROLE` waits for the backoff | Between windows the round logs in with the **active** password; once refused, the waiting version is tried at once (at most one round, 30 s); tested on PostgreSQL 17 twelve minutes after the hand-over; step text updated | `a399e679` |
| R2-3 node-managed cluster, node offline | Credentials page: "hand over by hand" in the first-password order; node runbook §6.1 | `a399e679` |
| R2-1 MCP pin collision with MIG | `main` (MIG #88, ACC #87, BG #89, `df3215e6`) merged; main's pins untouched; DBX's changed tools at the next free versions (`operation_get`, `operation_list`, `operation_cancel`, `plan_apply` 5; `migration_verify` 6); tool-list digests re-pinned from the test's output; replay transcripts re-recorded (diff vs main: `failure.reason`, versions, catalog digest) and replayed without recording | `198b2080` |

Merged `main` at `0a453454` (#86); typecheck, contracts (231), golden history (intact, 5 new pins), server unit (227) and web (2585) pass on the merge.

Checks after merging `df3215e6` (2026-12-06): typecheck (29 tasks), check, boundaries, verify:generated, secrets pass; `golden:history origin/main` intact (86 MCP tool versions unchanged, 5 newly pinned); contracts 232, `apps/server` unit 237; integration: registry 64, auth 161, control-store 119, postgres 498, `apps/server` 535 (39 files, including the MCP catalog and replay).


## 8. UXT-2 round 2 (DBA walkthrough on `main` `53eceba3`, 2026-12-06)

The branch was fast-forwarded to `origin/main` `53eceba3` first.

| Finding | Root cause and resolution | Commit |
|---|---|---|
| F-N1 (P1) failed `target.register` ends in `OUTCOME_UNKNOWN`, target stuck `registered`, register page claims every database is a target | **Cause:** the ledger owner (`exponetdb_ledger_owner`, `SET LOCAL ROLE` in the stamp) had no `CREATE` on the database: the cluster's bootstrap SQL grants it per registered database and was not run again after the database was registered. **Unknown outcome:** every error after the `#record` step was classified as a possible commit. **Fix:** planning and the stamp preflight refuse the missing grant (`TARGET_REGISTRATION_REFUSED` `ledger_owner_cannot_create`) before anything is recorded; a stamp transaction that fails before `COMMIT` is `stamp_failed` (`failed`/`not_applied`; the server rolled it back), and only a failed `COMMIT` stays unknown; both reasons carry their own remediation (`byReason`), on the operation's `failure` and on the problem. The registered target is resumed by planning the same database with the same path (existing behavior, now reachable from the Web App: `DatabaseView.placement.targetState`; the register page offers it as "registration not finished", names the target path it resumes and warns when another path is chosen). Integration tests reproduce the walkthrough: no grant (refused at plan and at apply, nothing recorded, succeeds after the bootstrap SQL) and a stamp refused by an event trigger (`stamp_failed`, no schema, target `registered`, resumed to `active`) | `b91da630` |
| F-N4 (P2) cluster plans show "Production / tier not known" on a cluster declared non-production | Their subject tier was the derived tier (empty before the first placement). They now record the cluster's registry tier (OD-22: `nonprod` when declared `nonprod` and hosting no production target); authority is unchanged (resolved from registry facts). Declaring a tier or a memory limit stays production by decision and keeps showing `prod` (the "on production" class text, F-N11, is OD-90 to OD-94) | `95796947` |
| F-N8 (P2) adoption refusal: generic `REGISTRY_CONFLICT`, naming advice | `node_not_served`, `cluster_unmapped`, `cluster_ambiguous`, `cluster_not_confirmed` carry their own remediation (agent not live / no node reports the cluster / two reports / confirm first) | `b91da630` |
| F-N3 (P2) adopt repository, `.test` host: `VALIDATION_FAILED`, field empty | Taken on at the orchestrator's request (no owner). The contract's host pattern accepted reserved suffixes that `planRepositoryAdopt` refused without a field. The contract now refuses them (`STORAGE_RESERVED_HOST_SUFFIXES`), the planner keeps its check with `/location/endpointHost`, code `reserved_host` and a message naming the suffix, the reason and the fix (a real store host name, or a `posix` repository in a lab with such names); the protection is unchanged. Contract unit test and a REST test (`.test`, `.local`, `.example`) | `6dd0c545` |
| F-N2 (P3) "dated in the future" for deadlines; "Version waits" | New `DeadlineTime`/`formatUntil` (ui-patterns): "in 29 min (… UTC)", "passed … ago"; used for the credential wait limit and the enrollment token times; the version number is back in the sentence | `f067960b` |
| F-N5 (P3) credentials page after the first password | On an unconfirmed cluster with the observer password active: "Next, confirm the cluster", the rotation offered as optional | `13c116ab` |
| F-N9 (P3) settings: read-session rows first, raw units | Read-session rows after the real changes (still in the changed view with their note); whole memory and time values in an exact readable unit beside the raw one ("128 MB (16384 × 8kB)") | `93d4378d` |
| F-N7 (P3) raw ids | Server names (untrusted text, id as title) on the clusters table, cluster page, nodes list and node page; the id where the servers list cannot be read. The activity "Actor" (identity names) is not in this change | `1b408532` |
| F-N6 (P3) PEM in words | Not DBX code (plan "in words" rendering); left to its owner | — |

Checks on `1b408532`+ (2026-12-06): typecheck (29 tasks), check, boundaries, verify:generated, secrets pass; `golden:history origin/main` intact (453 vectors, 21 frozen bundles, 91 MCP tool versions unchanged, none newly pinned: no MCP output changed); unit `bun run test -- --continue --env-mode=loose` 29/29 (web 2768, server 239, contracts 233, application 100; under turbo's strict env the tokens browser tests cannot find the pre-installed Chromium, an environment matter); integration: `apps/server` 535 (39 files), registry 66, postgres 498.

### REV-DBX round 3 (on `98e9cacf`: merge, two P3s)

| Finding | Resolution |
|---|---|
| R3-2 a lock-release failure after a pre-`COMMIT` failure replaced `stamp_failed` with unknown | `underLock` (register.ts): a failure in flight is never replaced by a release failure, which is only recorded (`schema_lock_release_failed`); without another failure a release failure still throws. Unit tests simulate a throwing release (and a throwing reporter); an integration test terminates the stamp's own session inside the transaction (an event trigger calling `pg_terminate_backend`) and gets `stamp_failed`, the target `registered`, then resumes it |
| R3-1 after `stamp_failed` the target stays registered by design | The remediation says the target and its placement stay registered (not active) on purpose and names the way back: plan the same database with the same product, project and environment (the same path); another path is refused. registry.md and error-model.md say the same |
