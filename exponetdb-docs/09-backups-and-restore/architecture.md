# Backup architecture

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 9 (backups, restore, drills); Wave 5 (WAL status capabilities) |
| Read before | [`../00-product/constitution.md` C-35](../00-product/constitution.md#c-35-backups-are-restorable-without-exponetdb), [`../07-node-agent/capabilities.md`](../07-node-agent/capabilities.md), [`backup-engines.md`](./backup-engines.md) |

ExponetDB **orchestrates and proves** backups. The backup engine moves the bytes;
the node agent runs the engine with fixed arguments; the Control Plane decides
schedules, records the catalog, measures freshness and runs restore drills. A
backup is only counted as protection once a restore from it has been shown to
work.

## 1. What REOSA taught us

**[OBSERVED]** in REOSA at `f09a302e` (details in
[`../13-integrations/reosa-current-state.md`](../13-integrations/reosa-current-state.md)):

| Observation | Consequence for ExponetDB |
|---|---|
| Two documents promise different targets: RPO 1 h / RTO 4 h, and RPO 5 min / RTO 30 min | One RPO/RTO per environment, stored as data, shown next to the **measured** value |
| The planned self-hosted setup (daily machine snapshots + daily `pg_dump` + WAL archive on the same host) gives about 24 h RPO if the host is lost | RPO is computed from the off-host WAL archive and the last off-host backup, never from intentions |
| The weekly dump script would fail (pooler URL for `pg_dump`, client 16 against server 17) and only log the failure | Every backup run has a measured outcome (exit code, size floor, catalog entry, verification); failure is a finding, not a log line |
| "RTO documented, never exercised"; no recorded drill | Drills are first-class operations with evidence; a cluster without a passed drill shows "unproven" |
| The REOSA console has a careful drill *checklist* (throwaway-target confirmation, disposal confirmation) but cannot execute anything | ExponetDB adopts the checklist model and adds execution and measurement through the node agent |

## 2. Layers

**[DECIDED]** shape; engine choice is **[OPEN: OD-4](../00-product/open-decisions.md#od-4-backup-engine)**.

```mermaid
flowchart LR
  subgraph host["Database host (db-01)"]
    PG[(PostgreSQL cluster)]
    ENG[Backup engine<br/>physical + WAL]
    DUMP[pg_dump job<br/>logical]
    AG[Node agent + helper]
    PG -- archive_command / streaming --> ENG
    AG -- fixed argv --> ENG
    AG -- fixed argv --> DUMP
  end
  ENG -- encrypted, client-side --> R1[(Repository 1<br/>object storage, provider A<br/>object lock)]
  DUMP -- encrypted --> R2[(Repository 2<br/>off-provider copy)]
  AG -- catalog, results --> CP[Control Plane]
  CP -- schedules, policies, drills --> AG
```

| Layer | Purpose | RPO contribution | V1 |
|---|---|---|---|
| **L1 Physical base backups + continuous WAL archive** | point-in-time recovery of the whole cluster | minutes (bounded by `archive_timeout`) | yes |
| **L2 Logical dumps** (`pg_dump -Fc` per database + `pg_dumpall --globals-only`) | engine-independent, version-portable copy; protects against engine bugs and repository corruption; table-level recovery | 24 h | yes |
| **L3 Off-provider copy** | survives loss of the primary storage provider or account | 24 h | yes (L2 output, and optionally a periodic L1 copy) |
| Host snapshots (Hetzner Cloud backups) | fast host rebuild | 24 h, crash-consistent only | allowed as an extra; **never counted** as a database backup |

Rules:

- **Off-host from the first byte.** Repositories live off the database host. A
  local WAL spool is a buffer, not a backup.
- **Client-side encryption** for every repository, with keys the storage
  provider never sees ([`../08-auth-and-security/secrets.md`](../08-auth-and-security/secrets.md)).
- **Immutability**: repository 1 uses object lock (or the provider's equivalent)
  with a retention at least as long as the shortest restore window promised, so
  that a compromised database host cannot delete history (threat T18 in
  [`../08-auth-and-security/threat-model.md`](../08-auth-and-security/threat-model.md)).
- **Separate credentials** per repository; the host's credentials can write and
  read, not delete before lock expiry.

## 3. Catalog

**[DECIDED]** The backup engine's own catalog is the truth for what exists
(C-32). The Control Store keeps a **mirror** with ExponetDB metadata.

| Entity | Fields (summary) |
|---|---|
| `backup_repositories` (`bkr_`) | cluster, engine, engine version, location (bucket/path, provider), encryption key reference (never the key), lock retention, credentials reference, health (`ok`/`degraded`/`failed` + checked_at) |
| `backup_policies` | cluster, schedule per kind (full, incremental/differential, logical), retention per kind, `archive_timeout`, RPO/RTO objectives per environment, drill cadence |
| `backups` (`bkp_`) | repository, engine label, kind, started/finished, LSN start/stop, timeline, size, PostgreSQL major, `system_identifier`, databases contained (logical), verification state + time, source operation |
| `wal_coverage` | repository, timeline, earliest and latest archived LSN and time, gaps (**[DECIDED]** VC-005, 2026-11-02: the node lists the archive's segment names with `pgbackrest repo-ls`, since pgBackRest reports only the oldest and newest segment, and `backup.list@2` reports every gap with the segment before and after it (`@1`: `gapEnds` per archive id, the newest 64); a listing the node could not make keeps the gaps known before and adds an `unlisted` end at the newest segment, so nothing before it counts as continuous, also on a first listing, and `backup.verify` fails on it (VC-005 review: the listing may hold 64 MiB, about 600,000 segments, not the default 1 MiB; all gaps of `backup.list@2` are kept and a view names the newest 64 with `gapCount`; a log's missing last segment is found from the segment count per log, the smallest power of two above the highest segment number listed); `wal_gap` and `walContinuous` follow from them); **[DECIDED]** VC-062, 2026-11-02: the time the archive reaches is the archiver's `lastArchivedAt` from `wal.archive_status@1` when this repository holds the archiver's last segment in its current archive id (the highest database id; never an older major's archive id after a `stanza-upgrade`, whose WAL names restart) as its newest, or below it as a lower bound; never a segment it does not hold, another timeline or a future time, and `backup.catalog.refresh` reads `wal.archive_status@1` itself before it lists, so a refresh alone makes a point in time selectable; without a time a point-in-time selection is refused `archive_time_unknown` (run a refresh), never `no_backup_selectable`) |
| `restores` (`rst_`) | source (backup or point in time), destination, purpose (`drill`, `recovery`, `clone`), plan, timings per phase, verification results, disposal |

The mirror is refreshed by `backup.list` after every backup job and on a
schedule (the worker's `backups.catalog_refresh`, every 5 minutes, OD-73). A mirror entry without an engine catalog entry is a finding
(finding `backup_catalog_divergence`), never silently trusted.

**[DECIDED]** (2026-12-22) **The list is read completely, however long it
is, or the read says what is missing.** The worker reads `backup.list@2` page
by page until the announced totals are reached, and starts again (at most
three attempts) when `catalogDigest` changed in between. A read that is not
complete ends `partial`: nothing is marked `missing_in_engine`, the protection
state treats the list as out of date, and the repository and the operation
name the reason, each with its own next step:

| Reason | Meaning |
|---|---|
| `entries_not_understood` | the engine lists entries the agent cannot read |
| `too_many_archives` | more than 64 WAL archive ids |
| `list_changed_while_read` | the repository changed during every attempt |
| `list_too_long` | more than 200 pages |
| `backups_over_limit`, `wal_gaps_over_limit`, `archives_over_limit` | an agent that offers only `backup.list@1` cut the list (1,000 backups, 64 gaps per archive id, 16 archive ids): update it |

A read that failed ends `failed` with the node's or the repository's reason
([`control-plane.md` §9.4](../07-node-agent/control-plane.md#94-execution-and-outcomes)).
Only the repository's own reasons (`repository_missing`,
`repository_unreadable`) say something about the repository.

## 4. Freshness, RPO and RTO as measured values

**[DECIDED]**

| Metric | Computed from | Shown as |
|---|---|---|
| **Achievable RPO now** | `now − latest archived WAL time` (L1); without a healthy archive: `now − latest verified off-host backup` | duration, green/amber/red against the environment's objective |
| **Last physical backup checked** | newest pgBackRest backup with `verification = passed` per kind (the engine checked its files; not a proof that it restores) | age |
| **PITR window** | oldest base backup with continuous WAL from it to now | from–to |
| **Measured RTO** | last passed drill's restore + recovery + verification duration (since 2026-12-22 with the count of every table, so an upper bound for a recovery, which does not count), scaled by data size growth since | duration, with drill date |
| **Proven** | a drill restored a backup, counted what it holds and passed within the drill cadence ([`restore.md` §6](./restore.md#6-drills)) | yes / overdue / never |

If any input is missing or stale, the value is `unknown`, never a guess (C-28,
C-30). A cluster whose last drill is older than its cadence shows "unproven"
next to its backup status.

**[DECIDED]** (2026-12-23) Two states say what is really missing instead of
"overdue" and "never"; neither changes what counts as protected:

- A drill passed and no backup policy sets a cadence: the reason is
  `drill_cadence_missing`, not `drill_overdue`. Nothing is late, and nothing says
  when the next drill is due, so the cluster stays "unproven" until a policy is
  set. `drill.state` stays `overdue` with `cadenceDays: null` on the wire, because
  the list is closed and a released CLI refuses an answer with an unknown value;
  the CLI and the Web App show "Passed, no cadence set".
- No checked backup counts, but the check of one passed: beside
  `no_verified_backup` a reason names why the newest of them does not count (a physical backup before a
  logical one):
  `checked_not_off_host` (its repository is a directory on a server),
  `checked_logical_only`, `checked_not_listed` (the engine no longer lists it) or
  `checked_catalog_stale` (the list of its repository is out of date).

**[DECIDED]** (2026-12-23) After a promotion or a switch the archive holds several
timelines, and each has its own WAL range. pgBackRest names only one oldest and one newest
segment for all of them, and the node lists every gap inside a timeline, so:

- The newest timeline ends at the newest segment. Its range starts at the oldest backup of
  it that passed its check: pgBackRest finishes a backup only with the WAL it needs in the
  archive (`archive-check`, on by default), and every later gap is listed. Nothing before
  that backup is claimed, and without one there is no range.
- An older timeline has no known end: retention can remove its last WAL, and the oldest and
  the newest segment look the same afterwards (seen with pgBackRest 2.50). So no point in time
  on it is offered; the offline script restores one.
- Protection looks at the newest timeline of the cluster only, over all its repositories: the
  archive's age, its gaps, the points in time, the checked backups and the drills. A checked
  backup of an older one does not count (`checked_before_timeline_change`), however new it is:
  a former primary can still make some. When no other one counts, the cluster is at risk, and the
  policy hook `migration.destructive-backup` finds no backup. A drill of an older one is no
  proof for today (`drill_before_timeline_change`); the time it took stays as the measured RTO,
  with its date. The drill findings do not look at the timeline: they open when the cadence
  has run out.
- The range of a new backup appears with the first catalog refresh after its check, which
  runs every 5 minutes.
- Not noticed: somebody deletes the beginning of a timeline from the archive together with
  the first WAL of its oldest checked backup. pgBackRest's check calls such a backup valid
  (seen with 2.50), and there is no segment before the hole to compare with. A drill or a
  restore from it fails with an error.

**[DECIDED]** (2026-12-23) The state separates what is wrong from what nobody has proven yet:

- A proof that is missing makes the cluster `unproven`, never `at_risk`, and never hides:
  `lock_not_proven`, `subkey_check_missing`, `wal_continuity_unproven`, and a drill that is
  missing or overdue. The Web App and the CLI list the first three apart, as "not proven yet".
- Something known to be wrong makes it `at_risk`: `lock_ineffective` (the repository was
  declared without a lock and no check made since the adoption passed, or a recorded check could delete or overwrite an object), `subkeys_weak` (a recorded
  check found a weak sub-key or could not be made), an engine below the floor, a gap in the WAL and the others.
  An unconfirmed offline key stays `at_risk`: without the key no backup can be read.
- `wal_gap` counts a gap only when it ends after the first WAL segment of a backup in the
  list, that is when it cuts off something that can be restored. WAL missing from before every
  backup is needed by none. When the engine did not say where a backup starts, every gap
  counts.
- `wal_continuity_unproven` stays while the recovery point rests on the archive. The
  archive is listed by name, and the check of one backup reads that backup's own WAL only: a
  damaged segment between two backups passes it (seen with pgBackRest 2.60). **[PLANNED]** A
  regular check of the whole repository ends this reason.
- The lock and the sub-keys are checked by a person and recorded
  ([`adoption.md` §3.2](./adoption.md#32-recording-a-check-made-by-hand)). The proof of a lock
  ends after 365 days, because its rules can be changed at the provider; a sub-key does not
  change.

Objectives are per **environment** (production may promise RPO 15 min / RTO
4 h; staging may promise nothing). V1 recommendation for REOSA production:
RPO ≤ 15 min, RTO ≤ 4 h, drill monthly for the first quarter, then quarterly.
REOSA's own documents must then point to ExponetDB's numbers instead of stating
their own ([`../13-integrations/reosa-integration.md`](../13-integrations/reosa-integration.md)).

## 5. Operations

| Action | Class | Who | Notes |
|---|---|---|---|
| Scheduled backup | `standard`, pre-approved by the backup policy | system (scheduler) | policy change is the reviewed step |
| `backup.run` (manual) | `standard` | human or agent with `backups.run` | non-destructive; exclusivity domain `cluster:<id>:backup` |
| `backup.verify` | `low` | human, agent or system (every night, §6) | engine verify + checksum + size floor |
| Retention expiry | `standard`, part of the policy | system | never deletes the last verified backup of a kind; never deletes inside the lock window |
| Ad-hoc deletion of a backup | `high`, approval | human | refused while it is the newest verified backup or inside the lock window |
| Repository or policy change | `high` | human with `registry.manage` | shows the effect on RPO, PITR window and retention |
| Restore (any) | see [`restore.md`](./restore.md) | | |

Policy hooks that depend on backups (`migration.destructive-backup`,
`backup.repository-healthy`, see
[`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md))
read the catalog mirror **after** a refresh younger than 10 minutes; a stale
mirror counts as "no backup" for policy purposes. A refresh is the operation
`backup.catalog.refresh`. **[DECIDED]** (OD-73, owner, 2026-11-09; supersedes the VC-038
decision that only a person or a client starts one) The worker also starts it on its own: the
task `backups.catalog_refresh` (every 5 minutes) plans and accepts one refresh as the system
actor (`system:worker`) for every cluster with a repository that is neither retired nor
`external`, unless a refresh of that cluster is already open (a per-cluster lock and the open
operation are checked first). The kind is `low` and read-only on the host (the engine's own
catalog command, `wal.archive_status@1` and `backup.list`), so it needs no approval on any
tier; it runs through the worker's dispatch re-check like a person's refresh. A cluster whose
node is offline or lacks the capability is skipped with the warning
`backups.system_refresh_unreachable` and tried again on the next pass; any other failure
of one cluster (a refused acceptance, the store) is logged as `backups.system_refresh_failed`,
never stops the other clusters, and marks the task run failed. The cluster still reads
`catalog_stale` after 30 minutes without a successful refresh; the worker task
`backups.findings` (every 5 minutes) computes the drill, scratch and check findings.

## 6. Backup run outcome

A run is `succeeded` only if **all** hold:

1. engine exit code 0;
2. the engine catalog lists the new backup with the expected label;
3. size is above a floor (configured per cluster, default 50 % of the previous
   backup of the same kind; the floor catches "empty dump" failures);
4. for physical backups: the WAL needed to make it consistent is archived;
5. for logical backups: `pg_restore --list` reads the archive;
6. the copy reached its repository (object exists with the expected size and
   lock).

Verification (`backup.verify@1`, for logical backups `@2`) is separate and scheduled: engine `verify`,
`pg_verifybackup` where applicable, and the restore drills in
[`restore.md`](./restore.md). "Backed up" and "verified" are separate fields.

**[DECIDED]** (2026-12-23) A check is told where it was asked for. Beside what the
last finished check found (`verification`), the backup list carries the newest
check asked for in the last 30 days, or still open (`latestCheck`): it waits, runs since a time, needs a
person, passed, found a problem, or ended without an answer (`not_finished`,
which says nothing about the backup). A run that ended by itself without
reading the backup is such a check, and still sets `verification` to `failed`
until a later one passes: what cannot be read does not count as checked. A check
that never started, or whose run was canceled or lost, leaves `verification` as
it was. It comes from the operation, so it is there
after a reload and for a check somebody else started. While a check of a backup
is open, another request for the same backup starts nothing: the open operation
is the answer, decided in the server under a lock per backup. MCP leaves
`latestCheck` out, because its tool list is close to the size limit.

**[DECIDED]** (2026-12-23) **New backups are checked without anyone asking.** Where
backup runs are activated ([`adoption.md` §5](./adoption.md#5-activation)), the worker
task `backups.scheduled_checks` starts `backup.verify` as the system actor for
backups no check has read yet, in every repository that is neither retired nor `external`:

| Aspect | Rule |
|---|---|
| Which backups | those of the last three days, the newest first, and always the newest one of each repository. A newest backup is checked once more when its check is the only one of the repository that found a problem since the last one passed, because one failed answer of the storage looks the same; what a check found stays until a later one passes |
| When | checks start between 00:00 and 05:00 UTC, one at a time in the whole installation, first for the cluster whose last check is longest ago. Where backups leave no 20 minutes of these hours free, at any hour. A planned check that the worker does not start within 30 minutes does not start |
| Not beside a backup | the catalog says at which times of day the host made its backups in the last 40 days, whoever started them. A check starts only when it will be over half an hour before the next such time, judged by how long the last checks of that repository ran (30 minutes when nothing was measured), and is stopped when that time comes. Where these hours give less than 20 minutes in which that is possible, the check starts in a gap there is and is not stopped for the next backup |
| Not beside other work on the backups | nothing starts while a backup, check, restore, drill or discard of the cluster is queued or runs, or needs attention, while a person's check or any drill runs anywhere, or while a restore or drill somebody planned is valid or waits for its approval (its plan is bound to what is known of the backup) |
| Gives way | a check the system started is canceled (`run.cancel@1`, repeated until the node takes it or the run ends) as soon as an operation of a person or a client waits for the same cluster's backups, a check or drill of a person waits on any cluster, or somebody plans a restore or drill of the cluster. It ends with the reason `gave_way`, which says nothing about the backup, and sets no `verification`. It never stops a person's `backup.run` from being planned. Somebody who asks for the backup that is being checked gets this check as the answer |
| Again | a check that gave no result is repeated after an hour, three times a night at most; one that gave way does not count |
| Findings | `backup_check_overdue`: a backup is older than a day and no check has read it or a newer one (info; warning once the finding has been open for two days, critical after a week, so old backups are no fault on the first day); `backup_check_failed`: a check found a problem in the newest backup that was read, or in the WAL archive after it (warning for a day while only one check said so, critical once a second one does or the day is over; critical at once where checks do not run by themselves). The overview does not count these checks, nor the drills of the schedule, among slow or failed operations |

A check of one backup reads that backup's files and the WAL it needs to become
consistent, not the WAL between two backups, and it proves no restore. The
engine run has half the usual share of processor time and disk time
(`CPUWeight`, `IOWeight`); the second has no effect with every I/O scheduler, so
it is no fixed limit. A check of a repository in object storage reads over the
network and hardly touches the disk.

While a check runs, the worker goes on with everything else but drills
([ADR-0041](../01-architecture/adr/0041-worker-lanes-and-refresh-growth.md)).

**[DECIDED]** (2026-12-22) A logical backup is verified by reading its whole
snapshot (`backup.verify@2`): every file the engine lists arrives, every stored
block matches its hash, every dump unpacks to its last row, the roles file is
complete. It says that the files are whole, not that they restore. So a passed
one shows as checked on the backup itself and nowhere else: it is no "verified
backup" for the protection state, the RPO or `migration.destructive-backup`
(it may hold some of the databases only), and no drill can start from it yet.
A verification that did not pass names its reason with the next step:
`backup_damaged` (a logical backup), `backup_check_failed` (pgBackRest: a bad
file, a WAL gap or an archive that could not be listed) or `backup_not_read`.

**[DECIDED]** (test campaign TC-011, D-03) `pgbackrest verify` exits 0 when it
reports a corrupt, missing or invalid file, so the exit code says nothing about the
repository. The helper reads the engine's text: the counts under each archive and
backup (`missing`, `checksum invalid`, `size invalid`, `other`) are summed into
`verifyErrors`; when it counted none, every line that says `status: error` or
`status: invalid` and every `invalid result` warning counts as one. A backup
named by its label is verified only when the text states it as `valid`, and every
backup the text lists with it too (those a block incremental needs): a missing
manifest is passed over with exit 0. A run with
`verifyErrors > 0` ends `failed`, and the Control Plane (which needs `succeeded`
and `verifyErrors == 0`) records the backup's verification as `failed`. Before
this, a flipped byte range in an archived WAL segment gave `verifyErrors 0` and a
passed verification. Proven by `TestEngineRunVerifyReadsWhatPgBackRestReports` (a
clean repository, a corrupt segment, a deleted segment, an invalid backup, an error
status without counts). Against real pgBackRest 2.60 (a `pglab` corrupt-segment and
deleted-segment case) it is NOT EXECUTED in this session.

## 7. Exponet-wide rules

- **Restorable without ExponetDB (C-35).** Each repository has a runbook in
  plain shell that restores with the engine's CLI and offline-held keys; the
  runbook is generated from the repository configuration and kept with the
  owner's offline material. A drill without the Control Plane is part of the
  Wave 9 gate ([`../14-roadmap/acceptance-gates.md`](../14-roadmap/acceptance-gates.md)).
- **The Control Store is backed up like any other cluster**, but its restore
  must not need ExponetDB (it runs on a different PostgreSQL instance in V1,
  [`../12-operations/deployment.md`](../12-operations/deployment.md)).
- **No backup of secrets inside database backups beyond what PostgreSQL holds.**
  ExponetDB's keyring backup is separate ([`../08-auth-and-security/secrets.md` §5](../08-auth-and-security/secrets.md#5-bootstrap-secrets-and-coolify)).

## 8. Non-goals in V1

- Backups of clusters ExponetDB does not run an agent on (external clusters):
  ExponetDB shows what the provider reports where an API exists, nothing more.
- Replica-based backups, backup from standby.
- Cross-region replication of repositories beyond the off-provider copy.
- Table-level PITR (recover one table to a point in time). A logical dump or a
  scratch restore plus manual extraction covers the need.
