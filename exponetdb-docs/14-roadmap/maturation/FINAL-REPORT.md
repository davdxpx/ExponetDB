# Final report of the engineering maturation initiative

| | |
|---|---|
| Initiative | Engineering, product-maturation and hardening mandate of the owner, 2026-12-05 ([README](./README.md)) |
| Period | 2026-12-05 to 2026-12-07 (parallel sessions under one orchestrating session) |
| Baseline | `main` at `f7e630c4` (`davdxpx/ExponetDB#78`) |
| State described | **2026-12-08, about 00:15 UTC**: `main` at `8cf7c751`, the release commit of `exponetdb@0.10.9.0` (release 2, published 00:04:21 UTC) on top of #111 (WEB-1 round 2) and #110 (MIG round 2). **Release 1 is published and deployed on `reos-01`** (`exponetdb` 0.10.7.0, and node agent 0.8.0 on `reos-db-01`; record #108, #109). **Release 2 is deployed on `reos-01`** (`exponetdb` 0.10.9.0, 00:06 to 00:09 UTC; record `exponetdb-docs/12-operations/deployments/2026-12-08-reos-01-exponetdb-0.10.9.0.md` (#112)); `cli@0.8.0` and `sdk@1.0.0-alpha.2` are still drafts (§10.5) |
| Version | final version, after the release-2 cut. The first (`a4dfc12a`) and second (`31bec4aa`) described 2026-12-06 morning and 19:00 UTC |
| Accepts | **nothing**. No gate (G7 to G10 or any other) is passed by this initiative or this report; every gate stays the owner's |

