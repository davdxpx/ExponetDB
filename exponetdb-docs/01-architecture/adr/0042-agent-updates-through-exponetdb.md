# ADR-0042: The node agent is updated through ExponetDB: a signed package, a switch guarded by the installed version, and an automatic return

| | |
|---|---|
| Status | **Proposed**; the four pieces of §10 are built. An image offers an update from the first agent release on that is signed; until the owner's release keys are in the repository there is none, and every plan is refused. The key question OD-102 is decided. Revised the same day after an independent review (systemd 255 and ext4 tested in containers) |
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
  has no network, a read-only file system apart from four directories (its own
  state among them), and verifies every job itself.
- The job journal and the effect ledger are what makes a job run at most
  once. An agent refuses a journal of a newer format, so an older version
  cannot simply be started again after a newer one wrote a new format.
- A job gets one statement and ends within minutes. An update stops the very
  process that would report it.

## Decision

### 1. The installed, proven version guards the new one

The version that is switched to never decides whether it stays. A third unit,
the **update guard**, does the switch, watches, and returns. It always runs
the program of the last **confirmed** version, never of the new one. It has
two units:

- `exponetdb-node-update-settle.service`, a short one at every boot, ordered
  before the agent, the helper and the helper's socket. It only puts the links
  and the record right (§4) and never starts a unit, so it cannot wait for
  something that waits for it.
- `exponetdb-node-update-guard.service`, the watcher: it runs while a record is
  open, restarts always and without a start limit.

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
`/etc/systemd/system/exponetdb-node*.{service,socket}`); the guard's two units
are fixed links through `guard`. The links that enable the units are part of
the layout and point to the fixed links: `systemctl enable` would write a path
into one version, and `systemctl disable` would delete the fixed link, so
neither is used. Programs and units therefore change together, by
one atomic rename of one link, and nothing in `/etc` is written during an
update. A release that needs a new link, a new user or a new directory raises
the manifest's `layout` number; the helper refuses a layout other than its
own, and that release is installed by hand.

### 2. The package and its signature

- A release already carries one archive per architecture, a bill of materials
  and checksums. It gains a **manifest** and its signature. The manifest is
  canonical JSON (RFC 8785): version, commit, layout, supported protocol
  majors, the formats of every persistent file the version **reads** and
  **writes** (§6), and for every architecture each file with its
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
| Private key stolen | it installs nothing by itself: a job signed by the worker is needed too (§8). The next release, signed with the second key, removes the stolen one |
| Both keys stolen or lost | releases are installed by hand with new keys |

The signature protects the path from the release to the host: the registry,
the Control Plane image, the gateway and the agent's user. It does **not**
protect against a build that was itself taken over, when the key is held by
the build (OD-102 (a)); against that stand the reviewed merge, the
reproducible build, and the person who applies the update as long as the
Control Plane is not taken over as well (§8).

### 3. The way to the host

- The Control Plane image carries the signed package of the newest
  `node-agent` release that is an ancestor of the image's commit: the one
  `agent/node/VERSION` names. So the offered agent is one this Control Plane
  was built after, no role needs access to the internet for it, and nothing is
  stored in the Control Store. An image without a package offers no update.
- The **build of the image** fetches the package
  (`tooling/release/image-agent-package.ts`, a step of the `Dockerfile`), not a
  workflow: an image is also built on a server, straight from a release tag.
  The files are public and need no credential. The step checks the signature
  with the release keys of that commit, and the archives and every file against
  the manifest, held to the same golden vectors as the host's check. A package
  that is there but not what was signed stops the build. One signed with a key
  this commit no longer lists is left out instead: the commit that removes a
  stolen key (§2) still has the release signed with it in `VERSION`, and it
  must build. Whoever could swap the signature could also take it away.
- **A package that is not there never stops it**, nor does GitHub out of
  reach: otherwise the agent could hold back an urgent release of the Control
  Plane. The build then says so in a warning, the gateway logs
  `gateway.agent_package` with `none`, and a plan is refused with
  `agent_release_missing`. A cut publishes its releases some minutes before
  the agent's package is attached, so the build waits for the package of a
  release of the last 30 minutes, at most 15 minutes. CI builds without waiting:
  its images are not deployed.
- The gateway serves the package in pieces of at most 512 KiB on one new
  endpoint of the existing mutual-TLS session. A request names the job, a
  file digest from the manifest and an offset; never a path or an address. The
  gateway answers only for a started update job of the asking node.
