# Final report of the engineering maturation initiative

| | |
|---|---|
| Initiative | Engineering, product-maturation and hardening mandate of the owner, 2026-12-05 ([README](./README.md)) |
| Period | 2026-12-05 to 2026-12-06 (several parallel sessions) |
| Baseline | `main` at `f7e630c4` (`davdxpx/ExponetDB#78`) |
| State of `main` when written | `ee6f27f8` (#85), CI `ci` push run green |
| Written | 2026-12-06, from the sources listed in §12; first version, to be updated as the pending pull requests merge |
| Accepts | **nothing**. No gate (G7 to G10 or any other) is passed by this initiative or this report; every gate stays the owner's |

Labels used below, as in the initiative [README](./README.md): **IMPLEMENTED**, **TESTED LOCALLY**
(run in a session's cloud container, against real PostgreSQL where named), **CI GREEN** (GitHub
Actions on the pull request), **INDEPENDENTLY REVIEWED** (a separate adversarial review session),
**MERGED**, **NOT EXECUTED**, **PLANNED**. Statement marks follow CLAUDE.md: [OBSERVED],
[DECIDED], [PLANNED], [OPEN: OD-n]. A provisional decision of the initiative is written
[OPEN: D-n] because it waits for the owner's check. Where two sources disagree, the report says
so (§11.3).

---

## 1. Summary for the owner

**What changed in the product.** The initiative turned the findings of seven discovery reports
and five persona walkthroughs into fifteen workstreams. The largest changes:

- **Break-glass v2** (pending merge): break-glass can be activated on a real installation
  again, without a mail server, in an acknowledged degraded mode with tight caps. Every grant
  can be revoked by its holder, an owner or admin, or by an emergency stop. Grants end
  automatically when the person is disabled, erased, loses the owner role or goes through an
  account recovery. Expiry or revocation stops work that has not started yet. Each use needs a
  fresh proof. Agents can never activate or use a grant. Notification is in-product and atomic
  with the grant, plus signed webhooks with retries. The Web App and CLI have the full flow.
- **Approvals with less work, not less security** (merged, #86): apply and self-approve in one
  step; one proof for a reviewed set of up to 25 own plans (authorization windows); batch
  approval of up to 25 alike operations; every plan says what it will ask for before anyone
  starts. A person's CLI without a proof of presence no longer counts as the person for
  production writes.
- **Agents can see why and what next** (merged, #82): every one of the 136 error codes carries
  a resolution class and one remediation; refusals name the reason without revealing hidden
  objects; nine new MCP tools (`whoami`, `plan_explain`, `plan_list`, `migration_validate`,
  `bundle_ingest`, `bundles_list`, `migration_resume_plan`, `findings_list`,
  `drift_checks_list`).
- **Security fixes** (pending, #84): settings secrets can no longer be read through `SHOW` or
  `current_setting` on the data-read path (SEC-01, the only P2); node changes are refused to MCP
  by the engine; HSTS; no open redirect through auto-approved OAuth clients; Control Store
  transport warnings.
- **Engine stability** (merged, #83): a bad operation can no longer wedge the worker
  (STB-01, STB-02, both P1); audit and lock order fixed; dispatch admission covers every kind.
- **Web App** (WEB-2 merged, #81; WEB-1, WEB-BUNDLE, DBX, ACC, MIG pending): one create pattern,
  detail pages for people, service accounts and OAuth clients, typed erasure with its real
  impact, lifecycle actions for execution roles, backup repositories, clusters and migration
  recovery; the SQL editor can plan a migration again; migration lint and failures explained;
  time-bound and incident access; PostgreSQL settings and roles on target pages; staged password
  rotation without a terminal; the entry bundle cut from 293.5 to about 217 kB.
- **Process**: green CI on `main` again, a bundled release train (`exponet-bot`), pull-request
  checks, labels and issue forms, a browser walkthrough lab, and deterministic fixes for three
  flaky tests.

**Merged into `main`** [OBSERVED, `gh api …/pulls`]: #79 CI groundwork (with LAB), #80 release
train, #81 Web patterns (WEB-2), #82 agent and MCP (AGT), #83 stability (STAB), #85 test
isolation (FLAKY), #86 approvals (APR).

**Pending** [OBSERVED]: #84 security (open; CI green except the PR provenance check, which
fails on the attribution footer only the owner can remove); and not yet opened as pull
requests (the owner opens each from a prefilled link): WEB-BUNDLE, ACC, MIG, BG, BG-UI, DBX,
WEB-1. All of them have a final independent review verdict of **merge**, except WEB-BUNDLE,
which was checked by the orchestrating session only.

**What needs the owner** (details in §10):

1. Remove the attribution footer from the description of #84 (and, for a clean record, #79 to
   #83), and open the pending pull requests from the links given.
2. Check the provisional decisions: D-1 to D-20, D-25, D-SEC-1 to D-SEC-5, D-MIG-1 to D-MIG-5,
   AGT-1 to AGT-7 (the break-glass degraded mode D-2 and the CLI rule D-12 matter most).
3. Decide the new open decisions OD-78 to OD-86, OD-90 to OD-95 and OD-100, and the proposed
   break-glass decisions OD-74 to OD-77 (proposed in the discovery; no entry was written in
   `open-decisions.md`, see §11.3).
4. Deploy, when wanted: **nothing was deployed** by the initiative; `reos-01` and every real
   target were untouched.
5. A second walkthrough round on the merged product (§10.4).

---

## 2. Workstreams

Each table has four separate status columns. "Tested" names what was run, where, and the counts
the workstream reported; nothing in this report was re-run by its author. "Reviewed" names the
independent review rounds and the last verdict. "Merged" names the pull request and merge
commit, or the branch head that is pending.

### 2.1 CI: green CI on `main`

**Goal.** `main` was red in four CI jobs at the baseline (quickstart lab, govulncheck, a
TypeScript test of VC-056, the pgBackRest lab).

**Built.** The VC-056 cast regression fixed (`745f954d`); pgBackRest version, Go 1.26.11 and
dependency advisories updated (status.md). Root cause of the quickstart failure found by
bisecting CI history: the OD-68 (b) memory-limit rule (commit `bc752dc`) refused agent data
reads on a cluster without a declared memory limit, and the quickstart had no way to declare one.
New CLI command `exponetdb cluster declare-memory-limit`, the lab's targets run with a real
cgroup limit, the quickstart document and test declare it ([CI report](./reports/CI.md)).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | quickstart lab 21/21 after the fix (20/21 before, reproduced); CLI unit 234; typecheck 29/29; then CI on #79: every job green, including the image, browser, backup lab, Go and host scenarios | orchestrator only | **#79**, `ba7e293b` (2026-12-05) |

**Not done.** The misleading remediation text of `DATA_READ_NOT_PERMITTED` for the memory
reason was left for a contracts change; AGT later fixed it by reason (§2.6).

### 2.2 LAB: browser walkthrough lab

**Goal.** A fresh session gets a complete local ExponetDB with signed-in test people in one
command.

**Built.** `tooling/dev/walkthrough/` (up, down, seed, `walk.ts`, `token.ts`, `mcp.ts`, a
Playwright sign-in helper with passkey and TOTP), four people, two lab targets with a verified
migration each; nothing contacts a real host ([LAB report](./reports/LAB.md)). No production
code changed.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | TESTED LOCALLY from a clean state: two cold starts (2 min 40 s, 2 min 50 s), 60/60 pages for four people, 8/8 password sign-ins, REST and MCP calls | orchestrator only | in **#79** |

**Not done.** No node agent and no backup repository in the lab (node and backup pages cannot
be exercised; REV-WEB1 P2-6 stays NOT PROVEN for that reason). DBX later added the agent PKI
and gateway to `dev up` (§2.15).

### 2.3 REL: release train and pull-request process

**Goal.** Versioned components, bundled releases authored by the GitHub App `exponet-bot`,
pull-request checks, labels and issue forms (D-13 to D-16).

**Built.** `tooling/release/*` and `.github/workflows/release.yml` (components `exponetdb`,
`cli`, `node-agent`, `sdk`; drafts always visible; daily cut, `release: now`/`security` at once,
manual cut, hold); `tooling/pr/*` and the `PR checks` job (labels, title, sections, provenance,
frozen history, constitution exception line); 74 labels; issue forms; `ci-ok` aggregate; a
proposed ruleset ([REL report](./reports/REL.md)).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | `tooling` vitest 280 (train end to end against a throwaway git repository and an in-memory GitHub); actionlint with shellcheck; CI green on #80 except `PR checks` (the footer, a true positive) | REV-REL: round 1 "merge after fixes" (P1-1 cancelled security cut, P1-2 merge attribution by subject; P2-1 to P2-8), re-review addendum "**merge** (once PR #80's own checks are green)"; N-1 to N-4 P3 fixed or documented | **#80**, `05996307` (2026-12-05) |

After the merge the owner did the setup steps (status.md owner action 4): merge settings,
`exponet-bot` installed, environment `release`, base tags, `RELEASE_TRAIN=on`, ruleset `main`
active. [OBSERVED] The tags `exponetdb@0.2.0`, `cli@0.6.0`, `node-agent@0.7.1`,
`sdk@1.0.0-alpha.1` exist, and draft releases `exponetdb@0.3.0`, `cli@0.7.0`,
`node-agent@0.8.0` and `sdk@1.0.0-alpha.2` are pending; **no release has been cut or published
yet**. `release` workflow runs on `main` are green.

**Not done.** Attaching the node agent archive to its release is manual [PLANNED]; labels are
read at cut time (accepted); REOSA's train could not be read (the attach was refused), so the
comparison rests on the brief.

### 2.4 SEC: security findings SEC-01 to SEC-10

**Goal.** Close the security discovery's findings: no P0/P1 was found; one P2, nine P3.

**Built.** See the table in §7.1. Five new open decisions (OD-78 to OD-82) and provisional
decisions D-SEC-1 to D-SEC-5 (SEC report on `origin/feat/maturation-security`).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| SEC-01, 02, 04, 05, 06, 07, 10; SEC-03, 08, 09 as open decisions and documentation | each fix with a regression test run **without** the fix first (fails) and with it (passes). Real PostgreSQL 16, 17, 18: `settings-leak.int` 306 (60 failed before R-01's fix), diagnostics integration 526, postgres unit 1 619, migrations 397, auth `oauth-flow` 37, server unit 226. CI on #84 (head `4ab5c37c`, with #81, #82, #86 merged in): every job green, `PR checks` red (footer) | REV-SEC: round 1 "merge after fixes" (R-01 P2: an alias column list bypassed SEC-01; R-02 P2: the regression test could not fail), re-review "**merge**", no P0–P2 left; N-1 and N-3 fixed afterwards | **pending: #84 open**, blocked only by the footer and the ruleset's PR checks |

**Not done.** The MCP transport was not driven with a node plan (no tool can create one; covered
at the application level). The full integration, lab, e2e and host suites were not run locally
(CI covered them on #84). Decisions OD-78 to OD-82 are the owner's.

### 2.5 STAB: engine stability findings STB-01 to STB-19

**Goal.** Two P1 (a start that cannot finish wedges the worker; a lost lease makes an
operation uncancelable), eight P2, nine P3.

**Built.** See §7.2. A start renews its lease and runs its binding check under a 30 s deadline
with abort; a failed start is recorded and backs off; after five attempts the operation ends
`failed`/`not_started`, never re-executed. Audit is appended last; one lock order. Dispatch
admission covers every registered kind (default-deny), the five `access.*` kinds exempt with a
reason (later closed by ACC, D-25). New additive bundle `operation-expired-lease-cancel`. New
gauges and runbook RB-18. ADR-0041 (proposed) for worker lanes and refresh retention.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| STB-01–05, 08, 09, 11–17, 19; STB-07 and STB-10 as ADR-0041 (proposed); STB-06 moved to BG; STB-18 not proven, not changed | real PostgreSQL 17 (16/18 targets): operations integration 63, audit 50, migrations-engine 263, control-store 118; server unit 223; each regression test fails before its fix (7 of 8 in `start-failures` before) | REV-STAB: one round, "merge after fixes", **no P0 or P1**; F1 (P2, deadline mismatch) and F2 (P2, pre-existing access re-check) addressed, F3–F7 P3 addressed. The fixes were checked by the orchestrator; **no second independent round** | **#83**, `5a49f2b5` (2026-12-05) |

**Not done.** Access-kind re-check at dispatch (OD-85; done in ACC, pending); real admission in
the `drive()` helpers of the suites that run without it (REV-STAB F6); per-task abort signal and
a fast lane in the maintenance loop; a crash-window test for STB-15; STB-18; worker lanes and
retention (OD-83, OD-84).

### 2.6 AGT: agent and MCP experience

**Goal.** Agents can see what is allowed, what is missing and why, and what to do next
(discovery: 90 of 136 codes had no remediation; no `whoami`; the bundle path half open).

**Built.** A `Resolution` structure (`retry`, `wait`, `replan`, `fix_input`, `ask_human`,
`ask_admin`, `none`) on refusals, operations and plan explanations; guidance for all 136 codes
(a new code without guidance does not compile); `PERMISSION_DENIED` details after the
concealment step only; approval state and `blockedBy` on operations; nine new tools (30 → 39
served; §5); `PLAN_DENIED` as an error over MCP with the rule ids; `failure` on operations;
`clientId` and a client filter; idempotent withdraw. Decisions AGT-1 to AGT-7 (AGT report §3,
`decisions.md` AGT-7).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | contracts 231, application 90, server unit 221, server integration 37 files / 451 (including `mcp-adversarial`, `mcp-evals`, `mcp-replay`, new `mcp-lifecycle`, `mcp-agent-tools`) on real PostgreSQL 17; NOT EXECUTED locally: conformance, lab, `mcp-approval.e2e`, model evals (CI on #82 green, all jobs including `PR checks`) | REV-AGT: round 1 "merge after fixes" (P1-1 `whoami` refused scoped-role agents; P2-1 to P2-3), addendum "**merge**"; R-1 to R-7 (P3) fixed afterwards **without a further review round** | **#82**, `4e672e0f` (2026-12-05) |

**Not done.** A pre-flight without a stored plan (`plan_preview`) and named autonomy profiles
(owner decisions); `migration_lint` stays project-scoped (AGT-6); `schema_diff` argument shape
(UXT-5 F13); the two next-step vocabularies (`resolution.kind` and MIG's `nextSteps`, REV-MIG
R3-3) are not merged into one.

### 2.7 WEB-1: Web App lifecycle completeness

**Goal.** Lifecycle actions the backend has but the Web App lacked; refusal details everywhere;
fewer confirmations before effect-free plans; the Web App items of UXT-1, UXT-2, UXT-3, UXT-4;
rendering MIG's new server shapes.

**Built.** Structured refusal details in every failure display; execution roles page; backup
repository lifecycle; cluster administration (memory limit, adopt with the node agent);
migration recovery (verify again, plan rollback only when `down.sql` exists, resume, ledger
reconciliation, import analysis, revision purge); no dialog before effect-free plans (P5,
checked server-side first); the SQL draft plans a migration again (UXT-1 F-01, P1); revise and
discard of pending bundles; lint findings on every plan; failure page with condition and next
steps; shortcuts never fire inside editors; session-ended note; backup prerequisites panel; a
message for every error code (WEB-1 report on `origin/feat/maturation-web-lifecycle`).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | web 180 files / 2 615; ui-patterns 1 150; ui-data 777; `test:e2e` 10 files / 52 (Chromium); typecheck 29/29; jsdom unit tests, browser checks by the reviewer | REV-WEB1: round 1 "merge after fixes" (P1-1 rollback offered without `down.sql`, P1-2 page for people who cannot read it, P1-3 focus lost on cancel), round 2 "**merge**", no P0/P1; R2-1 to R2-4 fixed afterwards (`8ef22014`) **without a further round** | **pending** (branch head `8ef22014`; lands after MIG, whose merge it carries) |

**Not done.** P2-6 (repository lifecycle in a browser: the lab has no repository); a
repository-retirement preflight, revision-purge count and identity names for execution-role
exceptions need backend reads; "required approval: met" labels need APR's field (now on `main`).

### 2.8 WEB-2: Web App resource patterns

**Goal.** One create/edit pattern, detail pages with URLs, typed erasure, quieter visuals.

**Built.** A header action opening one `ResourceSheet` for eight resources; detail pages for
people, service accounts and OAuth clients; typed erasure that states what is removed, revoked
and kept (counts, "unknown" when unreadable); URL state and "Load more"; quiet badges; a service
account gets a role on its own page (UXT-3 F-1); a cluster attached to a server (UXT-2 F8).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | web 170 files / 2 539; ui-patterns 1 151; ui 522; production build within the entry budget (296.4 of 308 kB at the time); NOT EXECUTED: a browser walkthrough of the new pages | REV-WEB2: one round, "merge after fixes" (F-1 P1: the production build failed the bundle budget; F-2 to F-5 P2 truthfulness of texts); security check "nothing survives an erasure" CONFIRMED clean. Fixes checked by the orchestrator; **no second independent round** | **#81**, `b7a33556` (2026-12-05) |

**Not done.** One page frame for settings, infrastructure and access (P2-8); breadcrumbs with
names instead of ids (F-7); query state kept on sign-in return (needs a security-reviewed
change); `q` search on identity, client, server, cluster and node lists (backend).

### 2.9 WEB-BUNDLE: the Web App entry chunk

**Goal.** Each Web branch alone sat close to the 308 kB gzip entry budget; together they would
not fit.

**Built.** The message catalog (79.1 kB of the entry) loads beside the page through the root
loader; only a core of shell and error messages stays in the entry. No page or behavior changed.
Entry **293.5 → 216.7 kB** (−26 %) [OBSERVED in the report]; after merging `main` with #81,
218.2 kB (status.md). The entry budget itself was not lowered (owner's or integrator's call).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | web 170 files / 2 515; build with budgets; `test:e2e` 10 files / 52, visual baselines unchanged | orchestrator only (budgets, web tests); **no independent review** | **pending** (branch head `d9bede08`; link given to the owner). WEB-1 already contains the catalog commit (`9d555f7`, entry 223.4 kB there) |

### 2.10 BG: break-glass v2 backend

**Goal.** The strategic priority: break-glass usable in a real emergency, never a backdoor.
Details in §3.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| phases 1 to 3 of the discovery's design (BG-1 to BG-10) | real PostgreSQL 17 Control Store and 16/17/18 targets: `http-breakglass` 38+ (later with the review cases), `http-migrations` 29 (end to end under a grant), `http-stepup` 7, `mcp-adversarial`/`mcp-plans` 39, control-store 118/119, auth 145/146, webhook fetch against a raw TLS listener; at round 5: `http-breakglass` + `http-stepup` + `http-auth` 91 | REV-BG: **five rounds**. R1 "merge after fixes" (F-1 P1, F-2–F-5 P2); R2 "merge after fixes" (N-1 P1, N-2 P2); R3 **merge**; R4 **merge**; R5 **merge** (N-7 P3). N-7 fixed afterwards (`970b1903`) **without a further round** | **pending** (branch head `970b1903`; PR link after `main` merge) |

### 2.11 BG-UI: break-glass in the Web App and CLI

**Goal.** The interfaces of break-glass v2 (§3.6).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | web 175 files / 2 592; CLI 249; `test:e2e` 10 / 52; **executed end to end on the lab** (staging stopped, denied production plan, degraded activation with a bound passkey proof, re-plan, apply, admin approval, verified run, revoke from the banner, independent review), screenshots in the branch | REV-BGUI: round 1 "merge after fixes" (F-1 P2 typecheck red, F-2 P2 typed confirmation only for the first production target, F-3 P2 deep link dead end), round 2 "**merge**"; R2-1 (P3 focus) fixed in `1aa5d53f` | **pending** (branch head `1aa5d53f`, built on BG; lands right after BG) |

**Not done.** No break-glass test in the CI e2e harness (needs a production target with an
unreachable evidence target); webhook channel plans and the emergency stop were not walked in
the lab (component tests only); the CLI was tested against a contract-checked fake API, not
the lab.

### 2.12 APR: approval and confirmation UX

**Goal.** Fewer interruptions without weaker security (D-7 to D-12). Details in §4.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| items 1 to 6 (D-7, D-8, D-9, D-10, D-12, P4) and the walkthrough follow-ups; P9 (ordered plan sets) not built | real PostgreSQL 17: `http-approval-ux.int` 22 (new), `http-stepup`, `cli-import`, `mcp.int`, `node-operations` and 20 more integration files; control-store 118; unit: auth 132, web 2 529, CLI 237, ui-data 775; `test:e2e` 52/52. Mutation checks by the reviewer (M3, M4, M6, M8b) | REV-APR: round 1 "merge after fixes" (P1-1: the CLI window was confirmed blind; P2-1 per-plan step-up showed only a hash; P2-2 guards without failing tests), round 2 "**merge**"; R2-P3-1 to R2-P3-5 fixed except R2-P3-4 (a tamper test for the stored set digest) | **#86**, `0a453454` (2026-12-06) |

### 2.13 MIG: migration authoring (server side)

**Goal.** UXT-1: a developer could not learn why a plan was denied, fix a blocked migration,
discard a dead bundle or read the project's bundles.

**Built.** Lint levels agree with blocking (`error` when it blocks, `blocksProduction` on every
finding; D-MIG-1); a GRANT in a dependent bundle planned together counts; project reads for a
person bound to any target of the project (D-MIG-2); discard of a pending bundle as an
append-only audited record (D-MIG-3, bundle `bundle-discards`); failed statements explained by
value-free facts only (D-MIG-4); verify-check details follow the data-read policy on
non-nonprod targets (D-MIG-5, OD-86, a pre-existing Wave 6 leak); lock-risk and lineage texts;
the ledger summary on target reads; many parser fixes to lock analysis (temporary tables,
`SET SCHEMA`, rename, `ATTACH`/`DETACH PARTITION`).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| F-02, F-03, F-07–F-10, F-12–F-14; F-04 left to OD-41 | real PostgreSQL 16, 17, 18 (`authoring-majors.int` per major): migrations-engine integration 24 files / 280–292, control-store 119, server integration 73; unit: postgres 1 449, migrations 430–453, contracts 231 | REV-MIG: **four rounds**. R1 "do not merge as is" (P1-1 `IF NOT EXISTS` hid locks, P1-2 `serverMessage` leaked row values), R2 "merge after fixes" (P1-1b temp tables; PRE-1 pre-existing verify-detail leak), R3 **merge** (R3-1, R3-2 P2), R4 **merge** (R4-1 P2). R4-1 fixed afterwards **without a further round** | **pending** (branch head `4cd2d21e`; lands before DBX and WEB-1) |

**Not done.** OD-41 (connection details for people without `registry.manage`; recommendation
(c) added); the promotion stream still lists a discarded bundle; a `REFERENCES` lock inside
`CREATE TABLE` and default partitions are not visible to the analysis (documented).

### 2.14 ACC: access lifecycle and audit attribution

**Goal.** UXT-3: no time-bound or incident access; audit did not say who got what; approval
rules invisible; operations without a target path; unlabeled API keys.

**Built.** Time-bound role bindings (30 minutes to 365 days; owners never end) on the database
clock, with an incident preset (one target, viewer/operator/developer, at most 24 h, a
meaningful reason); a worker sweep; an access review page; access completions name the person
who applied the plan; approval rules on the policies page; `subject.targetPath` on operations;
generated key labels. D-25: the five `access.*` kinds are re-checked at dispatch
(`DISPATCH_EXEMPT_KINDS` empty), provisionally adopting OD-85 option (a). New OD-95.

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | real PostgreSQL 17: auth integration 156, control-store 119, server integration 481, server unit 227; web 2 569; `test:e2e` 52; web build entry 299.7 kB (without WEB-BUNDLE) | REV-ACC: **three rounds**. R1 "merge after fixes" (R-1 P1 a lapsed applier's queued access operation still ran; R-2 P1 the review silently truncated), R2 "merge after fixes" (R-9 P1 `audit_search` toolVersion collision with AGT; R-10 P2 boundaries), R3 **merge**. The later merge of `main` after #86 and the bundle re-ordering (`b0a97997`) were **not reviewed again** | **pending** (branch head `b0a97997`) |

**Not done.** R-11 (the dispatch re-check covers the base permission, not the owner-only and
anti-escalation rules; OD-85 remainder); R-8 is done; reason fields of other workstreams
still use `trim()` instead of `meaningfulText`; no CLI flag for time-bound bindings; no
per-binding last use; the browser lab was not run.

### 2.15 DBX: database and node operations

**Goal.** UXT-2: node enrollment failing without a reason; credentials only with a terminal;
rotation with an outage; settings and roles missing; dead ends on the register-target page.

**Built.** `PRECONDITION_FAILED` with a typed reason and remediation (enrollment without an
agent PKI); `dev up` initializes the PKI and the gateway; state-driven "Reveal token"; staged
rotation of ExponetDB's own passwords on external clusters (the new version waits until the
cluster changes; the browser derives the SCRAM verifier, the password never enters a SQL
history); `GET /targets/{id}/settings` and `/roles` without secret-bearing settings; register
page dead ends fixed. New OD-100 (worker self-rotation, not built).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| F2, F6, F7, F9, F12, F13; F11 partly | `bun run test:integration` 12 of 12 tasks; server integration 432; registry 30; diagnostics 222; web 2 568–2 585; `test:e2e` 52; lab: enrollment with the real Go agent in a throwaway container, browser rotation | REV-DBX: round 1 "merge after fixes" (P2-1 staged rotation offered on agent-managed clusters, P2-2 a stale statement could leave a role without a working password, P2-3 merge), round 2 "**merge**" with R2-1 (MCP tool-version pins collide with MIG); R2-2, R2-3 fixed | **pending** (branch head `adaac810`; after MIG, re-pins its MCP tools above MIG's) |

### 2.16 FLAKY: deterministic tests

**Goal.** CI flaked or turned red on shared test servers.

**Built.** Three causes found and fixed by making the tests deterministic, no assertion weakened
(§8.3): a cluster-wide statistics reset interfering with another suite (`ec66c3ea`), a committed
role membership on a shared server (`0af9eae2`), an ambiguous statement selector (`fa92a8e5`);
plus a base64url tamper that was a no-op in 0.02–0.4 % of runs (`21197fe3`).

| Implemented | Tested | Independently reviewed | Merged |
|---|---|---|---|
| yes | `http-performance` 30/30 while diagnostics ran concurrently; diagnostics 10/10 while `http-performance` ran 30 times; registry 5/5 on fresh containers; `mcp-plans` 37 consecutive passes | orchestrator only | `21197fe3` on `main` (in the AGT/STAB merges); **#85**, `ee6f27f8` (2026-12-06) |

---

## 3. Break-glass in depth

Sources: [`discovery/break-glass.md`](./discovery/break-glass.md), decisions D-1 to D-6 and
D-17 to D-19, BG and BG-UI reports and the REV-BG (five rounds) and REV-BGUI (two rounds)
reviews on their branches. **None of this is on `main` yet**: BG and BG-UI are pending (§2.10,
§2.11). On `main` today activation is still refused without a notification channel (BG-1).

### 3.1 The starting point [OBSERVED in the discovery]

The core was conservative (a frozen grant row, named rules, one target, at most two hours,
owner-only, human-only, use counted and audited), but as an emergency system it did not work:

| Id | Sev | Defect at the baseline |
|---|---|---|
| BG-1 | P0 (product) | Activation impossible on every real installation: it required a notification channel, and none existed outside tests (OD-21 open). |
| BG-2 | P1 | No revocation at all. |
| BG-3 | P1 | Expiry and revocation did not stop accepted work; an operation could wait 4 h for approval under a 2 h grant. |
| BG-4 | P1 | Using a grant needed no fresh proof; a stolen session inside the window could apply overridden production changes. |
| BG-5 | P1 | A reason over 256 characters made activation fail with HTTP 500, after the re-authentication. |
| BG-6 to BG-12 | P2/P3 | Grants survived disable and owner removal; no idempotency; narrow reach (no rollback or resume); no review deadline; one delivery attempt; inapplicable rules accepted. |

### 3.2 Threat model, in short

Legitimate scenarios L1 to L8 (hotfix with staging down, stale verify digest, destructive fix
while backup storage is broken, lossy rollback, a runaway session, approver unavailable at
night, resume after a failed non-transactional statement, ExponetDB itself down) and abuse
scenarios A1 to A10 (insider "slow burn", stolen session, agent prompt injection, scope creep,
notification suppression, review never done, renewal as a permanent backdoor, colluding owners,
demoted owner keeps a grant, revoke/accept race). The design answers each abuse with a server
control; A8 (two colluding owners) has only accountability (hash-chained audit; off-host export
is still open under G2).

### 3.3 The circular dependency removed (degraded mode)

Break-glass must not depend on what is broken in the emergency it is for. The mail
requirement did: no provider, or a provider outage at night, made activation impossible.

- **D-1** [OPEN: D-1]: "never silent" means the grant, its audit event and an in-product
  notification to every owner and admin are written **in one transaction**; a persistent banner
  until acknowledged; external delivery through a durable outbox. A configured mail server is
  no longer the criterion.
- **D-2** [OPEN: D-2]: with no enabled external channel, activation is allowed in an
  **acknowledged degraded mode**: the person acknowledges that only in-product notification
  exists; the grant is capped at **30 minutes and 3 uses** whatever its tier; its review must be
  done by another owner or admin when one exists. An owner can require an external channel
  (`breakglass.notification-minimum`, owner-only parameter).
- Kept deliberately: the Control Store and the audit chain stay required ("if audit cannot be
  written, mutations stop"). Tested: revoking the audit insert right leaves no grant.

### 3.4 Never a permanent backdoor

| Control | What the code does | Evidence |
|---|---|---|
| Caps | Risk tiers per rule (elevated 120 min / 10 uses, high 60 / 5, critical 30 / 3; degraded 30 / 3); default **1 use** (D-17); one active grant per person and target; 4 activations per day; no activation with an own overdue review (`breakglass.one-active`, `.rate`, `.review-backlog`, `.scope`; D-5, parameters) | policy unit tests `breakglass-rules.test.ts`; integration |
| Expiry | On the database clock at planning, acceptance, dispatch, execution start and before each further migration of a run; the lifecycle worker marks `expired` once, invalidates plans, stops unstarted work, audits | `http-migrations` "expiry while awaiting approval → `BREAK_GLASS_GRANT_ENDED`"; REV-SEC R-05 / REV-BG F-7 moved the last application-clock checks to the database |
| Revocation paths | own (`POST /me/break-glass-grants/{id}/revoke`), owner/admin, emergency stop `revoke-all`; no re-authentication; idempotent; a revocation row sets the frozen `revoked_at` (a direct update is refused); revocation cancels the grant's waiting and queued operations and invalidates its plans | `http-breakglass` revoke cases; R3-1: a retried emergency stop always runs |
| System revocation | in the same transaction as the access change: identity disabled or erased, last owner binding ended, account recovery (every recovery path through `breakglass.end_for_identity`, also when no web session is ended), sign-out everywhere (with a sign-out epoch so an activation in flight from the signed-out session is refused) | F-1 (P1) race fixed with a lock on the owner bindings and identity; N-2, R3-2, N-5, N-6, N-7 each with an integration test; three lock-order deadlocks found and fixed (N-5, N-7 reproduced as `40P01` before the fix) |
| Fresh proof at use | accepting a plan whose decision overrides rules needs the activator's re-authentication or CLI step-up within 300 s; activation proof bound to the exact activation content (Web: `breakGlassActivation` digest, single use; CLI: step-up receipt bound to `activationDigest`) | REV-BG F-3; BG §6.2; REV-BGUI round 2 probes |
| Review | due at grant end, overdue after 7 days (escalation, gate on new activations); independent review required for v2 grants while another owner or admin exists; a review waits until nothing runs under the grant | `BREAK_GLASS_REVIEW_NOT_INDEPENDENT`; lab walk: the admin's independent review recorded |
| What it never overrides | approvals, the critical cooling period, any rule outside the code's overridable set (D-4); connection plans take no grant (D-19, because the terminate statement excludes replication and backup sessions, so an override would be a false promise) | documents corrected to the code |
| Agents excluded | agents never activate or use a grant; they see that break-glass is required, which rules could be overridden and a link for their human (D-6); no route is an MCP tool; no MCP or service-account caller is admitted | contract test `breakglass-review.test.ts`; `mcp-adversarial` green |

### 3.5 Notifications

- In-product notification to the activator and **every active owner and admin** (F-2 fixed it
  from owners only), in the grant's transaction; banner on every page; acknowledgement; an
  escalation after 15 minutes when nobody but the activator acknowledged.
- Webhook channels, created and changed only through planned, audited operations (re-auth
  300 s); a change is announced on every channel enabled before it; endpoint and HMAC secret
  sealed together (only the host stored and shown; D-18). Delivery by the worker: HMAC-SHA256
  signature, no redirects, 10 s timeout, retries 1/2/5/10/30/60 minutes then hourly, abandoned
  after 72 h with an in-product notification and audit event in one transaction (F-4).
- SSRF hardening after review: https on port 443 only, DNS names only, internal and
  wildcard-DNS names refused, and the worker resolves the name and refuses loopback, private,
  CGNAT, link-local, metadata and other special IPv4/IPv6 addresses, then connects to the
  checked address (F-5, `webhook-fetch.test.ts` with 29 addresses).
- Payload: event, grants, rules, risk tier, mode, incident reference, installation URL; never
  the reason, a note or a secret.
- Not built: e-mail as an outbox channel (waits for OD-21); a daily re-notification of overdue
  reviews; falling back to degraded caps when every enabled channel keeps failing (REV-BG F-6,
  recorded as open).

### 3.6 Interfaces (BG-UI)

The block on a denied plan reads the server's availability and offers *activate*, *re-plan
under my grant* or *not available* with each refusal; the activation dialog offers no form the
server would refuse, needs a typed path per production target, never prefills the reason, and
ends with "Re-plan under this grant"; the app-wide banner; grants list, detail with timeline
and a review checklist; the notification inbox and channels; the CLI step-up page shows what
the receipt is bound to. CLI commands `break-glass availability|activate|list|show|revoke`.
The typed path is a Web App safeguard only; the server-bound proofs are the re-authentication
(Web) and the step-up (CLI) (REV-BGUI F-2).

### 3.7 Review findings and fixes

| Round | Verdict | Findings (severity) and resolution |
|---|---|---|
| REV-BG R1 (`809da1a`) | merge after fixes | F-1 (P1) a grant created concurrently with disable or owner removal was never revoked: fixed by locks and a use-time check of the holder. F-2 (P2) admins not told: fixed. F-3 (P2) CLI step-up not bound to the activation: fixed. F-4 (P2) abandonment in a separate transaction: fixed. F-5 (P2) webhooks to internal names: fixed. F-6 to F-10 (P3): fixed or recorded |
| REV-BG R2 (`0fdde92`) | merge after fixes | N-1 (P1) an untrusted webhook status code could crash the worker: fixed (no `Response` object, every callback settles once, status outside 100–599 is `http_invalid`). N-2 (P2) a revoked session or CLI grant could still yield a grant: fixed (the credential is locked and checked) |
| REV-BG R3 (`a5b3e34`) | **merge** | R3-1 (P3) retried emergency stop replayed an old answer: fixed. R3-2 (P3) sign-out everywhere from the activating session: fixed with a sign-out epoch |
| REV-BG R4 (`96a5085`) | **merge** | N-5 (P3) lock cycles with erase and recovery: fixed by one lock order. N-6 (P3) a recovery without a web session revoked nothing: fixed (`end_for_identity`) |
| REV-BG R5 (`dec3d4d`) | **merge** | N-7 (P3) owner removal deadlocked with an activation under the new order (fails closed): fixed in `970b1903`, **not re-reviewed** |
| REV-BGUI R1 (`a044847`) | merge after fixes, no P0/P1 | F-1 to F-3 (P2), F-4 to F-9 (P3): fixed |
| REV-BGUI R2 (`91e7feb`) | **merge** | R2-1 (P3) focus after revoking from the banner: fixed in `1aa5d53f` |

Not done (open): co-sign or veto window (D-3, proposed OD-75), the out-of-band declaration
after a Control Plane outage (§8.10 of the discovery), an active-grant summary on target reads
for people who are not owners or admins, a break-glass test in the CI e2e harness, e-mail
channel (OD-21).

---

## 4. Approvals and confirmation UX

Source: APR report and REV-APR on `origin/feat/maturation-approvals` (merged as #86), the
walkthroughs UXT-1, UXT-2 and UXT-4. **The "after" counts are estimates from the code paths**
(as in the discovery), except the UXT-4 rows, which the walkthrough measured "before"; the
"after" side of those was not re-measured in a new walkthrough (§10.4).

### 4.1 Interruption counts

Counted as in [`discovery/approval-ux.md`](./discovery/approval-ux.md): dialog confirms, typed
fields, checkboxes, re-authentications (R), approval decisions.

| Walkthrough | Before | After | What changed |
|---|---|---|---|
| (a) 5 bundles to staging, then production with an approval | 9 + R | 6 + R | D-7: the self-approval rides on the apply dialog |
| (b) server, cluster, database, target | 12–15, 1–3 R; production self-approvals on a fresh staging cluster | 10–13, 1–3 R; none on a declared nonprod cluster | D-10, D-7 |
| (c) rotate 3 roles on production | 21, 1–2 R, 3 self-approvals | 12, 1 R (D-7 per plan), or ≈ 11 with one batch decision | D-7, D-9; one proof with a window |
| (d) enroll a node, change config | 18–26, 2 R | 15–21, 2 R | D-10, D-7 |
| (e) retire a server with 2 databases | 50–70, 2–4 R | 48–68, 1–3 R | windows for non-critical retirements; critical decommissions unchanged by design |
| (f) approve 10 agent plans | 30–40, 10 page loads, 1–2 R | ≈ 14, 1 page, 1 R | D-9 batch with a combined preview |
| (g) recovery restore (critical) | ≈ 20, 3 R, 600 s cooling | unchanged | D-7 and D-9 exclude critical plans; D-11 keeps the cooling |
| (h) ten admin changes in one sitting | 30–50, a proof every 5 minutes | ≈ 34–54, one proof for up to 15 minutes | D-8 window |
| CLI production apply | a local prompt, skipped by `--yes` | one step-up per production apply, or one per set | D-12: **deliberately more** ceremony for unattended production writes |
| UXT-4: own production change needing one approval | 7 actions, 1–2 R | 4 actions, 1 R | D-7 |
| UXT-4: recovery after a failed operation, same person | 8 | 4–5 | D-7, D-8 |
| UXT-4: two-person production approval | 8 actions, 2 typed, the approver's R unannounced | 8 actions, 2 typed, both R announced up front | P4 "Before you start"; OD-93 would remove the second typed path (owner) |

Also: dialogs before effect-free plan creation were removed (WEB-1, P5) after checking that
creation stores only the plan and its audit event; typed confirmations stay at Apply where the
server class demands them.

### 4.2 Why security is not weaker

- **Every rule is enforced by the server**; the interfaces only render the server's answers.
  The confirmation block on a plan (`confirmation` on `GET /plans/{id}`) informs and decides
  nothing; unknown inputs make it stricter.
- **One-step self-approval (D-7)**: only the plan's own person, in a Web App session, a
  non-critical plan, exactly one required approval; operation and approval in one transaction;
  the frozen approval trigger (EXR01) checks the row as before; refused otherwise
  (`SELF_APPROVAL_TWO_STEP`). Critical plans keep two steps and the cooling period.
- **Authorization windows (D-8)**: one fresh proof (≤ 300 s) for an explicit list of own plans
  bound by id and hash, at most 15 minutes and 25 plans, the creating session or CLI grant
  only, one use at a time, revocable, audited, guarded on the database clock in an additive
  bundle; a window never covers an approval, a cooling period, a critical plan or a policy
  change; MCP and REST clients never create one. REV-APR P1-1 (the CLI confirmed a window
  blind) was fixed on the server: the step-up carries the plan set from the server's own
  records and a window can only be created for exactly the set shown.
- **Batch approval (D-9)**: only an alike set (one kind family, class and tier), never
  critical, all or nothing, each hash and the digest of the shown impact named; every operation
  authorized at its subject and checked by the frozen trigger.
- **D-12 raises security**: a coding agent driving a person's logged-in CLI no longer counts as
  the person for production applies.
- The reviewer's conclusion (REV-APR round 2): "Less work for the person, with no less
  security" for the Web App and, after the fixes, for the CLI. Mutation checks: removing the
  window's action gate, the alike check, the authorization of one-step approval or the session
  binding of windows each make a test fail.
- **Proposals that would lower a requirement were not applied** (D-20): OD-90, OD-91, OD-93
  are owner decisions; OD-92 and OD-94 change a flow and are asked first.

---

## 5. Agent and MCP experience

Sources: [`discovery/agent-experience.md`](./discovery/agent-experience.md),
[`walkthroughs/UXT-5.md`](./walkthroughs/UXT-5.md), AGT report and REV-AGT (merged as #82).

- **Before** [OBSERVED in the discovery]: 30 tools; safety sound, legibility weak: 90 of 136
  codes without remediation; no `whoami`; the bundle path half open (plans by `migrationIds`
  but no tool to ingest or list bundles); no pre-flight; a denied plan returned as a success;
  failures without a reason. UXT-5 needed **four failed plans** to learn the bundle format.
- **After** (merged): every refusal and operation carries a `resolution` (class, poll interval,
  reason) and a remediation; `retryable ⇔ kind ∈ {retry, wait}` is a test over every code and
  reason; `PERMISSION_DENIED` names the action and the reason class only after the concealment
  step (existence concealment held in every reviewer probe); `migration_validate` lints a bundle
  against the target's project state and lists the execution-role aliases, also for a nonprod
  grant (AGT-7, owner check); denied plans are `PLAN_DENIED` errors with rule ids; operations
  carry `failure`, `approval`, `blockedBy`, `clientId`; `plan_list` finds a lost plan id;
  repeated withdraw is idempotent; the served tool list is bounded (210 076 of 220 000
  characters).
- **Never added**: no tool for writing SQL, approvals, break-glass, credentials or node
  changes; SEC-02 (pending in #84) makes the engine refuse node plans to MCP structurally.
- **Open**: pre-flight without a stored plan and named autonomy profiles (owner decisions);
  `migration_lint` for restricted grants (AGT-6); the production half of UXT-5 (apply, the
  human's approval, continue) was **NOT EXECUTED** in the walkthrough because the tester's own
  permission classifier refused a production apply; a second agent walkthrough on the merged
  product is pending (§10.4).

---

## 6. UI and UX

### 6.1 Lifecycles and patterns

| Area | Before (discovery `web-ux.md`) | After |
|---|---|---|
| Create/edit | four different patterns, forms at the bottom of lists | one header action and `ResourceSheet` (WEB-2, merged) |
| Detail pages | only targets, infrastructure, plans and operations | people, service accounts, OAuth clients (WEB-2, merged); access review page (ACC, pending) |
| Removals | only server and cluster had a preflight | typed erasure with its real impact (WEB-2, merged); backup repository retire, cluster administration (WEB-1, pending) |
| Backend features without a Web entry | execution roles, repository lifecycle, memory limit, adoption, migration recovery | all present (WEB-1, pending) |
| Refusals | inconsistent, permission often missing | one pattern with remediation and labeled details; a message for every error code (WEB-1, pending) |
| Visual noise | 9 px uppercase badges, boxes around sentences | quiet badges, unboxed sentences, one tier column (WEB-2, merged) |
| Entry bundle | 293.5 kB of 308 | ≈ 217–223 kB (WEB-BUNDLE, pending; already in WEB-1) |

### 6.2 Walkthrough findings: resolved and open

A finding is "resolved" below when a report names a commit and a test for it; it was not
re-checked in a browser after the merges (the second round is pending). "Pending merge" means
the fix sits on an unmerged branch.

| Walkthrough | Resolved (merged) | Resolved (pending merge) | Open |
|---|---|---|---|
| UXT-1 developer | — | F-01 (P1) plan from the SQL draft, F-02 lint shown and consistent, F-03 dependent GRANT, F-05/F-06 shortcuts and editor focus, F-07/F-08 developer reads, F-09 failure page, F-10/F-13 revise and discard, F-11, F-12 lock and lineage texts, F-14 overview ledger, F-15 phone bar (WEB-1, MIG) | F-04 connection details (OD-41); F-16 actions offered to developers; F-17 confirmation weight (partly APR); F-18 to F-20 polish |
| UXT-2 administrator | F8 cluster on a server (WEB-2); F5 subject, F10 change in words, F11 apply message (APR) | F1 shortcuts, F2 enrollment reason, F3 backup prerequisites, F4 SQL refusal text (WEB-1, DBX); F6/F7 credentials and staged rotation, F9 settings and roles, F12 register page, F13 tables (DBX) | F5 class calibration (OD-90 to OD-92); F11 partly; the `ShadowScrollArea` scroll cue; OD-100 |
| UXT-3 security admin | F-1, F-12 service-account roles (WEB-2); F-4 access plan texts, F-13 step-up verified (APR) | F-2 time-bound and incident access, F-3 audit attribution, F-10 approval rules, F-14 key labels, F-16 target path (ACC); F-6 refusal pattern, F-7 production "not found" hint (WEB-1) | F-5 raw ids partly; F-8 MCP text for consent tier; F-9 actions offered to viewers; F-11 break-glass (pending BG); F-15 layout; F-S4 second approver for production access grants |
| UXT-4 incident night | F7 approver's re-authentication announced; F10/F11 change in words (APR) | F1 Web plan from the draft, F4 "not run" verification, F5 every error code, F6 revise from a failed operation, F8 session-ended note (WEB-1); F2 break-glass usable (BG, BG-UI) | F6 "Plan this again" (OD-94); F9 expired plan page and the 15-minute production plan lifetime; F10 second typed path (OD-93); F12 audit pseudonyms; F13 counter noise |
| UXT-5 agent | F1 bundle format and aliases, F2 `PLAN_DENIED`, F5 failure reason, F6 `plan_list`, F7 `clientId`, F9 `planned`, F10 approval facts, F11 idempotent withdraw, F12 remediation (AGT) | F15 `target_get` ledger (MIG) | F4 production hidden by consent tier; F8 actor kind; F13 `schema_diff` shape; F14, F16 |

---

## 7. Security and stability findings

### 7.1 SEC-01 to SEC-10 (discovery: no P0/P1)

| Id | Sev | Finding | State |
|---|---|---|---|
| SEC-01 | P2 | `SHOW` and `current_setting` on the data-read path returned secret settings (e.g. a JWT secret); later also through a column alias of `pg_roles.rolconfig` (REV-SEC R-01) | fixed: an allowlist of about 80 readable settings, settings views and role config refused, alias lists refused next to `pg_roles`/`pg_user` or masked columns; `verify.sql` profile unchanged (D-SEC-4). **Pending #84** |
| SEC-02 | P3 | "No MCP tool applies a node change" (OD-29 c) was not structural | fixed in the engine (node kinds name `web, cli, ci` only); consent side open (OD-81). Pending #84 |
| SEC-03 | P3 | Four eyes bypassed through one's own agent | no change; **OD-78** |
| SEC-04 | P3 | Registry re-authentication window on the application clock | fixed (database clock). Pending #84 |
| SEC-05 | P3 | Open redirect at `/oauth/authorize` for auto-approved clients | fixed (local error page unless the redirect is verified). Pending #84 |
| SEC-06 | P3 | No HSTS | fixed (`max-age=63072000; includeSubDomains`, no preload; D-SEC-1). Pending #84 |
| SEC-07 | P3 | Plaintext Control Store accepted silently | staged: warns by default, `require` refuses, `disable` acknowledges (D-SEC-3); refusal by default is **OD-82**. Pending #84 |
| SEC-08 | P3 | Permissive defaults | documented in the threat model §3a; key lifetime **OD-80** |
| SEC-09 | P3 | Targeted lockout of a known account | no change; **OD-79** |
| SEC-10 | P3 | `packages.apply_update` outside the production approval rule (latent) | fixed (`node.prod-apply-approval`; version 4 after merging `main` with APR's version 3). Pending #84 |

### 7.2 STB-01 to STB-19 (merged in #83 unless noted)

| Id | Sev | Finding | State |
|---|---|---|---|
| STB-01 | P1 | Binding check without deadline or lease renewal wedged the worker | fixed |
| STB-02 | P1 | A once-claimed queued operation kept its lease; cancel answered 500 | fixed (bundle `operation-expired-lease-cancel`) |
| STB-03 | P2 | Recovery start held the audit chain lock during a target read | fixed (audit last) |
| STB-04 | P2 | Audit lock and operation locks in opposite orders (deadlock) | fixed |
| STB-05 | P2 | Dispatch admission covered an allowlist of kinds | fixed (default-deny); the `access.*` exemption closed by ACC D-25 (**pending**) |
| STB-06 | P2 | Break-glass ended between accept and dispatch still honored | fixed in BG (**pending**) |
| STB-07 | P2 | One operation at a time; long kinds block every target | ADR-0041 (proposed), **OD-83** |
| STB-08 | P2 | Maintenance loop: no deadline, no lease renewal | renewal and overdue detection fixed; per-task abort and a fast lane not built |
| STB-09 | P2 | Observability gaps | fixed (gauges, `describeError`, RB-18) |
| STB-10 | P2 | Unbounded growth of system refresh operations | ADR-0041, **OD-84**; no pruning (no retention rule allows it) |
| STB-11 | P3 | No kind-version check at dispatch | fixed |
| STB-12 | P3 | Unfenced step events | fixed |
| STB-13 | P3 | Reconcile reports `applied` for a partial apply | fixed |
| STB-14 | P3 | Reconcile writes no `migration.apply` audit event | fixed |
| STB-15 | P3 | Baseline crash window leaves the report `open` | fixed by reading; crash-window test NOT EXECUTED |
| STB-16 | P3 | Hashed advisory keys share the `EXDB` namespace | fixed (`EXDH`; serve and worker must run one build) |
| STB-17 | P3 | Verification row written without a fence | reproduced and fixed |
| STB-18 | P3 | `credential.rotate` can run during a migration of the same cluster | NOT PROVEN, not changed (behavior choice for the owner) |
| STB-19 | P3 | `operation_kind_unknown` leaves the lease set | fixed |

Other security-relevant findings of the reviews that were fixed: MIG P1-1/P1-1b (lock risk
hidden from a production approval), MIG P1-2 and PRE-1 (row values to `targets.read` holders,
PRE-1 pre-existing since Wave 6), ACC R-1 (lapsed applier), APR P1-1 (blind CLI window), BG F-1
and N-1, AGT P1-1, WEB-2 F-1 (build), REL P1-1/P1-2.

---

## 8. Test evidence

### 8.1 Counts as reported

The per-workstream counts are in §2. They come from the workstream reports and reviews; this
report did not re-run them. Numbers differ between rounds because suites grew; the table lists
the last reported figure.

| Suite | Last reported | Where |
|---|---|---|
| `apps/web` unit | 180 files / 2 615 (WEB-1); 175 / 2 592 (BG-UI); 2 569–2 585 (ACC, DBX) | per branch |
| `test:e2e` (Chromium, PostgreSQL 17) | 10 files / 52 on WEB-1, WEB-BUNDLE, BG-UI, APR, ACC, DBX | per branch |
| `apps/server` integration | 481 (ACC, full), 451 (AGT, 37 files), 432 (DBX, full) | real PostgreSQL 17, targets 16/17/18 |
| `packages/migrations-engine` integration | 24 files / 292 (REV-MIG R4) | PostgreSQL 16, 17, 18 |
| `packages/diagnostics` integration | 526 (SEC, incl. `settings-leak` 306) | PostgreSQL 16, 17, 18 |
| `packages/postgres` unit | 1 619 (SEC), 1 449 (MIG) | |
| `packages/auth` integration | 156 (ACC), 146 (REV-BG R5) | |
| `packages/control-store` integration | 119 | new bundles apply and verify from empty and on the G3B upgrade path |
| `tooling` unit | 280 (REL) | |
| `golden:history origin/main` | intact on every branch: 453 vectors unchanged, 21 frozen bundles byte-identical, released MCP tool versions unchanged | |

### 8.2 CI of the merged pull requests [OBSERVED, `gh api …/check-runs`]

| PR | `ci-ok` and test jobs | `PR checks` |
|---|---|---|
| #79 | all jobs green (predates `ci-ok` and `PR checks`) | — |
| #80 | green | failure (attribution footer, a true positive of the new check) |
| #81 | green | failure (footer) |
| #82 | green | success |
| #83 | green | failure (footer) |
| #85 | green | success |
| #86 | green | success |
| #84 (open) | green (head `4ab5c37c`) | failure (footer); now blocks the merge under the active ruleset |

`main` after #85 (`ee6f27f8`): `ci` push run **success**; `release` runs success. #80, #81 and
#83 were merged with a red `PR checks` before the ruleset was active; the cause is the footer
the session's GitHub connection appends (owner action 1).

### 8.3 Tests made deterministic, and why

| Test | Cause | Fix |
|---|---|---|
| `http-performance` "serves the sampled statement statistics" | the diagnostics suite reset `pg_stat_statements` for the whole shared cluster while CI ran two packages at once | `withStatementStatistics` advisory lock (shared for sampling, exclusive for a reset); 30/30 under concurrency (`ec66c3ea`) |
| same file, "refuses a cancel bound to another query as stale" | the helper matched a backend by application name only; a previous run's `pg_sleep` backend matched | filter by database and role (`ec66c3ea`) |
| registry integration red on `main` after #83 (`observer_credential_missing`) | a bootstrap test **committed** an extra role membership on a shared server; another suite verified its observer inside that window | the grant and the refused script run in one uncommitted transaction (`0af9eae2`, #85) |
| diagnostics "samples twice with a reset in between" | took "the first redacted statement"; ExponetDB's own `set_config` statement also has a delta and the order flipped on the CI runner | select by the statement's summary, assert no redacted statement carries the secret (stricter), hold the statistics lock (`fa92a8e5`, #85) |
| `mcp-plans` tamper of a sealed request state | changing the last base64url characters was sometimes a no-op (unused low bits), 0.02–0.4 % per run | flip one bit of the decoded bytes; a unit test seals 500 states (`21197fe3`) |

No test was skipped, disabled or weakened in the initiative (each report says so; the reviews
found no counterexample).

### 8.4 What was not executed

- Nothing ran against a real host, `reos-01`, REOSA or any real target.
- The production half of the agent walkthrough (UXT-5) and the browser lab for backup
  repositories and node pages beyond enrollment.
- A browser walkthrough of the merged product (§10.4).
- The pending branches' CI (no pull request yet), except #84.

---

## 9. Process

- **Sessions.** One orchestrating session; one session per workstream on its own
  `feat/maturation-*` branch and container; five persona walkthrough sessions (UXT-1 to UXT-5,
  on `feat/maturation-uxt-*`, without reading the discovery first); twelve independent review
  sessions (`feat/maturation-review-*`) that did not write the change and changed no code.
- **Reviews.** Every product workstream except WEB-BUNDLE had at least one independent
  adversarial review; findings went back to the author; a merge needed green CI, no open P0/P1
  and the PR checks (D-13). Rounds: REL 2, SEC 2, STAB 1, AGT 2, WEB-2 1, WEB-1 2, APR 2, MIG 4,
  ACC 3, DBX 2, BG 5, BG-UI 2.
- **Numbering registry** (status.md), so parallel sessions did not collide: OD-74–77
  break-glass, OD-78–82 security, OD-83–85 stability, OD-86–89 migration authoring, OD-90–94
  approvals, OD-95 access lifecycle; ADR-0041 stability; D-1–D-16 and D-25+ orchestrator,
  D-17–19 break-glass, D-20–24 approvals. Used outside it: OD-100 (DBX); unused: OD-87–89,
  OD-96–99, D-21–24, ADR-0042+.
- **Release train and pull requests.** Merges collect into pending releases per component
  (drafts visible), cut daily, at once for `release: now`/`security`, or by hand; versions and
  changelogs written by `exponet-bot` (D-14 to D-16). PR titles are changelog entries.
- **Attribution footers.** The owner decided on 2026-12-05 that attribution footers are
  forbidden. The session's GitHub connection appends one to every pull request description and
  comment it posts and cannot be switched off, so **the owner opens each pull request from a
  prefilled link** the session gives; review, CI and merge stay with the session; sessions post
  nothing to GitHub. The session's seven explanatory comments on #79 to #84 were deleted.
  [OBSERVED] All 147 commits on `main` since the baseline are authored by 𝕏0L0™.
- **Owner setup done** (2026-12-06, status.md): merge settings, `exponet-bot`, environment
  `release` with its variable and secret, base tags, `RELEASE_TRAIN=on`, ruleset `main` active
  with `exponet-bot` as bypass.

---

## 10. Open items

### 10.1 Owner decisions: provisional decisions of the initiative

All in [`decisions.md`](./decisions.md) or, where noted, still on a branch (§11.3).

| Ids | Topic | Most important to check |
|---|---|---|
| D-1 to D-6 | break-glass: never silent, degraded mode, no veto window, never overrides approvals, numeric defaults, agents excluded | **D-2** (activation without an external channel) |
| D-7 to D-12 | approvals: one-step self-approval, windows, batch, declared nonprod tier for node changes, flat cooling, unattended CLI | **D-12** (more ceremony for CLI production applies), D-8 caps |
| D-13 to D-16 | process and release train | D-13 was amended by the owner |
| D-17 to D-19 | break-glass defaults, webhook endpoints, connection plans (branch BG) | D-19 within OD-76 |
| D-20 | proposals that lower a requirement go to the owner (OD-90 to OD-94) | — |
| D-25 | access kinds re-checked at dispatch (branch ACC; OD-85 option (a)) | — |
| D-SEC-1 to D-SEC-5 | HSTS lifetime, `node.inspect` for MCP, transport staging, verify profile, `pg_settings` refused (branch SEC) | D-SEC-5 is a visible change for SQL editor users |
| D-MIG-1 to D-MIG-5 | lint semantics, project reads, discard, failure facts, verify details (branch MIG) | D-MIG-2 for restricted grants; D-MIG-3 who may discard |
| AGT-1 to AGT-7 | bundle ingest, no verification-retry tool, `whoami`, tool-list budget, denial details, restricted grants, `migration_validate` | **AGT-7** (only AGT-7 is in `decisions.md`; AGT-1 to AGT-6 are in the AGT report) |

### 10.2 Owner decisions: open decisions touched by the initiative

| OD | Topic | Where written | Note |
|---|---|---|---|
| OD-74 to OD-77 | break-glass: degraded activation, co-sign/veto, overridable set, numeric defaults | proposed in the break-glass discovery §10; **no entry in `open-decisions.md`** on any branch | taken provisionally as D-2 to D-5 |
| OD-78 to OD-82 | four eyes through one's own agent, lockout, key lifetime, node scopes at consent, Control Store TLS refusal | branch SEC (#84) | |
| OD-83, OD-84 | worker lanes, refresh retention (ADR-0041 proposed) | `main` | |
| OD-85 | dispatch re-check of access kinds | `main`; option (a) built on branch ACC (D-25); remainder R-11 | |
| OD-86 | verify-check details are target data | branch MIG | built as D-MIG-5 |
| OD-90 to OD-94 | cluster tier class, nonprod decommission class, credential submission confirmation, second typed path, "Plan this again" | `main` | proposals, nothing built |
| OD-95 | time-bound access defaults | branch ACC | defaults taken |
| OD-100 | worker self-rotation of ExponetDB's own password | branch DBX | not built |
| OD-21 | e-mail delivery channel | `main` (pre-existing) | no longer blocks break-glass (D-1/D-2); e-mail must become an outbox channel before it counts |
| OD-41 | connection details for people without `registry.manage` | `main` (pre-existing) | evidence and recommendation (c) added by MIG |
| OD-68 | memory limit of agent data reads | `main` (pre-existing) | every real cluster needs its limit declared, or agents read no rows (CI report) |

### 10.3 Follow-ups named in the reports (not done)

- **Break-glass**: co-sign/veto window; out-of-band declaration; target summary for
  non-owners; daily re-notification of overdue reviews; degraded fallback when channels keep
  failing; a CI e2e test; e-mail channel (OD-21).
- **Access**: R-11 (re-run the access engine's rules at dispatch); `meaningfulText` for the
  other reason fields (break-glass reason, force-release, purge, recovery, restore, revoke
  reasons); CLI flags for time-bound bindings.
- **Approvals**: P9 ordered plan sets (a chain of dependent plans still costs one proof per link
  planned more than 15 minutes apart); R2-P3-4 tamper test for the stored set digest; an
  unattended check for inline production actions (REV-APR P3-1, an OD number to assign).
- **Migrations**: discarded bundles in the promotion stream; `REFERENCES` lock inside
  `CREATE TABLE`; one next-step vocabulary for agents (REV-MIG R3-3).
- **Stability**: STB-18; per-task abort and fast lane in maintenance; real admission in all
  test `drive()` helpers; STB-15 crash test.
- **Web**: one page frame; breadcrumbs with names; list search (`q`) on the backend; repository
  retirement preflight; the lab seeding a backup repository and a node agent.
- **Contracts**: refusal advice for the broad alias refusal (REV-SEC N-2).
- **Release**: attaching the node agent archive; freezing labels at merge time (optional).

### 10.4 A second walkthrough round on the merged product

The walkthroughs ran against the baseline. The fixes are tested locally and in CI, but **no
persona walkthrough has run on the merged product**. Planned in status.md's second-wave
backlog; it should run after the pending pull requests merge, with the same five personas,
and remeasure the interruption counts of §4.1.

### 10.5 Deployment

**Nothing was deployed.** Merging never deploys (D-13); deployments stay the owner's and are
recorded under `12-operations/deployments/`. `reos-01`, `reos-db-01` and every real target
were not touched; no ExponetDB, Coolify, Supabase or REOSA connector was used. Before the next
deploy nothing is required by these changes (status.md owner action 7); setting
`EXPONETDB_CONTROL_STORE_TLS=disable` on `reos-01` removes the new transport warning once #84
is deployed and is required before an OD-82 refusal default ships. The CLAUDE.md invariants
about serve and worker running one build (STB-16, `upgrades.md` §1) apply to the deploy.

---

## 11. Risks and recommendations

### 11.1 Prioritized

| Prio | Risk | Recommendation |
|---|---|---|
| P0 | None known. No review left a P0 or P1 open; no P0 was found anywhere in the initiative. | — |
| P1 | **The strategic break-glass is not in `main`.** Until BG and BG-UI merge, activation is refused on every real installation (BG-1). | Merge BG, then BG-UI, soon; the owner checks D-2 first. |
| P1 | **Integration order of seven pending branches.** Known collisions: MCP tool-version pins of DBX and MIG (REV-DBX R2-1), additive bundle `dependsOn` chains (ACC, MIG, BG all add bundles), the Web entry budget (WEB-1, BG-UI, ACC each near 300 kB without WEB-BUNDLE). | Merge in the planned order (MIG → WEB-1 → DBX; BG → BG-UI; WEB-BUNDLE early); after each merge rebase the next and re-run `golden:history origin/main`, `registry-schema.int` and the web build before opening the link. |
| P1 | **Fixes after the last review round were not re-reviewed**: BG N-7 (`970b1903`), MIG R4-1, ACC's bundle reordering and `main` merge, AGT R-1 to R-7, STAB and WEB-2 fixes (single-round reviews), WEB-BUNDLE (no independent review). | A short independent delta review of each before its merge, or at least before the next deploy. |
| P1 | **#84 cannot merge** under the active ruleset while its description carries the footer. | Owner removes the footer (owner action 1). |
| P2 | The product changes have never run on a real installation; the walkthrough "after" numbers are estimates. | Second walkthrough round (§10.4); a staged deploy to `reos-01` by the owner with a deployment record. |
| P2 | Provisional decisions are live behavior once merged (degraded break-glass, CLI step-up for production, one-step self-approval, `pg_settings` refused). | Owner check of §10.1 before the next deploy. |
| P2 | Break-glass external notification is webhook-only; e-mail waits for OD-21; with no channel every activation is degraded. | Configure one webhook channel on the real installation, or set `degradedAllowed` deliberately. |
| P2 | Every real cluster needs a declared memory limit or agents read no rows (OD-68). | Declare it with `exponetdb cluster declare-memory-limit`. |
| P2 | R-11 (access dispatch re-check is partial) and the reason fields without `meaningfulText`. | Follow-up change; both fail closed or are cosmetic today. |
| P3 | Local test environments diverge from CI (Playwright build symlinks, the proxy blocking `docker build`, Docker daemons stopping mid-run, stopped test containers not restarted by `cloud-session.sh`). | Make `cloud-session.sh` restart stopped containers; document the Chromium mapping. |
| P3 | The documents of the initiative lag the branches (§11.3). | Update status.md and decisions.md as each branch merges. |

### 11.2 Outside the initiative, noted by its discovery

The implementation-truth discovery observed that the G5 waiver of items 2 and 4 ("before a
node agent is installed on, or enrolled for, any real host") has expired, because node agent
0.7.x runs on `reos-db-01`. The initiative did not act on it; it is the owner's gate.

### 11.3 Where the sources disagree

- `status.md` names REV-BG "round 4: merge"; the review file has a round 5 (merge, N-7 P3), and
  the BG report records the N-7 fix.
- `status.md` says MIG's R4-1 is "being fixed"; the MIG report records it as fixed.
- `status.md` gives WEB-BUNDLE 216.8 kB; the WEB-BUNDLE report 216.7 kB (218.2 kB after merging
  `main`).
- The README describes "one draft pull request" for the session branch; the initiative used one
  pull request per workstream (D-13).
- `decisions.md` on this branch lists D-1 to D-16 only; D-17 to D-19, D-20, D-25, D-SEC-n,
  D-MIG-n and AGT-7 exist on the workstream branches (D-20 and AGT-7 also on `main`). AGT-1 to
  AGT-6 exist only in the AGT report.
- Owner action 6 asks to review "the new open decisions OD-74..OD-85", but OD-74 to OD-77 have no
  entry in `open-decisions.md` on any branch.
- The BG-UI report §5 cites "D-15, proposed OD-78" for the connection rule; the current numbers
  are D-19 and OD-76.
- The SEC report names `node.prod-apply-approval` version 3; APR also took version 3; after
  merging both, #84 carries version 4 (status.md).
- STAB's report keeps the five `access.*` kinds exempt at dispatch (true on `main` today); ACC's
  D-25 empties the list (pending).

---

## 12. Sources

- This branch (from the session branch `xolo/eloquent-archimedes-17t124`):
  [`README.md`](./README.md), [`status.md`](./status.md), [`decisions.md`](./decisions.md),
  [`discovery/`](./discovery/), [`walkthroughs/`](./walkthroughs/), and the reports
  [`CI`](./reports/CI.md), [`LAB`](./reports/LAB.md), [`REL`](./reports/REL.md).
- Workstream reports on their branches, `exponetdb-docs/14-roadmap/maturation/reports/<X>.md`:
  `feat/maturation-security` (SEC), `-stability` (STAB), `-agent-experience` (AGT),
  `-web-patterns` (WEB-2), `-web-lifecycle` (WEB-1), `-web-bundle` (WEB-BUNDLE),
  `-break-glass` (BG), `-break-glass-ui` (BG-UI), `-approvals` (APR),
  `-migration-authoring` (MIG), `-access-lifecycle` (ACC), `-db-operations` (DBX). Reports of
  merged branches are on `main` as well.
- Reviews on `feat/maturation-review-{rel,sec,stab,agt,web1,web2,bg,bgui,apr,mig,acc,dbx}`,
  `exponetdb-docs/14-roadmap/maturation/reviews/REV-*.md` (branch heads as fetched on
  2026-12-06: `f92a7aae`, `ee70012f`, `edb23853`, `b72e6dfc`, `b9dde061`, `c5579822`,
  `0b371541`, `60540138`, `367329e7`, `d4c2f2c4`, `9d2eef50`, `d84f53f8`).
- Pull requests #78 to #86 and their check runs, `main`'s workflow runs, tags and releases, read
  with `gh api` (read only; nothing was posted).
