# Security discovery: authorization, secrets and defaults (maturation initiative)

Status: discovery, analysis only. No production code or existing document was changed, and nothing
was committed. Date: 2026-12-05. Baseline: `fc6e580b` (branch `xolo/eloquent-archimedes-17t124`).
Method: adversarial reading of the code paths listed in §1, a route-to-action mapping of every
REST route and MCP tool, and throwaway proofs against the local Docker PostgreSQL 17 matrix
(`/root/exdb-testenv.sh`). No real host was contacted. The ExponetDB and Coolify MCP tools were not
used.

Labels: **VERIFIED** means reproduced with a test or command. **CONFIRMED-BY-READING** means traced
through the code. **SUSPECTED** means plausible but not traced to the end. Severity runs from P0
(critical, exploitable) through P1 (high) and P2 (medium) to P3 (low or hygiene). Statement marks
follow the repository convention: [OBSERVED], [DECIDED], [ASSUMPTION], [OPEN].

## 0. Summary

No P0 or P1 was found. The central engine is applied consistently. Every one of the 224 REST
routes and all 28 MCP tool handlers reach `packages/application`, and the application authorizes
them with the contract action, a subject resolved on the server, and live grants. The sessions,
CSRF, bearer, refresh-rotation, step-up and approval machinery hold up against the attacks tried
(§4). The real findings sit at the edges: one data-path leak, and several places where a decided
rule holds only because of a second, unrelated check.

| Id | Sev | Label | Finding |
|---|---|---|---|
| SEC-01 | P2 | VERIFIED | The data-read path admits `SHOW <name>` and `current_setting(<name>)`, which return database-level custom settings such as a Supabase-style `app.settings.jwt_secret`. The designed denial of `pg_db_role_setting` is bypassed, and masking does not apply. |
| SEC-02 | P3 | VERIFIED (engine), CONFIRMED-BY-READING (end to end) | OD-29(c), "no MCP tool applies a node change", is not structural. `plan_apply`, `plan_withdraw` and `operation_cancel` take any plan kind; the engine allows an MCP grant holding `nodes.operate:nonprod` to apply node plans; `nodes.plan` and `nodes.operate:*` are MCP-grantable. Only the plan-actor binding in `acceptPlan` and the absence of an MCP node planner stop it. |
| SEC-03 | P3 | CONFIRMED-BY-READING | With `approval.self-approval` set to `allowed: false` (four eyes), a person can still approve their own change by proposing it through their own MCP client. A plan proposed by an agent is never a self-approval (OD-9). |
| SEC-04 | P3 | CONFIRMED-BY-READING | The re-authentication requirement of registry and node plans is checked at accept against the application clock, not the database clock (`registry/src/apply.ts:170`). |
| SEC-05 | P3 | CONFIRMED-BY-READING | Under the default `open` registration, `/oauth/authorize` is an open redirector: an auto-registered DCR or CIMD client gets its error responses redirected to its own URI before any user interaction (RFC 9700 §4.11.2). |
| SEC-06 | P3 | CONFIRMED-BY-READING | No `Strict-Transport-Security` header is set anywhere in the server. |
| SEC-07 | P3 | CONFIRMED-BY-READING | The Control Store URL is accepted without TLS. Nothing requires `sslmode=verify-full` or flags plaintext. |
| SEC-08 | P3 | CONFIRMED-BY-READING | Permissive defaults: registration `open` (decided, OD-5 revised), `0.0.0.0:8080` plain HTTP, grant and API-key ceilings of 90 and 365 days (§6). |
| SEC-09 | P3 | CONFIRMED-BY-READING | Anyone can lock a known account: 10 failures in 15 minutes lock the `acct` and `idn` buckets for 15 minutes, and the lockout notification reaches no one (OD-21 is open). This is a documented trade-off. |
| SEC-10 | P3 | CONFIRMED-BY-READING | `packages.apply_update`, a `nodes.operate` node operation, is missing from `NODE_APPLY_KINDS`. On production it would need no approval. The finding is latent: the kind has no planner yet (wave "after 9"). |

Required commands: `bun run secrets` passed and `bun run boundaries` passed (§8).

## 1. Scope read

