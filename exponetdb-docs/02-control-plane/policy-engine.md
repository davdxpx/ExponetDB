# Policy Engine

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; Wave 2 framework (§3, §5.1, §5.2, §6) accepted with G2 on 2026-10-05 |
| Applies to | Wave 2 (framework), Wave 3A (authorization integration), Wave 6 (migration rules), Wave 9 (backup/restore rules) |
| Read before | [`operations-engine.md`](./operations-engine.md), [`../08-auth-and-security/authorization.md`](../08-auth-and-security/authorization.md) |

## 1. Why a central policy engine

**[DECIDED]** ExponetDB has a central, server-side Policy Engine. It answers one
question for a plan: *given who is asking, through which client, for what, on
which target, under the current facts, is this allowed, and under which
conditions?*

Reasons:

- Rules such as "production requires staging evidence" and "destructive
  production migrations require a recent verified backup" must apply identically
  to the Web App, REST, CLI and MCP (C-9, C-10). If they lived in handlers, each
  interface would have its own copy.
- Decisions must be explainable to agents (which rule, which fact) and recorded
  in plans (which version of which rules produced the decision).
- Agents read tool descriptions; they must never be the place where a rule
  lives (C-10).

**[DECIDED]** It is deliberately **not** a general policy language (no Rego, no
Cedar) in V1. Rules are TypeScript functions in `packages/policy`, reviewed like
code, tested like code, parameterized by configuration stored in the Control
Store. Reason: a handful of well-understood rules, one team, and the need to
evaluate facts that come from domain packages (evidence records, backup
catalog). A policy language adds a second system to secure and test without
adding expressiveness we need now. If ExponetDB later needs tenant-authored
policies, that is a new ADR.

## 2. Position in the request flow

```
request ─▶ authentication ─▶ RBAC + scope check ─▶ operation kind: inspect, plan ─▶ POLICY ─▶ plan stored
                 (identity)        (authorization.md)                                 │
                                                                                      ▼
                                                                  decision + rule results + requirements
apply(planId) ─▶ authentication ─▶ RBAC + scope re-check ─▶ POLICY re-evaluated ─▶ compare with plan ─▶ operation
```

Authorization (RBAC + scopes + grant restrictions) answers "may this principal
ever do this kind of thing here?". Policy answers "under the current facts, may
this specific change happen now, and what must happen first?". Both must pass.
A principal without `migrations.apply` never reaches the policy rules.

## 3. Decision model

```ts
type PolicyDecision = {
  decision: "allow" | "require" | "deny"
  requirements: Requirement[]           // empty unless decision = "require"
  rules: RuleResult[]                    // every evaluated rule, in order
  overriddenRules: string[]              // rule ids overridden by break-glass
  policyVersion: string                  // sha256 over rule code version + effective configuration
  evaluatedAt: string
}

type RuleResult = {
  id: string                             // "migration.staging-evidence"
  result: "pass" | "fail" | "not_applicable" | "unknown"
  severity: "deny" | "require" | "warn"
  message: string                        // human readable, no secrets
  facts: Record<string, unknown>         // the inputs used, e.g. evidence ids
  remediation?: string                   // what would make it pass
  overridableByBreakGlass: boolean
}

type Requirement =
  | { kind: "approval"; count: number; permission: "plans.approve" }
  | { kind: "reauth"; withinSeconds: number }
  | { kind: "backup"; newerThan: string /* ISO 8601 duration */; verified: true }
  | { kind: "maintenance_window"; windowId: string }
  | { kind: "break_glass"; rules: string[] }
```

