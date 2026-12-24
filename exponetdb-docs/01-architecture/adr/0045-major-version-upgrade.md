# ADR-0045: A new PostgreSQL major version is made from a copy: the old server is fenced, never upgraded, and the rehearsal is the same steps without the fence

| | |
|---|---|
| Status | **Accepted for development** (2026-12-22, decided under the owner's delegation). Built: the host-side steps and their lab (§9, piece 2). Nothing uses them yet |
| Date | 2026-12-22 |
| Builds on | [ADR-0043](./0043-second-server-and-switchover.md) (fence, epochs, copies beside a data directory), [ADR-0037](./0037-durable-long-running-node-capabilities.md) (supervised engine runs) |
| Related | [`upgrades.md` §4](../../12-operations/upgrades.md#4-postgresql-major-upgrades), [`registry.md` §3](../../02-control-plane/registry.md#3-changing-where-a-target-lives) |

## Context

PostgreSQL 17 is supported until November 2029. A new major version cannot read
the data directory of the old one, and a standby cannot follow a primary of
another major version. So the change is a move into a new cluster, and four
things follow from that whichever way is taken:

- the new cluster has another `system_identifier`, which the registry, the agent
  and the backup engine all use as the cluster's identity;
- no backup and no WAL of the old version restores into the new one;
- the second server has to be built again;
- from the first row written to the new server on, going back loses rows.

The person who starts it wants to know two things before: how long will writes
stop, and does it work with **this** database. Only a rehearsal on its own data
comes close to answering them.

This decision was checked with 17 to 18. Another pair of versions needs its own
run of the lab and its own look at the release notes.

## Decision

### 1. The ways compared

| | `pg_upgrade` on a copy | `pg_upgrade` on the server itself | Logical replication | Dump and restore |
|---|---|---|---|---|
| Writes stop for | as long as the schema takes to be read and written again: grows with the number of tables, not with the size | the same with `--link` or `--swap`; with `--copy` as long as copying takes | seconds | as long as dumping, loading and building every index takes |
| Point of no return | the new server is opened | `--link`: the new server starts; `--swap`: the files begin to move | the new server is opened | the new server is opened |
| Way back before it | open the old server again | `--link`: undo a rename; `--swap`: a restore | keep the old server | keep the old server |
| Way back after it | loses what was written since | the same, and only from a backup with `--link` and `--swap` | without loss, if a second replication runs backwards | loses what was written since |
| Space | once the data | almost none; with `--copy` once the data | once the data, and the WAL kept meanwhile | once the data |
| Not carried | content of unlogged tables, statistics of `CREATE STATISTICS`, the counters autovacuum goes by, logical slots | the same without the first; logical slots are carried from 17 on | table definitions and their changes, values of sequences (up to 18), large objects; tables without a key only slowly or not at all | the counters |

**`pg_upgrade --link` on a copy.** It has the short outage of the link mode, and
its great drawback, that the old cluster is gone, hits a copy that nobody needs.
In a trial (17.12 to 18.7, 4 cores, 1.1 GB, 3,000 tables, 9,000 indexes)
`pg_upgrade` took 14 s and the missing statistics 2 s.

**Logical replication** is what to take when the rehearsal shows an outage nobody
can accept. It is not built: a frozen schema for days, the sequences and the
tables without a key are each a way to lose data silently.

**Dump and restore** stays the way for a small database, and for one whose
encoding, locale or checksums are to change.

### 2. The copy

The host operator installs the new version and maps an **empty** instance of it in
the agent's configuration, as for a standby (ADR-0043 §7), with its
`postgresql.conf`, `pg_hba.conf` and certificates. The packages of the old version
have to be on that host too: `pg_upgrade` starts both. The instance may be on the
primary's host or on the second server's, where the old and the new data do not
share a disk.

The copy is a base backup, beside the data directory of the new instance and so
on the same file system. It runs on the **old** version, as a server that nobody
else reaches: a configuration of its own, a socket in a private directory, no
network address, no archiving, no logical replication workers. What `ALTER SYSTEM`
set on the primary comes along in the base backup and would win over that
configuration, so the file is emptied in the copy. Its preloaded
libraries are taken out **before** it is promoted: a job scheduler that is loaded
while it is a standby begins to run jobs at the promotion, a second time beside
the primary's. The new cluster needs some libraries loaded while `pg_upgrade`
runs (pgaudit refuses otherwise). Those are a fixed list, and no scheduler is on
it.

The copy has a slot of its own on the primary, named with its epoch
(ADR-0043 §7). A slot keeps WAL, so `max_slot_wal_keep_size` has to be set, and
the slot is dropped as soon as the copy stops following, and with everything that
ends the operation, also when the copy's host is lost.

### 3. The steps

| | Rehearsal | The real change |
|---|---|---|
| 1 | make the copy, let it catch up | the same |
| 2 | — | **fence the primary** (ADR-0043 §2). Writes stop, reads go on |
| 3 | stop following where it is, drop the slot | wait until the copy has everything up to the fence's end |
| 4 | promote the copy, count, stop it | the same, without counting the rows |
| 5 | `initdb` with the old cluster's settings, `pg_upgrade --link`, which makes all its checks before it changes anything | the same |
| 6 | start the new cluster in private, make the missing statistics, compare | the same, without counting the rows; write the new generation into the markers (§6) |
| 7 | write `standby.signal`, start it with the instance's **real** configuration, but without network and archiving | write `standby.signal`, put it into its place, let the service manager start it: **read-only** |
| 8 | report, remove everything | **open**: promote it |

`standby.signal` is in the directory before it takes its place. So the service
manager can start the new server at any time, after a reboot too, and it does not
accept a write. Opening is a promotion, with the epoch and the rules of
ADR-0043 §4. Before that, the new instance's configuration is checked like a
primary's before its fence (ADR-0043 §2): a recovery target would let the server
start read-only and fail at the opening. The first start with the real configuration, where a wrong
certificate or a missing library shows, comes before it.

The private server of step 6 runs with the real configuration's values for
`max_connections`, `max_worker_processes`, `max_wal_senders`,
`max_prepared_transactions` and `max_locks_per_transaction`: a standby refuses to
start with lower ones than the server before it had. The copy needs at least the
primary's. The new instance's `postgresql.conf` and `pg_hba.conf` have to lie
outside its data directory: a new cluster takes that place with files of its own.

In the rehearsal's step 7 clients on the same host can reach the server through
its socket and read from it. It listens on no network address.

The rehearsal is the same code. It adds the count of every table's rows on both
sides of `pg_upgrade`, on the copy. The real change compares databases, tables,
indexes, roles, extensions and the values of the sequences: counting rows would
make the outage grow with the size.

What the rehearsal does not show: how long the primary takes to stop, how long
clients take to connect again, and whether the application's own queries work and
stay fast on the new version. The plan says so beside the measured times.

A plan for the real change needs a rehearsal that passed within the last seven
days, for the same cluster and host, the same package and extension versions and
the same configuration of the new instance. A rehearsal that failed says why in
`pg_upgrade`'s own words, which are shown as text of the database and never
followed (principle 7).

### 4. Who may open what

| Where it stands | Old primary | New server | A reboot of either host | Giving up |
|---|---|---|---|---|
| no order to fence was sent | writes | does not exist | changes nothing | remove the copy, drop the slot |
| the order to fence was sent | **may be read-only** | does not exist | changes nothing | below |
| fenced, up to step 6 | read-only by its file | a private server that no service starts | the old one stays read-only | below |
| step 7 | read-only | read-only by its file | both stay read-only | below |
| the order to open was sent | read-only | **may be open** | the same | below, only if the new host answers "not opened" |
| open | read-only | writes | the same | not possible |

**Giving up** is ADR-0043 §5, with the new server in the place of the standby:

1. the host of the new version records durably that this epoch is given up and
   refuses to open from then on. Once the opening was asked for, a data directory
   that is missing or empty is no answer: its volume may not be mounted. If the new cluster is in its place, it stays
   there with `standby.signal`, until it is removed;
2. only when that host has confirmed that nothing was opened, the old primary is
   fenced in the same epoch, because the order to fence may never have arrived,
   and promoted in the next one. It goes on writing.

The opening is recorded before it is done, and a promotion can fail. Whoever asks
afterwards gets the answer from the server itself, as in ADR-0043 §5: PostgreSQL
removes `standby.signal` before it accepts a write. If the file is there after the
server was stopped, it was not opened, and the refusal is recorded. If it is gone,
the change can only go forward.

If the new host does not answer, no step releases the old primary. A person can,
as a forced takeover (ADR-0043 §6), and states that the new host is off.
Otherwise losing the new host at the wrong moment would leave an intact database
read-only. What §6 says about an old primary that comes back then holds for the
new server: it is marked as not fenced, its agent fences it first, and
[OD-103](../../00-product/open-decisions.md#od-103-an-old-primary-that-comes-back-after-a-forced-takeover)
decides what it does until then. Rows it had accepted are not on the released
primary.

From the start of step 5 on the copy belongs to its epoch: a change that was given
up needs a new copy. Within the epoch the step can be repeated wherever it ended.
Until the new cluster is started for itself, the linked files are as they were:
what was made of them is removed, the copy's control file gets its name back, and
the step begins again.

The numbers of copies only grow. Removing one records its number first, and from
then on every step for it that is still on its way is refused. None of them leaves a
file behind, and none starts a server. The base backup is a program and no step:
whoever starts it makes sure that it cannot begin after the removal.

After the opening there is only the way forward. The copy's own directory is
removed by the operation: its files are the new server's, under a second name, and
no server may ever start on it. The old server keeps its data until a person orders
its removal. It should be stopped soon: a client that still
reaches it reads old rows without an error. What was written to the new server
since can be carried over by hand, not by a step.

### 5. What is checked before

Refused, each finding named, in the plan and again right before the fence:

- a tablespace, a prepared transaction, a logical replication slot, a
  subscription, `archive_mode = always`: each needs a decision that this flow does
  not make;
- an **unlogged table** that a person did not accept to lose the content of.
  A standby holds none of it, and the fence empties it on the old primary too;
- an **index whose building failed**, until a person accepts that it is not there
  afterwards: `pg_upgrade` leaves it out. A unique index that was never finished is better noticed
  before;
- in the new instance's configuration: `archive_mode = always`, which would archive
  before the opening; a `restore_command`, because the old cluster's archive can
  hold a timeline that the new one takes for its own (it is set after the opening);
  a `data_directory` that is not the mapped one;
- an extension or a library that the new version does not have on that host;
- another processor architecture, or another version of the C library or ICU than
  the primary's: text would sort differently, and indexes on it, also unique
  ones, would be wrong without an error. The old and the new programs on one host
  can use two versions too, so the versions both see are compared again after
  `pg_upgrade`;
- not enough space: the data, what it grows by, the WAL kept for the copy, and on
  the primary's own disk a reserve for the primary;
- a copy that does not stream, is far behind, or whose slot lost WAL, and a
  second server that does not answer: writes would wait for them;
- a migration, a backup, a drill or a switchover in progress.

`pg_upgrade`'s own checks run on the copy in the rehearsal and find the rest, for
example columns of types that cannot be carried over, or an extension whose
library only loads when a server starts and is not on the list of §2. A database
with a job scheduler such as pg_cron was not tried.

The steps of §9, piece 2, look at the configuration and at the sorting themselves,
but in the real change only after the fence. The check before it comes with piece 3.

Said, without refusing:

- what `ALTER SYSTEM` set on the old primary, and files for full-text search:
  `pg_upgrade` carries neither, the operator does;
- the data checksums of the old cluster. PostgreSQL 18 turns them on by default
  and `pg_upgrade` needs both clusters to agree, so `initdb` gets the old
  cluster's setting. Turning them on is a change of its own;
- roles with MD5 passwords, which a later version will refuse;
- full-text and `pg_trgm` indexes in a database whose locale provider is not
  libc: PostgreSQL recommends to build them again after the change to 18;
- extensions that have a newer version. They are updated by a plan of their own
  afterwards ([`upgrades.md` §5](../../12-operations/upgrades.md#5-extension-upgrades-pgvector)).

The base backup and the counting put load on the primary's disk or the host. Both
have a limit that the plan names.

### 6. The registry and the migrations

The cluster stays the same record: its targets, tiers, grants and history. Each
target's generation goes up by one, in this order:

1. the marker in the **new** cluster, in private, before it is in its place;
2. the registry, in one transaction with the new `system_identifier`, version and
   endpoints, only after the opening is confirmed.

Giving up in between leaves the registry and the old primary's marker as they
are. Between the opening and the second step ExponetDB refuses its own writes to
the target; applications are not affected. Afterwards every older plan is
`PLAN_STALE`. The old marker cannot be set to `decommissioning`
([`registry.md` §3](../../02-control-plane/registry.md#3-changing-where-a-target-lives)),
because the old server is read-only; its older generation refuses the writes
instead.

The migration ledger is in the database and moves with it. Schema fingerprints
name the major version (`fp1:<major>:…`) and cannot be compared across it, so the
operation takes a new baseline when it verifies.

**Staging first**, where staging is a cluster of its own. In between, a migration
that passed on staging was not tried on production's version. **[PLANNED]** That
evidence then does not count for production, so migrations of production wait,
except for break-glass. Where both share a cluster they change together, and the
rehearsal is the only trial: the plan says that.

### 7. The backups

- PostgreSQL archives its last WAL while it stops for the fence. A segment that
  still waits then is not archived any more, so the operation looks for one. If
  there is one, the archive does not reach the end of the old history, and the
  person decides whether to go on or to give up.
- The repository is not touched until the new server is open. Giving up then has
  nothing to undo there. pgBackRest's guide runs `stanza-upgrade` before the new
  cluster starts. Here it comes right after the opening, and until then archiving
  fails and WAL waits on the new server's disk.
- Then a **full** backup. An incremental one has nothing to build on.
- Until that full backup is there and listed, the cluster is **not protected**:
  the old backups restore the old version, up to the fence. It is shown as that,
  and it raises the alarm for a missing backup. The plan says how long the last
  full backup took. There is no way to take it before the opening: the repository
  would then belong to the new version, and giving up would leave the old primary
  without an archive.
- Old backups stay restorable, on the old version only. Its packages stay on the
  restore host until the last of them has expired.

After the opening, `vacuumdb --analyze-only` renews the counters autovacuum goes
by.

### 8. The second server

It holds the old version and could still be promoted. So it takes part in the
epoch: it is held (ADR-0043 §5) before the opening. If it does not answer then, a
person decides whether to give up or to state that it is off. When the change is given up,
it follows the released primary again.

After the opening it cannot follow. It is built again with the steps of
ADR-0043 §7, for which its host needs the new packages. Until then there is no
second server, and it is shown so. If the new version was made on its host, the
old primary's host gets the new standby, once there is room.

The shortcut with `rsync` in `pg_upgrade`'s documentation is not used: it needs a
file transport between the hosts that the agent does not have, and both servers
stopped at the same position.

### 9. Pieces

| # | Piece | State |
|---|---|---|
| 1 | This decision | built |
| 2 | The host-side steps and their lab: rehearsal, change, giving up, each cut short at every point (`agent/node/internal/replica/major.go`) | built |
| 3 | Capabilities, the pre-check, and supervised runs, of which only one at a time works on a copy, also when its agent ended | planned |
| 4 | Operations and plans: the rehearsal, the change; registry, baseline, backups | planned |
| 5 | Web App and CLI; the runbook for real servers | planned |

Pieces 3 to 5 come after pieces 4b and 5 of ADR-0043, whose capabilities they
use.

## Consequences

- The larger part of the outage is measured before, from the same data on the same
  host.
- The old server is changed by the fence only. That empties its unlogged tables.
- The host needs once more the space of the data, for a rehearsal too.
- A cluster with logical replication, tablespaces or prepared transactions is
  refused. That is a limit of this flow, not of PostgreSQL.

## Alternatives considered

- **`pg_upgrade` in the primary's own data directory.** No extra space, but the
  only data directory is the one that is changed, and going back is a restore.
- **`--clone` or `--copy-file-range`.** They leave the old cluster intact and are
  fast, but only on some file systems (XFS with reflinks, Btrfs). On a copy they
  gain nothing.
- **`--swap`.** Faster than `--link` with very many tables. To be looked at again
  when a rehearsal shows that the files are what takes the time.
- **Upgrade the standby and let the primary go on.** The changes made meanwhile
  can then only come by logical replication, with its limits (§1).

## Evidence

The lab of ADR-0043 has a second part (`lab_major_pglab_test.go`, build tag
`pglab`). It takes a pair of real PostgreSQL 16 or 17 servers to a new PostgreSQL
18 server while clients write to **all three** the whole time, with the same lost,
late and repeated orders, cut lines and crashes, and with failures of the new
server's host. At random it rehearses before, and gives the change up. After every
attempt exactly one of the three accepts writes, also after a restart of all, and
it has every row that was confirmed.

On 2026-12-23 a run of 60 changes (seed 1797990859888546802) passed: 38 rehearsals,
77 changes given up and then made again, 171 failures of the new host, and none of
about 267,000 confirmed rows lost. It ran without the right to trace other
processes, which the packaged helper does not have either. Once the old
standby did not start any more after a change was given up, which is PostgreSQL's
own doing (ADR-0043 §7), and the lab built it again; more than a few would fail
the run. CI
makes four changes and the directed tests.

Directed tests end the conversion and the placing at each of more than a hundred
points, around every written file and every program that runs, and once more by time
in the middle of `pg_upgrade`. Each time the step is repeated. As soon as the new
cluster is in its place, its service starts it after each end, and nothing accepts
a write before the opening. Others cover the refusals of these steps, a sequence
and rows that are missing afterwards, a real configuration that does not start, a
process number that belongs to another server after the host failed, and late
orders after giving up.

The lab was checked against 36 broken versions of the steps, and fails with each of
them. Among them: no `standby.signal`, the copy of another epoch, a comparison that
finds nothing, the control file left renamed, no check of the collations.

**Not proven**: two machines, a service manager, a loss of power, archiving, two
versions of the sorting library on one host (all versions here use the same one;
the test changes the new cluster's catalog instead), and how long a real
database takes. The lab's databases are small.

## Sources

PostgreSQL 18 documentation:
[pg_upgrade](https://www.postgresql.org/docs/18/pgupgrade.html),
[release notes](https://www.postgresql.org/docs/18/release-18.html),
[restrictions of logical replication](https://www.postgresql.org/docs/18/logical-replication-restrictions.html);
pgBackRest [user guide](https://pgbackrest.org/user-guide.html#upgrade-stanza),
read on 2026-12-22.