Labels, as in the initiative [README](./README.md): **IMPLEMENTED**, **TESTED LOCALLY** (run in a
session's cloud container, against real PostgreSQL where named), **CI GREEN** (GitHub Actions),
**INDEPENDENTLY REVIEWED** (a separate adversarial review session that did not write the change),
**MERGED**, **NOT EXECUTED**, **PLANNED**. Statement marks follow CLAUDE.md: [OBSERVED],
[DECIDED], [PLANNED], [OPEN: OD-n]. A provisional decision of the initiative is written
[OPEN: D-n] because it waits for the owner's check. Statements taken only from the orchestrating
session and not checked here against a primary source are marked "(orchestrator)". Where sources
disagree, §11.3 says so.

---

## 1. Summary for the owner

**What changed in the product** (all on `main` unless marked pending):

- **Break-glass v2** (#89, #93, #99, #103): usable on a real installation without a mail server, in an
  acknowledged degraded mode capped at 30 minutes and 3 uses. A grant can be revoked by its
  holder, by an owner or admin, or by an emergency stop. It ends by itself when its holder is
  disabled, erased, loses the owner role or goes through an account recovery. Expiry or
  revocation stops work not yet started; since #99, an approval is refused once the grant has
  ended. Each use needs a fresh proof. Agents can never activate or use a grant. Notification is
  in-product and atomic with the grant, plus signed webhooks with retries. One lock order is
  enforced by a repository check. The round-2 incident walkthrough ran the whole night in the
  Web App and the CLI.
- **Approvals with less work, not less security** (#86, #104): apply and self-approve in one step;
  one proof for a reviewed set of up to 25 own plans; batch approval of up to 25 alike
  operations; every plan says up front what it will ask for. A person's CLI without a proof of
  presence no longer counts as the person for production writes. Round-2 additions (rejection
  reasons, readable queue cards, who decided) merged in #104.
- **Agents** (#82, #88, #91, #97, #110): a resolution class and a remediation on every error code;
  nine new MCP tools (39 served); truthful tool annotations enforced by a contract test; an
  `agent` fact on plans and operations. The round-2 agent walkthrough took a change to
  production, human approval included, through `/mcp` alone.
- **Access lifecycle** (#87, #105): time-bound and incident role bindings, an access review, and an
  audit that names who got what and who applied it. Round-2 additions ("Your access" with its
  end, "Your access ended" instead of "Page not found", the role's permissions shown) merged
  in #105.
- **Migration authoring** (#88, #110): readable lint and lock facts; failures explained without row
  values; discard of a dead bundle. Round-2 additions (failure kinds, the strongest lock, a
  rollback analysis, ordered promotion of applied bundles) merged in #110.
- **Database and node operations** (#92, #98): enrollment failures with a reason; password
  rotation of ExponetDB's own roles without an outage and without a terminal; PostgreSQL
  settings and roles on target pages; a failed database registration that is truthful and
  recoverable (it was the round-2 administrator walkthrough's only P1).
- **Web App** (#81, #90, #95, #111): one create pattern, detail pages, typed erasure; the message
  catalog split by area and loaded beside the page (entry 293.5 → about 228 kB); every backend
  lifecycle action has a page; the SQL editor plans a migration again (the last open round-1
  P1). The second WEB-1 round merged in #111.
- **Security** (#84): settings secrets out of data reads (SEC-01, the only P2); node changes
  refused to MCP by the engine; HSTS; no open redirect; Control Store transport warnings.
- **Stability** (#83, #91): a bad operation can no longer wedge the worker (two P1); audit and
  lock order fixed; dispatch admission default-deny; two product bugs found by CI fixed (a timed-out
  read reported as canceled; `/mcp` answering a degraded Control Store with 500).
- **Release and process** (#79, #80, #100): green CI, a bundled release train authored by
  `exponet-bot`, PR checks, labels, issue forms, and a four-part version for `exponetdb`
  (MAJOR.MAJORFEATURE.FEATURE.PATCH, owner decision). The browser walkthrough lab and the
  test-isolation rules made eleven flaky or racing tests deterministic (§8.3).

**Merged** [OBSERVED, `gh api …/pulls`]: 33 pull requests, #79 to #111 (§2.0; #108 and #109 are the release-1 deployment record, §10.5). #103 to #107 were merged by the owner's local session at their verified heads (2026-12-07, 18:43 to 21:08 UTC). #106 carried `release: now`, but the label released nothing on a `test` merge, and Actions stalled from 19:13 UTC (§9, release train). **Release 1 was cut by hand and published at 21:32 UTC:** `exponetdb@0.10.7.0`, `cli@0.7.0`, `node-agent@0.8.0`. It is deployed on `reos-01` (§10.5). MIG round 2 (#110, 23:13 UTC) and WEB-1 round 2 (#111, 23:40 UTC, `release: now`) form release 2: `exponetdb@0.10.9.0`, published 2026-12-08 00:04:21 UTC and deployed on `reos-01` from 00:06 to 00:09 UTC (record #112, §10.5).

**Landed in two releases** (decided by the orchestrating session on 2026-12-07,
orchestrator):

- **Release 1** is rows 1 to 4 (#103 to #106; row 4a, #107, changes no version). Its gate was
  the green `ci` push run of #107. The owner's local session cut it by hand and deployed it on
  `reos-01` (§10.5).
- **Release 2** is rows 5 and 6: MIG round 2 (#110, merged 23:13 UTC), and WEB-1 round 2 (#111, merged
  23:40 UTC), which carries `release: now` as a `feat` merge. The train cut `exponetdb@0.10.9.0`
  after the green `ci` push run of `ac6fab9d` (published 2026-12-08 00:04:21 UTC; §10.5). This
  report (row 7, a `docs` merge, no label) merges after that cut.

All five feature branches have a final independent review verdict of **merge** (§2). CI-ROOT
was reviewed in two rounds, REV-CIR, with a final verdict of merge (status.md).

**Open in the product** (§6.3): no P0. Of the round-2 P1s, UXT-2 F-N1 is fixed (#98). Most round-2
P2 findings are fixed on `main`; the rest are listed in §10.3.

**What needs the owner** (§10):

1. Merge the remaining rows of the landing queue (MIG, then WEB-1 with `release: now`, then this
   report), and set `RELEASE_HOLD=false` before the release-2 cut. GitHub Actions runs again
   since about 21:10 UTC on 2026-12-07.
2. Check the provisional decisions (§10.1); D-2 (degraded break-glass), D-12 (CLI step-up) and
   AGT-7 matter most.
3. The owner delegated the open decisions to the orchestrating session on 2026-12-07, at about
   17:30 UTC ("entscheide du all das", "you decide all of that"). The owner's words are recorded
   with time and source in `status.md` on the session branch (`fc0e5c95`). Under that delegation
   the orchestrating session decided OD-87, OD-94, OD-96, OD-97, OD-98, OD-100 and OD-101 (D-26
   to D-32, §10.2). Still open: OD-74 to OD-86, OD-90 to OD-93, OD-95, and OD-4-storage, which
   still blocks the full G9 acceptance.
4. Release 1 is deployed on `reos-01` (§10.5). Release 2 (`exponetdb@0.10.9.0`) is deployed on `reos-01`
   too (§10.5). `cli@0.8.0` is still a draft (§10.5). The worker's
   stop grace period (30 s, not the 130 s of VC-043) and `--liftoff-only` are open from that
   rollout. The SDK is cut only by hand.

---

## 2. Workstreams

### 2.0 Pull requests

| PR | Merge commit | Workstream | Title (changelog entry) |
|---|---|---|---|
| #79 | `ba7e293b` | CI, LAB | fix: green CI on main again and groundwork of the maturation initiative |
| #80 | `05996307` | REL | feat(release): bundled release train, PR checks, labels, issue forms and a required CI check |
| #81 | `b7a33556` | WEB-2 | feat(web): one create pattern, access detail pages, typed erasure and quieter lists |
| #82 | `4e672e0f` | AGT | feat(mcp): next steps after every refusal, bundle authoring tools and operation state for agents |
| #83 | `5a49f2b5` | STAB | fix(operations): a bad operation can no longer wedge the worker; audit and lock order hold |
| #84 | `52b32b0d` | SEC | fix(security): settings secrets stay out of data reads; node changes stay human; safer defaults |
| #85 | `ee6f27f8` | FLAKY | test(registry,diagnostics): no cross-suite interference on the shared test servers |
| #86 | `0a453454` | APR | feat(approvals): apply and self-approve in one step, authorization windows, batch approval |
| #87 | `72260235` | ACC | feat(access): time-bound role bindings, incident access, access review and attributed audit |
| #88 | `df3215e6` | MIG | feat(migrations): readable lint and lock facts, explained failures, bundle discard |
| #89 | `b0ca5516` | BG | feat(break-glass): usable, loud and short-lived emergency access with revocation and review (label `major-feature`) |
| #90 | `dd550766` | WEB-BUNDLE | perf(web): load the message catalog beside the page, not in the entry |
| #91 | `3af71b60` | DATA-READ, CI-ISO | fix(diagnostics,ci): a read past its deadline is QUERY_TIMEOUT; tests isolated on shared CI servers |
| #92 | `2612a881` | DBX | feat(nodes,registry): enrollment reasons, credential rotation without outage, settings and roles |
| #93 | `694e65c9` | BG-UI | feat(web,cli): break-glass activation, banner, grants, review and notifications |
| #94 | `4664c511` | DBX-CI | test(registry,diagnostics): hold the test-role lock while a test changes a shared role |
| #95 | `53eceba3` | WEB-1 | feat(web): lifecycle actions, structured refusals, UXT-1/UXT-3 fixes and per-area message catalogs |
| #96 | `85c33a9e` | GO-AGENT | test(node-agent): a stopped agent's late claim never takes the next agent's job |
| #97 | `99815b62` | AGT round 2 | feat(mcp): truthful annotations, schema_diff shapes, agent flag and cancel texts by state |
| #98 | `7696ca60` | DBX round 2 | fix(registry,backups): a failed registration is truthful and recoverable; reserved hosts named |
| #99 | `a791bf6e` | BG round 2 | fix(break-glass): no approval after the grant ended, people as labels, one checked lock order |
| #100 | `57e6f039` | REL-4 | build(release): four-part MAJOR.MAJORFEATURE.FEATURE.PATCH version for exponetdb |
| #101 | `9afc6cf0` | records | docs(maturation): reviews, round-2 walkthroughs and status records; test containers restart |
| #102 | `494093fd` | GW-DEADLOCK | test(node-agent): the fake gateway never holds its lock while reading a request body |
| #106 | `f8c5bcc5` | CI-ROOT (release 1; labeled `release: now`, which released nothing on a `test` merge) | test(testkit): health on a quiet server, kit locks without lock waits, VC-015 measured in pairs |
| #103 | `a3c0bb8c` | BG-UI round 2 (release 1) | fix(web,cli): break-glass grant end on plans and the queue, people as labels, scope-keeping hints |
| #104 | `6905e5de` | APR round 2 (release 1) | feat(approvals): rejection reasons, cards that tell changes apart, truthful cancel and expiry |
| #105 | `ceae90ce` | ACC round 2 (release 1) | feat(access): own access and its end, honest lost-access pages, plans that say what a grant allows |
| #107 | `f678764f` | row 4a: release-1 landing record (docs only, no version effect; the CI gate of release 1) | docs(maturation): release 1 landing status and the missing ci push run of f8c5bcc5 |
| #108 | `87c18206` | release-1 deployment record (docs) | docs: rollout of exponetdb 0.10.7.0 on reos-01 |
| #109 | `ddab23ea` | release-1 deployment record, node agent (docs) | docs: node agent 0.8.0 on reos-db-01 in the rollout record of 2026-12-07 |
| #110 | `11ec1afe` | MIG round 2 (release 2; row 5, head `607284af`, 22 of 22 checks green) | feat(migrations): promotion in evidence order, failure kinds, strongest lock, rollback analysis |
| #111 | `ac6fab9d` | WEB-1 round 2 (release 2; row 6, head `52d8627d`, label `release: now`; `ci-ok` green, one superseded `PR checks` run cancelled) | feat(web): lifecycle actions, honest refusals and permission-aware navigation in the Web App |
| this PR | — | FINAL (row 7, after the release-2 cut; no label) | this report |

### 2.1 Status per workstream

The counts are those the workstreams and reviews report, not rerun by this report's author.
"Real PostgreSQL" means the Docker test servers (Control Store 17, targets 16, 17, 18).

| Workstream | Implemented | Tested | Independently reviewed (rounds, last verdict) | Merged |
|---|---|---|---|---|
| CI: green `main` at the baseline | VC-056 cast, pgBackRest, Go 1.26.11, advisories; quickstart memory limit and `cluster declare-memory-limit` | quickstart lab 21/21 (20/21 before, reproduced); CI on #79 green in every job | orchestrator only | #79 |
| LAB: browser walkthrough lab | `tooling/dev/walkthrough` | two cold starts, 60/60 pages for four people; used by every later walkthrough and many reviews | orchestrator only | #79 |
| REL: release train and PR process | train, drafts, cuts, hold, PR checks, 74 (now 75) labels, forms, `ci-ok`, proposed ruleset | `tooling` 280; actionlint with shellcheck | REV-REL 2 rounds: **merge** (P1-1 cancelled security cut, P1-2 attribution by subject fixed) | #80 |
| REL-4: four-part `exponetdb` version | `version.json`, counting rules, `major-feature` label, `Installation.releaseVersion`, CLI 0.6.0 compatibility test | tooling 286, contracts 236, application 107, CLI 253 | REV-REL addenda 2 and 3: **merge** (P1-A `Installation.version` stays SemVer, fixed; P1-B and P2-A are owner and orchestrator steps) | #100 |
| SEC: SEC-01 to SEC-10 | 7 fixed, 3 as open decisions | each regression test fails without its fix; real PostgreSQL 16/17/18: `settings-leak.int` 306, diagnostics 526 | REV-SEC 2 rounds: **merge** (R-01 P2 alias bypass, R-02 P2 vacuous test fixed) | #84 |
| STAB: STB-01 to STB-19 | 15 fixed, 2 as ADR-0041, 1 in BG, 1 not proven | real PostgreSQL: operations 63, audit 50, migrations-engine 263 | REV-STAB 1 round: merge after fixes, no P0/P1; fixes checked by the orchestrator only | #83 |
| DATA-READ and CI-ISO | `QUERY_TIMEOUT`; `/mcp` 503 outside a tool call; four isolation causes | `data-read-lane` 30/30; full parallel `test:integration` 12/12 tasks, 2 371 tests | REV-STAB-MCP503: **merge** (P2-1 docs fixed; P3-1 to P3-4 open); isolation fixes: orchestrator | #91 |
| AGT: agent and MCP | resolutions, guidance, 9 tools, `PLAN_DENIED`, `failure`, `clientId` | contracts 231, server unit 221, server integration 451 | REV-AGT 2 rounds: **merge** (P1-1 `whoami` fixed) | #82 |
| AGT round 2 | `schema_diff` shapes, annotation rules (`recordsHistory`), `actor.agent`, `TARGET_NOT_FOUND` hint, cancel texts by state, `plan_explain.findings`, expired plans read as expired | server unit 239, whole server integration 543, contracts 233 | REV-AGT-R2: merge after one fix (P2-1 "nothing ran" text), confirmation **merge** | #97 |
| WEB-2: resource patterns | create pattern, detail pages, typed erasure, URL state | web 2 539, ui-patterns 1 151 | REV-WEB2 1 round: merge after fixes (F-1 P1 build budget); fixes checked by the orchestrator | #81 |
| WEB-BUNDLE: catalog beside the page | entry 293.5 → 218.3 kB; entry budget 308 → 260 kB | web 2 546, `test:e2e` 52 | REV-WEB-BUNDLE 2 rounds: **merge** (F-1 P2 module-scope keys fixed) | #90 |
| WEB-1: lifecycle completeness | refusals, execution roles, repository lifecycle, cluster administration, migration recovery, SQL draft plans, revise/discard, catalog split by area | web 2 762, `test:e2e` 52; a lab crawl of 522 visits by four roles: 0 raw keys | REV-WEB1 rounds 1–2: **merge**; REV-WEB-CATALOG-SPLIT 2 rounds: **merge** (F-1 P2 mixed-case paths fixed) | #95 |
| WEB-1 round 2 | the round-2 walkthrough fixes: down.sql authoring, verify revisions, failure-kind wording, target role aliases, counters per verification layer, future times as "in …", navigation and SQL actions only where usable, names of servers, Policies button names; rollback plans show their declared safety class and dependents (R5-1) | at `c0082e8d`, verified by the orchestrator: gates, web 2 828, ui-data 781, ui-patterns 1 164, tooling 303, e2e 53, budgets green; at `afdfea6c`, as WEB-1 reports: web 2 829, ui-data 787 | REV-WEB1 round 3: merge after fixes (R3-1 P1 `boundaries` red, fixed). Round 4 at `f18ba850`: **merge**. Round 5 at `c0082e8d`: **merge**, with R5-1 (P2: a rollback plan did not show its declared safety class or dependents) and R5-2 (P3: "agreement not known" printed for a rollback) fixed in `afdfea6c`. Round 6 at `afdfea6c`: **merge**; the tests fail without the fix (2 of 16 and 5 of 15) | #111 (head `52d8627d`) |
| APR: approvals | D-7, D-8, D-9, D-10, D-12, P4 | `http-approval-ux.int` 22 + 20 more integration files; web 2 529; mutation checks | REV-APR rounds 1–2: **merge** (P1-1 blind CLI window fixed) | #86 |
| APR round 2 | rejection reason (additive bundle), queue cards with summary, requester, target and deadline, who decided (pseudonym; display name only with `access.read`), expired plans read as expired, canceled-operation plan page, approver sees the change in words | `http-approval-ux` and web suites (APR §9) | REV-APR round 3: merge after one fix (P2: the approver's email reached every reader of an operation; fixed with `approverLabel`), rounds 4 and 5: **merge** | #104 |
| ACC: access lifecycle | time-bound and incident bindings, sweep, review, attribution, approval rules, target path, key labels; D-25 | auth integration 156–161, control-store 119, server integration 481 | REV-ACC rounds 1–4: **merge** (R-1 P1 lapsed applier, R-2 P1 truncated review, R-9 P1 version collision fixed) | #87 |
| ACC round 2 | role permissions shown, a time-bound plan names its end, readable removal plan, `GET /me` own bindings and `recentlyEnded`, "Your access ended", one 30-minute minimum, staging grants not framed as production, granter's name, role-binding paging (pre-existing Wave 3A defect) | auth, server and web suites (ACC §8 to §10) | REV-ACC rounds 5 and 6: **merge**, no P0–P2 | #105 |
| MIG: migration authoring | D-MIG-1 to D-MIG-5; parser lock fixes | real PostgreSQL 16/17/18: migrations-engine 292, `authoring-majors.int` | REV-MIG rounds 1–4: **merge** (P1-1, P1-1b lock risk hidden from an approval; P1-2, PRE-1 row values exposed; fixed) | #88 |
| MIG round 2 | `migration_validate` flags an unknown role alias; D-MIG-6 ordered promotion of applied bundles; D-MIG-7 lock detail; D-MIG-8 a denied plan releases its idempotency key; failure kinds per SQLSTATE; `strongestLock`; rollback analysis contracts with sizes unknown on a failed size read | engine `round2.int`, application unit, server suites (MIG round 2 sections) | REV-MIG rounds 5–8: **merge** (R6-1 P2 statement timeout classified transient, fixed); round 8: merge after bringing the branch up to date with `main` | #110 |
| BG: break-glass backend | BG-1 to BG-10, D-17 to D-19 | real PostgreSQL: `http-breakglass` 50, auth 146, control-store 119; deadlock tests fail with `40P01` on the old order | REV-BG rounds 1–6: **merge** (F-1 P1, N-1 P1 fixed) | #89 |
| BG round 2 | late approval refused, labels, review waits for open work, agent guidance, one lock order with `breakglass.hold_rows` and the repository row-hold check (bundle `breakglass-row-holds`) | whole server integration 547–548, registry 64–67, auth 161, tooling 291 (row-holds 11) | REV-BG rounds 7–11: **merge**; P3 notes fixed (`b1f1127c`) | #99 |
| BG-UI: break-glass Web App and CLI | activation, banner, grants, review, inbox, channels, CLI commands | web 2 592, CLI 249, `test:e2e` 52; executed end to end on the lab | REV-BGUI rounds 1–2: **merge** | #93 |
| BG-UI round 2 | the grant's end and approvability on the plan and the queue, server remediation for every `BREAK_GLASS_*`, people as labels, CLI scope hint by tier | web 2 781, CLI 256, `test:e2e` 52, lab walk exit 0 | REV-BGUI rounds 3–5: **merge**, no P0–P2; R5-1 wording (P3) open | #103 |
| DBX: database and node operations | enrollment reasons, staged rotation, settings and roles, register page | `test:integration` 12/12; lab: real Go agent enrolled | REV-DBX rounds 1–2: **merge** | #92 |
| DBX round 2 | failed registration refused before anything is recorded or reported failed, re-plannable; declared tier on cluster plans; own reasons for node and cluster refusals; reserved hosts named | registry 67, postgres 498, whole server integration 536, web 2 768 | REV-DBX round 3: **merge**, no P0–P2 | #98 |
| Test races (FLAKY, DBX-CI, GO-AGENT, GW-DEADLOCK) | see §8.3 | each reproduced before and passing after | orchestrator only | #85, #94, #96, #102 |

### 2.2 Not done, per workstream (from the reports)

- **REL**: attaching the node agent archive to its release [PLANNED]; REOSA's train could not be
  read.
- **SEC**: the MCP transport was not driven with a node plan (no tool can create one).
- **STAB**: per-task abort and a fast lane in maintenance; real admission in all test `drive()`
  helpers; STB-15 crash test; STB-18.
- **AGT**: a pre-flight without a stored plan and named autonomy profiles (owner decisions).
- **WEB**: one page frame; breadcrumbs with names; `q` search on lists (backend); a plan page
  without its break-glass block when only that chunk fails; REV-WEB1 P2-6 (repository lifecycle
  in a browser review; the round-2 UXT-2 walkthrough did exercise adopt, allow runs and retire).
- **BG**: co-sign or veto window (OD-75); out-of-band declaration; an active-grant summary for
  non-owners; a CI e2e test; e-mail as an outbox channel (OD-21); the grant detail's
  acknowledgements carry no label.
- **APR**: P9 ordered plan sets; the MCP plan and operation tools leave out `decisions` (who
  decided) to stay under the 220 000-character tool-list bound; who decided is a Web and REST read.
- **ACC**: R-11 (the dispatch re-check holds the base permission only), R-14 (head-of-line
  blocking in the expiry sweep); a plan subject with the target (UXT-3 N-12); CLI flags for
  time-bound bindings.
- **MIG**: OD-41 (connection details), OD-87 (promotion stream), OD-98 (lock risk of
  `ADD COLUMN`); the REV-MIG P3 notes (§10.3).
- **DBX**: OD-100 (worker self-rotation).

---

## 3. Break-glass in depth

Sources: [`discovery/break-glass.md`](./discovery/break-glass.md), D-1 to D-6 and D-17 to D-19,
OD-74 to OD-77, the BG and BG-UI reports, [`reviews/REV-BG.md`](./reviews/REV-BG.md) (eleven
rounds), REV-BGUI (five rounds), REV-ACC round 4, and the round-2 walkthrough UXT-4.

### 3.1 The starting point [OBSERVED in the discovery]

| Id | Sev | Defect at the baseline |
|---|---|---|
| BG-1 | P0 (product) | Activation impossible on every real installation: it required a notification channel, and none existed outside tests. |
| BG-2 | P1 | No revocation at all. |
| BG-3 | P1 | Expiry and revocation did not stop accepted work; an operation could wait 4 h for approval under a 2 h grant. |
| BG-4 | P1 | Using a grant needed no fresh proof. |
| BG-5 | P1 | A reason over 256 characters made activation fail with HTTP 500. |
| BG-6 to BG-12 | P2/P3 | Grants survived disable and owner removal; no idempotency; no rollback or resume reach; no review deadline; one delivery attempt; inapplicable rules accepted. |

### 3.2 Threat model, in short

Legitimate scenarios L1 to L8: a hotfix with staging down, a stale verify digest, a destructive
fix while backup storage is broken, a lossy rollback, a runaway session, an approver unavailable
at night, resuming a failed non-transactional statement, and ExponetDB itself down.

Abuse scenarios A1 to A10: an insider "slow burn", a stolen session, agent prompt injection,
scope creep, notification suppression, a review never done, renewal as a permanent backdoor,
colluding owners, a demoted owner keeping a grant, and a revoke/accept race.

Each abuse has a server control except A8 (two colluding owners), which has only
accountability: the hash-chained audit, whose off-host export is still open under G2.

### 3.3 The circular dependency removed (degraded mode)

- **D-1** [OPEN: D-1]: "never silent" means grant, audit event and an in-product notification to
  every owner and admin in **one transaction**; a banner until acknowledged; external delivery
  through a durable outbox. A configured mail server is no longer the criterion.
- **D-2** [OPEN: D-2], [OPEN: OD-74]: without an enabled external channel, activation is allowed
  in an **acknowledged degraded mode**, capped at **30 minutes and 3 uses**, with an independent
  review when another owner or admin exists; an owner can require a channel
  (`breakglass.notification-minimum`).
- Deliberately kept: the Control Store and the audit chain stay required ("if audit cannot be
  written, mutations stop"). Tested: without the audit insert right, no grant.

### 3.4 Never a permanent backdoor

| Control | What the code does | Evidence |
|---|---|---|
| Caps | risk tiers per rule (elevated 120 min / 10 uses, high 60 / 5, critical 30 / 3; degraded 30 / 3); default **1 use** (D-17); one active grant per person and target; 4 activations per day; no activation with an own overdue review ([OPEN: OD-77]) | policy unit tests, integration |
| Expiry | database clock at planning, acceptance, **approval** (#99), dispatch, execution start and before each further migration; the worker marks `expired`, invalidates plans, stops unstarted work, audits | integration; UXT-4 round 2: a grant lapsed 30 s before the approval stopped the operation, nothing applied |
| Revocation | own, owner/admin, emergency stop; no re-authentication; idempotent; cancels waiting and queued operations, invalidates plans | integration; UXT-4 round 2: revoke while awaiting approval → `BREAK_GLASS_GRANT_ENDED` with a remediation |
| System revocation | in the same transaction as disable, erase, the last owner binding ending, every account recovery (`breakglass.end_for_identity`), sign-out everywhere (sign-out epoch) | F-1 (P1), N-2, R3-2, N-5, N-6, N-7 each with a test; three lock cycles reproduced as `40P01` on the old order and fixed |
| One lock order | identity rows, then grant rows (each in id order), then plan and operation rows, then the audit chain; holds taken up front through `breakglass.hold_rows` (bundle `breakglass-row-holds`); a repository check (`tooling/test/row-holds.test.ts`) refuses a writer that references these rows after an audit event without a hold | REV-BG rounds 8–11; the check has known heuristic limits (quoted or spaced table names are not detected; §10.3) |
| Fresh proof at use | re-authentication or CLI step-up within 300 s; the activation proof is bound to the exact content | REV-BG F-3; REV-BGUI probes |
| Review | due at grant end, overdue after 7 days; independent for v2 grants while another owner or admin exists; stays pending while work under the grant is open (#99) | lab walks; UXT-4 round 2 |
| Never overridden | approvals, the critical cooling period, rules outside the code's set (D-4, [OPEN: OD-76]); connection plans take no grant (D-19) | documents corrected to the code |
| Agents excluded | never activate or use a grant; see that break-glass is needed and which rules (D-6); the `PLAN_DENIED` remediation says only a person can override (#99) | contract test, `mcp-adversarial`; UXT-4 and UXT-5 round 2 |

### 3.5 Notifications

- **In-product.** The activator and every active owner and admin are notified in the grant's
  own transaction. A banner shows on every page, and people appear as labels such as `human #n`
  (#99, #93; BG-UI round 2, #103, adds more). If only the activator acknowledges, the
  notice escalates after 15 minutes.
- **Webhook channels.** Channels are created and changed only through planned, audited
  operations, and every change is announced on the channels that were enabled before it.
- **Delivery.** Each delivery carries an HMAC-SHA256 signature, follows no redirects and times
  out after 10 s. Retries come after 1, 2, 5, 10, 30 and 60 minutes, then hourly; after 72 h
  the delivery is abandoned, with a notification and an audit event.
- **SSRF.** The resolved address is checked against private, loopback, link-local, metadata and
  other special ranges (IPv4 and IPv6) and pinned.
- **Never in a payload:** the reason or any secret.
- **Not built:** e-mail as an outbox channel (OD-21).

### 3.6 Review findings and fixes

| Review | Verdict | Findings and resolution |
|---|---|---|
| REV-BG R1 | merge after fixes | F-1 (P1): a grant created concurrently with a disable or an owner removal was never revoked; fixed. F-2 to F-5 (P2): fixed. F-6 to F-10 (P3): fixed or recorded |
| REV-BG R2 | merge after fixes | N-1 (P1): an untrusted webhook status could crash the worker; fixed. N-2 (P2): a revoked session or CLI grant could still yield a grant; fixed |
| REV-BG R3 to R6 | **merge** | R3-1, R3-2, N-5, N-6, N-7 (all P3, lock order and recovery paths): fixed and verified |
| REV-BG R7 to R11 | **merge** | R7-1 (a late approval), R8-1, R9-1, R10-1 (residual lock cycles in the worker and row holds): fixed, each failing closed before; R11 P3 notes fixed in `b1f1127c` |
| REV-ACC R4 | **merge** | BG's change to ACC's expiry sweep removed a real deadlock; R-14 (P3) open |
| REV-BGUI R1 to R5 | **merge** from R2 on | F-1 to F-3 (P2) and P3s fixed; R5-1 (P3 wording) open |

### 3.7 Round-2 walkthrough of the incident night (UXT-4, on `694e65c9`)

[OBSERVED in round-2 UXT-4]

- **The flow.** With staging stopped, the denied production plan offers break-glass in degraded
  mode. One dialog and a passkey activate it, and "Re-plan under this grant" follows. The owner
  applies, the admin approves, and the operation ends `succeeded`, `applied`, `passed`.
- **The CLI.** The same path works end to end.
- **Round 2 found:** N3 (approvers not told the grant ends), N4 (the server's remediation not
  shown) and N6 (raw ids). These are fixed in #99 and in BG-UI round 2 (#103).
- **Planning through REST.** The walkthrough planned through REST because the Web App's SQL
  draft could not plan; #95 has since fixed that.

---

## 4. Approvals and confirmation UX

### 4.1 Interruption counts

Rows (a) to (h) are **estimates from the code paths** (APR report §2, as in the discovery); the
UXT-4 rows were measured in the walkthroughs.

| Walkthrough | Before | After | What changed |
|---|---|---|---|
| (a) 5 bundles to staging, then production with an approval | 9 + R | 6 + R | D-7 |
| (b) server, cluster, database, target | 12–15, 1–3 R | 10–13, 1–3 R; no production self-approval on a declared nonprod cluster | D-10, D-7 |
| (c) rotate 3 roles on production | 21, 1–2 R | 12, 1 R, or ≈ 11 with a batch | D-7, D-9 |
| (d) enroll a node, change config | 18–26, 2 R | 15–21, 2 R | D-10, D-7 |
| (e) retire a server with 2 databases | 50–70, 2–4 R | 48–68, 1–3 R | windows; critical decommissions unchanged by design |
| (f) approve 10 agent plans | 30–40, 10 page loads | ≈ 14, 1 page, 1 R | D-9 |
| (g) recovery restore (critical) | ≈ 20, 3 R, 600 s cooling | unchanged | critical plans excluded; D-11 |
| (h) ten admin changes in one sitting | 30–50, a proof every 5 minutes | ≈ 34–54, one proof for 15 minutes | D-8 |
| CLI production apply | local prompt, skipped by `--yes` | one step-up per apply, or one per set | D-12: **deliberately more** |
| UXT-4: own production change needing one approval | 7 actions, 1–2 R | 4 actions, 1 R (estimate) | D-7 |
| UXT-4: two-person production approval | 8 actions, 2 typed, the approver's R unannounced | round 2 [OBSERVED]: re-authentication announced on the page and in the dialog; two typed confirmations remain | P4; OD-93 would remove the second (owner) |

No round-2 walkthrough re-counted rows (a) to (h).

### 4.2 Why security is not weaker

- **Server-side enforcement.** Every rule is enforced by the server. The interfaces render its
  answers; the confirmation block informs and decides nothing.
- **One-step self-approval (D-7).** It covers only the person's own plan, in a Web session, when
  the plan is not critical and needs exactly one approval. Apply and approval happen in one
  transaction, and the frozen approval trigger checks the row.
- **Authorization windows (D-8).** One fresh proof covers an explicit list of the person's own
  plans, bound by id and hash: at most 15 minutes and 25 plans, only in the session or CLI grant
  that created the window, revocable and audited. A window never covers an approval, a cooling
  period, a critical plan or a policy change.
  - REV-APR P1-1 found that the CLI confirmed a window blind. The fix is server-side: the
    step-up now carries the plan set from the server's own records.
- **Batch approval (D-9).** Only alike sets, never critical, all or nothing. Every operation is
  checked by the frozen trigger.
- **D-12 raises security.** An agent driving a person's CLI no longer counts as the person for
  production.
- **Round 2 adds no new power.** A rejection reason is stored as data, the approver is a
  pseudonym unless the reader holds `access.read`, and an approval after the grant ended is
  refused.
- **What the reviewer concluded** (REV-APR round 2): "Less work for the person, with no less
  security". Mutation checks kill the removal of each guard.
- **Lowering proposals were not applied** (D-20): OD-90, OD-91 and OD-93 stay with the owner.

---

## 5. Agent and MCP experience

- **Before** [OBSERVED]: 30 tools; 90 of 136 codes without remediation; no `whoami`; four failed
  plans to learn the bundle format; a denied plan was a success; the production half of the
  round-1 walkthrough was NOT EXECUTED.
- **After** (#82, #88, #91, #97 and #110, MIG round 2):
  - **Guidance.** A resolution and a remediation come with every refusal and operation. Denial
    details are given without breaking existence concealment.
  - **New tools and results.**
    - `migration_validate` returns the role aliases and the lint, and since MIG round 2 also
      flags an unknown alias.
    - A denied plan is a `PLAN_DENIED` error.
    - Operations carry `failure`, `approval`, `blockedBy`, `clientId` and `actor.agent`.
    - `plan_list` and `plan_explain` (with its findings) answer what a plan is and why it waits.
  - **Truthful annotations.** A contract test checks them: no write tool claims to be
    read-only, and `destructiveHint` is set only on `plan_apply`.
  - **Recovery and outages.** A degraded Control Store is a 503 outside a tool call.
  - **Count.** 39 tools are served, under the 220 000-character bound. APR round 2 removes
    `decisions` from the MCP tools to stay under it.
- **Round 2 (UXT-5)** [OBSERVED]: the whole promotion to production, including a human approval
  in the Web App, ran end to end through `/mcp` alone.
  - Of 16 round-1 findings: 10 fixed, 1 no longer applicable, 3 partly fixed, 2 not fixed.
  - New findings: 0 P0, 0 P1, 4 P2, 7 P3.
  - The P2s and their state:
    - N1 (unknown alias not flagged): fixed in MIG round 2 (#110).
    - N2 (no rejection reason): fixed in APR round 2 (#104).
    - N3 (identical queue cards): fixed in APR round 2 (#104).
    - N4 (applied bundles could not be promoted together): fixed in MIG round 2 (#110),
      D-MIG-6.
  - F13 (`schema_diff` shapes) and F14 (annotations): fixed in #97.
- **Never added:** no tool for writing SQL, approvals, break-glass, credentials or node changes.

---

## 6. UI and UX

### 6.1 Lifecycles and patterns

| Area | Before | After |
|---|---|---|
| Create/edit | four patterns | one header action and `ResourceSheet` (#81) |
| Detail pages | targets, infrastructure, plans, operations | plus people, service accounts, OAuth clients, access review, break-glass grants (#81, #87, #93) |
| Backend features without a Web entry | execution roles, repository lifecycle, memory limit, adoption, migration recovery, break-glass | all present (#93, #95) |
| Refusals | inconsistent | one pattern with the server's next step and remediation; a message for every error code (#95) |
| Message catalog | one 79 kB part of the entry | per-area chunks chosen by the matched route, each with a ceiling; a route-key guard (#90, #95) |
| Entry bundle | 293.5 kB of 308 | about 228 kB of 260 |

### 6.2 Round-1 findings: resolution after round 2

| Walkthrough | Round-1 findings, round-2 status [OBSERVED in round 2] | Round 2 built on |
|---|---|---|
| UXT-1 developer | 20: 10 fixed, 7 partly, 2 not fixed, 1 not retested | `53eceba3` |
| UXT-2 administrator | 20: 10 fixed, 6 partly, 2 not fixed, 2 not retested | `53eceba3` |
| UXT-3 security admin | 21: 11 fixed, 3 partly, 5 not fixed, 1 not retested, 1 unchanged by design | `694e65c9` |
| UXT-4 incident night | 13: 2 fixed, 3 partly, 8 not fixed (F1 was fixed by #95 after this run) | `694e65c9` |
| UXT-5 agent | 16: 10 fixed, 1 not applicable, 3 partly, 2 not fixed | `694e65c9` |

### 6.3 Round-2 findings and the fix wave

| Walkthrough | New P0 / P1 / P2 / P3 | Main new findings | Fix |
|---|---|---|---|
| UXT-1 | 0 / 0 / 5 / 6 | wrong "transient" guidance for `undefined_table`; "0 of 4 failed" over a failed check; project reads refused to a staging developer; no `down.sql` from the Web draft | failure kinds and next steps (MIG round 2, #110); counters per layer and `down.sql` authoring (WEB-1 round 2, #111); project reads: OD-87 |
| UXT-2 | 0 / **1** / 4 / 10 | **F-N1 (P1)**: a failed `target.register` ended `OUTCOME_UNKNOWN` and left the target stuck; "dated in the future"; a `.test` storage host refused without a reason; hidden table columns | F-N1 **fixed in #98** (root cause: a missing `CREATE` grant for the ledger owner; now refused before anything is recorded, and re-plannable); the others in #98 and WEB-1 round 2 |
| UXT-3 | 0 / 0 / 5 / 8 | N-1 the incident role that reads rows also writes schemas; N-2 a time-bound plan shows no end; N-3 unreadable removal plan; N-4 a person cannot see their own access end | N-2 to N-4 in ACC round 2 (#105); N-1 disclosed (ACC round 2), the role itself is OD-96 |
| UXT-4 | 0 / 0 / 6 / 9 | `BREAK_GLASS_GRANT_ENDED` not shown; approvers not told a grant ends; time-bound access invisible to its holder; shortest Web end 1 h vs 30 min; raw ids | #99 and BG-UI, ACC round 2 (#103, #105) |
| UXT-5 | 0 / 0 / 4 / 7 | see §5 | MIG and APR round 2 (#110, #104), #97 |

No authorization hole and no access leak was found in round 2. The fix wave (round 2 of ACC, BG,
BG-UI, APR, MIG, AGT, DBX, WEB-1) is merged for AGT, DBX and BG and reviewed **merge** for the
rest. No third walkthrough round on the final `main` has been run (§10.4).

---

## 7. Security and stability findings

### 7.1 SEC-01 to SEC-10 (all in #84)

| Id | Sev | Finding | State |
|---|---|---|---|
| SEC-01 | P2 | `SHOW`/`current_setting` returned secret settings; later also through a column alias of `pg_roles.rolconfig` | fixed; `verify.sql` profile unchanged ([OPEN: D-SEC-4]) |
| SEC-02 | P3 | "No MCP tool applies a node change" was not structural | fixed in the engine; consent side [OPEN: OD-81] |
| SEC-03 | P3 | Four eyes through one's own agent | [OPEN: OD-78] |
| SEC-04 | P3 | Registry re-authentication on the application clock | fixed |
| SEC-05 | P3 | Open redirect for auto-approved OAuth clients | fixed |
| SEC-06 | P3 | No HSTS | fixed ([OPEN: D-SEC-1]) |
| SEC-07 | P3 | Plaintext Control Store accepted silently | staged warning ([OPEN: D-SEC-3]); refusal default [OPEN: OD-82] |
| SEC-08 | P3 | Permissive defaults | documented; key lifetime [OPEN: OD-80] |
| SEC-09 | P3 | Targeted lockout | [OPEN: OD-79] |
| SEC-10 | P3 | `packages.apply_update` outside the production approval rule | fixed (`node.prod-apply-approval` v4) |

### 7.2 STB-01 to STB-19

| Id | Sev | Finding | State |
|---|---|---|---|
| STB-01 | P1 | Binding check without deadline or lease renewal wedged the worker | fixed (#83) |
| STB-02 | P1 | A once-claimed queued operation kept its lease; cancel answered 500 | fixed (#83) |
| STB-03, STB-04 | P2 | Audit chain lock held during a target read; opposite lock orders | fixed (#83) |
| STB-05 | P2 | Dispatch admission covered an allowlist | default-deny (#83); access kinds re-checked (D-25, #87); R-11 open |
| STB-06 | P2 | Break-glass ended between accept and dispatch still honored | fixed (#89) |
| STB-07, STB-10 | P2 | One operation at a time; unbounded refresh growth | ADR-0041 proposed, [OPEN: OD-83], [OPEN: OD-84] |
| STB-08 | P2 | Maintenance loop without deadline or renewal | renewal and overdue detection; abort and fast lane not built |
| STB-09 | P2 | Observability gaps | fixed |
| STB-11 to STB-14, 16, 17, 19 | P3 | version check, fenced steps, partial reconcile, reconcile audit, `EXDH` namespace, verification fence, lease release | fixed (#83) |
| STB-15 | P3 | Baseline crash window | fixed by reading; crash test NOT EXECUTED |
| STB-18 | P3 | Rotation during a migration of the same cluster | NOT PROVEN, not changed |

Found later and fixed:
- **#91:** two product bugs, `QUERY_TIMEOUT` and the `/mcp` 503.
- **#98:** a failed registration left a target stuck.
- **#99:** an approval was accepted after the plan's grant had ended (REV-BG R7-1).

Security-relevant review findings fixed before their merge:
- MIG P1-1 and P1-1b: lock risk hidden from a production approval.
- MIG P1-2 and PRE-1: row values exposed to `targets.read` holders; PRE-1 had existed since
  Wave 6.
- APR round 3 P2: the approver's e-mail was given to every reader of an operation.
- ACC R-1: a lapsed applier's queued access operation still ran.
- APR P1-1: a CLI authorization window was confirmed blind.
- BG F-1 and N-1: the concurrent-grant race and the webhook status that could crash the worker.
- AGT P1-1: `whoami` refused agents of people with scoped roles.
- WEB-2 F-1: the production build failed its budget.
- WEB-1 R3-1: `bun run boundaries` was red.
- REL P1-1, P1-2 and P1-A: a cancelled security cut, attribution by subject, and a four-part
  `Installation.version`.

---

## 8. Test evidence

### 8.1 Counts as reported

| Suite | Last reported |
|---|---|
| `apps/web` unit | 196 files / 2 781 (BG-UI round 2 on `main` + #99) |
| `test:e2e` (Chromium, PostgreSQL 17) | 10 files / 52 on every Web branch |
| `bun run test:integration` (CI-like, parallel) | 12/12 tasks, 2 371 tests (#91) |
| `apps/server` integration | 543–548 (#97, #99) |
| `packages/migrations-engine` integration | 24 files / 292 on PostgreSQL 16, 17, 18 |
| `packages/auth` integration | 161 |
| `tooling` unit | 291 (with `row-holds` 11) |
| `golden:history origin/main` | intact on every branch: 453 vectors unchanged, 21 frozen bundles byte-identical; MCP tool versions only appended (138 at #99, plus 6 per round-2 branch) |

### 8.2 CI on `main` [OBSERVED, `gh api …/actions/runs`, `…/jobs/…/logs`]

| `ci` push run | Result | Cause |
|---|---|---|
| #85, #84, #90 | success | — |
| #87, #89, #88 | **failure** | connection exhaustion on the shared test Control Store and the other isolation causes fixed in #91 |
| #91, #93 | success | — |
| #92 (`2612a881`) | **failure** | the DBX-CI race, fixed in #94 |
| #94 | success | — |
| #95 (`53eceba3`) | **failure** | `apps/web` `verify-checks.test.ts` "is read in linear time" (VC-015): 8.05 ms against an 8 ms wall-clock bound on the runner. Found by this report (the PR runs had been checked, not the `main` push run). Root cause (CI-ROOT, status.md): the test's growth ratio read measurement noise; fixed in the test only, fix #106 (`f8c5bcc5`) |
| #96, #97, #98 | success | — |
| #100 (`57e6f039`) | **failure** | `apps/server` `http-registry.int.test.ts`: three cases (health `degraded` instead of `healthy`, a missing `drift` finding, a paged list). Found by this report. Root cause (CI-ROOT, status.md): test isolation; the activity probe reads the whole shared server, and the test kit's locks waited in `pg_advisory_lock`. Fixed in tests and the test kit only; OD-101 opened on the health scope (decided as D-32). Fixed by #106 (`f8c5bcc5`). The `main` push runs after it (`494093fd`, `a791bf6e`, `9afc6cf0`) are green |
| #102, #99, #101 | success | — |

All pull requests had green `ci-ok` before their merge. The PR CI of #99 and #100 hung once in the
Go job on the fake-gateway deadlock from #96 (fixed in #102).

### 8.3 Tests made deterministic, and why

| Test | Cause | Fix |
|---|---|---|
| `http-performance` statistics | a cluster-wide `pg_stat_statements` reset by a concurrent suite | shared/exclusive advisory lock (#85) |
| same file, stale cancel | backend matched by application name only | filter by database and role (#85) |
| registry `observer_credential_missing` | a test committed an extra role membership on a shared server | one uncommitted transaction (#85) |
| diagnostics "samples twice…" | an ambiguous selector, then `pg_stat_statements` eviction at the server-wide maximum | select by summary (stricter); eviction handled (#85, #91) |
| `mcp-plans` tamper | a base64url tamper that was sometimes a no-op | flip a bit of the decoded bytes (`21197fe3`) |
| `53300 too many connections` | the product's per-role limit shared by every parallel test installation | per-call pools, test limits (#91) |
| `fingerprint` cfp1 | parallel suites change cluster roles between two reads | `withClusterGlobalsFrozen` (#91) |
| `probes` activity cap | the per-server cap counted another suite's sessions | assert on the test's own sessions (#91) |
| registry and diagnostics role tests | a shared role changed without the test-role lock | `withRolesHeld` (#94; 3/3 failed before, 0/3 after) |
| Go `TestAParkedStatementIsSettled` | a stopped agent's late claim took the next agent's job in the fake gateway | the gateway retires a stopped agent's connections (#96; 11 of 100 failed under load before, 0 after) |
| Go `TestManyCrashedJobsStillHello` (hang) | #96's connection-state hook took the gateway lock while a handler held it reading a reset body | separate lock, no I/O under the lock; regression test (#102) |

No test was skipped, disabled or weakened (each report says so; no review found a counterexample).

### 8.4 What was not executed

Nothing ran against a real host, `reos-01`, REOSA or any real target. Not exercised in a lab:
webhook delivery to a real receiver and the emergency stop. No walkthrough has run on the final
`main`.

---

## 9. Process

- **Sessions.** One orchestrating session. Each workstream had its own session, branch and
  container. The persona walkthroughs (five in round 1, five in round 2) ran without reading the
  discovery first. Independent review sessions did not write the change and changed no code.
- **Reviews.** Rounds per workstream:

  | Workstream | Rounds |
  |---|---|
  | REL | 2, plus addenda 2 and 3 |
  | SEC | 2 |
  | STAB | 1, plus REV-STAB-MCP503 |
  | AGT | 2, plus REV-AGT-R2 (2) |
  | WEB-2 | 1 |
  | WEB-BUNDLE | 2 |
  | WEB-1 | 6, plus REV-WEB-CATALOG-SPLIT (2) |
  | APR | 5 |
  | MIG | 8 |
  | ACC | 6 |
  | DBX | 3 |
  | BG | 11 |
  | BG-UI | 5 |

  A merge needed green CI, no open P0 or P1 and the PR checks (D-13).
- **Numbering registry** (status.md):

  | Range | Owner |
  |---|---|
  | OD-74–77 | break-glass |
  | OD-78–82 | security |
  | OD-83–85 | stability |
  | OD-86–89 | migration authoring |
  | OD-90–94 | approvals |
  | OD-95, OD-96 | access lifecycle |
  | OD-97 | approvals, round 2 |
  | OD-98 | migration authoring, round 2 |
  | OD-99 | database operations, round 2 |
  | OD-100 | DBX |
  | D-1 to D-16, D-25+ | orchestrator |
  | D-17 to D-19 | break-glass |
  | D-20 to D-24 | approvals |
  | D-MIG-n, D-SEC-n, AGT-n | their workstreams |

  OD-99 is reserved and unused: no question was opened under it.
- **Release train** (D-14 to D-16, #80, #100). Merges collect into pending releases per
  component. A release is cut daily, at once for `release: now` or `security`, or by hand, and
  `exponet-bot` writes the versions.
  - `exponetdb` counts in four parts, MAJOR.MAJORFEATURE.FEATURE.PATCH: `feat` raises FEATURE,
    `feat` with the label `major-feature` raises MAJORFEATURE, and fixes raise PATCH.
  - The label `major-feature` is set on #89. By the owner's decision of 2026-12-06 23:06 UTC,
    #87 is not a major feature.
  - [OBSERVED] `bun run release plan` on `main` at `9afc6cf0`, with labels read:
    - `exponetdb` 0.9.5.1 → **0.10.5.2**
    - `cli` 0.6.0 → **0.7.0**
    - `node-agent` 0.7.1 → **0.8.0**
    - `sdk` 1.0.0-alpha.1 → **1.0.0-alpha.2** (cut only by hand)

    #98 and #99 are both fixes; the orchestrator confirmed 0.10.5.2 for this state.
  - **Two releases** (orchestrator). Release 1 was planned after BG-UI, APR, ACC and CI-ROOT,
    and release 2 after MIG, WEB-1 and this report.
  - **Actions blocked** [OBSERVED, `gh api`, 2026-12-07 20:40 UTC]:
    - The `release` run 47899698310 for `f8c5bcc5` (#106) has been `queued` since 19:13:58 UTC
      with no job.
    - No `ci` push run exists for `f8c5bcc5`.
    - Every release is still a draft (`exponetdb@0.10.7.0`, `cli@0.7.0`, `node-agent@0.8.0`,
      `sdk@1.0.0-alpha.2`), and only the four base tags exist.
  - **The cause** (orchestrator, corrected). The stall coincides with a GitHub Actions
    disruption, as the owner's local session reported. A first diagnosis named a billing block,
    taken from a message on another repository's job. It was wrong and was withdrawn: the same
    message had appeared on a REOSA workflow at 15:39 UTC, while REOSA's CI and ExponetDB's CI
    kept running (ExponetDB's until 18:59 UTC).
  - **Consequence** (orchestrator).
    - `f8c5bcc5` can never get a `ci` push run, because `ci` has no manual trigger.
    - At the owner's request, a documentation-only row 4a (`docs/maturation-release-1-landing`,
      `f89fc852`, `status.md` only) lands before MIG. The `ci` push run of its merge is the
      release's CI gate (`RELEASE_REQUIRE_CI` stays on, so no untested release is cut).
    - Release 1 is rows 1 to 4, since 4a has no version effect. Release 2 is rows 5 to 7, as
      first planned.
    - Landing queue: `release/maturation-landing` at `0796dbce`.
  - **Actions running again** [OBSERVED]: for `f678764f` (#107), the `ci` push run 47919421522
    succeeded.
  - **The label released nothing.** The automatic `release` run that followed, 47923110704,
    succeeded but cut nothing: "no cut: no pending merge asks for an immediate release
    (`release: now`, `security`)".
    - The train honors `release: now` only on a merge counted for a component, that is, one
      that changes its version (`tooling/release/train.ts:448`, `p.counted.some(isUrgent)`).
    - #106 is a `test(testkit)` merge, so its label released nothing. Putting the label there
      was the orchestrating session's mistake, not a train defect (incident 12).
    - The behavior is now documented in `12-operations/versioning.md` §4, under the trigger
      table.
  - **Release 1 is cut by hand:** the owner's local session runs workflow `release`, command
    `cut`, components `exponetdb,cli,node-agent`, with a dry run first.
  - **Release 2:** `release: now` moves to row 6 (WEB-1, a `feat`). This report, row 7, is a
    `docs` merge, carries no label, and merges after the release-2 cut, with its tags filled
    in. Landing queue: `release/maturation-landing` at `5403a071`.
  - **Release 1 published** [OBSERVED, `gh api`].
    - The manual cut was dispatched by the owner's local session.
    - The release commit is `f335113d` ("chore(release): exponetdb@0.10.7.0, cli@0.7.0,
      node-agent@0.8.0 [skip ci]"), authored by `exponet-bot`, with a signature GitHub
      verifies. Its parent is `f678764f`.
    - The tags `exponetdb@0.10.7.0`, `cli@0.7.0` and `node-agent@0.8.0` point to that commit.
      Their releases were published from 21:32:04 to 21:32:07 UTC.
    - `apps/server/version.json` reads `0.10.7.0`.
    - `sdk@1.0.0-alpha.2` stays a draft, because the SDK is cut only by hand.
  - **Release 1 deployed** by the owner's local session. Record [`2026-12-07-reos-01-exponetdb-0.10.7.0.md`](../../12-operations/deployments/2026-12-07-reos-01-exponetdb-0.10.7.0.md), merged as #108
    (`87c18206`); the node agent section was added by #109 (`ddab23ea`). Quoted from the record:
    - "Running on `exponetdb@0.10.7.0` (release commit `f335113d`)". Measured from 21:39 UTC
      (Control Store backup) to 21:44 UTC. The image tag is `sha256-99d314fe…`.
    - A Control Store backup was taken before the migration, copied off the host, and restored
      once into a throwaway container.
    - The migration step at 21:41:29 UTC applied nine bundles, "each verification `passed`";
      afterwards `control-store status` is `current`, 61 of 61 applied.
    - `keyring status`: no key missing or mismatched. `audit verify`: `ok`, events 1 to 43881.
    - REOSA staging was read healthy, and a probe plan was created and withdrawn with nothing
      applied. "No write, plan or apply on REOSA production; no break-glass; no change to a
      managed target."
    - Downtime: serve was down "about 20 s, not measured by an outside probe".
    - Node agent 0.8.0 on `reos-db-01` since 22:08 UTC: built from the tag, checksums checked,
      the 0.7.1 binaries kept for a rollback. PostgreSQL was not restarted.
    - Rollback: "starting `f7e630c4` again is no rollback". The rollback is RB-10 with the dump.
  - **Not verified, or still open, in the record:**
    - `GET /api/v1/installation` was not read (it needs a signed-in session).
    - The worker's stop grace period is still 30 s, not the 130 s of VC-043: Coolify does not
      pass `--stop-timeout`.
    - The roles still start without `--liftoff-only`.
    - Off-host audit export is still open.
  - The record dates the GitHub Actions incident at 19:29 UTC. The first stalled run observed
    here (the `release` run for `f8c5bcc5`) was queued at 19:13:58 UTC.
  - **Release 2 published** [OBSERVED, `gh api` tags, commits, releases and runs]:
    - The `ci` push run 47946660842 on `ac6fab9d` (the merge of #111) succeeded (completed
      2026-12-08 00:03:36 UTC).
    - The release commit is `8cf7c751` ("chore(release): exponetdb@0.10.9.0 [skip ci]"),
      authored by `exponet-bot`, with a signature GitHub verifies. Its parent is `ac6fab9d`. Its
      message: "Cut by the release train (immediate): immediate release asked for by #111",
      "exponetdb 0.10.7.0 -> 0.10.9.0 (feature, 2 changes)".
    - It changed only `Dockerfile`, `apps/server/CHANGELOG.md` and `apps/server/version.json`,
      which reads `0.10.9.0`. The tag `exponetdb@0.10.9.0` points to it; its release was
      published at 00:04:21 UTC.
    - `cli@0.8.0` is still a **draft**. `release: now` counts per component: the train cuts a
      component only when one of its own counted pending merges carries the label
      (`tooling/release/train.ts`, `due` filter), and #111's label counted for `exponetdb` only.
      The CLI is cut by the daily schedule at 04:17 UTC (`release.yml`; `RELEASE_HOLD` is
      false, orchestrator) or by hand by the owner's local session. It is not published.
    - `sdk@1.0.0-alpha.2` stays a draft (cut only by hand).
  - **Release 2 deployed** by the owner's local session. Record
    `exponetdb-docs/12-operations/deployments/2026-12-08-reos-01-exponetdb-0.10.9.0.md` (#112) (open when this report was written; cited as a path, not
    a link). Quoted from the record:
    - "Running on `exponetdb@0.10.9.0` (release commit `8cf7c751`)". Measured "from 00:06 UTC
      (Control Store backup) to 00:09 UTC". The image tag is `sha256-0612121e…`.
    - No Control Store bundle: `control-store status` `current`, 61 of 61 applied, `pending`
      empty; the migration step at 00:07:44 UTC ran with `applied` empty.
    - A Control Store backup was taken before the deploy, copied off the host, and restored once
      into a throwaway container.
    - `keyring status`: `missing` and `mismatched` empty. `audit verify`: `ok`, events 1 to
      44035.
    - REOSA staging was read healthy, and a probe plan was created and withdrawn with nothing
      applied. "No write, plan or apply on REOSA production; no break-glass; no change to a
      managed target."
    - Downtime: serve "about 15 to 20 s, not measured by an outside probe". Nothing changed on
      `reos-db-01`; the node agent stays 0.8.0.
    - Rollback anchor: "No Control Store bundle changed, so `0.10.7.0` runs on this store".
  - **Not verified, or still open, in that record:** `GET /api/v1/installation` and
    `/installation/health` (they need a signed-in session); the worker's stop grace period is
    still 30 s, not 130 s; off-host audit export is still open.
- **Landing (from 2026-12-07).** The owner's local session opens and merges the remaining pull
  requests from the landing queue `exponetdb-docs/14-roadmap/maturation/landing/READY.md`. The
  queue is on the branch `release/maturation-landing`, which is never merged. A row is merged
  only when the head of its pull request equals the verified head listed in the queue. This
  report is row 7, the last one, without a label (§9, release train).
- **Pull requests.** Attribution footers are forbidden (owner, 2026-12-05). The session's GitHub
  connection appends one to everything it posts, so the owner opens each pull request from a
  prefilled link. Review, CI and merge stay with the session, and sessions post nothing to
  GitHub.
- **Owner setup done:** merge settings, `exponet-bot`, environment `release`, base tags,
  `RELEASE_TRAIN=on`, ruleset `main` active, footers removed from #79 to #84.
- **Incidents and corrections, recorded as they happened:**
  1. The Go test-gateway deadlock came in with #96 and hung CI's Go job on #99 and #100; #102
     fixed it.
  2. Two sessions stopped on the weekly usage limit at 23:00 UTC and were restarted
     (orchestrator).
  3. The orchestrator's commit `7f7b3ad6` changed the ruleset file without its test. CI on #101
     caught it, and `f1e86e50` fixed it.
  4. One review merge commit on `feat/maturation-review-bgui` was authored "Claude". It was kept
     out of `main`; only the review file was taken over (orchestrator).
  5. 26 finished sessions were archived at the owner's request (2026-12-06 23:15 UTC).
  6. One local verification ran on the wrong checkout, because a failed `rev-parse` skipped the
     checkout. The test count gave it away and it was rerun (orchestrator).
  7. One verification was invalidated when the checkout was switched under a running suite. It
     was rerun in a dedicated worktree with head checks (orchestrator).
  8. One session was created with a guessed commit id and a placeholder prompt. It failed at
     start, was archived and was recreated (orchestrator).
  9. The PR integration regression of #88: a fallback widened two project reads, and CI caught
     it before the merge (MIG report).
  10. This report's earlier versions relied on `status.md` where it lagged the review files; the
      points are corrected (§11.3).
  11. GitHub Actions stopped starting jobs at 19:13 UTC on 2026-12-07, during a GitHub Actions
      disruption. A first diagnosis named a billing block and was withdrawn after the same
      message turned up on a REOSA job that ran at 15:39 UTC while CI kept running. At the
      owner's request, release 1 got a documentation-only row 4a as its CI gate (§9, release
      train) (orchestrator).
  12. The orchestrating session put `release: now` on #106, a `test` merge. The train counts
      that label only on a merge that changes a version, so the automatic run after #107's
      green CI cut nothing. Release 1 is cut by hand, the label moves to WEB-1 (a `feat`), and
      `versioning.md` §4 now states the rule. This was the orchestrator's mistake, not a train
      defect.

---

## 10. Open items

### 10.1 Owner decisions: provisional decisions of the initiative

All are in [`decisions.md`](./decisions.md) on `main`, except where the table says otherwise.

| Ids | Topic | Most important |
|---|---|---|
| D-1 to D-6 | break-glass: never silent, degraded mode, no veto window, never overrides approvals, numeric defaults, agents excluded | **D-2** |
| D-7 to D-12 | one-step self-approval, windows, batch, declared nonprod tier for node changes, flat cooling, unattended CLI | **D-12**, D-8 caps |
| D-13 to D-16 | process and release train (D-14 and D-16 amended by #100) | — |
| D-17 to D-19 | break-glass defaults, webhook endpoints, connection plans | D-19 |
| D-20 | lowering proposals go to the owner | — |
| D-25 | access kinds re-checked at dispatch | — |
| D-SEC-1 to D-SEC-5 | HSTS, `node.inspect`, transport staging, verify profile, `pg_settings` refused | D-SEC-5 |
| D-MIG-1 to D-MIG-5 | lint semantics, project reads, discard, failure facts, verify details | D-MIG-2, D-MIG-3 |
| D-MIG-6 to D-MIG-8 | ordered promotion of applied bundles, `ADD COLUMN` lock detail, a denied plan releases its key | `main` (#110) |
| AGT-1 to AGT-7 | agent tool decisions | **AGT-7**; AGT-1 to AGT-6 only in the AGT report |
| D-26 to D-32 | OD-87, OD-94, OD-96, OD-97, OD-98, OD-100, OD-101, decided by the orchestrating session under the owner's delegation of 2026-12-07 (§10.2) | all seven are in `decisions.md` on this branch; OD-87 and OD-98 are marked decided in `open-decisions.md` after #110 brought their MIG entries to `main` |

### 10.2 Owner decisions: open decisions written or touched by the initiative

| OD | Topic | Where | State |
|---|---|---|---|
| OD-74 to OD-77 | break-glass: degraded channel, co-sign or veto, overridable set, numeric defaults | `main` | open; provisional D-2 to D-5 built |
| OD-78 to OD-82 | four eyes through one's own agent, lockout, key lifetime, node scopes at consent, Control Store TLS refusal | `main` | open; nothing built beyond the staged parts |
| OD-83, OD-84 | worker lanes, refresh retention (ADR-0041 proposed) | `main` | open |
| OD-85 | dispatch re-check of access kinds | `main` | option (a) built (D-25); R-11 open |
| OD-86 | verify-check details are target data | `main` | built as D-MIG-5 |
| OD-87 | promotion stream for a person bound to one target | `main` (#110) | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-26): (b), the stream filtered to the targets the caller reads; environments without a visible target read as having none, without a count. Follow-up |
| OD-90 to OD-93 | class calibrations, credential submission confirmation, second typed path | `main` | proposals, nothing built |
| OD-94 | "Plan this again" after a failure | `main` | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-27): yes; same content against the current state, D-7 and D-8 apply, an approval never carries over. Follow-up |
| OD-95 | time-bound access defaults | `main` | defaults taken |
| OD-96 | an incident role that reads rows and nothing more | `main` (#105) | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-28): (a), a built-in `data_reader` role (targets, schema, diagnostics and data reads) in an additive bundle, offered by the incident preset; (b) with the disclosure until it ships. Follow-up |
| OD-97 | the requester's name on the approval queue for approvers without `access.read` | `main` (#104) | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-29): (a), as built; the display name, never an e-mail |
| OD-98 | lock risk of a metadata-only `ADD COLUMN` on production | `main` (#110) | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-30): (a), as built; `high` with an approval |
| OD-99 | reserved for database operations round 2 | — | reserved and unused: no question was opened under it |
| OD-100 | worker self-rotation of ExponetDB's own password | `main` | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-31): (a), as built; (b) declined for V1 (C-4) |
| OD-101 | health check scope on a shared server | `main` (#106) | decided 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 (orchestrator) (D-32): (b), session-based findings judged on the target's own database, connections and horizon-holding sessions stay server-scoped, `datname` in the session notes; (a) with the scope named until then. Follow-up |
| OD-4-storage (pre-existing) | backup storage | `main` | **open; blocks the full G9 acceptance** |
| OD-21, OD-41, OD-68 (pre-existing) | e-mail channel, connection details, memory limit of agent reads | `main` | open; OD-21 no longer blocks break-glass; every cluster needs its memory limit declared |

### 10.3 Follow-ups (not done)

- **Tests and CI:**
  - `http-performance.int` robustness: the `pg_stat_statements` reset should happen inside the
    lock, and long-lived development containers keep the default maximum of 5 000 entries
    (REV-MIG round 8 reproduced failures 2 of 5).
  - The two `main` failures of §8.2 (the VC-015 wall-clock bound and the `http-registry`
    cases on #100): root causes found and fixed in tests by CI-ROOT (REV-CIR: merge), #106.
  - `tooling/dev/cloud-session.sh` leaves exited test containers after a restart. #101 made
    test containers restart; verify it once more.
- **Break-glass:**
  - The row-hold check covers only the break-glass and notification writers. Identity-referencing
    tables outside them are not checked, and quoted or spaced table names escape the heuristic.
  - The grant detail's acknowledgements carry no label.
  - REV-BGUI R5-1 (a wording nit).
  - Co-sign or veto (OD-75), out-of-band declaration, an active-grant summary for non-owners, a
    CI e2e test.
- **MCP:** REV-STAB-MCP503 P3-1 to P3-4 (two retry intervals, no JSON-RPC id, batch status, the
  metric label).
- **Access:**
  - R-11: re-run the access engine's rules at dispatch.
  - R-14: head-of-line blocking in the expiry sweep.
  - `meaningfulText` for the other reason fields.
- **Approvals:** P9 ordered plan sets; the R2-P3-4 tamper test; an unattended check for inline
  production actions.
- **Migrations:**
  - The REV-MIG P3 notes: R5-1 (the evidence order source, since fixed to the live ledger), R7-1
    and R7-2 (fixed in round 8), and the known limits of an applied but unverified evidence
    ledger.
  - Discarded bundles in the promotion stream; `REFERENCES` locks.
- **Stability:** STB-18; a per-task abort; a fast lane; real admission in the test `drive()`
  helpers; the STB-15 crash test.
- **Web:**
  - REV-WEB1 R6-1 (P3): a rollback plan from a server older than MIG's `d130cb89` reads "Not
    declared" instead of "not known". There is no practical version skew, since serve and the
    Web App ship in one image.
  - One page frame, breadcrumbs with names, list search.
  - A plan page without its break-glass block when only that chunk fails.
  - Lower the entry budget to the measured size plus 15 % now that the branches have landed.
- **Release:** the node agent archive on its release.

### 10.3a The next work package (from the decisions of 2026-12-07)

- OD-87 (D-26): a promotion stream filtered to the targets the caller reads.
- OD-94 (D-27): "Plan this again" after a failed or expired approved operation.
- OD-96 (D-28): the built-in `data_reader` role, in an additive bundle, offered by the incident
  preset.
- OD-101 (D-32): health findings for sessions judged on the target's own database, with
  `datname` in the session notes.
- The follow-ups of §10.3.

### 10.4 Walkthroughs

Round 2 of all five walkthroughs is done. A run on the final `main` (after #111),
has not been planned yet. It is recommended (§11.1).

### 10.5 Deployment and release (owner)

- **Deployment is the owner's.** Merging never deploys (D-13). The initiative's sessions touched no
  real host, and used no ExponetDB, Coolify, Supabase or REOSA connector. The owner's local
  session deployed release 1: `exponetdb` 0.10.7.0 on `reos-01` and node agent 0.8.0 on
  `reos-db-01`, as recorded in [`2026-12-07-reos-01-exponetdb-0.10.7.0.md`](../../12-operations/deployments/2026-12-07-reos-01-exponetdb-0.10.7.0.md) (§9, release train). It deployed release 2 (`exponetdb` 0.10.9.0) on `reos-01` on 2026-12-08, as recorded in `exponetdb-docs/12-operations/deployments/2026-12-08-reos-01-exponetdb-0.10.9.0.md` (#112).
- **Owner follow-ups from the release-1 rollout record:**
  - Give the worker its 130 s stop grace period. Coolify does not pass `--stop-timeout 130`, so
    `StopTimeout` stays 30 s, against VC-043 and `upgrades.md` §1.1, step 4.
  - Start the roles with `--liftoff-only`.
  - Read `GET /api/v1/installation` once with a signed-in session.
  - Off-host audit export (open since the first rollout).
- **Two cuts:**
  - Set `RELEASE_HOLD=false` before each cut.
  - **Release 1:** a manual cut by the owner's local session (workflow `release`, `cut`,
    `exponetdb,cli,node-agent`, dry run first). The owner's local session deploys it on
    `reos-01`.
  - **Release 2:** cut automatically by the green `ci` push run of the WEB-1 merge, which
    carries `release: now`: `exponetdb@0.10.9.0` only; `cli@0.8.0` waits for the daily cut or a
    cut by hand.
  - This report merges after that cut, without a label.
  - The SDK is cut only by hand.
- **For the next deploy:**
  - serve and worker must run one build (STB-16).
  - `EXPONETDB_CONTROL_STORE_TLS=disable` removes the transport warning on a private network,
    and is needed before an OD-82 refusal default ships.
  - With no webhook channel, every break-glass activation is degraded (D-2).
  - Every cluster needs a declared memory limit for agent data reads (OD-68).
  - A newly registered database needs the cluster bootstrap SQL's `CREATE` grant for the ledger
    owner, or registration is refused (#98).

---

## 11. Risks and recommendations

### 11.1 Prioritized

| Prio | Risk | Recommendation |
|---|---|---|
| P0 | None known: no review left a P0 open, and no walkthrough found one. | — |
| P1 | **Five branches still to land.** Each merges `main` once more, and the MCP tool versions, the bundle `dependsOn` chain (APR's bundle now depends on BG's last one) and the replay transcripts must be re-pinned at each step. A slip breaks `golden:history` or the Control Store upgrade. | Keep the order (BG-UI, APR, ACC, MIG, WEB-1). Before each merge, run `golden:history origin/main`, `registry-schema.int` and the web build with budgets. |
| P2 | GitHub Actions stalled from 19:13 to about 21:10 UTC on 2026-12-07, during a GitHub Actions disruption. The merge of #106 has no `ci` push run of its own; its code was tested by the green run of #107 on top of it. | Watch the `main` push runs after each merge, not only the PR runs. |
| P1 | **The release cut is automatic on the last merge.** A red `main` (§8.2 shows four red push runs in two days) blocks or delays the cut, and the release train's automatic cut has run once (`exponetdb@0.10.9.0`); its label rule is per component, so `cli@0.8.0` was left as a draft. | Set `RELEASE_HOLD=false` only after the last branch is green on `main`; check the draft notes before the final merge. |
| P2 | Release 2 (`exponetdb` 0.10.9.0) runs on `reos-01` since 2026-12-08 (record #112); several provisional decisions are live behavior now. The worker's stop grace period stays 30 s, so a redeploy during a running step cuts it, and the step is reconciled after the restart. | Owner check of §10.1. Set the worker's stop timeout to 130 s (VC-043). |
| P2 | The incident role that reads rows also writes schemas on production. | Decide OD-96. |
| P2 | Some fixes after the last review were checked only by the orchestrator: STAB and WEB-2 (single-round reviews), the CI isolation and the test races, the BG-UI/DBX combination. | A short independent delta review before the deploy. |
| P2 | Two `main` failures found by this report (§8.2) were test-isolation and measurement causes, fixed in tests by #106. | Watch the `main` push runs after each merge, not only the PR runs. |
| P2 | Break-glass external notification is webhook-only. | Configure a webhook channel, or keep degraded mode deliberately (D-2). |
| P3 | Local environments diverge from CI (the Playwright build mapping, the proxy blocking `docker build`, Docker daemons stopping). | Keep the test-isolation rules of `local-development.md` §5a. |
| P3 | No walkthrough has run on the final product. | A short third round after the last merge. |

### 11.2 Outside the initiative, noted by its discovery

The implementation-truth discovery observed that the G5 waiver of items 2 and 4 ("before a node
agent is installed on, or enrolled for, any real host") has expired: node agent 0.7.x runs on
`reos-db-01`. The initiative did not act on it; it is the owner's gate.

### 11.3 Where the sources disagree

- **CI for #100.** `status.md` says "CI green after one re-run of the Go job". That holds for the
  PR's CI. The `ci` **push run on `main`** at `57e6f039` failed in the PostgreSQL integration
  job (`http-registry.int`, three cases). The orchestrator confirmed it had checked the PR runs only; CI-ROOT now investigates both `main` failures.
- **CI for #95.** `status.md` names a Go timeout on #95. The `main` push run at `53eceba3` failed
  in the TypeScript job on a timing bound (VC-015, 8.05 ms against 8).
- **Version.** The orchestrator quoted `exponetdb` → 0.10.5.1. `release plan` on `9afc6cf0`
  gives 0.10.5.2, because #99 is a `fix` that landed after that figure.
- **WEB-1 report.** WEB-1's first part merged as #95 and its second round as #111. Its report
  (`reports/WEB-1.md`) has not been updated for review rounds 3 to 6; the review file has them.
- **Range unclear.** The orchestrator lists the REV-ACC rounds of this period as "r5–r6";
  `main` holds both.
- **OD-99** is reserved in the numbering registry and unused (confirmed by the orchestrator).
- **Corrected since earlier versions:**
  - OD-74 to OD-77 are now in `open-decisions.md`.
  - `decisions.md` on `main` now holds everything except AGT-1 to AGT-6.
  - The review files are on `main` (#101). The latest rounds of REV-BGUI, REV-APR, REV-WEB1
    (`266a01a0`) and REV-MIG (`9036b7d5`), and REV-CIR (`29ad86be`, until now on no path to
    `main`), are copied into this branch file by file, never by merging a review branch.

---

## 12. Sources

- `main` at `9afc6cf0`:
  - [`README.md`](./README.md), [`status.md`](./status.md), [`decisions.md`](./decisions.md)
  - [`discovery/`](./discovery/), [`reports/`](./reports/), [`reviews/`](./reviews/)
  - [`walkthroughs/`](./walkthroughs/) and [`walkthroughs/round-2/`](./walkthroughs/round-2/)
  - `00-product/open-decisions.md`
- `status.md` on `origin/xolo/eloquent-archimedes-17t124` at `27851753`.
- The branches of the landing queue and their reports (merged since as #103, #104, #105, #110 and #111):
  - `feat/maturation-break-glass-ui` at `73d4011e`
  - `feat/maturation-approvals` at `38682e66`
  - `feat/maturation-access-lifecycle` at `c9494a05`
  - `feat/maturation-migration-authoring` at `d130cb89`
  - `feat/maturation-web-lifecycle` at `e6de2e63`
- The latest review rounds on `feat/maturation-review-bgui` (`fc8030bb`), `-apr` (`cbd9e61f`)
  and `-mig` (`9036b7d5`).
- Pull requests #78 to #102, with their bodies and check runs; `main`'s workflow runs and the
  failed job logs; tags and draft releases; `bun run release plan` on `9afc6cf0` with a read
  token. All were read only; nothing was posted.
- The orchestrating session's messages of 2026-12-06 and 2026-12-07 (marked "(orchestrator)").
