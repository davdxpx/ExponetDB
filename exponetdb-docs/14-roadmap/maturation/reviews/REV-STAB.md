# REV-STAB: adversarial review of the STAB workstream

| | |
|---|---|
| Date | 2026-12-05 |
| Reviewed | `feat/maturation-stability` at `ce84d9e` (checked out as `feat/maturation-review-stab`), against `origin/main` (`ba7e293`) |
| Input | [`../discovery/stability.md`](../discovery/stability.md), [`../reports/STAB.md`](../reports/STAB.md), `git diff origin/main...HEAD` (47 files) |
| Environment | `tooling/dev/cloud-session.sh` containers: PostgreSQL 17.11 Control Store, PostgreSQL 16/17/18 targets, versitygw; nothing real contacted |
| Reviewer | independent; did not write the change; no code fixed |
| Accepts | nothing: every gate stays the owner's |

Labels: **CONFIRMED** (reproduced or proven by reading code paths end to end), **PLAUSIBLE**
(reasoned, not reproduced). Severity P0 (data loss, double execution, broken audit chain) to P3
(hygiene, evidence, observability).

## Verdict

**Merge after fixes.** No P0 or P1 found. The change does what it claims on every probe this
review could run: nothing executes twice, a start that never committed is the only thing counted
as "not started", the audit chain stays intact, the new bundle is additive and fences the cancel
on the database clock, and each regression test fails when its fix is reverted. Two P2 findings
should be fixed before merge (F1, the dispatch/accept deadline mismatch, is a one-line constant
choice but needs an owner-visible decision; F2 is pre-existing and only needs to stay visibly
open). The P3 findings can follow.

## Findings

### F1 · P2 · CONFIRMED (by reading) · A plan whose binding check takes 20–30 s is accepted but can never start

- **Where.** `packages/operations/src/driver.ts:90` (`DISPATCH_DEADLINE_MS = 20_000`) vs.
  `packages/operations/src/accept.ts:53` (`BINDING_CHECK_DEADLINE_MS = 30_000`); the kind runs the
  same `checkBindings` in both (`driver.ts:365-367`).
- **Scenario.** A migration, baseline or ledger reconcile on a large, busy target whose live read
  (`readTargetState`, `liveState`, statement timeout 60 s) takes 25 s: accept passes (30 s), the
  operation is queued (for production after a human approval), and every start hits the 20 s
  deadline. After five failed starts (≈ 5+10+20+40 s backoff plus five 20 s checks, under three
  minutes) it ends `failed` / `not_started` with `TARGET_UNAVAILABLE`; the person re-plans and the
  approval is spent again, with the same result. Before STAB the start had no deadline at all.
- **Why the 20 s is no longer needed.** The doc reason is "below the 30 s lease"; the start now
  renews the lease (`withLease` around the start transaction), so the binding is the Control
  Store's 60 s `idle_in_transaction_session_timeout`, not the lease.
