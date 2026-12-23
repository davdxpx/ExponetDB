# Migration failures, edge cases and recovery

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 6 |
| Read before | [`planning-and-apply.md`](./planning-and-apply.md), [`verification.md`](./verification.md), [`concurrency.md`](./concurrency.md) |

The rule behind every row in this document: **recovery is a new, planned
operation**. Nothing is re-executed implicitly, nothing is rolled back
automatically, nothing in the ledger is edited
([C-14](../00-product/constitution.md#c-14-applied-history-is-immutable-and-content-bound), [C-16](../00-product/constitution.md#c-16-failures-never-trigger-automatic-re-execution-or-rollback)).

## 1. Edge-case catalog

| # | Situation | Detection | State after | Recovery |
|---|---|---|---|---|
| E1 | `up.sql` fails before commit (SQL error, lock timeout, statement timeout) | error from server | `not_applied`; operation `failed`; error with SQLSTATE, statement index | Fix the bundle (new checksum is fine, nothing was applied) or wait (lock timeout), then re-plan |
| E2 | Apply succeeds, L1/L2/L3 verification fails | verification result | `applied`, `failed` | Forward-fix migration, or verify revision + `migration.verify`, or planned rollback (§3). Dependent prod plans blocked, except a declared forward fix (§3.1). |
| E3 | Network breaks after `COMMIT` was sent | no reply | operation `needs_reconciliation` | Automatic reconciliation: ledger row with this `operation_id` present → applied (verify next); absent → not applied |
| E4 | Same plan retried by the client | plan already consumed | unchanged | Existing operation returned (`alreadyAccepted`) |
| E5 | Lock holder (another ExponetDB operation) crashes | session ends on server; lease expires | lock free; crashed operation reconciles | Waiting operation proceeds or has already timed out → re-plan |
| E6 | Target restarts during apply | connection error | before commit: rolled back by server; at commit: E3 | As E1 / E3 |
| E7 | Node agent unavailable | n/a for SQL-only migrations | unaffected | Migrations do not need the agent; backup-gated migrations wait for the backup subsystem (policy) |
| E8 | Legacy migration exists but its checksum provenance is `unknown` | ledger row | imported | Treated as applied history; dependencies on the baseline are satisfied; it never needs a checksum to be re-proven |
| E9 | New migration depends on an imported legacy migration | DAG validation | n/a | Not allowed: bundles depend on the baseline or on bundles (legacy files are not graph nodes) |
| E10 | `verify.sql` times out | statement or lock timeout | `applied`, `error`; operation `needs_attention`, the target's schema domain held | `operation retry-verification` once the cause is gone (the worker re-runs only the verification); with a broken `verify.sql`, a verify revision, then `migration.verify`, whose plan names the operation and closes it as `verification_failed` (TC-005) |
| E11 | Migration requires a non-transactional statement | parser classification | n/a | `transactional: false`; plan alone; approval on prod; §2 |
| E12 | `CREATE INDEX CONCURRENTLY` fails or is interrupted | error / reconciliation | `partially_applied`; an **INVALID** index may exist (still adds write overhead; an invalid unique index still enforces uniqueness) | `migration.resume` with cleanup: it drops exactly the INVALID index and runs the failed statement again (§2) |
| E13 | Required extension missing | plan-time requirement check | n/a | `postgres.extensions.apply` operation (node capability), then re-plan |
| E14 | PostgreSQL version differs from `requires.postgres` | plan-time check | n/a | Denied; upgrade or change the bundle |
| E15 | Staging schema differs from production before the migration | lineage check | n/a | Shown in plan; warn or require approval per OD-14; reconcile environments over time |
| E16 | Production has a hotfix that staging lacks | ledger comparison (worker task `ledger.watch`, every 10 minutes: the production mirror against the evidence target's ledger, read live with the planning trust rules; Wave 10 W10-3) | warning finding `hotfix_without_evidence` (kind `health`) on the production target, naming the migrations, or the evidence target's own divergence; audited | Apply the same migration to staging ([`staging-production-policy.md` §3](./staging-production-policy.md#3-hotfixes)); the finding clears at the next watch, or is resolved `superseded` when no evidence target is left |
| E17 | Two branches added unordered migrations touching the same object | lint `parallel_object_overlap` | n/a | Add an explicit `dependsOn` edge before merge; on prod the lint blocks |
| E18 | Migration removed from the source repository after it was applied | source comparison `applied_not_in_source` (drift kind A) on a plan of the whole source (`sourceComplete`, the CLI's default, at most 50 bundles), on the ids ingest validated, recorded also when the plan is refused afterwards; only applied migrations older than the source's newest bundle count (a newer one means the source is behind: a warning in the plan); Wave 10 W10-3 | warning finding `applied_not_in_source` (kind `health`) on the target, naming the migrations; audited with the caller | Ledger stays; restore the file (a whole source with every named migration clears the finding) or write a migration that undoes it; never delete the ledger row |
| E19 | Migration modified after staging apply (executable text) | `MIGRATION_CHECKSUM_MISMATCH` at the next plan | blocked | Restore the original bytes; put the change into a new migration |
| E20 | Migration modified after staging (comments only) | checksum equal, lint `comment_only_change` | unaffected | none |
| E21 | Dependency cycle | DAG validation | n/a | Fix `dependsOn` (only possible before apply) |
| E22 | Migration's dependency applied with a different checksum on this target | DAG validation | n/a | `MIGRATION_CHECKSUM_MISMATCH`; investigate ledger divergence |
| E23 | Out-of-band DDL on the target between plan and apply | fingerprint binding | plan stale | Re-plan; drift finding records the out-of-band change |
| E24 | Ledger tampered with (row added/removed by hand) | mirror comparison | `LEDGER_DIVERGENCE`, schema changes blocked | `ledger.reconcile` with an explicit operator decision (`adopt_target`; TC-007) |
| E25 | Target restored to an earlier point in time | restore operation or generation/identity mismatch | ledger reflects the restored state; mirror reconciled; plans stale | The operator plans `ledger.reconcile` (`adopt_target`, with a note; production: approval and re-authentication): the mirror rows the target no longer has move to `migrations.ledger_mirror_history`, the live rows are mirrored, and migrations after the restore point show as pending again (planned from the stored bundles, with the same checksums as before) (TC-007) |
| E26 | Control Plane restarts during an operation | lease expiry | reconciliation by new worker | Automatic; see [`../02-control-plane/operations-engine.md` §4.2](../02-control-plane/operations-engine.md#42-workers-and-leases) |
| E27 | Grant of the applying client revoked mid-operation | authorization re-check at dispatch, at execution start and before each further migration | remaining migrations not started (`GRANT_REVOKED` in their progress); operation `failed` with `GRANT_REVOKED` when nothing ran, else `verification_failed` (`partially_applied`) with what ran verified | Re-plan by an authorized actor |
| E28 | Plan approved after the target changed | bindings re-checked at execution start | `PLAN_STALE`, nothing executed | Re-plan, re-approve |
| E29 | `ALTER TYPE … ADD VALUE` and use of the new value in one migration | lint `enum_value_used_in_same_tx` | n/a | Split into two migrations |
| E30 | Data migration too large for one transaction | statement timeout / lock contention | E1 | Use a data change in pieces ([§2.1](#21-a-data-change-in-pieces)), a non-transactional bundle whose statements each process a bounded batch, or an application-side backfill job; ExponetDB does not run unbounded backfills in a schema transaction |
| E31 | The start of a queued operation cannot finish (the binding read of a slow or unreachable target outlasts its deadline, the read throws, the worker dies between its claim and its start) | start deadline (`bindings_timeout`), a thrown start, an expired lease | nothing executed; each failed start is an event, the lease is given back, the claim backs off (5 s, doubling); after five failed starts `failed` / `not_started` (`TARGET_UNAVAILABLE` or `INTERNAL`, detail `start_attempts_exhausted`); a person may cancel it meanwhile, also after a worker died (STB-01, STB-02) | Re-plan once the target answers; see [`../02-control-plane/operations-engine.md` §4.2](../02-control-plane/operations-engine.md#42-workers-and-leases) |

### 1.1 A failed statement, explained (E1)

**[DECIDED]** (maturation F-09, 2026-12-05; corrected after review REV-MIG
P1-2, [D-MIG-4](../14-roadmap/maturation/decisions.md)) The per-migration
progress of the operation (`migrations[]` on the operation view, REST and
MCP) explains a statement that failed with `MIGRATION_EXECUTION_FAILED` or
`MIGRATION_LOCK_TIMEOUT` by **value-free facts only**, besides
`statementIndex` (counted from 0) and `sqlstate`:

- `condition`: PostgreSQL's condition name for the SQLSTATE (for example
  `undefined_table` for `42P01`), or of its class; on every tier, also for
  operations recorded before this change.
- `nextSteps`: the supported ways forward, most likely first. While the id
  is applied on no target (a nonprod failure of a new bundle): `revise` (the
  same migration id with corrected files is the next revision), `discard`
  ([`migration-bundles.md`](./migration-bundles.md#revising-and-discarding-a-pending-bundle)),
  `retry`. On production, or once any target has the id applied, its text
  can no longer change: `fix_forward` (a later bundle that depends on it) and
  `retry`. Only `resume` when a non-transactional bundle stopped part-way
  (§2).
  **[DECIDED]** (maturation round 2, UXT-1 N-02, 2026-12-06) `retry` is
  offered only where running the same statement again can succeed, by the
  SQLSTATE's kind (`failureKindOf`, one kind per class of PostgreSQL's
  appendix "PostgreSQL Error Codes", 16 to 18, each class tested):

  | Kind | Classes | `retry` |
  |---|---|---|
  | transient | `08` connection, `40` transaction rollback (serialization, deadlock; not `40002`, `40003`), `57` operator intervention (shutdown; not `57014`, `57P04`), `72` snapshot too old; and `55P03` lock not available, `55006` object in use, `MIGRATION_LOCK_TIMEOUT` (a lock wait, whether PostgreSQL reports it as `55P03` or as a lock-timeout `57014`) | first |
  | environment | `53` insufficient resources (disk, memory, connections), `58` system error (I/O), `F0` configuration file, `57P04` database dropped, `25006` read-only transaction (a standby) | first (once the cause is fixed; the bundle is not at fault) |
  | environment, statement timeout | `57014` reported as `MIGRATION_EXECUTION_FAILED`: the statement ran out of its `statementTimeout` (review REV-MIG round 6, R6-1) | last: run unchanged it meets the same budget while it holds its locks; first a revision with a larger `statementTimeout` or a smaller step |
  | definition | `03`, `09`, `0A`, `0B`, `0F`, `0L`, `0P`, `0Z`, `20`, `24`, `25`, `26`, `28`, `2B`, `2D`, `2F`, `34`, `38`, `39`, `3B`, `3D`, `3F`, `42` (for example `42P01` undefined_table), `54`, `55` (other than above), `HV` | not offered: it fails the same way; revise or discard, or fix forward |
  | data | `21`, `22`, `23`, `27`, `44`, `P0` (a `RAISE` or `ASSERT` in the bundle), `40002` (a deferred constraint failing at commit) | not offered: it fails until the bundle handles the target's rows |
  | unknown | `XX` internal error, `40003` statement completion unknown, any other code | last |

  The operation's `migrations[].failureKind` carries the kind (one of
  `transient`, `environment`, `definition`, `data`, `unknown`; the contract's
  `FAILURE_KINDS`), so a client shows the server's one classification
  instead of keeping its own table (round 2, WEB-1).

  An applied bundle whose **verification** failed (state
  `verification_failed`) is never revised; its resolution names both ways
  out: if `verify.sql` is wrong, a **verify revision** (the same id and
  `up.sql` with a corrected `verify.sql`, stored with the bundle ingest)
  and `migration.verify`; if the change is wrong, a forward fix (round 2,
  UXT-1 N-01; §E2).

**PostgreSQL's message, hint and DETAIL are never read into the record.**
A message can quote row values (an invalid cast of existing data quotes the
value; a `RAISE` can carry a query result), and the operation is readable
with `targets.read`, which is neither `data.read` nor subject to the masking
of sensitive columns; redaction cannot make free text safe. The engine
stores the condition name in the progress row's `gate` document under
`failure` (no Control Store schema change). A person reads the message by
reproducing the statement where they may read the data (a nonprod copy, the
SQL editor's draft). Tested with a canary value in a failing cast and in a
`RAISE` (`authoring.int.test.ts`): the canary is in no record of the
operation.

## 2. Non-transactional migrations

`transactional: true` is not decoration: it selects the executor
([`planning-and-apply.md` §4.3/4.4](./planning-and-apply.md#43-transactional-migration)).
For `transactional: false`:

- **Behavior**: statements run in autocommit, one by one; each successful
  statement is recorded as an event in the target ledger before the next starts.
  The ledger row (`applied`) is written only after the last statement and the
  structural checks succeed.
- **Verification**: identical layers L1-L3 after the ledger write; there is no
  L0 (nothing to roll back).
- **Partial failure**: the event log tells exactly which statements completed.
  The target receives a blocking finding `nontransactional_migration_incomplete`
  that denies further schema plans on that target until resolved:
  - `migration.resume(target, migrationId)`: a new plan that continues at the
    failed statement, bound to the event log and to a fingerprint that shows the
    expected partial state (and, for `CREATE INDEX CONCURRENTLY`, to the absence
    of a leftover invalid index, which the plan can include as a cleanup step);
  - `migration.give_up(target, migrationId)` **[DECIDED]** (2026-12-23): a plan
    of its own that ends the migration without completing it (below). It is
    also the way out where no resume can be planned (see the limit below). A
    migration written to clean up is refused like any other until one of the
    two has run.
  Planning an apply or a rollback on such a target is refused with
  `MIGRATION_INCOMPLETE` (`details.migrationId`), and the bundle cannot be
  discarded. An apply or rollback plan made before the stop is refused under the target lock (`PLAN_STALE`, binding
  `event_log`): when only rows were changed, neither the ledger nor the
  fingerprint shows it, and the same bundle would run from its start again.
  A failure before any
  statement took effect (statement 0, and not a `CONCURRENTLY` statement that
  can leave an INVALID index) is closed at once with a `ledger_reconciled`
  event (`not_applied`) and blocks nothing **[DECIDED]**.
- **What the operation says** **[DECIDED]**: `failure` names the failed
  statement and the condition, not `verify.sql`, and what has to happen before a
  resume can succeed. Rows that do not allow the change (`failureKind: data`)
  are `ask_human`: ExponetDB plans no other migration meanwhile, so the
  application or a person corrects them. A lock or a conflict is `replan`. A
  denied resume plan carries the step of its finding (`cleanup: true` for an
  INVALID index), never "fix the bundle".
- **`migration.resume` in Wave 6** **[DECIDED]** (`planMigrationResume`,
  the apply kind under the name `migration.resume`, class `high`):
  - The plan reads the target's event log since the latest `nontx_started`
    and finds the first statement without a done event. It never re-runs
    that statement blindly; a catalog readback decides:
    `failed_without_effect` (a recorded SQLSTATE, or a failure before the
    statement ran: an autocommit statement that failed rolled back) runs it
    again; after a crash gap, `present` (all of the statement's structural
    expectations hold: recorded as done with `readback: present`, the next
    statement runs) or `absent` (none holds: it runs again); `invalid_index`
    (a `CREATE INDEX CONCURRENTLY` left an INVALID index) continues only
    when the request sets `cleanup`; `ambiguous` or `unreadable` (no
    expectations, a procedural statement, partly true expectations, or a
    catalog read that failed) is a blocking finding and denies the plan.
    `all_done` (every statement done, the record step failed, e.g. L0)
    retries only the record step.
  - **[DECIDED]** (verification campaign VC-106, 2026-11-02) The event log is
    data of the managed database, so the operation it names is not trusted: the
    plan accepts it only when the Control Store knows it as an apply or a
    resume of **this** target whose plan lists the migration. Which operation
    ran last for the migration, and with it the bundle revision, comes from
    the Control Store alone; the revision must be the one of the operation in
    the event log, and an operation stuck on this migration
    (`needs_attention`) must be the one that ran last. Anything else is
    `NOT_FOUND`; the plan never closes another operation.
  - The plan binds the item of the plan that ran last (checksum, bundle digest,
    execution role, timeouts, search path), the live partial fingerprint and
    ledger hash, the digest of the event log since the start, the statement
    index, the readback, the cleanup (index OID, schema, name) and the
    fingerprint before the migration (for the ledger row). Acceptance
    compares the event log again; apply compares event log and readback
    once more on the migrator session under the target lock (`PLAN_STALE`
    with `event_log` or `readback` otherwise).
  - The cleanup drops exactly the index the plan saw, by OID, while it is
    still INVALID, with `DROP INDEX CONCURRENTLY IF EXISTS` as the execution
    role, before the failed statement runs again. The first event the
    resume writes names it (`detail.resume.of`, `detail.resume.cleanup`).
  - The migration's own row and the `applied` event are written as on
    apply, with the fingerprint before the migration from the original
    plan; L1 to L3 follow. A resume that fails again stays incomplete
    (another resume plan), except a failure at statement 0 without an
    artifact, which closes the start with `ledger_reconciled`.
  - **[DECIDED]** (2026-12-23) A resume may follow a resume, however often it
    stops: for example a `CREATE UNIQUE INDEX CONCURRENTLY` while duplicate
    rows are still there. The plan continues the operation that ran last
    (`resume.originalOperationId`), also when that one lost its session before
    it wrote an event, and closes it when it holds the target. (One that ran
    nothing and could not be reconciled yet holds the target until its
    reconciliation reaches the target.) The bundle, its settings and the fingerprint before the migration are carried on from plan
    to plan.
    A recorded failure counts only when the operation that ran last wrote it.
    A later resume may have run the statement and lost its session before the
    done event; then only the catalog decides. A resume that ran nothing is
    passed over: one the engine refused, or one lost before its first action
    (its progress in the Control Store says so until then). Apply checks the
    same again under the target lock (`event_log`).
    **Limit**: when a session is lost while the statements run and the
    catalog cannot prove the effect of the next one (an `UPDATE`, for
    example), the readback is `ambiguous` and no resume is planned, because it
    could run the statement twice.
  - Reconciliation never reads a missing row of a started, unclosed
    non-transactional migration as `not_applied`: the operation goes to
    `needs_attention` (`MIGRATION_INCOMPLETE` in its progress) and the
    target stays blocked until a resume. The resume plan names that
    operation; when the resume starts, the operation is closed as
    `verification_failed` (`partially_applied`, the outcome it had was
    `unknown`) and its lock goes (TC-005).
  - Policy: `migration.resume` falls under the SQL rules (lint gate,
    execution role, lock risk, agent production) and
    `migration.nontransactional` (production: approval and re-authentication).
- **`migration.give_up`** **[DECIDED]** (2026-12-23; `planMigrationGiveUp`,
  class `high`): for a stopped migration that shall not, or cannot, be completed.
  It is planned through the resume route (`giveUp: true`), approved,
  applied and verified like every other change.
  - The migration **stays not applied**: no ledger row, no `applied` event,
    nothing in the mirror. The operation succeeds, its migration carries
    `applyOutcome: not_applied`.
  - It drops at most one object: the INVALID index the stopped `CREATE INDEX
    CONCURRENTLY` made, by the OID the plan saw, as the execution role, while
    it is still INVALID (read again under a lock on its table, before the
    drop). The event log says whose it is: the event before the statement
    records the index that already bore the name (`indexBefore`),
    `nontx_failed` the one the statement left (`indexLeft`). An index of that
    name on another table, or from before the statement, is not touched; where
    an event log of an earlier version cannot tell, the index stays and the
    plan names it. (A resume with `cleanup` follows the same rule; where the
    log cannot tell, its plan carries `cleanup.unproven`.) A **valid** index of
    that name counts as the finished statement only when it is proven to be the
    statement's own, or is defined like the one the failure left
    (`indexLeftAs`: after `REINDEX INDEX CONCURRENTLY` it has another OID). One
    from before the statement does not; any other one is `ambiguous` (now and
    then also the statement's own): drop or rename it, then plan the resume. An
    index somebody repaired while the drop waited is not dropped
    (`PLAN_STALE`). Limits: an index of the same name on the same table that
    somebody else builds while a session of the migration waits or after it was
    lost counts as the statement's own; a repair that begins between that lock
    and the drop is not seen, and an index on a materialized view is read again
    without a lock; one that was renamed since is not dropped, and named only
    when the failure recorded it.
  - `cleanup: false` leaves the index, for example when the execution role
    cannot be used. The plan names it (`stopped.invalidIndex`). The
    verification of every migration fails until it is gone, so the next
    migration drops it.
  - What finished stays. The plan names those statements
    (`content.giveUp.finished`), the one it stopped at, and whether the catalog
    proves that this one left nothing else (`stopped.nothingElseLeft`). Where it
    does not (`ambiguous`, `unreadable`, a statement such as
    `REINDEX CONCURRENTLY`), the plan says so and a person looks. An index
    that a stopped `DROP INDEX CONCURRENTLY` left INVALID stays and is named.
  - It closes the start with a `ledger_reconciled` event (`resolution:
    given_up`). The target then takes migrations again; the bundle can be
    planned from its start under the same id and, unless it is applied on
    another target, revised or discarded. Until it
    starts again, `migration_status` lists it as pending with
    `givenUp` (when, and by which operation); so do the CLI and the Web App. A
    start that ended without any effect does not count: what the given-up
    attempt left is still there. The promotion view shows it as not applied. A
    new plan starts at its first statement: what stayed must be gone or allowed
    for (`IF NOT EXISTS`; an INVALID index must be dropped, since `IF NOT
    EXISTS` would keep it). Every apply, resume and
    rollback plan made before is `PLAN_STALE`, also one of another migration:
    what the statements did to the rows shows neither in the ledger nor in the
    fingerprint, so these plans bind the last such event
    (`expectedState.givenUpSeq`).
  - It binds what a resume binds and reads all of it again under the target
    lock; anything that changed is `PLAN_STALE` and nothing is removed.
  - Verification reads the target: the start is closed by this operation,
    nothing records the migration as applied, the index is gone. An
    interrupted operation is reconciled from the event log and never run again;
    when only the index went, it is `partially_applied` and giving up is
    planned once more. Once the target recorded it, a Control Store that cannot
    be written is reconciled from there, never reported as not applied.
  - What stays becomes part of the expected schema only when nothing else can
    have changed the target meanwhile
    ([`drift-detection.md` §7](../03-database-model/drift-detection.md)).
  - While finished statements stay, verifying the newest applied migration once
    more fails: its schema fingerprint is the one before them. The next
    migration records a new one.
  - Policy: `migration.give-up-production` (production: approval and
    re-authentication, not overridable by break-glass).
  Proven by `packages/migrations-engine/test/recovery.int.test.ts` ("giving up a
  migration that stopped part-way").
- **Stronger gates on prod tier** ([`staging-production-policy.md`](./staging-production-policy.md)):
  always approval and re-authentication; recent verified backup if any statement
  is classified destructive; the plan shows which statements are non-transactional
  and what a failure in each would leave behind.
- **Author guidance**: one non-transactional statement per bundle; idempotent
  forms where PostgreSQL offers them (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`,
  `DROP INDEX CONCURRENTLY IF EXISTS`) so that `migration.resume` can re-run the
  failed statement safely.

### 2.1 A data change in pieces

**[DECIDED]** ([ADR-0049](../01-architecture/adr/0049-long-data-changes-in-pieces.md), 2026-12-23)
A bundle whose only statement is `PREPARE exponetdb_pieces …` runs one `UPDATE` or `DELETE` in
pieces cut by the primary key, each in a transaction of its own. The plan says why a change cannot run
in pieces or what it means. Outside of such a bundle, `PREPARE` stays a forbidden statement.

**Steering a run.** The operation shows how many rows are done, why it rests, and which operations wait for it.
Whoever may apply the plan can pause it (`exponetdb operation pause`), continue it (`operation continue`; on
production a person in the Web App only, with a fresh proof of presence) and stop it for good (`operation stop`), also in the Web App and over REST. Each takes
effect after the piece at work. A pause keeps the database reserved, for 24 hours at most. A stop ends the operation, but
a migration that is applied in part still keeps others from being planned (`MIGRATION_INCOMPLETE`, as for every
non-transactional migration) until it is resumed or given up. When no piece had finished, nothing was changed and nothing is left to resume. Once the
last piece is finished, only the result is checked, and there is nothing left to pause or to stop. MCP shows the operation without the progress and does not steer it: its list of tools has no room.

**A run is not one transaction.** Until its end every reader sees a mixture of rows in the old and
in the new form, and a stop leaves exactly that behind:

- The finished pieces are committed and stay. The piece that was under way is rolled back.
- The migration is not applied: there is no ledger row, and migrations that depend on it wait.
- The event log of the target names the last finished bound. A resume plan goes on from
  there; giving the migration up ends it, and the same change planned anew passes over the rows that are done.
- Nothing goes back by itself. The way back is to keep the old value: fill a new column, switch the reads, and
  drop the old column in a later migration.

**What stops a run, and what then** (`packages/migrations-engine/src/piece-runner.ts`):

| What happened | Outcome | Way on |
|---|---|---|
| Locks refused before the statement of a piece ran, or in the second execution that checks it (the piece is taken back) | the run goes on: it waits 1, 2, 4 … 60 s and asks for a smaller range | none needed |
| The database is busy (a session waits for a lock, a standby or the archive is behind, connections run out, pieces became slow); or at the start of a slice it does not answer, is suspended, or another session holds its schema lock | the run goes on after a wait; after 30 minutes without a piece it pauses itself | continue, or stop |
| The statement of a piece failed, whatever the reason; it changes a row again that the same piece has already changed; a deferred trigger failed; a guard changed | `partially_applied` at the last bound (`not_applied` when no piece had finished) | repair the cause, then a resume plan; or give it up |
| A person stopped it, or a pause lasted more than 24 hours | `partially_applied` at the last bound (`not_applied` when no piece had finished) | a resume plan with its own approval, or give it up |
| A person stopped it, or a pause lasted more than 24 hours, and for 5 minutes since the first try the database does not answer, is suspended, or another session holds its schema lock | `needs_attention`, outcome unknown | a resume plan when the database is there again; or release the operation |
| It reached the largest number of pieces of one run (20,000; a very large table whose rows take long) | `partially_applied` at the last bound | a resume plan goes on from there |
| The approval, a role, the ledger or the schema changed between two slices, or the schema during the last one | `partially_applied`, with the code of the refusal (`GRANT_REVOKED`, `PLAN_STALE`) | the same |
| The worker vanished, or the connection broke during a slice (a restart of the database too) | `needs_attention`, outcome unknown | a resume plan: the event log says which piece was the last |
| The log of the target does not end with the event the last slice wrote (the target or the Control Store was set back) | `needs_attention`, outcome unknown | look first which of the two is right, then the same |
| A row has the smallest value of the key's type, or a transaction that writes the table does not end within the lock wait | `not_applied`, nothing ran | change that row, or plan it again |

A piece has 5 s for each of its statements; the `statementTimeout` of the bundle does not count for it. A
run starts with one row and grows, so a resume plan also gets through a stretch of rows that take long.

The end of the run, `last` and the number of rows stand in the latest `nontx_started` event of the migration
(`detail.pieces`), with `stop` when it ended early. A finished piece and its event are one transaction, so this is
what the table holds. Proven by `packages/migrations-engine/test/pieces-run.int.test.ts` on real PostgreSQL, where every row counts
how often it was changed.

## 3. `down.sql`

**[DECIDED]**

- Optional. Never executed automatically, never as part of a failed apply.
- Executing it is a `migration.rollback` operation: plan (with the rollback
  digest, the analysis of `down.sql` itself, and the migrations that depend on
  the one being rolled back), approval (always on prod tier, `critical` class if
  the rollback is `lossy` or `unsafe`), apply, verify.
- **[DECIDED]** (maturation round 2, UXT-1 N-04, 2026-12-06) The rollback
  plan's analysis has the shape of an apply plan's: `perMigration` (one entry:
  the statements of `down.sql` with their locks, `destructive` objects such as
  `table public.scratch` for a `DROP TABLE`, `compatibility`, `lockSeverity`)
  and `summary` (`destructive`, `lockSeverity`, `strongestLock`, …), beside its
  earlier fields (`safety`, a statement count, `dependents`). A rollback
  declared `lossy` or `unsafe` is `destructive` whatever its statements. Its
  `rewriteRisk` is estimated from the target's relation sizes like an apply
  plan's; its `compatibility` carries no `agreement` (a rollback declares a
  safety, not a compatibility class, so there is nothing to compare; review
  REV-MIG round 6). The sizes are read on their own observer connection with
  a 10-second budget; a failed or slow read leaves them unknown
  (`sizes: { status: unknown, reason }`, the rewrite entries without bytes or
  rows) and the rollback is planned all the same: the sizes inform the
  analysis and gate nothing (review REV-MIG round 7, R7-2). The shape is the
  contract's `RollbackPlanAnalysis`.
- A rollback is refused while any applied, non-reverted migration depends on the
  target migration (roll back dependants first, in reverse topological order,
  each as its own plan or one plan listing them). **[DECIDED]** (round 2,
  UXT-1 N-09) The refusal `MIGRATION_ROLLBACK_BLOCKED` has a remediation per
  `details.reason`: `dependents_applied` (roll the dependants back first),
  `not_latest` (only the newest applied migration), `no_down_sql`
  (`fix_input`: no stored revision with the applied checksum has a
  `down.sql`; `down.sql` is not part of the apply checksum, so the same id
  with a `down.sql` and its `rollback` section is stored as a new revision
  and the rollback can be planned; or a forward migration).
- Effect on the ledger: the migration's row receives `reverted_at` and
  `reverted_by_op` (the only permitted update); a `reverted` event is appended.
- **[DECIDED]** (round 2, UXT-1 N-11) A re-verification (`migration.verify`)
  runs no `up.sql`: its operation's first step is called `prepare` (it records
  which migration it verifies), then `verify`. Other kinds keep `execute`
  (`OperationKind.executeStep`).
  The migration id **cannot be applied again** on that target; the fix is a new
  migration with a new id.
- Verification of a rollback: L1 derived from the parse of `down.sql`, L3 (in
  particular: the fingerprint after rollback should equal the migration's
  `fingerprint_before`; a difference is shown and, for `safe` rollbacks, fails
  verification).
- Safety classes shown to approvers:

| Class | Meaning | Example |
|---|---|---|
| `safe` | Reverses structure without losing data written since. | dropping a newly created index; dropping a newly added policy |
| `lossy` | Reverses structure but discards data written since apply. | dropping a column added by the migration (data written into it is lost) |
| `unsafe` | Cannot restore the previous state (data already transformed, dropped columns cannot come back). | reversing a type change that truncated values |

- **Forward fix is the preferred remedy** (P-16). The plan view for a failed or
  regretted migration shows "write a forward migration" first and "roll back"
  second.

### 3.1 A forward fix on production

**[DECIDED]** Owner decision of 2026-11-17 (rule `migration.dependencies-verified` version 3):
on production, a plan that depends on a migration whose verification failed needed a
break-glass grant, and break-glass activation is refused while OD-21 is open. So the
forward fix that E2 prescribes could not be planned at all. A plan may now declare itself a
forward fix with `forwardFixFor` (CLI `exponetdb migration plan … --forward-fix-for <id>`):

- Each named migration was applied on the target through ExponetDB, is not reverted, its
  latest verification on the target **failed**, and a migration of the plan names it
  **directly** in `dependsOn`. Otherwise the plan is refused with `VALIDATION_FAILED`
  (`not_a_direct_dependency`, `not_applied`, `not_failed`, `baseline`). A dependency that was
  never verified, the baseline, and one reached only through other migrations stay blocked.
- `migration.dependencies-verified` then passes for exactly those dependencies and names
  them in its message, which the approval shows. Every other requirement stays:
  production approval, staging evidence and verify digest, re-authentication where it applies.
- The failed verification of the repaired migration stays failed. After the apply, a person
  runs `migration.verify` for it, and only when that passes do its other dependents plan
  without the exception. **[NON-GOAL]** for this change: re-verifying the repaired migration
  inside the forward-fix operation.

**[DECIDED]** Wave 6 implementation (`MigrationRollbackKind`):

- One migration per rollback plan. Planning refuses with
  `MIGRATION_ROLLBACK_BLOCKED`: `dependents_applied` while an applied migration
  depends on it, `not_latest` while a later migration is applied (roll that
  back first: L3 can only compare with `fingerprint_before` of the latest
  migration), `no_down_sql` when no stored revision of the applied checksum
  carries `down.sql`. A reverted id is refused with `MIGRATION_REVERTED`, also
  when planned for apply again.
- Before planning, the live fingerprint must equal the `fingerprint_after` the
  latest migration recorded (`SCHEMA_FINGERPRINT_MISMATCH` otherwise: no
  rollback onto a schema changed beside the ledger). The plan binds that
  fingerprint and the ledger state; apply re-checks both under the target lock.
- `down.sql` passes the same statement admission and lint gate as `up.sql`
  (rule `migration.lint-errors`, execution role rule) and runs in one
  transaction as the declared execution role with L0. The ledger update
  (`reverted_at`, `reverted_by_op`) and the `reverted` event commit with it.
- Verification: L1 from the parse of `down.sql`, L3 against the migration's
  `fingerprint_before`; a difference fails for every safety class.
- Policy: production rollbacks need one approval and a re-authentication
  within 300 s (rule `migration.rollback-production`); `lossy` and `unsafe`
  rollbacks are `critical` there and need a verified backup (rule
  `migration.destructive-backup`, unmet before Wave 9).

## 4. Reconciliation algorithm (unknown outcome)

When an operation's outcome is unknown (connection lost at commit, worker crash,
lease lost):

1. Wait until no session with `application_name = 'exponetdb/op_<id>'` exists on
   the target (the old session must be gone, otherwise it could still commit).
   If it persists beyond the keepalive window, a human with
   `operations.recover` can terminate it through `operation.force_release`.
2. Read the target ledger: rows and events with this `operation_id`.
3. For each migration of the plan: `applied` row present → applied; for
   non-transactional, the event log gives the precise progress.
4. Update the operation (`verifying` for applied migrations, `failed` for the
   rest) and the mirror; audit `operation.reconciled` with the evidence.
5. If evidence is contradictory (event says applied, row missing), the operation
   goes to `needs_attention` and the target gets a blocking finding; no automatic
   decision.

**[DECIDED]** (maturation STB-13 to STB-17, 2026-12-05) What a reconciliation
finds is recorded as execute would have recorded it, and nothing of a
superseded attempt reaches the target:

- a plan of several migrations of which only some are in the ledger is
  `partially_applied`, never `applied` (STB-13);
- a migration found applied gets its `migration.apply` audit event (STB-14);
- a baseline found in the target's ledger writes the mirror and moves its
  import report to `baselined`, so a second baseline is not offered (STB-15;
  fix by reading, no crash-window regression test yet);
- the verification row on the target is written only while the worker still
  holds the operation's lease (STB-17); a worker that lost it writes nothing
  there, and its successor verifies once.
