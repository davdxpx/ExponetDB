# Node agent protocol (`exponetdb.node/v1`)

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 1 (schemas in contracts), Wave 5 (implementation) |
| Read before | [`architecture.md`](./architecture.md), [`enrollment.md`](./enrollment.md) |

## 1. Transport

**[DECIDED]** HTTPS over HTTP/2 with mutual TLS (TLS 1.3 only), agent → gateway.
JSON bodies, UTF-8, canonical JSON (RFC 8785) wherever a signature or hash covers
a payload. Every request carries `X-Exponetdb-Protocol: exponetdb.node/v1` and
the agent version in `X-Exponetdb-Agent-Version` (semantic version); the
gateway refuses a request without either (`NODE_PROTOCOL_UNSUPPORTED`). A
build with the end-to-end test seams reports a version with the prerelease
identifier `e2e`, so it never passes for a release. Message schemas are JSON Schema 2020-12 generated from
`packages/contracts/node-protocol`; the Go types are generated from them.

| Endpoint | Purpose |
|---|---|
| `POST /agent/v1/enroll` | enrollment (token-authenticated, server-authenticated TLS only) |
| `POST /agent/v1/hello` | session start: identity, versions, capabilities, clusters, host facts |
| `POST /agent/v1/heartbeat` | every 15 s |
| `POST /agent/v1/jobs/claim` | long-poll for jobs (≤ 25 s) |
| `POST /agent/v1/jobs/{jobId}/start` | acknowledge start (lease begins) |
| `POST /agent/v1/jobs/{jobId}/progress` | progress events, lease renewal |
| `POST /agent/v1/jobs/{jobId}/complete` | final result |
| `POST /agent/v1/jobs/{jobId}/package` | one piece of an agent release for the running `agent.update.start@1` job (§4.5) |
| `POST /agent/v1/renew` | certificate renewal |

## 2. Hello

```json
{
  "nodeId": "nod_…",
  "agentVersion": "1.2.0",
  "protocolMajors": [1],
  "capabilities": [ { "name": "postgres.config.apply", "major": 1 }, … ],
  "clusters": [ { "localName": "17/main", "port": 5432, "version": "17.11", "systemIdentifier": "7291…", "dataDirectory": "/var/lib/postgresql/17/main", "running": true } ],
  "host": { "hostname": "db-01", "os": "ubuntu 24.04", "kernel": "…", "cpus": 8, "memoryBytes": …, "machineIdHash": "sha256:…" },
  "clock": { "agentTime": "…" },
  "journal": { "inFlight": [ { "jobId": "job_…", "state": "started", "lastStep": 2 } ] }
}
```

The response confirms the session, returns the server time (skew computation),
the accepted capability majors, and instructions (e.g. `renewCertificate: true`).

## 3. Heartbeat

