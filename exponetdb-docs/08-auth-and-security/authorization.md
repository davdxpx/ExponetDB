# Authorization: RBAC, scopes, tiers

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 3A (permissions, roles, bindings, tiers, client kinds), Wave 3B (scopes, grants), every wave (permissions of new actions) |
| Read before | [`identity.md`](./identity.md), [`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md) |

## 1. The effective-permission formula

**[DECIDED]** An action on a subject is permitted only if **all** hold:

```
allowed(action, subject) =
      rbac(identity)           ∋ permission(action)          at a scope covering subject
  AND scopes(token or session) ∋ scope(action, tier(subject))           (sessions carry all scopes of the identity)
  AND grant.targets            ∋ subject                     (OAuth grants and API keys may restrict targets)
  AND grant.tiers              ∋ tier(subject)
  AND clientKind               ∈ allowedClientKinds(action)  (e.g. approvals: web session only)
  AND policy(action, subject, facts) = allow, or = require with every requirement satisfied
```

Then the Operations Engine applies the plan bindings. Every check fails closed:
an unknown permission, an unresolvable subject, a missing tier, an error while
loading a grant all deny.

Two phases (pattern adopted from REOSA's console resolver):

1. **Before input parsing**: is the identity allowed this *kind* of action at all
   (permission exists at any scope, scope present in the token)? Cheap; rejects
   most unauthorized calls before untrusted input is parsed.
2. **After the subject is resolved**: scope coverage, tier, grant restrictions,
   client kind, then policy.

### 1.1 The central engine (Wave 3A)

**[DECIDED]** (Wave 3A, `packages/auth/src/authorization/`.) One engine
decides for every interface; handlers never compare permissions, scopes or
times themselves.

- **Principal.** A Web App session authenticates a `human` principal with
  client kind `web`. Since Wave 3B every other caller is a `delegated`
  principal (§1.2). An anonymous caller reaches only `public` ceremony
  actions and the OAuth protocol endpoints (`protocol` actions), whose own
  proof (PKCE, a client assertion, a refresh token) decides.
- **Phase 1** (before input is parsed): the action exists; the client kind
  is allowed for it; the human-only rule holds (`human` through `web` or
  `cli`); the action's scope is usable by this client kind; a recovery
  session (after a recovery code) only reaches `me.get`, its sessions and
  factors, sign-out, re-authentication and setting up factors; the identity
  holds the permission at some scope. Grants are read fresh from the
  Control Store for every request; nothing is cached in a session.
- **Phase 2** (after the server resolved the subject): the permission holds
  at a scope that structurally covers the subject; where the tier matters
  it is known (an unresolvable subject or tier denies, never "global"); a
  tiered scope `<permission>:<tier>` exists for that tier and client kind;
  a `self` action acts on the caller's own identity; the action's
  re-authentication window is met by a passkey or TOTP proof of this
  session on the database clock.
- **Policy** runs last and can only take away: `deny` or an evaluation
  error denies, a `reauth` requirement is met by a fresh proof of the
  session (**[DECIDED]** maturation SEC-04, 2026-12-05: also when a
  registry or node plan is accepted, the age of the person's
  re-authentication is measured on the database clock, in the accept
  transaction; before, the serve process's clock decided, so a serve host
  lagging the Control Store stretched the window), anything else remains as `require` (an approval is then given
  through the approval flow). The result is structured `allow`,
  `require` or `deny` with a reason.
- **Sessions and scopes.** A Web App session is no OAuth grant: it has no
  target or tier restriction of its own and carries the session scope
  `api`, which is **not** a wildcard. It only admits the Web App to the
  self-service actions; every other action still needs its permission at a
  covering scope, so "session has `api`" never allows anything by itself.
- **Subject resolution** is a port (`AuthorizationSubjectResolver`): Wave 3A
  resolves installation-wide subjects (identities, roles, policy settings)
  and plans with the tier recorded at planning; targets
  need the registry and were refused until Wave 4 supplied it (below). Coverage:
  `global` ⊇ everything; `product:P`, `project:J`, `environment:E` and
  `target:T` cover subjects whose chain contains that id; installation-wide
  subjects are covered by `global` bindings only.
- **No owner bypass.** `owner` passes because its role lists every
  permission; client kind, human-only, re-authentication, policy, plan
  bindings and tier still apply to it.
- **[DECIDED]** (Wave 4) **Registry subjects.** The resolver takes its
  chains from the registry (`registryChains`, never from a request):
  a target (product, project, environment, target, tier), a product, a
  project, an environment (with its tier), a cluster or a server (no
  product chain, so only `global` bindings cover them; a cluster is `prod`
  when a live target on it or its declaration says so, a server when one of
  its clusters is `prod` or has neither), and a target path that is not
  registered yet (the subject of planning `target.register`: product,
  project, environment and tier from the slugs). A plan resolves through what it recorded at planning: a
  registered target, else the target path it creates; an environment
  (whose current tier must equal the recorded one, else it is unresolved);
  a project or product (with the recorded tier); a cluster, where the
  stricter of the recorded and the current tier governs and a
  cluster the plan registers (not existing yet) gets the empty chain that
  only `global` bindings cover. An unknown subject is unresolved
  (`NOT_FOUND`, never a hint that it exists).
- **[DECIDED]** (Wave 4) **Lists** are filtered by phase 1's grants:
  targets by the scopes of the caller's bindings (and a delegated grant's
  target list and tiers), products and projects by the products those
  scopes lie in; clusters and servers need a `global` binding. An approval
  counts only when its approver holds `plans.approve` at a scope covering
  the plan's **recorded** subject chain; the approval queue lists only the
  plans the caller may decide on. A binding at any scope opens the queue: who
  approves for one project sees what waits there and nothing of another. A plan
  for an execution role names an environment and no project of its own, so a
  binding on one project does not cover it: it is neither listed there nor
  decided from there, and needs a binding on the environment, the product or
  the installation.

### 1.2 Delegated principals (Wave 3B)

**[DECIDED]** (Wave 3B, `packages/auth/src/authorization/delegation.ts`.)
A bearer credential (an OAuth access token or an API key) authenticates a
`delegated` principal: the identity, its kind (`human` or `service`), the
registered client kind of the client (never a header or client metadata)
and the delegation (credential, resource, scopes, restrictions). The same
engine decides; the delegation can only take away.

- **Pairing.** A person delegates through `cli` or `mcp` with a delegated
  grant; a service account is always `ci`, with a machine grant or an API
  key. Any other pairing is refused (`client_kind`), and the Control Store
  enforces the same pairing.
- **Resource.** The request's resource (`api` for `/api/v1`, `mcp` for
  `/mcp`) must be the credential's audience, which the client kind may
  obtain (`cli` and `ci`: `api`; `mcp`: `mcp` only; `web`: none); an
  API key is valid for `api` only. A token is never accepted at the other
  resource. **[DECIDED]** (G3B final hardening, 2026-10-06, replacing the
  Wave 3B deviation D8.) A client of kind `mcp` never obtains a token for
  `/api`: the two protected resources are separate capability boundaries,
  and an MCP client cannot step around the boundaries of the MCP surface by
  asking for a REST audience with the same scopes. `RESOURCES_BY_CLIENT_KIND`
  decides at the authorization, device and token endpoints, the bearer
  authentication refuses a stored token whose client kind may not hold its
  resource, the engine refuses such a delegation, and the Control Store
  refuses an MCP grant for `api` and any other grant for `mcp`
  (`oauth.grants` check, authorization request and device guards).
- **Scopes are a ceiling.** Phase 1 requires the identity's live role
  bindings to hold the permission first; only then is a missing fixed scope
  named (`INSUFFICIENT_SCOPE` with `requiredScope`), so a refusal never
  reveals a scope the identity could not use. Phase 2 requires the tiered
  scope of the subject's tier after the bindings covered the subject. A
  scope the client kind may not hold (MCP-ineligible scopes, human-only
  scopes for a service account) is refused even if a delegation lists it.
- **Restrictions.** A target list admits only its targets; the subject's
  tier must be among the grant's tiers, and an unknown tier passes only a
  grant for both tiers. For a target subject the refusal is
  `TARGET_NOT_FOUND`, decided right after the subject is resolved and
  before any tier or scope check (owner decision R2, 2026-10-07; error-model.md
  §4); for a plan or operation it stays `TARGET_NOT_IN_GRANT` or
  `TIER_NOT_PERMITTED`; a plan without a target passes a target list never; a
  product, project or environment subject, and anything installation-wide
  except reading the installation itself, passes only an unrestricted
  grant. A nonprod grant therefore cannot manage access or reach
  production through a container.
- **Lists for restricted grants** **[DECIDED]** (Wave 7 order §22, the
  recommendation adopted): an installation-wide read list shows a
  restricted grant what it covers instead of refusing the whole list, and
  never names anything else. `node.list` lists the nodes whose server the
  grant covers (the server's tier as above; a server without a known tier
  passes only an unrestricted grant); `audit.search` without a target lists
  the events about a target ([`audit.md` §5](../02-control-plane/audit.md#5-reading)) the grant covers and whose audit
  the identity may read (installation-wide events never); `operation.list`
  and `plan.list` already decide each item. Each list examines at most
  2 000 candidates per call and continues with its cursor. The same use
  case serves REST and MCP, so a restricted CLI token or API key sees the
  same filtered list. `migration.lint` (a project subject) stays refused to
  a restricted grant, and `tools/list` does not offer it to one; an agent
  lints through `migration_plan` on a target it covers. Tests:
  `apps/server/test/mcp.int.test.ts` ("lists nodes and audit events of what
  a restricted grant covers").
- **The audit of some databases** **[DECIDED]** (2026-12-23, under the
  owner's delegation): a person or grant that holds `audit.read` for a
  product, project, environment or target and not for the installation gets
  the same filtered list from `audit.search` without a target. It was
  refused before, so somebody with a role in one product had to ask for each
  database by its id. Events of the installation, the chain
  (`audit.chain.get`) and the export stay for the global permission. Test:
  `apps/server/test/http-audit-scope.int.test.ts`.
- **No presence.** A delegated principal never has a fresh
  re-authentication, never reaches `self` actions (own sessions, factors,
  grants, consent) and never satisfies a policy `reauth` requirement;
  those are completed in a Web App session. **[DECIDED]** One exception,
  Wave 6 ([ADR-0026](../01-architecture/adr/0026-cli-step-up-browser-handoff.md)):
  a person's first-party CLI (identity `human`, client `cli`, a delegated
  access token) has a fresh proof for exactly one request when that
  request names a step-up receipt the same person confirmed in the Web App
  with a fresh passkey or TOTP proof, and the use case matched the receipt
  against the binding it recomputed (installation, identity, client, grant,
  action, the plan's id and current hash or the enrollment token). The
  receipt's re-authentication time is the proof's time; it is redeemed in
  the request's transaction. An MCP client, a service account and an API
  key never have one.
- **Human-only** actions need a person through `web` (session) or `cli`
  (delegated); `mcp` and service accounts never reach them.

Tests: the G3A matrix (`authorization-matrix.test.ts`) gives every
non-web caller a full, unrestricted delegation, so the G3A formula still
decides; the G3B matrix (`delegation-matrix.test.ts`) walks action ×
caller × credential × audience × resource × scopes × restrictions ×
subject × binding against an oracle written from this section.

## 2. Permissions

**[DECIDED]** Permissions are `<domain>.<verb>`, defined in
`packages/contracts/permissions`. There are no wildcards at runtime: a role lists
its permissions explicitly, and a new permission is never granted implicitly.

| Permission | Covers |
|---|---|
| `targets.read` | list/get targets, environments, projects |
| `schema.read` | inspect schema, fingerprints, diffs, drift checks |
| `schema.manage` | accept drift (`drift.accept`) |
| `diagnostics.read` | health, sessions (redacted), locks, statistics, advisors |
| `diagnostics.read_sensitive` | raw statements, error details (human only) |
| `data.read` | read-only queries |
| `data.read_sensitive` | unmasked sensitive columns |
| `migrations.read` | ledger, status, lint |
| `migrations.plan` | create migration plans, rollback plans |
| `migrations.apply` | apply migration plans, re-verify |
| `migrations.import` | legacy import analysis, review, baseline, ledger reconcile |
| `connections.operate` | cancel/terminate backends |
| `backups.read` | backup catalog, drills |
| `backups.run` | run/verify backups |
| `restore.plan` | plan restores and drills |
| `restore.execute` | apply restore plans (human only) |
| `nodes.read` | nodes, clusters, host metrics |
| `nodes.plan` | plan node/cluster operations |
| `nodes.operate` | apply node/cluster plans |
| `plans.approve` | approve plans (human only, Web App) |
| `operations.recover` | force recovery of the Control Plane's own state: `operation.force_release` releases a lock domain held by a lost worker; **[DECIDED]** ([OD-70](../00-product/open-decisions.md#od-70-control-store-disk-and-bundle-ingest) (d), 2026-11-02) `migration.revisions.purge` frees the Control Store of bundle revisions no plan references and that are older than 90 days (human only, re-authentication) |
| `breakglass.activate` | activate break-glass (human only); release another owner's critical grant from its objection window (OD-75; only if both were active owners since 24 hours before it) |
| `audit.read` | audit events |
| `registry.manage` | registry writes, enrollment tokens, credentials submission; tier-aware since Wave 8 (§5.1) |
| `access.read` | view identities, roles, clients, grants |
| `access.manage` | manage identities, role bindings, clients, API keys |
| `policy.manage` | change policy configuration |

## 3. Roles

**[DECIDED]** Built-in roles (V1); custom roles are **[PLANNED]** later with the
REOSA-proven rules (only catalog permissions, never more than the creator holds,
destructive/owner-only permissions excluded).

| Role | Permissions (summary) | Intended for |
|---|---|---|
| `owner` | everything, including `breakglass.activate`, `policy.manage`, `access.manage` | the product owner (at least one, at most a few) |
| `admin` | everything except `policy.manage` changes that lower safety and except removing owners | trusted platform engineers |
| `operator` | read all; `connections.operate`; `nodes.plan`/`nodes.operate`; `backups.*`; `restore.plan`; `plans.approve`; `migrations.*` except import | on-call |
| `developer` | read all except sensitive; `data.read` (nonprod by binding scope); `migrations.read/plan/apply` (bound to nonprod targets or projects) | engineers, and the identities behind AI agents |
| `viewer` | `targets.read`, `schema.read`, `diagnostics.read`, `migrations.read`, `backups.read`, `nodes.read` | read-only users |
| `auditor` | `audit.read`, `access.read`, all `*.read` without `data.read` | reviews |

**[DECIDED]** (pre-G1, 2026-10-05) `operations.recover` was added after this
table was written. It is assigned to roles in Wave 3A; none of the summaries
above grants it implicitly, and until then no role holds it.

### 3.1 The built-in role matrix (Wave 3A)

**[DECIDED]** (Wave 3A, `packages/contracts/src/roles.ts`, seeded into the
Control Store by the bundle `access-control`.) Each role lists its
permissions explicitly; nothing is derived from the catalog, there is no
wildcard, prefix or "all", and a permission added to the catalog is held by
no role until a reviewed change adds it here, in the code and in a new
Control Store bundle. The summaries above are resolved security-first:
`admin` lacks `breakglass.activate` (overriding safety policy stays an owner
power); `operator` gets the metadata reads and `audit.read` but no data or
sensitive reads and no access or policy management; `developer` reaches
production only through the scope of its bindings; `auditor` never holds
`data.read`. `operations.recover` goes to `owner`, `admin` and `operator`
(on-call force-release; human only, re-authentication). Owner-only
changes (granting or removing `owner`, disabling or erasing an owner,
safety-lowering policy changes) are refused by policy rules, not by a
missing permission ([`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md)).
A test keeps this table, the code and the seeded rows equal.

