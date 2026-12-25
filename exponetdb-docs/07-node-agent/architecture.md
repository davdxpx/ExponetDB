# Node agent architecture (`exponetdb-node`)

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 5 |
| Read before | [`../00-product/constitution.md`](../00-product/constitution.md) C-21, C-22; [`security.md`](./security.md) |
| Decision | [ADR-0014](../01-architecture/adr/0014-node-agent-outbound-mtls.md) |

## 1. Purpose and limits

The node agent runs on every agent-managed database host. It performs the
host-level work that SQL cannot do or that needs superuser: PostgreSQL service
control, configuration, TLS material, roles and `pg_hba`, extensions, packages of
the PostgreSQL stack, backups and restores, host metrics and log inspection.

**[DECIDED]**

- The agent exposes a **finite, versioned catalog of typed capabilities**
  ([`capabilities.md`](./capabilities.md)). There is no shell, no generic command
  execution, no arbitrary SQL, no file read/write API (C-22).
- The agent has **no listening network port**. It dials out to the gateway over
  mTLS and pulls jobs (§3).
- The agent is not an orchestrator: it does not install the OS, manage users
  other than its own, run containers, or touch anything unrelated to PostgreSQL
  on that host.

## 2. Processes and privilege separation

**[DECIDED]**

```
                       ┌─────────────────────────────────────────────────────┐
  gateway (mTLS) ◀────▶│ exponetdb-node        user: exponetdb-node (no shell, no sudo) │
                       │  · protocol client, job journal, capability dispatch           │
                       │  · PostgreSQL local socket (peer → role exponetdb_node)        │
                       │  · reads /proc, statvfs, PostgreSQL logs (group adm/postgres)  │
                       └───────────────┬─────────────────────────────────────┘
                                       │ Unix socket, typed requests (no strings executed)
                       ┌───────────────▼─────────────────────────────────────┐
                       │ exponetdb-node-helper   user: root, no network       │
                       │  fixed operations only:                               │
                       │   systemctl reload|restart|status postgresql@<v>-<c>  │
                       │   install file to allowlisted path (TLS, conf. frag.) │
                       │   apt operations for allowlisted packages             │
                       │   (later) backup engine invocations with fixed argv   │
                       └─────────────────────────────────────────────────────┘
```

- **`exponetdb-node`** (network-facing, unprivileged): runs as a dedicated system
  user without login shell and without sudo. It is a member of the groups needed
  to read PostgreSQL logs and to connect over the local socket. It connects to
  PostgreSQL via the Unix socket with `peer` authentication mapped to the
  PostgreSQL role `exponetdb_node` (superuser, local only), and only executes SQL
  that is compiled into capability implementations, with parameters bound.
- **`exponetdb-node-helper`** (root, local-only): a separate small binary
  started by systemd with socket activation, accepting requests only from the
  agent's UID (checked via `SO_PEERCRED`). It implements a fixed enum of
  operations with strictly validated arguments (unit names from a pattern,
  destination paths from an allowlist, package names from an allowlist, versions
  matching a regex). It never invokes a shell; it calls `execve` with fixed argv
  arrays. Its whole job is to make "the agent is compromised" not equal "root".
- systemd hardening for both units: `NoNewPrivileges`, `ProtectSystem=strict`
  with explicit `ReadWritePaths`, `ProtectHome`, `PrivateTmp`,
  `RestrictAddressFamilies` (the helper: `AF_UNIX` only), `CapabilityBoundingSet`
  minimal, `SystemCallFilter=@system-service`.

**[DECIDED]** (Wave 5 Phase 4, G5 record C10) How the helper keeps "the
agent is compromised" from meaning "root":

1. **RPC** `exponetdb.helper/v1`: a Unix stream socket (systemd socket
   activation, mode `0660`, group of the agent user), one request per
   connection, a 4-byte big-endian length then strict JSON (at most 1 MiB,
   exact member names) each way, deadlines on every read and write. Without
   socket activation the helper creates the socket only in a directory of
   root's that no one else can write (Phase 4 review). Requests are served
   one at a time; one waits at most 30 s for the one before it, so an effect
   never happens long after its caller gave up. For the same reason the helper
   looks whether the agent still holds its end of the connection before it
   checks a request, and again right before an effect is recorded: a request can
   lie on the socket until systemd starts the helper. An effect that began is
   carried to its end, whether the agent is still there or not; so is the restore
   of `pg_hba.conf` after a write whose rules the agent rejected. A connection
   closed without a request is how the agent learns that the helper runs.
2. **Caller**: `SO_PEERCRED` must name the agent user's uid (`agentUser` in
   the root-owned operator configuration); any other uid, root included, is
   refused before the request is read.
