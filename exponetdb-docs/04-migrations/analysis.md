# Migration analysis: compatibility, locks, rewrites, lint

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 6 |
| Read before | [`planning-and-apply.md`](./planning-and-apply.md) |
| Sources | PostgreSQL 17 docs: `ALTER TABLE` (lock levels per subcommand), explicit locking, `CREATE INDEX`, `ALTER TYPE` |

Analysis turns parsed statements into facts a human, an agent and the Policy
Engine can act on. Its first rule is honesty:

> **[DECIDED]** When a property cannot be established, the result is `unknown`,
> never `safe`. `unknown` gates like the most severe class
> ([C-30](../00-product/constitution.md#c-30-no-claimed-safety-without-proof), [C-11](../00-product/constitution.md#c-11-unknown-safety-state-fails-closed-for-writes)).

## 1. Inputs

- The parse tree of every statement (libpg_query for the target major version).
- Catalog facts read at plan time with the observer role: relation kinds, sizes
  (`pg_relation_size`, `reltuples`, `relpages`), existing indexes and
  constraints, column types, dependent objects (`pg_depend`) for drops, current
  privileges.
- The manifest's declared compatibility class.

Analysis does **not** execute anything on the target. Shadow execution (applying
on a scratch copy to observe effects) is a planned extension
([OD-16](../00-product/open-decisions.md#od-16-shadow-apply-before-production)); in V1 the
staging application *is* the shadow, and staging evidence is how its result is
carried to production.

## 2. Compatibility classes

**[DECIDED]** The question compatibility answers: *can the application version
currently running against this database keep working while and after this
migration is applied?* This is REOSA's existing owner rule ("production
immediately only if compatible with the still running build") made
machine-readable.

| Class | Meaning | Typical statements |
|---|---|---|
| `additive` | Adds things old code does not see or tolerates. | `CREATE TABLE`, `ADD COLUMN` nullable or with a non-volatile default, `CREATE INDEX`, new function, new policy that only *grants* access (permissive, new role), `GRANT` |
| `potentially_breaking` | Old code may fail or behave differently. | `RENAME` (table, column), `SET NOT NULL`, type narrowing, CHECK added or narrowed (`DROP CONSTRAINT` + `ADD CONSTRAINT` with a different expression), `REVOKE`, policy change or restrictive policy, `ENABLE`/`FORCE ROW LEVEL SECURITY` on a table that had none, function signature or return type change, dropping a default |
| `data_rewrite` | Rewrites or bulk-modifies existing rows. | `ALTER COLUMN TYPE` with rewrite, `ADD COLUMN` with a volatile default, `UPDATE`, an upsert that overwrites, `VACUUM FULL`, `CLUSTER` |
| `destructive` | Removes data or objects irreversibly. | `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `DELETE`, also inside `WITH`, `MERGE`, `EXPLAIN ANALYZE` or the action of a rule, any `DROP … CASCADE`, `DROP` of a type in use |
| `unknown` | Not derivable. | `DO` blocks, dynamic SQL, a statement that runs a function the analyzer does not know, statements it has no rule for |

**[DECIDED]** A statement is classed by everything it does, not by its verb. A
member of `WITH`, an action of `MERGE` or of a rule, and the statement `EXPLAIN
ANALYZE` runs count like the statement alone. A function counts as known only
when it is a built-in one listed as harmless; a statement that evaluates any
other one (in a query, a default for existing rows, a check, a `USING`, an index
key or predicate, a partition bound) is `unknown`, unless it is known to delete:
then it is `destructive`. A statement is `unknown` too once the same file stored
code that can run with it: for an `INSERT` an insert trigger or rule, or a
default, check, view or policy that calls such a function, for a query a view or
policy, for attaching a partition a partition key, and for whatever evaluates a
value a domain that does. An update, a merge and a delete keep their own class.

**[DECIDED]** A plan also reads what the target runs by itself with a statement:
triggers (a disabled one counts), rules, policies, defaults, generated columns,
checks, index expressions, partition keys and views, through partitions and other
tables too, and the functions behind them. A statement that adds rows, validates a
check, attaches a partition, reads a view or builds an index or statistics keeps its
class only when all of that is proven quiet. Quiet is code that computes, reads and adds
rows: a built-in function of the list, a function in C of an extension on a list
(contrib modules that only compute, and `vector`), and an SQL or PL/pgSQL function
whose whole body is made of such parts. Dynamic SQL, an explicit cursor, another
language, `CALL`, and any `UPDATE`, `DELETE` or `TRUNCATE` are not. Otherwise the
statement is `unknown`, and the plan names what it sets off (`runs_existing_code`,
information). A policy counts whomever it holds back and whatever command it is for: a
view reads as its owner, and `RETURNING` or a row lock asks further policies.

Domains, casts, operators and range types run wherever a value is made, compared or
converted, often without being named. When one of the target is not proven quiet, every
statement that evaluates a value is `unknown`.

The files of a plan are followed in their order: a table one of them renames keeps its
triggers, a function one of them replaces counts with its new body beside the old one, a
trigger one of them drops still counts, and after a schema is renamed nothing that adds or
reads rows is proven. A rollback and a resume are judged
the same way, without the finding; when the read fails, either is planned as `unknown`, never
refused for it. The names in the finding stand in quotes: they are text from the database.

Not covered: event triggers and the support functions of operator classes (only a
superuser creates either), foreign tables on the other server, calls with constants that
PostgreSQL evaluates while it plans a read of a table that keeps them in an index or a
check, and a function in a schema outside the managed scope that is replaced between the
plan and the apply. The linter without a target (CLI, CI) knows the files only and says
nothing about the database.

A migration's **observed class** is the most severe class over its statements,
ordered `additive < potentially_breaking < data_rewrite < destructive`, with
`unknown` treated as at least `destructive` for gating while being reported as
`unknown`. A migration can carry several flags (for example both `data_rewrite`
and `potentially_breaking`); the plan lists all flags.

The manifest's `compatibility.declared` is compared with the observed class:

| Declared vs observed | Result |
|---|---|
| equal | ok |
| declared stricter than observed | ok (lint info `declared_stricter_than_needed`) |
| declared less strict than observed | blocking lint `compatibility_understated` |
| observed `unknown` | the declared class stands for display, but gating uses `unknown`; prod tier requires approval. Where only a function call or `EXPLAIN` makes it `unknown`, the declared class is still compared with the classes of the statements |

The engine does **not** know the consumer's application code. It cannot prove
that a new `NOT NULL` column with a default is harmless to a particular build; it
can only classify the SQL. The policy decision combines the class with
environment rules (see [`staging-production-policy.md`](./staging-production-policy.md)).
Expand/contract discipline (add new, migrate, remove old in a later migration) is
the recommended authoring pattern and is described in
[`authoring-and-ci.md`](./authoring-and-ci.md).

## 3. Lock analysis

**[DECIDED]** For each statement the analyzer determines the lock mode taken on
each affected relation, from a rule table that encodes the PostgreSQL
documentation for the target major version, and a severity:

| Severity | Lock modes | Meaning for a live system |
|---|---|---|
| `none` | no relation lock beyond `ACCESS SHARE` | invisible |
| `low` | `SHARE UPDATE EXCLUSIVE`, `ROW EXCLUSIVE` | reads and writes continue; conflicts with other DDL/VACUUM |
| `medium` | `SHARE ROW EXCLUSIVE`, `SHARE` held briefly | writes blocked for the duration |
| `high` | `SHARE` for a scan-length operation, `ACCESS EXCLUSIVE` held briefly (metadata-only change) | writes, or all access, blocked briefly; dangerous behind long-running queries (lock queue) |
| `critical` | `ACCESS EXCLUSIVE` for a scan or rewrite of a non-trivial table | all access blocked for a duration proportional to table size |
| `unknown` | no rule | gates like `critical` |

Rule table excerpt (PostgreSQL 17):

| Statement | Lock | Duration driver | Severity rule |
|---|---|---|---|
| `CREATE INDEX` | `SHARE` | table scan | `high` (`critical` above size threshold) |
| `CREATE INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | two scans, waits for old transactions | `low`; non-transactional |
| `DROP INDEX` | `ACCESS EXCLUSIVE` on table | brief | `high` |
| `DROP INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | waits for transactions | `low`; non-transactional |
| `ADD COLUMN` (no default or non-volatile default) | `ACCESS EXCLUSIVE` | metadata only | `high` (brief, but queues; see below) |
| `ADD COLUMN … DEFAULT volatile()`, also when the default is the one of a domain | `ACCESS EXCLUSIVE` | full rewrite | `critical` |
| `ADD COLUMN` with a `CHECK`, `UNIQUE` or `PRIMARY KEY` of its own | `ACCESS EXCLUSIVE` | scan, or an index build, also when the new column is empty | `critical` |
| `ADD COLUMN` of a domain with a constraint, also through its base type | `ACCESS EXCLUSIVE` | full rewrite, also without a default | `critical`; class `data_rewrite` |
| `ALTER TABLE … SET LOGGED`, `SET UNLOGGED`, `SET ACCESS METHOD` | `ACCESS EXCLUSIVE` | full rewrite | `critical`; class `unknown` |
| `CREATE INDEX … ON ONLY` a partitioned table | `SHARE` | brief | `medium` |
| `ALTER TABLE ONLY … ADD` a key, on a partitioned table | `ACCESS EXCLUSIVE` | brief | `high` |
| `ALTER INDEX … ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` on the index, `ACCESS EXCLUSIVE` on the attached one | brief | `high` |
| `ALTER CONSTRAINT … ENFORCED` of a foreign key (PostgreSQL 18) | `ACCESS EXCLUSIVE`; `SHARE ROW EXCLUSIVE` on the referenced table | scan of both | `critical`; class `unknown` |
| `ALTER COLUMN … SET EXPRESSION` | `ACCESS EXCLUSIVE` | rewrite of a stored column | `critical`; class `unknown` |
| `ALTER COLUMN TYPE` (binary coercible, no `USING` content change) | `ACCESS EXCLUSIVE` | no rewrite; indexes may rebuild | `high` |
| `ALTER COLUMN TYPE` (otherwise) | `ACCESS EXCLUSIVE` | rewrite + index rebuild | `critical` |
| `SET NOT NULL` without a valid `CHECK (col IS NOT NULL)` | `ACCESS EXCLUSIVE` | full scan | `critical` above size threshold |
| `SET NOT NULL` with a valid proving CHECK on the plan's target or in the plan, not on a row type, that nothing before it can have taken away (a drop of the constraint or column, a cascade, a rename, code) | `ACCESS EXCLUSIVE` | no scan | `high` |
| `ADD CONSTRAINT CHECK … NOT VALID` | `ACCESS EXCLUSIVE` | no scan | `high` |
| `ADD CONSTRAINT CHECK` (validated) | `ACCESS EXCLUSIVE` | full scan | `critical` above threshold |
| `ADD FOREIGN KEY … [NOT VALID]` | `SHARE ROW EXCLUSIVE` on both tables | scan unless `NOT VALID` | `medium` / `high` |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` (+ `ROW SHARE` on referenced table for FKs) | scan | `low` |
| `CREATE TRIGGER`, `ENABLE/DISABLE TRIGGER` (`potentially_breaking`; the plan says `TRIGGER OFF` or `TRIGGER ON`, and `ENABLE REPLICA` counts as off, because ordinary writes no longer run it) | `SHARE ROW EXCLUSIVE` | brief | `medium` |
| `DROP TRIGGER`, `DROP RULE`, `DROP POLICY` | `ACCESS EXCLUSIVE` on the table | brief | `high` |
| `REFERENCES` in `CREATE TABLE` or `ADD COLUMN` | `SHARE ROW EXCLUSIVE` on the referenced table | brief; with a `DEFAULT` on an added column, the scan | `medium` / `high` |
| `CREATE TABLE … PARTITION OF` | `ACCESS EXCLUSIVE` on parent and default partition | brief; scan of the default partition | `high` |
| `CREATE OR REPLACE VIEW` of a view that is there | `ACCESS EXCLUSIVE` on the view | brief | `high` |
| `ALTER SEQUENCE` | `SHARE ROW EXCLUSIVE` on the sequence (`nextval` waits) | brief | `medium` |
| `ALTER DOMAIN … ADD CONSTRAINT`, `VALIDATE`, `SET NOT NULL` | `SHARE` on every table with a column of the domain | scan (`ADD … NOT VALID`: none) | `high` |
| `DROP … CASCADE`, `ALTER TABLE … DROP … CASCADE` | `ACCESS EXCLUSIVE` on the tables and views that depend on it | brief | `high` |
| `DROP EXTENSION`, `ALTER EXTENSION … SET SCHEMA` | `ACCESS EXCLUSIVE` on the extension's tables and views | brief | `high` |
| `CREATE POLICY`, `ALTER TABLE … ENABLE ROW LEVEL SECURITY` | `ACCESS EXCLUSIVE` | brief | `high` |
| `ALTER TYPE … ADD VALUE` | lock on the type | brief; new value unusable until commit | `low`; lint if the same migration uses the value |
| `SET`/`RESET` of `fillfactor`, `autovacuum_*`, `vacuum_*`, `toast_tuple_target`, `parallel_workers`, `deduplicate_items`; `SET STATISTICS`, `SET (n_distinct …)`; `CLUSTER ON`, `SET WITHOUT CLUSTER` | `SHARE UPDATE EXCLUSIVE` | brief | `high` (kept, D-20: it decides about an approval) |
| any other storage parameter; `SET STORAGE`, `REPLICA IDENTITY` | `ACCESS EXCLUSIVE` | brief | `high` |
| `SET COMPRESSION` | `ACCESS EXCLUSIVE` | brief | `unknown` |
| `LOCK TABLE … IN <mode>` | the mode it names | until the end of the transaction | `high` (kept, D-20) |
| `ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` on parent, `ACCESS EXCLUSIVE` on partition and default partition | scan of partition unless a CHECK proves bounds | `high` |
| `DETACH PARTITION` | `ACCESS EXCLUSIVE` on parent and partition | brief | `high` |
| `DETACH PARTITION … CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` on parent, at the end `ACCESS EXCLUSIVE` on the partition and `SHARE ROW EXCLUSIVE` on the tables of its foreign keys | waits for transactions; brief | `high`; non-transactional |
| `VACUUM FULL`, `CLUSTER`, `REINDEX` | `ACCESS EXCLUSIVE`; without a table on every table in turn | full rewrite (`REINDEX`: scan) | `critical` |
| a statement without a rule (`DROP OWNED`) | not derivable | | `unknown` |
| `REFRESH MATERIALIZED VIEW` | `ACCESS EXCLUSIVE` on the view | query duration | `high` |
| `REFRESH MATERIALIZED VIEW CONCURRENTLY` | `EXCLUSIVE` | query duration | `medium` |

**[DECIDED]** (maturation round 2, UXT-5 N8, 2026-12-06) The severity of a
metadata-only `ADD COLUMN` stays `high`: PostgreSQL takes `ACCESS EXCLUSIVE`
for every `ADD COLUMN` variant (16 to 18), and while that lock waits behind
an open transaction every later reader and writer of the table queues behind
it, so a production plan with it keeps the `migration.lock-risk` approval
(lowering a requirement is an owner decision, D-20). What changed is the
explanation: the plan carries `facts.lockDetail` (the migration, the
statement, the lock mode, the relation, and what the duration depends on:
`brief`, `scan`, `rewrite`, `query`) for the strongest lock mode with the plan's
severity, and the rule's message names it, for example "Lock severity high:
statement 1 of 01J… takes ACCESS EXCLUSIVE on public.customers (brief: a
catalog change, no rewrite or scan). Even a brief ACCESS EXCLUSIVE lock waits
behind open transactions and blocks every read and write of the table while
it waits, up to the bundle's lockTimeout." A plan made before reads "Lock
severity high." as before.

**[DECIDED]** (maturation round 2, UXT-1 N-07, 2026-12-06) The plan summary
carries `strongestLock` beside the counted `lockSeverity`: the strongest lock
any statement takes (migration, statement, mode, severity, relation) and
`onNewTable` when it is on a table the same transactional bundle created. A
plan whose only strong lock is a `SHARE` from an index on its own new table
reads `lockSeverity: none` with `strongestLock` `SHARE`, `high`,
`onNewTable: true`; the same `CREATE INDEX` on an existing table counts
(`high`).

**[DECIDED]** (maturation F-12, 2026-12-05) A lock on a table that a statement
of the **same transactional bundle** created at or before it does not count
towards the bundle's lock severity (and so not towards the plan's
`facts.lockSeverity` and rule `migration.lock-risk`): until `COMMIT` the new
table is invisible to every other session, so its locks wait for nobody.
Only an **unconditional** `CREATE TABLE` proves a new table (it fails when
the table exists); `CREATE TABLE IF NOT EXISTS` and a create inside a
conditional construct never do, so every later lock on that name counts and
the size-gated rules treat the table as one of unknown size (review REV-MIG
P1-1, tested on PostgreSQL 16, 17 and 18).
A **temporary** table (`CREATE TEMP`/`TEMPORARY`/`LOCAL TEMP TABLE`, `CREATE
TEMP TABLE … AS`, or a table created in a `pg_temp` schema) is never a
created persistent table: the analysis records it as an object in `pg_temp`
with no expectation (it is gone after the session; before, it wrongly
expected `<search path>.<name>` to exist), it needs no `GRANT` and no
`verify.sql` coverage, and an unqualified name of it never makes locks on
the persistent table of that name "new" (review REV-MIG round 2, P1-1b;
tested on PostgreSQL 16, 17 and 18). Temporary tables stay allowed in
bundles (data backfills, legacy replays use them).
Newness is tracked **statement by statement** (review REV-MIG round 3,
R3-1): a name is new from its unconditional `CREATE TABLE` on, and stops
being new after a `DROP` of it, after it is renamed or moved away (`RENAME
TO`, `SET SCHEMA`), when an existing table is renamed or moved onto it, and
after any procedural statement (a `DO` block or function call can rename or
move what the analysis cannot see). Renaming the new table carries its
newness to the new name. The size-gated rules use the same walk.
`ALTER TABLE … SET SCHEMA` is recorded with its `ACCESS EXCLUSIVE` lock
(R3-2). **[DECIDED]** (review REV-MIG round 4, R4-1) The partition of
`ATTACH PARTITION` is recorded with its own `ACCESS EXCLUSIVE` lock and
validation scan, and the partition of `DETACH PARTITION` with its lock
(`ACCESS EXCLUSIVE`, with `CONCURRENTLY` too: corrected 2026-12-23), so a parent created in the
bundle cannot hide the lock on a live table it attaches; a default
partition, which is locked and scanned too, is known from the live catalog only.
A bundle whose `execution.searchPath` names `pg_temp` (or
`pg_temp_N`) is refused by the fixed rule `search_path_temporary_schema`:
unqualified creates would make session-private tables and resolution would
depend on the session (a quoted `"PG_TEMP"` is an ordinary schema). The
statement keeps its lock in the analysis, marked `lock.onNewTable: true`. A
table created by an **earlier** bundle of the same plan counts in full (that
bundle committed; other sessions see it), and so does every lock of a
non-transactional bundle. The table a
`REFERENCES` clause of the new table names is an existing one: its lock counts.
| `GRANT`/`REVOKE` | none on data (catalog) | brief | `none` |
| `CREATE TABLE` (without the clauses above), `CREATE FUNCTION`, `CREATE VIEW` | none on existing relations (for views: `ACCESS SHARE` on referenced) | brief | `none` |

**[DECIDED]** (2026-12-23) **Several commands of one `ALTER TABLE`** share one
lock: the strongest mode, the longest duration and the highest severity any of
them has.

**[DECIDED]** (2026-12-23) **Tables a statement does not name.** With the live
catalog (`relationLinks`: foreign keys, partitions, inheritance, views) the analysis adds
them to the statement's lock objects: both sides of a foreign key that is
dropped (with its table, column, constraint or, with `CASCADE`, its key) or
rebuilt (`ALTER COLUMN TYPE`), the tables a `TRUNCATE … CASCADE` empties, the
parent and the default partition when a partition is created, attached,
detached (also `CONCURRENTLY`) or dropped, with the tables on both sides of the
partitioned table's foreign keys. One table is one lock, the strongest. A statement adds at most
100 tables by name and counts the rest. `CREATE OR REPLACE VIEW` counts only
when the view can be there. Tables no link names are told in words ("tables and
views that depend on public.f"); a name with a dot, a quote or a space is quoted.
Offline the linked tables are not known. Their severity then does not count,
and a replaced view always does.

Limits: a partitioned or inherited table stands for its children, a table for
its own sequences. A plan that resumes a stopped migration names only the tables
of its statements. A replaced view without a schema counts when any schema of the
search path has it. Links are the target's before the plan: one that an earlier
bundle or statement of it creates or renames is not known. With more than 50,000 foreign
keys, partitions or views the links are not used, as offline. On PostgreSQL 18 a
`NOT ENFORCED` foreign key is told like an enforced one. The locks of a `DO`
block or a called function are not derivable (its class is `unknown`).
[OBSERVED] `second-table-locks.int.test.ts` runs 98 statements on
PostgreSQL 16, 17 and 18 and compares `pg_locks` with the analysis.

**Size threshold**: a table counts as "non-trivial" when its heap is larger than
64 MiB or `reltuples` exceeds 1 million (project-configurable). Below that,
scan- and rewrite-bound statements are downgraded one severity level, because the
operation completes in well under a typical `lock_timeout`. Sizes come from the
target at plan time and are shown in the plan; if statistics are missing
(`reltuples = -1`), the size is `unknown` and the severity is not downgraded.

A partitioned table is as large as its partitions together; before 2026-12-23 it
counted as empty, so none of the size-gated rules named it.

**[DECIDED]** (2026-12-23) **Work on existing rows** (`rowWork` of a migration's
analysis): one entry for every table whose rows a statement goes through.

| `work` | Statements | `extraBytes` |
|---|---|---|
| `read` | validated constraints, `VALIDATE`, `SET NOT NULL` that nothing proves, a default partition, an attached one | 0; for an attached table not known, it gets the indexes it lacks |
| `index` | `CREATE INDEX`, keys, `REINDEX` | not known: nothing measured says how large the index will be |
| `rewrite` | what the table above calls a full rewrite, `REFRESH MATERIALIZED VIEW` | table and indexes once more, until `COMMIT`; not known for a refresh, nor when the statement also builds an index |
| `possible_rewrite` | `ALTER COLUMN TYPE`, `SET EXPRESSION`: only the column as it is tells | the same, if it happens |
| `change` | `UPDATE`, `DELETE`, `MERGE`: how many rows depends on the condition | not known |

`bytes` is the table's size when the plan was made, `rows` the planner's estimate.
`blocks` says who waits meanwhile, with the locks earlier statements of the same
transaction hold: a `VALIDATE CONSTRAINT` lets everybody work, but after an
`ADD CONSTRAINT … NOT VALID` in the same transaction everybody waits; a lock on a
partitioned table counts for its partitions, and theirs for it, and tables that
inherit from another one likewise. A table keeps its
size, its locks and its proofs when an earlier statement of the plan renames it, and
brings its rows along when it becomes a partition or an heir. After code, a `REINDEX` or a change of an index, whose
locks nothing here places, `blocks` is `unknown`. The size of a table has that of the
tables that inherit from it in it, except for an index, which they do not get. A new table
of the bundle is not in the list. Limits: the write-ahead log needs space too, a
foreign key that is not valid counts like a valid one when a column's type
changes, and what a `DO` block, a function or a query reads is not derivable, the rows that a
`WITH` query, `ON CONFLICT` or a cascading foreign key changes are not listed, `SET ACCESS
METHOD` of a partitioned table counts like a rewrite although it changes only the
catalog.
Whether the disk has the space is not checked. [OBSERVED]
`row-work.int.test.ts` runs 55 statements on PostgreSQL 16, 17 and 18 and
compares new files of tables and indexes and the rows their scans returned with
the analysis, and 49 sequences of statements where an earlier one decides what the
last one does, with the locks it holds.

**[DECIDED]** No duration guarantees. The plan may show "rewrites ~1.2 GB" as an
input for human judgement; it never says "takes 40 s".
What it does show is a measured time (2026-12-23): a production plan carries
`evidenceRun`, how long the same bundle took on the evidence target (waiting for
locks and the checks before `COMMIT` included) beside the size of its tables
there today, so a person can compare the two sizes. It is absent for a bundle
that is not transactional, which records no time.

**Lock-queue note.** Even a `high` statement that holds its lock for
milliseconds can stall the application if it waits behind a long-running query,
because every later query queues behind it. This is why every statement runs with
`lock_timeout` ([`planning-and-apply.md` §6](./planning-and-apply.md#6-lock-queue-safety))
and why the plan shows, for prod tier, the currently longest-running queries on
the affected tables (from `pg_stat_activity`, redacted) as context.

## 4. Destructive operations and dependent objects

For `DROP … CASCADE`, `DROP COLUMN`, `DROP TABLE`, `DROP FUNCTION`, `DROP TYPE`,
the analyzer lists dependent objects from `pg_depend` (views, policies,
constraints, triggers, default expressions) and row estimates for dropped
tables. The plan shows "this also removes: …". A `CASCADE` whose dependent set
is not empty is flagged `destructive` even if the primary object is empty.

## 5. Rollback availability

The analysis records `rollback.available` (a `down.sql` exists) and the author's
declared `rollback.safety` (`safe`, `lossy`, `unsafe`). The engine adds an
observation: a `down.sql` paired with a `destructive` or `data_rewrite` `up.sql`
is at best `lossy`; the plan shows the lower of declared and observed. See
[`failure-and-recovery.md`](./failure-and-recovery.md#3-downsql).

## 6. Linter

**[DECIDED]** The linter runs in the CLI (local, pre-commit, CI) and at planning.
Each rule has an id, a level (`error`, `warn`, `info`), a message, and a
`blocking` flag. A rule's level can be configured per project
(`exponetdb.project.yaml`, `lintProfile` + overrides); a lowered level for a
prod-tier project is recorded and shown in plans. Not every warning is a
blocker.

| Rule | Default | Blocking (prod tier) | What it catches |
|---|---|---|---|
| `missing_verify_sql` | error | yes | no runtime checks |
| `missing_description` | error | yes | |
| `compatibility_understated` | error | yes | declared class weaker than observed |
| `nontransactional_statement_in_transactional` | error | yes | `CONCURRENTLY`, `VACUUM` etc. with `transactional: true` |
| `needless_nontransactional` | error | yes | `transactional: false` without a statement that needs it |
| `forbidden_statement` | error | yes | transaction control, roles, `ALTER SYSTEM`, psql meta-commands, `exponetdb` schema; **[DECIDED]** (VC-146) calls of `pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`, `pg_stat_file`, the other `pg_ls_*` and `pg_file_*` functions, `lo_import` and `lo_export` (found lexically, also inside `DO` and function bodies and in Unicode-escaped names; a comment, a string or a longer name does not count) and functions in any language but `sql`, `plpgsql`, `plperl`, `pltcl` and `plv8` (`CREATE FUNCTION`, `DO`), refused at plan time and audited. This is a guard for honest authors: a string handed to `EXECUTE`, `EXECUTE format(…)` and a third level of bodies are not scanned, and the barrier remains the migrator role's missing privileges, not left to the migrator role's missing privileges |
| `search_path_temporary_schema` | error | yes (fixed) | `execution.searchPath` names `pg_temp`/`pg_temp_N` (REV-MIG round 3) |
| `unknown_dependency` / `dependency_cycle` | error | yes | DAG errors |
| `parallel_object_overlap` | warn | yes | two unordered migrations touch the same object; not when both are applied on the evidence target, whose order the plan follows (round 2, UXT-5 N4, [dependency-graph.md §5](./dependency-graph.md#5-target-specific-state)) |
| `create_index_without_concurrently` | warn | no (yes above size threshold) | blocking index build on a non-trivial table; for a partitioned one the way is `ON ONLY`, then each partition |
| `unsafe_not_null` | warn | yes above size threshold | `SET NOT NULL` without a validated proving CHECK; **[DECIDED]** (VC-030) a validated `CHECK (column IS NOT NULL)` counts when the target already has it (read from the catalog at plan time) or an earlier statement of the same request added it valid, or added it `NOT VALID` and validated it (and no statement dropped it since); the recipe is three bundles (add `NOT VALID`, `VALIDATE`, `SET NOT NULL`), because `lock_held_across_slow_statement` names the single-bundle form |
| `add_constraint_without_not_valid` | warn | yes above size threshold | validated constraint added to a non-trivial table, also beside a new column (only when the size is known); a key gets the way with `CREATE UNIQUE INDEX CONCURRENTLY` and `USING INDEX`, on a partitioned table partition by partition; a foreign key on a partitioned table does not block once every partition has the same one, validated, and nothing before it in the plan changed one, because the way for it ends with this statement |
| `unique_needs_distinct_rows` | info | no | a unique index or key on a table that is there fails when two rows have the same values |
| `volatile_default_rewrite` | warn | yes above size threshold | a domain with a constraint counts too, with its own way out; after code that can have changed domains a column of a domain, or of a type nobody here knows, counts as a possible rewrite; **[DECIDED]** (verification campaign VC-016/017/028, 2026-11-02) `ADD COLUMN` with `serial`, `smallserial`, `bigserial` or an `IDENTITY` column rewrites the table and is classified so; `DEFAULT now()`, `statement_timestamp()`, `transaction_timestamp()` and `current_timestamp` are STABLE and do not (an unknown function still counts as volatile: there is no per-function `provolatile` read yet) |
| `lock_held_across_slow_statement` | warn | yes above size threshold | **[DECIDED]** (VC-032) an `ACCESS EXCLUSIVE` or `SHARE ROW EXCLUSIVE` lock (from `LOCK TABLE` also `SHARE` or `EXCLUSIVE`) taken by one statement of a transactional bundle is held until `COMMIT`; a later backfill, validation or index build on the same table lengthens it. Split the bundle |
| `type_change_rewrite` | warn | yes above size threshold | |
| `drop_without_expand_contract` | warn | no | `DROP COLUMN` in the same migration that stops using it, or without a prior deprecation migration |
| `rename_in_place` | warn | no | rename breaks running code; prefer add+copy+drop |
| `security_definer_without_search_path` | error | yes | `SECURITY DEFINER` function without `SET search_path` |
| `function_search_path_mutable` | warn | no | functions without pinned `search_path` |
| `table_without_rls` | per project invariant | per project | new table in a schema where the project requires RLS |
| `table_without_grant` | warn | per project | new table without an explicit `GRANT` (REOSA's rule since 0172) |
| `policy_always_true` | warn | no | `USING (true)` on non-SELECT policies |
| `conditional_ddl` | warn | no | `DO` blocks branching on `pg_roles`, `to_regclass`, catalog lookups (makes environments diverge) |
| `enum_value_used_in_same_tx` | error | yes | `ADD VALUE` followed by use of the value in the same transaction |
| `cic_on_partitioned_table` | error | yes | unsupported by PostgreSQL |
| `long_lock_timeout` | warn | no | `lockTimeout` above 60 s |
| `extension_not_declared` | error | yes | uses an extension type/function not listed in `requires.extensions` |
| `verify_statement_without_assertion` | error | yes | verify statement without an `ok` column (refused by admission, see [`verification.md` §4.2](./verification.md#42-admission-plan-time)); the finding carries `code` `MIGRATION_STATEMENT_FORBIDDEN` for a statement form, `VERIFY_CONSTRUCT_UNSUPPORTED` for the output columns |
| `pieces_refused` | error | yes (fixed, every tier) | a data change in pieces that cannot be cut, or whose result would depend on the cutting (§6.1) |
| `pieces_not_built` | error | yes (fixed, every tier) | a data change in pieces that is in order: this version has no engine to run it |
| `pieces_effect` | info | no | what it means for readers, writers and other migrations while it runs |
| `pieces_overwrite` | warn | no | it writes over values instead of filling empty ones |
| `pieces_check_weak` | warn | no | `verify.sql` only looks for nulls, so it misses a row that was changed in the old way after its piece |
| `comment_only_change` | info | no | source digest changed, checksum did not |
| `renamed_applied_migration` | info | no | slug changed after apply |
| `rewritten_unapplied_migration` | info | no | content changed before any apply |

**[OBSERVED]** Several rules restate REOSA's own written rules that are today
enforced by reading SQL (`.claude/rules/migrations.md`,
`.claude/rules/portability.md`): explicit grants per table, no reliance on
provider default privileges, idempotency guards, no `auth.uid()`. Project-level
custom rules (for example "no reference to schema `auth`") are expressed as
configurable rule parameters (forbidden schemas, forbidden functions), not as
plugin code, in V1.

**[DECIDED]** (Wave 6, implementation in `packages/migrations/src/lint` over
the statement analysis in `packages/postgres/src/parser/migration.ts`):

- **Blocking.** A finding blocks a plan by its rule: `always`; on a
  production or unknown tier (`prod`); on a production tier when the table
  is non-trivial or its size is not known (`prod_large`, fail closed); or
  never. Information never blocks.
- **Level and blocking agree** (**[DECIDED]** maturation F-02,
  2026-12-05, [D-MIG-1](../14-roadmap/maturation/decisions.md)). A finding that
  blocks on the plan's tier is reported with level `error`, and its
  configured level is kept in `escalatedFrom` (for example
  `table_without_grant`: `warn` on staging, `error` with
  `escalatedFrom: warn` on production). A finding with level `warn` or
  `info` never blocks. Every finding also carries `blocksProduction`:
  whether a production plan of the same bundle would refuse it. A staging
  plan therefore already lists what production will refuse, the plan facts
  count it (`productionBlockingFindings`, summary
  `productionBlockingLints`) and rule `migration.lint-errors` passes on
  staging with a message saying so; it does not deny the staging plan
  (staging is where a change is tried). The production plan names the
  blocking rules (`facts.blockingRules`) in the rule's message. For the
  size-gated rules (`prod_large`) a staging plan's `blocksProduction` uses
  the **staging** table size, so it is an estimate; the production plan lints
  again with production's own sizes and decides (decided after review
  REV-MIG P3-1: no false alarm for every index on a small staging table).
- **`table_without_grant`** stays blocking on production (consumers
  require an explicit grant on every new table). A `GRANT` on the table in
  the same bundle, or in a **later bundle of the same request that depends
  on it**, satisfies it (maturation F-03): the table exists without grants
  between the two commits, which denies access rather than widening it. A
  grant in an unordered bundle, in a bundle the table bundle depends on, or
  in a bundle applied in a separate plan does not count. The message names
  the fix (`GRANT … ON <table> TO <application role>;` in up.sql of the same
  bundle). A project may lower a rule
  (`exponetdb.project.yaml` `lint.rules`); a lowered rule blocks only while
  it stays an error, and plans show the lowering. Rules the engine enforces
  are `fixed` and are never lowered: `forbidden_statement`, `parse_error`,
  `nontransactional_statement_in_transactional`, `needless_nontransactional`,
  `enum_value_used_in_same_tx`, `cic_on_partitioned_table`,
  `security_definer_without_search_path`, `verify_statement_without_assertion`,
  `verify_admission`, `pieces_refused`, `pieces_not_built`, the graph rules, `compatibility_understated` and
  `checksum_mismatch`.
- **Profiles.** `strict` uses the levels above; `standard` reports
  `function_search_path_mutable`, `drop_without_expand_contract` and
  `rename_in_place` as information.
- **Rules beyond the table.** `parse_error` (the file does not parse with
  the target major's grammar; position given), `verify_admission` (a
  refused construct in `verify.sql`; the finding carries `code`, `MIGRATION_STATEMENT_FORBIDDEN` for a statement form such as `SELECT … INTO` or a locking clause, `VERIFY_CONSTRUCT_UNSUPPORTED` otherwise), `uncovered_statement` (a statement
  neither derivable nor covered by `-- covers:`: verification can only end
  `partial`, which is no production evidence; blocking on production; the message
  names the statement index, counted from 0), `covers_out_of_range` (warn: a
  `-- covers:` index past the last statement of `up.sql`),
  `compatibility_unknown` (warn: gating uses `unknown`),
  `data_change_unbounded` (`UPDATE`/`DELETE` without `WHERE`),
  `multiple_nontransactional_statements`, `duplicate_migration_id`,
  `unanchored_root`, `checksum_mismatch` (against a ledger), and the project
  denylists `forbidden_schema`, `forbidden_function`.
- **Facts.** Offline (CLI) the linter has no table sizes and only a built-in
  list of common extension objects; findings that need a fact say so
  (`factsUnavailable`). The planner passes live facts read with the observer
  role. A table created in the same bundle counts as new and small.
- **Settings.** Besides `SET` without `LOCAL`, the analyzer refuses
  `SET LOCAL`, `RESET` and a top-level `set_config` of every parameter the
  executor pins (role, session authorization, `search_path`, timeouts,
  parsing and rendering settings, `row_security`, tablespaces), and a
  `set_config` that is not local or names no constant; function bodies are
  text, so the executor additionally checks its pinned settings after every
  statement.

The generic subset of the Supabase reference linter ("splinter") informs the
live-schema advisors more than the migration linter; see
[`../11-ui/supabase-reference-audit.md`](../11-ui/supabase-reference-audit.md#advisors-and-lints).

### 6.1 A data change in pieces

**[DECIDED]** ([ADR-0049](../01-architecture/adr/0049-long-data-changes-in-pieces.md), first piece of work, 2026-12-23)
`up.sql` may hold one prepared statement of the name `exponetdb_pieces`:

```sql
PREPARE exponetdb_pieces (bigint, bigint) AS
UPDATE public.orders
   SET total_cents = round(total * 100)
 WHERE id > $1 AND id <= $2
   AND total_cents IS NULL
   AND total IS NOT NULL;
```

It is analyzed as the `UPDATE` or `DELETE` it holds (class, locks, row work) and counts as a statement that needs
`transactional: false`. The refusals are those of ADR-0049 §2. The ones about the text are found offline too
(`packages/postgres/src/parser/pieces.ts`); the ones about the table are asked of the live catalog at
planning (`packages/postgres/src/piece-table.ts`), and an offline lint says that they are open.

- **Code.** What the statement calls, the checks, generated columns and indexes of the table, and the
  enabled row triggers it sets off (an `UPDATE OF` trigger only when one of its columns is set; also those behind a
  cascading foreign key) are judged like stored code (§2): not proven quiet is refused. So are the defaults of
  columns set to `DEFAULT`.
- **What it reads.** The statement, and quiet code, are refused too when they read a table that the change itself
  changes: its own table, one a foreign key carries it on to, or one its triggers add rows to. A trigger may read what
  triggers that run at the same time as itself add (all before the change, or all at its end): it sees the same however the table is cut.
  A condition such as `NOT EXISTS` on a table whose rows a foreign key deletes along is refused too, although most of them would be
  safe: nothing here can tell. Functions
  and views are followed however far they lead. Which expression sets off a cast, an operator or
  the check of a domain is not followed: one of them that reads such a table is enough.
- **Row security** that holds for the execution role is refused: PostgreSQL would refuse every piece. Row security of a table that is
  only read is not looked at; there the first piece fails and changes nothing.
- **Not refused, only told:** the current time (`now()`), which moves on from piece to piece. **Not noticed:** a trigger that gives
  a row another key (the test in the statement still keeps such a row from being changed twice), or that changes a column a
  foreign key points at, which the statement does not set.
- **The smallest key.** A row with the smallest value of the key's type is looked for at the start of the run only. The plan
  reads as the observer, which has no right to read rows.
- **Time.** The plan counts the fewest pieces from the table statistics and says how long they take with a
  second each and a rest as long. Load, locks and smaller pieces make it longer. It is an estimate, not a measurement (§3).

[OBSERVED] `pieces-plan.int.test.ts` plans more than 50 changes on PostgreSQL 17, at least one for each reason about the table.
