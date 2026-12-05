# Stability discovery: the core engines

Date: 2026-12-05. Phase: engineering maturation, discovery. This document records findings
only. It changes no product code and no other document. The fixes it proposes are
**[PLANNED]** candidates, not decisions.

**Scope.** `packages/operations` (accept, claim, start, execute, reconcile, verify, the
transition guard); `packages/application` (dispatch admission, cancel); the `apps/server` worker
role (operations loop, maintenance tasks, readiness, metrics); `packages/migrations-engine`
(execute, reconcile, verify, baseline, advisory locks); `packages/control-store` (pool,
transactions, task leases); `packages/audit` (chain append); `packages/backups` (system catalog
refresh); `packages/nodes` (job wait).

**Reference documents.** The code was read against
[`operations-engine.md`](../../../02-control-plane/operations-engine.md),
[`04-migrations/`](../../../04-migrations/README.md),
[`audit.md`](../../../02-control-plane/audit.md),
[`incident-model.md`](../../../12-operations/incident-model.md) and the open items of
[`PRE-WAVE-11-REVIEW.md`](../../PRE-WAVE-11-REVIEW.md) (TC-1a, VC-1 to VC-1j, W9-04 and W9-05).

**Labels.**

- **VERIFIED** **[OBSERVED]**: a throwaway probe reproduced the finding against PostgreSQL
  17.11 (the local Docker database from `source /root/exdb-testenv.sh`). Section 2 has the
  probes.
- **CONFIRMED-BY-READING**: the code path leaves no doubt, but the finding was not executed.
- **SUSPECTED** **[ASSUMPTION]**: the defect is plausible, but its reachability or impact is
  not proven.

**Severities.** P0 data loss or a security defect; P1 stuck or inconsistent state; P2 degraded
behavior; P3 hygiene.

**No P0 was found.** The core safety properties hold under the races tried here (section 8).

## 1. Findings at a glance

| ID | Sev | Label | Finding | Tested in repo |
|---|---|---|---|---|
| STB-01 | P1 | VERIFIED | The dispatch binding check has no deadline and no lease renewal. If an operation's check outlasts its lease, the operation is re-claimed on every poll and never ends, and it wedges the worker for every other operation. | no |
| STB-02 | P1 | VERIFIED | A `queued` operation that a worker once claimed keeps `lease_owner` after a crash, a throw or a lost lease in the start. It can then never be canceled: cancel answers HTTP 500. | no |
| STB-03 | P2 | VERIFIED | A recovery or force-release start takes the installation-wide audit chain lock before the target read and holds it during the read. | no |
| STB-04 | P2 | VERIFIED | The audit chain lock and the `operation_locks` rows are taken in opposite orders, which produces a deadlock (`40P01`) that surfaces as `audit_append_failed`. | no |
| STB-05 | P2 | CONFIRMED-BY-READING | The dispatch admission covers an allowlist of kinds. Production `migration.baseline` and `ledger.reconcile`, import replay, `access.*`, most `registry.*`, `target.*` and `operation.force_release` start without an approval recount or an authority re-check. | partly |
| STB-06 | P2 | CONFIRMED-BY-READING | Break-glass revoked or expired between accept and dispatch is still honored at dispatch. | no |
| STB-07 | P2 | CONFIRMED-BY-READING | The worker runs one operation at a time. Node-job, catalog-refresh and migration kinds block every target for minutes. | no |
| STB-08 | P2 | CONFIRMED-BY-READING | The maintenance loop is sequential, has no per-task deadline and never renews its 300 s task lease. A hung task is invisible to readiness, and a task can run twice. | no |
| STB-09 | P2 | CONFIRMED-BY-READING | Observability gaps: no age gauge for the leased states, no expired-lease gauge, `loop_failed` logs only `error.name`, and catalog-refresh failures do not show. | n/a |
| STB-10 | P2 | CONFIRMED-BY-READING | Growth is unbounded: about 288 system refresh operations per cluster per day, each with events, plan and audit, and no pruning (VC-041). | n/a |
| STB-11 | P3 | CONFIRMED-BY-READING | Dispatch has no kind-version check (accept has one). | no |
| STB-12 | P3 | CONFIRMED-BY-READING | Unfenced step events between execute and the outcome transition can turn a known outcome into a reconciliation. | no |
| STB-13 | P3 | CONFIRMED-BY-READING | Migration reconcile reports `applied` for a partially applied plan. | no |
| STB-14 | P3 | CONFIRMED-BY-READING | Reconcile writes no per-migration `migration.apply` audit event for the rows it finds. | no |
| STB-15 | P3 | SUSPECTED | A crash in the baseline window leaves the import report `open`. | no |
| STB-16 | P3 | CONFIRMED-BY-READING | `hashtext` keys share the `EXDB` advisory namespace with the fixed keys. | no |
| STB-17 | P3 | SUSPECTED | A verification row is written on the target without a fence. | no |
| STB-18 | P3 | SUSPECTED | `credential.rotate` takes only `cluster:config`, so it can run during a migration of the same cluster. | no |
| STB-19 | P3 | CONFIRMED-BY-READING | `operation_kind_unknown` after a claim leaves the lease set (latent). | no |

