# ADR-0043: A second server follows the primary and takes over by hand: the old primary is fenced inside PostgreSQL, and every step carries an epoch

| | |
|---|---|
| Status | **Accepted for development** (owner decision on OD-12, 2026-12-22: option (b)). Built: the host-side steps and their lab (§8, piece 1). Not built: everything else in §8 |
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
- systemd starts PostgreSQL again after a crash or a reboot, without asking
  anyone.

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
nothing.

### 2. The fence is PostgreSQL's own: `standby.signal`

A server whose data directory holds `standby.signal` starts as a standby and
refuses every write, whoever starts it and however. **Fencing** a primary is:

1. check the server's configuration (below), empty the connection to an
   upstream, and write `standby.signal` durably while the server still runs
   (neither has an effect yet);
2. stop the server (a fast shutdown, which first sends the last WAL to a
   connected standby);
3. start it again. It is now a read-only server without a primary;
4. wait until it has replayed all WAL it has, and report where its history
   ends: system identifier, timeline, position.

A crash or a reboot between any two of these steps leaves a server that is
either still the only primary or already read-only. Because the fenced server
runs, a standby that had lost the connection fetches the missing WAL from it.

One thing ends the read-only state from inside: a **recovery target**
(`recovery_target_time` and its siblings), which a restore to a point in time
leaves in the configuration. With one, a standby ends its recovery by itself.
So before a fence, a promotion and a follow, the step reads the loaded settings
and the files the next start will read, and refuses, with nothing changed:

- a recovery target;
- `primary_conninfo`, `primary_slot_name` or `recovery_target_timeline` set
  anywhere but in ExponetDB's own file (`postgresql.auto.conf` would win);
- `hot_standby` off;
- a line PostgreSQL refuses, or a setting that waits for a restart: the start
  could fail, or change more than the plan said.

A recovery target written after the fence, by a person or another tool, is not
caught until the next step.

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

If PostgreSQL crashes inside the promotion, it can come back as a primary that
still writes on the old timeline, beside files of the timeline that never
began. The old primary is fenced, so there is still only one writer. A repeated
promotion finds this state, takes the server back into recovery on its own
timeline and promotes it again; what was written meanwhile stays.

**The promotion is the point of no return.** Before it, a switchover can be
given up (§5). After it, the only way back is another switchover.

### 4. Every step carries an epoch

Each switchover has a number, the **epoch**, that only grows. Before a member
acts it writes the epoch and its part durably to a file outside the data
directory (a copy of the data never carries it along), and it refuses a step
of a lower epoch. Within one epoch a member has one part: the primary is
fenced and then follows, the standby is promoted, or it is held and then
follows.

So a step may be repeated without harm, and a step that arrives late, after
the switchover went on or was given up, does nothing. A damaged epoch file
refuses every step.

### 5. Giving up

A switchover is given up in three steps, in this order:

1. **Hold** the standby in a new epoch. It refuses the earlier promotion from
   then on. If a promotion had been asked for, the server is restarted:
   PostgreSQL forgets the request at a start, so what the server is afterwards
   is final. The slot made for the old primary is dropped. If it turns out to have been promoted, giving up is no longer
   possible, and the switchover goes forward.
2. Fence the old primary in the same epoch (it may never have been).
3. Promote the old primary in the next epoch. It continues on a new timeline,
   and the standby follows it.

The Control Plane starts step 3 only with the node-signed answer of step 1.

### 6. A forced takeover when the old primary is gone

Nothing can fence a server that does not answer. A takeover is then a separate
operation, for a person only, never retried and never automatic:

- the plan shows the last position known of the old primary and the position
  of the standby, and so what may be lost;
- the person states that the old server is switched off, and how they know;
- the member is marked as not fenced until its agent has fenced it;
- when it comes back it holds WAL the new primary never had. It is not made to
  follow; it is built again (§7).

