# Node agent: the Control Plane side

| | |
|---|---|
| Status | **[DECIDED]** Wave 5 Phase 3 design (2026-10-07), capability operations Phase 5 (§9, 2026-10-07), within [ADR-0024](../01-architecture/adr/0024-node-trust-model.md) and the accepted node-agent baseline; implemented in `packages/nodes`, the Control Store bundle `nodes`, the `gateway` and `worker` roles |
| Applies to | Wave 5 |
| Read before | [`architecture.md`](./architecture.md), [`enrollment.md`](./enrollment.md), [`protocol.md`](./protocol.md), [`security.md`](./security.md) |

This document says how the Control Plane holds node state, issues tokens and
certificates, serves the agent API, signs and dispatches jobs and judges
results. The agent side is in [`architecture.md`](./architecture.md).

## 1. Who holds what

| Material | Holder | Never held by |
|---|---|---|
| Agent root CA private key | the owner, offline (written once by `exponetdb node-pki init`, then not kept) | every process |
| Issuing CA and gateway server CA keys | the `gateway` secrets consumer (`se1`) | worker, serve |
| The gateway's TLS key | the running gateway process, in memory only: it mints its own 72-hour certificate from the server CA at start and daily, and within a minute when the current one is not valid yet because the clock was ahead when it was minted (§3) | every other process; never stored |
| Job-signing private keys | the `worker` secrets consumer | gateway, serve |
| A token's bind key `k_bind` | the `worker` secrets consumer; the secrets store is append-only (G2), so it is not deleted: once its token is used and the node bound, or the token expired, the worker never reads it again *(refinement of ADR-0024 §2, which said deleted; its exposure could only re-prove a binding for that token, whose redeem is spent)* | gateway |
| A token's redeem key | nobody: the gateway keeps `sha256(k_redeem)` | — |
| A token's secret | nobody: generated at reveal, returned once, never stored | — |
| PostgreSQL server CA key (P-256, OD-17) | the `worker` secrets consumer | gateway |

The gateway can therefore enroll a node and issue its TLS certificate, but it
cannot sign a job, verify a binding, read a sealed value or mint a PostgreSQL
server certificate (ADR-0024, consequences).

## 2. Data model (Control Store bundle `nodes`)

A new, additive bundle creates schema `nodes` (the frozen `operations-engine`
and `registry` bundles assert that the gateway has no access to their
schemas, so gateway-readable state cannot live there).