- The agent writes the pieces into its own state directory and passes on
  nothing but the job. That directory belongs to a user root does not trust:
  the helper opens regular files only and follows no link. It copies the
  manifest first (at most 64 KiB) and checks its signature, version,
  architecture and layout; then it copies only the files the manifest names,
  each up to exactly its signed size, into a new root-owned directory, and
  checks the digests **on the copy**. The agent's own check only saves a
  pointless call.
- The helper never executes the new program before the switch.

The rule "no free access to the host" is unchanged: the job names a version
and a manifest digest, nothing else. There is no script in a package, no
argument, no address and no hook.

### 4. The steps, and a power loss at each of them

The record is the only truth about an update. It is changed under a lock that
helper and guard share, by an atomic, synced replacement. States: `prepared`,
`switching`, `watching`, `returning`, and the ends `confirmed`, `abandoned`,
`returned`, `return_failed`.

Links and record may lie on different file systems, so the order of syncs is
part of the design (without it a test ended with the new version running, a
closed record and no guard):

1. Copy and check the version; sync every file, every directory of the
   version, and `versions/`; then write `prepared` with the update's id, both
   versions and the manifest digest, and start the guard. If it cannot be
   started, write `abandoned`. A helper that finds an open record at its own
   start starts the guard.
2. The guard waits until the helper has answered the job, takes the lock,
   checks again that no run is active (§6), lays the link of the way back ready
   (`return`, so that the return needs only a rename and no room on the disk),
   lets systemd read its units once (it refuses that when `/run` is nearly full,
   and then nothing is stopped), writes `switching` and releases the lock.
3. Stop agent, helper and socket; rename `current`; **sync
   `/usr/lib/exponetdb-node`**; reload systemd; write `watching` with the
   attempt number; clear the units' failure counters (`reset-failed` for both
   services and the socket); start the socket, then the agent.
4. `confirmed` is written (§5); the guard renames `guard`, syncs the directory,
   closes the record, and only then removes versions older than the previous
   one.

The return: under the lock write `returning` with the reason and release the
lock **before** stopping anything (a stop of the helper waits for its request
in flight, which may be waiting for the lock); then as in 3 with the old
version; at the end `returned`. The link moves under the lock, and a
confirmation that was recorded first (because `returning` could not be) stands.

Three rules hold for every way back, also from `switching`:

- **Stopped first.** The guard stops the units before it moves the link. After
  a boot whose settle unit failed, the new version may already run.
- **Read again always.** systemd reads the unit files on every way back, also
  when the link was right already: it does not notice by itself that the files
  became older. When it refuses, the old agent is started with the unit files
  systemd still knows, and the guard tries the reload until it works, then
  starts the units once more.
- **Closed last.** The record is closed only when the old version runs, or when
  systemd at least keeps starting it (`return_failed`). Until then the guard
  tries every failed step again without ending itself. Only while the link cannot
  be moved back does the agent stay stopped: an unconfirmed version is never
  started for that. Agent and socket are started independently: the agent
  can run without the helper.

The new version cannot keep the guard waiting. When the lock is not free within
30 seconds, the guard returns without it. A version on trial has another
30 seconds to stop, then it is killed, and the lock is free. The installed
version is never killed: its stop waits for the request in flight.

