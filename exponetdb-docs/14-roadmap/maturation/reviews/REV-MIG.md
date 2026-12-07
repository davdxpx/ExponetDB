# REV-MIG: independent review of MIG (migration authoring, server side)

| | |
|---|---|
| Reviewer | REV-MIG (independent, adversarial; did not write the change) |
| Reviewed | `feat/maturation-migration-authoring` at `a340ad0` (checked out as `feat/maturation-review-mig`), against `origin/main` `ba7e293` |
| Input | [`../reports/MIG.md`](../reports/MIG.md), [`../walkthroughs/UXT-1.md`](../walkthroughs/UXT-1.md), [`04-migrations/`](../../../04-migrations/README.md), `CLAUDE.md` |
| Accepts | nothing; every gate stays the owner's |
| Real hosts contacted | none (local PostgreSQL 16/17/18 of `tooling/dev/cloud-session.sh` only) |

## Verdict

**Do not merge as is. Merge after fixes** of P1-1 and P1-2; the P2 findings
should be fixed in the same pull request (each is small). The frozen surfaces
are intact (`c1`, `ls1`, `fp1`, golden vectors, the 21 frozen Control Store
bundles) and every required suite and repository check is green. The lint
severity rewrite itself is sound: **no lint rule's blocking decision was
weakened** (see §1). The defects are in what was added around it.

| Id | Sev | Status | Short |
|---|---|---|---|
| P1-1 | P1 | CONFIRMED | `CREATE TABLE IF NOT EXISTS` on an existing table hides every later lock: a production plan with an ACCESS EXCLUSIVE and a SHARE lock on a live table no longer needs the `migration.lock-risk` approval |
| P1-2 | P1 | CONFIRMED | `serverMessage` returns staging row values (and arbitrary query results through `RAISE`) to anyone with `targets.read`; redaction does not stop it; bypasses `data.read` and sensitive-column masking |
| P2-1 | P2 | CONFIRMED | A partially applied non-transactional bundle can be discarded; it leaves the pending list while the target stays blocked by `MIGRATION_INCOMPLETE` |
| P2-2 | P2 | CONFIRMED (apply) / PLAUSIBLE (race) | Discard and planning are not serialized and apply never re-checks a discard: a discarded revision can be applied |
| P3-1 | P3 | CONFIRMED | `blocksProduction` of a `prod_large` rule on a staging plan uses the staging table size |
| P3-2 | P3 | CONFIRMED | `nextSteps` offers `revise` and `discard` for every non-partial failure, also on production where the id is necessarily applied on the evidence target (both are then refused) |
| P3-3 | P3 | CONFIRMED | `sql.classify` fallback ignores the restricted-delegation narrowing that D-MIG-2 states, and authorizes up to 500 targets per call |
| P3-4 | P3 | CONFIRMED | A staging-only `migrations.plan` holder may discard a bundle that is pending only for production; agent API keys with an unrestricted delegation may discard over REST |
| P3-5 | P3 | CONFIRMED | Resume plans carry no `blockingRules`: the denial message stays "The bundles have 1 blocking finding." |
| P3-6 | P3 | CONFIRMED | Ledger-summary test does not prove its "null for a target no operation touched" claim |

## 1. Lint semantics (task item 1)

**Blocking behavior.** `packages/migrations/src/lint/lint.ts:323-337`: the
blocking predicate is unchanged; it is only wrapped as `blocksOn(tier)` and
evaluated for the plan's tier (as before) and for `prod`
(`blocksProduction`). The reported `level` becomes `error` exactly when the
finding blocks (`escalatedFrom` keeps `warn`/`info`). No consumer decides on
`level`: the CLI exits on `blocking` (`apps/cli/src/commands/migration.ts:256`),
the planner counts `blocking` (`planner.ts:941`), only the report's
`errors`/`warnings` counters read `level` (`lint.ts:1201`). So no finding was
downgraded from error to warn, and no rule's blocking changed. **Rules whose
blocking changed: one, `table_without_grant`** (a dependent GRANT now clears
it; judged below). `migration.lock-risk` (a policy rule, not a lint rule)
changed through the lock-severity refinement (P1-1).

**`table_without_grant` cleared by a dependent bundle** (`lint.ts:1167-1184`).
Judged safe for the cases asked:

- *Grant bundle later discarded:* discard is refused while an active plan or
  an unfinished operation names it (`in_use`) and once it is applied
  (`applied`); a production plan always binds both bundles' content.
- *Grant bundle reverted / not applied on production:* production can only
  plan the table bundle without the grant bundle by naming it alone, and then
  the rule fires again (planner includes dependencies, not dependents). If the
  grant bundle fails or its verification fails after the table bundle
  committed, the table exists without grants: access is denied, not widened.
- *Ordering:* only a bundle whose `ancestors` include the table bundle counts
  (an unordered or ancestor bundle does not; unit tests pin it).
- *Evidence:* both checksums must be applied and verified on the evidence
  target; nothing in the clearing touches evidence collection.
- Residual (not a finding): `GRANT … TO PUBLIC` satisfies the rule, as it did
  before for a same-bundle grant.

**Staging evidence semantics:** unchanged. `migration.lint-errors` passes on
staging with an extra message only (`policy/src/catalog/migrations.ts`),
`collectEvidence` returns `not_required` for nonprod as before; the
`lineageDifference` addition is read-only. Precision gap: P3-1.

## 2. Findings

### P1-1 `CREATE TABLE IF NOT EXISTS` disables the lock-risk approval on a live table (CONFIRMED)

**Where.** `packages/migrations/src/lint/lint.ts:1037-1044` and
`onNewTable` at `lint.ts:1212-1229`; `packages/migrations-engine/src/analysis.ts`
(`statementAnalysis`, `migrationAnalysis`); the parser sets
`details.createdTable` also for `IF NOT EXISTS`
(`packages/postgres/src/parser/migration.ts:1495-1500`).

**Scenario.** `public.big` exists on staging and production (applied by an
earlier bundle). A transactional bundle

```sql
CREATE TABLE IF NOT EXISTS public.big (id bigint PRIMARY KEY, c int);
ALTER TABLE public.big ADD COLUMN d int;
CREATE INDEX big_c ON public.big (c);
```

is a no-op `CREATE` followed by an ACCESS EXCLUSIVE and a SHARE lock on the
**existing, visible** table. `onNewTable` treats every lock on `public.big` as
a lock on a table "this transaction created" and drops it from the bundle's
lock severity, so `migration.lock-risk` (a `require` rule: one approval on
production) passes. With a `GRANT` added (`table_without_grant` also fires on
the no-op create) the production plan has no lock-related approval at all.
Anyone can write the line; it is also a common idempotency habit in imported
Supabase-origin schemas.

**Evidence** (scratch integration test on PostgreSQL 17, not committed; same
world as `authoring.int.test.ts`, production target with evidence from
staging):

```
plain.lockSeverity: "high"
plain.lock-risk: {"result":"fail","message":"Lock severity high.","requirements":[{"kind":"approval","count":1,...}]}
ine.lockSeverity: "none"
ine.locks: [null,{"mode":"ACCESS EXCLUSIVE","severity":"high","objects":["public.big"],"onNewTable":true},
                 {"mode":"SHARE","severity":"high","objects":["public.big"],"onNewTable":true}]
ine.lock-risk: {"result":"pass","message":"Lock severity below high."}
```

(`create_index_without_concurrently` was silent in both plans; for the `IF NOT
EXISTS` plan that silence comes from the pre-existing `isLarge(…, created)`
treating the table as new, so the same gap predates MIG for that lint rule.)

**Fix.** Do not count a `CREATE TABLE IF NOT EXISTS` (`conditionalForm`) as
creating the table for `onNewTable`, for the lock-severity filter and for the
`created` set used by `isLarge`; or count it only when the live catalog
proves the relation absent. Add the scenario above as a regression test on
production.

### P1-2 `serverMessage` exposes staging row values to every `targets.read` holder (CONFIRMED)

**Where.** `packages/migrations-engine/src/executor.ts` (`serverTextOf`),
`packages/migrations-engine/src/kind.ts:1159-1176` (`withStatementFailure`,
`redactDetail` at `:1167-1168`), `packages/application/src/views.ts`
(`statementFailure`), `packages/postgres/src/checks.ts:62-74` (`redactDetail`).
The operation view is `operation.get`, permission **`targets.read`**
(`packages/contracts/src/actions.ts:683`), also over MCP (`operation_get`,
`operation_list`, `plan_apply`, …).