- **Code**:
  - `packages/auth`: the authorization engine, scopes, delegation, approvals, sessions, bearer
    tokens, step-up, rate limits, and the OAuth authorize, token, consent, device, registry and
    fetch modules.
  - `packages/contracts` (actions, scopes, roles, routes, OAuth limits) and `packages/policy`
    (access, migration and node rules).
  - The `packages/application` authorize, plan, apply, withdraw, cancel and decide paths,
    `packages/operations` accept and plans, and `packages/registry` apply.
  - The `apps/server` HTTP, MCP and gateway interfaces and `config/env.ts`.
  - The `packages/postgres` parser, session and bootstrap; the `packages/diagnostics` data-read
    executor; `packages/observability` redaction; the `packages/control-store` store; and
    `packages/nodes` gateway.
- **Docs**: `08-auth-and-security/*`, `05-mcp/oauth.md` and `tool-catalog.md`,
  `sql-execution-security.md`, OD-5, OD-9, OD-13 and OD-29, `PRE-WAVE-11-REVIEW.md` (W9-04, TC-1a,
  VC-1g), and the verification-campaign authorization matrix and `decisions-D1.md`.
- **Not re-audited in depth**:
  - `apps/web`: it renders and calls REST only. The CSP is in §4.
  - The Go agent's TLS client.
  - `packages/secrets` beyond its call sites.

## 2. Route and tool coverage (task 1)

[OBSERVED] Method:

1. A script imported `servedRoutes()` from `apps/server/src/interfaces/http/api.ts` with
   `--conditions=@exponetdb/source` and dumped every served route with its operation id, contract
   action and `auth` kind. Result: 224 routes, in
   `/tmp/claude-0/s/203971440013/scratchpad/security/routes.tsv`.
2. A second script (`map2.py`) followed each `HANDLERS` entry into the `packages/application`
   method it calls, including sub-services such as `app.backups.*` and `app.performance.*`. It
   checked that the action the application authorizes equals the route's contract action.
   - Result: 218 of 224 matched mechanically.
   - The 6 that did not were checked by hand. Five pass the action as a parameter:
     `planIdentityChange(kind)` for the enable and erase plans, and `registry.planTargetStateChange(kind)`
     for suspend, resume and decommission. Each authorizes `<kind>`, which equals the contract action.
   - The sixth, `getRawStatement`, authorizes `statement.raw.get` inside the raw-statement service,
     and the diagnostics side filters by `current_database()`.
3. Auth kinds across the routes: 175 `fixed` permissions, 29 `self` (the caller's own sessions,
   credentials and enrollment), 12 `public` (sign-in ceremonies, OAuth protocol endpoints,
   metadata), 4 `of_plan_kind`, 4 `read_of_kind` and 3 `own_grant`.
   - Each `public` route authenticates by its own protocol: a password or passkey ceremony, the
     OAuth code, refresh or device grant, or client assertion.
   - Each `self` route binds the identity to the session and never to a path parameter.

[OBSERVED] Subjects: path ids are resolved on the server and bound to their parents.

- Backup and restore ids are read with `cluster_id = $clusterId`.
- Raw statements are filtered to the target's database.
- Plan and operation actions authorize on `subjectOf(plan)`, which is read from the stored plan,
  never from the request.
- A restricted delegated grant denies everything except reads of the installation itself
  (`delegation.ts`, `restrictionDenial`), and it fails closed on an unknown subject.
- Audit search applies per-target authorization for restricted grants.

[OBSERVED] MCP: each of the 28 tool handlers in `apps/server/src/interfaces/mcp/registry.ts` calls
an application method with the MCP caller. The application authorizes with resource `mcp`, the
grant's scopes and its tier restrictions. `usable()` only filters the tool list; it is not an
authority. Approvals, break-glass, credentials and access changes have no tool.
`approval.approve` refuses client kind `mcp` in the engine, and the Control Store refuses
`approver_client <> 'web'`; `access.int.test.ts` case 2 tests both.

[OBSERVED] Plan apply, withdraw and cancel are bound to the plan's creator: identity, client kind
and registered client id. The bindings are `acceptPlan` (`operations/src/accept.ts:194-204`, using
`sameCaller`), `withdrawPlan` (`plans.ts:394-401`) and `cancelOperation`
(`application.ts:2011-2021`). No caller can consume or cancel another principal's plan, and that
includes another client of the same person.

## 3. Findings

### SEC-01 (P2, VERIFIED): custom settings leak through `SHOW` and `current_setting`

**Where:**

- `packages/postgres/src/parser/admission.ts:555-563` admits every `VariableShowStmt` with no name
  check.