## 2. Evidence (probes)

The probes are throwaway and outside the repository, under
`/tmp/claude-0/s/203971440013/scratchpad/stability/` (`s1-engine.int.test.ts`,
`s4-deadlock.int.test.ts`, `s5-wedge.int.test.ts`, and a `vitest.config.ts` that extends
`integrationConfig` and runs the files one after another). Each uses the repository's own
`migratedTestDatabase` and the synthetic kinds of `packages/operations/test/support.ts`. Run
them from that directory:

```bash
source /root/exdb-testenv.sh && npx vitest run --config vitest.config.ts
```

Output (2026-12-05): 3 files, 7 tests, every one passing. A passing test means the defect
reproduced.

```text
S1 cancel error: ControlStoreError control_store_permission_denied
S1b after 3 rounds: queued attempt 3 leaseOwner true
S2 outcomes [ 'lease_lost', 'lease_lost', 'lease_lost' ] state queued attempt 3
S3 unrelated plan creation waited ms: 2750 fix result done
S4 results [q, r]: [ 'threw:audit_append_failed:40P01', 'done' ] states [q, r, stuck]: [ 'queued', 'succeeded', 'verification_failed' ]
S5 statuses ['lease_lost:A' x5]  A queued attempt 5   B queued attempt 0   B executed 0
```

| Probe | Setup | Shows |
|---|---|---|
| S1a | Claim with a 200 ms lease, no start (a crash), then a serve cancel | STB-02 |
| S1b | A kind whose dispatch `checkBindings` throws; 3 rounds | STB-02: the operation stays `queued`, retried on every poll with the lease set, and cannot be canceled |
| S1c | Control: an operation that was never claimed cancels | the guard otherwise works |
| S2 | A 700 ms binding check against a 400 ms lease; 3 rounds | STB-01: the operation never ends, and `execute` is never called |
| S3 | A needs-attention operation is superseded by a recovery whose binding check takes 3 s, while serve creates an unrelated plan | STB-03: the unrelated plan waits 2.75 s on the chain lock |
| S4 | Q holds an uncommitted domain row E during a slow check. R (a recovery of a stuck operation on D, taking D and E) holds the chain lock and waits on E | STB-04: PostgreSQL aborts Q with `40P01` |
| S5 | The oldest operation A has a slow dispatch check; the younger, unrelated B has another domain; one worker, 5 rounds | STB-01: B never runs |

## 3. State machine trace

States: initial `awaiting_approval` and `queued`; working `running`, `verifying` and
`needs_reconciliation`; parked `needs_attention` (keeps its locks); terminal `succeeded`,
`failed`, `verification_failed` and `canceled` (lease cleared, locks released).
`applyOutcome` and `verificationOutcome` are separate fields; `state_admits` constrains which
pairs each state allows.

The guard is `operations.operation_guard`. Its current body is in the bundle
`01M6DV2NQJDYWP4GXT46DTRK2S_operation-force-release/up.sql:16-63`. It also limits serve to
`awaiting_approval|queued -> queued|canceled` while `OLD.lease_owner IS NULL` (lines 55-58).

