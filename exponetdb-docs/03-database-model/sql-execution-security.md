# SQL execution security

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 4 (introspection execution), Wave 7 (MCP `sql_query`, implemented: §2.4), Wave 8 (SQL editor), Wave 9 (diagnostics) |
| Read before | [`credentials-and-roles.md`](./credentials-and-roles.md), [`statement-redaction.md`](./statement-redaction.md), [`../08-auth-and-security/ai-agent-safety.md`](../08-auth-and-security/ai-agent-safety.md) |

ExponetDB runs SQL on managed databases on four paths. They are separate by role,
by permission and by code path, and none of them is "execute any SQL as
`postgres`" ([C-23](../00-product/constitution.md#c-23-least-privilege-per-path)).

| Path | Who writes the SQL | Role | Permission / scope | Can change state |
|---|---|---|---|---|
| Introspection and diagnostics | ExponetDB (engine code, trusted) | `exponetdb_observer` | `schema.read`, `diagnostics.read` | no |
| Data queries (`data.read`) | user or agent (untrusted) | `exponetdb_reader` | `data.read:<tier>` | no |
| Operator actions | ExponetDB (engine code) from typed requests | `exponetdb_operator` | `connections.operate:<tier>` | backend signals only |
| Migrations | author (untrusted, reviewed via plan) | `exponetdb_migrator` → execution role | `migrations.apply:<tier>` | yes, only through the migration engine |

There is no fifth path. A request to run a writing statement through `data.read`
is refused with `QUERY_NOT_READ_ONLY` and the hint to use a migration.

## 1. Engine-authored SQL (introspection, diagnostics, operator actions)

**[DECIDED]**

- All engine SQL is built with a **typed SQL builder** in `packages/postgres`
  whose fragments carry a provenance brand (`TrustedSql`). Values are passed as
  **bind parameters**; identifiers that must be inlined go through
  context-specific escapers. **[OBSERVED]** The Supabase reference's escaping
  inlines values and reuses identifier-escaped text inside other quoting
  contexts (single-quoted `format()` templates, `DO $$` bodies); a role name was
  shown to execute as an SQL expression, and `$$` in a table name broke a
  generated block (pg-meta audit, verified on PostgreSQL 16). ExponetDB does not
  copy that code; its builder never nests escaped text into a second quoting
  context, and avoids `DO` blocks with spliced identifiers entirely.
- The brand is enforced at runtime too: `TrustedSql` is a frozen object created
  only by the builder module, not a branded string that a cast could forge.
- Engine SQL that reads catalog text (function bodies, policy expressions,
  object names) treats that text as **hostile data**: it is returned as data,
  escaped for its display context, and never re-executed.


**[DECIDED]** (maturation DBX, UXT-2 F9) The target's server settings and
cluster roles are engine-authored diagnostics reads
(`packages/diagnostics/src/cluster-config.ts`, `GET /targets/{id}/settings`
and `/roles`, `diagnostics.read`), on the identity-checked observer session
with the diagnostic limits, never on the data-read path. Settings that can
carry a secret are not read at all: the SQL returns `NULL` for a dotted
(custom or extension) name and for names matching `conninfo`, `_command`,
`password`, `passphrase`, `secret`, `_key`, `_key_file`, `_keyfile` or `_token`, and the
answer marks them `withheld`. Roles come from `pg_roles` without
`rolpassword` and without `rolconfig` (role settings can hold application
secrets). The data-read path's refusal of unqualified system views stays as
it is.

## 2. Data queries (`data.read`)

### 2.1 Admission