A guard whose record is lost or damaged while it works still knows the way back
and takes it: nobody can confirm the new version then. It does not replace the
damaged record. A guard that finds the record damaged at its own start knows
nothing: it reports that every few seconds and leaves the running version alone,
until a person moves the record away and installs one by hand
([runbook, section 12](../../12-operations/node-runbook.md#12-the-record-of-an-agent-update-cannot-be-read)).
An update still `prepared` after 10 minutes is abandoned: nobody would be waiting
to confirm it.

| Power lost | Found at the next start | What happens |
|---|---|---|
| during the download | a partial file in the agent's directory | removed; nothing changed |
| during the copy or its check | an unfinished directory under a temporary name | removed by the helper; nothing changed |
| after the copy, before `prepared` | a complete version directory nobody uses | checked again by the next update, removed after the next confirmed one |
| in `prepared` | `current` names the old version | settled as `abandoned`; nothing changed |
| in `switching`, before or after the rename | `current` names one of the two | settled before the agent starts: `current` to the old version, `abandoned`. The new version never runs |
| in `watching` | `current` names the new version | the watch starts again; the third start of the watch returns instead |
| in `returning`, at any step | `current` names one of the two | settled before the agent starts: `current` to the old version; the watcher then checks it and closes the record. A rejected version is never watched again |
| in `confirmed`, before or after the rename of `guard` | the new version runs | `guard` is renamed and synced, the record closed |
| after an end state | nothing open | nothing |

If the guard's process alone ends, systemd starts it again. In `prepared` it goes
on, in `switching` it stops the units, goes back and abandons the update, in `watching` the new start counts as
one of the three, and every later state is carried to its end. When the record
cannot be written (a full disk), the host goes back all the same; the link then
names the old version, and the guard, which stays alive for it, records the
return as soon as there is room.

A file system that cannot be read, or a record that is damaged, is not
guessed at: the settle unit leaves the links as they are, writes the reason
to the log, and the helper refuses every change until a person resolved it.

### 5. Healthy means: ExponetDB ran jobs through it

A running process proves little. The worker follows the update through the
record, never through the first job's answer alone, which the switch may cut
off:

1. It runs `agent.update.status@1` again and again, whichever version answers,
   and reads the host's record from the node-signed statement. (As built; a
   first draft waited for a hello of the target version. The statement says
   the same and is signed by the node; a hello only the gateway saw.)
2. When the record is `watching` and the statement names the **target** version
   for agent and helper, the new version has shown that it can claim, call the
   helper, sign and **deliver a result**. The helper itself answers with its own
   version. Before that no confirmation is sent, so the old agent cannot take it.
3. It sends `agent.update.confirm@1` with the update's id and manifest digest.
   The new helper verifies the job against its own trust, compares id, digest
   and its own version with the record, and writes `confirmed`, only from
   `watching`.

A lost or expired confirmation may be sent again as a new job while the record
is `watching`; writing `confirmed` twice changes nothing. All three belong to
the one operation, also after a worker restart, whose successor continues from
the record.

- Without a confirmation within **15 minutes** of the switch the guard returns.
- It returns earlier when the agent started anew three times (counted by
  systemd's invocation id) or the helper's units failed. (systemd restarts an agent that exits at once every
  5 s and never calls it failed, so its state alone says nothing.)
- Confirmation and deadline take the same lock; the first one decides, and
  `returning` is final.
- An outage of the network or of the Control Plane during these minutes also
  leads to a return. That is intended: nothing is lost, and the update can be
  planned again.
- The guard measures with the monotonic clock; a clock that jumps neither
  confirms nor returns anything.
- After a return the old agent reports it (`agent.update.status@1`: target,
  state, reason). If the old version does not come up either, the record says
  `return_failed`, both versions stay on the host, systemd keeps restarting
  the old agent (the guard closes the record only then), and the node is reported missing by its heartbeats.

"Healthy" is a statement about a version, not about an attacker: a taken-over
agent user or gateway cannot forge a confirmation, but can withhold it (then
the host returns) or pass a genuine one on.

### 6. What has to hold so that the return works

- **State formats.** The manifest names the format of every file that outlives
  a process: the agent's state, keys, journal, nonce cache and result buffer;
  the helper's trust, digest key, effect ledger with its record, TLS installation record
  and engine run records; and the update record. The helper refuses a package
  unless the installed version reads everything the new one writes **and** the
  new one reads everything the installed one writes. The operator's
  configuration is written by neither, so the new one has to read every
  version the installed one reads. Several of these files
  are read strictly, so one added field is a new format, and so
  is a new value where a reader accepts only known ones. `tooling/golden/node-files.json`
  pins the fields per version. A format change
  takes two releases: the first reads the new format, the second writes it. A
  test in CI starts the previous release on state the new one wrote. The
  journal is never copied and put back: jobs the new version ran in between
  would be forgotten and could run twice.
- **Only forward.** The version must be higher than the installed one, so an
  old signed package with a known defect cannot be sent again. Going back
  after a confirmed update is the documented manual way.
- **Not beside other work.** Stopping the agent cancels its running job, and a
  job of 12 minutes would use up the watch. `node:<nodeId>:packages` alone does
  not prevent that; other changes hold the domains of their cluster. So the
  operation also holds the configuration, backup and restore domains of every
  cluster whose primary runs there (a member's node, ADR-0043, runs no such job
  yet; the pieces that add one add its domains); the helper refuses an update while a backup or restore
  run is active or a TLS installation is unsettled, and refuses every other
  effect while an update record is open. The helper takes one request at a
  time and the record is open before the guard looks for a run once more, so
  none can begin in the switch. A run is a unit of its own with its state on
  the host; ExponetDB reads its end by its id, whichever version answers.

PostgreSQL is not touched by any step.

### 7. Old and new together

| Agent | Control Plane | Result |
|---|---|---|
| without the update capability | new | the node offers no `agent.update.*`; the plan is refused and says that this one update is installed by hand |
| new | older, without this ADR | the gateway accepts only capabilities it knows; no update is ever offered; everything else works as before |
| new after an update | the one that sent it | the package came with that image, and the plan refuses one whose protocol majors do not include the Control Plane's |
| updated | rolled back to an older image | protocol changes are additive within a major; jobs name capability versions, and an agent keeps the versions its predecessor served for one release |
| two nodes on different versions | any | each node is planned alone and judged by what it advertises |

On a server that has an agent already, the first version with the guard is
installed by hand once (`exponetdb-node-helper install`), because the links, the
directory and the guard unit do not exist before; a new server has them from
`setup`.

### 8. Who may approve

A new operation kind `node.agent.update`:

- **Plan:** human only (no MCP tool, OD-29 (c)). It binds the node, its
  installed version and capabilities, the target version and the manifest
  digest, and shows both versions and the commit. Any change makes it
  `PLAN_STALE`.
- **Apply:** class `high`, a fresh sign-in (300 s) like the other node
  changes.
- **Production:** `node.prod-apply-approval` covers the kind; a node whose
  tier is unknown counts as production. Break-glass does not lift it.
- Nothing plans or applies an update by itself. A finding may say that a
  newer version exists. An update of several nodes is several plans.

What each barrier holds against, plainly: the host itself checks two
signatures, the release key's and the worker's job key's. The person's
approval is enforced by the Control Plane, not by the host. It therefore holds
against a mistake, an agent client, a stolen session and a taken-over build,
but **not** against a taken-over worker: that one can install any genuine newer
release without a person, and with a stolen release key its own program as
root. A build that is taken over can also change the Control Plane's image;
what stands against that is that a person deploys images.

### 9. Outcomes

| What happened | Apply | Verification |
|---|---|---|
| new version confirmed | `applied` | `agent.update.status@1`, signed by the node, names the target version for agent and helper, and a read job through the helper succeeds |
| refused before the switch, or `abandoned` | `not_applied`, with the reason | not run |
| `returned` | `not_applied`, with the reason of the return | not run |
| node silent, or `return_failed` | `unknown` | reconciled by `agent.update.status@1` as soon as the node answers; never executed again. After `return_failed` an answer of agent and helper with one version other than the new one is `not_applied`: the node came back after all |

The helper's version comes only from `agent.update.status@1`;
`agent.diagnostics@2` does not name it and stays as it is.

The worker runs one operation at a time (ADR-0041 proposes lanes; built is only
the one for backup checks). An update therefore holds other operations of the installation
until it is confirmed or returned: a few minutes when it goes well, about a
quarter of an hour when it does not. That is accepted and the plan says it;
with lanes the update moves into the one for long operations.

### 10. Pieces

Each can be merged alone and changes nothing on a host until the next one:

1. Manifest and signature in the release; the check as a Go package with
   golden vectors. Needs OD-102 for the first real signature.
2. The directory layout, the guard and the switch, in the agent program
   alone; proven in containers with systemd: every row of §4 by killing the
   container at that step and by checking the order of syncs, plus a version
   that does not start, one that starts and never reports, a helper that
   crashes, and a failing return. (A killed container is not a power cut on
   hardware; the record of the piece says so.)
3. The endpoint, the three capabilities and the helper operations.
4. The operation kind, REST, CLI and Web App, the package in the image, and a
   host scenario from the plan to the verification, both ways.

## Capability scope matrix

What piece 3 adds to the catalog; the contract test `node-capabilities.test.ts`
holds the catalog to the G5 and G9 matrices plus this one.

| Capability | In piece 3 | Notes |
|---|---|---|
| `agent.update.start`, `.status`, `.confirm` | yes | offered only with a release key and the layout of §1 |

As built, two choices the sections above leave open: an update has the id of
its start job, so nothing else has to be agreed on; and the helper enters that
job in its ledger only after every check that reads nothing but the manifest
and the host's state. The agent runs a job once all the same, so every refused
order needs a new job. Its statement says that the effect began, because the
helper was asked; whether an update exists is what `agent.update.status@1`
says, by its id. An open record whose guard does not run is not left alone:
the helper starts the guard at its own start and with every change it refuses.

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
  needs the release key **and** the worker's job key; neither alone installs
  foreign code. The person's approval is a barrier of the Control Plane (§8).
- Up to three versions stay on the host (about 30 MB).
- A state format change costs one more release.
- While an update is open (minutes, at most a quarter of an hour per watch)
  the node runs no other change, and scheduled backups of its clusters wait.
  The root helper refuses its own operations; the changes the agent makes over
  its database connection (reload, roles, extensions) are held back by the
  Control Plane's locks (piece 4).
