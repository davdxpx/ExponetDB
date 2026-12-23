# Onboard an existing self-managed cluster

| Field | Value |
|---|---|
| Status | **[DECIDED]** Wave 9 Part A (order A8), 2026-10-22 |
| For | an operator who brings an existing PostgreSQL 16, 17 or 18 cluster under ExponetDB without the node agent |
| Rules | [credentials-and-roles.md §8](../03-database-model/credentials-and-roles.md#8-external-clusters-no-node-agent), [registry.md §2.2](../02-control-plane/registry.md#22-external-cluster-no-agent) |

Never used ExponetDB before? [Getting started](../getting-started.md) does the same
steps once with a throw-away server.

The cluster stays the operator's: ExponetDB manages no role desired state,
`pg_hba`, TLS or configuration on it, and it never holds a superuser
credential. What ExponetDB needs is five login roles it can verify over TLS,
the right to `SET ROLE` into the project's execution roles, and the
registry records that tie a database to a project environment.

**[OBSERVED]** `cluster register` always creates an **external** cluster.
Node capabilities (backups through the agent, role and `pg_hba` desired
state) stay unavailable for it until the cluster is adopted by the node
agent, the one-way operation of §7 (**[DECIDED]**, [OD-54](../00-product/open-decisions.md#od-54-how-an-external-cluster-gains-the-node-agent)
option (a)).

## 0. Before you start

- The CLI is signed in with `registry.manage` (`exponetdb login --preset
  admin`) by a person whose grants include `registry.manage` at the
  production tier: an undeclared cluster counts as production, and
  declaring a cluster's tier needs production authority whichever value.
- The cluster serves TLS with a certificate for the name you will register
  (a DNS name, or an IP with a TLS server name), issued by a CA whose bundle
  you have as a PEM file.
- A person with superuser rights on the cluster runs psql there.
- The Control Plane's egress address (`EXPONETDB_EGRESS_ADDRESSES`) can
  reach the PostgreSQL port.

Ids below (`srv_…`, `cls_…`, `prd_…`, `env_…`, `prj_…`, `dbs_…`, `tgt_…`)
are printed by the commands; each `--apply` command waits until the
operation is applied **and verified** and prints:

```text
Succeeded (applied and verified)
Apply         applied
Verification  passed
```

Any other status is not success: the CLI exits nonzero and names the
error code and the next step. Some applies need a fresh confirmation in
the browser (cluster registration and confirmation, target registration,
the tier declaration): the CLI prints the address and a code and waits;
confirm only commands you started. A change the CLI sees as production (on
an undeclared cluster, everything is) also asks for a confirmation on the
terminal, which `--yes` gives; `--yes` never replaces the browser
confirmation. **[DECIDED]** (maturation D-12, 2026-12-05) every apply the
server sees as production (a production tier, or a target, cluster, node or
server of unknown tier) asks for that browser confirmation when it comes
from the CLI, or is covered by an authorization window the person created
for it; several plans can share one confirmation through a window.

## 1. The server and the cluster

```sh
exponetdb server create db-01 --provider hetzner_cloud --location fsn1 --apply
exponetdb server list            # note srv_…
```

`cluster.yaml` (checked against the contract; no password in it):

```yaml
displayName: db-01 main
serverId: srv_…
caBundle: |
  -----BEGIN CERTIFICATE-----
  …
  -----END CERTIFICATE-----
endpoints:
  - kind: private
    host: 10.0.0.3
    port: 5432
    tlsServerName: db-01.internal.example
    label: private
```

```sh
exponetdb cluster register --file cluster.yaml --apply
exponetdb cluster list           # note cls_…; state pending, mode external
exponetdb cluster declare-tier cls_… --tier nonprod --apply
```

The declaration asks for a fresh confirmation in the browser. Declare `prod` for a
cluster meant for production; `nonprod` lets each environment's tier decide
who may place a target there.

## 2. The registry side of the project

```sh
exponetdb product create acme --name Acme --apply
exponetdb environment create acme staging --name Staging --tier nonprod --apply
exponetdb project create acme platform --name Platform --exclude-schemas auth,storage --apply
exponetdb project update prj_… --execution-role owner=app_owner --apply
```

`app_owner` is the existing role that owns the application's objects
(`NOLOGIN`, no privileged attribute; [credentials-and-roles.md §3](../03-database-model/credentials-and-roles.md#3-execution-roles)).
If it must keep `BYPASSRLS` (adopted definer functions), declare that for
the environment first, with a reason:

```sh
exponetdb project role-exception declare prj_… --environment staging \
  --role app_owner --reason "Definer functions of the adopted schema read FORCE tables." --apply
```

## 3. The bootstrap SQL

Generate it for the databases you will register (before they are
registered), the project's execution roles and the legacy ledgers you will
import from:

```sh
exponetdb cluster bootstrap-sql cls_… --database app_staging --project prj_… \
  --ledger supabase --file bootstrap.sql
```

```text
Bootstrap SQL written to /…/bootstrap.sql. Review it; the CLI never runs it.
```

Review it, then the database administrator runs it on the cluster:

```sh
psql -X -v ON_ERROR_STOP=1 -f bootstrap.sql "host=10.0.0.3 dbname=postgres user=postgres sslmode=verify-full sslrootcert=ca.pem"
```

Expected: no `ERROR`. A `NOTICE` names an execution role or a database
that does not exist yet (create it and run the script again); a `WARNING`
names an execution role that is not fit (it can log in, holds a privileged
attribute or reaches a protected role) and was **not** granted: fix the
role or the project's map, then run the script again. The script is
idempotent: run it again whenever a database, an execution role or a
legacy ledger is added.

Set the five passwords on the cluster with psql (each is sent as a SCRAM
verifier):

```text
\password exponetdb_observer
\password exponetdb_reader
\password exponetdb_verifier
\password exponetdb_operator
\password exponetdb_migrator
```

`pg_hba.conf` and the firewall: `hostssl` and `scram-sha-256` only, from
the Control Plane's egress address only, for `postgres` and the managed
databases ([credentials-and-roles.md §8.2](../03-database-model/credentials-and-roles.md#82-pg_hba-and-network-for-an-external-cluster)).

## 4. Credentials and confirmation

Enter each password once in the Web App's write-only form (the CLI opens it
and waits until the worker verified the password over TLS):

```sh
exponetdb cluster credential submit cls_… observer
exponetdb cluster confirm cls_… --apply          # pins system_identifier; cluster active
for r in reader verifier operator migrator; do exponetdb cluster credential submit cls_… $r; done
exponetdb cluster credentials cls_…              # all five: active, with a verified time
```

Only the observer is verified before confirmation; the others wait for the
pinned identity. `cluster confirm --system-identifier <digits>` refuses any
other cluster (read it on the host with `pg_controldata`).

## 5. Database and target

```sh
exponetdb cluster database register cls_… app_staging --apply
exponetdb cluster databases cls_…                # note dbs_…
exponetdb target register --project prj_… --environment env_… --database dbs_… --apply
exponetdb target show acme/platform/staging      # state active; health, ledger empty
```

Registration stamps the identity marker and creates the `exponetdb` schema
owned by the ledger owner. The target is now managed: the scratch target
for a legacy import is registered the same way in its own environment
([legacy-import.md §2.5](../04-migrations/legacy-import.md#25-scratch-targets)),
then `migration import scratch-check` and `migration import analyze`
follow. Run `scratch-check` in the project directory: it then sends the
legacy files and also checks what they reference outside the managed scope
(`legacy_references`); `migration import scratch-copy-commands` prints the
schema-only copies the scratch target still needs (`auth`, for example).

## 6. When something is wrong

| Symptom | Meaning | Next step |
|---|---|---|
| `TARGET_CREDENTIAL_INVALID` (`authentication_method`) | the server asked for the password in cleartext or MD5 | `hostssl … scram-sha-256` for ExponetDB's roles; set the password again with `\password` |
| `TARGET_UNAVAILABLE` | no connection (network, firewall, `pg_hba`) | the firewall and `pg_hba` lines for the Control Plane's egress address, the endpoint's host and port |
| `TARGET_TLS_FAILED` | the certificate does not verify | the endpoint's TLS name, the CA bundle given at `cluster register` |
| a credential stays `pending` (`cluster_not_confirmed`) | only the observer is verified before confirmation | `cluster confirm`, then the credential is checked again |
| `REGISTRY_CONFLICT` `database_taken` | the database is already a placement | `target show`; a wrong registration is corrected with `target decommission` and `cluster database retire` |
| a migration plan's lint names `execution_role` (`Execution role alias owner: …`) | the role is missing, unfit or not granted `SET` (the reason follows the colon) | run the bootstrap SQL again and read its `WARNING` and `NOTICE` lines |
| `scratch-check` or a plan names `reaches_protected_role` with the role | the execution role is, through some membership, a member of a role with `SUPERUSER`, `CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS` (Supabase's `service_role`, for example), of a predefined `pg_*` role or of an ExponetDB role; owning the database (`pg_database_owner`) is not one ([ADR-0034 §3.1](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md#31-pg_database_owner-is-not-a-protected-reach-2026-10-22); an older release refused it) | as a superuser in the target's database: `SELECT x.rolname FROM pg_roles r, pg_roles x WHERE r.rolname = '<role>' AND x.oid <> r.oid AND pg_has_role(r.oid, x.oid, 'MEMBER')`; revoke the membership that leads there (a declared exception never excuses a reach) |
| `scratch-check` passed, but the analysis ends `incomplete` with `replay_failed:<file>:…:3F000` (or `42883`, `42P01`, `42704`) | a legacy file names a schema, function, table or type outside the managed scope that the scratch target lacks (a policy calling `auth.uid()`); the imported target's current schema no longer depends on it, so `outside_scope` could not see it | run `scratch-check` in the project directory (it sends the legacy files: `legacy_references` names each object), then `migration import scratch-copy-commands --target … --scratch …`, run the printed commands with `IMPORTED_URL` and `SCRATCH_URL` set (install missing extensions first: the items name an extension's members with their extension), reset the scratch target (if the reset names the history's own triggers or policies on the copies, drop them there first) and analyze again |
| `scratch-reset-sql`'s script refuses: `objects outside the managed scope depend on it and would be dropped` | an object outside the scope depends on one inside it; a release before follow-up 2 also counted the casts and access methods of an extension in the scope (`vector` in `public`) | upgrade; otherwise drop or move the named objects (each is listed) and run the script again |
| `migration import analyze` answers `RESPONSE_INVALID`, then `TRANSPORT_FAILED`, and `serve` has restarted | the process was killed for memory while it parsed the history: a role started without `--liftoff-only`, or a limit below the measured need ([deployment.md §2a](./deployment.md#2a-memory)) | the entrypoint with `--liftoff-only` (Coolify: Custom Docker Options), memory and swap limits of at least 512 MiB set together; the startup log names a missing flag (`process.wasm_tier_up_enabled`) |

## A hosted provider: observe only

**[DECIDED]** (ADR-0039, the owner's Wave 10 order W10-D3 and W10-D4) A
database on a hosted provider whose direct host ExponetDB cannot reach (an
IPv6-only host, the Control Plane has no IPv6 route) and that must not be
written to (OD-7b) is registered as an **observed** target through the
provider's session pooler. ExponetDB reads it as the observer only: no
identity marker, no `exponetdb` schema, no ledger, no other role.

`cluster.yaml`: the session pooler is the only endpoint; `loginSuffix` is the
part the pooler routes by (`<role>.<project-ref>`, so the project ref):

```yaml
displayName: hosted production
caBundle: |
  -----BEGIN CERTIFICATE-----
  … the provider's root CA …
  -----END CERTIFICATE-----
endpoints:
  - kind: pooler
    poolerMode: session
    host: pooler.provider.example
    port: 5432
    label: session pooler
    loginSuffix: abcdefghijklmnopqrst
```

Before `cluster register`, the owner confirms the suffix against the live
project: the provider's console names the project ref of the production
project, and it must be the `loginSuffix` above. A restored, forked or
cloned project has the same system identifier, database oid and observer
password; nothing ExponetDB checks later tells it apart from the original.

```sh
exponetdb cluster register --file cluster.yaml --apply
exponetdb cluster declare-tier cls_… --tier prod --apply
exponetdb cluster bootstrap-sql cls_… --roles observer --database postgres --file observer.sql
```

shortcut: one cluster per pooler `host:port` (`endpoints_one_active_address`
is registry-wide), so a second project on the same provider pooler cannot be
registered yet; upgrade with an address key that includes the login suffix.

`observer.sql` holds only the observer, in one transaction that stops at the
first error: the role (created with explicit attributes; an existing one with
a privileged attribute or a membership other than `pg_monitor` is refused,
and its earlier role settings are reset), its
`pg_monitor` membership, its settings (`default_transaction_read_only`,
`statement_timeout`, `idle_in_transaction_session_timeout`) and `CONNECT` on
the named databases. With `--ledger` it also `\connect`s to each named
database and grants the observer `SELECT` on the legacy ledger tables there
(optional; leave it out unless the legacy ledgers are read). Its statement
list is what the owner approves before it runs on the hosted production
database (W10-D4). The provider's
administrator (not a superuser; it may create roles and grant `pg_monitor`)
runs it, then sets the observer's password:

```sh
psql -X -v ON_ERROR_STOP=1 -f observer.sql "host=pooler.provider.example port=5432 dbname=postgres user=postgres.abcdefghijklmnopqrst sslmode=verify-full sslrootcert=provider-ca.pem"
```

```text
\password exponetdb_observer
```

```sh
exponetdb cluster credential submit cls_… observer     # verified through the pooler
exponetdb cluster confirm cls_… --apply                 # pins system_identifier
exponetdb cluster database register cls_… postgres --apply
exponetdb target register --project prj_… --environment env_… --database dbs_… --mode observed --apply
exponetdb target show acme/platform/production          # state registered, mode observed
```

The target register plan's analysis says `no writes`. The target stays
`registered`; health, schema, drift (scheduled and on demand), statistics,
sessions and locks are read as the observer. A data read, a raw statement,
a migration, a cancel or terminate plan or a drift acceptance answers
`TARGET_OBSERVED_ONLY`. Only the observer's credential exists: a session of
another role on this cluster, the reader included, answers
`REGISTRY_CONFLICT` (`cluster_pooler_only`). When the database is recreated under the same name
(another database oid), every read answers `TARGET_IDENTITY_MISMATCH`
(`database_oid`) and health opens a critical `identity_mismatch` finding;
the target is never suspended. How it becomes a managed target after the
Wave 11 cutover is not built and is open
([OD-71](../00-product/open-decisions.md#od-71-wave-11-from-an-observed-target-to-a-managed-one)):
a path is never reused.

**[OBSERVED]** (2026-11-03) The login suffix is proven at the session
specification only; it has not been run against a live Supavisor yet.

## 7. Adopting the cluster by the node agent

**[DECIDED]** (OD-54 option (a), the owner's Wave 9 Part B order of
2026-10-26; [registry.md §4.5](../02-control-plane/registry.md#45-adopting-an-external-cluster-by-the-node-agent))
When the cluster's host later runs an enrolled node agent, the cluster
record becomes agent-managed through one controlled operation,
`registry.cluster.adopt_agent`. It is one way: there is no path back to
`external`. The cluster keeps its id, CA bundle, endpoints, credentials,
databases and history; every target keeps its placement, generation and
identity marker, so active plans of the targets stay valid.

Before you plan it:

- The cluster is confirmed (`active`) and still `external`.
- The host's node is enrolled and connected: `node show` reads `active` or
  `degraded` with a recent heartbeat, and its last report lists the
  cluster's `system_identifier` (the one `cluster confirm` pinned) exactly
  once. A standby or a copied data directory on the same host reporting the
  same identifier makes the adoption refuse (`cluster_ambiguous`).
- The node is on the cluster's server. A cluster registered without a server
  takes the node's server; name the node when more than one host reports the
  cluster.
- You hold `registry.manage` at the production tier (whatever the cluster's
  tier) and re-authenticate at apply. A cluster that is not declared
  `nonprod` (an undeclared one included) also needs a second person's
  approval (`registry.cluster-adopt-agent-approval`).

[PLANNED] No CLI command yet; plan it over REST and apply the plan with the
CLI:

```bash
curl -sS -X POST "$EXPONETDB_URL/api/v1/clusters/cls_…/agent-adoption" \
  -H "Authorization: Bearer $EXPONETDB_TOKEN" -H 'Content-Type: application/json' \
  -d '{"acknowledgeOneWay": true, "nodeId": "nod_…"}'   # 201: the plan (pln_…)
exponetdb plan show pln_…     # before/after: mode and server, the node, the local instance
exponetdb plan apply pln_…    # re-authentication; an approval unless declared nonprod
exponetdb cluster show cls_…  # mode agent
```

| Refusal | Meaning | Next step |
|---|---|---|
| `REGISTRY_CONFLICT` `cluster_not_external` | the cluster is already agent-managed | nothing to do |
| `REGISTRY_CONFLICT` `cluster_not_confirmed` | the cluster is still pending | `cluster confirm` first |
| `REGISTRY_CONFLICT` `cluster_unmapped` | no node of the cluster's server reports its `system_identifier`, or the named node is on another server | check `node show`: is the agent on this host and does its report list the cluster? |
| `REGISTRY_CONFLICT` `cluster_ambiguous` | the identifier is reported more than once (a standby, a copied data directory, two hosts) | remove the duplicate instance from the agent's configuration, or name the node |
| `REGISTRY_CONFLICT` `node_not_served` | the node is revoked, not bound or without a heartbeat for four intervals | bring the agent back, then plan again (the refusal's remediation says this, not the naming advice of other registry conflicts; maturation DBX, UXT-2 round 2 F-N8) |
| `PLAN_STALE` | the cluster or the node's report changed between plan and apply | plan again |