| Step | Who | Transaction | What it does |
|---|---|---|---|
| accept | serve | `test.accept`/`operations.accept` | Locks the plan row `FOR UPDATE`. Takes the approvals advisory lock (`accept.ts` ~289). Runs the live binding check under `withDeadline` with a 30 s limit (`accept.ts:53`, VC-123). Checks the kind version (`accept.ts:227`). Inserts the operation unleased. |
| approve, cancel | serve | one transaction | Allowed only while the operation is unleased (guard lines 55-58). The column grant `operations-engine/up.sql:282` lets serve update only `state` and the outcome columns. |
| approvals expire | worker maintenance | task `operations.approvals_expire` | Ends the four-hour approval window (VC-057). |
| claim | worker | `operations.lease.candidate` (autocommit) | Picks the oldest claimable operation `FOR UPDATE SKIP LOCKED`, skipping a lock waiter whose blocker still holds the domain (VC-008) and backing off an `unknown` outcome (VC-058). Sets a 30 s lease and increments `attempt` (`leases.ts:21,58-100`). Taking over a leased state sets `next = reconcile`. |
| start | worker | `operations.driver.start` | Inside a savepoint: `closeSuperseded` (writes audit), then `acquireLocks`, then `kind.checkBindings`, then `admit` (`driver.ts:189-197`). Then `queued -> running`, or `-> failed` with `PLAN_STALE` or `GRANT_REVOKED`. A wait releases the queued lease (`driver.ts:244-245`). **No lease renewal and no deadline.** |
| execute | worker | `withLease` (renews every 10 s) | Fenced Control Store writes take `leaseHeld ... FOR SHARE` in the writing transaction. A migration checks `stillHolds()` before the target COMMIT (`kind.ts:587`). |
| outcome | worker | `transitionOperation` | `running -> verifying`, or `-> failed`, or `-> needs_reconciliation` on an unknown result. Writes audit at the end (`transitions.ts:200`). |
| reconcile | worker | `withLease` | Takes the target's session advisory schema lock with a 120 s deadline, then reads the ledger. Moves to `verifying`, `failed` or `needs_attention`. |
| verify | worker | `withLease` | `verifying -> succeeded`, `verification_failed` or `needs_attention`. |
| parked exits | worker | start of another operation | A verify-retry request, supersession by a recovery plan, or `operation.force_release`. Each closes the parked operation in the new operation's start (`supersede.ts:96-159`). |

The Control Store pool sets `statement_timeout` 30 s, `idle_in_transaction_session_timeout`
60 s and `connect_timeout` 5 s (`store.ts:363-370`), with `poolMax` 10 for the worker
(`runtime.ts:60`). The audit append takes the global
`pg_advisory_xact_lock(EXDB, chain)` and holds it until COMMIT (`audit/src/writer.ts:106`), so
every audited transaction of the installation is serialized behind the one that holds it.

## 4. P1 findings

### STB-01 The dispatch binding check can wedge the worker (P1, VERIFIED)

**Where.**

- `packages/operations/src/driver.ts:194-197`: `kind.checkBindings(plan)` and
  `options.admit(...)` are called with no signal and no deadline.
- `withLease` (`driver.ts:86`) is first used at `driver.ts:252` (execute), so nothing renews
  the lease between the claim and the start's transition.
- The claim orders by `created_at` (`leases.ts:88`).
- `processNextOperation` maps `operation_lease_lost` to `lease_lost` and returns
  (`driver.ts:159-167`), with no backoff.
- The accept has a deadline (`accept.ts:53,238`, VC-123); dispatch has none.

**Scenario.**

1. A `migration.apply` on a production target is `queued`. The target answers slowly
   (a catalog lock wait, a disk stall, a large fingerprint read), and the start's binding
   check takes 35 s.
2. The 30 s lease has expired, so the guard in `transitionOperation` refuses
   (`operation_lease_lost`). The start transaction rolls back, taking its domain rows with it.
3. At the next poll (2 s later) the same worker claims the same operation again. It is still
   the oldest claimable, its lease has expired, and it is not a lock waiter.