- `packages/postgres/src/parser/allowlist.ts:253` allowlists `current_setting` for any argument.
- The denylist `SECRET_CATALOG_RELATIONS` (`admission.ts:146-163`) refuses `pg_db_role_setting`,
  because that catalog holds `ALTER DATABASE/ROLE ... SET` values. The same values are readable
  through the two paths above.

**Scenario:** Supabase-origin databases commonly carry `ALTER DATABASE ... SET
"app.settings.jwt_secret"` and similar values; this is the legacy pattern, and REOSA is
Supabase-origin.

1. An MCP agent holds `data.read:nonprod`. Data reads are enabled for nonprod by default (OD-13).
   On production, a human holds `data.read:prod`.
2. The agent calls `sql_query` with `SHOW "app.settings.jwt_secret"` or
   `SELECT current_setting('app.settings.jwt_secret')`.
3. The query returns the JWT signing secret.
4. With that secret, the caller can mint a `service_role` token for the consumer's PostgREST and
   write to the database. That defeats "ExponetDB never writes outside the migration engine" by
   leaving the control plane entirely.
5. Column masking (`sensitiveColumns: ['*secret*']`) did not redact the `SHOW` column or an aliased
   `current_setting` column.

If a registered target holds such a setting, this is effectively P1 for that target. I did not
check any real target.

**Proof:** `/tmp/claude-0/s/203971440013/scratchpad/security/settings-leak.ts`, run from
`packages/diagnostics` with `bun --conditions=@exponetdb/source`. It uses the real `exponetdb_reader`
on PostgreSQL 17, `executeDataRead` with `callerClass: 'agent'`, and a canary set by
`ALTER DATABASE ... SET "app.settings.jwt_secret"`:

```text
SHOW "app.settings.jwt_secret"                          -> kind=query   leaksCanary=true
SHOW ALL                                                -> kind=query   leaksCanary=false
SELECT pg_catalog.current_setting('app.settings.jwt_secret') AS v -> kind=query leaksCanary=true
SELECT name, setting FROM pg_catalog.pg_settings WHERE name LIKE 'app.%' -> leaksCanary=false
SELECT setconfig FROM pg_catalog.pg_db_role_setting     -> kind=refused leaksCanary=false
```

`SHOW ALL` and `pg_settings` hide placeholder GUCs; the targeted forms do not.

**Existing coverage:** `packages/postgres/test/admission.test.ts:27-28` asserts that `SHOW work_mem`
and `SHOW ALL` are admitted, and `:412` asserts that `pg_db_role_setting` is refused. No test sets
a database-level secret and reads it back.

**Fix:**

- Admit `SHOW` only for an allowlist of built-in, non-secret GUCs, and refuse any dotted
  (custom) name.
- Admit `current_setting` only with a constant first argument from the same allowlist, and refuse
  the two-argument form with a non-constant name.
- Document both in `sql-execution-security.md` §5 next to the catalog denylist.

**Regression tests:**

- Add refusal cases to `admission.test.ts`.
- Add a `packages/diagnostics` int test, a port of the proof script, that sets a database-level and
  a role-level placeholder canary on PostgreSQL 16, 17 and 18. The test asserts that no admitted
  statement returns either canary, for the agent and human caller classes and for `EXPLAIN` forms.

### SEC-02 (P3): OD-29(c) holds by accident, not by construction

**Where:**

- `apps/server/src/interfaces/mcp/registry.ts:251-252,275`: `plan_apply`, `plan_withdraw` and
  `operation_cancel` pass any `planId` or `operationId` through.
- `packages/contracts/src/scopes.ts:113-114`: `nodes.plan` is `delegable` and
  `nodes.operate:nonprod` is `tiered`, so both are `mcpGrantable: true`.
- `packages/contracts/src/actions.ts:822-831`: `node.plan` allows every client kind.
- `05-mcp/tool-catalog.md:170` says "no node plans, OD-29".

**Engine proof:** `/tmp/claude-0/s/203971440013/scratchpad/security/mcp-node-apply.ts` gives an
operator's global grants and an MCP-delegated principal with `nodes.operate:nonprod` and
`nodes.read`. `plan.apply` is ALLOWED for `postgres.restart`, `postgres.hba.apply`,
`postgres.roles.apply` and `packages.apply_update`. `node.plan` is denied only because the scope
was absent.

**What stops it today:**