What an old primary does that starts again by itself, before its agent has
heard of the takeover, is [OD-103](../../00-product/open-decisions.md#od-103-an-old-primary-that-comes-back-after-a-forced-takeover).

### 7. Creating, checking and rebuilding a standby

- The host operator maps an **empty** instance for the standby in the agent's
  configuration, as for every instance. The agent never overwrites a data
  directory that holds a cluster; a rebuild removes only one that ExponetDB
  created as a standby and that is not a primary, after a plan that says so.
- The base backup is a supervised engine run (ADR-0037) with fixed arguments.
- The standby logs in with its own role, which can only replicate. The worker
  generates the password when it dispatches the jobs, seals it for the
  standby's host and the SCRAM verifier for the primary's, and keeps neither.
  The connection verifies the server certificate (`verify-full`).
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
  the primary).

"Follows" is reported only when the server streams from the new primary, on
its timeline and through its slot, and has replayed something the new primary
wrote after the promotion. A slot that lost its WAL is replaced.

The pre-check of a switchover refuses, among others: a standby that is not
streaming or far behind, WAL archiving that would not work on the new primary,
WAL that still waits to be archived, a running base backup, settings of the
list above that are too small, and everything the configuration check of §2
refuses, on both servers, so that the operator learns it before the shutdown. A
stalled connection would hold the shutdown until `wal_sender_timeout` (60 s by
default); checking first keeps that pause out of the switchover.

### 8. Pieces

Each can be merged by itself.

| # | Piece | State |
|---|---|---|
| 1 | The host-side steps (`agent/node/internal/replica`) and their lab | built |
| 2 | `replication.inspect@1`; role, timeline and lag of every member shown and recorded | planned |
| 3 | Members of a cluster in the Control Store (a new, additive bundle), registration through a plan | planned |
| 4 | Create, check, rebuild and remove a standby | planned |
| 5 | The switchover: capabilities, operation, pre-check, giving up | planned |
| 6 | Web App and CLI, both under the same names | planned |
| 7 | The forced takeover (after OD-103) | planned |
| 8 | One hundred switchovers through the Control Plane, with real agents in containers; the runbook for real servers | planned |

A guided upgrade to a new major version of PostgreSQL gets its own decision;
physical replication does not cross major versions.

### 9. Automatic failover: not built, and not recommended with two servers

Two servers cannot tell a dead peer from a cut line. Deciding that needs a
majority, so a third, independent voter, and a primary that stops writing by
itself when it loses the majority. That is what Patroni with etcd does, and it
makes the database's ability to write depend on a second system. The
recommendation is: no automatic failover. If a commitment to customers ever
needs it, adopt Patroni with three voters on three hosts instead of writing
our own, and let ExponetDB observe it.

## Evidence

The lab (`agent/node/internal/replica/lab_pglab_test.go`, build tag `pglab`)
switches pairs of real PostgreSQL 16, 17 and 18 servers back and forth while
clients write to **both** servers all the time. At random it cuts and stalls
the replication link, crashes servers, loses orders, loses answers, delivers
orders late, cuts steps short, and gives switchovers up. After every round:
exactly one primary, the other follows it, and every row a server had confirmed
is on both. At the end both hold the same rows. Directed tests cover each
refusal of §2, the crash inside the promotion, and slots that are lost or still
in use.

On 2026-12-22, 400 rounds passed in two runs (seeds 20261222 and 77001): 341
switchovers, 59 given up, and none of about 65,800 confirmed rows lost.

The lab was checked against broken versions of the steps. It fails when any of
these is taken out: the epoch rule, the promotion gate, `standby.signal`, the
restart in Hold, the configuration check, the slot before the promotion, the
second promotion after a crash, the replacement of a lost slot, the end of a
sender that still holds a slot, the proof in Follow, and the restart of a
server that was started to stay on its timeline. It does not fail without the
wait in §2 step 4: PostgreSQL accepts connections only after it replayed its
local WAL, so that wait is a second safeguard.

**Not proven by the lab:**

- two machines, systemd and a power loss: `pg_ctl` stands in for the service
  manager, and both servers share one host;
- the Control Plane as the conductor: a test program follows this ADR. Piece 8
  closes this;
- the agent's process killed inside a step: the lab ends a step early through
  its deadline, at random points;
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
  keeps that data directory until a person removes it.
- **Synchronous replication as the fence.** An isolated primary could then not
  confirm a write, but with two servers every outage of the standby would stop
  all writes.
- **Logical replication.** It does not carry DDL, sequences or roles. It is a
  candidate for major upgrades, not for this.