This repeats for ever, with `attempt` growing. No other operation of the installation, on any
target, runs on that worker (S5: B never runs). **[ASSUMPTION]** `reos-01` runs one worker
process, so the installation would stop executing. With several workers, a second worker that
claims A while the first is still in its check blocks on the first one's uncommitted
`operation_locks` insert, so each worker can be caught in turn.

A check that runs past 60 s also crosses `idle_in_transaction_session_timeout`. The server then
kills the start's session, so the round throws instead of returning `lease_lost`, and the lease
stays set (STB-02).

**Detection today.** `exdb_operation_oldest_waiting_seconds` rises and
`exdb_operations_loop_total{outcome="lease_lost"}` counts. No alert, runbook step or readiness
check names this state.

**Fix.**

1. Run `checkBindings` and `admit` under `withDeadline(BINDING_CHECK_DEADLINE_MS)` with an
   `AbortSignal`, as accept does. Keep the deadline below the lease, or renew the lease from the
   claim onward (wrap the whole start in `withLease`).
2. On a deadline, call `releaseQueuedLease` and record a `bindings_timeout` event. After *n*
   attempts, end the operation `failed` with `TARGET_UNAVAILABLE` and `not_started`.
3. Add a claim backoff for `queued` operations by attempt, with the same shape as VC-058, so
   that one operation can never take every claim.
4. Read the target before the Control Store transaction opens. This is the "NOT BUILT" half
   of VC-123.

**Regression.** Port S2 and S5 to `packages/operations/test/driver.int.test.ts`. A synthetic
check slower than the lease must end in a backed-off or terminal state, and a younger unrelated
operation must run within one poll.

### STB-02 A once-claimed queued operation cannot be canceled (P1, VERIFIED)

**Where.**

- The guard refuses serve when `OLD.lease_owner IS NOT NULL`
  (`01M6DV2NQJDYWP4GXT46DTRK2S_operation-force-release/up.sql:55-58`).
- `transitions.ts:146-151` clears `lease_owner` and `lease_expires_at` on a final transition.
  Serve has no grant for those columns (`operations-engine/up.sql:282`), so the cancel fails
  first with `42501`.
- `request.ts:179-215`: `control_store_permission_denied` is not in `CONTROL_STORE_DEGRADED`,
  so the person gets 500 `INTERNAL`.
- Only the waiting path releases a queued lease (`driver.ts:245`, `leases.ts:221`). A crash
  between the claim and the start's commit, the `operation_kind_unknown` throw
  (`driver.ts:155-157`), any non-lease error thrown in the start (`driver.ts:166`) and a lost
  lease in the start (STB-01) all leave it set.

**Scenario.** A deploy restarts the worker between a claim and the start. Until another worker
starts the operation, the person cannot cancel it (S1a). When the start keeps failing (a
binding read that throws, S1b, or STB-01), there is no exit at all: cancel is refused,
`operation.force_release` and recovery plans accept only `needs_attention`, and the operation
is re-claimed on every poll as the oldest, which also wedges the worker as in STB-01. The only
way out is a hand edit of the Control Store.

**Fix.**

1. In `processNextOperation`, release the queued lease in a `finally` whenever the start did
   not commit, including `operation_kind_unknown`.
2. Cap the start attempts, then end the operation `failed` with a stable code from the worker.
3. Let a person's cancel reach a once-claimed operation. Either relax the guard to
   `OLD.lease_owner IS NULL OR OLD.lease_expires_at < clock_timestamp()` and do not clear
   columns serve may not write, or record the cancel as a request the worker executes (as the
   verify retry does). Either change is an additive bundle, because the bundles are frozen.
4. Map `42501` and `EXO02` to a typed 409 conflict instead of 500.

**Regression.** Port S1a and S1b. After a claim without a start, a cancel must succeed, and a
start that throws three times must end terminal and stop being re-claimed.

## 5. P2 findings

### STB-03 A recovery start holds the audit chain lock during target I/O (P2, VERIFIED)