- `acceptPlan` refuses a caller that is not the plan's creator (`PLAN_BINDING_ACTOR`).
- No MCP tool creates a node plan.
- MCP tokens carry the `mcp` resource only, so `/api/v1` is out of reach.

Remove any one of these (for example, a future MCP planner tool), and OD-29 silently stops holding.
Consent can already hand an MCP client node scopes that have no legitimate MCP use.

**Coverage:** `packages/contracts/test/interfaces.test.ts:347` only asserts that `node_plan` is not
a tool.

**Fix:**

- Mark `nodes.plan` and `nodes.operate:*` `mcpGrantable: false`. This changes consent behavior, so
  it needs an owner nod; scope names stay stable.
- Add an engine `admit` denial (`client_kind`) for `of_plan_kind` actions whose plan kind's scope is
  not MCP-grantable.
- Drop `mcp` from `node.plan`'s client kinds.

**Regression tests:**

- A contract test: no MCP-grantable scope maps to a kind in `NODE_APPLY_KINDS` or to the node
  lifecycle kinds.
- An engine test equal to the proof, with every outcome expected to be denied.

### SEC-03 (P3): the four-eyes setting can be evaded through one's own agent

**Where:**

- `packages/control-store/migrations/01M46VP9A3AH63EHFZB448Y6MA_plan-approvals/up.sql:81` computes
  `self_approval` only when the plan's actor client is `web` or `cli`.
- `packages/auth/src/approvals.ts:138-144` mirrors that in `isSelfApproval`.
- `packages/policy/src/catalog/access.ts:255-257`: `approval.self-approval` is `not_applicable`
  when `selfApproval` is false.

[DECIDED] OD-9 makes "an agent proposed, the same person approves" legitimate, and
`access.int.test.ts:513` pins that. The gap appears only after the owner tightens the rule to
`allowed: false`, whose description says "another human must approve".

**Scenario:** in a two-person installation, admin A wants a production migration that policy says
needs a second human. A has A's own MCP client propose the plan through `migration_plan`, then
approves it in the Web App. The trigger records `self_approval = false`, so the rule never fires,
and B never sees it. A `critical` plan is unaffected, because dispatch refuses a `critical` plan
whose actor is an agent.

**Coverage:** only the default (`allowed: true`) is tested.

**Fix:** this needs an owner decision; propose it as a new OD. Option: when `allowed` is false,
treat "approver identity = plan actor identity" as self, whatever the client. That is a new
trigger column, `same_person`, in an additive bundle, plus a policy rule version 2.

**Regression test:** in `access.int.test.ts`, with `allowed: false`, an MCP-proposed plan approved
by the same person is refused.

### SEC-04 (P3): the registry re-authentication window is measured on the application clock

**Where:** `packages/registry/src/apply.ts:167-171`:

```ts
const age = context.policy.clock.nowMs() - Date.parse(actor.reauthAt)
```

`policy.clock` is `systemClock` (`apps/server/src/composition/runtime.ts:34`). The engine's own
`freshProof` and the approval rules use the database clock, and the constitution keeps security
windows on the database clock.

**Scenario:**

- If the serve host's clock lags the database by N seconds, a node or registry plan's `reauth`
  requirement (for example `node.lifecycle-reauth`, 300 s) accepts a re-authentication that is
  300 + N seconds old.
- A clock ahead of the database fails closed, because of the `age >= 0` check and a shorter
  window.
- Today the risk is low: serve and the Control Store share a host on `reos-01`.

**Coverage:** none found that injects skew.

**Fix:** read `clock_timestamp()` in the accept transaction, or pass the database time into
`registryAcceptDependencies`, and compare there.

**Regression test:** an injected policy `Clock` 10 minutes behind, a re-authentication that is 6
minutes old by the database clock, and a `node.revoke` apply. The apply must be refused with
`REAUTH_REQUIRED`.

### SEC-05 (P3): open redirect through auto-registered OAuth clients

**Where:**

- `packages/auth/src/oauth/authorize.ts:73-86` (`errorRedirect`) and `:152-161`. Once a client and
  an exact redirect URI match, every later error is a 302 to that URI.
- Under `open` registration (`apps/server/src/config/env.ts:469`), `discoverCimdClient` and the
  `activate` path (`authorize.ts:124-126`) make any CIMD or DCR client `active` without review.

**Scenario:**

