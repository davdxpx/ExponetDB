# UXT-3, round 2: security administration and restricted users

Persona: Sven, the security administrator (lab person `admin`, shown in the lab as
"Adam Admin"), who also checks what Dana (`developer`, staging only) and Vic
(`viewer`) can and cannot do. Round 1: [`../UXT-3.md`](../UXT-3.md).

| | |
|---|---|
| Date | 2026-12-06 |
| Build tested | `main` at `694e65c9` (maturation PRs #81 to #93 merged; the WEB-1 lifecycle branch is not) |
| Lab | `tooling/dev/walkthrough` (`cloud-session.sh`, `up.sh`), image built from the checkout, Web App `http://localhost:8480` |
| Tools | Playwright/Chromium (1440x900; screenshots at scale 1 for my checks, 2 for the ones kept), REST with cookie sessions and bearer tokens, MCP through `mcp.ts`, `curl` with an API key |
| Not used | The ExponetDB, Coolify, Supabase and REOSA connectors; any real host. Product code unchanged. |
| Screenshots | [`UXT-3/`](./UXT-3/) (numbered `01` to `36` are the walk in order; `dana-*` and `vic-*` are the page sweeps) |

Evidence labels: **EXECUTED** = I did it in the lab and saw the result;
**INFERRED** = concluded from a page, a payload or the code, not exercised.

## 1. Summary

**What works now.** The round-1 blockers are gone, and the whole security
administrator path can now be done in the Web App without REST:

- **Time-bound and incident access works end to end** (EXECUTED). I gave Dana a
  production grant for an incident from her People page ("Incident access",
  "After 1 hour", reason). A second, 30-minute grant ended on its own: at
  17:06:00 UTC Dana's production reads went from HTTP 200 to 404 within 3 s, the
  access review row disappeared, the binding read `endReason: expired`, and the worker
  wrote `access.role_binding.expired` at 17:06:56. Revoking the other grant early
  took effect on the next request (row reads 403 at once).
- **A service account gets its role on its own page** (F-1), the list shows its roles
  (F-12), keys get a generated label (F-14), and an API key limited to staging
  provably leaves production alone (`demo/app/production` is 404 `TARGET_NOT_FOUND` by path
  and by ID, `plans` and `operations` list staging only, `identities` refused).
- **The audit log says who got what** (F-3): the applier is the actor, and the
  details name role, scope, end and incident reason; key and account events carry key
  ID, scopes, tiers and targets (never the secret).
- **Plan pages speak in words** ("Give Dana Developer the role developer on target
  demo/app/production"), the confirm dialog asks for "the person's name", and the
  "queued" contradiction is gone (F-4).
- **The Policies page shows who may approve and whether self-approval is allowed**
  (F-10); break-glass is a real feature for an administrator: grants list, grant detail
  with a review checklist, notification inbox and channels, and the activation block
  with owner-only availability (F-11). A stale session gets `REAUTH_REQUIRED` for a
  production role binding and an API key (F-13: no defect).
- No P0 and no authorization hole found. Dana and Vic could do nothing they should not:
  self-binding, service-account creation, approvals, audit, break-glass and production
  rows were all refused (403 with the permission named in `details`).

**What still hurts.**

1. **The least-privilege story has a gap in the preset itself (P2, N-1).** The only
   incident role that reads rows is `developer`, which on production also carries
   `migrations.plan` and `migrations.apply` (INFERRED from the catalog and the plan's
   `permissionsGranted`; not exercised). The form text says "Developer is the role that
   reads rows"; it does not say it also changes schemas.
2. **The plan for a time-bound grant does not show the time (P2, N-2).** The review and
   the confirm dialog read like a permanent grant: the end, the purpose and the
   reason are in the stored plan and in the audit, not in the sentence the person confirms.
3. **The removal plan is unreadable (P2, N-3):** "Remove the role not named of Dana
   Developer on an unknown scope", while Dana holds three bindings, two of them on the
   same production target.
4. **Dana cannot see her own incident access end (P2, N-4):** her account says
   "viewer (target)", with no target and no end.
5. **Raw IDs, pseudonyms and generic refusals are unchanged** where WEB-2 and ACC did not
   reach (F-5, F-6, F-7, F-9, F-15 below): the person page says "Environment
   env_01M9633…", the audit says "human #3", the policy denial still says "Denied by the
   policy", navigation still offers pages that only refuse.

Counts: round-1 findings 16 + 5 security notes = 21 rows: **11 fixed, 3 partly
fixed, 5 not fixed**, 1 not retested (F-S1), 1 unchanged by design (F-S4), 0 no longer applicable. New findings: **13** (0 P0, 0 P1, 5 P2, 8 P3).

## 2. Round-1 findings

| ID | Round-1 finding | Round 2 | Evidence |
|---|---|---|---|
| F-1 (P1) | No Web path to give a service account a role | **Fixed** | The service account page has a Roles section with the same bind form; I bound `developer` on `demo/app/staging` to `ci-staging`, applied it in the Web App (screenshots 15, 16). The page also says "No role: every request of this account is refused." |
| F-2 (P1) | No time-bound or incident access | **Fixed** | Form: "Access ends" (1 h to 365 d) and "Incident access" (one target, viewer/operator/developer, at most 24 h, reason; screenshot 01). Applied, listed in the access review with Until (09), ended on its own (§3.2). Server bounds checked: `validForMinutes` 10 is 422 (min 30), incident with global scope is 422 "Incident access applies to one target." |
| F-3 (P1) | Audit of access changes does not say who got what | **Fixed (residual in N-7)** | `access.role_binding.create/delete/expired` carry identity, role, scope, end, incident reason; the applier is the actor, `system:worker` only as `executor` (22). `api_key.created` carries key ID, account, label, scopes, tiers, targets, lifetime; `service_account.created` names the account. |
| F-4 (P2) | Plan and confirm texts wrong or confusing | **Partly fixed** | Fixed: "Give Dana Developer the role developer on target demo/app/production" (02), "To confirm, type the person's name Dana Developer" (03), "Applied: operation op_… Its state below updates on its own" with no "is queued" beside a state. Not fixed: the frame still says "Production" and "Its tier is not known, so it is treated as production" for a staging-only grant to `ci-staging` (16), class "high: … on production", "Nothing has run on the target yet" (04), "the person's name" for a service account. Removal plan: new defect N-3. |
| F-5 (P2) | Raw IDs where names exist | **Partly fixed** | Names now in the access review ("Where: demo/app/production") and in plan sentences. Still raw: person page "Developer, Environment env_01M9633GKJ…", "Developer, Target tgt_01M9637Q4A…" (08); the removal dialog "role Developer at Target tgt_… from Dana Developer" (10); service account Roles "Developer, Target tgt_01M9635V…"; audit "Role viewer at target tgt_…" (22). |
| F-6 (P2) | Refusal styles inconsistent; in-page refusals omit the permission | **Not fixed** | Page level still names the permission ("Missing permission: audit.read. Ask someone who can grant it."). Panel level (Approvals, saved queries, SQL result) is unchanged: "The identity lacks the permission at this scope. This does not mean there is no … PERMISSION_DENIED", no permission, no next step (27). Policy denial: "Denied by the policy. This plan cannot be applied." with no rule and no "only an owner may lower safety"; the REST plan view has `requirements: []`, `overriddenRules: []`, no rule ID either (24). Nothing names who can grant access. |
| F-7 (P2) | Production is "Page not found" without access | **Not fixed** | As Dana after her grants ended, `/t/demo/app/production` is "Page not found. There is no page at this address." (35). |
| F-8 (P2) | Production hidden by consent tier is misleading | **Partly fixed** | MCP `target_get demo/app/production` with a non-production token now says "A target outside the caller's roles or this client's consent is never visible; ask an administrator for access or give a new consent." It names the consent as a cause but still offers both causes without saying which applies; `whoami` shows `restrictions.tiers: ["nonprod"]` so a careful agent can work it out (§3.5). |
| F-9 (P2) | Viewers offered actions that cannot work | **Not fixed** | Navigation for Vic and Dana still lists Audit, Access, Settings with Policies, Notifications, Break-glass; SQL still offers Run, Explain, Save query and Draft a change to Vic, and loads with a red "Could not read saved queries" panel (27, `vic-*`, `dana-*`). |
| F-10 (P2) | Approvals and self-approval not visible as settings | **Fixed** | Policies "Approvals": who may approve (owner, admin, operator; agents and service accounts never), "Approving your own plan: Allowed, with an explicit acknowledgement. A critical plan waits 10 minutes", and every approval requirement with its count (23b). |
| F-11 (P2) | Break-glass unconfigurable, refers to an internal ID | **Fixed** | `/settings/break-glass` (grants list with state and review filters, "Revoke all active grants…"), grant detail, `/settings/notifications` with the external-channel explanation (25, 26, 32, 33); availability read per target (§3.4). |
| F-12 (P2) | Service accounts not on People; card shows no roles | **Fixed** | The service account list has a Roles column ("Developer", responsible person, active keys and grants; 29); the card lists the binding. They are still not on the People page, by design ("Service accounts are on their own page"); the access review includes them. |
| F-13 (P3) | No step-up seen for sensitive actions | **Fixed (no defect)** | Session created, left 5.5 minutes, then `POST /plans/{id}/apply` (production role binding) and `POST /service-accounts/{id}/api-keys`: both 401 `REAUTH_REQUIRED` ("A person must prove presence again … An agent cannot satisfy it."). With a fresh sign-in no prompt appears, as designed. |
| F-14 (P3) | Unlabeled API keys | **Fixed** | A key created without a label is "ci-staging key 2026-12-06 49jc"; the audit event carries it; the key view says last use is written at most every 300 s and the client is not recorded. |
| F-15 (P3) | Layout and accessibility | **Not fixed** | SQL tabs still read "SavedHistoryTemplates" (27); with the audit drawer open the table scrolls sideways and the Actor column is clipped ("tor", "iman 2"; 22); the audit filter form is still shown above the refusal (`dana-audit`). |
| F-16 (P3) | Operations carry no target path | **Fixed** | `GET /operations` shows `subject.targetPath` for migrations; `?target=demo/app/production` filters (3 rows). Access operations have no target, see N-12. |
| F-S1 | Hardening: CSRF, framing, headers | **Not retested** | Unchanged scope; not part of this round's persona tasks. |
| F-S2 | IDOR on plans and operations; revoked access live | **Fixed (re-proved)** | CI key: staging-only plans and operations; production 404 by path and ID. Revocation and expiry apply on the next request (§3.2). |
| F-S3 | 422 before 401/403 | **Not fixed** | Dana's `POST /service-accounts` with a body my probe got wrong returned 422 `VALIDATION_FAILED` before the 403 the correct body gets (the same call with a valid body: 403 `access.manage`). Low value to an attacker. |
| F-S4 | Same administrator plans and applies a production grant, no second approver | **Unchanged, now visible** | Still allowed and still "No approval needed", but the Policies page now states the rule and who may change it. It is a policy question for the owner, not a defect. |
| F-S5 | Secrets handling | **Fixed (re-proved)** | The key is shown once (`Copy key`, `Hide the key`); the audit event and key list carry no secret. I did not check server logs or browser history. |

## 3. What I did, step by step (all EXECUTED unless marked)

### 3.1 Review who has which access
1. `/access/people` lists the four people with state and roles, a service account is
   on its own page. `/access/roles` lists the six built-in roles with permissions
   and "Held by" (28). `/access/service-accounts` lists roles and credentials (29).
   `/access/oauth-clients` states open registration clearly and lists the lab client,
   the CLI and the Web App (30). `/access/connected-apps` lists every grant with scopes,
   tiers and last use (31).
2. **New: `/access/review`** lists every live binding that reaches production: who, role,
   where, granted by, since, until, last used ("Not recorded", said truthfully),
   production targets now (09). It does not show the purpose or reason of an incident grant
   and shows the granter as "human #2" (N-7).
3. Observation: Dana's connected-app grant with `data.read:prod` stays "Active" in the
   list after her binding ended. The consent no longer lets her read anything (authority
   comes from the binding), but an administrator reading the list can think it still does.

### 3.2 Narrow, time-bound production access for Dana, then end it
1. People, Dana, Role Developer, Applies to Target `demo/app/production`, Incident access,
   Access ends "After 1 hour", Reason "INC-2041: …" (01). The plan page (02) names Dana,
   role and scope, but not the end or the reason (N-2). Policy passed, no approval.
   Confirm: type "Dana Developer" (03); applied, operation succeeded and verified (04).
2. As Dana: Web SQL `select id from public.customers limit 3` on production returned 3
   rows (07); a token with `data.read:prod` reads production over REST; MCP `sql_query` on
   production is refused `DATA_READ_NOT_PERMITTED` ("by default production rows are for
   people only. Read a non-production target, or ask a person to run the read."), the
   agent-read policy holding where a person's binding allows.
3. Early revoke: Remove next to the one-hour binding (10), plan (11), apply with the
   plan's person name (12). Dana's row read went 200 to 403 at once. The removal plan
   reads "Remove the role not named of Dana Developer on an unknown scope" (N-3), though
   the stored analysis is correct (the right binding id; the `before`/`after` lists differ
   by exactly it).
4. Expiry: a second grant (`viewer`, production, `validForMinutes: 30`, purpose incident)
   was applied at 16:36:01 and ended 17:06:00. Timed probes (script, not by hand):

   | Time (UTC) | Dana `GET /targets/demo/app/production` | Schema | Dana's bindings | Access review rows for Dana |
   |---|---|---|---|---|
   | 17:05:40 | 200 | 200 | developer (env), viewer (target) | 1 |
   | 17:06:03 | **404** | **404** | developer (env) | 0 |
   | 17:07:40 | 404 | 404 | developer (env) | 0 |

   The worker wrote `access.role_binding.expired` at 17:06:56 (`system:worker`, binding,
   identity, role, scope, `expiresAt`), `plan.expired` for the unused probe plan at 17:05:56,
   and the revoked list reads `viewer … endReason: expired, revokedAt 17:06:00` and
   `developer … endReason: operation`. The Web App for Dana then shows "Page not found" (35).

### 3.3 CI service account and staging-only key
1. `/access/service-accounts`, "New service account", `ci-staging` (15). Bind `developer`
   on `demo/app/staging` as a Target scope (16), applied (frame "Production": N-13).
2. "Change scopes and limits": 22 scope checkboxes (grouped), tiers, "Limit to targets: Only
   the targets I choose", lifetime, label (19). I chose `targets.read` + `schema.read`,
   non-production, `demo/app/staging`, label "ci-staging read key (UXT-3 r2)". "Create API
   key" creates at once with no confirmation (reauth only if the proof is stale); the key
   appears once (20).
3. Proof with that key (`curl`):

   | Call | Result |
   |---|---|
   | `GET /targets` | staging only |
   | `GET /targets/demo%2Fapp%2Fstaging`, `/schema` | 200 |
   | `GET /targets/demo%2Fapp%2Fproduction`, `/targets/tgt_…` (production) | 404 `TARGET_NOT_FOUND` |
   | `POST /targets/{staging}/queries` | 403 `INSUFFICIENT_SCOPE`, `requiredScope: data.read:nonprod` (scope not granted, as intended) |
   | `POST /targets/{production}/queries` | 404 `TARGET_NOT_FOUND` |
   | `GET /identities` | 403 `PERMISSION_DENIED`, `reason: client_kind` |
   | `GET /plans`, `GET /operations` | staging rows only |

   One note for the product: the 403 on staging queries is correct; the key is deliberately read-only.
4. Leftovers in the lab: three keys were created (the first without capturing the text;
   one was revoked in the Web App), two are still active; a stray service account `x-sa`
   was created by my REST probe of the admin's permission. The key text appeared once in my
   terminal; it is a disposable lab key.

### 3.4 Audit, policies, approvals, agent data reads, break-glass (administrator view)
1. Audit: filter `access.role_binding.create` lists six events with actor, target, outcome.
   The drawer shows "Access change: Executed by system:worker for the actor. Identity
   human #3 … Role viewer at target tgt_… Ends … Incident access Reason …" (22). Who got
   what is complete; the names are pseudonyms and IDs (N-7). Key and account events:
   see F-3.
2. Policies: "Data reads by tier" (People only on production, People and agents on
   non-production, "No scope lifts this rule") and the new Approvals section (23, 23b).
   Planning "Everyone" as `admin` gives plan state **Denied** with "Denied by the policy"
   (24; F-6).
3. Break-glass for the administrator: the admin has no `breakglass.activate`
   (owner only); `GET /me/break-glass-availability?target=demo/app/production` as admin
   reads `permitted: false`, as owner `permitted: true`, `notification.enabledChannels: 0,
   degradedAllowed: true`, the five overridable rules with risk tiers. Admin's
   `POST /break-glass-activations` is 403 `PERMISSION_DENIED` "Ask an administrator for a
   role with this permission at this scope." (N-10). Notifications: "No external channel.
   Break-glass then runs in degraded mode: only the in-product notification tells the
   owners, with shorter limits." (26).
4. **Ended grant and review.** I ran the repository's `break-glass-e2e.ts` (the lab's
   owner and admin as the script plays them; staging stopped and started, a new
   bundle applied to the lab production). Then, as Sven, I opened the grants list and the
   grant (32, 33): facts (target, time box, uses 1 of 2, overridden rule, risk tier,
   incident, "Revocation: By the activator (Manual)"), checklist built from the record
   ("ended", "no operation running", "1 of 1 uses verified", "staging catch-up"), the
   review row ("Reviewed", independence statement), uses with operation outcomes, plans
   under the grant, and a timeline. The script, not I, typed the review text; I did not
   exercise the review form by hand.

### 3.5 Dana and Vic outside their rights
Pages swept for both (screenshots `dana-*`, `vic-*`):

| Page | Dana (developer, staging) | Vic (viewer, global) |
|---|---|---|
| Overview, databases, staging | works | works |
| Production target (no grant) | "Page not found" (F-7) | overview, schema, migrations readable; backups "Unknown" |
| SQL on a target | staging works; production works only during her grant | Run: "Could not read query result … PERMISSION_DENIED"; "Draft a change" works (it drafts, runs nothing) |
| `/access/people`, `/access/roles`, `/access/review`, `/access/service-accounts` | page-level "Missing permission: access.read. Ask someone who can grant it."; People also shows "Role bindings could not be read" above it | same |
| `/audit` | "Missing permission: audit.read", filter form still shown | same |
| `/settings/policies` | "You can see the rules." then "Missing permission: access.read" (N-6) | same |
| `/settings/break-glass` | "Missing permission: breakglass.activate" | same |
| `/settings/notifications` | "Missing permission: **api**" (N-8) | same |
| `/approvals` | "Could not read Approvals queue … PERMISSION_DENIED" | same |
| `/infrastructure/clusters` | "Missing permission: nodes.read" | lists clusters (works) |
| `/targets/register` | form shown | form shown, refused on submit (INFERRED from the label "needs production authority"; not submitted) |

REST attempts as Dana: bind herself `owner` and `developer` on production: 403
`access.manage`; create a service account: 403 `access.manage`; list approvals: 403
`plans.approve`; audit export: 403 `policy.manage`; break-glass activation: 403
`breakglass.activate`; production query as viewer-on-production: 403 `data.read`;
identities, role bindings, access review, audit, policy settings, OAuth clients, roles,
break-glass grants: all 403 with the permission in `details.permission`. Nothing succeeded
that should not. The refusals name the permission in REST and at page level, not in panels.

### 3.6 Binding allows, MCP scope does not
Dana holds `developer` on staging. Her MCP token was narrowed to `targets.read schema.read`:

- `tools/list` offers 12 read tools (including `whoami` and `plan_explain`); no
  `sql_query`, `plan_apply`, `migration_plan` listed.
- Direct `sql_query` on staging: `INSUFFICIENT_SCOPE`, `requiredScope: data.read:nonprod`,
  "Reconnect the client and approve the scope named in requiredScope on the consent page".
  The code differs from `PERMISSION_DENIED`, so the person can tell "my role is fine, my
  client is too narrow" (works as in round 1).
- `plan_apply` on another person's production plan: `PERMISSION_DENIED` (role), not scope:
  the order of checks is role first there. `migration_plan {}`: `VALIDATION_FAILED` before the
  scope check (as in round 1).
- `whoami` returns scopes `schema.read, targets.read`, `restrictions.tiers: ["nonprod"]`,
  the grant and client IDs and `awaitingApproval: 0`. It does **not** return the person's
  roles or what their bindings would allow, so an agent cannot compute the gap itself (N-11).
- The same binding with a production-tier consent (`data.read:prod`): `sql_query` on
  production is `DATA_READ_NOT_PERMITTED` with the policy explanation (the agent data-read
  rule), not a scope error.

## 4. New findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish.

| ID | Sev | Finding | Reproduction | Expected | Actual | Evidence |
|---|---|---|---|---|---|---|
| N-1 | P2 | The narrowest incident grant that reads rows also grants schema-change authority on production. | People, Dana, Role Developer, Target production, Incident access, 1 hour. Read the plan's stored change: `permissionsGranted` lists `migrations.plan`, `migrations.apply`, `data.read`, `backups.read`, `nodes.read`. | The incident form or plan says what the role can do on production, or offers a rows-only choice (OD-95 knows there is none). | The form says only "Developer is the role that reads rows"; the sentence "Give Dana … the role developer" does not list permissions. I did not exercise a production plan with the grant (INFERRED). | 01, 02; `GET /plans/{id}` `change.analysis.permissionsGranted` |
| N-2 | P2 | The plan and confirm dialog for a time-bound or incident grant do not show the end, the purpose or the reason. | Create the incident plan above; read "What changes" and the apply dialog. | "… until 17:34 UTC, incident: INC-2041". | Only person, role, scope (a one-hour grant reads as permanent); `content.expiresAt`, `purpose`, `reason` exist in the plan and the audit. | 02, 03; plan JSON |
| N-3 | P2 | A role-binding removal plan names neither role nor scope. | Dana holds three bindings; Remove on the production developer one; open the plan. | "Remove the role developer of Dana Developer on demo/app/production". | "Remove the role **not named** of Dana Developer on **an unknown scope**" with Role "not named", Applies to "an unknown scope" in the facts; `confirmation.summary` facts carry those literal strings, the correct binding is only visible in `change.analysis.before/after`. | 11, 12; `GET /plans/pln_01M963GWEM7A6PVAM47WT4V0WT` |
| N-4 | P2 | A restricted person cannot see their own temporary access or when it ends. | Sign in as Dana while she holds the 30-minute production grant; open `/account`. | "viewer on demo/app/production until 17:06 UTC". | "Roles: developer (environment), viewer (target)": no target name, no end. `GET /me` has `expiresAt`; the page does not use it. | 34 |
| N-5 | P2 | The Web SQL page hides the server's hint for an unqualified table name. | Dana or Admin, staging SQL: `select id from customers limit 3`, Run. | The hint that REST returns: "customers: write the schema, e.g. pg_catalog.customers or public.customers". | "The query uses a construct the admission cannot classify as free of side effects. This does not mean there is no query result." (Qualified `public.customers` works.) Not persona-specific, found on the way. | REST `details.construct`; Web error panel |
| N-6 | P3 | Access pages contradict themselves for people without the permission. | Dana or Vic, open `/settings/policies`, `/access/people` or `/access/service-accounts`. | One message. | "You can see the rules. Changing a setting needs the permission policy.manage." then, below, "Missing permission: access.read." (People: "You can see this list" and "You do not have access to People list".) | 05, 06 |
| N-7 | P3 | Attribution is complete, but names are pseudonyms and raw IDs in places. | Audit drawer of a binding event; access review row; break-glass grant page. | Dana's and Adam's names (the viewer holds `access.read`, the Person filter resolves them). | Identity "human #3", Actor "human #2", "Granted by human #2" in the access review without the incident reason; the audit scope shows "target tgt_…"; the break-glass grant shows "Activated by idn_01M9633…", "Reviewed by idn_01M9637…". | 09, 22, 33 |
| N-8 | P3 | `/settings/notifications` names an internal token as the missing permission. | Dana or Vic, `/settings/notifications`. | "Missing permission: …" naming a real permission, or no page-level refusal (own notifications). | "Missing permission: api". | `dana-settings_notifications`, `vic-settings_notifications` |
| N-9 | P3 | Break-glass review wording contradicts itself. | Grant detail of a reviewed grant. | One statement about acknowledgement. | Facts: "Notification: In-product only, acknowledged"; checklist: "Nobody acknowledged the notification"; the section "Acknowledged by: Nobody acknowledged the notification yet." after the review. (The first "acknowledged" is the activator accepting degraded mode.) | 33 |
| N-10 | P3 | An administrator's break-glass refusal does not say why. | `POST /break-glass-activations` as admin; Web: no activation entry. | "Only an owner holds breakglass.activate. Ask: Olivia Owner." | 403 `PERMISSION_DENIED` "Ask an administrator for a role with this permission at this scope." to an administrator. | §3.4 item 3 |
| N-11 | P3 | `whoami` cannot explain a gap between roles and token. | `mcp.ts developer whoami` with the narrowed token. | The person's effective permissions beside the token's scopes, or a pointer. | Only scopes, restrictions, grant and client IDs. `target_get` on production with a nonprod token still offers both causes (F-8). | §3.6 |
| N-12 | P3 | Production-reaching access plans are not found by target. | Filter operations by production after granting access to Dana on production. | The grant's operation under production. | Access operations have `subject.targetPath: null` (plans too); the target filter lists only the three migration operations. The audit event carries the target, so the audit filter works. | `GET /operations?target=…` |
| N-13 | P3 | An access plan for a staging-only grant is framed as production. | Bind `developer` on `demo/app/staging` to `ci-staging`; read the plan header. | Staging, or no tier chip. | Chip "Production", "Its tier is not known, so it is treated as production", dialog "Class high: A structural change, restart, credential rotation or session termination on production." The stored analysis says `coversProduction: "unknown"` even for a target-scoped binding whose target is known. | 16 |

(N-13 is the F-4 residual with a concrete new reproduction. Of the 13 new findings, 5 are P2 and 8 are P3.)

## 5. What I did not test, and why

- **The CLI.** I did not exercise `exponetdb access …` or `break-glass` in the CLI. The
  task listed it; I stayed in the Web App, REST and MCP for lack of time. Not verified.
- **Approvals by a second person.** No access change here needed one. The break-glass
  walk includes an admin approval, but I only saw its log and the grant record.
- **Break-glass activation by hand and the review form.** The repository's script played
  the owner's activation and revoke and the admin's review; I read the result as Sven.
  Webhook channels (HTTPS only) cannot be set up in a lab without an external host:
  "Add a webhook channel…" not tried.
- **Invitations, OAuth consent and the device flow in the browser, keyboard-only and
  screen-reader use, widths other than 1440x900.** Not in this round's scope.
- **Server logs and browser history** for the API key (F-S5). Not checked.
- **A production plan with the incident `developer` grant** (N-1): I removed the grant
  before testing it; INFERRED from the role catalog and the plan.
- **Audit chain verification, export and the retention pages** were visited only as far as
  the list and the drawer.
- **The WEB-1 lifecycle branch** (not merged): nothing from it is judged here.
- **Lab state left behind:** `x-sa` service account, two active keys on `ci-staging`, a
  hotfix migration on the lab production from the break-glass script, Dana's connected-app
  grants. All synthetic, on the disposable lab.
