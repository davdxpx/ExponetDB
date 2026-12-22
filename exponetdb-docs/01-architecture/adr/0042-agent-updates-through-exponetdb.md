# ADR-0042: The node agent is updated through ExponetDB: a signed package, a switch guarded by the installed version, and an automatic return

| | |
|---|---|
| Status | **Proposed**; nothing is built. The key question is OD-102 |
| Date | 2026-12-22 |
| Replaces | "No agent self-update in V1" ([`upgrades.md` §2](../../12-operations/upgrades.md#2-node-agent), [`07-node-agent/architecture.md` §6](../../07-node-agent/architecture.md#6-packaging-installation-and-upgrades)), once the last piece of §10 is merged |
| Builds on | [ADR-0024](./0024-node-trust-model.md) (job keys, job identity), [ADR-0037](./0037-durable-long-running-node-capabilities.md) (short signed jobs around a supervised unit) |
| Related | [`security.md`](../../07-node-agent/security.md), [`versioning.md` §8](../../12-operations/versioning.md#8-images-and-deployment); OD-29, OD-102 |

## Context

Today a person copies the agent's files to the host and restarts its units.
The accepted documents exclude a self-update for one reason: "a bad version
cannot fix itself". An agent that replaces itself and then fails to start, or
starts and cannot reach the gateway, leaves a host nobody can reach through
ExponetDB. Any design has to answer that reason, not only transport the
files.

Three facts of the present agent shape the answer:

- The agent is unprivileged and the only part with a network. The root helper
  has no network, a read-only file system apart from three directories, and
  verifies every job itself.
- The job journal and the effect ledger are what makes a job run at most
  once. An agent refuses a journal of a newer format, so an older version
  cannot simply be started again after a newer one wrote a new format.
- A job gets one statement and ends within minutes. An update stops the very
  process that would report it.

## Decision

### 1. The installed, proven version guards the new one

The version that is switched to never decides whether it stays. A third unit,
the **update guard**, does the switch, watches, and returns. It always runs
the program of the last **confirmed** version, never of the new one.

Files on the host, all owned by root and writable by nobody else:

```text
/usr/lib/exponetdb-node/
  versions/<version>/     one directory per version: both programs, units,
                          bill of materials, manifest; never changed once there
  current -> versions/…   what the agent's and the helper's units run
  guard   -> versions/…   the last confirmed version; what the guard unit runs
/var/lib/exponetdb-node-update/
  record.json             the one record of the update in progress (§4)
```

The three existing units and the two programs become fixed links through
`current` (`/usr/bin/exponetdb-node`, `/usr/sbin/exponetdb-node-helper`,
`/etc/systemd/system/exponetdb-node*.{service,socket}`); the guard unit is a
fixed link through `guard`. Programs and units therefore change together, by
one atomic rename of one link, and nothing in `/etc` is written during an
update. A release that needs a new link, a new user or a new directory raises
the manifest's `layout` number; the helper refuses a layout other than its
own, and that release is installed by hand.

### 2. The package and its signature

- A release already carries one archive per architecture, a bill of materials
  and checksums. It gains a **manifest** and its signature. The manifest is
  canonical JSON (RFC 8785): version, commit, layout, supported protocol
  majors, the formats of journal, ledger, trust and update record the version
  **reads** and **writes**, and for every architecture each file with its
  size and SHA-256.
- The signature is Ed25519 over a fixed prefix (`exponetdb.agent-release/v1`)
  and the manifest. The agent uses the Go standard library only; Ed25519 is in
  it. The existing attestation stays for people who check a download; the host
  does not check it, because that would need a certificate-log client.
- The **public** release keys (one or two) are constants of the helper
  program. They are in the repository, reviewed like code, and cannot drift
  from the program that uses them. A helper without a key offers no update
  capability.

| Event | What happens |
|---|---|
| Planned key change | a release signed with the old key carries the new public key; the release after it is signed with the new key. A host that skipped the first one is updated through it first, or by hand |
| Private key lost | the second key signs. It is created together with the first and kept offline |
| Private key stolen | it installs nothing by itself (§3: a signed job and a person's confirmation are needed too). The next release, signed with the second key, removes the stolen one |
| Both keys stolen or lost | releases are installed by hand with new keys |

The signature protects the path from the release to the host: the registry,
the Control Plane image, the gateway and the agent's user. It does **not**
protect against a build that was itself taken over, when the key is held by
the build (OD-102 (a)); against that stand the reviewed merge, the
reproducible build and the person who confirms the update.

### 3. The way to the host

- The Control Plane image carries the signed package of the newest
  `node-agent` release that is an ancestor of the image's commit;
  `publish-image` fetches it and checks it with the same code as the host. So
  the offered agent is one this Control Plane was built after, no role needs
  access to the internet for it, and nothing is stored in the Control Store.
  An image without a package offers no update.
- The gateway serves the package in pieces of at most 512 KiB on one new
  endpoint of the existing mutual-TLS session. A request names the job, a
  file digest from the manifest and an offset; never a path or an address. The
  gateway answers only for a started update job of the asking node.
- The agent writes the pieces into its own state directory and passes on
  nothing but the job. The helper **copies** the files into a new root-owned
  directory, hashes the copy, and checks the signature, version, architecture,
  layout, sizes and digests **on the copy**. The agent's own check only saves
  a pointless call.
- The helper never executes the new program before the switch.

The rule "no free access to the host" is unchanged: the job names a version
and a manifest digest, nothing else. There is no script in a package, no
argument, no address and no hook.

### 4. The steps, and a power loss at each of them

The update record is written atomically and synced, under a lock that helper
and guard share. Order: download, copy and check, record `prepared`, start the
guard, answer the job. The guard then: record `switching`, stop agent and
helper, rename `current`, reload systemd, start both, record `watching`.

| Power lost | Found at the next start | What happens |
|---|---|---|
| during the download | a partial file in the agent's directory | removed; nothing changed |
| during the copy or its check | an unfinished directory under a temporary name | removed by the helper; nothing changed |
| after the copy, before `prepared` | a complete version directory nobody uses | kept, checked again by the next update, removed after the next confirmed one |
| after `prepared` | the old version runs | the guard closes the update as `abandoned`; nothing changed |
| after `switching`, before or after the rename | `current` names one of the two | the guard returns to the old version, whichever it names |
| after `watching` | the new version starts | the guard watches again from the beginning, at most three times in all, then returns |
| after `confirmed`, before `guard` moved | the new version runs | the guard moves the link; the update is done |
| during the return | `current` names one of the two | the return is done again; every step of it can be repeated |

An interruption before the watch always ends at the old version. The guard
unit starts at every boot while a record is open, and systemd restarts it if
it dies.

### 5. Healthy means: ExponetDB ran a job through it

A running process proves little. The update is confirmed by a second signed
job, `agent.update.confirm@1`, which only the new version can carry out:
the new agent claimed it over the network, wrote its journal, reached the new
helper, and the new helper verified the signature against its own trust. The
helper then checks that its own version is the record's target and writes
`confirmed`.

- Without a confirmation within **10 minutes** of the switch the guard
  returns. It returns at once when the agent or helper unit ends in a failed
  state.
- The confirmation and the deadline take the same lock; the first one decides.
- An outage of the network or of the Control Plane during these minutes also
  leads to a return. That is intended: nothing is lost, and the update can be
  planned again.
- The guard measures with the monotonic clock; a clock that jumps neither
  confirms nor returns anything.
- After a return the old agent reports it (`agent.update.status@1`: target,
  state, reason). If the old version does not come up either, the record says
  `return_failed`, both programs stay on the host, systemd keeps restarting
  the old agent, and the node is reported missing by its heartbeats.

### 6. What a new version may not do, so that the return works

- **State formats.** The helper refuses a package that **writes** a format the
  installed version does not **read**. A format change therefore takes two
  releases: the first reads the new format, the second writes it. The journal
  is never copied and put back: jobs the new version ran in between would be
  forgotten and could run twice.
- **Only forward.** The version must be higher than the installed one, so an
  old signed package with a known defect cannot be sent again. Going back
  after a confirmed update is the documented manual way.
- **Not beside other work.** The helper refuses while a backup or restore run
  is active or a TLS installation is unsettled. Jobs cannot overlap: the
  operation holds `node:<nodeId>:packages`, and the guard waits for a running
  job up to the unit's stop time.

PostgreSQL is not touched by any step.

### 7. Old and new together

| Agent | Control Plane | Result |
|---|---|---|
| without the update capability | new | the node offers no `agent.update.*`; the plan is refused and says that this one update is installed by hand |
| new | older, without this ADR | the gateway accepts only capabilities it knows; no update is ever offered; everything else works as before |
| new after an update | the one that sent it | the package came with that image, and the plan refuses one whose protocol majors do not include the Control Plane's |
| updated | rolled back to an older image | protocol changes are additive within a major; jobs name capability versions, and an agent keeps the versions its predecessor served for one release |
| two nodes on different versions | any | each node is planned alone and judged by what it advertises |

The first version with the guard has to be installed by hand once, because
the links, the directory and the guard unit do not exist before.

### 8. Who may approve

A new operation kind `node.agent.update`:

- **Plan:** human only (no MCP tool, OD-29 (c)). It binds the node, its
  installed version and capabilities, the target version and the manifest
  digest, and shows version, commit and changes. Any change makes it
  `PLAN_STALE`.
- **Apply:** class `high`, a fresh sign-in (300 s) like the other node
  changes.
- **Production:** `node.prod-apply-approval` covers the kind; a node whose
  tier is unknown counts as production. Break-glass does not lift it.
- Nothing plans or applies an update by itself. A finding may say that a
  newer version exists. An update of several nodes is several plans.

### 9. Outcomes

| What happened | Apply | Verification |
|---|---|---|
| new version confirmed | `applied` | `agent.diagnostics@2` and `agent.update.status@1`, signed by the node, name the target version for agent and helper |
| refused before the switch, or abandoned | `not_applied`, with the reason | not run |
| returned to the old version | `not_applied`, with the reason of the return | not run |
| node silent, or `return_failed` | `unknown` | reconciled by `agent.update.status@1` as soon as the node answers; never executed again |

### 10. Pieces

Each can be merged alone and changes nothing on a host until the next one:

1. Manifest and signature in the release; the check as a Go package with
   golden vectors. Needs OD-102 for the first real signature.
2. The directory layout, the guard and the switch, in the agent program
   alone; proven in containers with systemd: every row of §4 by killing the
   machine at that step, plus a version that does not start, one that starts
   and never reports, and a failing return.
3. The endpoint, the three capabilities and the helper operations.
4. The operation kind, REST, CLI and Web App, the package in the image, and a
   host scenario from the plan to the verification, both ways.

## Alternatives

- **The agent replaces its own file and restarts.** One step less, and
  exactly the case the old rule forbade. Rejected.
- **A signed Debian repository and `apt`.** Well understood, but `apt` runs
  package scripts as root, needs a repository to operate and internet access
  from the host, and has no automatic return. A `.deb` may still be offered
  for the first installation.
- **The host downloads from GitHub.** Needs internet access and a second
  trust root on every database host. Rejected.
- **systemd's own boot counting and `systemd-sysupdate`.** Made for whole
  partitions with a reboot; a reboot is not acceptable on a database host.
- **The agent decides its health itself.** A version that starts but cannot
  run a job would confirm itself. Rejected.

## Consequences

- The helper gains one writable directory, `/usr/lib/exponetdb-node`, and the
  update record's. A taken-over helper is root already.
- A new program version is a way to run code as root on a database host. It
  needs the release key **and** the worker's job key **and** a person; each
  alone installs nothing.
- Up to three versions stay on the host (about 30 MB).
- A state format change costs one more release.
- While an update is watched (minutes) the node runs no other change.
