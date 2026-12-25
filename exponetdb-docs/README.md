# ExponetDB documentation

This directory is the architecture and specification baseline of ExponetDB. It
defines what is built, why, where the boundaries are and which invariants must
never be violated. Implementation follows these documents; when code and
documents disagree, that is a bug in one of them and is fixed in the same pull
request.

- Try it: [`getting-started.md`](./getting-started.md), a first database in 20 minutes, then [`first-backup.md`](./first-backup.md), a first backup restored and counted
- Building or changing ExponetDB, start here: [`00-product/constitution.md`](./00-product/constitution.md)
- Then: [`01-architecture/overview.md`](./01-architecture/overview.md)
- Decisions: [`01-architecture/adr/README.md`](./01-architecture/adr/README.md)
- Open questions: [`00-product/open-decisions.md`](./00-product/open-decisions.md)
- Roadmap: [`14-roadmap/implementation-waves.md`](./14-roadmap/implementation-waves.md)

## What this baseline does not contain

Wave 0 was documentation only. Deliberately **not** built in Wave 0, and not
started before the owner accepted the Wave 0 gate (2026-10-05):

- no packages, apps, workspace tooling or CI configuration;
- no Control Plane server, REST API, MCP server or Web App;
- no authentication, OAuth authorization server or RBAC code;
- no migration engine, CLI, ledger schema or Control Store migrations;
- no node agent, gateway or certificate authority;
- no backup, restore or diagnostics code;
- no infrastructure changes (no servers, DNS, Coolify resources or databases);
- no changes to the REOSA or Supabase repositories;
- no code copied from the Supabase fork.

Schemas, YAML, SQL and TypeScript snippets in these documents are illustrations
of contracts and behavior, not implementations.

**[OBSERVED]** (2026-10-13) The later waves built most of these parts: the
Control Plane server, the REST API, the Web App, authentication and OAuth,
the registry and PostgreSQL adapter, the node agent and gateway, the
migration engine and CLI (G0 to G6 accepted), and the MCP server at `/mcp`
(Wave 7, merged and deployed on 2026-10-13; G7 awaits the owner). Backups and
restore are Wave 9. The state of each wave is in
[`14-roadmap/implementation-waves.md`](./14-roadmap/implementation-waves.md)
and its gate record.

