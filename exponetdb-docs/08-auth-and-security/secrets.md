# Secrets

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; Wave 2 implementation (§2.1, §2.2, §3, §4) accepted with G2 on 2026-10-05 |
| Applies to | Wave 2 (keyring, envelope, store), Wave 4 (credential store) |
| Read before | [`../03-database-model/credentials-and-roles.md`](../03-database-model/credentials-and-roles.md) |

## 1. What is secret

| Secret | Where it lives | Who can use it |
|---|---|---|
| ExponetDB's observer credentials (`exponetdb_observer`) | Control Store `secret_blobs_observer` (encrypted) | `worker`, `serve` (planning, fast staleness checks) |
| ExponetDB's other PostgreSQL credentials (reader, operator, migrator) | Control Store `secret_blobs_worker` (encrypted) | `worker` only |
| OAuth refresh/access tokens, authorization codes, API keys, session ids | Control Store, **hashes only** | validation only; plaintext never stored |
| TOTP secrets | Control Store `secret_blobs_auth`, encrypted | `serve` (login) |
| WebAuthn credential public keys | Control Store (not secret, integrity-protected) | `serve` |
| Job-signing private key | Control Store `secret_blobs_worker`, encrypted | `worker` |
| Agent issuing CA private key | Control Store `secret_blobs_gateway`, encrypted | `gateway` |
| Agent root CA private key | **offline** (owner's storage) after bootstrap | ceremony only |
| Backup encryption keys and repository credentials | sealed to the node agent's key; stored on the host by the agent; **a copy offline with the owner** | node agent; humans for disaster recovery |
| Node digest keys (`kd1`, Wave 5 correction F1) | on the host only: the agent's derived from its node encryption secret (HKDF, `exponetdb/node-digest-key/v1`), the root helper's random `digest.key` in its private state directory (root, `0600`); never exported, never in the Control Store | the agent and the helper, to key digests over state that may hold withheld values ([capabilities.md §6](../07-node-agent/capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1)) |
| Host values a node withholds (passwords in `primary_conninfo`, extension tokens, `pg_hba` LDAP and RADIUS secrets, PostgreSQL error and log text) | on the host only; a node export carries `{"withheld": …}` instead (Wave 5 correction F1) | PostgreSQL; never ExponetDB's Control Plane |
| Master key(s) (KEK) | environment/secret file of the ExponetDB containers (Coolify secret), **not** in the Control Store | process roles that need to decrypt |
| Control Store passwords per process role | Coolify environment | each process role |

## 2. Envelope encryption

**[DECIDED]**

- Each secret is encrypted with its own random 256-bit **data key** using
  AES-256-GCM (96-bit random nonce). The data key is wrapped with the current
  **master key** (AES-256-GCM key wrap with a key id).
- **Associated data** binds the ciphertext to its context:
  `"exponetdb/secret/v1|" + secret_id + "|" + purpose + "|" + subject_id + "|" + version`
  (for example purpose `pg_credential`, subject the cluster and role). A ciphertext
  copied into another row fails to decrypt (substitution protection).
- Master keys are provided as a **keyring**: `EXPONETDB_KEYRING` (or a mounted
  file) with entries `{keyId, key (base64, 32 bytes), status: active|decrypt_only}`.
  Exactly one active key.
- Plaintext secrets exist only in the memory of the process that uses them, for
  the shortest possible time; never logged, never in error messages, never in
  traces, never in audit, never returned by any API (C-20). Logging libraries are
  wrapped with a denylist for known secret shapes.

### 2.1 Envelope format `se1`

**[DECIDED]** (Wave 2, `packages/secrets`.) A stored contract, pinned by the
golden vectors `tooling/golden/secret-envelope.json` (derived independently
with the Python `cryptography` package):

```
secret AAD   = "exponetdb/secret/v1|"   secret_id "|" purpose "|" subject_id "|" version
data key AAD = "exponetdb/data-key/v1|" secret_id "|" version "|" key_id
ciphertext   = AES-256-GCM(data key, nonce,      plaintext, secret AAD)   -- ciphertext || 16-byte tag
wrapped key  = AES-256-GCM(master key, wrap nonce, data key, data key AAD) -- 48 bytes
check value  = "hmac-sha256:" + hex(HMAC-SHA-256(master key, "exponetdb/master-key-check/v1"))
```

- The associated data is unambiguous: no field may contain `|` and the number
  of fields is fixed. `secret_id` is a `sec_` id; `purpose` a dotted
  lower-case name of at most 64 characters (`pg_credential`,
  `job_signing.key`); `subject_id` at most 256 characters of
  `[A-Za-z0-9_.:/@-]` (`cls_…/exponetdb_observer`; never secret itself);
  `version` a decimal integer from 1 to 2^31−1; `key_id` a lower-case token.
- Each secret version gets a fresh data key; both nonces are 96-bit random
  values. A data key encrypts exactly one plaintext, so nonce reuse under a
  data key cannot occur; under a master key, wraps use random nonces.
- The master key id is part of the data key AAD: a wrapped key relabeled with
  another id fails, like a ciphertext copied to another secret, version,
  purpose or subject.
- Plaintext is 1 to 65,536 bytes. Every decryption failure is
  `secret_decrypt_failed` without detail; a missing master key is
  `secret_key_unavailable` with the key id. Data keys are overwritten in
  memory after use.

### 2.2 Keyring

**[DECIDED]** (Wave 2) Format, parsed strictly (unknown or duplicate members,
non-canonical base64, keys that are not exactly 32 bytes, duplicate ids, and
anything but exactly one `active` key are refused; at most 16 keys):

```json
{"format": "exponetdb.keyring/v1",
 "keys": [{"keyId": "k2026b", "status": "active", "key": "<base64, 32 bytes>"},
          {"keyId": "k2026a", "status": "decrypt_only", "key": "<base64, 32 bytes>"}]}
```

It is read from `EXPONETDB_KEYRING` (inline) or `EXPONETDB_KEYRING_FILE` (a
file that group and others cannot read); setting both, or neither, fails
startup. Refusals name a code and an entry index, never the text.
`exponetdb keyring generate` writes a new keyring with one CSPRNG key
(preferably with `--output <file>`, created with mode 0600). The Control Store
holds only key ids and check values (`secrets.master_keys`): a process proves
its keyring matches the keys that wrapped the stored data keys, and a key under
a registered id that is not the registered key is refused
(`secret_key_mismatch`). An integration test scans every row of every
ExponetDB table for key material and plaintext.

## 3. Rotation

| Rotation | Procedure |
|---|---|
| Master key | three steps, §3.1. **[DECIDED]** (Wave 2) The re-wrap job runs in the worker every 10 minutes in batches (at most 1,000 data keys per transaction, `FOR UPDATE SKIP LOCKED`, a cursor so that damaged rows cannot block it) and appends `secrets.rewrapped` in each batch's transaction; no secret is encrypted again. Data keys that do not unwrap are reported and stay on their old key, which then stays referenced. Readiness fails when a data key references a key the keyring lacks |
| Data keys | new version of a secret gets a new data key automatically |
| PostgreSQL credentials | `credential.rotate` operations ([credentials-and-roles.md §5](../03-database-model/credentials-and-roles.md#5-exponetdbs-own-credentials-lifecycle)) |
| Job-signing key | new key published to agents via signed `config.update` (signed with the old key), overlap period 7 days, then old key retired |
| Agent issuing CA | new intermediate from the offline root (ceremony), overlap |
| Session/CSRF secrets | rotate with deploy; sessions survive (ids are random, not derived) |

### 3.1 Changing the master key without an outage

**[DECIDED]** (2026-12-22) A role is not ready while a data key references a
master key that its keyring lacks. The roles are replaced one after the other,
so each must know the new key before any of them uses it. A keyring is changed
with the image's own command, on a trusted machine and without a network:

1. **Add.** `keyring add-key --input old.json --key-id k<year>b --output step1.json`:
   the new key only decrypts. Deploy `step1.json` to `worker`, `serve` and
   `gateway`, and **put it in both offline copies (§5) now**: from step 2 on, a
   keyring without the new key opens nothing.
2. **Activate.** When all three are ready with `step1.json`:
   `keyring activate-key --input step1.json --key-id k<year>b --output step2.json`,
   and deploy it to all three, the worker first. New data keys use the new key,
   and the worker moves the others to it.
3. **Remove.** When all three are ready with `step2.json`, `keyring status` then
   calls the old key `removable`, and no operation that sets a role password is
   open or waits for approval (its verifier is sealed outside the counted data
   keys, §4): `keyring remove-key --input step2.json --key-id <old id> --output step3.json`.
   Deploy it to all three and put it in both offline copies.

- **Going back.** From step 2 to `step1.json` at any time. From there to
  `old.json` only when `keyring status` with `step1.json` counts no reference to
  the new key, which the worker reaches within about 10 minutes. After step 3,
  `step2.json` still works.
- **Keep the old key offline** (`step2.json`, sealed) for as long as a dump or a
  copy of the Control Store from before step 3 is kept: that dump opens only with
  it ([control-store-runbook.md §3a](../12-operations/control-store-runbook.md#3a-prove-a-dump)).
- When the old key is known to others, a new master key alone does not help:
  whoever also has a copy of the store can open what was in it. Change the
  secrets themselves too (the other rows of the table above).
- Rehearsed by `apps/server/test/keyring-rotation.int.test.ts`: the three roles
  run against PostgreSQL and are replaced one by one through all three steps. At
  each moment every running role is ready, and its login with its keyring opens
  its secret; also with one role still on step 1 that writes a secret with the old
  key. A role that skipped step 1 is shown to be not ready.

## 4. Separation

- Secret **metadata** (id, purpose, subject, version, state, timestamps) lives
  in `secrets` and is queryable by the processes that manage it.
- **Ciphertext** lives in one table per consumer, so that Control Store grants
  enforce who can decrypt what:

  | Table | Contents | `SELECT` granted to | `INSERT` granted to (Wave 2) |
  |---|---|---|---|
  | `secret_blobs_worker` | reader, operator and migrator credentials; job-signing key; backup repository credentials references | `exdb_worker` | `exdb_worker`; `exdb_serve` write-only (submission endpoints) |
  | `secret_blobs_observer` | observer credentials | `exdb_worker`, `exdb_serve` | `exdb_worker`, `exdb_serve` |
  | `secret_blobs_auth` | TOTP secrets | `exdb_serve` | `exdb_serve` |
  | `secret_blobs_gateway` | agent issuing CA key | `exdb_gateway` | `exdb_worker` write-only (operations) |

- **[DECIDED]** (Wave 2) `secrets.secret_versions` (metadata, append-only,
  one row per version; a version follows the latest and keeps its purpose,
  subject and consumer, else `EXS01`; the creating login is recorded by the
  database) and
  `secrets.data_keys` (wrapped keys) are readable by the three process roles
  and writable by `exdb_serve` and `exdb_worker`; only `exdb_worker` may
  update a data key, and only its wrap columns. A ciphertext row must belong
  to a version of the same consumer (`EXS02`). No role may update, delete or
  truncate any of these rows (the owner is refused by trigger);
  `exdb_audit_maint` has no access to the schema. Tests attempt every
  forbidden access as every role.

- The Web App and MCP can show that a credential exists, its version, rotation
  date and verification status. Never its value.
- Write-only submission endpoints (external cluster credentials, SCRAM
  verifiers) accept a value once and return only metadata.
- **[DECIDED]** (Wave 8, owner decision S3) A role verifier is sealed with
  `se1` (purpose `pg_role_verifier`, subject `<cluster id>/<rvf_… id>`)
  outside the secret store's versioned tables, in
  `role_verifiers.verifiers`, because it is kept only until the worker hands
  it to the node and is then cleared, which the append-only `secrets`
  tables never allow ([`../03-database-model/credentials-and-roles.md` §4.1](../03-database-model/credentials-and-roles.md#41-role-verifiers-wave-8-owner-decision-s3)).
  `serve` inserts it and cannot read a sealed column; the worker reads it.
  Master-key re-wrapping (§3) does not cover these short-lived rows: a
  submitted verifier whose master key left the keyring cannot be opened, the
  operation ends `not_applied` (`INTERNAL`) before any job, and the person
  submits it again.

## 5. Bootstrap secrets and Coolify

V1 secrets that live outside the Control Store are Coolify environment secrets of
the ExponetDB resource: the keyring, the Control Store connection strings per
role. Their backup is part of the Coolify backup (REOSA's HB3 covers Coolify
secrets in its restic backup) **and** an offline copy with the owner.

**[DECIDED]** (verification campaign fix VC-011, 2026-11-02, under the owner's
delegation) Losing the keyring with no copy left **is a new installation**. The
recovery this section promised before (rotate every PostgreSQL credential
through the node agent) cannot run: a node job is signed with the job key, and
the job key, the node CA key, every target credential, the TOTP seeds and the
role verifiers are wrapped by the lost keys; the store is append-only and no
command marks a secret lost. What a role does without a key: it refuses to start
without a keyring (exit 2) or with a different one (exit 3, `keyring_mismatch`);
with a new keyring whose ids differ it runs not ready, reads that need no secret
work, and a request that needs a lost key answers 503 `SECRET_KEY_UNAVAILABLE`
naming the key id. Therefore:

- **Custody.** The keyring exists in three places: the platform's secret store
  of the resource, an offline copy with the owner, and a second offline copy in
  another place (sealed). A key rotation is complete only when both offline
  copies hold the new keyring.
- **Yearly restore test.** Once a year, and after every rotation, a person starts
  a role against a restored copy of the Control Store with an offline copy of the
  keyring: `exponetdb keyring status` must show no missing key. The result is
  recorded in the deployment records.
- **If every copy is gone** (RB-14): keep the old Control Store read-only for its
  audit and history; set up a new installation (new keyring, `control-store
  migrate`, owner enrollment). Nothing on the targets is lost: applications go
  on, and the ledgers live in the targets. **[OBSERVED]** (2026-12-24, corrects what
  this step promised) The new installation cannot take them over: they carry the
  identity marker of the old one, and `target.register` refuses them
  (`foreign_installation`), changing nothing. No command hands a database over to
  another installation. **[PLANNED]**

## 6. Future

**[PLANNED]** A central Exponet secrets service (or a KMS) can replace the
environment keyring through a `KeyProvider` interface (`wrap`, `unwrap`, key ids).
ExponetDB's data model does not change: only the wrapping of data keys moves.
This is prepared, not built ([OD-10](../00-product/open-decisions.md#od-10-future-identity-architecture) covers the broader identity question; secrets service is listed there as a related item).
