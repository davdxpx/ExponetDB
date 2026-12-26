# Diagnostics and performance

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 4 (read-only diagnostics), Wave 9 (sessions actions, advisors; built in Part B, 2026-10-27, §7) |
| Read before | [`health.md`](./health.md), [`../03-database-model/statement-redaction.md`](../03-database-model/statement-redaction.md), [`../03-database-model/sql-execution-security.md`](../03-database-model/sql-execution-security.md) |

All diagnostics are **engine-authored, read-only SQL** run with the observer
role (C-23). No diagnostic surface accepts SQL from callers.
[`../03-database-model/sql-execution-security.md` §1](../03-database-model/sql-execution-security.md#1-engine-authored-sql-introspection-diagnostics-operator-actions)
covers how these queries are written and reviewed.

## 1. Diagnostic areas

**[DECIDED]** for V1; each row is one adapter query family with a contract.

| Area | Sources | Shown as | Notes |
|---|---|---|---|
| Sessions | `pg_stat_activity` (client backends) | list with conditions from [`health.md` §3](./health.md#3-named-conditions), grouped by role/application | statement text redacted; raw text only for `diagnostics.read_sensitive` in the Web App: **[OBSERVED]** (Wave 8, owner decision S2) a live lookup by digest, secrets removed, audited, never stored ([`statement-redaction.md` §4](../03-database-model/statement-redaction.md#4-raw-text-access)) |
| Locks and blocking | `pg_locks`, `pg_blocking_pids()` | blocking trees (root blocker first), lock mode, relation, wait time | the root blocker is the actionable item |
| Statement statistics | `pg_stat_statements` (deltas every 5 min) | top by total time, mean time, calls, rows, shared blocks read; per-query history | requires the extension (see §2); query text is already normalized by PostgreSQL and is passed through ExponetDB's redaction again |
| Table health | `pg_stat_user_tables`, `pg_class` | dead tuples, last (auto)vacuum/analyze, seq vs idx scans, size | bloat is an **estimate** and labeled as such |
| Index health | `pg_stat_user_indexes`, `pg_index` | unused indexes (since stats reset, with reset time), duplicate/overlapping indexes, invalid indexes | "unused" is only meaningful with a known stats window; shown with it |
| Wraparound | `age(datfrozenxid)`, `age(relfrozenxid)` per table | oldest tables, distance to autovacuum freeze and to the hard limit | |
| I/O | `pg_stat_io` (PG16+), `pg_statio_user_tables` | reads/writes/hits by backend type and context | |
| Checkpoints and WAL | `pg_stat_checkpointer` (PG17+), `pg_stat_bgwriter`, `pg_stat_wal` | requested vs timed checkpoints, WAL volume, full-page images | |
| Replication | `pg_stat_replication`, `pg_replication_slots` | lag (write/flush/replay), slot retained WAL, inactive slots | |
| Sizes | `pg_database_size`, `pg_total_relation_size` | database, schema, top tables/indexes, TOAST | |
| Settings | `pg_settings`, `pg_file_settings` | non-default values, source, `pending_restart`, errors in config files | |
| Connections security | `pg_stat_ssl`, `pg_hba_file_rules` (via agent for agent-managed clusters) | TLS per connection, hba rules | `pg_hba_file_rules` needs elevated rights; read through the node capability |
| Host | node capabilities `disk/memory/cpu.stats`, `log.inspect` | host metrics, redacted log lines | agent-managed clusters only |

PostgreSQL-version differences (for example `pg_stat_checkpointer` only from 17)
are handled inside the adapter; callers see one contract with
`unsupported` for fields a version does not offer (C-34).

**[OBSERVED]** (Wave 9 Part B, `packages/diagnostics/src/table-stats.ts`)
`GET /targets/{id}/table-stats` (`table_stats.list`, MCP `table_stats`)
reads live on the observer path of §6. The tables (`relkind` `r`, `m`;
partitioned parents left out, their leaves listed; ExponetDB's ledger and the
system schemas never) are chosen by the catalog's page count before any size
is computed, so `pg_table_size` and `pg_indexes_size` run for at most `limit`
tables (default 200, at most 1,000); the indexes are those of the chosen
tables, at most four per table, `truncated` when either list was cut.
`xidAge` is the larger of `age(relfrozenxid)` of the table and of its TOAST
table. **Duplicate indexes**: two indexes of one table with the same access
method, key columns (`indkey`), operator classes, collations, per-column
options, expression text and predicate text (`pg_get_expr`); uniqueness does
not count. Of a group the primary key is kept, else a unique index, else the
oldest (lowest oid); every other member names it in `duplicateOf`. **Bloat**
(`estimateMethod: heuristic_page_estimate`): `table bytes × n_dead_tup /
(n_live_tup + n_dead_tup)`, the space dead row versions take until a vacuum;
`null` when nothing was counted. The free space a vacuum leaves is not
measured: the observer reads neither `pg_stats` widths (they need column
privileges) nor `pgstattuple`. `statsSince` is
`pg_stat_database.stats_reset` of the database, else the server start.

## 2. `pg_stat_statements`

- Needs `shared_preload_libraries` (restart) and `CREATE EXTENSION` in each
  database where it should be queried; both are planned node/extension
  operations in Wave 5.
- Sampling stores **deltas** per `(dbid, userid, queryid)` every 5 minutes for
  the top 200 by total time, plus daily aggregates (retention in
  [`../02-control-plane/data-retention.md`](../02-control-plane/data-retention.md)).
- A stats reset (`pg_stat_statements_reset`, server restart) is detected via
  `pg_stat_statements_info.stats_reset` and recorded as a discontinuity, so
  deltas never go negative and charts show the reset.
- Regressions: a query whose mean time over 24 h exceeds its 7-day baseline by
  a configurable factor (default 2×, with a minimum call count) becomes a
  finding linked to the migrations applied in between (from the ledger). This
  connects "what changed" to "what got slower", which neither reference
  product offers.

**[OBSERVED]** (Wave 9 Part B, `packages/diagnostics/src/statements.ts`,
`statement-math.ts`; bundle `statement-statistics`)

- **Sampler.** The worker task `statements.sample` (every 300 s, at most four
  targets at once) samples every active or suspended target with a
  placement, on an identity-checked observer session (statement timeout 5 s,
  lock timeout 1 s, §6). Outcomes: `not_permitted` when the observer lacks
  `pg_read_all_stats` (error code `PERMISSION_DENIED`), `extension_missing`
  when `pg_stat_statements` is not installed in the target's database or not
  loaded (SQLSTATE 55000; `CAPABILITY_UNAVAILABLE`), `failed` with the
  code of anything else (a target that cannot be reached is a failed sample,
  never an empty one), else `ok` with the top 200 statements **of the
  target's database** by `total_exec_time`. Each sample is one Control
  Store transaction (per-target advisory lock): the sample, its reset event,
  the deltas and the new cumulative counters (`statement_latest`).
- **Versions.** The columns are taken from the view's own catalog entry, not
  from the server version, because the installed extension version decides
  them: `toplevel` (1.9+) restricts the read to top-level statements, which
  share the statement key with nested ones; `stats_since` (1.11+, the
  PostgreSQL 17 version, also on 18) says when an entry was (re)created. The
  I/O timing columns renamed in 1.11 (`blk_read_time` → `shared_blk_read_time`)
  are not read: the contract has no field for them. An extension older than
  1.8 is `failed` / `CAPABILITY_UNAVAILABLE`. Proven on PostgreSQL 16, 17
  and 18 (`packages/diagnostics/test/performance.int.test.ts`).
- **Statement key** `sha256:<hex of dbid:userid:queryid>`.
- **Discontinuities** against the previous successful sample: `first`,
  `server_restart` (`pg_postmaster_start_time()` changed), `stats_reset`
  (`pg_stat_statements_info.stats_reset` changed, or `dealloc` went back),
  `entries_deallocated` (`dealloc` grew). A reset or restart has one event in
  `stats_reset_events`; deltas are written only for `none` and
  `entries_deallocated` (the bundle's guard refuses others).
- **Deltas** (`deltaOf`): none without a previous value of the statement,
  none across another `stats_reset` or server start than the previous
  value's, none for an entry whose `stats_since` is newer than the previous
  value (PostgreSQL 17+: it was evicted or reset and added again), none
  when any counter went down, none when the statement did not run, and
  none when the previous value is older than a gap (more than 600 s, two
  periods: a statement that left the top 200 and came back, or samples that
  failed in between, would put the whole difference into one delta stamped
  now; review D-5); never negative. **[ASSUMPTION]** On PostgreSQL 16 an entry evicted and added
  again whose new count already exceeds the old one gives a wrong positive
  delta: 1.10 has no `stats_since`, and the sample with the eviction shows
  only that some entries were deallocated.
- **Texts** go through the redactor (`statement-redaction.md` §2) before
  they are stored (at most 16,384 characters); a statement the redactor
  replaces with a fixed summary (`ALTER/CREATE ROLE … PASSWORD`, user
  mappings, `CREATE/ALTER SERVER … OPTIONS`, secret-like settings,
  `COPY … PROGRAM`) or cannot read is stored as that summary with
  `text_redacted`. The answer's `digest` is the `sha256` of the redacted text,
  the digest the raw statement view looks up.
- **Reads** (`GET /targets/{id}/query-stats`, `query_stats.list`, MCP
  `query_stats`): the deltas of the target's current generation (by their
  sample) whose interval lies in the window, sampled in `(from, to]` and
  measured from `from` or later (`from_at`; default the
  last 24 hours, at most 7 days, `limit` at most 500), summed per statement
  and ordered by `total_time`, `mean_time`, `calls` or `io` (shared blocks
  read); the newest text, query id, database and role of each; `source:
  sampled`, never a live read. People see 2,000 characters of a text, MCP
  callers 500. `sampling` names the state of the latest sample (`active`,
  `extension_missing`, `not_permitted`, `failing`, `not_sampled_yet`), the
  last successful sample, the last error code, the resets of the window and
  its gaps (intervals over 600 s, two periods, without a successful sample;
  a sample shortly before the window covers its start). A target whose latest
  sample was `extension_missing` is `CAPABILITY_UNAVAILABLE`.
- **Regression** (constants `REGRESSION` in `statement-math.ts`): the mean of
  the window's last 24 hours against the mean of the 7 days before them,
  `regressed` at factor ≥ 2 with at least 50 calls in both windows, else
  `none`, or `insufficient_data`. `migrationsBetween` counts the migrations
  of the target's current generation applied (origin `exponetdb`) inside the
  24-hour window according to the ledger mirror; `null` when the mirror never
  observed the target's ledger (`ledger_state`). A time coincidence, never a
  cause. Once an hour per target (the first successful sample of each UTC
  hour) the sampler opens or counts one finding per regressed statement
  (`observation.subject_findings`, kind `statements`, code
  `statement_regression`, deduplicated by statement key) and resolves it as
  `cleared` when the statement is no longer regressed or has not run.
- **Maintenance.** `statements.partitions` (every 6 h, also at the start of
  each sampling round) keeps the delta partitions of today and the next two
  days and drops those older than the retention (30 days, 7 to 90);
  `statements.rollup` (daily) recomputes the daily aggregates of the last
  three finished UTC days from the deltas (idempotent upserts).
  The task every 6 h, not the sampling round, also removes the daily aggregates older than 400
  days through `observation.prune_statement_daily`: steps of
  2,000 rows, each a transaction of its own, at most 50 steps a run. The
  database refuses to delete a day of the last 90 days, to move a row to
  another day and to truncate the table; neither the worker nor serve may
  delete from the table itself. **[OBSERVED]** (2026-12-23,
  PostgreSQL 17 in a container, 700,000 rows with 300,000 expired) three runs
  removed them in about 0.6 s each; writes to the same table meanwhile took
  at most 6 ms, and a run with nothing to remove 4 ms.

### 2.1 The history of one statement

**[OBSERVED]** (2026-12-23, `packages/diagnostics/src/statement-history.ts`)
`GET /targets/{id}/query-stats/{pgQueryId}/history` (action `query_stats.list`),
`exponetdb diagnose query-history` and the page behind "Show history" of a
statement in the Web App show one statement over time. No MCP tool.

- **Which statement.** The `queryid` of the statement list, a stable name
  within one database and major version. The same text run by several roles is
  one statement; `role` narrows it to one. Calls of up to 200 roles are
  added up, the most recent first; `rolesTruncated` says when there are more.
  Only the deltas know the role: 30 days after its last call (the default
  retention), or behind 200 more recent roles, `role` answers `NOT_FOUND`, while the statement without `role`
  still has its daily history. The text shown is the newest one stored,
  redacted as everywhere.
- **Where the numbers come from.** `24h` (15 minutes per point) and `7d` (2
  hours) add up the five-minute deltas. `30d` and `1y` (one UTC day per point)
  read the daily aggregates, and today and the two days before from the deltas,
  because the rollup may not have written them; each day is counted from one of
  the two. The daily aggregates hold no block counts, so those are `null`.
- **A missing value is not a zero.** `no_sample`: no successful sample in the
  interval. `not_recorded`: there was one, and it holds no value of this
  statement. It did not run, was not among the 200 statements with the most
  total time, or its counters were just reset; what is stored cannot tell which.
  Without any measured point the totals are `null` too. The last point is the
  running interval, so its calls are not complete.
- **Another generation is another database.** Deltas of an earlier generation of
  the target are left out through their sample. Daily aggregates carry no
  generation, so every day up to the last sample of another generation is left
  out, the day of the change included. A statement only an earlier generation
  ran is `NOT_FOUND`.
- **What else happened.** The migrations of the window (at most the 50 newest)
  from the ledger mirror, server restarts and statistics resets (at most 50). The same time
  never proves a cause, and an unobserved ledger is said as such. The names
  need `migrations.read`; without it `migrationsState` is `not_permitted` and
  only the count of the regression verdict remains.
- **Cost.** Only the Control Store is read. Finding the statement reads the
  daily aggregates and three days of deltas of the target (there is no index on
  `queryid`); with 200 statements in every sample and 400 days of aggregates
  that took about 60 ms for one role and up to 1.6 s for 200 roles.

### 2.2 Proposals for one statement

**[OBSERVED]** (2026-12-23, `packages/diagnostics/src/advice/`)
`GET /targets/{id}/query-stats/{pgQueryId}/advice` (action `query_stats.list`),
`exponetdb diagnose query-advice` and "What could make it faster" on the
statement's page answer with proposals or with the reason why there is none.
No MCP tool.

- **From numbers to a plan.** Each proposal carries its evidence, its price
  (disk, writes, the application), and the way back. Where the change is one
  SQL statement, the page opens it as a draft of the SQL page; from there it is
  a migration like any other: lint, plan, approval, apply, verify. Nothing runs
  by itself, and there is no path that applies a proposal directly.
- **What it reads.** The normalized text is parsed in the Control Plane with the
  parser of the target's major version. The statement is never sent to the
  target, not even to `EXPLAIN`. For at most 12 tables the observer reads
  catalog and statistics views (row and page counts, columns, indexes) with the
  limits of §6. No row is read and no size is measured on disk.
- **The rules.**

| Rule | Proposed when | Change |
|---|---|---|
| `missing_index` | no valid, full btree index starts with the compared columns (equality first, then the sort of a `LIMIT` query or one range; a join column where the join arrives from a table that is narrowed) | `CREATE INDEX CONCURRENTLY` |
| `expression_index` | the condition compares `lower(column)` or `upper(column)` | the same on the expression, behind the columns compared with one value |
| `function_on_column` | another function or cast wraps the column | change in the application |
| `stale_statistics` | more than 20 % of the rows changed since the last analyze | an analyze scale factor of 0.02 for the table; no SQL when autovacuum is off, the table has its own value or the value is as low already |
| `dead_rows` | more than 20 % dead rows | the same for vacuum |
| `pattern_search`, `large_offset`, `many_rows`, `many_calls` | `LIKE`; `OFFSET`; 5,000 rows a call; 100,000 fast calls a day | advice without SQL |

- **When it stays silent.** Under a minute in seven days (`little_time`), under
  100 pages a call (`reads_little`), a table under 1 MB (`small_table`), more
  than a tenth of the rows returned (`reads_most_rows`), an index that fits
  already (`index_exists`) or fits but covers only some rows (`partial_index`), a value
  cast to another type or collation than the column's (`value_converted`).
  Every silence is a note with its reason. Under a minute the target is not
  asked at all.
- **The way back goes by name.** An index name carries a hash of its table and
  key (`orders_status_created_at_desc_3f2a91bc_idx`), so two different proposals
  never share a name and the way back of one never drops the index of another.
- **What it cannot know, and says.** The observer reads no column statistics, so
  how many different values a column has is unknown; a proposal is `possible`
  instead of `likely` when a join, another index, row security, an aggregate,
  a condition the rules cannot read, a part of a larger statement or a `LIMIT`
  without a fitting sort decides, and its text names the gap. Row
  security adds conditions the text does not show (`row_security`). An
  unqualified table name counts only when one schema has it. Whether it helped
  shows the history of the statement (§2.1), not the proposal.

## 3. EXPLAIN

`EXPLAIN` and `EXPLAIN ANALYZE` follow
[`../03-database-model/sql-execution-security.md` §3](../03-database-model/sql-execution-security.md#3-explain).
For statements from `pg_stat_statements`, ExponetDB offers `EXPLAIN (GENERIC_PLAN)`
on PostgreSQL 16+ (planning with parameters, no guessed literals). The plan
visualizer is adapted from the Supabase reference
([`../11-ui/supabase-reference-audit.md`](../11-ui/supabase-reference-audit.md)).

## 4. Advisors

**[DECIDED]** shape; catalog version 2 **[OBSERVED]** (Wave 9 Part B, see below).

An advisor is a rule over introspection and statistics that produces
**findings** (`fnd_`) with severity, subject, evidence, remediation and, where
possible, a **planned fix** (for example a migration draft to add a missing
index on a foreign key). Advisors never change anything themselves.

Initial catalog, informed by the PostgreSQL-generic Supabase splinter lints and
rewritten clean-room per rule (rules in
[`../11-ui/supabase-reference-audit.md` "Advisors and lints"](../11-ui/supabase-reference-audit.md#advisors-and-lints)),
plus ExponetDB-specific rules:

| Group | Examples |
|---|---|
| Security | table in an exposed schema without RLS; RLS enabled without policies (silent empty reads); `SECURITY DEFINER` function without fixed `search_path`; extension in `public`; role with `BYPASSRLS` used by an application; plaintext client connections |
| Performance | unindexed foreign keys; duplicate indexes; unused indexes (with stats window); tables without primary key; multiple permissive policies per role/action |
| Operations | XID age; inactive replication slots; WAL archive failing; settings `pending_restart`; `idle_in_transaction_session_timeout` unset for application roles |
| Change safety | migrations applied outside ExponetDB (drift); unmanaged objects; staging behind production |

Supabase-platform-specific lints (for example about `auth` schema exposure via
PostgREST) are not copied; where a consumer needs them, they become
consumer-specific advisor packs registered for that consumer's targets.

**[OBSERVED]** (Wave 9 Part B, `packages/diagnostics/src/advisors/`) Catalog
version 2 (raised with every rule that is added or changed), written clean-room from the PostgreSQL documentation of the
catalogs it reads (no third-party lint SQL). `POST /targets/{id}/advisor-runs`
(`advisor.run`, MCP `advisors_run`; default categories security and
performance) runs the rules of the requested categories on one observer
session (§6) or from the Control Store; "managed schemas" are the project's
managed scope without ExponetDB's and the system schemas.

| Rule | Category | Level | Facts |
|---|---|---|---|
| `rls_disabled_with_grants` | security | warning | table without RLS where a role other than the owner and not `exponetdb_*` (or `PUBLIC`) holds SELECT, INSERT, UPDATE or DELETE (`aclexplode(relacl)`) |
| `tenant_column_without_rls` | security | info | table without RLS and without the grants of the rule above, with a column (name and type) that policies of at least 3 managed tables with RLS on, and of more than half of all that have it, refer to (`pg_depend`); children, partitions and tables of an extension left out. A proposal: a policy can also refer to a column that does not say whose row it is, so every such column is counted and the first are named (up to five, 256 characters). A table with grants on single columns only is proposed here, as the rule above reads the grants of whole tables. A policy that reaches the column through a function of the whole row or through another table is not seen |
| `rls_enabled_without_policy` | security | info | RLS enabled, no `pg_policy` row |
| `security_definer_without_search_path` | security | warning | `prosecdef` and no `search_path=` in `proconfig`; extension members left out; draft |
| `bypassrls_login_role` | security | warning | `rolcanlogin`, `rolbypassrls`, not a superuser, not `exponetdb_*` |
| `extension_in_public` | security | warning | extension in schema `public` |
| `plaintext_client_connections` | security | warning (info if only loopback) | client backends over TCP without TLS (`pg_stat_ssl`), whole cluster, counted; skipped `not_permitted` without `pg_read_all_stats` |
| `unindexed_foreign_key` | performance | info | no valid, non-partial index whose leading columns are the key's columns (any order); draft |
| `duplicate_index` | performance | warning | the duplicate rule of §1; draft |
| `unused_index` | performance | info | `idx_scan = 0`, valid, not unique, not primary, no constraint uses it, and the statistics count for at least 7 days; draft |
| `table_without_primary_key` | performance | info | ordinary or partitioned table (not a partition) without a primary key; draft |
| `multiple_permissive_policies` | performance | warning | more than one permissive policy for the same table, role (`PUBLIC` included) and command (`ALL` counts for each) |
| `xid_age_high` | operations | warning at 1.5 × `autovacuum_freeze_max_age`, critical at 1.5 billion | `age(datfrozenxid)` of the database, the oldest table as evidence |
| `inactive_replication_slot` | operations | warning | slot without consumer, retained WAL bytes on a primary |
| `wal_archive_failing` | operations | warning | `archive_mode` not off, and `pg_stat_archiver` failed after the last success or archiving stands still ([health.md §3.1](./health.md#31-archiving-that-stands-still)); skipped when it counted no failure and the waiting files cannot be read |
| `settings_pending_restart` | operations | info | `pg_settings.pending_restart` (names only, never values) |
| `drift_open` | change_safety | warning (critical with a critical drift finding) | open drift findings of the target (Control Store) |
| `staging_behind_production` | change_safety | warning | production target only: migrations of its ledger mirror (origin `exponetdb`, not reverted) that the evidence environment's mirror lacks; skipped `error` when either mirror is missing or divergent |

A rule whose read fails is **skipped** with its reason (`timeout` for a
statement timeout, `not_permitted` for a privilege error,
`version_unsupported` for a missing catalog object, `error` otherwise) and
its open findings stay as they are; it is never a pass. `unused_index` before
the statistics count 7 days is recorded as `stats_window_short` in
`advisor_runs.skipped` and answered as `error`, the contract having no closer
reason **[OPEN: contract]**. A run is one Control Store transaction:
`observation.advisor_runs` (who asked, the catalog version, the categories,
the skipped rules), one finding per rule and object
(`observation.subject_findings`, kind `advisor`, code the rule, deduplication
key `rule:object`, `securityRelevant` for the security category, evidence and
draft in `details`), and the open advisor findings of the rules that ran
completely and did not see them again resolved as `cleared`. At most 100
findings per rule and run; a cut rule clears nothing. A target that cannot be
read records a `failed` run with the code and the read's error is answered.
Each run is audited (`advisor.run`: run id, categories, counts; no catalog
text). No rule executes a fix.

**[OBSERVED]** Findings reads: `GET /findings` and
`GET /targets/{id}/findings` list `observation.findings` (drift, health)
and the targets' subject findings (advisor, statements) as one list, newest
first (descending finding id, ULIDs of one generator), with the `kind` and
`code` filters; `GET /findings/summary` (`finding.summary`) counts the open
ones over the targets the caller may read, by severity, kind and the 50 most
frequent codes; `GET /clusters/{id}/findings` (`cluster.finding.list`,
`backups.read`) lists the subject findings of a cluster. The fleet overview
and a target's `openFindingCount` count both tables.

## 5. Actions from diagnostics

| Action | Class | Notes |
|---|---|---|
| Cancel a query (`pg_cancel_backend`) | `low` (nonprod and prod), inline plan with precondition token (`pid`, `backend_start`, `query_start`) | preferred over terminate |
| Terminate a session | `standard` (nonprod) / `high` (prod, agents need approval) | binding `pid + backend_start`; the precondition re-checks the condition in the same statement that terminates (closing the gap REOSA's audit found) |
| Run `ANALYZE` on a table | `standard` | |
| Create a missing index | not a diagnostic action: becomes a **migration draft** (`CREATE INDEX CONCURRENTLY` bundle) | keeps schema changes in the ledger |
| Reset statistics | `standard`, recorded as a discontinuity | |

Replication and backup sessions are never terminable (policy
`connections.replication-protect`).

**[OBSERVED]** (Wave 9 Part B, `packages/diagnostics/src/connections.ts`,
`packages/postgres/src/session-conditions.ts`)

- `POST /targets/{t}/sessions/{pid}/cancel` (`connections.cancel`, an
  inline `low` plan) and `POST /targets/{t}/sessions/{pid}/terminate`
  (`connections.terminate.plan`, a stored plan of kind
  `connections.terminate`, `standard` on nonprod and `high` on prod, applied
  through `plan.apply`), both with `connections.operate` at the target's tier.
  REST only; no MCP tool offers them.
- **Planning** (serve, observer) reads the session by pid: backend type,
  role, application name, state, `backend_start`, `query_start` (UTC,
  milliseconds, the form the session list shows), whether it is in the
  target's database, the conditions and why it is protected. The plan binds
  target id and generation, pid and `backend_start`, for a cancel the
  `query_start`, for a terminate the condition; the session facts go into
  the content for the policy.
- **Protected sessions** (one SQL expression for planning, policy and the
  signaling statement): not a client backend (walsenders, autovacuum,
  background workers), `exponetdb_*` roles or `exponetdb/…` application
  names, superuser sessions (the login role is a superuser or a member of
  one, directly or through other roles, so `SET ROLE` would make it one:
  `pg_stat_activity` shows the login role only), backup tools by
  application name (pgBackRest, pg_basebackup, pg_dump, pg_dumpall,
  pg_restore, pg_probackup, barman, wal-g, pg_receivewal). **[DECIDED]**
  (review D-4, 2026-10-27) The application-name match is best effort: a
  backup tool that does not set its name is not recognized, and a client
  that names itself like one is protected. Policy: `connections.replication-protect` (deny,
  break-glass) for non-client and backup sessions,
  `connections.no-superuser-terminate` (deny, not overridable) for
  superuser and ExponetDB sessions; `connections.prod-terminate-approval`
  (require one approval) for a production termination planned by an agent
  (anything but a person through the Web App or the first-party CLI; an
  unknown tier counts as production). A denied cancel is `POLICY_DENIED`; a
  denied termination plan is stored as `denied`.
- **Who signals.** Only `exponetdb_operator` holds `pg_signal_backend`; the
  worker opens it with the identity marker checked (C-27). A cluster without
  an active operator credential cannot be signaled: planning is refused with
  `TARGET_CREDENTIAL_INVALID` (fail closed), and so is an execution whose
  credential went away.
- **Bindings** are read again at acceptance and before the worker starts:
  another backend at the pid (`session`), another query or no longer active
  (`query`, cancel), the condition no longer holds (`condition`, terminate),
  protected now (`session`) are `PLAN_STALE`.
- **Execution** is one statement that re-checks pid, `backend_start`, the
  database, client backend and not protected, and the query start and
  `state = active` (cancel) or the condition (terminate) in its `WHERE`, and
  calls `pg_cancel_backend` / `pg_terminate_backend` only on a row it found.
  A signaled row is `applied`; no row is `not_applied` with `PLAN_STALE` and
  `outcome: not_matched` (gone, pid reused, another query, condition gone),
  never a success. The signal has a deadline: the worker reads the target's
  clock, then asks whether its lease lasts at least 10 more seconds (else
  nothing is sent: `not_applied` with `CONTROL_PLANE_DEGRADED` and
  `outcome: lease_short`), and the statement signals only when it starts
  within 5 seconds of that clock (it runs for at most 5 more). A statement
  that arrives later ends nothing: `not_applied` with `TARGET_UNAVAILABLE`
  and `outcome: too_late`. A privilege error is `PERMISSION_DENIED`; an error during
  the statement is an unknown outcome. The kind audits `connections.cancel`
  / `connections.terminate` with pid, backend start, condition and outcome.
- **Conditions** of a termination, as in the contract: `stalled` (the
  `stalled_sessions` predicate of health.md §3, the same function),
  `idle_in_transaction` (state age ≥ 60 s), `long_running` (active, query
  age ≥ 300 s), `any`.
- **Verification** reads the session for up to 3 seconds: a cancel passed
  when the backend no longer runs that query (gone, not active, or another
  `query_start`), a termination when the backend with that pid and start is
  gone; still there is `failed`, unreadable is `error`. After a lost worker,
  reconciliation goes by the step `signal`, which the transaction of the lease
  check records as started and the worker as finished with its outcome. Finished
  as sent is `applied` (verification then reads the session). Started without a
  known outcome is `unknown`: a session that still lives may have the signal and
  not have acted on it yet. Not started, or finished as not sent, is
  `not_applied` when nothing changed and `unknown` otherwise (the change cannot
  be attributed).

## 6. Performance of ExponetDB's own diagnostics

**[OBSERVED]** (Wave 9 Part B, `packages/diagnostics/src/live.ts`) The
statement sampler, the table statistics, the advisors and the session reads
of cancel and terminate open an identity-checked observer session and set
`statement_timeout = 5000ms` and `lock_timeout = 1000ms` on it before any
read; the operator session of a signal gets the same limits.

- Diagnostic queries carry `statement_timeout` (default 5 s) and
  `lock_timeout` 1 s, run on the diagnostic connection, and avoid functions that
  take heavy locks.
- Expensive collections (bloat estimates, index duplication, sizes of all
  relations) run at most hourly and on demand with rate limits.
- Every collection records its own duration. A collection whose whole run
  repeatedly takes 2.5 s or longer (30 s for a schema snapshot) is marked as slow by the read of §9 and makes
  its verdict `noticeable`. **[PLANNED]** It opens no finding by itself: the
  kinds of `observation.subject_findings` do not include it, so that needs a new
  bundle.

## 7. The history of activity and growth

**[OBSERVED]** (2026-12-23, `packages/diagnostics/src/history/`, Control Store
bundle `database-history`) Sessions, locks, sizes and vacuum runs are live
values: PostgreSQL forgets them. Two samplers keep them, so that "since when"
has an answer. Both read as the observer on the path of §6 (identity marker
first, 5 s statement and 1 s lock timeout), need `pg_read_all_stats`, and never
read a statement text or a row of a table. An attempt that fails is recorded
with its code, never as zeros. Nothing is changed on the target and nothing
starts by itself from what they find.

REST, CLI and Web App only; there is no MCP tool. The histories read only the
Control Store, never the target. `sampling.state` says whether the newest value
can be trusted: `active`, `not_sampled_yet`, `not_permitted` (the observer lacks
`pg_read_all_stats`), `failing` (with the code) or `stopped` (no attempt for
three periods).

### 7.1 Connections and locks

`GET /targets/{id}/activity-history?range` (`24h`, `7d`, `30d`, `90d`; action
`session.list`), `exponetdb diagnose activity-history`, page
`…/performance/activity`. The worker task `activity.sample` takes one sample
every five minutes:

- of the target's database: client connections, those running a statement, idle
  in a transaction and waiting for a lock, the age of the longest open
  transaction and of the longest lock wait, the deadlock counter;
- of the whole server: client connections and `max_connections`;
- per application name and role: the same four counts for at most the 20 largest
  groups. ExponetDB's own connections count as the application `exponetdb`. A
  name is what the client calls itself: untrusted text.

A sample sees **one instant**. A lock wait that begins and ends between two
samples is not in it, so "no wait seen" is not "nobody waited". Deadlocks are
the exception: PostgreSQL counts them, and the history adds the differences of
two samples with the same start of the statistics (§7.2); without such a pair the
number is `null`. A point without a successful sample is `no_sample` with
`null`, never `0`.

### 7.2 Growth of tables and indexes

`GET /targets/{id}/storage-history?range` and
`GET /targets/{id}/storage-history/table?schema&table&range` (`30d`, `90d`, `1y`;
action `table_stats.list`), `exponetdb diagnose storage-history` and
`table-history`, page `…/performance/growth`. The worker task `storage.sample`
measures every six hours, one row per relation and UTC day, the newest sample
of the day:

- the size of the database;
- the 200 largest tables by the catalog's page count (as `table-stats` chooses
  them): size, size of their indexes, estimated live and dead rows, vacuum,
  autovacuum and autoanalyze runs, scans, the last vacuum;
- the 400 largest indexes of those tables: size, scans, and whether the index
  enforces a rule (unique, primary key, exclusion).

`measuredTruncated` says that the database has more than is measured. Counters
become runs per day only between two measured days with the same start of the
statistics; else they are `null`.

**Unused is a statement about this server and a time.** Per index `use` says
`read`, `unread` or `not_known`, and `unusedSince` the first day from which the
scan counter did not move, without a break until the last measured day; it is
followed back for up to a year, whatever range is shown. A run
ends where counting began again: at a reset of the statistics, a crash of the
server (PostgreSQL empties the counters and says so only in
`pg_stat_bgwriter.stats_reset`), or another object id behind the same name (the
index was dropped and created again). `REINDEX CONCURRENTLY` keeps the counter
but gives a new object id as well, which cannot be told apart, so an index
rebuilt more often than every 28 days never counts as unused. Right after such
an end, or after one measured day, the use is `not_known`, never "read". A clean
restart keeps the counters.

`unusedIndexes` counts those nobody read for 28 days, all of them and not only
the 50 listed, the same for every range, and is `null` while no index was counted
for that long; a shorter silence is shown as "not read since" without a warning,
because a report may run once a month. A standby counts its own scans. An index
that enforces a rule is needed without a single scan and is never counted as
unused. A table or index that the latest sample did not measure (`current` is
false) was dropped or is no longer among the largest: it is shown as last
measured on its `lastDay`, not as unused. Proposals for unused indexes stay with the advisors (§4), which name
the evidence and the way back.

### 7.3 What it costs

Measured on 2026-12-23 on a PostgreSQL 17 container with synthetic data; a real
server differs.

| | `activity.sample` | `storage.sample` |
|---|---|---|
| Period | 5 minutes | 6 hours |
| On the target, per sample | one connection, 6 short statements of the checks, 1 of the sample (2 while a session waits for a lock) | one connection, 6 short statements of the checks, 3 of the sample |
| Per minute on the target | 0.2 connections, 1.4 to 1.6 statements | 0.003 connections, 0.03 statements |
| Time per sample, connecting included | about 30 ms | 70 to 100 ms with 1,000 tables |
| Rows per target and day in the Control Store | 288 | 4, and one per measured relation: at most 600 |
| Kept | 90 days | 400 days |
| Control Store at full retention, per target | about 21 MB (12 applications) | about 102 MB with 600 relations |

`pg_locks` is read only when a session waits for a lock. Sizes are read from the
files of the chosen relations and take a short `ACCESS SHARE` lock; a table that
is locked exclusively for longer than a second makes that sample fail instead of
waiting. Every sample stores its own `duration_ms`.

**Old rows end.** All three tables are partitioned (activity by day, storage by
month). The worker task `history.partitions` creates partitions ahead and drops
the expired ones every six hours; no row is deleted one by one. When a long read
of the Control Store holds a drop back, that task fails with its reason and runs
again, and sampling goes on. A monthly partition goes when
its last day is past the retention, so storage rows live up to a month longer.

Reading a history took 0.1 to 0.6 s for `24h` to `90d` of activity, and about
1.1 s for the growth page with a full year of 600 relations, whatever the range.

## 8. Limits per role

**[OBSERVED]** (2026-12-23, `packages/diagnostics/src/role-limits.ts`)
`GET /targets/{id}/role-limits` (action `pg_role.list`), `exponetdb diagnose
role-limits`, page `…/performance/roles`. One application that opens too many
connections can keep every other one out of the server; a limit per role
prevents that. The read shows, for each role that can log in (at most 500):

- its connection limit, and its connections now over all databases of the
  server and to this one;
- the most connections one sample of the last 28 days saw (§7.1), and when;
- the five time limits as they are stored for the role, the database or all
  roles, and where. The observer sets its own time limits when it connects, so
  a value of the server configuration is not visible to it and is not claimed.
  No other setting of a role is read, because it could hold a secret.

**What becomes a proposal.** Every role carries a verdict; without a proposal
it says why.

| Verdict | Meaning |
|---|---|
| `set_limit` | no limit yet; proposed is twice the most seen, at least five more, rounded up to a multiple of five |
| `raise_limit` | 80 percent of the limit or more is used; this needs no history |
| `limit_nearly_used` | the same, but the server has no room for twice the use |
| `limit_fits` | less than 80 percent of the limit was seen, with the history the next rows ask for |
| `not_enough_samples` | the role was first seen less than 7 days ago, or the last 7 days have fewer than 1,008 samples (half) |
| `applications_truncated` | a sample did not list every application, so the most seen could be too low |
| `used_elsewhere` | the role is also connected to another database: PostgreSQL counts all of them, the samples only this one. Only this moment is looked at: a job that uses another database at night is not seen, and the page says so |
| `never_seen` | not connected in any sample |
| `close_to_server_limit` | the proposal would not be below what the server allows in all |
| `superuser`, `own_role`, `replication`, `login_blocked` | no limit is proposed: it does not apply, belongs to ExponetDB, could stop a standby, or is 0 on purpose |

A limit of five minutes for `idle_in_transaction_session_timeout` is proposed
when at least two samples saw the role idle in a transaction that was open for
five minutes or more, and nothing is stored that decides it. A sample keeps the
age of the longest transaction and not whose it was, so a sample counts only
where nobody else can be meant: no statement was running, and every session idle
in a transaction was the role's. On a database that is never quiet such
transactions are therefore missed; the page Connections shows them live.

**A sample sees one instant every five minutes.** A short peak between two
samples is not in the numbers. That is why the proposal leaves twice the room.

**What it costs.** Above its limit PostgreSQL refuses new connections of the
role; open ones stay. The limit does not hold for superusers. A session over the
time limit is ended and its transaction undone; the setting holds for new
sessions, in every database. A value stored for the role in one database wins
over it there; the page then offers no change of it.

**The way to a change.** Nothing here changes a role.

- With a node agent, a proposal becomes a plan of the kind
  `postgres.roles.apply` (`alter_role`, `set_role_setting`,
  `reset_role_setting`), from the page or with `exponetdb node postgres
  role-limits <node> --cluster … --role … --connection-limit …
  --idle-in-transaction …`. The plan is bound to an inspection of the roles that
  is at most ten minutes old, so both read the roles first. Policy and approval
  are those of every role change.
- Without one, ExponetDB cannot change roles
  ([`registry.md` §4](../02-control-plane/registry.md#45-adopting-an-external-cluster-by-the-node-agent)): the answer carries the SQL and
  the SQL that takes it back, for an administrator.
- The way back is another change: the old limit, or removing the stored value.

**What it costs to look.** Two short catalog reads on the target when somebody
opens the page, and none by themselves. The whole answer took 0.2 s with 28 days
of samples (measured on 2026-12-23 on a PostgreSQL 17 container).

## 9. What observing costs

**[OBSERVED]** (2026-12-23, `packages/diagnostics/src/observation-cost.ts`)
`GET /targets/{id}/observation-cost` (action `query_stats.list`), `exponetdb
diagnose observation-cost`, page `…/performance/observing`. ExponetDB says for
each database how much work it makes there. REST, CLI and Web App only; there is
no MCP tool.

**Three numbers that do not mix.**

- **Statements**, counted by PostgreSQL itself (`pg_stat_statements`) for the
  role `exponetdb_observer` in this database: calls, execution time, blocks,
  next to the execution time of all roles. They run since the counters were last
  emptied, which can be long before ExponetDB came. No statement text is read.
  The same for the last 24 hours comes from the samples of §2 (`recent`); a
  sample holds the 200 statements with the most time, so it is "at least".
  `coveredMs` is the time between samples that belong together: gaps, resets and
  restarts are not in it.
- **Connections**, which PostgreSQL does not count per role. ExponetDB counts
  those it tried to open in the last 24 hours and estimates 12 ms of processor
  time for each (`connectionMs`): the start of the process, TLS, the password
  check, and planning with empty caches.
- **Durations** of the samplers in the last 24 hours, as ExponetDB measured them:
  health, statements, activity, storage, schema snapshots (a drift check that
  failed counts as one) and advisor runs, with the median, the longest and the sum. The network is in them. A health check
  records only its two test queries for each address, so the time of its other
  reads is missing there; a test query that timed out counts with its deadline.

**The verdict.**

| Verdict | When |
|---|---|
| `noticeable`, `database_time` | statements and connections together take one percent of the time of one processor or more, since the counters began or in the last 24 hours |
| `noticeable`, `slow_sampler` | at least two runs of a sampler, and one in twenty, took 2.5 s or longer as a whole (30 s for a schema snapshot): half of what a single statement may take. The network can be the cause as well. For health the longest test query counts, and one that timed out through a pooler can mean the pooler. Attempts that never reached the database do not count, nor do advisor runs, which are the sum of many rules |
| `light` | PostgreSQL has counted for at least an hour, the samples of the last 24 hours cover at least an hour, and neither of the above holds |
| `not_measured` | not enough to judge: `pg_stat_statements` is not in use or older than 1.9, the observer lacks `pg_read_all_stats`, or counters or samples cover less than an hour |

`light` is a statement about the average since the counters began. A statement
that became expensive yesterday shows in the samples only when it is among the 200
with the most time since then; with many heavier statements it is missed.
When PostgreSQL has dropped entries of rare statements (`atLeast`), its count is
not complete, and the page says so next to the verdict. The estimate for
connections is spread over the time in which health checks really ran, so a
worker that was off for most of the day does not make the rest look light.

**What it does not see.** Reads by other roles of ExponetDB (a migration, its
verification, a read of rows), the node agent, a backup, and ExponetDB's sessions
to other databases of the same server. They are work somebody asked for, or
belong to the other database's own page. The connections count the samplers and
advisor runs only: an open page of live sessions or table statistics reads as the
observer too, so its statements are counted, its connections are not. PostgreSQL
does not count a statement that was cancelled by its timeout; such runs show only
in the durations.

**Measured** on 2026-12-23 on a PostgreSQL 17 container with 300 empty tables, a
target with one address and no other load; the processor time is that of the whole
container, less what it uses when idle. A real server differs.

| | Statements per run | Processor time per run | Runs per day | Processor time per day |
|---|---|---|---|---|
| Health check (two connections) | 2.5 ms | 24 ms | 5,760 | 139 s |
| Statement sample | 3.3 ms | 18 ms | 288 | 5 s |
| Activity sample | 1.3 ms | 15 ms | 288 | 4 s |
| Storage sample | 23 ms | 42 ms | 4 | 0.2 s |
| Schema snapshot (production: every 15 minutes) | 48 ms | 86 ms | 96 | 8 s |
| Together | | | | about 157 s, 0.18 percent of one processor |

Nine tenths of it is the health check every 15 seconds, and most of that is
opening its connections. Looking at the page itself took 19 ms of processor time.
