# Workstream STAB: engine stability fixes

| | |
|---|---|
| Date | 2026-12-05 |
| Branch | `feat/maturation-stability` (from `32aa592`); no pull request (the orchestrating session integrates) |
| Input | [`../discovery/stability.md`](../discovery/stability.md) (STB-01 to STB-19) |
| Environment | the cloud container of `tooling/dev/cloud-session.sh`: PostgreSQL 17.11 Control Store, PostgreSQL 16/17/18 targets, Node 24.22.1, Bun 1.4.4 |
| Accepts | nothing: every gate stays the owner's |

Labels as in the initiative's [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **NOT PROVEN**, **PLANNED**. "Fails before" means the regression test was run
against the previous code (the fix stashed) and failed, then passed with the fix.

Integration tests need `source /root/exdb-testenv.sh` first. Commands are run from the package
directory named.

## Summary

| ID | Sev | Result | Commit |
|---|---|---|---|
| STB-01 | P1 | IMPLEMENTED, TESTED LOCALLY (S2, S5 and lease renewal fail before) | `0e3a4b9` |
| STB-02 | P1 | IMPLEMENTED, TESTED LOCALLY (S1a, S1b fail before); additive bundle `operation-expired-lease-cancel` | `0e3a4b9` |
| STB-19 | P3 | IMPLEMENTED, TESTED LOCALLY (same `finally` path as STB-02) | `0e3a4b9` |
| STB-03 | P2 | IMPLEMENTED, TESTED LOCALLY (S3 fails before) | `869f3d2` |
| STB-04 | P2 | IMPLEMENTED, TESTED LOCALLY (S4 and a forced deadlock in an append fail before) | `869f3d2` |
| STB-05 | P2 | IMPLEMENTED, TESTED LOCALLY (admission-driving suites; see the F6 correction); access kinds exempt with reason, their re-check OPEN (OD-85) | `a10e4d3` |
| STB-06 | P2 | not touched: belongs to the break-glass workstream (BG) | — |
| STB-07 | P2 | PLANNED: [ADR-0041](../../../01-architecture/adr/0041-worker-lanes-and-refresh-growth.md) (proposed), OD-83 | `a10e4d3` |
| STB-08 | P2 | IMPLEMENTED, TESTED LOCALLY (renewal and overdue detection); fast-task lane not built | `982c1da` |
| STB-09 | P2 | IMPLEMENTED, TESTED LOCALLY (gauges rendered in an integration test) | `0e3a4b9`, `982c1da` |
| STB-10 | P2 | PLANNED: ADR-0041, OD-84; no pruning (no retention rule allows deleting these records) | `a10e4d3` |
| STB-11 | P3 | IMPLEMENTED, TESTED LOCALLY (fails before) | `27caf2e` |
| STB-12 | P3 | IMPLEMENTED, TESTED LOCALLY (fails before) | `27caf2e` |
| STB-13 | P3 | IMPLEMENTED, TESTED LOCALLY (fails before) | `27caf2e` |
| STB-14 | P3 | IMPLEMENTED, TESTED LOCALLY (fails before) | `bc52383` |
| STB-15 | P3 (suspected) | confirmed by reading; IMPLEMENTED; crash-window regression NOT EXECUTED | `0335f4c` |
| STB-16 | P3 | IMPLEMENTED, TESTED LOCALLY (source scan fails before) | `bc52383` |
| STB-17 | P3 (suspected) | **reproduced** (two target rows for one operation); IMPLEMENTED, TESTED LOCALLY | `0335f4c` |
| STB-18 | P3 (suspected) | NOT PROVEN, not changed (see below) | — |

## Per finding

### STB-01, STB-02, STB-19: a start that cannot finish

**What changed.** `packages/operations/src/driver.ts`, `leases.ts`, `transitions.ts`:

