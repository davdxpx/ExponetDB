# Restore and restore drills

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 9 |
| Read before | [`architecture.md`](./architecture.md), [`../02-control-plane/operations-engine.md`](../02-control-plane/operations-engine.md), [`../08-auth-and-security/threat-model.md`](../08-auth-and-security/threat-model.md) (T19) |

A restore is the most dangerous thing ExponetDB does: it replaces data or
creates a second copy of it. The design therefore makes the **destination**
explicit, refuses to restore over anything running, and treats every restore as
evidence.

## 1. Restore purposes

| Purpose | Destination | Class | Who |
|---|---|---|---|
| **Drill** | scratch cluster on a node (temporary, localhost-only, non-default port), discarded afterwards | `standard` (scratch only, no target is touched) | human or scheduler; agents may *plan* |
| **Clone** | a new nonprod target (for example "staging refreshed from production") | `high`; `critical` if the source is prod-tier and the destination is not masked | human |
| **Recovery** | a new cluster directory: a checked, **stopped** copy next to the running cluster. **[PLANNED]** The copy takes the place of the old data ([ADR-0047](../01-architecture/adr/0047-switch-to-a-restored-copy.md)) | `critical`, human-only, re-auth, approval | human |

**[DECIDED]** There is no in-place restore over the data directory of a running,
registered cluster in V1 (`restore.execute@1` refuses). Recovery always builds a
new copy next to the old one and touches nothing that runs. The node starts
the copy only for the checks, on a Unix socket without a network listener, and
stops it again. **[PLANNED]** Switching the target to the copy (a placement
move) is not built: until it is, a person works with the copy on the host
([RB-08 §3.1](../12-operations/backup-runbooks.md)).

## 2. Restore plan

`POST /restores/plans` / MCP `restore_plan` produce a stored plan:

```yaml
restorePlan:
  source:
    repository: bkr_01K…
    backup: bkp_01K…          # or
    pointInTime: "2026-10-04T21:15:00Z"   # resolved to base backup + WAL range
    resolved:
      baseBackup: bkp_01K…
      walFrom: 0/5A000028
      walTo:   0/5F3C1A80     # covers the requested time
      timeline: 1
      engineVersion: "<pinned engine version>"
  destination:
    kind: scratch | new_target | new_cluster
    node: nod_01K…
    path: /var/lib/exponetdb/scratch/rst_01K…   # agent-chosen, never user-supplied
    port: 55432
    target: null              # or the explicit new target path for clones
    tier: nonprod
  checks:
    spaceRequired: 41 GiB
    spaceAvailable: 180 GiB
    engineCanRead: true
    walContinuous: true
    sourceVerified: true      # backup verification passed
  afterRestore:
    verify: [recovery_target_reached, amcheck_indexes, fingerprint, ledger_head, row_counts]
    masking: none | profile:<id>   # required for prod → nonprod clones (§4)
    dispose: after_drill | keep_until:<time> | never
  confirmation:
    typed: "reosa/platform/production → scratch rst_01K…"
```

Rules:

- The destination is **chosen and shown**, never inferred. For anything that
  is not scratch, the human types the destination's path (and for recovery the
  affected target's path) in the Web App before approval (T19).
- `restore.prepare@1` validates space, engine compatibility and WAL continuity
  for the requested point in time on the node **during planning**. A plan with a
  failed check cannot be applied.
- **[DECIDED]** (verification campaign fix VC-060, 2026-11-02) Space is
  measured on the filesystem of the scratch directory (`<engine>/scratch`, which
  can be a mount of its own; the engine directory only while scratch does not
  exist yet), and `restore.execute@1` measures it again before it writes
  anything: the chosen backup's size plus a tenth must fit, else it refuses
  `precondition_failed`. Space prepare saw can be gone by the time of apply.
- Bindings: backup id and its verification digest, WAL range, destination node
  and path, the destination target's identity (or "does not exist yet").