**Where.** `driver.ts:191` runs `closeSuperseded` before `checkBindings` at line 194. That
calls `supersede.ts:96-159`, then `transitionOperation`, then `appendAuditEvent`
(`transitions.ts:200`), which takes the chain lock (`writer.ts:106`) and holds it until COMMIT.

**Scenario.** An operator supersedes a parked migration with a verify plan, a recovery plan or
`operation.force_release`, and the target is slow or unreachable. For the whole binding check
(bounded only by the target session's own deadlines: a 5 s connect plus the statement and
evidence reads), every audited write of the installation waits. That includes plan creation,
approvals, accepts, sign-ins and every other worker transition. Serve's 30 s
`statement_timeout` turns longer waits into failed requests. In S3, an unrelated plan creation
waited 2.75 s behind a 3 s check.

**Fix.** Rule: "audit last". In a transaction that does I/O outside the Control Store, the
audit append must be the last statement before COMMIT. Split `closeSuperseded` into two parts:

- the state change and lock release, which stay first because they free the domain;
- an audit append that runs after `checkBindings` and `admit`.

The alternative is to run the target read before the transaction and re-validate cheaply
inside it.

**Regression.** Port S3. An unrelated audited write must complete within, say, 200 ms while a
recovery's binding check sleeps for 3 s.

### STB-04 Lock-order inversion between the chain lock and domain rows (P2, VERIFIED)

**Where.** This is the same start path as STB-03:

- Q, an ordinary start, inserts its `operation_locks` row (E) in a savepoint, then reads its
  bindings, then appends audit.
- R, a recovery start, appends audit in `closeSuperseded` (and so holds the chain lock), then
  inserts E and waits on Q's uncommitted row.
- When Q reaches its own audit append, the two transactions wait on each other.

**Observed.** PostgreSQL aborts Q with `40P01`. The error surfaces as
`AuditWriteError audit_append_failed`, with the cause chain carrying the sqlstate. Q stays
`queued` with its lease set (STB-02) until it is claimed again. Operators are told that "audit
cannot be written, mutations stop", so this log line is misleading and alarming.

**Fix.** The STB-03 fix removes the inversion. In addition, classify `40P01` and `40001`
under `appendAuditEvent` as a retryable concurrency error, not an audit failure.

**Regression.** Port S4. Neither start may throw, and both must end in their expected states.

### STB-05 Dispatch admission is an allowlist (P2, CONFIRMED-BY-READING)

**Where.**

- `apps/server/src/composition/access.ts:320-345`: `workerDispatchAdmission` covers the node
  kinds, the SQL kinds (`migration.apply`, `rollback`, `resume`), `migration.verify`, drift
  accept, `connections.*`, the backup, restore and catalog kinds and
  `registry.cluster.adopt_agent`.
- `packages/application/src/dispatch.ts:49`: `if (!covered.has(plan.kind)) return []`.
- Not covered: `migration.baseline` and `ledger.reconcile` (whose production rules require
  approval and reauthentication, `packages/policy/src/catalog/migrations.ts` ~590-640),
  `migration.import.replay`, the revision purge, `access.*`, most `registry.*`, `target.*`,
  `backup.repository.attest_offline_key` and `operation.force_release`.

**Scenario.** A production baseline or ledger reconcile is approved and queued. While it waits
behind a domain lock, an approver loses `plans.approve`, or the applying person loses the
role. It starts anyway: there is no approval recount and no E27 authority check. This
contradicts `operations-engine.md` ~725 ("node, cluster, SQL and migration kinds") for the
migration kinds.

**Fix.** Make the admission default-deny. Every registered kind is covered unless the
composition exempts it with a written reason. Add a test that enumerates
`KindRegistry.names()` against the admission's set.

**Regression.** A test of the kind list, plus an integration case: revoke the approver's
`plans.approve` between accept and dispatch of a production baseline, and expect
`PLAN_STALE` and `not_started`.

### STB-06 Break-glass is not re-checked at dispatch (P2, CONFIRMED-BY-READING)

