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
reads `migration.lint`, `migration.stream.get`, `migration.bundle.get` (bundle
and its files, which is what the plan page's "stored files" reads) are allowed
to a caller whose bindings cover the project **or at least one of its
targets** with `migrations.read` (checked as `migration.status.get` on that
target). `sql.classify` (Draft mode) likewise on any target. Without either,
the refusal is unchanged (the project's own `NOT_FOUND` when it is concealed,
the installation's `PERMISSION_DENIED` for classification), so no existence
leaks. Bundles are project source; no target state was added to these
answers; the stream stays filtered per target. A tier- or target-restricted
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

### F-09 Failure details (IMPLEMENTED, TESTED LOCALLY)

**Change.** On the operation view (REST and the five MCP tools that return an
operation) each failed migration's progress carries, besides `statementIndex`
and `sqlstate`:

- `condition`: PostgreSQL's condition name (`undefined_table` for `42P01`, or
  the class name), on every tier, also for older operations;
- `serverMessage`: PostgreSQL's message plus `Hint: …`, never `DETAIL`,
  redacted with the verification detail redactor (control characters, e-mail
  addresses, 8+ digit runs, token-like runs), at most 200 characters, marked
  untrusted, **nonprod targets only**. On production it is not kept (the
  stored document records `messageWithheld: true`) because a message can
  quote a row value (an invalid cast of existing data, a `RAISE` in a
  trigger); the person reproduces on the evidence target. Rationale and the
  contrast with data reads (which never return a server message) are in
  [`failure-and-recovery.md` §1.1](../../../04-migrations/failure-and-recovery.md#11-a-failed-statement-explained-e1);
- `nextSteps`: `revise`, `discard`, `retry` (first for lock timeout, deadlock,
  serialization failure), or only `resume` for a partially applied
  non-transactional bundle.

Stored in the progress row's existing `gate` jsonb under `failure`: no
Control Store schema change. The fields are flat and short because the
schema is repeated in five MCP tool definitions under the 150 000-character
tool-page budget (now 149 398); `toolVersion` raised for `operation_get`,
`operation_list`, `operation_cancel`, `plan_apply` (3) and `migration_verify`
(4), digests pinned, grant-shape catalog digests re-pinned.

**Tests.** `cd packages/migrations-engine && bunx vitest run
test/statement-failure.test.ts` (5: nonprod keeps the redacted message,
production never does, bounds, condition names);
`cd packages/application && bunx vitest run test/statement-failure.test.ts`
(7: view, next steps per case, guards untouched, bounds); integration "keeps
the condition and the redacted server message on staging, nothing applied"
(real `42P01`: `relation "public.refunds" does not exist`, statement 2).

### F-10 / F-13 Revise and discard (IMPLEMENTED, TESTED LOCALLY)

**Change.** Decision [D-MIG-3](../decisions.md);
[`migration-bundles.md` "Revising and discarding a pending bundle"](../../../04-migrations/migration-bundles.md#revising-and-discarding-a-pending-bundle).

- **Revise** (existing behavior, now named): the same id with corrected files
  is the next revision while it is applied nowhere. Named in the
  `migration.lint-errors` remediation, in the `table_without_grant`
  remediation and in a failed statement's `nextSteps`.
- **Discard** (new): `POST /api/v1/projects/{id}/bundles/{migrationId}/discard`
  (`migration.bundle.discard`, `migrations.plan` on the project or one of its
  targets, body `{ reason? }`), an append-only record in the new additive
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
REST: viewer 403, a person outside the project 404, the staging developer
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
| (F-09) | the PostgreSQL message is kept for nonprod targets only, redacted and bounded, as untrusted text; never DETAIL; never on production | documented in failure-and-recovery.md §1.1 |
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
4. **Failure page.** `operation.migrations[]`: `condition`, `serverMessage`
   (untrusted: render as data, never as markup), `nextSteps`. Map
   `revise` → "Revise this migration" (draft with the same migration id and
   the stored files prefilled; the plan will show revision 2), `discard` →
   the discard action, `retry` → "Plan the same revision again",
   `resume` → the resume flow. On production without `serverMessage`, say
   the message is withheld on production and to reproduce on staging.
5. **Pending list.** `GET /targets/{id}/migrations`: `pending` excludes
   discarded bundles; `discarded[]` (`migrationId`, `name`, `revision`,
   `discardedAt`). Add a "Discard" action (`POST
   /projects/{id}/bundles/{mid}/discard`, optional `reason`) with the three
   refusal reasons rendered from `details.reason` (+ ids).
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
