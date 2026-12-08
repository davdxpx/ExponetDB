# Status of the maturation initiative

Updated by the orchestrating session after every integration. Newest first
inside each table.

## Workstreams

Every workstream runs as its own Claude Code session (own chat, own
container) under the orchestrating session, on its own `feat/maturation-*`
branch. A finished workstream gets an independent adversarial review session
(`reviews/REV-*.md`); its findings go back to the author; then the
orchestrating session opens a pull request into `main` (title = changelog
entry), waits for green CI and merges (D-13). Reports: [`reports/`](./reports/),
reviews: [`reviews/`](./reviews/) (on the review branches until merged).

| Id | Scope | Branch | Build | Review | PR |
|---|---|---|---|---|---|
| CI | Green CI on main (VC-056 cast, pgBackRest version, Go 1.26.11, dependency advisories, quickstart memory limit) | session branch | done | orchestrator | **#79 merged** (`ba7e293b`) |
| LAB | Browser walkthrough lab (`tooling/dev/walkthrough`) | `feat/maturation-walkthrough-lab` | done | orchestrator | in #79 |
| REL | Release train with bundling (exponet-bot), PR checks, labels, issue forms, `ci-ok` | `feat/maturation-release-process` | done | REV-REL: **merge** (after re-review) | **#80 merged** (`05996307`); labels synced; train inert until the owner steps below |
| REL-4 | Four-part version MAJOR.MAJORFEATURE.FEATURE.PATCH for `exponetdb` (owner, 2026-12-06); cli, node-agent, sdk SemVer; `Installation.version` stays SemVer, new `releaseVersion` | `feat/maturation-release-process` | done (`bca0a657`) | REV-REL: **merge** | verified here (tooling 286, contracts 233, application 106, cli 253; plan on a simulated merge as expected); **PR link with the owner**; **#100 merged** (`57e6f039`, CI green after one re-run of the Go job: the test-gateway deadlock below); `major-feature` set on #89; `release plan` on `57e6f039` with labels: exponetdb 0.9.5.1 → **0.10.5.1** (0.10.5.0 + #98). **Owner (2026-12-06 23:06 UTC): #87 is not a major feature** |
| STAB | Stability findings STB-01..19 | `feat/maturation-stability` | done | REV-STAB: merge after fixes, no P0/P1; all resolved | **#83 merged** (`5a49f2b5`) |
| SEC | Security findings SEC-01..10 | `feat/maturation-security` | done | REV-SEC: **merge** (after re-review) | **#84 merged** (`52b32b0d`; rule `node.prod-apply-approval` v4) |
| AGT | Agent/MCP experience (resolution, guidance, 8 new tools, UXT-5 follow-ups) | `feat/maturation-agent-experience` | done | REV-AGT: **merge**; R-1..R-7 done | **#82 merged** (`4e672e0f`) |
| WEB-2 | Web resource patterns, detail pages, typed erasure | `feat/maturation-web-patterns` | done | REV-WEB2: merge after fixes (done) | **#81 merged** (`b7a33556`) |
| WEB-1 | Web lifecycle completeness + UXT-1/3/4 Web items | `feat/maturation-web-lifecycle` | done, follow-ups running | REV-WEB1 round 2: **merge**; small items done (`8ef2201`) | **#95 merged** (`53eceba3`); one Go node-agent test timed out once (first in 60 runs; one re-run green; root cause with STAB) |
| BG | Break-glass v2 backend | `feat/maturation-break-glass` | done | REV-BG round 5: **merge**; N-5..N-7 fixed (`970b190`) | **#89 merged** (`b0ca5516`): `main` with #87 merged in; ACC's lapsed-binding sweep now locks identities first (a real deadlock, test fails with 40P01 on the old code; REV-ACC round 4: merge, P3 R-14 open) |
| BG-UI | Break-glass Web App and CLI | `feat/maturation-break-glass-ui` (on BG) | done | REV-BGUI round 2: **merge** (`1aa5d53`) | **#93 merged** (`694e65c9`) after a check of the combination with #92 (web 2647, cli 252, catalog 88.7 of 89 kB) |
| MIG | Migration authoring, server side (UXT-1) | `feat/maturation-migration-authoring` | done | REV-MIG round 4: **merge**; R4-1 fixed (`4cd2d21`, verified by the orchestrator) | **#88 merged** (`df3215e6`) after two merges of `main` (#87, #89); MCP: 5 tools newly pinned |
| APR | Approval and confirmation UX | `feat/maturation-approvals` | done | REV-APR round 2: **merge**; small items done | **#86 merged** (`0a453454`) |
| ACC | Time-bound role bindings, incident access, audit attribution, approvals visible (UXT-3) | `feat/maturation-access-lifecycle` (on WEB-2) | done | REV-ACC round 3: **merge** | **#87 merged** (`72260235`) after a check against `main` (typecheck, golden history, generated files, server unit, Web App, auth and Control Store integration) |
| DBX | Database and node operations UX (UXT-2) | `feat/maturation-db-operations` | done | REV-DBX round 2: **merge** (`adaac810`) | **#92 merged** (`2612a881`) |
| WEB-BUNDLE | Entry bundle 293.5 → 216.8 kB (catalog loaded beside the page) | `feat/maturation-web-bundle` | done | orchestrator (budgets, web tests) | **#90 merged** (`dd550766`) with review fixes: no catalog key read at module scope (new test), a crash page that names a missing catalog |
| FLAKY | Statistics test isolation; registry integration red on `main` since #83 | `feat/maturation-stability` | done: statistics lock (`ec66c3e`), bootstrap test never commits the extra observer membership (`0af9eae`) | orchestrator | **#85 merged** (`ee6f27f8`); `main` green again (30 of 30 checks) |
| DATA-READ | A data read stopped at its own deadline was reported as `QUERY_CANCELED` (found by CI on #88) | `feat/maturation-stability` | done (`3c99d1d6`), deterministic reproduction test | orchestrator | **#91 merged** (`3af71b60`) together with CI-ISO |
| CI-ISO | Three CI test-isolation failures (one re-run each on #88 and #89): a Control Store role's connection limit used up across parallel packages (main after #87), and a cluster fingerprint comparison raced by suites changing roles (#89), statement statistics missing from a sample (#88) | `fix/maturation-ci-isolation` | running (STAB) | orchestrator | **in #91** (`3af71b60`): five root causes (Control Store role limit on the shared test server, cluster-globals race, pg_stat_statements eviction, activity cap on the whole server, and a product bug: `/mcp` answered a degraded Control Store with 500, now 503 `CONTROL_PLANE_DEGRADED` outside a tool's use case; REV-AGT: merge, P2 docs fixed, P3-1..4 open) |
| DBX-CI | Four DBX tests changed a shared role without the test-role lock (`tuple concurrently updated` on `main` after #92) | `feat/maturation-db-operations` | done (`7ce00e01`), race reproduced 3 of 3 before, 0 of 3 after | orchestrator | **#94 merged** (`4664c511`) |
| UXT2 | Persona walkthroughs, round 2 on `main` `694e65c9` (Sonnet) | `feat/maturation-uxt2-3`, `-4`, `-5` | UXT-3, UXT-4, UXT-5 done; UXT-1 and UXT-2 after WEB-1 | — | all five done: UXT-3/4/5 on `694e65c9`; UXT-1 (10/20 round-1 fixed, 0 P0/P1, 5 P2) and UXT-2 (10/20 fixed, 1 P1: a failed target.register ends OUTCOME_UNKNOWN and leaves the target stuck; 4 P2) on `53eceba3`; findings routed to DBX, MIG, WEB-1 |
| R2-FIX | Round-2 fix wave from the walkthroughs | `feat/maturation-access-lifecycle`, `-break-glass`, `-break-glass-ui`, `-approvals`, `-migration-authoring`, `-agent-experience`, `-db-operations`, `-web-lifecycle` | all server parts done; WEB-1 round-3 fixes done (`f18ba850`) | REV-AGT r2 merge; REV-DBX r3 merge; REV-BG r11 merge (its P3 notes fixed in `b1f1127c`); REV-APR r4 merge; REV-ACC r6 merge; REV-MIG r5 merge; REV-WEB1 r4 merge (r5 on the delta running) | AGT **#97 merged** (`99815b62`); DBX **#98 merged** (`7696ca60`, CI green, verified here: registry 67, apps/server 544, application 101). BG **#99 merged** (`a791bf6e`; head `a9a35d24` verified here: control-store 119, registry 67, auth 161, operations 63, apps/server 548; `approvable` description completed per REV-BGUI R3-2). Then BG-UI (`0d754822`), APR (OD-97), ACC (`90f78fa6`, main merged), MIG (`f499a2c8`, main merged; OD-87, OD-98), WEB-1 (after REV-WEB1 r4 and MIG's fields). Each merges main once more before its PR |
| GO-AGENT | Rare node-agent Go test timeout (late claim of a stopped agent in the test gateway) | `feat/maturation-stability` | done (`d278e4c3`): 11 of 100 failed under load before, 0 after | orchestrator (Go 1.26.11: 60 of 60 under load, full race run green) | **#96 merged** (`85c33a9e`) |
| GW-DEADLOCK | The fake gateway from #96 deadlocked when a completion stream was reset mid-body (hook took the main lock on every connection state while the complete handler held it in `io.ReadAll`); CI's Go job hung 10 min on #99 and #100 | `feat/maturation-stability` | done (`b3a4995b`): regression test hangs on main with CI's stacks, passes 20/20 under -race on the fix; the hung tests 30/30; full agent/node race run green | orchestrator | **#102 merged** (`494093fd`) |
| CLEANUP | 26 finished sub-sessions archived (owner, 2026-12-06 23:15 UTC: too many open sessions); their work is on `main` or on `docs/maturation-records` (reviews, round-2 walkthroughs, status; one review merge commit authored "Claude" left out, its file taken over) | `docs/maturation-records` | done; a ruleset test fixed on the way (`f1e86e50`) | orchestrator | **#101 merged** (`9afc6cf0`) |
| LANDING (2026-12-07) | Verified, reviewed, mutually conflict-free branches, merged by the owner's local session at the verified heads of the landing queue (`release/maturation-landing`, never merged) | — | rows 1 to 6 merged | — | Release 1: BG-UI **#103** (`a3c0bb8c`), APR **#104** (`6905e5de`), ACC **#105** (`ceae90ce`), CI-ROOT **#106** (`f8c5bcc5`), row 4a **#107** (`f678764f`, docs, the CI gate); **published** 2026-12-07 21:32 UTC (`exponetdb@0.10.7.0`, `cli@0.7.0`, `node-agent@0.8.0` on `f335113d`) and **deployed** on `reos-01` / `reos-db-01` ([record](../../12-operations/deployments/2026-12-07-reos-01-exponetdb-0.10.7.0.md), #108, #109). Release 2: MIG row 5 **#110** (head `607284af`, merge `11ec1afe`, 2026-12-07 23:13 UTC, 22 of 22 checks green), WEB-1 row 6 **#111** (head `52d8627d`, merge `ac6fab9d`, 2026-12-07 23:40 UTC, `release: now`), cut after row 6's green `main` CI: **`exponetdb@0.10.9.0` published** 2026-12-08 00:04:21 UTC (`8cf7c751`), **deployed** on `reos-01` 2026-12-08 00:06 to 00:09 UTC (record `exponetdb-docs/12-operations/deployments/2026-12-08-reos-01-exponetdb-0.10.9.0.md` (#112)); `cli@0.8.0` and `sdk@1.0.0-alpha.2` still drafts; then FINAL (row 7, no label) |
| CI-ROOT | Two red main pushes found by FINAL: #100's `http-registry` health `degraded` (test isolation: the activity probe reads the whole server; kit locks waited in pg_advisory_lock) and #95's VC-015 growth ratio read noise. Fixed in tests and test kit only; OD-101 opened (health scope) | `fix/maturation-ci-root-causes` | done (`68fc026d`) | REV-CIR r1 merge after P2-1, r2 merge | **#106 merged** (`f8c5bcc5`, head `57e7b74e`) |
| FINAL | Final engineering report ([`FINAL-REPORT.md`](./FINAL-REPORT.md)) | `feat/maturation-final-report` | done; release-2 PR numbers and tags filled in last | REV: none (a report; every claim traced to a source) | row 7 of the landing queue, last, after the release-2 cut, no label; the pull request is opened by the owner's local session |
| UXT-1..5 | Persona walkthroughs (Sonnet) | `feat/maturation-uxt-*` | done ([walkthroughs](./walkthroughs/)) | — | in the docs PR |
Numbering registry (avoids collisions between parallel sessions): open
decisions OD-74..77 break-glass, OD-78..82 security, OD-83..85 stability,
OD-86..89 migration authoring, OD-90..94 approvals, OD-95 and OD-96 access lifecycle, OD-97 approvals (round 2), OD-98 migration authoring (round 2), OD-99 database operations (round 2), OD-100 DBX;
ADR-0041 stability, 0042 break-glass if needed, 0043+ approvals; decisions
D-1..D-16 and D-25+ orchestrator, D-17..D-19 break-glass, D-20..D-24 approvals.

Second-wave backlog: time-bound role bindings and incident access, audit
attribution of access changes (UXT-3 F-2, F-3), approval rules visible on the
policies page (F-10), operations with target path (F-16); node enrollment
reason and lab PKI, credential rotation without a terminal (UXT-2 F2, F6,
F7); PostgreSQL settings and roles on target pages (F9); readable plan change
summary instead of raw JSON (F10); a second walkthrough round on the merged
product.

**Release (owner, 2026-12-06 ~22:00 UTC):** when all maturation work has landed, the last pull request is merged with the label `release: now` (set by the orchestrating session before the merge), so the green CI of that push to `main` cuts every automatic component with a pending version at once (versioning.md §3; the SDK is cut only by hand). Until then no manual cut.

**Hold (owner, 2026-12-06 23:06 UTC):** the repository variable `RELEASE_HOLD=true` is set, so the daily cut (04:17 UTC) waits until the four-part version and the remaining pull requests have landed. Before the last merge (label `release: now`) the owner sets it back to `false`.

**Owner delegation (2026-12-07, about 17:30 UTC, the owner's message in the orchestrating session):** "alles klar entscheide du all das und denkst du nun bald bereit für den kompletten deploy also von der neuesten version? weil das wäre schon wichtig, schreib einen prompt für eine lokale session welche gleich alles per api erledigen soll. sag mir einfach sobald ich RELEASE_HOLD auf false setzen soll, ich würde jetzt releasen" ("all right, you decide all of that … write a prompt for a local session that does everything through the APIs … just tell me when I should set RELEASE_HOLD to false, I would release now"). "All of that" refers to the open decisions listed to the owner just before: OD-87, OD-94, OD-96, OD-97, OD-98, OD-100, OD-101. Decided on that basis by the orchestrating session: OD-87 (b), OD-94 yes, OD-96 (a), OD-97 (a), OD-98 (a), OD-100 (a), OD-101 (b) (D-26 to D-32; implementation of OD-87, OD-94, OD-96 and OD-101 is the next work package). Release plan, decided under the same delegation: release 1 (BG-UI, APR, ACC, CI-ROOT; the CI-ROOT PR carries `release: now`), release 2 (MIG, WEB-1, FINAL with `release: now`). The owner was told to set `RELEASE_HOLD=false` at once (only `release: now`, `security` or the 04:17 schedule cut). The deploy is the owner's: a prompt for the owner's local session (the upgrade card of upgrades.md §1.1 through the Coolify API) was handed over; merging never deploys.

**Release 1 (2026-12-07, evening).**

- **Merge.** #106 was merged at about 19:12 UTC with `release: now`, during a GitHub Actions
  disruption. Its `ci` push run was never created, and `ci` has no manual trigger.
- **CI gate.** A documentation-only row 4a (#107, `f678764f`), added at the owner's request,
  gave `main` a green `ci` push run (47919421522).
- **No automatic cut.** The automatic `release` run that followed (47923110704) cut nothing.
  `release: now` counts only on a merge that changes a version (`tooling/release/train.ts`,
  `p.counted.some(isUrgent)`), and #106 is a `test` merge. Putting the label there was the
  orchestrating session's mistake; the rule is now stated in `12-operations/versioning.md` §4.
- **Manual cut.** The owner's local session cut release 1 by hand (`exponetdb,cli,node-agent`,
  dry run first): release commit `f335113d` by `exponet-bot`, published at 21:32 UTC.
- **Deploy.** The owner's local session deployed it on `reos-01` from 21:39 to 21:44 UTC, and
  node agent 0.8.0 on `reos-db-01` at 22:08 UTC
  ([record](../../12-operations/deployments/2026-12-07-reos-01-exponetdb-0.10.7.0.md)).
- **Billing misdiagnosis.** A billing message on another repository's job was first taken for
  the cause of the stall. It was withdrawn: the same message stood there at 15:39 UTC, while
  every other job ran, and ExponetDB's CI ran until 18:59 UTC.

**Release 2.** MIG (row 5) and WEB-1 (row 6, a `feat` with `release: now`) are cut
automatically after row 6's green `ci` push run (47946660842 on `ac6fab9d`): **`exponetdb@0.10.9.0` published 2026-12-08 00:04:21 UTC** (release commit `8cf7c751`, exponet-bot, verified signature). `cli@0.8.0` is still a draft: `release: now` counts per component, and #111's label counted for `exponetdb` only; the CLI is cut by the daily schedule (04:17 UTC) or by hand. `sdk@1.0.0-alpha.2` stays a draft. The owner's local session deployed 0.10.9.0 on `reos-01` (2026-12-08, 00:06 to 00:09 UTC; no Control Store bundle; node agent stays 0.8.0; record `exponetdb-docs/12-operations/deployments/2026-12-08-reos-01-exponetdb-0.10.9.0.md` (#112)). The final report (row 7,
`docs`, no label) merges after the cut. The SDK is cut only by hand.

## Owner actions (only the owner can do these)

| # | Action | Why | Where |
|---|---|---|---|
| 1 | **Decided by the owner (2026-12-05): attribution footers are forbidden.** The session's GitHub connection (a proxy of the session environment, used by `gh api` as well) appends `Generated by [Claude Code](…)` to every pull request description and comment it posts and re-adds it on edits; it cannot be switched off from a session. Done: the session's seven explanatory comments on #79 to #84 are deleted; sessions post nothing to GitHub any more; commit messages and merge commit bodies are clean (checked: no attribution in `main` or any `feat/maturation-*` branch). From now on the owner opens each pull request from a prefilled link the session gives (`compare/main...<branch>?quick_pull=1&title=…&body=…`); review, CI and merge stay with the session. **Done by the owner (2026-12-06):** the footers on #79 to #84 are removed | the PR provenance check correctly flags it and stays as it is | GitHub PR pages |
| 2 | Install the GitHub App `exponet-bot` on the repository; create the environment `release` (deployments from `main` only) with variable `BOT_CLIENT_ID` and secret `BOT_APP_KEY` | the train writes versions, tags and releases as the app (verified commit) | GitHub settings |
| 3 | Bootstrap the base tags: workflow `release` → `bootstrap`, `bootstrap_commit` = `059963077a97c6acc0e95565b30d3e247ca371b6`, `components` = `all`, first with `dry_run` (expected: `exponetdb@0.2.0`, `cli@0.6.0`, `node-agent@0.7.1`, `sdk@1.0.0-alpha.1`) | the session's environment cannot create tags (tag pushes and ref writes are refused) | Actions → release |
| 4 | **Done by the owner (2026-12-06):** merge settings, exponet-bot, environment `release`, base tags (`exponetdb@0.2.0`, `cli@0.6.0`, `node-agent@0.7.1`, `sdk@1.0.0-alpha.1`), `RELEASE_TRAIN=on`, ruleset `main` active with exponet-bot as bypass (the file's placeholder actor was removed) | the session's GitHub proxy refuses repository settings writes (HTTP 403), so these stay with the owner | Settings → General; Settings → Secrets and variables → Actions |
| 5 | Apply the proposed ruleset (`12-operations/rulesets/main.json`) after a first cut by the app worked | require `ci-ok` and the PR checks; exponet-bot as bypass actor | GitHub rulesets |
| 6 | Review the provisional decisions D-1 to D-19, D-SEC-1..5, D-MIG-1..3, AGT-1..6 and the new open decisions OD-74..OD-85 | delegated decisions taken so the work could proceed | [`decisions.md`](./decisions.md), `open-decisions.md` |
| 7 | Before the next deploy: nothing is required by these changes (the Control Store TLS rule warns, it does not refuse; SEC-07) | — | — |

## Discovery

| Report | State |
|---|---|
| [implementation-truth](./discovery/implementation-truth.md) | done (static) |
| [approval-ux](./discovery/approval-ux.md) | done (static) |
| [agent-experience](./discovery/agent-experience.md) | done (127 MCP unit and 85 MCP integration tests executed, all pass) |
| [web-ux](./discovery/web-ux.md) | done (static, web suite executed) |
| [break-glass](./discovery/break-glass.md) | done (13 break-glass and 25 migration integration tests executed, pass) |
| [security](./discovery/security.md) | done: no P0/P1, one P2 (SEC-01, reproduced), nine P3 |
| [stability](./discovery/stability.md) | done: two P1 (STB-01, STB-02, reproduced), eight P2, nine P3 |

## Baseline (main at `f7e630c4`, this container)

| Check | Result |
|---|---|
| `bun run toolchain` | pass (after installing Node 24.22.1) |
| `bun run typecheck` | pass (29 tasks) |
| `tooling` unit tests | 1 failure (`plan-body-jsonb`, VC-056 regression in `packages/backups/src/auto-refresh.ts`): **fixed** in `745f954d` |
| `bun run test:integration` | pass (12 of 12 tasks) |
| `bun run test` (unit) | `packages/postgres` admission timing test (2 s bound on a large IN list) failed twice while the container ran many parallel agents (2.1 and 3.1 s); turbo stopped after it, so the run is incomplete; to be rerun quietly |
| CI on `main` (last run) | red: image quickstart lab test, Go (govulncheck), TypeScript (the VC-056 test), backup lab (pgBackRest 2.60.1) |
