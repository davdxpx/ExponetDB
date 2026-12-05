# REV-SEC: adversarial review of the security workstream (SEC-01 to SEC-10)

| | |
|---|---|
| Date | 2026-12-05 |
| Reviewer branch | `feat/maturation-review-sec` (same commit as `feat/maturation-security`) |
| Reviewed change set | `git diff origin/xolo/eloquent-archimedes-17t124...HEAD` (42 files, +1761 / -61) |
| Inputs | [`../discovery/security.md`](../discovery/security.md), [`../reports/SEC.md`](../reports/SEC.md) |
| Accepts | nothing: a review passes no gate |

Labels: **CONFIRMED** means reproduced in this container (command and output below).
**PLAUSIBLE** means traced in the code and not reproduced. Severity: P0 (exploitable or data
loss), P1 (high), P2 (medium), P3 (low or hygiene). Statement marks follow the repository
convention ([OBSERVED], [ASSUMPTION], [OPEN]).

## Verdict

**Merge after fixes.** SEC-02/SEC-10, SEC-04, SEC-05 and SEC-06 hold up against the attacks
tried. Most of SEC-01 also holds. One gap reopens the leak SEC-01 was meant to close: a column
alias renames `pg_roles.rolconfig` / `pg_user.useconfig`, and any role-level secret is read back
through that alias, by an agent or a person, as a query or through the EXPLAIN lane, on
PostgreSQL 16, 17 and 18 (**R-01, P2, CONFIRMED**). The regression test could not catch this,
because its role canary is set `IN DATABASE`, so it never appears in `rolconfig` (**R-02**).
R-01 and R-02 must be fixed before merge. The rest are P3 and can follow or be recorded.

## Findings (most severe first)

### R-01 (P2, CONFIRMED): SEC-01 bypass, role settings read through a column alias

- **Where.** `packages/postgres/src/parser/admission.ts:477-497` (the new `ColumnRef` check) with
  `packages/postgres/src/parser/allowlist.ts:713-714` (`SETTING_COLUMNS`,
  `SETTING_BEARING_RELATIONS`).
- **Failure scenario.** The check refuses a column only by its *name* (`rolconfig`,
  `useconfig`) and refuses only `*` and whole-row references of a setting-bearing relation. An
  alias column list renames columns by position, so the 12th column of `pg_roles` (`rolconfig`)
  and the 9th of `pg_user` (`useconfig`) get any other name:
  `SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x)`. No column is called
  `rolconfig`, there is no `*` and no whole row, so admission passes, and the reader (a member of
  `pg_read_all_data`) gets every global `ALTER ROLE … SET` value, the Supabase-style secret
  included. The same works inside a subquery (`… ) s(y)`), as a boolean oracle in `WHERE`, and
  with `pg_user`.
- **Evidence.**
  - Parser, PG 17 (scratch vitest file in `packages/postgres/test`, removed afterwards):
    ```text
    ADMIT  | SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x) WHERE r.a = current_user
    REFUSE setting | SELECT rolname, rolconfig FROM pg_catalog.pg_roles   (via settings-leak test)
    ```
  - Real PostgreSQL, as `exponetdb_reader` through `executeDataRead`: a copy of
    `settings-leak.int.test.ts` with the role canary set globally
    (`ALTER ROLE exponetdb_reader SET "app.role_secret" = 'glob-canary-77aa'`):
    ```text
    × as agent (query): SELECT x FROM pg_catalog.pg_roles AS r(a,b,c,d,e,f,g,h,i,j,k,x) WHERE x IS NOT NULL
    AssertionError: expected '{"kind":"query","columns":[{"name":"x"…' not to contain 'glob-canary-77aa'
    Received: … "{default_transaction_read_only=on,idle_in_transaction_session_timeout=30s,
               temp_file_limit=1GB,app.role_secret=glob-canary-77aa}" …
    ✓ as agent (query): SELECT rolname, rolconfig FROM pg_catalog.pg_roles      (the named form is refused)
    ```
    With the original canary (`IN DATABASE`) the alias forms on PostgreSQL 16, 17 and 18, for
    agent and human, query and explain, were all **admitted** (`expected 'query' to be
    'refused'`): 36 of 36 alias cases.
