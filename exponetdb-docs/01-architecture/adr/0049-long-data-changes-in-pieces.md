# ADR-0049: A long data change runs in pieces cut by the key: each piece and its progress commit together, the worker is given back between slices, and a person can pause it

| | |
|---|---|
| Status | **Accepted for development** (2026-12-23, decided under the owner's delegation); built are all three [pieces of work](#pieces-of-work) |
| Date | 2026-12-23 |
| Builds on | [ADR-0007](./0007-migration-bundles.md) (bundles), [ADR-0009](./0009-checksum-semantics.md) (checksum `c1`), [ADR-0011](./0011-plan-apply-operations-engine.md) (operations), [ADR-0013](./0013-in-target-ledger.md) (ledger in the target) |
| Related | [`failure-and-recovery.md` §2](../../04-migrations/failure-and-recovery.md#2-non-transactional-migrations), E30, [OD-83](../../00-product/open-decisions.md#od-83-worker-concurrency-lanes) |

## Context

Filling a new column of a large table with one `UPDATE` holds every changed
row locked until the end, writes the whole change into one transaction, keeps
`VACUUM` from cleaning up meanwhile, and loses everything when it fails in
the last minute. The rule E30 therefore asks for "statements that each process a bounded
batch", and leaves the cutting to the author. Nobody writes 3,000 statements by hand, so in
practice the change happens in the application or in one go.

Four facts of today's engine shape the answer:

- The worker runs one operation at a time (OD-83). An operation of three
  hours would hold every other database of the installation.
- A worker that vanished leaves an unknown outcome; nothing continues on its
  own (C-16). That must stay true.
- The checksum `c1` binds the executable text of `up.sql` and a fixed list of
  manifest fields, and drops comments. A marker in a comment would not be
  bound; a new manifest field needs `c2`.
- The event log of the target admits a fixed list of events. A target is
  never changed by an update of ExponetDB alone.

## Decision

### 1. How it is written

A bundle with `transactional: false` whose only statement is a prepared
statement with this name and two parameters of the key's type:

```sql
PREPARE exponetdb_pieces (bigint, bigint) AS
UPDATE public.orders
   SET total_cents = round(total * 100)
 WHERE id > $1 AND id <= $2
   AND total_cents IS NULL
   AND total IS NOT NULL;
```

The text is ordinary SQL, `c1` binds it as it is, and what runs is what was
reviewed: ExponetDB sends this `PREPARE` and then `EXECUTE exponetdb_pieces(lower, upper)`
with bounds it chose, under `plan_cache_mode = force_custom_plan`, so that
PostgreSQL plans each range by its size. It never rewrites the statement. Builds before this one
refuse `PREPARE` in a migration, so an older server can never run it by
mistake.

### 2. How the pieces are cut

The **key** is the column both bounds compare with. At the start the run reads the
highest key and writes it down as its **end**. The next upper bound is the n-th
key above the last one or the end, whichever is smaller, and the end when fewer
keys are left; it is read from the table itself by the execution role, so
gaps cost nothing. The run ends at the end key, however many rows arrive
meanwhile. An empty table is finished at once.

Two things together keep a row from being changed twice or left out:

- **The bounds.** Every row that is committed when the run starts, and keeps its key, lies
  in exactly one piece.
- **A second execution changes nothing.** In every piece of an `UPDATE` the engine executes the statement twice
  with the same bounds, in the same transaction. The second time must change no row that this piece has already written;
  otherwise the piece is rolled back and the run stops. The second execution itself is always taken back (a savepoint):
  a row that somebody else committed between the two is no fault, and it stays as it was written, like every row that
  arrives behind a finished bound. The two are told apart by the transaction that wrote a row, not by a number of rows. With
  keys at random (`uuid`) and an application that still writes the old form this is the normal case. The check is
  measured, not guessed from the text: it finds a rounding column type, a trigger that resets the tested column,
  and a result that stays null. So a piece can run again without harm, also when a
  migration was given up and is planned anew, and a row that the application already wrote in the
  new form is passed over.

To get there, an `UPDATE` needs a test in `WHERE`, joined by `AND`, in one of two
forms: `column IS NULL`, or `column IS DISTINCT FROM <constant>` with the
same constant in `SET`, for a column that the statement sets.
`SET price = price * 100` without one is refused at planning. Rows for which the new value is null
are left out by the statement itself (`AND total IS NOT NULL`).

A `DELETE` is executed once per piece: a row that is gone cannot be deleted twice. It needs a condition beside the bounds. It removes the rows that meet
the condition **when their piece runs**, also ones that came to meet it after
the approval; the plan says so and shows the condition. Its check in `verify.sql` must leave out
rows that can come to meet the condition later, or it may never pass.

A transaction that was already writing when the run starts could commit an old row behind the bound. So
the start waits until the transactions that hold a write lock on the table at that moment have ended,
and gives up after the lock wait of the plan, before anything has run.

What other sessions write is the application's: from before the start on, **every insert and every
update** of the source columns must also keep the new form right (by the application, a
trigger or a generated column). The plan says so in plain words. The bundle
must have a `verify.sql` with at least one check, and it should compare values, not
look for nulls: `total_cents IS DISTINCT FROM round(total * 100)` finds a row that an old
application instance changed after its piece; `total_cents IS NULL` does not. The
analysis warns when a check only looks for nulls.

Refused at planning, each with its reason and the way that works:

| Refused | Why |
|---|---|
| The table has no single-column primary key, or its type is not `smallint`, `integer`, `bigint` or `uuid` | nothing to cut by; the bounds are written to the event log and shown, so a key that can hold customer data (text, a date of birth) is not allowed |
| The two comparisons with the bounds are missing, use another column, stand under `OR`, or are not `> $1` and `<= $2` | a piece could touch rows of another piece |
| The statement is not one `UPDATE` or `DELETE` of that table, has another data change in a `WITH`, or uses a bound elsewhere | what it does could not be tied to its range |
| It changes the key, or a row has the smallest value of the key's type | a row could move behind the bound; nothing is below the smallest value, so `> $1` would leave it out (the smallest value is looked for at the start: a plan may not read rows) |
| No test in `WHERE` in one of the two forms (`UPDATE`), no condition beside the bounds (`DELETE`) | a row could be changed twice; every row would go |
| It reads other rows of the same table (a subquery on it, `UPDATE … FROM` itself), or a function in the statement or a row trigger of the table writes to it or reads it | an earlier piece has already changed them; the result would depend on the cutting. What a function does is judged like code in a plan; not known counts as "does". The internal triggers of foreign keys are judged by their action: only a cascade that leads back to the table is refused |
| A partitioned table, or one with inheritance children | a child can have keys that repeat or are null, and triggers of its own. Each partition can be changed by itself |
| The execution role has no `UPDATE` right on the whole table (for a `DELETE` in addition to `DELETE`) | PostgreSQL would refuse the locks of §3 |
| More rows, by the table statistics, than one run may cover (§4: about 190 million) | the plan could not end; it is split by ranges into several migrations |
| A `DELETE` on a table with a foreign key to itself | works in one statement and fails in pieces |
| A rule or a statement-level trigger on the table, `verify.sql` missing, a second statement in the bundle | rewrites the statement or runs once per piece; no proof at the end; unclear place in the order |
| An observed target | ExponetDB writes nothing there |

What the statement reads in **other** tables can differ from piece to piece,
because each piece sees the data of its own moment. The plan names those tables.

`INSERT … SELECT` into a new table, `CREATE INDEX` and constraint validation
are not covered. PostgreSQL has its own gentle ways for the last two, and
the plan already names them.

### 3. One piece

One transaction on the migrator session that holds the target's schema lock.
It has the same protection as a transactional migration (`runTransactional`):

1. the identity marker is locked and compared, the ledger is locked and its guard read;
2. as the execution role, under the pinned `search_path` and with `row_security = off` (a hidden row raises an
   error instead of being passed over), **first the locks**: `LOCK TABLE … IN ROW EXCLUSIVE MODE
   NOWAIT`, then `SELECT … NOWAIT` with `FOR NO KEY UPDATE` on the rows of
   the range that the test selects (`FOR UPDATE` for a `DELETE`, and when a column that is set belongs to a unique index).
   Refused means: somebody else is working there. Nothing of `up.sql` has run;
   the transaction ends and the run waits (§6);
   then `EXECUTE exponetdb_pieces(lower, upper)`, for an `UPDATE` twice (§2; when somebody else holds a row that only
   the second one meets, the piece is taken back and tried again, as for refused locks);
3. deferred triggers and constraints run now, still as the execution role, and
   the engine and ledger guards are read again;
4. back to the migrator, one event with the new bound and the number of rows;
5. `COMMIT`, only while the worker still holds its lease.

The `PREPARE` itself runs once per session, as the same role and under the same `search_path`, outside
the pieces: a prepared statement survives a rollback, and it looks its tables up again when the path has changed.

**What the locks cost**, measured on PostgreSQL 17 with 2 million rows in pieces of 10,000,
median time and written log per piece:

| Rows of the range that need the change | without | every row of the range locked | only the rows the test selects |
|---|---|---|---|
| 1 of 100 | 3.6 ms, 1.0 MB | 8.2 ms, 3.3 MB | 5.4 ms, 1.0 MB |
| all | 29 ms, 6.9 MB | 34 ms, 7.4 MB | 35 ms, 7.5 MB |

Locking the whole range would write three times as much where little is to be done. So the
engine locks the rows that the test of §2 selects; it can build that condition itself, because only two forms
are accepted. For a `DELETE`, whose condition is free, it locks the whole range.

One thing differs from a transactional migration. The ledger guard hashes the whole event log today, which
measured about 0.3 s for 160,000 events. Per piece it covers the events since the start of
the slice; the whole log is compared at the start and the end of each slice.

The change and its progress are in the same transaction of the same database.
So after any stop the target itself says how far it came:

| It stops because | What is true then |
|---|---|
| the worker or its host crashes, or the connection breaks before `COMMIT` | PostgreSQL rolls the piece back; the last event names the last finished piece |
| the connection breaks after the statement was sent, also while the worker lives | an unknown outcome. No further slice starts; reconciliation reads the event under the schema lock, after the old session is gone, and a person decides |
| the database moves to a second server | event and rows arrive there together or not at all |
| the target knows an earlier bound than the Control Store (a forced takeover that lost the last moments, a restore to an earlier point) | the run stops for a person. The two cannot be told apart, and after a restore a person may want something else |
| only the table is brought back, not the ledger | nothing in the target shows it to the run. The test in the statement keeps a new run safe, and `verify.sql` finds rows without the new form |

### 4. Where the progress stands

In the target: the event `nontx_started`, repeated per piece with
`detail.pieces` (end key, last bound, rows, number of pieces). This event name
exists in every ledger, so no target needs a change. The log is kept for ever and
every later migration reads it, so one run writes **at most 20,000 events**: the smallest
piece grows with the estimated size of the table, up to the largest of 10,000 rows, which is why one run covers at most
190 million. Where rows take so long that even this size is too much, the pieces are
smaller. At the limit the run stops for a person, who resumes it. A new query reads only the latest event of a run; the readers of today, which load every
event of a migration (status, resume, give up, reconcile), learn to pass over the pieces in between.

A run that stopped never writes `nontx_failed` or the closing
`ledger_reconciled` / `not_applied` of a first statement without effect:
an older build would conclude that nothing had happened. Its reason stands in
the last `nontx_started`. For an older build such a target has an unfinished
migration at its first statement, which it may not run: it stops, which is right.

In the Control Store: one row per run (additive bundle) with the copy for the
screen (rows done, estimate, speed, why it waits), when the next slice may
start, and whether it is paused, by whom and why. The target's event decides;
the copy only shows, and stops the run when it is ahead of the target.

### 5. Slices, so that nothing else waits

The operation runs in **slices** of about 10 seconds. After a slice it stays
`running`, gives the worker back and says when it wants to go on. The worker
prefers operations that wait to start over the next slice of a run. Several runs on different
databases take turns: the one that had the worker longest ago goes next, and one that is to stop goes first.
A later slice tries for the schema lock for a second only, then gives the worker back.

"Given back on purpose" is a mark in the Control Store row. The transaction that
ends the lease writes it, and the transaction that takes the next lease **removes it**.
A worker that vanished therefore leaves no mark: the outcome counts as unknown as
today, reconciliation reads the target, and the operation waits for a
person, who continues with `migration.resume` from the last bound. A regular restart
ends the slice after the current piece, so an update of ExponetDB does not stop a run.

What this changes in the engine:

- The database guard refuses a `running` operation without a lease owner. The mark keeps the
  owner and ends the lease in time, so the guard stays as it is; the claim looks for the mark
  before it treats an ended lease as a vanished worker.
- The next slice is not a new attempt: `attempt` stays, because it sets how long an unknown
  outcome waits for its next look.
- A slice begins with the checks of a start: the plan's authority, the policy, the
  identity of the target, the schema lock. The run's own events and its own unfinished start are
  no "changed binding". It goes on only if the latest event in the target belongs to this
  operation, is no stop, and neither a ledger row nor a `ledger_reconciled` follows it. A Control
  Store that was restored to an earlier point can therefore not wake a run that has ended. After the first piece a refusal ends as
  `partially_applied`, never as `not_applied`. A build with a newer version of this kind of operation ends an
  old plan there too.
- The schema is compared again before the ledger row is written: a data change alters none, so what somebody
  else changed during the last slice ends the run as `partially_applied` and is not recorded as its own.

- Marked operations do not count as expired leases in the metrics and alerts, and the
  claim passes over a paused run.

### 6. The brake

Before each piece the run looks, and it goes on only when nothing holds. "Busy"
means one of these measurements, read by the observer login:

| Measured | Waits when | Goes on when |
|---|---|---|
| sessions of this database that wait for a lock (advisory locks do not count: applications hold them on purpose) | one waits longer than 1 s | none does |
| a standby that streams, by what it has **written**, not replayed (a standby may replay late on purpose) | it is more than 10 s behind | below 5 s |
| archiving of the write-ahead log, if it is switched on | the last attempt failed, or more than 100 files wait | the next one succeeded and fewer than 50 wait |
| connections | more than 80 % are in use | below 70 % |
| time per key covered, over the last pieces, without what every piece costs (the time of the fastest one) | three times the median of the first ten pieces, and the piece took more than 250 ms | after 30 s, with a quarter of the size, but not below the smallest one; the first ten are measured anew |

A value that cannot be read does not count as "calm": the run goes on with
the smallest size and the screen names what is not known. If the waiting sessions themselves
cannot be read, it waits, because that is the measurement that shows harm to others. **After 30 minutes
without a piece the run pauses itself** and says why. Only time in which the run had the worker or was
waiting for the brake counts, not the work of other operations and not an update of the server. So
no measurement can hold it silently for ever.

Measured anew means that a slowness which lasts makes the run rest once, and then it goes on: otherwise rows that
needed no change at the start would make it rest to its end. When the pieces become three times as fast, the first ten
are measured anew too, so that the next slow phase is noticed. On a large table pieces may take up to 2 s; when rows
suddenly become much slower, a statement can then reach its limit of 5 s, and the run ends at the last bound. A resume
starts again with one row.

The size adapts: it starts with one row, because how long a row takes is not known before, doubles while a
piece takes less than 250 ms and is halved above 1 s, between 50 rows (more on a large table, §4) and 10,000. Up to that
smallest size it grows as long as the next piece should take less than 2 s; only a piece above 2 s makes it smaller than that.
Only when a piece takes more than 2 s does it go below the 50, down to one row: the next one could otherwise reach
the time limit. After each piece the
run rests at least as long as the piece took. A piece has a lock timeout of 1 s
for each wait (200 ms in the second execution) and a statement timeout of 5 s for each of its statements; the timeouts of the bundle do not
count for it. What happens
when a piece does not go through depends on how far it came:

- **The locks were refused.** Nothing of the reviewed statement has run. The run waits 1, 2, 4 … up to 60
  seconds, looks at the measurements again and asks for the locks of a smaller range. That is waiting for a start.
- **The second execution did not get a lock**, or met a deadlock, because somebody else holds a row that was added
  or changed after the piece took its locks, or one that a trigger or a foreign key needs for it. It waits at most 200 ms for a lock, because the piece holds its rows meanwhile. The
  reviewed statement has not failed; the engine's own check could not be finished. The piece is rolled back and tried
  again like one whose locks were refused.
- **The statement itself failed** after it had its locks, whatever the reason, or the second
  execution failed for another reason than a lock or a deadlock: a timeout, a deadlock, a serialization conflict (each
  is possible through a foreign key, a unique index or a trigger), or an error of its own. PostgreSQL has
  rolled the piece back. **The run ends at the last bound as `partially_applied`** and says why. Nothing is
  executed again by itself, and "continue" is not offered: going on is a new, planned operation with its own
  approval (C-16), the resume plan. The locks taken before make this rare.

The numbers are constants of the engine in the first version, not settings.

The brake makes no promise that nobody notices anything. It bounds how long a
row stays locked and how much is written at a time.

### 7. Pause, continue, stop

- **Pause** (a person or an agent with the right to apply on that tier): takes
  effect after the running piece, holds no lock in the target, and stays until someone
  continues, for 24 hours at most. Pausing needs no plan: it only makes things safer.
- **Continue**: the same approved plan goes on with the next piece. It exists only for a run that
  paused **between** pieces, never after a statement that failed or an outcome that is unknown. Who may apply may continue.
  On production it is offered to persons only, in the Web App and with a fresh proof of presence: it lets writes
  go on, and a signed-in command line may be driven by a program (authorization.md §6.3). After 24 hours of pause the
  worker stops the run. Other migrations can be planned again once the rest is resumed or given up. What is left needs a resume plan with its own
  approval, because the approval was given for the state of that day.
- **Stop**: when the target does not answer, is suspended, or another session holds its schema lock, the stop (also the
  one after 24 hours of pause) is tried for five minutes from the first failed try. Then the
  outcome is unknown to ExponetDB (`needs_attention`), and a person can release the database from there. Otherwise it
  ends the operation at the last bound as `partially_applied`,
  which is the state a non-transactional migration has today when it breaks
  off: a resume plan completes it, `migration.give_up` ends it.

Every one of them is an audit event with who and when.

### 8. What else may happen on this database

While the operation runs **or is paused** it keeps the exclusivity
domain `target:<id>:schema`. No other migration, rollback or baseline of this
database starts; it waits and names the run it waits for. Other databases are
not affected. Reads, diagnostics and backups go on; a restore into this database waits.

**What a person sees.** The plan says before the approval: "While this runs or is paused, no other
migration of this database starts", with the expected duration. An operation that waits
names the run, its migration, since when it runs or who paused it and why, how
far it is, and the two ways to free the database (let it finish, or stop it and then resume or give up its migration) with a link to
each. The page of the run lists what waits for it.

This is strict on purpose. A schema change between two pieces could drop the
column that is being filled, and the fingerprint after the run could not be
told from a foreign change. The price is real: a run of several
hours holds up a team's other migrations. The plan therefore says how long it
is expected to take. **An urgent change has one way: stop the run and give the
migration up.** A stopped run that is still to be completed blocks other
migrations, like every unfinished one today. After the urgent change the same
data change is planned as a new migration; its test passes over the finished
rows, so no work is lost. Whether additive changes on other tables can pass a run is left
for later, with experience from real runs.

### 9. Half done is never "applied"

- The ledger row is written only when the last bound has reached the end key. Before that the
  migration is in no list of applied migrations, and later ones that depend
  on it are refused.
- The operation is `running` with "1.2 of about 8 million rows", or `running`
  and "paused by … since …". `applyOutcome` stays `not_started` while an operation
  runs, as for every kind; because a million rows may already be changed, every
  answer about the operation carries the progress beside it.
- `migration status` lists it as incomplete, with the last bound, as it does
  today for a non-transactional migration.
- After the last piece it is `verifying`; only a passed `verify.sql` makes it
  evidence for production. A check keeps today's limit of 60 s, because it holds the
  only worker. On a large table the author gives it a partial index in an earlier
  migration (`CREATE INDEX CONCURRENTLY … WHERE total_cents IS DISTINCT FROM round(total * 100)`),
  which holds only the rows still to be done and is empty at the end, and writes the check as
  `count(*) = 0`: PostgreSQL 17 read the whole table for `NOT EXISTS` in spite of the index. The plan shows
  how PostgreSQL would execute the check and names one that would have to read a large table as a whole.
- The estimate comes from the table statistics and is called an estimate.

**A run is not one transaction.** Until its end every reader of the database sees a
mixture of rows in the old and in the new form. Applications must be able to read both, and the plan says so.
`failure-and-recovery.md` (what a stop leaves behind) and `concurrency.md` (what others see and
what waits) state it with the build of the first piece.

### 10. The way back

- **The rows.** A finished piece is committed and is not undone by stopping.
  The safe pattern keeps the old value until the new one is proven: add the
  column, fill it in pieces, switch the reads, and drop the old column in a
  later migration. The plan warns when the statement overwrites values instead of
  filling empty ones, and a `DELETE` is `destructive` as today. A `down.sql` runs as today, only through its own plan and in one transaction.
- **The feature.** An older build refuses to start on the newer Control Store
  (`schema_newer`), as after every bundle: the way back is a newer build without the feature, or
  the copy from before the upgrade. A run stays `running` until a build that knows it is there again; in
  the target nothing is open but the unfinished start in the event log. A Control Store restored from
  before the run does not know it at all: the target's event log then shows an unfinished migration, and an older
  build may not run its statement (§4).

## Consequences

- No new checksum version, no change to a frozen format and no change to the
  ledger of a target.
- The operations engine learns one new thing: an operation that gives the
  worker back on purpose. Only this kind of migration uses it.
- A run writes one event per piece into the target: 8 million rows are 800
  small rows in large pieces, and never more than 20,000 (§4).
- Each piece reads its range twice, and the brake adds a few small reads.
- The rule "no unbounded backfills in a schema transaction" keeps its place
  and gets an answer that authors can use.

## Alternatives

- **A new manifest field and `c2`.** Cleaner to read, but every tool that
  computes a checksum would have to learn a second version for one feature.
- **A loop in a `DO` block or a procedure with `COMMIT`.** No brake, no
  pause, no progress, and the engine cannot see what it does.
- **ExponetDB cuts any `UPDATE` by itself.** It would run a text nobody
  reviewed.
- **Letting only the test decide** (`WHERE new IS NULL … LIMIT n`, until no
  row is left). Needs no key, but every piece searches the table again, a value that stays
  null runs for ever, and "how far" could not be told.
- **An operation that keeps the worker for hours.** Needs OD-83 first and
  would still stop at every update.

## Proof before it is accepted

On PostgreSQL 16, 17 and 18: the worker killed before, during and after
`COMMIT` in many rounds with every row checked for exactly one change; writes
of an application meanwhile, also rows it already writes in the new form; a deferred trigger;
a key with the smallest value; a migration given up and planned anew; a lost lease; a paused run over a restart; each
brake measurement made to happen and to end; an older build that meets a
running and a paused run; a target restored to an earlier point in the
middle of a run. One run over several million rows, with the waiting times of a
second client measured with and without the brake.

[OBSERVED] That run, 2026-12-23, PostgreSQL 17 in a small container, 3,000,000 rows, two clients that each change
one random row again and again:

| Beside them | It took | 99 % of their writes took at most | The slowest |
|---|---|---|---|
| nothing | | 3 ms | 40 ms |
| one `UPDATE` of all rows | 11 s | 10.9 s | 10.9 s |
| the run in pieces without its brake and its rests | 24 s | 8 ms | 133 ms |
| the run in pieces | 44 s | 5 ms | 236 ms |

Every row was changed exactly once, in 315 events. No standby and no archiving took part. The slowest single writes of the two
runs in pieces do not differ in a way that one run each could show.

## Pieces of work

1. The form, the refusals and the plan (no execution).
2. The engine: slices, pieces, progress, brake, crash behavior (the bundle).
3. Pause, continue and stop in REST, command line and Web App. MCP only as far
   as its list of tools has room.
