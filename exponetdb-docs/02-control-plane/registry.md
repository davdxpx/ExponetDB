# Registry

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 4 (core), Wave 5 (nodes), Wave 9/11 (placement changes) |
| Read before | [`../01-architecture/domain-model.md`](../01-architecture/domain-model.md) |
| Decision | [ADR-0004](../01-architecture/adr/0004-logical-targets.md) |

The registry is the single source of truth for what ExponetDB manages and where
it is. It answers one question for every request: *given the target a client
named, which database on which cluster, through which endpoint, with which
credential, under which policies?*

## 1. Resolution

```
"reosa/platform/production"
   │ parse path → (product, project, environment) → target tgt_…  (state must be active; an observed target is read while registered)
   ▼
current placement plc_… (generation 3) → database dbs_… ("reosa_production") → cluster cls_…
   ▼
endpoint selection for the access role:
   migrator / verifier / operator → direct endpoints only (private > public > local socket on agent)
   observer / reader             → direct endpoints (private > public); on a cluster without a direct endpoint, the observer only through its session-mode poolers (ADR-0039); health probes additionally run as observer on every registered endpoint, poolers included
   login                         → exponetdb_<role>, or exponetdb_<role>.<suffix> through a pooler endpoint with a login suffix
   ▼
credential crd_… (cluster, role, active version) → secret (observer: decrypted in worker and serve; all other roles: worker only)
   ▼
TargetSession (TLS verify-full, session guards, pinned settings)
```

**[DECIDED]**

