# Final report of the engineering maturation initiative

| | |
|---|---|
| Initiative | Engineering, product-maturation and hardening mandate of the owner, 2026-12-05 ([README](./README.md)) |
| Period | 2026-12-05 to 2026-12-06 (several parallel sessions) |
| Baseline | `main` at `f7e630c4` (`davdxpx/ExponetDB#78`) |
| State described | **2026-12-06, 19:00 UTC**: `main` at `694e65c9` (#93), CI `ci` push run green |
| Version | second version (first version `a4dfc12a` described the state of the morning of 2026-12-06) |
| Accepts | **nothing**. No gate (G7 to G10 or any other) is passed by this initiative or this report; every gate stays the owner's |

Labels used below, as in the initiative [README](./README.md): **IMPLEMENTED**, **TESTED LOCALLY**
(run in a session's cloud container, against real PostgreSQL where named), **CI GREEN** (GitHub
Actions), **INDEPENDENTLY REVIEWED** (a separate adversarial review session), **MERGED**,
**NOT EXECUTED**, **PLANNED**. Statement marks follow CLAUDE.md: [OBSERVED], [DECIDED],
[PLANNED], [OPEN: OD-n]. A provisional decision of the initiative is written [OPEN: D-n]
because it waits for the owner's check. Where sources disagree, the report says so (§11.3).
Statements taken only from the orchestrating session's message and not checked against a
primary source are marked "(orchestrator)".

---

## 1. Summary for the owner

**What changed in the product.** The initiative turned the findings of seven discovery reports
and five persona walkthroughs into sixteen workstreams, then ran a second walkthrough round on
the merged product. On `main` now:

- **Break-glass v2** (#89, #93): usable on a real installation without a mail server, in an
  acknowledged degraded mode capped at 30 minutes and 3 uses; revocable by the holder, an owner
  or admin, or an emergency stop; ended automatically when the person is disabled, erased,
  loses the owner role or goes through an account recovery; expiry and revocation stop work not
  yet started; each use needs a fresh proof; agents can never activate or use a grant;
  in-product notification atomic with the grant, plus signed webhooks with retries; full Web App
  and CLI flow. The round-2 incident walkthrough ran it end to end in the Web App and the CLI.
- **Approvals with less work, not less security** (#86): apply and self-approve in one step;
  one proof for a reviewed set of up to 25 own plans; batch approval of up to 25 alike
  operations; every plan says what it will ask for up front; a person's CLI without a proof of
  presence no longer counts as the person for production writes.
- **Agents can see why and what next** (#82, #88): a resolution class and a remediation on all
  error codes; nine new MCP tools; the round-2 agent walkthrough completed the whole promotion to
  production including the human approval through `/mcp` alone.
- **Access lifecycle** (#87): time-bound and incident role bindings, an access review, audit
  that names who got what and who applied it.
- **Migration authoring** (#88): readable lint and lock facts, explained failures without row
  values, discard of a dead bundle, project reads for a person bound to staging.
- **Database and node operations** (#92): enrollment failures with a reason, password rotation
  of ExponetDB's own roles without an outage and without a terminal, PostgreSQL settings and
  roles on target pages.
- **Security** (#84): settings secrets out of data reads (SEC-01, the only P2), node changes
  refused to MCP by the engine, HSTS, no open redirect, Control Store transport warnings.
- **Stability** (#83, #91): a bad operation can no longer wedge the worker (two P1); audit and
  lock order fixed; dispatch admission default-deny; a product bug found by CI fixed (a data
  read past its deadline was reported as canceled; `/mcp` answered a degraded Control Store with
  500 instead of 503).
- **Web App** (#81, #90 on `main`; WEB-1 pending): one create pattern, detail pages, typed
  erasure, the message catalog loaded beside the page (entry 293.5 → about 218 kB).
- **Process**: green CI on `main`, a bundled release train, pull-request checks, a browser
  walkthrough lab, and deterministic fixes for eight flaky or racing tests.

**Merged into `main`** [OBSERVED, `gh api …/pulls`]: #79, #80, #81, #82, #83, #84, #85, #86,
#87, #88, #89, #90, #91, #92, #93 (fifteen pull requests; table in §2.0).

**Pending, waiting for the owner to open the pull request** (status.md): **WEB-1**
(`feat/maturation-web-lifecycle` at `dc5c2727`; review: merge) and **DBX-CI**
(`feat/maturation-db-operations` at `7ce00e01`; a test race, checked by the orchestrator).

**Still open in the product** (round 2, §6.3): no P0 and no new P1. One round-1 P1 is still
open on `main`: the Web App cannot plan a migration from a SQL draft (UXT-4 F1); its fix is in
WEB-1. Round 2 found 15 new P2 and 24 new P3 in three walkthroughs; a fix wave has started.

**What needs the owner** (details in §10):

1. Open the pull requests for WEB-1 and DBX-CI from the links given.
2. Check the provisional decisions (§10.1): D-1 to D-20, D-25, D-SEC-1 to D-SEC-5, D-MIG-1 to
   D-MIG-5, AGT-1 to AGT-7 (D-2 degraded break-glass and D-12 CLI step-up matter most).
3. Decide the open decisions written by the initiative (§10.2): OD-74 to OD-86, OD-90 to OD-95,
   OD-100.
4. Deploy, when wanted: **nothing was deployed**; `reos-01` and every real target were
   untouched. No release has been cut yet; four draft releases are pending (§9).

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
| #89 | `b0ca5516` | BG | feat(break-glass): usable, loud and short-lived emergency access with revocation and review |
| #90 | `dd550766` | WEB-BUNDLE | perf(web): load the message catalog beside the page, not in the entry |
| #91 | `3af71b60` | DATA-READ, CI-ISO | fix(diagnostics,ci): a read past its deadline is QUERY_TIMEOUT; tests isolated on shared CI servers |
| #92 | `2612a881` | DBX | feat(nodes,registry): enrollment reasons, credential rotation without outage, settings and roles |
| #93 | `694e65c9` | BG-UI | feat(web,cli): break-glass activation, banner, grants, review and notifications |
| — | pending | WEB-1 | `feat/maturation-web-lifecycle` at `dc5c2727` |
| — | pending | DBX-CI | `feat/maturation-db-operations` at `7ce00e01` |

Each workstream below has four separate status columns. "Tested" names what was run, where,
and the counts the workstream reported; nothing was re-run by this report's author. "Reviewed"
names the independent review rounds and the last verdict.

### 2.1 CI: green CI on `main`

**Goal.** `main` was red in four CI jobs at the baseline (quickstart lab, govulncheck, a
TypeScript test of VC-056, the pgBackRest lab).

**Built.** The VC-056 cast regression fixed (`745f954d`); pgBackRest, Go 1.26.11 and dependency
advisories updated. The quickstart failure bisected on CI history to the OD-68 (b) memory-limit
rule; new CLI command `exponetdb cluster declare-memory-limit`, lab targets with a real cgroup
limit, quickstart document and test updated ([CI report](./reports/CI.md)).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | quickstart lab 21/21 (20/21 before, reproduced); CLI unit 234; CI on #79 green in every job | orchestrator only | **#79** `ba7e293b` |

### 2.2 LAB: browser walkthrough lab

**Built.** `tooling/dev/walkthrough/` (up, down, seed, walk, token, MCP helper, passkey and TOTP
sign-in), four people, two lab targets; nothing contacts a real host ([LAB report](./reports/LAB.md)).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | two cold starts (about 2 min 45 s), 60/60 pages for four people, REST and MCP calls; used by every later walkthrough and by several reviewers | orchestrator only | in **#79** |

**Not done.** The lab seeds no backup repository (REV-WEB1 P2-6 stays NOT PROVEN); DBX added
the agent PKI and gateway to `dev up`.

### 2.3 REL: release train and pull-request process

**Built.** Components `exponetdb`, `cli`, `node-agent`, `sdk`; drafts always visible; daily cut,
`release: now`/`security` at once, manual cut, hold; versions and changelogs written by
`exponet-bot`; `PR checks` (labels, title, sections, provenance, frozen history, constitution
exception line); 74 labels; issue forms; `ci-ok`; a proposed ruleset ([REL report](./reports/REL.md)).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | `tooling` vitest 280 (end to end against a throwaway git repository and an in-memory GitHub); actionlint with shellcheck; on GitHub: drafts and `release` workflow runs green | REV-REL: 2 rounds; round 1 "merge after fixes" (P1-1 a cancelled security cut, P1-2 merge attribution by subject), addendum **merge** | **#80** `05996307` |

**Not done.** No release has been cut yet (§9); attaching the node agent archive is manual
[PLANNED]; REOSA's train could not be read, so the comparison rests on the brief.

### 2.4 SEC: security findings SEC-01 to SEC-10

**Built.** See §7.1; OD-78 to OD-82 and D-SEC-1 to D-SEC-5.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| SEC-01, 02, 04, 05, 06, 07, 10; SEC-03, 08, 09 as open decisions and documentation | each regression test run without the fix (fails) and with it (passes); real PostgreSQL 16, 17, 18: `settings-leak.int` 306, diagnostics integration 526, postgres unit 1 619; CI on #84 green | REV-SEC: 2 rounds; round 1 "merge after fixes" (R-01 P2 alias bypass of SEC-01, R-02 P2 a test that could not fail), re-review **merge** | **#84** `52b32b0d` (rule `node.prod-apply-approval` v4) |

### 2.5 STAB: engine stability findings STB-01 to STB-19

**Built.** See §7.2. Leases renewed, a 30 s binding-check deadline, failed starts recorded and
bounded (five attempts, then `failed`/`not_started`, never re-executed); audit last and one lock
order; dispatch admission default-deny; gauges and runbook RB-18; ADR-0041 (proposed).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| STB-01–05, 08, 09, 11–17, 19; STB-07, STB-10 as ADR-0041; STB-06 in BG; STB-18 not proven | real PostgreSQL 17 (targets 16/18): operations integration 63, audit 50, migrations-engine 263; each regression test fails before its fix | REV-STAB: 1 round, "merge after fixes", no P0/P1; fixes checked by the orchestrator, **no second independent round** | **#83** `5a49f2b5` |

### 2.6 DATA-READ and CI-ISO (merged in #91)

**Goal.** CI on #87 to #89 failed in ways that pointed at shared test servers; one failure was a
product bug.

**Built.** (1) **Product bug**: a data read stopped by the worker at its own deadline was
answered `QUERY_CANCELED`; now `QUERY_TIMEOUT` unless a cancel was requested (ADR-0028 §6).
(2) **Product bug**: `/mcp` answered a degraded Control Store with a generic 500; outside a
tool's use case it is now 503 `CONTROL_PLANE_DEGRADED` with `Retry-After`; inside a tool call
it stays a tool error. (3) Test isolation for four more root causes on the shared servers: the
Control Store role connection limit, the cluster-globals race of the fingerprint test,
`pg_stat_statements` eviction, and the activity cap of the whole server. Rules in
`12-operations/local-development.md` §5a (STAB report on `main`).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | `data-read-lane.int` 30/30; diagnostics integration 527; server integration 480; a full CI-like parallel `test:integration` 12/12 tasks, 2 371 tests, peak Control Store connections well below the test limits | the 503 change: REV-STAB-MCP503 (by REV-AGT), **merge**; P2-1 (docs) fixed in the PR; P3-1 to P3-4 open. The isolation fixes: orchestrator only | **#91** `3af71b60` |

### 2.7 AGT: agent and MCP experience

**Built.** A `Resolution` structure on refusals, operations and plan explanations; guidance for
every error code (a new code without guidance does not compile); `PERMISSION_DENIED` details
after the concealment step only; approval state, `blockedBy`, `failure`, `clientId` on
operations; nine new tools (30 → 39 served, §5); `PLAN_DENIED` as an MCP error; idempotent
withdraw. AGT-1 to AGT-7.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | contracts 231, application 90, server unit 221, server integration 451 on real PostgreSQL 17; CI on #82 green | REV-AGT: 2 rounds; round 1 "merge after fixes" (P1-1 `whoami` refused scoped-role agents), addendum **merge**; R-1 to R-7 (P3) fixed afterwards without a further round | **#82** `4e672e0f` |

### 2.8 WEB-2: Web App resource patterns

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| one create pattern, detail pages for people, service accounts, OAuth clients, typed erasure with its real impact, URL state, quiet badges | web 2 539, ui-patterns 1 151, ui 522; production build | REV-WEB2: 1 round, "merge after fixes" (F-1 P1 the production build failed its budget; F-2 to F-5 P2 untruthful texts); erasure security check clean; fixes checked by the orchestrator | **#81** `b7a33556` |

**Not done.** One page frame; breadcrumbs with names; `q` search on lists (backend); query state
on sign-in return.

### 2.9 WEB-BUNDLE: message catalog beside the page

**Built.** The catalog (79.1 kB of the entry) loads beside the page through the root; only a core
stays in the entry. Entry 293.5 → 218.3 kB; the entry budget was lowered from 308 to 260 kB
(REV-WEB-BUNDLE F-4: about 19 % above the measurement, to leave room for the branches still to
land; to be lowered to measurement plus 15 % later). A module-scope guard test evaluates every
module with a core-only catalog; a failed catalog load shows a truthful page.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | web 2 546; build with budgets; `test:e2e` 52 | REV-WEB-BUNDLE (by the REV-WEB2 session): "merge after fixes" (F-1 P2 module-scope `t()` freezes labels as keys), confirmation **merge** | **#90** `dd550766` |

### 2.10 WEB-1: Web App lifecycle completeness (pending)

**Built.** Structured refusal details in every failure display; execution roles; backup
repository lifecycle; cluster administration; migration recovery; no dialog before effect-free
plans; **the SQL draft plans a migration** (UXT-1 F-01 and UXT-4 F1, P1); revise and discard;
lint findings on every plan; failure page with condition and next steps; editor shortcuts; a
session-ended note; backup prerequisites; a message for every error code. Since the first
version of this report: `main` (#87 to #93) merged in, and the catalog split into seven feature
chunks chosen by the matched route (`catalogPathOf`), each with its own ceiling, with a route-key
guard; BG-UI's copy split into a shell part and a page part.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | at `3cadb2be`: web 194 files / 2 762, ui-patterns 1 161, `test:e2e` 52; entry 227.9 of 260 kB, every chunk within its ceiling; a raw-key crawl of 66 addresses (owner) found none | REV-WEB1: 2 rounds, **merge**; REV-WEB-CATALOG-SPLIT: "merge after fixes" (F-1 P2 a mixed-case path rendered raw keys), confirmation at `dc5c272` **merge**: 522 lab visits by four roles, 0 raw keys, 0 page errors | **pending** (`dc5c2727`), link with the owner |

**Not done.** REV-WEB1 P2-6 (repository lifecycle in a browser); a plan page now also needs the
break-glass chunk (P3, accepted; a failed chunk shows the truthful page); backend reads for a
repository-retirement preflight, a purge count and identity names.

### 2.11 BG: break-glass v2 backend

Details in §3.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| phases 1 to 3 of the discovery's design (BG-1 to BG-10) | real PostgreSQL 17 Control Store and 16/17/18 targets: `http-breakglass` 50, `http-migrations` 29, `http-stepup` 7, auth integration 146, control-store 119, webhook fetch against a raw TLS listener; the deadlock tests fail with `40P01` on the old order | REV-BG: **6 rounds**; R1 and R2 "merge after fixes" (F-1 P1, N-1 P1 and P2s), R3 to R6 **merge**; N-7 verified in round 6. REV-ACC round 4 (BG's change to ACC's expiry sweep): **merge**, P3 R-14 open | **#89** `b0ca5516` |

### 2.12 BG-UI: break-glass in the Web App and CLI

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | web 2 592 (2 647 in the combination with #92), CLI 249–252, `test:e2e` 52; executed end to end on the lab | REV-BGUI: 2 rounds, **merge**; R2-1 (P3 focus) fixed | **#93** `694e65c9`, after a check of the combination with #92 (orchestrator) |

**Not done.** No break-glass test in the CI e2e harness; webhook channel plans and the emergency
stop were not walked in a lab.

### 2.13 APR: approval and confirmation UX

Details in §4.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| D-7, D-8, D-9, D-10, D-12, P4 and the walkthrough follow-ups; P9 not built | real PostgreSQL 17: `http-approval-ux.int` 22 and 20 more integration files; web 2 529, auth 132, CLI 237; `test:e2e` 52; the reviewer's mutation checks | REV-APR: 2 rounds; round 1 "merge after fixes" (P1-1 a CLI window confirmed blind), round 2 **merge** | **#86** `0a453454` |

### 2.14 MIG: migration authoring (server side)

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| UXT-1 F-02, F-03, F-07–F-10, F-12–F-14; D-MIG-1 to D-MIG-5; F-04 left to OD-41 | real PostgreSQL 16, 17, 18: migrations-engine integration 24 files / 292, `authoring-majors.int` per major, postgres unit 1 449 | REV-MIG: 4 rounds; R1 "do not merge as is" (P1-1 `IF NOT EXISTS` hid locks from a production approval; P1-2 row values to `targets.read` holders), R2 "merge after fixes" (P1-1b temp tables; PRE-1 a pre-existing verify-detail leak), R3 and R4 **merge**; R4-1 (P2) fixed afterwards and checked by the orchestrator, not by a fifth review round | **#88** `df3215e6` |

### 2.15 ACC: access lifecycle and audit attribution

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| time-bound and incident bindings, sweep, access review, attributed audit, approval rules visible, target path, key labels; D-25 (access kinds re-checked at dispatch) | real PostgreSQL 17: auth integration 156–161, control-store 119, server integration 481; web 2 569; `test:e2e` 52 | REV-ACC: 4 rounds; R1 "merge after fixes" (R-1 P1 lapsed applier, R-2 P1 truncated review), R2 "merge after fixes" (R-9 P1 MCP version collision), R3 **merge**, R4 (BG's sweep change) **merge**; R-11, R-14 P3 open | **#87** `72260235` |

### 2.16 DBX: database and node operations

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| UXT-2 F2, F6, F7, F9, F12, F13; F11 partly; OD-100 written | `test:integration` 12/12 tasks; web 2 585; `test:e2e` 52; lab: real Go agent enrolled, browser rotation | REV-DBX: 2 rounds; round 1 "merge after fixes" (three P2), round 2 **merge** (R2-1 MCP pin collision with MIG, resolved by order) | **#92** `2612a881` |

### 2.17 Test races and flaky tests (FLAKY, CI-ISO, DBX-CI)

| Item | Implemented | Tested | Reviewed | Merged |
|---|---|---|---|---|
| FLAKY: statistics lock, uncommitted bootstrap membership, statement selector, base64url tamper | yes | 30/30 and 10/10 under concurrency; registry 5/5 on fresh containers; `mcp-plans` 37 in a row | orchestrator | **#85** `ee6f27f8` (tamper fix `21197fe3` earlier) |
| CI-ISO: four isolation causes | yes | full parallel run 12/12 | orchestrator | in **#91** |
| DBX-CI: four tests changed a shared role without the test-role lock (`tuple concurrently updated` on `main` after #92) | yes | race reproduced 3/3 before, 0/3 after (commit `7ce00e01`) | orchestrator | **pending**, link with the owner |

---

## 3. Break-glass in depth

Sources: [`discovery/break-glass.md`](./discovery/break-glass.md), decisions D-1 to D-6 and
D-17 to D-19, OD-74 to OD-77, the BG and BG-UI reports, REV-BG (six rounds), REV-BGUI (two
rounds), REV-ACC round 4, and the round-2 walkthrough UXT-4. **All of it is on `main`** (#89,
#93).

### 3.1 The starting point [OBSERVED in the discovery]

| Id | Sev | Defect at the baseline |
|---|---|---|
| BG-1 | P0 (product) | Activation impossible on every real installation: it required a notification channel, and none existed outside tests (OD-21 open). |
| BG-2 | P1 | No revocation at all. |
| BG-3 | P1 | Expiry and revocation did not stop accepted work; an operation could wait 4 h for approval under a 2 h grant. |
| BG-4 | P1 | Using a grant needed no fresh proof. |
| BG-5 | P1 | A reason over 256 characters made activation fail with HTTP 500. |
| BG-6 to BG-12 | P2/P3 | Grants survived disable and owner removal; no idempotency; no rollback or resume reach; no review deadline; one delivery attempt; inapplicable rules accepted. |

### 3.2 Threat model, in short

Legitimate scenarios L1 to L8 (hotfix with staging down, stale verify digest, destructive fix
while backup storage is broken, lossy rollback, a runaway session, approver unavailable at
night, resume of a failed non-transactional statement, ExponetDB itself down) and abuse
scenarios A1 to A10 (insider "slow burn", stolen session, agent prompt injection, scope creep,
notification suppression, review never done, renewal as a permanent backdoor, colluding owners,
demoted owner keeps a grant, revoke/accept race). Each abuse has a server control except A8
(two colluding owners), which has only accountability (hash-chained audit; off-host export is
still open under G2).

### 3.3 The circular dependency removed (degraded mode)

- **D-1** [OPEN: D-1]: "never silent" means grant, audit event and an in-product notification to
  every owner and admin in **one transaction**; a banner until acknowledged; external delivery
  through a durable outbox. A configured mail server is no longer the criterion.
- **D-2** [OPEN: D-2], [OPEN: OD-74]: without an enabled external channel, activation is allowed
  in an **acknowledged degraded mode**, capped at **30 minutes and 3 uses**, with an independent
  review when another owner or admin exists; an owner can require a channel
  (`breakglass.notification-minimum`).
- Deliberately kept: the Control Store and the audit chain stay required. Tested: without the
  audit insert right, no grant.

### 3.4 Never a permanent backdoor

| Control | What the code does | Evidence |
|---|---|---|
| Caps | risk tiers per rule (elevated 120 min / 10 uses, high 60 / 5, critical 30 / 3; degraded 30 / 3); default **1 use** (D-17); one active grant per person and target; 4 activations per day; no activation with an own overdue review (D-5, [OPEN: OD-77]) | policy unit tests; integration |
| Expiry | database clock at planning, acceptance, dispatch, execution start and before each further migration; the worker marks `expired`, invalidates plans, stops unstarted work, audits | integration; UXT-4 round 2: a grant that lapsed 30 s before the approval stopped the operation at dispatch, nothing applied |
| Revocation | own, owner/admin, emergency stop; no re-authentication; idempotent; cancels waiting and queued operations and invalidates plans | integration; UXT-4 round 2: revoke while awaiting approval → `BREAK_GLASS_GRANT_ENDED` with a remediation |
| System revocation | same transaction as: disable, erase, last owner binding ended, every account recovery (`breakglass.end_for_identity`), sign-out everywhere (sign-out epoch) | F-1 (P1), N-2, R3-2, N-5, N-6, N-7, each with a test; three lock cycles found and fixed, each reproduced as `40P01` on the old order |
| Fresh proof at use | re-authentication or CLI step-up within 300 s; activation proof bound to the exact content (Web digest, single use; CLI receipt bound to the activation digest) | REV-BG F-3; REV-BGUI probes; UXT-4 round 2 (bound step-up page in the CLI flow) |
| Review | due at grant end, overdue after 7 days (escalation, activation gate); independent review for v2 grants while another owner or admin exists | lab walk and UXT-4 round 2: the other person's independent review recorded |
| Never overridden | approvals, the critical cooling period, rules outside the code's overridable set (D-4, [OPEN: OD-76]); connection plans take no grant (D-19) | documents corrected to the code |
| Agents excluded | never activate or use a grant; see that break-glass is required and which rules (D-6); no MCP route | contract test; `mcp-adversarial`; UXT-4 and UXT-5 round 2: `overridableByBreakGlass` visible, no break-glass tool |

### 3.5 Notifications

In-product to the activator and every active owner and admin in the grant's transaction (F-2
fixed it from owners only); banner on every page; escalation after 15 minutes without an
acknowledgement. Webhook channels through planned, audited operations, announced on every
channel enabled before; endpoint and HMAC secret sealed together (D-18). Delivery: HMAC-SHA256
signature, no redirects, 10 s timeout, retries 1/2/5/10/30/60 minutes then hourly, abandoned
after 72 h with notification and audit in one transaction (F-4). SSRF hardening: https on port
443, DNS names only, internal and wildcard-DNS names refused, the resolved address checked
against private, loopback, link-local, metadata and other special ranges (IPv4 and IPv6) and
pinned. The payload never carries the reason or a secret. Not built: e-mail as an outbox
channel (OD-21), daily re-notification of overdue reviews, a fallback to degraded caps when every
channel keeps failing.

### 3.6 Review findings and fixes

| Round | Verdict | Findings and resolution |
|---|---|---|
| REV-BG R1 | merge after fixes | F-1 (P1) a grant created concurrently with disable or owner removal was never revoked: fixed by locks and a use-time holder check. F-2 to F-5 (P2): admins not told, CLI step-up unbound, abandonment in a separate transaction, webhooks to internal names: fixed. F-6 to F-10 (P3): fixed or recorded |
| REV-BG R2 | merge after fixes | N-1 (P1) an untrusted webhook status could crash the worker: fixed. N-2 (P2) a revoked session or CLI grant could still yield a grant: fixed |
| REV-BG R3 | **merge** | R3-1, R3-2 (P3): fixed |
| REV-BG R4 | **merge** | N-5, N-6 (P3): lock order, recovery without a web session: fixed |
| REV-BG R5 | **merge** | N-7 (P3) owner removal deadlocked with an activation: fixed in `970b1903` |
| REV-BG R6 | **merge** | N-7 verified; no remaining lock cycle between an activation and any binding write |
| REV-ACC R4 | **merge** | BG changed ACC's expiry sweep to lock identities first (a real deadlock, `40P01` on the old code); R-14 (P3, head-of-line blocking in the sweep) open |
| REV-BGUI R1 / R2 | merge after fixes / **merge** | F-1 to F-3 (P2), F-4 to F-9 (P3), R2-1 (P3): fixed |

### 3.7 Round-2 walkthrough of the incident night (UXT-4, on `694e65c9`)

[OBSERVED in round-2 UXT-4] With staging stopped, the denied production plan shows a
break-glass block (degraded mode, caps 30 min / 3 uses); one activation dialog with a passkey;
"Re-plan under this grant"; owner applies, admin approves; the operation `succeeded`, `applied`,
`passed`; from "Activated" to "Used" 21 s (scripted clicks). The CLI path worked end to end.
Round-1 F2 (the unusable override) is fixed. Still open around break-glass: the Web App does not
know `BREAK_GLASS_GRANT_ENDED` and does not show the server's remediation (N3, N4); approvers are
not told a grant is about to end (N3); people show as raw ids in the banner, grant detail and
CLI (N6). The night itself still starts with a dead end in the Web App (round-1 F1, fixed only on
the pending WEB-1 branch); the walkthrough planned through REST.

Open: co-sign or veto window ([OPEN: OD-75]), out-of-band declaration after a Control Plane
outage, an active-grant summary for non-owners, a CI e2e test, e-mail channel (OD-21).

---

## 4. Approvals and confirmation UX

Sources: APR report and REV-APR (#86), the walkthroughs UXT-1, UXT-2, UXT-4 and round-2 UXT-4.

### 4.1 Interruption counts

The first eleven rows are **estimates from the code paths** (APR report §2, as in the
discovery). The UXT-4 rows were measured in the walkthroughs.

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
| UXT-4: recovery after a failed operation | 8 | 4–5 (estimate) | D-7, D-8 |
| UXT-4: two-person production approval | 8 actions, 2 typed, approver's R unannounced | round 2 [OBSERVED]: re-authentication announced on the plan page and in the Apply dialog ("asked only if yours is older"), resumes after the proof; two typed confirmations remain | P4; OD-93 would remove the second (owner) |

The round-2 walkthroughs did not re-count rows (a) to (h); UXT-1 and UXT-2 round 2 start after
WEB-1 (§10.4).

### 4.2 Why security is not weaker

- Every rule is enforced by the server; the interfaces render the server's answers; the
  confirmation block informs and decides nothing, unknown inputs make it stricter.
- One-step self-approval (D-7): own plan, Web session, non-critical, exactly one approval, one
  transaction; the frozen approval trigger checks the row; critical plans keep two steps and the
  cooling.
- Authorization windows (D-8): one fresh proof for an explicit list of own plans bound by id
  and hash, at most 15 minutes and 25 plans, the creating session or CLI grant only, revocable,
  audited, guarded on the database clock; never an approval, a cooling, a critical plan or a
  policy change; MCP and REST never create one. REV-APR P1-1 (blind CLI confirmation) fixed on
  the server: the step-up carries the plan set from the server's records.
- Batch approval (D-9): alike sets only, never critical, all or nothing, every hash and the
  digest of the shown impact named, every row checked by the frozen trigger.
- D-12 raises security: an agent driving a person's CLI no longer counts as the person for
  production.
- Reviewer's conclusion (REV-APR round 2): "Less work for the person, with no less security".
  Mutation checks kill the removal of each guard.
- Proposals that would lower a requirement were not applied (D-20): OD-90, OD-91, OD-93 stay
  with the owner; OD-92 and OD-94 change a flow and are asked first.

---

## 5. Agent and MCP experience

- **Before** [OBSERVED, discovery and round-1 UXT-5]: 30 tools; safety sound, legibility weak;
  90 of 136 codes without remediation; no `whoami`; four failed plans to learn the bundle
  format; a denied plan returned as a success; the production half of the walkthrough was NOT
  EXECUTED (the tester's own classifier refused it).
- **After** (#82, #88, #91 on `main`): resolution and remediation on every refusal and
  operation; `retryable ⇔ kind ∈ {retry, wait}` tested over every code and reason; denial
  details without breaking existence concealment; `migration_validate` (role aliases and every
  lint finding, also for a nonprod grant; [OPEN: AGT-7]); `PLAN_DENIED` errors with rule ids;
  `failure`, `approval`, `blockedBy`, `clientId`; `plan_list`; idempotent withdraw; failed
  statements explained without row values (D-MIG-4); a degraded Control Store is a 503 outside a
  tool call (#91). 39 tools served; the served list is bounded at 220 000 characters.
- **Round 2 (UXT-5 on `694e65c9`)** [OBSERVED]: the whole promotion ran end to end through `/mcp`
  alone (staging applied and verified, production `require`, apply, `approvalUrl`, a human
  approving in the Web App, verified), plus rejection, cancel while awaiting approval, a stale
  plan with named `changedBindings`, and recovery of the operation by a new session. Of 16
  round-1 findings: 10 fixed (one with a residual), 1 no longer applicable, 3 partly fixed,
  2 not fixed. New: 0 P0, 0 P1, 4 P2 (N1 `migration_validate` accepts an unknown role alias
  that the plan then refuses; N2 a rejection carries no reason; N3 the Approvals list shows two
  production changes as identical cards; N4 two applied bundles touching one table cannot be
  promoted together, and the lint's advice is impossible), 7 P3.
- **Never added**: no tool for writing SQL, approvals, break-glass, credentials or node
  changes; SEC-02 makes the engine refuse node plans to MCP.
- **Open**: pre-flight without a stored plan, named autonomy profiles (owner decisions);
  `schema_diff` argument shape (F13); `actor.kind: human, via: mcp` in JSON (F8 partly).

---

## 6. UI and UX

### 6.1 Lifecycles and patterns

| Area | Before | After |
|---|---|---|
| Create/edit | four patterns, forms at the bottom of lists | one header action and `ResourceSheet` (#81) |
| Detail pages | targets, infrastructure, plans, operations | plus people, service accounts, OAuth clients (#81), access review (#87), break-glass grants (#93) |
| Removals | only server and cluster had a preflight | typed erasure with its impact (#81); repository retire, cluster administration (WEB-1, pending) |
| Backend features without a Web entry | execution roles, repository lifecycle, memory limit, adoption, migration recovery, break-glass | break-glass (#93); the rest in WEB-1 (pending) |
| Refusals | inconsistent | one pattern with remediation and labeled details; every error code has a message (WEB-1, pending) |
| Entry bundle | 293.5 kB of 308 | 218.3 kB of 260 (#90); 227.9 with WEB-1's chunks |

### 6.2 Round-1 findings: resolution

| Walkthrough | Resolved on `main` | Resolved on the pending WEB-1 branch | Open |
|---|---|---|---|
| UXT-1 developer | F-02, F-03, F-07, F-08, F-10, F-12, F-13, F-14 server side (#88); F-04 evidence for OD-41 | F-01 (P1) plan from the SQL draft, F-05, F-06, F-09, F-11, F-14 display, F-15 | F-04 (OD-41), F-16, F-17, F-18–F-20; round 2 not yet run |
| UXT-2 administrator | F2, F6, F7, F9, F12, F13 (#92); F8 (#81); F5 subject, F10, F11 apply text (#86) | F1, F3, F4 | F5 class calibration (OD-90 to OD-92), F11 partly, OD-100; round 2 not yet run |
| UXT-3 security admin | round 2 [OBSERVED]: 11 fixed, 3 partly, 5 not fixed, 1 not retested, 1 unchanged by design (of 21 rows) | F-6, F-7 | F-5, F-6, F-7, F-9, F-15 on `main` |
| UXT-4 incident night | round 2 [OBSERVED]: F2, F7 fixed; F9, F12, F13 partly | F1 (P1), F4, F5, F6 revise, F8 | F3, F10, F11, F6/F9 (OD-94) |
| UXT-5 agent | round 2 [OBSERVED]: 10 fixed, 1 not applicable, 3 partly | — | F13, F14 |

### 6.3 Round 2 on the merged product (`694e65c9`)

| Walkthrough | Round-1 findings fixed | New P0 / P1 / P2 / P3 | Most important new findings |
|---|---|---|---|
| UXT-3 security admin | 11 of 21 (3 partly) | 0 / 0 / 5 / 8 | N-1 the only incident role that reads rows (`developer`) can also plan and apply migrations on production, and the form does not say so; N-2 a time-bound grant's plan does not show its end; N-3 the removal plan is unreadable; N-4 a person cannot see their own access end |
| UXT-4 incident night | 2 of 13 (3 partly) | 0 / 0 / 6 / 9 | the Web App does not know `BREAK_GLASS_GRANT_ENDED`; approvers not told a grant ends; time-bound access invisible to its holder; shortest Web end 1 h while the server accepts 30 min; raw ids for people |
| UXT-5 agent | 10 of 16 (3 partly) | 0 / 0 / 4 / 7 | see §5 |

No authorization hole and no access leak was found in round 2 (UXT-3: restricted people could do
nothing they should not; refusals name the permission). The round-1 P1 UXT-4 F1 (SQL draft) is
**still open on `main`** and fixed on WEB-1. A round-2 fix wave has started, server, contract,
CLI and MCP first, the Web after WEB-1, for ACC, BG, APR, MIG and AGT (orchestrator). UXT-1 and
UXT-2 round 2 start after WEB-1 lands.

---

## 7. Security and stability findings

### 7.1 SEC-01 to SEC-10 (all merged in #84)

| Id | Sev | Finding | State |
|---|---|---|---|
| SEC-01 | P2 | `SHOW`/`current_setting` returned secret settings; later also through a column alias of `pg_roles.rolconfig` (REV-SEC R-01) | fixed: settings allowlist, settings views and role config refused, alias lists refused near them; `verify.sql` profile unchanged ([OPEN: D-SEC-4]) |
| SEC-02 | P3 | "No MCP tool applies a node change" was not structural | fixed in the engine; consent side [OPEN: OD-81] |
| SEC-03 | P3 | Four eyes through one's own agent | no change; [OPEN: OD-78] |
| SEC-04 | P3 | Registry re-authentication on the application clock | fixed |
| SEC-05 | P3 | Open redirect for auto-approved OAuth clients | fixed |
| SEC-06 | P3 | No HSTS | fixed ([OPEN: D-SEC-1]) |
| SEC-07 | P3 | Plaintext Control Store accepted silently | staged warning ([OPEN: D-SEC-3]); refusal by default [OPEN: OD-82] |
| SEC-08 | P3 | Permissive defaults | documented; key lifetime [OPEN: OD-80] |
| SEC-09 | P3 | Targeted lockout | no change; [OPEN: OD-79] |
| SEC-10 | P3 | `packages.apply_update` outside the production approval rule | fixed (`node.prod-apply-approval` v4) |

### 7.2 STB-01 to STB-19

| Id | Sev | Finding | State |
|---|---|---|---|
| STB-01 | P1 | Binding check without deadline or lease renewal wedged the worker | fixed (#83) |
| STB-02 | P1 | A once-claimed queued operation kept its lease; cancel answered 500 | fixed (#83) |
| STB-03 | P2 | Recovery start held the audit chain lock during a target read | fixed (#83) |
| STB-04 | P2 | Audit lock and operation locks in opposite orders | fixed (#83) |
| STB-05 | P2 | Dispatch admission covered an allowlist | default-deny (#83); access kinds re-checked (D-25, #87); remainder R-11 open |
| STB-06 | P2 | Break-glass ended between accept and dispatch still honored | fixed (#89) |
| STB-07 | P2 | One operation at a time | ADR-0041 proposed, [OPEN: OD-83] |
| STB-08 | P2 | Maintenance loop without deadline or renewal | renewal and overdue detection (#83); abort and fast lane not built |
| STB-09 | P2 | Observability gaps | fixed (#83) |
| STB-10 | P2 | Unbounded growth of refresh operations | ADR-0041, [OPEN: OD-84] |
| STB-11 to STB-14, STB-16, STB-17, STB-19 | P3 | version check, fenced steps, partial reconcile, reconcile audit, `EXDH` namespace, verification fence, lease release | fixed (#83) |
| STB-15 | P3 | Baseline crash window | fixed by reading; crash test NOT EXECUTED |
| STB-18 | P3 | Rotation during a migration of the same cluster | NOT PROVEN, not changed |

Found later and fixed: two product bugs in #91 (§2.6). Other security-relevant review findings
fixed before merge: MIG P1-1/P1-1b (lock risk hidden from a production approval), MIG P1-2 and
PRE-1 (row values to `targets.read` holders; PRE-1 pre-existing since Wave 6), ACC R-1, APR
P1-1, BG F-1 and N-1, AGT P1-1, WEB-2 F-1, REL P1-1/P1-2.

---

## 8. Test evidence

### 8.1 Counts as reported

| Suite | Last reported | Where |
|---|---|---|
| `apps/web` unit | 194 files / 2 762 (WEB-1 at `3cadb2be`); 2 647 on the BG-UI/DBX combination | jsdom, Testing Library, axe |
| `test:e2e` | 10 files / 52 on every Web branch (Chromium, PostgreSQL 17) | |
| `bun run test:integration` (CI-like, parallel) | 12/12 tasks, 2 371 tests (#91) | Control Store 17, targets 16/17/18 |
| `apps/server` integration | 480–481 | |
| `packages/migrations-engine` integration | 24 files / 292 | PostgreSQL 16, 17, 18 |
| `packages/diagnostics` integration | 527 | PostgreSQL 16, 17, 18 |
| `packages/auth` integration | 161 | |
| `golden:history origin/main` | intact on every branch: 453 vectors unchanged, 21 frozen bundles byte-identical, released MCP tool versions unchanged (86 at #91) | |

### 8.2 CI [OBSERVED, `gh api …/actions/runs`, `…/check-runs`]

| `ci` push run on `main` | Result |
|---|---|
| `ee6f27f8` (#85), `52b32b0d` (#84), `dd550766` (#90) | success |
| `72260235` (#87), `b0ca5516` (#89), `df3215e6` (#88) | **failure**: connection exhaustion of the serve role on the shared test Control Store and the other isolation causes of §2.6 |
| `3af71b60` (#91) | success (the isolation fixes) |
| `2612a881` (#92) | **failure**: the DBX-CI race (`tuple concurrently updated`), fix pending |
| `694e65c9` (#93) | **success** (25 checks success, 5 skipped) |

All pull requests' test jobs and `ci-ok` were green before their merge. `PR checks` failed on
#80, #81, #83 and #84 because of the attribution footer the session's GitHub connection appended;
the owner removed the footers on #79 to #84 on 2026-12-06 (status.md).

### 8.3 Tests made deterministic, and why

| Test | Cause | Fix |
|---|---|---|
| `http-performance` statistics | a cluster-wide `pg_stat_statements` reset by a concurrent suite | shared/exclusive advisory lock (`ec66c3ea`) |
| same file, stale cancel | backend matched by application name only | filter by database and role |
| registry integration (`observer_credential_missing`) | a test committed an extra role membership on a shared server | grant and refused script in one uncommitted transaction (`0af9eae2`) |
| diagnostics "samples twice…" | ambiguous "first redacted statement"; later also `pg_stat_statements` eviction at the server-wide maximum | select by summary, assert no secret anywhere (stricter); eviction handled (#91) |
| `mcp-plans` tamper | base64url tamper sometimes a no-op (0.02–0.4 % per run) | flip a bit of the decoded bytes (`21197fe3`) |
| `node-operations` and others (`53300 too many connections`) | the product's per-role connection limit shared by every parallel test installation | per-call pools and test limits (#91) |
| `fingerprint` cfp1 comparison | parallel suites change cluster roles between two reads | `withClusterGlobalsFrozen` (#91) |
| `probes` activity cap | the documented per-server cap counted another suite's sessions | assert on the test's own sessions (#91) |
| registry and diagnostics role tests (DBX-CI) | a shared login role changed without the test-role lock | `withRolesHeld` (`7ce00e01`, pending) |

No test was skipped, disabled or weakened (each report says so; no review found a
counterexample).

### 8.4 What was not executed

Nothing ran against a real host, `reos-01`, REOSA or any real target. Not walked in a lab: the
backup repository lifecycle, webhook delivery to a real receiver, the emergency stop. UXT-1 and
UXT-2 round 2 not yet run.

---

## 9. Process

- **Sessions.** One orchestrating session; one session per workstream on its own branch and
  container; persona walkthroughs (round 1 UXT-1 to UXT-5; round 2 UXT-3, UXT-4, UXT-5 so far),
  run without reading the discovery first; independent review sessions that did not write the
  change and changed no code.
- **Reviews.** Rounds: REL 2, SEC 2, STAB 1, AGT 2 (+ REV-STAB-MCP503), WEB-2 1, WEB-BUNDLE 2,
  WEB-1 2 (+ REV-WEB-CATALOG-SPLIT 2), APR 2, MIG 4, ACC 4, DBX 2, BG 6, BG-UI 2. A merge needed
  green CI, no open P0/P1 and the PR checks (D-13).
- **Numbering registry** (status.md): OD-74–77 break-glass, OD-78–82 security, OD-83–85
  stability, OD-86–89 migration authoring, OD-90–94 approvals, OD-95 access; ADR-0041; D-1–D-16
  and D-25+ orchestrator, D-17–19 break-glass, D-20–24 approvals. Outside it: OD-100 (DBX).
  Unused: OD-87–89, OD-96–99, D-21–24, ADR-0042+.
- **Release train.** Merges collect into pending releases per component, cut daily, at once
  for `release: now`/`security`, or by hand; versions written by `exponet-bot`. [OBSERVED]
  Base tags exist; draft releases `exponetdb@0.3.0`, `cli@0.7.0`, `node-agent@0.8.0`,
  `sdk@1.0.0-alpha.2` are pending; **nothing has been cut or published**.
- **Pull requests.** Attribution footers are forbidden (owner, 2026-12-05); the session's GitHub
  connection appends one to everything it posts, so the owner opens each pull request from a
  prefilled link; review, CI and merge stay with the session; sessions post nothing to GitHub.
- **Owner setup done** (2026-12-06): merge settings, `exponet-bot`, environment `release`,
  base tags, `RELEASE_TRAIN=on`, ruleset `main` active; footers removed from #79 to #84.
- **Mistakes and corrections** (orchestrator, recorded as reported):
  1. One local verification ran on the wrong checkout: a failed `rev-parse` skipped the
     checkout. The test count gave it away, and it was rerun.
  2. One verification was invalidated because the orchestrator switched the checkout under a
     running suite. It was rerun in a dedicated worktree, with a head check before and after.
  3. One session was created with a guessed commit id and a placeholder prompt. It failed at
     start with `ref_not_found`, was archived and was recreated correctly.

  This report's own first version also relied on `status.md` where it lagged the review files;
  those points are corrected here (§11.3).

---

## 10. Open items

### 10.1 Owner decisions: provisional decisions of the initiative

All in [`decisions.md`](./decisions.md) on `main`, except AGT-1 to AGT-6 (AGT report §3).

| Ids | Topic | Most important to check |
|---|---|---|
| D-1 to D-6 | break-glass: never silent, degraded mode, no veto window, never overrides approvals, numeric defaults, agents excluded | **D-2** |
| D-7 to D-12 | one-step self-approval, windows, batch, declared nonprod tier for node changes, flat cooling, unattended CLI | **D-12**, D-8 caps |
| D-13 to D-16 | process and release train | — |
| D-17 to D-19 | break-glass defaults (1 use), webhook endpoints, no grant for connection plans | D-19 |
| D-20 | lowering proposals go to the owner | — |
| D-25 | access kinds re-checked at dispatch (OD-85 option (a)) | — |
| D-SEC-1 to D-SEC-5 | HSTS, `node.inspect` for MCP, transport staging, verify profile, `pg_settings` refused | D-SEC-5 is visible to SQL editor users |
| D-MIG-1 to D-MIG-5 | lint semantics, project reads, discard, failure facts, verify details | D-MIG-2, D-MIG-3 |
| AGT-1 to AGT-7 | bundle ingest, no verify-retry tool, `whoami`, list budget, denial details, restricted grants, `migration_validate` | **AGT-7** |

### 10.2 Owner decisions: open decisions written or touched by the initiative

All entries below are in `open-decisions.md` on `main`.

| OD | Topic | State |
|---|---|---|
| OD-74 | break-glass without an external channel | taken provisionally as D-2 |
| OD-75 | co-sign or veto window for critical grants | not built |
| OD-76 | the set of rules break-glass may override | the code's set kept (D-4, D-19) |
| OD-77 | numeric defaults of break-glass | taken as D-5 |
| OD-78 to OD-82 | four eyes through one's own agent, lockout, key lifetime, node scopes at consent, Control Store TLS refusal | open, recommendations written |
| OD-83, OD-84 | worker lanes, refresh retention (ADR-0041 proposed) | open |
| OD-85 | dispatch re-check of access kinds | option (a) built (D-25); remainder R-11 |
| OD-86 | verify-check details are target data | built as D-MIG-5 |
| OD-90 to OD-94 | cluster tier class, nonprod decommission class, credential submission confirmation, second typed path, "Plan this again" | proposals, nothing built |
| OD-95 | time-bound access defaults | defaults taken; round-2 UXT-3 N-1 (incident role) bears on it |
| OD-100 | worker self-rotation of ExponetDB's own password | not built |
| OD-21 (pre-existing) | e-mail channel | no longer blocks break-glass; e-mail must become an outbox channel first |
| OD-41 (pre-existing) | connection details without `registry.manage` | evidence and recommendation (c) added |
| OD-68 (pre-existing) | memory limit of agent data reads | every real cluster needs its limit declared |

### 10.3 Follow-ups named in reports and reviews (not done)

- **Round-2 walkthrough findings** (§6.3): 15 P2 and 24 P3; the fix wave runs for ACC, BG, APR,
  MIG and AGT (orchestrator).
- **Break-glass**: co-sign/veto; out-of-band declaration; target summary for non-owners;
  re-notification of overdue reviews; degraded fallback when channels fail; a CI e2e test.
- **Access**: R-11 (re-run the access engine's rules at dispatch); R-14 (sweep head-of-line
  blocking); `meaningfulText` for the other reason fields; CLI flags for time-bound bindings.
- **Approvals**: P9 ordered plan sets; R2-P3-4 tamper test; unattended check for inline
  production actions (REV-APR P3-1).
- **Migrations**: discarded bundles in the promotion stream; `REFERENCES` lock in
  `CREATE TABLE`; one next-step vocabulary (REV-MIG R3-3).
- **MCP 503**: REV-STAB-MCP503 P3-1 to P3-4 (two retry intervals, no JSON-RPC id, batch status,
  metric label).
- **Stability**: STB-18; per-task abort and fast lane; real admission in all test `drive()`
  helpers; STB-15 crash test.
- **Web**: one page frame; breadcrumbs with names; list search (`q`); repository-retirement
  preflight; the lab seeding a backup repository; plan page without its break-glass block when
  only that chunk fails; lower the entry budget to measurement plus 15 % once the branches land.
- **Release**: node agent archive on its release; optional freezing of labels at merge.

### 10.4 Walkthroughs still to run

UXT-1 (developer) and UXT-2 (administrator) round 2, after WEB-1 lands; then a re-run of the
round-2 findings after the fix wave.

### 10.5 Deployment

**Nothing was deployed.** Merging never deploys (D-13); deployments stay the owner's and are
recorded under `12-operations/deployments/`. `reos-01`, `reos-db-01` and every real target were
not touched; no ExponetDB, Coolify, Supabase or REOSA connector was used. Notes for the next
deploy: serve and worker must run one build (STB-16); `EXPONETDB_CONTROL_STORE_TLS=disable`
removes the new transport warning on a private network and is required before an OD-82 refusal
default ships; with no webhook channel configured every break-glass activation is degraded
(D-2); every cluster needs a declared memory limit for agent data reads (OD-68).

---

## 11. Risks and recommendations

### 11.1 Prioritized

| Prio | Risk | Recommendation |
|---|---|---|
| P0 | None known: no review left a P0 open; no P0 in the round-2 walkthroughs. | — |
| P1 | **The Web App still cannot plan a migration from a SQL draft on `main`** (round-1 P1, UXT-4 F1); the incident path in the Web App starts with a dead end. | Open and merge WEB-1. |
| P1 | **`main` CI was red from #87 to #91 and once on #92**; the DBX-CI fix is pending. A red `main` also blocks automatic release cuts (REL's CI gate). | Merge DBX-CI; keep the test-isolation rules of `local-development.md` §5a for new tests. |
| P2 | The merged changes have never run on a real installation; several provisional decisions are live behavior once deployed (degraded break-glass, CLI step-up for production, one-step self-approval, `pg_settings` refused). | Owner check of §10.1, then a staged deploy to `reos-01` with a deployment record. |
| P2 | The incident role that reads rows also writes schemas on production (round-2 UXT-3 N-1). | Decide with OD-95 (a read-only role, or a clear warning). |
| P2 | Some fixes after the last review were checked only by the orchestrator: MIG R4-1, STAB and WEB-2 fixes (single-round reviews), the CI isolation, DBX-CI, the BG-UI/DBX combination. | A short independent delta review before the next deploy. |
| P2 | Break-glass external notification is webhook-only; e-mail waits for OD-21. | Configure one webhook channel, or keep degraded mode deliberately. |
| P2 | 15 round-2 P2 findings are open (Web App does not show `BREAK_GLASS_GRANT_ENDED` and its remediation, time-bound access invisible to its holder, `migration_validate` misses unknown role aliases, rejection without reason, anonymous approval cards, …). | The running fix wave, then a re-run of the walkthroughs. |
| P3 | Local environments diverge from CI (Playwright build mapping, the proxy blocking `docker build`, Docker daemons stopping, stopped test containers not restarted by `cloud-session.sh`). | Make `cloud-session.sh` restart stopped containers. |
| P3 | Documents of the initiative lag the branches. | Update status.md and decisions.md as each branch merges. |

### 11.2 Outside the initiative, noted by its discovery

The implementation-truth discovery observed that the G5 waiver of items 2 and 4 ("before a node
agent is installed on, or enrolled for, any real host") has expired, because node agent 0.7.x
runs on `reos-db-01`. The initiative did not act on it; it is the owner's gate.

### 11.3 Where the sources disagree

- `status.md` still describes WEB-BUNDLE as "216.8 kB" and "orchestrator (budgets, web tests)";
  the WEB-BUNDLE report measured 216.7 kB, then 218.3 kB after merging `main`, and REV-WEB-BUNDLE
  (two rounds, merge) is on `feat/maturation-review-web2`.
- `status.md` names "REV-BG round 5: merge"; the review file has a round 6 (merge) that verifies
  N-7.
- Owner action 6 in `status.md` lists D-MIG-1..3 and AGT-1..6; `decisions.md` on `main` has
  D-MIG-1 to D-MIG-5, D-20, D-25 and AGT-7, and AGT-1 to AGT-6 are only in the AGT report.
- The orchestrator's message says `main` CI was red "from #87 to #91". The `ci` runs show #90
  (`dd550766`) green, merged before #87, while #87, #89 and #88 were red and #91 green.
- The orchestrator reports UXT-4 round 2 as "0 P0/P1". This holds for the **new** findings. The
  round-1 P1 F1 is still open on `main` (§6.3).
- The first version of this report (`a4dfc12a`) recorded OD-74 to OD-77 as missing from
  `open-decisions.md`; they are on `main` now.
- The BG-UI report §5 cites "D-15, proposed OD-78" for the connection rule; the current numbers
  are D-19 and OD-76.

---

## 12. Sources

- `main` at `694e65c9`: [`README.md`](./README.md), [`decisions.md`](./decisions.md),
  [`discovery/`](./discovery/), [`walkthroughs/`](./walkthroughs/) (round 1), [`reports/`](./reports/)
  (CI, LAB, REL, SEC, STAB, AGT, WEB-2, WEB-BUNDLE, APR, ACC, MIG, BG, BG-UI, DBX),
  `00-product/open-decisions.md`.
- `status.md` on `origin/xolo/eloquent-archimedes-17t124` at `658e0f40`.
- WEB-1 report and WEB-BUNDLE §6 to §8 on `feat/maturation-web-lifecycle` at `dc5c2727`; DBX-CI
  commit `7ce00e01` on `feat/maturation-db-operations`.
- Round-2 walkthroughs `walkthroughs/round-2/UXT-{3,4,5}.md` on `feat/maturation-uxt2-{3,4,5}`.
- Reviews on `feat/maturation-review-{rel,sec,stab,agt,web1,web2,bg,bgui,apr,mig,acc,dbx}`,
  including REV-STAB-MCP503, REV-WEB-BUNDLE and REV-WEB-CATALOG-SPLIT.
- Pull requests #78 to #93, their check runs, `main`'s workflow runs, tags and releases, read with
  `gh api` (read only; nothing was posted).
- The orchestrating session's message of 2026-12-06 (the round-2 fix wave and the mistakes list,
  marked "(orchestrator)").