Every 15 s: host metrics (CPU, memory, load, disk per mount, inode use), PostgreSQL
service state per cluster, `pending_restart`, WAL directory size, archiver status
summary, certificate expiries (node and PostgreSQL server), clock skew, in-flight
jobs, agent self-health (queue sizes, buffer sizes, last errors, the journal's fill level). Heartbeats are
idempotent snapshots; a missed heartbeat loses nothing important.

**[OBSERVED]** (2026-12-23) Every heartbeat lists the instances of the operator's
configuration (the first 32), also one that does not run; the list of the hello
names only those that answered when the agent connected and ages with the
session. For each heartbeat the agent opens one session to each instance's
socket, side by side, and waits at most 3 s for all of them. A session that
PostgreSQL has not answered by then is kept and not opened a second time, so a
server that hangs loses one connection to the agent and not one every 15 s; the
hello looks in the same way, with a session of its own:

| `serviceState` | What the agent saw |
|---|---|
| `running` | the server answers, or refuses the session for a reason of its own (for example too many connections) or ends the statement after 2 s |
| `stopped` | nobody listens on the instance's socket |
| `unknown` | no answer in time, or an SQLSTATE of class `57P`, which does not tell a server that starts from one that stops or recovers |

The first heartbeat of a session waits for no instance: it says `unknown` of
each one whose answer is not there at once, and the next heartbeat follows as
soon as the instances were looked at. The end of a session waits up to 5 s for
its first heartbeat to be answered or to fail, also when the claim beside it is
refused, as it is for a node that is enrolled and not bound yet; otherwise the
node would be bound without a heartbeat and read `offline` until the next
session. A node whose binding takes minutes can still read `offline` right after it: the agent
then tries again every 30 to 90 s, and a heartbeat counts for 60 s.

`agent.journal` says how full the job journal is (`usedBytes`, `limitBytes`): a full
one accepts no job until a compaction frees space
([`architecture.md` §4](./architecture.md#4-local-state)). The member is optional. It is absent from
an agent that does not know it, in the first heartbeat of a session and while the
journal or its nonce cache is unusable, which the last errors name. A gateway that does not know the
member refuses such a heartbeat (`VALIDATION_FAILED`); the agent then sends the same
one without it at once and leaves it out until its next session, so an agent newer
than its ExponetDB does not read `offline`.

The mounts of `/`, the state directory and the data directories get 2 s together
to answer. One that hangs or cannot be read is left out of the list and named in
the last errors when that begins; asking for its use holds up neither the
heartbeat nor a job that lists the mounts (`system.health@1`, `disk.stats@1`,
which leave it out as well). It is not asked again before the open question ends;
after a forced unmount that can take a restart of the agent. Work on the files of
such a mount still waits for it, and that includes the agent's own state
directory: when it hangs, the agent stands still and the node reads `offline`.

`starting`, `stopping` and `failed` are not sent. `pendingRestart`,
`walDirectoryBytes` and `archiver` are read from a server that runs. The message
has no "not read" for them, so they are `false` and `0` when they were not read;
`walDirectoryBytes` of a server is never `0`, so `0` there means that none of
the three was read. `serverCertificateExpiresAt` is `null`: it is not read yet.
Agents up to 0.9.0 send an empty list, which says nothing about any instance.

## 4. Jobs

### 4.1 Envelope

**[DECIDED]**

```json
{
  "jobId": "job_01JB…",
  "operationId": "op_01JB…",
  "nodeId": "nod_…",
  "capability": { "name": "postgres.config.apply", "major": 1 },
  "args": { … },                       // capability-specific, schema-validated by both sides
  "argsHash": "sha256:…",              // over JCS(args)
  "notBefore": "2026-10-04T12:00:00Z",
  "expiresAt": "2026-10-04T12:15:00Z",
  "nonce": "…128-bit random…",
  "issuedAt": "…",
  "attempt": 1,
  "signature": {
    "alg": "Ed25519",
    "keyId": "jobkey_2026_10",
    "value": "base64url(sign(JCS(envelope without signature)))"
  }
}
```

### 4.2 Verification by the agent (before anything executes)

1. Signature valid (§7.2) with a job-signing public key the agent trusts. The
   private key lives only in the **worker**. **[DECIDED]** (owner decision
   OD-23, 2026-10-07, [ADR-0024 §1](../01-architecture/adr/0024-node-trust-model.md#1-job-signing-keys-are-anchored-by-the-token-not-by-the-gateway-od-23-a))
   The agent's first trusted keys are those whose fingerprints the enrollment
   token carries (§7.3), never keys the gateway alone vouches for, and
   **[DECIDED]** (Wave 5 correction F8) all of them: the enrollment response
   must name each anchor exactly once and nothing else, or enrollment
   aborts before anything is stored; later keys
   arrive through `config.update` jobs signed by a key already trusted
   (overlap 7 days, at most three keys).
2. `nodeId` equals its own id.
3. `notBefore ≤ now ≤ expiresAt` using the agent clock, tolerating ≤ 30 s skew;
   `expiresAt − notBefore` ≤ 60 minutes; the host clock is synchronized and not
   earlier than the highest accepted `issuedAt` by more than 30 s (otherwise
   `clock_untrusted`). **[DECIDED]** (Wave 5 review) `issuedAt` may not lie
   more than 30 s ahead of the agent clock (`not_yet_valid`): it becomes the
   rollback reference once the job is accepted, so a worker clock fault must
   not make the agent refuse every later job.
4. `jobId` not present in the journal (replay protection), and `nonce` not in
   the nonce cache (defence in depth if the journal were lost; kept at least
   7 days). A journal or nonce cache that fails its integrity check refuses
   every job (`journal_corrupt`). **[DECIDED]** (Wave 5 review) Neither forgets
   anything because the host clock moved: compaction drops a record only when
   it lies further back than its retention (journal 90 days, 7 days for a
   read, a plan or a job rejected before acceptance; nonce cache 7 days)
   from the *earlier* of the host clock and the highest accepted
   `issuedAt`, which the worker signs. Moving the host clock forward and back
   therefore never re-opens a job's window.
5. Capability and major supported and enabled in local config.
6. `args` valid against the capability's schema; `argsHash` matches.
7. Capability-specific local preconditions (e.g. the cluster's
   `system_identifier` equals the one in `args`).

Any failure: the agent answers with `rejected` and the reason; nothing is
executed.

**[DECIDED]** (Wave 5 review) **One statement per job.** The node signs (`nr1`)
at most one statement per `jobId` and stores it until the gateway
acknowledges it, never replacing it:

- the completion of a job it executed (`succeeded`, `failed`, `canceled`);
- the rejection of a signed envelope it journaled as `rejected` (steps 2 to 7,
  and `nonce_replayed`), which means the job never runs on this node;
- `rejected` with `start_unacknowledged` for a job it accepted and then
  abandoned because its start was never acknowledged (§4.3).

A **re-delivery** of a `jobId` the journal knows, in any state, gets the
stored statement again while it is still pending delivery, and nothing new:
the agent never signs a second statement about a job, so `job_replayed` is
logged and reported in heartbeats, not sent.

A **delivery rejection** answers a delivery the agent cannot attribute to the
worker (`signature_invalid`, `unknown_signing_key`) or cannot record
(`journal_corrupt`) when nothing about the job can have reached the disk (a
full or already broken journal). It is signed and sent once, never stored
or journaled, and it describes that delivery only. A job the journal holds,
or may hold because a record's write failed after it began, never gets one,
and neither does a job whose statement's file is in the buffer although its
write reported an error: its statement is the stored one, and nothing is
sent until the job is settled, once writing works again (architecture.md §4)
or at the next start; a re-delivery of such a job, also
while the journal is broken, gets only its stored statement (correction
review, rounds 2 to 4): the worker never concludes from it that
the job did not run (a compromised gateway can deliver a tampered copy of a
real job), and treats the job's outcome as not proven by the node; the
operation's own verification decides.

**[DECIDED]** (Wave 5 Phase 2) The agent applies these checks in this order
and names the first that fails: `signature_invalid` or `unknown_signing_key`
(1); `envelope_invalid`, a signed envelope that does not match the envelope
schema; `node_mismatch` (2); `clock_untrusted`, `not_yet_valid` or `expired`
(3; a window longer than 60 minutes, or `expiresAt` not after `notBefore`,
counts as `expired`); `journal_corrupt`, `job_replayed` or `nonce_replayed`
(4); `capability_unsupported` or `capability_disabled` (5); `args_invalid`
(also a sealed value that does not open under the job's context) or
`args_hash_mismatch` (6); `precondition_failed` (7). Only a job whose
signature verified is written to the journal (as `rejected` or
`accepted`); an envelope without a readable job id cannot be answered and
is dropped and logged.

### 4.3 Lifecycle and leases

```
pending ──claim──▶ dispatched ──start──▶ running ──complete──▶ succeeded | failed | rejected
   │                    │                    │
   └─expiresAt──▶ expired   └─no start in 60 s─▶ pending (re-dispatchable, same jobId)
                                             └─no progress within lease (60 s)──▶ outcome_unknown
```

- `claim` returns at most one job at a time per cluster domain (jobs that touch
  the same cluster are serialized by the control plane's exclusivity domains).
- The agent journals `accepted` before it sends `start`, and `started` after
  the gateway acknowledged it, before anything executes (Wave 5 Phase 2). A
  start that is never acknowledged within 60 s (or the job's expiry) is never
  executed: the agent journals `abandoned` and sends its one statement,
  `rejected` with `start_unacknowledged` (Wave 5 review).
- `progress` renews the lease every ≤ 20 s and carries step events.
- **[DECIDED]** (Wave 5 Phase 5 review) Every capability has a run limit
  and a settle time in the contracts (`runSeconds`, `settleSeconds`; 300 s
  and 95 s, a restart 720 s and 635 s). The agent stops a capability at its
  run limit after the start (a statement in flight is canceled, a helper
  call abandoned) and states the job `failed` ("stopped at the job's run
  limit"); the gateway never extends a running job's lease past its start
  plus its run limit and one lease, so a job the node stopped reporting on
  ends `outcome_unknown` within that bound. The settle time bounds how long an effect the job began can
  still land after the job ended: the helper's queue wait (30 s), its
  command limit (60 s, a restart 10 minutes) and the kill delay (5 s), and
  the statement timeout (60 s) of the agent's own SQL; a test ties the
  helper's limits to it.
- `complete` carries the result (capability-specific schema), the steps
  performed, and redacted output excerpts.
- If the gateway is unreachable at completion, the result is buffered and
  delivered later; the control plane accepts late results for jobs in
  `outcome_unknown` and reconciles.

### 4.4 Idempotency and restarts

**[DECIDED]**

- A `jobId` executes at most once per node: the journal is checked before start
  and written before execution begins.
- After an agent restart, `hello.journal.inFlight` reports jobs that were
  `started` without `completed`. The agent does **not** resume them on its own.
  **[DECIDED]** (Wave 5 review) At start, before any job, the agent closes
  each of them in the journal as `interrupted` (terminal, outcome unknown)
  and abandons each job left `accepted` (its one statement:
  `start_unacknowledged`), each time storing the statement first (review
  finding F7, below). A job's signed statement is stored before its
  completion is journaled; a job left started whose statement is stored ran
  to its end and is completed with that statement, which is delivered
  (**[DECIDED]** Wave 5 Phase 6). A job closed as interrupted gets its one
  statement too: `failed`, with the steps it journaled (so the effect step
  tells whether the host may have changed) and the excerpt "interrupted";
  the Control Plane learns that this run is over without waiting for the
  job's lease. Interrupted jobs are reported in hello and
  heartbeats for 7 days, at most the 64 most recent (the contract's limit),
  so a host with many crashes never stops reporting.
  The control plane calls the capability's reconciliation:
  - capabilities declare `reconcile` semantics: *idempotent* (safe to re-run with
    the same args, e.g. `postgres.reload`, file installs with content hash),
    *observable* (outcome decidable from state, e.g. `postgres.restart`: compare
    postmaster start time with the job's start), or *manual* (e.g. a partially
    applied package upgrade) → operation `needs_attention`.
- **[DECIDED]** (review finding F7, 2026-10-08) **The statement, its
  recovery and its delivery are crash-safe.** A job's one statement (§4.2)
  is written in a fixed order, each step synced before the next: the signed
  statement into the result buffer; `stated` in the journal (the sha256 of
  the exact stored bytes and the outcome); the terminal record
  (`completed`, `rejected`, `abandoned` or `interrupted`); the delivery;
  `delivered` once the gateway answers `accepted` or `duplicate` (or
  `parked` once it refuses for good); the removal from the buffer
  ([architecture.md §4](./architecture.md#4-local-state), journal format 2).
  A rejection of a signed envelope follows the same order, so its
  statement is stored before the job has any journal record. Nothing is
  ever terminal without its stored statement: a failed buffer or journal
  write stops the sequence where it is, the job stays open (a started job
  stays in `inFlight`), the error is logged and reported in heartbeats
  (`lastErrors`), and nothing more than what is on disk is claimed. Every
  delivery sends the stored bytes unchanged (same signature, same
  `finishedAt`): after an outage, a lost acknowledgment, a crash after the
  gateway's acknowledgment and before `delivered`, or a re-delivery of the
  envelope while the statement is pending; the gateway answers `duplicate`
  to a repeat. At start, before any job, the agent settles every job that
  is not settled from what the buffer and the journal hold, and never runs
  a capability, resumes a job or signs a second statement for a job that
  has one:

  | The journal shows | The buffer holds | At start |
  |---|---|---|
  | `started`/`step`, no `stated` | the statement | `stated` (digest of those bytes), then `completed` with its outcome (`interrupted` if it is the interrupted statement); delivered |
  | `started`/`step`, no `stated` | nothing | the interrupted statement (`failed`, the journaled steps) is stored, then `stated`, then `interrupted`; delivered |
  | `accepted`, no `stated` | the statement | `stated`, then `abandoned`; delivered |
  | `accepted`, no `stated` | nothing | `rejected` `start_unacknowledged` is stored, then `stated`, then `abandoned`; delivered |
  | nothing (unknown job) | a rejection | adopted: `stated`, then `rejected` with its reason (the job is known, a re-delivery never runs it) |
  | nothing (unknown job) | another statement | reported, left in the buffer, never sent |
  | `stated`, not terminal | the statement, digest matching | the terminal record its statement and position call for; delivered |
  | terminal and `stated`, not delivered | the statement, digest matching | delivered later (same bytes) |
  | terminal and `stated`, not delivered | the statement, parked | `parked` |
  | `delivered` | the statement (a crash before the removal) | removed without sending |
  | `stated` (any) | nothing, and never delivered | an anomaly: reported in heartbeats, never regenerated; a started job stays in flight |
  | `stated` (any) | bytes whose digest differs | integrity failure: nothing is sent or replaced, every job is refused (`journal_corrupt`) |
  | terminal in format 1 (no `stated`) | the statement | delivered as before and removed on acknowledgment, no new record |

  A statement that is parked counts as stored: it is never stored again,
  regenerated or sent. A statement the buffer holds makes its job known
  before the journal has a record of it (a failed `stated` write), so such
  a job never runs. A journal that cannot be opened (corrupt or missing)
  refuses every job; its pending statements are then sent as they are, once
  per process, and never removed (the worker verifies each signature).
- **[DECIDED]** (owner decision OD-24, 2026-10-07, [ADR-0024 §4](../01-architecture/adr/0024-node-trust-model.md#4-job-identity-one-envelope-one-execution-a-retry-is-a-new-job-od-24))
  The agent journals `accepted` durably before it acknowledges `start`; a
  re-delivery of an accepted envelope is `job_replayed`. A re-dispatch after
  a lost claim repeats the identical envelope (same nonce, same signature).
  A retry is a **new job** (new `jobId`, nonce and signature, `attempt + 1`),
  created only for capabilities whose reconciliation is idempotent and only
  by an explicit decision recorded on the operation; otherwise a new plan is
  required. There is no `(jobId, attempt)` key.
- Cancellation: a capability declares its effect point. A cancel request seen
  before it stops the job and completes `canceled`; after it the job finishes
  and reports its effect. Cancellation never claims a rollback. **[DECIDED]**
  (Wave 5 review) The effect point is passed when the capability calls it or
  journals a step with the effect step's name, whichever comes first; a job
  that stops on a cancel after it completes `failed`, never `canceled`.

### 4.5 Pieces of an agent release

**[DECIDED]** ([ADR-0042 §3](../01-architecture/adr/0042-agent-updates-through-exponetdb.md))
While `agent.update.start@1` runs, the agent asks for `part` (`manifest`,
`signature` or `file`), `digest` (`sha256:…`) and `offset`. The manifest and
its signature are named by the digest of the manifest, a file by its own. The
answer is the part's whole `size` and at most 512 KiB of `data` (base64url)
from `offset`; a request at the end of an empty file gets no data.

- Only the running start job of the asking node is served, and each piece
  renews its lease within its run limit and reports the step `download`;
  anything else is `CONFLICT`. A part the gateway does not offer is
  `NOT_FOUND`. Neither is retried. A late piece can replace a newer step in
  what the gateway shows; only the signed statement counts.
- The agent stops at the first piece that is too short, too long or belongs to
  a larger file than the manifest names, and removes what it downloaded,
  whatever the job's end is and again at its own start.
- The gateway's answer proves nothing: the helper checks the signature and
  every digest on its own copy (§7.7).

## 5. Security properties

| Threat | Protection |
|---|---|
| Forged job (gateway or network compromised) | Ed25519 signature by the worker's key; agent verifies |
| Replayed job | `jobId` journal + nonce cache + `expiresAt` |
| Job for another node | `nodeId` binding |
| Downgrade to weaker capability semantics | capability `major` in the signed envelope |
| Impersonated agent | mTLS client certificate + node state check |
| Impersonated gateway | agent pins the ExponetDB root CA |
| Oversized messages | limits: request 1 MiB (job results), heartbeat 64 KiB, log excerpts 32 KiB per job |
| Forged result or evidence (gateway compromised) | results signed with the node signing key (`nr1`, §7.5); the worker accepts only signatures by the node's bound key, and still verifies independently; the node signs one statement per job and never replaces it, and a delivery rejection is no evidence about the job (§4.2) |
| Secrets in transit | capability args never contain plaintext passwords; verifiers and (Wave 9) backup credentials are sealed to the node's bound encryption key (`ns1`, §7.6), so the TLS-terminating gateway cannot read them |

## 6. Versioning

The agent sends the protocol majors it speaks; the gateway picks the highest
common one or rejects with an explicit error. Capability majors are negotiated per
capability ([`../01-architecture/versioning.md`](../01-architecture/versioning.md)).

## 7. Constructions (Wave 5)

**[DECIDED]** (owner decisions OD-23 and OD-24, 2026-10-07;
[ADR-0024](../01-architecture/adr/0024-node-trust-model.md)). Normative: the
TypeScript implementation (`@exponetdb/kernel/node`), the Go implementation
(`agent/node/internal/nodecrypto`) and an independent derivation agree byte
for byte on the golden vectors `tooling/golden/node-*.json`.

### 7.1 Notation

- `b64u(x)`: base64url without padding (RFC 4648 §5). Decoders refuse
  padding, other alphabets and non-canonical trailing bits.
- `JCS(v)`: RFC 8785 canonical JSON, UTF-8.
- Public keys (Ed25519, X25519) travel as `b64u` of their raw 32 bytes.
- **Key fingerprint**: `"sha256:" + hex(SHA-256(raw public key))`, lowercase.
- **Root fingerprint**: `"sha256:" + hex(SHA-256(DER of the root certificate))`.
- `HKDF(ikm, info)`: HKDF-SHA-256 (RFC 5869) with an empty salt and output
  length 32.

### 7.2 Job signature (v1)

`signature.value = b64u(Ed25519(sk, JCS(envelope without the signature
member)))`; `signature.alg = "Ed25519"`; `keyId` names the trusted key. The
agent verifies against the trusted key with that `keyId` only.

### 7.3 Enrollment token `exdbt1`

`token = "exdbt1." + b64u(JCS(payload))`. `payload` has exactly these members:

| Member | Value |
|---|---|
| `v` | `"exdbt1"` |
| `tokenId` | `ent_…` |
| `installationId`, `serverId` | `ins_…`, `srv_…` |
| `gateway` | the private gateway listener as `https://host[:port]`: a lowercase DNS name or IPv4 address, port 1 to 65535 and never written as 443, nothing else |
| `gatewayServerName` | the lowercase DNS name the gateway's server certificate carries |
| `rootFingerprint` | §7.1 |
| `jobKeys` | 1 to 3 `{ keyId, fingerprint }` |
| `secret` | `b64u` of 32 CSPRNG bytes |
| `expiresAt` | RFC 3339 UTC (`Z`, optional fraction), a real calendar date and time without leap seconds; 30 minutes after creation |

A decoder refuses a payload whose bytes are not exactly its own JCS form, an
unknown or missing member, and a secret that is not 32 bytes. The token
string is shown once and never stored; the Control Store keeps
`redeemHash = "sha256:" + hex(SHA-256(k_redeem))` for the gateway and
`k_bind` encrypted for the worker (`se1`), where
`k_redeem = HKDF(secret, "exponetdb/enroll/redeem/v1:" + tokenId)` and
`k_bind = HKDF(secret, "exponetdb/enroll/bind/v1:" + tokenId)`.

### 7.4 Enrollment and renewal proofs

- **Redeem:** the enrollment request carries `redeemKey = b64u(k_redeem)`;
  the gateway compares its SHA-256 hash with `redeemHash` in the Control
  Store, once (a comparison of digests carries no timing signal about the
  key).
- **Proof of possession:** `tlsKeyProof = b64u(Ed25519(tlsKey,
  JCS({purpose: "exponetdb/enroll/tls-pop/v1", tokenId, tlsKey})))` and
  `nodeSigningKeyProof` likewise with purpose
  `"exponetdb/enroll/nsk-pop/v1"` and member `nodeSigningKey`.
- **Binding:** `bindProof = b64u(HMAC-SHA-256(k_bind, JCS({purpose:
  "exponetdb/enroll/bind/v1", installationId, serverId, tokenId,
  nodeSigningKey, nodeEncryptionKey})))`, checked by the worker.
- **Renewal:** over the current mTLS session, `tlsKeyProof` with purpose
  `"exponetdb/renew/tls-pop/v1"` and members `nodeId`, `tlsKey`, plus
  `nodeSignature = b64u(Ed25519(nsk, JCS({purpose: "exponetdb/renew/v1",
  nodeId, tlsKey})))`.

### 7.5 Node result signature `nr1`

`nodeSignature.value = b64u(Ed25519(nsk, JCS({purpose:
"exponetdb/node-result/nr1", installationId, nodeId, jobId, argsHash,
complete})))`, where `complete` is the job completion request without its
`nodeSignature` member.

### 7.6 Sealed value `ns1`

HPKE (RFC 9180) base mode, single shot: DHKEM(X25519, HKDF-SHA256) (`0x0020`),
HKDF-SHA256 (`0x0001`), AES-256-GCM (`0x0002`); recipient the node's bound
encryption key; empty `aad`;
`info = JCS({purpose: "exponetdb/sealed/ns1", installationId, nodeId, jobId,
operationId, capability, field})` with `capability = {name, major}` and
`field` the argument the value fills. In `args` a sealed value is
`{ "ns1": { "enc": b64u(enc), "ct": b64u(ciphertext) } }`, so the envelope
signature and `argsHash` cover the ciphertext. `field` names the argument,
not its position: two values of the same field in one job (a verifier in two
role steps) open under the same context, and their order is protected by the
job signature, not by the seal.

### 7.7 Release manifest and signature `ar1`

What the agent checks before it replaces itself
([ADR-0042 §2](../01-architecture/adr/0042-agent-updates-through-exponetdb.md)).
Both files belong to a `node-agent` release
([versioning.md §8](../12-operations/versioning.md)).

**The manifest** `exponetdb-node-<version>.manifest.json` is canonical JSON
(RFC 8785) without a line feed at its end, at most 64 KiB, with exactly these
members:

| Member | Content |
|---|---|
| `schema` | `exponetdb.agent-release/v1` |
| `version` | semantic version without build metadata |
| `commit` | the commit it was built from, 40 hex digits |
| `layout` | number of the layout on the host; versions of different layouts never replace each other by themselves |
| `protocolMajors` | the protocol majors it speaks, ascending |
| `formats` | for every file that outlives a process: the format versions it `reads` and `writes`, ascending; what is written is also read. A file of the operator (`node-config`) has an empty `writes`. Operator files without a version belong to the layout |
| `architectures` | for `amd64`, `arm64`: the archive's `name`, `size`, `sha256`, and its `files` (`path`, `size`, `sha256`, `executable`) in the byte order of the paths; exactly the two programs are executable |

A path is relative and its parts consist of letters, digits, `.`, `_` and `-`
and do not start with `.` or `-`. A reader refuses any other member, order or
spelling: an accepted manifest encodes to the same bytes again.

**The signature** `exponetdb-node-<version>.manifest.json.sig` is JSON with the
members `schema` (`exponetdb.agent-release-signature/v1`), `keyId` (§7.1) and
`signature = b64u(Ed25519(release key, "exponetdb.agent-release/v1" || 0x0A ||
manifest bytes))`. It is checked with the trusted key that `keyId` names and no
other, before the manifest is read.

**Replacing** the installed version needs a valid signature and: a higher
version (SemVer precedence), the same layout, a common protocol major, an
archive for the architecture, and every format version one of the two writes
readable by the other. A format the other one does not name is not readable, so
a new file takes two releases: the first only reads it. Of a file that the
installed version reads but does not write, the new one must read every version
the installed one reads.

**[OBSERVED]** Implemented in `agent/node/internal/agentrelease` (check) and
`tooling/release/agent-signature.ts` (signature at the release). The agent checks a download with it, the root helper
its own copy, and the build of the Control Plane's image what it takes in
(the same signature code as the release).