**Scenario.** PostgreSQL's primary message, not only DETAIL, quotes values:
`invalid input syntax for type integer: "<value>"` for any cast of existing
data, and a `RAISE EXCEPTION` message is arbitrary. A developer with
`migrations.plan`/`apply` on staging (or an agent with a nonprod grant) can
plan a bundle that fails on purpose and so read query results through the
failure; anyone with `targets.read` (viewer, any agent with that scope) then
reads them on the operation. This bypasses `data.read`, the masking of
`data.read_sensitive` columns and the data-read audit path. The redactor masks
e-mail-shaped text, 8+ digit runs and 24+ character token runs only. The
documented rationale ("a migration's statement is reviewed bundle code run on
a nonprod target by its author", `failure-and-recovery.md` §1.1) does not hold:
the reader is not the author, and nonprod targets may hold copies of real
data.

**Evidence** (scratch test, PostgreSQL 17, staging target, plans `allow`):

```
ALTER TABLE public.creds ALTER COLUMN v TYPE int USING v::int;
gate: {"failure":{"message":"invalid input syntax for type integer: \"s3cr3t-Passw0rd!x\"","condition":"invalid_text_representation"}}

DO $$ BEGIN RAISE EXCEPTION 'dump %', (SELECT string_agg(v, ' | ') FROM public.creds); END $$;
gate: {"failure":{"message":"dump s3cr3t-Passw0rd!x | postgres://app:<email>/x","condition":"raise_exception"}}
```

(The password inside the connection string was only masked because
`hunter2@db.internal` happens to look like an e-mail address.)

**Fix.** Do not keep the message by default. Options, in order of safety:
(a) keep only the condition, the statement index and the error position
(`position`, already stored), and a fixed, engine-written explanation per
condition; (b) keep the message only for SQLSTATE classes whose message
cannot carry values (for example `42P01`, `42703`, `42710`, `42P07` with the
identifier only, never class `22`, `23`, `P0`), still redacted; (c) if a raw
message is kept, return it only to a caller holding `data.read` on the
target (and never to an agent), with a `PERMISSION_DENIED`-free omission for
the rest. Record the choice as an owner decision; update §1.1.

### P2-1 A partially applied non-transactional bundle can be discarded (CONFIRMED)

**Where.** `packages/migrations-engine/src/discard.ts:85-117`. The `applied`
check reads the ledger mirror; a partially applied non-transactional bundle
writes **no** ledger row (`engine.int.test.ts:781`), and its operation ends in
`verification_failed` (apply `partially_applied`), a state not in the
`in_flight` list (`discard.ts:108-109`).

**Scenario / evidence** (scratch test, PostgreSQL 17, the
`engine.int.test.ts` partial pattern: `CREATE TABLE …; CREATE INDEX
CONCURRENTLY …` with an old snapshot held):

```
op: {"state":"verification_failed","apply":"partially_applied"}
discard partial: {"revision":1,"status":"discarded"}
resume after discard: {"planned":"deny", ...}
```

and every later plan on that target is refused with `MIGRATION_INCOMPLETE`
(observed when the next test planned on the same target). The bundle leaves
the pending list and is shown under `discarded`, while statements of it took
effect on the target and the target is blocked: the discard hides the very
state the operator must resolve (the failure's own `nextSteps` is `resume`).
This contradicts D-MIG-3 ("cannot discard applied or partially applied
history").

**Fix.** Refuse with `reason: 'partially_applied'` while any target of the
project has a `nontx_started` without a terminal `applied`/`ledger_reconciled
not_applied` for the id (the event log or the `partially_applied` progress
rows of `migrations.operation_migrations` at the current generation);
regression test with the scenario above.

### P2-2 Discard is not serialized with planning; apply does not re-check (CONFIRMED / PLAUSIBLE)

**Where.** `discard.ts:63-66` takes `pg_advisory_xact_lock(EXDB, 'bundle-discard/<project>')`;
the planner reads discards without that lock (`planner.ts:467`); neither the
apply kind (`kind.ts`) nor the resume planner (`resume.ts`) reads
`bundle_discards` (no reference in `packages/migrations-engine/src/kind.ts`,
`resume.ts`, `packages/operations/src`).

**Scenario.** A plan transaction reads "no discard" and is still uncommitted;
a concurrent discard's `in_use` query does not see that plan and inserts. Both
commit: an active plan of a discarded revision. Its apply then runs.

**Evidence.** The apply half is CONFIRMED: a plan created, then a discard row
for its revision recorded (the state the race leaves), then `apply`:
`{"state":"succeeded","apply":"applied"}` — a bundle both discarded and in the
ledger. The interleaving itself was not forced (PLAUSIBLE; READ COMMITTED
makes it possible by construction).

**Fix.** Take the same project advisory lock in the planner before
`discardedRevisions` (and in `planMigrationResume`), or re-check
`discardedRevisions` at accept/apply time and fail with a stable code.

### P3-1 `blocksProduction` of `prod_large` rules uses the staging size (CONFIRMED)

`lint.ts:350` computes `blocksOn('prod')` with the `large` fact of the plan's
own target. On a staging plan a table that is small on staging and large on
production gets `blocksProduction: false`, so `productionBlockingFindings`
under-reports and the "will block the production plan" warning is missing.
Safety is unaffected (production re-lints with its own sizes). Fix: for
`prod_large` rules report `blocksProduction` as `true` unless the size is
known to be small **on production**, or describe it as "blocks production if
the table is large there".

### P3-2 `nextSteps` contradicts the discard and revise rules on production (CONFIRMED)

`packages/application/src/views.ts:745-755` derives `revise`/`discard` from the
operation's own apply outcome only. A production failure implies the id is
applied and verified on the evidence target, so revise yields
`MIGRATION_CHECKSUM_MISMATCH` and discard `MIGRATION_BUNDLE_NOT_DISCARDABLE
applied`. Fix: on production (or whenever the id is applied on any target of
the project) offer `retry` and a fix-forward step instead.

### P3-3 `sql.classify` fallback ignores restrictions and scans every target (CONFIRMED)

`packages/application/src/application.ts:1288-1311`: unlike `#projectRead`, the
fallback is taken for tier- or target-restricted delegations too (D-MIG-2 and
the MIG report say restricted delegations keep the refusal), and it runs one
authorization per target of the installation, up to 500 (`targetIdsOf(store,
null)`), on every keystroke-driven classification. Impact is low
(classification is a pure parse and returns no target data), but the
behavior differs from the decision record and a caller bound to the 501st
target is refused. Fix: apply the same narrowing; resolve the caller's
target bindings once instead of probing ids.

### P3-4 Who may discard (CONFIRMED, governance)

`migrations.ts` `discard` uses `#projectRead(…, 'migration.plan')`: a person
with `migrations.plan` on staging only may discard a bundle that production
still needs (not yet planned there). It is audited and revivable by a new
revision, so this is an owner question rather than a defect; likewise an
unrestricted agent delegation with `migrations.plan` may discard over REST
(MCP has no tool). Record in D-MIG-3 whether discard needs `migrations.plan`
on every target where the id is pending, and whether it is `humanOnly`.

### P3-5 Resume plans do not name the blocking rules (CONFIRMED)

The resume plan of the P2-1 scenario was denied with "The bundles have 1
blocking finding." — no rule names. `blockingRules`/`productionBlockingFindings`
are filled only in `planMigrationApply` (`planner.ts:944-1031`). Fill them in
the resume (and rollback) planners for F-02's purpose.

### P3-6 Ledger summary test (CONFIRMED)

`authoring.int.test.ts:336-338` accepts both `null` and a summary for a fresh
target (`if (before !== null)`), so "null when no operation touched the
target" is not proven. The implementation itself is truthful (§3.6).

## 3. Other review items

### 3.1 Permissions (item 2)

- Project lint (`lintProject`, `reads.ts:529`) takes no target; it lints
  submitted bundles against project configuration with `tier: 'prod'` and no
  live facts: no production state is revealed.
- `bundleView` and `bundleFile` return project source and revision metadata,
  no per-target state. Residual: a production-only data-fix bundle (for
  example one applied under break-glass) is now readable by a staging-only
  developer; bundle text should never contain data, but nothing enforces it.
  Owner note, not a finding.
- The stream keeps its per-target filter (`migrations.ts:561-570`).
- Concealment: `#projectRead` falls back to `authorize(project)`, so a caller
  without any binding still gets the project's own refusal (`NOT_FOUND`
  where concealed); MIG's REST test covers a developer of another product.
- Restricted delegations: narrowed in `#projectRead` (any restriction object
  with fewer than two tiers or with `targetIds` gets no fallback); MCP's
  `mcp.int.test.ts` passes. Exception: P3-3.

### 3.2 `serverMessage` (item 3)

Nonprod-only is enforced on the server at write time
(`withStatementFailure`, `tier !== 'prod'`; production stores only
`messageWithheld: true`); DETAIL is never read; the field is
`untrustedText(200)` in the contract. The content problem is P1-2.

### 3.3 Discard (item 4)

Audited in the same transaction (`migration.bundle.discarded`, reason length
only); the new bundle `01M94098XTDH9Y470FYR9P3A2T_bundle-discards` is additive
(one table, append-only trigger, grants; `serve` INSERT only, no
UPDATE/DELETE, verified by its `verify.sql`); frozen bundles unchanged
(`golden:history origin/main`: 21 byte-identical; `immutable-bundles.test.ts`
passes). Applied history is untouched (no revision, ledger or mirror row is
deleted); idempotent (`unchanged`, no second audit event). Gaps: P2-1, P2-2,
P3-4. Minor: the `unchanged` path falls back to `new Date()` for
`discardedAt` if the row is missing (`discard.ts:82`), which cannot happen
with the primary key but would be an untruthful time if it did.

### 3.4 Lock-risk refinement (item 5)

- Non-transactional bundle: excluded (`transactional &&` in `lint.ts:1040`
  and `report.transactional === true` in `analysis.ts`). Correct.
- Table created in an earlier bundle of the same plan: each bundle is its own
  transaction, and `onNewTable` only looks at the statements of the same
  bundle. Correct.
- `CREATE TABLE …` then `COMMIT` then `ALTER`: transaction control in a
  transactional `up.sql` is forbidden by the parser (`transaction_control`, `packages/postgres/src/parser/migration.ts:1675-1676`), so no COMMIT can split
  it. Correct.
- A lock taken on the table before its `CREATE` (`DROP TABLE x; CREATE TABLE
  x`): `s.index <= index` keeps the DROP's lock counted. Correct.
- **`CREATE TABLE IF NOT EXISTS` on an existing table: P1-1.**
- The `REFERENCES` gap (no lock recorded on the referenced table) is
  pre-existing and documented by MIG.

### 3.5 Lineage messages

`lineageDiff` compares the evidence ledger before the plan's first migration
with the target's current ledger; ids only, at most 32 each; on
`lineage: 'unknown'` the rule keeps `unknown`. No finding.

### 3.6 `target.ledger` (item 6)

`ledgerSummaryOf` (`reads.ts:620-656`) reads `migrations.ledger_state` and
`ledger_mirror` at the target's current generation, says `source: 'cached'`
with the mirror's `observed_at`, counts unreverted rows, and returns `null`
when nothing was mirrored and for observed targets. It carries no
verification claim. Truthful. Test weakness: P3-6.

## 4. Tests (item 7)

New tests are meaningful for what they cover (lint levels over both tiers,
dependent/unordered/ancestor grant, lock severity, discard refusals, REST
roles; MIG reports the role tests fail with the application change
reverted). Missing: P1-1 (`IF NOT EXISTS`), P1-2 (a value-bearing message),
P2-1 (partial non-transactional discard), P2-2 (discard after plan), P3-6.

## 5. Commands and results (this session, 2026-12-05)

| Command | Result |
|---|---|
| `bun run typecheck` | 29 of 29 successful |
| `bun run check` | 2 483 files, no fixes |
| `bun run boundaries` | hold (44 components) |
| `bun run golden:check` | 16 files, all locked |
| `bun run golden:history origin/main` | intact against `ba7e293`; 453 vectors unchanged; 21 frozen bundles byte-identical; 41 MCP tool versions unchanged, 5 newly pinned |
| `bun run verify:generated` | 10 files up to date |
| `bun run secrets` | no secrets in 3 510 tracked files |
| `packages/migrations` unit | 408 passed |
| `packages/policy` unit | 130 passed |
| `packages/migrations-engine` unit | 93 passed |
| `packages/application` unit | 86 passed |
| `packages/control-store` `immutable-bundles.test.ts` | 3 passed |
| `packages/migrations-engine` integration (all files) | 23 files, 269 passed |
| `apps/server` integration `http-migrations`, `http-migration-authoring`, `mcp`, `mcp-plans` | first run: 55 passed, 1 failed (`mcp-plans.int.test.ts` "shows the approval link as a URL elicitation…": the tampered `requestState` was accepted); re-run of that file alone: 11 passed. Not caused by MIG: the test's tamper rewrites only the last two base64url characters (`mcp-plans.int.test.ts:353`), which is a no-op when the state already ends in `BA` and may only touch padding bits otherwise. Pre-existing flaky test; reported for the test owner, not counted against this change |
| Scratch reproduction (PostgreSQL 17; not committed) | 4 scenarios: P1-1, P1-2, P2-1, P2-2 reproduced as quoted above |

Developed by @davdxpx

## Round 2: re-review of the fixes (`f7c40be`)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `f7c40be` (the merge of `origin/main` `ba7e293` and the commit `fix(migrations): REV-MIG findings …`), diff against `a340ad0` |
| Method | Code read of every changed file; scratch integration tests on PostgreSQL 17, not committed; the suites and repository checks below |

### Verdict, round 2

**Merge after fixes: one P1 remains (P1-1b).** P1-2, P2-1 and P2-2 are fixed,
and I confirmed that by reproduction. Of the P3s, P3-2, P3-3, P3-5 and P3-6 are
fixed; P3-1 and P3-4 are recorded as decisions in MIG's own D-MIG-1 and D-MIG-3,
which still carry an owner check. The contract change is safe against `main`.
Separately, I found a pre-existing channel for row values (PRE-1). MIG did not
cause it and it does not block this merge, but it is the same class as P1-2 and
needs an owner decision.

| Id | Sev | Status | Short |
|---|---|---|---|
| P1-1b | P1 | CONFIRMED, end to end | An unqualified `CREATE TEMP TABLE big (…)` counts as creating `public.big`: later locks on the live `public.big` are treated as new-table locks, and a production plan with ACCESS EXCLUSIVE + SHARE on a live table is allowed with no `migration.lock-risk` approval |
| PRE-1 | P1 (pre-existing, Wave 6) | CONFIRMED | A failing `verify.sql` check's `detail` column (any query result, author-chosen) is stored and returned on the operation view (`verifications[].runtime.firstFailure.detail`) to `targets.read` holders, on every tier |
| P1-2 | — | FIXED, verified | No message, hint or DETAIL is read, stored, logged or returned |
| P2-1 | — | FIXED, verified | Discard refused with `reason: partially_applied` |
| P2-2 | — | FIXED, verified | Shared/exclusive advisory lock in the same transaction as the plan; `PLAN_STALE` at accept/execute |

### P1-1b `CREATE TEMP TABLE` with the name of a live table (CONFIRMED)

**Where.** `createsNewTable` (`packages/migrations/src/lint/lint.ts`, after
`onNewTable`) excludes `IF NOT EXISTS` and conditional constructs only. The
parser's `createTable`/`rangeVar` (`packages/postgres/src/parser/migration.ts:413-419`,
`:1495-1500`) ignores `relpersistence`. An unqualified temporary table
therefore gets `createdTable = { schema: null, name: 'big' }`, which
`onNewTable` and the `created` set resolve through `searchPath[0]` to
`public.big`. PostgreSQL creates it in `pg_temp_N` instead, so the real
`public.big` is untouched by the CREATE and fully visible to other sessions.

**Scenario.** `public.big` exists on staging and production. The bundle

```sql
CREATE TEMP TABLE big (id bigint NOT NULL, c int, secret text, tc int);
GRANT SELECT ON big TO PUBLIC;
ALTER TABLE public.big ADD COLUMN tc int;
CREATE INDEX big_tc ON public.big (c);
```

(the temporary table's columns copy `public.big` as it will be after the
bundle, so the structural verification "columns exactly as created" checks
the real table and passes; the GRANT on the temporary table satisfies
`table_without_grant` by the same key).

**Evidence** (scratch integration test, PostgreSQL 17, `rv` world as in
`authoring.int.test.ts`; production target with evidence from staging):

```
temp staging:    {"decision":"allow","state":"succeeded","v":"passed"}   (verification 9 checks, 0 failed)
temp prod plan:  {"decision":"allow","sev":"none","failing":[]}          (no rule fails, no approval)
temp prod apply: {"state":"succeeded"}
```

Locks recorded on the production plan: `["high",["public.big"],true]` for both
the ALTER and the CREATE INDEX (`onNewTable: true`). For comparison, the same
ALTER and CREATE INDEX without the temp line gives `lockSeverity: high` and
`migration.lock-risk: fail` (one approval). The `create_index_without_concurrently`
size check is skipped the same way, because the `created` set treats the table
as new and therefore small.

Other forms tried, all correctly **not** treated as new (lock severity stays
`high`, lock-risk fails): `CREATE TABLE IF NOT EXISTS` (the fix), `public."BIG"` vs
`public.BIG` (case folding), unqualified `"public.big"` (a dotted quoted
name), a same-named table in another schema, `CREATE TABLE … AS SELECT`
(also `uncovered_statement`), a CREATE inside `DO` (no `createdTable`).
`CREATE UNLOGGED TABLE big` is treated as new but fails at run time on an
existing table, so it cannot be exploited. `SET LOCAL search_path` is
forbidden (`engine_setting`), so the search path cannot be moved inside a bundle.

**Fix.** Make `createdTable` carry the persistence, and let `createsNewTable`
reject temporary tables (or resolve them to `pg_temp` so they never match a
permanent table). Better still, forbid `CREATE TEMP TABLE` in bundles: a
migration's temporary table does not outlive its session, and verification
of it is meaningless. Add the scenario above (production plan keeps
`migration.lock-risk` failing) to `authoring-majors.int.test.ts`. Also check
the verification expectation builder (`verification.ts:357-362`), which
resolves the same `createdTable` to `searchPath[0]`: the "columns exactly as
created" check verified `public.big` for a statement that never touched it.

### PRE-1 `verify.sql` `detail` returns row values (pre-existing, CONFIRMED)

Not introduced by MIG (Wave 6 behavior, `packages/postgres/src/checks.ts:98-106`,
`redactDetail`; `packages/application/src/views.ts` `operationVerifications`,
`contractLayer`). A check such as

```sql
-- check: x
SELECT false AS ok, (SELECT secret FROM public.big LIMIT 1) AS detail;
```

stores `{"firstFailure":{"name":"x","detail":"TopSecretValue-x"}}` in
`migrations.verification_mirror.runtime`, and the operation view returns it to
anyone with `targets.read` (REST and MCP `operation_get`). It works on
production too, because `verify.sql` runs there after the apply. It is the
same class as P1-2: a value channel that does not need `data.read` and skips
sensitive-column masking. Not a merge blocker for this change. It needs an
owner decision, for example: keep `detail` only when it is a catalog
identifier, or return it only to `data.read` holders and never to agents.
Suggest an entry in `PRE-WAVE-11-REVIEW.md` or a new OD.

### Verification of the other fixes

- **P1-2.** `executor.ts` no longer reads `error.server.message`/`hint`. The
  only remaining reader of `TargetError.server` is `position`
  (`executor.ts:298, 491, 726`). `withStatementFailure` stores
  `{ condition }` only. The target's `nontx_failed` event carries
  `statementIndex`, `sqlstate` and `gate` (an L0 summary, no target data). Worker
  logs use `describeError`, which logs a `SafeError`'s fixed catalog message
  (`TargetError` passes `MESSAGES[code]`, and the driver cause is dropped). Audit
  gets `errorCode` and `applyOutcome` only. No path to the message remains in
  MIG's code. PRE-1 is a separate, older channel.
- **P2-1.** Reproduced again: the partially applied
  non-transactional bundle is refused with `MIGRATION_BUNDLE_NOT_DISCARDABLE`
  `reason: partially_applied`, `targetIds: [<staging>]`. The resume plan now
  names its rule (`resume_cleanup_required`, P3-5).
- **P2-2.** Reproduced again: a plan made, then a discard
  row for its revision, then apply: refused with `PLAN_STALE`. Concurrency:
  the planner takes `pg_advisory_xact_lock_shared` in `readLive` on the
  same Control Store transaction that `createPlan` commits
  (`planner.ts:819`, `:1155`), and discard takes the exclusive lock. Six
  concurrent plan/discard pairs (`Promise.allSettled`) all serialized
  (discard first, plan refused `bundle_discarded`, nothing applied). I could
  not force the other order with promises, but the lock modes make it safe
  by construction: a plan that holds the shared lock commits before the
  discard reads `in_use`. The resume planner takes the same lock and refuses
  a discarded id.
- **Contract and MCP versions.** `serverMessage` existed only on this branch
  (never on `main`), so removing it is not a breaking change against any
  released contract. The tool versions it re-pins (`operation_get`/`list`/`cancel` 3,
  `plan_apply` 3, `migration_verify` 4) are absent from
  `origin/main:packages/contracts/mcp-tool-versions.json`. `golden:history
  origin/main`: 41 versions unchanged, 5 newly pinned. The `nextSteps`
  value `fix_forward` and the error reason `partially_applied` are additions
  to enums that are new on this branch. Residual: the branch changed the
  digests of not-yet-released versions after first pinning them, which is
  harmless as long as no build of the earlier branch head was deployed (none
  is recorded).
- **Smaller fixes.** `appliedSomewhere` (`views.ts`) is not scoped by project; migration
  ids are ULIDs, so this is harmless (P3, no action). The `sql.classify`
  narrowing now matches `#projectRead`.

### Commands, round 2 (2026-12-05, on `f7c40be`)

| Command | Result |
|---|---|
| `bun run typecheck` | pass |
| `bun run check` | 2 484 files, no fixes |
| `bun run boundaries` | hold (44 components) |
| `bun run golden:check` | 16 files, all locked |
| `bun run golden:history origin/main` | intact against `ba7e293`; 453 vectors unchanged; 21 frozen bundles byte-identical; 41 MCP tool versions unchanged, 5 newly pinned |
| `bun run verify:generated` | 10 files up to date |
| `bun run secrets` | no secrets in 3 511 tracked files |
| `packages/migrations` unit | 415 passed |
| `packages/migrations-engine` unit | 91 passed |
| `packages/application` unit | 85 passed |
| `packages/contracts` unit | 222 passed |
| `packages/control-store` `immutable-bundles.test.ts` | 3 passed |
| `apps/server` `mcp-catalog.test.ts` | 7 passed |
| `packages/migrations-engine` integration (all files) | 24 files, 275 passed (includes `authoring-majors.int.test.ts` on 16, 17, 18) |
| `apps/server` integration `http-migrations`, `http-migration-authoring`, `mcp`, `mcp-plans` | 4 files, 56 passed |
| Scratch reproductions (PostgreSQL 17, not committed) | P1-1b reproduced end to end; 8 other forms not exploitable; PRE-1 reproduced; P2-1 and P2-2 now refused |

Note: the local test containers had stopped during this session (exit 255);
I restarted them with `docker start` before the runs. No real host was
contacted.

## Round 3: final re-review (`4f13249`)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `4f13249`: `88d003a` (P1-1b), `8c2741c` (D-MIG-5, PRE-1), `ca2e3bb` (merge of `origin/main` `4e672e0`, #82 AGT), `4f13249` (replay transcripts) |
| Method | Code read of every changed file; scratch integration tests on PostgreSQL 17, not committed; the suites and repository checks below |

### Verdict, round 3

**Merge.** No P0 or P1 remains. P1-1b and PRE-1 are fixed, and I could not
defeat either fix. One new P2 (R3-1) and one pre-existing P2 (R3-2) should be
follow-ups; neither opens a path to production without an approval.

| Id | Sev | Status | Short |
|---|---|---|---|
| P1-1b | — | FIXED, verified | Temporary tables are never `createdTable` |
| PRE-1 | — | FIXED, verified by code read (MIG's REST tests cover the roles) | On a target that is not nonprod, the verify-check `detail` goes only to a caller who passes the `sql_query` decision |
| R3-1 | P2 | CONFIRMED (plan level) | A table created and then dropped in the same bundle leaves its name "new": a live table moved under that name by `ALTER TABLE … SET SCHEMA` has its later locks dropped from the lock severity (`none`) |
| R3-2 | P2 (pre-existing) | CONFIRMED | `ALTER TABLE … SET SCHEMA` records no lock (it takes ACCESS EXCLUSIVE) |
| R3-3 | P3 | CONFIRMED | Two next-step vocabularies on a failed migration operation (AGT `resolution.kind` and MIG `migrations[].nextSteps`, both with a `retry`), linked by text only |

### P1-1b: attempts to defeat the parser fix (`88d003a`)

The scratch test planned each bundle on a production target whose evidence
comes from staging, where `public.big` exists on both:

| Form | Result |
|---|---|
| `CREATE TEMP TABLE big …; DROP TABLE big; CREATE TABLE big …; ALTER TABLE public.big …` | severity `high`, lock-risk fails (the DROP of the unqualified `big` counts as a lock on `public.big`; the persistent CREATE would fail at run time anyway) |
| `CREATE LOCAL TEMP TABLE big AS SELECT …; ALTER TABLE public.big …` | `high`, fails; `uncovered_statement` blocks |
| `CREATE TABLE pg_temp_3.big …`, `CREATE TABLE "PG_TEMP".big …`, `searchPath: [pg_temp, public]` with an unqualified `CREATE TABLE big` | not reached through the scratch harness (my `migration.yaml` rewrite was refused as `invalid_directory_name`); by code read: `pg_temp`/`pg_temp_N` match `isTemporary`; `"PG_TEMP"` is an ordinary, case-sensitive schema and correctly persistent; with `pg_temp` first in the path the created key resolves to `pg_temp.big`, which never equals a permanent table's key, and a lock on the unqualified `big` is then really on the temporary table |
| rename swap: `CREATE TABLE public.tmpx; DROP TABLE public.tmpx; ALTER TABLE public.big RENAME TO tmpx; … ON public.tmpx; RENAME back` | `high`, fails (the RENAME's own lock on `public.big` counts), but the locks on `tmpx` are marked `onNewTable: true` (see R3-1) |
| the same with `SET SCHEMA` instead of RENAME | **severity `none`, lock-risk passes**: R3-1 |

UNLOGGED tables stay persistent, as intended.

### R3-1 Created-then-dropped name reused by a moved table (P2, CONFIRMED at plan level)

**Where.** `onNewTable` and the `created` set (`packages/migrations/src/lint/lint.ts`)
treat a name as new from its `CREATE TABLE` to the end of the bundle; a
later `DROP TABLE` of the same name does not end it.

**Scenario** (production plan, PostgreSQL 17):

```sql
CREATE SCHEMA r3c;
CREATE TABLE r3c.big (id bigint NOT NULL, c int);
GRANT SELECT ON r3c.big TO PUBLIC;
DROP TABLE r3c.big;
ALTER TABLE public.big SET SCHEMA r3c;      -- the live table takes the name
CREATE INDEX big_chain ON r3c.big (c);      -- SHARE lock on the live table
```

```
prod: {"sev":"none","lockRisk":"pass",
       "locks":[null,null,null,["high","r3c.big",true],null,["high","r3c.big",true]], ...}
```

**Why not P1.** On the same plan `migration.compatibility` (`unknown` for
SET SCHEMA) and `migration.destructive-backup` (DROP) still require
approvals, so no production path without a person exists. Also, in the test
world the migrator role may not `CREATE SCHEMA` (42501 on staging), so the
chain needs a second schema where it has CREATE. The approver is still
shown "lock severity none" and no lock-risk requirement, and
`create_index_without_concurrently` is skipped because the `created` set
treats the table as new and small: wrong facts on an approval page.

**Fix.** End the "new" status of a name at a `DROP TABLE` (or at any rename or
`SET SCHEMA` that targets it), and count any table that a later statement
moves into a created name as existing. Add the scenario as a lint unit test.

### R3-2 `SET SCHEMA` records no lock (P2, pre-existing)

On the same plan the `ALTER TABLE public.big SET SCHEMA r3c` statement has
`lock: null`, and a bundle made only of `ALTER TABLE public.big2 SET SCHEMA
r3p` plans with severity `none`. PostgreSQL takes ACCESS EXCLUSIVE for it.
This parser gap predates MIG (no MIG change touches it). Approval still comes
from `migration.compatibility` (`unknown`). Fix it in the parser's lock table.

### PRE-1 fix (`8c2741c`, D-MIG-5 / OD-86)

- **One entry point.** `operationView` is called only from `#operationFor`
  (`application.ts`), which every operation read, list, apply, verify, cancel
  and retry result goes through (REST, Web App, every MCP tool that returns an
  operation, and #82's agent projections, which take the masked
  `OperationRead`). `migration.get` (`MigrationUseCases.detail`) masks
  separately. No other reader returns a layer's `firstFailure.detail`
  (`contractLayer`/`layerFrom` appear only in `views.ts`;
  `coveredVerification` returns status only).
- **Who sees it.** On a target that is not nonprod the detail is shown only
  when the caller passes all of these:
  - `query.run` authorization: permission, `data.read:<tier>` scope and a
    restricted grant's targets;
  - the `data.read` rule passes and the decision is `allow` (`humans_only`
    for agents by default, so an agent key holding `data.read:prod` gets the
    marker);
  - the target has no column marked sensitive.

  An observed target and an unknown target give `false`. Nonprod is unchanged
  (the owner can revisit that in OD-86).
- **Audit and logs.** No audit event or log line carries a check detail; the
  apply kind's audit details are error codes and outcomes.
- **The idempotent replay of `plan_apply`.** It stores the view as masked for
  the requesting principal and replays it only to that principal.
- **Residual (P3, no action).** `hasCheckDetail` and `withholdCheckDetails`
  look at `firstFailure.detail` only; `failures[]` entries carry no detail
  today. If a later change adds one, the mask must follow.

### Merge with #82 (AGT)

- **MCP tool versions.** Append-only: none of `main`'s pins changed. The new
  versions are `operation_get`/`operation_list`/`operation_cancel` 4,
  `plan_apply` 4 and `migration_verify` 5, all above `main`'s.
  `golden:history origin/main` (`4e672e0`): 80 versions unchanged, 5 newly
  pinned.
- **Catalog and replay fixtures.** `catalog.json` is additive (+97 lines,
  checked by `verify:generated`). The replay transcripts (`4f13249`) change
  only the tool definitions and the operation `resolution.reason` text,
  re-recorded and replayed.
- **Error guidance.** `MIGRATION_BUNDLE_NOT_DISCARDABLE` gets AGT's
  `resolution: ask_human`; no second remediation structure was added to the
  error catalog. R3-3 (P3): failed migration operations carry both AGT's
  `resolution` (`replan`) and MIG's `migrations[].nextSteps`. They overlap in
  `retry`, and only the operation's `reason` text links them. If one
  vocabulary is wanted, map `nextSteps` to `ResolutionKind` plus a typed hint,
  or document `nextSteps` as the detail of `resolution: replan`.

### Commands, round 3 (2026-12-05, on `4f13249`)

| Command | Result |
|---|---|
| `bun run typecheck` | pass |
| `bun run check` | 2 515 files, no fixes |
| `bun run boundaries` | hold (44 components) |
| `bun run golden:check` | 16 files, all locked |
| `bun run golden:history origin/main` | intact against `4e672e0`; 453 vectors unchanged; 21 frozen bundles byte-identical; 80 MCP tool versions unchanged, 5 newly pinned |
| `bun run verify:generated` | 10 files up to date |
| `bun run secrets` | no secrets in 3 592 tracked files |
| unit: `packages/postgres` / `migrations` / `migrations-engine` / `application` / `contracts` / `apps/server` | 1 449 / 430 / 91 / 99 / 231 / 227 passed |
| `packages/migrations-engine` integration (all files) | 24 files, 280 passed |
| `apps/server` integration `http-migrations`, `http-migration-authoring`, `mcp`, `mcp-plans` | 4 files, 58 passed |
| Scratch reproductions (PostgreSQL 17, not committed) | P1-1b: 3 temp-table forms run on a production plan, none exploitable; the `pg_temp`-schema and search-path forms checked by code read only; R3-1 reproduced at plan level; R3-2 reproduced |

Note: the session's Docker daemon and the test containers had stopped. I
restarted them with `tooling/dev/cloud-session.sh` and `docker start`. No real
host was contacted.

## Round 4: R3-1 and R3-2 fixes (`f3c7ec2`)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `f3c7ec2` (`12cee90` and the merge of `main` `b7a3355`) |
| Method | Code read of `newTablesAt`, the `SET SCHEMA` and rename parser changes, and the `search_path_temporary_schema` rule; scratch integration tests on PostgreSQL 17, not committed; suites below |

### Verdict, round 4

**Merge.** R3-1 and R3-2 are fixed for every form I tried (drop, rename and
`SET SCHEMA` away; a table moved onto the name; rename and create again; DO
blocks). The new rule cannot be bypassed through `set_config`, a function
body, or `ALTER ROLE`/`ALTER DATABASE … SET`. One P2 remains, with the same
effect as R3-1 but a different cause (R4-1, mostly pre-existing). On
production it still needs an approval, so it does not block the merge.

| Id | Sev | Status | Short |
|---|---|---|---|
| R3-1 | — | FIXED, verified | Newness ends at DROP, rename or move away, and at any procedural statement; a moved-in table is not new |
| R3-2 | — | FIXED, verified | `SET SCHEMA` records ACCESS EXCLUSIVE (high) |
| R4-1 | P2 | CONFIRMED end to end | `ALTER TABLE <new parent> ATTACH PARTITION <live table>` records its lock only on the parent: a live table is attached (ACCESS EXCLUSIVE plus a validation scan) while the production plan shows lock severity `none` |

### Forms tried (production plan, evidence from staging, `public.big` live on both)

| Form | Result |
|---|---|
| `CREATE TABLE n1; RENAME n1 TO n2; CREATE TABLE n1; ALTER n2 …; ALTER n1 …` | both correctly new (the rename carries newness, the second CREATE makes `n1` new again) |
| `SELECT set_config('search_path','pg_temp, public', true)` (also as `SELECT FROM set_config(…)`), then an unqualified `CREATE TABLE big`, then `ALTER TABLE public.big …` | refused: `forbidden_statement` (blocking; `set_config` of an engine setting). The newness facts in that denied plan are wrong (`onNewTable: true` on `public.big`), but the plan cannot be applied |
| `SET search_path` inside a function body | function bodies are not parsed; calling the function is procedural and ends all newness, and the executor checks its pinned settings after every statement |
| `ALTER ROLE … SET`, `ALTER DATABASE … SET` | forbidden (`role_management`, `database`) |
| `execution.searchPath: ['$user', 'public']`, unqualified `CREATE TABLE big` and `ALTER TABLE big` | the plan marks `big` new (`$user.big`), but the CREATE fails at run time on the existing `public.big`: not exploitable |
| a foreign key from a new table to the live table | `SHARE ROW EXCLUSIVE` on `public.child,public.big`, severity `high`: correct |
| `ALTER TABLE public.big INHERIT <new table>` | lock on `public.big`, severity `unknown`: correct |
| a view or materialized view renamed onto a created name | handled (`kind: relation` renames end and carry newness like tables) |
| **`ALTER TABLE <new partitioned parent> ATTACH PARTITION public.big …`** | **R4-1** |

### R4-1 `ATTACH PARTITION` of a live table onto a new parent (P2, CONFIRMED)

**Where.** In `packages/postgres/src/parser/migration.ts` (`alterTable`,
`AT_AttachPartition`, around line 1193), the statement records one lock,
`SHARE UPDATE EXCLUSIVE` on the parent. It records none on the table being
attached, which PostgreSQL locks ACCESS EXCLUSIVE and scans to validate the
partition constraint unless a matching CHECK constraint exists. When the
parent was created in the same bundle, `newTablesAt` marks it new, so the
statement contributes nothing.

**Evidence** (PostgreSQL 17, `declared: potentially_breaking`, `verify.sql`
covering the attach):

```
staging plan:  {"d":"allow","sev":"none","notPass":[]}  -> applied, verification passed
prod plan:     {"d":"require","sev":"none","notPass":[["migration.compatibility","fail","require"]]}
```

**Impact.** No production path without a person: `migration.compatibility`
(potentially breaking) requires an approval. But the approval page says
"lock severity none" for a statement that takes ACCESS EXCLUSIVE on a live
table and may scan it in full. The missing lock on the attached table is
pre-existing (Wave 6). With an existing parent the parent's own lock still
shows `high`, so the gap shows up only together with a new parent.

**Fix.** Record a second lock for `AT_AttachPartition`: ACCESS EXCLUSIVE on
the partition (`body.def.name`), duration `scan`, severity `high`. Add the
scenario as a lint unit test. The same should be checked for
`DETACH PARTITION` (without CONCURRENTLY: ACCESS EXCLUSIVE on both).

### Commands, round 4 (2026-12-06, on `f3c7ec2`)

| Command | Result |
|---|---|
| `bun run typecheck` / `check` / `boundaries` | pass / 2 539 files, no fixes / hold |
| `bun run golden:check` | 16 files, all locked |
| `bun run golden:history origin/main` | intact against `b7a3355`; 453 vectors unchanged; 21 frozen bundles byte-identical; 80 MCP tool versions unchanged, 5 newly pinned |
| `bun run verify:generated` / `secrets` | 10 files up to date / no secrets in 3 617 tracked files |
| unit `packages/postgres` / `migrations` / `migrations-engine` | 1 449 / 453 / 91 passed |
| `packages/migrations-engine` integration (all files) | 24 files, 292 passed |
| `apps/server` integration `http-migrations`, `http-migration-authoring`, `mcp`, `mcp-plans` | 4 files, 58 passed |
| Scratch reproductions (PostgreSQL 17, not committed) | 9 forms; R4-1 reproduced from staging apply to production plan |

The Docker daemon had stopped again; I restarted it and the test containers.
No real host was contacted.

## Round 5: MIG round 2 (`6110192`, D-MIG-6 to D-MIG-8)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `6110192` (`f8423cf`, `4ba339a`, `6110192` on `main` `694e65c`) |
| Method | Code read; scratch integration tests on PostgreSQL 17, not committed; lock check on PostgreSQL 16, 17 and 18; suites below |

### Verdict, round 5

**Merge.** No P0, P1 or P2. Four P3 notes.

| Id | Sev | Status | Short |
|---|---|---|---|
| R5-1 | P3 | CONFIRMED (code) | The evidence order is read from the Control Store mirror, while the evidence rule reads the evidence target's live ledger; the two sources can disagree |
| R5-2 | P3 | CONFIRMED (code) | `parallel_object_overlap` is dropped because both bundles are *applied* on the evidence target, whether or not they *verified* there; only break-glass and forward-fix plans reach the case |
| R5-3 | P3 | CONFIRMED (code) | `plan_explain` cannot name graph-level blocking findings (`dependency_cycle`, `duplicate_migration_id`, `unanchored_root`, `unknown_dependency`): they count in `blockingFindings` but are not stored in the plan's analysis |
| R5-4 | P3 | CONFIRMED (code) | Under D-MIG-8 a retry of the same request with the same key after a denial yields a new plan id; idempotency now covers only allowed and approval-requiring plans; the docs should say so for clients |

### 1. D-MIG-6: promotion in the evidence order

- **Order proven on staging.** `evidenceSequence` (`planner.ts:275`) returns
  an order only when **every** bundle of the plan is unreverted on the
  evidence target at its current generation, with the plan's own checksum,
  and the plan has two or more. A partially applied set gives `null`: graph
  order, and the overlap finding stays (MIG's test "keeps the overlap…").
  `dependsOn` is part of the apply checksum, so the evidence order always met
  the current dependencies, and `followEvidence`'s fallback is a safety net.
- **Reverted then reapplied.** Not possible with the same id. Rollback
  is last-in-first-out (`MIGRATION_ROLLBACK_BLOCKED reason: not_latest`,
  reproduced), and planning a reverted id again is refused
  (`MIGRATION_REVERTED`, reproduced). So the unreverted rows always form a
  real stack history: each bundle was applied, and verified, on top of
  exactly the bundles before it in that order. Scenario run: A adds a column,
  B indexes it with no `dependsOn`, staging applies A then B; the production
  plan follows A, B with no overlap finding. Rolling back A first was refused
  (`not_latest`); rolling back B worked, and re-planning B was refused
  (`MIGRATION_REVERTED`).
- **`PLAN_STALE` binds the order.** The order is the order of
  `content.migrations`, which the plan hash covers, so it cannot change after
  planning. A plan made before the staging rollback of B was refused at apply
  with `PLAN_STALE` (reproduced): the evidence binding (live, applied and
  verified) is still checked at apply, independently of the mirror.
- **A different checksum on production.** The plan runs its own revisions;
  `evidenceSequence` counts a bundle only when the evidence ledger row has
  that checksum, so a rewritten bundle gives graph order.
- **A stale or manipulated mirror** (R5-1, P3). Writing the mirror takes
  Control Store write access, which is trusted. A mirror that lags behind the
  live ledger loses rows and so gives graph order (safe). A mirror that
  disagrees in sequence with the live ledger would need an out-of-band change
  of the evidence ledger, which the evidence rule (live, verified) and
  lineage would then judge. Suggestion: take the sequence from the live
  evidence ledger that `collectEvidence` already reads (`appliedSeq` is in
  it), so order and evidence come from one source.
- **Unverified evidence** (R5-2, P3). The sequence ignores verification. On a
  normal production plan the evidence rule denies an unverified bundle
  anyway. A break-glass plan (refused while OD-21 is open) or a forward-fix
  plan would also drop the overlap finding for an order whose second bundle
  never verified there. Suggestion: require verified rows in
  `evidenceSequence`.

### 2. D-MIG-8: a denied plan frees its key

- **Release only frees an unfinished key.** `releaseIdempotent` sets
  `expires_at = created_at` only `WHERE completed_at IS NULL`, so a
  completed key is never released. The operations test proves this as
  `exdb_serve`: a completed key is released again and then replays. A
  different body under the same key is accepted only after a denial or an
  inline refusal, where nothing but the explanatory denied plan exists. A
  concurrent request with the same key waits on the row of the first one's
  transaction and then sees it expired, which is correct.
- **The latent fault was real.** `exdb_serve` has no DELETE on
  `operations.idempotency_keys`, so the old `DELETE` on the inline-refusal path
  (`application.ts`, registry inline apply) would have failed with 42501 and
  turned a refusal into an internal error. The fix is covered at the role
  level (`locks-idempotency.int.test.ts`, as `exdb_serve`). No end-to-end
  test of an inline refusal with a key was added. Note only.
- **R5-4 (P3).** A retry of the *same* denied request with the same key
  creates another denied plan (a new id) instead of replaying the first one.
  This is harmless (a denied plan cannot be applied), but say it in
  `idempotency` docs so client authors know.

### 3. The smaller items

- **N1.** `migration_validate` reports `execution_role` for an alias that
  is not in `Object.keys(environment?.effective ?? roles.defaults)`, as a
  blocking error with the known aliases. Alias names come from the registry.
  The integration test pins the message.
- **F1.** `MIGRATION_MANIFEST_INVALID` names `/execution/role` or
  `/execution/searchPath`, and the remediation is chosen by the first
  `details.errors[].code` that has guidance (`reasonFrom: 'issue'`). This is
  a fixed text, not caller input.
- **N5.** `OPERATION_NOT_CANCELABLE` remediation is chosen by `details.state`,
  with a text per terminal state. An unknown state falls back to the
  catalog text.
- **N9.** `plan_explain` findings come from the stored analysis, at most 20.
  `message` is marked untrusted, with the `UNTRUSTED_NOTE` and the `RO_OPEN`
  annotation; rule, file and statement index are bounded. `toolVersion` 2 is
  above `main`'s pin of 1 (`golden:history`: 91 versions unchanged, 1 newly
  pinned), and the replay transcripts were re-recorded. Gap: R5-3.
- **D-MIG-7.** Confirmed on PostgreSQL 16, 17 and 18: in one transaction,
  `ALTER TABLE … ADD COLUMN a int` and `ADD COLUMN b int DEFAULT 5` hold
  `AccessExclusiveLock` on the table (`pg_locks`). "High, brief" is right.

### Commands, round 5 (2026-12-06, on `6110192`)

| Command | Result |
|---|---|
| `bun run typecheck` / `boundaries` | first run failed in my checkout: `pg-connection-string` (added on `main`) was not resolved; after `bun install --frozen-lockfile` (no lockfile change) both pass. Not a branch defect |
| `bun run check` | 2 610 files, no fixes |
| `bun run golden:check` / `golden:history origin/main` | 16 files locked / intact against `694e65c`; 21 frozen bundles byte-identical; 91 MCP tool versions unchanged, 1 newly pinned |
| `bun run verify:generated` / `secrets` | 10 files up to date / no secrets in 3 726 tracked files |
| unit `packages/migrations` / `contracts` / `policy` / `application` | 464 / 234 / 142 / 99 passed |
| `packages/migrations-engine` integration (all) | 25 files, 298 passed |
| `packages/operations` integration (all) | 7 files, 64 passed |
| `apps/server` integration (all) | 39 files, 537 passed: 35 files and 493 tests in the full run; the 4 files that failed to load there (`agent-e2e`, `gateway`, `node-operations`, `server`, the same missing module) re-run after the install: 44 passed |
| PostgreSQL 16/17/18 lock check | AccessExclusiveLock for both ADD COLUMN forms |
| Scratch reproductions (PostgreSQL 17, not committed) | evidence order and overlap; rollback `not_latest`; `PLAN_STALE` after a staging rollback; `MIGRATION_REVERTED` on re-plan |

I started the Docker daemon and test containers again. No real host was
contacted.

## Round 6: the delta since round 5 (`f499a2c`)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `f499a2c`: `552c4a4`, `0d8de74`, `d2bdafd`, `6b9e0fd`, `4619707` and the merge with `main` `99815b6` |
| Method | Code read; the classification checked by calling `statementFailure` directly on the branch's source; suites below |

### Verdict, round 6

**Merge after one small fix (R6-1, P2).** No P0 or P1. The rest holds:
- the live-ledger evidence order opens no new time-of-check/time-of-use gap;
- the dedupes with AGT are lossless;
- frozen contracts and golden history are untouched.

| Id | Sev | Status | Short |
|---|---|---|---|
| R6-1 | P2 | CONFIRMED | A statement timeout is reported as `failureKind: transient` with `retry` first |
| R6-2 | P3 | CONFIRMED | Other class-level misfits: 40002 `transient`; 25006 `read_only_sql_transaction` (a standby or read-only target: environment) is `definition`, so revise/discard are offered for a correct bundle |
| R6-3 | P3 | CONFIRMED | The rollback analysis states `rewriteRisk: []` for every `down.sql`, and `agreement` is true whenever the observed class is known |

### R6-1 A statement timeout reads as transient (P2)

**Where.** `packages/migrations-engine/src/sqlstate.ts`, `KIND_BY_CLASS['57']`
is `transient`. `packages/postgres/src/errors.ts:243-248` maps 57014 to
`QUERY_TIMEOUT` with reason `statement_timeout`. The executor reports it as
`MIGRATION_EXECUTION_FAILED` with SQLSTATE 57014, and `statementFailure`
(`packages/application/src/views.ts`) classifies by SQLSTATE alone.

**Evidence** (`statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', s, false)`
on the branch):

```
57014 {"condition":"query_canceled","failureKind":"transient","nextSteps":["retry","revise","discard"]}
40002 {"condition":"transaction_rollback","failureKind":"transient","nextSteps":["retry","revise","discard"]}
25006 {"condition":"read_only_sql_transaction","failureKind":"definition","nextSteps":["revise","discard"]}
```

**Why P2.** The contract defines `transient` as "running it again unchanged
can succeed". A statement that ran into the bundle's own `statementTimeout`
(default 15 minutes), typically a rewrite or a validation scan on a large
table, will run into it again unchanged. Its locks were held for the whole
timeout. Telling an agent or a person to retry it first invites a second
outage window of the same length on the same table. Lock timeouts (55P03 and
the `lock timeout` 57014 variant) are correctly transient.

**Fix.** Keep the timeout reason with the failure: the executor knows the
`TargetError` reason `statement_timeout`. Classify it as its own kind or as
`environment` (raise `statementTimeout` or run it off-peak), with `revise`
first and `retry` last. Alternatively, map 57014 to `unknown` (retry last)
when the reason is not known. Add a unit test for 57014 with a statement
timeout and for the lock-timeout 57014.

### R6-2 and R6-3 (P3)

- **40002** (`transaction_integrity_constraint_violation`) is class 40 but
  not retryable. PostgreSQL rarely raises it (deferred violations are
  reported as 23xxx), so this is a note only.
- **25006.** On a target that turned read-only, the bundle is not at fault,
  so the kind should be `environment` (`KIND_BY_CODE`).
- **Rollback analysis** (`rollback.ts` `rollbackAnalysis`):
  - `rewriteRisk: []` is constant, though a `down.sql` with `ALTER COLUMN …
    TYPE` rewrites the table (the per-statement `rewrite` field is right, but
    the summary list is not filled);
  - `agreement: observed !== 'unknown'` is not an agreement between the
    declared and the observed class.

  Both are display-only. The rollback's policy facts use the same lock
  computation, and autocommit-only statements are refused (`rollback.ts:188`).

### What holds

- **The failure-kind table otherwise.** Lock timeouts, deadlocks and
  serialization failures (55P03, 40P01, 40001) are `transient`. Class 42,
  for example 42P01, is `definition`. Classes 22 and 23 are `data`. Retry is
  never offered for definition or data errors. A partially applied
  non-transactional bundle still gets only `resume`.
- **The live evidence order.** `evidenceSequence` now reads the evidence
  target's live ledger once, and the same read feeds `collectEvidence`
  (`alreadyRead`), so order and evidence come from one source; my round-5
  R5-1 is fixed. If the read fails, the order is `null` (graph order) and
  the evidence rule reads again and reports the evidence target as
  unreachable. Plan to apply: the order is part of `content.migrations`
  (hash-bound), and apply re-checks the evidence bindings live. Rollback is
  last-in-first-out and a reverted id cannot be planned again (both round
  5), so no change on staging between plan and apply can leave a valid plan
  with an unproven order.
- **The dedupes with AGT.**
  - N5: MIG's `reasonFrom: 'state'` keeps every per-state text. AGT's
    canceled wording, "already canceled and never ran", is true, because the
    `canceled` state allows only apply `not_started`.
  - N9: AGT's top-level `PlanExplanation.findings` with MIG's `file` and
    `statementIndex`; `message` and `remediation` are marked untrusted, at
    most 20. Nothing of MIG's earlier per-denial list is lost.
  - `releaseIdempotent` still expires instead of deleting.
- **Contracts and golden history.** `golden:history origin/main` (now
  `7696ca6`): 453 vectors unchanged, 21 frozen Control Store bundles
  byte-identical, 128 MCP tool versions unchanged, 6 newly pinned
  (operation_get/list/cancel and plan_apply v7, migration_verify v8,
  plan_explain v3). `failureKind` and `strongestLock` are optional additive
  fields. `verify:generated` is up to date.

### Commands, round 6 (2026-12-06, on `f499a2c`)

| Command | Result |
|---|---|
| `bun run typecheck` / `check` / `boundaries` | pass / 2 672 files, no fixes / hold |
| `bun run golden:check` / `golden:history origin/main` | 16 files locked / intact (see above) |
| `bun run verify:generated` / `secrets` | up to date / no secrets in 3 789 tracked files |
| `packages/migrations` unit | 464 passed |
| `packages/migrations-engine` unit / integration | 91 / 303 passed (25 files) |
| `packages/operations` unit / integration | 17 / 64 passed |
| `packages/policy` / `application` / `contracts` unit | 142 / 102 / 236 passed |
| `apps/server` unit / integration | 239 / 545 passed (39 files) |

I restarted the Docker daemon and test containers. No real host was
contacted.

## Round 7: R6 fixes (`9b5445a`)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `9b5445a` (one commit on `f499a2c`) |
| Method | Code read; `statementFailure` called directly on the branch's source for 12 SQLSTATE and error-code pairs; suites below |

### Verdict, round 7

**Merge.** R6-1 is fixed and the P3s are handled. No P0, P1 or P2 is open.
Two P3 notes remain (R7-1, R7-2).

### R6-1 and the classification table

The table as it now stands, from `statementFailure('not_applied', <errorCode>, <sqlstate>, false)`:

| errorCode / SQLSTATE | failureKind | nextSteps |
|---|---|---|
| EXECUTION_FAILED 57014 (statement timeout) | environment | revise, discard, **retry last** |
| LOCK_TIMEOUT 57014 (lock-timeout message) / 55P03 | transient | retry first |
| EXECUTION_FAILED 40P01 / 40001 | transient | retry first |
| EXECUTION_FAILED 40002 | data | no retry |
| EXECUTION_FAILED 40003 | unknown | retry last |
| EXECUTION_FAILED 25006 | environment | retry first |
| EXECUTION_FAILED 57P01 (admin_shutdown) | transient | retry first |
| EXECUTION_FAILED 53100 (disk_full) | environment | retry first |
| EXECUTION_FAILED XX000 | unknown | retry last |
| EXECUTION_FAILED 42P01 | definition | no retry |

**Against PostgreSQL's SQLSTATE classes.**
- **57014.** A migration statement can raise it only through
  `statement_timeout`, or through a cancel such as the engine's own. A lock
  wait reaches the engine as `MIGRATION_LOCK_TIMEOUT`
  (`packages/postgres/src/errors.ts:238-248`, `lockPath === 'migration'`),
  so the code-level override is sound.
- **Class 40.** 40001 and 40P01 retry. 40002 is not retryable and is `data`;
  40003 is `unknown`.
- **Class 57.** 57P01 to 57P03 and 57P05 are interruptions and fit
  `transient`; 57P04 is `environment`.
- **25006.** A read-only (standby) target: `environment`.

No non-retryable state is `transient`.

**R7-1 (P3, cosmetic).** `condition` for 40002, 40003 and 57P01 is the class
name (`transaction_rollback`, `operator_intervention`), because
`CONDITIONS` has no entry for those codes. `failureKind` is right.

### The size read in the rollback planner

- **Read-only and bounded.** `readTargetState(…, { sizes: true })` runs in
  `opened.session.readOnly(…, { statementTimeoutMs: 60_000 })` on the
  observer connection. It is the same catalog query (`relationSizes`, plus
  `provenNotNullColumns`) that every apply plan already runs, and it never
  writes.
- **Unknown stays unknown.** A relation the read does not have gives
  `bytes: null, rows: null` with `estimate: true`. Unqualified names resolve
  through the bundle's `searchPath`.
- **R7-2 (P3).** If the size read itself fails (a statement timeout on a very
  large catalog, a permission change), the rollback plan fails with the
  error; it does not fall back to an unknown size. Rollback planning had no
  such dependency before this commit, and it is the path used during
  incidents. It behaves the same as apply planning, so it is not a defect.
  Suggestion: catch the size read in the rollback planner and continue with
  an empty map (every `rewriteRisk` entry `null`). Note also that a rewrite
  statement's other locks (for example a referenced table) are listed in
  `rewriteRisk` too: an over-report, never an under-report.

### Removing `agreement`

The rollback `perMigration` analysis exists only on this branch (`4619707`
is not an ancestor of `origin/main`). Plans serve `change.analysis` as
`JsonValueSchema` (`resources.ts`, plan view), so no frozen or released
contract describes it, and `golden:history` is intact. The Web App reads
`agreement` defensively (`plan-model.ts:136` checks `typeof === 'boolean'`;
`review-model.ts:165` compares `=== false`), so a missing value shows no
disagreement. Residual note: the rollback's `perMigration` entry is no
longer a valid `MigrationAnalysisSchema` (`agreement` is required there,
and `declared` may now be `unknown`, which `CompatibilityClassSchema` does
not allow). Nothing parses it with that schema today. A typed client that
reuses the apply schema for rollback plans would reject it, so a separate
`RollbackAnalysis` schema, or an optional `agreement`, would make this
explicit.

### Commands, round 7 (2026-12-07, on `9b5445a`)

| Command | Result |
|---|---|
| `bun run typecheck` / `check` / `boundaries` | pass / 2 672 files, no fixes / hold |
| `bun run golden:check` / `golden:history origin/main` | 16 files locked / intact against `57e6f03`: 453 vectors and 21 frozen bundles unchanged; 128 MCP tool versions unchanged, 6 newly pinned |
| `bun run verify:generated` / `secrets` | up to date / no secrets in 3 789 tracked files |
| `packages/migrations-engine` unit / integration | 91 / 303 passed (25 files) |
| `packages/operations` unit / integration | 17 / 64 passed |
| `packages/application` / `contracts` unit | 103 / 236 passed |
| `apps/server` unit / integration | 239 / 545 passed (39 files) |

No real host was contacted.

## Round 8: R7 fixes (`d130cb8`)

| | |
|---|---|
| Reviewed | `feat/maturation-migration-authoring` at `d130cb8` (one commit on `9b5445a`) |
| Method | Code read; suites on the branch head; the performance test five times on the branch and five times on `origin/main`; a local trial merge of `origin/main`, not kept |

### Verdict, round 8

**Merge, after bringing the branch up to date with `main`.** No P0, P1 or P2
in the change. The branch is behind `origin/main` (`9afc6cf`; #99 pinned
`plan_withdraw` version 5). On the branch as it stands,
`golden:history origin/main` fails with "plan_withdraw version 5 of the base
was removed". A trial merge of `origin/main` auto-merges
`mcp-tool-versions.json`. After it `golden:history` is intact (138 versions
unchanged, 6 newly pinned) and `verify:generated` is up to date. The one
conflict is the replay transcript
`packages/testkit/fixtures/mcp-replay/refusals.legacy.jsonl`, which has to be
re-recorded after the merge. This is a merge step, not a defect of the commit.

### R7-2: the size read on its own connection

- **Gating unchanged.** `readTargetState(…, { sizes: false })` again feeds
  every check that gates the rollback: the ledger, `assertWritable`, the
  latest-migration rule and the dependents. The sizes come from
  `rollbackSizes` on a second observer connection
  (`rollback-sizes/<target>`, read-only, 10 s statement timeout), and only
  `rollbackAnalysis` uses them.
- **The window between the two reads.** It only matters for the estimate: a
  relation that grows or shrinks in the seconds between the reads changes a
  number marked `estimate: true`. Nothing that decides the plan is read
  twice. The connector checks the target's identity on the second connection
  as on the first, and a mismatch (`MigrationError`) gives `unknown`.
- **Unknown is reported as unknown.**
  - A `TargetError` (timeout, connection, permission) gives
    `sizes: { status: 'unknown', reason }`, with the reason restricted to
    `^[a-z][a-z0-9_]{0,63}$`.
  - `RegistryError` and `MigrationError` give `unreadable`.
  - Anything else is rethrown, which is correct for a programming error.
  - Every `rewriteRisk` entry then has `bytes: null, rows: null`.
  - The Web App renders null as "about an unknown number of rows, size not
    known (estimate)" (`packages/ui-data/src/plan/plan-analysis-block.tsx:340`),
    never as zero. It does not show `sizes.reason`, which is acceptable.

### The new contracts

`RollbackMigrationAnalysisSchema` and `RollbackPlanAnalysisSchema` are new
definitions. No frozen or released schema changes, and plans still serve
`change.analysis` as `JsonValueSchema`. `verify:generated` is up to date,
and no MCP tool digest changed in this commit: `golden:history` against the
merged `main` shows only the 6 versions pinned in earlier rounds.

### R7-1

The condition names for 40002, 40003 and 57P01, and their neighbours, are
now specific, and the unit tests pin them.

### `http-performance.int.test.ts`

- **Reproduced.** On the branch head it passed 3 times and failed 2 of 5
  times: "serves the sampled statement statistics with the sampler state",
  `expected undefined to match object { calls: 12 }`.
- **Not caused by this branch.** On `origin/main` (`9afc6cf`) the same test
  then failed 5 of 5. The branch changes neither the diagnostics package nor
  the test.
- **Cause.** The shared PostgreSQL 17 test container's
  `pg_stat_statements` is saturated: 4 789 entries against
  `pg_stat_statements.max = 5000`, with 139 deallocations since the
  container's last restart, after the full suites ran. A statement first seen
  at one call is a prime eviction candidate between the test's two samples.
  The test takes the `withStatementStatistics` lock against resets, but not
  against eviction.
- **Fix, for the test owner.** Call `pg_stat_statements_reset()` at the
  start of the locked section (the lock already serializes it), or raise
  `pg_stat_statements.max` in the test container.

### Commands, round 8 (2026-12-07, on `d130cb8`)

| Command | Result |
|---|---|
| `bun run typecheck` / `check` / `boundaries` | pass / 2 672 files, no fixes / hold |
| `bun run golden:check` | 16 files, all locked |
| `bun run golden:history origin/main` | **fails** on the branch as is (`plan_withdraw` 5 of `main` `9afc6cf` missing: the branch is behind); after a trial merge of `origin/main`: intact, 138 versions unchanged, 6 newly pinned |
| `bun run verify:generated` / `secrets` | up to date / no secrets in 3 789 tracked files |
| `packages/migrations-engine` unit / integration | 91 / 303 passed |
| `packages/operations` unit / integration | 17 / 64 passed |
| `packages/application` / `contracts` unit | 104 / 236 passed |
| `apps/server` unit / integration | 239 / 545 passed (39 files) |
| `http-performance.int.test.ts` × 5 | branch: 3 passed, 2 failed; `origin/main`: 5 failed (environmental, above) |

No real host was contacted.
