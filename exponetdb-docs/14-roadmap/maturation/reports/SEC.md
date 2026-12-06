# SEC workstream report: security findings SEC-01 to SEC-10

| | |
|---|---|
| Date | 2026-12-05 |
| Branch | `feat/maturation-security` (no pull request; the orchestrating session integrates) |
| Input | [`../discovery/security.md`](../discovery/security.md) |
| Accepts | nothing: no gate is passed by this report |

Labels as in the [initiative README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**
(executed in this container against the Docker PostgreSQL 16, 17 and 18 matrix and the local
Control Store), **NOT EXECUTED**. Every fix has a regression test that was run **without** the
fix (the source change stashed) and failed, then passed with it.

## Summary

| Finding | Sev | Result | Commit |
|---|---|---|---|
| SEC-01 settings leak through `SHOW` / `current_setting` | P2 | IMPLEMENTED, TESTED LOCALLY | `4eea84b` |
| SEC-02 OD-29 (c) not structural | P3 | IMPLEMENTED (engine), TESTED LOCALLY; consent side opened as OD-81 | `ac6bad0`, `3d1ea4e` |
| SEC-10 `packages.apply_update` outside the production approval rule | P3 | IMPLEMENTED, TESTED LOCALLY | `ac6bad0` |
| SEC-04 registry re-authentication window on the application clock | P3 | IMPLEMENTED, TESTED LOCALLY | `46023a8` |
| SEC-06 no HSTS | P3 | IMPLEMENTED, TESTED LOCALLY | `206b7a7` |
| SEC-07 plaintext Control Store accepted | P3 | IMPLEMENTED (staged: warn by default, `require` refuses, `disable` acknowledges), TESTED LOCALLY; refusal by default is **OD-82** | `a8032a1`, `edde3a2` |
| SEC-05 open redirect through auto-approved OAuth clients | P3 | IMPLEMENTED, TESTED LOCALLY | `8ebcd71` |
| SEC-03 four eyes through one's own agent | P3 | no behavior change; **OD-78** | `3d1ea4e` |
| SEC-09 targeted lockout | P3 | no behavior change; **OD-79** | `3d1ea4e` |
| SEC-08 permissive defaults | P3 | documented (threat model §3a); key lifetime **OD-80** | `3d1ea4e` |

New open decisions: **OD-78, OD-79, OD-80, OD-81, OD-82**; provisional decisions D-SEC-1 to D-SEC-5 (owner check) (OD-74 to OD-77 are left to the break-glass
report's proposals, as instructed).

## SEC-01: settings readable only from an allowlist

**What changed** (`packages/postgres/src/parser/admission.ts`, `allowlist.ts`; data read and
`verify.sql` alike):

- `SHOW <name>` admitted only for `READABLE_SETTINGS` (about 80 built-in, non-secret GUCs,
  case-insensitive); `SHOW ALL`, every custom (dotted) setting, `primary_conninfo` and
  `ssl_passphrase_command` refused (reason `setting`).
- `current_setting(…)` admitted only with a string-constant first argument (optionally `::text`)
  naming a readable setting; a computed name, a column, `VARIADIC`, a named argument and the
  attribute form `t.current_setting` are refused.
- `pg_settings`, `pg_file_settings`, `pg_hba_file_rules`, `pg_ident_file_mappings` join the
  secret relations (`relation_secret`). `pg_show_all_settings()`, `pg_show_all_file_settings()`
  and `set_config()` were never allowlisted (now tested).
- `pg_roles.rolconfig` and `pg_user.useconfig` refused by column name; `*`, `r.*`, `TABLE` and
  whole-row references in a statement that reads `pg_roles` or `pg_user` refused (they would
  carry `rolconfig`). Other role columns stay readable.
- `pg_options_to_table()` stays allowed: it only reshapes an array the caller can already read.
- Behavior change for users: `SELECT … FROM pg_catalog.pg_settings` is now refused; the TC-014
  advice test uses `pg_stat_database` instead. Residual, documented: function-level settings
  (`pg_proc.proconfig`, `pg_get_functiondef()`) stay readable because security reviews need
  them.

**Tests**

```text
$ cd packages/postgres && bunx vitest run test/admission.test.ts
  Tests 802+ passed (new: 34 refused settings forms x 3 majors, 5 settings views x 3,
  4 settings functions x 3, admitted built-ins and role reads, the verify profile)
$ cd packages/postgres && bunx vitest run            # 12 files, 1583 passed
$ source /root/exdb-testenv.sh
$ cd packages/diagnostics && bunx vitest run --config vitest.integration.config.ts test/settings-leak.int.test.ts
  246 passed (PG 16, 17, 18: database-level and role-level canary, 20 forms x agent/human x
  query/EXPLAIN, readable built-ins still answered)
  without the fix: 192 failed; e.g. SHOW "app.settings.jwt_secret" returned the canary in rows
$ cd packages/diagnostics && bunx vitest run && bunx vitest run --config vitest.integration.config.ts
  168 passed; 7 files, 466 passed
$ cd packages/migrations && bunx vitest run            # 397 passed
$ cd apps/server && bunx vitest run --config vitest.integration.config.ts \
    test/mcp-adversarial.int.test.ts test/mcp-data.int.test.ts \
    test/http-raw-statement.int.test.ts test/http-wave8-sql.int.test.ts   # 57 passed
```

Docs: `sql-execution-security.md` §2.1 and §5, threat model T33.

## SEC-02 and SEC-10: node kinds refused to MCP by the engine; package updates need approval

**What changed**

- `packages/contracts/src/actions.ts`: `node.plan`, `node.inspect` and every `nodes.operate`
  kind (`postgres.config.apply`, `.reload`, `.restart`, `.tls.rotate`, `.roles.apply`,
  `.extensions.apply`, `.hba.apply`, `packages.apply_update`) name the client kinds
  `web, cli, ci` (no `mcp`); `postgres.roles.verifier.set` was already human-only. Because
  `plan.apply`, `plan.withdraw` and `operation.cancel` take their clients from the plan's kind,
  the engine refuses an MCP caller at admission (`client_kind`, `PERMISSION_DENIED`) for any node
  plan, also one in its own name. `catalog.json` regenerated (`bun run generate`).
- `packages/policy/src/catalog/nodes.ts`: `packages.apply_update` in `NODE_APPLY_KINDS`;
  `node.prod-apply-approval` version 3.
- Not changed (owner question, **OD-81**): `nodes.plan` and `nodes.operate:*` stay MCP-grantable
  at consent.

**Tests**

```text
$ cd packages/auth && bunx vitest run test/delegation-matrix.test.ts
  32 passed (new: every node kind x apply/withdraw/cancel for MCP refused with client_kind;
  node.plan/node.inspect refused; CLI control case allowed; catalog has no mcp on node kinds)
  without the fix: 3 failed
$ cd packages/policy && bunx vitest run
  126 passed (new: every nodes.operate kind is under the rule; prod package update requires
  an approval); without the fix: 3 failed
$ cd apps/server && bunx vitest run --config vitest.integration.config.ts test/node-operations.int.test.ts -t SEC-02
  1 passed: an MCP caller cannot plan a node change; a node plan written in its own name
  (as a future MCP planner would) cannot be applied or withdrawn; no operation exists
  without the fix: failed (planning resolved instead of refusing)
$ contracts 222, auth 130, policy 126, application 79, apps/server 218 unit tests passed
$ apps/server node-operations, mcp-plans, mcp, mcp-smoke integration: 52 passed
$ packages/auth access, oauth-flow integration: 56 passed
$ bun run verify:generated   # up to date
```

The MCP transport itself (`/mcp` `plan_apply`) was not driven with a node plan: no tool can
create one, so the application-level test stands in for it (NOT EXECUTED at the transport).

Docs: `policy-engine.md` (rule version 3), `05-mcp/tool-catalog.md`, `operations-engine.md`,
`credentials-and-roles.md`.

## SEC-04: re-authentication window on the database clock

**What changed**: `packages/registry/src/apply.ts` `requirementMet` compares `reauthAt` with
`clock_timestamp()` inside the accept transaction (`now - reauthAt <= make_interval(secs)`, a
future time never fresh). Local to the clock source; nothing else in the file changed. A search
for other application-clock re-authentication comparisons found none (`freshProof`, access
apply and approvals already use the database clock).

**Tests**

```text
$ cd packages/registry && bunx vitest run --config vitest.integration.config.ts test/accept-reauth.int.test.ts
  3 passed: serve clock 5 min behind, 8-min-old proof refused; 10 min ahead, 1-min-old proof
  accepted; window and future time on a correct clock. Without the fix: 2 failed
$ packages/registry unit 12 passed, integration 7 files 59 passed
$ apps/server http-nodes, http-breakglass integration: 14 passed
```

Docs: `authorization.md` (policy step).

## SEC-06: HSTS

**What changed**: `apps/server/src/interfaces/http/app.ts` sets
`strict-transport-security: max-age=63072000; includeSubDomains` on every public response when
`HttpDeps.publicUrl` is `https` (passed from the serve configuration in `run-role.ts`); never on
the internal listener or a plain-HTTP origin. No `preload`.

**Tests**: `apps/server/test/http.test.ts` 9 passed (health, readiness and a 404 carry it for
`https`; `http://127.0.0.1`, `http://localhost`, unset and the internal listener do not);
without the fix 1 failed. Docs: `deployment.md` §2, threat model T23.

## SEC-07: Control Store transport (staged rollout)

First built (`a8032a1`) as a refusal by default; changed after the orchestrating session's
review (a P3 hygiene finding must not turn the next routine deploy of `reos-01` into an outage)
into a staged, non-breaking rollout (commit `edde3a2`):

**What changed** (`apps/server/src/config/env.ts`, `composition/role.ts`): every program that
takes `EXPONETDB_CONTROL_STORE_URL` classifies the connection as `local` (loopback or a Unix
socket), `verified` (`sslmode=verify-full`), `acknowledged`, `plaintext` (no `sslmode`,
`disable`, `prefer`, `allow`) or `unverified` (`require`, `verify-ca`).
`EXPONETDB_CONTROL_STORE_TLS`:

- **unset** (default): `plaintext` and `unverified` still start. Each role logs
  `startup.control_store_transport` once (fields `component`, `reason`; never the URL), and its
  degrading readiness check `control_store_transport` warns `control_store_plaintext` or
  `control_store_unverified` (internal `/healthz/detail`; the role is `degraded`, HTTP 200,
  never `not_ready`);
- **`require`**: those URLs refuse startup (`tls_required`, `tls_verify_full_required`);
- **`disable`**: plaintext on a private network is acknowledged; no warning, no finding.

Loopback, Unix sockets and `verify-full` are unaffected by every setting. The CLI lab
(`apps/cli/src/lab/stack.ts`), `tooling/smoke/roles.sh` and `deploy/env/*.env.example` set
`disable` explicitly. Refusal by default is a planned breaking change: **OD-82**.

**Deployment note (owner)**: no action is needed for the next deploy. Setting
`EXPONETDB_CONTROL_STORE_TLS=disable` on the `reos-01` resources removes the warning and is
needed before OD-82's refusal default ships.

**Tests**

```text
$ cd apps/server && bunx vitest run test/config.test.ts
  20 passed: warn-by-default (plaintext and unverified URLs start, marked, for serve and
  migrate), require -> refusal (serve, worker, migrate), disable -> acknowledged and no finding,
  loopback, ::1, Unix socket and verify-full unaffected under every setting, a wrong value refused
$ source /root/exdb-testenv.sh
$ cd apps/server && bunx vitest run --config vitest.integration.config.ts test/server.int.test.ts test/gateway.int.test.ts
  16 passed; new: serve with a plaintext transport starts, is degraded with HTTP 200, the
  detail shows control_store_transport warn control_store_plaintext, exactly one startup warning
  without the URL; with acknowledged, no warning and the check passes; the default serve run
  shows the check passing. Without the role change: the new test failed
$ apps/server unit 224 passed; apps/cli unit 231 passed
$ bash tooling/smoke/roles.sh <runtime image>   # passed with disable, see "Final checks"
```

## SEC-05: no open redirect at `/oauth/authorize`

**What changed** (`packages/auth/src/oauth/authorize.ts`): after the client and redirect URI are
established, request errors redirect to the URI only when it is verified: first-party,
pre-registered, or administrator-approved (`approvedBy` not null; cleared when the security
metadata changes). An automatically approved CIMD or DCR client gets the local error page with
the existing reason `request_invalid` (the Web App already renders it; `apps/web` untouched). A
valid request still goes to consent, where the redirect host is shown.

**Tests**

```text
$ cd packages/auth && bunx vitest run --config vitest.integration.config.ts test/oauth-flow.int.test.ts
  37 passed (new: a DCR client approved through approveAutomatically gets local error pages for
  repeated state, foreign resource, unholdable scope, bad PKCE, fragment mode and an implicit
  request; its valid request reaches consent; an admin-approved client still redirects)
  without the fix: 1 failed
$ packages/auth oauth-flow, oauth-clients, oauth-service, oauth-device: 75 passed
$ cd apps/server && bunx vitest run --config vitest.conformance.config.ts      # 5 passed
$ apps/server http-auth, http-stepup, http-registry-tier, mcp-smoke integration: 50 passed
```

Docs: `05-mcp/oauth.md` §4, `error-model.md`, threat model (mix-up and open redirect).

## SEC-03, SEC-09, SEC-08: open decisions and documentation

- **OD-78** (SEC-03): with `approval.self-approval` `allowed: false`, count the plan's person as
  self whatever client proposed it; recommendation (a).
- **OD-79** (SEC-09): a lockout bars only the password factor; recommendation (b), recheck with
  OD-21.
- **OD-80** (SEC-08): at most 90 days for keys and machine grants holding a `:prod` scope; the
  365-day ceiling is a Wave 3B decision, so it is not changed silently; recommendation (b).
- **OD-81** (SEC-02 consent side): node scopes not MCP-grantable; recommendation (a).
- `threat-model.md` §3a lists the permissive defaults (open registration, plain listener behind
  the proxy, Control Store transport, grant and key lifetimes, self-approval, lockout, node scopes
  at consent, nonprod agent data reads) with why and how to tighten.

## Review REV-SEC: findings and resolution

The independent review ([`../reviews/REV-SEC.md`](../reviews/REV-SEC.md) on
`feat/maturation-review-sec`) gave **merge after fixes**. `origin/main` (PR #79) was merged into
this branch first (`0f5ff8f`).

| Finding | Sev | Resolution | Commit | Tests (each fails without its fix) |
|---|---|---|---|---|
| R-01 column alias list renames `rolconfig`/`useconfig` (SEC-01 bypass) | P2 | **Fixed structurally.** In a data read that touches `pg_roles` or `pg_user`, every column alias list (relation, join, subquery, function, CTE column list) is refused; the `*`/whole-row rule stays. Same class closed for masking: `sensitiveReference` refuses a column alias list whenever a masked column is in scope (`accounts AS a(id, e) WHERE e LIKE …` was an oracle before). Relation-level refusals (`pg_authid`, `pg_db_role_setting`, …) are name-independent already | `f6e4a7e` | `admission.test.ts` (8 alias forms x 3 majors), `sensitive.test.ts` (4), `settings-leak.int.test.ts` (5 alias forms x agent/human x query/EXPLAIN x PG 16/17/18: 60 leak the canary before), `data-read.int.test.ts` (2 masking oracles) |
| R-02 vacuous role canary | P2 | **Fixed.** A global `ALTER ROLE exponetdb_reader SET` canary; the premise asserts `pg_roles.rolconfig` and `pg_user.useconfig` show it; reset in `afterAll`. Document sentence corrected | `f6e4a7e` | `settings-leak.int.test.ts`: 306 pass after; before the fix 60 fail on the canary assertion itself |
| R-03 classifier disagrees with the `pg` driver | P3 | **Fixed.** Classification with `pg-connection-string` 2.14.1 (the driver's parser, files not read) on its resulting `host` and `ssl`; loopback only literal `localhost`, `127.0.0.0/8`, `::1` or a socket (also for the public URL's http exception). Driver semantics documented: `prefer`/`require`/`verify-ca`/`ssl=true` verify; `uselibpqcompat` and `no-verify` do not | `47fb674` | `config.test.ts`: repeated `sslmode`, `?host=` override, `127.evil.example`, `ssl=0`, `uselibpqcompat`, `no-verify`, `127.10.0.3` |
| R-04 only roles warn | P3 | **Fixed.** Every one-shot program (migrate, status, audit, keyring, node-pki, auth operator) logs the same `startup.control_store_transport` warning | `47fb674` | `command-transport.test.ts` (warn by default, quiet with `disable`, exit 2 with `require`, no password in output) |
| R-05 break-glass expiry on the app clock | P3 | **Not changed here** (break-glass session's file, as instructed) | — | — |
| R-06 verify profile could break applied bundles | P3 | **Assessed: yes**, `analyzeVerifyFile` admits applied verify texts again in `reverify`, `resume` and the production baseline's coverage, so a text reading a setting, `pg_settings` or `rolconfig` would stop re-verifying. **Fixed** by scoping the SEC-01 settings rules to the data-read profile; `verify.sql` is as before SEC-01 (`[OPEN: D-SEC-4]`). REOSA bundles were not read (rule) | `47fb674` | `admission.test.ts` pins both profiles on 16/17/18; migrations unit 397, migrations-engine `engine`, `legacy-baseline-verify` int 69 pass |
| R-07 owner-less `[DECIDED]` labels | P3 | **Fixed.** HSTS lifetime and subdomains, `node.inspect` for MCP, SEC-07 staging, the verify scope and the `pg_settings` refusal are marked `[OPEN: D-SEC-n]` (REV-SEC N-3: `[PROPOSED]` is no statement mark of CLAUDE.md); rows D-SEC-1 to D-SEC-5 in [`../decisions.md`](../decisions.md) (owner check yes) | `e0942e6` | — |
| R-08 node scopes still grantable at consent | P3 | Unchanged; OD-81 | — | — |
| N-1 (re-review) parser pin could diverge from the driver's copy | P3 | **Fixed** by a test: `apps/server` pins `pg-connection-string` 2.14.1; the test resolves the copy `apps/server` uses and the one `pg` (through `packages/control-store`) resolves and requires both and the pin to be the same version | — | `apps/server/test/store-transport-driver.test.ts` |
| N-3 (re-review) `[PROPOSED]` is no statement mark | P3 | **Fixed.** The provisional decisions are referenced as `[OPEN: D-SEC-1]` to `[OPEN: D-SEC-5]` in the documents | — | — |

Commands after the fixes (this container, Docker matrix restarted after the daemon stopped):

```text
$ packages/postgres unit                    # 12 files, 1619 passed
$ packages/diagnostics unit / integration   # 168 / 7 files 526 passed (settings-leak 306)
$ packages/migrations unit                  # 397 passed
$ packages/migrations-engine engine + legacy-baseline-verify integration   # 69 passed
$ apps/server unit                          # 18 files, 226 passed
$ apps/server server, gateway, mcp-data, http-raw-statement integration   # 35 passed
$ bun run typecheck / check / boundaries / licenses / secrets / golden:check / verify:generated
                                            # all green
$ bun run --cwd apps/server bundle && docker build (walkthrough runtime) && bash tooling/smoke/roles.sh
                                            # smoke test passed: three roles
```

## Final checks

```text
$ bun run check            # biome: 2476 files, no fixes
$ bun run typecheck        # 29 tasks successful
$ bun run boundaries       # boundaries hold (44 components)
$ bun run golden:check     # golden vectors intact (16 files, all locked)
$ bun run golden:history origin/main   # 453 vectors unchanged, 21 frozen bundles identical,
                                       # 41 MCP tool versions unchanged
$ bun run secrets          # no secrets in 3467 tracked files
$ bun run verify:generated # up to date (10 files)
$ bun run smoke:image      # NOT EXECUTED as written: `docker build` of the repository
                           # Dockerfile cannot download packages through this sandbox's
                           # proxy (SELF_SIGNED_CERT_IN_CHAIN), an environment limit
$ bun run --cwd apps/web build && bun run --cwd apps/server bundle
$ docker build -f tooling/dev/walkthrough/Dockerfile.runtime -t exponetdb:sec-smoke <bundle>
$ bash tooling/smoke/roles.sh exponetdb:sec-smoke
  smoke test passed: three roles from exponetdb:sec-smoke (migrate, serve, worker and gateway
  healthy against a Control Store container reached by name with
  EXPONETDB_CONTROL_STORE_TLS=disable; graceful shutdown, exit 0)
```

## Not done

- MCP transport-level test of a node plan apply (no tool can create one; covered at the
  application level).
- `mcpGrantable` of node scopes (OD-81), the four-eyes column (OD-78), the lockout change
  (OD-79), the production key ceiling (OD-80): owner decisions.
- The full `bun run test:integration` and the lab/e2e/host suites were not run; the affected
  suites listed above were. CI has not run on this branch.