Combination: any `fail` with severity `deny` and not overridden → `deny`. Else any
`fail` with severity `require` → `require` with the union of requirements. Else
`allow`. A rule that returns `unknown` is treated as `fail` at its severity
([C-11](../00-product/constitution.md#c-11-unknown-safety-state-fails-closed-for-writes)).
`warn` results never block; they are shown in the plan.

**[DECIDED]** (Wave 2, `packages/policy`) Details of the implementation:

- Rules are evaluated in rule id order; the decision, the requirements (a
  deduplicated union in canonical order) and the policy version do not depend
  on registration order or on the order in which facts arrive (property
  tests).
- `unknown` comes from a missing, failing or malformed fact provider, an
  invalid configuration, a rule that throws, and a malformed rule result.
  A blocking `require` result whose requirements cannot be computed denies:
  a requirement can never be dropped by an error.
- Break-glass: a grant overrides exactly the rules it names that are
  `overridableByBreakGlass`, and only for a human actor through a non-agent
  client (an MCP client's request never overrides anything). An override is
  never silent: the overridden rules are listed and the decision requires
  `{kind: "break_glass", rules}`, so apply re-checks the grant. There is no
  other override and no force flag.
- Rule definitions are checked when the registry is built (id grammar,
  version ≥ 1, kinds, a `require` rule must state requirements and only a
  `require` rule may): a broken rule fails startup, not a decision.
- Re-check at apply (`recheckDecision`): a stricter decision or an added
  requirement is stale; otherwise apply proceeds with the plan's
  requirements.
- Wave 2 ships the framework and no catalog rules; each later wave registers
  the rules of the kinds it implements.

## 4. Rule catalog (V1)

**[DECIDED]** for structure, **[PLANNED]** for exact thresholds (set in the
wave that implements the kind; defaults below).

### Migrations ([`../04-migrations/staging-production-policy.md`](../04-migrations/staging-production-policy.md))

**[DECIDED]** (Wave 6, `packages/policy/src/catalog/migrations.ts`) The rules
read `content.facts` of the stored plan, which the planner establishes from the
stored bundles, the live target and the live evidence target; a missing or
malformed fact is `unknown`. The structural conditions of the first two rows
(`checksum-consistent`, `dependencies-satisfied`) are refusals of the planner
and of the kind's bindings (`MIGRATION_CHECKSUM_MISMATCH`,
`MIGRATION_DEPENDENCY_MISSING`, `PLAN_STALE`), never a stored plan a break-glass
grant could override.

| Rule id | Applies to | Severity | Default |
|---|---|---|---|
| `migration.checksum-consistent` | all | deny, not overridable | id must not exist with another checksum in any ledger of the project or in the bundle store |
| `migration.dependencies-satisfied` | all | deny, not overridable | all `dependsOn` applied (and verified, see next) on the target or included earlier in the same plan |
| `migration.dependencies-verified` | prod tier | require (break-glass) | dependencies are verified, not only applied; since version 2 (Part A follow-up 4) also the target's baseline of an imported history, a dependency of every plan; since version 3 (owner decision 2026-11-17) a failed dependency the plan declares to fix (`forwardFixFor`, checked by the planner) passes and is named |
| `migration.staging-evidence` | prod tier | deny (break-glass overridable) | identical checksum applied **and verified** on the evidence environment's target |
| `migration.staging-verify-digest` | prod tier | require (break-glass) | staging verification used the same `verify.sql` digest the production run will use |
| `migration.fingerprint-lineage` | prod tier | warn for imported legacy projects, require approval after reconciliation (**[DECIDED]** [OD-14](../00-product/open-decisions.md#od-14-strictness-of-fingerprint-lineage-for-production) (a), 2026-10-12) | production's current fingerprint equals staging's `fingerprint_before` for this migration |
| `migration.compatibility` | prod tier | require approval when class ∈ {`potentially_breaking`, `data_rewrite`, `destructive`, `unknown`} | |
| `migration.destructive-backup` | prod tier, class `destructive`, `data_rewrite` or `unknown` | require backup | verified backup newer than 24 h, or a pre-migration backup taken as part of the plan |
| `migration.lock-risk` | prod tier | require approval when severity ∈ {`high`, `critical`, `unknown`} | the message names the statement, lock and relation behind it from `facts.lockDetail` (round 2, UXT-5 N8) |
| `migration.nontransactional` | prod tier, `transactional: false`; `migration.apply` and `migration.resume` | require approval + reauth | |
| `migration.lint-errors` | all | deny (not overridable for `error` level lints marked `blocking`) | see analysis.md |
| `migration.agent-production` | prod tier, actor client is an AI agent; the SQL kinds and, since Wave 7 (rule version 2), `migration.verify` (a stored `verify.sql` reads production data) | require approval ([OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization), resolved: the human may approve the plan an agent proposed on their behalf) | default: approval required for every production apply initiated by an agent client, until the owner relaxes it to "only non-additive" |
| ~~`migration.no-evidence-environment`~~ | withdrawn (Wave 6) | — | **[DECIDED]** no evidence bypass (C-15): a production target without an evidence target has no evidence and `migration.staging-evidence` denies; see [`../04-migrations/staging-production-policy.md` §1.1](../04-migrations/staging-production-policy.md#11-which-staging-counts) |
| `migration.execution-role` | all | deny | every execution role alias maps (registry) to a usable `NOLOGIN` owner the migrator may `SET ROLE` into ([`../03-database-model/credentials-and-roles.md` §3](../03-database-model/credentials-and-roles.md#3-execution-roles-who-owns-application-objects)) |
| `migration.fingerprint-lineage-legacy` | prod tier, imported legacy project | warn | the OD-14 (a) warning for imported legacy histories (the require part is `migration.fingerprint-lineage`) |
| `migration.pg-version` | all | deny | `requires.postgres` satisfied by the target's server version |
| `migration.extensions` | all | deny | `requires.extensions` installed in the required versions |
| `migration.verify-consumer-code` | all tiers; `migration.apply` and `migration.verify` | require approval | `verify.sql` contains declared checks that call a consumer function or read a consumer view ([`../04-migrations/verification.md` §4.2](../04-migrations/verification.md#42-admission-plan-time)); the owner may relax it for nonprod |
| `migration.verify-supersedes-production` | prod tier, `migration.verify` that names a stuck operation (`content.supersedes`) | require approval + reauth (300 s) | [DECIDED] (verification campaign D0-01, 2026-11-02) closing a stuck production operation by a verification run is a recovery like `migration.resume` |
| `migration.rollback-production` | prod tier, `migration.rollback` | require approval + reauth (300 s) | an explicit rollback plan runs `down.sql` on production only after a human approval; `lossy`/`unsafe` rollbacks are `critical` and also meet `migration.destructive-backup` ([`../04-migrations/failure-and-recovery.md` §3](../04-migrations/failure-and-recovery.md#3-downsql)) |
| `migration.give-up-production` | prod tier, `migration.give_up` (2026-12-23) | require approval + reauth (300 s), not overridable | ending a stopped non-transactional migration on production leaves what finished and drops the INVALID index: a person sees both first ([`../04-migrations/failure-and-recovery.md` §2](../04-migrations/failure-and-recovery.md#2-non-transactional-migrations)). No SQL of the bundle runs, so the SQL rules do not apply |
| `migration.baseline-production` | prod tier, `migration.baseline` | require approval + reauth (300 s) | recording reviewed legacy history as applied on production ([`../04-migrations/legacy-import.md` §2.2](../04-migrations/legacy-import.md#22-wave-6-implementation)) |
| `migration.ledger-reconcile-production` | prod tier (an unknown tier counts as prod), `ledger.reconcile` (TC-007) | require approval + reauth (300 s), not overridable | adopting a production target's ledger as the truth after a restore or a hand change ([`../04-migrations/ledger.md` §5](../04-migrations/ledger.md#5-mirror-and-reconciliation)) |
| `migration.import-execution-role` | `migration.import.replay` (Wave 9 Part A) | deny, not overridable | the replay's execution role, read on the scratch target for the migrator at planning, is usable exactly as for an apply (a declared exception, ADR-0034, counts as usable); the replay checks it again under the scratch target's lock ([`../04-migrations/legacy-import.md` §2.2](../04-migrations/legacy-import.md#22-wave-6-implementation)) |
| `migration.execution-role-exception` | the SQL kinds and `migration.import.replay` (Wave 9 Part A) | warn | a plan whose execution role carries `BYPASSRLS` under a declared exception ([ADR-0034](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md) §3) shows it in every plan (`facts.executionRoleExceptions`, or the replay's role check `declared_exception`); it never blocks by itself |
| `migration.execution-role-parity` | prod tier, every migration kind (Wave 9 Part A) | warn | the evidence environment's execution roles have the attributes and the exception status of production's (`facts.executionRoleParity` `match`); `mismatch` or `unknown` is a warning (ADR-0034 §4) |
| `migration.agent-procedural` | **every tier**; the SQL kinds and `migration.import.replay`; principal not a person in the Web App or the CLI (OD-13 (a)) (Wave 9 Part B, [OD-55](../00-product/open-decisions.md#od-55-procedural-code-in-a-migration-session-can-act-as-any-role-the-migrator-holds) (c)) | require approval, not overridable | the plan's SQL is procedural (`facts.procedural`, reasons in `facts.proceduralReasons`: `DO` blocks, procedure calls, functions a top-level `SELECT`, `CREATE TABLE … AS` or a materialized view calls, routines, triggers or rules the bundle creates, dynamic SQL where the text shows it; [`../04-migrations/planning-and-apply.md` §2](../04-migrations/planning-and-apply.md#2-plan-content)); a plan without the fact (a legacy replay, a plan made before the rule) or with a malformed one counts as procedural (fail closed). A person's plan is `not_applicable` |
| `migration.procedural-nontransactional` | `migration.apply` and `migration.resume` with `transactional: false`; every principal (Wave 9 Part B, OD-55 (d)) | deny, not overridable | procedural SQL in a non-transactional bundle: its statements commit one by one, so the executor's ledger guard cannot roll back what they do ([`../04-migrations/planning-and-apply.md` §4.4](../04-migrations/planning-and-apply.md#44-non-transactional-migration)); unclassified counts as procedural |
| `migration.observed-target` | every tier, `migration.apply` (W10-4, 2026-11-04) | deny, not overridable by break-glass or by a setting (it declares no parameter) | the target is observed ([ADR-0039](../01-architecture/adr/0039-observed-targets-on-hosted-providers.md) §3 as amended on 2026-11-04; `facts.targetMode` `observed`): the plan is built for real so production's pending list, evidence and binding can be shown, and stored `denied`; no operation and no approval can exist for it. It fails on `facts.targetMode` or on `content.target.mode` being `observed` (review M2: a plan path that forgets the fact stays denied); a plan with neither is a managed target's (`not_applicable`); a malformed fact denies (`unknown`). The kind refuses such a plan a second time: changed binding `target: observed` at acceptance (the plan is invalidated and audited) and at the worker's start (the operation fails), `TARGET_OBSERVED_ONLY` at execute |

**[DECIDED]** Wave 6 scope of the rules: `migration.lint-errors`,
`migration.execution-role`, `migration.destructive-backup`,
`migration.lock-risk` and `migration.agent-production` apply to every kind that
runs reviewed bundle SQL (`migration.apply`, `migration.rollback`,
`migration.resume`); the
evidence, lineage, dependency and compatibility rules to `migration.apply`
only. **[OBSERVED]** (2026-10-13, Wave 7; G7 not yet accepted)
`migration.agent-production` (version 2) also applies to `migration.verify`
([`../04-migrations/verification.md`](../04-migrations/verification.md#retrying-verification)).
**[DECIDED]** (Wave 9 Part B, owner decision of 2026-10-26, OD-55 (c) and
(d)) `migration.agent-procedural` asks a person for every procedural plan
an agent initiates, on nonprod too: code a migration runs can act as any
role the migrator holds. The executor's ledger guard
([`../04-migrations/planning-and-apply.md` §4.3](../04-migrations/planning-and-apply.md#43-transactional-migration))
protects the ledger and the identity marker whoever initiated the plan; the
approval is the control for everything else such code can reach (other
projects' roles on the cluster, the residual of threat T38).
**[DECIDED]** (W10-4, 2026-11-04, Wave 10 order option (a))
`migration.observed-target` is evaluated for every `migration.apply` plan.
Adding it changes the list of rules that apply to `migration.apply`, and so
the policy version (`pv1` input `rules`) of every such plan: **plans that
are active when the release with the rule is deployed go stale once** at
acceptance (binding `policy`) and are planned again; nothing else changes
for a managed target.

### Connections

| Rule id | Severity | Default |
|---|---|---|
| `connections.no-superuser-terminate` | deny, not overridable | ExponetDB never terminates superuser backends or its own ledger-holding sessions |
| `connections.prod-terminate-approval` | require | terminating a backend on prod tier from an agent client requires approval; human with re-auth may proceed |
| `connections.replication-protect` | deny (break-glass) | never terminate walsender / replication or backup sessions |

### Break-glass activation rules **[IMPLEMENTED]** (maturation BG, 2026-12; decisions D-2, D-5)

They apply to `breakglass.activate` and read only the activation content the
application computes under the activation's lock (break-glass.md §8.7). A
change of their parameters needs an owner (`access.policy-safety`: the
direction is unknown to `lowersSafety`). None is overridable by break-glass.

| Rule | Default parameters | Refusal |
|---|---|---|
| `breakglass.one-active` | `maxActivePerTarget: 1` | `BREAK_GLASS_ALREADY_ACTIVE` |
| `breakglass.rate` | `activationsPerDay: 4` (a grant that somebody else revoked before it could be used does not count), `grantMinutesPerTargetPerDay: 360` | `BREAK_GLASS_LIMIT_REACHED` |
| `breakglass.review-backlog` | `overdueAfterDays: 7` | `BREAK_GLASS_REVIEW_OVERDUE` |
| `breakglass.notification-minimum` | `degradedAllowed: true` | `BREAK_GLASS_NOTIFICATION_DEGRADED` |
| `breakglass.scope` | `elevated` 120 min / 10 uses, `high` 60 / 5, `critical` 30 / 3, `degraded` 30 / 3 | `BREAK_GLASS_LIMIT_REACHED` |

Every overridable rule declares `breakGlass: { risk, tiers }`
(`packages/policy/src/rules.ts`): the grant's risk tier is the highest of its
rules; a rule whose tiers exclude a named target is refused at activation.
A `critical` grant also waits 10 minutes for an objection while there is
another owner. That is not a rule with a parameter: the database fixes it with
the activation ([operations-engine.md §8](./operations-engine.md#8-break-glass),
OD-75).


**[OBSERVED]** (Wave 9 Part B, `packages/policy/src/catalog/connections.ts`)
The three rules apply to `connections.cancel` and `connections.terminate`
(the approval rule to `connections.terminate` only). They read the session
facts the planner recorded (`content.session.protected`:
`not_client_backend`, `backup_session`, `exponetdb_session`,
`superuser_session` or `null`); missing facts are `unknown`, which denies.
`connections.prod-terminate-approval` requires one approval
(`plans.approve`) when the planner is not a person through the Web App or the
first-party CLI and the tier is production or unknown; a person proceeds.

### Data reads

| Rule id | Applies to | Severity | Default |
|---|---|---|---|
| `data.read` | `query.run`, `query.explain` | deny, not overridable | `mode: by_tier`, `sensitiveColumns: []` |

**[DECIDED]** (Wave 7, [ADR-0028](../01-architecture/adr/0028-data-read-lane.md),
[OD-13](../00-product/open-decisions.md#od-13-data-reads-by-ai-agents-on-production) option a; `packages/policy/src/catalog/data.ts`)
Who may read rows of a target, as a rule setting in `policy.rule_settings`
(installation → product → project → environment → target, the most
specific wins; changed by a policy settings plan, the frozen registry
untouched). `mode` is `by_tier` (people read every tier, agents only
`nonprod`; an unknown tier counts as production), `enabled`,
`agents_restricted` (an agent reads as `exponetdb_agent`, only the columns
granted to it; ADR-0028, amendment of 2026-12-22), `humans_only`
(agents read no rows) or `disabled` (nobody does). An agent is every caller
that is not a person through the Web App or the first-party CLI: an MCP
client, a service account, an API key, CI. No scope lifts the rule:
`data.read:prod` on a `humans_only` target is still refused
(`DATA_READ_NOT_PERMITTED`). `sensitiveColumns` lists patterns
`schema.table.column` (`*` matches a name part, at most 256) whose values
are masked for callers without `data.read_sensitive`, which no MCP client
holds; the rule reports the effective list in its facts, so the read path
masks with the setting the decision used. An invalid setting is `unknown`
and refuses (fail closed). EXPLAIN without ANALYZE is under the rule too,
because a plan can carry constants of rows; its expressions are redacted
before they are returned ([`../03-database-model/sql-execution-security.md`](../03-database-model/sql-execution-security.md)).

### Node and cluster

| Rule id | Severity | Default |
|---|---|---|
| `cluster.restart-window` | require maintenance window or approval | restart of a prod-tier cluster outside a configured window |
| `cluster.restart-replication` | warn | restart while a backup is running |
| `cluster.config-restart-required` | require approval | config change needs restart on prod tier |
| `node.packages-postgres-major` | deny | package plans never change the PostgreSQL major version (major upgrade is its own future kind) |
| `node.agent-version` | deny | capability requires a newer agent than enrolled |
| `node.prod-apply-approval` | require approval | every node or cluster apply on a prod-tier node or cluster (configuration, roles, `pg_hba`, TLS, extensions, packages); reload-only configuration changes are class `standard` but still need this approval on prod tier |
| `node.lifecycle-reauth` | require re-authentication | **[DECIDED]** (test campaign TC-019) `node.revoke` and `node.decommission`, on every tier: the plan lists the fresh re-authentication (`reauth`, default 300 s) that its apply asks for; before this the plan read `decision: allow`, `requirements: []` and the apply answered `REAUTH_REQUIRED`. Not overridable; parameter `reauthWithinSeconds` (1 to 900) |
| `node.packages-soak` **[PLANNED, not implemented]** (break-glass.md §5: the rule does not exist in the code, so nothing can override it) | require | a PostgreSQL minor version or extension package version must have run on the evidence environment's cluster for at least 3 days before a prod-tier update; security releases go through break-glass |

**[DECIDED]** (Wave 5 correction F2, `packages/policy/src/catalog/nodes.ts`)
`node.prod-apply-approval` as implemented: severity `require`, not
overridable, parameter `approvals` (default 1, 1 to 10), version 5
(**[DECIDED]** Wave 8, owner decision S3: version 1 lacked
`postgres.roles.verifier.set`; **[DECIDED]** maturation D-10, 2026-12-05:
version 3 reads the cluster's **effective tier**, the stricter of its
derived tier and its declared tier (OD-22): production when a live target
or the declaration says so, nonprod when the targets or, without a live
target, the declaration say nonprod, unknown otherwise; a server is
production when any of its clusters is and nonprod only when every one is;
a declared `nonprod` staging cluster without a target no longer meets the
production approval, as backups already did; **[DECIDED]** maturation
SEC-10, 2026-12-05: version 4 adds `packages.apply_update`, a
`nodes.operate` kind without a planner yet that would have run on
production without an approval once one exists; **[DECIDED]** ADR-0042 §8,
2026-12-22: version 5 adds `node.agent.update`). It
applies to every apply of the Wave 5 catalog on a node or cluster:
`postgres.config.apply`, `postgres.reload`, `postgres.restart`,
`postgres.hba.apply`, `postgres.roles.apply`, `postgres.extensions.apply`,
`postgres.tls.rotate`, `credential.rotate` and `node.config.update`, to
`node.agent.update`, and
to `postgres.roles.verifier.set` (Wave 8) and `packages.apply_update`
(`NODE_APPLY_KINDS`; unit tests check it against the Wave 5, Wave 8 and
later action catalog, and that every operation kind with permission
`nodes.operate` is under the rule, whatever its wave).
`prod` fails (an approval is required), `nonprod` is not applicable, an
unknown tier is `unknown` and requires the same approval. A class of `high`
or `critical` and a re-authentication are no substitute for it. The tier is
the stricter of the derived and the declared tier of the affected cluster (for `node.agent.update`, `node.config.update` and a
host `node.inspect`, of the node's server), read from the registry when the
plan is made, again at acceptance and again before the worker starts the
operation (`livePolicySubject`; operations-engine.md §4.2). Not under the
rule: `node.inspect` (a read) and the node lifecycle kinds `node.enroll`,
`node.revoke` and `node.decommission`, which change the registry's trust in
a node rather than the host, stay human-only with a fresh re-authentication,
and must stay fast when a node is compromised (revoke). `packages.apply_update`
is not in Wave 5. The other node rules of the table above are
**[PLANNED]** with their kinds' waves.

### Registry and drift

| Rule id | Severity | Default |
|---|---|---|
| `target.register-prod-approval` | require approval + reauth | registering a prod-tier target (identity stamp and ledger initialization) |
| `drift.accept-prod` | require approval + reauth | accepting drift on a prod-tier target (`drift.accept`); security-relevant drift classes also require a reason |
| `registry.execution-role-exception-production` | require approval + reauth (300 s) | declaring or revoking an execution-role exception for a prod-tier environment (`registry.execution_role_exception.declare`, `.revoke`; Wave 9, ADR-0034 §2); `nonprod` is not applicable, an unknown tier requires the same |
| `registry.cluster-adopt-agent-approval` | require approval + reauth (300 s) | **[DECIDED]** (Wave 9 Part B order, OD-54 option (a)) adopting an external cluster by the node agent (`registry.cluster.adopt_agent`, [registry.md §4.5](./registry.md#45-adopting-an-external-cluster-by-the-node-agent)); the subject tier is the cluster's registry tier: `nonprod` (declared `nonprod`, no production target) is not applicable, `prod` fails, an undeclared cluster has no tier and requires the same; not overridable by break-glass. Authority is production whatever the tier (the action's registry tier is `production`) |

**[DECIDED]** (Wave 8, `packages/policy/src/catalog/registry.ts`)
`drift.accept-prod` as implemented: severity `require`, not overridable,
parameters `approvals` (default 1) and `reauthWithinSeconds` (default 300,
at most 900), version 1, the same requirements as
`target.register-prod-approval`. It reads the subject tier the planner
resolved from the target: `prod` fails (an approval and a re-authentication
are required), `nonprod` is not applicable, an unknown tier is `unknown` and
requires the same. It applies to `drift.accept` only; the worker re-checks it
with the approvals before the operation starts. The reason that
security-relevant drift needs is not a rule result: the planner refuses a
request without one (`422`, `reason_required`) whenever a covered finding is
`critical` or security-relevant, on every tier
([`../03-database-model/drift-detection.md` §5](../03-database-model/drift-detection.md#5-resolutions)).

### Backup and restore

**[DECIDED]** (Wave 9 Part B, 2026-10-26; `packages/policy/src/catalog/backups.ts`,
ADR-0036 to ADR-0038). None of these rules can be overridden by
break-glass; an unknown tier counts as production.

| Rule id | Applies to | Severity | Default |
|---|---|---|---|
| `backup.change-prod-approval` | `backup.repository.adopt`, `.ownership`, `.retire`, `.attest_offline_key` (since version 2, 2026-11-07), `.record_check` (since version 3, 2026-12-23), `backup.policy.set` | require approval + reauth (300 s) | a production (or unknown-tier) cluster's backup records change only after a human approval. Version 2 and 3 each change the policy version of plans of these kinds: a plan active when the release is deployed goes stale once at acceptance and is planned again |
| `backup.repository-runs-allowed` | `backup.run` | deny | the repository's ownership allows runs: `owned` every kind, `adopted_runs` incremental only (a full or differential run would shorten the host's retention); the node checks its host mode file again |
| `backup.run-agent-prod-approval` | `backup.run` | require approval | an agent's backup run on a production (or unknown-tier) cluster waits for a person |
| `restore.human-only` | `restore.drill`, `restore.execute`, `restore.discard` | deny | a person in the Web App or the CLI plans and applies them; an agent's plan is stored denied and keeps its analysis. **[DECIDED]** No system-actor drill exists in this wave (no scheduler) |
| `restore.recovery-approval` | `restore.execute` | require approval + reauth (300 s) | a recovery restore is approved by a person on every tier |
| `restore.recovery-discard-approval` | `restore.discard` | require approval + reauth (300 s), not overridable by break-glass | discarding a recovered cluster is approved by a person on every tier, as creating it was (review C-8); a drill's scratch cluster is discarded without one; a discard that does not say what it discards is `unknown` and requires the approval |
| `restore.source-verified` | `restore.drill`, `restore.execute` | deny | the source backup passed its verification and the WAL range is shown continuous; the kind checks both again at apply |
| `restore.target-identity` | `restore.drill`, `restore.execute` | deny | a drill restores into scratch, a recovery into a new cluster on a bound node; never in place; the source system identifier is bound |
| `restore.clone-masking` | `restore.execute` | deny | clones are not built in V1 (no masking profile) |

`backup.repository-healthy` of the Wave 0 catalog is not a rule in this
wave: a repository that cannot be read makes the catalog refresh fail
(`BACKUP_REPOSITORY_UNAVAILABLE`) and the protection state `unknown` or
`at_risk`; the node refuses a run on a repository it has no host
configuration for.

### Access

| Rule id | Severity | Default |
|---|---|---|
| `access.no-self-escalation` | deny | an identity cannot grant itself a role or scope it does not hold |
| `access.mcp-ineligible-scopes` | deny | admin scopes cannot be granted to OAuth clients of kind `mcp` |
| `access.last-admin` | deny | the last active admin cannot be removed or demoted |

**[DECIDED]** (Wave 3A, `packages/policy/src/catalog/access.ts`.) The access
rules as implemented. They read the `access` fact, which `packages/auth`
computes from the Control Store for the change at hand (the policy package
queries nothing); a missing or malformed fact is `unknown` and denies.

| Rule id | Applies to | Severity | Rule |
|---|---|---|---|
| `access.no-self-escalation` | `access.role_binding.create` | deny, not overridable | no binding for oneself; every permission of the granted role must be held by the actor at a scope that covers the binding scope, by the registry (a scope the registry does not know is covered by `global` only) |
| `access.within-reach` | role binding create and delete | deny, not overridable | who manages access for one product or project only: inside that scope, no role beyond their own, not for themselves, not for a service account, never longer than their own ([`authorization.md` §3.4](../08-auth-and-security/authorization.md#34-roles-given-in-one-product-or-project)) |
| `access.approval-above` | `access.role_binding.create` | require approval (1, no parameter) | a role that manages access or approves, given by such a person where it can reach production; only somebody whose own role reaches further than the giver's approves |
| `access.owner-only` | role binding create and delete, identity disable, enable, erase | deny, not overridable | granting or removing `owner`, and disabling, enabling or erasing an owner, needs an owner |
| `access.last-owner` | role binding delete, identity disable, erase | deny, not overridable | never removes the last active owner (the Control Store enforces it too, under a lock, against concurrent requests); it replaces `access.last-admin`, whose intent it is: `owner` is the role that cannot run out |
| `access.policy-safety` | `access.policy_settings.update` | deny, not overridable | a non-owner may only tighten; a change whose direction is not known to be a tightening is treated as lowering safety (order §41: unknown is not safe to relax). Known directions exist only where a comparator is written (`approval.self-approval`: `allowed` true → false and a longer `criticalCoolingSeconds` tighten) |
| `access.erase-approval` | `access.identity.erase` | require approval (`approvals`, default 1) | erasure destroys data that cannot be restored |
| `approval.self-approval` | `approval.approve` | deny, not overridable | OD-9: a self-approval is allowed when `allowed` (default true); `criticalCoolingSeconds` (default 600) is the cooling period of a `critical` self-approval |
| `approval.batch-limits` | `approval.approve_batch` | deny, not overridable | **[DECIDED]** (maturation D-9) a batch approval decides at most `maxItems` operations (default and ceiling 25); a larger cap lowers safety (owner-only) |
| `authorization.window-limits` | `authorization_window.create` | deny, not overridable | **[DECIDED]** (maturation D-8) an authorization window lasts at most `maxMinutes` (default and ceiling 15) and lists at most `maxPlans` plans (default and ceiling 25); larger caps lower safety (owner-only) |

**[DECIDED]** (Wave 3B) `access.mcp-ineligible-scopes` is an invariant,
not a configurable rule in the `pv1` registry: it is never overridable and
granting delegated authority is an inline security change, not a plan, so
no policy evaluation would run on it. It holds in three places that agree:
the scope catalog (`mcpGrantable`, `clientKinds` in
`packages/contracts/src/scopes.ts`), the authorization server and the central
engine (an `mcp` client is never offered, consented, issued, refreshed or
authorized such a scope) and the database guard (`oauth.scopes_holdable`
refuses the grant row). The same holds for the delegation side of
`access.no-self-escalation`: consent and machine grants never exceed what
the creator holds now (`SCOPE_NOT_DELEGABLE`), checked by the application and
by the database.

**[DECIDED]** (G3B final hardening, 2026-10-06) Two further invariants of
the same kind, never configurable: a client of kind `mcp` holds the MCP
resource only (`RESOURCES_BY_CLIENT_KIND`, the engine, the bearer
authentication and the `oauth.grants` check), and the device authorization
grant never carries a scope whose contract says `explicitConsent`
(`isDeviceFlowScope`, the device endpoint and the device-code guard with
`oauth.scopes.explicit_consent`).

## 5. Policy configuration

**[DECIDED]** Configuration (thresholds, which environment is the evidence
environment, maintenance windows, whether agent production applies need
approval) lives in the Control Store, at product, project, environment or target
level, with the most specific level winning. Changing policy configuration is
itself an `access.*`-class operation: planned, admin-only, audited. Policy
configuration is never set by environment variables (P-12).

`policyVersion` is computed from the deployed rule code version (package version
+ git commit of the server build) and the hash of the effective configuration
for the subject. A plan records it. At apply, the engine re-evaluates and compares:

- same decision class and requirements met → proceed
- stricter result → `PLAN_STALE` (binding `policy`)
- more permissive result → proceed with the plan's (stricter) requirements; a
  plan never becomes more permissive after the fact

### 5.1 Policy version `pv1`

**[DECIDED]** (Wave 2) A stored value (plans, approvals, audit `decision`
member); a change of the construction is `pv2`. Golden vectors:
`tooling/golden/policy-version.json`.

```
input = UTF8("exponetdb/policy-version/pv1") LF
      + frame("code",   UTF8(codeVersion))
      + frame("rules",  UTF8(JCS(rules sorted by id)))
      + frame("config", UTF8(JCS(config)))
frame(label, b) = UTF8(label) LF decimal(len(b)) LF b LF
policyVersion = "sha256:pv1:" + lowercase hex(SHA-256(input))
```

- `codeVersion` is the server build, `<package version>+<commit>`
  (`[0-9A-Za-z.+-]`, 1 to 128 characters).
- `rules` lists `{"id", "version"}` of every rule that applied to the
  request; a rule's `version` is bumped when its semantics change.
- `config` has exactly one member per listed rule: its effective parameters
  (an object), after resolution (§5.2).
- Refusals, in this order: `invalid_code_version`, `invalid_rule`,
  `duplicate_rule`, `config_mismatch`.

### 5.2 Configuration storage

**[DECIDED]** (Wave 2) `policy.rule_settings` holds append-only revisions per
`(scope_kind, scope_id, rule_id)`: scope kinds `installation`, `product`,
`project`, `environment`, `target`, each with an id of its kind; revisions
follow each other (`EXP01`); the database records the writing login. Only
`exdb_worker` may insert (the planned operation that changes settings runs
there); `exdb_serve` and `exdb_worker` read; nobody updates or deletes.
Resolution: the latest revision per level; per parameter, the most specific
level wins; a setting may set only parameters the rule declares, with the JSON
type of the default, else the rule is `unknown` for that subject.
Maintenance windows (`windows` facts) are **[PLANNED]** with the first rule that
needs them.

**[DECIDED]** (Wave 7, OD-13 (a)) A policy-settings plan
(`POST /policy-settings/plans`, kind `access.policy_settings.update`)
names the scope `installation` or, since Wave 7, `target` with a
registered target's id; product, project and environment settings are not
planned yet. For a target setting, the effective parameters before and
after include what the target inherits from the installation, so
`access.policy-safety` judges the change against what applies there.
**[DECIDED]** (2026-12-24) Such a plan is therefore bound to both revisions,
the target's and the installation's: when either was changed since, the
apply is refused with `PLAN_STALE`. Changes of one rule take turns, and the
revisions are read once more in the transaction that writes the setting.
**[OBSERVED]** (`packages/policy/src/target-settings.ts`) A setting of one
target is planned only for a rule that is decided with a target in its subject
(reading rows, sessions, migrations, drift, a restore, an interrupted
registration that goes on). Rules about people,
access, approvals, break-glass, nodes and backup repositories are decided
without one, so the plan is refused with `VALIDATION_FAILED` and the reason;
an older setting of that kind stays readable, changes nothing and is marked
"No effect". Whether a person may approve their own plan is read in one place
(`selfApprovalParams`) by the approval, the plan's requirements and its
explanation; a plan an agent made for a person is no self-approval, so the
explanation says that this person may approve it.
A rule may check its parameters beyond their JSON types (`checkParams`):
`data.read` refuses an unknown mode or a malformed column pattern when the
plan is made. `approval.self-approval` refuses a cooling period over a day. `access.policy-safety` knows the direction of
`approval.self-approval` and of `data.read` (`disabled` > `humans_only` >
`by_tier` and `agents_restricted` > `enabled`, and a change between those two
counts as loosening, because each is looser on one tier; removing a masked
column loosens); any other change
counts as lowering safety, which only an owner may plan.

## 6. Hooks

**[DECIDED]** Rules obtain facts through typed fact providers, not by querying
arbitrary tables:

| Fact provider | Supplies | Owner package |
|---|---|---|
| `evidence` | verified applications of a migration on other targets | migrations |
| `ledger` | current ledger of the target, mismatches | migrations |
| `backups` | latest verified backup per cluster/target, repository health | backups |
| `windows` | maintenance windows | policy |
| `analysis` | compatibility, lock, lint results of the plan | migrations / kind |
| `principal` | identity kind, client kind (`web`, `cli`, `mcp`, `ci`), re-auth time | auth |
| `access` | for one access change: whether the actor is an owner, the target identity, the role, permissions the actor does not hold at a covering scope, active owners, whether an owner is removed, whether a policy change lowers safety (Wave 3A) | auth |
| `target` | tier, state, placement, cluster health | registry, diagnostics |

A rule declares which providers it needs; a missing provider result is
`unknown`, which fails closed.

## 7. Testing

- Each rule has table-driven unit tests for pass, fail, not applicable and
  unknown.
- A policy matrix test runs every operation kind through every interface
  (Web App session, REST token, MCP token, CLI) with the same fixture and asserts
  identical decisions (C-9).
- Adversarial tests: a plan created under permissive configuration, then
  configuration tightened, apply must be stale; break-glass for rule A must not
  satisfy rule B; an AI client token can never carry a break-glass override.