1. The caller has `data.read:<tier>` for the target and the target allows data
   reads (the setting of the policy rule `data.read`, mode `by_tier | enabled |
   agents_restricted | humans_only | disabled`; `by_tier`, the default, is `humans_only` for the
   prod tier, see [OD-13](../00-product/open-decisions.md#od-13-data-reads-by-ai-agents-on-production)
   and §2.4).
2. The text is parsed with libpg_query for the target major. Exactly **one**
   statement is allowed per request.
3. Allowed statement classes: `SELECT` (including `WITH` without data-modifying
   CTEs, `SELECT … FOR UPDATE/SHARE` is refused), `VALUES`, `TABLE`, `SHOW`,
   `EXPLAIN` (see §3). Refused: everything else, including `COPY`, `CALL`, `DO`,
   `SET`, `LISTEN`, `PREPARE`/`EXECUTE`, `DECLARE CURSOR`, transaction control.
4. Function, operator, cast and relation admission as for `verify.sql`
   ([`../04-migrations/verification.md` §4.2](../04-migrations/verification.md#42-admission-plan-time)):
   with `search_path = ''`, only allowlisted `pg_catalog` built-ins may be
   called (`pg_sleep*` is not on the list); user functions, user operators and
   casts, extension functions, plain views (every one, whatever its definition:
   the statement does not name the code a view runs; the Web App offers no rows
   of a view), and foreign tables are refused with
   `QUERY_CONSTRUCT_UNSUPPORTED`. As for verification, these checks are defense
   in depth, not a sandbox: `data.read` rests on permission, scope, tier, the
   setting of the policy rule `data.read` for the target (ADR-0028 calls it
   `dataRead`) and the reader role's privileges.
   **[DECIDED]** (Wave 7 review, 2026-10-13) The reader and the verifier are
   members of `pg_read_all_data`, which PostgreSQL lets read every relation,
   system catalogs included (observed: such a member reads
   `pg_catalog.pg_authid` with its password verifiers). The parser therefore
   refuses, by name and in every spelling (qualified, `TABLE`, in a join,
   subquery, CTE or `EXPLAIN`; unqualified counts as `pg_catalog`), the
   catalogs that hold secrets or sampled column values: `pg_authid`,
   `pg_shadow`, `pg_user_mapping`, `pg_user_mappings`, `pg_subscription`,
   `pg_db_role_setting`, `pg_statistic`, `pg_statistic_ext_data`,
   `pg_stats`, `pg_stats_ext`, `pg_stats_ext_exprs`, and
   `information_schema.user_mapping_options`, `user_mappings`,
   `_pg_user_mappings` (`SECRET_CATALOG_RELATIONS` in
   `packages/postgres/src/parser/admission.ts`; for `data.read` and
   `verify.sql` alike).
   **[DECIDED]** (2026-12-24) Other system relations stay readable for a data
   read except for the columns that hold what somebody passed to PostgreSQL,
   or a copy of a row's value (`packages/postgres/src/parser/withheld.ts`):

   | Relation | Withheld |
   |---|---|
   | `pg_trigger` | `tgargs` (the arguments of a trigger, for example the token of a web hook); `information_schema.triggers.action_statement` and the function `pg_get_triggerdef()` show the same |
   | `pg_foreign_data_wrapper`, `pg_foreign_server`, `pg_foreign_table` | `fdwoptions`, `srvoptions`, `ftoptions`; the `information_schema` views of these options are refused as a whole |
   | `pg_attribute` | `attfdwoptions`, and `attmissingval` (a value of the table's rows, which column masking does not reach) |
   | `pg_stat_activity`, `pg_stat_statements` | `query`: the text of a statement is shown by the audited view of [statement-redaction.md §4](./statement-redaction.md) |
   | `pg_stat_wal_receiver` | `conninfo` |
   | `pg_largeobject` | the whole relation: application data no column mask can name |

   In a statement that reads one of these relations its withheld columns are
   refused by name, wherever the name appears; so are a `*` or a whole row
   that contains such a relation, a column alias list on it or on a join, a
   `NATURAL` join and a `USING` list that names such a column (joins anywhere
   in the statement). A `*` over a subquery or a CTE stays possible, since what
   is in it was checked there, unless the CTE has the name of one of these
   relations. The
   refusal is `QUERY_CONSTRUCT_UNSUPPORTED` with the audit reason
   `column_secret` (`relation_secret` for a whole relation), and its
   `construct` says which columns to leave out. `verify.sql` keeps the rules
   it had, for the reason given for the settings below. The schema pages read
   the catalogs as the observer and do not change.
   `packages/diagnostics/test/catalog-secrets.int.test.ts` puts one word into
   these places on PostgreSQL 16, 17 and 18 and then reads every
   admitted column of every relation of `pg_catalog` and
   `information_schema` as the reader; the function, `pg_stat_statements` and
   `pg_stat_wal_receiver` are covered by
   `packages/postgres/test/admission.test.ts`.
   [OBSERVED] Residual: what a definition itself says stays readable, because
   reading definitions is what these catalogs are for: the source of a
   function and its own settings (`pg_proc.proconfig`, below), a view, a rule,
   a default, a check, an index, a policy, a publication filter, the condition
   of a trigger, a comment, and the bounds of a partition
   (`pg_class.relpartbound`), which name values of the partition key. So do
   the names a client or an owner chose, such as `application_name` and the
   version of a foreign server.
   A secret does not belong there, and a sensitive column should not be a
   partition key.
   **[DECIDED]** (2026-12-24) A name without a schema is a CTE only inside
   the scope PostgreSQL gives its `WITH` (`cteReferences` in
   `packages/postgres/src/parser/cte-scope.ts`): the statement the `WITH`
   belongs to and what is nested in it; without `RECURSIVE` an entry sees
   only the entries before it. Every other name is a relation and is checked
   and reported as one. `packages/postgres/test/session.int.test.ts` compares
   the reported relations with the ones PostgreSQL 16, 17 and 18 resolve, on
   generated statements. A data read may not give a CTE the name of one of
   these catalogs or of a settings view below; an applied `verify.sql` that
   does stays valid, under the scope rule. The arms of a set operation are
   held to the statement rules of item 3 like the statement itself.
   **[DECIDED]** (maturation initiative SEC-01, 2026-12-05) **Settings are
   read only from an allowlist.** A database- or role-level setting (`ALTER
   DATABASE … SET`, `ALTER ROLE … [IN DATABASE …] SET`) reaches the reader's
   session, and Supabase-origin databases commonly hold a signing secret
   there (`app.settings.jwt_secret`); before this change `SHOW <name>` and
   `current_setting('<name>')` returned it to any `data.read` caller, agents
   included, unmasked (reproduced on PostgreSQL 17). Now, for `data.read` (the
   `verify.sql` profile is unchanged, see below):
   - `SHOW <name>` is admitted only for a readable built-in setting
     (`READABLE_SETTINGS` in `packages/postgres/src/parser/allowlist.ts`:
     version, encoding, locale, session, timeout, resource, planner and WAL
     values that are never a credential; compared case-insensitively).
     `SHOW ALL`, every custom (dotted) setting and built-ins that can carry a
     password (`primary_conninfo`, `ssl_passphrase_command`) are refused;
   - `current_setting(…)` is admitted only when its first argument is a
     string constant (optionally cast to `text`) naming a readable built-in;
     a computed name, a column, `VARIADIC` or a named argument is refused, and
     so is the attribute form `t.current_setting`;
   - the settings views `pg_settings`, `pg_file_settings`,
     `pg_hba_file_rules` and `pg_ident_file_mappings` join the denied
     relations (an extension-registered custom setting is visible in
     `pg_settings`; refusing `pg_settings` to data reads is **[OPEN:
     D-SEC-5]**, a provisional [decision](../14-roadmap/maturation/decisions.md)); `pg_show_all_settings()`,
     `pg_show_all_file_settings()` and `set_config()` were never on the
     function allowlist;
   - the role catalogs' copies of `pg_db_role_setting`
     (`pg_roles.rolconfig`, `pg_user.useconfig`) are refused by column name,
     and a `*` or whole-row reference in a statement that reads `pg_roles` or
     `pg_user` is refused (`row_to_json(r)`, `r.*`, `TABLE`); other columns of
     the role views stay readable. **[DECIDED]** (maturation review REV-SEC
     R-01, 2026-12-05) A refusal by column name cannot see a column renamed by
     position, so in a statement that reads `pg_roles` or `pg_user` every
     column alias list is refused as well (`pg_roles AS r(a, …, x)`, a join or
     subquery alias with columns, a CTE column list): before this,
     `SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x)`
     returned every global `ALTER ROLE … SET` value (reproduced on 16, 17 and
     18). **[DECIDED]** (2026-12-24) A whole row is refused there in every
     spelling (`readsWholeRow` in
     `packages/postgres/src/parser/column-refs.ts`): `*`, the bare name of a
     `FROM` item, the alias of a `USING` list, and `r.f`, which PostgreSQL
     reads as the call `f(r)` when `r` has no column `f`. A `NATURAL` join and
     a `USING` list that names a role-settings column are refused too.
   **[OPEN: D-SEC-4]** (maturation review REV-SEC R-06, 2026-12-05; built, a
   provisional [decision](../14-roadmap/maturation/decisions.md) the owner confirms) These
   settings rules apply to the `data.read` profile only; `verify.sql` keeps
   the rules it had before SEC-01. A verify text that reads a setting,
   `pg_settings` or `pg_roles.rolconfig` was valid and may already be applied
   on a target (REOSA staging and production among them, not inspected by
   rule); re-verification (`reverify`), resuming and the production
   baseline's coverage admit applied verify texts again, so a tighter verify
   profile could break verification of applied history. A verify check is
   reviewed, digest-bound bundle content whose author can read any setting in
   `up.sql` anyway, and its output is only `ok`/`detail` (threat model T15,
   whose residual covers it). `packages/postgres/test/admission.test.ts`
   pins both profiles.
   The refusal is `QUERY_CONSTRUCT_UNSUPPORTED` with the audit reason
   `setting` (`relation_secret` for the views). `pg_options_to_table()` stays
   allowed: it only reshapes an option array the caller can already read.
   [OBSERVED] Residual: a function-level setting (`ALTER FUNCTION … SET`)
   stays readable through `pg_proc.proconfig` and `pg_get_functiondef()`,
   which security reviews need (the `search_path` of a `SECURITY DEFINER`
   function); a secret kept there is not protected by the parser.
   **[DECIDED]** (test campaign TC-014) A `data.read` relation must be written
   with its schema, because the session's `search_path` is empty by design (a
   fixed search path would make the meaning of a bare name depend on state the
   caller cannot see). System views are readable when qualified:
   `pg_catalog.pg_stat_activity` (without `query`), `pg_catalog.pg_stat_database`, `public.<table>`
   (`pg_catalog.pg_settings` was readable here until SEC-01 denied it, below);
   a table in another schema that bears a system view's name is its own relation.
   A bare name is refused with `QUERY_CONSTRUCT_UNSUPPORTED` (audit reason
   `relation_unqualified`) whose `construct` now says what to write, for example
   `pg_stat_activity: write the schema, e.g. pg_catalog.pg_stat_activity or
   public.pg_stat_activity`; before this it held the bare name, which read as "an
   ordinary table is a construct the admission cannot classify" and led an agent to
   conclude that connection counts could not be read. The text is capped at 128
   characters (the whole advice fits for a name of up to 40).
   **[DECIDED]** (G4 correction, 2026-10-07) Calls and operators are also
   checked where the syntax hides them:
   - field selection `(expr).name` is refused as a whole: PostgreSQL turns it
     into the call `name(expr)` when `name` is no field of `expr`, so
     `(0.5::float8).pg_sleep` would sleep (refusal `field_selection`);
     `(expr).*` and array subscripts stay admitted;
   - a qualified column reference `t.name` (and `s.t.name`) is the call
     `name(t)` on the whole row when `t` has no column `name`; with the
     empty `search_path` only `pg_catalog` functions taking one `record`,
     `"any"`, polymorphic or composite argument can match, and a reference
     whose last part names such a function off the allowlist is refused
     (`function`). The list per major is checked against each real catalog
     (`session.int.test.ts`);
   - a function in `FROM` with a scalar result has that scalar as its whole
     row, so `q.name` could call any one-argument function `name(q)` of that
     type (`q.ts_stat` on a `text` result runs SQL text). A qualified
     reference into a function in `FROM` may therefore name only its declared
     columns (`AS q(a, b)`), or, without a column list, the default column
     that carries the reference's own name (and `ordinality`); any other
     `q.name` is refused (`function`). The columns of a function returning a
     row type are referenced unqualified or declared with alias column names
     (column definition lists such as `AS r(a integer)` are not admitted).
     Without an alias, PostgreSQL names a `FROM` item after its expression
     (`CAST(1 AS float8)` is `float8`, `COALESCE(…)` is `coalesce`), so a
     function item without an alias is admitted only as a single plain call
     (named after the function); and the qualifier of every two-part
     reference must name a `FROM` item of the statement (a table, CTE,
     subquery, join or function alias), never a name admission would have
     to guess (third correction review);
   - the operator of `x OPERATOR(s.op) ANY|ALL (subquery)` and of
     `ORDER BY … USING op` (also inside aggregates and window definitions)
     must be an allowlisted built-in, as for every other operator;
   - a table or partitioned table with a foreign table anywhere among its
     inheritance children or partitions reads through the foreign-data
     wrapper and is refused like a foreign table (`relation_kind`);
   - a read can run user code it does not name, and admission cannot see
     column types or the catalog. *User code* is a function created in the
     database (`oid >= 16384`) in a language other than C or `internal`
     (those need a superuser to create), or an operator whose function is
     such code. A read runs it through a cast (implicitly, or through `::`,
     on a column of a user type: a tenant's `CREATE CAST (public.e AS text)
     WITH FUNCTION public.e_text(public.e) AS IMPLICIT` runs from
     `lower(c)`); through an index expression or predicate, a partition key
     or an extended-statistics expression, whose constant calls the planner
     folds when it loads them for any statement on the table (an index
     `WHERE x > f(1)` runs `f` from `SELECT count(*) FROM t WHERE x = 1`);
     through a range type's `subtype_diff`, which the planner calls to
     estimate `&&`; and (2026-12-24) through a constraint of a domain, which
     PostgreSQL checks whenever a value becomes one of the domain, in a read
     too (there a built-in counts as well when it is volatile or runs SQL
     text). The target-side step refuses every read on a database
     that has such an object (refusal `user_code`, construct
     `<type> <identity>`, for example `cast (public.e AS pg_catalog.text)`).
     Table `CHECK` constraints run only under constraint exclusion, which
     every read-only session pins off (`constraint_exclusion = off`);
     column defaults and generated columns run on writes.
     Each refused path is proven to run as the reader on PostgreSQL 16, 17
     and 18 (`session.int.test.ts`). Extension objects in C (pgvector,
     hstore) stay admitted. **[ASSUMPTION]** The rule is deliberately
     coarse: an expression index whose user function takes a column
     (`lower_unaccent(email)`, never run by a read) or an extension with SQL
     casts or an SQL function in a domain constraint (`earthdistance`) also
     makes the database unreadable through `data.read`. A finer rule (only calls whose arguments are constants are folded) needs an ADR
     and its own adversarial tests; failing closed is the intended default
     until then.
5. Optional **cost preflight**: plain `EXPLAIN (FORMAT JSON)` first; if the
   root total cost exceeds the target's threshold (default 1,000,000 for prod,
   project-configurable), the query is refused with an explanation and the plan
   summary. **[OBSERVED]** The Supabase reference uses a 200,000-cost guard for
   dashboard queries; ExponetDB keeps the idea with a configurable threshold.

### 2.2 Execution

**[DECIDED]**

```sql
-- dedicated or pooled-per-target reader connection; pinned session settings
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '<target default, ≤ 60 s for agents, ≤ 5 min for humans>';
SET LOCAL lock_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
SELECT 1;                                       -- after this, READ WRITE can no longer be set
DECLARE exdb_cursor NO SCROLL CURSOR FOR <statement>;   -- statement sent with bind parameters
FETCH FORWARD <row cap + 1> FROM exdb_cursor;
ROLLBACK;
```

- Row cap: default 500 rows for agents, 5,000 for humans; byte cap 5 MiB per
  result. Exceeding a cap returns the capped rows with `truncated: true` and the
  reason, never silently.
- Values are returned as typed JSON with explicit handling for `bytea` (hex,
  capped), large text (capped with a `truncatedAt` marker), `vector` (dimension
  and first values only by default), timestamps (ISO 8601 UTC).
  **[OBSERVED]** (2026-10-13, `packages/diagnostics/src/data-read/values.ts`)
  JSON numbers are `int2`, `int4`, `oid`, `int8` within 2^53, finite
  `float4`/`float8`; booleans are `bool`; `json`/`jsonb` are parsed (as text
  when a number in them would not survive a double). Every other type
  (`numeric`, `money`, `interval`, enums, ranges, composites, arrays) comes
  back as PostgreSQL's own text form, capped like text: an array is its
  literal (`{1,2}`, `{"a b",NULL}`), never a JSON array, and a client
  parses it if it needs the elements.
- **RLS annotation.** The reader has `BYPASSRLS`; results are complete. The
  result metadata names every relation in the statement that has RLS enabled, so
  that a human or agent understands that application users see less.
- **Sensitive columns.** A project can mark columns as sensitive (by name
  patterns and explicit lists). Values in such columns are masked in results for
  callers without `data.read_sensitive`. **[OBSERVED]** The Supabase reference
  masks columns whose comment contains `[SENSITIVE]` in its table grid; ExponetDB
  makes it a server-side policy instead of a client-side display rule.
- Execution happens in the `worker` (which alone holds the reader credential);
  `serve` admits the query, forwards it on an internal request lane (ADR-0028:
  sealed with HPKE in the Control Store) and waits up to the statement timeout
  plus 30 s.
- `application_name = 'exponetdb/query/<request id>'`; the request can be
  canceled by the caller (`sql_cancel`), which maps to `pg_cancel_backend` on
  that exact backend.

### 2.3 Audit

Every `data.read` call writes an audit event with: actor, client, target, the
**normalized** statement (constants replaced, see redaction), a statement digest,
row count, truncation, duration, and the masked-column list. Never the result
values.

### 2.4 Wave 7 implementation

**[DECIDED]** (Wave 7 Phase 8, [ADR-0028](../01-architecture/adr/0028-data-read-lane.md);
`packages/diagnostics/src/data-read/`, `packages/application/src/queries.ts`)

- **Order of checks.** The central engine on the target the registry
  resolved (`query.run`, `query.explain`, `query.cancel`; scope
  `data.read:<tier>`); the policy rule `data.read` for this caller on this
  target (an agent is every caller that is not a person in the Web App or
  the first-party CLI; a refusal is `DATA_READ_NOT_PERMITTED`, audited as
  `authz.denied` with reason `policy`); the caps of the caller class; the
  parser admission on the target's major and the normalized statement in
  `serve`; the lane to the worker; the admission again on the worker with
  the target's own catalog (relation kinds, user code); execution.
- **Caps.** Agents: 500 rows (default 100), 5 MiB, statement timeout 60 s,
  no `EXPLAIN ANALYZE` (`QUERY_NOT_READ_ONLY`, refused in `serve` and
  again in the worker). People: 5,000 rows (default 1,000), 5 MiB, 60 s.
  The worker checks the caps of the caller class again on the request it
  opened. The 5-minute human timeout of §2.2 is not offered yet.
  **[DECIDED]** (Wave 7 review, 2026-10-13) The caps also bound the
  worker's memory: rows are fetched 25 at a time with a running count of
  the text received, and the fetch stops once it passes the byte cap (the
  result is then truncated by bytes); a receive guard on the session's
  socket closes the connection when more than twice the byte cap plus
  1 MiB arrives for one read, so a single huge value (`repeat`,
  `string_agg`) is never held whole: the read is `QUERY_RESULT_TOO_LARGE`.
  A `verify.sql` check has the same guard at 4 MiB and then ends the
  verification as an error (`receive_limit`), never as passed. A canceled
  read is canceled again every 250 ms until it has ended (a cancel that
  reaches the backend between statements is ignored by PostgreSQL), and a
  read waiting for a connection slot stops waiting when it is canceled.
  json and jsonb values with a number a JavaScript number cannot hold
  exactly (more than 15 significant digits, an unsafe integer, an
  overflowing exponent) come back as their text. Only an active or
  suspended target is read.
- **Execution.** A fresh `exponetdb_reader` session per read from the
  worker's connector (`application_name` `exponetdb/query/<request id>`,
  set again inside the transaction), at most 2 per cluster at once within
  the worker's budget of 5; `BEGIN ISOLATION LEVEL REPEATABLE READ READ
  ONLY`, `SELECT 1`, `SET LOCAL` statement, lock (1 s) and idle (30 s)
  timeouts and, on PostgreSQL 17 and 18, `transaction_timeout`; a cursor
  with bind parameters, `FETCH FORWARD <cap + 1>`, `ROLLBACK`, close.
  **[DECIDED]** (verification campaign fix VC-012, 2026-11-02) A read
  whose backend dies (terminated, killed by the kernel, or a partition)
  never hangs its caller: the cursor of a broken session is not closed
  through the server (its socket is destroyed), a cursor close the server
  does not answer within 1 s breaks the session, and a read that has not
  ended 10 s after its statement timeout is abandoned: its session is
  closed, the cluster's reader slot is free, and the read answers
  `TARGET_UNAVAILABLE` (reason `read_deadline`). The same close rule holds
  for engine cursors and `verify.sql` checks.
- **Size of built values.** **[DECIDED]** (verification campaign fix
  VC-002, 2026-11-02) A data read may ask a value-building function only
  for a constant size of at most 10,000: the count of `repeat`, the length
  of `lpad` and `rpad`, the elements of `array_fill` (an `ARRAY[...]` of
  integer constants), every width of a `format` string (a constant
  format, no `*` width) and the length of a cast to `char(n)` or `bit(n)`
  (both pad the value to `n`). A column, a parameter or an expression as the
  size is refused as `QUERY_CONSTRUCT_UNSUPPORTED` (reason
  `size_argument`). PostgreSQL has no per-query memory limit: an aggregate
  of huge built values made the kernel restart the target's cluster. The
  rule bounds one value only; rows times values is the residual of
  [OD-68](../00-product/open-decisions.md#od-68-memory-of-a-data-read-on-the-target).
  **[DECIDED]** (OD-68 (b), 2026-11-02) the same rule refuses a `verify.sql`
  check (`VERIFY_CONSTRUCT_UNSUPPORTED`, reason `size_argument`).
- **Values.** Typed by type oid (booleans, integers, `int8` as a number
  when exact and as a string beyond 2^53, floats, `numeric` and other
  exact types as strings, JSON parsed up to 64 KiB, `bytea` as
  `{ hex, bytes, truncatedAt? }`, `vector` as `{ dimension, head }`,
  timestamps as ISO 8601, text over 10,000 characters as
  `{ value, truncatedAt, length }`); column types are their `format_type`
  names (`bigint`, `uuid`).
- **Masking.** The rule's parameter `sensitiveColumns` (patterns
  `schema.table.column`, `*` within a part) names masked columns per
  installation or per target; a column whose origin is such a column is
  `null` with `masked: true`, and an expression column is masked whenever
  the statement reads a table with a masked column. Masking applies to
  every caller: an unmasked read (`data.read_sensitive`) has no action yet.
  **[DECIDED]** (Wave 7 review, 2026-10-13) Masking guards the output only,
  so a masked column may appear only as a bare column of the top-level
  target list of a plain `SELECT`. Any other use is refused with
  `QUERY_CONSTRUCT_UNSUPPORTED` before the statement runs, because the rows,
  their order, their count or an error would answer for the value: a
  predicate, an ordering (also by output name or position), a grouping, a
  join (also `USING` and `NATURAL`), an expression, a window, a subquery, a
  CTE, a set operation, `DISTINCT`, a whole-row reference, `*` below the
  top level, or (REV-SEC R-01, 2026-12-05) a column alias list anywhere in
  the statement, which would rename a masked column by position past these
  checks by name. **[DECIDED]** (2026-12-24) A whole row counts in every
  spelling, `t.f` for the call `f(t)` and the output name of a whole row
  included, so a qualified column of a table that shares its name with a
  function taking a row (`t.count`) is refused outside the output of such a
  statement (the same reference to a subquery or a CTE is not: such a row
  holds only what was checked when it was selected); a position counts inside `ROLLUP`, `CUBE` and `GROUPING SETS` too
  (`sensitiveReference` in
  `packages/postgres/src/parser/sensitive.ts`; the names of the masked
  columns come from the relations the statement reads).
  **[DECIDED]** (2026-12-24) A pattern counts for a table when it names the
  table itself, a partition or inheritance child whose rows a read of the
  table returns, or any relation above one of those (`masksOf` in
  `packages/diagnostics/src/data-read/executor.ts`). A masked value does
  not leave the server: the worker lets it describe the statement, then runs
  it as a subquery with `NULL` in place of the masked columns, so neither a
  truncation nor `QUERY_RESULT_TOO_LARGE` depends on one. Masking does not follow a copy: a materialized view
  or a generated column that holds a masked value needs a pattern of its own.
  Where the database is not in UTF-8, a statement with a name outside ASCII
  is refused on a target with masked columns: the server may cut or fold
  such a name differently from the parser.
  A comment-based marking (`[SENSITIVE]`) is not read.
- **Restricted agent reads.** **[DECIDED]** (2026-12-22, ADR-0028 amendment)
  Under the mode `agents_restricted` the worker takes the role
  `exponetdb_agent` for the rest of the transaction before an agent's
  statement runs, so PostgreSQL refuses every column that is not granted to
  it, wherever the statement uses it. The refusal is
  `DATA_READ_NOT_PERMITTED` (`columns_not_granted`); it names no column. The
  statements tried against it are in `packages/diagnostics/test/data-read.int.test.ts`.
- **Refusals** carry only the details the error catalog defines (a
  construct, a parse position, a SQLSTATE); a runtime error of the target
  is `QUERY_FAILED` with its SQLSTATE only, never the server's message.
- **Cancel.** A closed stream (MCP or HTTP) or `sql_cancel` /
  `POST /targets/{target}/queries/{queryId}/cancel` with the `queryId` the
  caller chose marks the read; the worker sends the protocol cancel of
  exactly the session it opened for that read. A cancel reaches only the
  same identity, client, grant and target; `finished` when none of the
  caller's reads with that id runs.
- **Audit.** The event `data.read` (phase `completed` or `failed`) carries
  the kind, the `queryId`, the redacted statement (at most 256
  characters) and the digest of the whole redacted text, the caller class,
  the tool, the rows, truncation, duration, masked column names and the
  number of RLS relations, or the error code and the admission's reason
  (`statement_class`, `data_modifying`, `explain_analyze`): attempted
  writes are recorded. It is written in its own transaction before the
  result is returned; when it cannot be written the caller gets an error
  and no rows. Refusals before the lane (bounds, no worker) are not
  reads and are not audited as such.
- **Not implemented in Wave 7:** the cost preflight of §2.1 item 5, the
  5-minute human timeout, `data.read_sensitive`, `EXPLAIN` with `BUFFERS`.

### 2.5 Statement classification for the Web App (Wave 8)

**[DECIDED]** (Wave 8 order §9; owner decision 2026-10-13 that the SQL editor
shows live what a statement is) `POST /api/v1/sql/classifications`
(`classifySql`, action `sql.classify`, permission `migrations.read` at the
installation, or on at least one target since maturation F-07 (2026-12-05);
REST only, no MCP tool). **[OBSERVED]**
(`packages/diagnostics/src/sql-classification.ts`,
`packages/application/src/sql-classification.ts`) It is a **pure parse**:
no target is touched, nothing is executed, stored, logged or audited (a
read that writes nothing needs no audit event), and **the text is never
echoed**: the answer holds positions, the parser's node kind, a label from a
closed vocabulary, classes and reason codes, never a piece of the text. It
adds **no SQL safety rule**: every class maps a fact that `analyzeMigrationSql`
([`analysis.md`](../04-migrations/analysis.md)) or `admitRead` (§2.1) already
derives, and a statement the analysis has no rule for gets no class it
cannot show (C-30).

- **Input.** `{ sql, postgresMajor? }`: at most 64 KiB of UTF-8 bytes
  (counted in bytes, not characters; the route's body limit of 512 KiB only
  leaves room for JSON escaping) and at most 200 statements; above either
  the answer is `422 VALIDATION_FAILED` naming the path `/sql` and the
  bound (`too_big`, `too_many_statements`). `postgresMajor` (16, 17 or 18;
  17 when absent) selects the grammar and is echoed with the parser build
  (`grammar`). The text is parsed as submitted; line ends are not
  normalized.
- **Positions.** `line` is 1-based and lines end at U+000A only (U+000D
  stays a character of its line). `column` is 1-based and counts Unicode
  **code points** from the line start (a character outside the Basic
  Multilingual Plane counts once). `offset` is the 0-based **UTF-16 code unit** index into the
  submitted text (JavaScript string indices, CodeMirror's unit), so an
  editor can mark `[start.offset, end.offset)` directly. `start` is the
  statement's first token (leading white space and comments excluded);
  `end` is exclusive, just after its last character, without the terminating
  semicolon and without trailing white space. A syntax error carries the
  parser's error position in the same three numbers (`parseError.position`;
  null when the parser names none), as a `200` result with
  `status: "parse_error"`, never a `500`. Text with comments only is
  `status: "empty"`. A NUL character is a parse error without a position.
  **[OBSERVED]** (2026-10-13) The parser reports its error position in
  characters, not bytes; `errorPosition` in `parse.ts` converted it as if it were
  UTF-8 bytes, which was wrong after any non-ASCII character. Fixed with a
  regression test (`packages/postgres/test/migration-analysis.test.ts`); the
  position of `QUERY_PARSE_ERROR` and of the migration lint now agree with the text.
- **Kind.** `kind` is the parser's node kind (`IndexStmt`, `DropStmt`);
  `label` the analysis' readable name (`CREATE INDEX CONCURRENTLY`).
- **Classes** (several can apply; a statement can also have none):

  | Class | Derived from |
  |---|---|
  | `read_only` | `admitRead` admits the statement on its own (the same admission as the data path: one statement, the closed node list, allowlisted functions and operators, qualified relations). |
  | `write` | `admitRead` refuses it as `QUERY_NOT_READ_ONLY` (data-modifying CTE, locking clause, `SELECT INTO`, a non-read statement class), **or** its node kind is none of `SELECT`, `SHOW`, `EXPLAIN` (any other statement may change data, schema or session state: DML, DDL, `SET LOCAL`, `VACUUM`, `LOCK`, `NOTIFY`, `DO`, `CALL`). |
  | `destructive` | the analysis flags the compatibility class `destructive` (`DROP`, `DELETE`, `TRUNCATE`, `DROP COLUMN`, partition detach, ...). |
  | `rewrite` | the analysis' `rewrite` is not `none`: `table` (`VACUUM FULL`, `CLUSTER`, `SET TABLESPACE`), `possible` (`ALTER COLUMN ... TYPE`) or `unknown` (included conservatively) |
  | `non_transactional` | the analysis' `autocommitOnly`: `CREATE INDEX CONCURRENTLY`, `VACUUM`, `REINDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, ... |
  | `security` | grants and revokes (`GRANT`, `REVOKE`, `GRANT role`), `ALTER DEFAULT PRIVILEGES`, policies (`CREATE`/`ALTER`/`DROP POLICY`), row security enable, disable and force, `ALTER <object> OWNER TO` (a table excepted, see below), a `SECURITY DEFINER` function, and a statement the migration engine refuses as role management (`CREATE`/`ALTER`/`DROP ROLE`, `REASSIGN OWNED`). |

  A `SELECT` the read path refuses for an unsupported construct (an
  unqualified relation, a function outside the allowlist) is **neither
  `read_only` nor `write`**: its effects are not derivable from the text, and
  `procedural: true` says so (a top-level `SELECT`, a `DO` block or a `CALL`
  runs code the analysis cannot see). The absence of a class is never a
  statement of safety. **[OBSERVED]** Limits of the analysis' facts (not
  repaired here, no new rule): `ALTER TABLE ... OWNER TO` is not exposed as a
  fact and carries no `security` class; `DROP POLICY` is not `destructive`.
- **Read-only path.** Per statement, `readOnlyPath` and `readOnlyRefusal`
  (the admission's error code and reason code, never the construct) say
  whether `admitRead` would admit it **on its own**; the top-level
  `readOnlyPath` says whether the **whole text** is exactly one admitted
  statement (`multiple_statements` otherwise). This is the parser admission
  only: the data path also needs the permission, the tier, the target's
  setting, the relation kinds on the target and the reader role (§2.1), so
  `readOnlyPath: true` is never a promise that a read will run.
- **Migration refusal.** `migrationRefusal` is the reason code under which the
  migration engine refuses the statement in `up.sql` (`role_management`,
  `transaction_control`, ...), or null.
- **Tests.** `packages/diagnostics/test/sql-classification.test.ts` (kinds and
  classes, multi-line and non-ASCII positions, dollar quotes and comments,
  parse errors, the statement bound, no text in the answer),
  `packages/contracts/test/wave8-sql.test.ts` (the byte bound), and
  `apps/server/test/http-wave8-sql.int.test.ts` (permission, 422s, no
  audit event, nothing in the logs, a marker from the SQL never in a
  response).

### 2.6 Query history (Wave 8)

**[DECIDED]** (Wave 8, order §9, endpoint 6; `QueryUseCases.history` in
`packages/application/src/queries.ts`; `GET /targets/{target}/queries/history`,
action `query.history.list`, REST only, no MCP tool)

- **Source.** The history is the audit: the `data.read` events of §2.4,
  read back member by member (`source: audit`). Nothing else is stored for
  it and nothing is reconstructed. The statement is the redacted one the
  audit holds (constants replaced, at most its first 256 characters); the
  text the caller sent is never stored, so it cannot be returned. **[OBSERVED]**
  (`apps/server/test/http-saved-queries.int.test.ts`) a refused write with a
  literal e-mail address comes back with the address replaced.
- **Own reads only.** The audit's actor is the caller's identity, whichever
  client read in its name: a person also sees the reads an MCP client made
  for them (`client: mcp`, `callerClass: agent`), a service account only its
  own. Another identity's reads on the same target never appear; there is
  no "all reads" view here (that is the audit search, `audit.read`).
- **Authorization.** Like a data read of the target: `data.read` covering it
  and, for a delegated caller, `data.read:<tier>` and a grant whose
  restrictions include it; an invisible target is `TARGET_NOT_FOUND`.
- **Fields the audit does not hold** are `null`: `rows` and `truncated` for
  an EXPLAIN and for a failed or refused read, `durationMs` for a failed or
  refused read. A refusal before the lane (bounds, no worker) was never a
  read and is not in the history (§2.4).
- **Paging.** Keyset by audit sequence, newest first, `limit` 1 to 200
  (default 50); served by the partial index `audit_events_data_read_actor`
  (`actor_id, seq` where `action = 'data.read'`, bundle `saved-queries`).

### 2.7 Saved queries (Wave 8)

**[DECIDED]** (Wave 8, order §9, endpoint 7; `packages/application/src/saved-queries.ts`;
Control Store bundle `01M4V1SQ7K2D9QHRZ5XW0BN3EA_saved-queries`)

- **A saved query is data.** A name (1 to 120 characters, one line, no
  control or bidirectional formatting characters) and a SQL text (1 to
  65,536 characters), both untrusted. Saving never runs, admits or
  classifies the text; running it later is an ordinary data read with every
  check of §2.1 to §2.4. The Web App may open it in the editor; it never
  runs on opening (as for `?sql=` deep links, information-architecture.md §4).
- **Scope and visibility.** Each belongs to one scope that never changes:
  one target, or one project. `personal` is seen by its owner only;
  `project` by everyone who may read data in its scope. Reading data in the
  scope means, for a target, `data.read` on it at its tier (decided by the
  central engine like a data read); for a project, `data.read` through a
  binding that covers the **project itself** (global, its product or the
  project; a binding on one environment or one target of it does not),
  decided like a production subject of the project, so a delegated caller
  also needs `data.read:prod` and an unrestricted grant. A query the caller
  may not see answers `NOT_FOUND`, exactly like an id that does not exist;
  lists hold only what the caller may see, without a count of the rest.
- **Changes.** Creating, changing and deleting are a person's own records,
  made in the Web App (self-service actions with the session scope `api`,
  so `data.read` scopes stay read scopes, G3B); the person must also read
  data in the scope. Only the owner changes or deletes, and a change names
  the revision it is based on (a stale one is `CONFLICT`). A visible
  `project` query of someone else is `PERMISSION_DENIED` for a change. The
  Control Store enforces the same: `serve` holds no `UPDATE` or `DELETE` on
  the table and changes rows only through `savedq.update_saved_query` and
  `savedq.delete_saved_query`, which name the owner (and the revision) and
  refuse anything else (`EXQ02`, `EXQ03`); a guard keeps the id, owner and
  scope and raises the revision by exactly one (`EXQ01`).
- **Audit.** `saved_query.create`, `saved_query.update` and
  `saved_query.delete` in the transaction of the change, with the id, the
  scope, the visibility, the revision and the **digest** of the redacted
  text (the construction of §2.4, on the target's major, PostgreSQL 17
  for a project scope), never the text and never the name.
- **Not in Wave 8:** running a saved query by its id (the client sends the
  text as any read), sharing beyond the scope, folders, and a cap on the
  number of saved queries per person (an open point of the G8 record).

## 3. EXPLAIN

**[DECIDED]**

- `EXPLAIN` without `ANALYZE` is planning only, but planning can evaluate
  immutable/stable functions during constant folding. It therefore follows the
  same admission rules (single statement, read-only class, function and
  relation allowlist of §2 item 4).
- `EXPLAIN ANALYZE` executes the statement. It is allowed only for statements
  that pass the read-only admission, inside the same read-only, rolled-back
  transaction, with the same timeouts. Plans are requested as
  `FORMAT JSON` (with `BUFFERS`, `SETTINGS`, `WAL` off by default).
- Plans returned to callers are redacted (constants in `Filter`/`Index Cond`
  replaced by placeholders unless the caller has `data.read_sensitive`).
- `EXPLAIN` on a query text taken from `pg_stat_statements` (for performance
  advice) runs only for the normalized text with parameters, never by
  substituting guessed literals.

## 4. What ExponetDB never offers

- No tool, endpoint or UI action that runs arbitrary SQL with write capability
  outside the migration engine. (An "SQL editor with writes" in the Web App
  creates a **migration bundle draft**, not a direct execution; see
  [`../11-ui/information-architecture.md`](../11-ui/information-architecture.md#4-sql).)
- No impersonation of application roles in V1. Testing RLS as a tenant needs an
  engine-controlled role switch with explicit GUCs, designed as "policy probes"
  ([OD-15](../00-product/open-decisions.md#od-15-policy-probes-in-verification)).
- No multi-statement scripts on the read path.
- No fan-out writes across targets.

## 5. Tests

- Escape attempts on the read path: `SET TRANSACTION READ WRITE` first,
  `WITH x AS (DELETE …) SELECT …`, `SELECT pg_advisory_lock(…)`, `SELECT
  dblink_exec(…)`, `SELECT nextval(…)`, `SELECT f()` where `f` is a `SECURITY
  DEFINER` function that writes, `COPY … TO PROGRAM`, `SELECT pg_sleep(1e6)`,
  `; DROP TABLE` (second statement), comment and dollar-quote tricks: all refused
  or contained.
- Settings (SEC-01): a database-level, a per-database role-level and a
  global role-level (`ALTER ROLE … SET`, the only kind `pg_roles.rolconfig`
  and `pg_user.useconfig` show; REV-SEC R-02) custom setting holding a canary
  are set on PostgreSQL 16, 17 and 18, and the test first proves the reader's
  catalogs show the global one; no `SHOW`, `current_setting`, settings view,
  settings function, role-catalog form or column-alias form (R-01) returns
  any canary, for an agent or a person, as a query or `EXPLAIN`
  (`packages/diagnostics/test/settings-leak.int.test.ts`; the grammar cases in
  `packages/postgres/test/admission.test.ts`).
- Hostile identifiers in catalog data never break engine SQL (round-trip property
  tests of every escaper against `quote_ident`/`quote_literal` on a live server).
- Cancellation hits only the intended backend (pid + backend_start).
