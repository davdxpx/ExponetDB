# Node enrollment, identity and certificates

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 5 |
| Read before | [`architecture.md`](./architecture.md), [`security.md`](./security.md) |

## 1. Identity

**[DECIDED]**

- A node's identity is its **node id** (`nod_…`) bound to **key pairs generated
  on the host** during enrollment. No private key ever leaves the host.
  **[DECIDED]** (OD-23, 2026-10-07, [ADR-0024 §2](../01-architecture/adr/0024-node-trust-model.md#2-node-keys-are-bound-through-the-token-results-are-signed-od-23-b))
  Besides the TLS key (renewed every 48 h) the host holds two long-term keys:
  the **node signing key** (Ed25519; signs results and renewals) and the
  **node encryption key** (X25519; recipient of sealed values). Both are
  bound to the node through the token (§3) and verified by the worker.
- The control plane issues **short-lived X.509 client certificates** for that key
  from an ExponetDB-internal CA:
  - subject: `CN=nod_…`;
  - SAN URI: `urn:exponet:exponetdb:node:<installationId>:nod_…`
    (installation-scoped since OD-23; a SPIFFE-style
    `spiffe://exponet.cloud/exponetdb/node/nod_…` can be adopted when an
    Exponet-wide workload identity system exists);
  - lifetime **72 hours**, renewed at two thirds of the lifetime;
  - key type **Ed25519** (OD-23: Go and Node.js both support it in TLS 1.3);
  - issued from a public key plus a proof-of-possession signature (§3), never
    from a PKCS#10 CSR: the host proposes no name, extension or CA bit.
- The gateway authorizes by **certificate identity plus the node record**, not by
  IP address. A valid certificate of a node in state `revoked` or
  `decommissioned` is rejected (no reliance on CRL/OCSP: the node table is the
  revocation list, checked on every connection and every request).

Why short-lived (72 h) instead of a year: revocation without CRL infrastructure
and a small damage window for a stolen key. Why not 24 h (smallstep's default):
a database host that loses connectivity for a long weekend should still be able
to reconnect; 72 h with renewal at 48 h covers that. A node whose certificate
expired re-enrolls with a new token (human action), deliberately.

## 2. CA structure

**[DECIDED]**

```
ExponetDB Agent Root CA (offline: created at bootstrap, key exported to the owner's offline storage, then deleted from the server)
   └── Agent Issuing CA (online: key encrypted in the Control Store secret store, loaded by the gateway for issuance)
          └── node client certificates (72 h)
   └── Gateway server certificate CA (same root; the gateway mints its own TLS server certificate from it in memory, 72 h, again daily)
```

- The agent trusts **only** the ExponetDB root (pinned at enrollment via the
  token, §3) for the gateway's server certificate; not the public Web PKI.
- **[DECIDED]** (OD-23) All agent PKI keys are Ed25519. The issuing CA's
  certificate allows only `clientAuth`, the gateway server CA's only
  `serverAuth`; a certificate from the gateway-held issuing CA therefore never
  verifies as a gateway server certificate. The gateway records each node's
  current certificate and refuses a different one for the same node, except
  the one the last renewal replaced, until the renewed one is first
  presented (§4).
- The PostgreSQL server CA (OD-17) is a separate key pair held by the worker,
  never by the gateway.
- The issuing CA can be rotated by issuing a new intermediate from the offline
  root (operator ceremony, documented in [`../12-operations/bootstrap.md`](../12-operations/bootstrap.md));
  agents receive the new chain through renewal responses.
- Root compromise recovery: new root, re-enroll all nodes (documented runbook).
  With one node in V1 this is acceptable.

## 3. Enrollment flow

```
admin (Web App/CLI)                  control plane                         host (operator shell)
  │ create server srv_… ─────────────▶│                                      │
  │ create enrollment token ─────────▶│ token = {id, secret, server, gateway,│
  │◀── token string (shown once) ─────│   root CA fingerprint, expires 30 min}│
  │                                   │                                      │
  │  operator installs package, runs: exponetdb-node enroll --token-file -   │
  │                                   │◀──── TLS to gateway (verifies server cert against pinned root fingerprint)
  │                                   │◀──── public keys (TLS, node signing, node encryption) + proofs + host facts
  │                                   │ gateway: redeem key matches (once), proofs of possession valid, create nod_…,
  │                                   │ issue 72 h certificate, mark token used, audit node.enrolled
  │                                   │────▶ certificate chain + node id + job-signing public keys
  │                                   │      (agent: keys must hash to the token's fingerprints, else abort)
  │                                   │ worker: bind proof valid → node keys "bound"; only then jobs and sealed values
  │                                   │◀──── hello over mTLS (first heartbeat)
  │ node shows "active"; clusters discovered → admin confirms each cluster   │
```

**[DECIDED]** (Wave 5 Phase 2) The agent reads the token from a file or from
standard input (`exponetdb-node enroll --token-file PATH|-`), never from its
command line, where other local users could read it while it is valid. A
host that is already enrolled refuses to enroll again: a re-installed host
is a new node, and its old state is removed first.

**[DECIDED]** (Wave 5 Phase 2, `agent/node/internal/enroll`, `internal/transport`)
On the enrollment connection the gateway presents its certificate chain up
to and including the root; the agent picks the root out of it by the
token's fingerprint and verifies the server certificate against that root
for the token's server name and `serverAuth`. Every connection is TLS 1.3
with ALPN `h2`; a gateway that does not agree to HTTP/2 is refused inside
the handshake, before any request is sent. The agent keeps the root it
pinned and verifies every later connection against it alone. It accepts
the issued certificate only if it carries the agent's own TLS key, has
`CN` and SAN URI of this node and installation, and verifies against the
pinned root with `clientAuth` through every intermediate.

**[DECIDED]** (maturation DBX, UXT-2 F2) Preconditions on the Control
Plane side, in this order: the agent PKI exists (`exponetdb node-pki init`,
once per installation; without it the `node.enroll` operation fails with
`PRECONDITION_FAILED`, `errorReason: node_pki_not_initialized` and the
remediation, [error-model.md §4.2](../02-control-plane/error-model.md#42-installation-preconditions-of-precondition_failed-maturation-dbx-2026-12-05)),
the gateway listens (`EXPONETDB_GATEWAY_LISTEN`) at the address given to
`node-pki init`, the server record is active and has no live node. A token
exists only after the operation succeeded; the Web App's server and nodes
pages read the caller's own tokens (`GET /enrollment-tokens`, REV-DBX P3-4:
only tokens whose reveal belongs to the caller, with the server's
`revealUntil`) and offer "Reveal token" only for one the server lists as
revealable, until that time, saying that only the applier can reveal it; a
token revealed elsewhere shows as revealed, a used or expired one says so,
and a succeeded enrollment without a token of the caller says another
person applied it. A failed enrollment
shows its error code, its reason in words and a link to the operation; a
running one says it runs; a refused reveal (`NOT_FOUND`, which says nothing
about tokens of others) is explained as "revealed already, window over, or
applied by another person". The local lab (`exponetdb dev up`) initializes the PKI and opens
the gateway listener, so enrollment can be exercised end to end there.

**[DECIDED]** Token properties:

- single use, 30-minute lifetime, bound to one server record;
- carries the gateway address and the **SHA-256 fingerprint of the ExponetDB
  root CA**, so the agent can verify the gateway on first contact without
  trust-on-first-use, and **[DECIDED]** (OD-23) the fingerprints of the
  current job-signing keys, so the agent never trusts a job key the gateway
  alone vouches for; format and proofs in [`protocol.md` §7.3, §7.4](./protocol.md#73-enrollment-token-exdbt1).
  **[DECIDED]** (Wave 5 correction F8) The gateway's keys must be exactly
  the token's anchors: every anchor once, none twice, none the token does
  not name; a response that covers only some anchors is refused like a
  wrong key, before anything is stored. The Control Plane records the
  anchors as the node's trust, so a node that silently kept a part would be
  cut off when another anchored key is activated;
- the token string is shown once to the human who created it and stored only as
  a hash; it is never sent through MCP.
- Enrollment requires `registry.manage` and re-authentication; for prod-tier
  servers (servers that will host prod targets) an approval is not required
  because enrollment alone grants nothing: clusters must still be confirmed, and
  every capability job is planned and authorized separately.

## 4. Renewal and rotation

- At two thirds of the certificate lifetime, the agent sends `renew` over its
  current mTLS session with a new TLS public key, its proof of possession and
  a signature by the node signing key ([`protocol.md` §7.4](./protocol.md#74-enrollment-and-renewal-proofs));
  a new key pair each time, swapped atomically with the certificate.
- The gateway issues the new certificate if the node is `active` or `degraded`.
- **[DECIDED]** (Wave 5 review) A crash between the renewal and the agent
  storing its new certificate must not lock the node out. The gateway keeps
  the replaced certificate as `previous_certificate` and accepts it until the
  renewed one is first presented, which retires it; a renewal from that
  previous certificate (the agent lost the one it was issued) replaces the
  lost one, which is never accepted again. The agent stores the new
  certificate before it uses it and then sends every request over a new
  connection, so the renewed certificate is presented at once (an HTTP/2
  connection with a request in flight never becomes idle).
- **[DECIDED]** (2026-12-23) Renewals are spaced, measured in the host's
  monotonic time. After a renewal the agent rests one hour (less when the
  new certificate has under three hours left), whatever its clock says: with a clock two days ahead every new certificate would count
  as due again, and each renewal is a write and an audit event. After a
  failed one, also when the new certificate could not be stored, it goes on
  with the old certificate and tries again after 1 minute, then after 2, 4, 8 and at most
  10 minutes.
- If renewal fails repeatedly, the node becomes `degraded` with
  `certificate_expiring` and a finding; at expiry it is `offline`.

## 5. Revocation and decommissioning

- `node.revoke` (plan, `high`, re-authentication): node state `revoked`; the
  gateway refuses each of its requests from then on (an open session ends
  at its next request, within one heartbeat interval); waiting jobs are
  canceled; a running job can no longer be reported and turns
  `outcome_unknown` at the end of its lease; effects that already happened
  are reconciled, never assumed undone; audit. A revoked node no longer
  holds the server's node slot (I-6 counts only non-terminal nodes), so the
  server can enroll a new node.
- `node.decommission`: the same for a node that is retired on purpose; the
  agent is then taken off the host
  ([node-runbook.md §2.3](../12-operations/node-runbook.md#23-taking-the-agent-off)).
- Re-installing a host creates a **new** node id; the old node remains in history.

## 6. Edge cases

| Case | Handling |
|---|---|
| Token stolen before use | It works only from a host that can reach the private gateway, only for that server record, only within 30 min; the admin sees the enrollment and the reported host facts (hostname, machine-id hash, OS) and must confirm clusters before anything happens. A suspicious enrollment is revoked. |
| Two enrollments for the same server | The second is refused while a non-terminal node exists (I-6). |
| Host cloned from an image with an enrolled agent, or restored from an older one | Until the next renewal the copies share one node: one long poll per node at a time. The first copy that renews keeps the node; the other holds a replaced certificate, is refused and noticed: §6.1. |
| Clock wrong on host | TLS fails or jobs are refused (skew); the agent reports skew in `hello`. |
| Gateway address changes (move to `exponet-01`) | A signed `config.update` job delivers the new address and the root fingerprint (unchanged) before the old gateway stops. The agent supports it; the Control Plane does not send it in Wave 5, since the gateway's certificate must name the old and the new name while nodes move. **[OPEN: OD-27]** |

### 6.1 One identity on two hosts

**[DECIDED]** (2026-12-24) A certificate counts as retired once its successor
was **used**, and the Control Plane keeps its hash
(`node_identity.retired_certificates`). When a retired certificate is
presented more than five minutes later, somebody still holds the old state of
the agent: a copy of its host, or the host itself after it was restored from an
older image. The two cannot be told apart, so this is a **warning and changes
nothing about who is served**:

- the request is refused as before (`NODE_CERTIFICATE_REFUSED`), and the agent
  with the current certificate stays served;
- `node.duplicate_identity` is audited once per node, the gateway logs
  `gateway.node_identity.duplicated`, the node carries
  `duplicateIdentitySeenAt` (Web App, CLI and REST; not MCP, which offers no node change), and the gateway in the
  installation health reads `degraded` with `node_identity_duplicated`;
- it ends when the node is revoked or decommissioned; what to do is in the
  [node runbook §13](../12-operations/node-runbook.md#13-an-identity-seen-twice).

A single agent does not cause it:

| Case | Why not |
|---|---|
| The answer to a renewal is lost, or the agent crashes before it stored the new certificate | the successor was never used, so the old certificate is not retired and is still served, however late it comes back (§4) |
| Requests of before the renewal are still under way | five minutes of grace; a long poll lasts at most 25 seconds |
| The Control Store is restored from a backup | the agent holds a certificate newer than the backup knows, never a retired one. It is refused, as before this change, and enrolls again |
| An agent of an older release (0.9.0) | it stores a new certificate before it uses it too; nothing in the protocol changed |

Limits: two copies are noticed at the first renewal after the copy was made, so
up to 48 hours later, and only while the replaced certificate has not expired;
after that TLS refuses it before the gateway sees it. If both copies renew from
the same certificate before either uses its new one, the losing copy is refused
without a warning. An earlier signal would need the agent to report which
installation it is.