| Table | Content | Writers |
|---|---|---|
| `nodes.pki` | one row: root certificate and fingerprint, issuing CA and server CA certificates, the gateway URL and server name, references to the gateway-consumer secrets of the two CA keys | migrate (empty), `node-pki init` (as worker, see §3) |
| `nodes.job_keys` | key id, Ed25519 public key, fingerprint, state (`staged`, `active`, `retiring`, `retired`; at most one staged and one active, §9.8), the worker-consumer secret of the private key | worker (`node-pki init`, `node-pki job-key`) |
| `nodes.enrollment_tokens` | token id (`ent_`), server, the anchored job keys, state (`created`, `issued`, `used`, `expired`), `redeem_hash`, the worker-consumer secret of `k_bind`, `issued_at`, `expires_at`, the operation that created it and the identity that may reveal it | worker (create), serve (issue), gateway (redeem, through a function) |
| `nodes.nodes` | node id (`nod_`), server, state, the three public keys, the current certificate and its expiry, the certificate the last renewal replaced until the renewed one is first presented ([`enrollment.md` §4](./enrollment.md#4-renewal-and-rotation)), `bind_proof` until checked, `bound_at`, host facts, agent version, capabilities, last hello and heartbeat, the job keys the node trusts (`trusted_job_keys`: its token's anchors at enrollment, then what a `node.config.update` proved, §9.8) | gateway (enroll, hello, heartbeat, renewal), worker (binding, revoke, decommission, trusted job keys) |
| `nodes.jobs` | job id, node, operation, capability, the signed envelope, `args_hash`, nonce, state, times, lease, cancel flag, the completion and the worker's verdict on it | worker (create, verdict, cancel), gateway (dispatch, start, progress, completion, through functions) |

One non-terminal node per server (I-6) is a partial unique index. Every
table has `_guard`, `_no_delete` and `_no_truncate` triggers in the registry
pattern; gateway writes go through `SECURITY DEFINER` functions that check
the node, the state and the transition, so a compromised gateway can only
make the transitions the protocol allows.

Node states: `pending_binding` (enrolled, keys not yet bound by the worker),
`active`, `degraded`, `revoked`, `decommissioned`, `binding_failed`. Only
`active` and `degraded` nodes are served; no job is signed for, and nothing is
sealed to, a node that is not bound.

Job states: `pending`, `dispatched`, `running`, `completed`, `expired`,
`outcome_unknown`, `canceled` (only before it started). A job not started within 60 s of
dispatch returns to `pending` (the identical envelope); a running job without
progress within its lease turns `outcome_unknown`; a pending or dispatched job
past `expiresAt` turns `expired`.

## 3. PKI bootstrap (`exponetdb node-pki init`)

An operator command, run once per installation, with the keyring and the
worker's Control Store login:

1. generates the Ed25519 root key, the issuing CA key and the gateway server
   CA key, and issues their certificates (root 10 years, CAs 5 years; the
   `packages/nodes` profiles);
2. writes the root's private key to the file the owner names (mode `0600`,
   refused if it exists) and keeps no copy;
3. stores the certificates, the gateway URL and the server name in
   `nodes.pki` and the two CA keys as gateway-consumer secrets;
4. generates the first job-signing key as a worker-consumer secret and
   records its public key;
5. prints the root fingerprint, which every enrollment token carries.

**[DECIDED]** (Phase 3) The gateway's TLS identity is not part of the
ceremony: the gateway generates a key in memory at start and issues itself a
72-hour certificate from the server CA for the configured server name, and
mints a new one daily. **[DECIDED]** (2026-12-23) It checks every minute
against its clock and also replaces an identity that is not valid yet, which
happens when it was minted while the clock was ahead. While the clock of the
gateway itself runs ahead, new connections of agents can fail; they work
again within a minute after it was put right. Nothing about it is stored, so it needs no rotation
ceremony; the server CA key it uses is a gateway-consumer secret anyway.
Rotation of the issuing CA or the server CA uses the offline root again (a
later ceremony; documented with the runbooks).

## 4. Enrollment tokens

**[DECIDED]** (Phase 3) An enrollment token is created in two steps, so that
`node.enroll` stays a planned, high-class operation with re-authentication
(operations-engine.md §2) and the token secret is still never stored
(ADR-0024 §2):

1. **`node.enroll`** (stored plan, `registry.manage`, re-authentication 300 s):
   the worker creates the token record for the server: id, the fingerprints
   of the active and the staged job key as anchors (§9.8), state `created`, no secret. It refuses a
   server that has a non-terminal node.
2. **Reveal** (`POST /enrollment-tokens/{tokenId}/reveal`, action
   `node.enroll`, only the identity that applied the plan, with a fresh
   re-authentication, within 30 minutes of the operation's success): `serve`
   generates the 32-byte secret, stores `redeem_hash` and the worker-consumer
   secret of `k_bind`, sets `issued`, `expires_at = now + 30 min`, and returns
   the token string in that response only. A second reveal is refused.

The gateway redeems a token once (`nodes.redeem_token`), comparing the hash
of the presented redeem key, before it issues a certificate; the proofs of
possession are checked first, and a request whose proofs fail does not
consume the token.

## 5. Gateway

The `gateway` role opens the agent listener (`EXPONETDB_GATEWAY_LISTEN`):
HTTP/2 over TLS 1.3 only (ALPN `h2`), its certificate chain up to and
including the root (enrollment pins the root by fingerprint), client
certificates requested and verified against the issuing CA with
`clientAuth`. **[DECIDED]** (Phase 3) Without the variable nothing listens;
with it the gateway waits for the PKI (readiness `agent_listener` fails
until then) and serves the agent API through `packages/application`
(`apps/server/src/interfaces/gateway`). TLS verifies the client chain
against the root with OpenSSL's client purpose (the issuing CA allows
`clientAuth` only); an unverified or absent certificate is refused on every
endpoint but `enroll`. Per request:

- every request: the protocol and agent-version headers
  (`NODE_PROTOCOL_UNSUPPORTED`), the size limits (enrollment 16 KiB, a
  heartbeat 64 KiB, anything else 1 MiB), a body deadline of 10 s, strict
  JSON without U+0000 (`VALIDATION_FAILED`), the message schema;
- **[DECIDED]** (Phase 3 review) bounds: at most 1024 connections and 64 MiB
  of request bodies in flight across them (a body over the budget or the
  deadline has its stream reset, which the agent retries); a session without
  a verified client certificate gets one stream and is closed after its
  request, and each address gets 20 such requests a minute
  (`RATE_LIMITED`); **[DECIDED]** (2026-12-24) a handshake may take 10 s;
  connections without a verified client certificate, those in their
  handshake included, are at most 256, at most 128 from one address, and
  end after 30 s. When this share is full one of them is closed at random,
  never the new one. An enrollment whose request is complete leaves the
  share, because its token is spent while it runs: at most 64 run at once
  (`RATE_LIMITED` before the token is looked at). Its connection waits at most
  60 s for the answer and has 5 s to receive it. A node has
  at most 16 connections; the next one ends the oldest with its oldest
  certificate. `agent.connections_closed` is a warning, at most one a minute
  for each limit (`reason` is `share`, `age` or `node`), with the number of
  connections it ended (`apps/server/src/interfaces/gateway/connections.ts`). Connected nodes are
  never touched by a flood; a node that connects during one competes with the
  new connections that arrive during its handshake, so a limit on new
  connections in the firewall stays useful;
  one long poll per node at a time (`RATE_LIMITED`);
  refusals of enrollment, proofs and certificates are logged as warnings with
  the token or node id;
- `enroll`: no client certificate; proofs of possession, then the token
  (`NODE_ENROLLMENT_REFUSED`, one code for every token failure), then I-6
  (`NODE_ALREADY_ENROLLED`); issues the 72-hour certificate, creates the node
  `pending_binding` with the bind proof, audits `node.enrolled`;
- every other endpoint: the client certificate must be the node's current
  certificate and the node `active` or `degraded` (`NODE_CERTIFICATE_REFUSED`);
  `hello` and `heartbeat` also accept `pending_binding` so that a freshly
  enrolled agent can report while the worker binds it, but such a node
  receives no job and can complete none;
- `renew`: the renewal proof and the node signature over the new key, then a
  new certificate, which replaces the current one (`node.certificate_renewed`);
- `claim`, `start`, `progress`, `complete`: the job state machine of §2 for
  this node only; `claim` hands out the envelope as the worker stored it and
  `complete` stores the completion as the agent sent it (not a schema's
  output), leaving the verdict to the worker;
- `package`: a piece of the agent release this image carries
  (`agent-package/` beside the program: `manifest.json`, `manifest.json.sig`,
  `files/<sha256>`), only for a running `agent.update.start@1` job of this
  node ([`protocol.md` §4.5](./protocol.md#45-pieces-of-an-agent-release)).
  When the gateway starts it reads manifest and signature and looks for every
  file in its size; a release that is not whole is logged as an error and not
  offered, and the gateway serves everything else.
  Whether the content is right is the host's to check. How the release gets into the image:
  [ADR-0042 §3](../01-architecture/adr/0042-agent-updates-through-exponetdb.md#3-the-way-to-the-host).

Heartbeats and hello facts are gateway-sourced observations: shown with their
source, never deciding an operation.

## 6. Worker

- **Binding:** for each `pending_binding` node, the worker opens the token's
  `k_bind`, checks the bind proof over the node's keys (ADR-0024 §2), marks
  the node `active` with `bound_at`, never reads the bind secret again
  (§1), and audits `node.bound` with the token's id; a proof that fails makes
  the node `binding_failed`. A node whose binding cannot be decided (a bind
  key the keyring cannot open, a database error) stays pending, is tried
  again on the next run and never holds up the others.
- **Jobs:** a capability operation builds the envelope (job id, nonce, the
  60-minute ceiling on its window, `argsHash`), seals every sealed field to
  the node's bound encryption key (`ns1`) and signs it with the active job
  key; it then waits for the completion. A completion counts as node
  evidence only if its `nr1` signature verifies against the node's bound
  signing key, and a delivery rejection (`signature_invalid`,
  `unknown_signing_key`, `journal_corrupt`; and `job_replayed`, which the
  agent never sends, protocol.md §4.2, so the worker treats it the same way)
  never counts as evidence that the job did not run ([`protocol.md` §4.2](./protocol.md#42-verification-by-the-agent-before-anything-executes));
  the operation's verification still runs independently.
- **Revocation and decommissioning:** `node.revoke` and `node.decommission`
  (stored plans, re-authentication) set the node's state, written only if it
  is still the state the plan was bound to; the gateway refuses the node at
  its next request (within one heartbeat interval). **[DECIDED]** (Phase 3
  review) Revocation is an immediate cut-off: pending and dispatched jobs are
  canceled; a running job can no longer be reported or asked to stop, so it
  turns `outcome_unknown` when its lease ends and is reconciled from the
  host, never assumed undone; the audit event counts such jobs.
  **[DECIDED]** (test campaign TC-019) The plans say what they do and need: the
  subject carries the derived tier of the node's server (absent when it has
  none); the content names the `action` (`revoke` or `decommission`), so the two
  kinds never share a content checksum; the analysis states the `effect` and the
  `impact` counted when the plan is made (`servedClusters` the node reported,
  `waitingJobs`, `runningJobs`, `openOperations` with a job on the node, and
  `activePlans` naming the node); and the policy rule `node.lifecycle-reauth`
  ([policy-engine.md §4](../02-control-plane/policy-engine.md)) lists the fresh
  re-authentication in `requirements`. Before this the plans read `analysis: null`,
  "Tier: unknown", `requirements: []` and one shared checksum.
- **Job-key rotation:** `node.config.update` signs a `config.update@1` job
  with the active key, which the node trusts (§9.8).

## 7. Interfaces

| Route | Action |
|---|---|
| `GET /nodes`, `GET /nodes/{nodeId}` | `node.list`, `node.get` |
| `POST /servers/{serverId}/nodes/enroll` | `node.enroll.plan` (a record); `plan.apply` runs `node.enroll` (high, re-authentication 300 s) |
| `POST /enrollment-tokens/{tokenId}/reveal` | `node.enrollment_token.reveal` (Web App, human, re-authentication 300 s; the token's applying identity only; inline, low class like a credential submission: applied at once and verified in its transaction by reading the issued token back; the binding of the node that redeems it names the token in `node.bound`) |
| `POST /nodes/{nodeId}/revoke`, `/decommission` | `node.revoke.plan`, `node.decommission.plan`; `plan.apply` runs `node.revoke`, `node.decommission` (high, re-authentication 300 s) |
| `POST /nodes/{nodeId}/inspections` | `node.inspect` (low: planned and accepted in one call, run by the worker; §9.2) |
| `GET /nodes/{nodeId}/observations` | `node.get` (the latest node-signed observations, §9.2) |
| `GET /nodes/{nodeId}/jobs` | `node.job.list` (Wave 8, REST only; `nodes.read`) the node's recent jobs from `nodes.jobs`, newest first: id, operation, capability, state, times, the reported outcome and whether the worker verified the node's signature on it. Never the signed envelope, the arguments or their hash, the node's completion or a signature |
| `GET /nodes/certificates` | `node.certificate.list` (Wave 8, REST only; `nodes.read`, installation-wide) the facts of the agent PKI's root, issuing and gateway server CA and of the PostgreSQL CA (subject, validity, SHA-256 fingerprint), the client certificate expiry of every node that can still connect and the server certificate expiries its agent last reported. The gateway's own TLS certificate (§3: in memory, 72 hours) and external servers' certificates are not known to the store and are named in the answer (`notKnown`), not guessed |
| `POST /nodes/{nodeId}/plans` | `node.plan` (a record); `plan.apply` runs the `postgres.*` kind (§9.3) |
| `POST /clusters/{clusterId}/credentials/{role}/rotate` | `credential.rotate.plan` (a record, human only); `plan.apply` runs `credential.rotate` (§9.7) |
| `POST /nodes/{nodeId}/agent-updates` | `node.agent.update.plan` (a record, human only); `plan.apply` runs `node.agent.update` (high, re-authentication 300 s; §9.10) |
| `POST /nodes/{nodeId}/config-updates` | `node.config.update.plan` (a record, human only); `plan.apply` runs `node.config.update` (high, re-authentication 300 s; §9.8) |

**[DECIDED]** (Wave 5 correction F9) `node.inspect` and `node.plan` (and
`plan.apply`, `plan.withdraw` of the plans they make) are not human-only: the
central engine admits a service account through the `ci` client (an API key
or a machine grant) and a person through the CLI or an agent client when its
delegation holds the scope (`nodes.plan`; `nodes.operate:<tier>` to apply)
at the subject's tier and the identity still holds the permission. The plan,
the operation and the audit then name that caller as it is: its identity,
kind (`human` or `service`), client and client id; policy sees the same
principal. Nothing else changes: the engine decides first, an MCP token is
still refused at the REST resource (and no MCP tool plans a node change,
OD-29 (c)), a production change still needs a human
approval (F2; a person approving what a machine proposed is not a
self-approval), and the human-only node actions (`node.enroll`,
`node.revoke`, `node.decommission`, `node.agent.update`, `node.config.update`,
`credential.rotate`, the token reveal) keep the converter that admits only a Web App session or a
person through the first-party CLI.

**[DECIDED]** (Phase 3) The plan of `node.enroll` fixes the token id
(`content.tokenId`, shown in the plan's change); the worker creates the
record with it, so the person knows which token to reveal without the
secret ever entering a plan or an operation. Reads: the lifecycle state from
the Control Store (`pending_binding` reads `pending_enrollment`); an active
node without a heartbeat for 60 s reads `offline`; what the agent last
reported carries `source` (`agent_reported`, or `inferred` before any
heartbeat) and `observedAt`. **[DECIDED]** (test campaign TC-016) The clusters of
the node view come from the stored hello (`nodes.nodes.clusters`: local name, port,
whether it runs, the system identifier), each refined by the heartbeat's entry of
the same local name (service state, pending restart, server certificate expiry), and
`clusterId` is the live registry cluster whose `system_identifier` the node
reported (`null` when the registry does not know it). The view read only the
heartbeat's list, and the agent sent an empty list by construction, so it was
always empty and `clusterId` was hard-coded `null`. Agents after 0.9.0 report the
state of every configured instance and whether a restart is pending with each
heartbeat ([`protocol.md` §3](./protocol.md#3-heartbeat)). **Open limit:** the
REST shape has no "unknown", so with an older agent `running` keeps the state of
the hello and `pendingRestart` reads `false`, and an instance whose state the
agent could not tell reads as not running, and `pendingRestart` also reads
`false` when the agent could not read it; the certificate expiry is not
reported yet and reads `null` (a nullable shape is a later, additive contract
change).
Revocation and decommissioning cancel waiting
jobs; running ones are left to their lease and reconciled (§6), never assumed
undone.

## 8. Boundaries

`packages/nodes` may import `contracts`, `control-store`, `audit`, `policy`,
`operations`, `registry` and `secrets`, as `registry` does; the server's
composition and tests may import `nodes`. The agent API handler
(`apps/server/src/interfaces/gateway`) calls `packages/application`, never
`nodes` directly, as every interface does
([`package-architecture.md`](../01-architecture/package-architecture.md)).

## 9. Capability operations

**[DECIDED]** (Phase 5, 2026-10-07) How the Control Plane plans, executes and
verifies the PostgreSQL capabilities of [`capabilities.md`](./capabilities.md)
through a node. It refines [`capabilities.md` §2](./capabilities.md#2-planapply-pattern-for-node-operations):
`serve` cannot sign a job, so it never waits for a host while it makes a plan;
the node's analysis comes from an observation that the worker collected
before, and the node checks it again when the change runs.

### 9.1 The cluster a job acts on

An operation names a registry cluster (`cls_…`). It reaches the cluster
through a node only when all of the following hold, checked when the plan is
made, when it is accepted and again under the operation's locks:

- the cluster is `management_mode = 'agent'` and `active` (its system
  identifier is pinned); an `external` cluster answers `CAPABILITY_UNAVAILABLE`;
- the cluster's server has a node in state `active` or `degraded`
  (`NODE_REVOKED` for a revoked node; a node without a heartbeat for 60 s is
  `NODE_OFFLINE`);
- the node's latest `hello` lists a local instance whose `systemIdentifier`
  equals the cluster's pinned one, otherwise `REGISTRY_CONFLICT` with reason
  `cluster_unmapped`. Its `localName` and `systemIdentifier` go into every job
  as `cluster`, and the agent refuses a job whose instance has another
  identifier (`precondition_failed`, [`protocol.md` §4.2](./protocol.md#42-verification-by-the-agent-before-anything-executes));
- the node accepted every capability the operation needs in its last
  `hello`, otherwise `CAPABILITY_UNAVAILABLE`.

The operation's tier is the stricter of the cluster's derived and declared
tier; a cluster without either counts as production (fail closed). The plan's subject names the cluster,
its server, the node and the tier.

### 9.2 Observations (`node.inspect`)

`node.inspect` (class `low`, permission and scope `nodes.plan`: it runs a job on
the host, so it needs the right to plan there; no exclusivity) runs one
read or plan capability (never an apply) on one node. One request plans and
accepts it (`POST /nodes/{nodeId}/inspections`); the worker signs the job,
waits for its completion and keeps the result as an **observation**
(`nodes.observations`): node, cluster (or none), capability, the job's
`argsHash`, job and operation ids, the time the worker judged it, and the
result. A result is kept only when its `nr1` signature verifies against the
node's bound key and it matches the capability's result schema; otherwise
the operation fails and nothing is kept. The operation is verified by
reading the observation back.

Observations are the node's word, shown with their source (`agent_reported`, its
`nr1` verified) and time; anyone with `nodes.read` for the node's server reads
them (`GET /nodes/{nodeId}/observations`, the latest per capability, cluster and
arguments). A cluster keeps its own tier here: an inspection of a cluster needs
the permission for the cluster as well as for the server, before a repeated
request is answered too, and the list leaves out the clusters the caller may not
read (a request that names one is refused), as does the status of the node. Test:
`apps/server/test/http-registry-tier.int.test.ts`. They are the basis of plans
(§9.3); they never decide anything by themselves. Heartbeats stay gateway-sourced
observations (§5).

### 9.3 Plans (`node.plan`)

`POST /nodes/{nodeId}/plans` (action `node.plan`) takes `kind`, `clusterId`
and the kind's change; `credential.rotate` has its own route
(`POST /clusters/{clusterId}/credentials/{role}/rotate`). `serve` validates
the change against the kind's schema, resolves §9.1 and requires the **basis
observation**: a node-signed observation of the kind's basis capability for
this cluster (and, for a node plan capability, for exactly these arguments),
at most 10 minutes old, otherwise `NODE_OBSERVATION_STALE` (its `details.capability`
names the capability to inspect first; the CLI prints it). **[DECIDED]** (TC-056) A
refusal names its cause: a field that is not accepted is `VALIDATION_FAILED` with
the JSON Pointer of the field (`/args/expectSettings`, `/steps`, `/changes`), and
the observed state that forbids the change is `REGISTRY_CONFLICT` with a `reason`:
`postgres_not_running` (a reload of a stopped server), `config_include_missing`,
`config_parameter_conflict` (a source with higher precedence overrides the
parameter), `config_plan_changed`, `extension_not_available`,
`extension_already_installed` and `extension_not_installed` (enabled event triggers on
PostgreSQL 16 have their own code, `EVENT_TRIGGERS_ENABLED`, which names them); never the generic
`CONFLICT`, which says an `If-Match` did not match. The plan content
is the exact change and the mapping; the expected state binds the node id
and state, the mapping and the basis observation's digest; the analysis is
taken from the observation, so the person approves what the node reported.
**[DECIDED]** (test campaign TC-002) The CLI makes the basis observation
itself. `exponetdb node postgres reload|restart|config|hba|roles|extensions|tls`
runs the kind's basis capability first (`BASIS` in `capability-plans.ts`: the
capability, and the arguments `basisArgs` derives from the change: the
`changes` of a config plan, the `database` of an extension plan, an empty
`expectSettings` for roles), waits for its signed result and then plans.
An observation of the same capability younger than five minutes is reused only
where the arguments do not depend on the change (reload, restart, hba, roles,
tls); the config and extension plans bind exactly their own arguments and
always inspect first. `--no-inspect` plans against an observation you made
yourself. Before this, a config or roles plan was a dead end from the CLI:
`node inspect --arg` took string values only, so `changes` and
`expectSettings` arrived as the strings `"[]"` and failed the contract,
and the remediation of `NODE_OBSERVATION_STALE` sent the person into it.
`node inspect --arg-json k=<json>` (repeatable, each value whole: a list
flag splits on commas) takes the typed arguments for anyone who runs the
inspection on its own.

**[DECIDED]** (test campaign TC-001) The plan view (`GET /plans/{id}`, the CLI
`plan show`, the Web plan page) carries that content and analysis as `change`
for the seven kinds above that are `postgres.*`, so the person sees the
pg_hba block before and after and the protected access, the connections a
restart would sever per role, the parameters with their effect, the role and
extension steps and the certificate names. The host's own files and
directories (`dataDirectory`, `hbaFile`, `sourcefile`, `file`, `path`,
`certFile`, `keyFile`, `directory`) are left out wherever the observation
holds them, and the node already withholds host text by export class; no
verifier or key is in these plans at all. `credential.rotate` and
`node.config.update` keep their content out of the view. Proven by
`packages/application/test/views.test.ts`, `apps/cli/test/foundation.test.ts`
and `apps/web/test/plans/plan-page.test.tsx`.

| Kind | Change | Basis observation (its digest) | Analysis, refusals at plan time | Jobs at apply |
|---|---|---|---|---|
| `postgres.reload` | — | `postgres.status` | the instance must be running | `postgres.status` (still running, else `PLAN_STALE`), `postgres.reload` |
| `postgres.restart` | — | `postgres.restart.plan` (a digest of running base backups, running maintenance and active replication slots; connections are shown, not bound) | connections, backups, maintenance, slots and pending-restart parameters as reported | `postgres.restart.plan` (its digest must equal the basis), `postgres.status` (the start time before), `postgres.restart` (`fast`) |
| `postgres.config.apply` | `changes` (name, value or `null` to remove), `reload` | `postgres.config.plan` for exactly these changes (`configVersion`) | per parameter: validity, current value and source, context, effect, conflict; refused when a parameter is invalid, overridden by `postgresql.auto.conf` or a later file, or the managed include is missing | `postgres.config.inspect` (its `configVersion` must equal the basis), then `postgres.config.apply` with only the planned changes: the root helper changes exactly those parameters of the managed fragment on the host and keeps every other line ([capabilities.md §6](./capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1)) |
| `postgres.hba.apply` | `managedRules` (the complete managed block), `protectedAccess` | `postgres.hba.inspect` (`fileDigest`) | the foreign rules stay as they are and are shown; the managed block before and after; the protected access the plan adds (§9.6) | `postgres.hba.apply` with the basis digest; the agent always protects its own peer access as well (§9.6) |
| `postgres.roles.apply` | typed `steps` (no `set_password`: a verifier is never in a plan) | `postgres.roles.inspect` (`rolesDigest`) | each step with its class, from the step and the observation: `critical` for `createrole`, `replication` or `bypassrls`, and for a membership in a predefined `pg_*` role or in a role that has, or reaches through its own memberships, a privileged attribute or a predefined role; `high` otherwise. The plan's class is `critical` when any step is (the action's class is decided by its plan). Refused (`VALIDATION_FAILED`): a step on one of ExponetDB's own roles, and a grant to a predefined role or to a role one of ExponetDB's roles is a direct or indirect member of (it would widen every holder; the agent refuses both too, transitively, on the live catalog) | `postgres.roles.apply` with the basis digest |
| `postgres.extensions.apply` | `database`, typed `steps` | `postgres.extensions.inspect` of that database (`extensionsDigest`) | each step's version must be available on the host (otherwise refused: a missing package); `eventTriggersNotRun` names the enabled event triggers of the database, none of which runs for the change; on PostgreSQL 16 an enabled one refuses the plan (`EVENT_TRIGGERS_ENABLED`). Only the second version of the inspection and the change is used, so a node whose agent does not offer it is `CAPABILITY_UNAVAILABLE` until the agent is updated | `postgres.extensions.apply` with the basis digest |
| `postgres.tls.rotate` | `dnsNames`, `ipAddresses`, `validityDays` (1 to 90) | `postgres.tls.inspect` (the current fingerprint) | the cluster's CA bundle must contain the installation's PostgreSQL CA (§9.5), otherwise `REGISTRY_CONFLICT` `ca_bundle_lacks_postgres_ca`; every name must be one the registry knows for the cluster, otherwise `tls_name_not_registered` | `postgres.tls.plan`, issue, `postgres.tls.rotate` |
| `credential.rotate` | the access role | `postgres.roles.inspect` (the role exists, can log in and is at its documented least privilege: attributes and direct memberships, otherwise `REGISTRY_CONFLICT` `role_privileges`) | the credential it replaces | `postgres.roles.inspect`, `postgres.roles.apply` with one `set_password` step |
| `postgres.roles.verifier.set` (Wave 8, owner decision S3; `POST /clusters/{id}/role-verifiers`) | the role and the stored verifier's id (`rvf_…`; the verifier itself is sealed in `role_verifiers.verifiers`, never in the plan) | `postgres.roles.inspect` (`rolesDigest`; the role exists and is no superuser, otherwise `REGISTRY_CONFLICT` `role_missing`, `role_superuser`) | the role's login attribute and its password kind before (`none`, `scram-sha-256`, …), the verifiers the submission superseded | `postgres.roles.inspect` (its digest must equal the basis), `postgres.roles.apply` with one `set_password` step carrying the verifier sealed for the node |

**[DECIDED]** (Wave 5 correction F2) Every kind above,
`node.config.update` and `node.agent.update` on a production cluster or node needs a human approval
(`node.prod-apply-approval`,
[policy-engine.md §4](../02-control-plane/policy-engine.md#4-rule-catalog-v1)):
the operation is created `awaiting_approval` and the worker creates no job
for it before the approvals are given. The tier is the effective tier of the
cluster (for `node.config.update`, of the node's server): the stricter of the
derived and the declared tier (**[DECIDED]** maturation D-10, rule version 3;
a declared `nonprod` cluster without a live target is nonprod), as the
registry reports it at planning, at acceptance and again before the worker
starts the operation; an unknown tier counts as production. Operator note
(review REV-APR P3-7, accepted residual of D-10): the declaration is what
the registry knows; a cluster declared `nonprod` that physically holds
unregistered production data, or the data of a decommissioned production
target, is still nonprod for node rules. Declare `prod` on any cluster
that may hold production data, whether or not a target is placed. A plan whose cluster became
production after planning is stale at apply, and a queued operation whose
tier or approvals changed before it started fails as `PLAN_STALE` without
a job (the worker's dispatch admission,
[operations-engine.md §4.2](../02-control-plane/operations-engine.md#42-workers-and-leases)).
A `critical` plan a person approved themself waits out the 10-minute
cooling period of OD-9 and is released by its own apply with a fresh
re-authentication, for node plans as for access plans (correction review:
the apply of a node or registry plan did not release it). The release is
the plan's own person in the Web App, also for a plan made through the CLI,
which cannot give the fresh proof (correction review, round 2). A
`postgres.roles.apply` step is `critical` when it grants a privileged or
predefined role (directly or through the group's own memberships), sets
`CREATEROLE`, `REPLICATION` or `BYPASSRLS`, or sets a role setting of a
parameter that is not one any user may set in a session
(`packages/nodes/src/session-parameters.ts`): PostgreSQL applies such a
setting with the authority of the superuser that stored it.

Exclusivity: `cluster:<id>:config` for every kind above; `postgres.restart`
also takes `target:<id>:schema` of every target placed on the cluster
(operations-engine.md §7). `node.inspect` takes none.

### 9.4 Execution and outcomes

The worker runs an accepted operation in three steps, each a signed job it
waits for (the operation's lease is renewed meanwhile):

1. **Fresh basis.** It runs the basis capability again; a digest that differs
   from the plan's ends the operation `not_applied` with `PLAN_STALE` before
   anything is sent that could change the host.
2. **Apply.** The apply job carries the digests the plan was bound to, and the
   agent checks them once more on the host (a change in between is
   `precondition_failed` there).
3. **Verification** (§9.6), by a separate read job after the apply job, never
   by the apply job's own report.

What a judged job means for the operation:

| The job ends | Evidence | Outcome |
|---|---|---|
| `succeeded`, `nr1` valid, result in schema | ran | `applied`, then verification |
| `failed`, `nr1` valid, no step named the capability's effect step | stopped before the effect point | `not_applied`: `PLAN_STALE` when the agent reports `precondition_failed`, otherwise `NODE_CAPABILITY_FAILED` with the reason |
| `failed`, `nr1` valid, the effect step reported | may have changed the host | `unknown`, then reconciliation |
| `rejected` for the job itself, `nr1` valid | did not run | `not_applied`: `CAPABILITY_UNAVAILABLE` (`capability_unsupported`, `capability_disabled`), `JOB_EXPIRED` (`expired`, `not_yet_valid`, `clock_untrusted`, `start_unacknowledged`), otherwise `NODE_CAPABILITY_FAILED` with the reason (`precondition_failed`: the instance is unmapped, unreachable or has another system identifier) |
| `canceled`, `nr1` valid | did not run | `not_applied` |
| expired before it was ever handed out | did not run | `not_applied`, `JOB_EXPIRED` |
| canceled before it was ever handed out (because the node was revoked) | did not run | `not_applied` (`NODE_REVOKED`) |
| expired or canceled after it was handed out, without a node statement | nothing (the gateway alone wrote that state) | `unknown`, then reconciliation |
| a delivery rejection, an invalid `nr1`, a result outside its schema, or `outcome_unknown` | nothing | `unknown`, then reconciliation |

A node statement is judged over the job's state, also when it arrives late
(the gateway keeps late completions): a job the gateway reports expired but
the node states as run is judged by the statement. A job's first hand-out
(`first_dispatched_at`) is recorded once and never cleared, also when the job
goes back to pending after a lost dispatch (**[DECIDED]** Wave 5 Phase 5
review).

The agent reports the effect point as a step: right before it changes the
host it journals a step named after the capability's effect step with state
`running` (`agent.Run.BeginEffect`), so a `failed` statement says whether the
host may have changed.

**[DECIDED]** (verification campaign fix VC-061, 2026-11-02) A run start
(`start_run`: `backup.run`, `backup.verify`, `backup.expire`,
`restore.execute`, `restore.verify`) journals its effect step before it asks
the root helper, but the helper starts the run's unit last: when it refuses
with any code but `outcome_unknown` (systemd-run did not answer) or `replayed`
(an earlier call, or a run directory that exists already: it may run), no unit runs. The agent then states the excerpt
`start_refused (<helper code>): <message>`, and the Control Plane judges that
statement as stopped before the effect point (`not_applied`,
`NODE_CAPABILITY_FAILED` with `detail.reason` = the helper code; a backup kind
turns `repository_missing` and `repository_unreadable` into
`BACKUP_REPOSITORY_UNAVAILABLE`) instead of waiting for a run that never began
and ending `OUTCOME_UNKNOWN`. Any other helper refusal is stated as
`helper refused (<code>): <message>`, whose code is kept as `detail.reason`
and proves nothing about the effect. Only the excerpt's start is read; a
prefix in front of it (the run limit) leaves the job unknown.

**[DECIDED]** (2026-12-22) Every `NODE_CAPABILITY_FAILED` names its reason
(`nodeFailureReason`), a fixed token of `NODE_FAILURE_REASONS` in
`packages/contracts`: the rejection reason (also of a delivery rejection, such
as `journal_corrupt`), the helper's code, or what stopped the job
(`helper_unavailable`, `run_limit`, `interrupted`, `result_invalid`,
`statement_invalid`, `no_answer`, `worker_interrupted`); `capability_failed`
when the node said no more. Each has its own next step
([`error-model.md` §4.2](../02-control-plane/error-model.md#42-installation-preconditions-of-precondition_failed-maturation-dbx-2026-12-05)).
The reason never changes what is proven: a delivery rejection still proves
nothing about the host, and an operation that could have changed it is
reconciled first. When reconciliation finds that nothing was applied although
a job was sent, the operation ends with this code and reason; when the node
cannot be asked either (it refuses every job), it stays `OUTCOME_UNKNOWN` in
`needs_attention` with the reason and the step that lets it be asked again. A
refused read ends with the code and reason at once. The agent's excerpt can name paths and is not shown;
only its fixed beginning is recognized, so those texts in the agent
(`agent.go`, `statement.go`, `helperclient`) change together with
`excerptCause` in `packages/nodes`.

**Reconciliation** (**[DECIDED]** Wave 5 Phase 5 review) never runs the apply
job again, and never judges the host while the job, or an effect it began,
can still change it:

1. **Only the lease holder creates jobs.** Every job (and the secret version
   of a credential rotation) is created in a transaction that checks that
   this worker still holds the operation's lease (`FOR SHARE`, so a takeover
   waits for it). An operation without an apply job will never have one.
   A failed lease renewal does not give the lease up; it is lost when the
   Control Store says another worker holds it, or when it ran out without a
   renewal.
2. **The job settles first.** A pending apply job is canceled; one handed out
   or running is asked to cancel (the agent honors it before the effect
   point; the gateway never starts a job with a cancel request) and waited
   for. Its end comes within its window, or within its start plus its run
   limit (§9.4.1). A statement that the job did not run, or ran, decides.
   An agent that restarts states every job it was running as `failed`
   with its journaled steps ([`protocol.md` §4.4](./protocol.md#44-idempotency-and-restarts)),
   so a crash is known within the restart, not the job's lease.
3. **Then the settle time.** An end that proves nothing, or a failure after
   the effect point, is waited past by the capability's settle time
   (contracts `settleSeconds`): from the statement for a stated failure,
   otherwise from the later of the end and the latest moment the agent could
   still be running the job (its start, or for a job never started its
   expiry, plus its run limit). A statement that arrives meanwhile is judged
   instead.
4. **Then the host.** The kind reads the host and decides `applied` when it
   shows the planned state, `not_applied` when it still shows the basis
   state, and `unknown` (needs attention) otherwise. A restart is judged on
   the host's own clock: the postmaster start time against the status read
   right before the restart job.

A reconciled operation is verified like any other (§9.6), by reads, without
the apply job's report. A `node.inspect` read changes nothing: its
reconciliation waits for the job's end and records the observation, or ends
`not_applied`. A retry is a new plan and a new job (OD-24).

#### 9.4.1 Run limits

Every capability has a run limit and a settle time in the contracts
(`runSeconds`, `settleSeconds`; 300 s and 95 s, a restart 720 s and 635 s, the
start of an agent update 900 s and 240 s).
The agent stops a capability at its run limit after the start; the gateway
never extends a running job's lease past its start plus its run limit and
one lease (60 s), so a job the node stopped reporting on ends
`outcome_unknown` within that bound. The settle time covers the root
helper's queue wait, its command limit and its kill delay, and the
statement timeout of the agent's own SQL ([`protocol.md` §4.3](./protocol.md#43-lifecycle-and-leases)).
A reconciliation therefore waits at most about 22 minutes after the job was
created (a restart about 38): the 15-minute window, the run limit and the
settle time.

Apply jobs live 15 minutes, read jobs 5 minutes: a node that is offline makes
the operation fail `JOB_EXPIRED` (when the job was never handed out), never
wait without end.

### 9.5 TLS: the PostgreSQL CA (OD-17)

The installation's PostgreSQL CA is a P-256 self-signed root (profile
`postgres_root`, 10 years), its key a worker-consumer secret, its certificate
in `nodes.postgres_ca`. `exponetdb node-pki postgres-ca` (operator, with the
worker's login and the keyring) creates it once and prints its certificate,
which goes into the CA bundle of every cluster whose server certificate
ExponetDB will issue. The registry keeps a cluster's CA bundle unchanged
(frozen Wave 4 bundle), and the Control Plane connects with `verify-full`;
so a rotation is refused unless the bundle already trusts this CA, which
keeps the Control Plane's own access working after the rotation.

`postgres.tls.rotate`: the host generates the key (`postgres.tls.plan`) and
returns its public key with a proof of possession over the job id; the worker
checks the proof, issues a `postgres_server` certificate (P-256, the planned
names, at most 90 days) and sends the chain (server certificate, CA) to
`postgres.tls.rotate` with the basis fingerprint. The private key never
leaves the host. The certificate names only what the registry knows of the
cluster: every DNS name is an active endpoint's TLS server name or host,
every IP address an active endpoint's host (**[DECIDED]** Wave 5 Phase 5
review: the CA is the installation's, so a name of another cluster would be
valid wherever that CA is trusted).

### 9.6 Verification by kind

| Kind | Passed when a fresh read shows |
|---|---|
| `postgres.reload` | the instance running and accepting connections, and the reload reported no file errors |
| `postgres.restart` | running and accepting connections, with a postmaster start time later than the status read right before the restart job (the host's clock against itself); when the job stated its result, its before and after times agree with them |
| `postgres.config.apply` | `postgres.config.plan` with the same changes reports, compared on the host, every planned parameter in the fragment with exactly its value (`managed.state: requested`) and no error, and running: a restart-only parameter (context `postmaster`) when it waits for the restart (`managed.pendingRestart`) or the server already runs its value (`managed.loaded`); any other line must be the effective one (`managed.applied`), and with a reload the job's signed statement proves the reload (the job reloads after its write and waits until the server has loaded the files): a succeeded statement that reports `reloaded`, or any statement of the job that lists the effect step and then the catalog's reload step as `succeeded`, as the statement the agent recovers after a crash does ([ADR-0025](../01-architecture/adr/0025-reload-proof-by-journaled-steps.md)) and `pg_settings` names no other source (`managed.loaded` not `false`: another line, or the command line or `ALTER ROLE ALL` outranks every file; `null`, a custom parameter `pg_settings` does not show or a source the agent's session hides, leaves the proven reload and the effective line to decide); neither `pg_file_settings` nor the line `pg_settings` names proves a reload by itself, so without that proof a change that needs a reload is `error`, never `passed` (correction review, rounds 4 to 7); a reported conflict (a later file, `postgresql.auto.conf`, or `source_overrides`: the command line or `ALTER ROLE ALL`) never verifies, reload or not; removed ones `absent`, with a reload also only with the statement; when the job stated its result, the fragment's keyed digest is the one it wrote. A value the node withholds is never compared (`held`) and counts only with that digest; without the statement it is not proven, and reconciliation reads such a change as unknown, never as not applied (the job may have written the value the fragment already held). A plan names each parameter once. No value is read back ([capabilities.md §6](./capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1)) |
| `postgres.hba.apply` | the managed block holds exactly the planned rules, field by field and in order (type, databases, users, address and mask, method, map), and no rule has an error; when the job stated its result, the file digest is the one it wrote. That is the file; that PostgreSQL loaded it is proven only by the job's signed statement: a succeeded one that reports `reloaded`, or one that lists `write_file` and then `reload` as `succeeded` ([ADR-0025](../01-architecture/adr/0025-reload-proof-by-journaled-steps.md)). Without that proof the change is `error`, never `passed`, also when the file held the rules before |
| `postgres.roles.apply` | every step visible in `postgres.roles.inspect` (roles and attributes, memberships); settings by the host's own comparison of the expected values (`expectSettings`, each `holds`) |
| `postgres.extensions.apply` | every step's extension installed at its version |
| `postgres.tls.rotate` | the certificate's fingerprint is the issued one, and the cluster presents it to the Control Plane itself (a TLS session to its first direct endpoint, verified against its CA bundle and registered server name); when the job stated its result, its `fingerprint` and `presentedFingerprint` are the issued one too |
| `credential.rotate` | a login with the new credential over `verify-full` with the pinned identity and the role's documented least privilege; the credential is activated and the one it replaces retired in that transaction |
| `postgres.roles.verifier.set` | the role shows a SCRAM-SHA-256 verifier (`password: scram-sha-256` in `postgres.roles.inspect`) and the apply job's signed statement says the step committed (the agent checks the roles, sets the verifier and commits in one transaction); without that statement it is `error`. The verifier is never read back, so which verifier the host holds is proven by the signed statement, not by a read; the consumer's login is the end-to-end proof. Reconciliation: a role that had no password and now has a SCRAM verifier is `applied`, one still without a password `not_applied`, anything else `unknown` |

**[DECIDED]** (test campaign TC-018) The lock-out is also judged **at plan time**
(`packages/nodes/src/hba-lockout.ts`): the planned managed rules, first match first
(the block sits first in the file), against the merged protected access and the
agent's own socket access (`exponetdb_node`, `postgres`, `local`, `peer`); a rule that
rejects an access, or answers with another method, refuses the plan with
`HBA_WOULD_LOCK_OUT` naming the access and the rule. Before this a block of
`reject` rules with `protectedAccess: []` was planned with `decision: allow` and only
the agent refused it after writing. The agent's check stays the second line.

`postgres.hba.apply` keeps ExponetDB's own access: the plan's
`protectedAccess`, and always the agent's own peer access over the local
socket, which the agent adds itself; a block that would lock either out is
refused before reload and the previous file is put back (G5 item 7). The
plan's `protectedAccess` is the person's list plus, made by `serve`
(**[DECIDED]** Wave 5 Phase 5 review), the Control Plane's own network
access: every access role with an active credential on the cluster
(`exponetdb_<role>`, `scram-sha-256`), to every registered database (or
`postgres`), from every address in `EXPONETDB_EGRESS_ADDRESSES` (the
addresses `serve` and the worker reach managed clusters from,
[`deployment.md`](../12-operations/deployment.md)). A cluster with active
credentials cannot be planned without that setting (`REGISTRY_CONFLICT`
`egress_addresses_unknown`); at most 63 entries (the agent adds its own).

### 9.7 Credential rotation

`credential.rotate` (high, `registry.manage`, human only in V1) replaces the
password of one of ExponetDB's roles on an agent-managed cluster without a
person ever seeing it ([`credentials-and-roles.md`](../03-database-model/credentials-and-roles.md)):

1. The worker generates the password (32 random bytes, base64url) and its
   SCRAM-SHA-256 verifier (4096 iterations, 16-byte salt).
2. Before any job, it stores the password as the next version of the role's
   `pg_credential` secret (the consumer of a submission: `observer` for the
   observer, `worker` otherwise).
3. It sends the verifier sealed to the node (`ns1`, field `verifier`) in one
   `set_password` step of `postgres.roles.apply`, bound to a fresh
   `rolesDigest`.
4. When the job applied (or its outcome is unknown), a `pending` credential
   points at that secret version (the worker may insert credentials, which
   the registry guard still restricts to a pending row of the cluster's own
   secret); verification logs in with it as in §9.6. A job that did not run
   writes no credential, and the unused secret version is never read. A
   worker that lost the operation's lease writes nothing: the lease holder
   reconciles, and logs in only once the job has settled (§9.4), so a
   password the node sets late is never judged too early. The login
   verification also checks every role the credential's role reaches
   through its memberships, so a predefined role widened behind ExponetDB's
   back (`pg_write_all_data` granted to `pg_monitor`) fails it.

The password is never in a plan, a job, an audit event, a log or a response;
the audit names the credential, the role and the secret version.

**[DECIDED]** (Wave 5 corrections F4 and F5)

- **Bound to the credential it replaces.** The plan records the role's
  active credential (or none) and is refused while another credential of the
  role waits for its verification (`REGISTRY_CONFLICT` `credential_pending`).
  Acceptance and the worker before it starts compare both again
  (`activeCredential`, `pendingCredential` bindings: `PLAN_STALE`), and the
  transaction that stores the new password locks the role's credentials and
  compares them once more (a compare and set): a concurrent activation makes
  the plan stale before any password exists. The new credential is activated
  only in place of exactly the approved one (`recordActivation`); when
  another is active by then, nothing is replaced and the operation needs
  attention.
- **Judged by logins, never by metadata.** Verification and reconciliation
  first settle the apply job (§9.4), then log in over verified TLS with the
  pinned identity. The new password logging in proves it was set (`applied`;
  with the role not at its least privilege, verification fails but the
  credential stays pending). A refused new password proves the change absent
  only when the password it replaces still logs in: then the operation is
  `not_applied` and the new credential `failed` (`authentication_failed`). A
  TLS error, another identity, an authentication method, an unreachable
  cluster, or a refusal without that proof leave the outcome `unknown`
  (`needs_attention`) and the new credential pending. Nothing sets a
  password again and nothing rolls back.
- **Decided later without a second change.** The worker's periodic
  verification treats a rotation's pending credential as the rotation's: it
  activates it as soon as a login with it succeeds (in place of the approved
  credential only) and never fails it on a login that proves nothing, so a
  password the host already has is activated once the error disappears,
  without another `set_password`. A credential the round cannot decide (an
  error that is not a login result) stays pending and never holds up the
  others, but is never hidden: it is logged
  (`registry.credential_verification_failed`, codes only) and the round's
  task fails, so it is counted as failed (`maintenance.task_failed`); the
  task runs again on its usual 30-second schedule (correction review,
  rounds 2 and 3).
- **No credential yet.** (correction review) A plan that replaces no
  credential locks nothing at preparation: a person's first submission
  activated meanwhile is not seen there, and the rotation's activation then
  finds another credential active (`replaced_other`), activates nothing and
  needs attention. Nothing is replaced unseen.
- **A lost worker.** (correction review) The worker that takes an
  interrupted rotation over settles its job first and then writes the
  pending credential the lost worker had not written yet, whenever the job
  may have set the password: a job whose statement says it ran is applied
  and verified by a login; one that certainly never ran fails the
  rotation's pending credential (`not_applied`), so it blocks no later
  rotation; anything else is judged by logins as above.

### 9.8 Job-key rotation (`node.config.update`)

**[DECIDED]** (Phase 6) A job-signing key changes in four steps. The
installation-wide steps are operator commands (worker login and keyring,
like `node-pki init`, each audited as `node_pki.*`); the per-node step is a
planned operation. No step can leave a live node unable to verify the jobs
the worker signs:

1. **Stage** (`exponetdb node-pki job-key stage`): a new key as a
   worker-consumer secret, state `staged`; at most one. From now on new
   enrollment tokens anchor the active and the staged key, so a node that
   enrolls during the rotation trusts both.
2. **Add it to each node** (`node.config.update`, below, with
   `addJobKeys`): the node trusts the staged key next to the active one.
3. **Activate** (`exponetdb node-pki job-key activate`): in one
   transaction the staged key becomes `active` and the active key
   `retiring`; refused (`job_key_not_trusted`) while a live node
   (`pending_binding`, `active`, `degraded`) does not trust the staged key,
   or a token that can still be revealed or redeemed does not anchor it.
   From now on the worker signs with the new key only.
   **[DECIDED]** (Wave 5 correction F8) Trust counts only when the node
   proved it. The recorded set (`trusted_job_keys`) starts as the token's
   anchors, a claim of the Control Plane; activation first requires, for
   every live node, that its **latest succeeded `agent.diagnostics@2`
   statement** (the read `node.inspect` and `node.config.update` run) is
   judged node-signed (`nr1`, §6) and names the same key set for the agent
   and for the root helper, equal to the recorded set and containing the
   staged key; refused with `job_key_trust_unproven` otherwise. A node
   enrolled before the correction, one never inspected since, one whose
   helper could not be asked (`helperJobKeys: null`), one whose latest
   statement is not judged yet or failed its signature, and a node still
   `pending_binding` are unproven, never assumed to trust the key. The
   proof is read from `nodes.jobs` (append-only; a job is never deleted),
   so no schema change carries it. At enrollment the agent itself refuses a
   gateway answer that does not cover the token's anchors exactly
   ([`enrollment.md` §3](./enrollment.md)).
4. **Remove the old key from each node** (`node.config.update` with
   `retireJobKeys`) after the overlap of 7 days from its successor's
   activation (ADR-0024 §1; `job_key_overlap` before), then **retire** it (`exponetdb node-pki job-key retire
   <keyId>`: `retiring` → `retired`, refused with `job_key_still_trusted`
   while a live node trusts it or an open enrollment token anchors it; a
   new node never trusts a retired key). A retired key never signs, is never
   anchored, and no live node trusts it, so its secret may be destroyed.

`node.config.update` (`POST /nodes/{nodeId}/config-updates`, action
`node.config.update.plan`, human only; `plan.apply` runs it, high class,
re-authentication 300 s; it holds `node:<nodeId>:packages`, the only node
domain the frozen operations bundle knows, so job-key changes and package
operations on one node never overlap):

- **Plan:** the node is `active` or `degraded` and accepts `config.update@1`
  and `agent.diagnostics@2`. A key to add is `staged` or `active` and not yet
  trusted by the node; a key to remove is trusted by the node and `retiring`
  for at least 7 days, or `retired`. The resulting set holds the active key and one to three
  keys (`REGISTRY_CONFLICT` with `job_key_not_addable`,
  `job_key_not_removable`, `job_key_overlap` or `job_keys_invalid`
  otherwise). The plan binds
  the node's recorded set, the active key and the state of every named key;
  any change makes it `PLAN_STALE`.
- **Execute:** `agent.diagnostics@2` first. It reports two node-signed key
  sets: the agent's own, and the root helper's (`trust.inspect`, read with
  the same job, which the helper verifies against its own keys). The
  agent's set must still be the recorded one, and the helper's either that
  or already the target (a partial update before); `PLAN_STALE` otherwise.
  Then one `config.update@1` job (signed with the active key) carries the
  public keys to add and the ids to remove; the agent updates the root
  helper's trust first, then its own state (architecture.md §2). Both move
  toward the target set, so a new job completes a partial update.
- **Verify:** a separate `agent.diagnostics@2` job, signed with the key the
  operation added while that key may still sign (otherwise with the key
  active at that moment), must succeed, and both the agent and the helper
  must report exactly the planned set: the new key is accepted by both,
  the removed keys are gone from both. Only then is the node's recorded
  set replaced with the node's statement.
- **Reconcile:** after the apply job settles (§9.4), `agent.diagnostics@2`
  decides: both sets at the target are `applied` (recorded only by the
  verification that follows), both as before are `not_applied`, anything
  else is `unknown` (plan the same change again to complete it).

The gateway address (`config.update@1`'s `gateway`) is not changed in
Wave 5: the installation records one address and server name at
`node-pki init`, and moving the gateway needs a certificate that names both
the old and the new name while nodes move. **[OPEN: OD-27]** A request
always sends `gateway: null`.

### 9.9 Boundaries of Phases 5 and 6

`postgres.databases.apply` and `packages.apply_update` are not Wave 5
(G5 record §2) and are no kind of `node.plan` (`NodeChangeSchema` in
`packages/contracts/src/rest/nodes.ts`). **[DECIDED]** (OD-29 (c),
2026-10-12) No MCP tool plans or applies a node change in Wave 7:
`nodes_list` and `node_status` are read tools; node changes are planned
through REST and the CLI only.

### 9.10 Updating the agent (`node.agent.update`)

**[OBSERVED]** ([ADR-0042](../01-architecture/adr/0042-agent-updates-through-exponetdb.md),
`NodeAgentUpdateKind`; `POST /nodes/{nodeId}/agent-updates`, CLI
`node update-agent`, the button on the node page; human only, no MCP tool)
The agent and the root helper of one node go to the release this Control
Plane's image carries. The caller names the node and nothing else.
An image built without a signed release refuses every plan with
`agent_release_missing` ([`deployment.md` §6](../12-operations/deployment.md#6-releases)).

- **Plan:** the node is live. Refused with `REGISTRY_CONFLICT` when the image
  carries no release (`agent_release_missing`), when it is not higher than the
  installed version (`agent_release_not_newer`) or does not speak this Control
  Plane's protocol (`agent_release_incompatible`), and with
  `CAPABILITY_UNAVAILABLE` (`agent_update_by_hand`) when the node does not
  offer the three `agent.update.*` capabilities. The plan binds the installed
  version, the manifest digest of the release and the clusters of the server;
  another image makes it `PLAN_STALE`. It shows both versions and the commit.
- **Domains:** `node:<nodeId>:packages`, and `config` and `backup` of every
  cluster of the server.
- **Execute:** `agent.update.status@1` must name the planned version for agent
  and helper and no open update, then one `agent.update.start@1`. From there
  the worker **follows** the host's record, not the answer to the start: it
  reads `agent.update.status@1` again and again, first after 5 seconds, later
  every 30. A read that finds the update `watching`, with agent and helper at
  the new version, is answered with `agent.update.confirm@1`; a confirmation
  that got lost is sent again. The confirmation is not admitted a second time:
  the effect was admitted where the start job was created, and refusing to
  confirm would only return a version that works.
- **Outcomes:** `confirmed` is `applied`. `returned` and `abandoned` are
  `not_applied` with `NODE_AGENT_UPDATE_NOT_KEPT` and the host's reason.
  A host that did not begin the update (a run is active, no room, a
  release that does not fit, an interrupted download) is `not_applied` with `NODE_CAPABILITY_FAILED`,
  reason `agent_update_refused`. `return_failed` is `unknown`
  (`agent_return_failed`) until agent and helper answer with one version that
  is not the new one; then it is `not_applied` like `returned`. An operation
  that stays open shows the reason of the latest look. 30 minutes
  after the start without an end are `unknown` (`agent_update_open` when the
  node answered, otherwise why it did not).
- **Verify:** a separate `agent.update.status@1` names this update as
  `confirmed` and the new version for agent and helper.
- **Reconcile:** the host's record first, so that a successor of a lost worker
  still confirms within the host's 15 minutes. Only when the record does not
  know the update is the start job settled (§9.4) and the record read once
  more; still unknown to it, nothing was applied. A start is never sent twice.
  The 30 minutes count from the start job, whoever follows it: a later
  reconciliation of an update that is still open looks once.

The worker runs one operation at a time, so an update holds the others until
it ends: a few minutes when it goes well, about a quarter of an hour when the
host has to return, and up to about 40 minutes when the node falls silent after
the start (30 minutes and the last read job, 5 minutes each, on both sides).
Each automatic reconciliation of a silent node then costs one read job more. A start the root helper refused is reported after the
settle time of 240 seconds, because the agent's statement alone does not prove
that nothing began.

A heartbeat is missing only while the agent restarts, for seconds, so a good
update and a quick return leave the node `active`. When the new version never
connects, the node is offline until the host has returned by itself; an alert
about it during that quarter of an hour is true and needs no hand.
