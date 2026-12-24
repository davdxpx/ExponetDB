# Adopting an existing backup repository

| | |
|---|---|
| Status | Wave 9 Part B (2026-10-26); **not exercised on a real repository** ([`PRE-WAVE-11-REVIEW.md` W9-02](../14-roadmap/PRE-WAVE-11-REVIEW.md#w9-02-manual-test-matrix)) |
| Decisions | [ADR-0036](../01-architecture/adr/0036-backup-repositories-and-providers.md) (repositories, adopt → observe → hand-over), OD-52 (existing setups are adopted, not re-created), [OD-4](../00-product/open-decisions.md) (storage provider: **open**, blocks the full G9 acceptance) |
| Read with | [`architecture.md`](./architecture.md), [`backup-engines.md`](./backup-engines.md), [`../12-operations/backup-runbooks.md`](../12-operations/backup-runbooks.md) |

**[DECIDED]** ExponetDB adopts a repository that already exists and starts
by **reading** it. Adoption changes nothing on the host: no
`archive_command`, `restore_command`, timer, stanza, repository chain, key
or credential. This guide is provider-neutral; it names Cloudflare R2 and
Hetzner Object Storage only where their immutability contracts differ.
**No provider is chosen here** (OD-4).

## 1. Ownership modes

| Mode | What ExponetDB does | What it never does |
|---|---|---|
| `external` | knows the repository exists (a record) | read it |
| `adopted_observed` (after adoption) | `backup.list@1` (catalog), `wal.archive_status@1`, `backup.timers@1` (systemd timers of the host's own schedule), `backup.verify@1` and `@2` where activated | start a backup, expire, change configuration |
| `adopted_runs` | also **incremental** pgBackRest backups, always with `--no-expire-auto` | a full or differential backup, expiry, configuration |
| `owned` | **refused** in V1 (`CAPABILITY_UNAVAILABLE`): writing a repository configuration needs a capability that does not exist | |

A mode is a **two-party** fact: the Control Store record and the host's
mode file must both allow it.

- The record changes by a plan: `exponetdb backup ownership <repository>
  --to adopted_runs --host-configuration-unchanged` (`backup.repository.ownership`;
  human approval and re-authentication on production, rule
  `backup.change-prod-approval`).
- For a pgBackRest repository the host also binds the id to its location:
  `/etc/exponetdb-node/repositories/<repositoryId>/pgbackrest` (owner `root`)
  with `stanza=<name>` and `repo=<n>`. It is required before the mode may
  allow runs; a job naming another stanza or repository is refused.
- The host side is the file `/etc/exponetdb-node/repositories/<repositoryId>/mode`,
  owned by `root`, not writable by group or others, containing one word:
  `adopted_observed`, `adopted_runs` or `owned`. A missing file means
  `adopted_observed`. A file with an unsafe owner or mode, or an unknown
  word, refuses every job on that repository (`PRECONDITION_FAILED`).

A compromised Control Plane therefore cannot start runs on a repository
whose host says `adopted_observed`, and a host file alone does not make
ExponetDB start runs either.

## 2. Adoption steps

1. **Prerequisites.** The cluster is registered, confirmed and
   agent-managed; its node is enrolled and reports the backup capabilities
   (`backup.list@1` at least). The pgBackRest configuration on the host is
   readable by the helper (`/etc/pgbackrest/pgbackrest.conf` or
   `/etc/pgbackrest.conf`, owner `root` or `postgres`, not world-writable).
   For a restic repository (L2 logical dumps, L3 copies) the operator
   provisions `/etc/exponetdb-node/repositories/<repositoryId>/` with
   `repository` (the restic repository), `password` (mode 0600) and an
   optional `env` file (allowlisted `KEY=VALUE` lines: storage credentials
   and restic options only).
2. **Plan the adoption** with a request file:
   `exponetdb backup adopt <cluster> --file adopt.json`. The file names the
   layer, engine, provider, the location as recorded (endpoint host,
   region, bucket, prefix; stanza and repo index for pgBackRest), the
   priority, purpose and lock mode as the operator knows it. It carries no
   secret: the request schema has no field for one (`secretSource` is
   always `host_config`). The plan binds the cluster's `system_identifier`.
   **[DECIDED]** An endpoint host ending in a reserved or special-use
   suffix (`.local`, `.localhost`, `.internal`, `.invalid`, `.test`,
   `.example`) never reaches a real object store and is refused, by the
   request schema and again by the planner, as `VALIDATION_FAILED` with the
   field `/location/endpointHost` and the reason in its message (maturation
   DBX, UXT-2 round 2 F-N3). A lab whose hosts use such names (the
   walkthrough lab uses `.test` on purpose) adopts a `posix` repository, or
   names the store by a real host name.
3. **Apply** (`exponetdb plan apply <plan>`). The record starts as
   `adopted_observed`, state `observing`, revision 1.
4. **Observe.** A catalog refresh runs on request:
   `exponetdb backup refresh <cluster>` (or the Web App's refresh, or
   `POST /clusters/{id}/backups/refresh`), and **[DECIDED]** (OD-73) every 5
   minutes as the worker's own operation (`backups.catalog_refresh`,
   [`architecture.md` §5](./architecture.md#5-operations)). A mirror
   older than 30 minutes (the node was offline, every refresh failed) keeps
   the protection state at most `at_risk` (reason `catalog_stale`), never
   `protected`. Each refresh reconciles the
   engine's listing into the mirror ([`architecture.md` §3](./architecture.md#3-catalog)):
   - a stanza whose `db-system-id` differs from the registered cluster's
     fails closed: nothing is mirrored, the critical finding
     `backup_identity_mismatch` opens and the repository is `degraded`;
   - an unreadable stanza is `BACKUP_REPOSITORY_UNAVAILABLE`, never an
     empty catalog; what was mirrored stays;
   - a backup the engine no longer lists is marked `missing_in_engine`,
     never removed, and does not count as protection
     (`backup_catalog_divergence`).
5. **Check what the record says**: `exponetdb backup list <cluster>` shows
   the protection state with its reasons. A newly adopted repository is
   at best `unproven` until a backup was verified and a drill passed.
6. **Verify and drill** (when activated, §5): new backups are checked every
   night by themselves; to check one now, `exponetdb backup verify
   <cluster> <backup>`. Then `exponetdb drill plan <cluster> --repository
   <id> --selection latest`. Only a passed drill gives a measured RTO.

## 3. Encryption and the 2026-10-04 advisory

**[OBSERVED]** (pgBackRest release notes, read 2026-10-26) pgBackRest
2.59.3 (2026-10-04) fixes weak encryption subkeys and salts that could be
generated when OpenSSL could not read system random data. `stanza-create`
generates the subkeys of `archive.info` and `backup.info` once, so an
upgrade does **not** replace a weak subkey. The project publishes a check
for existing stanzas (it counts zero bytes per subkey; six or more mean a
weak subkey) and notes that it cannot detect weak subkeys of OpenSSL 1.0
builds before 2.53.

**[DECIDED]** ExponetDB does not read subkeys: they are key material, and
the helper never reads `cipher-pass`. For every encrypted pgBackRest
repository the operator runs the project's published check **on the
host**, following the release notes of 2.59.3 exactly, and records the
result:

| Result | What to do |
|---|---|
| no weak subkey | record it as passed ([§3.2](#32-recording-a-check-made-by-hand)); the next reading of the catalog closes `backup_engine_advisory` |
| weak subkey | record it as failed; a new stanza in a new repository (a new repository record, adopted or created), a new full backup into it after the upgrade; the old repository stays adopted and read-only only as long as its backups are needed for the retention, then is retired; never re-key in place |
| check not possible (OpenSSL 1.0 before 2.53) | treat as weak |

Until then the finding `backup_engine_advisory` (warning) stays open for
the repository and its protection is at most `unproven` (reason
`subkey_check_missing`); a recorded weak subkey makes it `at_risk`
(`subkeys_weak`). An engine observed
below **2.59.3** is the same finding with advisory `below_floor`, which no
record ends. 2.60.0
(2026-10-18) additionally stops a restore on an invalid page checksum; it
is the recommended candidate after its soak.

### 3.1 The offline copy of the key

**[DECIDED]** (2026-11-07, ADR-0036 §4) Every encrypted repository keeps
the protection reason `offline_key_unconfirmed` (the cluster is at most
`at_risk`) until a person states that an offline copy of its key exists:
the pgBackRest `repo<n>-cipher-pass`, the restic password. This is an
attestation, not a proof; ExponetDB never reads the key.

1. Put the copy where the Control Plane cannot reach it (a password
   manager, a printed sheet in a safe) and check that it opens.
2. Plan the attestation:
   `exponetdb backup attest-offline-key <repository> --statement "Passphrase
   in the owner's password manager, entry checked 2026-11-07"`. The
   statement says where the copy is kept and when it was checked; it never
   contains the key. It is stored in the plan and the append-only audit
   event as untrusted text, so a statement that looks like a pasted key (a
   run of 32 or more letters and digits without a space) is refused.
3. Apply it with `exponetdb plan apply <plan>` (a fresh re-authentication;
   class `high`). On a production cluster the plan waits for a person's
   approval first (rule `backup.change-prod-approval`).
4. The repository shows `attested <time>` (`encryption.offlineCopyConfirmedAt`)
   and the reason `offline_key_unconfirmed` is gone from the protection state.

A repository that is retired, or whose cipher is `none` (as the engine
reported it, else as declared), is refused (`REGISTRY_CONFLICT`,
`repository_retired` or `repository_unencrypted`). A later statement (after
a new check of the copy) is a new plan; it moves the time forward and the
audit keeps every statement. An attestation is never taken back; when the
copy is lost, write a new one and attest again.

### 3.2 Recording a check made by hand

**[OBSERVED]** Two facts about a repository are checked by a person, because
ExponetDB reads no key and deletes nothing to try it: the deletion lock (§4)
and the encryption sub-keys (above). The result is recorded with who, when
and what was seen:

1. Make the check on the host or with the host's storage credential.
2. Plan the record, also when the check failed: "Record a check" beside the
   repository on the target's Backups page, or
   `exponetdb backup record-check <repository> --subject deletion_lock
   --outcome passed --checked-at 2026-12-01T10:00:00Z --observed "Delete and
   overwrite of a WAL file refused, backup.info rewritten"`.
   The text is stored for good as untrusted text; one that looks like a key
   is refused.
3. Apply the plan (a fresh re-authentication, class `high`; on a production
   cluster a person approves it first, rule `backup.change-prod-approval`).

The newest check by its own time counts, so an old result recorded late does
not replace a newer one; of two with the same time the failed one counts. A
lock counts as passed only when the host's credential can also not change its
rules or bypass it (§4). A weak sub-key does not become a strong one: after a
failed check a passed one is only right when the first result was a mistake.
Record a passed check of the sub-keys only when the engine was at 2.59.3 or
newer when you made it; ExponetDB refuses one while the engine is older or not
read yet. After a stanza was made again in the same place, check and record
again. A repository declared without a lock counts as locked only through a
check made after its adoption. What was seen is shown to everybody who may read
the backups or the plan: name no bucket or address in it. A record is never changed or deleted; a new check is
a new record. It rests on the person's word, and every interface shows it
with their name.

## 4. Locks and immutability

**[DECIDED]** ExponetDB never shows a lock as protecting anything until it
is **proven** by a recorded experiment (§3.2). `lock.capability` reads `proven`
while the newest recorded check passed and is not older than 365 days; the
repository row itself never holds that value. The record's `lockMode` is what the
operator states (`none`, `s3_object_lock`, `r2_bucket_lock`, `unknown`);
`lockCapability` starts `unknown`.

| Provider contract | What pgBackRest needs | What to check before relying on it |
|---|---|---|
| **R2 bucket lock** (prefix-scoped; blocks delete **and overwrite**; changeable by a token with bucket-configuration rights) | `archive.info`, `backup.info`, their `.copy` files, `backup.history` and each label's `backup.manifest*` are rewritten while backups and expiry run | the lock covers only immutable prefixes (WAL segments, backup set files), never the metadata above; expiry retention ≥ lock duration; the host's token has **no** bucket-configuration right |
| **Hetzner Object Lock** (enabled at bucket creation only; `GOVERNANCE` or `COMPLIANCE`) | the same rewrites succeed as new versions when the bucket is versioned | the bucket was created with Object Lock; default retention in `COMPLIANCE` mode, or `GOVERNANCE` with the bypass permission shown to be absent from the host's credential; whether overwritten metadata versions are kept is the open spike T-S3-5 |

The experiment that proves a lock (a delete and an overwrite of a protected
object refused with the host's credential, a metadata rewrite accepted) is
the owner's pre-Wave-11 test on a real bucket
([`PRE-WAVE-11-REVIEW.md` W9-02](../14-roadmap/PRE-WAVE-11-REVIEW.md#w9-02-manual-test-matrix),
T-S3-1 to T-S3-6). It is not run from this repository.

## 5. Activation

**[DECIDED]** Every run that executes the engine is off by default and
turned on per installation:

| Setting | Values | Default |
|---|---|---|
| `EXPONETDB_BACKUP_EXECUTION` | `disabled`, `nonprod` (runs and verification on nonprod clusters only), `all` | `disabled` |
| `EXPONETDB_RESTORE_EXECUTION` | `disabled`, `scratch` (drills into scratch only), `all` (also recovery into a new cluster) | `disabled` |
| `EXPONETDB_RESTORE_DRILLS` (worker only) | `disabled`, `weekly` (the [weekly drill](./restore.md#6-drills) runs by itself; needs `EXPONETDB_RESTORE_EXECUTION` `scratch` or `all`) | `disabled` |

A refused plan or run answers `FEATURE_NOT_ACTIVATED` with the setting's
name. Catalog refreshes (`backup.list@1`) are reads and need no activation.

`EXPONETDB_BACKUP_EXECUTION` also turns on the nightly check of new backups
([`architecture.md` §6](./architecture.md#6-backup-run-outcome)), in every
observed repository. The ownership of a repository has nothing to do with it:
`adopted_runs` starts no backup and no check by itself.

## 6. Retiring a repository record

`exponetdb backup retire-repository <repository> --storage-kept
--no-longer-protected` retires the **record** only: nothing in storage or
on the host is deleted. Its catalog, runs, restores and drills stay as
history. A cluster or server is not retired while one of its repositories
is live, an engine run is not over or a restore is not discarded (the
dependency port of [registry retirement](../02-control-plane/registry.md),
and the Control Store guard `EXB07`).
