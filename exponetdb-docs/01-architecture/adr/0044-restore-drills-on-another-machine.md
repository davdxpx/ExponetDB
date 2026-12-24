# ADR-0044: A restore drill can run on another machine: the host's own file and the cluster's backup policy have to name each other

| | |
|---|---|
| Status | **Accepted for development** (2026-12-22). Sections 1 to 3 are built (a machine that does not hold the cluster); section 4 is not |
| Builds on | [ADR-0014](./0014-node-agent-outbound-mtls.md), [ADR-0024](./0024-node-trust-model.md), [ADR-0037](./0037-durable-long-running-node-capabilities.md), [ADR-0038](./0038-restore-plans-drills-and-offline-runbooks.md), [ADR-0042 §6](./0042-agent-updates-through-exponetdb.md#6-what-has-to-hold-so-that-the-return-works) |
| Related | [ADR-0043](./0043-second-server-and-switchover.md): the same file says which cluster a standby host may receive |

## Context

The weekly drill restores into scratch on the cluster's own server. That
proves the backup, not that the loss of the server can be survived: the engine,
its configuration, the repository key and the network path are the ones that
would be gone. The drill's record says so today.

A node acts only on instances its operator mapped, and the root helper checks
each one's data directory. A machine that does not hold the cluster has none,
so it refuses. Lifting that refusal widens what a node may be asked to do, and
the Control Plane must not be the one that lifts it.

## Decision

### 1. Two sides name each other

- **The host.** A root-owned file, `/etc/exponetdb-node/foreign-clusters.json`,
  lists clusters whose primary lives elsewhere and what this host may do for them:

  ```json
  {
    "schema": "exponetdb.node-foreign-clusters/v1",
    "clusters": [
      { "localName": "17/main", "systemIdentifier": "7000000000000000001",
        "use": "drill", "engineUser": "postgres" },
      { "localName": "17/main", "systemIdentifier": "7000000000000000001",
        "use": "standby", "instance": "17/main" }
    ]
  }
  ```

  Nothing the Control Plane sends changes it. One entry allows one use; the pair of system
  identifier and use is unique. A missing file allows nothing. An entry with a use this agent
  does not know is ignored, the others count. Any other fault in the file refuses every use and
  leaves the host's own instances alone. It is read again for every job, by the root helper only:
  the helper alone decides, and the file is readable by root only. The `instance` of a standby is
  looked up when a job uses the entry, so a wrong standby entry does not switch off drills.
- **The Control Plane.** The cluster's backup policy names the drill node (`drillNodeId`),
  through the plan a policy change has already (on a nonprod cluster that plan needs no
  approval). A client that does not know the member and leaves it out is refused while one is
  set; only an explicit `null` clears it. The current primary's node is refused as drill node.

With the host's entry alone, a compromised node of low value could offer itself
and report drills that never ran. With the policy alone, a taken-over Control
Plane could choose any host. Neither is enough by itself.

It is a file of its own because `config.json` is read strictly: after a return
to an older agent (ADR-0042) a new member there would keep that agent from
starting. An older agent refuses a cluster that is not mapped, as today.

`engineUser` is neither root nor the agent's user, and a `pgbackrest.conf` that others can read
refuses the drill. The `standby` entry belongs to [ADR-0043](./0043-second-server-and-switchover.md);
every member's host needs one, because the roles change.

### 2. What the host then does

`restore.prepare@1`, `restore.execute@1` and `@2` keep their contracts. The helper looks for the job's
system identifier among the instances mapped in its own configuration:

| The cluster on this host | Purpose | Answer |
|---|---|---|
| mapped | any | as today, also when its server is stopped. The file is not read |
| not mapped | drill | allowed with an entry, refused without |
| not mapped | recovery | refused, as today |

So an incident recovery on the cluster's own server never depends on the new file. A mapped standby is
section 4.

For a drill by entry more holds than on the cluster's own server:

- The engine user comes from the entry, the PostgreSQL major from the chosen backup; its binaries must
  be installed. The restored `PG_VERSION` is compared as today.
- It starts only while no other restore runs on the host. The helper asks for twice the backup's size, at the preparation and
  at the start, and refuses a size it does not know.
- Every abort (cancel, time, disk) kills the temporary server at once instead of stopping it cleanly,
  because nothing of it is kept.

**No copy stays.** The run empties the copy's directory itself before it writes its outcome: until then its
status is "running", and a failed removal makes it `failed`. The directory belongs to root, so the helper
removes the rest: when the run's status is read, before the next drill starts, and by itself at its start and
every hour. So it also removes what a kill, a power loss or a failed removal leaves, without any job; the agent
wakes the helper when it starts and every hour, which covers a reboot and a helper that was killed. One pass holds the
helper for five seconds at most. A copy that cannot be removed refuses the next drill by entry, and the run's status says so. It knows such a copy by a marker
that it writes beside the run's record before it creates the directory, so it never touches a recovery or a
copy on the cluster's own server. An older agent does not look for copies: after a return to one (ADR-0042)
only the copy of a run that was killed around the return could stay, until a newer agent is back. A later `restore.discard@1` finds nothing and
says so, which old and new Control Planes accept.

**Only a drill.** For a cluster that is not mapped every other capability refuses as today. The refusals use
the job's error text with one fixed beginning, which the Control Plane recognizes; the closed list of refusal codes stays.

### 3. What the Control Plane does

- A drill, scheduled or started by a person, runs on the policy's drill node
  when there is one. When that node cannot, the drill does not move to the
  production server: it is refused with a reason, and `backup_drill_overdue`
  opens after nine days. A person cannot name a third node in a request.
- It can be planned while the cluster's own server does not answer; that is the
  case it is for. The cluster's name on its own server comes from that server's last report, or, where its agent runs
  without its PostgreSQL and reports nothing, from the plan that set the policy. The comparison then reads `not_run`, and the restored copy is
  judged by its own count and shown as "not compared". Today the planner, the schedule and the
  discard look for the node that has the cluster mapped; they take the restore's node instead.
- The record says on which machine it ran. Only a drill on another machine, from
  a repository that is not on the cluster's server, is shown as proof that the
  loss of the server can be survived. A repository of the type `posix` or `s3_compatible` never counts as such:
  its place is not known.
- The tier of a drill machine counts every cluster whose policy names it, for grants, for the policy of its node and
  where the server is shown.
- A copy recorded on a machine that was given up holds up no drill on another server; its warning ends when the
  server is retired.
- A drill and a switchover of the same cluster will exclude each other (with ADR-0043's switchover).

### 4. Second step: the machine of a standby

A second database server (ADR-0043) can be the drill machine too. That is decided here and built after
ADR-0043's pieces, because it needs more:

- A mapped cluster with `standby.signal` needs the `drill` entry, and a recovery there is refused.
  `standby.signal` alone decides: the `pg_control` of a fresh base backup still says "in production".
- The Control Plane checks the member's role when it plans and again when the job starts: after a
  switchover this machine is the primary, and the drill does not run there.
- The free space never falls below an absolute floor, on the filesystem of `pg_wal` too: received WAL that is
  not replayed is limited by no setting. The floor is `max_slot_wal_keep_size` plus `max_wal_size`,
  read with `postgres -C` as the data's owner; without a limit on the first the drill is refused.
- A promotion during the drill (`standby.signal` disappears) stops it at once.
- The restored server fetches WAL without the standby's asynchronous spool (`archive-get` only;
  `restore` does not know that option).
- An older agent there would drill without asking the file, because the cluster is mapped. The Control Plane
  names and uses only a node whose agent states the version that brings these rules.
- Such a drill proves the loss of the primary, not of both machines. The record says that.

## What a taken-over Control Plane gains

It signs jobs, so assume it can send any job the contracts allow.

| It wants | On the drill machine |
|---|---|
| rows of production | Not returned. A drill does answer with names of databases, schemas, tables and roles, sizes, row numbers, check results and a redacted excerpt of the engine's output, as on the cluster's own server. With `rowCounts` it can ask for the number of rows of a named table and whether it lies within bounds, never for a condition on its content. The temporary server has no network listener |
| another cluster | Refused: not in the file, or the stanza's system identifier differs |
| the repository's key or credentials | Never sent or returned; a job names a repository, the host has the rest |
| a copy that stays | No: the run and the helper remove it without being asked. With drills one after another there is a copy most of the time, on a machine whose root could read the backups anyway |
| the code of the restored database | The checks call only functions of PostgreSQL and its installed extensions; triggers, event triggers and background workers of the restored cluster do not run ([`restore.md`](../../09-backups-and-restore/restore.md)). As a second line the machine's firewall lets out only what the agent, the repository and updates need |
| harm to the backups | Not where the credentials can only read (below) |
| harm to production | On a machine for drills only: less than before. On a standby's machine: load beside the standby, within its reserve |
| its own code there | No capability runs a command, and an agent update needs the owner's signature (ADR-0042) |

So it gains one thing: load on a second machine.

**What a lying drill node gains.** A passed drill is the signed word of one node. Whoever has that
machine can report drills that never ran. The comparison with the source catches counts that are too small, and only while the source
answers; it does not catch invented ones that are large enough. Two sides naming each other limits who can lie; it does not
prove the drill.

**The new risk is the machine itself.** Whoever has root there has the key of
the repository, and with it every backup, not only the last copy. That does not
need the Control Plane, and no rule in ExponetDB prevents it. Therefore:

- the machine is kept like the production server: same operator, same updates, no
  other tenants, no inbound service except administration, and in the same legal
  area, because it holds the same personal data;
- on a machine for drills only, the storage credentials can read and list, not write or delete:
  the drill uses only `info`, `restore` and `archive-get`, and the temporary server has
  `archive_mode` off. A standby's machine cannot be limited so, because it must archive after a
  switchover;
- its outbound connections are limited to the Control Plane, the repository and updates;
- the scratch directory is on an encrypted volume where the provider offers one;
- when the machine is given up, its credentials are revoked and the repository key
  is treated as known to whoever gets the disk.

## Which machine

Section 4 allows the second database server. It has the right PostgreSQL major, holds the same data anyway and
needs the repository after a switchover, so the drill adds no machine.

A machine for drills only is the alternative where no second server exists. It
needs the same PostgreSQL major, the same version of the operating system's sorting rules (else
indexes over text look damaged), the packages of the extensions in use, pgBackRest, the agent, a repository it can
reach from outside the production server, and at least twice the largest backup
free.