- Resolution happens server-side only. Interfaces accept target paths or `tgt_`
  ids, never hosts or connection strings
  ([C-4](../00-product/constitution.md#c-4-logical-targets-are-stable-identities)).
- The resolved placement generation is attached to every plan and operation.
- A target in `registered` state can be inspected (with observer credentials) but
  not changed; it becomes `active` only after its identity marker is stamped and
  its credentials verified.
- **[DECIDED]** (ADR-0039, Wave 10) A target has a **mode**, chosen at
  registration and never changed (`registry.targets.mode`, Control Store
  guard `EXG10`): `managed` (the default, everything above) or `observed`.
  An observed target is never written to: no identity marker, no `exponetdb`
  schema, no ledger. It stays `registered` for its whole life (the guard
  refuses `active` and `suspended` for it) and ends by `decommissioned`. It
  allows the observer's reads only: health sampling, schema inspect,
  fingerprint and drift (on demand and scheduled), table and statement
  statistics, sessions and locks. Data reads, raw statements, every plan that
  writes (migrations, diagnostics actions, drift acceptance, a managed
  registration of the same target) and every non-observer session are refused
  with `TARGET_OBSERVED_ONLY` (409). Migration status and detail are refused
  the same way for now (the legacy-ledger view is Wave 10 W10-4). Its
  identity is the cluster's pinned `system_identifier` and the database oid
  recorded at the database's registration, checked on every observer session
  (`TARGET_IDENTITY_MISMATCH`, `details.reason: database_oid`); a mismatch is
  a critical health finding and never a suspension.

## 2. Registration flows

### 2.1 Agent-managed cluster (normal case for `db-01`)

1. Admin creates a **server** record (`db-01`, provider, location).
2. Admin creates an enrollment token; the node agent is installed and enrolls
   ([`../07-node-agent/enrollment.md`](../07-node-agent/enrollment.md)).
3. The agent reports the clusters it finds (`postgres-main`, version,
   port, data directory, `system_identifier`). The admin **confirms** each
   cluster; ExponetDB never auto-adopts a cluster. Confirmation pins
   `system_identifier`.
4. ExponetDB plans `postgres.roles.apply` for its own roles (observer, reader,
   operator, migrator, ledger owner), `postgres.hba.apply` and, if needed,
   `postgres.tls.rotate` (server certificate). Approval required (the cluster
   hosts production).
5. Admin registers **databases** (existing or to be created by the
   `postgres.databases.apply` capability).
6. Admin registers **targets**: `(project, environment) → database`. The
   `target.register` operation stamps the identity marker and initializes the
   `exponetdb` schema (ledger) as part of the same plan.

### 2.2 External cluster (no agent)

**[DECIDED]** (Wave 4; onboarding without hand-made SQL since Wave 9 order
A8). The walkthrough with commands and expected outputs is
[`onboard-external-cluster.md`](../12-operations/onboard-external-cluster.md).

1. Admin creates a **server** record (optional for an external cluster; the
   server cannot be added to the cluster record later).
2. Admin registers the cluster (`cluster register`): endpoint(s), CA bundle
   and, optionally, the server. **`cluster register` always creates an
   external cluster** (`management_mode = external`); the record keeps its
   server, mode and CA bundle for good (Control Store guard `EXG07`).
3. Admin declares the cluster's **tier** (`cluster declare-tier`, §4.1;
   production authority whichever value): an undeclared cluster counts as
   `prod`, so placing even a nonprod target on it needs production
   authority; declared `nonprod`, the environment decides.
4. ExponetDB generates the **bootstrap SQL** (`cluster bootstrap-sql`, with
   `--database` for databases not registered yet, `--project` for the
   execution roles of a project whose targets will live there, `--ledger`
   for the legacy ledger read); a person runs it with psql, sets each
   password with `\password` and runs it again whenever something is added
   (it is idempotent;
   [credentials-and-roles.md §8.1](../03-database-model/credentials-and-roles.md#81-bootstrap-sql)).
   `pg_hba` and the firewall follow
   [credentials-and-roles.md §8.2](../03-database-model/credentials-and-roles.md#82-pg_hba-and-network-for-an-external-cluster).
5. Admin enters each password once into the write-only credential endpoint
   (it is encrypted immediately; the Web App never displays it again); the
   worker verifies it over TLS.
6. ExponetDB connects as the observer, the admin **confirms** the cluster,
   which pins `system_identifier`; then databases and targets are registered
   as in §2.1, minus node capabilities (every node capability on an
   external cluster is `CAPABILITY_UNAVAILABLE`).

### 2.2.1 An observed target on a hosted provider

**[DECIDED]** (ADR-0039; the owner's Wave 10 order, W10-D3 and W10-D4)
A database on a hosted provider (REOSA production on Supabase until Wave 11)
is registered as an **observed** target: ExponetDB reads it as the observer
and writes nothing to it. The walkthrough with commands is
[`onboard-external-cluster.md` "A hosted provider: observe only"](../12-operations/onboard-external-cluster.md#a-hosted-provider-observe-only).

1. The cluster is registered with the provider's **session pooler** as its
   only endpoint (`kind: pooler`, `poolerMode: session`) when its direct host
   is not reachable (the provider's direct host is IPv6 only). A pooler that
   routes by the login name gets a **login suffix** (`loginSuffix`, pooler
   endpoints only, `^[a-z0-9]{1,40}$`, immutable): the login is
   `exponetdb_<role>.<suffix>`, the server-side `session_user` stays
   `exponetdb_<role>`, and a session whose server-side role is another one
   is refused (`TARGET_CREDENTIAL_INVALID`, `session_user`). The owner
   confirms the suffix against the live provider project at registration
   (a restored or forked project has the same identifier, oid and
   credential, ADR-0039 Consequences). A cluster of session poolers only
   serves observer sessions; every other role, the reader included, is
   refused (`REGISTRY_CONFLICT`, `cluster_pooler_only`). A cluster of
   transaction poolers only is refused at planning. shortcut: one active
   endpoint per `host:port` registry-wide (`endpoints_one_active_address`),
   so one cluster per provider pooler address; upgrade when a second
   project on the same pooler is observed.
2. The bootstrap SQL is generated with `--roles observer`: the observer role,
   its `pg_monitor` membership, its settings that a non-superuser may set and
   `CONNECT` on the named databases, nothing else. The provider's
   administrator (not a superuser, but allowed to create roles and grant
   `pg_monitor`) runs it after the owner approved its statement list.
3. Only the observer's credential is submitted and verified; the cluster is
   confirmed through the pooler, which pins its `system_identifier`.
4. The database is registered (its oid is recorded), then the target with
   `mode: observed`. The plan's analysis lists no writes. The operation proves
   the database on an observer session (pinned identifier, database name and
   oid), records the target and its placement, takes the registration
   snapshot as the observer (the drift reference) and leaves the target
   `registered`. Its verification reads again that nothing of ExponetDB is in
   the database. A registration whose snapshot failed is planned again for
   the same target; once the snapshot is stored, planning it again is
   `path_taken`.
5. The move to a managed target after the Wave 11 cutover is **not built**
   and is open ([OD-71](../00-product/open-decisions.md#od-71-wave-11-from-an-observed-target-to-a-managed-one)):
   a path is never reused, so a new managed target at the same path is
   refused by the Control Store; the recommended option is a one-way
   adoption of the same target onto a new placement.

**[OBSERVED]** (2026-11-03) The login suffix is proven at the session
specification only (unit and integration tests); no real Supavisor was
available, so the routing by the suffixed login is **not proven live**.

**[DECIDED]** (OD-54 option (a), the owner's Wave 9 Part B order of
2026-10-26) A cluster registered external later gains the node agent only
through the one-way operation `registry.cluster.adopt_agent` (§4.5). An
enrolled node on the same host does not change the record by itself: until
the adoption is applied, node capabilities stay unavailable for it.

### 2.3 Implementation (Wave 4)

**[DECIDED]** (Wave 4, `packages/registry`, Control Store schema `registry`,
[`control-database.md` §5c](./control-database.md#5c-implementation-wave-4).)

- Every registry change is a stored plan of a registry kind, applied with
  `POST /plans/{id}/apply` and executed by the worker: `registry.product.create`,
  `registry.environment.create`/`.update`, `registry.project.create`/`.update`,
  `registry.server.create`, `registry.cluster.register`/`.confirm`,
  `registry.endpoint.add`/`.retire`, `registry.database.register`,
  `target.register`/`.suspend`/`.resume`/`.decommission`. A plan records the
  exact rows it will write (new ids included) and the registry state it was
  made against; the kind re-checks that state at acceptance and under the
  locks (`PLAN_STALE`). Re-authentication within 300 seconds is required
  where a change moves where ExponetDB connects (cluster registration and
  confirmation, endpoints) or the tier of an environment changes.
- The system plans exactly one registry change itself: the suspension of an
  active target whose database no longer carries its identity, or whose
  address now reaches another cluster or database (health sampler,
  [`../10-observability/health.md` §3](../10-observability/health.md#3-named-conditions)).
  The worker plans and accepts `target.suspend` as the system actor (state
  reason `identity_mismatch`, the observed field in the plan analysis), at
  most one open suspension per target; the Operations Engine executes it like
  any other. Nothing is re-stamped; resuming, re-registering and
  decommissioning stay human decisions.
- An external cluster is registered `pending` with its CA bundle (PEM
  certificates only; every certificate is parsed, a private key is refused)
  and at least one direct endpoint. A DNS host is its own TLS server name; an
  IP host names the DNS name of its certificate. An address names one
  cluster registry-wide. An endpoint is never edited: a changed address is a
  new endpoint, then the old one is retired; the last direct endpoint of a
  cluster with live targets cannot be retired. **[DECIDED]** (verification
  campaign VC-074, 2026-11-02) Planning an endpoint of a confirmed cluster
  probes the address with the cluster's observer credential: another
  `system_identifier` is refused `CLUSTER_IDENTITY_MISMATCH` naming both; the plan
  shows `probe: matches` or, for an address that cannot be reached,
  `probe: unreachable`; a pending cluster has no identity to compare and is not
  probed. The apply does not probe again (the plan expires in minutes). The probe is one TLS and
  authentication attempt (bounded by the connect timeout) to an address the planner chose,
  made inside the planning request: the permission to plan an endpoint is an administrator's,
  and a refusal other than "unreachable" (TLS, credential) is returned as it is.
- Credentials: the person runs the role bootstrap SQL (no password; psql
  `\password` sets each one) and submits each password once through the
  write-only endpoint (Web App, re-authentication). `serve` encrypts it at
  once as the next version of the role's `pg_credential` secret (observer:
  consumer `observer`; every other role: consumer `worker`, which `serve` may
  insert but never read) and records it `pending`; a new submission
  supersedes a pending one. The worker logs in with it over verified TLS and
  checks the role's attributes and memberships against the documented least
  privilege (no superuser, no `CREATEDB`, `CREATEROLE` or `REPLICATION`,
  `BYPASSRLS` only for reader and verifier, exactly the documented
  memberships with their inherit and set options); success activates it and
  retires the credential it replaces in one transaction. Only the observer
  can be submitted before the cluster is confirmed.
- Confirmation reads the cluster's `system_identifier` through an observer
  session on the `postgres` database and pins it once. It refuses the
  cluster that hosts the Control Store (`TARGET_REGISTRATION_REFUSED`,
  `cluster_hosts_control_store`), a `system_identifier` already pinned by
  another cluster record, and, when the person states the identifier they
  expect, any other one (`CLUSTER_IDENTITY_MISMATCH`). Every later session
  is guarded by the pinned identifier: an address that now reaches another
  cluster is refused, never re-pinned.
- A database is registered by name on a confirmed cluster; its oid, owner,
  encoding and collation are observed. Registration refuses a database whose
  oid changed since (dropped and created again under the same name).
- `target.register` is the only write to a managed database in Wave 4:
  (1) the Control Store records the target `registered` at generation 1
  and its first placement; (2) a migrator session takes the target's schema
  lock and stamps the identity marker and the empty ledger in one
  transaction, refusing a Control Store (any of its schema signs, whatever
  the database is called), another installation's or another target's
  marker, another generation and an `exponetdb` schema without a marker;
  (3) a fresh observer session reads everything back (marker field by
  field, ledger shape, cluster identity, database oid); (4) diagnostics
  takes the registration snapshot and, when complete, stores it as the
  registration baseline; (5) only then the target becomes `active`. A
  failure after the stamp leaves the target `registered` and the operation
  `verification_failed`; planning it again resumes the same target and
  placement (the stamp is then a no-op). Planning already inspects the
  database through an observer session and refuses every case above before a
  plan exists; production registration requires an approval and
  re-authentication (`target.register-prod-approval`).
- **[DECIDED]** (maturation DBX, UXT-2 round 2 F-N1) A registration that did
  not happen is `failed` with its cause, never an unknown outcome. Planning
  and the stamp's preflight (before step 1) refuse a database where the ledger
  owner lacks `CREATE` (`TARGET_REGISTRATION_REFUSED`
  `ledger_owner_cannot_create`: the cluster's bootstrap SQL grants it per
  registered database, so it is run again after a database is registered);
  nothing is recorded. **[DECIDED]** (2026-12-23) They also refuse a database
  where an enabled event trigger calls a function that a role other than a
  superuser owns (`event_trigger_function_owner`): the ledger is created with
  the rights of its own owner, and a function there runs in that session. A
  superuser's function, such as one that enables row security on new tables,
  stays allowed. An observed target is written nothing and not asked. A stamp transaction that fails before `COMMIT` was
  rolled back by the server, so the operation is `failed`/`not_applied` with
  `stamp_failed`, and the target and its placement stay `registered` on
  purpose (the remediation says so): planning the same database again with
  the same path (product, project, environment) resumes it, and another path
  for that database is refused while it is placed there. Only a failure of
  `COMMIT` itself leaves the outcome to reconciliation; a failure to release
  the schema lock after a failed stamp never replaces `stamp_failed` (it is
  recorded as the step `schema_lock_release_failed`; the server releases the
  session's advisory lock when the session ends; REV-DBX R3-2). Each reason has its own remediation
  ([`error-model.md`](./error-model.md)). A database placed for a target that
  is still `registered` reports `placement.targetState: registered`; the Web
  App's register page offers it as "registration not finished" with the path
  it resumes, never as a real target.
- A target path names one logical target forever: a decommissioned target
  keeps it (the Control Store refuses a new target at that path).
  Decommissioning ends the placement and changes nothing in the database;
  its identity marker stays, so the database cannot be registered as
  another target by accident.
- Resumption checks the marker on the database before writes are allowed
  again. **[DECIDED]** (G4 correction, 2026-10-07) The connector hands out
  a write-capable session (migrator, operator) only for an `active` target
  (`TARGET_SUSPENDED` with the suspension's reason otherwise) and only after
  the marker proves the target (C-27); registration and resumption open
  their own sessions and prove the marker themselves. The operator, like the
  migrator, has `SELECT` on the marker for this.
- A cluster that hosts the Control Store is refused at confirmation and at
  target registration, at planning and again at execution (D11), so a
  cluster that became one after planning is never managed either.
- Authorization chains come from the registry (`registryChains`): a target
  resolves to its product, project, environment and tier; a cluster or
  server has no product chain (global bindings only) and its tier
  ([authorization.md §1](../08-auth-and-security/authorization.md)): a declared
  `prod` counts like a production target.
  The target list applies the caller's covering bindings and a delegated
  grant's target and tier restrictions in SQL, so neither an item nor the
  cursor names a target the caller cannot see. The product and project
  lists do the same in SQL: a global binding sees everything, a product
  binding its product and projects, a project, environment or target
  binding the product it lies in and the projects it reaches (an
  environment reaches every project of its product). A restricted
  delegation (a target list or a single tier) is refused on both lists, as
  on `product.get` and `project.get` (`restricted_scope`,
  [authorization.md §1.2](../08-auth-and-security/authorization.md)).
- Cursors are opaque, from the contract's alphabet `[A-Za-z0-9_-]`
  (`r1_` plus the base64url of the last id; `d1_` plus an offset for schema
  search); a cursor that is not one is `VALIDATION_FAILED`.

## 3. Changing where a target lives

A switch of a whole server to a copy restored from its own backup keeps the
cluster and follows [ADR-0047](../01-architecture/adr/0047-switch-to-a-restored-copy.md).

**[PLANNED]** (Wave 9/11) A **placement move** is a `critical` operation with
steps:

1. Prepare the destination database (restore from a verified backup, or
   dump/restore, or logical replication catch-up; separate operations).
2. Verify the destination: fingerprint equals source (or explained difference),
   ledger state equal, row-count sanity per table, extension versions, roles
   (cluster fingerprint vs desired state).
3. Switch: new placement with `generation + 1`; identity marker re-stamped at the
   destination; the old database's marker is changed to `decommissioning` so that
   it can never again pass a write guard for this target.
4. All active plans for the target become stale.
5. Consumers are told the new connection details through their own deployment
   (ExponetDB does not rewrite consumer configuration); the target's status shows
   which consumer sessions still connect to the old placement (from
   `pg_stat_activity` on the old cluster) so that the cutover is observable.

## 4. Tier derivation

**[DECIDED]** Tiers are configured on environments and derived for physical
objects ([C-24](../00-product/constitution.md#c-24-production-is-its-own-authorization-tier)):

- target tier = its environment's tier;
- cluster tier = max tier of targets placed on it;
- server and node tier = max tier of clusters on it, of clusters it is a
  member of (§4.6) and of clusters whose backup policy names its node for restore drills
  ([ADR-0044](../01-architecture/adr/0044-restore-drills-on-another-machine.md)); for authorization a
  cluster with neither a live target nor a declaration makes it `prod`.

The derived tier is recomputed on every placement change and is part of the
authorization of every cluster, server and node operation; the declared
tier (§4.1) counts there as well, and the stricter of the two governs
([authorization.md §1](../08-auth-and-security/authorization.md)). **[OBSERVED]**
(owner's Wave 9 order §6, 2026-10-21) `db-01` runs and hosts
`reosa_staging`; **[PLANNED]** `reosa_production` moves onto the same cluster
in Wave 11 (OD-7b), which then is `prod` tier as a whole
([`../01-architecture/control-plane-and-data-plane.md` §2.1](../01-architecture/control-plane-and-data-plane.md#21-v1-topology)).
Until then the derived tier of the staging cluster is `nonprod`; its declared
tier (§4.1) is the owner's choice when it is registered.

### 4.1 The declared intended tier of a cluster (OD-22)

**[DECIDED]** (owner decision 2026-10-13, [OD-22](../00-product/open-decisions.md#od-22-authority-needed-to-register-a-database-whose-intended-tier-is-unknown)
extended, S4; implemented in Wave 8 part 2) The derived tier says what a
cluster hosts; it cannot say what a cluster is *for* before its first
production database is placed. A cluster therefore also carries a
**declared intended tier**, a registry fact with its own authority:

- `declaredTier` is `prod`, `nonprod` or `null` (undeclared). A cluster
  is registered undeclared; a person declares it through the plan
  `POST /clusters/{id}/declared-tier` (`registry.cluster.declare_tier`,
  class `high`, re-authentication at apply), executed by the worker.
  The cluster view shows it next to `derivedTier`.
- Declaring or changing it always needs production authority
  (`registry.manage` at the production registry tier), whichever value is
  set: moving a cluster out of production is a production decision too.
  The plan records the tier `prod`.
- A declared tier is never removed again, a retired cluster keeps its
  own, and each declaration is its own operation (the Control Store guard
  `clusters_tier_guard`, bundle `cluster-declared-tier`).
- What it decides: registering a database of the cluster as a target
  needs production authority when the cluster is declared `prod`,
  whatever environment the database is placed in; on a cluster declared
  `nonprod` the environment's tier decides; an **undeclared** cluster
  counts as `prod` (fail closed: OD-22's rule of 2026-10-12 that a
  production registration is never allowed with nonprod authority alone,
  and the tier of an undeclared cluster is unknown). Every other cluster
  action uses the cluster's registry tier: `nonprod` only when declared
  `nonprod` and hosting no production target
  ([authorization.md §5.1](../08-auth-and-security/authorization.md#51-the-registry-tier-of-registrymanage-od-22)) A plan of such an action records that registry
  tier as its subject tier, so the plan shows a cluster declared `nonprod`
  as non-production and only an undeclared cluster as "tier not known"
  (maturation DBX, UXT-2 round 2 F-N4; authority is resolved from the
  registry facts either way). Declaring a tier or a memory limit stays a
  production decision whichever value is set, so those plans show `prod`.
- It never changes a target's tier: a staging database on a cluster
  declared `prod` is still a `nonprod` target for migrations, policy and
  data reads (database-level actions use the target's tier, §5 of
  authorization.md). It changes who may *place* it.

**[DECIDED]** ([OD-68](../00-product/open-decisions.md#od-68-memory-of-a-data-read-on-the-target) (b),
2026-11-02) A cluster also carries a **declared memory limit**, a registry
fact with the same authority: `memoryLimit` is `cgroup` (the PostgreSQL
service runs under a memory limit), `overcommit` (the host runs
`vm.overcommit_memory=2`), `none` or `null` (undeclared). A person declares
it through the plan `POST /clusters/{id}/memory-limit`
(`registry.cluster.declare_memory_limit`, class `high`, re-authentication,
production authority whichever value: the declaration lets agents read rows).
Without `cgroup` or `overcommit`, a row read of the cluster's targets carries
the warning `target_memory_unlimited` for a person and is refused
`DATA_READ_NOT_PERMITTED` for an agent: PostgreSQL has no per-query memory
limit, and an exhausted server without one restarts every session of the
cluster. Like the declared tier, it is never removed, a retired cluster keeps
it, and the Control Store guard admits each declaration only from its own
operation (bundle `cluster-memory-limit`).

Tests: `apps/server/test/http-registry-tier.int.test.ts`,
`packages/auth/test/registry-tier.test.ts`,
`packages/control-store/test/registry-schema.int.test.ts`.

### 4.2 Execution roles per environment and declared exceptions (Wave 9)

**[DECIDED]** (Wave 9 Part A, [ADR-0034](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md),
[`../03-database-model/credentials-and-roles.md` §3.1, §3.2](../03-database-model/credentials-and-roles.md#31-execution-roles-per-environment))
Two registry records refine a project's execution roles:

| Record | What it holds | Changed by |
|---|---|---|
| `registry.execution_role_bindings` | per (project, environment of the project's product, alias of the project map) the PostgreSQL role, with the operation that set it and, once replaced or removed, the operation that ended it (nothing is deleted) | `registry.execution_role_binding.set`: the environment's whole set, replaced |
| `registry.execution_role_exceptions` (`rxe_…`) | a person's declaration that one role may carry `BYPASSRLS` as an execution role of the project in one environment: role, reason, optional review date, `active` or `revoked`, a revision, who declared and revoked it | `registry.execution_role_exception.declare`, `.revoke` |

All three operations are `registry.manage` at the **environment's** tier
(the subject is the environment), high, re-authenticated and human only;
declaring or revoking on a production environment also needs an approval
(`registry.execution-role-exception-production`). An environment subject
passes only an unrestricted grant: a tier-restricted CLI grant changes
neither, and a person whose bindings do not cover the environment does not
see it (`NOT_FOUND`). Control Store guards check the environment's product,
the operation's kind, that an ended binding and a revoked declaration never
change again, that a declaration's attributes are exactly `{bypassrls}` and
that a role is never a predefined or ExponetDB role; an environment keeps
its tier while it binds execution roles or holds an active exception
(`tier_in_use`, and a trigger on the environments table). `GET
/projects/{projectId}/execution-roles` (`migrations.read` on the project)
shows the default map, each environment's bindings and effective map, and
the declarations; the CLI's `project execution-roles` and `project
role-exception` commands use it.

### 4.3 Correcting a wrong registration (Wave 9)

**[DECIDED]** (Wave 9 Part A, A7) A registration on the wrong database is
corrected through operations, never by editing the Control Store: the
target is decommissioned (`target.decommission`, which ends its placement
and leaves the database and its marker untouched), then the database record
is retired (`registry.database.retire`, `POST
/clusters/{id}/databases/{databaseId}/retire`, CLI `cluster database
retire`; `registry.manage` at the cluster's tier, re-authenticated, human
only, audited). Retirement is final and refused while the database is a
current placement (`database_in_use`, and the Control Store guard EXG09);
nothing changes on the cluster. **[DECIDED]** (review round 2) A target
registration locks the database row (`FOR SHARE`) before it places the
target, so a retirement and a registration of the same database never both
commit: whichever comes second waits, and its guard (EXG09 or EXG11) then
sees the other's result. Afterwards the same name on the cluster
registers again, for example after the database was re-created with a new
oid (`databases_one_registered_name` covers registered records only).

### 4.4 Retiring a server or a cluster

**[DECIDED]** (the owner's UI/UX order of 2026-10-26, §8A) A server or a
cluster leaves ExponetDB by operation, **bottom-up and never by cascade**.
"Remove from ExponetDB" retires the registry record (final; the record and
its history stay); it never drops a database, stops a cluster, deletes a
machine, its files or a bucket, and it erases no secret. A physical deletion
would be its own hosting operation and is not part of ExponetDB.

| Step | Operation | Refused while |
|---|---|---|
| 1 | `target.decommission` for each target placed on the cluster's databases (or a reviewed move, when one exists) | the target is not active, suspended or registered |
| 2 | `registry.database.retire` for each registered database | it is a current placement (`database_in_use`) |
| 3 | `registry.cluster.retire` (`POST /clusters/{id}/retire`, CLI `cluster retire`) | a database is registered on it, a credential submission is being verified, a node job on its host (agent-managed) or an operation naming it is open, it has a member (§4.6) (`cluster_in_use`) |
| 4 | `node.revoke`, then `node.decommission`, for the server's node | the node's own transitions (revoked is not decommissioned) |
| 5 | `registry.server.retire` (`POST /servers/{id}/retire`, CLI `server retire`) | a cluster on it is not retired, it is a member of a cluster (§4.6), a node on it is live or revoked, an enrollment token for it can still be redeemed, a node job or an operation naming it is open (`server_in_use`) |

- **What goes with a cluster.** Its active endpoint and credential records
  only say how to reach it: the cluster's retirement retires them in the
  same operation and lists them in the plan (`analysis.retiredWith`). Their
  secret versions stay in the secrets store under its own retention. The
  plan binds them too (`expectedState.retiredWith`: their total and ids, at
  most 50 per kind named): an endpoint or credential added or retired after
  the plan was made makes the apply `PLAN_STALE` (binding `retiredWith`),
  and the worker compares again under the row lock, so no record goes with
  the cluster that the approver did not see.
- **A retired server gets no child.** `registry.cluster.register` on it is
  refused by its planner (`server_retired`) and goes stale at apply when the
  server is retired after the plan was made (binding `serverState`);
  `node.enroll` likewise (`server_retired`; binding `server` at apply), and
  the worker refuses its token record on a retired server.
- **Authority.** Both kinds are `high`, human only, `registry.manage`
  (a cluster at its registry tier, a server at production authority: a
  server that may host production is treated as production), with
  re-authentication within five minutes. No approval rule applies yet, as
  for database retirement (a gap recorded in `PRE-WAVE-11-REVIEW.md`).
- **What blocks, read first.** `GET /servers/{id}/retirement` and `GET
  /clusters/{id}/retirement` (`registry.manage`, human) answer what a
  retirement would meet now: the blockers by kind (at most 50 named per
  kind, with the total), what goes with a cluster, the retired children
  that stay as history, and the backup engine's answer. The read is a
  comfort view: the planner, the kind's bindings at apply (a change makes
  the plan `PLAN_STALE`) and the worker under the row lock check again,
  with the same queries. An open operation names the subject when its plan
  body's `subject` does; a stored body that holds an escaped NUL
  (`\u0000`, valid JSON that `jsonb` refuses) never makes the read fail.
- **Backups.** The retirement asks a port for the backup bindings of the
  subject. The port is required wherever a retirement is read, planned or
  applied: the composition root passes one instance (`BACKUP_BINDINGS`,
  `apps/server/src/composition/registry.ts`) to the preflight, the planners
  and the registry kinds of every process. Before Wave 9 no backup record
  exists in the Control Store, so that instance is `noBackupEngine`, the
  answer is `not_installed` and nothing blocks. Wave 9 Part B provides
  the engine's answer; `blocking` or `unknown` refuses the retirement (a
  backup repository with retention or a running restore is never orphaned
  by a registry change). **[OPEN]** whether a retirement should wait for
  Wave 9 instead (recorded for the owner in `PRE-WAVE-11-REVIEW.md`).
- **The Control Store enforces it** (bundle `registry-retirement`):
  `registry.servers` gains `state` (`active`, `retired`), `retired_at` and
  `retired_by_operation_id`; the server guard (EXG06) lets a server record
  change only by that one move and refuses it while a child is live;
  `registry.clusters` gains `retired_at` and `retired_by_operation_id`, and
  a second guard (EXG07) refuses a cluster's retirement while a registered
  database, an active endpoint or a pending or active credential is left.
  The two `SECURITY DEFINER` parent locks run with `search_path =
  pg_catalog, pg_temp`.
  A cluster that was never confirmed can be retired too: its rule "pending
  exactly when no system identifier" holds for clusters that are not
  retired.
- **Races.** A new child locks its parent row `FOR SHARE` (clusters on a
  server; databases, endpoints and credentials on a cluster) and needs it
  live; the retirement takes the row's update lock and its guard takes the
  row `FOR UPDATE`, which also waits for an enrollment token's foreign-key
  lock; `node.enroll` checks its server `FOR SHARE` (the nodes schema keeps
  the triggers its frozen bundle pins). Whichever comes second waits and
  then sees the other's commit, so a retired parent never gets a live child
  (integration tests, both orders, each waiting for the one transaction
  that holds the lock: a cluster's new endpoint and a server's new cluster
  in `packages/registry/test/registry-retirement.int.test.ts`, a server's
  new enrollment token in `packages/nodes/test/retired-server.int.test.ts`).
  A token's redemption is not locked that way: the frozen `nodes.enroll`
  checks the token's expiry before it inserts its node, so the guard and
  the preflight hold a token that ran out less than five minutes ago as
  redeemable still (the margin covers the gap between the two clock reads;
  a reveal of a created token likewise).
- **The Control Store's own cluster** can never become an active cluster
  (confirmation refuses its system identifier), so no target, database or
  backup of it is ever managed; retiring a pending registration that
  points at it changes nothing outside the registry.

### 4.5 Adopting an external cluster by the node agent

**[DECIDED]** (OD-54 option (a), the owner's Wave 9 Part B order of
2026-10-26, §1 item 3; [open-decisions.md](../00-product/open-decisions.md#od-54-how-an-external-cluster-gains-the-node-agent))
The only state change of a cluster's `management_mode`: `external → agent`,
once, never back. The walkthrough is
[`onboard-external-cluster.md` §7](../12-operations/onboard-external-cluster.md#7-adopting-the-cluster-by-the-node-agent).

- **The operation.** `registry.cluster.adopt_agent` (plan
  `POST /clusters/{id}/agent-adoption`, CLI `cluster adopt-agent`, no MCP tool), class
  `high`, human only, `registry.manage` at the **production** registry tier
  whatever the cluster's tier (an undeclared cluster included), a fresh
  re-authentication at apply, audited (`registry.cluster.adopt_agent` with
  the node, the server, the local instance and the mode and server before
  and after). The rule `registry.cluster-adopt-agent-approval` adds a human
  approval unless the cluster is declared `nonprod` and hosts no production
  target (an undeclared cluster's tier is unknown and needs it). The
  request carries `acknowledgeOneWay: true` and, optionally, the node.
- **Preconditions** (checked at plan, at acceptance, at the start and again
  under the row locks; the plan fails `PLAN_STALE` when any of them moved).
  The cluster is `active` and `external` (`cluster_not_external`,
  `cluster_not_confirmed`, `cluster_retired`). The node is enrolled and live:
  `active` or `degraded` with a heartbeat within four intervals
  (`node_not_served`); it is the node of the cluster's server, or, for a
  cluster registered without a server, the one live node that reports the
  cluster, whose server becomes the cluster's (`cluster_unmapped` for a node
  of another server or none). Its last report (`hello`) names the cluster's
  `system_identifier`, pinned at confirmation, **exactly once**
  (`cluster_unmapped` for none, `cluster_ambiguous` for more: a standby or a
  copied data directory on the host, or two hosts that claim the cluster).
- **Bindings.** The plan binds the cluster's mode, state, pinned
  `system_identifier` and server, and the node, its server and the reporting
  local instance (`localName`). The apply locks the cluster row `FOR UPDATE`
  and the node row `FOR SHARE` before it checks them again.
- **The write.** `management_mode = agent`, the server (kept, or the node's
  when the cluster had none), `adopted_at` (database clock),
  `adopted_by_operation_id` and `adopted_node_id`. Nothing else: the cluster
  keeps its id, CA bundle, endpoints, credentials, databases and history,
  and every target keeps its placement, generation and identity marker
  (asserted by the integration test). Active plans of the cluster's targets
  stay valid; node capability plans become possible.
- **Idempotent.** Applying the plan again returns the same operation; a
  re-run of that operation after its commit writes nothing; a new plan on
  the adopted cluster is `cluster_not_external`.
- **The Control Store guard.** Bundle
  `01M5X840BMQPER7PK6WH64NR2J_cluster-agent-adoption` (additive) replaces
  the frozen registry bundle's `cluster_guard` with the same rules plus the
  one admitted change of server and mode: `external → agent` on an active
  cluster, by an operation of the kind `registry.cluster.adopt_agent` (one
  operation adopts one cluster), onto the cluster's own server or, when it
  had none, the node's, with the server active and the node enrolled, live
  on that server and reporting the pinned `system_identifier` exactly once
  (server and node rows locked `FOR SHARE`). `agent → external`, a second
  adoption, a server change and any direct update are refused (`EXG07`);
  only `exdb_worker` may write the columns.
- Tests: `packages/registry/test/cluster-adopt-agent.int.test.ts` (real
  PostgreSQL), `packages/policy/test/registry-rules.test.ts`.

### 4.6 The members of a cluster

**[DECIDED]** ([ADR-0043 §1](../01-architecture/adr/0043-second-server-and-switchover.md))
A member is a server that holds a standby of the cluster. The primary is the
cluster's `server_id` and never a member. A membership is a record of what a
person approved; nothing observed is stored in it, and neither operation
changes anything on a host.

- **The operations.** `registry.cluster.member.add` (`POST /clusters/{id}/members`,
  CLI `cluster member-add`) and `registry.cluster.member.remove`
  (`POST /clusters/{id}/members/{serverId}/remove`, CLI `cluster member-remove`),
  no MCP tool. Both are class `high`, human only, `registry.manage` at the
  **production** registry tier, a fresh re-authentication, audited, and need an
  approval unless the cluster is declared `nonprod` and hosts no production
  target (`registry.cluster-member-approval`).
- **Adding** needs an active cluster that the node agent manages, an active
  server that is not the primary and not a member already, no other member of the
  cluster (one for now, `cluster_has_member`), and a live node of
  that server whose last report names the cluster's `system_identifier` exactly
  once. The plan binds all of it and the cluster's tier; it is checked again at
  acceptance, at the start and under the row locks (`PLAN_STALE`).
- **Restore drills.** A server that holds the cluster is no place for its drills
  (`drill_node_holds_cluster`). When the backup policy names the new member's node, the plan
  says that they do not run (`restoreDrillsRefused`).
- **The tier of the server is at least that of the cluster** from the same
  transaction on, in what is shown, in authorization and in every policy
  decision about a node-wide change: `server-tier.ts` in `packages/registry` and
  `nodePolicySubject` in `packages/nodes`, both with the view
  `registry.server_clusters`; both count a drill policy too (§5). A node-wide operation planned before is
  checked again when it is applied and when it starts: with stricter
  requirements it is refused and planned anew. An operation that already runs
  goes on. A cluster declared `nonprod` without a target gives the server no tier
  to show, as it does for its primary. A change of one named cluster keeps the tier of that cluster.
- **Reads.** The node of a member answers `replication.inspect@1` for the
  cluster; every other capability goes to the primary's node only
  (`node_not_of_cluster`). The list
  shows `not_checked` until that node was asked after the server became a
  member, then `streaming` or `not_streaming` with the time of the answer. The
  same system identifier does not prove that a server follows: a copied data
  directory has it too.
- **Side by side.** `GET /clusters/{id}/replication`, CLI `cluster replication` and the
  cluster page show the primary and the members with each one's last answer and its time.
  `streaming` alone does not prove that a standby receives from this primary. `comparison` puts its
  answer beside the primary's last one, when the two are at most ten minutes apart (`follows.ts`).
  It `follows` (`yes`) when it streams, on the same **timeline**, through a **slot** of that name
  that is in use on this primary, and its **replay** had reached what the primary had written
  before, or, behind that, moved since the answer before. The last answer is the one asked for last,
  and the order of two answers comes from the Control Store's clock (asked and arrived), never from
  the clocks of the hosts. A check fails only when the data came from another server (no such slot on
  the primary between two moments at which the standby streamed through it, or more WAL than the
  primary had written later) or the primary was put back to an earlier state (more WAL). A primary that
  was put back and has written past the standby since shows nothing any more. Everything else is `unknown`: a standby without a slot, one that waits,
  is paused, or still streams an earlier timeline, and one that was ahead some minutes ago. The system
  identifier is checked by the node agent with each question.
  One false `no` is left: a slot dropped and made again under the same name between two answers; ask
  the primary and then the standby again.
  Not proven by it: that both have the same data. A standby can read on from a primary that was put
  back to an earlier state, without a lag, and keep rows the primary never had
  ([ADR-0043 §7](../01-architecture/adr/0043-second-server-and-switchover.md#7-creating-checking-and-rebuilding-a-standby)).
  Nor that it is this server: a copied server that writes on and has a slot of the same name looks
  the same until a standby's position is beyond the primary's. Slots that ExponetDB creates never share a name.
  `lowerSettings` names the settings of ADR-0043 §7 that are lower than on the primary. "Check now"
  asks the primary first. The comparison is shown to a caller who may read both servers.
  A standby on another
  timeline than the primary last named reads `other_timeline`. The time is when the server
  was read, never later: an answer a node delivers late does not look fresh.
  A primary where the registry has a member reads `unexpected_role`: two servers that both
  accept writes hold different data. The server page names the clusters of which it holds a
  standby (`memberOf`).
- **Removing** ends the record, which stays as history; the server can become a
  member again. It works when the node is gone; a standby that ExponetDB
  copied is stopped first (§4.7). A standby on the server keeps
  running and keeps the data, so remove it there first. The plan says whether the
  server's node reported the cluster when it last connected, and when that was
  (`clusterOnServer`: `reported`, `not_reported`, or `unknown` without a live node). It never
  refuses for that. Heartbeats do not renew the report: restart the agent for a new one. `not_reported` is
  no proof either, because an agent whose PostgreSQL is stopped reports no cluster. A server or a cluster
  with a live membership is not retired (blocker `cluster_member`).
- **The Control Store guard.** Bundle `cluster-members` (additive) refuses
  whatever a process sends, also when two transactions meet: the primary as a
  member, a member as the cluster's server, a second live member of a cluster, a change
  of a row other than its state (§4.7) and its one removal, and a retirement with a
  live membership (`EXG06`, `EXG07`). The rules that read memberships work under
  READ COMMITTED only and refuse another isolation level.
- Tests: `packages/control-store/test/cluster-members.int.test.ts`,
  `packages/registry/test/cluster-members.int.test.ts`, and through REST and the
  worker `apps/server/test/node-operations.int.test.ts` and
  `apps/server/test/node-agent-update.int.test.ts`.

### 4.7 The records of building a standby

**[DECIDED]** (2026-12-24, [ADR-0043 §7](../01-architecture/adr/0043-second-server-and-switchover.md#7-creating-checking-and-rebuilding-a-standby))
Bundle `standby-records` (additive) and `packages/registry/src/standby.ts`.
The operations that write them: `cluster.standby.stop` and `.erase`
(`packages/nodes/src/standby-removal.ts`), **[PLANNED]** `.create` and `.rebuild`; no interface
offers one yet.

- **Epochs** (`registry.cluster_epochs`): the numbers that order the steps of a cluster's
  servers. They only grow, one per operation, and are never deleted. An operation may start
  above what a host recorded, at most a million above the last one.
- **The state of a member.** A member that a person recorded (§4.6) is `active` and has no
  epoch. One that ExponetDB builds has the epoch and the operation that set its state:

  | From | To | By | Needs |
  |---|---|---|---|
  | no member | `building` | `cluster.standby.create` | a live node on the server, which need not report the cluster yet |
  | any | `building` | `cluster.standby.rebuild` | a live node on the server and no other member |
  | `building` | `active` | the operation that builds | a copy of its epoch that succeeded |
  | `building` | `active`, `stopped` | a rebuild that failed | what the host found in the place; the member was recorded by a person or a copy on this server succeeded once |
  | `building`, `active` | `stopped` | `cluster.standby.stop` | the member is being built, or a copy on this server succeeded once |
  | `stopped` | removed | `cluster.standby.erase`, or `registry.cluster.member.remove` | by record only without a live node on the server (`member_has_standby`): that the data went with the host is then the word of the person |
  | `building` | removed | the creation that began it, after the host confirmed that nothing is left | |

  A change by `cluster.standby.*` needs the newest epoch of the cluster, because a host would
  refuse an older one, and so does the start of a copy. Only a creation that takes back its own
  membership does not. An operation takes its epoch as late as it can: one that is taken and not
  used keeps an earlier operation from finishing, and then the standby is built again or stopped. In every state the server counts as a holder of the cluster's data (§4.6): its tier does
  not fall while a copy, or half of one, may be there. While a copy is open or its state is
  unknown, the member does not change. A standby that ExponetDB copied cannot be removed by
  record before it was stopped, because its slot on the primary would stay; one that a person
  recorded can while it is `active` and no copy on its server ever succeeded, also after a
  rebuild of it failed.
- **Base copies** (`registry.standby_copies`): one per epoch, at most one per cluster that is
  not known to be over. A copy keeps its identity and the job that started it, a finished one
  never changes, and one that did not succeed names its reason. When a host is gone for good
  with a copy open, the operation has to record it as `lost`; until then the member does not change.
  A copy is recorded as `failed`, `canceled` or `lost` only when its host confirmed that it can
  no longer take the place, or is gone for good: a finished copy is never corrected, and the
  rules above read from it whether ExponetDB's data and slot can be there. It is not a row of `backups.runs`: that
  table admits one open run per cluster, and a copy of many hours would hold up the nightly
  backup.
- **One at a time.** The operations hold `cluster:<id>:replication`
  ([`operations-engine.md` §7](./operations-engine.md#7-exclusivity-domains)).
- Tests: `packages/registry/test/standby-records.int.test.ts`.

## 5. Registry and REOSA's infrastructure register

**[OBSERVED]** REOSA already keeps an infrastructure register in its admin
console (`infra_components` with internal addresses, Coolify server ids, backup
targets, `last_restore_verified_at`, health checks; `REOSA/reosa-docs/27-infrastructure/README.md`),
with the explicit rule that "two registers would be exactly the duplicate".

**[DECIDED]** ExponetDB does not read REOSA's register (C-2). For database
infrastructure (database servers, clusters, databases, targets, backups, restore
drills), ExponetDB's registry is the source of truth. REOSA's register may
**link** to ExponetDB objects by their stable ids and display their state through
the SDK. How REOSA restructures its register is REOSA's decision; the
recommendation is in [`../13-integrations/reosa-integration.md`](../13-integrations/reosa-integration.md).

## 6. API surface (summary)

Registry writes are admin operations (`registry.manage` at the action's
registry tier, §4.1), planned and audited.
Reads are available to `targets.read` with grant restrictions applied. See
[`../06-rest-api/resources.md`](../06-rest-api/resources.md#registry).
