# Node agent: host installation, enrollment and RB-13

| | |
|---|---|
| Status | **[DECIDED]** Wave 5 Phase 6 (2026-10-07); the steps are those the host test runs ([`../../apps/server/test/agent-capabilities.host.test.ts`](../../apps/server/test/agent-capabilities.host.test.ts)); a run on a real installation is owner evidence for G5 |
| Applies to | Ubuntu 24.04 database hosts with PostgreSQL 16, 17 or 18 in the Debian packaging layout |
| Read before | [`../07-node-agent/architecture.md`](../07-node-agent/architecture.md), [`../07-node-agent/enrollment.md`](../07-node-agent/enrollment.md), [`../07-node-agent/security.md`](../07-node-agent/security.md), [`../07-node-agent/control-plane.md`](../07-node-agent/control-plane.md) |

A database host runs two binaries and nothing else of ExponetDB: the
unprivileged agent `exponetdb-node` and the root helper
`exponetdb-node-helper`, started by systemd. No Docker, Node.js or Bun on the
host. Never install them on a host whose PostgreSQL another tool manages.

## 1. Before you start

- The Control Plane's agent PKI exists (`exponetdb node-pki init`,
  [`deployment.md`](./deployment.md)); you have its root fingerprint and the
  first job key's fingerprint (`nodes.job_keys`, shown by the ceremony).
- If ExponetDB will issue the PostgreSQL server certificates: the PostgreSQL
  CA exists (`exponetdb node-pki postgres-ca`) and its certificate is in the
  CA bundle you register the cluster with. The bundle never changes later
  (control-plane.md §9.5).
- The host's clock is synchronized (`timedatectl` shows
  `System clock synchronized: yes`): the agent and the helper refuse every
  job while the kernel reports an unsynchronized clock or a maximum error of
  16 s or more.
- The host reaches the gateway's private listener (`EXPONETDB_GATEWAY_LISTEN`,
  OD-18); nothing else needs to reach the host.

## 2. Install

### 2.1 A new server in one go

**[DECIDED]** (2026-12-23) For a server that has PostgreSQL and no node agent
yet. One command does the steps of §2.2 and §3 on the host: it installs the
agent, creates its user and configuration, gives it access to every running
PostgreSQL cluster, enrolls the server, starts the agent and waits until it
reached ExponetDB. It needs a release that brings the command (after 0.9.0).

1. On your computer, register the server and its cluster and create a token
   (§3, steps 1 and 2). It lasts 30 minutes.
2. ExponetDB shows one line with the token, in the Web App below "Reveal token"
   and at the end of `exponetdb node enrollment create`. Paste it into a
   terminal on the new server. It begins with `sudo sh -c`; as root on a server
   without `sudo`, leave that one word out. The token is not part of the line.
   If ExponetDB shows no line, it says why: take the steps below instead.
3. It asks for the token, which is not shown while you paste it. Then it lists
   every change and goes on only when you type `yes`.
4. On your computer: `exponetdb node enrollment status <server> --wait` ends
   with `active`.

**What the line does.** It downloads the package of the server's architecture,
its manifest and its signature from the release `node-agent@<version>` on GitHub
into a new directory of root's own, and compares each file with the SHA-256 that
stands in the line. Only when all three fit does it unpack the package and start
its `setup`. Otherwise it says
`Not installed`, with the reason, and the setup does not begin. It removes the
download again, also when you stop it; after a power cut or `kill -9` it
may stay as `/root/exponetdb-node.*`: delete it. Nothing secret is in it. The digests come from the signed release this
ExponetDB carries, whose signature the build of its image checked
([ADR-0042 §3](../01-architecture/adr/0042-agent-updates-through-exponetdb.md)).
So the line is as trustworthy as the page you copy it from: take it only from
your own ExponetDB. The server needs `curl` or `wget` and has to reach
`github.com`. Options go to the end of the line, for example
`--cluster 17/main`.

**Without the line:** when this ExponetDB carries no signed release of the agent, or
one that has no `setup` yet (0.9.0 and older), or when the server does not reach
GitHub. In place of step 2, bring the archive of the server's architecture,
`exponetdb-node-<version>.manifest.json`, its `.sig` if the release has one, and
`exponetdb-node-<version>.SHA256SUMS` from the release `node-agent@<version>` into
an empty directory of root's own. **Check before you run anything of it**, then
start the setup from the unpacked archive:

```sh
sha256sum -c exponetdb-node-<version>.SHA256SUMS --ignore-missing &&
tar -xzf exponetdb-node-<version>-linux-amd64.tar.gz --no-same-owner &&
sudo exponetdb-node-<version>-linux-amd64/exponetdb-node-helper-<version>-linux-amd64 setup
```

The checksums show a damaged download, not a forged one; §2.2 step 1 says
how to check the origin.

| Option | Meaning |
|---|---|
| `--check` | only show what would change; works without a token |
| `--cluster 17/main` | look after this cluster only; repeat it for more. Without it: every running one |
| `--token-file <file>`, `--yes` | for a run without a terminal; `-` reads the token from standard input. The token never goes onto the command line |
| `--from <directory>`, `--manifest <file>`, `--signature <file>` | where the unpacked release, its manifest and its signature lie, when not as in the steps without the line |

What it does to PostgreSQL, without a restart: two rules at the top of
`pg_hba.conf`, one line at the top of `pg_ident.conf`, a reload, and then the
role `exponetdb_node`. The first rule lets the role in locally, for the agent's
user only; the second turns it away over the network, whatever the
rules below say. Both files are copied to
`/var/lib/exponetdb-node-setup/` first, PostgreSQL checks them
(`pg_hba_file_rules`, `pg_ident_file_mappings`) before they are used, and they
go back as they were when it finds an error. A reload also puts changes into
effect that were already waiting in the files.

**When it breaks off,** run the same line or command again: it goes on where it was,
with the clusters it had begun with. It refuses while the agent is being
updated, and when the agent was updated in between to a newer version than the
package's: use the package of that version then. A `config.json` you edited in between stays
as it is.
The record `/var/lib/exponetdb-node-setup/record.json` (root only) names what
it added; nothing secret is in it. If the enrollment itself
broke off, the token may count as used: the command then says how to look and
how to get a new one.

**It refuses,** and changes nothing, on a server that has an agent or parts of
one which it did not install (§2.2 for those), when the clock is not
synchronized, when the server does not reach the gateway, and when a cluster
does not fit: files outside `/etc/postgresql`, a link in the place of an access
file, an error already in one of the two files, a rule that lets `exponetdb_node` in over
the network, the map name `exponetdb` in use for others, or a standby that does
not have the role from its primary yet. It also refuses a damaged package, and a
user `exponetdb-node` that exists already and has a login shell. A cluster older
than PostgreSQL 16, or with a name the agent does not support, is left out and
named; it is refused only when you ask for it with `--cluster`.

