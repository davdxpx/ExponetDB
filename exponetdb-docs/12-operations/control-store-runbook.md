# Control Store and first rollout runbook

| | |
|---|---|
| Status | Wave 2, accepted with G2 on 2026-10-05; first rollout executed 2026-10-06, off-host work open ([record](./deployments/2026-10-06-app-01.md)) |
| Applies to | Wave 2 onward |
| Read before | [`deployment.md`](./deployment.md), [`bootstrap.md` §2](./bootstrap.md#2-control-store), [`../02-control-plane/control-database.md`](../02-control-plane/control-database.md), [`incident-model.md`](./incident-model.md) |

Step by step, for the owner: the first rollout of ExponetDB on `app-01`
(Coolify), the Control Store backups, and **RB-10 Control Store down**. Every
step names what to check before it, because `app-01` also runs REOSA.

## 1. Preconditions and safety checks

**[DECIDED]** Before changing anything on `app-01`:

1. List the server's resources and domains in Coolify. **[OBSERVED]**
   (2026-10-05, read-only through the Coolify API): Coolify 4.3.23, one
   server `APP-01`, projects `REOSA` (19 applications) and `<other project>`;
   no ExponetDB resource and no resource on `db.exponet.cloud` exist yet.
2. Create a **separate** Coolify project `ExponetDB`. Never add ExponetDB
   resources to the `REOSA` project; never edit, restart or redeploy a REOSA
   resource; never touch `db-01` or any Supabase project.
3. Ports: nothing of ExponetDB is published on the host. `serve` is reached
   only through Traefik on `db.exponet.cloud` (container port 8080); the
   internal listener (9464) stays on loopback; the Control Store has **no**
   public port (never 5432 on the host); the gateway opens no listener before
   Wave 5.
4. Secrets: generate new ones (§2); never reuse or overwrite an existing
   Coolify secret.
5. DNS: `db.exponet.cloud` must point to `app-01` before Traefik requests
   the certificate.

## 2. First rollout

1. **Control Store resource.** Coolify PostgreSQL 17 resource
   `exponetdb-control` in the `ExponetDB` project, not published, its own
   Docker network shared only with the ExponetDB resources and the proxy.
   The initial maintenance database is `postgres`; bootstrap creates
   `exponetdb_control` itself with UTF-8 and `C` collation/ctype.
2. **Bootstrap SQL.** On a trusted machine with the image:
   `docker run --rm --user "$(id -u)" -v "$PWD:/work" <image> control-store bootstrap-sql --credentials-file /work/credentials --output /work/bootstrap.sql`.
   The script contains SCRAM verifiers only; the five passwords are in
   `credentials` (mode 0600). Run the script once as the resource's
   superuser (`psql -v ON_ERROR_STOP=1 -d postgres -f bootstrap.sql`) from
   Coolify's terminal of the database resource. The superuser password stays
   in Coolify and is never given to ExponetDB.
3. **Keyring.** `<image> keyring generate --key-id k<year>a --output /work/keyring.json`;
   store it as a Coolify secret of `serve`, `worker` and `gateway`
   (`EXPONETDB_KEYRING`) and put an offline copy with the owner.
4. **Migrate.** A one-shot resource (or a Coolify scheduled task run once)
   with `deploy/env/migrate.env.example` and the command
   `control-store migrate`. It prints the `installationId`; exit code 0
   means every bundle is applied **and** verified. In the first rollout this
   is a separate Compose service with `restart: "no"`; it remains exited 0.
5. **Roles**, in this order, each as its own Coolify application from the
   same image and tag, with the environment of `deploy/env/<role>.env.example`
   and the command `serve`, `worker`, `gateway`: worker first (it creates
   the audit partitions and exports checkpoints), then serve (Traefik:
   `db.exponet.cloud` → 8080), then gateway. Each must become `healthy`
   (the image's health check asks the internal readiness probe).
   On Coolify 4.3.23 Docker Image applications, use the explicit role
   entrypoint in [deployment.md §2](./deployment.md#2-configuration), not
   `start_command`. Verify the proxy is connected to `exponetdb` and set
   trusted proxies from that measured network before any production login.
6. **Checks after rollout.** `https://db.exponet.cloud/healthz/ready` answers
   `{"status":"ready","requestId":…}` (status and request id only; the version
   is on the internal listener); `control-store status` reports `current`;
   `keyring status` reports no missing or mismatched key; `audit verify`
   passes; the first checkpoint object exists in the bucket.

Rollback: stop the three roles (the Control Store keeps its data); a schema
migration is never rolled back automatically (control-database.md §5).

## 3. Control Store backups

**[DECIDED]** The Control Store's backup is an owner action outside
ExponetDB (C-35: backups must be restorable without ExponetDB):

- enable Coolify's scheduled backups of the dedicated `exponetdb-control`
  PostgreSQL resource: a daily complete `pg_dumpall` (Coolify's `dump_all`
  option), with an off-host destination (S3-compatible, object lock where
  available). **[OBSERVED]** (Coolify 4.3.23, first rollout) Its database-only
  backup uses `pg_dump --no-acl --no-owner`; an actual restore loses the
  runtime grants. The complete export preserves roles and privileges and
  was restored successfully with the runtime login ([evidence](./deployments/2026-10-06-app-01.md#backups-and-restore));
- keep the role passwords (credentials file) and the keyring offline,
  separately from the dump. The complete export contains sensitive SCRAM
  role verifiers, not plaintext passwords, and no keyring material; it is
  useless for decrypting stored secrets without the keyring;
- the dump, the passwords and the keyring are not enough for a new server:
  the whole list is in [`everything-is-lost.md` §2](./everything-is-lost.md#2-what-has-to-lie-outside);
- prove every new kind of dump, and one dump at least once per quarter, with
  §3a, on another machine than the one the Control Store runs on.

**[OBSERVED]** (2026-10-06) A daily complete local backup, a protected
workstation copy and a successful restore are proven. Automated off-host
delivery remains open; the local schedule does not substitute for it.

## 3a. Prove a dump

**[DECIDED]** (2026-12-22) A dump counts as a backup only when it was restored
and checked. `deploy/check-control-store-dump.sh` does both on any machine
with Docker; it needs the dump, the keyring and an ExponetDB image, and no
running ExponetDB:

```bash
deploy/check-control-store-dump.sh --image <exponetdb image> \
  --dump <pg_dumpall file, plain or gzip> --keyring <keyring file> \
  [--sha256 <checksum noted when it was made>] [--max-age-hours 26]
```

Use the image of the release that wrote the dump, or a newer one. Exit code 0
means proven, 1 not proven, 2 that the check could not run. The report (JSON) names what was checked; every fault gets one
line with its reason.

| Checked | Against |
|---|---|
| The file is whole | the closing line `pg_dumpall` writes last; a cut-off gzip fails too |
| The dump is recent | the newest heartbeat, task or audit event in it; older than `--max-age-hours` (26) fails |
| Every row in the file arrived in its table, every sequence has its value | the rows counted in the dump text, which `pg_dumpall` wrote from one snapshot of the running store; they are there when the store is gone |
| Every migration is recorded with this content and verified | the bundles in the image |
| Roles, settings, grants, tables, constraints, indexes, triggers, policies, functions | a second throwaway store, built with exactly the recorded migrations; of the daily and monthly partitions only the shape counts, so the dump may be from another month |
| The audit chain | recomputed from its oldest event; it must reach the newest checkpoint in the store |
| The keyring fits | every version of every stored secret is opened once; a missing key is named by its id |

- The script starts two PostgreSQL servers on a network without a way out and
  removes them with their data at the end, also after a failure. It reads the
  dump and the keyring where they are and changes neither.
- No row, no role verifier and no key material is printed. For the time of the
  check the machine holds the restored store and a copy of the keyring (mode
  0600, in `$TMPDIR`): use a machine that may hold them.
- It needs free disk for about twice the unpacked dump.
- Roles of the platform are listed, not judged. A right of theirs that reaches
  the store (a grant in it, a role that reads everything, a superuser role), an additional extension or another setting for every role is a
  difference and fails. So do a server setting stored with `ALTER SYSTEM`
  (`pg_dumpall` never writes one), a setting that switches triggers off or
  loads code when any role logs in to this database, and any
  `GRANT ... ON PARAMETER` to a role that is not a superuser, also a harmless one.
- **Not proven by it:** that nobody changed the file on purpose after it was
  made. A dump is SQL that a superuser runs: the check notices missing lines
  only where something else counts them, and added SQL only where it leaves a
  trace. Note the checksum when the dump is made, keep it apart from the dump
  and pass it with `--sha256`. Nor does it prove that the dump can be fetched from the off-host store
  (fetch it from there for the check, then it is), that the role passwords in
  the offline copy are still the current ones, and anything after the dump.
- CI rehearses it with the image of every change
  (`tooling/smoke/restore-check.sh`): a store is built, exported and deleted;
  its dump is proven and brought back; and cut-off, old and altered dumps and
  wrong keyrings are refused with their reason.

## 4. RB-10 Control Store down

When the whole server is gone, or the database server too, begin with
[`everything-is-lost.md`](./everything-is-lost.md).

Trigger: Control Plane `down` (every role not ready with
`control_store` or `role_credential` failing), or data loss in
`exponetdb-control`.

1. **Triage.** Is the resource running (Coolify)? Disk full? Network between
   the roles and the resource? Login refused (password rotated without
   updating the roles)? Do not restore before ruling these out.
2. **Restore** (data loss only). First stop `serve`, `worker` and `gateway`,
   and keep them stopped until step 5: a role that still runs connects by
   itself as soon as the restored store answers at the old address, and then
   everybody whose access ended since the dump is let in again. Then create a new isolated PostgreSQL 17 resource
   with maintenance database `postgres` and a temporary superuser with a
   **fresh name for this recovery**, for example `restore_admin_20261102_1530`,
   different from every role in the saved export (**[DECIDED]** VC-141: the
   superuser of an earlier recovery is part of every later dump, so the same
   name a second time stops the restore at `role ... already exists`). Do not
   run bootstrap SQL first: the complete `pg_dumpall` export creates the
   roles, databases and privileges. Decompress it and feed it to
   `psql -U restore_admin -d postgres -v ON_ERROR_STOP=1` inside the scratch
   resource. Check `control-store status` using a restored runtime login
   (`exdb_serve`, not `exdb_migrate`): the installation ID must match and
   every expected bundle must be applied and verified with matching content.
   Apply any later release's additive bundles through `control-store migrate`
   with `exdb_migrate`, never replay old `up.sql` to repair missing grants.
   Then drop the empty schema `public`, which the bootstrap had removed and
   every new database has again: `DROP SCHEMA public` in `exponetdb_control`,
   as the temporary superuser.
   Once the roles are ready (step 5), take the temporary superuser's login away
   (`ALTER ROLE restore_admin_20261102_1530 NOLOGIN`, as a superuser of the
   platform) and record its name in the incident.
3. **Integrity.** `control-store status` must be `current`; `audit verify`
   must pass. Note the last sequence of the restored chain (`lastSeq` of
   `audit verify`), **before** a role starts and writes new events. Then compare
   it with the exported checkpoints: `audit verify-copies` in a one-off
   container of the worker's image, with the worker's environment and export
   mount, and `EXPONETDB_CONTROL_STORE_URL` pointing at the restored database
   (the worker itself stays stopped until step 5). If it passes, no exported
   checkpoint was lost: set nothing. Otherwise the first copy it names must
   lie after that last sequence and be `event_missing`; anything else is a
   security incident (RB-12). Events after the dump are lost; record the gap
   as part of the incident, and set `EXPONETDB_AUDIT_ACCEPTED_GAPS` for the
   worker to
   `<last restored sequence + 1>-<sequence of the newest exported checkpoint>`
   (its file name). Keep the gaps of earlier restores; where two overlap,
   write one that covers both. `audit verify-copies` must then pass; without the setting
   the audit check stays failed. **[DECIDED]**
   (VC-143) checkpoints are made and exported **hourly** (`audit.checkpoint`):
   the newest exported checkpoint proves the chain up to its sequence and
   time, the restored head says where the dump ended, and the events between
   the dump and the loss are known only as a time span (at most an hour past
   the newest exported checkpoint), never as a count. A checkpoint that does not match the restored chain
   is a security incident (RB-12).
4. **Keys.** `keyring status` with the offline keyring: no missing key. If
   the keyring is lost too, follow RB-14.
5. **Roles, in this order.** **[DECIDED]** (2026-12-24) The restored store
   knows nothing of what was taken away since the dump: a removed person, a
   revoked API key and an old password work again. So take it away before
   anybody else can reach ExponetDB:
   1. Update `EXPONETDB_CONTROL_STORE_URL` of each resource if the host changed,
      or if a password was changed since the dump: the restored store has the
      passwords of the time of the dump. If one was changed because somebody
      else knew it, change it again now ([`bootstrap.md` §8](./bootstrap.md#8-credential-rotation)).
   2. At the reverse proxy, let only the address of the person who restores
      through to the public host (later also that of a person who has to change a
      sign-in, §4b). All paths are closed for everybody else, also `/api/v1`,
      `/mcp` and `/oauth`.
   3. Start `worker`, then `serve`; both must become ready. `gateway` stays
      stopped. **At once** open the public address from another network: the
      proxy itself must refuse it (for example 403). An error because nothing
      runs behind the proxy proves nothing. If any answer of ExponetDB appears,
      stop `serve` and correct the limit.
   4. Sign in as somebody who was an owner at the time of the dump, with the
      sign-in of that time. Without that sign-in: if the restored store knows no
      other active owner, `exponetdb auth recover-owner`
      ([`bootstrap.md` §3](./bootstrap.md#3-first-owner)); if it knows one, the
      command refuses, and that owner does the next step.
   5. Take away again what was taken away since the dump: every row of §4b, with
      a second person or the incident channel at hand. If you are not sure about
      something, take it away: it can be given again.
   6. Start `gateway`; it must become ready. Then remove the limit at the proxy
      and open the public address from the other network again.
6. **Reconcile every managed target** (**[DECIDED]** VC-010, 2026-11-02).
   The restored mirror misses what was planned and applied after the dump;
   each such target answers `LEDGER_DIVERGENCE` and blocks schema changes
   until a person adopts its ledger. For each target (`exponetdb target
   list`), nonprod first:
   1. `exponetdb migration status --target <path>`: in sync, go on with the
      next target; out of sync or `LEDGER_DIVERGENCE`:
   2. `exponetdb migration ledger reconcile --target <path> --note
      "Control Store restored from the dump of <time>; the target ledger is
      the truth"` (scope `migrations.import`, a person): it plans adopting the
      target's ledger; the mirror rows that differ move to a history, nothing
      is deleted;
   3. apply it (`--apply`, or `exponetdb plan apply <plan>`): on nonprod that
      is all (6 steps, about 6 s per target on the stack); on production the
      apply needs a re-authentication within 300 s (the CLI prints the step-up
      address and code, a person confirms) and then an approval by a person
      (10 steps);
   4. `exponetdb migration status --target <path>` again: in sync.
   A target the dump already knew in its current state needs nothing. Never
   re-run a migration to "repair" a mirror.
7. **Repeat by hand what only the Control Store knew** (§4a, right column).

### 4a. What a dump from last night does not know

With one dump a day, up to a day of the Control Store is lost. The managed
databases themselves lose nothing: they do not depend on it.

| Since the dump | After the restore | What to do |
|---|---|---|
| A change was applied to a database | The operation, its plan and its approval are gone. The change and the id of its operation are in the ledger of the database, which is why new changes are refused with `LEDGER_DIVERGENCE` until step 6 | step 6 |
| A change that was **running** at the time of the dump | The worker takes it over, asks the database and records the true end; it is never run again | nothing |
| A change that was **waiting for its approval** at the time of the dump and was applied since | It waits again. An approval does not run it a second time | reject it (it also ends by itself after 4 hours), then step 6 |
| A change that was **queued** at the time of the dump, and was canceled or applied since | The worker starts it as soon as it runs, after checking again that it still fits. A migration that was applied never runs twice; another change, such as giving a role, is made again | look at the newest operations and undo it if it was not wanted |
| Files of migrations sent since | gone from the Control Store; the repository has them | send them again with the next plan |
| Backups, restores and drills | the backups are in their repository, and the next reading of it lists them; the record of who started what is gone | nothing |
| Settings, policies, new targets, invited people, passkeys, API keys | as they were at the time of the dump | make the change again |
| **Something was taken away**: a member removed, a grant, an API key or a node revoked, a permission lowered, a password changed | **It is valid again** | §4b, before the public address is open to others (step 5) |
| A cluster credential was rotated | The old password is stored: ExponetDB cannot sign in to that cluster | agent-managed: first make sure that the node is served (next row), then `exponetdb cluster credential rotate`; external: set a password on the cluster and hand it over with `exponetdb cluster credential submit` |
| A node renewed its certificate | The gateway knows only the old one and refuses the node | revoke the node and enroll it again ([`node-runbook.md`](./node-runbook.md)) |
| A person signed in or proved their identity again | Their session is unknown; everybody signs in again. A session older than 12 hours never comes back | sign in |
| Audit events | gone; the newest exported checkpoint says how far the chain had come (step 3) | record the gap |

Whoever kept the record of the lost day (the incident channel, the merged
migration files, the ledgers of the databases) has what is needed for this
table. A shorter gap needs more dumps a day or a continuous archive of the
Control Store; neither exists today.

The rows about changes are proven by a nightly drill
(`apps/server/test/drills/restored-store.drill.test.ts`): one change runs and
one waits for its approval while the store is saved, a third comes later, the
store is deleted and restored, and no change runs twice. The other rows follow
from how each part works; they are not rehearsed.

### 4b. What to take away again first

Go through all rows, also when nobody remembers a change: the audit events that
would say so are gone with the lost day. Do it in the Web App (Access, Settings,
Infrastructure, Changes); each change asks you to prove your identity again. The
CLI only lists most of it: sign in again first (`exponetdb login --preset admin`)
and add `--all`.

| Look at | Take away again | Why it cannot wait |
|---|---|---|
| People (`exponetdb access identities`) | disable who left since the dump, with everything they are responsible for | they can sign in with their old passkey or password |
| People still shown as invited | issue a new invitation, which ends the old link, or disable them | an invitation link is valid for 24 hours, also one that was used or replaced since |
| Passwords, passkeys, authenticator apps and recovery codes that were changed or used up | let that person's address through the proxy too: they sign in with the old one and change it now. If they cannot, disable them. Enabling them later makes the old one work again, so do it only while the proxy lets nobody but the two of you through | the old one works, the new one does not |
| Roles (`exponetdb access bindings`) | remove or lower what was removed or lowered | the old rights hold on the next request |
| API keys, and service accounts with their client keys | revoke what was revoked, also keys that were replaced because somebody else knew them | they need no sign-in of a person |
| Connected applications of people | revoke what was revoked, all of them when in doubt | a renewed token is unknown and the one before it works again; the honest program must be connected again anyway |
| OAuth clients (`exponetdb access clients`) | disable what was disabled | a person could consent to one again |
| Nodes (`exponetdb node list`) | revoke what was revoked (`exponetdb node revoke <node> --apply`) | `gateway` would let the node in, so this comes before its start |
| Rules for approvals and for data reads by agents | tighten again what was tightened | the looser rule decides |
| Targets, clusters and exceptions for execution roles | suspend, declare as production or revoke again what was | changes would run where they were stopped, or without the approval production asks for |
| Notification channels | disable what was disabled | the worker sends to every channel that is on |
| Break-glass grants, if the dump is younger than two hours | revoke all | an ended one is live again until its time is over |
| Changes that wait for an approval (`exponetdb operation list`) | reject what was rejected, canceled or already applied | somebody could approve it |

## 5. RB-17 Control Store disk full (`ENOSPC`)

**[DECIDED]** (verification campaign fix VC-001, 2026-11-02; measured on a
disposable stack, 420 MB volume.) Trigger: every role not ready, the
Control Store container exited, and its log shows
`PANIC: could not write to file "pg_wal/xlogtemp…": No space left on device`
followed by `shutting down due to startup process failure`. PostgreSQL stops
on a failed WAL write, and a plain restart fails again while the volume is
full. Nothing committed is lost.

1. **Do not delete files** under the data directory or `pg_wal`, and do not
   try to `DELETE` rows: `migrations.bundle_revisions` and the audit tables are
   append-only and refuse it for every login, the superuser included.
2. **Grow the volume** (or move the data directory to a larger one), then
   start the container. On the stack PostgreSQL accepted connections 1.4 s
   after the start and the roles were ready 2.4 s later without a restart.
3. **Integrity.** `control-store status` must be `current` and `audit verify`
   must pass.
4. **Find what filled it.** Bundle bytes by identity over the last day, as a
   runtime login such as `exdb_serve`:
   `SELECT ingested_by, count(*), sum(octet_length(up_sql) + octet_length(manifest_yaml) + coalesce(octet_length(verify_sql), 0) + coalesce(octet_length(down_sql), 0)) AS bytes FROM migrations.bundle_revisions WHERE ingested_at > now() - interval '1 day' GROUP BY 1 ORDER BY 3 DESC`,
   and the audit events `migration.bundle.ingested` (every ingest is audited
   since this fix; one identity stores at most 64 MiB of bundle bytes in 24
   hours, more answers `RATE_LIMITED`). A hostile identity: RB-11.
5. **Prevent.** Set `EXPONETDB_CONTROL_STORE_VOLUME_BYTES` on serve to the
   Control Store volume's size: installation health then shows the component
   `control_store_volume` (degraded from 80 %, reason
   `volume_above_80_percent`), and from 90 % bundle ingest answers 507
   `CONTROL_STORE_VOLUME_FULL` while everything else goes on (**[DECIDED]**
   [OD-70](../00-product/open-decisions.md#od-70-control-store-disk-and-bundle-ingest)
   (b), built 2026-11-02). The share is the database's own size: WAL and
   other files on the volume are not counted, so still alert on the host's
   disk use. Keep WAL on its own volume where the platform allows it, and
   leave free space for at least a day of the quota per active identity.
6. **Free space** (**[DECIDED]** OD-70 (d)). Revisions no plan references and
   older than 90 days can be purged by a person with `operations.recover`:
   `POST /api/v1/projects/{id}/bundle-revisions/purge` with a reason plans
   `migration.revisions.purge` (it lists the revisions and their bytes), and
   `POST /api/v1/plans/{id}/apply` with re-authentication lets the worker
   delete exactly those (audited `migration.revisions.purged`). The database
   refuses any other delete. Recent hostile ingests are younger than 90 days:
   for them grow the volume (step 2). A delete frees space inside the
   database but does not shrink its files, so `pg_database_size` and the
   volume component (and with them `CONTROL_STORE_VOLUME_FULL`) stay where
   they were until the table is rewritten: in a maintenance window, as the
   Control Store owner, `VACUUM (FULL) migrations.bundle_revisions` (it holds
   an `ACCESS EXCLUSIVE` lock on the table while it runs: no ingest and no
   migration plan meanwhile). The plans tables are locked by the purge itself
   only while it deletes (at most 5 s of waiting, then it fails and deletes
   nothing).
