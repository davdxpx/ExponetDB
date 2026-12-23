# ADR-0046: One database comes back beside the others: out of a temporary copy, into a new, empty database, loaded by a role that exists only for the run

| | |
|---|---|
| Status | **Proposed** (2026-12-23). Nothing is built (§8) |
| Date | 2026-12-23 |
| Builds on | [ADR-0038](./0038-restore-plans-drills-and-offline-runbooks.md) (nothing is restored in place, a person executes), [ADR-0037](./0037-durable-long-running-node-capabilities.md) (long runs), [ADR-0040](./0040-baselines-that-cover-bundles.md) (a baseline that covers bundles) |
| Related | [ADR-0047](./0047-switch-to-a-restored-copy.md) (takes **every** database back), [`restore.md`](../../09-backups-and-restore/restore.md), [`ledger.md` §4](../../04-migrations/ledger.md#4-lifecycle-of-the-exponetdb-schema-in-a-target) |

## Context

The usual accident is small: a table was emptied, a migration changed the wrong rows. The
server is fine, and so are its other databases. A physical backup restores the whole
server, so today the way is a complete copy that a person starts and reads by hand.

The files of one database cannot be put into a running server. The rows have to be read out
of a started copy and written again. Writing them is the dangerous part, because it
happens **inside the running server**, next to the databases in use.

## Decision

### 1. What it does, and what it does not

It makes a **new database** on the cluster the backup is of, with a name that is not in use,
and fills it with one database as it was at the chosen time. The database it came from, all
others and the applications stay as they are. A person then compares, or takes rows out.

It never writes into a database that exists, also not into an empty one, renames none and
moves no application. It does not merge rows. If the whole server has to go back, that is
ADR-0047.

### 2. Who, and what is said before

The operation `restore.database` is `critical`, for a person only, with approval, a fresh
sign-in and the new name typed. An assistant can prepare the plan and read its preview, as
for a recovery (`restore_plan`, [`restore.md` §8](../../09-backups-and-restore/restore.md#8-mcp-and-agents)).

The choice of the backup, the preview and their refusals are those of a recovery, for this one
database. The plan also says how much space the copy, the new database and its WAL need. That is
an estimate from the uncompressed size of the backup, and §7 is what protects the disk. How long the load takes is **not known**
until it was measured once.

### 3. The steps

| # | Step | If it ends here |
|---|---|---|
| 1 | Check: the name is free, the space is there, no other restore runs, a loading role could sign in (§4) | nothing happened |
| 2 | Restore a temporary copy that holds only this database (`--db-include`), to the chosen time. It starts without a network listener and does not archive, like a drill's | the copy is discarded |
| 3 | Read what the database holds, and decide by §5 whether all of it can come back | the copy is discarded; the answer names each object that stands in the way |
| 4 | Create the database from `template0`, with the encoding and the locale of the source. The superuser `postgres` owns it until step 7. The loading role may connect and create, but cannot pass that on, so nobody else gets in. Its `oid` is recorded before anything is written | the empty database is removed |
| 5 | Load: extensions first, then everything else (§4), then `ANALYZE` of each loaded table as the loading role. The rights on the schema `public` are set to those of the source; the loading role keeps `USAGE` there until step 7, to read | the unfinished database stays closed, and a person removes it or starts again (§7) |
| 6 | Compare with the copy (§6) | as 5 |
| 7 | End the loading role and check what it left (§4), give the database to its owner, discard the copy | as 5 when the role left something behind; otherwise repeated until done |

No data leaves the host, and none passes through the Control Plane: the output of
`pg_dump` from the copy is the input of `pg_restore`, both of the server's own major version.

### 4. The loading role exists only for the run

A dump holds code that its owner wrote. Functions in a `CHECK` constraint run for every
row that is loaded, with the rights of whoever loads. **Tried with PostgreSQL 16 and 18: a load
as superuser let such a function make another role a superuser.** So did
`--use-set-session-authorization`, because the function can reset it. In a load by a role
without rights the function got nothing.

It can still use what the loading role is and has. In trials it gave that role a password, with which
somebody else signed in over the network during the load. It left a function behind that runs with the role's
rights. When the role owned the new database, it also let others in and left a setting in the database. So these are rules:

1. **Every run creates a role of its own** and drops it at the end. It is no superuser, may not create
   roles or databases, and never owns the database. It is a member of the one role that owns the source's
   objects, and it has `BYPASSRLS`, without which a table with forced row security cannot be filled.
2. **It signs in only over the local socket**, as the agent's own system user (`peer`), so no password is
   used. Three lines allow that for the members of the empty group `exponetdb_loaders`: in `pg_hba.conf` one
   `local` line, and one that **rejects** the group on every network connection; in `pg_ident.conf` the mapping to the group, which
   PostgreSQL knows since 16. Both lines in `pg_hba.conf` stand before all others that would match.
   Step 1 tries both ways with a role it drops again and names a missing line; it changes neither file.
3. **It ends in this order:** no new sign-in; its sessions are ended, and none is left (a killed
   `pg_restore` leaves its session running in the server); its rights on the database and on `public` are taken away; the role is
   dropped; only then the database gets its owner. PostgreSQL refuses to drop a role on which anything depends, in any
   database. Then the run has failed, the database stays closed, and the answer names what was found.
4. **Before the owner gets it,** the database has no settings and only the rights the run gave it, and the owner role
   has the settings (for the whole server and in every database), the password and the memberships it had before the load. The function can act as
   the owner role, also on what that role owns elsewhere on the server. The owner's own code can do that every day, but
   code from a backup may be older than a repair. A difference in the role fails the run and is
   named; other databases are not searched, and the plan says so.
5. `pg_restore` runs as the agent's user, not as `postgres` and not as root, and never through
   `psql`.
6. A superuser does only this: create the role and end it; create the database and hand it over; create the
   extensions while the database is empty, with their schemas, which get the owner they have in the source and are left out of the load; set the rights on the schema `public`, where the owner may
   create during the load, and which are set from the list that step 3 checked, because `pg_restore` cannot set them here
   and does not report that. Extensions come from the packages installed on the host, by name, never from the text of the dump.
   After the load a superuser runs nothing that calls code in the new database.
7. What is read in the copy is read with a fixed `search_path` and full names, and without event
   triggers: the owner of a database can set its `search_path`, and a superuser would then read the
   owner's tables instead of the catalog. The copy's own roles are those of the backup, so it is read as its superuser; the
   new database is read as the loading role.
8. After a kill or a restart the agent ends the role of the last run by rule 3 before it does anything else. Until
   that is done no other run starts.

### 5. What comes back, and what stops it

| In the database | What happens |
|---|---|
| Schemas, tables, rows, sequences, functions, views, indexes, triggers, policies, large objects | comes back, with its owner. Materialized views are calculated again |
| Grants and default privileges that the owner gave | comes back |
| Extensions | created in the version the host has. The answer names a different version |
| Unlogged tables | come back **empty**: no backup holds their rows. They are named |
| `exponetdb` (identity and ledger, of `exponetdb_ledger_owner`) | is **not** loaded (below) |
| Settings and grants of the database itself | not set, listed for a person |
| Publications and subscriptions | not created, listed. A subscription would start to receive data |
| Objects of a superuser that belong to no extension, event triggers, rows that somebody added to a table of an extension, grants on objects of an extension | **stops at step 3**, by name |
| Grants that somebody else passed on, default privileges of another role | **stops at step 3**, by name |
| An object that needs the schema `exponetdb`, like a view on the ledger | **stops at step 3**, by name |
| More than one role that owns objects. `exponetdb_ledger_owner` and the built-in owner of `public` do not count | **stops at step 3**: code of the one could act as the other. Can be allowed later, one owner after the other |
| An owner that may create roles or databases, that is a superuser, or that is a member of a role with such rights or of a built-in role | **stops at step 3**: the code in the dump would have these rights too |
| An owner, or a role with a grant, that the server no longer has | **stops at step 3**, by name. ExponetDB creates no role from a backup |

What stops is decided from a list of what is **known to work**: a kind of object that the list does not
name stops too.

**Identity.** The marker in the backup names the target the database came from. With it, ExponetDB
could take the new database for the old one. So the schema stays out, the new database is no target, and
ExponetDB changes nothing in it. That is an exception to C-19, "a restored database carries its own history" ([`ledger.md` §4](../../04-migrations/ledger.md#4-lifecycle-of-the-exponetdb-schema-in-a-target)): that rule is for a target that goes on. The last migrations its ledger showed are in the result. Whoever wants to keep the database registers it as a new
target and gives it a baseline that covers them (ADR-0040).

**The tier stays.** ExponetDB records the server's `system_identifier`, the `oid` and the name together with the
tier of the source. A database that such a run made out of production can only be registered as
production, so that no assistant reads production data with the rights for test data
([`restore.md` §4](../../09-backups-and-restore/restore.md#4-clones-from-production-into-nonprod)). A person with a superuser can copy it
once more by hand; ExponetDB does not see that.

### 6. When it counts as brought back

Applied and verified are two answers, as everywhere. Verified means all of these:

- every table has as many rows in the new database as in the copy, unlogged ones excepted;
- every sequence has the same value;
- the definitions of both, written out by `pg_dump --schema-only`, are the same except for what §5
  leaves out and the loading role's own `USAGE`;
- the copy reached the chosen time (the check of every restore).

The same number of rows does not prove the same rows. That is said with the result.

### 7. The running server comes first

- The load writes the whole database into the WAL. That goes into the archive, to a second server, and
  into the next backups. The run watches the free space of the data and of `pg_wal` and stops by itself at
  a floor, like the drill does on the disk it shares.
- It loads with one connection and builds one index at a time.
- A second server that falls behind stops the load at a limit, before its slot fills the disk.
- An unfinished or unwanted database is removed by an operation of its own, `restore.database.discard`:
  a person only, only a database such a run created, found by its server, `oid` **and** name, only while it is no
  target and nobody is connected. It is the only way in which ExponetDB removes a database.

### 8. Pieces

| # | Piece | State |
|---|---|---|
| 1 | This decision | proposed |
| 2 | The host side with its lab: copy, read, create, load, compare, remove, each cut short at every point; the hostile function of §4 stays in it as a test. After ADR-0044's first step, which changes the same files | planned |
| 3 | Control Store and operation: plan, preview, record of the created database, tier rule, discard | planned |
| 4 | CLI, Web App, and `restore_plan` for one database | planned |
| 5 | The same load from a logical backup, which needs no copy | planned |

Until piece 3 the way is the one of today: a recovery into a copy, and a person reads it
([RB-08](../../12-operations/backup-runbooks.md#3-rb-08-recovery-from-backup)). Whoever loads a dump by hand should not do it as superuser.

## Consequences

- One empty group on every managed cluster, and three lines that a person or a planned change adds.
- The host needs room for the database twice, and its WAL, for the time of the run.
- A database with objects of a superuser does not come back this way. Its copy still can be read.
- The first load of an owner that does not fit the list of §5 ends at step 3, after the copy was restored:
  what a database holds is known only then. The live database is a hint the plan can check before.
- The new database costs backup space until somebody removes it. The finding for that belongs to piece 3.

## Alternatives considered

- **Load as superuser.** Brings everything back, also what §5 stops. It gives the author of any function in the
  backup the whole server, tried in §4.
- **Load into the existing database, or replace it.** Destroys the rows written since then and the
  only state to compare with.
- **Load on another server.** Safest for the running one. It needs that server, and rows then have to come
  back over the network. The steps are the same, so it can follow with ADR-0044.
- **Send the dump through the Control Plane.** It would hold customer data it has no need for.
- **Keep the copy running and read from it.** Enough for a few rows, and possible today by hand. It is no database
  that applications or a comparison inside the server can use, and it keeps the space of a whole copy.

## Evidence

Tried with real servers, with a script outside the repository; piece 2 brings it into the lab.

- PostgreSQL 16 with pgBackRest 2.50: `--db-include` together with a point in time. The copy had the seven rows
  committed before that time and the 5,000 of the backup, and not the deletion after it. The other database
  took no space worth naming and refused every connection.
- PostgreSQL 16 and 18: the three loads of §4. With 18 the dump came from the running server, not from a copy.
  Compared were the number of rows and the definitions, which were equal line by line; in a second trial with a smaller
  database also every row. Forced row security, a materialized view, a large object, grants and default privileges were
  among them. The setting of the database did not come along.
- PostgreSQL 16 and 18, the rules of §4, with an honest dump and one with a hostile function. During the hostile load the later owner could
  not connect, though the function tried to grant it; the sign-in over the network with the planted password was
  rejected; the sign-in over `peer` was refused for another system user. The database kept no setting. The role could
  not be dropped because of the function that was left, and the database stayed closed. The function did change settings of the owner role,
  and they differed from those noted before. `ANALYZE` of each table as the loading role gave no warning. After the honest load the role was gone and the database had its owner. The session of a killed client went on until it was ended.

Not tried: extensions in a schema of the owner with the fix of §4, the comparison of the owner's password and memberships, pgBackRest with 18 in this trial (2.50 does not support it), tablespaces, rows in
tables of an extension, partitions and foreign tables, a database of real size, a full disk, a second server that follows
meanwhile. Piece 2 answers them.

## Sources

- PostgreSQL 18, [pg_restore](https://www.postgresql.org/docs/18/app-pgrestore.html) and
  [pg_dump](https://www.postgresql.org/docs/18/app-pgdump.html)
- [pgBackRest command reference, restore](https://pgbackrest.org/command.html#command-restore): `--db-include`
