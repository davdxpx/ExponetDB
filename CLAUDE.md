# CLAUDE.md · ExponetDB

This file guides every AI session (and every person) working in this
repository. It is short on purpose; the documentation under `exponetdb-docs/`
holds the details. When this file and a document disagree, the constitution wins,
then the document, and the disagreement is fixed in the same change.

## Current phase

**Wave 0 accepted. Wave 1 accepted. Wave 2 accepted. Wave 3A accepted. Wave 3B accepted. Wave 4 accepted. Wave 5 (node agent) accepted on 2026-10-12, with items 2 and 4 waived with an expiry. Wave 6 (migration engine and CLI) accepted on 2026-10-12 (merged in `davdxpx/ExponetDB#14`, `c7e8bc7`, deployed on `reos-01` on 2026-10-12: [record](./exponetdb-docs/12-operations/deployments/2026-10-12-reos-01-wave6.md)). Wave 7 (MCP) authorized on 2026-10-12; its eleven phases are merged in `davdxpx/ExponetDB#16` (`4e99244`, 2026-10-13) and, with the follow-up `davdxpx/ExponetDB#17`, deployed on `reos-01` on 2026-10-13 at the owner's request before G7 ([record](./exponetdb-docs/12-operations/deployments/2026-10-13-reos-01-wave7.md); [G7 record](./exponetdb-docs/14-roadmap/gates/7.md)); the owner decided the record's open points on 2026-10-13 (lab client as built, `toolVersion` raised mechanically by digest, four residuals fixed in a follow-up); G7 awaits the owner. Wave 8 (Web App and Supabase UI source adoption) authorized on 2026-10-13 by the owner's [Wave 8 order](./exponetdb-docs/14-roadmap/orders/wave-8-order.md); G7 acceptance is not its dependency; in progress ([G8 record](./exponetdb-docs/14-roadmap/gates/8.md)), delivered in two pull requests by the owner's decision of 2026-10-13 (part 1 is `davdxpx/ExponetDB#24`, merged; part 2 is `davdxpx/ExponetDB#27`, whose Phase A server work merged in `#26`; the OD-22 declared-tier field on clusters and a tier-aware `registry.manage` are implemented there; the Wave 8 completion with the Studio parity work, additive REST reads and OD-41 to OD-48 opened, is `davdxpx/ExponetDB#29` ([parity](./exponetdb-docs/11-ui/studio-parity.md)), merged as `1484bb5` and deployed on `reos-01` on 2026-10-20 at the owner's request before G8 ([record](./exponetdb-docs/12-operations/deployments/2026-10-20-reos-01-wave8.md)); the owner's UI review of 2026-10-21 (a Studio-like frame, the plan page rebuilt, server providers with logos, OD-49 opened) is `davdxpx/ExponetDB#31`, merged as `825b17f` and deployed on `reos-01` on 2026-10-21 ([record](./exponetdb-docs/12-operations/deployments/2026-10-21-reos-01-studio-frame.md)); G8 awaits the owner).** The owner
accepted the Wave 0 gate on 2026-10-05 after a hardening review
([gate record](./exponetdb-docs/14-roadmap/gates/0.md)) and the Wave 1 gate
(contracts) on 2026-10-05 after the pre-G1 hardening pass
([gate record](./exponetdb-docs/14-roadmap/gates/1.md)). Since that acceptance
`c1`, `ls1`, the RFC 8785 (JCS) behavior of the contracts and the plan-hash
construction are **frozen**: their output never changes; a change is a new
version (`c2`, `ls2`, a new plan-hash prefix) through an ADR, and golden
vectors are append-only (`bun run golden:check`, `bun run golden:history`).
The owner accepted G2 (Control Plane skeleton,
[`implementation-waves.md`](./exponetdb-docs/14-roadmap/implementation-waves.md#wave-2-control-plane-skeleton))
on 2026-10-05 and confirmed ADR-0023 with it
([gate record](./exponetdb-docs/14-roadmap/gates/2.md)); `ac1`, `se1` and
`pv1` are frozen like the G1 contracts. The first rollout on `reos-01` is
running (2026-10-06; [deployment record](./exponetdb-docs/12-operations/deployments/2026-10-06-reos-01.md)).
HTTPS, the roles and a full backup/restore are proven; external audit export,
automated off-host backups and an owner-held offline key copy remain open.
**G2 off-host deployment evidence is still outstanding.** On 2026-10-07
the owner explicitly chose temporary local storage and requested initial
access. Owner enrollment is authorized in this local bootstrap mode; this
does not close G2 off-host evidence or authorize any real managed target,
except the one real nonprod target set the owner authorized on 2026-10-21
(OD-7a): REOSA staging and its scratch database on `reos-db-01`, to be
registered, imported and migrated by the owner after Part A of Wave 9. No
production target is authorized for changes (OD-7b: no applies to REOSA
production before Wave 11). The owner's [Wave 10 order](./exponetdb-docs/14-roadmap/orders/wave-10-order.md)
(2026-11-03) allows REOSA production as a `registered` target with an
observer credential only: no identity marker, no `exponetdb` schema, no
write (W10-D3); Wave 10 is in progress ([G10 record](./exponetdb-docs/14-roadmap/gates/10.md)).
REOSA production moved to `reos-db-01` on 2026-11-04; the owner then amended OD-7b and
superseded W10-D3 for that one database: it is registered as a **managed** target, its baseline (covering 41 bundles, OD-72)
passed on 2026-11-05 ([record](./exponetdb-docs/12-operations/deployments/2026-11-05-reos-01-cce2ee05-and-node-0.7.1.md)), and every step needs the owner's yes
([decisions P1 to P7](./exponetdb-docs/00-product/open-decisions.md#owner-decisions-of-the-reosa-production-session-2026-11-04)).
The worker uses a persistent local audit volume. The first-owner identity
is pending until the owner completes enrollment. See the dated follow-up in
the deployment record. The owner authorized Wave 3A on 2026-10-05 and resolved OD-9
(option a) with it, and accepted G3A on 2026-10-06 on the baseline of
`davdxpx/ExponetDB#6` (merge `06613bc`)
([gate record](./exponetdb-docs/14-roadmap/gates/3a.md)). The owner
authorized Wave 3B (OAuth and delegated clients) on 2026-10-06 and resolved
OD-5 (option a) with it, and accepted G3B on 2026-10-06 on the baseline
`548c9a7` (the final hardening after `davdxpx/ExponetDB#7`: an MCP client
holds `/mcp` only, the device flow carries no explicit-consent scope, CIMD
reads at most 5 KiB of a JSON media type, PKCE compared in constant time;
[gate record](./exponetdb-docs/14-roadmap/gates/3b.md)). The Wave 2, Wave 3A,
Wave 3B, Wave 4, Wave 5 and Wave 6 Control Store bundles are **frozen** (pinned in
`packages/control-store/test/immutable-bundles.test.ts` and listed in
`packages/control-store/frozen-bundles.json`, which `bun run golden:history`
compares byte for byte with the base commit); any schema change is a new,
additive bundle. The owner authorized Wave 4 (target registry and PostgreSQL
adapter) with the G3B acceptance; it shipped in `davdxpx/ExponetDB#8`, a
fresh review found defects corrected in `davdxpx/ExponetDB#10`, and G4 was
accepted on 2026-10-07 under the owner's conditional delegation (the Wave 5
order) on the verified baseline `04b2e77`
([gate record](./exponetdb-docs/14-roadmap/gates/4.md) §10). `fp1` is
**frozen** since then (golden vectors `fp1-001` to `fp1-018` and `diff-001`
to `diff-007`; a change is `fp2` through an ADR). OD-22 (registration
authority by declared tier) was decided on 2026-10-12 for the new registry workflows; the declared-tier field on clusters was not implemented at the G6 acceptance (an open limit then); Wave 8 part 2 implements it (see Wave 8 above). The owner's Wave 5 order (node agent,
private mTLS gateway, host desired state) started from the G4 acceptance and
freeze commit; its implementation is in `davdxpx/ExponetDB#12` (merged as
`e3c922f`). An independent review then found two P1 and seven P2 defects
(F1 to F9: host secrets in node exports, no production approval for node
changes, and lease, credential, TLS, journal, enrollment-trust and caller
defects); the owner's correction order (2026-10-08) corrects them in
`davdxpx/ExponetDB#13` (merged as `2380451`) with regression tests and eight independent
review rounds ([G5 record](./exponetdb-docs/14-roadmap/gates/5.md) §10).
G5 was accepted by the owner on 2026-10-12 ([G5 record](./exponetdb-docs/14-roadmap/gates/5.md) §11): items 2 and 4 (a run on a real systemd host) are **waived** with the expiry "before a node agent is installed on, or enrolled for, any real host"; OD-26 (a Wave 6 decision) and OD-28 are resolved, OD-27 stays open; the bundles `nodes` and `node-gateway-admission` are frozen. The owner's Wave 6 order (2026-10-12; migration engine and the complete CLI) adopted OD-6, OD-14, OD-15 and OD-16 (option a), OD-22 for the new registry workflows and OD-26 (c); its work is in `davdxpx/ExponetDB#14` with the [G6 record](./exponetdb-docs/14-roadmap/gates/6.md), which the owner accepted on 2026-10-12 (§10) after running the owner test package on a local lab: the failure cases E16, E18 and E25 (no detection yet) and the node part of criterion 14 are waived with expiries; CI has never run (no GitHub Actions runner starts; not waived, the matrix is re-run when it can); the Wave 6 bundles (`migration-engine`, `break-glass`, `legacy-import`, `step-up`, `operation-authority`, `verification-retry`, `migration-baselines`) are frozen. Open after the acceptance: the declared-tier field on clusters (OD-22; implemented in Wave 8 part 2), OD-21 (notification channel, so break-glass activation is refused), OD-27, and G2 off-host deployment evidence (`bun run secrets`, red on `main` after G6, is fixed on the Wave 7 branch with the scanner unchanged). The owner's Wave 7 order (2026-10-12; the `/mcp` endpoint for both protocol eras, the tool catalog, approvals from MCP, the agent data-read path) is based on the acceptance branch `c701e2e`; its entry conditions are decided: OD-13 (a) (`humans_only` by default for production data reads by agents) and OD-29 (c) (F9: no node planning through MCP). The owner's Wave 8 order (2026-10-13) resolved OD-1 (English UI strings behind typed message keys) and OD-11 (neutral placeholder brand until the owner supplies one) with its defaults and adopted Supabase's UI source by copy under [ADR-0030](./exponetdb-docs/01-architecture/adr/0030-supabase-ui-source-adoption.md), which amends C-2; OD-38 (license basis of the copied files) blocks release, not development; OD-39 (design-system hosting) is open. On 2026-10-13 the owner resolved OD-40 (CodeMirror 6 built like Supabase's SQL editor; the CSP stays strict), extended OD-22 (the declared-tier field and a tier-aware `registry.manage` are both built in Wave 8), decided the raw statement view (live lookup, no new store) and the role verifiers (write-only storage and a new operation kind), and asked for a light ExponetDB character so the Web App is not a one-to-one Supabase copy ([decisions](./exponetdb-docs/00-product/open-decisions.md#owner-decisions-in-the-wave-8-session-2026-10-13)). OD-5 was revised by the owner on 2026-10-13: new CIMD and DCR clients are approved automatically by default (`EXPONETDB_OAUTH_CLIENT_REGISTRATION=open`), a person still consents. Wave 9 (backup, restore, performance, with the migration engine made fit for real imported schemas) authorized on 2026-10-21 by the owner's [Wave 9 order](./exponetdb-docs/14-roadmap/orders/wave-9-order.md): Part A (the migration engine for real, Supabase-origin schemas; Wave 6 corrections and the product capabilities pulled forward from Wave 10) comes first as its own pull request ([Part A record](./exponetdb-docs/14-roadmap/gates/9-part-a.md)); Part B (Wave 9 proper) waits for OD-8 and stops at the storage decision; OD-7 is split (OD-7a yes, OD-7b no), OD-51 and OD-52 are decided by the order's defaults. Part A is done. Part B was ordered by the owner on 2026-10-26 ([Part B order](./exponetdb-docs/14-roadmap/orders/wave-9-part-b-order.md), [G9 record](./exponetdb-docs/14-roadmap/gates/9.md)): OD-8's technical default is option (a) (the legal review stays open), OD-53 (a), OD-54 (a), OD-55 (c)+(d) and OD-56 (a) are decided, and the storage part of OD-4 stays open and blocks the full G9 acceptance; open gating items of every wave are indexed in [`PRE-WAVE-11-REVIEW.md`](./exponetdb-docs/14-roadmap/PRE-WAVE-11-REVIEW.md). Wave 10 (REOSA integration) authorized on 2026-11-03 by the owner's [Wave 10 order](./exponetdb-docs/14-roadmap/orders/wave-10-order.md): every default of its §3 confirmed, OD-65 (a) and OD-66 (a) decided, OD-4-storage still open; G7 to G9 are not its start condition but come before G10 ([G10 record](./exponetdb-docs/14-roadmap/gates/10.md)). Work only on the wave you
were asked to do, and stop at its gate. Open decisions that block a later wave are entry conditions of
that wave ([G1 gate record §7](./exponetdb-docs/14-roadmap/gates/1.md#7-open-after-g1),
[G2 gate record §8](./exponetdb-docs/14-roadmap/gates/2.md#8-open-after-g2)).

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