**A standby gets the role** from its primary, but not the rules. When a
standby is connected or has a slot, the plan says so; one that reads only from an
archive is not seen. Put
`host all,replication exponetdb_node all reject` at the top of their
`pg_hba.conf` and reload it before you type `yes`.

Before it creates the role, the setup waits until no connection goes by the old
rules any more: usually a moment, at most `authentication_timeout` (one minute)
and five seconds.

It does not bind backup repositories
([`packaging/README.md`](../../agent/node/packaging/README.md)), and a cluster
created later is added by hand (§2.2, steps 2 and 3).

### 2.2 By hand

As root on the host:

1. Download the archive of the host's architecture and
   `exponetdb-node-<version>.SHA256SUMS` from the GitHub release
   `node-agent@<version>`. (A release without files: run
   `agent/node/packaging/build.sh` on its tag and start at
   `sha256sum -c SHA256SUMS-<version>` in its output directory.) Where the GitHub CLI is available,
   check the origin too ([versioning.md §8](./versioning.md#8-images-and-deployment)).
   Check it, unpack it, check the files, then install (`amd64` below; `arm64` likewise):

   ```sh
   sha256sum -c exponetdb-node-<version>.SHA256SUMS --ignore-missing
   tar -xzf exponetdb-node-<version>-linux-amd64.tar.gz --no-same-owner
   cd exponetdb-node-<version>-linux-amd64
   sha256sum -c SHA256SUMS-<version>
   install -m 0755 exponetdb-node-<version>-linux-amd64 /usr/bin/exponetdb-node
   install -m 0755 exponetdb-node-helper-<version>-linux-amd64 /usr/sbin/exponetdb-node-helper
   install -m 0644 sysusers.d/exponetdb-node.conf /usr/lib/sysusers.d/
   systemd-sysusers
   install -m 0644 tmpfiles.d/exponetdb-node.conf tmpfiles.d/exponetdb-node-engine.conf \
     /usr/lib/tmpfiles.d/
   systemd-tmpfiles --create
   install -d -m 0755 /etc/exponetdb-node
   install -m 0644 systemd/exponetdb-node.service systemd/exponetdb-node-helper.service \
     systemd/exponetdb-node-helper.socket /etc/systemd/system/
   install -D -m 0644 doc/node-runbook.md /usr/share/doc/exponetdb-node/node-runbook.md
   systemctl daemon-reload
   ```

   `systemd-tmpfiles --create` makes the agent's state directory
   (`/var/lib/exponetdb-node`, mode `0700`, the agent's user) and the backup
   engine's run directories (`/var/lib/exponetdb-node-engine/…`). The state
   directory is needed before any unit starts: §3 enrolls the node first, and
   `enroll` on a host without it stops with `state directory … does not exist`.
   The archive holds the binaries, `systemd/`, `sysusers.d/`, `tmpfiles.d/`,
   `doc/`, the bill of materials and `SHA256SUMS-<version>` over all of them
   ([`agent/node/packaging/README.md`](../../agent/node/packaging/README.md)).
   `exponetdb-node version` prints the version and the commit it was built
   from.

   **The layout for updates** ([ADR-0042 §1](../01-architecture/adr/0042-agent-updates-through-exponetdb.md)).
   From layout 2 on (`layout` in the release's manifest) the package can put
   itself into one directory per version with fixed links, in place of the
   lines above that copy binaries, units and the runbook. The lines for
   `sysusers.d`, `tmpfiles.d` and `/etc/exponetdb-node` stay. Files copied
   earlier are replaced by links and not kept: have the package of the installed
   version at hand before you start. Also download
   `exponetdb-node-<version>.manifest.json`, and its `.sig` if the release has
   one, next to the archive; the checksums of step 1 cover the manifest too. In
   the unpacked archive:

   ```sh
   systemctl stop exponetdb-node.service exponetdb-node-helper.socket exponetdb-node-helper.service
   ./exponetdb-node-helper-<version>-linux-amd64 install --from "$PWD" \
     --manifest ../exponetdb-node-<version>.manifest.json \
     --signature ../exponetdb-node-<version>.manifest.json.sig
   systemctl start exponetdb-node-helper.socket exponetdb-node.service
   ```

   `--enable` also makes the agent and the socket start at boot; without it a
   host keeps what it had. Leave `--signature` out for a release without one.
   The command can be repeated after any interruption, and it replaces damaged
   files of the same version. The way back by hand is the same command from the
   unpacked package of the earlier version, if that has layout 2 too; to a
   package without it, stop the units, remove
   `/etc/systemd/system/exponetdb-node*` and the links to them in
   `/etc/systemd/system/*.wants/`, copy as above (`install` replaces a link, it
   does not write through it) and enable the units as in §3.
   In this layout do not use `systemctl enable` or `disable` for these units
   (use `--enable` here and plain `systemctl start` in §3) and do not copy files
   over the links: that breaks them. Later versions then come through ExponetDB
   (`exponetdb node update-agent <node>`,
   [`upgrades.md` §2](./upgrades.md)); an update that could not go back is in §8.3.

2. PostgreSQL, for each cluster the agent manages. The rules come first and
   the role last: it is a superuser without a password, and before the rules
   are in use another rule could let anybody in as it. At the top of
   `/etc/postgresql/<major>/<cluster>/pg_hba.conf`:

   ```text
   local all,replication exponetdb_node peer map=exponetdb
   host all,replication exponetdb_node all reject
   ```

   No other `host` rule may name `exponetdb_node`. In `pg_ident.conf`:
   `exponetdb exponetdb-node exponetdb_node`. Keep `include_dir = 'conf.d'` in
   `postgresql.conf` (the Debian default): it is the managed include of
   OD-20, and configuration changes are refused without it. Reload
   PostgreSQL. A file with an error keeps the old rules in use, and a connection
   that was open already goes by them until it signed in, so make sure (as
   `postgres`) that the first two queries return nothing and the third a time
   after the reload, wait a minute (`authentication_timeout`), and only then
   create the role:

   ```sql
   SELECT * FROM pg_hba_file_rules WHERE error IS NOT NULL;
   SELECT * FROM pg_ident_file_mappings WHERE error IS NOT NULL;
   SELECT pg_conf_load_time();
   CREATE ROLE exponetdb_node SUPERUSER LOGIN;
   ```

   A standby gets the role from its primary, but not the rules: put them there
   before the role exists.

3. The operator configuration `/etc/exponetdb-node/config.json`, owned by
   root, mode `0644` (the agent refuses a configuration anyone else can
   write):

   ```json
   {
     "schema": "exponetdb.node-config/v1",
     "stateDirectory": "/var/lib/exponetdb-node",
     "helperSocket": "/run/exponetdb-node/helper.sock",
     "agentUser": "exponetdb-node",
     "disabledCapabilities": [],
     "instances": [
       {
         "localName": "17/main",
         "unit": "postgresql@17-main.service",
         "port": 5432,
         "socketDirectory": "/var/run/postgresql",
         "dataDirectory": "/var/lib/postgresql/17/main",
         "configFile": "/etc/postgresql/17/main/postgresql.conf",
         "hbaFile": "/etc/postgresql/17/main/pg_hba.conf",
         "managedInclude": "/etc/postgresql/17/main/conf.d/90-exponetdb.conf",
         "tlsCertificateFile": "/etc/postgresql/17/main/server.crt",
         "tlsKeyFile": "/etc/postgresql/17/main/server.key"
       }
     ]
   }
   ```

   The TLS files are dedicated to the instance (never the shared snakeoil
   pair) and lie under `/etc/postgresql`, where the helper may write. A
   capability listed in `disabledCapabilities` (with every later major of the
   same name: remove an entry left over from a retired major) is answered
   `CAPABILITY_UNAVAILABLE` (for example `packages.plan_update` on a host
   whose packages another process manages). `restartIntervalSeconds`
   (optional, 600 when unset) is the least time between two PostgreSQL
   restarts the helper performs: a restart asked for sooner is refused
   before anything happens on the host, whoever signed it (its operation
   ends `not_applied` after the restart's settle time, about 11 minutes).

### 2.3 Taking the agent off

**[DECIDED]** (2026-12-23) One command takes off what the setup of §2.1 put on:

```sh
sudo exponetdb-node-helper remove
```

It shows what goes and what stays, and goes on only when you type `yes`.
`--check` only shows it; `--yes` is for a run without a terminal. PostgreSQL is
not restarted, but loads its settings again: changes already waiting in its
files take effect then, too.

**What goes:** the agent, its root helper and their units, the programs, the
agent's data and keys, its configuration, its user and group, the lines in
`pg_hba.conf` and `pg_ident.conf`, the role `exponetdb_node`, and the record of
the setup with its copies of the two files.

**What stays, and is named at the end:**

- your databases and backups, and what ExponetDB made inside databases (its other
  roles, the schema `exponetdb`);
- settings ExponetDB wrote for PostgreSQL (`conf.d/90-exponetdb.conf`, its block
  in `pg_hba.conf`), because PostgreSQL works with them. Certificates it renewed
  stay, too, under their own names;
- everything in `/etc/exponetdb-node` that the setup did not write, or that a
  person changed: the settings of backup repositories lie there, and you need
  them to restore without ExponetDB;
- a role that owns something, has rights or members. It is never dropped by
  force: it only loses its right to sign in, and the command prints how to drop
  it. A later setup gives that right back;
- a role that the setup did not make, that somebody wrote rules of their own
  for, or that standbys get from this server. (A standby that reads only from an
  archive is not seen: its role goes with the one here.)
  While it can sign in, the rules that keep it off the network stay, too;
- a cluster that has nothing of the setup and does not let its owner sign in
  without a password. Only its files are read, not its settings in use. When they
  name the agent or other files, the command refuses instead;
- a group `exponetdb-node` that was there before the setup;
- the agent's entries in the system's log.

**It refuses,** and changes nothing, while

- PostgreSQL names a file of the agent in one of its settings, in use or waiting
  in a file (`archive_command` above all: without the program, WAL files would
  pile up until the disk is full). Clusters that are stopped are asked, too;
- a backup, a restore or an update of the agent is running, or the installation
  of a certificate was interrupted (§7);
- a restored copy of a database lies in `/var/lib/exponetdb-node-engine/scratch`;
- ExponetDB does not know yet how a job ended. The agent reports it, usually
  within a minute. When it cannot reach ExponetDB any more, `--give-up-jobs`
  removes it all the same, and the outcome stays unknown;
- a stopped cluster has the agent's rules, the settings of a cluster have an
  error, an enrollment is still running, or a file system is mounted inside a
  directory that would be deleted.

**Afterwards,** on your computer: `exponetdb node decommission <node> --apply`;
the command prints the node's id before its first change and at the end, or how to
find it when it is not known on this server. Until then the node reads `offline` and the server cannot be enrolled
again. A new setup (§2.1) then works on the same host.

**When it breaks off,** run the same command again. When the installed program
is gone already, run the one of an unpacked release (§2.1, step 2) with `remove`
in place of `setup`.

An agent installed by hand (§2.2) has no record of a setup. The command then
takes its programs, units and data off, and names the user, the configuration
and the entries in PostgreSQL for you to remove.

### 2.4 Taking off an agent of release 0.9.0 or older by hand

Those releases were copied file by file, so the command cannot tell their files
from yours and refuses. Install a newer release first (§2.2, step 1), which
replaces the copies; then §2.3 works.

## 3. Register and enroll

1. In the Control Plane (Web App or REST, `registry.manage`, with
   re-authentication): the server, then the cluster with
   `management_mode = agent` on that server, confirmed with its
   `system_identifier`; an endpoint for ExponetDB's own logins.
2. Plan `node.enroll` for the server and apply it (re-authentication); then
   reveal the token in the Web App (the identity that applied the plan,
   within 30 minutes, once). Copy it to the host into a file of mode `0600`,
   never onto a command line.
   With the setup in one go (§2.1) the host is done now; steps 3 to 5 are what it does.
3. Enroll as the agent's user, then remove the file:

   ```sh
   sudo -u exponetdb-node exponetdb-node enroll --config /etc/exponetdb-node/config.json --token-file - < /root/token
   shred -u /root/token
   ```

   The token is read from standard input: the agent's user cannot open a file
   in `/root` (mode `0700`), and the redirection is made by your shell, as root,
   before `sudo` runs (`--token-file /root/token` fails with `permission denied`).

   The command prints the node id. The token pins the agent PKI's root and
   the job keys; a token for another installation, an expired or a used
   token is refused. **[DECIDED]** (review finding F7) Enrollment first
   creates the agent's replay files, `journal/journal.log` and
   `journal/nonces.log` in the state directory, durably; from then on a
   missing one is lost replay state, never recreated (§8).
4. Give the helper its own copy of the trusted job keys, naming the
   fingerprint you expect:

   ```sh
   exponetdb-node-helper trust --agent-state /var/lib/exponetdb-node --expect-key sha256:<job key fingerprint>
   ```

5. Start:

   ```sh
   systemctl enable --now exponetdb-node-helper.socket exponetdb-node.service
   ```

   In the layout for updates (§2) the boot links come from `install --enable`;
   start with `systemctl start exponetdb-node-helper.socket exponetdb-node.service`.

   The helper's first start creates its effect ledger
   (`/var/lib/exponetdb-node-helper/effects.log`) and records that in
   `/etc/exponetdb-node/helper-ledger.json`; from then on a missing ledger
   is lost, never recreated (§8).

## 4. Verify

- `GET /api/v1/nodes/{nodeId}` reads `active` (after the worker bound the
  node) with a heartbeat younger than a minute.
- `POST /api/v1/nodes/{nodeId}/inspections` with
  `{"capability": "postgres.status@1", "clusterId": "cls_…", "args": {}}`
  ends `succeeded`, and `GET /api/v1/nodes/{nodeId}/observations` shows the
  result with source `agent_reported`. A `REGISTRY_CONFLICT`
  `cluster_unmapped` means the instance's system identifier differs from the
  registered one, or the instance is missing from `config.json`.
- On the host: `systemctl status exponetdb-node exponetdb-node-helper.socket`,
  `exponetdb-node status` (node, gateway, certificate expiry, journal).
- With `log_connections` on, PostgreSQL logs the agent's short session of every
  heartbeat (application name `exponetdb-node`, every 15 s).

## 5. Rotating the job-signing key

The worker signs every job with the installation's active job key; each node
trusts at most three keys. A rotation never leaves a node unable to verify
a job ([`control-plane.md` §9.8](../07-node-agent/control-plane.md#98-job-key-rotation-nodeconfigupdate)).
Run the `node-pki` commands in the worker container (login `exdb_worker`,
the keyring in the environment); each step is audited (`node_pki.*`).

1. `exponetdb node-pki job-key stage`: prints the new key id. New enrollment
   tokens anchor it from now on.
2. For every live node: `POST /api/v1/nodes/{nodeId}/config-updates` with
   `{"addJobKeys": ["<new key>"], "retireJobKeys": []}`, then apply the plan
   (re-authentication). It ends `succeeded` and verified when a read signed
   with the new key was accepted.
3. `exponetdb node-pki job-key activate`: refused with
   `job_key_trust_unproven` while a live node has not proven, in its latest
   node-signed diagnostics statement, that its agent and its root helper
   both trust exactly its recorded keys including the new one. The
   verification of step 2 is such a statement; for a node updated earlier,
   or enrolled before the Wave 5 correction, run
   `POST /api/v1/nodes/{nodeId}/inspections` with
   `{"capability": "agent.diagnostics@2", "clusterId": null, "args": {}}`
   (accepted in this call, run by the worker). A node whose helper
   is unreachable stays unproven until it answers; a node still
   `pending_binding` must bind first (or be revoked). Refused with
   `job_key_not_trusted` while an open enrollment token lacks the new key
   (let it expire). Otherwise the old key turns `retiring` and never signs
   again.
4. After 7 days (`job_key_overlap` before): for every live node,
   `POST /api/v1/nodes/{nodeId}/config-updates` with
   `{"addJobKeys": [], "retireJobKeys": ["<old key>"]}`, then apply.
5. `exponetdb node-pki job-key retire <old key>`: refused with
   `job_key_still_trusted` while a live node still trusts it or an
   enrollment token that can still be revealed or redeemed anchors it. A
   retired key is never anchored or used again.

`exponetdb node-pki job-key list` shows each key's state. An offline node
still counts as live: activation and retirement wait for it. Update it when
it is back, or decommission it and enroll it again (§3). If an update ended
open (the helper's keys changed, the agent's not), plan the same change
again: it completes on the host. A stolen
signing key is recovered from only by enrolling every node again with new
tokens (ADR-0024 §1).

## 6. RB-13 Node agent lost

| | |
|---|---|
| Trigger | the node reads `offline` (no heartbeat for 60 s) for more than 15 minutes |
| Severity | S2 if the node serves production clusters, else S3 |

**Checks** (via SSH, read-only first):

1. `systemctl status exponetdb-node exponetdb-node-helper.socket` and
   `journalctl -u exponetdb-node -u exponetdb-node-helper --since -1h`.
2. `sudo -u exponetdb-node exponetdb-node status`: the certificate's expiry
   (72 hours; the agent renews at two thirds), the journal (`journal_corrupt`
   refuses every job). **[DECIDED]** (test campaign TC-042, GAP-11) `status` prints
   how long the certificate lasts (`certificate expires 2026-10-30T05:57:35Z (in
   5h12m)`) or, past its end, `(EXPIRED 2h5m ago: …)`. The gateway answers an
   expired certificate like any refused one (`403 NODE_CERTIFICATE_REFUSED`), the node
   row stays `active` and nothing warns before the renewal window closes: an
   agent that was down for the whole window (the last third of the 72 hours) is
   enrolled again (RB-13 below); one that is back inside the window renews within
   seconds. A node finding for an approaching or passed expiry and a distinct
   refusal reason are not built; the thresholds are an owner decision
   ([OD-62](../00-product/open-decisions.md)).
3. `timedatectl`: an unsynchronized clock makes the agent refuse every job
   (`clock_untrusted`), not go offline; an offline node is a process,
   network or certificate problem.
4. The node's state in the Control Plane: a `revoked` node is refused by
   the gateway on purpose.
5. The network path to the gateway's private listener.

**Actions:**

- Process stopped or crashed: `systemctl restart exponetdb-node`. It
  reports jobs that were running when it stopped as `interrupted`; it never
  resumes them.
- Helper stopped, restarted or its socket stopped and started again (an
  operator, a package upgrade whose scripts stop the socket in `prerm` and
  start it in `postinst`, `systemctl isolate`): the agent **keeps running**.
  Its unit only `Wants=` the helper socket, never `Requires=` it, so a stop
  of the socket does not propagate. While the helper is away the agent
  heartbeats and serves reads that need no helper; every change is refused
  `failed` and nothing runs. Start the socket again
  (`systemctl start exponetdb-node-helper.socket`); the helper starts at the
  next request and changes work again. If the node still reads `offline`,
  the agent itself is down: `systemctl restart exponetdb-node`.
- Certificate expired (the node was down for more than 72 hours): the node
  cannot renew; decommission it (`node.decommission`, re-authentication),
  move `/var/lib/exponetdb-node` aside, and enroll again (§3) with a new
  token. The old node id is never reused.
- Journal corrupt: keep the state directory for analysis, decommission and
  enroll again. Journal or nonce cache missing, or the helper's effect
  ledger lost: §8.

**What happens to work meanwhile:** jobs nobody claimed expire with their
window (15 minutes for changes, 5 for reads); their operations fail
`JOB_EXPIRED` and nothing runs later. A job that was running turns
`outcome_unknown`; its operation is reconciled from the host when the node
returns (a late statement, or a fresh read), never run again. Plans made
before the outage bind the node and its observation; plan again.

**Verify:** the node reads `active` with a fresh heartbeat and an
inspection succeeds (§4).

**Follow-up:** an incident record with the cause; a recurring cause gets a
finding or a policy ([`incident-model.md` §5](./incident-model.md#5-after-an-incident)).

### 6.1 A role password must change while the node is offline

**[DECIDED]** (maturation DBX, REV-DBX R2-3) On a node-managed cluster a
password is normally rotated through the node (`credential.rotate`), which
generates it and sets its verifier. When the node is offline and the
password must change now (suspected disclosure), a person hands it over by
hand, in the first-password order, because the hand-over on a node-managed
cluster is **not staged**:

1. On the database host, as a superuser: `psql`, `\password exponetdb_<role>`
   (at least 16 printable characters). From this moment ExponetDB's logins
   as the role fail until step 2 is done.
2. In the Web App, the credentials page of the cluster and role (the CLI
   opens it: `exponetdb cluster credential submit <cluster> <role>`):
   "Is the cluster's node agent offline? Hand a password over by hand",
   then enter the same password (re-authentication). The worker verifies it,
   usually within 10 s; a wrong one fails at once and the old version stays active,
   so repeat step 1 and 2 with care.
3. When the node is back (§6), rotate through the node so ExponetDB again
   generates the password.

## 7. An interrupted TLS installation

**[DECIDED]** (Wave 5 review, F6) `postgres.tls.rotate` changes a
cluster's key and certificate together or not at all: before it touches
them, the helper writes the record
`/var/lib/exponetdb-node-helper/tls-install.json` (root, `0600`; the
cluster, the two paths, the job, digests, owners and modes, never a key),
and an installation an error or a crash interrupted is settled from that
record alone
([architecture.md §2, item 9](../07-node-agent/architecture.md#2-processes-and-privilege-separation)).

**What you see.**

- Usually nothing to do. The helper settles the installation when it
  starts and before the next change, and says so in its journal
  (`journalctl -u exponetdb-node-helper`):
  `the interrupted TLS installation of cluster 17/main (job job_…) was completed: both files held the new key and certificate`,
  or `… was undone: the previous key and certificate are in place`.
- The rotation's operation in the Control Plane ends failed ("the previous
  key and certificate are in place", or "nothing was changed") or
  `outcome_unknown` ("… are not back yet; the helper settles this before any
  other change"), and is reconciled from the certificate the cluster
  presents. It is never run again; plan the rotation again if it is still
  wanted.
- While the helper cannot settle it, every change on the node is refused
  ("an interrupted TLS installation of cluster 17/main is not settled", or
  "the helper's TLS installation record cannot be trusted"); reads go on.
  The helper's journal names the record and the reason.
- After a power loss during an installation, PostgreSQL may refuse to
  start before the helper has run (`FATAL: could not load private key file
  "…/server.key": key values mismatch`): the helper starts only when the
  agent first calls it. Start it, then PostgreSQL:

  ```sh
  systemctl start exponetdb-node-helper.service   # settles the record at its start
  journalctl -u exponetdb-node-helper --since -5min | grep 'TLS installation'
  systemctl start postgresql@17-main
  ```

**Resolving what the helper cannot settle** (as root on the host):

1. Read the reason: `journalctl -u exponetdb-node-helper --since -1h | grep 'TLS installation'`.
   A disk error ("cannot be synced", "cannot be written back", "cannot be
   marked") is tried again before every change: free space or repair the
   file system, then `systemctl restart exponetdb-node-helper.service`; the
   journal shows the settling. A record that names files the operator
   configuration no longer maps is settled again once the mapping is back.
2. Otherwise the record is yours to resolve; the helper never guesses. Keep
   a copy (`cp -a /var/lib/exponetdb-node-helper/tls-install.json /root/`)
   and read it: the key and certificate paths, `existed`, and the
   `previous` and `new` digests.
3. Find a complete pair among the key, the certificate and their
   `.exponetdb-previous` copies: `sha256sum` against the recorded digests,
   and a key matches a certificate when
   `openssl pkey -in <key> -pubout | sha256sum` equals
   `openssl x509 -in <certificate> -noout -pubkey | sha256sum`.
4. Put that pair in place, owned by the data directory's owner (`postgres`),
   the key `0600` and the certificate `0644` (or its recorded previous mode);
   a file the record says did not exist and that no pair needs is removed.
5. Move the record aside (`mv /var/lib/exponetdb-node-helper/tls-install.json /root/tls-install.json.resolved`)
   and restart the helper; the next change is accepted. Never edit the pair
   while a record is still in place: the helper would put the recorded
   previous pair back over the edit.
6. Reload PostgreSQL and check what it presents:
   `openssl s_client -connect 127.0.0.1:5432 -starttls postgres </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256`,
   then read `postgres.tls.inspect@1` for the cluster in the Control Plane
   (§4).

## 8. Replay state missing

**[DECIDED]** (review finding F7, 2026-10-08;
[`architecture.md` §4](../07-node-agent/architecture.md#4-local-state) and
§2 item 5). The agent's journal and nonce cache and the helper's effect
ledger are what keep a signed job from running twice. Each is created
once, at enrollment (the agent) or at the helper's first start, and is
never recreated on its own: a missing file after that is lost replay
state, and the process fails closed.

**What you see**

- Agent: the log line "replay state missing: the node is enrolled, so its
  journal or nonce cache was lost; every job is refused"; every job ends
  `journal_corrupt` (a read fails with that reason; an operation that could have
  changed the host stays `OUTCOME_UNKNOWN`, because a refused delivery
  proves nothing); the error is in the node's heartbeats (`lastErrors`).
  `sudo -u exponetdb-node exponetdb-node status` prints `journal missing`.
- Helper: `journalctl -u exponetdb-node-helper` shows "the effect ledger is
  lost: … every effect is refused, nothing is recreated". Reads (status,
  diagnostics, package audits) still work; every change (restart,
  configuration, `pg_hba`, TLS, trust update) is refused `failed`.
- A statement the agent stored but can no longer account for (its journal
  says it was stored, the buffer no longer has it) is reported as an
  "anomaly" in heartbeats; it is never signed again.

**Actions**

1. Do not create, empty, copy over or delete a replay file, and do not
   delete files in `buffer/` (a `*.refused` file is a parked statement:
   evidence the gateway refused). Keep the state directories for analysis.
2. A node **enrolled by the previous release that never started** has no
   replay files and nothing to lose. With the agent stopped:

   ```sh
   sudo -u exponetdb-node exponetdb-node journal init --config /etc/exponetdb-node/config.json
   ```

   It refuses, and changes nothing, when either file exists, when the host
   is not enrolled, or when the node's state records an accepted job; then
   go to step 3.
3. **Every other agent case** (the node ran a job): the replay state is
   lost and the node cannot prove which envelopes it already ran.
   Settle its open operations first (look on the host whether the step ran,
   then `exponetdb operation force-release`): a new node cannot be asked
   about them. Then decommission the node (`node.decommission`), move
   `/var/lib/exponetdb-node` aside, enroll the host again (§3) with a new
   token and give the helper the new node's trust (§3 step 4). Jobs signed
   for the old node are then refused by node id.
4. **Helper ledger lost.** If the helper never performed an effect (its
   state directory was recreated before the first job), or after step 3
   (the trust names the new node), with the helper stopped:

   ```sh
   exponetdb-node-helper ledger init
   ```

   (add `--state-dir` and `--trust` if the unit passes them to `serve`). It
   refuses, and changes nothing, when the ledger exists. Otherwise do
   step 3 first.

**Upgrade and downgrade.** Upgrading from the previous release needs no
step for a node that ran a job (its replay files exist; a job it had
stored but not journaled is settled at the first start) or for the helper
(a ledger without its record gets one at the first start; a helper that
never served creates its ledger then). A node enrolled by the previous
release that never started needs step 2. From the first job on, the
journal is in format 2: an agent of a release **before the Wave 5
correction** (F7) refuses every job with `journal_corrupt`, so a downgrade
below the correction means enrolling the host again (step 3).
**[OBSERVED]** (test campaign TC-068, GAP-04) Releases 0.6.0 and 0.7.0 both
write format 2: a node enrolled with 0.6.0, upgraded to 0.7.0 and used (12
journal jobs), then downgraded to 0.6.0, kept its journal, nonce and effect
ledger prefixes byte for byte and ran a job. What a downgrade does break:

- **The configuration.** A `config.json` with a field the older release does
  not know makes its agent and helper refuse to start (`configuration: json:
  unknown field "pgbackrestConfig"`: a crash loop, the node `offline`). Remove
  the fields added since (`pgbackrestConfig` came with 0.7.0) before the older
  binary starts.
- **The capabilities.** What only the newer release has (`backup.timers@1`)
  answers `CAPABILITY_UNAVAILABLE`.

**Verify:** `exponetdb-node status` prints the journal's jobs, the
helper's log has no "lost" line, and an inspection succeeds (§4).

### 8.1 Journal full (`journal_full`)

**Symptom:** every job is refused with the reason `journal_corrupt` on the
control plane (a read fails with `NODE_CAPABILITY_FAILED`; an operation that
could have changed the host stays `OUTCOME_UNKNOWN` until the node can be
asked again), the agent's heartbeats report `journal_full`,
and its log may say "job statement stored but not journaled; the job stays
open". The journal is intact; nothing was written past its 64 MiB cap.

**Fix:** update the agent to 0.8.1 or later (§2, the two binaries, then
restart `exponetdb-node-helper.service` and `exponetdb-node.service`). Its
first session compacts: settled reads older than 7 days are dropped, and
jobs are accepted again without any step on the files. Never edit, truncate
or delete `journal/journal.log` by hand: it is hash-chained, and a changed
file refuses every job as `journal_corrupt` (§8).

**Verify:** `exponetdb-node status` shows far fewer journal bytes, and an
inspection succeeds (§4).

### 8.2 The disk of the state directory was full

**Symptom:** jobs are refused as in §8.1, and the agent's heartbeats and its
log name "no space left on device".

**Fix:** free space on the disk that holds `/var/lib/exponetdb-node`; never
delete files inside that directory. The agent accepts jobs again within about
a minute, without a restart (its log says "writing works again"); within the
hour if its journal was full as well (§8.1). Agents up
to 0.9.0 stay refusing until `exponetdb-node-helper.service` and
`exponetdb-node.service` are restarted.

**What it means for a job that ran at that moment:** its result could not be
stored, so it is reported as interrupted and the Control Plane looks at the
host to find out what happened. It is never run again.

### 8.3 An update that did not come back (`agent_return_failed`)

**Symptom:** the operation `node.agent.update` needs attention with
`OUTCOME_UNKNOWN`, reason `agent_return_failed`: the new version did not stay,
and the earlier one was not healthy within two minutes after the return.
PostgreSQL is not affected; backups and changes of this node wait. While the
node does not answer at all, the reason is `no_answer` or `helper_unavailable`.
`agent_update_open` means that the host names no end yet. Look at
`systemctl status exponetdb-node-update-guard.service` first: while it runs, read
its log and change nothing; if it does not run, start it
(`systemctl start exponetdb-node-update-guard.service`), because only the guard
ends an update, and an installation by hand is refused until it did.

**Fix**, on the host:

1. `journalctl -u exponetdb-node-update-guard -u exponetdb-node -u exponetdb-node-helper`
   names the cause (a full disk, a wrong file mode, a unit that does not
   start). `readlink /usr/lib/exponetdb-node/current` names the installed
   version; after a return it is the earlier one.
2. Correct the cause, then
   `systemctl reset-failed exponetdb-node.service exponetdb-node-helper.socket exponetdb-node-helper.service`
   and `systemctl start exponetdb-node-helper.socket exponetdb-node.service`.
3. If the earlier version does not start at all, install its package by hand
   (§2, "The layout for updates").

**Verify:** `exponetdb-node status` answers and the node is active. ExponetDB
asks it again by itself, first after 5 to 10 minutes and then at growing
intervals of up to six hours, and closes the operation as not applied once
agent and helper answer with one version other than the new one. If the node
cannot come back, or you installed the new version by hand, record what you
found: `exponetdb operation force-release <operation> --outcome <outcome>
--reason "<what you found>"`.

## 9. Upgrading to the Wave 5 correction

**[DECIDED]** (Wave 5 corrections F1 and F8, 2026-10-08;
[`capabilities.md` §6](../07-node-agent/capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1),
[`control-plane.md` §9.8](../07-node-agent/control-plane.md#98-job-key-rotation-nodeconfigupdate)).
The correction retires the capability majors that exported host values
unclassified, and changes what counts as a node's trust in a job key.

1. **Update the nodes first** (agent and helper packages, then restart
   both). Until the Control Plane is updated, it plans the retired majors,
   which the new agent refuses (`capability_unsupported`): node operations
   fail with that refusal and nothing leaves the host. On its first start
   the new agent parks every statement the earlier release still held
   undelivered, except bare rejections, and logs "statements signed before
   the export correction are parked, never sent" with their count; the
   Control Plane reconciles those jobs from the host.
2. **Update the Control Plane.** `exponetdb control-store migrate` applies
   `node-gateway-admission`; the gateway then refuses, without storing it,
   a completion of a retired major from a node that was not updated yet.
3. **Prove each node's trust** before the next job-key activation: an
   inspection with `{"capability": "agent.diagnostics@2", "clusterId": null,
   "args": {}}` per node (§5 step 3). A node enrolled before the correction
   counts as unproven until then.
4. **Parked statements on a host** (`/var/lib/exponetdb-node/buffer/*.refused`
   written at the first start after the update) can hold the host values
   the correction withholds. They are never sent, and they stay where they
   are (§8 step 1: each is its job's one statement); the directory is the
   agent user's only (mode 0700). The values in them are the host's own
   configuration, already on the host.
5. **What the Control Store already holds** from the retired majors stays
   quarantined (no reader serves it); its remediation is the owner's
   decision ([OD-28](../00-product/open-decisions.md#od-28-node-exports-stored-before-the-confidentiality-correction)),
   and every credential a retired major may have exported is rotated
   (`credential.rotate`, [`control-plane.md` §9.7](../07-node-agent/control-plane.md)).

A downgrade below the correction is not supported (§8): enroll the host
again instead. A downgrade from 0.7.0 to 0.6.0 needs no re-enrollment, but the
configuration must lose the fields of the newer release first (§8, "Upgrade and
downgrade").

## 10. OD-28: node exports stored before the correction (owner only)

**[OPEN: OD-28]** What a retired capability major stored in the Control
Store before the Wave 5 correction (job statements and signed arguments,
observations, the analyses of plans bound to one) is quarantined: no reader
serves it and no operation decides on it. Whether it is also scrubbed is the
owner's decision
([OD-28](../00-product/open-decisions.md#od-28-node-exports-stored-before-the-confidentiality-correction)).
The procedure below is ready and proven on a fixture
(`apps/server/test/od28-remediation.int.test.ts`); it has not been run on any
installation.

1. **Census** (read only, any time):

   ```sh
   psql "<exdb_migrate URL>" -v ON_ERROR_STOP=1 -f packages/nodes/maintenance/od28/census.sql
   ```

   All counts zero: nothing to do (an installation that never ran a retired
   major). Otherwise rotate every credential a retired major may have
   exported (OD-28 option a), whatever is decided next.
2. **Scrub** (OD-28 option b; only after the owner decided it for this
   installation, and after a backup of the Control Store): stop the server
   and the worker, then

   ```sh
   psql "<exdb_migrate URL>" -v ON_ERROR_STOP=1 -f packages/nodes/maintenance/od28/scrub.sql
   ```

   One transaction as `exdb_migrate`. It refuses, and changes nothing,
   while a job of a retired major is open (`pending`, `dispatched`,
   `running`) or a plan bound to one can still be accepted or its operation
   is not finished (only the plan kinds whose bodies it scrubs:
   configuration, `pg_hba`, roles, restart and reload; a credential
   rotation or a job-key update keeps its body and never holds it up).
   Each stored value becomes
   `{"exdbScrubbed": {"procedure": "od28/v1", "sha256": "<hex>"}}`, the
   SHA-256 of the stored text (for a plan body the stored JCS text, so it
   equals the plan hash). A plan body that holds an escaped NUL (`\u0000`,
   valid JSON that `jsonb` refuses) is matched with U+FFFD in its place, so it
   fails neither the census nor the scrub. Rows, identifiers, args hashes, verdicts, states
   and times stay; the audit chain is not touched; a second run changes
   nothing. The tables' guards are set aside for the updates only and are on
   again before the commit.
3. **Verify:** the census reads zero, `exponetdb control-store migrate`
   reports the store current, and the audit chain verifies. Start the
   worker and the server again.

## 11. A newer node agent after a server update

A server release can need a newer agent for single capabilities. Until the
agent is updated they are refused with `CAPABILITY_UNAVAILABLE`
(`capability_unsupported`). That is no fault, and nothing was changed; everything
else keeps working. The same refusal comes from a current agent whose operator
turned the capability off (`disabledCapabilities`, §2).

**Update the agent** through ExponetDB where that is offered: the node's page or
`exponetdb node update-agent <node>` ([`upgrades.md` §2](./upgrades.md)).
Otherwise as root on the database host:

1. `readlink /usr/bin/exponetdb-node` prints a path below
   `/usr/lib/exponetdb-node` on a server made by `setup` (§2.1) or by
   `install`. There use only the commands of §2.2, "The layout for updates"
   (they stop and start the agent), and go on with step 3: copied files would
   replace the links and break later updates.
2. It prints nothing on a server whose files were copied. Copy the files of the
   new release (§2.2 step 1), then
   `systemctl restart exponetdb-node-helper.service exponetdb-node.service`.
   Until then the old agent keeps running.
3. The node's page and `exponetdb node list` show the version that runs.

### 11.1 Extensions

**[DECIDED]** (2026-12-23) The server inspects and changes extensions only
through `postgres.extensions.inspect@2` and `postgres.extensions.apply@2`,
which node agents up to 0.9.0 do not have. With such an agent, extensions can
be neither inspected nor changed through ExponetDB after the server update.
Backups, restores, roles, configuration and every other capability keep
working.

- Where the new agent is released already, update the agents first and the
  server after them: the new agent still answers an earlier server, and there
  is no time without extension changes. The other order is safe too.
- Finish extension operations before the server update. One planned before it
  is stale afterwards (`PLAN_STALE`) with an old agent: update the agent, then
  plan again. One that was applied but not yet verified needs the new agent
  for the check: update it, then verify again.
- Update the `exponetdb` CLI where it is used. An older one asks for the
  earlier inspection and is told so.

**Verify:** `exponetdb node inspect` with `postgres.extensions.inspect@2`
succeeds.

## 12. The record of an agent update cannot be read

The root helper refuses every change with "the record of the agent's last
update cannot be read", or the update guard says so in its log
(`journalctl -u exponetdb-node-update-guard`). The installed agent keeps
running; nobody replaces `/var/lib/exponetdb-node-update/record.json` by itself.
It can also be the sign of a failing disk: look at that first. Then, as root:

1. Have the unpacked package of the version you want at hand, with its manifest
   and signature (§2.2, "The layout for updates"); `exponetdb-node version`
   prints the installed one. `systemctl list-units 'exponetdb-run-*'` must name
   no backup or restore: `install` refuses while one runs, and the agent would
   stay stopped meanwhile.
2. Stop everything and keep the damaged record beside its place:

   ```sh
   systemctl stop exponetdb-node-update-guard.service exponetdb-node.service \
     exponetdb-node-helper.socket exponetdb-node-helper.service
   mv /var/lib/exponetdb-node-update/record.json /var/lib/exponetdb-node-update/record.json.damaged
   ```
3. Run `exponetdb-node-helper-<version>-linux-amd64 install` as in §2.2 ("The
   layout for updates"), and start the socket and the agent again.

**Verify:** `exponetdb node list` shows the node online with that version.

An update that was open at that moment ends without its record: the host cannot
say any more how it went, so its operation needs attention and holds the
backups and the configuration of the server's clusters. End it with what you
found: `exponetdb operation force-release <operation> --outcome <outcome>
--reason "<what you found>"`.

## 13. An identity seen twice

The node's page says "This agent may be running on two servers",
`exponetdb node show <node>` prints the same warning, and the gateway in the
installation health reads `node_identity_duplicated`. A certificate the node had
already replaced was presented again
([enrollment.md §6.1](../07-node-agent/enrollment.md#61-one-identity-on-two-hosts)).
Nothing was switched off: the agent with the current certificate works on.

1. Find out what happened. Was the server restored from an image or a snapshot?
   Is a copy of it running, a clone or a test machine made from its disk? If
   neither explains it, treat the agent's state directory as stolen
   ([incident-model.md](./incident-model.md)).
2. Find out which host is served now; it can be the copy. While both agents run,
   the refused one says `NODE_CERTIFICATE_REFUSED` in
   `journalctl -u exponetdb-node --since -10min`, the served one does not. Older
   lines do not count: every agent logs it between its enrollment and the
   binding, and a cloned disk brings the old log along.
3. On the refused host, stop the agent: `systemctl stop exponetdb-node`.
4. Let running backups and changes of the served host finish, and end an open
   operation as in §8 first: a new node cannot be asked about it. If the state was
   stolen, do not wait.
5. Revoke the node: `exponetdb node revoke <node> --apply`. Without `--apply` the
   command only makes a plan and nobody is cut off. The revocation cuts off every
   holder of this identity.
6. On a copy, stop the agent and move `/var/lib/exponetdb-node` aside: without
   its state it has no identity, also after a restart.
7. On the intended server, stop the agent before anything else, or the old process
   runs on with the revoked identity:

   ```sh
   systemctl stop exponetdb-node
   mv /var/lib/exponetdb-node /var/lib/exponetdb-node.revoked
   systemd-tmpfiles --create
   ```

   Then enroll with a new token and trust the helper again (§3, steps 2 to 5).
   Until then its backups and changes through ExponetDB pause; its databases are
   not affected.

**Verify:** the new node reads `active` (§4), and the warning is gone.

## 14. A machine for restore drills

A server that does not hold a cluster can run its restore drills
([`restore.md` §6.1](../09-backups-and-restore/restore.md#61-a-drill-on-another-machine)). Only such a drill proves
that the backups survive the loss of the cluster's server.

**Whoever has root on this machine can read every backup of the cluster.** Keep it like the production server: the
same operator and updates, no other tenants, no inbound service except administration, the same legal
area. [ADR-0044](../01-architecture/adr/0044-restore-drills-on-another-machine.md#what-a-taken-over-control-plane-gains) has the reasons.

1. **What it needs.** The processor architecture of the cluster's server (a backup from x86-64 does not run on Arm). The
   cluster's PostgreSQL major with the packages of the extensions in use, from the same version of the
   operating system (a newer sorting library makes indexes over text look damaged); pgBackRest in the version of the cluster's
   server; twice the largest backup free under `/var/lib/exponetdb-node-engine`, on an encrypted volume where there is one; and a
   repository it can reach. A repository on the cluster's own disk cannot be used. Remove the
   cluster the PostgreSQL package creates (`pg_dropcluster`), the drill needs none.
2. **The agent.** Register the server and install the agent as in §2.2 and §3, without step 2 of §2.2 and with
   `"instances": []` in `config.json`.
3. **The repository.** Copy the repository options of the cluster's `/etc/pgbackrest/pgbackrest.conf` with their `repo<n>` numbers and
   the stanza; the stanza's `pg1-path` names a directory that does not exist. Use storage credentials that can
   list and read only. The file belongs to `root:postgres` with mode `0640`: the helper refuses a drill when others or another group can read it.
4. **The permission.** `/etc/exponetdb-node/foreign-clusters.json`, owned by root, mode `0600`:

   ```json
   {
     "schema": "exponetdb.node-foreign-clusters/v1",
     "clusters": [
       {
         "localName": "17/main",
         "systemIdentifier": "7000000000000000001",
         "use": "drill",
         "engineUser": "postgres"
       }
     ]
   }
   ```

   `localName` and `systemIdentifier` are those of the cluster on its own server (`exponetdb node show` of that
   server's node lists the first, `exponetdb cluster show` the second). `engineUser` runs the
   restore and is neither root nor the agent's user. The helper reads the file again for every job, so no restart
   is needed; any fault in it refuses every use.
5. **The policy.** Name the node in the cluster's backup policy (Web App, target page "Backups", "Plan a policy
   change", or `drillNodeId` in the file of `exponetdb backup policy set`), then plan a drill.

Where the machine refuses a drill, the operation says `drill_host_refused`, and `journalctl -u exponetdb-node-helper` on
that machine names the cause. Too little space is shown in the operation itself (`space_insufficient`).

A machine that is enrolled again gets a new node ID: name it in the policy, until then its drills are refused.

To stop it, set the policy's node back first and remove the entry afterwards. Set it back too before the Control Plane
returns to a release that does not know `drillNodeId`: that one cannot show such a policy, and it runs the drills on the
cluster's own server. When the machine is given up, revoke its storage
credentials and its node, retire its server in the registry, and treat the repository's key as known to whoever gets the disk.
