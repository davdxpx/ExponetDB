# Node agent packaging (Wave 5 Phase 6)

What a host gets: two statically linked binaries and five systemd units,
nothing else. No Docker, Node.js or Bun on a database host.

| File | Installed as | Notes |
|---|---|---|
| `exponetdb-node-<version>-linux-<arch>` | `/usr/bin/exponetdb-node` | the agent; runs as `exponetdb-node` |
| `exponetdb-node-helper-<version>-linux-<arch>` | `/usr/sbin/exponetdb-node-helper` | the root helper; socket-activated |
| `systemd/exponetdb-node.service` | `/etc/systemd/system/` | no capabilities, `ProtectSystem=strict`, state in `/var/lib/exponetdb-node` |
| `systemd/exponetdb-node-helper.socket` | `/etc/systemd/system/` | `/run/exponetdb-node/helper.sock`, mode `0660`, group `exponetdb-node` |
| `systemd/exponetdb-node-helper.service` | `/etc/systemd/system/` | `CAP_CHOWN CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER` only, no network, writes under `/etc/postgresql`, `/etc/exponetdb-node`, `/var/lib/exponetdb-node-engine`, `/usr/lib/exponetdb-node` and `/var/lib/exponetdb-node-update` only |
| `systemd/exponetdb-node-update-{settle,guard}.service` | `/etc/systemd/system/`, only by `exponetdb-node-helper install` and `setup` | the update guard (ADR-0042); they run the last confirmed version |
| `sysusers.d/exponetdb-node.conf` | `/usr/lib/sysusers.d/` | the agent's user, no login shell |
| `tmpfiles.d/exponetdb-node.conf` | `/usr/lib/tmpfiles.d/` | `/var/lib/exponetdb-node`, the agent's user, `0700`: a fresh host enrolls the node before any unit started (TC-039) |
| `tmpfiles.d/exponetdb-node-engine.conf` | `/usr/lib/tmpfiles.d/` | `/var/lib/exponetdb-node-engine/{runs,scratch,reads}`, root, `0711`: the backup and restore runs (ADR-0037), which the helper starts as transient units through `systemd-run` |

- `build.sh <version> [dir]` builds both binaries for linux/amd64 and
  linux/arm64 from a clean commit (`-trimpath`, no build ID, version and
  commit set, never the e2e test seams) with exactly the Go version of
  `go.mod`, copies the units, the sysusers.d and tmpfiles.d files, the runbook
  and the licenses next to them, writes the bill of materials
  (`exponetdb-node-<version>.cdx.json`, CycloneDX, by `sbom/`) and
  `SHA256SUMS-<version>` over all of it. `release/` below the output directory
  holds what the GitHub release carries: one archive per architecture, the
  bill of materials, the manifest
  (`exponetdb-node-<version>.manifest.json`, by `manifest/`) and
  `exponetdb-node-<version>.SHA256SUMS`
  ([versioning.md §8](../../../exponetdb-docs/12-operations/versioning.md#8-images-and-deployment)).
  `exponetdb-node version` prints the version and the commit.
- `verify-release.sh <version> <dir>/release [second build]` checks such a
  release as an operator receives it, and that two builds are identical.
- `update-lab/run.sh` proves the switch to a new version and the way back
  (ADR-0042) in containers with a real systemd: a version that is confirmed,
  one that is not, a crashing agent or helper, a broken unit, a failing
  return, a guard that ends in the switch, a failing settle unit, reload or
  socket, a helper that hangs or keeps the lock, a directory without a free inode, and a
  power cut at 19 steps; and the order, the refusal of a changed file, the
  confirmation and the restart of the guard through the root helper in its own
  unit, with signed jobs from the agent's user. Agent, release key and job key are stand-ins, a killed container
  is not a hardware power cut. CI runs it for every change of the agent (job
  `update-lab`). The package's own tests cut at every step, on
  a simulated host.
- `setup-lab/run.sh` proves `exponetdb-node-helper setup` (node-runbook.md
  §2.1) on containers with a real systemd and a real PostgreSQL 16: a new
  server and its restart, a person at a terminal, most of what it refuses, a file
  that breaks in the middle, changes a person made between two runs, an
  enrollment that outlives the setup, several clusters, and a process killed at
  each of 16 steps and run again. The gateway is a stand-in, a killed process is
  not a power cut. Not in it: a standby, an unsynchronized clock, a gateway out
  of reach, a signed package. Two scenarios paste the line ExponetDB shows
  (`one-line.txt`, held to `packages/nodes` by that package's test) as a person
  with `sudo`: from the download over a process that dies in the middle to the
  running agent, and with a changed, a missing and a foreign download. GitHub is
  a stand-in there.
  The same lab proves `remove` (§2.3): after a setup and its removal the host is
  file by file as before, also when the removal was killed at one of 15 steps, and
  a new setup works. `LAB_PG` names another version of PostgreSQL for `LAB_IMAGE`.
- `verify-units.sh` checks the units with `systemd-analyze verify` in a
  scratch root, and that the agent unit names the helper socket only in
  `Wants=`/`After=` (a stopped helper must not stop the agent). Their
  behavior under systemd is tested by the host test
  (`apps/server/test/agent-capabilities.host.test.ts`, CI job
  `node-host-scenarios`, scenario `capabilities`),
  which runs the agent and the helper from these unit files.
- Backup repositories are bound on the host (ADR-0036 §4): for each
  repository id the operator creates `/etc/exponetdb-node/repositories/<id>/`
  (root, `0755`) with a `mode` file (`adopted_observed`, `adopted_runs`,
  `owned`) and, for a pgBackRest repository that may run, a `pgbackrest` file
  of the two lines `stanza=<name>` and `repo=<n>`; without it no run starts
  (`agent/node/README.md`, Wave 9 Part B).
- The managed PostgreSQL files (configuration fragment, `pg_hba.conf`, TLS
  files) must lie under `/etc/postgresql` (the Debian layout); elsewhere the
  helper's `ReadWritePaths` must be extended by a drop-in.

The host installation and enrollment are in the runbook
[`exponetdb-docs/12-operations/node-runbook.md`](../../../exponetdb-docs/12-operations/node-runbook.md),
which the release carries as `doc/node-runbook.md` (installed to
`/usr/share/doc/exponetdb-node/`, where the units' `Documentation=` points). The
release files carry checksums, GitHub's attestation of their origin and, once the
owner created the release keys, a signature over the manifest that the host
itself checks before an update (ADR-0042).
