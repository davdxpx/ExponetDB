# Everything is lost: what now?

| | |
|---|---|
| Status | **[DECIDED]** (2026-12-24). A path through the runbooks, and the list of what has to lie outside. What is rehearsed is in §8 |
| Applies to | an installation whose server is gone: the one of ExponetDB, the one of the databases, or both |
| Read before | nothing, when it has happened: begin with §1. Otherwise §2, today |

Everything this page needs must be reachable while ExponetDB, its server and the
Web App are gone. **Keep a copy of this page and of the documents it links to
with the things of §2.** Names here are examples.

## 1. The first minutes

1. **Delete nothing and rebuild nothing yet.** A disk that seems lost may come
   back, and an old backup may be the only one.
2. Find out what is really gone:

   | What answers | What is lost | Go to |
   |---|---|---|
   | The databases answer, the server of ExponetDB too, ExponetDB does not | at most the Control Store | [RB-10](./control-store-runbook.md#4-rb-10-control-store-down) |
   | The databases answer, the server of ExponetDB does not | ExponetDB. **Applications go on**: they connect to their databases directly | §3 |
   | The server of ExponetDB answers, a database server does not | that server | §4, steps 1 to 6 and 8. ExponetDB cannot restore onto a server that does not have the cluster yet, so the offline script does it. While ExponetDB runs, download a fresh script and write down which backups it lists |
   | Neither | both | §4: databases first, ExponetDB after them |

3. Is a server only unreachable? Ask the provider before you replace it. **An old
   server must never run beside its replacement:** a database server takes writes
   nobody sees, and a second `worker` acts on the same databases. Do not wipe it
   either: the old Control Store holds the day the dump lacks.
4. Was it an attack? Then somebody knows the old passwords and keys, and the newest
   backup may hold what they did. Use new machines, restore to a time **before** the
   break-in (§4 step 2; for the Control Store take a dump from before it), and
   change what lay on the old machines before you open anything (§6, last row).
5. Write down from now on what you do and when. Until ExponetDB runs again there
   is no other record.

## 2. What has to lie outside

Each row in at least one place that does not disappear together with the servers:
not on them, not only with the same provider account, and not only in a password
manager whose second factor was on a lost device. Whoever has the dump
and the keyring can read every stored secret, so keep those two apart.

| Keep | Why | Without it |
|---|---|---|
| **The newest dump of the Control Store**, some older ones, and the SHA-256 of each noted when it was made ([§3](./control-store-runbook.md#3-control-store-backups)) | people, rights, targets, plans, audit, encrypted credentials | a new installation (§5) |
| **The keyring**, in two places offline ([`secrets.md` §5](../08-auth-and-security/secrets.md#5-bootstrap-secrets-and-coolify)) | opens every secret in the dump | a new installation (§5) |
| **The passwords of the Control Store roles**, that of `exdb_migrate` too, and earlier ones as long as a dump from their time is kept | a restored dump brings back the passwords of its time | a superuser of the restored store sets new ones |
| **The exported audit checkpoints** (their bucket, or a copy of their directory) | they prove how far the audit had come | `audit verify-copies` ends with `checkpoint_copy_missing`. When the copies lay on the lost server, that is the reason and not an attack: record it |
| **The settings of each role** (`serve`, `worker`, `gateway`): every `EXPONETDB_*` variable (the keyring and the passwords not here, but in their own rows), and the start command, networks, mounts, stop time and memory limit of its container ([`deployment.md` §2](./deployment.md#2-configuration)); the configuration of the reverse proxy | see the table below | the roles refuse to start, or run with something switched off |
| **The image that runs** (`docker save`) or its version and a way to get it: a token for a private registry, or the source at its tag. A registry on the same server is lost with it | the same or a newer release can read the dump, an older one refuses to start | the image is built again from the tag |
| **`deploy/check-control-store-dump.sh`** and this documentation | to prove the dump, and to know the steps | the repository, if it can be reached |
| **For each cluster the offline script** of `exponetdb restore runbook <cluster> --repository <id> --out <file>`, with the SHA-256 **and the list of variables** it prints | restores the databases without ExponetDB ([RB-08 §3.2](./backup-runbooks.md#32-without-exponetdb-c-35)) | the commands of the backup engine by hand, under pressure |
| **For each repository** its passphrase, and the storage's address, access key and secret | the script asks for them and contains none | an encrypted backup without its passphrase is lost for good |
| **The configuration of each database server** outside its data directory: `postgresql.conf` and the files it includes, `pg_hba.conf`, `pg_ident.conf`, the server certificate with its key and CA (again after each renewal), the configuration of the backup engine, **the timers or cron jobs that start the backups**, `/etc/exponetdb-node`, the release of the operating system, the installed extensions and versions | a backup of the data directory need not contain it: Debian keeps it in `/etc/postgresql` | applications are refused although the data is back, and no backup runs any more |
| **Names, network and access**: DNS records and who can change them, private addresses, firewall rules, the SSH keys of the servers, the accounts of the provider, the domain and the image registry | new servers have to answer under the old names | nothing can be pointed at the new servers |
| **The sign-in of an owner** that does not depend on one device: a second passkey, or password, authenticator app and recovery codes | the first person in has to be an owner | `exponetdb auth recover-owner`, only when no other active owner exists |
| **The key of the agent root CA**, written once by `exponetdb node-pki init` ([`deployment.md` §2](./deployment.md#2-configuration)) | not needed for a restore; needed to renew the CAs below it, which last five years (**[PLANNED]**: there is no command for it yet) | a new installation when they expire |

Settings that are easy to lose:

| Setting | What happens when it is missing or different |
|---|---|
| `EXPONETDB_INSTALLATION_ID` | the roles refuse to start; `control-store status` shows the id of the dump |
| `EXPONETDB_PUBLIC_URL` | missing: `serve` refuses to start. Another host: every passkey is unusable and programs have to be connected again |
| `EXPONETDB_WEBAUTHN_RP_ID` | missing, when it was a parent domain of the host, or different: **every passkey is unusable** |
| `EXPONETDB_TRUSTED_PROXIES` | missing: everybody seems to come from the address of the proxy and shares its limits. Too wide: others can pretend another address. Measure it on the new server, do not copy it |
| `EXPONETDB_EGRESS_ADDRESSES` | missing: plans for `pg_hba.conf` are refused. The old address after a move: such a plan can lock ExponetDB out |
| `EXPONETDB_GATEWAY_LISTEN` | missing: no agent can connect, and `gateway` still reads ready |
| `EXPONETDB_AUDIT_S3_*` or `EXPONETDB_AUDIT_EXPORT_DIR` | missing: no copies of audit checkpoints; the `worker` says so |
| `EXPONETDB_AUDIT_ACCEPTED_GAPS` | missing after an earlier restore: the audit check fails again |
| `EXPONETDB_OAUTH_CLIENT_REGISTRATION` | missing means `open`: an installation that had `review` lets new programs in without an administrator, and says nothing |
| `EXPONETDB_BACKUP_EXECUTION`, `EXPONETDB_RESTORE_EXECUTION` | missing means `disabled`: backups, drills and recoveries that a person starts through ExponetDB are refused. The same value on `serve` and `worker` |

**Once a year, and after every change of a row:** take the things from where they
lie, on a machine that is not one of the servers, and

1. prove the dump with the keyring
   ([§3a](./control-store-runbook.md#3a-prove-a-dump)): this tests both, and the image;
2. restore it once more into a throwaway PostgreSQL 17 (RB-10 step 2) and connect
   with one of the role passwords: the check of step 1 does not test them;
3. run the offline script of one cluster into an empty directory;
4. sign in as an owner with the second sign-in;
5. read the list of settings against the running roles.

## 3. The server of ExponetDB is gone

The databases go on. Until ExponetDB is back there are no changes through it and no
warnings.

**Look at once whether the databases still save themselves.** The schedule is on
each database server, as a timer or a cron job. ExponetDB starts no backup by
itself, also when a backup policy names times.

1. **A new server** with the container platform, the private network and an empty
   PostgreSQL 17 for the Control Store. Give it the private address of the old one
   where you can: `pg_hba.conf` of the clusters lets in ExponetDB's address, and
   agents connect to the address they were enrolled with. ExponetDB cannot send
   agents a new address yet (**[OPEN:
   [OD-27](../00-product/open-decisions.md#od-27-moving-the-agent-gateway-to-a-new-address)]**).
   - With another address and a gateway that agents know **by name**: change the
     private DNS record, and `EXPONETDB_GATEWAY_LISTEN` to the new address.
   - With another address and a gateway they know **by address**: give the new
     server the old address as a second one, and let the gateway listen on it.
   - When the address ExponetDB connects **from** changes: change `pg_hba.conf` and
     the firewall on each database server by hand, and put the new address into
     `EXPONETDB_EGRESS_ADDRESSES`.
2. **The public name.** Point its DNS record at the new server and let the reverse
   proxy get a certificate: without a valid one no browser opens the page and no
   passkey works. Close the host for everybody else **in the proxy, by the address
   of the client**, not in the firewall: the certificate authority has to reach it.
   Do this before `serve` runs. The gateway listens on the private address only
   ([`deployment.md` §4](./deployment.md#4-network-rules)).
3. **The image** of the version that ran, or a newer one; not an older one. A newer
   one needs `control-store migrate` on the restored store before the roles start.
4. **The Control Store:** compare the SHA-256 of the dump, then
   [RB-10](./control-store-runbook.md#4-rb-10-control-store-down) from step 2, in
   its order. Step 5 decides who gets in: whatever was taken away since the dump
   is valid again until you take it away.
5. **The agents** connect by themselves once `gateway` runs. Two kinds do not: those
   that renewed their certificate after the dump, and those that were cut off until
   it expired. A certificate lasts 72 hours and is renewed after 48, so with a dump
   from last night expect some of the first kind, and after a day without a gateway
   the first of the second. For each of them:
   - revoke and decommission the node in ExponetDB;
   - create a new token for **the same server record**
     (`exponetdb node enrollment create <server> --token-file <new file>`). Do not
     register the server or its cluster again;
   - on the host stop the agent, move `/var/lib/exponetdb-node` aside, and enroll it
     from step 3 of [`node-runbook.md` §3](./node-runbook.md#3-register-and-enroll).
6. Go on with §6.

## 4. Both are gone

**The databases first.** Applications need them and not ExponetDB, and the offline
script needs no ExponetDB. Only when several people are there, build §3 at the
same time.

1. **A new database server**: the same release of the operating system (another C
   library can sort text differently, and then indexes are wrong), the same
   processor architecture, the same major version of PostgreSQL, the extensions of
   the old server, the backup engine, free disk for the data and the WAL. Give it the
   old private address and name where you can. Leave the backup schedule off.
2. **Run the offline script** of each cluster as the system user `postgres`, after
   comparing its SHA-256. It refuses rather than guess; what its questions mean is in
   [RB-08 §3.2](./backup-runbooks.md#32-without-exponetdb-c-35). Set these first:

   | Engine | Variables |
   |---|---|
   | both | `TARGET_DIR`: the directory the server will use for good, empty. When the package of the system already made a cluster there, make sure that it is the new, empty one, and remove it (Debian: `pg_dropcluster --stop <major> main`). `PG_BIN`: for example `/usr/lib/postgresql/<major>/bin` |
   | pgBackRest | the files with the secrets: `CIPHER_PASS_FILE`, `S3_KEY_FILE`, `S3_SECRET_FILE`; `S3_URI_STYLE=path` where the storage needs it |
   | restic | the files with the secrets: `RESTIC_PASSWORD_FILE`, `AWS_ACCESS_KEY_ID_FILE`, `AWS_SECRET_ACCESS_KEY_FILE` |

   **Up to which moment?** Without more, pgBackRest restores up to the last archived
   change: right when the server broke. When somebody deleted or changed data
   before that, on purpose or not, it brings the damage back too: choose a time
   before it, `RESTORE_TYPE=time RESTORE_TARGET='2026-10-26 09:30:00+00'`.
3. **Check before anybody connects**: the position it prints against the newest
   archived WAL, the index check, the rows you know. It prints the commands. Write
   down up to when the data goes: everything after it is lost.
4. **Make it the server.** The script starts the copy with a private
   configuration: reachable from the machine itself only, without archiving. While
   it runs that way, disable or drop its subscriptions, and look at the event
   triggers the script names. Then stop it, put the real configuration,
   `pg_hba.conf` and the certificate in place (`data_directory` when you chose
   another path), and start it as the service of the system. Let in only yourself
   until step 6.
5. **Take a new full backup at once, before applications write much**, as `postgres`:

   ```sh
   pgbackrest --stanza=<stanza> --type=full --no-expire-auto backup
   ```

   Without `--no-expire-auto` old backups can be deleted before anybody knows
   whether the restored data is right. Restore any later point only from a backup
   taken after the switch: from an older one PostgreSQL can bring back the old
   history or a mixture without an error
   ([RB-08 §3.1](./backup-runbooks.md#31-with-exponetdb), step 7). Do not write
   into the repository from two servers.
6. Let the applications connect, the most important one first. When the data is
   accepted, **switch the backup schedule on again**: its next run may delete old
   backups.
7. **Now ExponetDB**: §3, but leave step 6 of RB-10 (the ledgers) until step 8 is
   done.
8. **Bring the two together.** Each may stem from another moment.
   - A restored data directory keeps its identifier, so ExponetDB recognizes the
     cluster. Do not register the server or the cluster again.
   - When the address changed: `exponetdb cluster endpoint add`, then retire the old
     one. When ExponetDB cannot sign in, the cluster and the store have passwords of
     different days: rotate or submit the credential
     ([§4a](./control-store-runbook.md#4a-what-a-dump-from-last-night-does-not-know)).
     When **both** changed, each step needs the other: add the endpoint while its
     port is still closed, which is accepted, then open the port and submit the
     credential. This follows from the code and was not tried.
   - The agent of the old server is gone: install it on the new one
     ([`node-runbook.md` §2](./node-runbook.md#2-install)) and enroll it as in §3 step 5.
   - Now reconcile the ledgers (RB-10 step 6). If a database is **older** than the
     dump, changes that ExponetDB knows as applied are missing in it. The ledger in
     the database is the truth. Plan them again; nothing runs them by itself.
   - A cluster restored from a **logical** backup (restic) is a new one to ExponetDB.
     Its roles have no passwords until you set them. Applications can use it, but its
     databases carry the mark of the old targets, and ExponetDB refuses to register
     them (`other_target`). There is no command for that yet.

## 5. The keyring is gone too

Look in all three places of
[`secrets.md` §5](../08-auth-and-security/secrets.md#5-bootstrap-secrets-and-coolify)
first, and at every machine a role ever ran on. If no copy is left, the dump
cannot be opened by anybody, ExponetDB's authors included. RB-14 says what to do:
a new installation, the old store kept for reading its history. The databases lose
nothing and applications go on.

The same holds when every dump is lost. In both cases the databases carry the mark of
the old installation, and a new one refuses to register them
(`foreign_installation`). That is meant to keep two installations off one database;
a way to hand a database over does not exist yet.

## 6. When it runs again

| Check | How |
|---|---|
| The store is whole | `control-store status` is `current`, `audit verify` passes, the lost span is recorded (RB-10 step 3) |
| Nobody is in who should not be | done in RB-10 step 5, before the public host was open; go through [§4b](./control-store-runbook.md#4b-what-to-take-away-again-first) once more |
| Every database is watched and in sync | `exponetdb target list`, `exponetdb migration status --target <path>` |
| Every server has a live agent | `exponetdb node list --all` |
| Every cluster is saved | a backup **after** the recovery is there and verified, the schedule on the server ran once by itself, the WAL archive is not failing |
| The Control Store is saved | its schedule is set up on the new server, and the first new dump is proven with [§3a](./control-store-runbook.md#3a-prove-a-dump) |
| §2 is complete again | new passwords, the new settings, scripts generated again when a repository changed |
| After an attack, or when the old disk is in other hands | change what lay on it: Control Store passwords, master key ([`secrets.md` §3.1](../08-auth-and-security/secrets.md#31-changing-the-master-key-without-an-outage)), cluster credentials and application passwords, server certificates, storage keys, the passphrase of the backups (a new repository), API keys, authenticator apps, and the job-signing key ([`node-runbook.md` §5](./node-runbook.md#5-rotating-the-job-signing-key), then enroll every node again). A changed master key does not protect a dump the other side has together with the old one: then the secrets inside it have to change as well. The CAs of the agents cannot be replaced yet: when their keys are known, only a new installation helps |

Then write the incident down
([`incident-model.md` §5](./incident-model.md#5-after-an-incident)): what was lost,
from when to when, what took longest, and what was missing from §2.

## 7. How much is lost, and how long it takes

- **A database**: what was written after the last archived WAL segment.
  `exponetdb backup list <cluster>` shows it while ExponetDB runs.
- **ExponetDB**: everything since the last dump. With one a day that is up to a day of plans,
  approvals and audit, and never data of an application.
- **How long** depends on the size of the backups and the network. The last counted
  restore drill of a cluster says how long its data took; for the Control Store,
  measure it at the yearly test. Write both numbers beside the list of §2.

## 8. What is rehearsed

**[OBSERVED]** (2026-12-24)

| Part | Rehearsed by |
|---|---|
| A store is deleted and comes back from its dump, the keyring and the role passwords; a `worker` runs on it. No sign-in, no agent | CI, for every change that is not documentation only (`tooling/smoke/restore-check.sh`) |
| Changes that ran or waited at the time of the dump do not run twice | nightly drill (`apps/server/test/drills/restored-store.drill.test.ts`) |
| The offline script restores without ExponetDB | lab tests (`packages/backups/test/runbook-history.lab.test.ts`, `runbook-restic.lab.test.ts`) |

**[PLANNED]** Bringing the store back only from the list of §2, with a person who
signs in and access that is taken away before the host opens.

**Not rehearsed:** both servers lost at once (§4) from beginning to end, a new
address for ExponetDB or its gateway, and §2 against a real installation. Only the owner of an
installation can do the last one.