| Permission | owner | admin | operator | developer | viewer | auditor |
|---|---|---|---|---|---|---|
| `targets.read` | yes | yes | yes | yes | yes | yes |
| `schema.read` | yes | yes | yes | yes | yes | yes |
| `schema.manage` | yes | yes | — | — | — | — |
| `diagnostics.read` | yes | yes | yes | yes | yes | yes |
| `diagnostics.read_sensitive` | yes | yes | — | — | — | — |
| `data.read` | yes | yes | — | yes | — | — |
| `data.read_sensitive` | yes | yes | — | — | — | — |
| `migrations.read` | yes | yes | yes | yes | yes | yes |
| `migrations.plan` | yes | yes | yes | yes | — | — |
| `migrations.apply` | yes | yes | yes | yes | — | — |
| `migrations.import` | yes | yes | — | — | — | — |
| `connections.operate` | yes | yes | yes | — | — | — |
| `backups.read` | yes | yes | yes | yes | yes | yes |
| `backups.run` | yes | yes | yes | — | — | — |
| `restore.plan` | yes | yes | yes | — | — | — |
| `restore.execute` | yes | yes | — | — | — | — |
| `nodes.read` | yes | yes | yes | yes | yes | yes |
| `nodes.plan` | yes | yes | yes | — | — | — |
| `nodes.operate` | yes | yes | yes | — | — | — |
| `plans.approve` | yes | yes | yes | — | — | — |
| `operations.recover` | yes | yes | yes | — | — | — |
| `breakglass.activate` | yes | — | — | — | — | — |
| `audit.read` | yes | yes | yes | — | — | yes |
| `registry.manage` | yes | yes | — | — | — | — |
| `access.read` | yes | yes | — | — | — | yes |
| `access.manage` | yes | yes | — | — | — | — |
| `policy.manage` | yes | yes | — | — | — | — |

