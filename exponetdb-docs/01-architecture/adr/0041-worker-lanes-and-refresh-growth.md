# ADR-0041: Worker lanes for long operations, and bounded growth of system refreshes

| | |
|---|---|
| Status | **Proposed** (maturation workstream STAB, 2026-12-05); built is only the lane for backup checks and drills (see the end); the owner decides [OD-83](../../00-product/open-decisions.md#od-83-worker-concurrency-lanes) and [OD-84](../../00-product/open-decisions.md#od-84-retention-of-system-refresh-operations) |
| Date | 2026-12-05 |
| Builds on | [`operations-engine.md` §4.2](../../02-control-plane/operations-engine.md#42-workers-and-leases), [`data-retention.md`](../../02-control-plane/data-retention.md), OD-73 |
| Findings | STB-07 and STB-10 of the [stability discovery](../../14-roadmap/maturation/discovery/stability.md) |

## Context

**[OBSERVED]** (code at `feat/maturation-stability`, 2026-12-05)

1. **One operation at a time (STB-07).** The worker's operations loop
   (`apps/server/src/composition/operations-loop.ts`) runs one sequential tick every 2 s, and a
   tick calls `processNextOperation` once and awaits it to the end. A node-job operation holds
   the tick for its job window (an apply job up to about 15 minutes); `backup.catalog.refresh`
   waits up to `READ_JOB_SECONDS` (300 s) per node job, one job after another (the archive
   status, then each repository); a reconcile waits up to 120 s for the target's schema lock.
   Meanwhile no other operation of the installation starts, on any target. With the system
   refresh every 5 minutes per cluster (OD-73), one node that stopped polling holds the loop for
   (1 + repositories) x 300 s at a time, and every migration of the installation waits.
   `app-01` runs one worker process **[ASSUMPTION]**.
2. **Unbounded growth (STB-10).** Since OD-73 the task `backups.catalog_refresh` plans one
   system refresh per observed cluster every 5 minutes: about 288 operations per cluster per
   day, each with a plan, about ten operation events, three to four audit events and node job
   rows. [`data-retention.md`](../../02-control-plane/data-retention.md) keeps "operations that
   changed a target" (any `applyOutcome` other than `not_applied`/`not_started`) permanently, and
   a refresh reports `applied` (it changed the catalog mirror), so by the written rule these
   records are permanent; the audit is permanent by default (OD-8). No pruning task is built
   (VC-041). `audit.verify_full` (daily) grows linearly with the chain, and the operation
   progress read (`packages/application/src/views.ts`) has no `LIMIT`. This compounds OD-70.

## Decision (proposed)

### 1. Lanes (STB-07)

The worker runs **N lanes** (default 4, `EXPONETDB_WORKER_LANES`, 1 restores today's behavior).
Each lane is an independent loop over `processNextOperation`; correctness does not change,
because everything that makes one operation safe already holds across processes: the claim is
`FOR UPDATE SKIP LOCKED`, the lease fences every transition, the exclusivity domains are rows,
and one schema change per target is the target's own advisory lock. Two lanes of one process
are no different from two worker processes, which the engine already supports.

- **A long lane.** Kinds whose step waits on a node job or a remote engine
  (`node.*`, `postgres.*`, `backup.*`, `restore.*`, `credential.rotate`) are claimed only by
  lanes marked `long`; the others (`migration.*`, `ledger.reconcile`, `registry.*`, `target.*`,
  `access.*`, `drift.accept`, `connections.*`, `operation.force_release`) by every lane. At
  least one lane is never `long`, so a node that stops polling never holds migrations. The
  split is a claim filter (`ClaimOptions.kinds`), not a new queue.
- **Pool.** The worker's Control Store pool (`poolMax` 10) is raised to `2 x lanes + 4`; each
  lane holds at most two connections at once (its step transaction and a lease renewal).
- **Fairness.** The claim keeps its order (oldest first) with the VC-008 waiter skip and the
  STB-01 start backoff, per lane.
- **Shutdown.** `stop()` awaits every lane; a lane's operation keeps its lease until it ends.

### 2. Growth of system refreshes (STB-10)

Two options for the owner (OD-84):

- **(a) Retention class.** A new data class "system refresh operations that succeeded" (actor
  `system:worker`, kind `backup.catalog.refresh`, state `succeeded`): plan, events, job rows
  and the operation pruned after 30 days (bounds 7 to 400) by a batched maintenance task
  (`operations.prune_system_refresh`, at most 10 000 rows per transaction), each run audited
  (`retention.pruned`). Their audit events stay, like every audit event, until OD-8 decides.
  A failed or unverified refresh is kept (it is evidence of a problem).
- **(b) Aggregated observation.** A refresh that changes nothing in the catalog mirror is
  recorded as an observation (`backups.catalog_observations`, latest per repository with a
  counter), not as an operation; only a refresh that changes the mirror, or one a person
  starts, stays an operation. Fewer rows, but a second write path for a read that today is an
  audited operation.

Either way the operation progress read gets a `LIMIT` and a cursor.

## Consequences

- Lanes remove head-of-line blocking without any change to the state machine, the guard or a
  bundle; they raise Control Store connections and the number of targets read at once.
- A retention class is the first deletion of operations and plans; it needs the owner's
  decision because the written rule keeps them, and an additive bundle for a pruning grant.
- Not decided here: lanes per exclusivity domain (a scheduler), and pruning of audit events.

## Status of the pieces

| Piece | State |
|---|---|
| A lane of its own for `backup.verify` and `restore.drill` | **[DECIDED]** 2026-12-23 under the owner's delegation, built: ExponetDB checks new backups by itself, which can take hours for a large backup and must not hold up a migration. The same holds for the drill that runs every week by itself. A check only reads, a drill writes only its own copy; both are claimed by this lane alone, so they never run beside each other, and their exclusivity domain still keeps backups and restores of the cluster apart. Two lanes hold at most four Control Store connections of the pool's ten |
| More lanes, other kinds | PLANNED (OD-83) |
| Retention of system refreshes | PLANNED (OD-84); not built because no retention rule allows deleting these records |
| `LIMIT` on the progress read | PLANNED |