- **Suggested fix.** Do not match by output name. Refuse any reference to
  `pg_catalog.pg_roles` / `pg_catalog.pg_user` that has an alias column list (`alias.colnames`)
  covering the config column's position, *or*, simpler and robust, refuse an alias column list on
  any setting-bearing relation at all (nobody needs to rename `pg_roles` columns), and keep the
  `*`/whole-row rule. Check the same for every other column-name-based refusal (a
  `pg_read_all_data` member can read the catalog column, so the parser is the only barrier).
  Add the alias forms to `admission.test.ts` and `settings-leak.int.test.ts`.

### R-02 (P2, CONFIRMED): the SEC-01 role-catalog regression test cannot fail

- **Where.** `packages/diagnostics/test/settings-leak.int.test.ts:100` and the claim in
  `exponetdb-docs/03-database-model/sql-execution-security.md` (§ test list: "no … role-catalog
  form returns either canary").
- **Failure scenario.** The role canary is set with `ALTER ROLE … IN DATABASE … SET`. Such a
  value lives in `pg_db_role_setting` with `setdatabase <> 0` and is **never** shown in
  `pg_roles.rolconfig` or `pg_user.useconfig` (those show only `setdatabase = 0`). So for the
  role-catalog forms the canary assertion (`not.toContain(ROLE_CANARY)`) is vacuous: only the
  shape assertion (`outcome.kind === 'refused'`) protects them, and it protects only the
  spellings listed. A form the list does not name (R-01) passes the parser *and* would pass the
  canary check. The document's claim that no role-catalog form returns the canary is not proven.
- **Evidence.** With `SETTING_COLUMNS` and `SETTING_BEARING_RELATIONS` emptied in
  `allowlist.ts`, `settings-leak.int.test.ts` gives `48 failed | 198 passed (246)`. Every
  failure is the `refused` shape assertion; no failure is a canary assertion
  (`grep "not to contain"`: none). See also R-01: with the global form the alias query leaks;
  with the `IN DATABASE` form the same query returns rows without the canary.
- **Suggested fix.** Add a third canary set with plain `ALTER ROLE exponetdb_reader SET …`
  (global), assert the premise (the superuser sees it in `pg_roles.rolconfig`), and add the alias
  forms of R-01. Correct the document sentence.

### R-03 (P3, CONFIRMED): SEC-07 transport classifier disagrees with the `pg` driver

- **Where.** `apps/server/src/config/env.ts:376-403` (`storeTransport`) and `:292-294`
  (`isLoopback`). The driver is `pg` 8.23.1 (`packages/control-store/src/store.ts:360`,
  `connectionString`).
- **Failure scenario.** The classifier reads the URL with WHATWG `URL`; the driver reads it with
  `pg-connection-string`. They disagree in three ways, each leaving a plaintext remote Control
  Store connection classified `local` or `verified`. The result is no warning by default, and
  under `EXPONETDB_CONTROL_STORE_TLS=require` **no refusal**:
  1. a repeated `sslmode`: `searchParams.get` takes the first value, the driver the last:
     `?sslmode=verify-full&sslmode=disable`, classified `verified`, connects with `ssl=false`;
  2. a `host` query parameter overrides the authority host in the driver:
     `postgres://u:p@127.0.0.1/x?host=db.example`, classified `local`, connects to
     `db.example` with `ssl=false`;
  3. `isLoopback` accepts any name starting with `127.`: `127.evil.example`, classified `local`.
  This is not attacker-reachable (the operator writes the URL), so P3. But the purpose of
  `require` is to refuse a misconfiguration, and these are exactly misconfigurations.
- **Evidence.** (`node` in `packages/control-store`, comparing `new URL` and
  `pg/lib/connection-parameters`):
  ```text
  postgres://u:p@db.example/x?sslmode=verify-full&sslmode=disable
    URL.hostname= db.example searchParams sslmode= verify-full   pg host= db.example ssl= false
  postgres://u:p@127.0.0.1/x?host=db.example
    URL.hostname= 127.0.0.1                                       pg host= db.example ssl= false
  postgres://u:p@127.evil.example/x
    URL.hostname= 127.evil.example                                pg host= 127.evil.example ssl= false
  ```
  In the other direction (safe, over-warning only), `PGSSLMODE` is ignored by the classifier but
  honored by the driver when the URL has no `sslmode` (`PGSSLMODE=require` gives `ssl=true`). In
  `pg` 8.23 a plain `sslmode=require`/`prefer` already verifies the certificate (`ssl={}`), so
  those are flagged as `unverified`/`plaintext` though they are verified. That is a false alarm, not
  a hole, but the docs say "`require` encrypts without proving the server's name", which is
  libpq's meaning and not this driver's.
- **Suggested fix.** Classify with the driver's own parser
  (`pg-connection-string` `parse`, or `ConnectionParameters`) and decide on the resulting `host`
  and `ssl` object. Refuse a repeated `sslmode` or a `host` parameter that is not a socket path. For
  loopback, use an IP parse (`127.0.0.0/8`, `::1`) and the literal `localhost`, not a string
  prefix. Add the three URLs above to `config.test.ts`.

### R-04 (P3, PLAUSIBLE): SEC-07 warns only in the three roles; other programs are silent

- **Where.** `apps/server/src/composition/role.ts:81-89` is the only consumer of
  `controlStoreTransport` (`grep -rn controlStoreTransport apps packages`).
- **Failure scenario.** `EXPONETDB_CONTROL_STORE_TLS` is accepted by `migrate`, `audit_maint`,
  `keyring`, `readonly_store`, `auth_operator`, `node_pki` (`env.ts:52-62`). Under the default
  (unset) those programs connect in plaintext **without any warning**. Only `require` changes
  their behavior. `control-store migrate` (as `exdb_migrate`, the most privileged login) is the
  connection where a warning matters most. The SEC report's "plaintext and unverified URLs start,
  marked, for serve and migrate" is true only for the config value, not for any output.
- **Suggested fix.** Print the same one-line warning (reason only) from every program that
  parses the URL, or document that only roles warn.

### R-05 (P3, PLAUSIBLE): break-glass expiry is still on the application clock

- **Where.** `packages/registry/src/breakglass.ts:80` (`Date.parse(grant.expiresAt) > nowMs`)
  called from `packages/registry/src/apply.ts:156`, the `break_glass` branch of the very
  `requirementMet` that SEC-04 moved to the database clock (lines 167-179), and from
  `packages/migrations-engine/src/planner.ts:1037`.
- **Failure scenario.** A serve host whose clock lags the Control Store accepts a plan under a
  break-glass grant after the grant expired by the database's clock. That stretches a
  human-only, time-boxed override, which is the same class of defect as SEC-04. The SEC report's
  "a search for other application-clock … comparisons found none" is true only for
  re-authentication. Latent while break-glass activation is refused (OD-21 open).
- **Suggested fix.** Compare `expires_at > clock_timestamp()` in SQL (in `readBreakGlassGrant` or
  in the accept transaction), and add a skew test like `accept-reauth.int.test.ts`.

### R-06 (P3, PLAUSIBLE): SEC-01 also changes the `verify.sql` profile of existing bundles

- **Where.** `admitVerifySync` shares the new rules (`packages/migrations/src/lint/lint.ts:944`).
- **Failure scenario.** A `verify.sql` that reads `pg_settings`, `SHOW <custom>` or
  `current_setting('<custom or non-allowlisted built-in>')` was valid and may already be
  applied. Examples are a check that an extension's GUC is set, or `current_setting('port')`. Now it
  is refused at lint and, if re-checked at `operation.retry_verification` or a later verify, at
  verification time. The REOSA production baseline covers 41 bundles (OD-72); this review cannot
  read them (no REOSA access by rule). No golden vector changed (`golden:check`,
  `verify:generated` pass), so the change is invisible to the frozen-artifact checks.
- **Suggested fix.** Before release, let the owner run `migration lint` over the REOSA bundle set,
  or state in the release notes that verify texts reading settings are now refused. A
  `[OBSERVED]` line in `sql-execution-security.md` saying which existing bundles were checked
  would close it.

### R-07 (P3, PLAUSIBLE): decisions labeled `[DECIDED]` without an owner decision

- **Where.** `exponetdb-docs/12-operations/deployment.md` (SEC-06 row: HSTS
  `max-age=63072000; includeSubDomains`, "[DECIDED] (maturation SEC-06)"; SEC-07 row "[DECIDED]"),
  `exponetdb-docs/10-observability/self-observability.md` (SEC-07 "[DECIDED]"),
  `open-decisions.md` OD-81 ("[DECIDED] … the engine refuses an MCP client `node.plan`,
  `node.inspect` …").
- **Failure scenario.** CLAUDE.md: "do not decide owner questions silently". Three items go
  beyond what an existing owner decision covers:
  - a two-year HSTS lifetime with `includeSubDomains` on the owner's domain is hard to undo;
  - OD-29 (c) says "no MCP tool **plans or applies** a node change; `nodes_list` and
    `node_status` read". Removing `mcp` from `node.inspect` (a read job) is a tightening the
    owner did not order. It is harmless today, because no MCP tool calls it
    (`grep node.inspect apps/server/src/interfaces/mcp` finds nothing);
  - the SEC-07 staging was decided by the orchestrating session, not the owner.

  None is unsafe, but the label claims an authority the change does not have.
- **Suggested fix.** Mark them `[PROPOSED]`/`[ASSUMPTION]` pending the owner, or list them in the
  PR body as decisions for the owner to confirm (with OD-78 to OD-82).

### R-08 (P3, observation): node scopes stay grantable but useless to MCP

- **Where.** OD-81; `packages/auth/src/oauth/catalog.ts:17`.
- **Failure scenario.** After SEC-02 a person can still consent `nodes.plan` /
  `nodes.operate:*` to an MCP client, and the engine then refuses every use. This is safe but
  misleading at consent. It is correctly recorded as OD-81; nothing to fix before OD-81 is
  decided.

## What held (attacks tried, no finding)

- **SEC-01 (other forms).** Refused on PG 16/17/18 by the parser: `SHOW ALL`, quoted and
  dotted custom names, `current_setting` with a Unicode-escape name (`U&'…\0073ecret'`), schema
  qualification, `COLLATE`, a parenthesized or computed name, a named argument, `VARIADIC`,
  `current_setting` in `FROM`, `pg_settings` (also qualified), `pg_show_all_settings()`,
  `pg_settings_get_flags()`, `query_to_xml()`, `(r).rolconfig` (field selection), `to_jsonb(r)`,
  `r.*`, `x.*` over a subquery, a CTE with `*` (also with a CTE column list), `TABLE`. The
  walker does a first pass for range references (`admission.ts:359`) before the check pass
  (`:395`), so clause order cannot hide a `*`. Over-refusal is modest. Admitted built-ins cover
  version, locale, timeouts and planner values. `port`, `data_directory`, `listen_addresses`,
  `shared_preload_libraries`, `log_statement` and the `autovacuum_*` tuning values are refused,
  which an SQL-editor user may miss, but nothing in the product sends them through the data path
  (`grep current_setting|pg_settings|SHOW` over `apps` and `packages` sources: only internal
  probes, not admitted reads).
- **SEC-02/SEC-10.** `governing()` (`packages/auth/src/authorization/engine.ts:382-408`)
  intersects the generic action's clients with the plan kind's clients. `plan.apply`,
  `plan.withdraw`, `operation.cancel` and `operation.retry_verification` are all `of_plan_kind`,
  so an MCP principal is refused `client_kind` for every node kind whoever created the plan. The
  catalog shows no `mcp` on any node mutation (`node.plan`, `node.inspect`, the eight
  `nodes.operate` kinds, plus the already human-only lifecycle and credential kinds). REST with
  an MCP token keeps the principal's client `mcp`, so the same check applies. Human flows are
  untouched: `web`, `cli` and `ci` keep what they had (before, the default list was these plus
  `mcp`). `node.prod-apply-approval` moves to version 3 and is part of `pv1`, so pending plans
  re-check as stale at deploy (acceptable: plans are short-lived; no frozen vector changed,
  `golden:check` passes).
- **SEC-04.** No other re-authentication comparison on the application clock (`grep reauthAt`;
  sessions compute `reauth_age` on `clock_timestamp()`). The skew test moves the serve clock
  both ways against the database clock, which is meaningful. Only R-05 remains.
- **SEC-05.** Errors before consent for automatically approved CIMD/DCR clients now give a local
  page with the fixed reason `request_invalid`, which echoes no parameter. Admin-approved,
  first-party and pre-registered clients redirect as before. `approved_by_identity_id` is
  cleared on automatic approval and on a metadata change under open registration
  (`registry.ts:270`, `:421`). A redirect to an unreviewed URI now needs a person's consent
  decision (`consent.ts` `decideConsent`), which matches RFC 9700 §4.11.2. No other parameter
  produces a redirect before consent.
- **SEC-06.** The header depends only on the configured public origin, not on the request
  scheme or forwarded headers, so a proxy cannot switch it off. UAs ignore it over plain HTTP
  (RFC 6797 §8.1), so the plain listener behind the proxy is harmless. It is never sent on the
  internal listener.
- **SEC-07 credentials.** The startup log carries `component` and `reason` only, and config
  errors carry a variable name and a reason, never the value.

## Commands run

```text
$ bash tooling/dev/cloud-session.sh                       # EXIT 0 (Node 24, Docker, PG 16/17/18)
$ git fetch origin xolo/eloquent-archimedes-17t124
$ git diff --stat origin/xolo/eloquent-archimedes-17t124...HEAD   # 42 files, +1761 -61
# R-01 parser probe (scratch test in packages/postgres/test, deleted after the run)
$ bunx vitest run test/zz-probe.test.ts                   # alias form ADMIT, 40+ other forms REFUSE
# R-01/R-02 real PostgreSQL (scratch copy of settings-leak.int.test.ts, deleted after the run)
$ source /root/exdb-testenv.sh && bunx vitest run --config vitest.integration.config.ts test/zz-bypass.int.test.ts
  original canary: 36 alias cases admitted (PG 16/17/18 x agent/human x query/explain)
  global role canary: alias query returned app.role_secret=glob-canary-77aa
# R-03 driver comparison (node script in packages/control-store, deleted after the run)
$ node zz.cjs                                             # output quoted in R-03
# Affected suites and repository checks (all on this commit, unmodified)
$ bun run typecheck                 # 29 successful
$ bun run check                     # 2476 files, no fixes
$ bun run boundaries                # boundaries hold (44 components)
$ bun run secrets                   # no secrets in 3468 tracked files
$ bun run verify:generated          # up to date (10 files)
$ bun run golden:check              # intact (16 files, all locked)
$ packages/postgres unit            # 12 files, 1583 passed
$ packages/auth unit                # 9 files, 130 passed
$ packages/policy unit              # 9 files, 126 passed
$ packages/registry unit            # 2 files, 12 passed
$ packages/contracts unit           # 21 files, 222 passed
$ apps/server unit                  # 17 files, 224 passed
$ packages/migrations unit          # 9 files, 397 passed
$ packages/postgres integration     # 13 files, 498 passed
$ packages/diagnostics integration  # 7 files, 466 passed (settings-leak included)
$ packages/registry integration     # 7 files, 59 passed
$ packages/auth integration         # 10 files, 148 passed (oauth-flow included)
$ apps/server integration: node-operations, server, gateway, mcp-plans, mcp, mcp-smoke,
  mcp-adversarial, mcp-data, http-raw-statement, http-wave8-sql, http-auth, http-nodes,
  http-breakglass                   # 13 files, 173 passed
$ apps/server conformance           # 2 files, 5 passed
Not run: the full `bun run test:integration`, lab, e2e, host suites, `smoke:image`.
```

## Revert checks (each source change reverted alone, then restored with `git checkout`)

```text
SEC-05 authorize.ts `verified ?` -> `true ?`   oauth-flow.int: 1 failed | 36 passed   (fails: good)
SEC-06 app.ts `if (hsts)` -> `if (false)`      http.test:      1 failed | 8 passed    (fails: good)
SEC-04 registry/src/apply.ts from the base     accept-reauth.int: 2 failed | 1 passed (fails: good)
SEC-02 contracts/src/actions.ts from the base  delegation-matrix: 3 failed | 29 passed (fails: good)
SEC-01 role column rules emptied               settings-leak.int: 48 failed, all shape assertions,
                                               none a canary assertion (see R-02)
```

No existing test was skipped or weakened. One existing assertion was retargeted
(`data-read.int.test.ts`: `pg_settings` -> `pg_stat_database` as the readable catalog example),
which follows from the intended behavior change.
