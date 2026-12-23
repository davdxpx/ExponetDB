# ADR-0047: A database is switched to a restored copy like to a second server: the old server is closed first, the copy opens last, and everything written after the restore point is lost unless a person takes it out of the old server

| | |
|---|---|
| Status | **Accepted for development** (2026-12-23, decided under the owner's delegation). Nothing is built (§9) |
| Date | 2026-12-23 |
| Builds on | [ADR-0038](./0038-restore-plans-drills-and-offline-runbooks.md) (a recovery builds a new copy, the switch is separate), [ADR-0043](./0043-second-server-and-switchover.md) (fence, epochs, a copy beside a data directory), [ADR-0045](./0045-major-version-upgrade.md) (private servers, opening is a promotion) |
| Related | [`restore.md` §5](../../09-backups-and-restore/restore.md#5-recovery-runbook-production), [`registry.md` §3](../../02-control-plane/registry.md#3-changing-where-a-target-lives), [`ledger.md` §4](../../04-migrations/ledger.md#4-lifecycle-of-the-exponetdb-schema-in-a-target), [OD-103](../../00-product/open-decisions.md#od-103-an-old-primary-that-comes-back-after-a-forced-takeover) |

## Context

A recovery restores a backup into a directory of its own, checks it and stops it
(ADR-0038). Nothing makes that copy the database the applications use.

The switch is a switchover to a server that is **behind on purpose**. Three things are
harder than in ADR-0043:

- the old server is often the reason for the recovery: broken, or gone. Its fence cannot
  count on it;
- rows that were confirmed are given up. That has to be said, and it has to be possible
  to get at them later;
- the copy begins a second history in the same backup repository. PostgreSQL then
  chooses by itself which of the two a later restore follows, and can choose the wrong
  one without an error (§6).

**When it is the wrong tool:**

| What happened | Way |
|---|---|
| The primary is broken or gone, and a second server still follows or did until then | the takeover (ADR-0043). It loses moments, a restore loses more |
| Something was deleted or changed by mistake | a restore: the second server has the mistake too. If one database or a few rows are enough, restore those only: the switch takes **every** database of the server back |
| No second server, and the primary is broken or gone | a restore to the end of the archive |

What a recovery to a point would lose is shown by the preview of the recovery. This
document uses that preview and does not define it.

## Decision

### 1. The same cluster, the same instance

A restored copy has the `system_identifier` of its source, so it is not a new cluster in
the registry. The cluster stays, and the copy becomes the data of one of its members
(ADR-0043 §1): of the old primary's own instance, or of an empty instance on another
host when that host is gone. Address, port and configuration of an instance stay as they
are, so in the first case applications only reconnect.

The identity is new: every target on the cluster gets `generation + 1`, all in one
transaction, once the opening is confirmed by the node. Between the closing and that
moment ExponetDB plans and applies nothing on them. Open plans for them become stale,
and ExponetDB never writes to a server that carries the old marker. **Applications do
not check a marker.** Only the fence (§3) keeps them from the old server.

The operation is `critical` and for a person only, with approval. The plan names every
database of the server, also those that ExponetDB does not manage, and needs the right
on every target. The person types the cluster and the restore point.

### 2. The steps

| # | Step | If it ends here |
|---|---|---|
| 1 | Recover into a private copy, check it (ADR-0038) | the old server is as it was |
| 2 | Prepare the copy, still private (§5) | the same |
| 3 | **Close the old server** (§3), hold every standby | nobody writes |
| 4 | Stop the copy, write `standby.signal`, let it take the place of the instance's data (ADR-0043 §7). The old data stays beside it | the instance is read-only |
| 5 | Start it with the instance's real configuration. Applications can read, a person can look | the same |
| 6 | **Open**: promote it in this epoch. **The point of no return** | it is the primary |
| 7 | Publish the new history, take a backup, build the standbys again (§6, §7) | open, but not protected |

All orders carry one epoch. ADR-0043 §4 gives a member one part in an epoch, and here
the same instance has three, so this is an exception to it: **closed, then placed, then
opened, and never back**. A late or repeated order to fence or to close that arrives
after `Place` does nothing; without that it would stop the new primary. These parts are
new in the epoch file, and ADR-0043 §4 says when that needs a new format. With `Place`
the record's timeline becomes the copy's: it was compared with the old history's until
then.

Every row accepted after the restore point is given up, and so is every row that is
accepted while the copy is being made, which can take hours. So step 3 may come before
step 1. The plan asks, and recommends it: a fenced server can still be read meanwhile,
one that was closed by force cannot. What §5 checks is then found with the database
already closed, so the plan makes those checks that need no copy before. The other
choice is right when a stop of all writes costs more than the rows of those hours.

**Giving up** is possible until step 6: the copy is held in a new epoch, the old data
goes back to its place, and the old server is released (ADR-0043 §5). A standby that was
held follows it again. It continues on a new timeline, which can have the number the
copy has. The copy cannot be opened any more then (§6), and a new attempt begins with a
new recovery. A server that was closed by force may not come back: it was broken before,
and whether a release always works after `Close` is not known yet (ADR-0043 §2 names a
case that waits for ever).

After step 6 there is no way back that keeps what the opened copy accepted. The old data
is still there (§4).

### 3. Closing the old server

What is possible depends on what still answers. The operation finds that out; the person
does not choose it.

| State | What is done | What is known afterwards |
|---|---|---|
| **The server runs** | the fence of ADR-0043 §2: a clean stop, then read-only | its exact end. It cannot write |
| **The host answers, the server does not work**: it does not start, or not stop cleanly, or its data is damaged | `Close`, a new step: stop it by force if it runs, write `standby.signal`, prove that no process uses the data, never start it. It is not made to recover first | it cannot write. Its end is only the last position known |
| **The host answers, the data is not there** or cannot be written | nothing can be closed. A volume that is not mounted looks the same, and comes back. Refused, until a person says what happened to it; then as in the next line | nothing |
| **The host does not answer** | nothing can be closed. A person states that it is switched off, and how they know (ADR-0043 §6) | nothing. The member counts as not fenced |

For a broken server on a host that answers, two things hold it: the signal, and that its
data is no longer where the service looks. The proof that nothing runs comes after the
signal, because a service manager can start a killed server again in between; one found
then is stopped, and the proof is made again. `Close` refuses when it cannot stop a
process or cannot see whose it is, and, like every fence, a server with a recovery
target or an upstream of somebody else's: a recovery target ends the read-only state by
itself.

**A host that is gone and comes back is the dangerous case.** It starts its old server,
which knows nothing. Until its agent has fenced it, it accepts writes from every client
that still reaches it, and those rows are in no history that goes on. What it does
before it hears of the switch is
[OD-103](../../00-product/open-decisions.md#od-103-an-old-primary-that-comes-back-after-a-forced-takeover),
with one difference: the check of its option (a) looks for a primary on a later
timeline, and here it must also accept a higher generation of the marker. Until then the
plan asks for the host to be switched off at the provider, and says that a changed
address in the applications alone does not stop a client that was forgotten.

**Every standby is held** in the same epoch, before the opening. It follows the old
history, and somebody could promote it. One that does not answer is treated like a host
that does not answer.

A clean stop archives the last WAL only if archiving works, and a forced one does not
archive at all. So after a fence and after `Close` the node lists what still waits. A
restore **to the end** begins only when those complete segments were handed to the
archive, or a person gave them up. The last, incomplete one of a server closed by force
stays in the old data, and the plan says so.

### 4. What was written after the restore point

It is **lost for the applications**, in every database of the server. Nothing merges it
into the copy. Two histories can contradict each other in every row, and only somebody
who knows the application can say which is right.

The plan says this in these words, with the preview's numbers. If the end of the old
server is not known, it says "at least", never a number that looks complete.

What ExponetDB does so that a person can save rows:

- **The old data is kept**, complete, beside the new one. Nothing removes it by itself.
  Removing it is an operation of its own (ADR-0043 §7), and its plan names the time span
  that then exists nowhere else. It takes the space of a second copy: the plan checks
  that, and a finding names it as long as it is there.
- **It can be read.** On request the node starts it as a private, read-only server: no
  network, no archiving, none of its own code (ADR-0038). A person on the host takes out
  what is needed. That is a read of production data with its rules and its audit entry.
  A server that was closed by force may not start; then the archive is the way.
- **The archive has the old history too**, up to the last archived segment: a second
  recovery to a later point on the old timeline (§6) shows it.
- A standby that was held can hold rows that the old primary's disk no longer has. It is
  not built again before a person says so.

What the plan also has to say, because nobody expects it:

- **deleted rows come back**, also those deleted because a person asked for it. The
  deletions have to be repeated;
- **numbers are given out twice**: sequences continue from the restore point. What left
  the database since then (mails, invoices, files, calls to other services) still
  carries the old ones;
- **finished work starts again**: jobs, mails and payments that waited in a table at the
  restore point wait there again. The applications' workers stay off until a person has
  looked at those tables;
- subscriptions, logical slots and prepared transactions do not come along in a usable
  state. A subscription stays switched off until a person switches it on;
- **roles go back too**: a password that was changed is the old one again, and a login
  that was locked is open again. If the old server can be read, the plan names the roles
  that differ, and those that would be open again have to be confirmed one by one;
- migrations applied since then are gone. They are planned again by a person, never by
  itself. The content of unlogged tables is gone in every case.

### 5. Preparing the copy

While the copy is private and writable, and before it takes any place, the node

- writes the new generation into every marker. A copy with the old marker is never
  placed;
- sets the passwords of ExponetDB's own roles to today's. With the old ones ExponetDB
  would be locked out after the opening. It changes no other role;
- removes the recovery target and the files of the private server. What `ALTER SYSTEM`
  had set on the source comes back from the file that the recovery put aside, except
  what ADR-0043 §2 refuses;
- checks the instance's real configuration as ADR-0045 §5 does, so that a server that
  would not start is found before the old data leaves its place.

Two kinds of target are named in the plan. One whose **database** did not exist at the
restore point is not in the copy, and is suspended with the switch. One whose database
existed but was registered later is there without a marker and a ledger: it is suspended
too, and initialized again by a person.

The ledger in the copy is older than ExponetDB's mirror: `ledger.reconcile` adopts it on
purpose (`ledger.md` §4). Today an **empty** ledger counts as agreeing (`ledger.md` §5),
so piece 4 closes that first: after a switch no migration is planned before the ledger
was adopted, whatever it holds.

A server with tablespaces of its own is refused, as in ADR-0043 §7: a restore puts them
at paths that are wrong after the rename.

### 6. Which backups are valid afterwards

**No backup becomes invalid, but each belongs to a history.**

| What | Good for |
|---|---|
| Backups and WAL from before the restore point | every point before it, and every point of the **old** history after it, as long as retention keeps them |
| Backups taken after the restore point, before the switch, also logical ones | the old history only: they hold the rows that were given up |
| Backups taken after the opening | the new history |

A time between the restore point and the opening therefore means the old history, and a
later one the new. ExponetDB records each switch (restore point, end of the old
timeline, timelines of the copy, time of the opening), and every restore plan names the
history it means and its timeline. "The newest" is always the newest of the history that
goes on.

This is not only a matter of display. We tried it with PostgreSQL 16 and 18, and with 18
also with pgBackRest 2.60.2 as the archive (2026-12-23): a copy recovered without
archiving, as today, then opened with it, and then a second restore "to the end" from a
backup before the switch:

| What the archive had of the copy's own timeline | What the second restore gave |
|---|---|
| nothing, which is what PostgreSQL does by itself: it archives only the history file of the timeline made by the opening | the **old** history, without an error, and it took the copy's timeline number a second time |
| the history file, but not all WAL | **neither**: rows that had been given up, none of the new ones, no error |
| either of the two, and the restore **names the newest timeline** | **neither** again, no error. Naming the timeline does not help |
| the history file and all WAL from the point where it left the old history | the new history, complete (tried with 16, 17 and 18) |

A restore from a backup taken **after** the opening gave the new history in every case.

A timeline number that is used twice does damage too. PostgreSQL takes the first free
number, also one in a gap below others, and the first line of the table leaves such a
gap. A second switch then gets the numbers of the first one again. pgBackRest refuses a
WAL segment whose name exists with other content (error 045): archiving stands still,
and the WAL fills the disk. But it **overwrites the history file without a word**, and
with it the way into the other history.

So these are rules:

1. A recovery that can be switched to **keeps all WAL** from the point where it left the
   old history. A copy that does not have it is refused.
2. Before the opening the node marks those segments and history files for archiving.
   They leave the host only once it is open: a switch that is given up leaves no trace
   in the repository. That needs `archive_mode = on`: with `always` a read-only server
   archives too, so it is refused. The switch is finished only when the archive lists
   all of them.
3. **The recovery gets numbers of its own.** Before it starts, the node lists every
   timeline number that the archive or a member has, and puts an empty history file for
   each number up to the highest into the copy's `pg_wal`. PostgreSQL then takes the
   next one, at the end of the recovery and at the opening (tried with 16 and 18). These
   files are never archived. Right before the opening the node lists again: a number
   from the copy's first one upwards that somebody else has by now refuses the copy. A
   member that does not answer cannot be asked. No order of ExponetDB gives it a new
   timeline, and it is built again before it follows.
4. A restore plan chooses the backup out of the history it means, and never leaves that
   to the engine. For a point after the opening that is a backup taken after it. An
   older one is allowed only when the archive has everything of rule 2. Until something
   reports that, plans refuse every older one (built, 2026-12-23).
5. The copy has no `restore_command` until it is open. It could otherwise fetch WAL of
   another history with the same name.
6. The offline runbook never chooses between histories: when the backup is older than a
   change of timeline, it stops before the restore, lists the backups and asks (built,
   2026-12-23). After a switch through ExponetDB it is generated again, and names both
   histories and the first backup of the new one.

**Protection** reads "at risk" (without any checked backup "unprotected", as always) from the first listing after the opening on, and says why
(`checked_before_timeline_change`, built, 2026-12-23). It counts again when
WAL of the new timeline arrives and a backup **taken after the opening** was checked,
and is proven again by the next drill of such a backup. A drill from before says nothing
about it. The first backup is started as part of step 7.

Retention goes on by itself. Until the first backup after the opening was checked, a
loss of the new server can only be repaired from a backup before the restore point, so
nothing that ExponetDB removes may be one of those until then. Afterwards the plan's
date says when the first of them goes that a second try with an earlier point would
need. On a repository whose retention runs on the host by itself ExponetDB can only say
so.

### 7. Which second server is valid afterwards

None. A standby that got WAL past the restore point can never follow the copy, and one
that did not get that far is not worth a rule of its own. Each is built again from the
opened copy (ADR-0043 §7), with a new slot. Until then the cluster has no second server,
and the finding says that. If the space for the old data and a new standby is not there,
a person decides what goes first.

### 8. The place

The copy takes the place of the instance's data by a rename, so it has to lie on the
same file system, beside it. A recovery that is made for a switch is written there from
the start. That changes ADR-0038 §3, which allows only the scratch root: for this
purpose the directory beside a mapped instance is allowed too, with a name the node
chooses. This needs the space for both; the plan checks it before anything is closed.

`Place` of ADR-0043 refuses to replace a server that was a primary. For this operation
it accepts one more: the instance's own server that this epoch has fenced or closed.

On another host the copy takes an empty instance there. Applications then need the new
address, and ExponetDB does not change theirs: the plan lists who was connected last.

### 9. Pieces

| # | Piece | State |
|---|---|---|
| 1 | This decision | built |
| 2 | The host-side steps and their lab: close, prepare, place, open, publish, give up, read the old data, each cut short at every point, with an old server that is healthy, broken or gone | planned |
| 3 | The recovery made for a switch: beside the data, with all its WAL | planned |
| 4 | Control Store: the record of histories, restore plans, catalog, protection and runbook that know them; the new generation | planned |
| 5 | The operation with its plan, after piece 5 of ADR-0043. For a host that does not answer also after its piece 7, which waits for OD-103 | planned |
| 6 | Web App and CLI; the runbook for real servers | planned |

Until piece 5 there is no switch through ExponetDB. Rule 6 of §6 matters earlier:
whoever switches by hand has to take a new backup at once, and restores a later point
only from a backup taken after the switch.

A rehearsal is steps 1 and 2 and a private, read-only start with the real configuration,
without closing anything. It is part of piece 5, and a drill can include it.

## Consequences

- A switch interrupts writes at least from closing the old server to the opening.
  Closing first makes that as long as the restore.
- The disk has to hold the data twice, until a person removes the old one.
- After the opening the database runs without a proven backup and without a second
  server for as long as making them takes.
- Every restore plan needs a history from piece 4 on, also in installations that never
  switched: they have one.

## Alternatives considered

- **Register the copy as a new cluster and move the targets.** It has the same
  `system_identifier`, which the registry allows only once, and two entries for one
  repository. The history is what is new, not the cluster.
- **Restore over the old data.** Faster and without the second space, and it destroys
  the only place where the given-up rows are complete (ADR-0038 §3).
- **Merge the rows written since then.** Needs the application's knowledge (§4).
- **Open the copy first and close the old server later**, to save time. Two servers
  would accept writes at once.
- **A new repository for the new history.** Nothing could be confused then, but the
  protection would start from zero, and the old repository would have to be watched and
  paid for beside it. The rules of §6 give the same with one.
- **Let a standby follow the copy with `pg_rewind`.** It rewrites a data directory in
  place, which can hold rows that exist nowhere else, and leaves nothing usable when it
  ends halfway. Building it again is one step that exists.

## Evidence

Tried for this decision with real servers: only what §6 says so of, with scripts outside
the repository, first with a plain copy as the archive and then with pgBackRest 2.60.2
(a repository on a local disk, archiving one file after the other). Piece 2 brings it
into the lab. Nothing else here is proven.

Not known: whether a server closed by force can be released again after giving up. Piece
2 answers it.

## Sources

- PostgreSQL 18, [Continuous archiving and point-in-time
  recovery](https://www.postgresql.org/docs/18/continuous-archiving.html): timelines,
  history files, "recover to the latest timeline found in the archive" as the default,
  keeping the old data directory and its `pg_wal`.
- [pgBackRest user guide](https://pgbackrest.org/user-guide.html): point-in-time
  recovery, retention of the archive.
