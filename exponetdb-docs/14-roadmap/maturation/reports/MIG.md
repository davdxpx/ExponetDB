# MIG: migration authoring, server side (maturation initiative)

| | |
|---|---|
| Session | MIG, under the orchestrating session of the initiative |
| Branch | `feat/maturation-migration-authoring` (no pull request, as ordered) |
| Input | [`../walkthroughs/UXT-1.md`](../walkthroughs/UXT-1.md) (F-02, F-03, F-04, F-07 to F-10, F-12 to F-14), [`../walkthroughs/UXT-5.md`](../walkthroughs/UXT-5.md) §4 and §5 (F9, F15) |
| Accepts | nothing; every gate stays the owner's |
| Boundaries kept | no Web App change (`apps/web` untouched); `c1`, `ls1`, `fp1`, golden vectors and frozen Control Store bundles unchanged (`golden:history` against `origin/main`: intact, 21 frozen bundles byte-identical); contracts changed additively; no real host contacted |

Labels as in the [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**, **PLANNED**.

## Commits

| Commit | Findings |
|---|---|
| `feat(migrations): readable lint, lock and lineage facts and explained statement failures` | F-02, F-03, F-09, F-12 |
| `fix(authorization): let a developer bound to staging lint, classify and read the project's bundles` | F-07, F-08 |
| `feat(migrations): discard a pending bundle that will never be applied` | F-03, F-10, F-13 |
| `fix(registry): show the target's ledger summary instead of a constant null` | F-14 (UXT-5 F15) |
| `fix(authorization): keep project reads refused to tier-restricted delegations` | F-07 (narrowing) |
| `docs(maturation): MIG report, OD-41 evidence` | F-04, this report |

## Per finding

### F-02 Lint semantics (IMPLEMENTED, TESTED LOCALLY)

**Change.** Decision [D-MIG-1](../decisions.md):

- A finding that blocks on the plan's tier is reported with **level `error`**;
  its configured level is kept in `escalatedFrom`. A `warn` or `info` finding
  **never** blocks. (`packages/migrations/src/lint/lint.ts`, emitter.)
- Every finding carries **`blocksProduction`** (would a production plan of the
  same bundle refuse it). Staging plans are linted as before and now say
  what production will refuse: `content.facts.productionBlockingFindings`,
  `change.analysis.summary.productionBlockingLints`, and rule
  `migration.lint-errors` passes on staging with the message "No blocking
  finding on this target; N findings will block the production plan …". It
  does **not** deny the staging plan (staging stays the place to try; a policy
  parameter could make it deny later, owner check in D-MIG-1).
- A denied plan names the rules (`content.facts.blockingRules`, rule message
  "The bundles have 1 blocking finding: table_without_grant.") and a
  remediation that points to `change.analysis.perMigration[].lint` and to the
  revision / dependent-bundle / discard ways.
- `table_without_grant` stays blocking on production (consumers require
  explicit grants). Its message now says how to fix it in the same bundle:
  "public.invoices is created without an explicit GRANT. Add the GRANT to
  up.sql of this same bundle (for example GRANT SELECT, INSERT, UPDATE,
  DELETE ON public.invoices TO <application role>;), or to a later bundle that
  depends on this one and is planned together with it. A bundle applied on its
  own later does not clear this finding."
- Lint entries in the plan already carried rule, level, message, file,
  statement index, line and remediation (`change.analysis.perMigration[].lint`);
  added `column`, `blocksProduction`, `escalatedFrom` (additive, optional).

**Tests.**

- `cd packages/migrations && bunx vitest run test/lint.test.ts`: 97 passed
  (new: "lint levels and production blocking (maturation F-02, F-03)", 7 tests,
  including "never reports a blocking finding as a warning" over both tiers).
- `cd packages/policy && bunx vitest run`: 130 passed (new: "lint and lineage
  messages (maturation F-02, F-12)", 6 tests).
- Real PostgreSQL 17: `cd packages/migrations-engine && source /root/exdb-testenv.sh &&
  bunx vitest run --config vitest.integration.config.ts test/authoring.int.test.ts`:
  "warns on staging, refuses on production, and honors the GRANT of a
  dependent bundle" passes (staging plan `allow` with `blocksProduction: true`
  and `productionBlockingFindings: 1`; production plan `deny` with level
  `error`, `escalatedFrom: warn`, `blockingRules: [table_without_grant]`).

### F-03 A migration blocked at production (IMPLEMENTED, TESTED LOCALLY)

**Change.** A `GRANT` on a new table in a **later bundle of the same request
that depends on the table bundle** satisfies `table_without_grant` (the table
exists without grants between the two commits, which denies rather than
widens access). A grant in an unordered bundle, in a bundle the table bundle
depends on, or in a separately applied plan does not count, by design
([`analysis.md` §6](../../../04-migrations/analysis.md#6-linter)). Because the
planner includes unapplied dependencies, planning the grant bundle on
production plans both together, so UXT-1's `add-invoices` + `grant-invoices`
now pass the lint rule on production. The other ways forward (revise, discard)
are under F-10/F-13.

**Tests.** The same integration test plans `[table, grant]` on production:
no `table_without_grant`, `migration.lint-errors` passes, the plan is not
denied. Unit tests: dependent grant counts; unordered grant and a grant the
table bundle depends on do not.

### F-07 / F-08 Permissions (IMPLEMENTED, TESTED LOCALLY)

**Change.** Decision [D-MIG-2](../decisions.md). The project-level migration
reads `migration.lint` and `migration.bundle.get` (bundle
and its files, which is what the plan page's "stored files" reads) are allowed
to a caller whose bindings cover the project **or at least one of its
targets** with `migrations.read` (checked as `migration.status.get` on that
target). `sql.classify` (Draft mode) likewise on any target. Without either,
the refusal is unchanged (the project's own `NOT_FOUND` when it is concealed,
the installation's `PERMISSION_DENIED` for classification), so no existence
leaks. Bundles are project source; no target state was added to these
answers. The promotion stream (`migration.stream.get`) was in a first version
too and was taken out after the PR #88 integration run (see "PR #88
integration regression" below): it shows the project's other targets and
tiers. A tier- or target-restricted
delegation (an agent's nonprod grant) keeps the documented rule that it never
addresses a project (no fallback; `migration_lint` stays unlisted for it in
MCP). A first version extended the fallback to such grants; `mcp.int.test.ts`
pins the existing rule, so it was narrowed back, and extending it is an owner
option in D-MIG-2.
(`packages/application/src/migrations.ts` `#projectRead`,
`packages/application/src/application.ts` `classifySql`,
`packages/registry/src/reads.ts` `targetIdsOf`.)

**Tests.** `cd apps/server && source /root/exdb-testenv.sh && bunx vitest run
--config vitest.integration.config.ts test/http-migration-authoring.int.test.ts`:
5 passed, over the real public app on PostgreSQL 17, per role: owner, developer
on the project, developer on staging only, developer on production only, viewer
(global) all lint, classify, read the bundle and its `up.sql` (200); a developer
bound only in another product gets 404 `NOT_FOUND` for lint, bundle and file
(classification 200: it is installation-level and she holds `migrations.read`
on a target elsewhere); an agent API key restricted to nonprod is still
refused at the project, with and without `migrations.read`. With the
application change reverted, the role tests of that suite fail (checked). `packages/application/test/coverage.test.ts` extended so
`#projectRead` must admit and end in `authorize`.

Not changed: the plan page's "approvals queue PERMISSION_DENIED" for a
developer (approvals are APR's). MCP client: `mcp.int.test.ts` (existing)
still passes: a grant on both tiers lints by project path with the same
result as REST; a tier-restricted grant is not offered `migration_lint` and
is refused.

### F-09 Failure details (IMPLEMENTED, TESTED LOCALLY; corrected after REV-MIG P1-2)

**Change.** On the operation view (REST and the five MCP tools that return an
operation) each failed migration's progress carries, besides `statementIndex`
and `sqlstate`, value-free facts only (decision D-MIG-4):

- `condition`: PostgreSQL's condition name (`undefined_table` for `42P01`, or
  the class name), on every tier, also for older operations;
- `nextSteps`: `revise`, `discard`, `retry` while the id is applied nowhere;
  `fix_forward`, `retry` on production or once any target applied the id
  (REV-MIG P3-2); `retry` first for a lock timeout, deadlock or
  serialization failure; only `resume` for a partially applied
  non-transactional bundle.

The first version also kept PostgreSQL's message (redacted, nonprod only).
The review showed it carries row values (an invalid cast quotes the value, a
`RAISE` can dump a query result) to anyone with `targets.read`, outside
`data.read` and sensitive-column masking. The engine now never reads the
message, hint or DETAIL; the field `serverMessage` is gone from the contract
(it was never released). Stored in the progress row's `gate` jsonb under
`failure`; no Control Store schema change. `toolVersion` of `operation_get`,
`operation_list`, `operation_cancel`, `plan_apply` (3) and `migration_verify`
(4) stays raised once on this branch, their (unreleased) pins updated.

**Tests.** `cd packages/migrations-engine && bunx vitest run
test/statement-failure.test.ts` (3); `cd packages/application && bunx vitest
run test/statement-failure.test.ts` (6: condition, next steps per case
including production/applied, no text field); integration "keeps only the
condition of a failing cast and of a RAISE, never the canary row value"
(a canary in a failing `USING v::int` cast and in a `RAISE … (SELECT
string_agg(v …))`: the canary is in no stored record of either operation —
progress rows, operation events, the operation row, audit events).

### F-10 / F-13 Revise and discard (IMPLEMENTED, TESTED LOCALLY)

**Change.** Decision [D-MIG-3](../decisions.md);
[`migration-bundles.md` "Revising and discarding a pending bundle"](../../../04-migrations/migration-bundles.md#revising-and-discarding-a-pending-bundle).

- **Revise** (existing behavior, now named): the same id with corrected files
  is the next revision while it is applied nowhere. Named in the
  `migration.lint-errors` remediation, in the `table_without_grant`
  remediation and in a failed statement's `nextSteps`.
- **Discard** (new): `POST /api/v1/projects/{id}/bundles/{migrationId}/discard`
  (`migration.bundle.discard`, `migrations.plan` on the project itself (first
  also on one of its targets; narrowed after the PR #88 run), body `{ reason? }`), an append-only record in the new additive
  Control Store bundle `01M94098XTDH9Y470FYR9P3A2T_bundle-discards` and the
  audit event `migration.bundle.discarded` in one transaction. Refused with
  the new `MIGRATION_BUNDLE_NOT_DISCARDABLE` (409; `details.reason`
  `applied` with `targetIds`, `in_use` with `planIds`, `dependents` with
  `migrationIds`). Idempotent (`unchanged`). A discarded bundle leaves the
  target status `pending` (listed in `discarded`, REST only; MCP output
  unchanged) and planning its discarded revision is refused
  (`VALIDATION_FAILED`, issue code `bundle_discarded`); a newer revision
  revives it. Applied history is never touched: no revision, ledger row or
  mirror row is deleted.
- Not changed by design: the promotion stream (`GET /projects/{id}/migrations`)
  still lists a discarded bundle (as `not_applied`); marking it there is a
  follow-up (**PLANNED**, needs an additive stream field).

**Tests.** Integration (engine, PostgreSQL 17): discard a failed bundle, a
second discard is `unchanged`, planning it again is refused, revision 2 with
corrected files plans and applies; each refusal (`applied`, `in_use`,
`dependents`) and the dependent-first order; discards are append-only.
REST: viewer 403, a person outside the project 404, the staging-only and
production-only developers 404 (the project's refusal), the project developer
200 and exactly one audit event. Control Store: `cd packages/control-store &&
bunx vitest run --config vitest.integration.config.ts`: 118 passed (the new
bundle applies and verifies in the ordered bundle list).

### F-12 Lock risk, lineage, "failed" rows (IMPLEMENTED, TESTED LOCALLY; display part for APR/WEB-1)

**Change.**

- A lock on a table that a statement of the **same transactional bundle**
  created does not count towards the bundle's lock severity (so not towards
  `migration.lock-risk`); the statement's lock is marked `onNewTable: true`.
  A table created by an earlier bundle of the plan, and every lock of a
  non-transactional bundle, still count. Gap found: the parser records no
  lock for the referenced table of a `REFERENCES` clause inside
  `CREATE TABLE` (documented in `analysis.md`, not fixed here).
- `migration.fingerprint-lineage` on a mismatch names the difference of the
  two ledgers: "Production and the evidence target diverged before this
  migration; applied on the evidence target but not on production: <ids>"
  (and "applied on production only: …"), or "drift" when both ledgers agree;
  `content.facts.lineageDifference` carries the ids (at most 32 each; ledger
  ids may be `legacy:`/`baseline:` ids).
- "Failed" rows on an approved plan: a `require` rule's `fail` is the plan-time
  evaluation (immutable, part of the plan hash) and means "requires"; whether
  the requirement was met is the approval state, which the APR session
  computes server-side (`requirementMet`). No change here; WEB-1 should label
  such rows "required approval: met/unmet" from APR's field rather than
  "failed".

**Tests.** Lint unit tests "lock severity of tables created in the same
bundle (maturation F-12)" (4); integration "does not call an index on a new
table a lock risk" and "names the migration production lacks" (real
staging/production pair: `lineageDifference.missingHere` = the staging-only
bundle, named in the rule message); policy unit tests for the messages.

### F-04 Connection info (open decision; NOT IMPLEMENTED)

**Finding.** [OD-41](../../../00-product/open-decisions.md#od-41-connection-details-for-people-without-registrymanage)
already asks exactly this and is open with the owner (default (a): only
registry administrators). The walkthrough is the "consumer team asks"
condition of its recommendation, so this session added the evidence and an
updated recommendation, option (c): a `GET /targets/{id}/connection` read for
`targets.read` on **nonprod** targets (host, port, database, TLS server name
and expected `sslmode`, pooler mode, login suffix; never a credential),
production unchanged. Nothing was implemented because the decision is the
owner's. The refusal text is the Web App's (WEB-1) and the structured
refusal (`PERMISSION_DENIED` naming the permission and the roles `owner` and
`admin`) is AGT's.

### F-14 Overview ledger summary (IMPLEMENTED, TESTED LOCALLY)

**Change.** The target view still carried the Wave 4 placeholder
`ledger: null`. It now reads the Control Store mirror at the target's current
generation: `ledgerStateHash`, `appliedCount` (unreverted), `lastAppliedAt`,
`source: cached`, `observedAt`; null only when no operation mirrored the
target yet, and for an observed target. Also fixes UXT-5 F15 (`target_get`).

**Tests.** Integration "counts the applied migrations the mirror holds, and
is null for a target no operation touched": one applied migration reads
`appliedCount: 1` and an `ls1` hash.

## Decisions taken (provisional, in [`decisions.md`](../decisions.md))

| Id | Decision | Owner check |
|---|---|---|
| D-MIG-1 | blocking ⇒ `error`; `warn` never blocks; `blocksProduction` on every finding; staging plans warn, not deny; `table_without_grant` stays production-blocking, a dependent GRANT planned together counts | yes |
| D-MIG-2 | project-level migration reads and `sql.classify` through any target with `migrations.read`; restricted delegations keep the project refusal | yes (extend to restricted grants?) |
| D-MIG-3 | discard as an append-only audited record (not a planned operation), refused while applied, in use or depended on; a newer revision revives | yes |
| D-MIG-4 | a failed statement is explained by value-free facts only; no PostgreSQL message, hint or DETAIL on any tier (supersedes the first F-09 version) | yes |
| OD-41 | not decided; evidence and recommendation (c) added | owner |

## What WEB-1 needs to render (no `apps/web` change was made here)

1. **Plan page, lint.** `change.analysis.perMigration[].lint[]`: `rule`,
   `level`, `blocking`, `blocksProduction`, `escalatedFrom`, `message`,
   `file`, `statementIndex`, `line`, `column`, `remediation`, `code`. Show
   them on every plan (staging too); on a staging plan, mark
   `blocksProduction: true` as "will block production". Summary:
   `change.analysis.summary.blockingLints` and `productionBlockingLints`;
   the denied rule's message already names the rules.
2. **"Check the bundle" and Draft classification** now answer 200 for a
   developer bound to staging (a person's session); the panel's lint result is the same finding
   shape (offline lint assumes production, so `table_without_grant` shows as
   `error` there).
3. **Plan page, stored files** (`GET /projects/{id}/bundles/{mid}/revisions/{n}/files/{file}`)
   answers 200 for anyone with `migrations.read` on a target of the project.
4. **Failure page.** `operation.migrations[]`: `condition`, `nextSteps`
   (there is **no** server message field: D-MIG-4). Map `revise` → "Revise
   this migration" (draft with the same migration id and the stored files
   prefilled; the plan will show revision 2), `discard` → the discard
   action, `retry` → "Plan the same revision again", `fix_forward` → "Write a
   follow-up migration" (a new bundle depending on this one), `resume` → the
   resume flow. Say where to read PostgreSQL's message: reproduce the
   statement where the person may read the data (SQL editor draft on a
   nonprod copy).
5. **Pending list.** `GET /targets/{id}/migrations`: `pending` excludes
   discarded bundles; `discarded[]` (`migrationId`, `name`, `revision`,
   `discardedAt`). Add a "Discard" action (`POST
   /projects/{id}/bundles/{mid}/discard`, optional `reason`) with the three
   refusal reasons rendered from `details.reason` (`applied`,
   `partially_applied`, `in_use`, `dependents`, with the ids).
6. **Lock rows.** `statements[].lock.onNewTable: true`: "lock on a table
   this migration creates; waits for nobody".
7. **Lineage.** `migration.fingerprint-lineage` message and
   `content.facts.lineageDifference.missingHere / onlyHere`: link the ids.
8. **Overview.** `target.ledger` is now filled (`appliedCount`,
   `lastAppliedAt`, `source: cached`, `observedAt`).
9. **Connect sheet.** Until OD-41 is decided: name the roles that can see
   addresses (`owner`, `admin`) and show the driver settings that need no
   address.
10. **Approved plans.** Do not label a satisfied `require` rule "failed";
    use APR's requirement state.

## Verification run (this session, 2026-12-05)

| Command | Result |
|---|---|
| `bun run check` | pass (2 483 files) |
| `bun run typecheck` | 29 of 29 tasks successful |
| `bun run boundaries` | boundaries hold (44 components) |
| `bun run golden:check` | 16 files, all locked |
| `bun run golden:history origin/main` | intact; 21 frozen bundles byte-identical; 5 MCP tool versions newly pinned |
| `bun run secrets` | no secrets in 3 509 tracked files |
| `bun run verify:generated` | 10 files up to date |
| `packages/contracts` unit | 222 passed |
| `packages/policy` unit | 130 passed |
| `packages/migrations` unit | 408 passed |
| `packages/migrations-engine` unit | 93 passed |
| `packages/application` unit | 86 passed |
| `packages/registry` unit | 12 passed |
| `packages/control-store` unit / integration | 27 / 118 passed |
| `apps/server` unit | 218 passed |
| `apps/cli` unit | 234 passed |
| `packages/migrations-engine` integration (all, PostgreSQL 17) | 23 files, 269 passed |
| `apps/server` integration: `http-migrations`, `http-migration-authoring`, `mcp-plans`, `http-registry`, `mcp` | first run: 70 passed, 1 failed (`mcp.int.test.ts`, the restricted-grant rule; it led to the narrowing); after it, the two affected files re-run: 20 passed (the other three were not re-run) |
| `apps/server` integration earlier: `http-wave8-sql`, `http-wave8-parity` | passed (97 with the three above, before the discard commit) |

## Independent review REV-MIG: findings and resolution

Review on branch `feat/maturation-review-mig`
(`exponetdb-docs/14-roadmap/maturation/reviews/REV-MIG.md`), verdict MERGE
AFTER FIXES. Fixed in the commit `fix(migrations): REV-MIG findings …` on
this branch.

| Finding | Resolution | Tests |
|---|---|---|
| P1-1 `CREATE TABLE IF NOT EXISTS` on an existing table drops later locks from the lock severity | Fixed: only an unconditional `CREATE TABLE` (no `IF NOT EXISTS`, not inside a conditional construct) proves a new table, both for the lock-severity exclusion and for "created in this request counts as small" (the same flaw in the size-gated rules). No parser change (`conditionalForm` already marks it). | lint unit tests on grammars 16, 17, 18 (IF NOT EXISTS + ALTER + CREATE INDEX stays `high`; plain CREATE TABLE does not; `create_index_without_concurrently` blocks after IF NOT EXISTS); integration `authoring-majors.int.test.ts` on PostgreSQL 16, 17 and 18: the production plan keeps `migration.lock-risk` failing (approval required). The unit tests fail on the old lint (4 failed). |
| P1-2 `serverMessage` exposes row values to `targets.read` | Fixed (D-MIG-4): no message, hint or DETAIL is read or stored on any tier; the contract field is removed; value-free `condition` and `nextSteps` remain. | canary in a failing cast and in a `RAISE`: absent from every stored record; unit tests. |
| P2-1 a partially applied non-transactional bundle can be discarded | Fixed: refused with `reason: partially_applied` (`targetIds`) while the newest attempt of the id on a target of the project is `partially_applied` or `unknown`. | integration: CONCURRENTLY timed out after statement 0 → discard refused. |
| P2-2 discard not serialized with planning; apply does not re-check | Fixed: apply and resume planners hold the project's discard lock shared until the plan commits (discard holds it exclusive); the resume planner refuses a discarded id; `checkBindings` (accept and execution start) refuses a plan whose revision was discarded (`PLAN_STALE`, `content` → `discarded`). | integration: a discard waits while a planner holds the lock; a plan with a later discard row is refused at accept. |
| P3-1 `blocksProduction` of size-gated rules uses the staging size | Decided, documented (analysis.md §6): an estimate on staging; production re-lints with its own sizes. Marking every index on a small staging table as production-blocking would make the warning noise. | n/a |
| P3-2 `nextSteps` offers revise/discard where both would be refused | Fixed: on production, or when any target's mirror lists the id unreverted, `fix_forward` and `retry` instead. | application unit tests. |
| P3-3 `sql.classify` fallback ignores the restricted-delegation narrowing | Fixed: a tier- or target-restricted delegation keeps the installation decision. The fallback stops at the first allowed target (at most 500 checked); accepted as is. | application unit suite; existing server suites. |
| P3-4 a staging-only `migrations.plan` holder may discard a bundle pending for production; unrestricted agent keys may discard over REST | Decided, documented (migration-bundles.md): accepted, because the bundle reached no database, the discard is audited, and a new revision undoes it; the same holders may already ingest. Owner check stays in D-MIG-3. | n/a |
| P3-5 resume plans carry no `blockingRules` | Fixed: resume facts name their rules (`resume_cleanup_required`, `resume_readback_ambiguous`, `statement_forbidden`). | typecheck; resume suites in the engine integration run. |
| P3-6 the ledger-summary test does not prove "null before any operation" | Fixed: the test now asserts `null` exactly for a freshly registered target. | integration F-14 test. |

**Verification after the review fixes (2026-12-05):** `bun run check`,
`typecheck` (29/29), `boundaries`, `golden:check`, `golden:history origin/main`
(intact; 5 MCP tool versions newly pinned on this branch), `secrets`,
`verify:generated` green; unit: contracts 222, migrations 415,
migrations-engine 91, application 85, policy 130, registry 12, control-store
27, server 218, cli 234; integration on PostgreSQL: migrations-engine all
24 files, 275 passed (including `authoring-majors.int.test.ts` on 16, 17,
18); server `http-migrations`, `http-migration-authoring`, `mcp-plans`,
`http-registry`, `mcp`: 71 passed.

### REV-MIG round 2

| Finding | Resolution | Tests |
|---|---|---|
| P1-1b an unqualified `CREATE TEMP TABLE big` counted as creating `public.big`, so later locks on the live table looked "new" and production lost the lock-risk approval | Fixed at the root (`packages/postgres/src/parser/migration.ts`): `CREATE TEMP`/`TEMPORARY`/`LOCAL TEMP TABLE`, `CREATE TEMP TABLE … AS` and a table in a `pg_temp` schema are recorded as an object in `pg_temp` with no `createdTable` and no expectation (the old expectation on `<search path>.<name>` was also wrong, and so was the `table_without_grant` finding); they create only session state, so no `verify.sql` coverage is needed. `UNLOGGED` stays persistent. Temporary tables stay allowed in bundles (backfills, legacy replays). Same-class check of `createsNewTable`: only an unconditional, persistent `CREATE TABLE` counts; `CREATE TABLE … PARTITION OF` and `LIKE` name other relations whose locks count in full. | lint on grammars 16, 17, 18 for every temporary form (locks count, the index build blocks production, no grant and no coverage finding; UNLOGGED still new); integration `authoring-majors.int.test.ts` on PostgreSQL 16, 17, 18: staging applies the bundle, the production plan keeps `migration.lock-risk` failing. |
| Verify-check `detail` (row values) returned to every `targets.read` holder on production, also agents (pre-existing since Wave 6) | Fixed (D-MIG-5, recorded as [OD-86](../../../00-product/open-decisions.md#od-86-verify-check-details-are-target-data)): on a target that is not nonprod, `firstFailure.detail` is returned only to a caller who may read that target's rows as `sql_query` would (`query.run` authorization, an allowing `data.read` rule: `humans_only` for agents, no sensitive columns on the target); everyone else gets check name, counts, outcome and a marker. Applied in the operation view (REST, Web App, every MCP tool that returns an operation) and `migration.get`. Nonprod unchanged; audit events and logs never carried it. | over the real public app (PostgreSQL 17): production — owner and a developer bound there see the value, a viewer and an agent API key with `data.read:prod` get the marker; staging unchanged; the suite fails without the change. Unit tests for the masking; the structural coverage test pins that `rowsReadable` checks `query.run`, the `data.read` rule and sensitive columns. |

Merged `origin/main` (with #83) after the fixes: the bundle `bundle-discards` now depends on main's `operation-expired-lease-cancel` (one chain), the discard lock uses `EXDB_HASHED_LOCK_NAMESPACE`, the action's wave is `M`, and the five MCP tools are raised once more over main's released pins (`migration_verify` 5, the others 4).

**Verification after round 2 and the merge (2026-12-05):** `check`,
`typecheck` (29/29), `boundaries`, `golden:check`, `golden:history origin/main`
(intact; 80 tool versions unchanged, 5 newly pinned), `secrets`,
`verify:generated` green; unit: contracts 231, postgres 1 449, migrations 430,
migrations-engine 91, application 99, policy 130, registry 12, control-store
28, server 227, cli 234; integration: control-store 119, migrations-engine
24 files / 280, server (`http-migrations`, `http-migration-authoring`,
`mcp-plans`, `http-registry`, `mcp`) 73.

### REV-MIG round 3

| Finding | Resolution | Tests |
|---|---|---|
| R3-1 (P2) a name created and then dropped (or renamed away) stayed "new", so a live table moved under it lost its lock facts and the index-build check | Fixed: newness is walked statement by statement (`newTablesAt` in `packages/migrations/src/lint/lint.ts`): an unconditional CREATE makes a name new; a DROP, a rename or `SET SCHEMA` away, a table renamed or moved onto the name, and any procedural statement end it; renaming the new table carries its newness. Used by the lock-severity rule and the size-gated rules alike. The parser now records the destination of a table rename (`renamedTo`). | lint on grammars 16/17/18: drop then SET SCHEMA in, drop then RENAME onto, rename away then RENAME onto, SET SCHEMA away then in, a DO block between (all keep `high` and block the index build); rename of the new table stays new. 21 of these fail on the old code. Integration on PostgreSQL 16/17/18: create, drop, rename a live table onto the name, index → production keeps `migration.lock-risk`. |
| R3-2 (P2) `ALTER TABLE … SET SCHEMA` had no lock | Fixed in the parser: `ALTER TABLE SET SCHEMA` with `ACCESS EXCLUSIVE` (high), the moved object, `renamedTo`, and the before/after expectations; other object kinds as before. | lint on 16/17/18: the lock is recorded and the bundle is `high`. |
| R3-3 (P3) `retry` appears both in AGT's operation resolution and in `migrations[].nextSteps` | Follow-up, not changed: the two answer different questions (the agent's class of next step versus the concrete migration action), and AGT's resolution now points to `nextSteps`. Merging them into one field is a contract change for the next AGT/MIG round. | n/a |
| Temp-name forms the reviewer could not run | Run on PostgreSQL 16/17/18 with valid bundle names: `CREATE TABLE pg_temp_3.big` is a temporary table for the analysis; on the target it fails with `3F000` (that temp schema is another session's), nothing applied, production keeps the approval. `"PG_TEMP".big` is an ordinary persistent schema (quoted, case-sensitive) and analyzed as such. `execution.searchPath: [pg_temp, public]` with an unqualified `CREATE TABLE` really makes a temporary table on the target; such a bundle is now refused at planning by the new fixed rule `search_path_temporary_schema`, on every tier. | integration `authoring-majors.int.test.ts` (3 forms × 3 majors), lint tests. |

### REV-MIG round 4

| Finding | Resolution | Tests |
|---|---|---|
| R4-1 (P2) `ATTACH PARTITION` recorded only the parent's lock, so a new parent attaching a live table made the plan show no lock risk; `DETACH` likewise | Fixed in the parser: the attached table gets `ACCESS EXCLUSIVE` with a validation scan (the parent keeps `SHARE UPDATE EXCLUSIVE`); `DETACH PARTITION` locks the partition `ACCESS EXCLUSIVE`, `DETACH … CONCURRENTLY` `SHARE UPDATE EXCLUSIVE`; the partition is listed as an altered object. The same on PostgreSQL 16, 17 and 18. A default partition is not visible to the analysis (documented). | lint on grammars 16/17/18 (a new parent attaching a live table stays `high`; attaching a table created in the bundle does not; detach locks; 6 fail on the old parser); integration on PostgreSQL 16/17/18: a new parent attaching a live table keeps the production `migration.lock-risk` approval. |

### PR #88 integration regression (2026-12-06)

CI's PostgreSQL integration job failed
`apps/server/test/http-wave8.int.test.ts` "the promotion stream of a project >
is a read of the project …": a person bound to one target only got 200 on the
project's promotion stream instead of 404 `NOT_FOUND`. Cause: the F-07/F-08
fallback (`#projectRead`) had been applied to `migration.stream.get`, and to
`migration.bundle.discard` (with `migration.plan` on a target). The local run
before the push covered the MCP and authoring suites, not the whole
`apps/server` integration suite, so it was missed.

| Read | Before | Now | Why |
|---|---|---|---|
| `GET /projects/{id}/migrations` (stream) | fallback to one target | project check (`#project`), as in Wave 8 | it shows every environment of the project and its state |
| `POST /projects/{id}/bundles/{id}/discard` | fallback to one target (`migration.plan`) | project check | its refusals (`applied` with `targetIds`, `partially_applied`, `in_use` with `planIds`) speak of every target |
| `POST /projects/{id}/migrations/lint` | fallback | fallback (unchanged) | submitted text and the project's own bundle stream (ids, `dependsOn`); no target state |
| `GET /projects/{id}/bundles/{id}`, `…/files/{file}` | fallback | fallback (unchanged) | stored project source only |
| `GET /projects/{id}/bundles` (list) | project check | project check (unchanged) | was never widened |
| `POST /sql/classifications` | any target | any target (unchanged) | parses submitted text only |

`http-wave8.int.test.ts` is unchanged (it is the spec). New tests in
`http-migration-authoring.int.test.ts`: the stream is 404 `NOT_FOUND` for
the staging-only and the production-only developer and refused to the
nonprod-restricted key, while the same people still lint and read the bundle
(and the project developer, the owner and the viewer read the stream); the
discard is 404 for the staging-only and production-only developers and 200
for the project developer.

## Round 2 (walkthroughs UXT-4 and UXT-5 on main `694e65c`, 2026-12-06)

| Finding | Fix | Tests |
|---|---|---|
| UXT-5 N1 (P2) `migration_validate` did not flag an unknown execution role alias | `lintProject` takes the aliases the target resolves and adds the plan's `execution_role` finding (error, blocking, `migration.yaml`) for the materialized alias (`execution.role`, else `defaults.role`): "Execution role alias app_migrator is not resolved on this target (unmapped_alias). Known aliases: owner." The output shape is unchanged; the project lint (`migration_lint`, no target) does not check aliases. | engine `round2.int.test.ts` (PG 17): validation finding, no finding for a known alias or without a target, and the plan on the same target is denied for it; server `mcp-lifecycle.int.test.ts`: `migration_validate` over MCP with the known aliases. |
| UXT-5 N4 (P2) two bundles applied on staging that touch one table could not be promoted together; the lint asked for a `dependsOn` an applied bundle cannot take | [D-MIG-6](../decisions.md): when **every** bundle of a plan is applied (unreverted, same checksum) on the evidence target, the plan runs them in the evidence target's `applied_seq` order (from the Control Store mirror, checked against `dependsOn` again) and the lint gets that order (`orderedBy`), so no `parallel_object_overlap` between them. No applied bundle, checksum or manifest changes; the evidence rule still checks applied and verified live; anything else keeps the graph order and the finding. The rule's remediation now names both ways for applied bundles. Argued in [dependency-graph.md §5](../../../04-migrations/dependency-graph.md#5-target-specific-state). | lint unit test (`orderedBy`); engine `round2.int.test.ts` (PG 17): staging applies tag then vip (graph order is vip, tag), the production plan has no overlap, passes `migration.lint-errors`, lists tag before vip, and the production ledger has them in that order after the apply; with only one of them applied on staging the overlap stays. Fails without the change (checked). |
| UXT-4 F1 remediation (P2) a SQL draft without execution defaults said "correct migration.yaml" | The issue now names the missing value (`/execution/role`: "No execution role: neither execution.role in migration.yaml nor the project defaults (defaults.role) name an execution role alias."; likewise `/execution/searchPath`), and `MIGRATION_MANIFEST_INVALID` takes its remediation from the issue (`reasonFrom: issue`): send the project defaults (REST and MCP `defaults.role` / `defaults.searchPath`, CLI `exponetdb.project.yaml`) or set `execution.role` in migration.yaml. Other manifest issues keep the schema remediation. The guide's sentence that called an unknown alias `unresolved_execution_role` is corrected. | `bundle.test.ts`, `error-guidance.test.ts`. |
| UXT-5 N8 (P3) every `ADD COLUMN` on production is "Lock severity high" | [D-MIG-7](../decisions.md): checked against PostgreSQL: every `ADD COLUMN` variant takes `ACCESS EXCLUSIVE` (16 to 18), so the severity and the approval stay (lowering it is an owner question). The plan gains `facts.lockDetail` and the rule names it: "Lock severity high: statement 1 of … takes ACCESS EXCLUSIVE on public.customers (brief: a catalog change, no rewrite or scan). Even a brief ACCESS EXCLUSIVE lock waits behind open transactions …". | policy unit test (texts, old plans, malformed detail); engine `round2.int.test.ts` (PG 17): the fact and the message on a real production plan. |
| UXT-5 N5 (P3) `OPERATION_NOT_CANCELABLE` said "never interrupted" for a canceled operation | The remediation follows `details.state` (`reasonFrom: state`): "It is already canceled; nothing to cancel and nothing to do.", "already finished (succeeded/failed/…)", a started one keeps the catalog text. | `error-guidance.test.ts`; server `mcp-lifecycle.int.test.ts`: cancel twice over MCP. |
| UXT-5 N7 (P3) a refused plan consumed the idempotency key | [D-MIG-8](../decisions.md): a denied plan releases its key in the transaction that stores it. `releaseIdempotent` deleted the key, which `exdb_serve` may not do (42501; the existing inline-refusal path had the same latent fault); it now expires the key (an update serve may make), which `beginIdempotent` already takes over as new. No schema change. | operations `locks-idempotency.int.test.ts` (as `exdb_serve`: released key reused, a completed key never released); server `mcp-lifecycle.int.test.ts`: denied with key, corrected with the same key plans, replay returns it. |
| UXT-5 N9 (P3) `plan_explain` named the rule, not the finding | The `migration.lint-errors` denial carries `findings` (migration, rule, message, remediation, file, statement; at most 20; messages untrusted), from the plan's stored analysis. `plan_explain` is open-world and at toolVersion 2 (pinned; catalog digests and replay transcripts re-recorded). | server `mcp-lifecycle.int.test.ts`; contracts pins. |

Not in this round: N6 and N11 (operation and plan state texts) were not assigned to MIG.

### Round 2, UXT-1 (developer walkthrough on main `53eceba`, 2026-12-06)

| Finding | Fix | Tests |
|---|---|---|
| N-02 (P2) `42P01 undefined_table` was offered "plan the same revision again" | The server listed `retry` among the next steps of every statement failure. It now offers `retry` only where running the same statement again can succeed, by a failure kind per SQLSTATE class of PostgreSQL's appendix (`failureKindOf`: transient, environment, definition, data, unknown; [failure-and-recovery.md §1.1](../../../04-migrations/failure-and-recovery.md#11-a-failed-statement-explained-e1)). `42P01` is a definition error: revise or discard (or fix forward once applied), no retry. The `nextSteps` enum is unchanged. The Web App's text for `retry` ("transient (a lock timeout, deadlock or serialization failure)") is WEB-1's; with this change it is no longer offered for a definition or data error. | application unit test with one code of every class and a check that every class of the table is covered; engine `round2.int.test.ts` (PG 17): PostgreSQL reports `42P01` for the walkthrough's statement and `22P02` for a bad cast, classified definition and data. |
| N-01 (P2, server part) "0 of 4 expectations failed" above a failed `check_0`; no next step | The server's counts are right: the failing check is in the runtime layer (`verify.sql`), the "0 of 4" is the structural layer. The Web App's summary reads `structural` only (WEB-1). The next step: an applied bundle is never revised, but its `verify.sql` may be: the operation's resolution and the `VERIFICATION_FAILED` remediation now name both ways out: a **verify revision** (same id and `up.sql`, corrected `verify.sql`) then `migration_verify`, or a forward fix. | text only (the resolution is pinned by its existing tests' shape). |
| N-03 (P2) a staging developer gets 404 on the project's execution roles and promotion stream | Not changed, by the rule restored after PR #88: both show every environment of the project. The draft form's role field can be filled from the target: `POST /targets/{id}/migrations/validate` returns `executionRoleAliases` (names only) to anyone with `migrations.read` on the target (WEB-1). The Promotion page for a one-target person is [OD-87](../../../00-product/open-decisions.md#od-87-the-promotion-stream-for-a-person-bound-to-one-target) (recommendation: the stream filtered to the targets the caller reads). | none (no change). |
| N-05 (P2) the manifest error names only `/execution` | Covered by the F1 fix of round 2: `/execution/searchPath` or `/execution/role`, a message naming the value and the project default, and a remediation naming where it is set. | server `mcp-lifecycle.int.test.ts` with the walkthrough's request (role in the manifest, no search path anywhere; and no role). |

Known limits recorded at REV-MIG round 5 (P3, not changed): an evidence target's bundles that are applied but not verified also order the plan and drop `parallel_object_overlap`; such a plan is refused by the evidence rule unless it is a break-glass or forward-fix plan. `plan_explain` lists the blocking findings of each migration, not the graph-level ones (a dependency cycle, an unknown dependency), which the rule still counts.

### Round 2, server pieces for WEB-1 (2026-12-06)

| Item | Change | Tests |
|---|---|---|
| failure kind on the wire | `MigrationProgress.failureKind` (`transient`, `environment`, `definition`, `data`, `unknown`; `FAILURE_KINDS` in contracts, the engine's `FailureKind` is that type), sent with every statement failure; the Web App stops mirroring the SQLSTATE table. `operation_get`, `operation_list`, `operation_cancel`, `plan_apply` at toolVersion 6, `migration_verify` at 7 (pinned; catalog digests re-pinned). | application unit test: the contract enum equals the kinds the engine can produce, the view sends the engine's kind, the result passes the contract. |
| UXT-1 N-07 "Strongest lock: None" next to a `SHARE (High)` statement | Correct by F-12 (the `SHARE` is on a table the same transaction created), but unexplained: the plan summary gains `strongestLock` (with `onNewTable`) beside the counted `lockSeverity`. `SHARE` on an existing table is counted (`high`). | engine `round2.int.test.ts` (PG 17): new table plus index reads `none` with `strongestLock` `SHARE`/`onNewTable: true`; an index on the existing table reads `high`. |
| UXT-1 N-04, second half: the rollback plan's analysis "not known" | The rollback plan's analysis gets the apply plan's shape (`perMigration` with the statements, locks and `destructive` objects of `down.sql`; `summary`), its earlier fields kept. | engine `round2.int.test.ts`: `DROP TABLE` reads `destructive: ['table public.scratch']`, `ACCESS EXCLUSIVE`, summary destructive. |
| UXT-1 N-09 the rollback refusal's remediation | `MIGRATION_ROLLBACK_BLOCKED` guided per reason; `no_down_sql` is `fix_input`: a revision of the same id with a `down.sql` keeps the apply checksum and makes the rollback possible, or a forward migration. | `error-guidance.test.ts`. |
| UXT-1 N-11 a re-verification shows an `execute` step | `OperationKind.executeStep`: `migration.verify` names it `prepare` (it records what it verifies; no `up.sql` runs); other kinds keep `execute`. | engine `round2.int.test.ts`: the operation's steps are `prepare`, `verify`. |

The Web App's labels for `prepare`, `strongestLock` and `failureKind`, and the down.sql field of the draft form (N-04, first half), are WEB-1's.

### Merge of AGT (main `99815b6`) and REV-MIG round 5 (2026-12-06)

- **N5 and N9 were built twice** (AGT and MIG, in parallel). Kept one of each:
  - N5: MIG's mechanism (`reasonFrom`: the guidance says where its cause is read, which `MIGRATION_MANIFEST_INVALID` also needs for its issue codes) with AGT's wording for an already canceled operation ("It was already canceled and never ran"); both unit tests kept; the MCP cancel-twice test is AGT's (`mcp-agent-tools`), MIG's duplicate removed.
  - N9: AGT's top-level `PlanExplanation.findings` (on main, with its test), with MIG's `file` and `statementIndex` added; MIG's per-denial `findings` removed; MIG's MCP test reads the top-level list.
- `releaseIdempotent` keeps MIG's expiry (the serving role holds no DELETE); AGT's inline-refusal path uses it.
- **REV-MIG round 5 P3-1:** the D-MIG-6 order now comes from the evidence target's live ledger, read once in the planner and handed to the evidence rule (no second read, no mirror). Test: the live ledger is hand-edited to the opposite order of the mirror; the plan follows the live order (and is denied, because a hand-edited ledger is no evidence).
- Tool versions re-pinned above main's: `operation_get`, `operation_list`, `operation_cancel`, `plan_apply` 7, `migration_verify` 8, `plan_explain` 3; catalog digests and replay transcripts recorded again.

### REV-MIG round 6 (on `f499a2c`, 2026-12-07)

| Finding | Resolution | Tests |
|---|---|---|
| R6-1 (P2) a statement timeout was classified transient | A lock wait reaches the engine as `MIGRATION_LOCK_TIMEOUT` (from `55P03`, or from a lock-timeout `57014`): transient, retry first. A `57014` reported as `MIGRATION_EXECUTION_FAILED` is the statement's own `statementTimeout`: kind `environment`, and `retry` comes **last** (a revision with a larger budget or a smaller step first). The guidance texts follow `failureKind`/`nextSteps`. | application unit test (statement timeout not transient, lock timeout transient for `55P03` and `57014`); engine `round2.int.test.ts` (PG 17): a `CREATE TABLE … AS` over `generate_series` with a 1 s `statementTimeout` is reported as `MIGRATION_EXECUTION_FAILED` with `57014`, classified `environment`. |
| P3 `25006` read_only_sql_transaction was a definition error | `environment` (the target is read-only, a standby): retry once it is writable. | unit test case. |
| P3 `40002` transient | `40002` (transaction_integrity_constraint_violation) is a deferred constraint failing at commit: `data`, no retry; `40003` (statement_completion_unknown) is `unknown`, retry last. | unit test case. |
| P3 the rollback analysis's `rewriteRisk` was constant and its `agreement` trivial | `rewriteRisk` is estimated from the target's relation sizes (the rollback plan now reads them); `agreement` is not sent for a rollback (nothing to compare: it declares a safety, not a compatibility class), so no disagreement badge is shown. | engine `round2.int.test.ts` (rollback analysis). |

### REV-MIG round 7 (on `9b5445a`, 2026-12-07)

| Finding | Resolution | Tests |
|---|---|---|
| R7-2 (P3) a failed relation-size read failed the rollback plan | The sizes are read on their own observer connection (`rollback-sizes/…`, 10 s budget) after the state that gates the plan; a failed or slow read gives `sizes: { status: unknown, reason }` and rewrite entries without bytes or rows; every gating check is unchanged. | engine `round2.int.test.ts` (PG 17): with the size connection failing, the rollback is planned with the same decision and summary, `sizes` unknown with the reason. |
| P3 the rollback `perMigration` did not match `MigrationAnalysisSchema` | Its own contract: `RollbackMigrationAnalysis` and `RollbackPlanAnalysis` (no `agreement`, `declared` an observed class, `sizes`). | the same test parses both plans' analysis with `RollbackPlanAnalysisSchema`. |
| R7-1 (P3) 40002, 40003, 57P01 showed their class name | Own condition names (and for 57P02 to 57P04, 53300, 53400, 58030, 08003, 08006, 72000). | application unit test, one per name. |