1. The attacker registers `https://evil.example/cb` through DCR, which is unauthenticated, or hosts
   a CIMD document.
2. The attacker sends a victim
   `https://db.exponet.cloud/oauth/authorize?client_id=...&redirect_uri=https://evil.example/cb&response_type=x&state=s`.
3. The server redirects at once, with no sign-in or consent, to the attacker's site, under the
   trusted domain. This is useful for phishing the ExponetDB sign-in.

`threat-model.md:182` covers only errors raised before the client is established. T24 covers
consent phishing, not redirection.

**Fix:** for a client that no person has consented to yet (no grant), or for any
automatically approved client, show the local error page instead of redirecting, as RFC 9700
§4.11.2 prescribes for untrusted redirect URIs.

**Regression test:** an `authorize.test.ts` case with an auto-activated DCR client and a bad
`response_type`. It expects a local error page and no `Location` header.

### SEC-06 (P3): no HSTS

**Where:** `apps/server/src/interfaces/http/app.ts:131-136` sets `nosniff`, `no-referrer`, CSP and
`no-store`. No file in `apps/`, `packages/` or `exponetdb-docs/` mentions
`Strict-Transport-Security`. [ASSUMPTION] Traefik on `reos-01` may add it; I did not check.

**Scenario:** on a first visit over HTTP, or on a network that strips TLS, the sign-in page can be
served by a man in the middle. `__Host-` cookies protect existing sessions, not credentials typed
into a spoofed page.

**Fix:** emit `strict-transport-security: max-age=63072000; includeSubDomains` when the public
origin is `https`, and record the decision in `deployment.md`.

**Regression test:** an HTTP profile test asserting the header for an https origin.

### SEC-07 (P3): Control Store plaintext is accepted

**Where:**

- `apps/server/src/config/env.ts:306-322` validates scheme, user, password, host and database only.
- `packages/control-store/src/store.ts:359-366` passes the URL to `pg` as is.

Without `sslmode`, node-postgres connects in plaintext and sends the SCRAM exchange and all audit
and authorization data unencrypted. By contrast, target sessions pin TLS: `rejectUnauthorized: true`
and `checkServerIdentity` (`packages/postgres/src/session.ts:381-386,1102-1106`).

**Fix:** require `sslmode=verify-full` with a CA unless the host is loopback or a Unix socket, or
unless an explicit `EXPONETDB_CONTROL_STORE_TLS=disable` acknowledgement is set. Report the
condition in readiness.

**Regression test:** `env.test.ts` cases for a remote host without `sslmode` (invalid) and for
loopback (accepted).

### SEC-08 (P3): permissive defaults (task 4)

See §6. Only the registration default and the plain listener matter here, and the first is a
[DECIDED] owner choice (OD-5 revised, 2026-10-13). DCR is rate limited (`oauth/limits.ts`: 10 per
hour per address, 100 per hour overall). The fix for SEC-05 removes most of the remaining risk.

### SEC-09 (P3): targeted lockout of a known account

**Where:**

- `packages/auth/src/ratelimit.ts:40-61`: the `acct` and `idn` buckets lock for 900 s at 10
  failures.
- `packages/auth/src/failures.ts:40-60`: the notification is recorded as `unavailable` while OD-21
  is open (`threat-model.md:156`).

**Scenario:** an attacker who knows the owner's address keeps the owner signed out from a few
addresses; the `ip` bucket only trips at 100. This is a documented trade-off ([DECIDED]
`identity.md:47`).

**Fix:** let an already-enrolled passkey bypass the `acct` lock, or lock only the password factor.
Recheck once OD-21 is decided.

### SEC-10 (P3): `packages.apply_update` is missing from the production approval rule

**Where:** `packages/policy/src/catalog/nodes.ts:16-27` omits it, while
`packages/contracts/src/actions.ts:1220-1230` defines it as a tiered `nodes.operate` node
operation. Today it is latent: no planner exists, and the agent answers `capability_unsupported`.

**Fix:** add it now to `NODE_APPLY_KINDS` as a rule version 3, or add a contract test.

**Regression test:** a test that every operation kind with permission `nodes.operate` appears in
`NODE_APPLY_KINDS` or in an explicit exemption list.

## 4. Verified sound (tasks 1 and 2)

[OBSERVED] The following was read end to end and attacked on paper, unless marked otherwise.

