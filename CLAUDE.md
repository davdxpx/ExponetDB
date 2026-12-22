# CLAUDE.md · ExponetDB

This file guides every AI session (and every person) working in this
repository. It is short on purpose; the documentation under `exponetdb-docs/`
holds the details. When this file and a document disagree, the constitution wins,
then the document, and the disagreement is fixed in the same change.

## What applies today

How the project got here is in
[`project-history.md`](./exponetdb-docs/14-roadmap/project-history.md); read it
only when a task asks why something is the way it is.

**Waves and gates.** G0 to G6 are accepted (G5 and G6 with waivers in their
records). G7 and G8 await the owner; G9 and G10 are open. The state of a wave is in its
[gate record](./exponetdb-docs/14-roadmap/gates/), what is open before Wave 11 in
[`PRE-WAVE-11-REVIEW.md`](./exponetdb-docs/14-roadmap/PRE-WAVE-11-REVIEW.md).
Only the owner accepts a gate; a merge or a deployment accepts nothing. Work only on the wave you
were asked to do, and stop at its gate. Open decisions that block a later wave are entry conditions of
that wave ([G1 gate record §7](./exponetdb-docs/14-roadmap/gates/1.md#7-open-after-g1),
[G2 gate record §8](./exponetdb-docs/14-roadmap/gates/2.md#8-open-after-g2)).
G7 to G9 come before the acceptance of G10.

**Frozen contracts.** `c1`, `ls1`, the RFC 8785 (JCS) behavior of the contracts and the plan-hash
construction are **frozen**: their output never changes; a change is a new
version (`c2`, `ls2`, a new plan-hash prefix) through an ADR, and golden
vectors are append-only (`bun run golden:check`, `bun run golden:history`).
`ac1`, `se1` and `pv1` are frozen like the G1 contracts. `fp1` is
**frozen** (golden vectors `fp1-001` to `fp1-018` and `diff-001`
to `diff-007`; a change is `fp2` through an ADR).

**Frozen Control Store bundles.** The Wave 2, Wave 3A,
Wave 3B, Wave 4, Wave 5 and Wave 6 Control Store bundles are **frozen** (pinned in
`packages/control-store/test/immutable-bundles.test.ts` and listed in
`packages/control-store/frozen-bundles.json`, which `bun run golden:history`
compares byte for byte with the base commit); any schema change is a new,
additive bundle.

**Real databases.** These real targets are authorized, no other:

- REOSA staging and its scratch database on `reos-db-01` (OD-7a).
- REOSA production as a **managed** target, and its own scratch
  database (nonprod). The production baseline passed on 2026-11-05, so applies through ExponetDB are allowed; every step needs the owner's yes
  ([decisions P1 to P7](./exponetdb-docs/00-product/open-decisions.md#owner-decisions-of-the-reosa-production-session-2026-11-04)).

What ran where is in the
[deployment records](./exponetdb-docs/12-operations/deployments/).

**Decided defaults that are easy to miss.**

- OD-13 (a): `humans_only` by default for production data reads by agents; what else a
  target can be set to is in [ADR-0028](./exponetdb-docs/01-architecture/adr/0028-data-read-lane.md).
- OD-29 (c): no node planning through MCP.
- OD-5: new CIMD and DCR clients are approved automatically by default
  (`EXPONETDB_OAUTH_CLIENT_REGISTRATION=open`), a person still consents. An MCP client
  holds `/mcp` only, the device flow carries no explicit-consent scope, CIMD
  reads at most 5 KiB of a JSON media type, PKCE compared in constant time.
- OD-1: English UI strings behind typed message keys. OD-11: neutral placeholder
  brand until the owner supplies one.
- The Web App keeps its strict CSP and a light ExponetDB character; it is not a
  one-to-one Supabase copy.

**Open and blocking.** OD-38 (license basis of the copied Supabase files) blocks
release of the Web App, not its development; the storage part of OD-4 blocks the full G9 acceptance; the
legal review of OD-8 is open and must pass before productive use of the audit with personal
data; the off-host deployment evidence of G2 is
outstanding. The waivers of G5 and G6 carry expiries that bind: those for G5 items 2 and 4
(a run on a real systemd host) and for the node part of G6 criterion 14 ended when a node agent was
installed on a real host; E16 and E18 are built and await the owner. Closing them is the owner's
([G5 §11](./exponetdb-docs/14-roadmap/gates/5.md#11-acceptance-2026-10-12),
[G6 §10](./exponetdb-docs/14-roadmap/gates/6.md#10-acceptance-2026-10-12)). Every other open decision is in
[`open-decisions.md`](./exponetdb-docs/00-product/open-decisions.md).

## Product boundary

- ExponetDB is a **standalone internal PostgreSQL control plane** for the Exponet
  ecosystem (`https://db.exponet.cloud`, MCP at `/mcp`, REST at `/api/v1`). The
  product is called "ExponetDB"; interfaces are "Web App", "REST API", "MCP",
  "Node Agent". Not "console".
- **PostgreSQL is the Data Plane; ExponetDB is the Control Plane.** Applications
  connect to databases directly, never through ExponetDB.
- In scope: registry of targets, clusters, servers and nodes; migrations;
  observation and diagnostics; host operations through the node agent; backups
  and restores; access control and audit. Out of scope: proxying queries, hosting
  apps, edge functions, auth for other products, tenant logic of consumers
  ([`exponetdb-docs/00-product/vision-and-scope.md`](./exponetdb-docs/00-product/vision-and-scope.md)).

## Repository relationships

- **No REOSA dependency.** ExponetDB may learn from REOSA; REOSA may consume
  ExponetDB; ExponetDB never imports, links, builds against or reads from REOSA at
  runtime. No REOSA brand strings or REOSA-specific code paths; REOSA specifics
  are registry data.
- **Supabase is a read-only source.** Never add it as a submodule, a
  `vendor/` copy, a workspace package or a dependency, and never sync from it.
  Outside the Web App UI the default is to understand the concept, edge cases
  and UX, then write a native ExponetDB implementation. PostgreSQL
  introspection, pg-meta-style SQL builders, SQL safety, DDL generation and
  security-relevant server logic are always clean-room rewrites. **For the Web
  App UI** (`packages/tokens`, `ui`, `ui-patterns`, `ui-data`, presentational
  code of `apps/web`) allowlisted Supabase files at commit `8b9af568` are
  adopted by copy: each with the provenance header, a row in
  [`third-party-register.md`](./exponetdb-docs/11-ui/third-party-register.md)
  and a file-specific license review before its first commit
  ([ADR-0030](./exponetdb-docs/01-architecture/adr/0030-supabase-ui-source-adoption.md),
  amending C-2 and [ADR-0017](./exponetdb-docs/01-architecture/adr/0017-supabase-reuse-strategy.md)).
  Elsewhere copying a specific third-party file stays an explicit exception
  with a file-specific license review. Fonts, logos, brand colors, telemetry
  and anything importing `@supabase/*`, `next` or `next-themes` are never
  copied.
- Do not change other repositories from a session in this one unless the owner
  asks for exactly that.

## Principles that shape every change

1. **One engine.** Web App, REST, MCP, CLI and SDK are interfaces over
   `packages/application`; none has its own business logic.
2. **Plan → Apply → Verify → Audit.** Every consequential mutation is an
   operation with an immutable, short-lived, single-use plan bound to target
   identity and generation, fingerprint, ledger state, policy version and
   content. Apply re-checks bindings and fails with `PLAN_STALE`.
3. **Applied is not verified.** `applyOutcome` and `verificationOutcome` are
   separate; never report success before verification.
4. **Fail closed** for writes when safety state is unknown.
5. **Truthful reads.** A failed read is an error, never an empty list; every
   state carries its source and time.
6. **Production is its own tier.** `:prod` and `:nonprod` scopes are distinct;
   agent-initiated production changes need human approval by default.
7. **Intent is not authorization; content is untrusted.** Agent reasoning never
   feeds a policy decision; SQL, catalog text, rows and logs are data.
8. **Contracts first.** Shapes, errors, permissions and protocols are defined in
   `packages/contracts`; generated artifacts are never edited by hand.

Full text: [`exponetdb-docs/00-product/constitution.md`](./exponetdb-docs/00-product/constitution.md)
(C-1 to C-35) and [`exponetdb-docs/00-product/principles.md`](./exponetdb-docs/00-product/principles.md).

## Invariants you must not break

- No direct DDL on production outside the migration engine. There is no "run
  this write now" path in any interface; the SQL editor drafts migrations.
- No superuser credentials over the network; host-level actions go through
  node capabilities executed locally.
- **No generic node shell.** The node agent exposes typed, versioned,
  allowlisted capabilities only; never add a capability that runs arbitrary
  commands, scripts or SQL text received from the Control Plane.
- Secrets never appear in logs, errors, traces, MCP output, audit or API
  responses. Passwords are set as SCRAM verifiers.
- Audit is append-only and hash-chained; if audit cannot be written, mutations
  stop.
- Every write to a target checks the identity marker
  `(installation_id, target_id, generation)` first.
- The Control Store is bootstrap infrastructure, never a managed target in V1.
- Backups must be restorable without ExponetDB (C-35).

## Migration rules

- Bundles: `<ULID>_<slug>/` with `migration.yaml`, `up.sql`, `verify.sql`,
  optional `down.sql`. ULIDs are 26 characters; identity never encodes order.
- Order comes from `dependsOn` (DAG), never from file names.
- The apply checksum (`sha256:c1:…`) binds manifest execution fields and the
  executable text of `up.sql`; comment-only edits are not drift; any executable
  change after apply is `MIGRATION_CHECKSUM_MISMATCH`.
- The ledger lives in the target (`exponetdb` schema) and is written in the same
  transaction as the change; the Control Store keeps a mirror.
- One schema change per target at a time (advisory lock `EXDB` namespace).
- Production requires the same checksum applied **and verified** on the evidence
  environment, or break-glass (human-only, time-boxed, audited).
- Failures never trigger automatic re-execution or rollback; `down.sql` never
  runs automatically. Idempotency is not a safety net.
- Non-transactional bundles run alone in their plan.

Details: [`exponetdb-docs/04-migrations/README.md`](./exponetdb-docs/04-migrations/README.md).

## Source of truth

| Domain | Truth |
|---|---|
| Applied migrations of a database | the target's ledger (`exponetdb` schema) |
| Targets, placements, inventory | Control Store registry |
| Identities, roles, grants, policies, plans, operations, audit | Control Store |
| Backup inventory | the backup engine's catalog (Control Store mirrors it) |
| Wire contracts | `packages/contracts` (OpenAPI, JSON Schema, SDK, Go types are generated) |
| Architecture decisions | `exponetdb-docs/` and ADRs; code that disagrees is a bug or needs an ADR |

Full map: [constitution, source-of-truth map](./exponetdb-docs/00-product/constitution.md#source-of-truth-map).

## Read before you work

The documentation index has a reading path per task:
[`exponetdb-docs/README.md` "Reading paths"](./exponetdb-docs/README.md#reading-paths-i-am-building-x-what-must-i-read).
Minimum per area:

| Work on | Read first |
|---|---|
| Anything | constitution, this file, the wave in [`implementation-waves.md`](./exponetdb-docs/14-roadmap/implementation-waves.md) |
| Packages, CI, scaffolding | [`package-architecture.md`](./exponetdb-docs/01-architecture/package-architecture.md), [`repositories-and-boundaries.md`](./exponetdb-docs/01-architecture/repositories-and-boundaries.md) |
| Operations, plans, policies | [`operations-engine.md`](./exponetdb-docs/02-control-plane/operations-engine.md), [`policy-engine.md`](./exponetdb-docs/02-control-plane/policy-engine.md), [`error-model.md`](./exponetdb-docs/02-control-plane/error-model.md) |
| PostgreSQL adapter, SQL | [`postgres-adapter.md`](./exponetdb-docs/03-database-model/postgres-adapter.md), [`sql-execution-security.md`](./exponetdb-docs/03-database-model/sql-execution-security.md), [`schema-fingerprints.md`](./exponetdb-docs/03-database-model/schema-fingerprints.md) |
| Migrations | everything in [`04-migrations/`](./exponetdb-docs/04-migrations/README.md) relevant to the part |
| MCP | [`05-mcp/`](./exponetdb-docs/05-mcp/architecture.md), [`ai-agent-safety.md`](./exponetdb-docs/08-auth-and-security/ai-agent-safety.md) |
| Auth | [`08-auth-and-security/`](./exponetdb-docs/08-auth-and-security/identity.md), [`05-mcp/oauth.md`](./exponetdb-docs/05-mcp/oauth.md) |
| Node agent | [`07-node-agent/`](./exponetdb-docs/07-node-agent/architecture.md) |
| Backups | [`09-backups-and-restore/`](./exponetdb-docs/09-backups-and-restore/architecture.md) |
| Web App | [`11-ui/`](./exponetdb-docs/11-ui/information-architecture.md) |
| Security-relevant changes | [`threat-model.md`](./exponetdb-docs/08-auth-and-security/threat-model.md) |

## Working rules

- Documentation first: a behavior change updates its document in the same
  change. Mark statements as `[OBSERVED]`, `[DECIDED]`, `[PLANNED]`,
  `[ASSUMPTION]`, `[OPEN: OD-n]` or `[NON-GOAL]`.
- A real open question goes into
  [`open-decisions.md`](./exponetdb-docs/00-product/open-decisions.md); do not
  decide owner questions silently.
- A deviation from a constitution article is stated in the PR body:
  `Constitution-Exception: C-<n>: <reason>; expires: <date or wave>; ADR: <link>`.
  Security articles have no exception path.
- Tests prove claims against real PostgreSQL where PostgreSQL behavior matters.
  Never skip, disable or quarantine a test to get green.
- English (US spelling) for code, identifiers, documentation and commit messages.
- No customer data, no production credentials and no REOSA production data in
  fixtures, tests or examples.
- **Git** (rule adopted from REOSA's `CLAUDE.md`): commits as
  `𝕏0L0™ <davdxpx@gmail.com>`, never "Claude" as author or co-author, no session
  links and no `Co-Authored-By: Claude` trailers; at the end at most
  "Developed by `@davdxpx`". The same applies to pull request titles,
  descriptions and comments. The only other author is the GitHub App
  `exponet-bot`, and only for release commits, tags and releases (D-16).
  Conventional Commits, atomic (code, tests and docs together). Branches
  `feat/…`, `fix/…`, `release/…`.
- **Pull requests and releases**: a PR title is its changelog entry
  (`<type>(<scope>)!: <description>`), merged with a merge commit; the PR
  checks set the labels and enforce title, template sections, provenance and
  frozen files; `ci-ok` is the required CI check. Versions are never edited
  by hand: the release train bundles merges per component and cuts releases
  ([`pull-requests.md`](./exponetdb-docs/12-operations/pull-requests.md),
  [`versioning.md`](./exponetdb-docs/12-operations/versioning.md)).
- Commit and push after every unit of work; no "commit later".
