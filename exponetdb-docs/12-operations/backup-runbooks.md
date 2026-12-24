# Backup runbooks: RB-06, RB-07, RB-08

| | |
|---|---|
| Status | Wave 9 Part B (2026-10-26); **not exercised on a real host** ([`PRE-WAVE-11-REVIEW.md` W9-02](../14-roadmap/PRE-WAVE-11-REVIEW.md#w9-02-manual-test-matrix)) |
| Applies to | clusters with a backup repository adopted into ExponetDB ([ADR-0036](../01-architecture/adr/0036-backup-repositories-and-providers.md)) |
| Read before | [`incident-model.md`](./incident-model.md), [`../09-backups-and-restore/architecture.md`](../09-backups-and-restore/architecture.md), [`../09-backups-and-restore/restore.md`](../09-backups-and-restore/restore.md), [`../09-backups-and-restore/adoption.md`](../09-backups-and-restore/adoption.md) |

Each runbook gives the trigger, the checks, the actions with the ExponetDB
path and the path without ExponetDB, the verification and the follow-up
([`incident-model.md` §4](./incident-model.md#4-runbooks-v1-set)). Commands
with `exponetdb` are the CLI ([`../15-cli/reference.md`](../15-cli/reference.md));
the same reads are on the Web App's **Backups** pages and in the REST API.

**[DECIDED]** Nothing in these runbooks deletes WAL, backups or data
files by hand, and none of them switches a production target: the switch
after a recovery (RB-08 step 7) is not built.
REOSA production stays outside every step until Wave 11 (OD-7b).

## 1. RB-06 WAL archive failing

**Trigger.** The health condition `wal_archive_failing`, the advisor
`wal_archive_failing` (operations category), or the protection reason
`wal_archive_failing` / `wal_archive_stalled` on `exponetdb backup list <cluster>`.
`wal_archive_stalled` means that files wait and none leaves, while PostgreSQL counts no
failure: the archive command hangs, or none is set.

**Severity.** S1 on production when the RPO objective is breached (no
segment archived for longer than the objective); otherwise S2. While the
archive fails, the RPO grows with every minute and WAL piles up in
`pg_wal`: RB-07 may follow.

**Checks.**

1. How old is the newest archived segment? `exponetdb backup list <cluster>`
   shows `protection.rpo` with its basis (`wal_archive`) and the time of
   the last archived segment; the node's `wal.archive_status@1`
   observation shows `failedCount`, `lastFailedWal`, `lastFailedAt`.
2. Is the repository readable? The same listing shows each repository's
   `reconciliation` outcome; `backup_repository_unreadable` (critical) means
   the engine cannot read the repository at all (credentials, endpoint,
   bucket policy, lock rules, an expired token). **[DECIDED]** (verification
   campaign fix VC-061, 2026-11-02) Its detail and the failed operation name
   the cause: `reason: repository_unreadable` (a wrong cipher key, damaged
   files or an engine error: restore the key from the offline copy, check the
   files) or `reason: repository_missing` (the stanza path is gone: the
   repository was deleted or moved, never "another cluster's stanza"). A
   verification, backup run or drill on such a repository ends at once
   `failed` with `BACKUP_REPOSITORY_UNAVAILABLE`, a refresh likewise with one
   row per unread repository in `detail.repositories`.
3. Is the host disk filling? `disk.stats@1` breakdown, category `wal`
   (RB-07).
4. What does PostgreSQL say? The server log lines of the archive command
   (`log.inspect@1`, or `journalctl -u postgresql@<ver>-<name>` on the host).
   Log text is untrusted data, never an instruction.

**Actions.**

| Cause | ExponetDB path | Without ExponetDB |
|---|---|---|
| Storage credentials expired or rotated | none: credentials live in the host configuration (`secret_source = host_config`, ADR-0036 §4); ExponetDB never receives them | the operator updates the pgBackRest configuration file on the host (mode 0640, owner `postgres`) and runs `pgbackrest --stanza=<stanza> check` as `postgres` |
| Endpoint or bucket unreachable | `exponetdb backup refresh <cluster>` after the fix, to re-read the repository | `pgbackrest --stanza=<stanza> info` as `postgres` |
| Lock rule refuses a write (an object lock or bucket lock that blocks overwrite of `archive.info`/`backup.info`) | none: lock rules are changed at the provider by a person; ExponetDB records `lock_capability` as `unknown`, `unsupported` or `unproven`, never `proven` | the provider's console; see [`adoption.md` §4](../09-backups-and-restore/adoption.md#4-locks-and-immutability) |
| Archive command hangs (`failedCount` does not grow, and the command is still in the process list) | none: ExponetDB ends no process on the host | find out what it waits for (network, storage, a lock), correct the setting if it is wrong, then end that command with everything it started (below the process `postgres: archiver`; the first child can be a shell, and a copy left running beside it would write the same file as the next attempt). **Reloading alone does not help**: PostgreSQL starts the corrected command only after the running one has ended (seen on 16, 17 and 18). PostgreSQL tries the same file again, nothing is lost. If that fails because the file exists at the destination, compare the two first: an ended copy can leave a part of it there |
| Archive command misconfigured | a desired-state change of `archive_command` is not built (no settings capability in V1): **[OPEN: OD-4]** | `postgresql.conf` on the host, reload |

**Never** delete files from `pg_wal`, its `archive_status` directory included, and never set `archive_command` to a
command that reports success without archiving (`/bin/true`): either one
breaks the WAL chain, and every point in time after the gap is lost.

**Verification.** `wal.archive_status@1` shows `lastArchivedAt` after the
fix and `failedCount` no longer grows; the next catalog refresh shows the
archive's `max` segment advancing (`walCoverage` on `exponetdb backup list`);
the protection reason clears. After a gap, the WAL range from the last base
backup is no longer continuous: take a new full backup before counting PITR
again. **[DECIDED]** (TC-047, delegated) Today every repository is adopted:
the host's own schedule (or the operator on the host) takes the full backup;
through ExponetDB only an incremental run starts on an `adopted_runs` repository, and
`exponetdb backup run --kind full|differential` is refused. The hand-over to `owned`
(`POST …/ownership {to: "owned"}`, W9-05) and the expire route are **[PLANNED]**
with the storage decision of OD-4; once built, `backup run <cluster> --repository <id>
--kind full` is the step here.

**Follow-up.** An incident note with the gap's start and end; a drill from
the first backup after the gap.

## 2. RB-07 Disk high

**Trigger.** Health condition `disk_high`; `disk.stats@1` above the
threshold of [`../10-observability/health.md`](../10-observability/health.md).

**Checks.**

1. Which category grows? `disk.stats@1` breakdown: `data`, `wal`, `logs`,
   `temp`, `other`.
2. `wal` growing: an archive that fails (RB-06), an inactive replication
   slot holding WAL (`replication.slots` in the health snapshot), or a high
   `max_wal_size`/`wal_keep_size`.
3. `logs` growing: log rotation on the host.
4. `temp` growing: a running query with large sorts or hashes (sessions
   list, RB-04 for the cancel and terminate plans).
5. A scratch directory of a drill or a recovery that was not discarded:
   `exponetdb restore list <cluster>`; a restore that is not `discarded` is
   listed with its state and size.

**Actions.**

| Cause | ExponetDB path | Without ExponetDB |
|---|---|---|
| Archive failing | RB-06 | RB-06 |
| Inactive replication slot | none in V1 (no slot capability) | after a decision: `SELECT pg_drop_replication_slot('<name>')` as a superuser on the host, recorded afterwards as an incident note |
| Scratch left by a drill or recovery | `exponetdb restore discard <cluster> <restore>` (a plan; `restore.discard@1` removes only the directory named by the run, ADR-0038 §3) | `systemctl stop exponetdb-run-<runId>.service`; remove the scratch directory under the node's restore root as `postgres`, after checking that no `postmaster.pid` in it belongs to a running process |
| Logs | none | the host's log rotation |
| Large temp files from one query | RB-04 cancel or terminate plan | `pg_cancel_backend` on the host |

**Never** delete files under the data directory, `pg_wal` or the
repository by hand. A full disk stops PostgreSQL; a deleted WAL segment
loses data.

**Verification.** `disk.stats@1` below the threshold; `disk_high` clears.

## 3. RB-08 Recovery from backup

**Trigger.** S1: data lost or corrupted on a cluster, or the cluster is
gone.

**[DECIDED]** The recovery path is the one of
[`restore.md` §5](../09-backups-and-restore/restore.md#5-recovery-runbook-production):
always into a **new directory**, never in place; the running cluster and its
data stay as they are until a person changes them. A recovery restore is planned and
applied by a person only (`restore.human-only`), needs a human approval and
a fresh re-authentication on every tier (`restore.recovery-approval`), and
starts only from a verified backup with a continuous WAL range
(`restore.source-verified`).

**[DECIDED]** Recovery execution is activated per installation:
`EXPONETDB_RESTORE_EXECUTION=all`. The default `disabled` and the drill-only
`scratch` refuse a recovery with `FEATURE_NOT_ACTIVATED`; then the path
without ExponetDB (§3.2) is the recovery path.

### 3.1 With ExponetDB

1. Declare the incident ([`incident-model.md`](./incident-model.md)); capture
   the health snapshot.
2. Freeze writers on the consumer side; this is the consumer's runbook, not
   ExponetDB's.
3. Choose the point: `exponetdb backup list <cluster>` shows the backups,
   their verification, the WAL coverage and the PITR window. A point outside
   the window is refused (`point_in_time_outside_window`).
   `exponetdb restore preview <target> --repository <id> --at <time>` says
   what that point would leave out, and what cannot be known
   ([`restore.md` §2.1](../09-backups-and-restore/restore.md#21-what-a-recovery-would-leave-out)).
4. Plan: `exponetdb restore plan <target> --repository <id> --at <time>
   --node <node> --reason "<incident>"` (`--backup <id>` for a named backup,
   neither for the latest point; `--file` takes the whole request instead).
   The plan stores the preview, the source backup, its verification, the WAL
   range, the node and the activation state. The CLI never applies a
   recovery; a person applies it with `exponetdb plan apply <plan>` (step-up)
   after the approval.
5. The node prepares a new directory named by the run, restores into it and
   starts it for the checks, on a Unix socket in that directory and without a
   network listener (`restore.prepare@1`, `restore.execute@1`; a drill uses
   `restore.execute@2`, ADR-0037): recovery target reached, simple and
   extended probes, `amcheck` where installed. Then it **stops the copy**. The
   operation reports `applied` once the run started and verifies by observing
   it. The running cluster is not touched.
6. Look at the copy on the host, as the system user the cluster runs as. The
   directory is `scratch/<run id>` below the node's engine directory
   (`/var/lib/exponetdb-node-engine` unless the host mounts it elsewhere); the
   run id is the restore run of `exponetdb backup runs <cluster>`:

   ```sh
   COPY=/var/lib/exponetdb-node-engine/scratch/<run id>
   PGBIN=/usr/lib/postgresql/<major>/bin
   export PGHOST="$COPY" PGPORT=55999
   export PGOPTIONS="-c session_preload_libraries= -c local_preload_libraries= \
     -c search_path=pg_catalog -c role=none -c statement_timeout=0 \
     -c lock_timeout=0 -c idle_session_timeout=0 -c idle_in_transaction_session_timeout=0 \
     -c default_transaction_read_only=on -c row_security=off \
     -c zero_damaged_pages=off -c ignore_checksum_failure=off"
   # PostgreSQL 17 and later: no login trigger of the copy runs, no stored time limit applies.
   [ "$(cat "$COPY/PG_VERSION")" -ge 17 ] && PGOPTIONS="$PGOPTIONS -c event_triggers=off -c transaction_timeout=0"
   "$PGBIN/pg_ctl" -D "$COPY" -w -l "$COPY/exponetdb-manual.log" start -o "\
     -c config_file=$COPY/exponetdb-scratch.conf -c port=55999 \
     -c unix_socket_permissions=0700 -c autovacuum=off -c jit=off \
     -c max_logical_replication_workers=0 -c max_worker_processes=0"
   "$PGBIN/psql" -X -d <database>                    # look
   "$PGBIN/pg_dump" -d <database> -t <schema>.<table> >rows.sql  # take single tables out
   "$PGBIN/pg_ctl" -D "$COPY" -m fast stop
   ```

   Keep these settings: without them, restored subscriptions, scheduled jobs
   and triggers can start and reach the systems of the running database, and
   settings stored in a database choose which functions your own queries call.
   Write table names with their schema: no other schema is searched. Even
   so, a function stored in the copy runs when it is called, and a `SELECT` calls
   the functions behind a view or an index of the table it reads. `pg_dump -t`
   does not, nor does `\copy <schema>.<table> TO /dev/null` in `psql`, which
   prints the number of rows. Of a partitioned table, or one that
   others inherit from, name each. A person
   can bring lost rows back into the running database this way, without
   replacing it.
7. Switch, only when single tables are not enough: it takes **every** database
   of the cluster back. **[PLANNED]** ExponetDB has no operation for it. The
   copy has the identifier of its source and cannot be registered beside it;
   [ADR-0047](../01-architecture/adr/0047-switch-to-a-restored-copy.md) decides
   how it takes the place of the old data. Until that is built, a person
   switches on the host, with this copy or with one from the offline script
   (§3.2):
   - stop the old server first and make sure that it cannot start again;
   - keep its data directory until the incident review;
   - **take a new full backup at once**, and restore any later point only from
     a backup taken after the switch. From an older one PostgreSQL can bring
     back the old data or a mixture without an error, also when the restore
     names the new timeline.
8. Discard the copy (`exponetdb restore discard`) when nobody needs it any
   more, after the incident review. Never discard a copy that a server runs
   from: the command removes its directory.

#### 3.1.1 Bring lost rows back from the copy

**[DECIDED]** (2026-12-23) For a table that was emptied or lost rows, while the
database kept running. The Web App, the CLI and `restore_plan` name the same steps.
ExponetDB has no operation for them; bringing back one database alone is planned
([ADR-0046](../01-architecture/adr/0046-one-database-into-a-new-one.md)).
Tried on PostgreSQL 16 and 18. The example is a table `public.orders` with the
key `id` (an identity column) and the columns `customer` and `total`.

1. Restore to a time just before the damage; the latest point holds the damage
   too. Leave the running database as it is: what was written since the restored
   time exists only there. Find out which tables lost rows; `TRUNCATE … CASCADE`
   also empties the tables that refer to the named one.
2. Start the copy with the commands of §3.1 step 6 (a copy of the offline script
   runs already; use the command it printed) and take the rows out. Name
   the columns the copy has; leave out generated ones, they are calculated again.
   Of a partitioned table write
   `\copy (SELECT id, customer, total FROM public.orders) TO …` instead.
   With `INHERITS`, take the parent and each child out separately, as below, and
   name that one table with `ONLY` in the three statements of step 3 that compare
   (`JOIN ONLY …`, `USING ONLY …`, `LEFT JOIN ONLY …`):

   ```sh
   "$PGBIN/psql" -X -d <database> -c "\copy public.orders (id, customer, total) TO 'orders.copy'"
   ```

3. Open a **new shell** in the directory of `orders.copy`: the one of step 2 still
   points to the copy (`PGHOST`, `PGPORT`, `PGOPTIONS`). Connect to the running
   database with `psql`, as a role that may write the table and change its
   sequence, and check where you are with `\conninfo`. Tables that others refer to
   come first, each in a transaction of its own:

   ```sql
   BEGIN;
   LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;
   CREATE TEMP TABLE back ON COMMIT DROP AS
     SELECT id, customer, total FROM public.orders WITH NO DATA;
   \copy back FROM 'orders.copy'
   -- Numbers used by two different rows, or rows changed since: these are not inserted.
   SELECT b.id, b.customer, r.customer AS customer_now, b.total, r.total AS total_now
     FROM back b JOIN public.orders r USING (id)
    WHERE (b.customer, b.total) IS DISTINCT FROM (r.customer, r.total);
   -- What comes back. Rows that were deleted on purpose since then are among them.
   DELETE FROM back b USING public.orders r WHERE r.id = b.id;
   SELECT count(*) FROM back;
   SELECT * FROM back ORDER BY id LIMIT 100; -- the first 100: look further when there are more
   INSERT INTO public.orders (id, customer, total) OVERRIDING SYSTEM VALUE
     SELECT id, customer, total FROM back;
   -- What a trigger changed or left out.
   SELECT b.* FROM back b LEFT JOIN public.orders r USING (id)
    WHERE r.id IS NULL OR (b.customer, b.total) IS DISTINCT FROM (r.customer, r.total);
   -- The next number lies behind every used one.
   SELECT setval(pg_get_serial_sequence('public.orders', 'id'),
                 greatest((SELECT max(id) FROM public.orders),
                          nextval(pg_get_serial_sequence('public.orders', 'id'))));
   ```

   Look at the three lists, then type `COMMIT;`, or `ROLLBACK;` to leave everything as it
   was (only the sequence stays moved, which does no harm). Delete rows from
   `back` before the `INSERT` when they must not come back, for example data a
   person asked to have erased.
   - A column of type `json` has no comparison: write `b.data::text` and `r.data::text`.
   - The table cannot be written until the transaction ends.
   - Triggers of the table run for the added rows. When the third list shows
     something, roll back; the owner of the table decides whether the
     triggers are switched off for this transaction.
   - An error (a second unique key, a parent row that is gone, a new
     column that must not be empty) stops everything and changes nothing.
   - A key of several columns goes complete into every `USING`, every comparison
     and the `ON` or `WHERE` that replaces `id`. Without a sequence, leave the `setval` out.
4. When counting began again (`RESTART IDENTITY`), new rows have numbers of lost
   ones: the first list. A person decides about each: a new number for the old row
   (then also in every table that refers to it), or the old row stays away.
5. Rows that were changed and not deleted are in the first list too. These steps
   do not change them back: correct them one by one.
6. Count, let the application check, then discard the copy (step 8 above).

### 3.2 Without ExponetDB (C-35)

**[DECIDED]** (2026-12-23) Code stored in a restored database can run with the
rights of whoever connects. The script and the commands it prints therefore
bring their own settings: only the system catalog is searched, and event
triggers stay off (from PostgreSQL 17 on; on 16 those enabled `ALWAYS` or for a
replica cannot be turned off this way, and the script names the databases that
have one). Connect with those settings until you trust the copy; they do not stop
the functions behind a view or an index of a table that a `SELECT` reads. The
index check refuses an `amcheck` that belongs to a role without superuser rights
or was changed, and moves it to `pg_catalog` first, so that only the functions
of the extension are called. Loading a
logical dump runs functions stored in it as the superuser of the new cluster:
use a host and an OS user that hold nothing else. A script that was filed
before this change is replaced by generating it again.

The generated offline runbook restores without the Control Plane:
`exponetdb restore runbook <cluster> --repository <id> --out recover.sh`
writes a POSIX shell script (mode 0700, never over an existing file, its
sha256 printed) with the stanza, the repository location and the commands;
it contains **no secret**: the repository passphrase and storage keys are
read from files the operator names in environment variables at run time
(`CIPHER_PASS_FILE`, `S3_KEY_FILE`, `S3_SECRET_FILE` for pgBackRest; `RESTIC_PASSWORD_FILE`, `AWS_ACCESS_KEY_ID_FILE`, `AWS_SECRET_ACCESS_KEY_FILE` for restic),
which come from the owner-held offline copy
([`../08-auth-and-security/secrets.md`](../08-auth-and-security/secrets.md)).
The script restores into an empty `TARGET_DIR` and refuses a non-empty one.

**[DECIDED]** (2026-12-23, ADR-0047 §6) The pgBackRest script compares the
timeline of the backup with the highest one in the archive. When they differ,
it stops before it restores, lists the backups and asks; answer and run it
again:

- `BACKUP_SET=<label>`: a backup of the timeline the server went on with. The
  right answer whenever there is one before the point you want.
- `TIMELINE=<number>` of the server, from an older backup. The script checks
  that the archive holds the history file and the WAL segment of every change
  on the way, and starts nothing otherwise. When WAL before the change is missing,
  the replay never reaches the wanted timeline: the script stops the cluster and
  says so. If it cannot read the timeline any more, it says that and leaves the
  cluster running. WAL missing after the change ends the replay early: compare the
  position it prints.
- `TIMELINE=<number>` of the backup itself: the history before the change, or
  a server that never changed while a copy archived into the repository too.

With `time` or `lsn` and backups of several timelines or database versions it
needs `BACKUP_SET`. A lab test shows the wrong result of the engine alone and
the answers of the script
(`packages/backups/test/runbook-history.lab.test.ts`). A script filed before
this change does not ask: download it again.

**[DECIDED]** (verification campaign fix VC-059, 2026-11-02) The restic
(logical) script creates the roles before it restores a database: it applies
the snapshot's `globals*.sql` (`pg_dumpall --globals-only --no-role-passwords`)
to the new cluster first, since the dumps own objects by and grant to those
roles. A snapshot without one, or with more than one, stops the script
before anything is created, with a message that names the manual step
(dump the roles from the source or write the `CREATE ROLE` statements and
run again with `GLOBALS_FILE=<file>`); a globals file that creates
tablespaces stops it too (remove those lines), and so does one holding a psql
meta-command pg_dumpall does not write (any backslash outside the `\connect`,
`\restrict` and `\unrestrict` lines: psql would run `\!` on the host). Every
dump is read (`pg_restore --list`) before any cluster is created. When a `pg_restore` fails the
script stops the cluster and says it holds a partial restore: a
half-restored cluster never keeps running. The node dumps roles without
passwords (`--no-role-passwords`); set them before any client connects. A lab test restores a snapshot with a role
grant and checks the roles and the grant
(`packages/backups/test/runbook-restic.lab.test.ts`).

Download the runbook **before** an incident and keep it with the offline
key copy: during an incident ExponetDB may be the thing that is down. The
quarterly offline drill (C-35, [`restore.md` §6](../09-backups-and-restore/restore.md#6-drills))
runs this script with the Control Plane stopped and is recorded afterwards
with `exponetdb drill record-offline` (an attestation by a person; ExponetDB
cannot check it).

**Verification.** The consumer's probes pass against the copy; the migration
ledger head of the restored database matches the Control Store mirror up to
the recovery point (a newer mirror entry means a migration is lost with the recovery and
must be re-planned; never re-run automatically). After a switch the target's
health is green and a backup taken after it is verified.

**Follow-up.** A drill from the same repository within the next cadence;
the incident note with the data-loss window.
