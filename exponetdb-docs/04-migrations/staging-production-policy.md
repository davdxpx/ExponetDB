# Staging-before-production policy and break-glass

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 6 |
| Read before | [`verification.md`](./verification.md), [`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md), [`../02-control-plane/operations-engine.md` §8](../02-control-plane/operations-engine.md#8-break-glass) |
| Decision | [ADR-0012](../01-architecture/adr/0012-staging-before-production.md) |

**[OBSERVED]** REOSA's rule today: every migration goes to staging immediately;
production immediately only if compatible with the running build, otherwise after
the deploy (`REOSA/.claude/rules/migrations.md`). It is enforced by nothing but
the discipline of whoever holds the hosted provider's MCP credentials: there is
no hook, CI step, PR-template item or script (REOSA migration audit 2026-10-04).

**[DECIDED]** ExponetDB turns the rule into an engine invariant
([C-15](../00-product/constitution.md#c-15-production-requires-verified-staging-evidence)).

## 1. The evidence chain

### 1.1 Which staging counts

**[DECIDED]** Evidence relationships are configuration in the registry, not
naming conventions:

- Each **environment** of a product may name an `evidence_from` environment of the
  same product (`production.evidence_from = staging`).
- For a project `P` and a prod-tier target `P/production`, the **evidence target**
  is `P/<evidence_from>` (for example `reosa/platform/staging`).
- **[DECIDED]** (Wave 6, G6 order §33) There is **no evidence bypass**. The
  registry field `evidence_override` (value `none`) records that a project has
  no staging database, and it stays an admin-only, audited registry change, but
  it never makes a production plan proceed without evidence: an additive
  shortcut would contradict C-15, and C-13 to C-16 have no temporary
  production exception. A production target without a configured evidence
  target has `evidence: missing`; rule `migration.staging-evidence` denies the
  plan, and only a human-only, time-boxed break-glass grant that names that
  rule lets it proceed (§4). The earlier design of a rule
  `migration.no-evidence-environment` (approval unless additive) is withdrawn;
  changing C-15 is outside Wave 6.
- Several non-production environments (for example `preview-*`) may exist; only
  the configured evidence environment counts. Evidence from a preview database
  is not evidence.
- Chains are allowed (`production ← staging ← dev`) but each link is checked only
  against its direct predecessor.
- **[DECIDED]** ExponetDB does not assume staging and production share a server.
  Evidence is about the *target*, wherever it is placed.

### 1.2 What counts as evidence

**[DECIDED]** For a prod-tier plan containing migration `M` with apply checksum
`C` and verify digest `V`, evidence exists when **all** hold on the evidence
target `S`:

1. `S`'s ledger contains `M` with checksum `C` (not reverted).
2. `S`'s latest verification of `M` is `passed` and was run with verify digest
   `V`. `V` binds the complete `verify.sql`, its comment directives included
   ([`migration-bundles.md` §3](./migration-bundles.md#3-checksum-semantics)),
   so evidence never carries over to a verification whose checks, coverage or
   declared consumer code differ.
3. The evidence was produced by this installation and `S`'s identity marker is
   intact. **[DECIDED]** (verification campaign VC-079, VC-153, 2026-11-02) An
   operation id alone is not attribution: the ledger row counts only when an
   operation of `S` listed the migration (its progress in the Control Store), `S`'s
   ledger agrees with its mirror in the Control Store (one divergence on `S` is
   no evidence at all: the mirror exists to catch tampering), and the passing
   verification is one the Control Store mirrored, unchanged (the live row equals the mirror's copy
   in migration, verify digest and status; the ledger row equals it in verify digest,
   `fingerprint_before` and revert state). Two hand-written rows quoting
   a genuine or unrelated operation id are therefore `missing` or `unverified`,
   and the plan is denied. The apply re-checks the same rules, and the very
   verification the plan bound.
4. `S` has not been restored to a state *before* `M` since (generation check:
   the ledger row exists in `S`'s current generation).

**Live confirmation.** At plan time and again at apply acceptance, ExponetDB
reads `S`'s ledger and verification rows directly (observer role). If `S` is
unreachable, evidence is `unknown` and the plan is denied with
`STAGING_EVIDENCE_UNREACHABLE` (fail closed, C-11). The Control Store's evidence
record is used for display and explanation, never as a substitute for the live
read. Break-glass can override `migration.staging-evidence` in each of its forms
(unreachable, missing, unverified; see §4), but it never turns a ledger row that
fails conditions 3 or 4 into evidence.

### 1.3 Lineage (structural sameness)

Evidence says "the same change worked on staging". It does not say "production is
in the same state staging was". **[DECIDED]** The plan therefore also reports
**lineage**: whether production's current fingerprint equals staging's
`fingerprint_before` for the first migration of the plan.

- `match`: strongest evidence; after apply, production's `fingerprint_after` is
  expected to equal staging's (checked by L3, see verification.md).
- `mismatch`: the plan shows the structural diff between the two (from stored
  canonical documents). Policy decides: default **warn** for projects with
  imported legacy history (REOSA's environments are known to differ), target
  **require approval** once environments are reconciled
  (**[DECIDED]** [OD-14](../00-product/open-decisions.md#od-14-strictness-of-fingerprint-lineage-for-production) (a), 2026-10-12; a mismatch never makes missing or wrong evidence valid).
- `unknown`: no stored `fingerprint_before` on staging (legacy) → like mismatch.
- **[DECIDED]** (maturation F-12, 2026-12-05) On a mismatch the plan names
  the difference of the two ledgers: `facts.lineageDifference.missingHere`
  (migrations the evidence target had applied before the plan's first
  migration that production lacks; typically experiments or blocked
  bundles that never reached production) and `onlyHere` (migrations only
  production has, such as a hotfix). Rule `migration.fingerprint-lineage`
  puts the ids in its message; when both lists are empty it says the
  difference is outside the ledgers (drift). At most 32 ids per list.
  **[DECIDED]** (2026-12-23) `facts.lineageDifference.openDrift` holds the
  open drift findings of that moment: the number on production with its first
  five objects, and the number on the evidence target (without names: who sees
  a production plan need not see that target). The rule's message says them.
  They are as old as the last drift check, and the message says so; when
  neither list has an id and no finding is open, the plan advises a check. The
  message shortens long lists; the facts hold up to 32 ids of each.
  The approval requirement is unchanged.

**[OBSERVED]** REOSA's staging and production already differ structurally
(2026-09-14: 286 vs 289 tables, 343 vs 345 policies; one production policy
still on `auth.uid()` while staging has the fix; `pg_default_acl` differed in
August). A strict lineage gate on day one would block every production
migration; hence the staged default.

## 2. The production gate

```
production plan for M (checksum C, verify digest V)
        │
        ▼
evidence target configured?  ── no ──▶ evidence missing → deny (break-glass only, human-only; no override)
        │ yes
        ▼
S reachable?  ── no ──▶ STAGING_EVIDENCE_UNREACHABLE (break-glass only)
        │ yes
        ▼
M in S's ledger with checksum C?  ── no ──▶ STAGING_EVIDENCE_MISSING (break-glass only)
        │   (M with a different checksum → MIGRATION_CHECKSUM_MISMATCH, never overridable)
        ▼ yes
latest verification of M on S passed with digest V?  ── no ──▶ STAGING_VERIFICATION_FAILED (break-glass only)
        │ yes
        ▼
dependencies of M applied AND verified on production (or earlier in this plan,
  or a failed one the plan declares to fix: forwardFixFor, failure-and-recovery.md §3.1)?  ── no ──▶ MIGRATION_DEPENDENCY_UNVERIFIED
        │ yes
        ▼
lineage check (warn / require per OD-14)
        ▼
compatibility, lock severity, destructive, non-transactional, agent-initiated → requirements (approval, re-auth, backup)
        ▼
policy decision recorded in the plan
```

### 2.1 Production observed on a hosted provider (W10-4)

**[DECIDED]** (Wave 10 order, W10-4 option (a), 2026-11-04;
[ADR-0039](../01-architecture/adr/0039-observed-targets-on-hosted-providers.md)
§3 as amended) While REOSA production is an **observed** target (OD-7b: no
apply before Wave 11), a `migration.apply` plan for it is built for real and
stored **denied** by rule `migration.observed-target` (deny, never
overridable by break-glass or by a setting). Accepting it is `PLAN_DENIED`;
no operation and no approval can exist for it. The kind refuses such a plan
a second time: its bindings report `target: observed`, so an acceptance
invalidates the plan (`PLAN_STALE`, audited `plan.invalidated`) and a worker
fails a queued operation of it (`PLAN_STALE`); its execute refuses with
`TARGET_OBSERVED_ONLY` before anything runs. The rule fails on
`facts.targetMode` **or** `content.target.mode` being `observed`, so a plan
path that forgot the fact stays denied. Every other migration plan on an observed target (verify, resume,
rollback, baseline, import, reconcile) and every diagnostics or role plan
stays refused at plan time with `TARGET_OBSERVED_ONLY`.

What the plan shows and binds, read as the observer, writing nothing:

- **Identity**: the cluster's pinned `system_identifier` and the database
  oid recorded at registration (no marker exists); a copy of the database
  is `TARGET_IDENTITY_MISMATCH` (`database_oid`), another cluster
  `CLUSTER_IDENTITY_MISMATCH`.
- **The binding**: `content.target` with `mode: observed`, system
  identifier, database oid and server version; `expectedState` with the
  fingerprint, the extensions and the `ls1` hash of an **empty** ledger.
- **The evidence**: §1.2 unchanged, read live from the evidence target, with
  the verification id per migration (`present`, `missing`, `unverified`, …).
- **The pending model** (stated as it is): pending means "not applied by
  ExponetDB", anchored on the **evidence target's** baseline
  (`expectedState.anchor`, from the Control Store's `ledger_state` of
  staging). It does not say what production's database holds. Production's
  real object state shows in the lineage only: production's fingerprint
  against staging's fingerprint before the first pending migration, where a
  **mismatch is expected** (`analysis.observed.lineage`).
- **The legacy ledger**: `supabase_migrations.schema_migrations` is read for
  `version` and `name` only (never `statements`; a column grant on those two
  is enough) and bound as a digest and an entry count
  (`expectedState.legacyLedger`), `unreadable` when the observer may not
  read it, `absent` when the table does not exist; never an empty list. It
  is bound only, never used for matching.

**[OBSERVED]** (2026-11-04) Built and proven on the local test servers
(PostgreSQL 17: `packages/migrations-engine/test/observed.int.test.ts`,
`apps/server/test/http-migrations.int.test.ts`,
`apps/server/test/mcp-plans.int.test.ts`). **Limit:** on the real targets
every plan for production is denied as observed anyway, so "refused for
missing evidence alone" is proven only on the local containers; the
real-target run waits for the owner's GO.

### Compatibility and the running build

REOSA's "production only after deploy" rule for non-additive migrations depends
on a fact ExponetDB cannot observe: which application build is deployed.
**[DECIDED]** For prod-tier migrations classified `potentially_breaking`,
`data_rewrite`, `destructive` or `unknown`, the required approval includes an
explicit **compatibility attestation**: the approver confirms "the running
application is compatible with this change" (and may reference a build id). The
attestation is stored with the approval and audited. A future integration may
let a deployment pipeline report the deployed build so that the attestation can
be checked mechanically ([`authoring-and-ci.md`](./authoring-and-ci.md#8-runtime-schema-contract)).

### Destructive migrations and backups

**[DECIDED]** Policy hook `migration.destructive-backup`: a prod-tier migration
classified `destructive` or `data_rewrite` requires a **verified** backup of the
target's cluster newer than 24 h (configurable), or the plan includes a
pre-migration backup step (a `backup.run` job executed and verified before the
migration starts, part of the same operation). Without the backup subsystem
(before Wave 9) such migrations require break-glass on prod tier. Optional hooks,
configured per environment: maintenance window, approval count.

## 3. Hotfixes

A hotfix is a change applied to production without staging evidence.
**[DECIDED]** It is possible only through break-glass (§4). Afterwards:

- The production ledger row is marked (via the plan's overridden rules) as
  `evidence: break_glass`. **[PLANNED]** Not built: the target ledger has no
  such column; the plan that applied the row is named by the finding below
  (`operationId`, `planId`), and its overridden rules are on that plan.
- A finding `hotfix_without_evidence` stays open until the same migration (same
  id and checksum) has been applied and verified on staging, restoring the
  invariant "staging contains everything production contains".
  **[DECIDED]** Built in Wave 10 (W10-3, OD-65 (a); reworked after the
  review of 2026-11-04): the worker task `ledger.watch` (every 10 minutes)
  compares every migration this installation applied on a production target
  (its Control Store mirror, origin `exponetdb`, not reverted; legacy-import
  and baseline rows have no staging counterpart by id and are not counted)
  with the evidence target's ledger, read live as its observer with the trust
  rules of planning (the same id and checksum, not reverted, a passed and
  mirrored verification with the same verify digest; a bundle without
  verify.sql has no verify digest on either side and compares equal). The
  evidence target is read once per round for all its production targets, and
  the check runs even when the production target's own ledger read failed.
  One warning `health` finding per production target names the 64 newest
  such migrations with what staging has of each (`missing`, `unverified`,
  `other_verify_digest`, `checksum_differs`) and counts them all; when the
  evidence target's own ledger disagrees with its mirror, it says that instead
  (`details.cause = evidence_divergent`: no row there is evidence). It is
  resolved `cleared` when none is left, and `superseded` when nothing can be
  compared any more (the environment names no evidence environment, its
  target is decommissioned, or it is observed). Opening and resolving are
  audited by the worker (`ledger.hotfix_without_evidence.detected`,
  `.cleared` with the resolution). It detects any such migration, not only a
  break-glass one. An evidence target that cannot be read now (unreachable,
  refused, identity mismatch) leaves the finding as it is and does not fail
  the round, as planning calls it `unreachable`. An observed production target
  (W10-D3) has no ExponetDB ledger and is not compared.
- If the hotfix cannot be applied to staging as-is (staging diverged), the
  resolution is a reconciling migration on staging plus an explicit
  resolution note on the finding. **[PLANNED]** There is no operation to
  resolve a finding with a note yet; until there is, such a finding stays
  open.

## 4. Break-glass for migrations

General break-glass mechanics are in
[`../02-control-plane/operations-engine.md` §8](../02-control-plane/operations-engine.md#8-break-glass).
Migration-specific rules:

**[DECIDED]** (maturation decision D-4, 2026-12-05; proposed OD-76; the code's
set, which is the stricter one; earlier versions of this table also listed
`migration.fingerprint-lineage`, `migration.compatibility`,
`migration.lock-risk` and `migration.agent-production`, none of which was ever
overridable in the code). Break-glass never satisfies or overrides an approval.

| Overridable by break-glass (risk tier) | Never overridable |
|---|---|
| `migration.staging-evidence` (missing, unverified, unreachable) (high) | `migration.checksum-consistent` |
| `migration.staging-verify-digest` (elevated) | `migration.dependencies-satisfied` (missing or cyclic dependencies) |
| `migration.dependencies-verified` (high) | forbidden statement classes, blocking lints |
| `migration.destructive-backup` (critical: waits 10 minutes while there is another owner, OD-75) | `migration.fingerprint-lineage`, `migration.compatibility`, `migration.lock-risk`: their approval requirement |
| | `migration.agent-production`, tier separation for AI clients |
| | target or cluster identity mismatch, ledger divergence, plan staleness, `migration.observed-target` |

All four are production-only: an activation naming one for a nonprod target is
refused (`BREAK_GLASS_RULE_NOT_APPLICABLE`).

**[DECIDED]** Break-glass for migrations is **human-only**: the plan must be
created and applied by the human who holds the grant, in the Web App or the CLI,
with re-authentication. An AI agent can prepare the bundle and even a
(denied) plan; the human re-plans under break-glass. Rationale: the moment the
normal safety net is removed is the moment the decision must be unambiguously a
person's.

Every break-glass migration produces: the `bgl_` grant record with reason,
overridden rule ids and expiry; a plan carrying `overriddenRules`; a visible
banner in every interface; out-of-band notification; a post-incident review
finding.

## 5. Agents and production

**[DECIDED]** Defaults (each a policy setting the owner can change):

- AI clients may plan production migrations if their grant includes
  `migrations.plan` (planning has no side effect and is how agents explain
  readiness).
- AI clients may apply to production only with `migrations.apply:prod` in their
  grant, and every production apply initiated by an AI client requires one human
  approval in the Web App (policy rule `migration.agent-production`).
  **[DECIDED]** OD-9 (a), 2026-10-05: an agent proposes, a human approves
  ([OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization));
  relaxing this to "only non-additive" would be a new owner decision.
- Non-production applies by AI clients need no approval for being
  agent-initiated (`migration.agent-production` applies to the prod tier
  only; rules that bind every caller, such as
  `migration.verify-consumer-code`, still apply). **[DECIDED]** (Wave 7
  order decision 11, 2026-10-12) There is no target flag `protected`: an
  earlier draft required an approval for a `destructive` migration on a
  "protected" non-production target, but the registry has no such field;
  the exception is removed, as implemented since Wave 6
  ([open-decisions.md](../00-product/open-decisions.md#decisions-of-the-wave-7-order-2026-10-12)).

This reproduces the developer experience REOSA has today ("Claude applies to
staging immediately, and to production immediately if additive") with one added
step for production: the human tap on "Approve" in the Web App, which is also
where the plan, its evidence and its analysis are shown.

## 6. Tests

- Matrix: {evidence present, missing, other checksum, unverified, verified with
  other digest, staging unreachable, staging restored to older generation} ×
  {human, agent} × {additive, destructive} → expected decisions.
- Hotfix flow: break-glass apply, finding raised, staging apply clears it.
- Evidence spoofing: ledger row on staging inserted by hand (unknown
  `operation_id`) is not evidence (and raises `LEDGER_DIVERGENCE`).
- Configuration change of `evidence_from` invalidates active plans (policy
  binding).