| Area | What holds |
|---|---|
| Engine | `admit` checks the action, client kind, human-only rule, resource and audience, and fixed scope. `decide` resolves the chain on the server, conceals restriction (`TARGET_NOT_FOUND`), checks tiered scopes (`<perm>:<tier>`, never implying each other), structural coverage and `freshProof` on the database clock. `of_plan_kind` takes its rules from the stored plan kind; a `critical` stored class forces human-only. Grants are read live, with no cache. |
| Role binding | `access.no-self-escalation` (no self-binding; `grantsNotHeld` at a covering scope), `owner-only`, `last-owner` (also enforced under a lock in the Control Store) and `policy-safety` (an unknown direction counts as lowering). Policy can only add requirements. |
| Service accounts and API keys | Keys go to service accounts only and to resource `api` only. A `:prod` scope needs explicit consent. Production writes by a non-human need approval (`migration.agent-production`, `node.prod-apply-approval`). An unknown tier is treated as prod. |
| Scope upgrade and consent | Refresh tokens cannot widen scope. The device flow excludes `explicitConsent` scopes. `humanSessionOnly` scopes are never MCP-grantable. Consent is per person and per client; an administrator can disable a client at once. |
| Approvals | Each approver decides once. An approval binds the plan hash (`PLAN_STALE` otherwise), needs a re-authentication of at most 300 s and the approver's own live Web App session, and is checked again at dispatch (`liveApprovals`, `approvalsHold`). An approver revoked or stripped of `plans.approve` stops counting. A critical self-approval cools for 600 s on the database clock and is released only by the plan's person with fresh proof. |
| Sessions | `__Host-` cookies, `Secure`, `HttpOnly`, `SameSite=Strict`. A new session id at sign-in, so no fixation. CSRF uses a double-submit token plus a stored hash, `Origin` equal to `publicOrigin`, and `Sec-Fetch-Site: same-origin`. Idle (30 min) and absolute (12 h) limits use the database clock. |
| Tokens | Access tokens last 600 s. Authorization codes last 60 s, are single use, and use PKCE S256 compared in constant time. A reused refresh token revokes its family. RFC 9207 `iss` is set. CIMD fetches are capped at 5 KiB, a JSON type and 5 s, blocking private ranges and redirects. MCP accepts only the `/mcp` audience and validates `Origin` (`mcp/origin.ts`). |
| Step-up (ADR-0026) | A receipt binds the installation, identity, client, grant, action, and plan id and hash or token id. It is redeemed only on success. |
| Web | Strict CSP (`web.ts:37-48`): no inline script, `frame-ancestors 'none'`, `form-action 'self'`. `returnTo` accepts fixed pages only. |
| Gateway mTLS | TLS 1.3 only, with the client CA pinned (`agent-listener.ts:515-527`). Unauthenticated sessions get one stream, for enrollment only. The certificate's `notAfter` is checked on each request (VC-150). The peer DER and CN go to the Control Store admission functions (`nodes/src/gateway.ts:298-457`). |
| Target TLS | `rejectUnauthorized: true` with `checkServerIdentity` against the registered name. |
| Data path | Parser allowlist for functions, operators and casts; secret-catalog denylist; read-only transaction; row and byte caps; OD-13 `humans_only` for prod, where an agent is anything other than a human on `web` or `cli`. SEC-01 is the exception. |

## 5. Known residuals (cross-referenced, not re-raised)

- **D-D1-1** (re-authentication for `critical` plans on nonprod) and **D-D1-2** (service accounts
  reach low-class actions on prod with no approval: `connections.cancel`, `backup.verify`,
  `backup.catalog.refresh`, `node.inspect`) wait for the owner.
- **D-D1-3** (lookup before authorization): plan and operation ids at apply, withdraw, approve and
  reject answer 404 for unknown and 403 for foreign. This is a documented existence oracle
  (`error-model.md:365`); `plan.get` already conceals.
- **D-D1-4** (the CLI counts as a person for `data.read`): an AI agent that shells out to the CLI
  with the user's token is not an "agent" under OD-13. The exposure exists only through consent.
- **T24** (consent phishing under `open` registration): accepted. SEC-05 adds the redirect angle.
- **W9-04 F-1**: the regression test for plan views without backup location fields is pending.
  R-VIEW-1 (`registry.endpoint.add` plans readable with `nodes.read`) predates Wave 9.
- **TC-027**: the W9-04 regression artifacts (runbook permission, stale WAL end, moved target,
  foreign repository digest, restic verify refusal) are not started.
