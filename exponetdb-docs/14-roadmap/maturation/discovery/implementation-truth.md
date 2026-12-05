# Implementation truth: discovery inventory

| | |
|---|---|
| Status | Analysis only (discovery phase of the maturation initiative). Changes no code, no existing document, accepts no gate |
| Date | 2026-12-05, on `main` at `f7e630c4` (2026-11-17, `#78`), 535 commits |
| Method | Code and tests are the truth. Every claim below was checked against the repository on this date unless it says "documented only". No host, MCP tool or network was touched; nothing here was run against PostgreSQL (static reading, `grep`, and one script over `openapi.json` and the handler table) |
| Labels | **VERIFIED** (read in code or tests now), **DOC ONLY** (taken from a document, not re-checked), **STALE DOC** (a document that code contradicts), **OWNER** (waits for an owner decision), **ENG** (engineering only) |

Categories used in the matrix (from the owner's brief):
1 fully implemented and working, 2 implemented but insufficiently tested,
3 partially implemented, 4 present on the surface without full backend,
5 documented but not implemented, 6 called production-ready but not,
7 working but with significant UX, architecture or security problems.
An area can sit in more than one category; the primary one is listed first.

## 1. Headline findings

1. **The code is much cleaner than the documents.** There is no `TODO`, `FIXME`,
   `XXX` or `HACK` in `packages/`, `apps/`, `agent/` or `tooling/` (VERIFIED, §5).
   Open work lives almost entirely in documents (`PRE-WAVE-11-REVIEW.md`, gate
   records, `open-decisions.md`), not in the code. That makes the documents the
   only list of gaps, and several of them are stale (§3).
2. **Every contracted REST operation has a handler.** 197 operations in
   `packages/contracts/generated/openapi.json`; every `operationId` is a key of
   `HANDLERS` (`apps/server/src/interfaces/http/api.ts:383`); `servedRoutes()`
   (`api.ts:2057`) filters on exactly that. `ga-readiness.md` §1 and §4 still
   say five operations answer `404` (`getQueryStats`, `getTableStats`,
   `runAdvisors`, `listClusterBackups`, `planLedgerReconcile`); all five have
   handlers now (`api.ts:1582`, `1675`, `1965`, `1979`, `1988`). STALE DOC.
3. **Wave 11 is not started in code.** No cutover plan, no placement switch to a
   restored cluster, no recovery switch (`grep` finds none in `packages/` or
   `apps/server/src`). Wave 11 deliverables (cutover plan, rollback rehearsal,
   executed cutover) are DOC ONLY (`implementation-waves.md:257`).
4. **The one waiver that has certainly expired is G5 items 2 and 4.** The
   waiver ends "before a node agent is installed on, or enrolled for, any real
   host" (`gates/5.md:635`, `PRE-WAVE-11-REVIEW.md:431,463`). Node agent 0.7.0
   and 0.7.1 run on `reos-db-01` (`gates/10.md` §1, deployment record
   `2026-11-05-reos-01-cce2ee05-and-node-0.7.1.md`). The systemd host scenarios
   are still red in CI for the journal case (`gates/8.md:566-575`,
   `gates/9-part-a.md:25-27`; no later fix found in `git log`).
5. **CI does run.** Documents saying "no GitHub Actions runner has ever started"
   are stale: CI ran first on `#29` (`gates/8.md:566`) and on Part A from
   2026-10-22 (`gates/9-part-a.md:22-25`). Still stale in `ga-readiness.md:38`,
   `orders/wave-8-order.md:46`, `orders/wave-9-order.md:34`, `gates/7.md:23`.
   The current red or green state of `main` is **not known** to this inventory.
6. **Backup and restore is real but only partly proven on a real host.** A real
   restore drill passed on `reos-db-01` on node 0.7.1 (deployment record), and a
   backup verify passed on the production cluster. Not proven: PITR to a random
   point on a real host, the C-35 offline drill, the object-lock experiment
   (T-S3-1..6), scheduled backups, the recovery switch.

## 2. Capability matrix (area by category)

"Evidence" cites code or tests; "Gap" is what keeps it from category 1.

| Area | Cat. | Evidence | Gap |
|---|---|---|---|
| Contracts, generators, golden vectors (c1, ls1, fp1, ac1, se1, pv1) | 1 | `packages/contracts` 21 test files; `verify:generated`, `golden:check`, `golden:history` in `package.json:29,38`; frozen bundles pinned | none found |
| Control Store, frozen bundles, audit chain | 1 | `packages/control-store` 5.0k test lines vs 2.4k src; `packages/audit` 1.7k test vs 1.6k src | audit clock-skew clamp (OD-69) and ingest quota (OD-70) "built for confirmation" |
| Identity, sessions, passkeys, OAuth, RBAC (3A, 3B) | 1 (2 for edges) | `packages/auth` 19 test files; 27 `/auth/*` handlers in `HANDLERS`; `apps/server/test/web-*.e2e` in real Chromium (`web-browser-surface.e2e.test.ts:1-15`) | OD-21 (no delivery channel: no notifications, break-glass activation refused); OD-47 address change; no manual assistive-technology pass (`gates/8.md:600`) |
| Registry (servers, clusters, targets, projects), retirement, declared tier | 1 | `packages/registry` 8 files, `registry.int` tests; UX overhaul merged (`cad5ac15`, `#42`) | `ServerProvider` is a closed enum (OD-49); `registry.manage:prod/nonprod` scope strings do not exist (frozen bundle, `gates/8.md:588`) |
| PostgreSQL adapter, introspection, fingerprints, drift | 1 | `packages/postgres` 25 test files, 16, 17, 18 matrix in CI; `fp1` frozen | observed (hosted) path proven on local containers and the session spec only, not against a live pooler (`gates/10.md` §3, W10-1) |
| Migration engine (plan, apply, verify, resume, baseline, import, ingest, forward fix) | 1 for the core; 3 for recovery | `packages/migrations-engine` 11.5k test lines vs 14.3k src; real REOSA staging 20+ and production bundles applied (`gates/10.md` §1a) | `reconcile` only adopts (`reconcile.ts:130-137`, OD-59); `migration status` refused on observed targets (`reads.ts:166-170`); detached-partition state undetectable (`resume.ts:166-168`); eleven G6 cases still partial (`PRE-WAVE-11-REVIEW.md:633`) |
| E16 / E18 detection (`ledger.watch`, `sourceComplete`) | 2 | built 2026-11-04, `hotfix-and-source.int.test.ts`; worker task `worker-tasks.ts:325` | "built, awaiting the owner"; run only on local PostgreSQL 17 (`gates/10.md` §3, W10-3) |
| Policy engine, plans, approvals, operations | 1 | `packages/policy`, `packages/operations` 2.1k test vs 2.8k src; MCP approval e2e | OD-58 (needs_attention closure), OD-63, OD-64 decided/open mix; two step-up receipts to enroll a node (OD-67) |
| Node agent (Go) | 2 | 61 `_test.go` files, 16.4k test vs 25.0k src; capability catalog `catalog.go:13-60` | systemd host proofs waived and now expired (item 4 above); hardening knobs untested (TC-072); `PrivateNetwork`/egress pinning not built (R-NODE-3, R-NODE-4) |
| Node control plane side (`packages/nodes`) | 2 | 8.3k src, 2.9k test in 6 files; heavy coverage is in `apps/server/test/node-*.int` | unit-level coverage is thin; host-only tests (`config.host`, `identity.host`) never ran on the campaign machine (`PRE-WAVE-11-REVIEW.md:972-977`) |
| REST `/api/v1` | 1 for served surface; 6 for "GA ready" claims | 197 handlers; parity tests `mcp.int.test.ts` | no per-principal rate limit (only a large-body in-flight bound, `api.ts:2325-2330`, `in-flight.ts:1-25`); no `CHANGELOG.md` anywhere (VERIFIED: none at root or `packages/contracts`); GA is the owner's decision (ga-readiness §4) |
| MCP (`/mcp`, both protocol eras, tool catalog) | 1 | adversarial matrix, replay tests, conformance in CI (`ci.yml`) | model-run evals not run (G7 #15); only Claude Code tested of five clients (G7 #13); OD-30 to OD-37 open; OD-57 `advisors_run` recorded as read-only (R-MCP-1) |
| CLI (`apps/cli`) | 1 for core; 3 for admin | 13 test files, process suite against the packed artifact (`ci.yml:217-225`) | 79 of 197 operations have no CLI command (list in §6); CLI cannot export audit (no step-up for `audit.export`, `gates/8.md:597`); `drill record-offline` cannot re-authenticate (R-CLI-1) |
| Web App (`apps/web`) | 1 for built screens; 7 for gaps below | 169 test files, 45k test lines, axe on 31 pages, visual regression, real-Chromium e2e | only two "not available yet" screens remain (§4); no manual accessibility pass; visual baselines Chromium-only and not run in CI (`gates/8.md:604`); entry bundle carries all copy (62 kB gzip, `studio-parity.md` §4) |
| Design system, `ui`, `ui-patterns`, `ui-data`, tokens | 1 | each package has tests at about 1:1 line ratio | OD-38 (license basis) blocks release; OD-39 hosting; OD-48 SQL formatter missing |
| Diagnostics (statistics, advisors, sessions, locks, cancel, terminate) | 2 | `packages/diagnostics` 16 files; `performance.int.test.ts` | `pg_stat_statements` raw view not proven on real PostgreSQL (`gates/8.md:594`); OD-57 and OD-61 open; no log tail or host metric history (OD-46) |
| Backups: catalog, protection, plans, restore planning, drills | 2 | `packages/backups` 9 test files; `http-backups.int.test.ts`; lab tests `runbook.lab.test.ts`, `TestPglab` | see §3 for the exact open list; `pglab` and `backup-lab` jobs are lab-only |
| Backups: scheduling by ExponetDB | 5 | `nextRun` (`packages/backups/src/cron.ts:88`) is exported but has no caller; `auto-refresh.ts` schedules catalog refresh only (OD-73) | R-BKP-3 and W9-05: the host's own timers keep running |
| Backups: take ownership (`adopted_runs` to `owned`) | 4 | contract and plan kind exist; `plans.ts:210-213` throws `CAPABILITY_UNAVAILABLE` | needs a configuration capability with fixed templates (`gates/9.md` #1) |
| Restore: switch a target to a restored cluster | 5 | absent in code; RB-08 step 7 is manual (`PRE-WAVE-11-REVIEW.md:628`) | Wave 11 entry condition |
| Object lock proof (S3) | 5 | `lockCapability` can be `proven` in the type (`protection.ts:25`), but nothing records an experiment (R-BKP-2) | T-S3-1..6; gate item 6 NOT PROVEN, never waived |
| Logical backups (restic, pg_dump) verification | 5 | `backup.verify` refuses them with `CAPABILITY_UNAVAILABLE` (R-BKP-8) | snapshot-scoped check |
| SDK (`@exponetdb/sdk` 1.0.0-alpha.1) | 3 | `packages/sdk` 2 test files, generated; `private: true` | REOSA Admin `/database` and runtime schema contract not built (W10-6, W10-7; `grep` finds no schema-contract code); namespaces in docs stale (TC-063) |
| Observability, metrics, health | 3 | `ops-metrics.ts`, `exdb_maintenance_task_runs_total` (`worker-tasks.ts:388`) | the eight §3 metrics not all instrumented; pruning tasks only for idempotency, auth, oauth, heartbeats (`worker-tasks.ts:276-300`), not every class in `data-retention.md` §2; no findings for expiring certificates (new subject kind) |
| Notifications and invitations delivery | 4 | `/settings/notifications` page exists, shows "not available yet" (`notifications-page.tsx:17`); `activateBreakGlass` handler exists (`api.ts:1495`) but break-glass activation is refused | OD-21 |
| Deployment, G2 off-host evidence, external audit export | 3 | local deployment on `reos-01` proven; backup/restore of the Control Store proven | off-host checkpoint export, automated off-host backups, owner-held key copy (`gates/2.md:31-35`, `CLAUDE.md`) |
| Wave 10 REOSA (ExponetDB side) | 3 | observed targets (ADR-0039), baseline covers bundles (ADR-0040), production managed, 8-bundle plan applied (`gates/10.md` §1a) | W10-5 to W10-9, Track B not started; G10 criteria 1, 2, 4 to 6 open |
| Wave 11 (cutover) | 5 | none | whole wave; OD-71 entry condition; OD-12 stance |

## 3. Open items collected, and whether they are still open

### 3.1 `PRE-WAVE-11-REVIEW.md`

The file has four sections: UI/UX (U1 to U14), Wave 9 Part B (W9-00 to W9-09),
test campaign (TC-1, TC-1a) and verification campaign (VC-1 to VC-1k).

| Item (line) | Still open? | Evidence |
|---|---|---|
| U11 browser, keyboard, screen reader, responsive matrix "NOT EXECUTED" (`:315-328`) | **Partly outdated.** A real-Chromium suite exists (`apps/server/test/web-browser-surface.e2e.test.ts`, `web-axe.e2e.test.ts`, `visual-regression.e2e.test.ts`), but nothing proves Firefox, Safari, NVDA/VoiceOver, 200 % zoom or phones | `playwright-core` only in `apps/server/package.json:48`; Chromium only |
| U-series "built on `feat/studio-ux-overhaul`, not merged" (also `studio-parity.md:140-142`) | **STALE DOC.** Merged: `cad5ac15` (`#42`), and Part B merged as `d0229550` (`#43`) | `git log` |
| Retirement has no approval rule (U12 `:330-346`) | Open, OWNER decision listed in U14; not re-checked | DOC ONLY |
| W9-04 A-6 / R-BKP-9: worker is its own reconciler, forged observation passes guard | Open (residual by design) | `PRE-WAVE-11-REVIEW.md:604` |
| W9-04 "regression test pending": F-1 plan location stripping, F-2 declared prod tier, A-10 engine floor, A-11/F-3 runbook location permission, C-6 to C-11 apply re-checks | **Open, VERIFIED for A-10**: `grep engine_below_floor` finds it in `src` (`packages/backups/src/protection.ts`, `reconcile.ts`, `plans.ts`, `errors.ts`) and in no test file. F-1 and F-2 similarly found in no named test | grep over `packages/*/test`, `apps/*/test` |
| R-VIEW-1 `registry.endpoint.add` plan view shows the endpoint to `nodes.read` | Open; `registry.ts:969` plans it, no stripping found | `packages/application/src/registry.ts:969` |
| R-BKP-3 scheduled catalog refresh | **Closed** by OD-73 (`36fd75c1`, `packages/backups/src/auto-refresh.ts`, worker task `backups.catalog_refresh` at `worker-tasks.ts:244`). Scheduled backups by ExponetDB remain unbuilt | VERIFIED |
| R-BKP-2 lock never `proven` | Open | `protection.ts:157` |
| R-BKP-8 logical backup verify refused | Open | `plans.ts:796` |
| R-BKP-4 drills record `fingerprint` and `ledger_head` as `not_run` | Open | DOC ONLY |
| R-CLI-1 `drill record-offline` needs a step-up the CLI cannot give | Open | `apps/cli/src/commands/backup.ts:957-962` says "fresh re-authentication" |
| W9-05 recovery switch to restored cluster | **Open, VERIFIED not built** | no code; `:628` |
| W9-05 hand-over to `owned` | **Open, VERIFIED** | `plans.ts:210-213` |
| W9-05 E25 waiver "before Wave 9 closes" | Open; Wave 9 has not closed (G9 open) | `:633` |
| W9-06 operational checks 1 to 5 | Owner operations, not code; partly done on `reos-db-01` (drill passed, execution `all` since 2026-11-05) | `gates/10.md` §1a |
| TC-1a: 30 findings "not started", 8 owner decisions | Mostly handled later by VC-1j (TC-040, 041, 052, 056, 057, 063 part, 064 part, 065, 066 part, 073, 074, 075 part). Remaining per VC-1j last rows: TC-016, 021, 027, 028, 038, 048, 054, 058, 059, 060, 061, 062, 067, 069, 070, 072 recorded "NOT BUILT" | `PRE-WAVE-11-REVIEW.md:960-968` |
| VC-1k: branch protection of `main` (VC-018) | Open, OWNER | `:972-974` |
| VC-1k: expiring-certificate findings, pruning tasks, 8 metrics | Open, ENG (a new subject kind needs an additive bundle) | `:972-977` |
| VC-1k: host-only tests (`config.host`, `identity.host`, `verify-units.sh` as root, VC-129, VC-019) never ran | Open, needs a systemd host | `:975` |
| VC-1a "groups A to I built on their branches, merge is the owner's" | **STALE DOC.** Merged: `#55` to `#60` (`git log`), deployed 2026-11-03 | `git log`, `deployments/2026-11-03-reos-01-verification-campaign.md` |

### 3.2 Gate records (open, waived, expiring)

| Gate | Open or waived | Expiry | Verdict |
|---|---|---|---|
| G2 | item 7 (off-host deployment), item 11 (off-host checkpoint export) NOT PROVEN (`gates/2.md:31,35`) | none; accepted with them open | Still open |
| G5 | items 2 and 4 (real systemd host) WAIVED | "before a node agent is installed on, or enrolled for, any real host" | **Expired** (item 4 in §1) |
| G6 | E16, E18: built 2026-11-04 awaiting owner; E25 partial; eleven partial cases; node part of criterion 14 | "before the first import of real REOSA data" (E16, E18), "before Wave 9 closes" (E25 and the eleven) | E16/E18 expiry passed (REOSA staging imported 2026-10), detection built after; owner has not accepted. The eleven partial cases remain |
| G6 O7 / OD-22 declared tier | implemented in Wave 8 part 2 | n/a | Closed in code (`declaredTier`, `POST /clusters/{id}/declared-tier`) |
| G7 | awaits owner; #7 and #8 partial, #13 NOT PROVEN, #15 model runs NOT RUN (`gates/7.md:436-460`) | none | Open |
| G8 | awaits owner; OD-38 and OD-39 open; no manual a11y pass; Chromium-only baselines; `Host scenario journal (systemd)` red | none | Open |
| G9 | open; OD-4-storage; criteria 1 to 7 not PASS (`gates/9.md` §3) | none | Open |
| G10 | open; criteria 1, 2, 4, 5, 6 open; W10-5 to W10-9 and Track B not started | none | Open |

### 3.3 Open decisions (`open-decisions.md` summary table)

Blocks column is what the document says; the "Engineering ready?" column is
whether code can proceed to a default without the owner.

| OD | Subject | Blocks | Engineering ready? |
|---|---|---|---|
| OD-4-storage | backup storage provider (engine decided) | full G9, Wave 11 | No; needs the measured spike B0 and an owner choice |
| OD-8 legal | audit retention legal review | EXTERNAL; technical default built | Yes, nothing to build |
| OD-10 | future identity federation | later | n/a |
| OD-12 | HA and failover | Wave 11 stance | n/a, "no failover in V1" recommended |
| OD-21 | notification delivery channel | notifications, break-glass activation, lockout/recovery mail, OD-47 | No |
| OD-27 | gateway address move to `exponet-01` | that move | Design recommended, not built |
| OD-30, 31 | built, awaiting confirmation | nothing | Yes |
| OD-32 to OD-36 | server/cluster concealment, session ids in audit, `drift_check` classification, grant resource, `toolCallMs` | nothing built | No (security decisions); `toolCallMs: 50_000` is declared in `packages/contracts/src/mcp/protocol.ts:85` but not enforced per OD-36 |
| OD-37 | lab client wording | G7 wording | Yes |
| OD-38 | copied Supabase license basis | **release of the Web App** | Superset reading in use; owner must accept |
| OD-39 | design-system hosting | publishing only | Yes |
| OD-41 to OD-48 | Studio parity decisions (connect panel readers, roles inventory, DDL, own activity, metrics history, address change, formatter) | named screens | Defaults recommended; OD-43, 44, 45, 46, 48 gate missing features |
| OD-49 | `ServerProvider` enum open or closed | `/api/v1` GA | Cheap if decided: mark `x-extensible-enum`; currently closed (`openapi.json` `ServerProvider`) |
| OD-50 | CLI "could get" scopes | `whoami`, `doctor` extras | Yes with default (b) |
| OD-57, 61, 62, 63, 67 | advisor scope, drift baseline and read cap, cert expiry findings, node plan withdrawal, enroll step-up | respective features | Defaults recommended |
| OD-58, 59 | needs_attention closure; flag_untrusted | built with option (a) | `flag_untrusted` is accepted by the contract and refused as `not_built` (`reconcile.ts:130-137`) |
| OD-70 (open parts) | ingest quota value, disk thresholds, purge | disk and ingest safety | Partly built (`planRevisionPurge` has a handler but no UI or CLI) |
| OD-71 | observed to managed path | Wave 11 entry | Decided in effect for REOSA production by the owner's P1 to P7 (2026-11-04); OD-71 itself still marked open |

## 4. UI surfaces without full backend integration

`apps/web` has exactly two "not available yet" screens (VERIFIED by `grep
NotAvailableYetState`):

| Screen | Code | Why | Backend now? |
|---|---|---|---|
| `/settings/notifications` | `features/settings/notifications-page.tsx:17-21` | OD-21 | None; no channel, no form |
| `/settings/break-glass` activation block | `features/settings/break-glass-page.tsx:81-85` | OD-21; the review list underneath works | Handler `activateBreakGlass` exists (`api.ts:1495`) but the server refuses activation until a channel is set |

Dead placeholder code (cat. 4 by name, cat. 1 in effect):

- The `wave9` gate (`features/target/gate.ts:52,141-143`; rendered at
  `features/target/content-wrapper.tsx:157-163`) is no longer reachable: no
  `TARGET_NAV` entry has `requires: ['wave9']` (`shell/navigation.ts:378-440`).
  Wave 9 pages (performance, advisors, connections, locks, backups) have real
  routes under `routes/_app/t/$product/$project/$environment/`.
- The default branch of `SectionBody` (`features/target/section-page.tsx:122-133`)
  shows "not built yet" for any section other than overview, schema and sql;
  every other section has its own route, so it is unreachable too. The
  i18n key `target.placeholder.reason` (`lib/i18n/messages/target.ts:63`) and
  the docstring (`section-page.tsx:43-45`) describe a state that no longer
  exists. ENG, S: delete or turn into a fail-loud branch.

Studio-parity items that are still honest gaps (from `studio-parity.md` §3,
re-checked where cheap):

| Item | State now |
|---|---|
| Function, trigger, enum, extension, publication details | Still open: the contract exposes `securityDefiner` only inside migrations (`packages/contracts/src/rest/migrations.ts:294`); the schema browser uses a text heuristic (`object-detail.tsx:119`) |
| Roles inventory (OD-43), DDL display (OD-44), SQL formatter (OD-48), host metric history and log tail (OD-46), own activity (OD-45), address change (OD-47) | OWNER, nothing built |
| Draft completeness, recovery plans from an operation, approval history timeline, operation event log | Open, ENG (UI over existing reads, some need an additive read) |
| Sections the doc calls "Wave 9, not available yet" (query stats, table stats, advisors, cancel and terminate) | **STALE DOC.** Built and served |
| Studio-parity rows "built on `feat/studio-ux-overhaul`, not merged" (Connect sheet, project home, retirement) | **STALE DOC.** Merged in `#42` |
| Audit export from the CLI | Not possible (no step-up for `audit.export`) |
| `/access/api-keys` page | Not built; keys live on the service-account page |

## 5. Code markers, classified

Search: `TODO|FIXME|XXX|HACK`, `not implemented`, `unimplemented`,
`NotImplemented`, `not built`, `not yet`, `stub`, `for now`, `temporary` over
`packages/ apps/ agent/ tooling/` excluding `node_modules`, `generated`,
`dist`, tests.

- `TODO`, `FIXME`, `XXX`, `HACK`: **zero hits** (outside test fixtures and
  `XXXX` placeholders). `throw new Error('unimplemented…')`: zero.
- Intentional "not built" refusals (all fail closed with a named code;
  category 4 or 5 by capability, never silent):

| Location | What | Class |
|---|---|---|
| `packages/migrations-engine/src/reconcile.ts:130-137` | `flag_untrusted` refused `not_built` (OD-59) | OWNER |
| `packages/backups/src/plans.ts:210-213` | hand-over to `owned` refused | ENG after a config capability exists |
| `packages/backups/src/plans.ts:796` | backup verify of non-pgBackRest refused | ENG (snapshot-scoped check) |
| `packages/backups/src/plans.ts:213,519` | other `CAPABILITY_UNAVAILABLE` refusals | ENG |
| `packages/policy/src/catalog/backups.ts:233-243`, `packages/contracts/src/rest/backups.ts:521` | clone of a cluster into another target refused, no masking profile | `[NON-GOAL]` in V1 |
| `packages/migrations-engine/src/reads.ts:166-170` | `migration.status.get` on an observed target refused (`shortcut:` comment, "upgrade with W10-4") | ENG, S to M |
| `packages/migrations-engine/src/resume.ts:166-168` | detached-partition state is not read; a person decides | ENG, S |
| `packages/contracts/src/mcp/tools.ts:198` | node tools and Wave 9 tools not listed in MCP until built (OD-29: node planning never through MCP) | decided |
| `agent/node/internal/capabilities/catalog.go:11` | retired majors `@1` of config, hba, roles, reload, restart, log, diagnostics refused `capability_unsupported` (F1 correction) | by design |
| `apps/server/src/composition/worker-tasks.ts` | no scheduled backup task; no `retention` classes beyond four prune tasks | ENG |

## 6. Contract versus surface

Method: `openapi.json` (197 operations) versus `HANDLERS` keys
(`api.ts:383-2050`, 224 keys, of which 27 are `/auth` ceremonies outside
`/api/v1`) and a text search for each `operationId` in `apps/cli/src`,
`apps/web/src` and `packages/ui-data/src`, and for each action in the MCP
sources. Text search can miss indirect calls; treat as a lead list.

- **Contract routes without a handler: 0.** Handlers without a contract
  operation: only the 27 `/auth` ceremonies (by design, `ga-readiness.md` §1).
- **Handlers with no Web, CLI or MCP surface (12), VERIFIED by path search too:**
  `planClusterAgentAdoption` (`POST /clusters/{id}/agent-adoption`, OD-54),
  `planClusterMemoryLimit` (`POST /clusters/{id}/memory-limit`, OD-68 (b)),
  `planRevisionPurge` (`migration.revisions.purge.plan`, OD-70),
  `activateBreakGlass` (OD-21), plus read and profile routes `getIdentity`,
  `getIdentityAvatar`, `setMyAvatar`, `deleteMyAvatar`, `updateMyProfile`,
  `getOAuthClient`, `getRole`, `getServiceAccount`. The first three are
  security-relevant admin plans reachable only by raw REST or SDK; the Web App
  only has a sentence for their plan kinds (`a270e22d`). Several of the read
  routes are likely called through list views; the avatar and profile paths do
  appear in `apps/web/src` (`/me/avatar` 3 files, `/me/profile` 2), so only
  the first four are real gaps. ENG, S each.
- **No CLI command (79 of 197).** Mostly human-only or browser flows by design
  (approvals, step-up confirm, grants, invitations, factors, sessions, API keys,
  OAuth client approval, break-glass review, audit export and chain). Gaps that
  matter for automation: `listNodeJobs`, `listNodeCertificates`,
  `getLockGraph`, `getTargetHealthHistory`, `listDriftChecks`,
  `getInstallationHealth`, `getFleet`, `getMigrationStream`, `getBundle`,
  `getBundleFile`, saved queries, `getRawStatement`, `classifySql`,
  `runQuery`/`explainQuery`/`cancelQuery`, `planDriftAcceptance`,
  `planPolicySettings`/`getPolicySettings`, `submitRoleVerifier`,
  `submitClusterCredential`, `planRoleBinding`/`planRoleBindingRemoval`,
  service accounts and machine grants. The CLI covers about 60 percent of
  operations; it is "complete" only for registry, migrations, backups, nodes.
- **MCP:** by design a subset (read tools, `migration_plan`, `plan_apply`,
  `operation_*`); no node planning, no SQL write path (OD-29, ADR-0028).
- **Served versus documented:** equal (§1 item 2). `info.description` of the
  OpenAPI document still warns that unserved operations answer `404`
  (`gates/8.md` §5.1); the statement no longer applies.

## 7. Documented as production-ready but not (cat. 6) and working with problems (cat. 7)

| Claim or surface | Problem | Evidence |
|---|---|---|
| "`/api/v1` is GA-ready after Wave 7" (ga-readiness is only a report, but G7 criterion 18 calls it met) | criteria 4 (rate limit), 8 (changelog), 11 (OD-49) are still unmet; 7 and 9 are fixed but the document says not | `ga-readiness.md:28-39` vs §1 |
| Backup "protection" shown for REOSA production | state is `at_risk`: drill overdue, engine advisory, lock not proven, offline key unconfirmed (since attested, `617fcd61`), WAL gap | `gates/10.md` §1a; R-BKP-1, R-BKP-2 |
| RPO and RTO "measured" (G9 #2) | RPO derives from archive listings (oldest and newest segment), RTO only from passed Control Plane drills; no segment-by-segment WAL proof | R-BKP-1, `gates/9.md` #2 |
| Node agent "accepted" (G5) | accepted without a real systemd host; waiver now expired while the agent runs in production | §1 item 4 |
| Health and drift for hosted (observed) targets | login-suffix path proven against the specification only, not a live Supavisor | `gates/10.md` §3, W10-1 |
| Restore "scratch only, never in place" | true by design, but the C-35 claim ("restorable without ExponetDB") rests on one lab test (`runbook.lab.test.ts`) and one reviewer's reproduction; offline drill on separate hardware (M-9, T-C35-1) not run | `gates/9.md` #4 |
| Web App accessibility "WCAG 2.2 AA" | proven by automated checks only (axe, contrast sweep); no screen reader, keyboard or zoom pass; several touch and phone cases NOT EXECUTED | `gates/8.md:600`, U11 |
| Audit "append-only, hash-chained, off-host checkpoint" | off-host export not proven; clock skew clamp decided (b) and built, the skew bound is 24 h | `gates/2.md:35`, OD-69 |
| Unit test coverage of `packages/application` | 10.9k source lines, 1.1k test lines in 5 files; coverage is indirect through `apps/server` integration tests (37.7k test lines). Cat. 2 for application-level branching | line counts, §8 |
| Retirement of servers and clusters has no approval rule | human-only, re-authenticated, `high`, but no approval step | `PRE-WAVE-11-REVIEW.md` U12 |
| The Control Store ingest and disk | quota built; disk thresholds, a disk component in health, restart policy and WAL volume not built (OD-70 open parts) | open-decisions OD-70 |
| Production access path | `EXPONETDB_*_EXECUTION=all` for backups is on in production on the owner's switch; runs still need `adopted_runs` ownership, repositories are `adopted_observed`, so production backup runs are not actually enabled | `gates/10.md` §1a last row |

## 8. Test coverage map (line counts, VERIFIED)

Source lines versus test lines (non-generated, Go and TypeScript):

| Package or app | src | test | note |
|---|---|---|---|
| `packages/application` | 10,933 | 1,090 | thin direct tests; relies on server integration |
| `packages/nodes` | 8,314 | 2,949 | same |
| `packages/testkit` | 2,766 | 343 | test support, acceptable |
| `packages/registry` | 8,819 | 3,125 | integration-heavy |
| `packages/contracts` | 20,993 | 4,701 | schema code; tests are generators and golden |
| `apps/cli` | 17,237 | 5,236 | plus process suite against packed artifact |
| `packages/backups` | 5,281 | 2,439 | lab tests not in the default run |
| `apps/server` | 11,671 | 37,675 | integration, e2e, conformance |
| `apps/web` | 78,503 | 44,965 | |
| `agent/node` | 25,010 | 16,401 | host tests need systemd |

Everything else is at or above about 0.4 test lines per source line. "Never
skip a test" holds: `grep` finds no `it.skip`, `describe.skip`, `test.skip`,
`it.todo` or `test.todo` in TypeScript, and one Go `t.Skip`
(`agent/node/internal/helper/pglab_test.go:65`, a lab-only child process).
Gated suites (`*.int`, `*.host`, `*.lab`, `pglab`) are excluded from the default
run by configuration, not skipped in code.

## 9. Prioritized "should be finished" list

Size: S under 1 day, M 1 to 4 days, L over 4 days. Kind: ENG engineering only;
OWN owner decision or owner action needed first. P0 means a claim or safety
state that is wrong today; P1 means blocks Wave 11 or an accepted gate; P2 means
completes a built feature; P3 means polish.

### P0

| # | Item | Size | Kind | Depends on |
|---|---|---|---|---|
| P0-1 | Re-evidence or consciously extend the **expired G5 waiver** (items 2 and 4). Run the host scenarios on a real systemd host (`reos-db-01` or a lab VM) and fix the red `Host scenario journal (systemd)` ("lost helper ledger", `apps/server/test/host/journal.host.test.ts`) | M | OWN (host access) + ENG (the journal defect) | owner access to a host; T-NODE-1 |
| P0-2 | Correct the stale gate and readiness statements so the owner decides on facts: `ga-readiness.md` (five unserved operations, CI never ran, no runner), `studio-parity.md` ("not merged", "Wave 9 not available"), `PRE-WAVE-11-REVIEW.md` VC-1a ("on their branches"), `CLAUDE.md` current-phase paragraph, order texts that say CI never ran | S | ENG | none |
| P0-3 | Regression tests that the W9-04 table calls "pending": A-10 engine floor, F-1 plan location stripping for `backup.*` plans, F-2 declared prod tier on cluster subjects, A-11/F-3 runbook location permission, C-6/C-7/C-9/C-10/C-11 apply re-checks (stale WAL end, moved target, wrong digest). A-10 is confirmed untested; the others are security-relevant fixes that carry no regression artifact | M | ENG | none (fake-exec unit tests suffice, real-engine proof is `TestPglab`) |
| P0-4 | Determine and record the real state of `main` CI (all 17 jobs) and branch protection of `main` (VC-018). This inventory cannot see CI | S | OWN (VC-018) + ENG | GitHub access |

### P1

| # | Item | Size | Kind | Depends on |
|---|---|---|---|---|
| P1-1 | Decide `OD-4-storage`, then run the S3 object-lock experiment (T-S3-1..6) and record a `proven` lock state; add the operation that records it (R-BKP-2) | L | OWN then ENG | OD-4-storage; disposable bucket |
| P1-2 | Real-host proof for backup: PITR to a random point and the C-35 offline drill on separate hardware (T-C35-1, M-9) | M | OWN (hardware) | node 0.7.1 on a host |
| P1-3 | Recovery switch of a target to a restored cluster (placement move plus re-plan of lost migrations) and the cutover plan with rollback (Wave 11 deliverables); closes the E25 waiver | L | OWN (OD-71 wording, OD-12 stance) then ENG | G9 storage decision, P1-1, P1-2 |
| P1-4 | Scheduled backups and verifies by ExponetDB (a system-actor plan path; `nextRun` in `packages/backups/src/cron.ts:88` exists unused) or an explicit decision that host timers stay authoritative | M to L | OWN (policy) + ENG | backup execution switches; `adopted_runs` ownership |
| P1-5 | Hand-over `adopted_observed` to `owned` and `adopted_runs`: a configuration capability with fixed templates, passed on a host scenario (`plans.ts:210-213`) | L | ENG | P0-1 (host), ADR-0036 §3 |
| P1-6 | Close G10 ExponetDB side: runtime schema contract (W10-6), SDK read path for REOSA Admin (W10-7, SDK is `private`, alpha), E16/E18 acceptance by the owner | L | OWN (accept) + ENG | REOSA repo changes (out of scope here) |
| P1-7 | Owner review items accepted: G7, G8, G9, G10 and the nine "awaits the owner" built items (OD-30, 31, 58, 59, 60, 64, 69, 70 confirmations) | S each | OWN | none |
| P1-8 | Wave 11 entry: OD-71 decision and written; PG-11 off-host audit checkpoint; PG-2 certificate rotation executed once | M | OWN + ENG | G2 off-host evidence |
| P1-9 | OD-21 delivery channel (SMTP over TLS or other): unlocks notifications page, break-glass activation, lockout and recovery mail, OD-47. Then build `activateBreakGlass` UI and CLI | M after decision | OWN then ENG | decision |
| P1-10 | `/api/v1` GA preconditions: a per-principal rate limit (or a documented non-promise), `CHANGELOG.md` for the API, OD-49 `x-extensible-enum` on `ServerProvider` | M | OWN (OD-49) + ENG | decision for OD-49 |

### P2

| # | Item | Size | Kind | Depends on |
|---|---|---|---|---|
| P2-1 | UI and CLI for the three admin plans that have only an API: `registry.cluster.adopt_agent`, `registry.cluster.declare_memory_limit`, `migration.revisions.purge` | M | ENG | none (contracts and plan kinds exist) |
| P2-2 | CLI parity for read and recovery routes (§6 list: node jobs and certificates, lock graph, health history, drift checks, fleet, migration stream, recovery plans), plus a CLI step-up for `audit.export` and `restore.drill.offline.record` (R-CLI-1) | M | ENG | ADR-0026 step-up list change (a contract) |
| P2-3 | Migration recovery depth: `migration status` for observed targets (`reads.ts:166`), detached-partition detection (`resume.ts:166`), `ledger.reconcile` `flag_untrusted` (OD-59), eleven partial G6 cases | M to L | ENG, one OWN | OD-59 |
| P2-4 | Instrument the eight metrics of the observability doc, add the pruning tasks missing in `data-retention.md` §2, expiring-certificate findings (new subject kind, OD-62) | M | ENG, OD-62 OWN | additive Control Store bundle |
| P2-5 | WAL continuity listing segment by segment (R-BKP-1), per-repository segment times (A-3), a paged `backup.list` (R-BKP-7), snapshot-scoped verify for restic and `pg_dump` (R-BKP-8) | L | ENG | node protocol minor |
| P2-6 | Egress pinning for engine runs and scratch postmasters (R-NODE-3, R-NODE-4), hardening knobs (TC-072) | M | ENG | host runs (P0-1) |
| P2-7 | Web: function, trigger, enum, extension, publication details through an additive `details` object; recovery plans, approval timeline and operation event log screens; draft completeness | L | ENG | none |
| P2-8 | Studio parity owner items: OD-41, 43, 44, 45, 46, 47, 48 each unlock a screen; decide once, build small | S each after decision | OWN then ENG | decisions |
| P2-9 | Quality of assurance for browsers: Firefox and Safari smoke, phone viewport run, screen reader pass (U11); run visual regression in CI | M | ENG + OWN (manual pass) | none |
| P2-10 | Thin direct tests for `packages/application` and `packages/nodes` branch logic (unit level, not integration) | M | ENG | none |
| P2-11 | OD-57 `advisors_run` classified as a record action (separate scope); OD-61 baseline and read-cap rules; OD-63, OD-67 | M | OWN then ENG | decisions |
| P2-12 | OD-32 concealment of servers and clusters, OD-33 session id in audit, OD-34 `drift_check`, OD-36 `toolCallMs` enforcement | M | OWN then ENG | decisions |

### P3

| # | Item | Size | Kind |
|---|---|---|---|
| P3-1 | Remove or fail loudly the dead `wave9` gate (`gate.ts:52,141-144`, `content-wrapper.tsx:157-163`) and the unreachable default of `SectionBody` (`section-page.tsx:122-133`) with their i18n keys | S | ENG |
| P3-2 | CLI and Web polish batches left in TC-064, TC-066 (W-04, 06, 07, 09 to 11, 13 to 15), TC-067 | M | ENG |
| P3-3 | Split the message catalog by area (62 kB gzip entry bundle, `studio-parity.md` §4) | M | ENG |
| P3-4 | `/access/api-keys` page, client names in the audit, invitation expiry on a person | M | ENG (the first two need an additive read) |
| P3-5 | PNG export and pan-to-find in the ERD; folders and favorites of saved queries; result charts | M | ENG |
| P3-6 | Nullable "not reported" host values in the node read (`packages/nodes/src/views.ts`) | S, needs `toolVersion` raise | ENG |
| P3-7 | OD-39 deploy the design-system app; OD-35 `exponetdb://me/grant` resource; OD-50 CLI "could get" | S each | OWN |

## 10. Limits of this inventory

- Static and document analysis only. No test, build or CI was executed in this
  session; counts of tests are file and line counts, not pass rates. Skips were
  searched (§8): none in TypeScript, one lab-only in Go.
- "Handlers with no surface" is a text search for operation ids and paths. A
  surface that builds the call name dynamically would be missed; the twelve in
  §6 were cross-checked by path and by action for the first four.
- The REOSA repository, `reos-db-01`, Coolify and the live ExponetDB were not
  read (instruction). State of Wave 10 W10-5 to W10-9 and everything inside
  REOSA's own repository is DOC ONLY.
- `PRE-WAVE-11-REVIEW.md` was read in the sections that carry open items
  (U11, U12, W9-04 to W9-07, TC-1a, VC-1j, VC-1k, VC-2); U1 to U10 and W9-01 to
  W9-03 were not re-verified line by line.
- Items marked OWNER are not engineering work; this document recommends no
  answer to them beyond what `open-decisions.md` already records.