**Where.** `packages/registry/src/apply.ts:91-123` (`recheckAtDispatch`) passes the plan's
`breakGlass` into the policy request. `packages/policy/src/engine.ts:76-85`
(`breakGlassHonored`) reads the overridden rules from the request but not the grant's
revocation or expiry.

**Scenario.** The time-boxed break-glass grant ends, or an owner revokes it, while the
operation waits for a domain. The operation still starts under the override. Break-glass
activation is refused today because OD-21 is open, which lowers the reachability for now.

**Fix.** For a plan that carries `overriddenRules`, check `grantUsable(breakGlassId, now)` at
dispatch, and fail with `GRANT_REVOKED` when the grant no longer holds.

**Regression.** Revoke the grant between accept and dispatch, and expect `failed` with
`not_started`.

### STB-07 One operation at a time per worker (P2, CONFIRMED-BY-READING)

**Where.** `apps/server/src/composition/operations-loop.ts` runs one sequential tick
(`pollMs` 2000) that calls `processNextOperation` once.

**Long holds.** A node-job operation holds the loop for up to its job window (about 15
minutes for an apply job). `CatalogRefreshKind` (`backups/src/kinds.ts:1104-1215`) waits up to
`READ_JOB_SECONDS` (300 s) per job, one job after another (the archive status, then each
repository), so a node that stops polling holds the loop for (1 + repositories) x 300 s. A
reconcile waits up to 120 s for the schema lock. This is head-of-line blocking for every target. With OD-73's refresh every 5 minutes per
cluster, a single dead node can starve every migration of the installation.

**Fix.** Run a bounded set of operations at once (N, configurable), independent per
exclusivity domain, or give the long kinds their own lane.

### STB-08 The maintenance loop has no deadline and no lease renewal (P2, CONFIRMED-BY-READING)

**Where.** `apps/server/src/composition/worker-tasks.ts:386-460` runs the tasks one after
another. `claimDueTask(..., 300)` (`worker-tasks.ts:410`, `control-store/src/maintenance.ts:30-51`)
takes a 300 s lease and never renews it. No task has its own timeout.

**Scenario.** One slow or hung task holds every later task, including `plans.expire`,
`operations.approvals_expire`, `nodes.sweep` and `metrics.refresh`. With two workers, a task that runs past 300 s is claimed and run a second time. The tasks are
documented as idempotent, but `audit.verify_full` and `backups.catalog_refresh` are expensive.
Readiness reports `maintenance` only after three consecutive failures, so a hang looks
healthy.

**Fix.** Give each task a deadline and an `AbortSignal`; renew the task lease while it runs;
give the fast tasks (expiry, metrics) their own lane; add a readiness check for "a task has
been running for longer than its budget".

### STB-09 Observability gaps (P2, CONFIRMED-BY-READING)

See section 7.

### STB-10 Growth from system refreshes is unbounded (P2, CONFIRMED-BY-READING)

Since OD-73, `backups.catalog_refresh` plans one system refresh per observed cluster every
5 minutes. That is about 288 operations per cluster per day, each with a plan, events, audit
entries and, for a node job, job rows. The pruning tasks of `data-retention.md` are not built
(VC-041). Operations, events, plans and audit therefore grow without bound:

- `audit.verify_full` (daily) grows linearly with them;
- the operation progress read (`views.ts:464`) has no `LIMIT`.

This compounds OD-70 (the Control Store disk).

**Fix.** Build the VC-041 pruning tasks first for system refresh operations that succeeded,
and keep their audit (retention of the audit stays an owner question). Or record a
no-change refresh as an aggregated observation instead of an operation.

## 6. P3 findings

