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
| when the last copy the node reported was made, when the archive was listed, and whether archiving was failing or stood still | the WAL coverage and `wal.archive_status` |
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
| Cadence | per environment in the backup policy; default production monthly for the first quarter, then quarterly; at least one drill per repository per cadence |
| Source selection | rotates: latest backup, an older backup within retention, and a PITR to a random point inside the window |
| Destination | always scratch on the database host or a dedicated drill host; never a registered target |
| Evidence | the counted numbers (`counts`: tables, rows, roles and, per database, tables, empty tables, rows, grants, policies), phase timings, verification results, backup and WAL identifiers, engine version, sizes, operator, deviations |
| Outcome | `passed`, `failed`, `aborted`; a failed drill is a critical finding until a later drill passes |
| Findings | drill overdue (warning at cadence, critical at 2× cadence), drill failed, drill never run |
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

A drill that leaves a scratch cluster behind is not `passed` until
`restore.discard@1` has run; a scratch cluster older than 24 hours is a finding.

## 7. Failure handling

| Failure | Behavior |
|---|---|
| Space insufficient during restore | job fails, scratch removed by `restore.discard` (automatic for drills, planned for recovery) |
| WAL gap discovered during recovery | restore stops at the last consistent point; outcome `failed` with the reached LSN; never silently "good enough" |
| Verification fails | outcome `failed`; for recovery nothing is switched; never auto-promoted |
| Agent or host lost mid-restore | operation `needs_attention`; scratch state is inspected by `restore.prepare` on re-plan |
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