## Consequences

- A repository on the production server's own disk cannot be drilled elsewhere.
- Two more places can be wrong. The Control Plane refuses with the reason of its side; a refusal
  of the host says so (`drill_host_refused`), and the cause is in the journal of its helper.
- Per drill the backup is transferred to the other machine.
- No Control Store bundle: the policy's body takes the new member.

## What is proven, and what is not

With real PostgreSQL 16 and 18 and pgBackRest, two helpers in one container (`TestPglab`, second host): a drill
by a helper without any instance while the cluster's server is stopped, all checks passed; a run killed in the middle
and an aborted one, after which neither a copy nor a server is left. With a simulated host: every row of
both tables above, one drill at a time, a mark that is not root's. With a real Control Store and simulated
nodes: the policy, the drill while the cluster's node is silent, the refusals.

**[ASSUMPTION]** until tried on a real second machine: the agent's systemd sandbox there, storage credentials that can only
read, an older agent beside the new file, the network and the price.

## Alternatives considered

- **The Control Plane sends the permission in the job.** A taken-over Control
  Plane would write it itself.
- **A new member in `config.json`.** Needs two releases, and a return to an older
  agent would leave the host without one.
- **A fresh cloud machine for each drill.** Nothing stays behind, but ExponetDB
  would hold a provider token that can create and delete machines, and hand the
  repository key to each new one.