- The start renews the lease from the claim on (`withLease` around the start transaction) and
  runs `checkBindings` under `DISPATCH_DEADLINE_MS` with an abort signal (20 s at first; 30 s,
  equal to accept's, after REV-STAB F1).
- Every non-committing start (throw, deadline `bindings_timeout`, lease lost before the
  transition, kind or plan unreadable) records a `step_finished` event of the step `start` with a
  stable code and gives the lease back, in its own transaction (`startFailed`). The claim skips a
  queued operation inside a doubling backoff after a failed start (5 s base). After
  `START_ATTEMPTS` (5) the operation ends `failed` / `not_started` (`TARGET_UNAVAILABLE` after a
  deadline, `INTERNAL` otherwise; detail `start_attempts_exhausted`). Nothing is re-executed or
  rolled back. A lock wait is not a failure.
- New additive Control Store bundle `01M93WHEXTQ6JKYEVVJ236EH20_operation-expired-lease-cancel`:
  the guard lets serve cancel a `queued` operation whose lease ran out and clears that lease
  itself; serve's column grant is unchanged. `transitionOperation` clears lease columns only for a
  system actor. The application's cancel answers a live lease as `operation_state_changed`
  (409 `CONFLICT`).
- `apps/server/src/interfaces/http/request.ts`: a guard refusal (`EXO01`, `EXO02`) is 409
  `CONFLICT`, journaled. **Deviation from the order:** `control_store_permission_denied`
  (`42501`) stays 500 `INTERNAL`, because an existing test (`http-backups`, a revoked function
  grant) pins that a refused role grant is a deployment defect; after the fix the cancel no
  longer reaches `42501`.
- The loop counts `start_failed` and logs `operations.start_failed` (code, count).

**Tests.**

- `packages/operations`: `npx vitest run --config vitest.integration.config.ts test/start-failures.int.test.ts`
  (S1a, S1b twice, S2, lease renewal, S5, STB-19): 7 of 8 failed before, all pass after.
- `apps/server`: `npx vitest run test/problem-mapping.test.ts` (12 passed).
- `packages/control-store`: `test/registry-schema.int.test.ts` (bundle list, 14 passed).

### STB-03, STB-04: audit last, one lock order

**What changed.** `transitionOperation(..., { deferAudit })` and `appendDeferredAudit`;
`closeSuperseded` defers its audit event; the start appends it after locks, binding check and
admission. `packages/audit/src/writer.ts` rethrows a serialization failure or deadlock inside an
append as `control_store_serialization_failure` (retryable `CONTROL_PLANE_DEGRADED`), not
`audit_append_failed`. Docs: `audit.md` §3, `operations-engine.md` §4.2.

**Tests.** `packages/operations`: `test/audit-last.int.test.ts` (S3: an unrelated plan creation
waits less than 1 s during a 2 s recovery check; S4: no deadlock, R waits, Q succeeds), both fail
before. `packages/audit`: `test/chain.int.test.ts -t deadlock` fails before (`AuditWriteError`),
passes after.

### STB-05: dispatch admission default-deny

**What changed.** `apps/server/src/composition/access.ts`: `dispatchCoveredKinds` covers every
kind the worker registers except `DISPATCH_EXEMPT_KINDS`, each with a written reason.
`packages/application/src/dispatch.ts` is unchanged (BG owns it).

**Evidence per kind.** All registered kinds have a fixed permission in the action catalog.
Covering every kind was run against the whole server integration suite (35 files): 10 tests in 6
files failed, all through the `access.*` kinds (every role binding failed at dispatch: the access
engine accepts them with its own policy, `reevaluateAccessPlan`, which the registry re-check does
not evaluate). With the five `access.*` kinds exempt, those six files pass (105 tests).
**Correction (REV-STAB F6):** that run proves the admission for the suites whose worker drives
with the real `workerDispatchAdmission` (`http-migrations`, `http-backups`, `http-drift-accept`,
`http-role-verifiers`, `node-credential-rotation`, `node-operations`, and `mcp`/`cli-import`
through `mcp-int-world`). Most other suites (`http-registry`, `http-registry-tier`,
`http-breakglass`, `http-wave8*`, `http-auth`, `http-stepup`, `http-profile`,
`http-saved-queries`, `http-audit-export`, `node-lifecycle`) call `processNextOperation`
without `admit`, so their passing said nothing about the newly covered `registry.*` and
`target.*` kinds. The independent review ran copies of those 14 files with the real admission
injected: 13 files and 211 tests pass; `node-lifecycle` fails 4 of 5 because its synthetic node
plans carry no authority or stored decision (node kinds were covered before STAB; the test's
world, not a regression). Wiring the real admission into those suites' `drive()` helpers is not
done (follow-up). Covered now in addition to before: `migration.baseline`, `ledger.reconcile`,
`migration.import.replay`, `migration.revisions.purge`, `operation.force_release`,
`credential.rotate`, all `registry.*` and `target.*`.

**Tests.** `apps/server`: `npx vitest run test/dispatch-coverage.test.ts` (4 passed: every kind
classified, only access kinds exempt, the report's kinds covered, fixed permissions).
NOT EXECUTED: an integration case that revokes an approver between accept and dispatch of a
production baseline (the mechanism is the one E27 tests for `migration.apply`).

**Open.** A dispatch re-check of `access.*` through the access engine:
[OD-85](../../../00-product/open-decisions.md#od-85-a-dispatch-re-check-for-the-access-kinds); the
exact exemption list is pinned by `dispatch-coverage.test.ts`, which fails when it changes.

### STB-07, STB-10: design only

[ADR-0041](../../../01-architecture/adr/0041-worker-lanes-and-refresh-growth.md) (proposed):
worker lanes with a `long` lane filter (OD-83), and a retention class or aggregated observation
for system refreshes (OD-84). `data-retention.md` keeps operations that changed something
permanently and the audit permanent by default, so no pruning was built. OD-83 and OD-84 are numbered after the ranges other workstreams use (break-glass OD-74 to OD-77, SEC OD-78 to OD-82). ADR-0041 is the next free number on `origin/main` and on the integration branch as of 2026-12-05; another workstream may still add one before integration.

### STB-08: maintenance

**What changed.** `packages/control-store/src/maintenance.ts`: `renewTask`, `overdueTasks`.
`worker-tasks.ts`: the running task's lease is renewed every minute (no second run while its
worker lives), `maintenance.task_overdue` is logged once past a per-task budget (15 min; 30 min
incremental, 2 h full audit verification), readiness `maintenance` warns
`maintenance_task_overdue`. A task is never abandoned. Not built: a per-task `AbortSignal` (the
tasks take none) and a separate lane for the fast tasks (ADR-0041 covers lanes for operations).

**Tests.** `packages/control-store`: `test/heartbeats.int.test.ts` (7 passed; the new case: a
renewed lease is not claimed by another worker, overdue detection).

### STB-09: observability

**What changed.** `ops-metrics.ts`: `exdb_operation_oldest_seconds{state}` (since the last
transition), `exdb_operation_leases_expired{state}`, `exdb_backup_catalog_refresh_failed_24h`,
`exdb_maintenance_task_running_seconds`; serve: `exdb_worker_heartbeat_age_seconds`;
`operations.loop_failed`, `maintenance.loop_failed` with `describeError` (class and codes, no
message); runbook RB-18 in `incident-model.md`; `self-observability.md`. A cluster no node serves
stays a planning warning (nothing refreshed, nothing failed): turning it into a task failure would
degrade readiness for every installation with an unserved cluster.

**Tests.** `apps/server`: `test/node-operations.int.test.ts` (23 passed; expired lease counted,
gauges rendered, serve's heartbeat age).

### P3

- **STB-11** `driver.ts`: kind version compared at the start (`PLAN_STALE`, `kindVersion`).
- **STB-12** `driver.ts` `finishStep`: `step_finished` in the outcome transition's transaction.
- **STB-13** `OperationKind.reconcile` may answer `partially_applied`; the migration kind does so
  when only some migrations are in the ledger; the driver records it.
- **STB-14** migration reconcile appends `migration.apply` for a migration it finds applied.
- **STB-15** baseline reconcile writes the mirror and moves the report to `baselined`.
- **STB-16** hashed advisory keys use key1 `EXDH` (`EXDB_HASHED_LOCK_NAMESPACE`); serve and worker
  must run one build (they share some keys); `concurrency.md` §2.
- **STB-17** the target verification row requires the lease.
- **STB-18** NOT PROVEN and not changed: proving it needs a password rotation racing a running
  migration's verifier session; widening `credential.rotate`'s exclusivity to every target schema
  domain of the cluster would make rotations wait behind migrations, which is a behavior choice
  for the owner rather than a hygiene fix.

**Tests.** `packages/operations`: `test/start-failures.int.test.ts -t "STB-1[12]"` (both fail
before). `packages/migrations-engine`: `test/failures.int.test.ts` (partial reconcile, E3 audit
event, lease lost during verification: each fails before; 19 passed).
`packages/control-store`: `npx vitest run test/control-store.test.ts` (25 passed; the namespace
scan fails before).

## Suites run (all after the last code change unless noted)

| Command | Result |
|---|---|
| `packages/operations`: `npx vitest run --config vitest.integration.config.ts` | 63 passed |
| `packages/operations`: `npx vitest run` | 14 passed (after unit 1) |
| `packages/audit`: integration / unit | 49 / 46 passed (after unit 2) |
| `packages/control-store`: integration | 118 passed (after unit 1, bundle list updated); `heartbeats` and `control-store.test.ts` re-run after unit 4 and 6 |
| `packages/migrations-engine`: integration | 22 files, 263 passed |
| `apps/server`: whole integration suite | run once with every kind covered (10 failures, all access kinds; see STB-05); the six affected files then 105 passed |
| `apps/server`: `http-migrations`, `http-nodes`, `http-backups`, `node-operations` (final) | 4 files, 65 passed |
| `apps/server`: `npx vitest run` (unit, final) | 18 files, 223 passed |
| `bun run typecheck` (final) | pass |
| `bun run boundaries` (final) | boundaries hold (44 components) |
| `bun run golden:check` (final) | golden vectors intact (16 files) |
| `bun run secrets` (final) | no secrets in 3472 tracked files |
| `bun run check` (final) | no findings (2477 files) |

## Not done

- STB-06 (BG workstream).
- The access-engine dispatch re-check (STB-05, OD-85).
- Real admission in the `drive()` helpers of the suites that run without it (REV-STAB F6).
- Worker lanes and refresh retention (ADR-0041, OD-83, OD-84: owner decisions).
- A per-task abort signal and a fast-task lane in the maintenance loop (STB-08).
- A crash-window regression test for STB-15; any test for STB-18.
- `exponetdb-docs/14-roadmap/maturation/status.md` is the orchestrator's and was not edited.

## Review REV-STAB: findings and resolution

Review: `exponetdb-docs/14-roadmap/maturation/reviews/REV-STAB.md` on
`feat/maturation-review-stab` (at `ce84d9e`). Verdict: merge after fixes, no P0 or P1.
`origin/main` (PR #79) was merged first.

| Finding | Sev | Resolution | Test |
|---|---|---|---|
| F1 dispatch deadline 20 s shorter than accept's 30 s | P2 | `DISPATCH_DEADLINE_MS = BINDING_CHECK_DEADLINE_MS` (30 s); the lease no longer bounds it (renewed), the 60 s idle-in-transaction timeout does; `operations-engine.md` §4.2 | `packages/operations`: `npx vitest run test/deadlines.test.ts` (3 passed; "dispatch at least as long as acceptance" fails before) |
| F2 `access.*` start without a dispatch re-check (pre-existing) | P2 | kept exempt with the reason; tracked as [OD-85](../../../00-product/open-decisions.md#od-85-a-dispatch-re-check-for-the-access-kinds); each reason names OD-85 | `apps/server`: `npx vitest run test/dispatch-coverage.test.ts` (pins the exact five-kind list; fails when it changes) |
| F3 every `EXO01`/`EXO02` answered 409 | P3 | the HTTP mapping is removed again (guard refusals stay 500); `transitionOperation` turns only the worker-holds-it refusals of its own UPDATE (`EXO02`, and `EXO01` "a finished operation holds no lease") into `operation_state_changed` (409) | `apps/server`: `test/problem-mapping.test.ts` (raw `EXO01`/`EXO02`/`42501` are 500, the race is 409); `packages/operations`: `start-failures` S1a (a cancel under a live lease is `operation_state_changed`) |
| F4 abandoned binding checks keep reading the target | P3 | the baseline and rollback checks take the signal and close their target session on abort (as the migration apply did); ledger reconcile, connections, drift accept and verification revisions do not yet, documented next to the deadline in `operations-engine.md` | NOT EXECUTED (no test aborts a hanging target read) |
| F5 a maintenance task that lost its lease keeps running | P3 | a refused renewal logs `maintenance.lease_lost` and aborts the task's signal; the audit chain verification (the longest task) stops at its next batch (`VerifyOptions.signal`); the other tasks finish their idempotent run, as documented | `packages/audit`: `test/chain.int.test.ts -t "signal is aborted"` |
| F6 STB-05 evidence overstated | P3 | corrected above (which suites drive with the real admission; the review's 13 of 14 wired copies; `node-lifecycle`'s synthetic plans) | n/a |
| F7 `EXDH` namespace in a rolling deploy | P3 | `12-operations/upgrades.md` §1: serve and worker are stopped and started on one build; for this release the new bundle already enforces it (VC-064, VC-065); a build check in readiness is a possible follow-up | n/a |

Runs after the review fixes (merge of `origin/main` included): `bun run typecheck` pass;
`check`, `boundaries`, `golden:check`, `secrets` pass; `golden:history origin/main` intact (21
frozen bundles byte-identical); `packages/operations` unit 17 / integration 63 passed;
`packages/audit` integration 50 passed; `packages/migrations-engine` integration 263 passed;
`apps/server` unit 223 passed, `http-migrations`, `http-nodes`, `http-backups`, `node-operations`
65 passed.

## Flaky test: `http-performance` "serves the sampled statement statistics" (2026-12-05)

**Symptom.** CI run 47576460470 (job 145850809296, head `21197fe`): after `work(1)`,
`sampleStatements()`, `work(12)`, `sampleStatements()`, the `GET /query-stats` answer had no
statement `public.accounts WHERE id = $1` (`expected undefined to match object { calls: 12 }`).

**Root cause [OBSERVED].** `packages/diagnostics/test/performance.int.test.ts` tests the
sampler's reset case with `SELECT pg_stat_statements_reset()`, which without arguments clears the
statistics of the **whole cluster**, on the shared PostgreSQL 16, 17 and 18 test servers. CI runs
two packages' integration suites at once (`turbo run test:integration --concurrency=2`), so the
diagnostics suite can reset the PG 17 cluster between the two samples of `http-performance`. The
second sample then sees a new `stats_reset` mark, records the `stats_reset` discontinuity and, as
designed, no delta (a reset erases what happened before it); the statement has no delta to
serve. The sampler behaves correctly; the tests interfered through shared state. The other
candidates were not shown to cause it: the statement key is per database and user, the read's
`limit=500` and `order=calls` do not cut a 12-call statement of a small test database, eviction
needs the cluster's default 5 000 entries, and the sampler's top 200 by total time was not
reproduced as a cause; the cluster-wide reset reproduces the exact failure.

**Reproduction (deterministic).** A scratch copy of the test that runs a full reset from another
database of the same cluster between the two samples fails with exactly the CI message; with the
fix, the same scratch copy issuing the reset through the lock mid-window passes (the reset waits
for the window). The scratch file was not committed: a test that resets the shared cluster's
statistics is itself an interference source.

**Fix.** `packages/testkit` `withStatementStatistics(server, 'sampling' | 'reset', fn)`: a shared
advisory lock in the server's `postgres` database for a suite's sampling window, the exclusive
form for a full reset. `http-performance` holds it shared from the first workload to the second
sample; the diagnostics reset takes it exclusively. No assertion changed.

**Runs.** `apps/server`: `npx vitest run --config vitest.integration.config.ts
test/http-performance.int.test.ts` 30 times in a row while the `packages/diagnostics`
integration suite ran three times concurrently on the same servers: **30 of 30 passed**; the
diagnostics suite passed each time (6 files, 220 tests).

**A second defect the loop exposed.** The first 30-run loop had the target case pass every time
but failed 17 times in "refuses a cancel bound to another query as stale" (`binding` `session`
instead of `query`). The test helper `activeBackend` matched `pg_stat_activity` by application
name only; the stale case's `pg_sleep(30)` backend outlives its client's `end()` by up to 30 s,
so a run started within that time took the previous run's backend in another database (`here`
false, the `session` binding). It filters by the run's database and role now. A single CI run
does not meet this (the file runs once); repeated or overlapping runs did.

## Red `main` after #83: `observer_credential_missing` in the registry integration suite (2026-12-05)

**Symptom.** Since #83 (`5a49f2b5`) the "PostgreSQL integration" job failed in
`packages/registry`: on `main` (run 47576463319, job 145850820482)
`test/database-retire.int.test.ts` at load (`RegistryError REGISTRY_CONFLICT`, reason
`observer_credential_missing`, from `planClusterConfirm` in `readyCluster`); on #84 the same in
`test/registry.int.test.ts` (PostgreSQL 16 cases).

**Root cause [OBSERVED].** `test/bootstrap.int.test.ts`, case "the observer-only bootstrap SQL as a
non-superuser administrator", proves that the script refuses an observer that is a member of a
role other than `pg_monitor`. It did so by **committing** `GRANT pg_read_all_settings TO
exponetdb_observer` on the shared test server, running the refused script, then revoking. The
role is shared by every suite on that server, and the product's credential verification
(`packages/registry/src/credentials.ts`, `EXPECTED_MEMBERSHIPS`) rightly fails an observer with
any other membership. A suite that verified its observer credential inside that window (the
registry files run in parallel, and turbo runs two packages at once) got `failed`, so the cluster
could not be confirmed. Until `182e0b67` (in #83) the case failed before its body on a fresh
server (`role "exponetdb_observer" does not exist`), so the window never opened; once the case
provisioned the roles itself, it ran its full body and the race appeared. The `withRolesHeld`
lock does not help: it serializes role provisioning, not the readers (credential verification is
product code and takes no test lock). Proven by a probe: with that membership granted,
`readyCluster` on PostgreSQL 17 fails with exactly `observer_credential_missing`. No product bug:
the full script run as the administrator stops at its first statement (no `ADMIN` on
`exponetdb_ledger_owner`) and commits nothing; the observer-only runs commit a valid state.

**Fix.** The refusal case grants the membership in the **same psql session and transaction** as
the refused script (`BEGIN; GRANT …; SET ROLE admin; <script>`): the script fails, the
transaction is never committed, and no other session can see the membership. The case now also
asserts that the shared observer has no `pg_read_all_settings` membership afterwards. No
assertion was weakened.

**Runs.** `packages/registry` integration, 5 runs, each on freshly recreated target containers:
5 of 5 passed (6 files, 56 tests). Then the registry suite and the whole `apps/server`
integration suite at the same time: 56 passed and 35 files / 432 passed. A local run of the
previous code also passed (the window is short and timing-dependent), so the proof is by probe:
with the membership committed, `readyCluster` fails with `observer_credential_missing`; with the
new uncommitted grant held open for 6 s, a concurrent `readyCluster` on the same server confirms
its cluster. The probes were scratch files and are not committed.

## Flaky test: diagnostics "samples twice with a reset in between" on PostgreSQL 17 (2026-12-06)

**Symptom.** #84's CI (job 145878465427, head `e92e72a8`): `expected 'SELECT set_config(<setting>,
<redacte…' to be 'ALTER ROLE <name> PASSWORD <redacted>'`.

**Root cause [OBSERVED].** Not a statistics reset. The case took "the first redacted statement" of
the answer and expected it to be the password statement. Every sample runs ExponetDB's own
`diagnosticLimits` (`set_config` of its timeouts, `packages/diagnostics/src/live.ts`) in the
target database, so a second redacted statement (`SELECT set_config(<setting>, <redacted>, …)`)
always has a delta too. Listing the redacted statements of three local runs shows both every time,
ordered by total time (about 4 ms against 0.008 ms here); on the CI runner the order flipped. The
selector, not the product, was ambiguous.

**Fix.** The case finds the password statement by its fixed summary and asserts it is redacted,
and now asserts that **no** redacted statement carries the secret (stricter than before). The
case's own two sampling windows also hold the shared statistics lock (`withStatementStatistics`),
and its reset stays exclusive between them. A repository-wide search
(`pg_stat_statements_reset`, `pg_stat_reset*`, `pg_stat_clear_snapshot`, statement resets in any
`.ts`, `.sql`, `.go` file) finds no other reset: no product code path and no other test resets
statistics.

**Runs.** The `packages/diagnostics` integration suite 10 times while `apps/server`
`http-performance` ran 30 times at the same time: diagnostics 10 of 10 passed (220 tests each),
`http-performance` 30 of 30 passed.

## Product race: a data read past its deadline answered `QUERY_CANCELED` (2026-12-06)

**Symptom.** CI of PR #88 (run 47648320446, job 146078421113): `packages/diagnostics/test/data-read-lane.int.test.ts`
"reports a read past its deadline as QUERY_TIMEOUT and stops it on the worker" got `QUERY_CANCELED`.

**Root cause [OBSERVED], a product bug.** Not two PostgreSQL cancellations (the case uses a synthetic
executor; no `statement_timeout` is involved). The lane worker stops a running read when
`deadline_at <= clock_timestamp()` (database clock) and records it `canceled`, the same state as a
requested cancel, with no reason. `serve`'s `awaitDataRead` checks the row's state before its own
deadline (`Date.now()`) and answered every `canceled` row `QUERY_CANCELED`. When the worker's finish
landed before `serve`'s deadline poll, a timed-out read was reported as canceled. Reproduced
deterministically: let the worker stop the read at its deadline first, then await it.

**Fix.** `awaitDataRead` reads `cancel_requested` and `deadline_at <= clock_timestamp()` with the
state: a `canceled` read whose deadline passed and for which no cancel was requested is
`QUERY_TIMEOUT`; a requested cancel stays `QUERY_CANCELED`. ADR-0028 §6 records the rule. New
regression case "reports QUERY_TIMEOUT also when the worker stopped the read at its deadline
before serve looked" (fails before, passes after); the existing assertions are unchanged.

**Runs.** `data-read-lane.int.test.ts` 30 of 30; `packages/diagnostics` integration 7 files, 527
passed; `apps/server` integration 38 files, 480 passed.

## CI isolation on the shared test servers (2026-12-06)

Four failures of the same family, each a test depending on cluster-wide state of a shared test
server that parallel suites change. The product behaves as documented in each case.

| Failure | Root cause [OBSERVED] | Fix |
|---|---|---|
| main after #87: `node-operations` setup, `53300 too many connections for role "exdb_serve"` | The product's role limits (serve 50) hold per installation; the test Control Store hosts every parallel test installation. Measured (4 samples/s): serve peaks 22 to 24 locally; files that run real role processes hold 10 serve connections each, so a slower runner reaches 50. Per-call pools (`node-world`, `host-world`) opened a serve pool per token reveal. | `TEST_CONNECTION_LIMITS` (serve 120, worker 120, gateway 60) set by `ensureTestRoles` in the transaction of the product role SQL, like the targets' `SHARED_CONNECTION_LIMIT`; test server `max_connections` 400 (dev script, CI jobs); helpers reuse one pool. Product limits and bundles unchanged. |
| #89: `fingerprint` "same cluster fingerprint from databases of different collations", two cfp1 values | The cluster fingerprint covers every role, membership and role setting of the server; parallel suites create and drop roles there between the two reads. Probe with role churn: unfrozen pairs differed, frozen never. | `withClusterGlobalsFrozen`: `SHARE` locks on `pg_authid`, `pg_auth_members`, `pg_db_role_setting` for the comparison; every role change of the cluster waits. Both comparisons of the file use it; no product code compares cluster fingerprints. |
| #88 and earlier: diagnostics "samples twice…", `expected undefined to match object { textRedacted: true }`; locally `entries_deallocated` instead of `none` | Not a reset: the only reset is the case's own, under the exclusive lock (repository-wide search, product code and tooling included). `pg_stat_statements` evicts at `pg_stat_statements.max` (default 5000) for the whole server, and its entries are per database: a run's hundreds of test databases filled it (4911 entries, 47 evictions observed). An eviction anywhere marks the next sample `entries_deallocated`, and the once-called password statement is a first eviction victim. | Target test servers run with `pg_stat_statements.max=50000` (`tooling/dev/targets.sh`, used by CI). |
| full parallel run: `probes` "counts every matching session exactly…", `expected 51 to be less than or equal to 50` | The activity read covers the whole server and caps its lists at 50 per flag combination (documented); another suite's long idle transaction in another combination was listed besides the test's 60. | The cap is asserted on the test's own sessions (`application_name = 'idle-tx'`). Corrected 2026-12-23: it came back with that filter. A flag was NULL instead of false for a session without a wait event, which split the 60 sessions into two combinations; the flags are now never NULL. |

| #91: `mcp-adversarial` goal 17, `migration_plan` answered `http:500` | Under CI's parallel load the serve role ran out of Control Store connections (the 53300 row above), and the MCP endpoint's top-level catch answered every escaped error with a generic 500, against the error model (`CONTROL_PLANE_DEGRADED`: 503, `Retry-After`). Reproduced: with serve's Control Store connections exhausted, an MCP call answered `500 -32603`, logged `control_store_unavailable`, cause `53300`. **Product bug.** | The MCP edge answers a degraded Control Store with 503, `-32603`, `data.code CONTROL_PLANE_DEGRADED`, `Retry-After: 5` (as REST and the readiness denial); other failures stay 500. Unit tests in `mcp-protocol.test.ts` (the 503 case fails before). `protocol-baseline.md` row added. |

The test-isolation rules are listed in `12-operations/local-development.md` §5a.

**Runs [OBSERVED].** On the branch head after merging `origin/main` (`df3215e`): typecheck, check,
boundaries, `golden:history origin/main` (453 vectors, 21 frozen bundles, 86 tool versions
unchanged) and `verify:generated` pass. A full CI-like parallel integration run
(`bun run test:integration`, turbo concurrency 2, every PostgreSQL major) passed 12 of 12 tasks,
2,371 tests, with peak Control Store connections serve 18, worker 26, gateway 12 (test limits 120,
120, 60). Before the merge, two more full runs on the same commits were green and one failed only on
the `probes` cap fixed above.

**Review of the MCP 503 fix (REV-AGT, `reviews/REV-STAB-MCP503.md`: MERGE).** P2-1 fixed in the same
pull request: `error-model.md` and `protocol-baseline.md` §5 now separate the 503 (failures outside a
tool's use case: authentication, `tools/list`, the endpoint's own reads) from a degraded Control Store
inside a tool's use case, which the tool host answers as a tool error (HTTP 200, `isError: true`,
`CONTROL_PLANE_DEGRADED`, no `Retry-After`). Follow-ups [OPEN], not fixed here:

| Id | Finding |
|---|---|
| P3-1 | The edge's `Retry-After: 5` and the tool error guidance's `pollAfterSeconds` 30 differ for the same code. |
| P3-2 | The 503 carries no JSON-RPC `id` and ignores an SSE-only `Accept` (as the earlier 500 did). |
| P3-3 | A batch during an outage gets 503 before the batch check, 400 once the store is back. |
| P3-4 | [ASSUMPTION] The `toolCalls` metric outcome falls back to `INTERNAL` for an edge-level degraded failure. |

## Flaky test: node agent `TestAParkedStatementIsSettled` (2026-12-06)

**Symptom.** CI of #95 (run 47691931543, job 146216261827, Go job, `go test -race -count=1 ./...`):
`agent/node/internal/agent/statement_test.go:732` "timed out waiting for the re-delivery" after
10 s, with `http: TLS handshake error … use of closed network connection` around it. First in the
last 60 CI runs.

**Root cause [OBSERVED], the test harness.** The test stops the agent, launches a new one and enqueues
the same envelope again at the fake gateway. `stop()` cancels the agent, waits for its loop and calls
`DrainClaims(stopped)`, which waits only for claims that *began before* the stop. A long poll the
stopped agent had already written could reach the gateway's handler after that, on the stopped agent's
connection, before the server saw the cancellation. The handler's context was still live, so it
handed the re-enqueued job to the dead agent, and the new agent never saw it. Instrumented failure:
claim 1 from `127.0.0.1:41340` (the old agent's connection, the same as claim 0) began 7 ms after the
drain and took the job. The agent behaves correctly. A real gateway's lease would re-deliver such a
job.

**Fix.** `testgateway` tracks open client connections (`ConnState`). `DrainClaims` retires every
connection open at the stop, and a claim on a retired connection is answered without a job. The next
agent dials its own connections. An address freed by a closed connection is no longer retired. No
timeout changed.

**Runs.** Before the fix: `go test -race -count=50 -run TestAParkedStatementIsSettled` 50/50 green
unloaded. Under CPU load (four busy loops, `GOMAXPROCS=1`, the `-race` test binary) it failed 11 of 100,
and 13 of 60 in the instrumented run. After the fix: the same loaded run passed 100 of 100, and 50 of 50
unloaded.

## Deadlock in the fake gateway from the previous fix (2026-12-06)

**Symptom.** CI of #99 (run 47713838986, job 146285536469, no Go changes): `TestManyCrashedJobsStillHello`
hung for 9 m 55 s and the `agent/node/internal/agent` package hit the 10 m test timeout.

**Root cause [OBSERVED], introduced by the previous section's fix (`d278e4c3`, #96).** The `ConnState`
hook took `g.mu` for every state. Go's HTTP/2 serve loop calls it in `closeStream` (`StateIdle`)
*before* it closes the stream's body. The `complete` handler held `g.mu` while it read the request
body (`io.ReadAll`). When an agent reset a completion stream mid-body, each waited for the other for
good: the handler for the serve loop, the serve loop in the hook for `g.mu`. `httptest.Server.Close` in
the cleanup then hung behind them. CI's stacks: the handler at `testgateway.go:372` and the hook at
`:157` via `processResetStream` → `closeStream` → `setConnState`.

**Fix.** `conns` and `retired` have their own mutex (`connMu`). The hook takes it only for the states it
records (`StateNew`, `StateClosed`, `StateHijacked`), and never takes `g.mu`. The job handler reads the
`complete` body before it locks, decides its answer under `g.mu` into a recorder, and writes the answer
after it unlocks. No other handler held `g.mu` during I/O: `enroll`, `hello` and `renew` decode before
locking, and `claim` and `heartbeat` write after unlocking.

**Regression test.** `testgateway_test.go` `TestAResetCompletionNeverDeadlocksTheGateway` sends part of
a completion body, resets the stream and requires the gateway to stay readable. Before the fix it hung
5 of 5 runs, with CI's stacks. After the fix it passed 5 of 5.

**Runs (Go 1.26.11, `-race`).** Under CPU load (four busy loops, `GOMAXPROCS=1`): the regression test
passed 200 of 200, and `TestAParkedStatementIsSettled` and `TestManyCrashedJobsStillHello` passed 100 of 100
each. Unloaded, `go test -race -count=1 ./...` in `agent/node` was green. `gofmt` and `go vet` were clean.
