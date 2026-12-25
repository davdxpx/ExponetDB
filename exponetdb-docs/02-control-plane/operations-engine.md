# Operations Engine

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; Wave 2 skeleton (§11) accepted with G2 on 2026-10-05; plans and operations from MCP (§12) added on 2026-10-13, G7 not yet accepted ([G7 record](../14-roadmap/gates/7.md)) |
| Applies to | Wave 2 (framework), every later wave that adds an operation kind |
| Read before | [`../00-product/constitution.md`](../00-product/constitution.md) Part II, [`policy-engine.md`](./policy-engine.md), [`error-model.md`](./error-model.md) |
| Decision | [ADR-0011](../01-architecture/adr/0011-plan-apply-operations-engine.md) |

The Operations Engine is the single path through which every consequential
mutation happens, whichever interface requested it. It implements
Inspect → Plan → Validate → Authorize → Apply → Verify → Audit
([C-6](../00-product/constitution.md#c-6-consequential-mutations-follow-inspect-plan-validate-authorize-apply-verify-audit)).

**[DECIDED]** There is one engine with pluggable *operation kinds*, not one
plan/apply implementation per domain. Migrations, configuration changes, TLS
rotation, restores, restarts, package updates, terminations, credential
rotations and registry changes are all operation kinds. Reason: plan binding,
staleness, idempotency, approvals, break-glass, leases, reconciliation and audit
are the same problem every time; implementing them once is the only way they
stay correct.

## 1. Action classification

Every action exposed by any interface is registered in the contracts with one of
these classes. The class is a property of the action kind, not of the caller.

| Class | Meaning | Mechanism | Examples |
|---|---|---|---|
| `read` | No state change in any managed system | none (authorization + audit of sensitive reads only) | list targets, inspect schema, list locks, read migration status |
| `low` | Small, reversible or self-limiting effect on one object | **inline plan**: request carries precondition tokens; authorized, executed, verified, audited in one call | cancel one query, trigger a health re-sample, re-run verification |
| `standard` | Changes structure, configuration or availability of one target or cluster | **stored plan**, then apply | migration on a non-production target, `postgres.config.apply` reload-only, backup run |
| `high` | Production-tier structural change, restart, credential rotation, terminate backend on production | stored plan; policy may require approval and re-authentication | migration on production, restart, TLS rotation, terminate on production |
| `critical` | Replaces or destroys data or identity | stored plan, approval, re-authentication; human actor only in V1 | restore execute (recovery), target decommission, `down.sql` on production when the rollback is `lossy` or `unsafe`, placement move |

The registry of action kinds is code in `packages/contracts` (names, class, input
schema, required permission, scope per tier, exclusivity domain). A contract test
fails if an interface exposes a mutating handler that is not registered.

## 2. Operation kinds

**[DECIDED]** An operation kind is a module that provides:

```ts
interface OperationKind<Input, PlanContent, Result> {
  kind: string                     // "migration.apply", "postgres.config.apply"
  version: number                  // bumped when plan content shape changes
  actionClass: "low" | "standard" | "high" | "critical"
  subject(input): SubjectRef       // target | cluster | node | server | registry
  permission: Permission           // e.g. "migrations.apply"
  scope(tier): OAuthScope          // e.g. "migrations.apply:prod"
  exclusivity: ExclusivityDomain[] // see §7

  inspect(ctx, input): Promise<InspectedState>
  plan(ctx, input, state): Promise<PlanDraft<PlanContent>>   // content + analysis + bindings
  bindings(plan): BindingCheck[]   // re-validated at apply time and under lock
  execute(ctx, plan, op): Promise<ExecutionOutcome>          // may dispatch node jobs
  verify(ctx, plan, op): Promise<VerificationOutcome>
  reconcile(ctx, plan, op): Promise<ReconciliationOutcome>   // when outcome is unknown
}
```

Initial kinds (owning wave in brackets):

| Kind | Class | Wave |
|---|---|---|
| `target.register`, `target.suspend`, `target.resume`, `target.decommission` | standard / critical | 4 |
| `target.identity.stamp` (Wave 4: a step of `target.register`, no plan of its own) | standard | 4 |
| `registry.product.create`, `registry.environment.create`, `registry.project.create`, `registry.server.create`, `registry.cluster.register`, `registry.cluster.confirm`, `registry.database.register` | standard | 4 |
| `registry.environment.update`, `registry.project.update` | standard / high | 4 |
| `registry.endpoint.add`, `registry.endpoint.retire` | standard / high (derived tier of the cluster) | 4 |
| `registry.credential.submit` (inline: encrypted and recorded pending by `serve`; the worker's verification activates it) | low | 4 |
| `credential.rotate` | high | 4/5 |
| `migration.apply` (one or more bundles in DAG order) | standard / high | 6 |
| `migration.verify` (re-run verification only) | low | 6 |
| `migration.rollback` (execute `down.sql`) | high / critical | 6 |
| `migration.baseline` (legacy import) | high | 6 |
| `migration.import.replay` (replay legacy files on an explicit, empty scratch target and write the import report) | standard | 6 |
| `connections.cancel` | low | 9 |
| `connections.terminate` | standard / high | 9 |
| `postgres.config.apply`, `postgres.reload`, `postgres.restart` | standard / high | 5 |
| `postgres.tls.rotate` | high | 5 |
| `postgres.roles.apply`, `postgres.extensions.apply`, `postgres.hba.apply` | high | 5 |
| `postgres.roles.verifier.set` (a consumer role's SCRAM verifier, submitted write-only and sealed, set through one `set_password` step of the node; **[OBSERVED]** `packages/nodes/src/capability-kinds.ts` `RoleVerifierSetKind`, [`../03-database-model/credentials-and-roles.md` §4.1](../03-database-model/credentials-and-roles.md#41-role-verifiers-wave-8-owner-decision-s3)) | high | 8 |
| `packages.apply_update` | high | after 9 (Wave 5 ships audit and planning only) |
| `backup.run`, `backup.verify` | standard / low | 9 |
| `restore.execute` | standard (drill into scratch) / high (clone into a new nonprod target) / critical (recovery, unmasked production clone) | 9 |
| `node.enroll`, `node.revoke` | high | 5 |
| `access.*` (role bindings, clients, keys) | standard / high | 3 |
| `ledger.initialize` (part of `target.register`) | standard / high | 4 |
| `ledger.reconcile` (adopt the target's ledger as the truth after a restore or a hand change; built by the test campaign fixes, TC-007) | high | 6 |
| `migration.resume` (continue or clean up an incomplete non-transactional bundle) | high | 6 |
| `migration.give_up` (end an incomplete non-transactional bundle without completing it: what finished stays, only an INVALID index it left is dropped) | high | 6 |
| `migration.rebaseline` (legacy import correction) | high | 6 |
| `drift.accept` (adopt the target's current schema as its baseline; resolves the covered drift findings `accepted`; no DDL) | standard / high | 8 |
| `operation.force_release` (release a lock domain held by a lost worker) | high | 6 |
| `node.decommission` | high | 5 |
| `node.agent.update` (the agent of one node to the signed release of the Control Plane's image; [`../07-node-agent/control-plane.md` §9.10](../07-node-agent/control-plane.md#910-updating-the-agent-nodeagentupdate)) | high | 5 |
| `node.config.update` (job-signing key rotation through the node's `config.update@1`; the gateway address is OD-27) | high | 5 |
| `node.inspect` (one read or plan capability through a node; its node-signed result becomes an observation, [`../07-node-agent/control-plane.md` §9.2](../07-node-agent/control-plane.md#92-observations-nodeinspect)) | low | 5 |

**[DECIDED]** (Wave 8, order §9 endpoint 3; `packages/diagnostics/src/drift-accept.ts`)
`drift.accept`: planned by `drift.accept.plan` (`POST /findings/{finding}/accept`,
`schema.manage`, a person through the Web App or the CLI only) from an open
drift finding; class `standard` on nonprod and `high` on prod; exclusivity
domain `target.schema` (no migration records a baseline at the same time).
Its content is the target id, the named finding, the generation, the
project's managed scope, the `fp1` fingerprint of the complete snapshot it
will record, the open drift findings it covers (all of the target's) and the
person's reason (required for critical or security-relevant drift); its
`expectedState` the generation, the current baseline and its fingerprint,
the schema fingerprint and the number of covered findings. Kind-specific
bindings, checked live at acceptance and under the locks (`PLAN_STALE`):
`schemaFingerprint` (a live complete snapshot with the plan's scope),
`baseline`, `findings` (a drift finding opened since planning), `scope`,
`generation`, `target`. Execution writes only the Control Store, in one
transaction: the snapshot (purpose `drift_accept`), the baseline (reason
`drift_accept`), the covered findings resolved `accepted` and the kind's
`drift.accept` audit event (ids, counts, fingerprints and the reason, never
catalog text), besides the engine's own operation events. Verification
re-reads the baseline, the target's live fingerprint and the findings;
reconciliation reads the operation's baseline row. Production plans need
`drift.accept-prod`; the worker's dispatch admission re-checks the policy,
the approvals and the planner's authority before it starts
([`../03-database-model/drift-detection.md` §5](../03-database-model/drift-detection.md#5-resolutions)).

**[DECIDED]** (pre-G1, 2026-10-05) `operation.force_release` needs its own
permission and scope, `operations.recover`: human only, never MCP-grantable or
service-account-grantable, Web App or first-party CLI with a human session and
re-authentication. It acts at the tier of the operation that owns the lock (the
tier of that operation's plan), so releasing a production lock is a production
action ([`../08-auth-and-security/authorization.md`](../08-auth-and-security/authorization.md#2-permissions)).

**[DECIDED]** (Wave 3A, `packages/auth/src/access/operations.ts`.) The access
kinds of Wave 3A, each a stored plan with exact content, an analysis
(before and after, granted permissions, owner impact, escalation), the
policy decision with the `access` fact, application by its human actor
(Web App or CLI, 5-minute re-authentication), execution by the worker,
verification and audit:

| Kind | Class | Content | Verification | Reconciliation |
|---|---|---|---|---|
| `access.role_binding.create` | high (any binding may cover production until the registry can tell) | identity, role, scope, the new binding id | the binding is active and carries the operation id | a binding with this operation id exists |
| `access.role_binding.delete` | high | binding id | revoked by this operation | a binding revoked by this operation exists |
| `access.policy_settings.update` | high | rule, parameters, next revision (installation scope in Wave 3A) | the revision exists with this operation id | the same |
| `access.identity.enable` | standard | identity | the identity is active | the operation's step event |
| `access.identity.erase` | critical | identity | erased, no factors, bindings or live sessions | the identity is erased |

Serve plans and accepts; only the worker writes role bindings, policy
settings and these identity transitions (Control Store grants). A
refusal of a Control Store guard during execution (the last-owner
invariant) means nothing was applied: the operation fails with
`not_applied`. Invitations, disabling and credential changes are inline
plans (C-6): current state, a precondition, re-authentication, the exact
mutation and its audit in one transaction.

## 3. Plans

### 3.1 Content

**[DECIDED]** A plan is a row in the Control Store plus a canonical JSON body. It
contains everything needed to decide and everything that will be executed:

```yaml
id: pln_01JB…
kind: migration.apply
kindVersion: 1
createdAt: 2026-10-04T12:00:00Z
expiresAt: 2026-10-04T12:15:00Z          # server clock, see §3.3
actor:   { identityId: idn_…, kind: human|service, via: web|rest|mcp|cli }
client:  { clientId: cli_…, grantId: grt_… | sessionId: ses_… }
subject: { targetId: tgt_…, targetPath: reosa/platform/production, generation: 3, tier: prod }
content:                                   # what will be executed, exact bytes
  …                                        # kind-specific, e.g. bundles with SQL
contentChecksum: sha256:…
expectedState:                             # bindings to live state
  schemaFingerprint: fp1:17:…
  ledgerStateHash: sha256:ls1:…
  clusterSystemIdentifier: "7291…"
  pgVersionNum: 170006
analysis: { … }                            # kind-specific, e.g. compatibility, locks
evidence: [ { evidenceId: evd_…, kind: staging_verified, … } ]
policy:
  decision: allow | require | deny        # PolicyDecision, see policy-engine.md §3
  rules: [ { id: "migration.staging-evidence", result: pass, … }, … ]
  policyVersion: sha256:…                  # hash of rule code version + effective config
  requirements:                            # empty unless decision = require
    - { kind: approval, count: 1, permission: plans.approve }
    - { kind: reauth, withinSeconds: 300 }
    - { kind: backup, newerThan: "PT24H", verified: true }
planHash: sha256:…                         # hash of everything above (canonical JSON)
state: active
```

`planHash` is shown to humans (shortened) in approvals and returned to agents,
so that "the plan I reviewed" and "the plan that ran" are provably the same.

**[OBSERVED]** (2026-10-13, `packages/operations/src/plans.ts`) The plans the
engine stores bind the actor as `{kind, identityId}` and the client as
`{kind, clientId}` (the client kind as recorded, see
[`audit.md` §1](./audit.md#1-event-shape), and the registered OAuth client,
`null` when there is none). The grant a
delegated caller acted through is **not** part of the plan body or its hash;
it is named in the audit events (`client.grantId`, §12). The sketch above
shows the members, not their final fields.

**[DECIDED]** Plan-hash construction (Wave 1 clarification; implemented in
`packages/kernel`, independently in the Go conformance implementation, and
pinned by golden vectors):

- The hashed object `B` has exactly the binding members listed above `planHash`:
  `id`, `kind`, `kindVersion`, `createdAt`, `expiresAt`, `actor`, `client`,
  `subject`, `content`, `contentChecksum`, `policy` (always present) and
  `expectedState`, `analysis`, `evidence` (present when the kind or the plan
  uses them). `planHash` itself and `state` are never part of `B`; neither are
  lifecycle, display or approval fields of the plan row.
- `planHash = "sha256:" + lowercase hex(SHA-256(UTF-8(JCS(B))))` with JCS as in
  RFC 8785.
- The function refuses an object with any other top-level member
  (`unknown_member`), a missing required member (`missing_member`) or an `id`
  that is not a canonical `pln_` id (`invalid_plan_id`), checked in this order,
  so a new binding field cannot silently stay outside the hash: adding one is a
  contract change.
- The construction itself is not versioned in the value; changing it would need
  a new prefix through an ADR. Plan *content* changes are versioned by
  `kindVersion`.

### 3.2 Bindings

**[DECIDED]** At apply time, and again under the exclusivity lock right before
execution, every binding is checked. A failing binding produces `PLAN_STALE`
with `details.changedBindings[]`, for example:

```json
{ "code": "PLAN_STALE",
  "message": "The plan no longer matches the target. Create a new plan.",
  "details": { "planId": "pln_…",
               "changedBindings": [
                 { "binding": "schemaFingerprint", "expected": "fp1:17:ab…", "actual": "fp1:17:9c…" },
                 { "binding": "ledgerStateHash", "expected": "…", "actual": "…",
                   "hint": "Migration 01JB… was applied at 12:07 by idn_…" } ] } }
```

**[DECIDED]** (2026-12-22) A binding that **could not be read** is not a
changed one. When nothing is known to have changed and the target did not
answer, the refusal names the cause: `TARGET_UNAVAILABLE` (also for a read
that ran out of its time), `TARGET_TLS_FAILED`, `TARGET_CREDENTIAL_INVALID`,
or `STAGING_EVIDENCE_UNREACHABLE` for the evidence target. At acceptance the
plan stays `active`, as it does past the check's deadline; at dispatch the
operation ends `failed` / `not_started` with that code and its plan stays
consumed. Nothing runs either way. Any other failure of the check (another
database behind the address, an error of ExponetDB itself) stays
`PLAN_STALE` with the error's code as the binding's `actual`, never a guessed
cause (`unreadBinding`, `packages/operations/src/errors.ts`).

Generic bindings checked for every kind:

| Binding | Fails when |
|---|---|
| `expiry` | server time > `expiresAt` (code `PLAN_EXPIRED`, a specialization of stale) |
| `state` | plan not `active` (consumed, withdrawn, invalidated) → `PLAN_ALREADY_USED` or `PLAN_STALE` |
| `actor` | caller identity ≠ plan actor |
| `client` | caller OAuth client ≠ plan client (or session-based plan applied with a token, and vice versa) |
| `authorization` | identity lost the permission, token lost the scope, grant revoked, target removed from grant |
| `subject` | target generation changed, target suspended/decommissioned, cluster `system_identifier` changed |
| `policy` | re-evaluated decision is stricter than the planned one, or policy version changed and the result differs |
| `content` | stored content no longer hashes to `contentChecksum` (storage corruption or tampering) |

Kind-specific bindings (examples): schema fingerprint and ledger state hash for
migrations; current configuration version and PostgreSQL version for config
changes; certificate fingerprint for TLS rotation; backup id and repository
state for restore; `pid` + `backend_start` for terminate.

**[DECIDED]** A stale plan is never refreshed, partially applied or
reinterpreted ([C-7](../00-product/constitution.md#c-7-plans-are-immutable-short-lived-single-use-and-bound)).

### 3.3 Expiry

**[DECIDED]** Default plan lifetimes, configurable per policy only downward
(stricter), with an absolute maximum:

| Class | Default | Maximum | Reason |
|---|---|---|---|
| low | 5 min | 15 min | **[DECIDED]** (Wave 5 Phase 5) an inline plan that is stored, such as `node.inspect`, is accepted in the request that makes it; the lifetime only bounds the window between the two writes |
| standard | 30 min | 2 h | enough for an agent to show the plan and apply; short enough that state rarely drifts |
| high | 15 min | 1 h | narrower replay window for stolen plan ids |
| critical | 15 min | 1 h | same |

When a plan requires approval, the *apply request* may wait in
`awaiting_approval` for up to the **approval window** (default 4 h, maximum 24 h).
All live bindings are re-checked when execution actually starts, so a late
approval of a now-stale plan ends in `PLAN_STALE` without executing anything.
**[DECIDED]** (verification campaign fix VC-057, OD-64, 2026-11-02, under
the owner's delegation) The window is four hours from the apply request,
fixed (no setting yet), counted from the request or from the end of the
latest approval's cooling period. An approval after it is refused (`APPROVAL_EXPIRED`),
and the worker task `operations.approvals_expire` (every minute) cancels the
operation (`canceled`, error `APPROVAL_EXPIRED`, nothing ran), which also
frees its place in the caller's queue of at most 20 waiting approvals. The
plan's own lifetime (§3.3 above) ends at acceptance.

### 3.4 Plan states

```
active ──apply accepted──▶ consumed            (terminal)
active ──expiresAt passed──▶ expired           (terminal)
active ──binding failure detected──▶ invalidated (terminal; e.g. another migration applied)
active ──policy deny at plan time──▶ denied    (terminal, plan exists for audit)
active ──actor withdraws──▶ withdrawn          (terminal)
```

**[DECIDED]** (maturation AGT, UXT-5 N11, 2026-12-06) A read never shows an
`active` plan whose `expiresAt` has passed at the database clock: the plan view
reports it `expired` (and a `state` filter of a plan list matches it as
`expired`) even before the worker has stored the transition.

A plan is created even when the policy decision is `deny`: the caller gets the
full explanation and the denial is auditable. A denied plan can never be applied.
**[OBSERVED]** (2026-10-13, `packages/operations/src/accept.ts`) Applying one
is `PLAN_DENIED` (HTTP 403, a tool error over MCP) for the plan's own actor and
client, in the REST API, the CLI (exit 4) and MCP alike; it is never reported
as `PLAN_STALE`. Another caller gets `PLAN_BINDING_ACTOR` first.

## 4. Operations

### 4.1 State machine

**[DECIDED]**

```mermaid
stateDiagram-v2
  [*] --> awaiting_approval: apply requested, approvals missing
  [*] --> queued: apply requested, requirements met
  awaiting_approval --> queued: approvals complete
  awaiting_approval --> canceled: rejected / window elapsed / withdrawn
  queued --> running: worker acquired lease and locks, bindings re-checked
  queued --> failed: binding check under lock failed (PLAN_STALE, or why the target could not be read), nothing executed
  queued --> canceled: cancel requested
  running --> verifying: execution finished, outcome known
  running --> failed: execution failed, outcome known (rolled back or not started)
  running --> needs_reconciliation: outcome unknown (connection lost after COMMIT sent, agent lost)
  needs_reconciliation --> verifying: reconciliation shows applied
  needs_reconciliation --> failed: reconciliation shows not applied
  needs_reconciliation --> needs_attention: reconciliation inconclusive
  verifying --> succeeded: verification passed
  verifying --> verification_failed: verification failed or partial
  verifying --> needs_attention: verification could not run (timeout, target unreachable)
  needs_attention --> verifying: operator retries verification
  needs_attention --> verification_failed: a recovery plan that names it supersedes it, or a force release
  needs_attention --> failed: a force release of a change found not applied
  succeeded --> [*]
  failed --> [*]
  verification_failed --> [*]
  canceled --> [*]
```

Two outcome fields are recorded separately from the state
([C-13](../00-product/constitution.md#c-13-applied-is-not-verified)):

| Field | Values |
|---|---|
| `applyOutcome` | `not_started`, `applied`, `not_applied` (rolled back or refused), `partially_applied` (non-transactional work stopped mid-way), `unknown` |
| `verificationOutcome` | `not_applicable`, `pending`, `passed`, `failed`, `partial`, `error` |

`verification_failed` and `needs_attention` are terminal or semi-terminal states
that **never** trigger re-execution
([C-16](../00-product/constitution.md#c-16-failures-never-trigger-automatic-re-execution-or-rollback)).
From `verification_failed`, the only follow-ups are: a new `migration.verify`
(after fixing a broken `verify.sql`, see
[`../04-migrations/verification.md`](../04-migrations/verification.md#retrying-verification)),
a forward-fix plan, or a rollback plan.

**[DECIDED]** Wave 6: `needs_attention` keeps the operation's exclusivity
domains and is never claimed by itself, except with an unknown apply outcome (§4.2). When its change was applied and its
verification errored or never finished, an operator asks to verify again
(`operation.retry_verification`, `POST /operations/{id}/retry-verification`):
serve records the request (it may not move a started operation, `EXO02`);
the worker claims the operation, starts the request once and makes the
`needs_attention` to `verifying` transition under its lease; the kind
re-runs only its verification. Kinds: `migration.apply` and
`migration.resume`, and since the follow-up 3 review (2026-10-24)
`migration.baseline` and `migration.verify`, whose retry re-runs the whole
read-only run ([`verification.md`](../04-migrations/verification.md#retrying-verification)),
and since 2026-12-22 `backup.run`: the finished run is observed and looked up
in the engine's list again, no second backup starts. Since 2026-12-23 also
`migration.give_up`, whose verification only reads the target, and
`node.agent.update`, which only reads the node's statement again.
**[DECIDED]** (test campaign TC-005, MIG-01; [OD-58](../00-product/open-decisions.md#od-58-how-an-operation-in-needs_attention-is-closed))
An operation in `needs_attention` is closed by the recovery plan that names
it. `migration.resume` and `migration.give_up` name the operation that ran last
for the bundle (their binding already holds it); `migration.verify` names the operation in
`needs_attention` that holds the target's schema domain and concerns the
migration, in the plan's content (`supersedes`), so the person who accepts
the plan sees which operation it closes. When the recovery starts, in the
transaction that takes its domains and before it takes them, the worker moves
each named operation that is still in `needs_attention` and holds one of those
domains to `verification_failed` (the one new edge, listed by
`operations.recovery_transition_allowed`; `operations.transition_allowed`
keeps its fifteen pairs). Its locks go with the transition, the audit event
`operation.state_changed` records it, and the operation event carries
`supersededBy` and the outcomes it had; a verification outcome of `error` or
`pending` becomes `failed`, and an apply outcome of `unknown` becomes
`partially_applied`, the only finished state that admits work stopped
part-way. **[DECIDED]** (verification campaign fix VC-044, 2026-11-02) The
close holds only if the recovery itself starts: it runs under a savepoint
together with the recovery's locks, its bindings and its admission, and a
refusal (`PLAN_STALE`, `GRANT_REVOKED`) or a wait for another domain rolls
it back, so the named operation keeps `needs_attention` and its lock. An operation that is not in `needs_attention`, holds none of the
recovery's domains, or is not a valid id is left alone. Nothing is
re-executed (C-16), and a plan whose named operation is no longer in
`needs_attention` is stale (`PLAN_STALE`, binding `operation`). The retry
(`operation.retry_verification`) stays for an applied change whose
verification only needs another run. **[DECIDED]** (verification campaign
fix VC-006, VC-055, VC-007, 2026-11-02, under the owner's delegation)
`operation.force_release` closes an operation in `needs_attention` of any
kind, for which no retry and no recovery plan exists, or whose outcome
stayed `unknown`. It is a `high` planned operation at the tier of the
operation it names (the definition decided before G1): a person with
`operations.recover` plans it (`POST /operations/{id}/force-release`, CLI
`operation force-release`, Web App "Release operation"), stating what
happened to the change (`applied`, `not_applied`, `unknown`) and why, and
applies it through `plan.apply` with a fresh re-authentication (the CLI's
step-up covers it). The plan takes the domains the operation holds and names
it (`supersedes`), so the worker closes it in the transaction that takes
them, as a recovery plan does (and with VC-044's savepoint), running nothing
of it again: a change the person found not applied, where the engine itself
did not know, ends `failed` / `not_applied` (the edge
`operations.release_transition_allowed`, bundle `operation-force-release`);
any other ends `verification_failed` (applied, or partly applied for an
`unknown` outcome) with a failed verification. The closing event names the
release, the stated outcome and the person. The release then verifies that
the operation is finished. Planning refuses another state
(`OPERATION_NOT_RELEASABLE`) and `not_applied` for a change the engine
recorded as applied (`VALIDATION_FAILED`); a second release plan of an
operation that was closed meanwhile is stale (`PLAN_STALE`, binding
`operation`). A production
`migration.verify` that names a stuck operation (and so closes it) needs an
approval and a fresh re-authentication (rule
`migration.verify-supersedes-production`, decision D0-01).
**[DECIDED]** (2026-12-22, R-BKP-12) A run in `backups.runs` whose operation is
over never holds back later runs. If its row is still open (its operation was
released), it ends as `lost`, with a pending drill as `aborted`: when the next
run of the cluster starts, or with the worker's findings pass. Whether an
engine still runs on the host is not decided there: the person who releases the
operation looks first. The node refuses a second backup beside an active backup
and a second restore beside an active restore, but not one beside the other. A
restore left in the middle becomes `needs_attention`, so its scratch directory
can be discarded.

### 4.2 Workers and leases

**[DECIDED]** Operations are executed by the `worker` process role. A worker
claims a queued operation with `SELECT … FOR UPDATE SKIP LOCKED` and writes a
lease (`lease_owner`, `lease_expires_at`, default 30 s, renewed every 10 s).
Each step is recorded as an `operation_event` row before and after it runs.
**[DECIDED]** (verification campaign fix VC-008, 2026-11-02) The claim
takes the oldest eligible operation; a queued operation whose last attempt
waited for a domain (`locks_waiting`) is not eligible while the operation it
waited for still holds that domain. One blocked operation therefore never
starves younger operations of other domains, and a waiter writes no event
until its blocker lets the domain go (before: two event rows per waiter
every poll).

**[DECIDED]** (verification campaign fix VC-064, 2026-11-02) A worker
claims nothing while its readiness check `schema` does not pass (a Control
Store migrated by a newer build, `schema_newer`; or one not migrated yet):
it logs `operations.claim_paused` once with the reason and
`operations.claim_resumed` when the schema is its own again. An operation
it already runs finishes.

**[DECIDED]** (verification campaign fix VC-058, VC-007, 2026-11-02; the first
wait of migrations shortened on 2026-12-22) An
operation in `needs_attention` whose apply outcome is `unknown` is claimed
again five minutes after it last changed, a `migration.apply`,
`migration.resume`, `migration.give_up` or `migration.baseline` after 30 seconds (one read of the
target's ledger settles them, after a wait of at most two minutes for the
schema lock of an old session; a look that asks a node can hold the worker
longer when the node does not answer). Its kind's read-only
`reconcile` runs again (never the change): `applied` moves it to
`verifying` and on, `not_applied` ends it `failed` / `not_applied`, and
`unknown` leaves it as it was, unleased, for the next attempt; the wait doubles with every claim
(a takeover counts too, so the first wait after a lost worker is twice as long), up to six hours. For a
migration the target's ledger decides, so a lost COMMIT reply followed by a
target restart reconciles once the target answers.

**[DECIDED]** (maturation STB-01, STB-02, STB-19, 2026-12-05) **A start that
cannot finish.** The start of a `queued` operation (the close of what it
supersedes, the locks, the kind's binding check and the dispatch admission,
then `running`) renews the lease from the claim on, and the kind's binding
check runs under a deadline with an abort signal (`DISPATCH_DEADLINE_MS`,
30 s, the same as accept's `BINDING_CHECK_DEADLINE_MS` (VC-123), so a check
that passed at acceptance is never refused at dispatch for its length alone
(REV-STAB F1); the lease does not bound it because the start renews it, the
Control Store's 60 s idle-in-transaction timeout does, because the start's
transaction is open meanwhile). A kind that reads the target for its check
stops reading when the signal aborts where it takes the signal (the
migration apply, the baseline, the rollback: their target session closes,
REV-STAB F4); the other target-reading kinds (ledger reconcile, connection
cancel and terminate, drift accept, verification revisions) do not take it
yet, so an abandoned check of theirs reads on until its own statement
timeout; it holds no Control Store transaction then. Every way a start can end without
committing, a throw, the deadline (`bindings_timeout`), a lease lost
before the transition or given up during the binding check (what a check cut
off that way reports is no finding about the target), a kind or plan the
worker cannot read, is a **failed start**: in its own transaction the worker records a `step_finished` event
of the step `start` with the failure's stable code (never a message), and
gives the lease back. A queued operation whose start failed is not claimed
again before a backoff has passed (5 s, doubled per failed start, the shape
of VC-058), so one operation that cannot start never takes every claim of a
worker and never starves another operation. After five failed starts
(`START_ATTEMPTS`) the worker ends it `failed` with `apply_outcome =
not_started`, the error code `TARGET_UNAVAILABLE` when the last failure was
the deadline and `INTERNAL` otherwise, and the detail
`start_attempts_exhausted` with the count and the last code. Nothing ran,
so nothing is re-executed or rolled back (C-12, C-16): the person plans
again. A waiting start (a held domain) is not a failure and does not count.
The worker loop counts `start_failed` in `exdb_operations_loop_total` and
logs `operations.start_failed` with the code and the count.

**[DECIDED]** (maturation STB-03, STB-04, 2026-12-05) The close of an
operation a start supersedes (a recovery plan, a verify revision,
`operation.force_release`) changes the closed operation and frees its
domains first, but its audit event is appended last in the start's
transaction, after the locks, the binding check and the admission
([`audit.md` §3](./audit.md)): the installation-wide audit chain lock is
never held while a target answers, and never taken before a domain row.

**[DECIDED]** (maturation STB-11, STB-12, STB-13, 2026-12-05) The start
compares the plan's kind version with the kind the worker runs, as accept
does: an operation queued under another version (an upgrade meanwhile) ends
`failed` / `not_started` with `PLAN_STALE` (`kindVersion`), so new code never
runs an old plan. A step's `step_finished` event is written in the
transaction of the transition that records its outcome, so a Control Store
blip between them cannot turn a known outcome into a reconciliation. A
kind's `reconcile` may answer `partially_applied` (a migration plan of which
only some migrations are in the target's ledger), so a takeover never
overstates what ran; the operation then verifies as `partially_applied`.
A migration the reconcile finds applied but not recorded gets the same
`migration.apply` audit event execute would have written (STB-14).

**[DECIDED]** (maturation STB-02, 2026-12-05) **Cancel after a lost
worker.** A person may cancel a `queued` operation whose lease has run out
(a worker crashed between its claim and its start): the guard of the
bundle `operation-expired-lease-cancel` clears that expired lease with the
cancel, so serve's column grant stays state and outcomes only. A live lease
still refuses serve, because its worker may be starting the operation: the
transition API turns exactly that guard refusal (`EXO02`, and `EXO01` "a
finished operation holds no lease") into `operation_state_changed`, answered
`409 CONFLICT` (retry once the start ended). Any other guard refusal, of this
or another table, stays `500 INTERNAL`, because it can signal a defect
(REV-STAB F3).

If a worker dies, its lease expires. Another worker takes the operation over and
**does not resume blindly**: it calls the kind's `reconcile` with the recorded
steps. For a migration, reconciliation reads the target ledger (was the ledger
row for this operation committed?) and the target's `pg_stat_activity` (is the
old session still running?). See
[`../04-migrations/failure-and-recovery.md`](../04-migrations/failure-and-recovery.md).

**[DECIDED]** (Wave 5 correction F2) **Dispatch admission.** Before a
`queued` operation starts, under its exclusivity locks and after the kind's
own bindings, the worker asks the composition whether what authorized the
operation still holds (`DriverOptions.admit`). For the node and cluster kinds
it evaluates the policy again with the tier the registry derives now and
compares the decision with the plan's (`recheckDecision`: stricter is
stale), and counts the approvals the plan requires again: an approval counts
only when it names the plan's hash, its cooling period is over, its approver
still is an active human holding `plans.approve` at a scope covering the
plan's subject, and, for a self-approval, the policy still allows one; a
rejection counts against it. A changed binding (`policy`, `approval`) fails
the operation as `PLAN_STALE` with `apply_outcome = not_started`; nothing
runs and the immutable plan is not rewritten: the person plans again. An
operation accepted before a rule existed (its decision lacks the
requirement) is stale the same way. The admission is consulted only for a
`queued` operation: one that already started is reconciled or verified,
never started again. It reuses the policy engine, the rules and the
approval evidence of acceptance; there is no second authorization engine.
(Correction review) The same admission runs again in the transaction that
creates an operation's apply job (`ExecutionContext.readmit`, next to
`leaseHeld`): an apply job starts minutes after its operation (after its
reads), and a cluster that became production, or an approval revoked, in
between ends the operation `not_applied` with `PLAN_STALE` before the job
exists. A kind that prepares what the apply job carries (a TLS rotation's
server certificate) runs the same check before it prepares it (round 2);
the changed bindings are named as a list (`changedBindings`) wherever an
operation becomes stale.

**[DECIDED]** (Wave 5 correction F3) **Fenced writes.** A kind's step
that writes a change or starts work outside the Control Store checks, in the
transaction that writes it, that the operation is not aborted and that its
worker still holds the lease (`leaseHeld`, `FOR SHARE`, so a takeover waits
for the transaction). The node lifecycle kinds (`node.enroll`,
`node.revoke`, `node.decommission`) do it before their write, as job
creation, credential preparation and the recording of a node's trusted keys
do: a worker that lost its lease writes nothing and no audit event says it
did, and its successor reconciles from what is there. The execution
context always carries the lease owner; a missing one is never a pass.
The registry kinds, the record kinds of backups and the access kinds are fenced
too (2026-12-24): a transaction in which they change the Control Store
(`RegistryKind.effect`, `AccessKind.effect`) checks the lease first.
`target.register` also asks right before the COMMIT of the marker in the target;
only that COMMIT itself can still outlast the lease. Not fenced are records of
what a worker already did or read: a registration's snapshot, the audit event
of an observed registration, and the rows and results of backup runs.
A renewal without an answer counts like a failed one: one renewal interval
(at most a third of the lease) before the lease ends the worker aborts the
step's signal and sends no further renewal.
The fence covers those writes; a credential rotation's later decisions
(writing the pending credential, failing or activating it) are not fenced
but compare and set on locked rows instead: the pending credential is
written once (`nodes.credential_rotations` locked, `credential_id` still
empty), and a decision applies only to a still-pending credential in place
of exactly the credential the plan replaced (correction review).

### 4.3 Node jobs

Operations that need host capabilities dispatch **jobs** to the node agent. A job
is a row with: `id`, `operation_id`, `node_id`, `capability`,
`capability_version`, canonical `args`, `args_hash`, `not_before`,
`expires_at`, `attempt`, `state`, and a detached signature by the worker's
job-signing key. Job execution, leases, acknowledgements and replay protection
are specified in [`../07-node-agent/protocol.md`](../07-node-agent/protocol.md).

## 5. Idempotency

**[DECIDED]** Three mechanisms, chosen by action class:

1. **Plan id** (stored plans). `apply(planId)` is idempotent: the first accepted
   request consumes the plan and creates the operation (`operations.plan_id` is
   unique). A repeated request with the same plan id by the same actor and client
   returns the existing operation. Any other caller gets `PLAN_ALREADY_USED`.
   **[OBSERVED]** (2026-10-13) The engine's `alreadyAccepted` flag is internal
   (`packages/operations/src/accept.ts`): the REST route answers `202` with
   the same operation view for a repeated call, and the MCP tool `plan_apply`
   returns the same operation; neither carries the flag.
2. **Precondition tokens** (inline plans). The request carries the observed
   identity of the object (for a cancel: `pid` + `backend_start` + `query_start`, so
   that a newer query of the same backend is never canceled; or a backup id
   and its state). Repeating a completed request finds the object gone or changed
   and returns `result: already_done` or `PRECONDITION_FAILED`, never a second
   effect on a different object.
3. **Idempotency keys** (other REST mutations: registry writes, access
   management, plan creation). Header `Idempotency-Key` (1 to 255 visible ASCII
   characters). Stored per principal for 24 h with a hash of the request. Same
   key, same request hash: the first answer is replayed (a plan: see below). Same key, different
   hash: `IDEMPOTENCY_KEY_REUSED`. MCP tools that create plans accept an optional
   `idempotencyKey` argument with the same semantics.
   **[DECIDED]** (2026-12-23) A repeated **plan** request answers with the
   same plan **as it is now**: withdrawn, applied or expired since, it says
   so; a new plan needs a new key. For a plan that was accepted, the MCP
   answer names its operation; over REST `GET /plans/{id}` does. The caller's
   right to plan is checked again first. The key's record needs only the plan's id, so a plan of any size can
   be repeated (a record holds at most 64 KiB, and a plan of many statements
   is larger). A plan of at most 32 KiB is stored whole all the same: the
   builds before this change answer from the stored response, so after a
   rollback only repeats of larger plans fail there. An emergency stop
   (`revoke-all`) stores the number of revoked grants, never the list.
   **[DECIDED]** (maturation round 2, UXT-5 N7, 2026-12-06) A refusal binds
   no key: a request that fails rolls the key back with its transaction, and
   a plan that is created but **denied** (`decision: deny`, `PLAN_DENIED`)
   releases its key in the transaction that stores it, as an inline refusal
   already did. The denied plan is kept; the corrected request may use the
   same key, and sending the denied request again with that key is decided
   again (a new denied plan with a new plan id), not replayed: a client that
   retries after a denial gets a different `planId` each time (review REV-MIG
   round 5).

Node jobs are idempotent by job id; the agent keeps a local journal so that a
restarted agent never executes a job twice (see protocol document).

## 6. Approvals and re-authentication

**[DECIDED]**

- Policy can require `approvals: n` for a plan. An approval is given by a human
  identity holding `plans.approve` at the plan's scope, through the Web App, with
  re-authentication, after the plan content and analysis were displayed. An
  approval records `planHash`, so it approves exactly that plan.
- The approver must differ from the plan's actor **unless** the actor is an AI
  agent client acting for that human, in which case the human approving in the Web
  App *is* the intended second party (agent proposes, human approves: P-14).
- **[DECIDED]** One-person organizations
  ([OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization),
  resolved 2026-10-05, option a), enforced by policy rules, never by a
  handler:
  - an agent-initiated plan is approved by a human in the Web App (Web App
    session, `plans.approve` at the plan's scope, fresh re-authentication);
    the human may be the person the agent works for; an agent client can
    never approve;
  - a human-initiated plan may be approved by its own actor when the policy
    allows it (`selfApproval: true` is recorded, the request must
    acknowledge it explicitly), always with a fresh re-authentication;
  - a `critical` self-approval also starts a **cooling period** (V1 default
    10 minutes, a policy parameter that may only be raised by non-owners)
    measured on the database clock from the approval of the unchanged plan
    hash; the operation stays `awaiting_approval` until the actor applies
    again after the cooling period with a fresh re-authentication (the
    5-minute `critical` apply window), so the sequence is approve, wait,
    re-authenticate, apply;
  - a different plan hash is a different plan: no approval or cooling period
    carries over;
  - **[DECIDED]** (maturation D-7, 2026-12-05) **apply and self-approve in
    one step**: `POST /plans/{planId}/apply` with
    `selfApprove: { planHash, acknowledgeSelfApproval: true }` accepts the
    plan and records the self-approval in the same transaction with the same
    proof, so the operation is queued at once; both `operation.accepted`
    and `approval.approve` plus `approval.self_approval` are audited as for
    two requests. Only for the plan's own person in a Web App session
    (the approval guard needs one), a non-critical plan, and a plan that
    needs exactly one approval; the reviewed hash must be the current one,
    the person must be allowed `approval.approve` at the plan's subject and
    `approval.self-approval` must allow it. Otherwise the request is refused
    before anything is accepted (`SELF_APPROVAL_TWO_STEP` with the reason,
    `PLAN_STALE`, `REAUTH_REQUIRED`, `POLICY_DENIED`); a refused approval
    undoes the acceptance. A `critical` plan always keeps the two-step path
    and its cooling period;
  - when several trusted approvers exist, a policy setting can require a
    distinct human; it is never switched by counting accounts.
  - **[DECIDED]** (maturation D-9, 2026-12-05) **batch approval**: an
    approver decides up to 25 operations awaiting approval in one action
    (`POST /approvals/batch-approve`, Web App only, one proof) after reading
    their combined impact (`GET /approvals/impact`, from the stored plans
    only). The set must be alike (one kind family, class and tier), never
    holds a `critical` plan, names each plan hash and the digest of the
    impact shown (`exponetdb/approval-batch/v1`), acknowledges own plans and
    plans of more than one requester; it is all or nothing, each operation
    is authorized at its subject and inserted through the approval guard as
    a single approval, operations are locked in id order (two approvers
    with overlapping sets serialize; the later one is refused as a whole),
    and `approval.approve_batch` is audited besides each `approval.approve`.
- Re-authentication (`reauthWithinSeconds`) means the human proved presence with
  a passkey or TOTP within the window. It is checked at approval time and, for
  `critical` kinds, at apply time.
- Approvals never override `deny`. They satisfy `approval` requirements of a
  `require` decision.
- **[DECIDED]** (Wave 5 correction F2) For node and cluster kinds the
  approvals are counted again before the operation starts (§4.2, dispatch
  admission); an approval that no longer holds then stops it.

## 7. Exclusivity domains

**[DECIDED]** Operations declare which domains they hold exclusively while
`running`/`verifying`. The worker acquires them in a fixed global order to avoid
deadlocks, first as Control Store rows (`operation_locks`, unique on domain key),
then, for target domains, as PostgreSQL advisory locks in the target
([`../04-migrations/concurrency.md`](../04-migrations/concurrency.md)).

| Domain key | Held by | Conflicts with |
|---|---|---|
| `target:<id>:schema` | migration apply/rollback/baseline, any DDL operation | itself, `target:<id>:maintenance` |
| `target:<id>:maintenance` | restore, placement move, decommission | everything on that target |
| `cluster:<id>:config` | config apply, reload, restart, TLS rotate, roles, extensions, hba | itself, `node:<id>:packages`, cluster restart affects all targets: restart also takes `target:*:schema` of placed targets |
| `cluster:<id>:backup` | backup run on that cluster | itself |
| `node:<id>:packages` | package update; an update of the agent (`node.agent.update`, which also takes `config` and `backup` of every cluster of the server); the node's job-key changes (`node.config.update`, [control-plane.md §9.8](../07-node-agent/control-plane.md#98-job-key-rotation-nodeconfigupdate)) | itself, `cluster:*:config` on that node |

Reads never take exclusivity domains.

## 8. Break-glass

**[DECIDED]** Break-glass is the only way to override a policy rule. It is
deliberately inconvenient.

- **Who:** a human identity with the `breakglass.activate` permission at the
  target's scope, in the Web App or CLI, never through MCP and never by a
  service account.
- **How:** re-authentication with a passkey or TOTP (Web App within 120 s,
  or a browser-confirmed CLI step-up); a written reason (20 to 2,000
  characters, stored verbatim with the grant and bound in the audit by its
  SHA-256 and length); selection of the specific rule ids to override (no
  "override all"); 1 to 5 named targets (one grant per target, no cluster
  wildcard); a duration (default 30 min, maximum 2 h, capped by the risk
  tier); a number of uses (default 1, capped by the risk tier); optionally an
  incident reference.
- **What it can override [DECIDED: maturation decision D-4, OD-76 proposed]:**
  exactly the rules flagged `overridableByBreakGlass` in the code:
  `migration.staging-evidence`, `migration.staging-verify-digest`,
  `migration.dependencies-verified`, `migration.destructive-backup` and
  `connections.replication-protect`. Each declares a risk tier and the subject
  tiers it applies to (`Rule.breakGlass`); an activation naming a rule that
  cannot apply to a target is refused (`BREAK_GLASS_RULE_NOT_APPLICABLE`).
  Earlier versions of this document listed approvals, fingerprint lineage,
  compatibility gating and maintenance windows: none of them is overridable,
  and **break-glass never satisfies or overrides an approval requirement or
  the cooling period of a critical self-approval**.
- **What it can never override:** checksum mismatch (history immutability),
  dependency cycles or missing dependencies, target identity mismatch, cluster
  identity mismatch, plan staleness, authentication, approvals, tier
  separation for the token of an AI client, the node capability allowlist,
  secret handling, `migration.observed-target`, lint errors.
- **Effects:** the activation (`bga_`) and its grants (`bgl_`) are recorded
  with the audit event `breakglass.activated` and an in-product notification
  to the person and every active owner in one transaction (no grant without
  them); external deliveries (webhook; e-mail behind OD-21) are queued in the
  same transaction and attempted by the worker (see "Break-glass v2" below).
  Every plan created under the grant carries `policy.overriddenRules[]`;
  every use is recorded (`breakglass.uses`, `breakglass.used`); the review is
  listed as an open finding until done. **[PLANNED]** The app-wide banner is
  Web App work (the later BG-B session); today the settings banner and the
  in-product inbox (`GET /me/notifications`) show it.
- **Expiry and revocation:** at expiry or revocation (database clock), the
  grant's active plans are invalidated (`plan.invalidated`, reason
  `break_glass_expired` or `break_glass_revoked`) and its operations that have
  not started are canceled or refused at dispatch with
  `BREAK_GLASS_GRANT_ENDED`; a running multi-migration operation starts no
  further migration.

**[DECIDED]** Wave 6 implementation:

- **Activation** `POST /targets/{target}/break-glass-grants`
  (`breakglass.activate`, human-only, a Web App session re-authenticated
  within 120 s; the central engine enforces both): the rules must exist and
  be marked overridable (`BREAK_GLASS_UNAVAILABLE`, `rule_not_overridable`
  otherwise), the reason has 20 to 2000 characters, the duration 1 to 120
  minutes (default 30), optionally a maximum of uses. The grant
  (`breakglass.grants`), a `breakglass.activated` notification to the person
  and to every active owner, and the audit event (with the reason verbatim)
  are recorded in one transaction; delivery follows after commit and its
  outcome is reported (`notifications.recorded/sent/failed`).
- **No silent break-glass:** without a configured notification channel the
  activation is refused (`BREAK_GLASS_UNAVAILABLE`,
  `notification_channel_not_configured`). No channel is decided yet
  ([OD-21](../00-product/open-decisions.md#od-21-delivery-channel-for-invitations-and-security-notifications)),
  so on a real installation break-glass is unavailable until the owner
  decides OD-21; the path is proven with a test channel.
- **Use:** a migration plan request names `breakGlassGrantId`. Planning
  refuses a grant that is not the caller's own, not on this target, expired,
  revoked or used up, and any grant from an agent (MCP) or a service account
  (`grant_not_usable`). The plan's content binds `{grantId, rules}`; the
  engine overrides exactly the named rules that are overridable, lists them in
  `overriddenRules` and as a `break_glass` requirement; everything else still
  applies (an unknown lineage still needs an approval). The policy re-check
  at acceptance and at dispatch evaluates with the same grant.
- **Acceptance** checks the grant again (the acceptor's own, same target,
  every overridden rule named, usable now) and counts one use in the same
  transaction once the plan is accepted; a use that can no longer be counted
  undoes the acceptance. An expired grant leaves its unused plans
  unacceptable (`BREAK_GLASS_REQUIRED`).
- **Not yet in Wave 6:** the review (`breakglass.reviewed`) and the banner are
  Web App work; unreviewed grants stay queryable (`reviewed_at IS NULL`).

**[IMPLEMENTED]** Break-glass v2 (maturation BG, 2026-12; design:
[`discovery/break-glass.md`](../14-roadmap/maturation/discovery/break-glass.md)
§8; decisions D-1 to D-6 of [`decisions.md`](../14-roadmap/maturation/decisions.md);
bundles `breakglass-lifecycle` and `notification-outbox`). It supersedes the
Wave 6 notification rule above ("refused without a channel"):

- **Never silent (D-1).** The activation, one frozen grant per target, the
  audit event per grant (with `activationId`, `riskTier`,
  `notificationMode`, `incidentRef`, the policy decision and the reason's
  digest and length), an in-product notification (`notify.notifications`) to
  the person and every active owner, and the external deliveries
  (`notify.deliveries`) are written in **one transaction**; if the audit
  cannot be written, nothing is recorded. Nothing waits for a delivery: the
  worker (`notify.deliver`, every 15 s) posts each delivery signed
  (`exponetdb-signature: t=<unix>,v1=<HMAC-SHA256 of "t.body">`), retries
  after 1, 2, 5, 10, 30, 60 minutes and then hourly, and abandons it after 72
  hours with an in-product notification to every owner and admin and the
  audit event `notification.delivery_abandoned`. A payload never carries the
  reason, a note or a secret.
- **Activation without an external channel (D-2).** With an enabled webhook
  channel (or the e-mail channel once OD-21 is decided) the activation is
  `external`. Without one it is refused with
  `BREAK_GLASS_NOTIFICATION_DEGRADED` unless the request acknowledges the
  degraded mode (`acknowledgeDegradedNotification: true`); then the grant is
  `degraded_acknowledged` and capped at 30 minutes and 3 uses. An owner can
  require a channel (`breakglass.notification-minimum`, `degradedAllowed:
  false`).
- **Objection window for critical rules (OD-75 (b), D-33).** `[IMPLEMENTED]`
  A grant that names a `critical` rule (today only
  `migration.destructive-backup`, on production) cannot be used for the first
  **10 minutes** while there is another owner. In that time every owner and
  admin can **object** by revoking it, and another owner can **release** it
  so that it is usable at once.
  - **With one owner nothing changes:** the grant is usable at once, critical
    or not. Admins alone cause no wait, although they can revoke: only
    another owner could release it. The protection exists only from the second
    owner on.
  - **After an objection** the person may ask again. A grant that somebody
    else revoked before it could be used does not count toward the day's
    activations (`breakglass.rate`); it still needs its review.
  - **The wait comes on top of other waits.** No plan can be made under a
    waiting grant, so a production rollback that its own author approves
    starts its cooling period of 10 minutes only after it: at least 20
    minutes when the other owner does not release.
  - **Fixed at the activation.** The database writes the window
    (`breakglass.objection_windows`) with the activation itself, from its own
    clock, and it never changes. An owner removed, disabled or added during
    the wait makes it neither shorter nor longer. "Another owner" also counts
    a person who was an owner within the last 24 hours, so nobody avoids the
    wait by removing the other owner first; an installation that just went
    from two owners to one therefore waits for a day more.
  - **Release** `POST /break-glass-grants/{id}/release` (`breakglass.release`,
    Web App, re-authenticated within 300 s, audited as `breakglass.released`):
    by an active owner other than the holder, and only if **both** already
    were owners, without a change, 24 hours before the activation. The person
    who asked is refused (`BREAK_GLASS_RELEASE_NOT_INDEPENDENT`), and so is a
    release where one of the two was made an owner, enrolled or enabled again
    later than that: one person could have set up the other to ask or to
    release. The price: for a day, a truly new owner can object but not
    release, and nobody can release what they ask for. An owner set up more
    than a day ahead counts as independent; the rule stops a quick set-up, not
    a planned one. A grant that does not wait is `CONFLICT`. A release is
    audited and sent to the webhook channels; there is no notification of it
    in the product, where the grant itself shows it.
  - **One active grant per person and target counts a waiting grant too.** If
    a `high` rule is needed at once, activate it without the critical one.
  - **The database refuses an early use as well** (a trigger,
    `grants_use_needs_open_window`), and compares with its own clock. It
    relies on the activation record the server writes: the risk tier it states
    and the link between grant and activation decide whether there is a
    window. A plan
    under a grant that still waits is refused with `BREAK_GLASS_UNAVAILABLE`,
    `grant_not_usable`.
  - **The time box starts when the window opens**, so a wait costs none of the
    requested minutes. The frozen table still ends every grant 2 hours after
    its creation: if the cap of critical rules is raised to its maximum of 120
    minutes, 110 of them are left. A release does not move the end: a grant
    released at once can therefore be used for up to 10 minutes more than was
    requested and than the cap of its tier says.
  - **The announcement** says who asked, for which rules and target, from when
    the grant is usable (`opensAt`) and where to object (`objectUrl` in the
    webhook, the grant's page). An activation on several targets has one grant
    and one page per target, and an objection ends only its own grant. The wait does not depend on any delivery:
    if none arrives, the grant still waits and shows it
    (`objectionWindow` on every read of a grant).
  - The grant's `state` stays `active` while it waits
    (`objectionWindow.waiting` tells the difference), because older clients
    refuse an unknown state. The active-grant summary of a target counts a
    grant only once it can be used.
  - **Limit:** it is an objection, not an approval. If nobody reads the
    announcement within 10 minutes, the grant opens; the reminder for an
    unacknowledged activation comes only after 15 minutes; and an owner who acts
    against the others can still disable them during the wait, which is
    announced and audited but stops their objection.
- **Limits as policy rules (D-5).** The policy engine evaluates
  `breakglass.activate` with the rules `breakglass.one-active` (one active
  grant per person and target), `breakglass.rate` (4 activations per person
  and 6 hours of grant time per target in 24 hours),
  `breakglass.review-backlog` (no own review overdue after 7 days),
  `breakglass.notification-minimum` and `breakglass.scope` (risk-tier caps:
  elevated 120 min / 10 uses, high 60 / 5, critical 30 / 3; degraded 30 / 3).
  All numbers are parameters; a change of these rules needs an owner
  (`access.policy-safety`). Every refusal after authorization is audited
  (`breakglass.activation_refused`, with the reason's digest only).
- **Idempotency (C-12).** `Idempotency-Key` on both activation routes
  replays the first answer; another body under the same key is
  `IDEMPOTENCY_KEY_REUSED`.
- **Use needs a fresh proof.** Accepting a plan whose decision overrides
  rules needs the activator's re-authentication or CLI step-up within 300 s
  (`REAUTH_REQUIRED` otherwise); the proof's age and the grant's end are
  judged at the database clock in planning, acceptance, dispatch and the
  worker, never at the application clock (REV-SEC R-05); the use is counted with its plan and
  operation (`breakglass.uses`).
- **Dispatch admission.** For every kind, a plan made under a grant starts
  (and a migration operation starts each further migration) only while the
  grant is neither revoked nor expired at the database clock; otherwise the
  operation fails `BREAK_GLASS_GRANT_ENDED` (details `grantId`, `state`)
  before anything runs. A used-up grant still holds: its operations counted
  their use.
- **Revocation.** `POST /me/break-glass-grants/{id}/revoke` (own,
  `breakglass.revoke_own`), `POST /break-glass-grants/{id}/revoke` and the
  emergency stop `POST /break-glass-grants/revoke-all` (owners and admins,
  `breakglass.revoke`); no re-authentication (reducing privilege is never
  blocked). A revocation row (`breakglass.revocations`) sets the frozen
  `revoked_at` through its own trigger; a direct write of `revoked_at` is
  refused at commit. In the same transaction the grant's active plans are
  invalidated and its operations awaiting approval or queued (unclaimed) are
  canceled. **System revocation** happens in the transaction of the access
  change itself (database triggers): an identity disabled or erased, its last
  active owner binding ending, its other sessions ended (sign out everywhere,
  recovery); the worker audits it (`breakglass.revoked`, actor system) and
  stops the work under it within a minute.
- **Lifecycle (worker, every minute).** `breakglass.expired` once per grant
  (with its plans invalidated); `review_due` when the grant ends and
  `review_overdue` after the parameter of `breakglass.review-backlog`
  (audited, announced to owners and admins); an activation no recipient other
  than its activator acknowledged within 15 minutes is escalated to every
  owner and admin (`breakglass.escalated`), once.
- **Independent review.** A v2 grant is reviewed by someone other than its
  activator while another active owner or admin exists
  (`BREAK_GLASS_REVIEW_NOT_INDEPENDENT`); a single-owner installation may
  self-review, recorded as `selfReviewed`. A review waits until no operation
  under the grant is still running.
- **Reads.** The grant detail `GET /break-glass-grants/{id}` (plans, uses
  with operation outcomes, deliveries, acknowledgements, revocation, review,
  timeline), `GET /me/break-glass-grants`, `GET /me/notifications` with
  acknowledgement, and `GET /notification-channels`. Channels change only by
  their own planned operations (`notify.channel.create`,
  `notify.channel.change`); the endpoint and signing secret are one sealed
  secret of the secrets store.
- **Review fixes (REV-BG, 2026-12-05).** The activation locks the person's
  owner bindings and identity for share (`breakglass.lock_active_owner`) and
  refuses unless both are active, so a concurrent disablement or owner
  removal either revokes the new grant or refuses the activation; every use
  also requires the holder to still be an active owner. In-product
  notifications of activation and revocation go to every owner and admin.
  A CLI step-up for an activation is bound to a digest of its content and
  shows a summary (never the reason) on the confirmation page. Abandonment of
  a delivery is announced in the same transaction. Webhooks: port 443, no
  internal or wildcard-DNS names, resolved addresses checked and pinned at
  delivery, only error classes stored.
- **Re-review fixes (REV-BG N-1, N-2, 2026-12-05).** The activation lock also
  locks the credential the request came with (the Web App session, or the
  person's delegated OAuth grant of the CLI) and refuses unless it is still
  live (a session not revoked, not expired, of the identity's current session
  epoch; a grant active and not expired), so a sign-out everywhere, a recovery
  or a grant revocation committed before the lock check refuses the
  activation. The webhook client reports only the status number of an answer,
  never throws outside its promise, and a status outside 100 to 599 is stored
  as `http_invalid`; `fec0::/10` and `::ffff:0:0:0/96` are refused addresses.
  The confirmation summary shows `basedOnPlanId`.
- **A confirmation asks for the right first (2026-12-24).** The bound proof of
  the Web App and the CLI step-up for an activation need `breakglass.activate`
  on every target they name, everything except the proof itself. A target
  outside the person's reach or the consent answers like an unknown one
  ([error-model.md §4](./error-model.md)), and nothing about it is shown; so
  does one that was taken out of service. A step-up for plans needs the right
  to read them, and a CLI consent sees and cancels only the step-ups it asked
  for itself (the person sees all of them in the Web App).
- **Web App proof bound to the content (2026-12-05).** A Web App activation
  no longer accepts the session's general re-authentication: the passkey or
  TOTP re-authentication names the activation (`breakGlassActivation`:
  targets and request), the proof is recorded in
  `breakglass.activation_proofs` bound to the same activation digest the
  CLI's step-up binds, and the activation consumes exactly one unused proof
  of its session with that digest, at most 300 seconds old on the database
  clock; any other proof is `REAUTH_REQUIRED`. The availability read also
  answers the caps of every risk tier (`capsByRiskTier`), and the three
  revocation routes honor `Idempotency-Key`; the emergency stop always runs
  (a retry with the same key revokes what is open now and answers
  `replayed: true`, never the earlier result).
- **Sign-out epoch (REV-BG R3-2, 2026-12-06).** Every sign-out everywhere and
  every recovery raises the person's sign-out epoch
  (`breakglass.signout_epochs`), also one that ends no other session. An
  activation reads the epoch when its request begins and, under its lock,
  locks the epoch row for share and refuses unless it is unchanged, so a
  sign-out committed meanwhile refuses the activation even from the very
  session that signed the others out (which stays live), and a later one
  waits and then revokes the new grants. Sign-out everywhere locks the
  identity before any session row, the same order as the activation.
- **Compromise paths (REV-BG N-5, N-6, 2026-12-06).** One lock order for
  every path that ends a person's access or grants: the identity first, then
  owner bindings, the sign-out epoch, then sessions, OAuth grants and
  break-glass grants. Every recovery (recovery-code sign-in, completing a
  recovery, the out-of-band recovery link, the operator's `recover-owner`) and
  erase call `breakglass.end_for_identity` first: it locks the identity
  `FOR UPDATE`, raises the sign-out epoch and revokes every open grant of the
  person, whatever number of web sessions the path ends (an attacker may hold
  only a CLI token). A deadlock or serialization failure on these paths rolls
  the whole transaction back and is answered `CONTROL_PLANE_DEGRADED`
  (retryable) over HTTP; the operator command reports the store error with
  nothing changed.
- **Round-2 walkthrough fixes (UXT-4, 2026-12-06).** An approval of a plan
  under a grant that was revoked or expired is refused at the approval itself
  (`BREAK_GLASS_GRANT_ENDED`; the denial is recorded as `authz.denied` on a
  best-effort basis, in its own transaction like every denial), not only
  later at dispatch; a used-up grant still holds, because the waiting plan counted its
  use at acceptance. Plan and approval reads carry the grant's state and end
  (`breakGlass`). Break-glass reads name people by their display label
  (`human #n`, the audit's rule) next to the identity id: the activator, the
  reviewer, the revoker, the notification subject and the timeline. A grant's
  review is not due while an operation accepted under it still waits, runs
  or verifies (it stays `pending`; the worker announces it once that work is
  over).
- **Grant rows in the lock order (REV-BG R7-1, 2026-12-06).** An approval
  holds the plan's grant row for share before it reads whether the grant
  ended, so the answer is truthful: a revocation in flight is waited for and
  then refuses the approval, and a later one waits for the approval and then
  cancels the operation it queued. The one order of every path that touches a
  grant row: the identity (where one is locked), grant rows in grant-id
  order, plan and operation rows, the audit chain. A revocation locks its
  grant first; a revoke-all locks all of its grants before it stops any work
  or writes any audit event; an acceptance under a grant locks it before the
  operation and the audit event are written; a batch approval locks the
  grants of all its plans before its first approval. Identity paths reach a
  grant only through the revocation trigger after the identity.
- **The worker's lifecycle holds its grants first (REV-BG R8-1, 2026-12-06).**
  Each step of the break-glass lifecycle (expiry, system revocations,
  reviews, escalation, the sweep of plans under ended grants) handles up to
  100 grants in one transaction. Before its first event insert, plan or
  operation lock or audit event, a step holds every grant row it will touch
  for key share in grant-id order through `breakglass.hold_rows` (bundle
  `breakglass-row-holds`; the worker has no row-lock privilege on grants;
  serve and the worker may execute it). Before, the
  event insert of the step's second grant took that grant's key share
  through its foreign key while the worker already held the audit chain from
  the first, and an acceptance or a revoke-all holding the second grant for
  update and then wanting the chain deadlocked with it (detected, the step
  failed closed and ran again a minute later). Now the worker waits for such
  a holder before it holds anything the holder wants. `[DECIDED]`
- **One lock order for identities, grants, work and audit (REV-BG R9-1,
  2026-12-06).** A row written with a foreign key takes the referenced row's
  key share, and a key share waits for an update lock. Every path takes its
  locks in this order, and never takes a lock on an identity or grant row
  after the audit chain: `[DECIDED]`

  | # | Resource | Locked by (mode) |
  |---|---|---|
  | 1 | identity rows (`auth.identities`), id order | update: sign-out everywhere, recovery (self-service, recovery code, recovery link, operator), erasure (all through `end_for_identity` or first in the transaction), identity disable, role-binding create and delete, the binding-expiry sweep (id order). Share: an activation (`lock_active_owner`). Key share: `breakglass.hold_rows` (activation recipients, revoke, revoke-all, approval and batch approval, the worker's system revocations, reviews, escalation and delivery abandonment), and the foreign key of an approval row written before the audit |
  | 2 | owner bindings, sign-out epoch, session or OAuth grant of one person | share: an activation (`lock_active_owner`), after the person; updated by binding changes and sign-outs after the person |
  | 3 | grant rows (`breakglass.grants`), id order | update: revoke, revoke-all (all its grants at once), a release (after the releaser and the holder), an acceptance under a grant. Share: an approval and a batch approval (after the approver's identity). Key share: `hold_rows` (every worker lifecycle step); the foreign keys of grant events, revocations, notifications, deliveries and uses, all taken after the grant is held. Row update without a lock first: the revocation trigger, after the identity |
  | 4 | plan and operation rows | update: acceptance, approval, dispatch, `stopWorkUnderGrant` (skip locked) |
  | 5 | the audit chain (advisory lock) | every audit append; last |

  Tables nobody locks for update (activations, channels, notifications,
  targets, re-authentication events; sessions only for share) take their
  key shares at any point. `notify.deliveries` is locked for update only by
  the worker's claim and abandonment, which hold nothing else first. In
  code the rule is enforced for the writes that reference identities or
  grants after an audit event: a notification, a delivery, a grant event and
  a revocation take a `RowHold` (`holdRows`, `packages/registry`) and throw
  an invariant error when a referenced row was not held, so a new path
  cannot skip the hold silently. The grant and activation inserts and the
  review (which sets `reviewed_by`) take one as well, and a review holds
  its reviewer before the grant row it updates. A repository check
  (`tooling/checks/row-holds.ts`, run by `bun run boundaries`, REV-BG R10-1)
  finds every SQL write, in TypeScript and in the migrations' functions,
  that sets a column referencing an identity or a grant in a break-glass or
  notification table (or any table referencing a grant; the tables and
  columns are read from the migrations). Each must follow a
  `hold.require…` call in its function or be allowed by name with the
  reason it is safe by its order. Quoted and spaced identifiers count, and
  a SQL text kept in a module-level constant is judged at each function of
  its file that uses it (one used in none needs its own allowance).
  **Scope:** the check covers the `breakglass` and `notify` tables and any
  table referencing a grant. Tables outside them that reference an identity
  (`approvals.plan_approvals`, `auth.role_bindings` and the other `auth`
  tables) follow the same lock order: their writes come after the identity
  lock or before the audit chain, as the sweep of REV-BG R9-1 found. The
  check does not cover them yet; extending it to them is a follow-up.
  `[PLANNED]`
- **Role-binding changes (REV-BG N-7, 2026-12-06).** The worker's role-binding
  create and delete (owner removal among them) lock the identity the binding
  concerns `FOR UPDATE` before they write the binding. The frozen revision
  trigger still updates the identity after the binding; the application-level
  lock in the same transaction puts the identity first, the same order as an
  activation, so an owner removal racing an activation waits for it and then
  revokes the new grant instead of deadlocking.
- **Reach.** Migration apply, rollback (a lossy rollback without a fresh
  backup) and resume plan requests take `breakGlassGrantId`, checked the same
  way (the caller's own usable grant on the target, never MCP or a service
  account). Connection plans do not (D-19: the terminate statement protects
  replication and backup sessions whatever the policy decides).
- **Availability.** `GET /me/break-glass-availability?plan|target` answers,
  with the activation's own rules and without writing, whether the person
  could activate now, the refusals with and without the degraded
  acknowledgement, a usable grant, a grant that still waits
  (`waitingGrant`), the wait an activation now would have
  (`objectionWindow`), and for a denied migration plan the
  re-plan request (walkthrough UXT-4).
- **Agents (D-6).** No route above is an MCP tool; agents never activate,
  use or revoke a grant and never read a reason. `BREAK_GLASS_REQUIRED`
  names the way out for their human.

**[DECIDED]** Wave 8 (order §9): list and post-incident review
([`resources.md`](../06-rest-api/resources.md#plans-approvals-operations)):

- **Who:** owners and admins, through `policy.manage` at the installation
  (a global binding). `policy.manage` is held by exactly `owner` and
  `admin` (authorization.md §3.1) and its scope only by a human session, so
  no service account, API key or MCP client reaches either action; neither
  is an MCP tool. Overriding safety policy stays an owner power
  (`breakglass.activate`); reviewing what an override did is a policy
  governance task both roles share.
- **List** `GET /break-glass-grants` (`breakglass.list`, Web App or CLI
  session): newest first, by a keyset on the grant id. A grant shows its
  target (id, path, tier), the person who activated it (the frozen bundle
  records a grant at activation: there is no requester or approver), the
  rules, the reason as untrusted data, its time box and uses, and its review
  or `null`. Its **state** is derived on each read at one database clock
  reading (`observedAt`, `source: live`): `revoked`, else `expired`, else
  `used_up`, else `active`. Filters: `state`, `review` (`open`, `done`),
  `target`.
- **Review procedure** `POST /break-glass-grants/{id}/review` with
  `{ note }` (`breakglass.review`, Web App session re-authenticated within
  300 s): look at the grant and at the operations made under it (the audit
  search for `breakglass.used` and the plans that carry its
  `overriddenRules`), then write what happened and what follows. The review
  is accepted only once the grant can no longer be used (`expired`,
  `revoked` or `used_up`); an `active` grant is `CONFLICT`, so later uses
  are never left outside a review. It writes only the review columns of the
  frozen `breakglass` bundle (`reviewed_at`, `reviewed_by`, `review_note`,
  which `exdb_serve` was granted for this in Wave 6) and the audit event in
  one transaction. **Once per grant:** the write matches only an unreviewed
  grant, so of two concurrent reviews the second changes nothing and is
  `CONFLICT`; the bundle's guard trigger refuses any later change of a
  recorded review. The activator may review their own grant (an
  installation may have one owner); the reviewer is recorded and shown.
- **The note** is untrusted text: 1 to 2,000 characters (the bundle's
  `CHECK`), not blank, no control character except the line feed, no
  bidirectional override. **It is permanent:** it cannot be changed or
  erased (grants are never deleted), so it must not contain personal data
  (names, e-mail addresses, customer details); refer to people by role and
  to incidents by ticket number.
- **Audit:** `breakglass.reviewed` carries the grant id, the grant's state
  at review, the activator's identity id, the note's length and its
  SHA-256 (`noteSha256`), never the note text: the text is kept once, with
  the grant, and the audit export does not copy free text a second time;
  the digest binds the audited review to the stored note.
- **Activation is untouched:** neither route can activate, extend or use a
  grant, and activation stays refused while
  [OD-21](../00-product/open-decisions.md#od-21-delivery-channel-for-invitations-and-security-notifications)
  is open. **[OBSERVED]** `apps/server/test/http-breakglass.int.test.ts`.

## 9. Audit integration

Every transition of a plan, approval, operation and job writes an audit event
through the same transaction as the state change (or, for target-side effects,
immediately after with the outcome). See [`audit.md`](./audit.md) for event
shapes. The audit event of an apply contains the `planHash`, never the SQL text
of a migration in full (the plan holds it); it contains the migration ids and
checksums.

## 10. Edge cases

| Case | Behavior |
|---|---|
| Same plan applied twice concurrently by the same caller | One `UPDATE plans SET state='consumed' WHERE id=… AND state='active'` wins; the other returns the created operation (`alreadyAccepted`). |
| Apply request arrives 1 s before expiry, worker starts 5 s later | Expiry is checked at acceptance. Live bindings are checked again under lock. Expiry is not re-checked at execution (the plan was accepted in time). |
| Token expires between plan and apply | The apply request must carry a valid token; the client refreshes. Plan binding is to client and grant, not to the token. |
| Grant revoked while operation is `awaiting_approval` or `queued` | The worker's dispatch admission re-checks the authority of the person or service account that applied the plan (its live role bindings cover the plan's subject with the kind's permission; for a delegated client, a live grant of that client still carries the kind's scope at the plan's tier and target); without it the operation ends `failed` with `GRANT_REVOKED` and nothing runs. **[DECIDED]** Wave 6 (`planAuthorityHolds`, `packages/auth/src/authorization/authority.ts`) for the kinds the admission covers. **[DECIDED]** (maturation STB-05, 2026-12-05) The admission is default-deny: it covers every kind the worker runs (node, cluster, SQL, migration, `migration.baseline`, `ledger.reconcile`, import replay, revision purge, `operation.force_release`, `registry.*`, `target.*`, `credential.rotate`, backup, restore, drift, connections) except the kinds named with a reason in `DISPATCH_EXEMPT_KINDS` (`apps/server/src/composition/access.ts`), tested by `apps/server/test/dispatch-coverage.test.ts`. **[DECIDED]** (maturation D-25, 2026-12-05, OD-85 option (a) provisionally; review REV-ACC R-1) No kind is exempt: the `access.*` kinds re-check the applier's live authority (a lapsed time-bound binding counts as none) and the approvals at dispatch, without the registry policy re-check (their policy is the access engine's, at plan and apply: `reevaluateAccessPlan`, reauthentication, the database's last-owner invariant); a refusal ends the operation `failed`, `not_started`, `GRANT_REVOKED`, and no completion event is written. `DISPATCH_EXEMPT_KINDS` is empty, pinned by that test; `apps/server/test/http-auth.int.test.ts` lapses the applier between apply and dispatch and before an approval. |
| Grant revoked while operation is `running` | Running work is not interrupted mid-transaction (that could leave partial state). A migration operation asks again at execution start and before each further migration (failure case E27): what ran stays applied and is verified; the remaining migrations are not started and carry `GRANT_REVOKED` in their progress, so the operation ends `verification_failed` (`partially_applied`, verification `partial`); when nothing ran yet it ends `failed` with `GRANT_REVOKED`. |
| Control Plane restarts during `running` | Lease expires, another worker reconciles (§4.2). |
| Policy configuration changed after plan creation | Policy binding re-evaluates; stricter result → `PLAN_STALE` (`policy`). |
| Approver approves an outdated plan view | Approval binds `planHash`; a different plan cannot be approved by that click. |
| Operation waits for a lock held by a long-running operation | `queued` with `waitingFor` details; the caller sees it. Lock wait has no automatic timeout in the queue; approval windows and operator cancellation bound it. |

## 11. Implementation (Wave 2)

**[DECIDED]** (Wave 2, `packages/operations` and the Control Store bundle
`01M46KJ34887CQ6GFEX3SXMC2G_operations-engine`.) Wave 2 builds the engine
without product kinds; tests drive it with synthetic kinds.

- **Records.** `operations.plans` (binding columns immutable; one move out of
  `active`; a denied plan is stored `denied`), `operations.plan_bodies` (the
  canonical body `B`; the database refuses a body whose SHA-256 is not the
  plan hash, `EXO03`), `operations.operations` (`plan_id` unique),
  `operations.operation_events` (append-only), `operations.operation_locks`,
  `operations.idempotency_keys`. Nothing is ever deleted except released
  locks and expired idempotency keys.
- **One state machine, enforced twice.** `transitionOperation` is the only
  transition API (§4.1 table, outcomes per state, lease check for worker
  transitions, event, lock release when finished, audit event, all in the
  caller's transaction). The database guard (`operations.operation_guard`)
  refuses any other transition, an outcome pair a state does not admit, a
  change to a finished operation, a working state without a lease (`EXO01`),
  and lets `exdb_serve` only approve or cancel an operation that has not
  started (`EXO02`). Tests check that code and database agree for every
  input.
- **Outcomes per state.** `succeeded` requires `applyOutcome = applied` and
  verification `passed` (or `not_applicable` for kinds without a verification
  step); `failed` requires `not_started` or `not_applied`;
  `needs_reconciliation` requires `unknown`; `verification_failed` requires an
  applied or partially applied change with verification `failed` or
  `partial`; `needs_attention` holds an unknown or applied change with
  verification `pending` or `error`.
- **Acceptance** (§5.1) locks the plan row, so concurrent requests serialize;
  the same caller gets `alreadyAccepted`, others `PLAN_ALREADY_USED` or
  `PLAN_BINDING_ACTOR`; expiry is checked against the database clock; a
  failing kind binding or a stricter policy re-evaluation invalidates the
  plan (persisted, audited) and refuses with `PLAN_STALE`; a target that
  could not be read refuses with its cause and leaves the plan active (§3.2). An `approval`
  requirement starts the operation in `awaiting_approval`; every other
  requirement must be met by the request (re-authentication, a break-glass
  grant, a backup), else the request is refused with the requirement's
  error code. Wave 2 has no source for them, so they stay unmet (fail
  closed).
- **Audit.** `plan.created` (phase `denied` for a denied plan),
  `plan.expired`, `plan.withdrawn`, `plan.invalidated`, `operation.accepted`
  and `operation.state_changed` (`changes: {kind, from, to}`, both outcomes
  in `result`) are appended in the transaction of the change; if the append
  fails, the change does not happen (tested by revoking the audit grant).
- **Leases** (§4.2): claim with `FOR UPDATE SKIP LOCKED`, 30 s, renewed every
  10 s while a step runs; a lost lease aborts the step's signal and makes
  every further transition fail (`operation_lease_lost`). A takeover of a
  `running` operation moves it to `needs_reconciliation` (`applyOutcome =
  unknown`) in the takeover transaction; the kind's `reconcile` decides,
  `execute` is never called again for that operation. `verifying` may be
  verified again after a takeover (verification is read-only).
  `needs_attention` waits for an operator, unless its apply outcome is unknown (§4.2).
- **Exclusivity** (§7): domain keys follow the §7 grammar; all of an
  operation's domains are taken in one transaction, in UTF-8 byte order of
  the key (no deadlock cycles; tested with concurrent random overlapping
  sets), all or nothing (savepoint); `target:<id>:maintenance` also takes the
  target's schema domain; other cross-object conflicts are listed by the
  kind. A blocked operation stays `queued`, gives its lease back and records
  `locks_waiting` with the holder. Locks are released only with the
  operation's final transition; row-level security refuses to delete a live
  operation's lock, so there is no force-release shortcut
  (`operation.force_release` remains its own planned kind; the one other way a
  lock goes is the supersession of a `needs_attention` operation by the
  recovery plan that names it, §4.1).
- **Idempotency keys** (§5.3): per principal key (`<kind>:<id>`), the primary
  key serializes concurrent requests with the same key (the second waits for
  the first to commit and replays its stored response; after a rollback it
  proceeds); a different request hash is `IDEMPOTENCY_KEY_REUSED`; expired
  keys (24 h) are reusable and pruned by the worker (at most 10,000 per run).
- **Worker loop** (`processNextOperation`): claim, locks, bindings under the
  locks (stale: `failed` without executing), `running`, execute once, record
  the reported outcome (`applied`/`partially_applied` → `verifying`,
  `not_applied` → `failed`, `unknown` or an exception → `needs_reconciliation`),
  verify (`passed` → `succeeded`, `failed`/`partial` → `verification_failed`,
  `error` → `needs_attention`). Every step is an event before and after it
  runs. Approvals, re-authentication, break-glass grants and node jobs are
  later waves.

## 12. Plans and operations from MCP (Wave 7)

**[OBSERVED]** (2026-10-13; `apps/server/test/mcp-plans.int.test.ts`,
`packages/application/src/application.ts`, `packages/operations/src/accept.ts`,
`packages/application/src/views.ts`; G7 not yet accepted,
[G7 record §5.2d](../14-roadmap/gates/7.md#52d-phase-6-plan-tools-apply-operations-attribution))
MCP is an interface over the same engine and the same plan kinds
([`../05-mcp/tool-catalog.md`](../05-mcp/tool-catalog.md) §4, §5); its tools
call the application use cases that REST calls.

- **Plans created by MCP clients.** `migration_plan` (`migration.apply`) and
  `migration_rollback_plan` (`migration.rollback`) are the only tools that
  create plans; `migration_verify` starts a verification operation. No MCP
  tool plans a node, access, registry or restore change
  ([OD-29](../00-product/open-decisions.md#od-29-node-changes-by-machine-callers-through-mcp-g5-follow-up-f9)).
  **[DECIDED]** (maturation SEC-02, 2026-12-05, enforcing OD-29 (c)) For
  node changes this is enforced by the engine, not only by the tool list:
  `node.plan` and every `nodes.operate` kind exclude the client kind `mcp`
  (and `node.inspect`, a read job: **[OPEN: D-SEC-2]**, a provisional decision of the [maturation initiative](../14-roadmap/maturation/decisions.md)), and the generic `plan.apply`, `plan.withdraw` and
  `operation.cancel` take their clients from the plan's kind. The node
  scopes stay MCP-grantable at consent (a change of consent waits for the
  owner) but grant an MCP client nothing on a node.
  `breakGlassGrantId` is not an argument of any tool (the strict input
  refuses it with `VALIDATION_FAILED`; break-glass stays human-only, §8).
- **Attribution.** A plan or operation made through MCP names the person
  (`actor.via: mcp`) and the registered client (`clientId`). The plan binds
  the actor and the client kind and registered client only (§3.1); the grant
  is recorded in the audit (`client.grantId` on `plan.created` and
  `operation.accepted`), and the worker's events of the operation link to it
  through `refs.operationId`. `audit_search` and `GET /audit-events` filter by
  `client` and `grant`.
- **`plan_apply` is idempotent in the plan id** (§5): a retry by the same
  person through the same client returns the same operation. For an active
  plan, another person or another client of the same person gets
  `PLAN_BINDING_ACTOR`; once the plan is consumed, anyone but the applying
  actor and client gets `PLAN_ALREADY_USED`. The tool takes only the plan id.
- **Production by an agent.** The policy decision for a production plan made
  by an agent is `require` (human approval) when the other rules pass:
  `plan_apply` returns the
  operation `awaiting_approval` with `approvalUrl`
  (`<public origin>/approvals#operation=op_…`, [ADR-0029](../01-architecture/adr/0029-approval-link-from-mcp.md));
  the agent hands the link to its person, who approves in the Web App; an
  agent can never approve (§6). Nonprod plans need no approval.
- **`PLAN_DENIED`** for a denied plan (production without staging evidence,
  for instance): §3.4. The plan is returned with its explanation by
  `migration_plan`, and applying it is refused.
- **`HUMAN_APPLY_REQUIRED`** (HTTP 403, a tool error over MCP): a `critical`
  plan (for example a `lossy` rollback on production) may be proposed by an
  agent but is applied only by a person (CLI, or a Web App session for a
  released cooling operation) with a fresh re-authentication. A plan is
  bound to the caller who made it (§3.1), so the person cannot apply the
  agent's plan id (`PLAN_BINDING_ACTOR`); they make the plan again (for a
  rollback `exponetdb migration rollback <migration>`) and apply their own.
  The error carries the plan id and says so. It is given only when the
  class is the sole obstacle, and the refusal is audited as `authz.denied`
  (engine reason `client_kind`).
- **`operation_get` with `waitSeconds`** (at most 20) waits at most that long
  for the next change of the state, apply outcome or verification outcome and
  answers at once for a final state; it observes and never re-executes
  anything. A dropped request never cancels an accepted operation.
- **Cancel** (`operation_cancel`, `POST /operations/{id}/cancel`) is bound to
  the applying actor: the identity, the client kind **and** the registered
  client, as apply and withdraw are. Another client of the same person is
  `PLAN_BINDING_ACTOR` (a defect found by the Annex B sweep of Wave 7 and
  fixed in `application.ts`); an operation that has started is
  `OPERATION_NOT_CANCELABLE`.
- **Fail closed.** A plan whose audit event cannot be written is not made
  (§11). `mcp-data.int.test.ts` revokes the audit insert grant: a data read
  returns no rows and a plan fails.

## 13. Next step, approval and blocking on the operation read (maturation AGT, 2026-12-05)

**[DECIDED]** (maturation initiative, workstream AGT; provisional per
[`decisions.md`](../14-roadmap/maturation/decisions.md)) The operation read
(`Operation`, REST and MCP) carries three additive fields, computed in
`packages/application/src/views.ts` from stored facts only:

- `approval` `{required, given, outcome, expiresAt}`, present when the
  plan required approvals. `outcome` is `pending`, `approved`, `rejected`
  (a person's `rejected` row in `approvals.plan_approvals`), `expired`
  (`errorCode` `APPROVAL_EXPIRED`) or `withdrawn` (the requester canceled
  before a decision). Rejection and expiry both cancel with nothing run and
  consume the plan. `expiresAt` is set while pending: the request (or the
  end of the latest approval's cooling period) plus `APPROVAL_WINDOW_SECONDS`
  (§3.3), the same expression the expiry job uses.
- `blockedBy` `{operationId, state, actor}`, present when the operation is
  `queued` behind (`waitingFor`) an operation in `needs_attention`
  (`actor: person`) or `needs_reconciliation` (`actor: operator`). Such an
  operation keeps its exclusivity domains (§7). Behind `actor: person`,
  waiting alone does not end the queue (`resolution` is `ask_human`). Behind
  `actor: operator` a worker finds the outcome out by itself, and since
  2026-12-22 `resolution` is `wait`. That includes a `migration.apply`,
  `migration.resume`, `migration.give_up` or `migration.baseline` in `needs_attention` with an
  unknown outcome (§4.2), except one that stopped half-way outside a
  transaction, which needs a person (`migration.resume` or `migration.give_up`). The blocking
  operation holds the same domain (the same target), whose id `waitingFor`
  already names; its state adds no subject the caller cannot see.
- `resolution` (the `Resolution` of [`error-model.md` §3.1](./error-model.md)):
  `ask_human` while awaiting approval (with the deadline), when blocked by a person's decision, in
  `needs_reconciliation` (stop polling in a tight loop), in
  `needs_attention`, and after an applied change whose verification failed;
  `wait` with `pollAfterSeconds` while queued, running or verifying;
  `replan` after a rejected or expired approval, after a failure with
  nothing applied, and after a partial apply (`migration_resume_plan`);
  `none` when succeeded or withdrawn. Its `reason` is fixed server text.

- `failure` `{code, message, remediation?, changedBindings?}` on a
  failed, canceled, verification-failed or attention-needing operation with
  a catalog `errorCode`: the catalog's text (never stored exception text)
  and, for `PLAN_STALE` found at dispatch, the names of the bindings that
  changed (UXT-5 F5).

- `clientId` (UXT-5 F7): the registered client the operation was requested
  through (`null` for the Web App); `GET /operations?client=` and
  `operation_list {client}` filter by it, so two agents of one person tell
  their operations apart (`actor: self` stays the identity).

`nextAction` (what a person does) now answers `replan`, not `none`, for an
operation canceled by a rejected or expired approval; a requester's own
cancel stays `none`. Since 2026-12-23 only kinds that work on migrations
(`migration.*`, `ledger.*`) answer `resume` or `forward_fix`; a backup, a restore
drill, a node or a registry change that did not pass its verification answers
`inspect`, and `failure.remediation` and `resolution` carry a text of their own
(`packages/application/src/operation-advice.ts`): nothing there names `verify.sql`,
a resume plan or a forward fix. The list of operations filters by `planId` (REST
`GET /operations?planId=`, MCP `operation_list`): after a lost answer of an
apply, the plan's operation is found without guessing (the plan read also
names it, `operationId`). Tested in
`apps/server/test/mcp-lifecycle.int.test.ts` against PostgreSQL 17.

**[DECIDED]** (maturation AGT, UXT-5 round 2, 2026-12-06) Additive fields and texts
on the plan and operation reads:

- `actor.agent` (UXT-5 F8): `false` only for a person through the Web App or the
  CLI, `true` otherwise (an MCP client, a service, a REST API key). It is the
  policy fact `agent` as the read can state it from stored facts; an approver
  sees whether a person or an agent asked.
- `operation_list` items carry no per-migration detail (`migrations`,
  `verifications`); `operation_get` has it (UXT-5 F16). REST `GET /operations`
  is unchanged.
- An operation its requester canceled before it started names that in
  `failure.remediation` ("Canceled by its requester before it started; nothing
  ran and the plan is consumed"), not the approval rejection text (UXT-5 N6).
- `OPERATION_NOT_CANCELABLE` guides by the state it found (`details.state`):
  already canceled, succeeded, failed or verification-failed each say
  "nothing to cancel" with resolution `none` (UXT-5 N5).
