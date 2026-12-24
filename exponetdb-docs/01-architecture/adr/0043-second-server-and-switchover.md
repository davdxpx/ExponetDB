# ADR-0043: A second server follows the primary and takes over by hand: the old primary is fenced inside PostgreSQL, and every step carries an epoch

| | |
|---|---|
| Status | **Accepted for development** (OD-12, 2026-12-22: option (b), decided under the owner's delegation). Built: the host-side steps and their lab, reading the replication state, and the members of a cluster (§8, pieces 1, 2a, 2b, 3 and 4a), and the records piece 4b writes. Not built: everything else in §8 |
| Date | 2026-12-22 |
| Builds on | [ADR-0014](./0014-node-agent-outbound-mtls.md) (outbound agent, no shell), [ADR-0024](./0024-node-trust-model.md) (signed jobs, sealed values), [ADR-0037](./0037-durable-long-running-node-capabilities.md) (supervised engine runs) |
| Related | OD-12, [OD-103](../../00-product/open-decisions.md#od-103-an-old-primary-that-comes-back-after-a-forced-takeover), [`registry.md` §3](../../02-control-plane/registry.md#3-changing-where-a-target-lives) |

## Context

A managed cluster is one PostgreSQL server. When its host is lost, the way
back is a restore, which takes as long as the database is large and loses what
was not archived. A second server that follows by physical streaming
replication shortens both.

The dangerous part is not the copy but the switch. Two servers that accept
writes at the same time produce two histories, and one of them must be thrown
away. Three facts of ExponetDB make the usual answers unfit:

- The Control Plane is not in the data path and may be gone. No rule may
  depend on it being there at the moment something restarts.
- An order to a host can be lost, its answer can be lost, and it can arrive
  late: a signed job stays valid for minutes. "No answer" therefore never
  means "did not happen", and "asked again" may mean "happens twice".
- systemd starts PostgreSQL again after a reboot, without asking anyone, and
  after a crash if the unit says so. Neither may be relied on or ruled out.

## Decision

### 1. One cluster, several members

A standby has the same `system_identifier` as its primary, and the registry
allows one live cluster per identifier. That stays: the **cluster** is the
logical thing that targets are placed on, and it gets **members**, one per
server, each with its node, its endpoints and its slot name. Exactly one
member is the primary. A switchover changes which one, not the cluster, its
targets, their placements or their generation: the identity marker is part of
the data and is on both servers.

Replication is asynchronous. A standby that is down or slow never holds up
writes; the price is that a forced takeover (§6) can lose the last moments,
which the plan states in bytes and seconds. A switchover by hand loses
nothing, except the content of **unlogged** tables: a standby has none of it,
and the fence empties them on the old primary too. The pre-check names them.

**Members in the Control Store** (piece 3, built;
[`registry.md` §4.6](../../02-control-plane/registry.md#46-the-members-of-a-cluster)).

- **The primary is the cluster's server.** `registry.clusters.server_id` names it
  as today. The new table `registry.cluster_members` holds the other servers
  only. So there is exactly one primary by construction, every existing cluster is
  valid without a change, and every existing job goes to the primary as before. A
  switchover (piece 5) exchanges the two in one transaction.
- **A row** is the cluster, the server, when and by which operation it was added
  and removed, and nothing observed. Role, lag and slot are read, not stored
  here: a stored copy would be believed after it stopped being true. A removed
  row stays as history. A cluster has one member at a time for now (§7).
- **Added by a plan** (`registry.cluster.member.add`) on an active cluster that the
  node agent manages. The other server is active, has a live node of its own, and
  that node reports the cluster's system identifier exactly once. The database
  checks this again when the row is written, with the server and node locked, as
  an adoption does. The same identifier proves a common origin, not that the
  server follows: a copied data directory passes too. So the member is shown as
  "not checked" until its own node was asked, and then as what that node said:
  streaming or not, and when. That a server streams does not say from which one.
- **The tier of a member's server is at least that of the cluster.** It holds the
  same data. Without this rule, a server with a copy of production data and no
  cluster of its own would count as nonprod for every node operation. Adding a
  member to a production cluster needs production authority and a person's
  approval, as every production change does.
- **Only reads go to a member.** The node mapping takes a member's node for
  `replication.inspect@1` and nothing else, until pieces 4b and 5 add their own
  steps. Today it refuses every node but the primary's, so a standby can only be
  inspected once it is a member.
- **Removing** (`registry.cluster.member.remove`) changes the record, not the
  server. A server with a live membership cannot be retired, and a cluster
  with one cannot either. Once a standby has a replication slot on the primary
  (piece 4b), the slot goes first, because a forgotten one fills the primary's disk.

**Three statements that look alike, each with one place** (ADR-0044, a restore drill on another machine, needs
the second and the third):

| Statement | Place | Who writes it | What it allows |
|---|---|---|---|
| This server holds a live copy of this cluster | `registry.cluster_members` | the Control Plane, by a plan | reads, and later the steps of a standby |
| This host lets itself be used for that cluster, as a standby or for drills | the host's own root-owned file (`foreign-clusters.json`) | the host's operator, never the Control Plane | what the root helper accepts |
| Drills of this cluster run on that node | the cluster's backup policy (`drillNodeId`) | the Control Plane, by the policy's plan | nothing but drills |

A member is not a drill machine by itself, and a drill machine is not a member: it
holds a copy for the length of a drill only. One machine cannot be both yet: a member is refused as
drill machine (`drill_node_holds_cluster`) until ADR-0044 §4 is built. Then the policy
names its node and the role is read from the membership, not written a second
time. The tier of a server counts all three reasons to hold a cluster's data (its
own cluster, a membership and a drill policy). Two places judge it:
`server-tier.ts` in `packages/registry` for what is shown and authorized, and
`nodePolicySubject` in `packages/nodes` for the policy of a node-wide change, which
keeps an unknown tier apart. Both read memberships from the view
`registry.server_clusters` and drill policies from `backups.policies`; a further reason
has to be added to both.

### 2. The fence is PostgreSQL's own: `standby.signal`

A server whose data directory holds `standby.signal` starts as a standby and
refuses every write, whoever starts it and however. **Fencing** a primary is:

1. check the server's configuration (below) and empty the connection to an
   upstream (no effect on a primary);
2. stop the server (a fast shutdown, which first sends the last WAL to a
   connected standby). If it did not end with a clean shutdown, let it recover
   as the primary it still is, and stop it again;
3. write `standby.signal` durably and start the server. It is now a read-only
   server without a primary;
4. wait until it has replayed all WAL it has, and report where its history
   ends: system identifier, timeline, position.

The signal is written after the clean stop, not before: a server that crashed
with a transaction of many subtransactions open and then started as a standby
without a primary would wait for that transaction's end for ever.

A crash or a reboot between any two of these steps leaves a server that is
either still the only primary or already read-only, because nobody is promoted
before step 4 has answered. Because the fenced server
runs, a standby that had lost the connection fetches the missing WAL from it.

One thing ends the read-only state from inside: a **recovery target**
(`recovery_target_time` and its siblings), which a restore to a point in time
leaves in the configuration. With one, a standby ends its recovery by itself.
So before a fence, a promotion and a follow, the step reads the loaded settings
and the files the next start will read, and refuses, with nothing changed:

- a recovery target;
- `primary_conninfo`, `primary_slot_name` or `recovery_target_timeline` set
  anywhere but in ExponetDB's own file (`postgresql.auto.conf` would win);
- the same three given on the server's command line, or a server that does not
  read ExponetDB's file at all;
- `hot_standby` off;
- a line PostgreSQL refuses, or a setting that waits for a restart: the start
  could fail, or change more than the plan said.

A primary beside the history of a later timeline is refused too: its own
promotion was cut short and has to be repeated first (§3).

Before one of these steps starts a server that holds the signal, it reads the
recovery targets without the server (`postgres -C`), and does not start one that has any: it
could reach its target before anybody asks it. The fenced server is checked
again before its end is reported. A recovery target written after a step, by a
person or another tool, is not caught until the next one.

A lock of our own (a masked unit, a changed `pg_hba.conf`, a role without
`LOGIN`) was rejected: each can be undone by an ordinary restart, by a person
or by another tool, and each leaves some way to write.

### 3. The gate and the point of no return

The standby is promoted only when it has replayed at least up to the fenced
primary's end, on the same timeline and system identifier. Until then the
answer is "behind", with both positions, and nothing has changed.

The slot the old primary will read through is created on the standby **before**
the promotion. Created afterwards, the new primary could already have removed
WAL the old one still needs.

An order with the end of an earlier switchover must not promote a standby that
follows somebody since: that primary writes. PostgreSQL cannot say it in every
case. After a crash a standby answers while WAL of the later timeline still waits
to be replayed, its control file can name the earlier timeline, and its receiver
names the one it asks for before the primary has agreed. So the epoch file (§4)
also keeps the latest timeline the member belongs to: Follow writes it before it
connects to the new primary, Fence when it reports its end. Promote refuses an
end on an earlier timeline before it touches the server. A standby gets to a new
timeline only through Follow: Hold empties ExponetDB's own connection file (§5).
A connection that somebody set elsewhere (`ALTER SYSTEM`, the command line)
still works after Hold; Promote refuses such a server.

The Control Plane never uses an end again once the server that reported it was
released or somebody was promoted from it. A standby that has heard nothing of
all that cannot know, and only this rule stops such an order.

If PostgreSQL crashes inside the promotion, it can come back as a primary that
still writes on the old timeline, beside files of the timeline that never
began. The old primary is fenced, so there is still only one writer. A repeated
promotion finds this state, takes the server back into recovery on its own
timeline and promotes it again; what was written meanwhile stays. Before that
server goes back into recovery its record says "promoted a second time". From
then on Hold answers "promoted" whatever state the server is in, because the
fenced server never had those writes.

**The promotion is the point of no return.** Before it, a switchover can be
given up (§5). After it, the only way back is another switchover.

### 4. Every step carries an epoch

Each switchover has a number, the **epoch**, that only grows. Before a member
acts it writes the epoch, its part and its latest timeline (§3) durably to a
file outside the data directory (a copy of the data never carries it along),
and it refuses a step of a lower epoch. Within one epoch a member has one part:
the primary is fenced and then follows, the standby is promoted, or it is held
and then follows, or a server is built from a copy (§7) and then follows.

**[DECIDED]** (2026-12-24) The Control Store hands the numbers out
(`registry.cluster_epochs`): the next one of the cluster, one per operation, kept for
ever. After a restore of the Control Store its records can be behind what the hosts wrote
down, and a host would refuse every step, or take a new one for the repetition of an old one.
So an operation first asks both hosts for the epoch they recorded and takes one above it.
A jump of more than a million is refused: a host that names an absurd number must not use
up the numbers that follow.

So a step may be repeated without harm, and a step that arrives late, after
the switchover went on or was given up, does nothing. A damaged epoch file
refuses every step.

A step may also end between stopping and starting a server. Its repetition
starts the server again, but only one that comes up as a standby, one whose
fence had begun and had not yet written the signal, or one whose own promotion may be unfinished. Any other stopped
server may be a primary, and no step starts it: also not a standby that became
a primary though no step asked for it. A person then decides which of the two
servers goes on. A repeated Follow restarts a
standby that streams neither on the new timeline nor on its way there: an attempt that broke off can
leave it looking for a timeline that never began.

The epoch file is read strictly. Under
[ADR-0042 §6](./0042-agent-updates-through-exponetdb.md#6-what-has-to-hold-so-that-the-return-works)
it is a state format: a new part or field needs a new format version, read by
one release and written only by the next. That holds from the first release
that has a capability which writes it; until then the format is still `v1`.

### 5. Giving up

A switchover is given up in three steps, in this order:

1. **Hold** the standby in a new epoch. It refuses the earlier promotion from
   then on, follows nobody until step 3 is done and Follow comes, and a server
   with `standby.signal` is always restarted: PostgreSQL forgets a promotion
   somebody asked for, and a setting that only the running server still had.
   The slot made for the old primary is dropped. A standby that does not accept
   connections within 10 s after that is held too, and reported as down (its
   slot goes when it can be reached again): with `standby.signal` still there
   it was never promoted, because PostgreSQL removes that file first. A server
   in recovery without that file is about to be a primary: Hold waits for the
   end of its promotion and never calls it held. If it turns out to have been
   promoted, giving up is no longer possible, and the switchover goes forward
   with Promote in a later epoch.
2. Fence the old primary in the same epoch (it may never have been). If the old
   primary was itself held since its fence, because the direction changed before
   any promotion, there is nothing to fence: Fence refuses it, and the end that
   its last fence reported still holds.
3. Promote the old primary in the next epoch. It continues on a new timeline,
   and the standby follows it.

A held standby gets no more WAL until Follow. If it did not have the old
primary's last WAL, a later Promote of it answers "behind" however often it is
repeated: either it has the end already, or the old primary is released. A
standby that was held as down can wait, before it accepts connections, for the
end of a transaction with more than 64 subtransactions. Follow gives it the
connection it needs for that (§7). Hold also
gives no answer when it cannot write the connection file (a full disk, for
example); the old primary stays fenced until Hold was repeated.

A standby with a recovery target is not held, because it could end its recovery
after the old primary was released. Hold answers with the setting's name, and
the old primary stays fenced. The way on: remove the setting on the standby and
repeat Hold in the same epoch; until then it stays off.

Configuration files that cannot be read to their end (a bad line, a missing
included file) may hide such a setting: PostgreSQL then says nothing about the
files after that place. Hold leaves the standby off and reports it
as **unchecked**, also when the files could not be read for another reason. The
old primary is released only after the files were corrected and Hold was
repeated. Any other fault in the standby's configuration does not keep the old
primary from being released. If the standby's machine is lost and Hold gets no
answer at all, releasing the old primary is a forced takeover (§6), for a person
only.

The Control Plane starts step 3 only with the node-signed answer of step 1 that
says neither "promoted" nor "unchecked", and only if the held standby's position,
where it is known, is not past the end reported in step 2.

### 6. A forced takeover when the old primary is gone

Nothing can fence a server that does not answer. A takeover is then a separate
operation, for a person only, never retried and never automatic:

- the plan shows the last position known of the old primary and the position
  of the standby, and so what may be lost;
- the person states that the old server is switched off, and how they know;
- the member is marked as not fenced until its agent has fenced it;
- that fence writes the signal at once. It does not let an unclean server
  recover as a primary first (§2 step 2), because another primary exists by then
  and this server is built again anyway;
- before any other order reaches the old member, or a member that is built
  again, its record moves to the takeover's epoch and to a part that is not
  "promote", "repromote", "hold-asked" or "fence": those let Promote, Hold or
  Fence start a stopped server without the signal (§4). The fence above is a step
  of its own for that reason: today's Fence starts no such server;
- when it comes back it holds WAL the new primary never had. It is not made to
  follow; it is built again (§7).

What an old primary does that starts again by itself, before its agent has
heard of the takeover, is [OD-103](../../00-product/open-decisions.md#od-103-an-old-primary-that-comes-back-after-a-forced-takeover).

### 7. Creating, checking and rebuilding a standby

- The host operator maps an **empty** instance for the standby in the agent's
  configuration, as for every instance. The server's configuration lies outside
  the data directory, and the data directory is not a mount point itself: it is
  exchanged by a rename.
- Creating and rebuilding are the same steps, in an epoch of their own. The base
  backup is written beside the data directory while a standby that is there
  goes on. Only a complete one on which no server ran takes the place
  (`Place`). `standby.signal` is in it before that, and a file that names the
  epoch, by which a repeated step knows what was placed.
- The place has to be empty or hold a standby of the same cluster. Refused are:
  a server without the signal, or whose control file says that it ran as a
  primary; one whose last step was a fence and whose timeline is still the
  source's; one with a promotion that was asked for and not settled; and
  another cluster.
- The two directories swap their names in one step (`renameat2` with
  `RENAME_EXCHANGE`), so the data directory is never missing. A file system that
  cannot do that refuses, and the old standby goes on. `Place` finishes when it is
  repeated, wherever it ended, until Follow began: from then on it is superseded.
- The new server turns to the primary from its first start: a copy taken beside a
  transaction with many subtransactions accepts connections only after it got the
  WAL of that transaction's end. Until then `Place` waits, and is repeated.
  Follow gives a standby that does not answer the connection for the same reason,
  before it can compare the histories. It does so only for a server whose last
  step was no fence and no promotion. If somebody starts such a server by hand
  between the stop and the new connection file, it has to be restarted by hand.
- Two servers that were each promoted by hand can give one number to two
  timelines, and PostgreSQL does not notice. So Follow also compares how both
  servers came to the timeline. Two promotions by hand at the very same position
  cannot be told apart that way: after promotions by hand the standby is rebuilt.
- A data directory that is a mount point, or has one below it, is refused.
- The agent never overwrites or deletes a data directory in that step. The
  replaced one is kept, and the host needs room for both. It can hold the last
  rows the primary confirmed. So the separate step that removes it
  (`DiscardReplaced`) gets the primary's position, read after `Place`, and waits
  until the new standby has replayed everything up to it, or was promoted.
- It can also hold rows the primary never had: an old primary that wrote on after
  a takeover. No step can tell that for certain, so nothing removes a replaced
  directory by itself: a person orders it, and the plan of piece 4b says what may
  be lost.
- The copy gets a slot of its own from the start. A standby that is replaced
  keeps the slot it reads through, and that slot is dropped afterwards
  (`DropSlot`). A slot's name carries the epoch and is never used again: a late
  drop then never meets a slot in use. An order to create a slot, or a repeated
  Promote, that arrives after a drop of its epoch or a later one creates none.
- What `ALTER SYSTEM` set on the primary comes along with the copy. A recovery
  target, an upstream connection or `hot_standby` there is refused before the copy
  is made. The
  settings a standby needs (below) are for the pre-check of piece 4b.
- A `pg_wal` that is a link on the standby becomes a plain directory: the link's
  target stays on its disk and is the operator's to remove.
- A primary with tablespaces of its own is refused: their directories lie at
  paths of the primary's host.
- A standby can break by itself. The lab saw it once on PostgreSQL 18: a standby
  crashed right after it began to stream a new timeline, and then refused every
  start ("according to history file, WAL location … belongs to timeline 7, but
  previous recovered WAL file came from timeline 8"). The primary has
  everything, so the answer is a rebuild and not a repair of its WAL files. The
  finding names the standby as not starting.
- The base backup (`pg_basebackup`) is a supervised engine run (ADR-0037) with
  fixed arguments.
- The standby logs in with its own role, which can only replicate. The worker
  generates the password when it dispatches the jobs, seals it for the
  standby's host and the SCRAM verifier for the primary's, and keeps neither.
  The connection verifies the server certificate (`verify-full`).
- **[DECIDED]** (2026-12-24) A cluster has **one standby for now**; a second member is
  refused (`cluster_has_member`). All standbys would share the one login role, and building
  one renews its password: the other would lose its access at its next connection. The way
  to several is a role of its own for each standby, named in the member's record, created
  with its slot and dropped with it. Then the refusal goes, in the plan and in the guard.
- The server becomes a member **before** anything is copied (state `building`), so it
  counts as production from the first byte. It is `active` after its copy
  succeeded and the server follows, or when a rebuild failed and the host found the old standby
  still running. A failed attempt keeps the membership until the
  host confirms that no copy is left.
- The first checkpoint of the copy is spread, not immediate: an immediate one is a burst on
  the primary's disk. The copy starts some minutes later for it.
- A copy whose slot lost its WAL (`max_slot_wal_keep_size` was reached) is worthless. The
  worker reads the slot on the primary with every status of the copy and ends the run at once
  with that reason (`STANDBY_SLOT_LOST`), not when the standby fails to follow.
- Removing takes two plans. **Stop** stops the server, drops its slot and locks the role; the
  data stays, and the server stays a member (`stopped`) and production. There is no slot any
  more after it: who wants the standby back builds it again, and the plan says so before.
  **Erase** deletes the data later and ends the membership; there is no way back from it.
  Both are in `packages/nodes/src/standby-removal.ts`: no interface offers them yet.
- Neither touches a server that is or could be a primary. The plan and, right before the step, the
  worker ask both hosts. They refuse unless the registered primary says that it is one with a settled
  timeline, and the standby's host names no server without the standby's signal, no last step that was
  a promotion or a fence and no later timeline. An erasure also needs a stopped server on exactly the
  primary's timeline, because after a restore of the primary to an earlier point the standby has the rows
  written after it, and a host that knows the last step on record and none beyond it. The host checks
  again by itself. When the primary does not answer, nothing is erased: the standby could be the last copy.
- A rebuild writes the new epoch and timeline down on the host before it exchanges the directories. While
  its last `standby.place@1` is not proven to have succeeded, or steps ran that a restored Control Store
  forgot, nobody can tell which data lies in the place, and nothing is erased. A stop writes its own epoch
  over the host's, so what the host answered right before each stop is judged too. Building the standby
  again is the way out, because it keeps the old data beside the new one.
- `standby.check@1` reads the timeline and the end of the last WAL record from the data directory itself,
  and `standby.source.check@1` says how far the primary has written. An erasure is refused when the host
  cannot tell its position, when the timelines differ, or when the standby is ahead of the primary: then the
  primary was put back to an earlier state, for example from a snapshot of its machine.
- **[OPEN]** A primary that was put back on the same timeline and has written past the standby's position
  since is not recognized: positions say how much was written, not what. The plan says that it is not checked.
  Comparing the WAL itself would tell: a checksum over the bytes from the standby's last checkpoint
  record to its end, on both servers. A history that parted before that record has another one, because it
  carries its own time and transaction counters; one that parted later differs in the bytes after it.
  The primary does not surely keep these bytes: the slot holds WAL only from what the standby confirmed,
  which is close to its end. The stop would have to compare them after the server is down and before the
  slot is dropped, and bytes that are gone would mean "not known". No capability does that yet.
- A stop whose slot could not be dropped, or an erasure that left a directory, changes no record: the
  server stays a member, and a second plan finishes it. When the node of the standby's server was
  revoked or decommissioned, a stop drops the slot and locks the role alone. Its plan says that nobody
  can prove that the server is down, and the operation ends applied but not verified; the membership then ends by record ([`registry.md` §4.7](../../02-control-plane/registry.md#47-the-records-of-building-a-standby)).
  A node that only does not answer refuses the stop.
- **The pre-check** (`packages/nodes/src/standby-check.ts`) judges the last answers of both servers
  (`standby.source.check@1`, `standby.check@1`, at most ten minutes old, for exactly this primary
  address and this standby address) and names every reason at once, with the server to change it on.
  It refuses among others: a `pg_hba.conf` that does not let the standby in over TLS with a password,
  a place that holds anything but nothing or, for a rebuild, a standby, a server whose last step
  was a promotion or an open fence, another architecture, an older PostgreSQL, lower settings of the
  list below, missing extensions or preloaded libraries, and too little space. Not seen by it: an
  address that is translated on the way (NAT), because the primary sees another one then.
- **The space.** On the primary, WAL can grow to `max_slot_wal_keep_size` plus `max_wal_size` when the
  standby is gone, because PostgreSQL enforces the limit at a checkpoint only. On the standby, the
  copy keeps all WAL that is written while it runs, and no setting limits that: the pre-check
  estimates it from what the primary writes on average, twice, and the run ends before the reserve
  is used up. **[PLANNED]** The factors and the smallest `max_slot_wal_keep_size` (1 GiB) are
  proposals until piece 4b-10 measures them.
- What `ALTER SYSTEM` set on the primary comes along and beats the standby's own files. So the
  settings are compared as they will be, and names that belong to the primary's host (`port`,
  `listen_addresses`, the paths of files) are refused there.
- **[DECIDED]** (2026-12-24) The hosts must have the same versions of the C library and of ICU:
  PostgreSQL's indexes on text are sorted by them, and under another version a standby can miss
  rows without an error.
- **[PLANNED]** The access rule for the standby is a line of the operator's in `pg_hba.conf`, which
  the pre-check spells out. `postgres.hba.apply@2` cannot write it: it quotes every name except
  `all`, and a quoted `"replication"` is a database of that name.
- Extensions are read from the system catalogs only, as the observer. No table and no function of an
  application is touched.
- Every standby reads through its own slot. The slot is dropped when its owner
  becomes a standby itself. `max_slot_wal_keep_size` must be set: a dead
  standby must never fill the primary's disk.
- Lag is shown in bytes and in seconds, with the source and time of the
  reading. A standby that is not streaming, or whose lag is unknown, is a
  finding, never "0".
- "Checked" means compared, not only connected: same system identifier and
  timeline, replay advancing, and the settings a standby needs
  (`max_connections`, `max_worker_processes`, `max_wal_senders`,
  `max_prepared_transactions` and `max_locks_per_transaction` at least as on
  the primary). **[DECIDED]** (2026-12-24) The comparison uses the last answers of both
  servers and nothing else ([`registry.md` §4.6](../../02-control-plane/registry.md#46-the-members-of-a-cluster),
  "Side by side"). It is a statement about the time of those answers.

"Follows" is reported only when the server streams from the new primary, on
its timeline and through its slot, over a connection made by this very step that
holds and has brought an answer, and has replayed something the new primary wrote after the promotion. A
repeated Follow makes a new connection too. Whether a server can follow is
decided from the new primary's whole timeline history: one that missed a
promotion still follows, one that wrote past the end of its timeline does not
and is built again. A slot that lost its WAL is replaced.

The pre-check of a switchover refuses, among others: a standby that is not
streaming or far behind, WAL archiving that would not work on the new primary,
WAL that still waits to be archived, a running base backup, settings of the
list above that are too small, and everything the configuration check of §2
refuses, on both servers, so that the operator learns it before the shutdown. A
stalled connection would hold the shutdown until `wal_sender_timeout` (60 s by
default); checking first keeps that pause out of the switchover.

**Backups across a switchover.** The primary archives and is backed up. After
a switchover that is the new primary, into the same repository, and the old one
stops. The cluster's protection reads "unproven" until the new primary's
archiving has been seen to work. Pieces 4 and 5 build this.

### 8. Pieces

Each can be merged by itself.

| # | Piece | State |
|---|---|---|
| 1 | The host-side steps (`agent/node/internal/replica`) and their lab | built |
| 2a | `replication.inspect@1`: role, timeline and lag of one server, read by its agent, recorded as a node-signed observation; the CLI returns it as JSON | built |
| 2b | The same as a page in the Web App and as text in the CLI, both servers side by side (`GET /clusters/{id}/replication`, `cluster replication`) | built |
| 3 | Members of a cluster in the Control Store (a new, additive bundle), registration and removal through a plan, `replication.inspect@1` on a member's node, REST and CLI | built |
| 4a | The host-side steps that make a standby from a copy, rebuild it and drop its slot, and their lab | built |
| 4b | Create, check, rebuild, stop and erase a standby: capabilities, the supervised copy, operations and plans | the Control Store's records ([`registry.md` §4.7](../../02-control-plane/registry.md#47-the-records-of-building-a-standby)), the contracts of the capabilities, the pre-check and the plans to stop and to erase are built; no agent has the capabilities yet, and no interface offers a plan |
| 5 | The switchover: capabilities, operation, pre-check, giving up | planned |
| 6 | Web App and CLI, both under the same names | planned |
| 7 | The forced takeover (after OD-103) | planned |
| 8 | One hundred switchovers through the Control Plane, with real agents in containers; the runbook for real servers | planned |

### Capability scope matrix

What the pieces add to the node agent's catalog; the contract test
`node-capabilities.test.ts` holds the catalog to it.

| Capability | In the catalog | Notes |
|---|---|---|
| `replication.inspect` | yes | piece 2a; reads only |
| `standby.source.check`, `.open`, `.close` | yes | piece 4b, on the primary; contracts only, no agent offers them yet |
| `standby.copy.start`, `.status`, `.discard` | yes | piece 4b, on the standby's host; contracts only |
| `standby.check`, `.place`, `.discard`, `.stop`, `.erase` | yes | piece 4b, on the standby's host; contracts only |

A guided upgrade to a new major version of PostgreSQL has its own decision,
[ADR-0045](./0045-major-version-upgrade.md); physical replication does not cross major versions.

### 9. Automatic failover: not built, and not recommended with two servers

Two servers cannot tell a dead peer from a cut line. Deciding that needs a
majority, so a third, independent voter, and a primary that stops writing by
itself when it loses the majority. That is what Patroni with etcd does, and it
makes the database's ability to write depend on a second system. The
recommendation is: no automatic failover. If a commitment to customers ever
needs it, adopt Patroni with three voters on three hosts instead of writing
our own, and let ExponetDB observe it. The examination, failure by failure, is in
[`automatic-failover.md`](../../12-operations/automatic-failover.md).

## Evidence

The lab (`agent/node/internal/replica/lab_*_test.go`, build tag `pglab`)
switches pairs of real PostgreSQL 16, 17 and 18 servers back and forth while
clients write to **both** servers all the time. At random it cuts and stalls
the replication link, crashes servers, loses orders, loses answers, delivers
orders late, cuts steps short, ends the agent around a stop or a start, and
gives switchovers up. After every round: exactly one primary, the other follows
it, and every row a server had confirmed is on both. At the end both hold the
same rows. Directed tests cover each refusal of §2, a crash inside the
promotion, a step cut short at every stop and start and then repeated, an
unclean stop in a fence, a silent connection, WAL that is gone, a missed
promotion, and slots that are lost or still in use.

On 2026-12-22 the version of piece 1 passed a run of 240 rounds (seed
20261223): 185 switchovers, 66 given up (some of them too late, then finished
forward), and none of about 202,900 confirmed
rows lost. Long runs of earlier versions had failed twice, without a lost row:
one server was wrongly refused as foreign after a crash (that case has its own
test now), and one standby did not start any more (§7). The lab builds such a
standby again, and fails when that happens often. CI runs 12 rounds and the
directed tests.

With piece 4a the pair itself is made by those steps, and at random the
standby is built again between two switchovers, with the same bad line. A run of
300 rounds (seed 1797979940533779295) had 245 switchovers, 38 rebuilds and none of
about 265,000 confirmed rows lost. The comparison of histories in Follow got
stricter afterwards; 120 rounds on that version (seed 1797980623792387307) had 99
switchovers, 14 rebuilds and again none of about 109,000 confirmed rows lost.
Directed tests end `Place` at each of its write
points and start the server there, and cover each refusal of §7, a copy that
breaks off, a server that somebody starts in between, and a replaced directory
that still holds what the new one does not.

The lab was checked against broken versions of the steps. It fails when any of
these is taken out:

- the epoch rule, the timeline in the epoch file and that a fence settles it, the
  promotion gate, `standby.signal`, the restart in Hold;
- the configuration check as a whole, before the fence and before its end is
  reported, and singly the parts for `primary_slot_name`, `hot_standby`, the
  command line and the included file; the clean stop; the refusal beside an
  unfinished timeline;
- the slot before the promotion, the second promotion after a crash and its
  record;
- the start of a server that an earlier attempt left stopped or that went down in
  its promotion, and the rule that no other server is started;
- Hold's answer for a standby that does not start, and its refusal to give one
  when the signal is gone, at first and after the stop; its check for a recovery
  target, the same check before a start, the restart of every standby,
  "unchecked", the end of its connection, and the rule that only a promotion that was asked for lets Hold
  start a server without the signal; the same rule in Follow and in a repeated
  fence;
- in Follow: the proof that WAL arrives, the new connection, the timeline that is
  really replayed, the primary's answer, the comparison with the history, the restart of a server that
  was started to stay on its timeline or looks for one that never began;
- the replacement of a lost slot, and the end of a sender that still holds one;
- in making a standby: the signal in the copy, the marks of a complete and an
  unused copy, the epoch file in it, each refusal, the look again after the stop,
  the exchange in one step, the upstream at the first start, the proof of which
  server answers, the proof that nothing is missing before the replaced directory
  goes, and the end of late orders for a slot.

It does not fail without two others. The wait in §2 step 4 is a second
safeguard: PostgreSQL accepts connections only after it replayed its local WAL.
And the second of steady streaming that Follow asks for can be shortened to two
looks 100 ms apart.

**Not proven by the lab:**

- two machines, systemd and a power loss: `pg_ctl` stands in for the service
  manager, and both servers share one host;
- the Control Plane as the conductor: a test program follows this ADR. Piece 8
  closes this;
- the agent's process killed at any instruction: the lab ends a step through its
  deadline at random points, and directly before or after a stop or a start;
- a real crash inside the promotion: the lab stages the files it leaves;
- one case left open: somebody starts the server between the clean stop and the
  signal, and it then crashes with such a transaction open. The fence then does
  not finish, and a person has to recover the server on the host;
- WAL archiving and `restore_command` on either server, prepared transactions,
  tablespaces and a second standby.

## Consequences

- A switchover interrupts writes from the shutdown until the promotion, and
  reads on the old server for its restart. Clients see read-only errors
  (`25006`) from the old server until they reach the new one. How applications
  find the primary (several hosts in the connection string with
  `target_session_attrs=read-write`, or a pooler) is the application's setting,
  and the plan shows who is still connected to the old server.
- A second server is not a backup: a wrong `DELETE` is on both within
  milliseconds. Backups and restore drills stay as they are.
- Giving up costs a new timeline. That is harmless and visible.

## Alternatives considered

- **`pg_rewind` for the old primary.** Not needed after a switchover by hand,
  because the old primary has nothing extra. After a forced takeover it would
  save time but silently discards the rows only the old server had; a rebuild
  keeps that data directory until a person orders its removal.
- **Synchronous replication as the fence.** An isolated primary could then not
  confirm a write, but with two servers every outage of the standby would stop
  all writes.
- **Logical replication.** It does not carry DDL, sequences or roles. It is a
  candidate for major upgrades, not for this.