- **Fix.** Use one constant for both (≥ accept's), or make dispatch strictly larger than accept,
  documented in `operations-engine.md`; add a test that a check between the two deadlines either
  fails at accept or starts at dispatch.

### F2 · P2 (pre-existing, kept open) · CONFIRMED (by reading) · `access.*` start without any dispatch re-check

- **Where.** `apps/server/src/composition/access.ts:336-345` (`DISPATCH_EXEMPT_KINDS`).
- **Scenario.** A `access.role_binding.create` (granting a role) accepted by person A; A's own
  authority is revoked, or an approver withdraws, before the worker starts it: the role binding is
  still created. Only the generic "critical plan needs a person through web/cli" check
  (`packages/application/src/dispatch.ts`, before the `covered` test) still applies.
- **Assessment.** Not introduced by STAB (these kinds were never covered) and exempting them is the
  honest state: the review confirmed the registry re-check would refuse every access plan. But the
  exempt kinds are the privilege-granting ones, so the gap must stay a tracked item with an owner,
  not only a sentence in the STAB report.
- **Fix.** Record it in `open-decisions.md` or the PRE-WAVE-11 index (an access-engine
  `reevaluateAccessPlan` at dispatch), with a failing test marked as the acceptance criterion.

### F3 · P3 · CONFIRMED (by reading) · `EXO01`/`EXO02` mapped to 409 for every guard, not only the operation race

- **Where.** `apps/server/src/interfaces/http/request.ts:205-212, 233`.
- **Scenario.** `EXO01`/`EXO02` are raised by the OAuth client guards
  (`01M47XQ56MW0JQX3J715X2GDB8_oauth-delegation`, `01M4TKQ5C3X8Y2NZ7D4B9W6F1H_oauth-open-registration`:
  "first-party clients come only from the Control Store bundles", "an approval names its approver
  and binds the current fingerprint", "a service account is a service identity with an active
  responsible person") and the plan guard, not only by `operations.operation_guard()`. A defect in
  a security-relevant write path now answers `409 CONFLICT` (a retryable-looking race) instead of
  `500 INTERNAL`. It is still journaled (`hasInternalCause`), so it is not silent, but clients and
  alerting see a conflict. The doc says "wherever a request meets one", so it is intended, but the
  justification (a lost race with the worker) only holds for the operations rows.
- **Fix.** Restrict the mapping to the cancel/approve use cases (map in the application, e.g. catch
  in `cancelOperation`), or distinguish by the guard (constraint/table name or a dedicated SQLSTATE
  for the operations race in a later bundle).

### F4 · P3 · CONFIRMED (by reading) · Abandoned binding checks keep reading the target

- **Where.** `driver.ts:365-367` passes an abort signal, but only `MigrationApplyKind.checkBindings`
  honors it; e.g. `packages/migrations-engine/src/legacy.ts:1477, 2719`, `reconcile.ts:288`,
  `diagnostics/src/connections.ts:450` take `(plan)` only.
- **Scenario.** A baseline whose `liveState` read hangs: each start abandons the check at 20 s and
  rolls back, but the read keeps its target session until its own timeout; with the backoff, up to
  five introspection sessions pile up on the already slow target. No correctness impact (read
  only, the start transaction is gone).
- **Fix.** Thread the signal through the target-reading kinds (close the session on abort, as
  `#liveBindings` does), or document the limit next to `DISPATCH_DEADLINE_MS`.

### F5 · P3 · CONFIRMED (by reading) · A maintenance task that lost its lease keeps running

- **Where.** `apps/server/src/composition/worker-tasks.ts:441`
  (`void renewTask(...).catch(() => false)`).
- **Scenario.** A Control Store blip longer than the 300 s task lease (or a renewal refused because
  the lease already ran out): another worker claims the task and runs it while the first one still
  runs it; the `false` from `renewTask` is ignored. This is better than before STAB (no renewal at
  all), and `control.maintenance_tasks` documents tasks as idempotent, so it is hygiene, but the
  STB-08 claim "no second run while its worker lives" holds only while renewals succeed.
- **Fix.** On `false`, log `maintenance.lease_lost` and stop at the task's next checkpoint (an
  `AbortSignal`, already listed as not built), or reword the claim.

### F6 · P3 · CONFIRMED (evidence gap; behavior verified here) · STB-05 evidence overstated

- **Where.** `apps/server/test/http-registry.int.test.ts:238` and the drivers of
  `http-registry-tier`, `http-breakglass`, `http-wave8*`, `http-auth`, `http-stepup`,
  `http-profile`, `http-saved-queries`, `http-audit-export`, `node-lifecycle`: they call
  `processNextOperation` **without** `admit`. The STAB report's "whole server suite as evidence"
  for the newly covered `registry.*` / `target.*` kinds therefore did not exercise the admission
  for most of them (the files that do: `http-migrations`, `http-backups`, `http-drift-accept`,
  `http-role-verifiers`, `node-credential-rotation`, `node-operations`, and the `mcp-int-world`
  suites `mcp`/`cli-import`).
- **What this review did.** Ran copies of those 14 files with the composition's
  `workerDispatchAdmission` injected into every `processNextOperation` call: 13 files, 211 tests
  pass (registry, registry-tier, break-glass, wave8, wave8-fleet, wave8-parity, wave8-sql, auth,
  step-up, profile, saved queries, audit export, nodes). `node-lifecycle` fails 4 of 5 because
  its synthetic node plans have no authority or stored decision: node kinds were already covered
  before STAB, so this is the test's world, not a regression.
- **Fix.** Wire the real admission into those `drive()` helpers so the default-deny is pinned by
  the suites, not only by `dispatch-coverage.test.ts` (which checks classification, not behavior).

### F7 · P3 · PLAUSIBLE · `EXDH` hashed-lock namespace during a rolling deploy

- **Where.** `packages/control-store/src/locks.ts:21`; users in `application/src/migrations.ts`,
  `migrations-engine/src/kind.ts`, `store.ts`.
- **Scenario.** serve and worker share hashed keys (source check, bundle ingestion, migration
  claim). If one role restarts on the new build while the other still runs the old one, the two
  take the same logical lock under different key1 and do not exclude each other for that window.
  STAB documents "serve and worker must run one build"; nothing enforces it.
- **Fix.** Note it in the deployment runbook (stop both, start both), or have readiness compare the
  build of live serve and worker heartbeats.

## Probes that did not find a defect

1. **New bundle `01M93WHEXTQ6JKYEVVJ236EH20_operation-expired-lease-cancel`.** Additive: it is a new
   directory, no frozen bundle file changed (`golden:history origin/main`: 21 frozen bundles
   byte-identical). It `CREATE OR REPLACE`s `operations.operation_guard()`, first created by the
   frozen Wave 2 bundle `01M46KJ…`; the two non-frozen bundles `operation-supersession` and
   `operation-force-release` did the same before, and the earlier `verify.sql` checks
   (`recovery_transition_allowed`, `release_transition_allowed`) still hold, so this follows the
   established pattern rather than altering a frozen object's definition in a frozen file. Grants
   unchanged (`verify.sql` asserts serve has no lease-column grant). Expiry is judged on the
   database clock on both sides (`lease_expires_at` is written with `clock_timestamp()`; the guard,
   `renewLease` and the cancel's `lease_live` all compare with `clock_timestamp()`), and an expired
   lease can never be renewed (`renewLease` requires `lease_expires_at > clock_timestamp()`), so
   "cancel saw it expired" and "worker renewed it" cannot both be true. The audit event is appended
   in the cancel's transaction (`transitionOperation` without `deferAudit`).
2. **Cancel vs. a worker that is starting.** A scratch test (not committed) let a superseding start
   run with a 1 s lease and no renewal while serve took the operation row and then cancelled it.
   Serve's `FOR UPDATE` waits for the start transaction (its `operation_locks` rows hold `FOR KEY
   SHARE` on the operation row), the start then fails on `operation_lease_lost`, `startFailed`
   sees the cancel and records nothing; result `lease_lost` / `canceled`, no execute, chain intact.
   The suspected cycle (deferred append takes the chain lock before the start's own row; serve's
   cancel takes the row before the chain) is therefore not reachable through the cancel while the
   start holds domain rows.
3. **"Not started" truthfulness (C-12, C-13).** `progress.started` is set only after the start
   transaction returned; every pre-commit exit goes to `startFailed`, which records nothing when the
   operation is no longer `queued` (a commit whose answer was lost is then `running` and is
   reconciled by a takeover, never re-started). Only `execute` touches a target for writing, and it
   runs after the commit. Binding checks and the admission are read-only (all `checkBindings`
   implementations read). `startFailureCode` emits only identifier-shaped codes, never messages.
4. **Fencing of the start.** The final `queued → running` re-checks the lease under `FOR UPDATE`
   (`transitions.ts`), and `startFailed` refuses to record when another worker holds a live lease;
   two workers cannot both start one operation.
5. **Backoff and cap.** Lock waits do not count (`recordLockWait` path, `progress.started = true`);
   the backoff is per operation, so S5 holds (an older failing operation does not starve a younger
   one); the cap ends the operation `failed` with its audit event in the same transaction. A target
   that refuses connections is `PLAN_STALE` immediately, as before (`#liveBindings`), so the cap
   only governs hangs and throws.
6. **deferAudit.** Used only by `closeSuperseded` inside the start's savepoint; the deferred events
   are appended inside the same savepoint before it releases, so a refusal or a wait rolls back the
   close together with its (unwritten) audit, and an append failure aborts the whole start
   transaction: no committed transition without its audit event. The ordinary transitions still
   append in their own transaction.
7. **40P01 in an append.** Rethrown as `control_store_serialization_failure` only after the
   transaction failed; nothing is written, the Control Store does not auto-retry
   (`store.transaction` has no retry), and every other append failure is still
   `audit_append_failed`. Acceptable.
8. **42501 kept at 500 (deviation).** Acceptable: after the bundle, the cancel no longer reaches
   `42501` (serve never writes lease columns, and a queued operation holds no committed
   `operation_locks` rows that serve would have to delete), and a refused grant elsewhere is a
   deployment defect that should page, as `http-backups` pins.
9. **STB-14 double audit.** Reconcile appends `migration.apply` only when the progress row is not
   `applied`; execute writes progress and that audit event in one transaction, so a migration is
   never audited twice.
10. **Default-deny for the other kinds.** All 66 worker kinds are classified; only the five
    `access.*` are exempt. Backups, restores, nodes, connections, migrations, baseline, ledger
    reconcile, import replay, revision purge, force release and credential rotation run through
    suites with the real admission (`http-backups`, `node-*`, `http-migrations`, `http-wave8`,
    `cli-import`/`mcp` via `mcp-int-world`, `node-credential-rotation`); registry and target kinds
    were verified by this review's admission-wired copies (F6).

## Regression tests: do they fail before?

Spot-checked by reverting one line each, then restoring (`git status` clean afterwards):

| Reverted | Test | Result with the revert |
|---|---|---|
| `driver.ts:230` `return startFailed(...)` → `throw error` | `start-failures.int.test.ts` | 5 failed (S1b ×2, S2, S5, STB-19); S1a and lease renewal pass (they depend on the bundle and `withLease`, not on this line) |
| `driver.ts` `closeSuperseded(..., { deferAudit })` → no defer | `audit-last.int.test.ts` | S3 and S4 fail |
| `audit/src/writer.ts` serialization rethrow disabled | `chain.int.test.ts -t deadlock` | fails |

## Commands and results

All after `source /root/exdb-testenv.sh`, at `ce84d9e` plus no change.

| Command | Result |
|---|---|
| `packages/operations`: `npx vitest run` | 2 files, 14 passed |
| `packages/operations`: `npx vitest run --config vitest.integration.config.ts` | 7 files, 63 passed |
| `packages/audit`: unit / integration | 46 / 49 passed |
| `packages/control-store`: unit / integration | 28 / 119 passed |
| `apps/server`: `npx vitest run` | 18 files, 223 passed |
| `apps/server` integration: `http-migrations`, `http-nodes`, `http-backups`, `agent-e2e`, `node-operations` | 5 files, 66 passed |
| `apps/server` integration: 14 admission-wired copies (scratch, deleted) | 13 files pass (211 tests); `node-lifecycle` 4 failed, see F6 |
| `apps/server`: `npx vitest run --config vitest.integration.config.ts` (whole config) | 35 files, 432 passed |
| `bun run typecheck` | pass |
| `bun run check` | no findings (2477 files) |
| `bun run boundaries` | boundaries hold (44 components) |
| `bun run golden:check` | golden vectors intact (16 files) |
| `bun run golden:history origin/main` | intact: 453 vectors unchanged, 21 frozen bundles byte-identical, 41 MCP tool versions unchanged |
| `bun run secrets` | no secrets in 3473 tracked files |

## Not reviewed

- STB-06 (break-glass workstream), ADR-0041 / OD-78 / OD-79 design content beyond consistency.
- STB-15's crash window and STB-18 (STAB marks them NOT EXECUTED / NOT PROVEN; not re-probed).
- CI: no GitHub Actions run exists for this branch.