- **TC-020** and **OD-63** (the scope needed to withdraw a node plan): waits for the owner.
- **VC-046** and **VC-078**: MCP bundle tools still read large bodies before authorizing, and the
  per-principal share of large-body slots is not built. These are denial-of-service residuals.

## 6. Configuration defaults (`apps/server/src/config/env.ts`)

| Setting | Default | Assessment |
|---|---|---|
| `EXPONETDB_OAUTH_CLIENT_REGISTRATION` | `open` (`:469`) | [DECIDED] OD-5 revised. Feeds SEC-05 and T24. |
| `EXPONETDB_LISTEN` | `0.0.0.0:8080`, plain HTTP (`:476`) | Normal behind Traefik. Risky if published directly. No HSTS (SEC-06). |
| `EXPONETDB_INTERNAL_LISTEN` | `127.0.0.1:9464` (`:368`) | Sound. |
| `EXPONETDB_CONTROL_STORE_URL` | required; TLS not required (`:306-322`) | SEC-07. |
| Access token, code, request | 600 s, 60 s, 600 s (`contracts/src/oauth/protocol.ts:90-129`) | Sound. |
| Delegated grant default and maximum | 30 and 90 days | Acceptable. |
| Machine grant and API key default and maximum | 90 and 365 days | A one-year production-capable key is long. Suggest a shorter maximum for keys holding a `:prod` scope (relates to D-D1-2). |
| Pending DCR registrations | 7 days, 50 overall, 3 per requester | Sound under `review`. Moot under `open`, which activates at once. |
| Login lockout | 10 failures, 900 s | SEC-09. |

## 7. Secrets in outputs (task 3)

[OBSERVED] Logs pass two filters: a field allowlist, with only declared, typed fields written, and
then the `redact.ts` denylist. The denylist covers private keys, URL credentials, `Authorization`
and `Cookie`, bearer tokens, JWTs, every `ex??_` token prefix, TOTP URIs and secrets, recovery
codes, cloud keys, `key=value` secrets, SQL `PASSWORD '...'`, and IP addresses.

Problem responses go through `buildProblem` with typed details. Anything unmapped becomes
`INTERNAL` with only a `requestId` (`apps/server/src/interfaces/http/request.ts:272-291`). Log lines
use `describeError`.

Role passwords are set as SCRAM verifiers. The verifier operation (`postgres.roles.verifier.set`)
stores them write-only. MCP marks database-originated text as untrusted. No path was found that
sends a credential, token or verifier to the audit, MCP output or REST bodies.

The one secret exposure found is **content**, not plumbing: SEC-01 returns a secret stored in a
target's settings as query data. Redaction cannot see it, because masking is by column name.

[OBSERVED] Required scan: `bun run secrets` found no secrets in 3446 tracked files (§8).

## 8. Required commands (task 6)

```text
$ bun run secrets      # bun --conditions=@exponetdb/source tooling/checks/secrets.ts
no secrets in 3446 tracked files (scanner checked against 12 patterns and canaries)   # 1.6 s, exit 0
$ bun run boundaries   # bun --conditions=@exponetdb/source tooling/boundaries/check.ts
boundaries hold (44 components modeled, packages, apps, tooling scanned)              # 17.8 s, exit 0
```

Both passed on `fc6e580b`. The logs are in `/tmp/claude-0/s/203971440013/scratchpad/security/`
(`secrets.log`, `boundaries.log`).

## 9. Proof artifacts (throwaway, not committed)

All are under `/tmp/claude-0/s/203971440013/scratchpad/security/`:

- `settings-leak.ts` (SEC-01): run from `packages/diagnostics` after `source /root/exdb-testenv.sh`.
- `mcp-node-apply.ts` (SEC-02, engine level): run from `packages/auth`.
- `routes.tsv`, `map2.py` and `map2.txt`: the route dump and the handler-to-action map.

Each should become a committed regression test with the fix that closes it.

## 10. Recommended order

1. SEC-01: a parser change plus an int test.
2. SEC-02 and SEC-10: contract and policy hygiene.
3. SEC-04, SEC-06 and SEC-07: server hardening.
4. SEC-05: an OAuth behavior change; record it in `oauth.md` and `threat-model.md`.
5. SEC-03 and SEC-09: owner decisions. Open new ODs; build nothing before they are decided.