| ID | Where | Scenario and impact | Fix |
|---|---|---|---|
| STB-11 | `driver.ts:152-157` (accept checks the version at `accept.ts:227`) | After an upgrade that raises a kind's version, an operation queued under the old version starts with the new code. Latent: every kind is version 1. | Compare `plan.kindVersion` at the start and fail `PLAN_STALE`. |
| STB-12 | `driver.ts:251,275` (`step()` events between execute and the outcome transition) | A Control Store blip after a known execute result throws before the transition. The takeover then reconciles, and for kinds whose reconcile answers `unknown` the operation parks in `needs_attention`. | Write the step events in the same transaction as the outcome transition. |
| STB-13 | `migrations-engine/src/kind.ts:1027` (`anyApplied ? 'applied' : ...`); execute at `kind.ts:688` distinguishes a partial apply | After a takeover of a multi-migration plan, `applyOutcome` overstates a partial apply. The per-migration progress rows stay truthful. | Return `partially_applied` when only some migrations are applied. |
| STB-14 | `kind.ts:936-1027` | A migration that reconcile finds applied gets its mirror row but no `migration.apply` audit event, so the audit search misses that change. | Append the same audit event that execute writes, with `source: reconcile`. |
| STB-15 | `legacy.ts:2783-2830` (baseline execute), `legacy.ts:3000` (reconcile) | A crash after the target COMMIT and before the mirror write: divergence heals the mirror (`recordedRows`), but `import_reports.state` stays `open`, so a second baseline may be offered. | Set `baselined` in reconcile when the target ledger shows the baseline. |
| STB-16 | `kind.ts:343`, `migrations-engine/src/store.ts:205,241` | `pg_advisory_xact_lock(1163412546, hashtext(...))` shares the `EXDB` key1 with the fixed key2 values (for example the audit chain key). A hash collision (about 2^-32 per key) serializes unrelated work. | Use a separate key1 for hashed keys. |
| STB-17 | `kind.ts:723` (`insertVerification` on the target) | A worker that lost its lease mid-verify still writes its verification row on the target. Evidence may then read a "latest verification" from a superseded attempt. | Check `stillHolds()` before that write, or fence evidence reads by operation. |
| STB-18 | the exclusivity of `credential.rotate` (`cluster:config` only) | Rotating the execution or verifier role password during a migration of the same cluster can fail the migration's verifier session with `VERIFICATION_ERROR`, and the operation parks in `needs_attention`. | Have `credential.rotate` also take the `target:*:schema` domains of the cluster's targets, or `cluster:credentials` shared with the migration kinds. |
| STB-19 | `driver.ts:155-157` | `operation_kind_unknown` after the claim leaves the lease set. Latent: no plan-less operation exists. Covered by the STB-02 fix. | Release in `finally`. |

## 7. Observability: would an operator see it?

| Condition | Signal today | Gap |
|---|---|---|
| Wedged dispatch (STB-01) | `exdb_operation_oldest_waiting_seconds` rises; the `lease_lost` count rises | Neither has an alert or a runbook entry, and readiness stays green. |
| Operation stuck in `running`, `verifying` or `needs_reconciliation` (a hung node job) | `exdb_operations{state}` shows a count only | No age gauge: `oldest_waiting` covers only `awaiting_approval` and `queued`. |
| Lease leak (a queued operation with a stale lease; a leased state with an expired lease and no live worker) | none | No gauge for `lease_expires_at < now()` by state. |
| `needs_attention` backlog | the count by state | No age, and no operator queue metric. |
| Loop failures | `operations.loop_failed` logs `error.name` only | No code, operation id or attempt, so S1b cannot be told apart from a Control Store outage. |
| Maintenance task hang (STB-08) | `exdb_metrics_refreshed_timestamp_seconds` goes stale only if the hung task is before `metrics.refresh` | Readiness reacts only to three consecutive failures. |
| Catalog refresh failing | an unreachable cluster is a `warn` log | The task outcome stays a success; failed refresh operations are not counted per cluster; there is no `catalog_stale` finding (VC-038). |
| Dead worker | metrics are refreshed by the worker itself, so they freeze | Only the age of `exdb_metrics_refreshed_timestamp_seconds` shows it; serve should export a "last worker heartbeat age". |

**Proposal.** Each is a small metric, readiness check or alert in
`apps/server/src/composition/ops-metrics.ts` and `worker-tasks.ts:463-494`:
`exdb_operation_oldest_seconds{state}` for every non-terminal state,
`exdb_operation_leases_expired{state}`, `exdb_worker_heartbeat_age_seconds` exported by serve,
`exdb_maintenance_task_running_seconds{task}`, a per-cluster `catalog_age_seconds`, and a
structured `loop_failed` log with the code, the operation id and the attempt.

