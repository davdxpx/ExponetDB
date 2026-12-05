# UXT-3: security administration and restricted users

User-research walkthrough of the ExponetDB engineering maturation initiative.
Tester: an unbiased first-time user (no prior reading of the discovery reports).
Date: 2026-12-05. Lab: `tooling/dev/walkthrough` (commit of this branch's base),
Web App `http://localhost:8480`, people `owner`, `admin` ("Sven"), `developer`
("Dana", staging only), `viewer` ("Vic"), targets `demo/app/staging` and
`demo/app/production`. Product code was not changed. Screenshots are in
[`UXT-3/`](./UXT-3/).

Legend: **EXECUTED** = I did it in the lab (browser, REST, MCP) and saw the
result. **INFERRED** = concluded from page text or code, not exercised.

## 1. Summary per task

| # | Task | Completed | Verdict in one line |
|---|---|---|---|
| 1 | Review who has which access (EXECUTED) | **Partly** | People, roles, bindings, service accounts, OAuth clients and connected apps are all readable, but scopes show as raw IDs (`env_01M9…`, `tgt_01M9…`), there is no "what can this person do" view, and service accounts appear nowhere in People or Roles. |
| 2 | Grant Dana narrow production read, then revoke (EXECUTED) | **Partly** | Works in two plans (bind, remove) and both took effect at once, but the product has **no time-bound grant**, the plan and confirm texts are confusing, and the narrowest option is a whole built-in role. |
| 3 | CI service account + API key limited to staging, prove production is untouched (EXECUTED) | **Partly** | Worked, with an API call proving production is invisible (404) to the key. But the **Web App has no way to give a service account a role** (I had to call REST), and a key is created without any confirmation. |
| 4 | Find tasks 2 and 3 in the audit log (EXECUTED) | **Partly** | The chain is verified and searchable, but the events for role bindings and API keys do not say who got what: role binding events are "system:worker", no target, no person, no role. |
| 5 | Policies, approvals, self-approval, agent data reads, break-glass (EXECUTED) | **Partly** | The data-read-by-agents policy is clear and well explained. An admin cannot lower it (good), but the denial says only "Denied by the policy". Break-glass is a disabled page ("not available yet", OD-21). Approval and self-approval settings are not on the policy page in a form I could find. |
| 6 | Dana outside her rights (EXECUTED) | **Yes** (nothing succeeded that should not have) | Page-level refusals are good ("Missing permission: access.read. Ask someone who can grant it."), but production is a bare "Page not found", in-page refusals do not name the permission, and nothing says whom to ask. |
| 7 | Vic the same (EXECUTED) | **Yes** | No access leak found. The SQL page and "Draft a change" are offered to a viewer who cannot use them; the refusal is generic. |
| 8 | Permission conflict: binding allows X, MCP client scopes do not (EXECUTED) | **Yes** | Reproduced with `token.ts` and `mcp.ts`. The refusal is the best in the product (`INSUFFICIENT_SCOPE`, names `requiredScope`, says to reconnect). One variant (production hidden by tier) is misleading. |
| Security | Look for real problems (EXECUTED, partly INFERRED) | n/a | No P0 found. CSRF, framing, headers, IDOR on plans and operations and revoked-key handling all held. Findings F-S1 to F-S4 below are hardening points, not exploits. |

## 2. What I did, step by step

### Task 1 — who has which access (EXECUTED)
1. Signed in as `owner` (passkey), opened `/access/people`, `/access/roles`,
   `/access/service-accounts`, `/access/oauth-clients`, `/access/connected-apps`.
2. People lists each person with state, sign-in factors ("Passkeys: 1 ·
   Password: set · Authenticator app: set · Recovery codes left: 10"), roles and
   a bind-role form. Roles lists the six built-in roles with permissions and
   "Held by". OAuth clients explains open registration well.
3. Dana's existing binding reads "Developer · Environment env_01M93X9AQATVNFPS0N60PN6RAM".
   Nothing says "staging".

### Task 2 — Dana needs production read for an incident (EXECUTED)
1. People → Dana → Role "Viewer", Applies to "Target", target
   "demo/app/production (Production)" → "Create plan to bind role".
   Narrowest available: Viewer on one target. There is no custom role and no
   "read data only" choice; the roles list shows `data.read` only on Owner and Admin (Developer's
   list was cut off in my capture), not on Viewer or Operator, so there is no
   narrow "read rows on this one target" grant, and this Viewer grant
   gave Dana the production overview, schema, migrations and diagnostics but
   not rows. There is **no expiry field** anywhere in the form.
2. Plan page (`/changes/plans/pln_…`, screenshot 01): "Create a role binding —
   Production", "This plan has no target tier; it is treated as production",
   Policy passed, Approvals "No approval needed", Expires in 15 min. The
   expandable "Stored change" shows raw JSON with `identityId`, `roleId`,
   `targetId`, and "`coversProduction`: `unknown`".
3. Apply → dialog (screenshot 02): "Apply this plan? This changes a production
   target … Target: pln_01M9… … To confirm, type the target path
   pln_01M9…". The plan ID is labelled "target" and "target path". Typed the
   plan ID, applied. No re-authentication dialog appeared (I had just signed
   in with a passkey). The page then said **"Operation … is queued"** while the
   state badge said SUCCEEDED, and "The change ran on the target" for a role
   binding that touches no target.
4. As Dana: with the default token (non-production tier) production stayed
   invisible; with `token.ts developer --tier nonprod,prod --scope "targets.read schema.read"`
   `/api/v1/targets` listed both targets. In the Web App she saw the production
   overview, migrations and health. Backups: "Could not read (PERMISSION_DENIED)".
5. Revoked as `admin`: People → Dana → "Remove" next to the Viewer binding →
   dialog "Plan removing this role binding … This creates a plan to remove the
   role" (screenshot 03: it does not name the person, role or scope), plan,
   apply, typed plan ID. SUCCEEDED. Dana's still-valid REST token lost
   production immediately (targets list back to staging only). Good.
6. Gaps: no time-boxing (the admin must remember to revoke, and I see no
   reminder or "access expires" list); no link from a break-glass-style "incident
   access" request; the same person (admin) can plan and apply a production
   grant for someone else with no second approver ("Approvals: No approval
   needed").

### Task 3 — CI service account for staging only (EXECUTED)
1. `/access/service-accounts` → name "ci-staging" → created ("It has no role
   and no credential yet").
2. The page says "Give it a role through an access plan", but neither
   `/access/people` (the service account is not listed) nor the card has a
   role control, and `/access/roles` says "Role bindings are planned per
   person. Plan a binding on the People page". **I could not do this step in the
   Web App.** `POST /api/v1/role-bindings` (planRoleBinding) with the account's
   `idn_` ID, `developer`, environment scope worked and `POST /plans/{id}/apply`
   applied it, so this is a missing UI path, not a missing capability.
3. "Change scopes and limits" shows 23 checkboxes (reads, "records plans or
   checks, changes nothing", changes), a Tiers section, "Limit to targets"
   select, lifetime in days (default 90, max 365) and an optional label.
   Default: `targets.read`, non-production, all targets the roles reach.
   "Create API key": no reauth prompt appeared, no confirmation, and the key is
   shown once with "Copy key" / "Hide the key".
4. Proof: `curl -H "authorization: Bearer <key>" /api/v1/targets` → only
   `demo/app/staging`; `/targets/demo%2Fapp%2Fproduction` and
   `/targets/tgt_01M93XCS…` → **404 TARGET_NOT_FOUND** "No such target is visible
   to the caller"; `/identities` → 403 PERMISSION_DENIED. Revoking the key
   (`POST /api-keys/{id}/revoke`) made it return 401 immediately.
5. I created two keys because my first run did not capture the key text; the
   list showed two entries with only an ID (`key_01M9…`) because the label is
   optional. Easy to lose track of which is which.

### Task 4 — audit (EXECUTED)
`/audit` shows "Chain verified up to sequence 271", worker check times, "Off-host
export: No exporter is configured", rich filters (person, target, action,
time). Events for my tasks:

| What I did | What the log shows |
|---|---|
| Granted Dana production (owner) | `plan.created` and `operation.accepted` by "human #1", then `access.role_binding.create` by **"system:worker"**, Target "None" |
| Revoked it (admin) | same, `access.role_binding.delete` by "system:worker" |
| Created service account | `service_account.created` by "human #2", no name, no ID, Target None |
| Created API keys | `api_key.created` by "human #2": no key ID, no service account, no scopes, no tier |

The drawer (screenshot 06) holds only actor, target, reason, plan hash and
"Open plan / Open operation". To learn **who received which role where**, an
auditor has to open the plan, read raw JSON, and map `idn_`/`tgt_` IDs by hand.
Actors are pseudonyms ("human #2"); the Person filter resolves names, but the
event list never shows them, so "Adam did X to Dana" cannot be read off the
page. Complete? The sequence of events is complete; the **content** is not.

### Task 5 — policies and break-glass (EXECUTED)
- `/settings/policies`: "Data reads by tier — … An agent is every caller that is
  not a person in the Web App or the first-party CLI: an MCP client, a service
  account, an API key, CI … People only (production), People and agents
  (non-production)". Clear and honest. Other rules (e.g. `access.no-self-escalation`,
  `access.owner-only`) are listed read-only with plain explanations.
- Tried as `admin` to plan `data.read` → mode `enabled` (agents read production):
  plan created in state **DENIED**; the page says "Policy (Blocked): Denied by
  the policy. This plan cannot be applied." (screenshot 07). No rule name, no
  "only an owner may lower safety", no "ask Olivia Owner". As `owner` the same
  plan was `active` (I withdrew it, not applied).
- Approvals and self-approval: I found no setting in the Web App for "who may
  approve", "allow self-approval" or "second approver for access changes". The
  plan pages show "Approvals: No approval needed" for access changes.
  INFERRED from the page set; the policy list may carry these as read-only rules.
- Break-glass `/settings/break-glass`: "Activating break-glass is not available
  yet. It stays refused until the owner decides the notification channel
  (OD-21)". Honest, but a security administrator can neither configure nor
  rehearse it, and the text refers to an internal decision ID.

### Task 6 — Dana outside her rights (EXECUTED)
| Attempt | Result |
|---|---|
| Open `/t/demo/app/production` | **"Page not found — There is no page at this address."** (screenshot 08). No hint it exists or that access is missing. |
| `/access/people` | "You do not have access to People list · Missing permission: access.read · Ask someone who can grant it." plus a red "Role bindings could not be read … PERMISSION_DENIED" banner above it |
| `/audit` | "You do not have access to Audit events · Missing permission: audit.read" (and the filter form is shown anyway) |
| `/settings/policies` | "Missing permission: access.read" — the page needs `access.read`, not a policy permission, which is odd |
| `/approvals` | "Could not read Approvals queue · The identity lacks the permission at this scope. · This does not mean there is no Approvals queue. · PERMISSION_DENIED" — **no permission name**, boilerplate "does not mean" text |
| `/targets/register`, `/infrastructure/clusters` | Page-level "Missing permission: nodes.read / registry.manage"; registration form is shown with a red error inside it |
| SQL on staging | works (developer role); saved queries ok |
| Production plan / data read via REST and MCP | production target is a 404 `TARGET_NOT_FOUND`; production plans `pln_…` → 404 `PLAN_NOT_FOUND` |
| Identities, audit-events, role-bindings, service-accounts, policy-settings (REST) | 403 `PERMISSION_DENIED` "Ask an administrator for a role with this permission at this scope." |

The best refusals name the permission and say to ask someone who can grant it,
but **nothing says who** (there is no "your administrators: Adam Admin, Olivia
Owner"), and the same product uses three styles for one situation.

### Task 7 — Vic the viewer (EXECUTED)
Vic (global viewer) sees the production overview, migrations and schema.
Navigation offers Audit, People, Policies, Service accounts; each opens a
refusal page, never a list. The SQL page offers "Run", "Explain", "Save query"
and "Draft a change" on both targets; pressing Run returns "Could not read
query result — The identity lacks the permission at this scope … PERMISSION_DENIED"
(screenshot 09). Nothing that should succeed fails silently and nothing
forbidden succeeded. The Service accounts and OAuth clients pages show the full
explanatory text but the lists are refused (403). Viewer could read the
OAuth-client mode explanation only, which is public configuration text.

### Task 8 — permission conflict (EXECUTED)
Dana holds `developer` on staging, which includes `migrations.apply` and
`data.read` for non-production. Her MCP token was narrowed with
`token.ts developer --resource mcp --scope "targets.read schema.read"`:

- `tools/list` lists only 9 read tools (no `plan_apply`, `sql_query`,
  `migration_plan`): the tools list matches the grant.
- Calling `plan_apply` directly: `Refused: INSUFFICIENT_SCOPE. Next step:
  Reconnect the client and approve the scope named in requiredScope on the
  consent page` with `requiredScope: migrations.apply:nonprod`. Same for
  `sql_query` (`data.read:nonprod`) and `migration_plan` (`migrations.plan`).
- Good: the code differs from `PERMISSION_DENIED`, so a user can tell "my role
  is fine, my client is too narrow".
- Weak spot 1: `migration_plan` with empty arguments returns `VALIDATION_FAILED`
  before `INSUFFICIENT_SCOPE`; the user fixes arguments, then gets refused.
- Weak spot 2 (while Dana held the production binding): with the default
  non-production token, `target_get demo/app/production` returned
  `TARGET_NOT_FOUND … ask an administrator for access or give a new consent`.
  She already had access; only the consent's tier was missing. The message
  offers two causes and does not say which applies.

## 3. Findings

Severity: P0 broken or security, P1 blocks the task, P2 painful, P3 polish.
Evidence tags: screenshot numbers refer to `UXT-3/`.

### P1
**F-1 No Web App path to give a service account a role.** The service-account
page says "Give it a role through an access plan", but the only binding form
is on People, which lists people only; Roles says to use People. Without REST
the CI account stays useless ("refused everything"). Evidence: steps in task 3,
screenshot 04. EXECUTED.

**F-2 No time-bound or incident access.** The role-binding form has role and
scope only (screenshot 01 region, People card). The "least privilege, then
revoke" task depends on the administrator's memory. No expiry, no "access
review" list of production-reaching bindings, no reminder. Evidence: task 2.
EXECUTED (form fields read from the DOM: role, scope, target).

**F-3 Audit events for access changes do not say who got what.** Role-binding
create/delete are attributed to "system:worker", Target "None"; the
human only appears in generic `plan.created`/`operation.accepted` events;
`api_key.created` and `service_account.created` carry no key, account, scope or
name. Evidence: task 4 table, screenshot 06. EXECUTED (REST payloads inspected).

### P2
**F-4 Plan and confirm texts are wrong or confusing for access changes.**
- Confirm dialog labels the plan ID "Target" and asks to "type the target path
  pln_…" (screenshot 02).
- "This changes a production target" and "The change ran on the target" for a
  role binding that touches no target; plan class "High: … on production";
  "This plan has no target tier; it is treated as production"; `coversProduction`
  "unknown" in the stored change (screenshot 01).
- After success, the page still reads "Operation … is queued" next to a
  SUCCEEDED badge.
- The plan is headed "Create a role binding" and never names the person, role
  or scope in words; the user must read JSON.
EXECUTED.

**F-5 Raw IDs where names exist.** Bindings show "Environment env_01M93X9AQ…" and
"Target tgt_01M93XCS…" (task 1/2, screenshot 03 behind the dialog), although the
same page's select shows "demo/app/production (Production)". The remove dialog
does not name person, role or scope (screenshot 03). EXECUTED.

**F-6 Refusal styles are inconsistent; in-page refusals omit the permission.**
Page-level: "Missing permission: audit.read. Ask someone who can grant it."
Panel-level (Approvals, saved queries, SQL result, policy denial): "The identity
lacks the permission at this scope. This does not mean there is no X. PERMISSION_DENIED"
with no permission name and no next step (screenshots 09, 10). "Denied by the
policy" names no rule (screenshot 07). Nowhere does a refusal name the people
who can grant access. EXECUTED.

**F-7 Production is "Page not found" for people without access** (screenshot 08).
Probably a deliberate no-enumeration choice, but a user with a legitimate
incident cannot tell a typo from a missing grant; there is no "if you expected
to see this, ask an administrator". Contrast REST, whose 404 remediation does
say to ask for access. EXECUTED.

**F-8 Production-hidden-by-consent message is misleading** (task 8, weak spot
2): a user with a binding is told to ask an administrator. EXECUTED.

**F-9 Viewers are offered actions that cannot work.** Vic gets Run, Explain,
Save query and Draft a change on the SQL page, and navigation to Audit, People,
Policies and Service accounts that only open refusals (screenshots 09, 10);
Dana likewise sees `/audit`, `/access/people`, `/settings/*` in navigation.
The same for the backup panel "Could not read (PERMISSION_DENIED)" on the
production overview. EXECUTED.

**F-10 Approvals and self-approval are not visible as settings.** A security
administrator reviewing "policy settings (approvals, self-approval)" finds only
the data-read rule as editable; I could not find who may approve or whether
self-approval is allowed, and the access-change plans show "No approval needed"
with no second person. At minimum the page should state the rule in effect.
Partly INFERRED (I did not read every rule card).

**F-11 Break-glass is unconfigurable and references an internal ID.** "Activating
break-glass is not available yet … (OD-21)". EXECUTED.

**F-12 Service accounts are not on People, and their card shows no roles.** After
binding `developer` to `ci-staging` via REST, the service-account card still
listed no role (it shows scopes of keys only), and People does not list service
accounts, so a review of "who has access" can miss machine identities. EXECUTED
for the card and People; INFERRED for the Roles page "Held by" list (I did not
re-open it after the binding).

### P3
**F-13 No step-up for sensitive actions in my runs.** Applying a production
role binding and creating an API key asked for no passkey prompt. I had signed in
seconds earlier, so a recent-authentication window may explain it; I did not
test a stale session. The REST call applying the plan needed no typed
confirmation at all. INFERRED as a risk; the API error list does include
`REAUTH_REQUIRED`.

**F-14 Unlabeled API keys.** Label is optional, so lists show `key_01M9…` only;
no "last used by" or last IP. EXECUTED.

**F-15 Layout and accessibility.**
- SQL page: tab labels run together ("SavedHistoryTemplates", screenshot 09).
- Audit page: opening the details drawer scrolls the table sideways so the Time
  and Actor columns are clipped behind the sidebar (screenshot 06).
- Plans page "Technical details" repeats information with no section anchors.
- Audit filter form is shown to a user who has no audit access (refusal is
  below it).
EXECUTED (visual).

**F-16 "Operations" carry no target path.** Plans carry `subject.targetPath`,
operations show `null`, so a user cannot filter operations by target from the
list. EXECUTED (REST).

### Security observations (all EXECUTED unless noted)
| ID | Observation | Severity |
|---|---|---|
| F-S1 | **No exploit found.** CSRF: cookie session POSTs without a matching Origin and CSRF header → 403 `CSRF_FAILED` in four variants including a form post from `https://evil.example`. Headers: `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'`, `default-src 'none'`, `no-store`, `nosniff`, COOP/CORP. No CORS preflight answer. | info |
| F-S2 | IDOR on production plans and operations with Dana's and Vic's bearer tokens: `GET /plans/{prod plan}` → 404 `PLAN_NOT_FOUND`; plan and operation lists exclude production. Revoked bindings and API keys lose access on the next request (live evaluation). | info |
| F-S3 | The 422 before 401 ordering: a `POST /service-accounts` with an invalid body but a session cookie without the expected user agent returned `VALIDATION_FAILED` before `SESSION_EXPIRED`. A client can probe request schemas without a valid session. Low value to an attacker. | P3 |
| F-S4 | An access-change plan was applied by the same administrator who planned it with no second approver, and by REST with no typed confirmation. This is the stated default (no self-approval policy applies to access changes) but it is a weak point for production grants. INFERRED as a policy question. | P3 |
| F-S5 | Secrets: the API key is shown once, only its hash is stored (`apiKeys` list view has no secret fields); the key never appeared in audit JSON, URLs or page text after "Hide the key". Not checked: server logs, browser history for the invite link. | info |

## 4. Top-10 improvements

1. **Let the Web App bind roles to service accounts** (a bind form on the service
   account card, or list them on People) (F-1, F-12).
2. **Add an expiry to role bindings** and an "access that ends / production access"
   review list; offer an "incident access" preset (viewer + expiry) (F-2).
3. **Make audit events for access changes self-explanatory**: store person, role,
   scope, service account, key ID and scopes in the event and show the human
   as actor (not "system:worker") (F-3).
4. **Rewrite plan texts for access changes**: "Give Dana Developer the Viewer role
   on demo/app/production", no "target path", no "ran on the target", fix the
   "queued" line (F-4).
5. **Show names, not IDs, for scopes** and name person, role and scope in the
   remove dialog (F-5).
6. **One refusal pattern everywhere**: permission name, scope, and who can grant it
   (list the owners or administrators), including in panels, SQL results and
   policy denials ("only an owner may lower data-read safety") (F-6, F-8).
7. **Do not offer what will fail**: hide or disable Run, Explain, Save and the
   navigation entries a role cannot use, with a hover reason (F-9).
8. **State approval and self-approval rules on the Policies page**, and consider
   a second approver for production access grants (F-10, F-S4).
9. **Give "Page not found" a hint for production and removed targets** ("If you
   expected to see this, ask an administrator") and make the MCP
   `TARGET_NOT_FOUND` say when only the consent tier is missing (F-7, F-8).
10. **Polish**: fix tab spacing and the audit drawer layout, label API keys by
    default (name suggested from the account), and put the target path on
    operations (F-14, F-15, F-16).

## 5. What I did not test (honest gaps)
- A stale-session step-up for sensitive actions (F-13): needs waiting out the
  recent-authentication window.
- Approvals by another person for a production plan, and break-glass (not available).
- Invite links, OAuth consent and device flow in the browser; tokens in URLs
  other than what appeared in the pages I visited (none).
- Keyboard-only and screen-reader use; the accessibility notes are visual.
- Mobile widths. The lab ran only at 1440x900/1000.