3. **Every operation carries its signed job.** The helper verifies the
   envelope itself with **its own trust**: a root-owned file
   (`/etc/exponetdb-node/helper-trust.json`, in a directory no one else can
   write) holding the node and the trusted job keys (and the installation,
   for the operator's reference), never the agent's state. It checks the
   signature, the node, the validity window against its own synchronized
   clock (the agent's rule), the arguments against the embedded schema, and
   that the operation is the one the job's capability needs. A compromised
   agent can only replay a signed intent, and only within its window.
4. **No free parameter.** The request names an operation and the job; every
   unit, file, package and value comes from the operator configuration and
   the signed arguments, rendered by the helper (a configuration fragment
   from typed parameters, an HBA block from typed rules, both by
   `internal/pgfiles`, which the agent also uses to inspect). Unit names,
   paths and package names are checked against patterns and allowlists
   again. **No parameter that is a directive, runs a program, loads code or
   names a path is ever written** (Phase 4 review): `include`,
   `include_dir`, `include_if_exists`, every `*_command`, `*_library`,
   `*_libraries`, `*_provider`, `*_file`, `*_dir`, `*_directory`, `*_path`
   (but `search_path`), `*_conninfo`, `*_keyfile`, `unix_socket_*`, the
   procedural languages' start-up hooks, `port`, `data_directory`,
   `hba_file`, `ident_file`, `config_file`, `allow_system_table_mods` and
   `session_replication_role`, in a fragment or as a role setting; the
   contracts, the agent's schema check and the helper's renderer apply one
   rule (`tooling/fixtures/node-parameters/denied.json`). pg_hba names are
   quoted (only `all` is the keyword) and addresses parse as CIDRs. The
   helper reads the cluster's `system_identifier` itself from
   `global/pg_control` of the mapped data directory and refuses a job whose
   cluster has another one (`precondition_failed`): it acts on the instance
   the job names or not at all.
5. **One effect per job.** The helper keeps its own hash-chained ledger
   (`/var/lib/exponetdb-node-helper/effects.log`): an effect is recorded,
   synced, right before it happens and after the operation's read-only
   preconditions held, so a failed precondition never spends the job. A job
   id that had an effect is refused (`replayed`); the HBA restore is the one
   documented second step, only right after that job's write and only while
   the file is still exactly what the write produced. Each record keeps the
   job's signed `issuedAt` and `expiresAt`: the helper's clock must not fall
   behind the highest `issuedAt` by more than 30 s (the agent's rollback
   rule), and a record is dropped only seven days after its job expired,
   with the cutoff following signed time, as the agent's journal does.
   **[DECIDED]** (review finding F7, 2026-10-08) **Initialization rule
   `exponetdb.helper-ledger/v1`.** The ledger is created once, durably
   (created exclusively, synced, its directory synced), by the helper's
   first `serve` that finds neither the ledger nor its initialization
   record; the record (`helper-ledger.json`, root-owned, `0600`, beside the
   trust file, so outside the state directory) is written right after and
   names the ledger and the time. From then on a missing ledger is **lost**:
   `serve` logs it, keeps serving the read-only operations and refuses every
   effect operation (`failed`, "the effect ledger is broken"); it never
   recreates, empties or replaces a ledger. A ledger without a record (a
   helper of the previous release, which created its ledger on open) gets
   its record at the next start. `exponetdb-node-helper ledger init` is the
   operator's explicit act for a helper that never performed an effect
   (its state directory was recreated before the first job) or that serves
   a node enrolled again as a new one; it refuses an existing ledger
   ([`node-runbook.md` §8](../12-operations/node-runbook.md#8-replay-state-missing)).
   The rule is the helper's own, not the trust bootstrap's, because
   `trust` does not know the state directory `serve` uses (a `serve`
   setting) and the socket may start `serve` before or after `trust` runs;
   a helper that never served never performed an effect. Residual: losing
   the record and the ledger together (the trust directory and the state
   directory) before the start that would notice reads as a first start.
6. **Trust lifecycle**: right after enrollment the operator runs
   `exponetdb-node-helper trust --agent-state <dir> --expect-key <fp>…` as
   root, which copies the node and job keys of the freshly enrolled agent,
   prints each key's fingerprint and writes nothing unless every key is one
   the operator expected (the job key fingerprints the Control Plane shows);
   it is also the recovery if the two ever disagree, and it creates nothing
   in the agent's directory. `trust --show` prints the helper's keys. Later
   key rotations reach the helper only as a signed `config.update@1` job
   verified by its current trust (`trust.update`). The agent calls `trust.update` before it changes
   its own state, so a failure leaves the helper trusting no key the agent
   does not (fail closed).
7. **Execution**: absolute binaries from a fixed list (`systemctl`,
   `dpkg`, `dpkg-query`, `apt-cache`, `apt-get`), argv built inside the helper, an
   environment of `PATH=/usr/sbin:/usr/bin:/sbin:/bin`, `LC_ALL=C` and
   `LANG=C` plus the variables that turn off pagers, colors and prompts,
   `/` as working directory, no standard input, standard error discarded,
   a timeout (60 s, a restart 10 min; a restart that times out is
   `outcome_unknown`, since systemd's job may still run), a 1 MiB output
   cap; never a shell. A stop waits for the requests in flight; it never
   interrupts one (`TimeoutStopSec` covers a restart, Phase 6 packaging).
8. **Files**: every path is opened component by component from `/` with
   `O_NOFOLLOW` (a symlink anywhere is refused), files are read and replaced
   relative to the open directory (`openat`, `renameat`), never resolved by
   path again, so a directory swapped after the check does not redirect the
   write; reads never block (a FIFO or device in a managed file's place is
   refused as not a regular file); new content goes to an exclusive temporary file in the same
   directory, is synced, renamed into place and the directory synced; the
   previous content is kept next to it (`<name>.exponetdb-previous`), and a
   digest precondition from the signed arguments must match the current
   content first. A file the helper creates for PostgreSQL belongs to the
   owner of the data directory; only permission bits are ever written, never
   setuid, setgid or sticky. **[DECIDED]** (Wave 5 review, F6) The previous
   copy is durable (synced, renamed, the directory synced) before the file
   itself is renamed; a file that did not exist has no copy (a stale copy of
   an older change is removed), and restoring it removes the file. A
   replacement can fail after its rename (at the directory sync), so an
   error never means "file unchanged".
9. **TLS pair** **[DECIDED]** (Wave 5 review, F6): PostgreSQL refuses a key
   that is not its certificate's at a start (and keeps its old pair at a
   reload), so `tls.install` changes the key and the certificate together
   or not at all, across errors and crashes of the helper. Before the
   first file of the pair is touched, the helper writes an installation
   record, `/var/lib/exponetdb-node-helper/tls-install.json` (root, `0600`,
   synced and its directory synced; canonical JSON on one line with a
   SHA-256 checksum over the record without it): schema
   `exponetdb.helper-tls-install/v1`, state, job id, cluster, and for the
   key and the certificate the path of the operator's mapping (never of the
   job), whether the file existed, and the digest, owner and mode of the
   previous and of the new content. It never holds the private key: digests
   only. Then the previous contents are kept (item 8), the key and the
   certificate are installed (each synced, renamed, the directory synced),
   the record is marked `committed` and removed, and the staged key is
   deleted.

   | Record state | Meaning |
   |---|---|
   | `prepared` | unfinished: the pair may be old, new or mixed on disk |
   | `committed` | both files hold the new content, durably |
   | `restored` | both files hold the previous content (or are absent, as before), durably |

   **Recovery** settles a `prepared` record from the record alone, when the
   helper starts (before it serves or compacts its ledger) and before every
   other change it is asked for:

   | Found on disk | Recovery does | Then |
   |---|---|---|
   | both files hold the new content | syncs both files and their directories | `committed` |
   | anything else (old, mixed, a file missing or foreign) | puts each file back exactly: the previous content from `<name>.exponetdb-previous` (only when its digest is the recorded one) with the recorded owner and mode, or removes a file that did not exist; syncs; reads both back | `restored` |
   | a recovery step fails (a disk error) | nothing more; the record stays `prepared` | every change refused, tried again before the next one |
   | a record that cannot be trusted (unreadable, not canonical, wrong checksum or schema, not root's `0600`, or naming files the operator no longer maps) | nothing; never guessed | every change refused until the operator resolves it ([node runbook §7](../12-operations/node-runbook.md#7-an-interrupted-tls-installation)) |

   It also removes what a crash between a temporary file and its rename
   left of the pair (`.<name>.exponetdb-<16 hex digits>`, possibly the new
   private key). A settled record is removed. Recovery is not the job run
   again: it needs no job and accepts none (an expired job authorizes
   nothing), admits no effect and never touches the ledger, so the job
   stays spent (`replayed`). A change refused because an installation is
   unsettled is refused before its effect is admitted: its job is not
   spent. Reads are still served. When an error interrupts an installation
   in the helper, recovery runs at once and the answer says what is on
   disk: the new pair (a result) once it is committed, the
   previous pair (`failed`: "the previous key and certificate are in
   place"), nothing changed (`failed`), or not yet settled
   (`outcome_unknown`); a refusal never carries a path or file content.
   **[DECIDED]** (correction review, rounds 1 and 2) When both files hold
   the new content, recovery (the immediate one and the one after a
   restart) writes them again, fresh and durably, with their recorded owner
   and mode, before the record says committed: a sync that failed after a
   rename may have lost what it was writing, and a second sync on a new
   descriptor proves nothing (Linux reports a writeback error once).
   Writing the same content again passes through no mixed pair whatever
   fails meanwhile; anything other than a complete new pair puts the
   previous pair back. Tested by an error injected before and after every file
   sync, rename, unlink and directory sync of an installation, by a helper
   process killed at each of those points and started again (previously
   missing files included), by a second error at every step of the
   recovery that follows a first one once both files hold the new pair, and
   on PostgreSQL 16, 17 and 18 (`internal/helper/tlspair*_test.go`).
   Residual (correction review, round 3): an installation interrupted while
   the pair is mixed (the new key in place, the certificate not yet) whose
   restore fails again stays mixed, the record prepared and the answer
   `outcome_unknown`, until the next settling (the next change or a helper
   start); a PostgreSQL restart in that window fails on the mismatch.

**Residuals** (Phase 4 review, stated, not solved):

- At the trust bootstrap the agent's state is the agent's word: a
  compromised agent at that moment can plant its own job key, which is why
  the operator compares fingerprints (`--expect-key`).
- A key retirement reaches the helper only through the agent: a compromised
  agent can withhold it, and the helper keeps trusting the retired key
  until the operator compares `trust --show` with the Control Plane and
  runs the recovery.
- The agent holds a PostgreSQL superuser (§3 of security.md) and through it
  the PostgreSQL OS user; files and directories that user owns (the Debian
  configuration directory, the data directory) are within a compromised
  agent's reach. The helper's preconditions and file checks keep the agent
  from **root**, not from PostgreSQL's own files; the operator configuration
  refuses an agent user that owns a data directory.
- `tls.install` keeps the replaced key as `<key>.exponetdb-previous` (mode
  `0600`, the data directory's owner) for one rotation.
- **[DECIDED]** (Wave 5 review, F6) Between the key's rename and the
  certificate's (two renames and a sync), the files on disk are a mixed
  pair until the installation completes or is settled. The helper is
  socket-activated: after a power loss in that window, a PostgreSQL that
  systemd starts before the agent's first helper call refuses to start
  (`could not load private key file … key values mismatch`) until the
  helper has started and settled the record; the operator starts it with
  `systemctl start exponetdb-node-helper.service`
  ([node runbook §7](../12-operations/node-runbook.md#7-an-interrupted-tls-installation)).
  Ordering the helper before PostgreSQL at boot is packaging work, not done.
- A crash test kills the process, which loses no written page; the
  durability against a power loss rests on the syncs, which the fault
  injection covers (an error at each sync), not on a power cut.

| Operation | Authorized by | Effect | What the helper does |
|---|---|---|---|
| `service.status` | `service.status@1` | — | `systemctl show` of the mapped units, the agent and the helper; a unit that is not loaded reports its load state; `since` is the last state change |
| `service.restart` | `postgres.restart@1` | yes | `systemctl restart` of the mapped unit (fast shutdown); a timeout is `outcome_unknown` |
| `config.patch_fragment` | `postgres.config.apply@2` | yes | the managed include fragment (OD-20): only the job's parameters change, every other line stays byte for byte, a line ExponetDB did not write is refused ([capabilities.md §6](./capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1)); keyed digest precondition, new file `0640` |
| `files.digest` | `postgres.config.inspect@2`, `postgres.config.plan@2`, `postgres.hba.inspect@2` | no | the helper's keyed digests (`kd1`, its own `digest.key`) of the managed fragment and `pg_hba.conf`; nothing of their content |
| `hba.write`, `hba.restore` | `postgres.hba.apply@2` | yes | the marked block in `pg_hba.conf` (inserted at the top when absent, foreign lines byte for byte), keyed digest precondition; the restore as above |
| `tls.generate_key` | `postgres.tls.plan@1` | yes | a P-256 key staged root-only for a day (at most 16), its public key and proof of possession |
| `tls.install` | `postgres.tls.rotate@1` | yes | the staged key (`0600`) and the chain (`0644`), after checking the key, the chain's signatures, validity and the current certificate's fingerprint; both or neither, through the installation record (item 9) |
| `packages.audit`, `packages.plan_update` | `packages.audit@1`, `packages.plan_update@1` | — | the allowlist only; `dpkg-query` (a half-installed package is an error, never "installed"), `apt-cache policy` (as of the host's last list update) and `apt-get -s` without the lock and without writing apt's caches; a downgrade is refused |
| `update.start` | `agent.update.start@1` | yes | copies the release the agent downloaded into its own directory of versions: regular files only, no link followed, the signature before anything else, every digest on the root-owned copy; then records the update and starts the guard. Nothing of the new version runs here |
| `update.status` | `agent.update.status@1` | — | the helper's version and the record of the last update |
| `update.confirm` | `agent.update.confirm@1` | yes | writes `confirmed`, only from `watching` and only when its own version is the target. While an update is open, or its record cannot be read, every other effect of this table is refused |
| `trust.update` | `config.update@1` | yes | the key changes of the job applied to the helper's own trust, toward the job's target set |
| `trust.inspect` | `agent.diagnostics@2` | no | the helper's own job keys (the job is verified against them, so a job a new key signed proves the helper trusts it) |

The operator configuration gains `agentUser` (required by the helper; it
refuses root and a user that owns a data directory) and, per instance,
`tlsCertificateFile` and `tlsKeyFile` (dedicated to the instance; without
them `postgres.tls.*` is refused `not_configured`). No managed path is used
twice, within an instance or across instances; the configuration and its
directory belong to root and no one else can write them.

## 3. Communication model

**[DECIDED]** Outbound only, pull-based:

1. The agent opens an HTTPS/2 connection with mutual TLS to the gateway
   (`https://<gateway>:7443`, private network in V1).
2. `hello` (identity, versions, capability report), then a loop:
   - `heartbeat` every 15 s (health, skew, in-flight jobs);
   - `claim` long-poll (up to 25 s) for jobs;
   - `progress` / `complete` for running jobs.
3. On disconnect: exponential backoff with jitter (1 s → 60 s), buffering of
   heartbeat summaries (last 24 h, downsampled) and of job results until
   delivered.
4. On a stop (SIGTERM: an operator, an update, a restart of the host) the agent
   claims nothing more. A running job that has not reached its effect step ends
   at once and can no longer reach it. One that has gets up to 20 s to end,
   because a change cut off halfway leaves, for example, a setting in the file
   that PostgreSQL never loaded. If a change of `pg_hba.conf` is cut off after 20 s,
   it gets 3 s more to put the previous file back and have PostgreSQL load it, so
   that the file and the rules in effect stay alike; if that fails too, the error
   says so. The agent also puts the file back when the answer of its helper to the
   write is lost. The statement lists each `restore` and `reload` that is proven, so
   the outcome follows from it ([`control-plane.md` §9.6](./control-plane.md#96-verification-by-kind)).
   Whether the root helper has done its part does not matter, a begun effect step
   counts as begun. Then the agent tries once,
   for at most 5 s, to deliver the statement; if that fails, the next start
   sends the stored one. All limits together stay below the unit's
   `TimeoutStopSec` of 30 s. The unit is ordered after the service of its helper,
   so when both are stopped the helper goes last. For the same reason systemd
   does not start a helper while the agent is being stopped: the agent makes sure
   that the helper runs before it begins a change that needs it. If the helper
   dies after that, during a stop, the change does not happen (§2, item 1). A longer
   job (a restart of PostgreSQL) is stated as not finished, and the Control Plane finds out what the host shows.

Why pull instead of the control plane connecting to the agent: no listening port
on database hosts, NAT and firewall friendliness, and the agent controls when it
takes work (it can refuse when the host is unhealthy). Why HTTPS/JSON instead of
gRPC: debuggability, one less toolchain, sufficient for the volume (a few jobs per
day, one heartbeat per 15 s). The protocol is specified in
[`protocol.md`](./protocol.md); its messages are JSON Schemas generated from
`packages/contracts`.

## 4. Local state

| Path | Content | Protection |
|---|---|---|
| `/etc/exponetdb-node/config.yaml` | gateway address, node id, CA bundle fingerprint, capability toggles | root-owned, readable by agent |
| `/var/lib/exponetdb-node/identity/` | private key (generated locally, never leaves), current and next certificate | `0600`, agent user |
| `/var/lib/exponetdb-node/journal/` | job journal (append-only file per job: claimed, started, step done, result) | `0600`, agent user |
| `/var/lib/exponetdb-node/buffer/` | undelivered heartbeats/results | `0600` |
| `/var/log/exponetdb-node/` (journald) | structured logs, redacted | journald |

The **journal** is the agent's memory against double execution: a job id that is
`completed` in the journal is never executed again; a job that is `started` but not
completed after a restart is reported as `outcome_unknown` with the steps that
completed, and the capability's reconciliation decides (§ protocol).

**[DECIDED]** (Wave 5 Phase 2, G5 record C8; implemented in `agent/node/internal`)

- **Operator configuration** (`config`): `/etc/exponetdb-node/config.json`,
  schema `exponetdb.node-config/v1`, owned by root, never writable by group
  or others, and never written by the agent or the Control Plane. It holds
  what the host operator decides: the state directory, the helper socket,
  disabled capabilities (`name@major`) and the **local instance mapping**
  (local name, systemd unit, port, socket directory, data directory,
  `postgresql.conf`, `pg_hba.conf`, the managed include). It is strict JSON
  instead of the YAML of the baseline, because the agent module uses the Go
  standard library only; duplicate or unknown members stop the agent.
- **Agent state** (`state`): in the state directory (mode `0700`, owned by
  the agent user), `state.json` holds the node's ids, the gateway address
  and server name, the pinned root certificate, the trusted job keys and the
  highest accepted `issuedAt`; `identity/keys.json` holds the TLS seed, the
  node signing seed, the node encryption secret and the current
  certificate. Both are written atomically (temporary file, fsync, rename,
  directory fsync), carry a SHA-256 checksum over their canonical content,
  and are `0600`. A damaged file stops the agent until a local operator
  repairs it or the node is re-enrolled; a missing one means not enrolled.
- **Journal** (`journal`): `journal/journal.log` is an append-only,
  hash-chained file of canonical JSON lines (`seq`, `prev`, `hash`), one per
  lifecycle record (`accepted`, `started`, `step`, `completed`, `rejected`,
  `abandoned`, `interrupted`); each is synced before the agent acts on it.
  Only a job whose signature verified is recorded. `journal/nonces.log` is
  the separate nonce cache (7 days). A final line without its newline is a
  write a crash interrupted before the sync (nothing was acknowledged for it)
  and is cut off; any other damage refuses every job with `journal_corrupt`
  until a local operator repairs it.
  **[DECIDED]** (2026-12-23) A **failed write** (a full disk) refuses every
  job the same way, but only until writing works again; no restart is
  needed. A compaction that finds no room for its new file changes nothing
  and refuses nothing. While a record or a statement could not be stored, no job runs.
  Between two jobs, at most once a minute, the agent then does what a start
  does: it proves that the state directory takes 2 MiB durably, opens the
  journal and the nonce cache again (a torn last record is cut off, a file
  whose sync failed is first replaced by a synced copy, and the file must
  still hold the last acknowledged record), and settles the jobs left open
  (protocol.md §4.4) without running one. A file that lost or changed a
  record is damage and is not healed. The helper opens its effect ledger
  again by the same rule before it refuses an effect. Compaction keeps 90
  days of terminal jobs whose capability may change the host, 7 days of
  terminal reads and plans (a capability without an effect step, or a job
  rejected before it was accepted), and every open job, behind a checkpoint
  record.
  **[DECIDED]** (Wave 5 review) The 90 days (and the nonce cache's 7) count
  back from the earlier of the host clock and the highest accepted
  `issuedAt`, never from the host clock alone (protocol.md §4.2 step 4), and
  compaction runs at most daily across reconnects.
- **Journal format 2: the statement and its delivery** **[DECIDED]** (review
  finding F7, 2026-10-08). Format 2 adds three record kinds to the seven of
  format 1: `stated` (`digest`, the sha256 of the exact bytes the buffer
  stores, and the statement's `outcome`; never the statement itself, so no
  secret reaches the journal), `delivered` (the gateway acknowledged it,
  `accepted` or `duplicate`) and `parked` (the gateway refused it for good).
  A job's one statement moves in a fixed order, each step synced before the
  next: buffer write, `stated`, the terminal record (`completed`,
  `rejected`, `abandoned` or `interrupted`), the delivery, `delivered` (or
  `parked`), the buffer removal. A job is therefore never terminal without
  its stored statement, and a statement is never removed before its
  delivery is journaled. The transitions are a closed table keyed by the
  job's position (its last lifecycle kind, then `+stated`, `+delivered` or
  `+parked`); a terminal record must fit the statement (a completion
  carries its outcome, a rejection or an abandonment states `rejected`, an
  interruption states `failed`), and replay refuses anything else as
  `journal_corrupt`. A `started` job without a step may be closed
  `abandoned` from a stored rejection: its start record reached the disk
  although the write failed, so it never ran (correction review, round 2).
  A job the journal holds never gets a statement that was not stored: when
  its statement cannot be stored, nothing is sent; it is settled once
  writing works again, or at the next start. Residual (correction review, round 3): a job left accepted is
  settled with the reason `start_unacknowledged` even when the gateway had
  acknowledged its start and only the start record failed; the verdict
  (never ran, not applied) is right, the reason is the nearest the journal
  can prove. The format-1 transitions (a terminal record without
  `stated`) stay in the table, so a journal of the previous release
  replays; this release never writes them. Compaction drops only settled
  jobs (delivered, parked, or terminal in format 1) and keeps every job
  whose statement still waits for the gateway. The recovery at start that
  continues this order after a crash is protocol.md §4.4.
- **Format and downgrade** **[DECIDED]** (review finding F7): the journal
  format is versioned by its record kinds (`journal.Format = 2`). This
  release reads format 1 and format 2. A release that knows only format 1
  refuses any record of an unknown kind, so after a downgrade it reports
  `journal_corrupt` and **refuses every job** (fail closed) as soon as the
  journal holds one `stated`, `delivered` or `parked` record; it is never
  taught to accept them. A downgrade therefore needs the node enrolled
  again (a new journal), and the upgrade is one way once a job ran.
- **Initialization of the replay files** **[DECIDED]** (review finding F7,
  rule `exponetdb.node-journal-init/v1`): `exponetdb-node enroll` creates
  `journal/journal.log` and `journal/nonces.log` before it spends the token,
  each durably (created exclusively without following a symbolic link,
  synced, the directory synced); files an earlier attempt left are kept.
  An enrolled node therefore always has them, and nothing ever creates them
  on open: `run` and `status` treat a missing one as **lost** replay state.
  The agent then refuses every job (`journal_corrupt` delivery
  rejections), logs and reports why in heartbeats (`lastErrors`), and never
  recreates the file, because recreating it is how one envelope ran twice
  in the experiment that deleted both files of an enrolled node. A node
  enrolled by the previous release that never started has neither file;
  `exponetdb-node journal init` creates them for such a node only: it
  refuses when either file exists, when the host is not enrolled, and when
  `state.json` records an accepted job (`highestIssuedAt`), which proves
  the files were lost, not never created. Lost replay state is recovered
  by enrolling the host again as a new node
  ([`node-runbook.md` §8](../12-operations/node-runbook.md#8-replay-state-missing)).
  The state file's schema is unchanged. Compaction replaces a replay file
  with `rename(2)` of a synced temporary file and syncs the directory; the
  path is never unlinked first, so a crash leaves the old or the new file,
  never none; if the rewritten file cannot be read back, the journal (or
  nonce cache) is broken and keeps every job it knew.
- **Journal budget** **[DECIDED]** (Wave 5 review): each file is capped at
  64 MiB. A simple job takes about 1.6 KB (measured: `accepted`, `started`,
  one step, `completed`), so the journal holds about 41,000 jobs, about 460
  jobs a day over the 90-day retention; a capability with many steps takes
  more. Wave 5 sent jobs on demand only. A full journal refuses a new job
  without breaking (`journal_corrupt`, a delivery rejection, and the reason
  in heartbeats) until compaction frees space.
  **[DECIDED]** (2026-12-23) The agent never holds a replay file in memory:
  it opens and compacts one record at a time and keeps only what it needs to
  refuse a repeated job and to settle an open one. Before, a compaction that
  kept every job of a full journal took about 660 MiB, above the 512 MiB of
  the service, so systemd would have ended the agent at every start. Now it
  takes about 60 MiB. A compaction reads the old file again and checks its
  chain, so damage since the last start is found there and refuses every job.
  **[OBSERVED]** (2026-12-17) The periodic backup catalog refresh (every
  5 minutes, OD-73; one read of the archive status and one list per
  repository) fills a journal of this size in about seven weeks with two
  repositories (864 jobs a day), in ten with one. It then
  never freed itself: no job was accepted any more, so the highest accepted `issuedAt` and with it the cutoff
  stopped moving, and compaction (daily, the first a day after the start)
  had nothing old enough to drop.
  **[DECIDED]** (fix of 2026-12-18) Settled reads and plans are kept
  7 days (`journal.ReadRetention`, the nonce cache's window): replay
  protection needs much less (an envelope is valid at most 60 minutes, and
  the clock may not fall behind the highest accepted `issuedAt`), and the
  control plane's audit holds every job. Jobs whose capability has an
  effect step (or that a later configuration no longer offers) keep their
  90 days. The agent compacts at its first session after a start and,
  when a job meets a full journal, at the next turn (at most hourly); a
  compaction that would not bring the file under its cap leaves it as it is
  (`journal_full`, never a rewritten file the next open refuses as
  corrupt). With one repository the 7 days take about 4,000 jobs, with two 6,000.
- **One process per state directory** **[DECIDED]** (Wave 5 review): `run`
  and `enroll` take an exclusive `flock` on `<state>/lock` and refuse to
  start while another process holds it, so two agents can never journal or
  execute the same job; `status` reads the journal read-only and never cuts
  a torn tail the running agent may be writing.
- **Result buffer** (`buffer/`): one signed statement per job
  (protocol.md §4.2), written once (`link(2)` of a synced temporary file)
  and never replaced; a delivery rejection is never stored, so forged
  deliveries cannot fill the disk. A statement the gateway refuses for good,
  or one the agent's own request check refuses, is parked as
  `<jobId>.refused` for the local operator. **[DECIDED]** (review finding
  F7) The buffer holds the only bytes ever sent for a job: every delivery,
  a re-delivery after an outage, a lost acknowledgment or a restart, sends
  the stored file byte for byte (same signature, same `finishedAt`), after
  checking it against the digest of its `stated` record (a mismatch is
  never sent and refuses every job). A parked statement still is the job's
  statement: it is never stored again, regenerated or sent. A statement the
  buffer holds makes its job known to the verification pipeline even
  before the journal has a record of it, so such a job never runs. A
  statement is removed only after its `delivered` record; one the gateway
  acknowledged while that record could not be written stays, and is sent
  again (the gateway answers `duplicate`) once writing works again or by the
  next start.
- **Argument validation** (`schema`): the agent embeds the generated node
  protocol JSON Schema and validates every job's arguments with it and with
  the contract's refinements before executing anything; the validator
  refuses to load a schema that uses a keyword it does not implement.
- **Clock** (`clock`): synchronized means what systemd's `NTPSynchronized`
  means: the kernel's maximum error estimate (`adjtimex`, read only) is
  below 16 s. `STA_UNSYNC` is ignored, as systemd ignores it, because chrony
  and others keep it set while the clock is synchronized to stop the kernel
  from writing the RTC (Wave 5 review; the earlier text required it clear).

## 5. Implementation language

**[DECIDED]** **Go** ([OD-2](../00-product/open-decisions.md#od-2-node-agent-implementation-language),
resolved 2026-10-05) for both the daemon and the helper. Reasons: single static binary per
architecture (no runtime on database hosts), mature TLS/mTLS, strong standard
library for systemd/socket/process control, small memory footprint, easy
cross-compilation, and it keeps the database host's attack surface small. The
cost is a second language in the repository; contracts are shared via generated
types from JSON Schema, and golden vectors cover cross-language behavior (job
signature verification, canonical JSON). Alternative considered and rejected:
TypeScript compiled with Bun into a single executable (one language, larger
binary, younger toolchain for privileged system work).

## 6. Packaging, installation and upgrades

**[DECIDED]** (Wave 5 Phase 6) A release is two static binaries per
architecture (linux amd64 and arm64, version and commit built in,
reproducible, never with the e2e test seams), the systemd units, the
`sysusers.d` file and the installation runbook, with a `SHA256SUMS` file
over all of it (`agent/node/packaging/build.sh`;
[`node-runbook.md`](../12-operations/node-runbook.md)). Since 2026-12-22 every
published release carries them as one archive per architecture with a bill of
materials, checksums and an attestation of their origin
([versioning.md §8](../12-operations/versioning.md#8-images-and-deployment)).

**[DECIDED]** (2026-12-23) A new server is set up by one command of the root
helper's program, `setup` (`agent/node/internal/hostsetup`;
[node-runbook.md §2.1](../12-operations/node-runbook.md#21-a-new-server-in-one-go)).
A person runs it as root; no job, socket or unit reaches it, so ExponetDB still
never installs its own agent remotely. It writes down each thing it adds
right before it adds it (`/var/lib/exponetdb-node-setup/record.json`, root
only, read strictly). Neither the agent nor an update reads or writes this
record, so it is no format of ADR-0042 §6. The person starts it with a line that
ExponetDB shows with the enrollment token (`packages/nodes/src/agent-setup.ts`):
it downloads the signed release this Control Plane carries and runs nothing of it
before the digests fit; the token never stands in it. The root helper gets the job keys
only when they are the ones the person's token named, as with `trust
--expect-key`.

`remove` takes off what the record names, and nothing else: each thing is looked
at again first (the role by the setup's id in its comment, the lines and files
by their content, the user by its id, comment and home). What was changed, is
used or was made by somebody else stays and is named. It refuses while
PostgreSQL, a job or a run still needs the agent
([node-runbook.md §2.3](../12-operations/node-runbook.md#23-taking-the-agent-off)).

**[PLANNED]** (after Wave 5; no release PKI yet, a residual in the
[G5 record](../14-roadmap/gates/5.md#9-open-for-the-owner))

- Distributed as a `.deb` (Ubuntu 24.04 on `db-01`), signed, from an
  ExponetDB package repository (or a release artifact with a signature the
  host checks).
- Installation is an OS-level action outside ExponetDB (runbook or provisioning
  tool): install package, place `config.json` (§4), run `exponetdb-node
  enroll --token-file -` with the token on standard input. ExponetDB never
  installs its own agent remotely.
- **Upgrades**: through ExponetDB
  ([ADR-0042](../01-architecture/adr/0042-agent-updates-through-exponetdb.md),
  [`control-plane.md` §9.10](./control-plane.md#910-updating-the-agent-nodeagentupdate))
  or by the operator (runbook). An agent that replaced itself would create a
  bootstrap risk (a bad version cannot fix itself); therefore the installed
  version guards the new one and returns. Version compatibility: the control plane
  supports the current and previous protocol major; the agent refuses to operate
  against an unsupported control plane and reports why.
- Downgrades: allowed within the same protocol major only while the journal
  format allows it. **[DECIDED]** (review finding F7, replacing "readable by
  both") The journal format is versioned (§4, "Format and downgrade"): a
  release reads its own format and the older ones, never a newer one. An
  agent that knows only format 1 refuses a format-2 journal (one `stated`,
  `delivered` or `parked` record suffices) with `journal_corrupt` and runs
  nothing; the way back is enrolling the host again as a new node.

## 7. Resource budget

The agent must never compete with PostgreSQL: CPU quota 10 % of one core,
memory limit 128 MiB (systemd), nice level 10, I/O class best-effort low for
non-backup work. Backups and restores run as child processes of the helper or
agent with their own, explicitly configured budgets.