**[DECIDED]** (2026-10-13) The last line of the Wave 0 list changed for the
Web App UI: [ADR-0030](./01-architecture/adr/0030-supabase-ui-source-adoption.md)
(the owner's [Wave 8 order](./14-roadmap/orders/wave-8-order.md)) permits
copying allowlisted Supabase UI files into the Web App UI packages, each with
a provenance header, a row in the
[third-party register](./11-ui/third-party-register.md) and a file-specific
license review. **[OBSERVED]** (2026-10-13) the register has no rows yet; no
file has been copied.

## Conventions

### Status markers

Every non-trivial statement in these documents is one of the following. The
marker is written in bold brackets at the start of the paragraph, list item or
table row it applies to, and it applies until the next marker or heading.

| Marker | Meaning | Obligation |
|---|---|---|
| **[OBSERVED]** | Measured in a repository, a system or a primary source at a stated date. | Cites the path (for example `REOSA/packages/db/migrations/`) or URL. Never extrapolated. |
| **[DECIDED]** | Binding decision of this architecture baseline. | Implementations follow it. Changing it needs an ADR or ADR amendment. |
| **[PLANNED]** | Committed direction whose details are refined in the named wave. | The wave that implements it may refine details without an ADR, but not reverse the direction. |
| **[ASSUMPTION]** | Believed true, not verified. | States how and when it will be verified. Nothing safety-relevant may rest on an unverified assumption at implementation time. |
| **[OPEN: OD-n]** | An open decision listed in [`open-decisions.md`](./00-product/open-decisions.md). | The text states the recommendation; implementation of the affected part waits for the decision. Once resolved, the entry keeps its history and the text becomes **[DECIDED]** with a link to it. |
| **[NON-GOAL]** | Explicitly out of scope. | Building it needs an ADR amending [C-3](./00-product/constitution.md#c-3-the-scope-boundary-is-fixed). |

During Wave 0 every document was "Baseline, awaiting owner approval". The owner
accepted the baseline at the Wave 0 gate on 2026-10-05
([gate record](./14-roadmap/gates/0.md)); those documents now read "Baseline
(Wave 0), accepted 2026-10-05", and **[DECIDED]** means decided by this
accepted baseline.

### Normative language

MUST, MUST NOT, SHOULD, SHOULD NOT, MAY follow RFC 2119. Lower-case "must" in
prose is descriptive.

### Language

**[DECIDED]** Documentation, code, identifiers, API fields, error codes and
commit messages are in English (US spelling). Reasons: the domain vocabulary
(PostgreSQL, OAuth, MCP) is English, the documents are read by AI agents and by
future contributors outside REOSA, and the owner's brief defined the
constitution sentences in English. **[DECIDED]** (2026-10-13) The Web App's
user-facing strings are English behind typed message keys, with German added
later as a catalog
([OD-1](./00-product/open-decisions.md#od-1-web-app-language), resolved).

### References to other repositories

Paths prefixed with `REOSA/` or `supabase/` refer to the read-only reference
repositories as audited on 2026-10-04 (REOSA at commit `f09a302e`, Supabase fork
at commit `cc31e2bd`). They are references for humans and agents reading these
documents. **Code in this repository never references them** (C-2). The one
bounded exception is a file copied under
[ADR-0030](./01-architecture/adr/0030-supabase-ui-source-adoption.md) (source
commit `8b9af568`): its provenance header comment names the Supabase source
path and commit as a license notice; that is not a dependency or an import.

### Diagrams

Diagrams are Mermaid or plain-text box drawings inside Markdown, so that they are
diffable and readable by agents.

### Document header

Each document starts with a small table: status, what it applies to, what to
read before it. Each document ends where its content ends; there is no
boilerplate footer.

---

## Reading paths: "I am building X. What must I read?"

Read the constitution once per session. Then read the documents listed for your
task in order. "Must" means the implementation will be reviewed against it.

| Task | Must read | Should read |
|---|---|---|
| **Anything** | [`00-product/constitution.md`](./00-product/constitution.md), [`../CLAUDE.md`](../CLAUDE.md) | [`00-product/glossary.md`](./00-product/glossary.md) |
| Repository scaffolding, packages, CI | [`01-architecture/package-architecture.md`](./01-architecture/package-architecture.md), [`01-architecture/repositories-and-boundaries.md`](./01-architecture/repositories-and-boundaries.md), [`01-architecture/versioning.md`](./01-architecture/versioning.md) | [`12-operations/local-development.md`](./12-operations/local-development.md), [`14-roadmap/test-strategy.md`](./14-roadmap/test-strategy.md), [`12-operations/pull-requests.md`](./12-operations/pull-requests.md), [`12-operations/versioning.md`](./12-operations/versioning.md) |
| Control Store schema, internal migrator | [`02-control-plane/control-database.md`](./02-control-plane/control-database.md), [`02-control-plane/data-retention.md`](./02-control-plane/data-retention.md) | [`01-architecture/domain-model.md`](./01-architecture/domain-model.md) |
| Operations Engine, plans, jobs, idempotency | [`02-control-plane/operations-engine.md`](./02-control-plane/operations-engine.md), [`02-control-plane/policy-engine.md`](./02-control-plane/policy-engine.md), [`02-control-plane/error-model.md`](./02-control-plane/error-model.md) | [`01-architecture/failure-model.md`](./01-architecture/failure-model.md) |
| Audit | [`02-control-plane/audit.md`](./02-control-plane/audit.md) | [`08-auth-and-security/threat-model.md`](./08-auth-and-security/threat-model.md) |
| Registry: targets, servers, clusters, placements | [`01-architecture/domain-model.md`](./01-architecture/domain-model.md), [`02-control-plane/registry.md`](./02-control-plane/registry.md) | [`03-database-model/credentials-and-roles.md`](./03-database-model/credentials-and-roles.md) |
| PostgreSQL adapter, introspection | [`03-database-model/postgres-adapter.md`](./03-database-model/postgres-adapter.md), [`11-ui/supabase-reference-audit.md`](./11-ui/supabase-reference-audit.md) (pg-meta part) | [`03-database-model/schema-fingerprints.md`](./03-database-model/schema-fingerprints.md) |
| Query execution (`data.read`), EXPLAIN | [`03-database-model/sql-execution-security.md`](./03-database-model/sql-execution-security.md), [`03-database-model/statement-redaction.md`](./03-database-model/statement-redaction.md) | [`08-auth-and-security/ai-agent-safety.md`](./08-auth-and-security/ai-agent-safety.md) |
| Credentials, DB roles, secrets | [`03-database-model/credentials-and-roles.md`](./03-database-model/credentials-and-roles.md), [`08-auth-and-security/secrets.md`](./08-auth-and-security/secrets.md) | [`08-auth-and-security/threat-model.md`](./08-auth-and-security/threat-model.md) |
| Schema fingerprint, drift | [`03-database-model/schema-fingerprints.md`](./03-database-model/schema-fingerprints.md), [`03-database-model/drift-detection.md`](./03-database-model/drift-detection.md) | [`04-migrations/legacy-import.md`](./04-migrations/legacy-import.md) |
| **Migration engine** (any part) | [`04-migrations/README.md`](./04-migrations/README.md), then the part below | [`04-migrations/failure-and-recovery.md`](./04-migrations/failure-and-recovery.md) |
| ... bundle format, checksum, linter, CLI | [`04-migrations/migration-bundles.md`](./04-migrations/migration-bundles.md), [`04-migrations/authoring-and-ci.md`](./04-migrations/authoring-and-ci.md) | [`04-migrations/analysis.md`](./04-migrations/analysis.md) |
| ... dependency graph | [`04-migrations/dependency-graph.md`](./04-migrations/dependency-graph.md) | [`04-migrations/legacy-import.md`](./04-migrations/legacy-import.md) |
| ... planning and apply | [`04-migrations/planning-and-apply.md`](./04-migrations/planning-and-apply.md), [`04-migrations/concurrency.md`](./04-migrations/concurrency.md), [`04-migrations/analysis.md`](./04-migrations/analysis.md) | [`02-control-plane/operations-engine.md`](./02-control-plane/operations-engine.md) |
| ... verification | [`04-migrations/verification.md`](./04-migrations/verification.md), [`04-migrations/ledger.md`](./04-migrations/ledger.md) | [`03-database-model/sql-execution-security.md`](./03-database-model/sql-execution-security.md) |
| ... staging/production policy, break-glass | [`04-migrations/staging-production-policy.md`](./04-migrations/staging-production-policy.md), [`02-control-plane/policy-engine.md`](./02-control-plane/policy-engine.md) | [`08-auth-and-security/authorization.md`](./08-auth-and-security/authorization.md) |
| ... ledger | [`04-migrations/ledger.md`](./04-migrations/ledger.md) | [`02-control-plane/control-database.md`](./02-control-plane/control-database.md) |
| ... legacy import | [`04-migrations/legacy-import.md`](./04-migrations/legacy-import.md), [`13-integrations/reosa-current-state.md`](./13-integrations/reosa-current-state.md) | [`03-database-model/schema-fingerprints.md`](./03-database-model/schema-fingerprints.md) |
| **MCP** | [`05-mcp/architecture.md`](./05-mcp/architecture.md), [`05-mcp/tool-catalog.md`](./05-mcp/tool-catalog.md), [`05-mcp/oauth.md`](./05-mcp/oauth.md), [`08-auth-and-security/ai-agent-safety.md`](./08-auth-and-security/ai-agent-safety.md) | [`08-auth-and-security/authorization.md`](./08-auth-and-security/authorization.md) |
| **REST API, SDK** | [`06-rest-api/architecture.md`](./06-rest-api/architecture.md), [`06-rest-api/resources.md`](./06-rest-api/resources.md), [`02-control-plane/error-model.md`](./02-control-plane/error-model.md) | [`13-integrations/sdk.md`](./13-integrations/sdk.md) |
| **Node agent** | [`07-node-agent/architecture.md`](./07-node-agent/architecture.md), [`07-node-agent/protocol.md`](./07-node-agent/protocol.md), [`07-node-agent/capabilities.md`](./07-node-agent/capabilities.md), [`07-node-agent/security.md`](./07-node-agent/security.md) | [`07-node-agent/enrollment.md`](./07-node-agent/enrollment.md), [`12-operations/node-runbook.md`](./12-operations/node-runbook.md) |
| **Auth, OAuth, RBAC** | [`08-auth-and-security/identity.md`](./08-auth-and-security/identity.md), [`08-auth-and-security/authorization.md`](./08-auth-and-security/authorization.md), [`05-mcp/oauth.md`](./05-mcp/oauth.md) | [`08-auth-and-security/federation.md`](./08-auth-and-security/federation.md) |
| Security review of anything | [`08-auth-and-security/threat-model.md`](./08-auth-and-security/threat-model.md), [`08-auth-and-security/ai-agent-safety.md`](./08-auth-and-security/ai-agent-safety.md) | [`01-architecture/failure-model.md`](./01-architecture/failure-model.md) |
| **Backups and restore** | [`09-backups-and-restore/architecture.md`](./09-backups-and-restore/architecture.md), [`09-backups-and-restore/backup-engines.md`](./09-backups-and-restore/backup-engines.md), [`09-backups-and-restore/restore.md`](./09-backups-and-restore/restore.md), [`09-backups-and-restore/adoption.md`](./09-backups-and-restore/adoption.md), [`12-operations/backup-runbooks.md`](./12-operations/backup-runbooks.md) | [`07-node-agent/capabilities.md`](./07-node-agent/capabilities.md) |
| Health, diagnostics, performance | [`10-observability/health.md`](./10-observability/health.md), [`10-observability/performance.md`](./10-observability/performance.md), [`03-database-model/statement-redaction.md`](./03-database-model/statement-redaction.md) | [`11-ui/supabase-reference-audit.md`](./11-ui/supabase-reference-audit.md) |
| ExponetDB's own logs, metrics, tracing | [`10-observability/self-observability.md`](./10-observability/self-observability.md) | [`12-operations/incident-model.md`](./12-operations/incident-model.md) |
| **Web App, design system** | [`11-ui/information-architecture.md`](./11-ui/information-architecture.md), [`11-ui/design-system.md`](./11-ui/design-system.md), [`11-ui/supabase-reference-audit.md`](./11-ui/supabase-reference-audit.md), [`01-architecture/adr/0030-supabase-ui-source-adoption.md`](./01-architecture/adr/0030-supabase-ui-source-adoption.md), [`11-ui/third-party-register.md`](./11-ui/third-party-register.md) (before copying any file), [`11-ui/studio-parity.md`](./11-ui/studio-parity.md) | [`06-rest-api/resources.md`](./06-rest-api/resources.md), [`14-roadmap/orders/wave-8-order.md`](./14-roadmap/orders/wave-8-order.md), [`14-roadmap/gates/8.md`](./14-roadmap/gates/8.md) |
| Deployment, bootstrap, upgrades | [`12-operations/deployment.md`](./12-operations/deployment.md), [`12-operations/bootstrap.md`](./12-operations/bootstrap.md), [`12-operations/control-store-runbook.md`](./12-operations/control-store-runbook.md), [`12-operations/upgrades.md`](./12-operations/upgrades.md) | [`12-operations/incident-model.md`](./12-operations/incident-model.md), [`12-operations/onboard-external-cluster.md`](./12-operations/onboard-external-cluster.md) |
| REOSA integration | [`13-integrations/reosa-current-state.md`](./13-integrations/reosa-current-state.md), [`13-integrations/reosa-integration.md`](./13-integrations/reosa-integration.md), [`13-integrations/sdk.md`](./13-integrations/sdk.md) | [`04-migrations/legacy-import.md`](./04-migrations/legacy-import.md) |
| Planning a wave | [`14-roadmap/implementation-waves.md`](./14-roadmap/implementation-waves.md), [`14-roadmap/acceptance-gates.md`](./14-roadmap/acceptance-gates.md), [`14-roadmap/test-strategy.md`](./14-roadmap/test-strategy.md) | [`00-product/open-decisions.md`](./00-product/open-decisions.md) |

## Full index

### 00-product
- [`constitution.md`](./00-product/constitution.md): the articles every change is measured against, source-of-truth map
- [`vision-and-scope.md`](./00-product/vision-and-scope.md): what ExponetDB is, goals, managed scope, non-goals
- [`principles.md`](./00-product/principles.md): engineering principles with the incidents behind them
- [`glossary.md`](./00-product/glossary.md): domain vocabulary
- [`open-decisions.md`](./00-product/open-decisions.md): decisions the owner still has to take

### 01-architecture
- [`overview.md`](./01-architecture/overview.md): system context, containers, main flows
- [`control-plane-and-data-plane.md`](./01-architecture/control-plane-and-data-plane.md): separation, network paths, self-management boundary
- [`domain-model.md`](./01-architecture/domain-model.md): entities, identifiers, relations, invariants
- [`repositories-and-boundaries.md`](./01-architecture/repositories-and-boundaries.md): the three repositories, reuse and license policy
- [`package-architecture.md`](./01-architecture/package-architecture.md): target repository layout and dependency graph
- [`versioning.md`](./01-architecture/versioning.md): versioning of every contract
- [`failure-model.md`](./01-architecture/failure-model.md): failure modes per component
- [`adr/`](./01-architecture/adr/README.md): architecture decision records

### 02-control-plane
- [`registry.md`](./02-control-plane/registry.md): products, projects, environments, targets, placements, resolution
- [`control-database.md`](./02-control-plane/control-database.md): Control Store schema and its own migrations
- [`operations-engine.md`](./02-control-plane/operations-engine.md): plans, operations, jobs, state machine, idempotency, approvals, break-glass
- [`policy-engine.md`](./02-control-plane/policy-engine.md): rules, decisions, hooks
- [`error-model.md`](./02-control-plane/error-model.md): stable error codes for every interface
- [`audit.md`](./02-control-plane/audit.md): audit events, immutability
- [`data-retention.md`](./02-control-plane/data-retention.md): what is kept how long and why

### 03-database-model
- [`postgres-adapter.md`](./03-database-model/postgres-adapter.md): the engine boundary, connections, introspection, parser
- [`credentials-and-roles.md`](./03-database-model/credentials-and-roles.md): PostgreSQL roles per path, credential lifecycle
- [`sql-execution-security.md`](./03-database-model/sql-execution-security.md): read-only queries, EXPLAIN, limits
- [`statement-redaction.md`](./03-database-model/statement-redaction.md): keeping literals out of every surface
- [`schema-fingerprints.md`](./03-database-model/schema-fingerprints.md): canonical structural fingerprint
- [`drift-detection.md`](./03-database-model/drift-detection.md): kinds of drift and how each is detected
- [`database-access.md`](./03-database-model/database-access.md): who may do what in a target's database, by which way, and what is not known

### 04-migrations
- [`README.md`](./04-migrations/README.md): the engine in one page
- [`migration-bundles.md`](./04-migrations/migration-bundles.md): bundle layout, manifest schema, checksum semantics
- [`dependency-graph.md`](./04-migrations/dependency-graph.md): DAG rules and validation
- [`analysis.md`](./04-migrations/analysis.md): compatibility, lock and rewrite analysis, linter
- [`planning-and-apply.md`](./04-migrations/planning-and-apply.md): plan content, binding, apply algorithm
- [`concurrency.md`](./04-migrations/concurrency.md): advisory lock and operation lease
- [`verification.md`](./04-migrations/verification.md): structural, runtime and engine verification
- [`ledger.md`](./04-migrations/ledger.md): canonical ledger schema
- [`staging-production-policy.md`](./04-migrations/staging-production-policy.md): evidence chain, break-glass
- [`legacy-import.md`](./04-migrations/legacy-import.md): baseline and import of existing histories
- [`owner-test-package.md`](./04-migrations/owner-test-package.md): Wave 9 Part A on the local lab: an external, Supabase-shaped cluster onboarded and its history imported
- [`failure-and-recovery.md`](./04-migrations/failure-and-recovery.md): edge cases, non-transactional migrations, `down.sql`
- [`authoring-and-ci.md`](./04-migrations/authoring-and-ci.md): source references, bundle submission, CLI, CI

### 05-mcp
- [`architecture.md`](./05-mcp/architecture.md): transport, sessions, mapping to services
- [`oauth.md`](./05-mcp/oauth.md): authorization per the MCP specification
- [`tool-catalog.md`](./05-mcp/tool-catalog.md): every tool, its scope, schema and annotations

### 06-rest-api
- [`architecture.md`](./06-rest-api/architecture.md): conventions, versioning, pagination, idempotency, errors
- [`resources.md`](./06-rest-api/resources.md): resource catalog of `/api/v1`

### 07-node-agent
- [`architecture.md`](./07-node-agent/architecture.md): processes, privilege separation, packaging
- [`enrollment.md`](./07-node-agent/enrollment.md): enrollment, certificates, rotation
- [`protocol.md`](./07-node-agent/protocol.md): messages, leases, replay protection
- [`capabilities.md`](./07-node-agent/capabilities.md): capability catalog
- [`security.md`](./07-node-agent/security.md): threat-specific controls

### 08-auth-and-security
- [`identity.md`](./08-auth-and-security/identity.md): identities, credentials, sessions, service accounts
- [`authorization.md`](./08-auth-and-security/authorization.md): RBAC, scopes, tiers, effective permission
- [`federation.md`](./08-auth-and-security/federation.md): future `auth.exponet.cloud`
- [`secrets.md`](./08-auth-and-security/secrets.md): envelope encryption, key management, rotation
- [`attack-tests.md`](./08-auth-and-security/attack-tests.md): the attacks that are tried, each with its test
- [`threat-model.md`](./08-auth-and-security/threat-model.md): trust boundaries, threats, mitigations
- [`ai-agent-safety.md`](./08-auth-and-security/ai-agent-safety.md): safety model for AI clients

### 09-backups-and-restore
- [`architecture.md`](./09-backups-and-restore/architecture.md): layers, catalog, policies
- [`backup-engines.md`](./09-backups-and-restore/backup-engines.md): engine options and V1 recommendation
- [`restore.md`](./09-backups-and-restore/restore.md): restore planning, execution, drills
- [`adoption.md`](./09-backups-and-restore/adoption.md): adopting an existing repository, ownership modes, the encryption advisory, locks

### 10-observability
- [`health.md`](./10-observability/health.md): health state model for targets, nodes, the Control Plane
- [`performance.md`](./10-observability/performance.md): diagnostics and performance data
- [`self-observability.md`](./10-observability/self-observability.md): ExponetDB's own telemetry

### 11-ui
- [`information-architecture.md`](./11-ui/information-architecture.md): navigation and screens
- [`design-system.md`](./11-ui/design-system.md): packages, tokens, patterns, provenance of copied files
- [`supabase-reference-audit.md`](./11-ui/supabase-reference-audit.md): what to adopt, adopt by copy, adapt, rewrite or ignore from the Supabase reference, and the license rules
- [`studio-parity.md`](./11-ui/studio-parity.md): where Supabase Studio still does more, what ExponetDB builds of it, and what it must not do
- [`third-party-register.md`](./11-ui/third-party-register.md): the license-compliance register of files copied into the Web App UI packages (ADR-0030)

### 12-operations
- [`deployment.md`](./12-operations/deployment.md): V1 deployment on `app-01` and `db-01`
- [`bootstrap.md`](./12-operations/bootstrap.md): from nothing to the first managed target
- [`control-store-runbook.md`](./12-operations/control-store-runbook.md): first rollout on Coolify, Control Store backups, RB-10
- [`everything-is-lost.md`](./12-operations/everything-is-lost.md): a server or all of them are gone: what to do first, and what has to lie outside
- [`node-runbook.md`](./12-operations/node-runbook.md): node agent host installation, enrollment, RB-13
- [`backup-runbooks.md`](./12-operations/backup-runbooks.md): RB-06 WAL archive failing, RB-07 disk high, RB-08 recovery from backup
- [`onboard-external-cluster.md`](./12-operations/onboard-external-cluster.md): an existing self-managed cluster without the agent, from `server create` to an active target (Wave 9, A8)
- [`local-development.md`](./12-operations/local-development.md): developer environment
- [`automatic-failover.md`](./12-operations/automatic-failover.md): why ExponetDB does not switch servers by itself, and when to look again
- [`upgrades.md`](./12-operations/upgrades.md): upgrading ExponetDB, the agent, PostgreSQL
- [`incident-model.md`](./12-operations/incident-model.md): runbooks and incident classes
- [`versioning.md`](./12-operations/versioning.md): release components, version rules, the release train (bundled cuts by exponet-bot)
- [`pull-requests.md`](./12-operations/pull-requests.md): pull-request flow, titles, PR checks, labels, CI (`ci-ok`), issue forms, the proposed ruleset

### 13-integrations
- [`sdk.md`](./13-integrations/sdk.md): `@exponetdb/sdk`
- [`reosa-current-state.md`](./13-integrations/reosa-current-state.md): measured state of the first consumer
- [`reosa-integration.md`](./13-integrations/reosa-integration.md): how REOSA consumes ExponetDB and moves onto it

### 14-roadmap
- [`implementation-waves.md`](./14-roadmap/implementation-waves.md): waves 0 to 11
- [`acceptance-gates.md`](./14-roadmap/acceptance-gates.md): gate catalog
- [`fault-drills.md`](./14-roadmap/fault-drills.md): the faults drilled every night and what must be shown after each
- [`gates/0.md`](./14-roadmap/gates/0.md): G0 gate record (accepted 2026-10-05)
- [`gates/1.md`](./14-roadmap/gates/1.md): G1 gate record (accepted 2026-10-05)
- [`gates/2.md`](./14-roadmap/gates/2.md): G2 gate record (accepted 2026-10-05; deployment not proven yet)
- [`gates/3a.md`](./14-roadmap/gates/3a.md): G3A gate record (accepted 2026-10-06)
- [`gates/3b.md`](./14-roadmap/gates/3b.md): G3B gate record (accepted 2026-10-06)
- [`gates/4.md`](./14-roadmap/gates/4.md): G4 gate record (accepted 2026-10-07 under the owner's conditional delegation)
- [`gates/5.md`](./14-roadmap/gates/5.md): G5 gate record (accepted 2026-10-12; items 2 and 4 waived with an expiry)
- [`gates/6.md`](./14-roadmap/gates/6.md): G6 gate record (accepted 2026-10-12; parts of criteria 12 and 14 waived with expiries)
- [`gates/7.md`](./14-roadmap/gates/7.md): G7 gate record (in progress; awaits evidence and the owner)
- [`gates/8.md`](./14-roadmap/gates/8.md): G8 gate record (Web App; in progress, Wave 8 authorized 2026-10-13)
- [`orders/wave-8-order.md`](./14-roadmap/orders/wave-8-order.md): the owner's Wave 8 order (Web App and Supabase UI source adoption)
- [`test-strategy.md`](./14-roadmap/test-strategy.md): test layers and matrix
- [`project-history.md`](./14-roadmap/project-history.md): archive of how Waves 0 to 10 went, moved out of `CLAUDE.md`