## 8. Verified sound (no finding)

- **Double accept.** Accepts are serialized on the plan row `FOR UPDATE`.
- **Double dispatch.** `SKIP LOCKED`, the lease, and the `FOR UPDATE` lease check in
  `transitionOperation` let one worker start an operation exactly once. A cancel that races a
  start makes the start lose with `operation_state_changed`.
- **Target COMMIT versus a lost lease.** `stillHolds()` runs immediately before COMMIT
  (`kind.ts:587`); a takeover's reconcile must take the target's session schema lock, which the
  old worker holds until its session ends; the migrator session has server keepalives
  (30/10/3); a COMMIT sent without a reply is `unknown`, never `applied` or `not_applied`
  (`executor.ts`).
- **A crash between the target COMMIT and the mirror write.** `migration.apply` reconcile heals
  it by reading the target ledger. For a baseline, the divergence logic heals it through
  `recordedRows` (see STB-15 for the report state).
- **The non-transactional path.** An incomplete resume log reads as `unknown`, and nothing
  re-runs automatically.
- **A Control Store restart mid-operation.** The fenced write fails, the lease lapses, and the
  takeover reconciles. Nothing is executed twice.
- **Retries.** No path re-executes `up.sql` or runs `down.sql` automatically. VC-058 reconciles
  again; it never re-applies.
- **Catalog refresh duplicates.** At most one open refresh per cluster (the `OPEN_REFRESH`
  query in `auto-refresh.ts`).
- **Node jobs.** `awaitJob` polls every 250 ms, bounded by the job window and the run lease
  (`nodes/src/runner.ts`).
- **In-memory maps are bounded.** The MCP rate limiter sweeps idle buckets
  (`mcp/rate-limit.ts:60-70`), and the gateway listener caps its seen set at 10 000
  (`gateway/agent-listener.ts:350`).
- **Lock waiters.** A waiter is skipped while its blocker holds the domain (VC-008), and a
  wait releases the queued lease (`driver.ts:245`).

## 9. Cross-reference to PRE-WAVE-11-REVIEW

| Review item | Relation |
|---|---|
| VC-123 (accept holds the plan lock while it reads the target; PARTLY) | STB-01 and STB-03 are the dispatch-side half; the "read before the transaction" part is still NOT BUILT. |
| VC-008 (a blocked operation starves the younger ones; IMPLEMENTED) | It covers lock waiters only; STB-01 is the same starvation through a slow or throwing start. |
| VC-058 (reconcile an unknown outcome again; IMPLEMENTED) | Its backoff shape is the model for the STB-01 and STB-02 claim backoff. |
| VC-006/VC-055 (`operation.force_release`) | It does not reach a queued operation (STB-02); STB-03 also applies to its start. |
| VC-038 (no `catalog_stale` finding; PARTLY) | STB-09 and STB-10. |
| VC-041 (pruning NOT BUILT) | STB-10. |
| VC-064 (an old worker after the schema moved) | Related to STB-11 (the kind version at dispatch). |
| TC-025 (the ledger comparison is shallow) | STB-13 and STB-14 are adjacent reconcile truthfulness gaps. |
| W9-05 (cutover blockers) | STB-01, STB-02 and STB-05 should be added before production use under OD-7b and P1-P7. |
| OD-21 (break-glass notification channel) | STB-06 becomes reachable when OD-21 is decided. |
| OD-70 (Control Store disk) | STB-10. |

## 10. Suggested order

1. STB-02 and STB-01 together. They share the start's error handling: release the lease in a
   `finally`, add a deadline, add a claim backoff and cap the attempts.
2. STB-03 and STB-04: the "audit last" rule in the start, plus retryable classification of
   `40P01`.
3. STB-05 and STB-06: a default-deny admission and the break-glass re-check.
4. STB-09: the metrics and readiness checks, so that the remaining items become visible.
5. STB-07, STB-08 and STB-10: worker concurrency, maintenance deadlines and pruning. These are
   larger design changes that need an ADR and owner decisions.
6. The P3 items, opportunistically.