**Role bindings** attach a role to an identity at a **scope**: `global`,
`product:<id>`, `project:<id>`, `target:<id>`, or `environment:<product>/<env>`
(the last is how "developer on all non-production environments of reosa" is
expressed). Bindings are planned operations (`access.*`) with re-authentication.

### 3.2 Time-bound bindings and incident access

**[DECIDED]** (maturation initiative, 2026-12-05, finding F-2 of the
[UXT-3 walkthrough](../14-roadmap/maturation/walkthroughs/UXT-3.md); bundle
`role-binding-expiry`; default of [OD-95](../00-product/open-decisions.md#od-95-time-bound-access-defaults))
A role binding may carry an **end** (`expiresAt`):

- **Set at planning.** The binding plan (`POST /role-bindings`) takes
  `validForMinutes` (30 minutes to 365 days: strictly longer than the
  15 minutes an access plan lives, so a binding applied at the last moment
  of its plan still lasts at least 15 minutes; REV-ACC R-7); the server computes the end on
  the database clock at planning and stores it in the plan content, so the
  plan hash, the reviewer and the audit name the exact instant. Absent: no
  end. The owner role never ends (refused at planning and by a Control Store
  constraint), because the last-owner invariant must not lapse on a clock.
- **Ignored at once.** Every reader of authority (`loadGrants`, the
  binding-exists check, the binding list) treats a binding whose end has
  passed (`expires_at <= clock_timestamp()`) as ended from that instant; the
  list shows it `revoked` with `endReason: expired` and `revokedAt` equal to
  its end, also before it is marked.
- **Marked and audited by the worker.** The maintenance task
  `access.bindings_expire` (every minute, at most 500 per run) marks lapsed
  bindings `revoked` with reason `expired` and writes one
  `access.role_binding.expired` event per binding (`system:worker`; the
  identity, its pseudonymous label, role, scope, end; the target as subject
  for a target scope) in the same transaction. A new binding planned into the
  slot of a lapsed one marks it first, in the creating transaction.
- **Guarded by the Control Store.** The end is written once by the creating
  operation, lies after the creation time and at most 366 days ahead, and
  never changes; the reason `expired` is admitted only once the end has
  passed (trigger `role_bindings_expiry_guard`, `EXU06`).
- **A plan that outlives its end** (applied after it) is stale: the binding
  check `expiresAt` fails and apply answers `PLAN_STALE`. The end counts from
  planning, also while the operation waits for an approval (REV-ACC R-13): a
  long wait shortens the access, and an operation released after the end does
  not create the binding (the binding check fails at dispatch, and the
  Control Store refuses a past end). The Web App's hint says so.
- **Incident preset** (`purpose: incident`, server-enforced): one target, the
  role `viewer`, `operator` or `developer` (the only built-in roles below
  `admin`; `developer` is the one that reads rows), an end within 24 hours and
  a `reason` (at most 500 characters, untrusted, stored in the plan and its
  audit) that holds a letter or digit once white space and format characters
  such as zero-width spaces are removed (`meaningfulText`, the same check in
  the server and the Web App; REV-ACC R-5). Anything else is `VALIDATION_FAILED`. A narrower "read rows
  only" role does not exist yet ([OD-95](../00-product/open-decisions.md#od-95-time-bound-access-defaults)).
- **The applier at dispatch.** An access operation re-checks the live
  authority of the person who applied it before it starts (D-25, OD-85
  option (a) provisionally): an applier whose time-bound binding lapsed while
  the operation waited (queued or awaiting an approval) gets `GRANT_REVOKED`
  and nothing runs ([`operations-engine.md`](../02-control-plane/operations-engine.md)).
- **What the plan says** (maturation round 2, UXT-3 N-1 to N-3): a binding plan's summary
  names the person, role and scope, **what the role allows there** (the role's permissions
  from the catalog), the end ("no end (until removed)" without one), and for the incident
  preset its purpose and reason. A removal plan names the binding's role, scope and end (read
  from the binding). For a service account the list leaves out the human-only
  permissions the engine never grants it (REV-ACC R-17). Whether a narrower incident role should exist is
  [OD-96](../00-product/open-decisions.md#od-96-a-built-in-incident-role-that-reads-rows-and-nothing-more).
- **What the person sees** (round 2, UXT-3 N-4, UXT-4 N2): `GET /me` lists the caller's own
  live bindings with `scopeName` and `expiresAt`, and `recentlyEnded`, their own bindings that
  ended in the last 7 days (expired, removed, ended by erasure), so a page can say "your access
  to X ended at T". It reveals nothing about bindings the caller never held. Every binding view
  (`GET /role-bindings`, `/me`) carries `scopeName`.
- **The production frame of a binding plan** (`analysis.coversProduction`): a target scope by
  its registry tier; an environment scope by its tier only while it holds a live target (its
  tier is then fixed by the registry's guards), else `unknown`, which the frame treats as
  production, because an empty environment may still be re-tiered (REV-ACC R-16); global,
  product and project scopes `true`. Fail closed throughout.
- **One minimum end, 30 minutes** (round 2, UXT-4 N1): the contract
  (`ROLE_BINDING_EXPIRY.minMinutes`), the server and the docs agree; the Web form offers 30
  minutes as its shortest end.
- **Without an end** a binding that reaches production stays possible (owner
  decision of the maturation order) and is flagged in the access review
  ([§3.3](#33-access-review)).

### 3.3 Access review

**[DECIDED]** (maturation initiative, 2026-12-05, UXT-3 F-2) `GET
/api/v1/access-review` (action `access_review.list`, permission
`access.read`, people only) lists the **live** role bindings that reach
production, each page read in one statement at one database instant
(`observedAt`; REV-ACC R-3): who holds the
binding (identity id, kind, pseudonymous label, display name, state), the
role and scope with the scope's registry name, who granted it (the actor of
the creating operation; none for the bootstrap owner), since (`createdAt`)
and until (`expiresAt`, null without an end), the production targets it
covers now (count and up to 50 paths) and flags for a reviewer: `no_end`,
`global_scope`, `owner_role`, `service_account` and `no_responsible_person`
(additive: a service account whose responsible person is no longer active;
[identity.md §5](./identity.md#5-service-accounts)). The accounts somebody
left behind, with or without a role, are listed above the bindings (`GET
/service-accounts?leftBehind=only`): nobody answers for them, or a key or grant
of a person who left still works and nobody decided to keep it. Bindings without an end come
first. A binding reaches production when its scope is global, a product or
project whose product has a production environment, a production
environment, or a production target (live, not decommissioned).
`reach=all` lists every live binding. Pages: `limit` 1 to 500 (default
200); the server reads `limit + 1` rows, and `nextCursor` is set exactly when
more exist (REV-ACC R-2; the Web App shows "more exist" and loads the next
page). A later page is its own instant. **Use of a binding is not recorded**:
`lastUsedAt` is always null and `lastUseRecorded` false, so the page says
"not recorded" instead of inventing a time (a per-binding use record would be
a write on every authorized request; not built, [OD-95](../00-product/open-decisions.md#od-95-time-bound-access-defaults)).

### 3.4 Roles given in one product or project

**[DECIDED]** (2026-12-23, under the owner's delegation, so that a team can look
after its own people without a role for the whole installation.) A person whose
`access.manage` comes from a role bound to a product, a project, an environment
or a target gives and takes away roles **inside that scope**. Before, only a
role for the whole installation could. For whoever holds `access.manage`
globally nothing changes.

**What they may give** (policy rule `access.within-reach`; it cannot be
overridden):

- only at a scope inside their own (`covers`, read from the registry: a product
  covers its projects, environments and targets; a project its targets; an
  environment, which the projects of a product share, its targets);
- only a role whose every permission they hold at a scope that covers it, and
  never `owner`, which is bound to the installation only;
- only to somebody else, and never to a service account: its roles are changed
  by an administrator of the installation;
- never for longer than their own: the end is the earliest at which they lose
  `access.manage` or a permission of the role there. A longer or missing end is
  shortened to it, and the plan says so.

**Finding the person.** By identity id they reach only somebody who already has
a live role that reaches the scope; any other id answers `NOT_FOUND`, like one
that does not exist. A new member is named by their **exact address** (`email`
in `POST /role-bindings`). An unknown address and that of an invited or a
disabled person take the same path (one query for an active person) and get the
same `NOT_FOUND`. Tries that find nobody are counted per person and per client
address in buckets of their own (delays from the third, a lock of 15 minutes at
ten for the person; `RATE_LIMITED`), apart from those of the sign-in; the audit
gets them in aggregate (`access.person_lookup.failures`). An address is looked
up only after the caller was authorized for the scope.

**Four eyes** (policy rule `access.approval-above`, no parameter: no setting
takes it away). Otherwise the administrator of one project could make a
colleague an approver and have their own production change approved by them. A
role that carries `access.manage` or `plans.approve` (`admin`, `operator`) needs
one approval by **somebody above the giver**, unless its scope is one target
that is not production. Above means `plans.approve` one level further than the
widest scope at which the giver manages access there: a role for the
installation for the administrator of a product; the product or the
installation for that of a project or an environment; the project, the product
or the installation for that of a target. Neither the giver nor the person who
gets the role approves, also not in one step with the apply. It is judged on the
live bindings when somebody approves, when the operation starts and once more in
the transaction that writes the role: an approver who lost their role in between
no longer counts.

A product, a project and an environment count as production **from the start**,
also while they hold no production database: one can be registered later, and an
empty environment can change its tier. A target keeps its tier. So no role that
was given without the approval can come to reach production later.

**What holds between the plan and the write.** The plan records the scope of the
role as its subject, so reading, applying and approving it follow the roles at
that scope. Everything above is judged again at the apply and in the writing
transaction, which locks the giver, the receiver and the approvers first: when
the giver's role ended, was shortened, or the target no longer lies in their
project, nothing is written.

**Taking a role away** follows the same rule: inside the own scope, only a role
whose every permission they hold, not their own, not one of an owner or a
service account. A role outside answers `NOT_FOUND`, like an unknown one.
**Nothing goes by itself**: when somebody loses a role that manages access, the
roles they gave stay. The plan of the removal names them (`analysis.rolesGiven`,
at most 100, `moreRolesGiven` when there are more), so that whoever takes the
role away can decide about those too.

**The list.** `GET /products/{productId}/roles` and `GET
/projects/{projectId}/roles` (permission `access.manage` at that scope) show
every live role that reaches something there: who, which role where, until when,
who gave it and whether that person still manages access there, whether it was
given above, and why the caller cannot take it away. No email address, and nobody
without a role there except as the one who gave a role; the plans of these roles
name people the same way, by display name or label. The Web App shows the list
as "Project roles" (CLI: `product roles`, `project roles`). Whoever manages
access for a single environment or database only has no list and no page, only
the plans through the API.

## 4. OAuth scopes

**[DECIDED]** Scopes are what a **client** may do on the identity's behalf. They
are coarser than permissions and carry the **tier** for actions where production
matters ([C-24](../00-product/constitution.md#c-24-production-is-its-own-authorization-tier)).

| Scope | Needs permission | MCP-grantable | Notes |
|---|---|---|---|
| `targets.read` | `targets.read` | yes | baseline |
| `schema.read` | `schema.read` | yes | baseline |
| `diagnostics.read` | `diagnostics.read` | yes | baseline; statements redacted |
| `data.read:nonprod` | `data.read` | yes | |
| `data.read:prod` | `data.read` | yes, but the default of the policy rule `data.read` (`by_tier`) is `humans_only` on prod targets ([OD-13](../00-product/open-decisions.md#od-13-data-reads-by-ai-agents-on-production)) | |
| `migrations.read` | `migrations.read` | yes | |
| `migrations.plan` | `migrations.plan` | yes | |
| `migrations.apply:nonprod` | `migrations.apply` | yes | |
| `migrations.apply:prod` | `migrations.apply` | yes, explicit consent with re-auth; agent applies need human approval by default | |
| `connections.operate:nonprod` | `connections.operate` | yes | |
| `connections.operate:prod` | `connections.operate` | yes, explicit consent; terminate by agents needs approval | |
| `backups.read` | `backups.read` | yes | |
| `backups.run` | `backups.run` | yes | non-destructive |
| `restore.plan` | `restore.plan` | yes | planning only |
| `nodes.read` | `nodes.read` | yes | |
| `nodes.plan` | `nodes.plan` | yes | |
| `nodes.operate:nonprod` | `nodes.operate` | yes | rare: nodes hosting prod are prod |
| `nodes.operate:prod` | `nodes.operate` | yes, explicit consent; approval always | |
| `audit.read` | `audit.read` | yes | |
| `api` | (session-equivalent for first-party Web App) | **no** | only the first-party Web App client |

**Never grantable to OAuth clients of kind `mcp`** (the invariant
`access.mcp-ineligible-scopes`, enforced by the catalog, the engine and the
database guard; [`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md) §4): `registry.manage`, `access.manage`,
`policy.manage`, `restore.execute`, `plans.approve`, `breakglass.activate`,
`diagnostics.read_sensitive`, `data.read_sensitive`, `migrations.import`,
`schema.manage`, `operations.recover`. These actions are reachable only through the Web App or CLI with
a human session (CLI uses the device flow or loopback authorization code flow
with the first-party CLI client).

**[DECIDED]** (Wave 1 clarification, `packages/contracts/src/scopes.ts`) Each
of these admin and human-only permissions is also a scope of the same name,
usable only by the client kinds `web` and `cli` with a human session
(`plans.approve`: `web` only). `access.read`, which this table does not list,
is such a scope too and is not MCP-grantable. A contract test keeps this list,
the scope catalog and the grant filter in agreement.

Compared to the owner brief's starting list:

| Brief | Here | Why |
|---|---|---|
| `query.read` | `data.read:<tier>` | "query" was ambiguous (metadata queries vs data); reading data is the sensitive part, and production data deserves its own tier |
| `migrations.apply.staging` / `.production` | `migrations.apply:nonprod` / `:prod` | environments are configurable; tiers are the authorization boundary; "staging" is one nonprod environment |
| `connections.operate` | `connections.operate:<tier>` | terminating production sessions is a production action |
| `nodes.operate` | `nodes.plan` + `nodes.operate:<tier>` | planning is harmless and useful for agents; applying is not |
| `restore.execute` | permission only, not grantable to MCP | human-only in V1 |
| `admin` | split into `registry.manage`, `access.manage`, `policy.manage`, none MCP-grantable | an omnipotent scope for a token is the opposite of least privilege |
| — | `diagnostics.read` added | separates "see sessions/locks/stats" from "read data" |
| — | `migrations.read` added | status/lint without planning rights |

## 5. Tier rules

- A subject's tier: target → environment tier; cluster/server/node → the
  maximum of targets and declarations (registry, §1).
- A `:nonprod` scope never authorizes an action on a `prod` subject, even if the
  action "only" touches a staging database on a prod-tier cluster: database-level
  actions use the target's tier, cluster-level actions use the cluster's tier.
- Grants may additionally restrict tiers (default for every delegated grant:
  nonprod only, unless the user explicitly opts in on the consent screen;
  **[DECIDED]** (Wave 3B) the first-party CLI starts at nonprod too).
- **[DECIDED]** (Wave 1 clarification) An action on a plan or an operation uses
  the tier recorded in the plan's subject at planning time; an operation has
  the tier of the plan it executes. Approving, applying or force-releasing
  something that acts on production is therefore a production action, whatever
  the scope's own name.

### 5.1 The registry tier of `registry.manage` (OD-22)

**[DECIDED]** (owner decision 2026-10-13 extending [OD-22](../00-product/open-decisions.md#od-22-authority-needed-to-register-a-database-whose-intended-tier-is-unknown),
S4; implemented in Wave 8 part 2: `packages/auth/src/authorization/registry-tier.ts`,
`packages/contracts/src/actions.ts`.) `registry.manage` is tier-aware:
every action that needs it has a **registry tier**, and where that tier is
`prod` the caller needs **production authority** ("`registry.manage:prod`");
where it is `nonprod`, nonprod authority suffices ("`registry.manage:nonprod`").
The registry tier is the action's `tierSemantics`:

| Registry tier | Actions | Tier |
|---|---|---|
| `placement` | `target.register`, `target.register.plan` | the stricter of the environment's tier and the **declared tier** of the cluster that holds the database (registry.md §4.1); an undeclared cluster counts as `prod`. A cluster declared `prod` therefore needs production authority whatever environment the database is placed in; on a cluster declared `nonprod` the environment decides |
| `cluster_registry` | cluster reads with addresses (`endpoint.list`, `database.list`, `credential.list`, `cluster.bootstrap_sql.get`), `registry.cluster.confirm`, `registry.endpoint.add`/`retire`, `registry.database.register`, `registry.credential.submit`, `credential.rotate` (each with its `.plan`) | `nonprod` only when the cluster is declared `nonprod` and hosts no production target (derived tier not `prod`); otherwise `prod`, an undeclared cluster included (fail closed) |
| `subject` | `target.suspend`, `target.resume`, `target.decommission` (with `.plan`), `target.identity.stamp`, `ledger.initialize` | the target's environment tier (a database-level action, §5) |
| `production` | `registry.cluster.declare_tier` (whichever value), `registry.cluster.declare_memory_limit` (whichever value, OD-68), `registry.cluster.register`, `registry.product.create`, `registry.environment.create`/`update`, `registry.project.create`/`update`, `registry.server.create`, `node.enroll`, `node.enrollment_token.reveal`, `node.revoke`, `node.decommission`, `node.agent.update`, `node.config.update` (each with its `.plan`) | always `prod`: installation-wide subjects, subjects that span tiers (a product, a project, a server, a node), a cluster that does not exist yet, an environment change (it can move the tier or the evidence source) and every declaration of a cluster's tier |

A registry tier that cannot be known (no registry facts for the cluster)
denies (`PERMISSION_DENIED`, reason `tier_unknown`). What production
authority means:

- **A person's role bindings.** RBAC permissions stay untiered (§2); the
  tier of a binding is the tier of what its scope covers. `global`,
  `product` and `project` bindings span both tiers. An `environment` or
  `target` binding carries its environment's tier only: when the registry
  tier is `prod` and the subject's own tier is not (a staging database on
  a cluster declared `prod`, an environment change of a nonprod
  environment), such a binding does not cover the subject (`tierRaised`
  in `scope.ts`), so "registry.manage on the nonprod environments only"
  is nonprod authority. Clusters, servers, nodes and the installation
  were covered by `global` bindings only before and still are.
- **A bearer credential** (the first-party CLI; registry actions are human
  only and never reach MCP or a service account) additionally needs the
  registry tier among its grant's tiers: a grant consented for `nonprod`
  only is refused a production registry tier with `TIER_NOT_PERMITTED`.
  Its other restrictions apply as before (§1.2): a product, project,
  environment or installation-wide subject still needs an unrestricted
  grant, so a nonprod-only grant cannot plan a target registration (whose
  subject is the target path) at all; it can manage a cluster declared
  `nonprod` and apply a placement on it.
- **The OAuth scope stays the single `registry.manage`.** **[DECIDED]**
  (this session; a stop-and-report item for the owner) The scope strings
  `registry.manage:prod` and `registry.manage:nonprod` are not added: the
  stored scope catalog `oauth.scopes` is checked by the `verify.sql` of
  the frozen bundle `oauth-delegation` (exactly four `:prod` and four
  `:nonprod` scopes, fifteen with explicit consent), so a new catalog row
  would fail that frozen verification on every new installation. The
  grant's tier restriction carries the delegated tier instead; a tiered
  OAuth scope needs an owner decision on a new verification version.

**[DECIDED]** **Existing bindings and grants keep working.** No role,
permission or binding changes: `owner` and `admin` hold the untiered
`registry.manage` and, bound `global` (the usual and the owner's only
binding), have production authority for every registry tier. An existing
CLI grant that holds `registry.manage` keeps every registry action its
tiers allow; one consented for `nonprod` only no longer reaches
production registry tiers (installation-wide registry changes were
already refused to it). The worker's re-check of a running node operation
(`planAuthorityHolds`) judges the plan at the same registry tier.

Tests: `packages/auth/test/registry-tier.test.ts` (tier per kind, binding
coverage, grant tiers, unknown cluster),
`packages/contracts/test/registry.test.ts` (the mapping above, pinned),
`apps/server/test/http-registry-tier.int.test.ts` (real PostgreSQL 17:
an environment-bound person and a nonprod-only CLI grant against
undeclared, `prod`-declared and `nonprod`-declared clusters; the owner's
global binding and a two-tier CLI grant).

## 6. Human-only and client-kind restrictions

| Action | Allowed client kinds |
|---|---|
| Approve plans | Web App session (with re-auth) |
| Activate break-glass, apply break-glass plans | Web App or first-party CLI with human session (re-auth within 120 s to activate; a re-authentication or CLI step-up within 300 s to accept a plan under a grant). **[IMPLEMENTED]** (maturation BG) the CLI activates through a browser-confirmed step-up (`POST /step-ups` with `action: breakglass.activate`, ADR-0026), bound to the person, the client and the grant and redeemed once; revocation (`breakglass.revoke_own`, `breakglass.revoke`) needs no re-authentication |
| Force-release a lock domain (`operation.force_release`, permission `operations.recover`) | Web App or first-party CLI with human session (re-auth); never MCP, never a service account |
| Apply `critical` plans (restore, decommission, placement move, and every plan whose kind decides its class by content and stored `critical`) | Web App or CLI, human |
| Raw statement view | Web App |
| Everything else | any client with the scope |

**[DECIDED]** (Wave 6, [G6 record](../14-roadmap/gates/6.md) finding A2) A
kind whose class is decided by the plan (`by_plan`: `postgres.roles.apply`,
`migration.rollback`, `restore.execute`) is not human-only by itself, but a
plan of it that stored the class `critical` is: `plan.apply` passes the
plan's stored class to the central engine, which then admits only a person
through the Web App or the first-party CLI, on every tier. The worker's
dispatch admission refuses, for every kind, a `critical` plan whose actor is
not such a person (`PLAN_STALE`, binding `actor`), so an operation accepted
before this rule never starts. Approval and re-authentication of a
`critical` plan at apply remain what the policy rules require (an owner
note of the G5 record, §9 item 16).

### 6.1 Approvals in a one-person organization

**[DECIDED]** ([OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization),
resolved 2026-10-05, option a.) Approving is `approval.approve`: a human
identity, a Web App session, `plans.approve` at a scope covering the plan's
subject (the plan's tier), and a fresh re-authentication. Agents propose,
humans approve; the same person may approve what an agent proposed for
them, and may self-approve their own plan when the policy allows it, with
an explicit acknowledgement. `critical` self-approvals add a cooling period
and a fresh re-authentication at apply
([`../02-control-plane/operations-engine.md` §6](../02-control-plane/operations-engine.md#6-approvals-and-re-authentication)).

**[DECIDED]** (Wave 3A, `packages/auth/src/approvals.ts`, schema `approvals`.)
How it is implemented:

- An approval is an append-only row bound to the operation, the plan and
  its plan hash, the approver, the approver's Web App session, the
  re-authentication event, the decision, `self_approval` (computed by the
  Control Store: the approver is the plan's human actor through `web` or
  `cli`), the cooling seconds and `not_before` (database clock).
- Approving needs the plan hash the person reviewed (another hash refuses
  with `PLAN_STALE`); a self-approval needs `acknowledgeSelfApproval: true`
  (`SELF_APPROVAL_UNACKNOWLEDGED`); `approval.self-approval` may forbid it.
- **[DECIDED]** (maturation D-7) The plan's own person may give the
  self-approval with the apply (`selfApprove` on `plan.apply`): one request,
  one proof, one transaction; `approval.approve` is authorized for the same
  caller and subject, and the approval guard checks the row as for a
  separate approval. Web App session, non-critical plan, exactly one
  approval required; otherwise `SELF_APPROVAL_TWO_STEP` and nothing applied
  ([operations-engine.md §6](../02-control-plane/operations-engine.md#6-approvals-and-re-authentication)).
- Enough live approvals queue the operation at once, unless one of them is
  a cooling `critical` self-approval: then the actor applies again after
  `not_before` (`APPROVAL_COOLING_PERIOD` before), in the Web App also for a
  plan made through the CLI (a bearer caller cannot re-authenticate; its
  apply keeps the operation waiting), with a passkey or TOTP
  proof of at most 5 minutes **given after `not_before`** (database clock;
  `REAUTH_REQUIRED` otherwise), so the proof behind the approval never
  serves the apply, whatever the cooling length. At that release the
  `approval.self-approval` rule is evaluated again: a self-approval the
  owner has forbidden since no longer counts.
- **Stale approvals.** When the operation is released, only approvals whose
  approver is still an active human holding `plans.approve` at a scope
  covering the plan's subject count; an approver who lost the role no
  longer counts. Approvals never override `deny`.
- A rejection cancels the operation; one decision per person and operation.
- **[DECIDED]** (maturation D-9) Batch approval: up to 25 alike operations
  (one kind family, class and tier, never `critical`) in one Web App
  decision with one proof; each is authorized with `approval.approve_batch`
  at its plan's subject and inserted through the approval guard as a single
  approval; all or nothing ([operations-engine.md §6](../02-control-plane/operations-engine.md#6-approvals-and-re-authentication)).

### 6.2 Authorization windows (maturation D-8, 2026-12-05)

**[DECIDED]** With one fresh proof a person authorizes the apply of an
explicit set of their own active plans (`POST /authorization-windows`):

- **Bound to** the identity; the Web App session and its passkey or TOTP
  re-authentication event (at most 300 s old, checked again by the Control
  Store guard on the database clock), or the person's own first-party CLI
  grant and a step-up confirmed for exactly this set (binding version 2,
  `exponetdb/step-up/v2`, which adds the set's digest; version 1 is
  unchanged); the list of `(planId, planHash)`; the strongest class of the
  set (never `critical`); the set's tiers; the action `plan.apply`; at most
  15 minutes and 25 plans (rule `authorization.window-limits`, raising a
  cap lowers safety, owner-only); one use per listed plan.
- **Consumed** by `plan.apply` only when the request carries no fresh proof
  of its own and the plan's apply needs one: the window must list the plan
  at its current hash, cover its class and tier, be unrevoked, unexpired and
  not used up (database clock), and belong to the same identity and the
  same session or CLI grant. It then stands for the proof in the central
  engine (`freshProof`) and in the accept step's `requirementMet`; the use
  is counted in the same transaction (`authorization_window.used`, besides
  `operation.accepted`). Anything that does not match asks for a proof as
  before. It never satisfies an approval, never a cooling period, never a
  critical plan, and never another person's plan.
- **Revocable** at once (`POST /authorization-windows/{id}/revoke`);
  creation, use and revocation are audited. MCP and REST clients other than
  the person's own CLI never create or use one.
- The plan list is written only in the window's creating transaction; a
  window never changes what it was created with, is never deleted, and its
  plans are each marked used once (bundle `authorization-windows`).

### 6.3 Unattended CLI grants (maturation D-12, 2026-12-05)

**[DECIDED]** A person's first-party CLI grant used without a proof of
presence is treated as **unattended** for production writes: the server
refuses `plan.apply` of an active plan whose recorded tier is production,
or which names a target, cluster, node or server of unknown tier, from the
person's CLI grant unless the request redeems a step-up receipt (ADR-0026)
or a matching authorization window (§6.2) stands for the proof
(`REAUTH_REQUIRED`); `--yes` is a local prompt and never suffices. The step
-up request accepts such plans (`plan.apply` binding v1). Nonprod CLI
applies are unchanged. A repeat of an already accepted plan only answers its
operation and needs nothing. `PlanRead.confirmation` names the source
`cli_production` and, when a live window covers the plan, the window.
**Scope** (review REV-APR P3-1): the rule covers applies of stored plans;
an inline production action such as `connections.cancel` (class `low`, one
running statement) is outside it, a known limit proposed to the owner in
the APR report. A window step-up from the CLI shows the person the plans it
authorizes in the browser (§6.2, ADR-0026 addendum), and a policy change
is never covered by a window. This closes the gap where a coding agent driving a
person's logged-in CLI counted as the person (approval-ux §5.1).

## 7. Tests

- Matrix tests per action: permission present/absent × scope present/absent ×
  tier × grant restriction × client kind → expected decision.
- Escalation tests: an identity cannot grant a client scopes it does not hold; a
  `developer` bound to nonprod cannot plan-then-apply on prod even with a stolen
  plan id (plan binding + scope).
- No-wildcard test: adding a new permission does not implicitly extend any role.