- **[DECIDED]** (verification campaign fix VC-004, 2026-11-02) A restore to the
  end of the archive must replay into the newest archived segment: a replay
  that reached only that segment's start never read it (deleted or
  unreadable), and the check `recovery_target_reached` fails the drill. A
  drill request may carry `rowCounts` (database, schema, table, `min`,
  `max`; at most 32; schema and table names in lower case, `min` at most
  `max`, refused at planning otherwise): the node counts those tables in the restored cluster
  (check `row_counts`) and a table outside its bounds fails the drill.
- **[DECIDED]** (2026-12-22) **A backup is proven only once it was restored and
  counted.** Every drill counts every table of every restored database (check
  `census`, §3); it needs a node that offers `restore.execute@2` and
  `run.status@2`, and planning refuses it with `CAPABILITY_UNAVAILABLE`
  (`capability_unsupported`: update the node agent) otherwise. A recovery is
  not counted: an incident never waits for a scan of every table or for an update of the agent,
  and an unrelated database never fails it.

- **[DECIDED]** (2026-12-23, [ADR-0047](../01-architecture/adr/0047-switch-to-a-restored-copy.md) §6)
  **A plan uses only a backup of the highest timeline.** Every
  promotion, also of a restored copy, starts a new timeline. From a backup before it
  PostgreSQL can bring back the old data or a mixture without an error.
  Planning (`latest`, `older`, a point in time, a named backup) and the preview refuse such a
  backup with `backup_before_timeline_change` and say what to do: choose a backup taken
  after the change, or take a new full backup first. A plan made before the change is
  stale at apply (binding `timeline`). What counts is the highest timeline that was
  listed in any repository of the cluster or that the server's archiver reported. A lower report of the archiver never
  counts against it: a former primary keeps reporting its last segment. So a
  copy that somebody opened with archiving on blocks these plans too, and the offline
  script is the way. A change neither listed nor reported yet is not known. A point in
  time after the change can be planned from the first checked backup taken after it
  ([`architecture.md` §4](./architecture.md#4-freshness-rpo-and-rto-as-measured-values)).
  Only the offline script restores an earlier one, because nobody reports where the WAL of
  an older timeline ends today.

### 2.1 What a recovery would leave out

**[DECIDED]** (2026-12-23) Before a recovery is planned, and stored in its plan
for the approver, ExponetDB says what the copy would not hold
(`GET /targets/{target}/restore-preview`, `exponetdb restore preview`, the
recovery form and the plan page). It reads the Control Store only and plans
nothing. It chooses the source like the plan and refuses a time outside the
proven window; it does not check the node or the policy, which the plan does. The window's end
is a copy time as well: a recovery to a point near it can still fail.

| Said | From |
|---|---|
| the point the copy reaches. `exact`: the requested time; PostgreSQL ends a recovery that cannot reach it with an error. `last_known`, for the latest point or a named backup: when the last WAL file the node reported was **copied** (`last_archived_time`). It bounds nothing: after an archive backlog its data is older, and the repository can hold later WAL (a listing works while PostgreSQL is down, its archiver's report does not). `at_least`: the end of the backup, when WAL is missing after it, could not be listed or has no measured time | the catalog mirror and the WAL coverage |
| how long ago that is, with the clock difference the node last reported. What was written since is not in the copy; the running database still has it, except what was changed or deleted there. It is not the size of the damage | the same, and the heartbeat |
| when the last copy the node reported was made, when the archive was listed, and whether archiving was failing | the WAL coverage and `wal.archive_status` |
| migrations applied or reverted, and roles, passwords and extensions changed by ExponetDB: after the requested time, otherwise since the end of the backup, the last point surely in the copy (then marked as possibly in it) | the ledger mirror with the time it was read, and the operations with the time their run ended |
| how many other registered databases go back to the same point (a physical backup restores the whole cluster), the migrations recorded in them and how many ledgers were never read | the registry and the ledger mirror |
| how long the last passed, counted drill took | the drill record |

Never estimated, always named as not known: which rows changed, anything done
without ExponetDB (tables, extensions, roles, databases), and an archive
backlog. Registering or retiring a database changes the registry only and is
not listed. Names of other targets are not shown, only their number: the
caller may not be allowed to read them.

**[DECIDED]** (2026-12-23) What a person needs in the incident stands in the answer:

- A time outside the window is refused with the window (`details.window`, null when none
  is proven).
- **Restorable is not protected.** Every pgBackRest repository of the backup list carries
  `recoverable`: the times a recovery can reach. `pitrWindow`, `walWindow` and
  `no_verified_backup` belong to the protection, which counts only copies away from the
  database server in a complete, recently read list
  ([`architecture.md` §4](./architecture.md#4-freshness-rpo-and-rto-as-measured-values)).
  A repository on the server itself therefore has a `recoverable` window and no protection.
- The preview, the plan and `restore_plan` say how lost rows come back from the stopped copy
  ([RB-08 §3.1.1](../12-operations/backup-runbooks.md#311-bring-lost-rows-back-from-the-copy)).
- A plan that cannot be applied, because recoveries are not activated, names who activates
  them and the offline script.
- For an observed target ExponetDB plans no recovery; the refusal says how a person can
  restore a copy from a known repository all the same.

## 3. Execution phases

```mermaid
stateDiagram-v2
  [*] --> preparing: restore.prepare
  preparing --> restoring: restore.execute (engine restore into scratch)
  restoring --> recovering: start temp cluster, replay WAL to target
  recovering --> verifying: restore.verify
  verifying --> ready: all checks pass
  verifying --> failed: any check fails
  restoring --> failed
  recovering --> failed
  ready --> promoted: switch to the copy (ADR-0047, planned)
  ready --> discarded: restore.discard
  failed --> discarded: restore.discard
  promoted --> [*]
  discarded --> [*]
```

Each phase records start, end and outcome; these timings are the measured RTO
inputs ([`architecture.md` §4](./architecture.md#4-freshness-rpo-and-rto-as-measured-values)).

Verification of a restored cluster (`restore.verify@1`):

| Check | Passes when |
|---|---|
| Recovery target reached | `pg_last_wal_replay_lsn()` / recovery end time matches the plan |
| Cluster starts and accepts connections | simple **and** extended-protocol probe succeed ([`../10-observability/health.md`](../10-observability/health.md)) |
| Index integrity | `amcheck` (`bt_index_check`) on all B-tree indexes of configured databases that have the extension (sampled for very large databases, sample size recorded). **[DECIDED]** (test campaign TC-010, D-02) An index that compares with functions of the database itself is not checked, and the check is then `not_run` too. A database without the extension makes the check `not_run`, never `passed` ([ADR-0038](../01-architecture/adr/0038-restore-plans-drills-and-offline-runbooks.md)); a drill still passes, with the check recorded `not_run` and its detail ("497 indexes checked in 3 of 5 databases; amcheck is missing in the others"). A `failed` or `error` check fails the drill. Strictness is [OD-60](../00-product/open-decisions.md#od-60-how-strict-a-drill-is-about-amcheck) |
| Schema | fingerprint equals the source target's fingerprint at that time (if the history has one), otherwise recorded as the new baseline evidence |
| Ledger | `exponetdb` ledger head matches the Control Store's mirror for that time |
| Census (`census`, 2026-12-22) | drills only: the node scanned every table of every restored database from its first to its last page and counted tables, empty tables, rows, grants and row-security policies per database, and the roles. **No table at all fails**, and so does a table that cannot be read. Rows are counted as the table's own rows: values stored out of line (TOAST), materialized views and indexes are not read (`amcheck` covers B-tree indexes). System schemas, the `exponetdb` schema and tables of an extension do not count. A database that accepts no connections is named in the detail and not counted. A cluster with more than 256 databases cannot pass. A database whose tables hold no row passes and shows `0` rows |
| Databases (`databases_present`, 2026-12-22) | every registered database that was placed on the cluster before the point the drill recovers to (the requested time, or the newest archived WAL) is in the restored cluster, and one with a production target holds at least one table |
| Comparison (`source_comparison`, 2026-12-22) | drills only: the restored cluster holds what the running source had at that point (§6); `not_run`, never `passed`, when the source could not be read |
| Data | row counts of configured tables within configured bounds; consumer-defined probe queries (read-only, reviewed like `verify.sql`) |
| RLS posture | for consumers that require it (REOSA): number of tables with RLS enabled equals the expected number; the restore does not silently drop policies |

**[DECIDED]** (test campaign TC-009, D-01) What `restore.execute@1` asks of
pgBackRest. A plan's source is a backup label, a timeline and, for a
point-in-time drill or recovery, a time. With a time the node builds `--type=time
--target=… --target-action=promote`; with an LSN, `--type=lsn`; with neither, the
backup is restored and **replayed to the end of the archive**: `--type=default
--set=<label>`. It is never `--type=immediate`, which stops at the end of the
backup, so a drill of the newest or an older backup could not reach the WAL end
the Control Plane counted on (`replayShort`), and pgBackRest refuses
`--target-timeline` after it (error 031, exit 31), which failed every such drill
in 0.05 s. `--target-timeline` goes only with a type that takes one (`default`,
`time`, `lsn`), and every type the node builds is one. `immediate` stays an
explicit choice of the human offline runbook (`RESTORE_TYPE`). Proven by
`agent/node/internal/helper` (`TestRestoreTypeArgs`: the label alone, with a
timeline, with a time, the LSN, nothing, and that no argv holds `immediate`).
The same argv against real pgBackRest 2.60 (the finding's `pglab` matrix) is
NOT EXECUTED in this session, see
[`PRE-WAVE-11-REVIEW.md`](../14-roadmap/PRE-WAVE-11-REVIEW.md#test-campaign-fixes--parallel-session).

## 4. Clones from production into nonprod

**[DECIDED]** A clone of production data into a nonprod target is allowed only
with a **masking profile** (column-level transformations run on the scratch
copy before the target is registered) or an explicit human decision to keep
real data, recorded with a reason and an expiry for the clone. Default policy:
deny unmasked clones of production into nonprod. Reason: nonprod is where agents
work with broader scopes ([`../08-auth-and-security/ai-agent-safety.md` §3](../08-auth-and-security/ai-agent-safety.md#3-prompt-injection-what-exponetdb-can-and-cannot-do)).

## 5. Recovery runbook (production)

1. Incident declared ([`../12-operations/incident-model.md`](../12-operations/incident-model.md)).
2. Plan recovery: choose point in time; the preview shows what would be
   missing (§2.1) and how long the last counted drill took.
3. Approve (second human if available, [OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization)),
   re-auth, typed confirmation.
4. Restore into a new cluster directory on the database host (or a new host).
5. Verify (§3). Consumer-specific probes (for REOSA: the HB4 acceptance probes
   as machine checks).
6. **[PLANNED]** Writers frozen on the consumer side (REOSA: workers and cron
   stopped); the copy takes the place of the old data. The cluster stays the
   same one, and every target on it gets a new generation and identity marker.
   How, and which backups are valid afterwards, is decided in
   [ADR-0047](../01-architecture/adr/0047-switch-to-a-restored-copy.md). Until
   it is built a person switches on the host and takes a new full backup at
   once ([RB-08](../12-operations/backup-runbooks.md#3-rb-08-recovery-from-backup)).
7. Consumers reconnect; health and migration status green; the old data is kept
   until a person removes it.

The same steps, minus 6 and 7, are what a drill does.

## 6. Drills

**[DECIDED]** Model adopted from REOSA's console drill (frozen checklist,
throwaway-target confirmation, disposal confirmation) and extended with
execution and measurement.

| Aspect | Rule |
|---|---|
| Cadence | every week by itself where `EXPONETDB_RESTORE_DRILLS` is `weekly` (below); a policy may ask for more often. Without it: per environment in the backup policy |
| Source selection | a person chooses: latest backup, an older backup within retention, or a PITR to a random point inside the window; the schedule takes the first two in turn |
| Destination | always scratch on the database host or a dedicated drill host; never a registered target |
| Evidence | the counted numbers (`counts`: tables, rows, roles and, per database, tables, empty tables, rows, grants, policies), phase timings, verification results, backup and WAL identifiers, engine version, sizes, operator, deviations |
| Outcome | `passed`, `failed`, `aborted`; a failed drill is a critical finding until a later drill of the same repository passes |
| Findings | drill overdue (warning at cadence, critical at 2× cadence once the finding was open for one), drill failed, drill never run |
| Without ExponetDB | once per quarter (and in the Wave 9 gate) the drill is run from the generated shell runbook with offline keys and the Control Plane stopped; the result is recorded afterwards (C-35) |

**[DECIDED]** (test campaign TC-013, D-09) The result of a drill run from the shell
runbook is recorded with `POST /api/v1/clusters/{clusterId}/drills/offline`
(`exponetdb drill record-offline`): the request names the runbook digest, which must
be the current one (`422` otherwise), and an outcome of `attested` or `failed`.
The serve process writes the row through `backups.record_offline_drill(...)`
([`control-database.md`](../02-control-plane/control-database.md)), not through a
table grant, and the action is audited (`restore.drill.offline.recorded`). Before
this the insert ran as `exdb_serve`, which holds no `INSERT` on `backups.drills`,
and every valid request answered `500 INTERNAL`.

**[DECIDED]** (2026-12-22) Two states of a backup are kept apart. `verification` says
that the engine checked the files; policy `migration.destructive-backup` asks for it. `restoreTest`
(`passed`, `failed`, `never`) says whether a drill restored this backup and counted it, with
the newest drill's time. Interfaces call the first "files checked" and only the second
proof. A drill recorded before the census existed, and an offline attestation, counts for
neither `restoreTest`, the protection state nor the measured RTO; a cluster that has only
such drills reads `unproven` with the reason `drill_not_counted`.

**[DECIDED]** (2026-12-22; its own switch 2026-12-24) **The weekly drill runs by itself** where an operator switched it on. The worker task
`backups.scheduled_drills` (every 10 minutes) looks at every active cluster with a live
pgBackRest repository and starts one drill as the system actor:

- **When.** Between 00:00 and 05:00 UTC, once a counted drill has not passed for
  6.5 days (or for the policy's cadence, if that is shorter). After an attempt that
  did not pass the next one waits 20 hours, and three attempts within a week are the
  most. It never starts beside a backup, check or restore of the cluster that
  is not over, and one drill or check runs at a time in the whole installation.
- **The host's own backups.** As the nightly check does ([`architecture.md` §6](./architecture.md#6-verification)),
  it keeps away from the times of day at which the catalog shows backups of the last 40 days, on any cluster
  of the same server: it starts only where the time it needs fits before the next one, and is
  stopped half an hour before that. The time it needs is half as much again as the longest of
  the last three restores of the repository and the last that got through; twice as long as one that did not get through; three hours while none ever did, and at most. Where backups leave no such gap it
  starts in any gap and is not stopped. A backup at a time the catalog has never shown can run beside it: that is safe, and both take longer.
- **Room.** The node refuses a restore whose backup and a tenth do not fit. A scheduled
  drill needs more: twice the size of the repository's largest listed backup must be
  free, so that the copy, grown to today's size by the replay, leaves as much again to
  the running cluster. None starts while the copy of an earlier drill is not discarded.
  While a drill runs (also one a person started) the node measures the filesystem every
  half second and stops the drill before the disk is full: while the files are copied, below
  a twentieth of what was free at the start; during the replay and the checks, below half
  of what was free once the files were there. A recovery is not stopped this way.
- **Load.** A run has half the CPU and I/O weight of a service, 4 GiB of memory, page cache
  included, and no parallel workers. Weights act only where something else competes and the host's I/O
  scheduler applies them, so a drill (also one a person started) has fixed limits besides: half of one processor (`CPUQuota`)
  and 100 MB a second read from the disk of the scratch directory (`IOReadBandwidthMax`). A recovery has neither.
  Its writes have no fixed limit: on ext4 a throttled write can hold up the journal and with it every commit of a
  cluster on the same filesystem. While the files are copied the processor bounds them, because one process unpacks and hashes all that is written; the replay of the archive has the I/O weight only.
  The measured recovery time of a drill is therefore an upper bound. The host's operator can change the limits
  with a drop-in such as `/etc/systemd/system/exponetdb-run-.service.d/limits.conf`
  (**[ASSUMPTION]**: limits and drop-in are not measured on a real host here; where systemd cannot
  find the disk of the path, the drill runs without the limit of its reads). The running cluster gets one connection
  at a time, for its catalogs.
- **Its lane.** Drills share the worker's lane for long runs with the checks of backups
  ([ADR-0041](../01-architecture/adr/0041-worker-lanes-and-refresh-growth.md)): a migration, an access
  change or any other operation never waits for a drill. Removing a copy that a drill left behind runs in the
  other lane, for some minutes at most where its node does not answer. A drill that is due goes before the checks.
- **Gives way.** A drill of the schedule is canceled (`run.cancel@1`, repeated until the node takes it or the run ends) as
  soon as an operation somebody asked for waits for the same cluster's backups, a check or drill of a
  person waits on any cluster, or somebody plans a restore or drill of the cluster. The worker looks
  every half minute; then the engine stops, the copy goes and the waiting operation starts. The drill ends as `aborted` with the
  reason `gave_way`: that says nothing about the backup, opens no finding, and counts as one of the three
  attempts of the week. A check that had failed before and is in the run's outcome
  stays a failed drill. Where something stands in the way in every one of these nights,
  `backup_drill_overdue` or `backup_drill_never_run` opens. A drill a person started does not give way.
- **Time.** A drill of the schedule that has not ended after three hours is canceled
  (`run.cancel@1`) and its copy discarded. If the cancel does not arrive, because the node
  is away, the run goes on until the node is back and the discard below ends it, or until the host's own
  limit of 24 hours. A drill a person started is canceled after that limit. The schedule does not
  try such a repository again within the week (`drill_too_long` in the log): a cluster that
  does not get through in three hours needs a drill a person starts.
- **Over before it said anything.** A drill stopped at its time limit (`time_limit`) or by the watch of the
  free space (`space_reserve`), or whose end nobody saw (`run_lost`), ends as `aborted`, not `failed`: nothing is known
  about the backup. `backup_drill_never_run` or `backup_drill_overdue` says that the proof is missing.
- **Its copy** holds production data. The drill discards it, passed or failed. When it could
  not (the node was away or the removal failed), the next pass of the task ends a run that is
  still there and discards the copy, at any hour, then after one, two, four hours and so on, at
  least once a day while the node answers. An operation that ended in `needs_attention` with an error in its
  verification is left to a person until three and a quarter hours after the restore began, then closed the same way. This
  goes on where the schedule or `EXPONETDB_RESTORE_EXECUTION` was switched off since. A short failure of the Control Store
  does not lead there: the verification is repeated for some minutes, and one that lost its
  lease meanwhile is taken up by the next worker. A server the copy's user started without `-D`
  keeps it from being removed. A drill a person
  started stays theirs to discard. Nobody removes a copy from a host whose node is revoked or does not
  come back; `restore_scratch_left` names it after 24 hours.
- **Agent.** The watch of the free space is in the agent, from the release that has
  `postgres.census@1`. An agent that cannot count starts no scheduled drill.
- **What.** The repository drilled longest ago, so two repositories take turns; and
  in turn the newest backup and an older one, both with the whole archive after them. What a
  repository cannot offer gives way to its newest backup, and a repository that
  cannot be restored from to the next one. The schedule takes no random point in time: PostgreSQL refuses one after which
  nothing was committed, and on a quiet cluster that would look like a broken backup. A person can start such a drill.
- **Only a checked backup.** Policy `restore.source-verified` restores only what the engine
  verified. The nightly check reads every new backup, so the drill of the newest one waits for
  it. Where checks are not activated (`EXPONETDB_BACKUP_EXECUTION`), somebody has to check a backup first
  (the log then says `restore.source-verified`).
- **Its switch** is `EXPONETDB_RESTORE_DRILLS` at the worker: `disabled` (the default) or `weekly`. `weekly` acts only
  where `EXPONETDB_RESTORE_EXECUTION` is `scratch` or `all`; a drill a person starts needs that setting alone. Run one
  by hand and watch the host before you switch the schedule on: the limits above are not measured on a real host.
  Switched off, a drill that waits does not start, one that restores is stopped like one that gives way once the worker
  runs with the new value, copies left behind are still removed, and the findings expect a drill only where a
  backup policy has a cadence.
  Policy `restore.human-only` lets the system itself run a drill and discard the copy of a drill it started, and nothing else: a
  recovery and the discard of a recovered cluster stay with a person.
- **When it does not run.** The reason is in the worker's log
  (`backups.scheduled_drill_refused`; other work on the backups and the time of the next one are not logged), and `backup_drill_never_run` or
  `backup_drill_overdue` opens, while the schedule is on, with or without a backup policy: the first at once
  where no counted drill ever passed, the second once the last one is 9 days old (or a shorter policy cadence and one night), or once one of several
  repositories went without a passed drill for 9 days times their number and two more. A refusal of the
  node (too little room, for example) is on the operation.
- **When one fails.** `backup_drill_failed` is judged for each repository: it stays open until a later
  drill of the same repository passes. A pass of another repository, or a drill that was
  stopped before it said anything, does not clear it.

**[DECIDED]** (2026-12-22) **A drill is held against the running cluster.** The check
`source_comparison` reads the source's catalogs (`postgres.census@1`; no table is read) and
compares databases, tables, grants, row-security policies, roles and rows with what the
drill counted. The restored state is older than the running one, so the source says how
much of each its catalogs last changed before the restored cluster's next transaction id;
the restore must hold at least as many. Numbers are compared, not names: a missing table can
hide behind one that was dropped since. Rows have no such date, and a database that grew is no
fault of its backup: both numbers are recorded, and rows fail the drill only when not one came
back where the source has 1000 or more (PostgreSQL's estimate) and the whole archive was
replayed.
A catalog row written by a transaction that was still open at the restored point counts as
"before" and can fail a drill once; the next drill settles it. When the source cannot be
read or its agent cannot count, the check is `not_run` with the reason and the drill rests
on its own count. The record (`comparison`) holds both sides' numbers.

**A drill on the cluster's own server does not prove that the loss of that server can be
survived.** The record names where it ran (`comparison.host`: `source` or `other`), and the
Web App and the CLI say so. `comparison.provesServerLoss` is true for a drill on another server from
a repository registered at a storage provider; a `posix` directory or an `s3_compatible` service of one's own
may be on the cluster's server.

A drill that leaves a scratch cluster behind is not `passed` until
`restore.discard@1` has run; a scratch cluster older than 24 hours is a finding.

### 6.1 A drill on another machine

**[DECIDED]** (2026-12-22, [ADR-0044](../01-architecture/adr/0044-restore-drills-on-another-machine.md)) A cluster's drills
can run on a server that does not hold it. Two sides have to name each other: the backup policy
names the node (`drillNodeId`), and the operator of that host allows the cluster in a file only root can
write ([`node-runbook.md` §14](../12-operations/node-runbook.md#14-a-machine-for-restore-drills)).

- Every drill of the cluster then runs there, those of the schedule and those a person starts. When that
  node cannot, the drill does not move to the cluster's own server: it is refused with the reason, and
  `backup_drill_overdue` opens as in §6.
- The schedule keeps away from the backups made on the server that runs the drill, not from those of the cluster's own.
- It also runs while the cluster's own server is gone. Then nothing can be compared (`comparison.outcome`
  `not_run`), and the drill rests on its own count. A backup has to be verified for a drill (§6), and
  only the cluster's own server verifies: without it the last verified backup is used.
- The host needs twice the backup's size free, also for a drill a person starts, runs one restore at a
  time, and an aborted drill's server is killed at once.
- No copy stays: the run empties its directory before it reports its end, and the node's helper removes what a
  kill or a power loss left, at its start and every hour. A copy it cannot remove refuses the next drill there,
  and the run's status says so.
- A server that is enrolled again gets the discard of its old copy through its new node. A machine that was given
  up with a recorded copy does not hold up the drills elsewhere. `restore_scratch_left`
  stays open until the server is retired in the registry, which says that its disk is gone: the copy then counts as discarded.
- `restore.verify@1` is refused there.
- A recovery never runs there.

## 7. Failure handling

| Failure | Behavior |
|---|---|
| Space insufficient during restore | a drill is stopped at its reserve (§6), before the disk is full; a recovery fails when it is; scratch removed by `restore.discard` (automatic for drills, planned for recovery) |
| A server may still use the copy at `restore.discard` | nothing is removed; the operation ends `not_applied` with the reason `copy_in_use` and the next step; a drill of the schedule is discarded again by itself later |
| WAL gap discovered during recovery | restore stops at the last consistent point; outcome `failed` with the reached LSN; never silently "good enough" |
| Verification fails | outcome `failed`; for recovery nothing is switched; never auto-promoted |
| Agent or host lost mid-restore | the run is a unit of its own and ends with its server stopped, whatever happens to the agent; a lost worker's operation is taken over and observed on, and one whose verification ended in an error is closed as above; a start nobody can confirm is `needs_attention` and asked again; scratch state is inspected by `restore.prepare` on re-plan |
| Engine cannot read the backup (version) | caught at planning by `engineCanRead` |

**[DECIDED]** (2026-12-23) After a failed drill or restore the operation names the
next step itself: read its checks, correct the cause, discard the copy if it is
still there, plan again. When the checks did not finish, a person first ends the
operation (force-release); the copy can be discarded a few minutes later, once the
worker has closed its record. The databases and the backup are unchanged. No migration is
involved, so it never advises a resume or a forward fix
([`operations-engine.md`](../02-control-plane/operations-engine.md)).

## 8. MCP and agents

**[DECIDED]** (2026-12-23) MCP serves `backups_list` and `restore_plan`
([`../05-mcp/tool-catalog.md`](../05-mcp/tool-catalog.md) §8). `restore_plan` answers what the
copy would leave out, from the same measured facts as the preview (§2.1), and what is not known.
It never starts anything. There is no MCP tool for a drill, a discard or a switch.

Agents may plan recoveries (`restore_plan`) and read the results (`backups_list`). Applying any restore plan is human-only in V1 (policy
`restore.human-only`, [`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md)).
An agent can therefore prepare a full recovery plan during an incident: the
agent's plan is stored with decision `deny` (rule `restore.human-only`) but
contains the complete analysis. Plans are bound to their creator, so a person makes the
same plan again in the Web App or the CLI, reviews it and applies it. (A button that takes
over the agent's inputs is **[PLANNED]**.)
