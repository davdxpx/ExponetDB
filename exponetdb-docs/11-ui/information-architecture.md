# Web App information architecture

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; UI language **[DECIDED]** 2026-10-13: English strings behind typed message keys ([OD-1](../00-product/open-decisions.md#od-1-web-app-language), resolved) |
| Applies to | Wave 8 (Web App), every wave that adds a surface |
| Read before | [`supabase-reference-audit.md`](./supabase-reference-audit.md), [`design-system.md`](./design-system.md), [`../06-rest-api/resources.md`](../06-rest-api/resources.md); where Studio still does more: [`studio-parity.md`](./studio-parity.md) |

The Web App is one **interface** over the same application layer as REST and MCP
(C-9). It contains no business logic: everything it shows comes from
`/api/v1`, and everything it changes is a plan applied through the Operations
Engine.

## 1. Design premise

Supabase Studio has one level that matters: organization → project, where a
project is one database. ExponetDB manages a **fleet of logical targets**
(`reosa/platform/production`) with environments, placed on clusters and servers
through node agents. Three things must be visible everywhere:

1. **Which target, which environment, which tier.** Production is always
   visually distinct.
2. **Whether what you see is fresh** (live, cached, stale, unknown; C-28).
3. **What would change and what is pending** (plans, operations, approvals).

## 2. Levels and routes

**[DECIDED]** (owner, 2026-10-21) The frame is built like Supabase Studio's,
natively (Studio's shell is not on the ADR-0030 allowlist):

- **Three levels, three rails.** The fleet (every page about many targets,
  Studio's organization level), one target (every page below
  `/t/<product>/<project>/<environment>`, Studio's project level) and the
  person's account. The rail lists the sections of the level the page is on:
  the fleet's sections (§2.1) in their four blocks, or the target's sections
  (§2.2) in their four groups. The account has no rail on a wide screen but a
  column (`Back to the fleet`, then the account settings and the activity),
  as Studio's account pages have.
- **A fixed frame.** The header (48 px) and the rail stay in place; only the
  page's own container scrolls, never the window. That container is in the
  tab order (a page with nothing focusable on it is still scrolled from the
  keyboard) and draws its focus ring inside itself.
- **List toolbars are one compact row**, as on Studio's list pages: a small
  search field, then each filter as a pill with its name and its control side
  by side (the name labels the control), and the table/grid switch as two
  icon buttons at the end.
- **The rail is collapsed to its icons on a wide screen and expands while the
  pointer rests on it** (the person can pin it open or closed from the rail's
  footer). A rail item's tooltip appears only after the pointer has rested on
  it for one second. On a phone the rail is a sheet opened from the header's
  menu button, and choosing a page closes it.
- **The header draws the path** of where the page is, each step divided by a
  slanted stroke: the mark (back to the fleet), the installation, then on a
  target's pages its product, project and environment (each a switcher, the
  environment with its tier and health), then at the end the target's
  Connect, the search and the account menu. The addresses do not change; the
  path is only drawn. On every other page the path names the section, the page
  and, on a detail page, its id (`ExponetDB / Changes / Plans / pln_…`), and
  each step above the page is a link to it. On a phone the last two steps are
  drawn: the page and the one above it; an id does not fit a narrow header and stands
  whole in a line above the page. An address the grammar refuses is never
  shown: the path ends at the page above it.
- **A fleet section with several pages** (for example Changes: plans,
  operations, approvals) shows its pages in a 256 px column beside the rail on
  a wide screen, headed by the section's name; on a phone they are listed
  under the section in the sheet.

### 2.1 Global level

| Section | Route | Purpose |
|---|---|---|
| **Overview** | `/` | the answer to "is everything all right?" in one sentence, with the five areas it rests on (§2.5 "Overview"); what stopped or is critical, only while there is such a thing; the databases, the one in need first; the latest changes; Control Plane health; while no target is connected, the four steps to the first one for a person with installation-wide `registry.manage`, for anyone else whom to ask |
| **Projects** | `/projects`, `/p/<product>/<project>`, `/p/<product>/<project>/execution-roles` | the portfolio of projects and each project's home ([ADR-0035](../01-architecture/adr/0035-studio-information-architecture.md)); a project's execution roles ([ADR-0034](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md)); administration of projects stays at `/settings/projects` |
| **Databases** | `/targets` | all targets, filterable by product, project, environment, tier, cluster, state; register target |
| **Changes** | `/changes` | plans (awaiting approval, approved, expired), operations (running, failed, needs attention), migration streams per project with environment promotion view (staging ahead of production) |
| **Infrastructure** | `/infrastructure/servers`, `/clusters`, `/nodes`, `/certificates` | servers, PostgreSQL clusters with placements, node agents (version, capabilities, heartbeat, clock skew), certificates (agent, PostgreSQL server, gateway) with expiry |
| **Backups** | `/backups` | per cluster: protection state, RPO measured vs objective, last verified backup, PITR window, drills and their evidence |
| **Access** | `/access/people`, `/roles`, `/project-roles`, `/service-accounts`, `/oauth-clients`, `/connected-apps`, `/connect` | identities, role bindings, service accounts with their API keys, OAuth/MCP clients, grants per person ("connected applications"), how to connect an MCP client (`/connect`) |
| **Audit** | `/audit` | audit search, chain verification status, export |
| **Settings** | `/settings/products`, `/environments`, `/policies`, `/notifications`, `/installation`, `/break-glass` | registry structure, environment tiers and evidence chain, policy settings, notification inbox and channels, installation info, break-glass grants and review |

**[OBSERVED]** (2026-10-13, Wave 8 Phase 8, `apps/web/src/shell/navigation.ts`,
`apps/web/src/routes/_app/admin/`) OAuth and MCP clients are administered on
**Access → OAuth clients** (`/access/oauth-clients`) and service accounts,
with their API keys, on **Access → Service accounts**
(`/access/service-accounts`); API keys have no page of their own (no
`/access/api-keys`, and it is no sign-in return target). The old paths
`/admin/clients` and `/admin/service-accounts` redirect to the new ones (the
server, the CLI and earlier documents link them). **Access → Connect a
client** (`/connect[?client=<id>]`) explains how to connect an MCP client to
this installation; it belongs to the Access section menu.

**[OBSERVED]** (maturation, 2026-12) Access resources have pages of their own,
so audit, approvals and plans can link "the actor" or "the client" to the
place where it is managed: a service account at
`/access/service-accounts/<idn_…>` (`GET /service-accounts/{id}`), a person at
`/access/people/<idn_…>` (`GET /identities/{id}`) and an OAuth client at
`/access/oauth-clients/<cli_…>` (`GET /oauth-clients/{id}`). Each page has the
same layout (design-system.md §3 "Detail pages"): the name as the title with
its state beside it, its key facts, its own sections, and one lifecycle block
last (disable, enable, revoke, erase). The lists show one row per resource,
whose name is a whole-row link to the page; the cards that expanded in place
are gone. An OAuth client's row also shows its `client_id` under the name
(untrusted text, cut at 64 characters with no "Show all"; whole on its page),
so clients with look-alike names stay apart. An id outside its grammar is "page not found" without a request;
the three paths are sign-in return targets
(`apps/web/src/lib/navigation/links.ts`) and have a breadcrumb trail
(Access, the list, the id). Erasing a person or a service account is a typed
confirmation with the name, and the dialog states what the erasure plan
removes (name, e-mail, profile, sessions, factors and unused links of a
person; the active role bindings with their count), what the Control Store
revokes in the same transaction (active grants and API keys, counted, with
the reason `identity_erased`, and a service account's OAuth client disabled:
`oauth.identity_left_active()` in the oauth-delegation bundle) and what stays
(audit, plans and operations with the id and a pseudonymous label; the last
owner can never be erased). A person's own page offers neither removal of
their own roles nor disabling or erasing themselves. A new service account is created from the header's "New service
account" sheet and opens on its page; a person is invited from the header's
"Invite person" sheet, the one-time link is shown once on the list page, and
"Assign a role" leads to the new person's page. The people list keeps its
filters in the address (`/access/people?q=…&state=…`, validated: an unknown
state or a text with control characters is dropped, never echoed). A CIMD
client is added from the OAuth clients page's "Add client" sheet; the OAuth
clients (`?state=`), the API key overview (`/access/service-accounts?keys=`)
and the connected applications (`?state=`) keep their filters in the address
too.

**[OBSERVED]** (Wave 8, `apps/web/src/shell/`) The shell's icon rail lists the
eight sections above (Overview, Databases, Changes, Infrastructure, Backups,
Access, Audit, Settings), each with an icon, a tooltip while collapsed and a
`G` sequence (`G` then `H`, `T`, `C`, `I`, `B`, `A`, `U`, `S`). A section with
more than one page shows its pages in a resizable section menu (256 px) beside
the page. Changes has the pages All changes (`/changes`), Plans
(`/changes/plans`, `G` then `P`), Operations (`/changes/operations`, `G` then
`O`) and Approvals (`/approvals`). The rail expands on hover (the default),
stays open or stays collapsed, kept per browser; small screens get it as a
sheet with the section pages listed under each section. An unknown path below
the shell renders "page not found" inside the shell.

**[OBSERVED]** (Wave 8 Phase 14, `apps/web/src/features/{access,audit,settings}/`)
**Access:** People (`/access/people`, identities of kind `human` with their
active role bindings; invite with the one-time link shown once and never
cached; a new invitation link; disable inline with an optional audit reason;
binding, unbinding, enabling and erasure are plans whose review page opens;
**[DECIDED]** (maturation F-2) the binding form offers "Access ends" (no end,
1 hour to 365 days; the end is computed on the server clock and named in the
plan) and an "Incident access" preset (one target, viewer, operator or
developer, at most 24 hours, a required reason), and a time-bound binding
shows its end),
Roles (`/access/roles`, the catalog and who holds each role where),
**[DECIDED]** (2026-12-23) Project roles (`/access/project-roles?scope=…`, a
product or a project; for whoever manages access for one product or project, without
`access.read`: the live roles that reach something there, who gave them, until
when, and why one cannot be taken away; a form that names a person by the
address of their account and says before the plan when somebody above has to
approve; a project's page links to it;
[`authorization.md` §3.4](../08-auth-and-security/authorization.md#34-roles-given-in-one-product-or-project)),
**[DECIDED]** (maturation F-2, 2026-12-05) Access review (`/access/review`,
`GET /access-review`: the live bindings that reach production, who, role,
where, granted by, since, until, covered production targets, flags with
"No end" first, last use shown as "Not recorded"; a switch lists every live
binding; above them, only while there are any, the service accounts
somebody left behind, each with a link to decide; the audit event details show an "Access change" row with who got
which role where, until when, which key, label and scopes, and that the
worker executed it for the actor (F-3); the policies page opens
with "Who approves a change": who may approve, how many people it takes,
self-approval and who may change that, and plans tightening
self-approval, loosening only for an owner (F-10); an API key row says the
using client is not recorded (F-14)) and
Connected applications (`/access/connected-apps`, `GET /grants` with client,
person, resource, scopes, tiers, expiry and `lastUsedAt`/`lastUseClass`,
revoke after a confirmation and re-authentication). The OAuth clients page
states both OD-5 rules (`open`, `review`) and that
`EXPONETDB_OAUTH_CLIENT_REGISTRATION` sets the mode; **[OBSERVED]** (Wave 8
completion, 2026-10-20) the page names the mode this installation runs from
`GET /installation` (`oauthClientRegistration`), and a failed or missing read
says so instead of claiming a mode. **Audit** (`/audit`): the
chain indicator over `GET /audit-events/chain` (verified through sequence N
at time T, broken with sequence and reason, "not verified yet" with the
reason, a failed read never shown as intact; somebody who may read the audit
of some databases only sees one sentence in its place that says so), the search with its filters as
validated URL parameters, event details with links to plan, operation and
migrations ledger only through the return-path allowlist, and the NDJSON
export for `policy.manage` (re-authentication, a `Blob` download, the next
part through the cursor; the personal-data warning and the offline
procedure of `audit.md` §5.1 as text). **Settings:** products, environments
(tier from the contract with the production chip, evidence chain; changes
are plans), policies (who approves first, then the `data.read` mode per tier, then every
rule by area in plain words with the number of people it asks for: the list opens with the rules
that need an approval, one set to a value it cannot use, such as 0 approvals, says that it refuses everything, a search
looks through all rules, and a row opens to the rule's id, version, own description, defaults and
settings; changes through `POST /policy-settings/plans` for the installation or one target),
installation and its health (unobserved components listed as not observed),
the notification inbox (`/settings/notifications`) and, for
`policy.manage`, the webhook channels (changes only through planned
operations), and `/settings/break-glass` (grants with reason and review as
untrusted text; filters by state and review state; revoke and the emergency
stop; a grant page `/settings/break-glass/<bgl_…>` with the timeline and
the post-incident review: a checklist built from the record, the
independence indicator, the permanent note after a confirmation and
re-authentication; 409 shown in the dialog). Every settings page shows a
banner while grants wait for their review.

**[IMPLEMENTED, maturation BG-UI]** Break-glass v2
([report](../14-roadmap/maturation/reports/BG-UI.md)): a denied plan whose
rule break-glass can override shows a break-glass block that reads
`GET /me/break-glass-availability?plan=` and either offers the activation
dialog, re-plans under a grant the person holds, or names each refusal
with its code and what to do. The activation dialog (also from a target's
overview for an owner, and from `/settings/break-glass?target=&plan=`, the
server's `activateUrl`) asks for 1 to 5 targets, the rules with their
risk tier, an incident reference, the reason (never prefilled), duration
and uses within the caps, the degraded-notification acknowledgement when
no external channel is enabled, and the typed path for production, then
the re-authentication. An app-wide banner under the header shows the
activator's active grants with Revoke, the unacknowledged notifications of
owners and admins with Acknowledge, and the active grants of a target on
its pages for owners and admins; never a reason.

**[OBSERVED]** (Wave 8 Phases 9 to 13, `apps/web/src/routes/_app/**` and
`apps/web/src/features/`) The remaining screens, one note each. Every list,
card and chart renders loading, failed, stale, partial and empty as
distinct states (§6); a failed read is never an empty list.

| Route | Source | What the screen is |
|---|---|---|
| `/projects`, `/p/<product>/<project>` | `features/projects/` | Projects portfolio and a project's home (§2.5, ADR-0035, proposed) |
| `/p/<product>/<project>/execution-roles[?show=all]` | `features/projects/execution-roles-page.tsx` | A project's execution roles (ADR-0034): the project map, each environment's bindings with "Change roles", the BYPASSRLS exceptions in force (`show=all` adds revoked ones) with "Declare an exception" and "Revoke"; each a plan that opens its review page |
| `/` | `features/fleet/` | Overview: the answer to "is everything all right?" with the areas it rests on, what stopped or is critical, the databases, the latest changes and the Control Plane's own health (§2.5) |
| `/targets` | `features/targets/` | Databases: search, filters and sort kept in the URL (validated), table and grid, cursor followed to a bound with a note when more exist; health per row is the one the list carries |
| `/targets/register` | `features/targets/register-page.tsx` | Register a target: product, project, environment, cluster and database; shows the cluster's declared tier; creates a registration plan (`POST /targets`) and opens it for review |
| `/changes` | `features/changes/changes-page.tsx` | Entry page to plans, operations and promotion; reads nothing itself |
| `/changes/plans`, `/changes/plans/$planId` | `features/plans/` | Plan list (a row per plan: what it does in words, its tier, state, time and ID) and the plan review page (§5). **[DECIDED]** (maturation walkthroughs UXT-2 F5/F10, UXT-3 F-4, UXT-4 F7) the review page renders the server's `confirmation`: "What happens" (first on the page: the change in one sentence with its facts, what can go wrong and how to undo it, names as untrusted text; [design-system.md §4](./design-system.md#4-rules); the stored JSON stays under "Technical details: the stored change"), "Before you start" (the applier's proof, approvals, cooling and the approver's own re-authentication, stated before anyone starts), and the production frame and the confirm dialog in terms of the real subject (a person, a server, a cluster or the installation is never called a target; the typed text is the subject's name, never a plan id; an unknown tier says so and stays treated as production). After an apply the page names the operation without a state that would go stale beside its badge |
| `/changes/operations`, `/changes/operations/$operationId` | `features/changes/` | Operations list; operation page with applied and verified as separate indicators, "Verify again" when `retryable`, cancel where the operation allows it |
| `/changes/promotion` | `features/changes/promotion-page.tsx` | Migration stream of one project against its environments in evidence order, from the Control Store mirrors (`source: cached`); a missing mirror cell is `unknown`, never "not applied" |
| `/approvals` | `features/approvals/` | Approvals queue (earlier URL, §2.1 parity). **[DECIDED]** (maturation D-9, P7) every non-critical item has a "Select for a batch approval" checkbox; the selection shows the server's combined impact (`GET /approvals/impact`: targets, tiers, kinds, classes, lock severities, destructive changes, evidence, requesting actors, plan hashes; untrusted text inert) and, when the server says the set is alike, one "Approve N selected" warning dialog with the checklist (reviewed; own plans; several requesters) that sends the hashes and digest exactly as shown (`POST /approvals/batch-approve`); a critical plan says it is approved on its own page. **[DECIDED]** (maturation D-8) below the queue, "Authorize several of your plans at once": what a window is, and behind "Choose plans" the person's own active non-critical Web App plans with checkboxes (closing the list drops the choice), the server's combined impact of the selection (`GET /authorization-windows/preview`), one warning dialog "Authorize N plans for 15 minutes" that re-authenticates once and sends the hashes and digest exactly as shown (`POST /authorization-windows`), and the live windows with their uses, end time and a Revoke action **[DECIDED]** (maturation round 2, UXT-5 N3) each card says what the plan changes in one sentence (a migration plan names its migrations; facts are untrusted text), the target, who asked (the display name where the server gives one, else the pseudonym `human #n`) and through which client (an agent's own name, marked unverified), and when the approval round ends. The risks, the way back and the notes on an agent, break-glass or an own plan stand before these facts; "Review the plan" is the card's main action and opens the plan, where the decision is taken; UXT-5 N2: the reject dialog takes an optional reason (at most 1000 characters, permanent, so no personal data and no secrets; invisible and direction-changing characters are refused before sending). UXT-4 N5: the plan page of a canceled operation waits for nothing: the approvals row says how the round ended (rejected with who decided and the reason quoted, expired, or canceled), the policy row no longer waits, and the apply row says the operation never ran |
| `/infrastructure`, `/servers`, `/servers/$serverId` | `features/infrastructure/` | Servers of the registry with the agent's last report, page by page ("Load more"), each row a whole-row link to the server's page; "Register server" in the header and in the empty list opens the resource sheet that plans the registration (maturation, 2026-12); the provider is chosen from a grouped list (cloud platforms, dedicated and hosting, own hardware and other) and shown everywhere with its logo left of its name (`provider.tsx`; **[DECIDED]** 2026-10-21, owner decision S11; [ADR-0033](../01-architecture/adr/0033-provider-glyphs-from-simple-icons.md)) |
| `/infrastructure/clusters`, `/clusters/$clusterId` | `features/infrastructure/` | PostgreSQL clusters with management mode, one tier column (the derived tier as the chip, the declared tier in words beneath), page by page with whole-row links, "Register cluster" opening the resource sheet, with an optional server the cluster runs on, and "Register cluster on this server" on a server's page with that server fixed (maturation, 2026-12; UXT-2 F8); placements, desired roles; role-verifier hand-off (the browser computes a SCRAM-SHA-256 verifier, never sends a password) |
| `/infrastructure/nodes`, `/nodes/$nodeId` | `features/infrastructure/` | Node agents, capabilities, jobs (never the job envelope), enrollment with a reveal-once token |
| `/infrastructure/certificates` | `features/infrastructure/certificates-page.tsx` | Certificate authorities of the agent PKI and the PostgreSQL CA with expiry |
| `/backups` | `features/wave9/` | **[OBSERVED]** (Wave 9 Part B) protection counts per state from `getBackupOverview`, each a link to the filtered list (`?state=`, contract values only), and a paged cluster list; **[OBSERVED]** (UXT-2 F3) a short "How a cluster gets backups" with a link to the servers for enrollment and the note that a repository is adopted, not created |
| `/t/<product>/<project>/<environment>` | `features/target-overview/` | Target overview: whether the database is all right in one sentence, health in incident order, open findings, the newest five changes, migrations against the other environments, health history, facts; each block reads and fails on its own |
| `…/schema`, `…/schema/$kind` | `features/schema/` | Schema browser (drift and the fingerprint in a short block, the fingerprint opens on request and gaps in it are always said; the kinds as one row of tabs; object lists by kind from `GET /targets/{id}/schema/objects` with an optional name filter, detail, a read-only row browser, visualizer with a table alternative; §2.4) |
| `…/migrations` | `features/migrations/` | Ledger from the target, timeline across environments, plans, drift summary, legacy import; no "run now" |
| `…/sql` | `features/sql/` | SQL workspace (§4) |
| `…/drift`, `…/findings` | `features/drift/`, `features/findings/` | Drift: the last recorded check (`GET /targets/{id}/drift-checks`: who or the schedule, status, counts, fingerprints), stored findings, then the result of a check run from the page (expected and actual side by side); "Accept drift" only creates a plan; new partitions built like their siblings (`partition_added`) stand apart from the deviations and are not counted with them, here, on the schema page and on the migrations page. Findings: filters from the address, keyset "load more" |
| `…/compare?to=<environment>` | `features/compare/` | Two environments of the project compared by schema (`POST /schema-diffs`), read-only, with named states for a fingerprint mismatch, a stale sample and environments that cannot be compared (§2.4) |
| `/findings` | `features/global-findings/` | Findings across every target the person may see (`GET /findings`), keyset paging, validated filters; under Overview (§2.4) |
| `…/performance`, `…/advisors`, `…/backups` | `features/wave9/` | **[OBSERVED]** (Wave 9 Part B) performance: one row of links leads to its pages (statements, tables and indexes at `…/performance?view=tables`, connections and locks, growth, limits per role, cost of observing); sampled statement statistics, a row per statement with its figures and its part of the time of the statements shown (window, order, limit; regressions with a time coincidence, never a cause; resets and gaps; "Show history" opens `…/performance/<queryId>?range&role`, one statement over time with the migrations, restarts and resets beside it, a missing value drawn as a gap with its reason, and "What could make it faster": proposals with evidence, price and way back that open as a draft of the SQL page, or the reason why there is none) and live table and index statistics; `…/performance/activity?range` (connections, lock waits and applications over time, with links to what is there now) and `…/performance/growth?range&schema&table` (size per day, tables that changed most, indexes by use, one table day by day) and `…/performance/roles` (the connection limit and stored time limits of each role next to what it used, proposals, and a form that reads the roles through the node and opens the plan; without a node agent the SQL for an administrator) and `…/performance/observing` (what observing costs the database: the verdict, statements and connections, every sampler's time), all reached from links on the Performance page, no navigation entries of their own; advisors: a run per chosen category, skipped rules listed as not a pass, open advisor findings; backups: protection (RPO with basis and uncertainty, RTO only from a passed drill, PITR window, WAL coverage), repositories (lock green only when proven), policy, paged backups, drills (offline ones labeled attestations), restores, runs and cluster findings, and the actions refresh and verify (inline), run, drill, recovery, discard and policy (plans), the runbook download checked against its sha256 and the offline drill record; a refused activation stays disabled with the server's reason. **[DECIDED, maturation WEB-1]** Each live repository row has "Allow runs" (adopted_observed only, with the acknowledgement that the host configuration stays), "Attest offline key" (not for an unencrypted one; a key-like statement is refused before the request) and "Retire" (two acknowledgements, optional reason), each a plan that opens its review page; retired records are hidden by default and listed with `?repositories=all`, without actions **[OBSERVED]** (UXT-2 F3) Above the actions, "Before a backup can run" lists each prerequisite as in place, missing or not known (a word before the line, no badge or box), read now: a node agent serving the cluster's server (link to the server for enrollment, or to the node), its capabilities `backup.run@1`, `run.status@1`, `backup.list@1`, a repository that allows runs (the same `runnableRepositories` rule as "Plan a backup run"; an observed-only one points to "Allow runs", REV-WEB1 R2-2), a repository to restore from (observed), and the server's `EXPONETDB_BACKUP_EXECUTION`, which the Web App cannot read and so never shows as in place; it ends with what the Web App cannot do yet (create a repository, install the agent or engine). A failed read is "not known", never "missing". |
| `…/connections`, `…/locks` | `features/connections/` | Connections: the figures that need attention, who blocks whom as a tree, then a row per session grouped by role and application (state and for how long, whom it blocks or waits for, one line of the statement) and the endpoints with probe results; more than three idle sessions of one application stand behind one line that counts them, but one that blocks others, was opened or had the focus last keeps its row, and nothing is folded with a filter, with the longest-first order or when the lock graph could not be read whole. Locks: the graph as tree and table. A session row opens in place with the statement, timings and actions: cancel query (inline, bound to backend and query start) and terminate session (a plan with a condition) for exactly that session, whose dialog keeps the session and the query it was opened for while the page reads on; disabled for ExponetDB's own sessions (told by their role; one that only carries its name is said to be not confirmed, here and on Locks, and the server refuses it too) and without `connections.operate` (Wave 9 Part B); the raw statement view is human only and re-authenticated |
| `…/configuration` | `features/configuration/` | Registry facts with copy actions, the data-read policy that applies, the PostgreSQL settings and the cluster's roles read live as the observer (source and time shown, secrets withheld, filterable; maturation DBX), ExponetDB's own credentials on the cluster; for registry administrators a Connect panel without secrets and the target's lifecycle (suspend, resume, decommission) as plans (§2.4) |
| `…/activity` | `features/activity/` | **[OBSERVED]** The history of the database: one timeline by UTC day of its changes, problems and times of bad health, `?show=changes` or `?show=problems` for one part (§3.2), then a link to the audit log filtered by this database (`audit.read`; without it the page names the permission). The filter finds events that name the target as their subject; plans, approvals, backups and operation steps do not, and the page says so |
| `/settings/*`, `/access/*`, `/audit`, `/account/*` | see the paragraphs above | Settings, access, audit and the account tabs |

**[DECIDED]** (Wave 8 order D6) Every earlier URL stays valid with the
behavior it has today, because the server, the CLI and MCP emit links to them
([order Appendix C](../14-roadmap/orders/wave-8-order.md#appendix-c--what-the-rebuild-must-preserve-parity-oracle)):
`/login`, `/setup#token=`, `/invite#token=`, `/recover#token=`, `/account`,
`/approvals#operation=`, `/step-up#id=`, `/credentials#cluster=`,
`/oauth/consent#request=`, `/oauth/device` and `/oauth/error?reason=`.
**[OBSERVED]** (Wave 8, owner decision S10) The account area is a set of tabs
under `/account`, opened from the avatar menu in the header (the picture or the
initials, the name and e-mail, the theme switch, the links below, sign out):
Profile (`/account`: display name, profile picture), Preferences
(`/account/preferences`: theme, sidebar, shortcuts, kept in this browser),
Security (`/account/security`: passkeys, password, authenticator app, recovery
codes, sessions), Connected applications (`/account/applications`) and Your
activity (`/account/activity`: `GET /audit-events?actor=self`, which needs
`audit.read`; without it the tab says so). A recovery session shows Security on
every path of the area and no tab navigation. The five paths are exact
`returnTo` targets.

**[OBSERVED]** (UXT-4 e) When a session ends in an open page, the page leaves
for `/login` with `returnTo` (when the page is an allowlisted target) and
`ended=1`; the sign-in page then says "Your session ended. Sign in again to
return to the page you were on." The flag is added only when the page had a
signed-in session, so a first visit is not told that a session ended. When
`returnTo` fails the allowlist (the account page follows), the note says only
"Your session ended. Sign in again." On a phone the target bar shows a
production target with a compact mark, named for a reader, instead of the full
chip (REV-WEB1 R2-4).

**[OBSERVED]** An open page belongs to the person it was opened for. When
somebody else signs in in the same browser (another tab), it notices with its
next request or when it comes back into view or gets the focus, sends nothing more, disappears
and opens the start page for the person who is signed in
([ADR-0032](../01-architecture/adr/0032-web-app-browser-transport.md) item 4).

**[DECIDED]** (owner, 2026-10-21) The account pages are laid out as Studio's:
the pages are listed in the account's column (§2), not as tabs on the page;
each section is a title above a card, each setting a row of the card with its
name (and a line about it) on the left and its value or control on the right,
stacked on a phone; the actions that save a card are in its footer on the
right. Lists (passkeys, sessions, applications, activity) are cards of rows.

**[PLANNED]** `/approvals#operation=op_…` redirects to the plan review page
`/changes/plans/<id>` (§5).

### 2.2 Target level

Route: `/t/<product>/<project>/<environment>/<section>` (target paths are
immutable, so URLs are stable; ids are used for API calls).

| Section | Route suffix | Content |
|---|---|---|
| **Overview** | `` | whether the database is all right in one sentence, version, placement, health in incident order (path, answers, stuck; [`../10-observability/health.md`](../10-observability/health.md)), open findings, recent changes, migrations vs other environments, health history |
| **Data** | `/data` | the rows of a table or materialized view, read-only: the list of tables, the first 100 rows of the chosen one, filters, sort, cancel (§2.4 "Data") |
| **Schema** | `/schema/...` | schemas, tables, views, materialized views, functions, triggers, types, sequences, extensions, indexes, policies, privileges, visualizer; fingerprint and drift status |
| **Migrations** | `/migrations` | ledger (applied, verified, by whom, checksum), pending bundles, plans, evidence from the evidence environment, drift findings, legacy import status |
| **SQL** | `/sql` | read-only query workspace and migration drafting (§4) |
| **Performance** | `/performance` | statement statistics, regressions linked to migrations, table and index health, wraparound, I/O, checkpoints |
| **Connections** | `/connections` | sessions grouped by role/application, conditions, cancel/terminate plans, endpoints (direct, pooler) with probe results |
| **Locks** | `/locks` | blocking trees, waiting sessions, lock modes |
| **Backups** | `/backups` | cluster backups relevant to this target, PITR window, restore plans and drills |
| **Configuration** | `/configuration` | target settings (data reads, maintenance windows, lock timeout defaults), PostgreSQL settings (read; changes are cluster plans), roles relevant to this database |
| **Advisors** | `/advisors` | findings with remediation and draft fixes |
| **Activity** | `/activity` | the timeline of the database (changes, problems, bad health; §3.2) and the way to its audit log |

**[DECIDED]** (owner, 2026-10-21) The target's rail groups its sections as
Studio groups a project's: the work on the data (Overview, Data, Schema, SQL), the
changes (Migrations, Compare, Drift), the running database (Connections,
Locks, Performance, Activity, Findings, Advisors) and the target's settings
(Backups, Configuration). The tabs above the target's pages are gone; the rail
is the target's navigation. Restore lives
inside Backups because a restore always starts from a backup and its
destination is never the current target in place
([`../09-backups-and-restore/restore.md`](../09-backups-and-restore/restore.md)).
Logs are part of Connections and Performance (redacted PostgreSQL log lines via
the node capability), not a separate section, because they are only useful in
context.

### 2.3 Server, cluster and node level

`/infrastructure/servers/<id>`: first how the server is doing, in one
sentence with its causes, and under it the load, the memory and the fullest
disk its agent watches, with the time of the report. **[DECIDED]** The answer is
good only when the agent was read now, is active and reported a disk below
80 %, and the clusters registered on the server were read in full; from 80 % it asks for a look, from 90 % for help (`disk_high`,
[`health.md` §3](../10-observability/health.md#3-named-conditions)). A silent
agent is a problem and leaves the server's state unknown: its values stay as the
last ones, without a color. A server without an agent, a read that failed or
does not hold every node, and a value that was not reported (the node read
answers 0) are said as such, never as fine. The good sentence speaks
of the agent and the disks it watches only: whether PostgreSQL runs is not in
the report, and the page says so. A registered cluster managed through the agent
that did not answer when it last connected, a limited agent, a clock off by more than
30 s and a certificate that missed its renewal ask for a look. Then come the
clusters and nodes on the server, its facts, enrollment and removal.
"Register cluster on this server" and the enrollment of a node appear only with
`registry.manage` for the whole installation, on a server that is not retired.

`/infrastructure/clusters/<id>`: placements (which targets live here), PostgreSQL
version and settings, roles (cluster-wide desired state), extensions available,
WAL and archive status, replication, backups, restart and configuration plans.
**[DECIDED, maturation WEB-1]** An "Administration" section after the declared
tier holds "Declare memory limit" (`planClusterMemoryLimit`, OD-68: a service
limit, strict overcommit or none) and, for an external cluster only, "Adopt
with the node agent" (`planClusterAgentAdoption`, OD-54: one way, with the
acknowledgement and an optional node of the cluster's server); both need
`registry.manage` at production and open the plan's review page. The dialog
names the value declared today from the cluster read's `memoryLimit` ("no
memory limit is declared" when it is `null`; a server without the field is
said not to tell) and preselects nothing
([report WEB-1](../14-roadmap/maturation/reports/WEB-1.md)).

`/infrastructure/nodes/<id>`: agent status, capabilities, host metrics,
packages (installed vs available), jobs history, enrollment and certificate.
**[OBSERVED]** (UXT-2 F2) Each applied enrollment in the token list reads
its operation: "Reveal token" is offered only when the operation succeeded
and its 30 minutes have not passed. A failed enrollment shows its state, its
error code with the catalog text as plain text (a past outcome, not an alert
per row) and a link to the operation, and no reveal;
one still at work, one whose window closed and one whose outcome could not
be read offer no reveal either (the last offers a new read). A refused plan
or reveal shows the failure report, not a bare line.

### 2.4 Studio parity (Wave 8 completion, 2026-10-20)

**[OBSERVED]** What the Wave 8 completion added after comparing every area
with Supabase Studio ([`studio-parity.md`](./studio-parity.md)); everything
else on this page still holds.

- **Shell.** A crash page is the router's default error component (Try
  again, Reload, a copyable diagnostic of route id, time and app version;
  the error itself is never read or shown). The command menu has go-to
  commands for every target section and schema kind, "Query the database"
  and "Draft a change" (`/sql?mode=`), and a "Switch database…" page. Target
  pages have a database switcher in the context bar (grouped by product and
  project with tier chips, keeping the section) and the last five targets per
  person as "Recent" (`exdb.recent.targets.<identityId>`, removed at sign-out
  and when a session ends, like the SQL drafts). The shell draws the trail
  of a detail page from the matched route, from validated ids only: in the
  header, and for a schema kind of a database in a row above the page. The
  pages of a database have `D` sequences (`D` then `S` schema, `D` then `T`
  data, only for a person who may read data there, `D` then `B` backups; `TARGET_SHORTCUTS` in `navigation.ts`), listed by `?` and in the
  tooltips of the target's rail. The target header carries a
  health chip (state, source and age; "not read", "out of date" and "no
  sample" are never green) and the Findings tab an open-findings badge after
  a successful read. Rail tooltips show their shortcut keys; navigating to
  another path scrolls to the top; the section menu width is kept per
  browser; the account menu shows the app version once read. `G` then `T`
  reads "Go to databases".
- **Fleet and targets.** The overview shows up to six databases as
  cards, the one that needs a person most first, and says so when the list is
  cut; its findings lead to `/findings`. The targets list filters by product and
  project on the server, copies a path or a target id, and remembers view and
  sort per browser (the address wins).
- **Settings and infrastructure.** `/settings/projects` lists projects
  page by page ("Load more"), creates one (`planProject`) and changes one
  (`planProjectChange`, with a before/after table); both open in the resource
  sheet (design-system.md §3 "Create and edit": "New project" in the header
  and in the empty list, "Edit project" on a row), and the edit sheet has its
  own URL `/settings/projects?edit=<projectId>` (read with `getProject`, so a
  link from the project home or elsewhere opens it) **[OBSERVED]**
  (maturation, 2026-12). Products ("New product", "Load more") and
  environments ("New environment" with the product chosen in the sheet, or
  from a product's empty list; "Edit" on a row) follow the same pattern; no
  settings page keeps an always-visible create form below its list. Clusters: register an external cluster, its role
  bootstrap SQL as read-only text, register a database, add and retire
  endpoints, rotate an agent-managed credential; each is a plan.
- **Configuration.** Suspend, resume (suspended targets only) and
  decommission (typed exact path; "the path is never reused") with a reason
  code and the audit warning; a Connect panel for registry administrators
  only ([OD-41](../00-product/open-decisions.md#od-41-connection-details-for-people-without-registrymanage)):
  host, port, database, TLS server name, `sslmode=verify-full`, the recorded
  probes and a URI and `psql` line with `<role>` and `[YOUR-PASSWORD]`
  placeholders; ExponetDB never holds application passwords.
- **Schema.** Object lists by kind without a filter (an optional name filter,
  "N of total", a partial snapshot named), policies grouped by table; a
  read-only row browser for tables and materialized views (not for plain
  views: the server refuses to read them, [`sql-execution-security.md` §2.1](../03-database-model/sql-execution-security.md))
  ([OD-42](../00-product/open-decisions.md#od-42-how-the-read-only-table-browser-reads-rows)):
  one `SELECT` per press through `POST /targets/{id}/queries` (admitted,
  masked, capped and audited by the server), identifiers from the schema read
  always quoted, filter values as bind parameters, operators from a fixed
  list, keyset paging on the primary key where it compares exactly, gated on
  `data.read` and the data-read setting, a refusal shown as a refusal; deep
  links (`q`, `schema`, the object, tab, sort) with names never in
  the path; **[DECIDED]** (2026-12-23) a filter is never in the address,
  because its value is often a value of a row and an address stays in the
  browser's history and in copied links: filters live in the page only, an
  older link loses its `filter` on opening, and "Open in SQL editor" hands
  its text (with the filter values as literals) over in memory, where it becomes a tab like any other; copy name and link; key tokens and a foreign-key jump; "Query
  this table", "Open definition in SQL editor" and "Draft a change" (opened,
  never run); a searchable schema selector; the visualizer finds a table with
  its neighbors and downloads an SVG built from the read (no
  `foreignObject`, remote font, script or style) or copies Markdown.
- **Data.** **[DECIDED]** (2026-12-23) The rows of a table have a page of
  their own beside Schema, because looking at rows is a task and not a detail
  of a structure. It is the row browser of the schema pages with the same
  statement, gate, limits and audit event (`data.read`); there is no second
  read path. Choosing a table in the list is a press and reads its first page;
  a link, a reload and the back button are none and read nothing. "Filter by
  this value" makes a filter of the active cell (not of a masked, cut, JSON,
  array or binary one; NULL becomes "is null"). A running read can be
  canceled on the database; a cancel that is pressed before the read has
  reached the server is held until it has, and a read that a new filter or sort replaces is
  canceled by itself, as is one that is left behind for another table or page.
  A person with `audit.read` gets a link to the reads of
  this database in the audit. A schema change shows in the list after at most
  30 seconds (the reuse of a schema read).
  Pages that name a table lead there, for a person who may read data in that
  database and for nobody else: the search (§3.1), "See its rows" of a table on
  the schema page, the tables and indexes of the performance page, and the
  proposals for a slow statement. The table statistics do not say whether a name
  is a table or a materialized view, so their link narrows the list to the name
  instead of choosing an object. Statistics and proposals can name a table the
  schema snapshot leaves out (one of an extension, or in a schema the project does
  not manage); where the list then finds nothing, or a named object is gone, the
  data page says why a table can be missing. Where the
  rows may not be read, the page still leads to the structure of the table a
  link named. The links follow the permission only: the data-read setting of a
  database is not readable for everyone, so where it switches reads off, a link
  still opens the data page, which says so and leads to the structure.
- **What a read costs.** **[DECIDED]** (2026-12-23) "What does this read
  cost?" on the row browser sends the same statement with the same values to
  `/explain` (a plain `EXPLAIN`, never `ANALYZE`, so no row is read; an audited
  `data.read` like the others) and says the plan in words: how each table is
  read, whether the rows are sorted, about how many match, and whether the read
  is light, noticeable (total cost from 1,000) or heavy (from 100,000). It is
  called an estimate and never a time. When the read is not light, walks
  through the table and no index starts with a filtered column, it names that
  column. The Explain result of the SQL page opens with the same words
  (`apps/web/src/features/sql/plan-words.ts`).
- **Migrations and changes.** "Plan on <environment>" plans bundles that are
  already in the bundle store by their ids on another environment (the
  promotion of a migration verified on staging), after showing each bundle's
  evidence state for a production destination; a "View SQL" panel (the
  bundle's revisions, `up.sql`, `verify.sql` and `down.sql` as numbered text
  with hidden characters by code point, a revision diff, this target's
  events and verification runs); every reader of a plan sees its files from
  the bundle store; the plans list filters by state, kind, actor and target
  ("My plans", "Awaiting approval") and loads more; "Withdraw plan" on an own
  active plan made in the Web App (the server binds a withdrawal to the
  plan's client); environments compared by schema (`…/compare`).
- **Connections and overview.** See [`../10-observability/health.md` §9](../10-observability/health.md#9-surfaces).
- **Access and audit.** Audit: quick ranges and local date-time inputs sent
  as UTC, a target picker and a person filter (`identity`), "No match" with
  Reset for a filtered search. Role bindings: scope pickers by name with the
  tier each covers and the role's description. API keys and machine grants:
  "Limit to targets" (all, or up to 64), shown on each key and grant, with a
  warning when production is combined with all targets. Service accounts:
  disable (reason, re-authentication), enable and erase by plan, revoke a
  machine grant, the responsible person by name, and an "All API keys"
  overview with last use and expiry. People: a text and state filter, "You",
  the profile picture, "Assign a role" after an invitation. OAuth clients: a
  state filter with the pending count, and each client's last use and active
  grants (`lastUsedAt`, `activeGrantCount`).

### 2.5 UI/UX overhaul (2026-10-26, proposed)

**[PLANNED]** (the owner's UI/UX order of 2026-10-26, [ADR-0035](../01-architecture/adr/0035-studio-information-architecture.md), proposed; built for the review before Wave 11, [`PRE-WAVE-11-REVIEW.md`](../14-roadmap/PRE-WAVE-11-REVIEW.md))

- **Overview** (`/`): **[DECIDED]** the page answers one question first, "is
  everything all right?", in one sentence, and lists beside it the five areas
  the sentence rests on: databases, backups, changes, findings and ExponetDB
  itself (`features/fleet/verdict.ts`). Each area says what was measured, in
  words, with a link to the list filtered the same way.
  - "Everything is all right." is said only when all five were read now and all
    are good. An area that could not be read, that the person may not see, that
    is more than a minute old or was counted only in part is "not known": it never counts as good, and the
    sentence then says that not everything could be checked. The server leaves
    out changes a person may not read without saying so; whoever cannot read
    every kind of change for the whole installation is told so and never sees
    "all right".
  - A problem is said as soon as it is known, even while other areas still load:
    a database that does not answer or is unhealthy, a cluster without
    protection, a stopped change, a critical finding, and a part of ExponetDB that is down or cannot do its work
    (no worker, a missing key, an audit log that failed its check, refused
    migrations).
  - "Worth a look" is what is open or did not work: a warning, a plan that
    waits for approval, a change that failed or did not pass its check in the last
    48 hours, one that waited to start or was checked for over half an hour, a backup no restore has proven, a degraded part, and a
    suspended database (the system suspends one by itself when its identity does
    not match). A running change and an info finding are not.
  - A service account somebody left behind is "worth a look" too: it, or a key
    of a person who left, goes on working and nobody decided about it.
  - The server counts the changes (`GET /fleet`,
    [`health.md` §10](../10-observability/health.md#10-fleet-overview-and-findings-across-targets)):
    one that a recovery closed is not counted, nor are the regular backup list
    reads of the system, whose results show through the backups. A finished change
    keeps its state for good, so after 48 hours it is no longer named here.
    Findings are those of databases; what concerns a whole cluster shows through
    its protection.
  - Two settings are needed for "all right": the size of ExponetDB's own volume
    (`EXPONETDB_CONTROL_STORE_VOLUME_BYTES`) and a second place for the audit log.
  - Somebody who holds no permission at all, usually right after the invitation,
    sees one sentence, whom to ask and "Check again" in place of everything
    below it; nothing else is read.
  - While no database is connected the first steps take the place of the answer;
    areas with a problem or something worth a look are listed below them.
  - Below it, unless the counts say there is none: the changes that stopped
    (`GET /operations?state=needs_attention&limit=5`) and the newest critical
    findings. Then the databases as cards, worst health first, production
    before the rest; the newest changes in plain words; and the Control Plane's
    parts in words: what is not operational stands open with its reasons, what is
    operational is counted in one line that opens and carries the oldest of
    their times. The parts it could not observe are always listed and never
    counted as operational; why each is missing is said once, in the
    banner above, or beside the part while the values are old.
- **Projects** (`/projects`): cards or a table, search over name and path,
  product filter, pages of 24 cards or 50 rows, everything in the address;
  three bounded reads (projects, products, targets), none per project.
  **Project home** (`/p/<product>/<project>`): environments as links to their
  targets (production marked on the card's edge), the migration stream per
  environment (verified, applied without a verification, not applied, failed
  or divergent, unknown: an unmirrored cell is never "not applied"), and the
  clusters the environments are placed on (from at most twelve cached target
  reads). The environment menu of a target links its project's home.
  **[DECIDED, maturation WEB-1]** The header of a project's home links its
  **execution roles** (`/p/<product>/<project>/execution-roles`): the
  project map (alias → role), per environment the role each alias takes and
  whether it is bound there, and the BYPASSRLS exceptions (in force by
  default, revoked ones with `?show=all`). "Change roles", "Declare an
  exception" and "Revoke" are forms that create a plan
  (`planExecutionRoleBindings`, `planExecutionRoleException`,
  `planExecutionRoleExceptionRevocation`) and open its review page; they need
  `registry.manage` (the server checks the environment's tier).
- **Target overview** opens with the target's path, its lifecycle unless it is
  active (the tier stands in the header, production also beside the page title, not a third time), one
  sentence that says whether the database is all right (`answer.tsx`): good only
  for a healthy sample and findings that were both read in full and at most a minute old,
  with no health question that has a problem and no open finding above "info".
  A critical finding is a problem beside a healthy or a limited sample; a read that failed, is old or unknown, and a
  database that was never sampled, say so. When the sample names causes, the two
  worst stand below it. The backups are not part of the sentence: unless their
  protection was read and is `protected`, a line below says so (at risk, not
  protected, not proven, not known, none set up, not shown to the person), weighs what the
  start page gives the same state and leads to the backups. Then the
  first facts (PostgreSQL version, migrations applied and the last one, open
  findings, the cluster's backup protection) and a card drawing the recorded
  placement (server, cluster with its management mode, this database) that
  is a link to the cluster; below the large width the card is one line with the
  names of the cluster and the server. The count of open findings comes from the same read as the
  sentence while that read holds them all. The page says "database" and
  "migration" where a person reads and keeps "target", "bundle", "ledger" and
  "head" for the pages that need the difference. The generations of the database
  and of its placement are folded under "Numbers for support".
- **Target health** asks three questions in incident order. One without a
  problem is a line that opens to its probes; what the sample notes beside it
  stays in sight. A question with a problem, not observed or of an unknown
  sample is always open. The changes below are the rows of the history (kind in
  words, who, applied and verified apart), newest five, with a link to all.
- **History** keeps in sight where the read ended, the entries it held back and
  health that was not sampled from the start of the 14 days; how the list is made
  (steps, short pauses, what is listed elsewhere or not shown to the person) is
  folded behind one line, open at first under an empty list.
- **Connect** (`?connect=<mode>` on target pages, `&environment=` on a
  project's home): a wide right sheet with five modes (direct connection,
  application templates for `.env`, node-postgres, psycopg and pgx, the
  ExponetDB CLI, MCP, the management API); addresses and templates for
  `registry.manage` only (OD-41); no secret.
- **Migrations** (`?view=history|pending|timeline|promote|plans|drift|import`):
  the ledger's counters as links, one view at a time, a paged and filtered
  history (`q`, `origin`, `verification`, `sort`, `page`, `size`, the open SQL
  panel `migration`), the timeline's newest 25 bundles widened by 100 on
  request, the import report summarized and paged with undecided items first.
  **[DECIDED, maturation WEB-1]** Recovery lives where a person meets the
  problem: each applied row of the history has an "Actions" menu with
  "Verify again" (`verifyMigration`, an operation that runs verify.sql after
  a dialog, then its operation page) and "Plan rollback"
  (`planMigrationRollback`, created at once: a plan changes nothing and its
  review page is the confirmation; a refusal such as dependents applied shows
  its details in the row); the warning about a stopped non-transactional
  bundle carries "Plan resume of <id>" (`planMigrationResume`, optional
  cleanup); the warning that the mirror differs carries "Plan ledger
  reconciliation" (`planLedgerReconcile`, `adopt_target` with a note;
  `flag_untrusted` is not offered while OD-59 is open). The import view
  without a report offers "Plan an import analysis" (`planImportAnalysis`:
  an empty nonprod scratch target of the project, a baseline name, the
  legacy `.sql` files read in the browser and sent in name order, the legacy
  ledgers to read). The timeline view ends with "Purge unused revisions"
  (`planRevisionPurge`, OD-70, `operations.recover`, a reason).
  **[DECIDED, UXT-1 F-10, F-13]** Each pending bundle has "Revise" beside
  "View SQL": a sheet that loads the newest stored revision, lets the person
  edit `up.sql` and `verify.sql` (manifest, id and name stay) and plans the
  bundle again on this target with the execution role and search path, so the
  server stores the next revision; the pending view says that a failed or
  refused bundle is fixed this way, not with a new migration.
  **[DECIDED, UXT-1 round 2 N-04]** The SQL draft and "Revise" both offer an
  optional rollback script ("Include a rollback script (down.sql)"): its
  statements, its declared safety (`safe`, `lossy`, `unsafe`, worded as
  [`failure-and-recovery.md` §3](../04-migrations/failure-and-recovery.md#3-downsql))
  and notes for the approver. The texts say what the CLI and the documents
  say: it never runs by itself, running it is its own rollback plan with
  approval on production, and a follow-up migration is the preferred fix.
  Switched on, a plan waits until the script and its safety are given. The
  draft writes the manifest's `rollback:` block; Revise replaces only that
  block of the stored manifest (adding, changing or removing the rollback is a
  change of the bundle), and the bundle sends `down.sql` beside the other
  files.
  **[DECIDED, UXT-1 round 2 N-08]** The migration counters leave a rolled-back
  (`reverted`) ledger row out of Applied, Verified and the failure counts and
  name it under Applied ("1 rolled back, not counted"), as the target overview
  does.
  **[DECIDED, UXT-1 round 2 N-01]** A migration whose verification failed
  offers "Correct verify.sql" (in its ledger row and on the operation page):
  the Revise sheet in a verify mode, where `up.sql` is read-only and
  `verify.sql` and the rollback script can change; it stores a verify revision
  through `POST /projects/{id}/bundles` (no plan; the server answers
  `verify_revision`) and then points to "Verify again". A wrong change is
  fixed with a follow-up migration, which the page says too.
  **[DECIDED, UXT-1 round 2 N-02]** A retry the server offers is worded by
  the failure kind the server sends (`MigrationProgress.failureKind`,
  failure-and-recovery.md §1.1): `transient` clears by itself,
  `environment` needs the database server fixed first, and every other kind
  (or none, from an older server) gets the neutral text. The Web App keeps no
  SQLSTATE table of its own.
  **[DECIDED, UXT-1 round 2 N-07, N-04, N-11]** The plan analysis names the
  lock behind "Strongest lock" (`summary.strongestLock`: mode, relation,
  statement and migration); a lock on a table the same transactional bundle
  creates says it waits for nobody and does not count, so "None" beside a
  SHARE lock is explained. Each migration says whether the relation sizes
  behind the rewrite estimates were read (`sizes`), so a missing estimate never
  reads as "no rewrite". A rollback plan shows the same analysis as an apply
  plan. The `prepare` step of "Verify again" says that it reads the stored
  bundle and the target and that up.sql never runs.
  **[DECIDED, REV-WEB1 R5-1, R5-2]** A rollback plan's analysis begins with
  its declared safety (`analysis.safety`, worded as
  [`failure-and-recovery.md` §3](../04-migrations/failure-and-recovery.md#3-downsql):
  safe, lossy, unsafe; "not declared" when null) and its dependents
  (`analysis.dependents`: none, or how many applied migrations depend on the
  one rolled back). Its down.sql analysis has no declared/observed agreement,
  so nothing is said about one; other plan kinds keep "(agreement not
  known)".
  "Correct verify.sql" on the operation page needs `migrations.plan`, as in
  the ledger, and appears only for a run whose status is `failed` (R3-3); the
  sheet says what the bundle store answered, so an `unchanged` ingest never
  reads as stored. In verify mode the execution role alias, search path and
  timeouts are not entered: they are read from the plan that applied the
  migration (its migration item and its alias map) and shown read-only, and
  the revision is stored with exactly those, so its apply checksum cannot
  differ by what the form holds. When that plan does not name them
  unambiguously, the sheet stores nothing and says to use the CLI.
  **[DECIDED, UXT-1 round 2 N-03]** The draft and Revise fill the execution
  role from the aliases the target resolves (`POST
  /targets/{target}/migrations/validate`, names only, `migrations.read` on the
  target); the project's execution roles stay a project read. The Promotion
  page tells a person refused the project's stream who can promote (an owner,
  an administrator or a project-wide role) instead of "Could not read"
  (OD-87).
- **Servers and clusters** end with "Remove from ExponetDB"
  ([`registry.md` §4.4](../02-control-plane/registry.md#44-retiring-a-server-or-a-cluster)):
  what removal does and never does, what blocks it now bottom-up with links,
  and the plan once nothing blocks; a retired record says so. A registered
  database that is no current placement can be retired from the cluster page.

## 3. Context bar and switching

- Header chain: `Product ▾ / Project ▾ / Environment ▾` on target pages, with
  the environment chip coloured by tier (production uses the reserved
  production color and label everywhere, including dialogs and toasts).
- **Switching environment keeps the page**: from
  `/t/reosa/platform/staging/schema/indexes` to the same page for production
  (pattern from Studio's route sanitization). Keyboard: `E` then the first
  letter of the environment.
- Every target-scoped client state (tabs, filters, SQL tabs, grid state) is
  keyed by target id; switching remounts the target outlet. **[DECIDED]**
  State kept in browser storage beyond the page is also keyed by the signed-in
  person: the SQL tabs live under `exdb.sql.tabs.<identityId>.<targetId>`, and
  sign-out or an ended session removes every `exdb.sql.tabs.*` key, so unsent
  SQL text never waits for the next person on the same browser. A sign-out the
  server did not confirm removes the keys of its own person only.
- Route metadata declares requirements (`requires: ['target.reachable']`,
  `requires: ['capability:backup.list']`); the shell renders a named state
  (unreachable, suspended, node offline, not supported on this version) instead
  of a broken page.
- **[DECIDED, UXT-3 round 2 F-9]** The navigation offers only what the person
  can use: a fleet page whose `permission:` requirements the person holds at
  no scope (`Me.effectivePermissions`) is left out of the section menu, the
  phone sheet and the command menu, and a section without such a page is left
  out of the rail (Projects, Databases and the settings of products, projects and environments need
  `targets.read`; Findings `diagnostics.read`; Promotion `migrations.read`; Approvals
  `plans.approve`; Backups `backups.read`; Infrastructure needs `nodes.read`; Audit needs `audit.read`; the Access pages other than
  "Connect a client" need `access.read`, also Connected apps, which lists the
  clients of everybody, while a person's own are on the account page; Policies
  `access.read`; Notifications `policy.manage`; Break-glass `policy.manage` or
  `breakglass.activate`, since it also lists the person's own grants). A
  section whose first page is left out goes to its first page that is not.
  `access.read`, `nodes.read` and `policy.manage` count here only when they are
  held for the whole installation, because people, servers and policies belong
  to it (the page Installation goes with `nodes.read`); `audit.read` and the others count at any scope. Buttons follow the
  same line: a new product, server, cluster or person needs the permission for
  the installation, a project or an environment for its product, the state of
  a database for that database (`apps/web/src/lib/session/holds-at.ts`). It
  is a reading aid: a page reached by its address still shows the server's
  refusal. On the SQL page a person without `data.read` for the target gets
  Run and Explain disabled with a note naming the permission and the tier, and
  the saved queries and history say why they are not shown instead of reading
  and failing; writing, saving and templates stay. The audit page shows its
  filters only to someone holding `audit.read`, and the event details sit
  beside the table only from 1536 px (below that, under it, brought into
  view).
- **[DECIDED, UXT-4 round 2]** A page-nav row (`PageNav`) that scrolls on a
  narrow screen fades the edge past which links are hidden, so a phone at
  390 px shows that the Migrations views (and every other such row) go on.
- **[DECIDED, UXT-4 round 2 F13, F8]** In Draft mode the SQL classification
  says whether the text changes the database (it becomes a migration plan) or
  only reads; it no longer prints the read path's refusal code, which belongs
  to Query mode. The account's session list shows when each session ends if
  unused (`idleExpiresAt`) beside when it ends at the latest.
- **[DECIDED, UXT-1 round 2 F-16, F-14; UXT-2 F18]** Without
  `registry.manage` the databases list offers no "Register target" and no
  links to add servers, register clusters or enroll nodes (which are small
  outline buttons for those who may). Without `nodes.read` the overview says
  in one quiet line that the Control Plane's health is for people who may
  read the servers of the whole installation, and reads nothing; without `backups.read` the
  target overview's Backups fact says it is not shown to the person, never
  "Could not read (PERMISSION_DENIED)".

**[OBSERVED]** (Wave 8, `apps/web/src/features/target/`) Target pages live
under `/_app/t/$product/$project/$environment`. Each parameter must match the
slug grammar exactly, else "page not found" without a request and without
showing the parameter. **[DECIDED]** (maturation round 2, UXT-3 N-4) A
target path the server does not show says "Your access ended" instead, with
the role and when, only when one of the person's own bindings that ended in
the last seven days (`GET /me` `recentlyEnded`) covers the path and no live
own binding does; only an ended target binding proves the path named a
database, so under an ended global, product, project or environment binding
the page says the access here "may have ended", with the same hint as "page
not found" (REV-ACC R-19); every other hidden or missing path keeps the one
"page not found". The account page lists the person's own bindings with their ends and
the ones that ended recently. The header shows `Product / Project / Environment ▾`;
the environment menu lists the other targets of the project with a tier chip
taken from the contract's `tier` (never the slug), and its loading, failed,
stale, partial and empty states are distinct. `E` then `P`, `S` or `D` switch
to the environment named `production`, `staging` or `development` (`P` falls
back to the single `prod`-tier sibling). A production target shows the
tier chip in the header's path and in each page title; since 2026-10-21 no
frame surrounds its pages (the reserved frame marks plans, design-system.md
§4). The health chip in the header shows the health the page itself reads
while it reads it (the chip listens and asks for nothing), so the header and the
overview give one answer; on every other page it shows the newer sample of the
target read and of the last health read. A sample older than a minute is out of date
there, which the chip tells apart from a read that failed.
`ContentWrapper` renders the first
state that holds: the target read loading or failed; a suspended or
decommissioned target for pages that show live target data (pages of stored
data stay readable under a notice); OD-21 pages "not available
yet"; a permission the person lacks; target unreachable or "cannot tell"; node
offline, absent or "cannot tell". Target, health and environments are read
every 30 seconds; the target outlet is keyed by the target id.

### 3.1 Search over everything

**[OBSERVED]** (`apps/web/src/features/search/`) `Mod+K`, or the search field in
the header, searches the installation and not only the commands. Results stand
above the commands in the same list, so arrow keys and Enter work alike.

| Found | By | From | Needs |
|---|---|---|---|
| databases, projects | product, project, environment | 2 characters | `targets.read` |
| servers, clusters | name | 2 characters | `nodes.read` for the installation |
| people, service accounts | name, address | 2 characters | `access.read` for the installation |
| open findings (the newest 200) | summary, object, code, database | 2 characters | `diagnostics.read` |
| node agents | name of their server | 2 characters | `nodes.read` for the installation |
| OAuth clients (assistants, applications, the command line) | the name they gave themselves, client id | 2 characters | `access.read` for the installation |
| migrations of a project | name, id | 3 characters | `migrations.read` for the project |
| tables and every other object with a page | name, or `schema.name` | a word of 3 characters | `schema.read` on the database |
| an operation, plan, server, cluster, node or client | its pasted id | the whole id | nothing is read; the page answers |

- Every word must occur. The exact name comes first, then names that begin with
  it. For tables, the last word is the name (in `public.orders`, what follows the
  dot); each other word may also be in the schema's name, or be the product, the
  project or the environment of the database (`staging orders`, `archive
  orders`). Databases named so are read first. Where several words find no table,
  the search says which one it took for the name.
- Nothing is read before a person types. Tables are read through `GET
  /targets/{target}/schema/objects` once the typing rests for a quarter of a
  second, in at most eight databases that are not suspended: those named in the
  search first, then the one the person is on, then the ones opened lately. Each
  is asked for the first three letters of the name, and the page picks
  from that answer: going on typing asks nothing new, except where an answer was
  cut (more than 200 names), which is asked again with the whole word. An answer
  serves for a minute. The server reads the snapshot of the last 30 seconds,
  else it takes a new one.
- Migrations are read once the typing rests, from the stream of at most eight
  projects, those named in the search first. The stream is ExponetDB's own
  record: no database is asked. It lists the bundles of a project: rows it only
  counts (an imported legacy entry, a bundle never ingested) and bundles beyond the
  newest 1,000 are named as not searched. A result opens the migrations page of the
  environment named in the search, else of the nearest database that holds it, with
  the migration as its filter; one that is not applied yet opens the list of what is
  pending. The name of a project alone finds the project, not all its migrations.
- **The search says what it did not look at**: what still loads, what failed
  (with "Try again"), what was read only in part (a list longer than one answer,
  a schema that could not be read in full), how many databases were left out or
  are suspended, and that a word is too short. "Nothing matches your search."
  appears only when every part answered in full; a person who may not read
  everything sees "Nothing matches in what you may read."; otherwise it says
  "Nothing found so far." Schemas outside the managed scope of a database are
  not part of its snapshot and are never found.
- A table or a materialized view opens on the data page for a person who may read
  data in that database, and on its schema page for anyone else. A plain view and
  every other object opens on its schema page: the server reads no rows of a view.
- Names come from databases and people: they are shown as text with hidden
  characters marked, and travel to a page only as an encoded query value or a
  validated id.
- Commands match by whole words or parts of them; letters scattered over a name
  no longer match. An entry a person sees selected stays selected when more
  results arrive.

### 3.2 The history of a database

**[OBSERVED]** `/t/…/activity` answers "what happened to this database" with one
list, newest first, grouped by UTC day. It is put together in the browser from
three reads that exist for other pages, so it adds no endpoint:

| Entry | Read | Listed at |
|---|---|---|
| a change: its kind in words, the first migration's name, who asked for it, its state, and applied and verified as two statements | `GET /operations?target=` | when it was asked for; the time it ran is added when that was a minute or more later |
| a problem found, and the same problem ended, accepted, replaced or closed | `GET /findings?target=&state=all` | first seen; resolved |
| a time of bad health: neighboring history buckets that hold a sample that was not healthy, named by the worst state, with the number of such samples | `GET /targets/{t}/health/history`, the last 14 days | where it ends; one that reaches the time of the read says only since when, because a step of the history is up to an hour long |
| a pause of 10 minutes or more without a health sample, with its causes; gaps that touch are one stretch that says how many samples it can hold at most | the same | where it ends, or since when, like a time of bad health |

Rules:

- **The list claims only what was read.** Operations and findings come in pages.
  The list ends at the latest point to which a paged read with older pages goes, says
  so and names that part; "Show older entries" reads the page that ends it and says
  what came of it. A stretch of time that reaches past that point, or up to the time
  of its own read, stays in the list, so an outage that goes on is always shown.
  Entries that were read but lie before that point are counted. A problem that began before the findings read so far may have ended
  since; the page says that too.
- **A read that failed, is not permitted or was cut is named** and the others are
  shown. An earlier answer whose refresh failed is shown as an earlier read with its
  age; an older page that failed is told at the button. When every read is refused,
  the page names the permission.
- **Limits are said, not hidden,** below an empty list as below a long one: the 14
  days and the steps health is read in, since when samples are kept, how many shorter
  pauses are left out, that a problem is shown with its latest text and severity, that
  work on the whole cluster or its server is listed under Operations and open problems of
  the whole cluster under Backups, and that changes
  the person may not see are left out.
- "Applied and verified" is said only when both are true; every other pair of
  outcomes is written out (C-28).
- Migration names and problem texts are untrusted text (C-26).

## 4. SQL

**[DECIDED]** The SQL section has two modes and no third.

| Mode | What it does | Path |
|---|---|---|
| **Query** | one read-only statement against the target; results, EXPLAIN, history | `data.read:<tier>` admission on the server ([`../03-database-model/sql-execution-security.md` §2](../03-database-model/sql-execution-security.md#2-data-queries-dataread)) |
| **Draft a change** | write DDL or data-migration SQL in the editor; the server lints and classifies it live; "Create migration" turns it into a bundle draft (`up.sql`, generated `verify.sql` skeleton, manifest); the draft enters the normal plan → apply → verify path | migrations ([`../04-migrations/authoring-and-ci.md`](../04-migrations/authoring-and-ci.md)) |

There is **no "run this write now" button**, on any environment. The editor
shows, while typing, how the statement would be classified (read, schema
change, destructive, non-transactional, rewrite) and which path it would take.
A user who pastes `DROP TABLE` into Query mode gets an explanation and a "Draft
as migration" action, not an error alone.

Query mode features: tabs per target, history (per person, per target, with
duration, rows, redacted text), saved queries (personal and shared per
project), cancel (pid + `backend_start`), EXPLAIN (`FORMAT JSON`) with a plan
viewer, result export with caps, untrusted-content handling for deep links
(`?sql=` opens the editor but never runs).

**[DECIDED]** (Wave 8, order §9) The server side of history and saved
queries: the history is the person's own `data.read` audit events on the
target (`GET /targets/{id}/queries/history`, the redacted statement the
audit holds, at most 256 characters; never another person's reads); saved
queries are kept in the Control Store with a scope (one project or one
target) and a visibility (`personal`, `project`): a project query is seen
by whoever may read data in its scope, a personal one only by its owner,
and only the owner changes or deletes it, in the Web App
([`../03-database-model/sql-execution-security.md` §2.6 and §2.7](../03-database-model/sql-execution-security.md#26-query-history-wave-8)).

Production data reads follow the setting of the policy rule `data.read`
for the target (its default `by_tier` is `humans_only` for prod,
[OD-13](../00-product/open-decisions.md#od-13-data-reads-by-ai-agents-on-production),
[`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md)); there is no separate target field.
Sensitive columns are masked unless the person has `data.read_sensitive`.

**[OBSERVED]** (Wave 8 Phase 11, `apps/web/src/features/sql/`) The SQL
section is built as decided above: query tabs per target over one frame that
holds the mode, the lazy CodeMirror editor (OD-40) and, below the text, the row
limit, Explain and Run; then the rules of a read in words (read-only, one
statement, the row limit chosen, recorded in the audit log under the person's
account; on production that a rule can limit reads), the number of hidden and
direction characters when the text holds any, and the result or the classification. The saved
queries, the own history and the templates stand beside it, on a phone below
it, so the editor always comes first. The editor marks a statement only when
there is something to look at: in Query mode a `SELECT` the read path admits is
no finding, although the classification calls every `SELECT` procedural (in a
draft it stays one: a view in it can run code, and no read check follows). An explained read
opens with its cost in words; the figures stand alone only where the plan has no
words. A failed run says what its SQLSTATE means before the code. The tabs' unsent
text (never a result) is kept in this browser's `localStorage` per person and
target id (`exdb.sql.tabs.<identityId>.<targetId>`; a key of the older
by-target shape is never read and is removed when seen); sign-out (the account
menu) and an ended session (the client's `onSessionGone`, `leaveForSignIn` in
`apps/web/src/lib/session/session.ts`) remove every `exdb.sql.tabs.*` key (a
sign-out the server did not confirm only those of its own person), and
every storage access tolerates a storage that throws.
Query mode sends one statement (the selection, if any) to
`POST /targets/{t}/queries` or `/explain` with a `qry_` id the page chooses;
cancel is `POST /targets/{t}/queries/{qry}/cancel` (the Wave 7 contract names
the query by that id, not by pid and `backend_start`). Before sending, the
page asks `POST /sql/classifications` for exactly that text: a text the
server classifies as a write is not sent; the page explains and offers
"Draft as migration" (same text, Draft mode). A classification that failed
or is pending does not block: the data-read endpoint decides, and its
refusal is shown with its code. Draft mode shows the classification live
(per statement its lines, kind, classes as badges and gutter marks; a
statement without a class and a failed classification are said to be not
safe); "Create migration" builds `migration.yaml` from the person's input,
`up.sql` from the editor and a `verify.sql` skeleton whose checks are
`SELECT false AS ok` until replaced, lints it (`POST
/projects/{p}/migrations/lint`) and creates a plan (`POST
/targets/{t}/migrations/plans`) that opens on the plan page. **[DECIDED,
maturation WEB-1, UXT-1 F-01, F-11]** The draft sends the project defaults the
CLI sends from `exponetdb.project.yaml`: the execution role alias (a select over
the project's execution roles, `migrator` first; a typed alias when they cannot
be read) and the search path (default `public`), both part of the apply
checksum; without them the server refuses every draft with
`unresolved_execution_role`. The form takes focus when it opens, marks its
required fields with a word, shows a real `verify.sql` example in the
skeleton, creates the plan without a dialog (P5) and shows a refusal's
`details.errors` below the button. `?sql=` (at most
16,384 characters, read as a plain string) and `?mode=draft` open text in a
new tab with an "opened from a link, not run" note that counts hidden and
direction characters; history entries and saved queries open the same way.
Completion asks the schema search endpoint for one page of names per word;
**[OBSERVED]** (Wave 8 completion) after `x.` it resolves the qualifier from
the text (a completion aid only) and reads that one object for its columns.
There is no formatter: the only maintained PostgreSQL formatter depends on a
Python-2.0 package the shipped-license gate refuses ([OD-48](../00-product/open-decisions.md#od-48-a-sql-formatter-in-the-web-app-given-its-license-closure)).
`Mod+Enter` (run) and `Mod+S` (save) are registered shortcuts (group "SQL
editor") and appear in the shortcut sheet, with platform-aware hints on the
buttons (not at phone width). **[OBSERVED]** (Wave 8 completion) A row limit beside Run (100 to
5,000, kept per browser, sent as `maxRows`); a failed run shows the
SQLSTATE the server sends and copies code, SQLSTATE and catalog message
(a refusal for a table name without its schema says that first, with the
fix `public.<name>` or `pg_catalog.<name>`; the rule itself is unchanged,
UXT-2 F4);
"Copy as" Markdown, CSV or JSON with the export's caps; "Run selected" while
text is selected and, without a selection, the statement under the cursor
by the server's offsets (the result names which); a Templates tab of
read-only queries and change drafts, opened as "From a template, not run";
the owner's menu on a saved query (rename, only me or shared in scope, save
as copy), which reads the stored version first so an open tab's text is
never written.

## 5. Plans, approvals and confirmations in the UI

| Step | UI pattern |
|---|---|
| Create plan | **[DECIDED, maturation WEB-1, approval-ux P5]** no confirmation dialog: creating a plan is a `record` action that changes nothing, so the button (or the form's submit) asks the server at once and opens the review page; a refusal shows below the control with its details (`FailureReport`). A dialog stays only where creating the plan itself submits or reveals secret material, or where the form needs input (a reason, an acknowledgement the contract requires). Inline operations that start work (a re-verification, a catalog refresh) keep their dialog |
| Plan created | **Plan review page** (`/changes/plans/<id>`): what will run, analysis (classes, locks, rewrites, blast radius), evidence, policy decision with rule ids, required approvals, expiry countdown; before/after where meaningful (settings, grants, schema diff) |
| Approve | button only for eligible approvers; a plan created by an AI agent acting for a person can be approved by that person (agent proposes, human approves); a plan created by a person needs a different approver unless the self-approval rule of [OD-9](../00-product/open-decisions.md#od-9-approval-model-for-a-one-person-organization) applies; re-authentication; approval binds to the plan hash shown on the page |
| Apply | for `high`/`critical` plans: typed confirmation of the **target path** (not a generic word); for `critical` also the effect ("replaces placement of reosa/platform/production"), typed as well (**[DECIDED]** by the Wave 8 order §8) |
| Running | operation page with steps, live state, `applied` and `verified` as separate indicators; cancel where the operation allows it |
| Outcome | success, failure with next actions (re-verify, plan recovery), `needs_attention` with a reconciliation checklist |

MCP approval links (URL elicitation and the link in the tool result) land
on the approvals page `/approvals#operation=op_…` until Wave 8 builds the
plan review page; that page shows the plan review content (server-computed
facts first, the plan's raw text as data) and keeps working as a redirect to
the plan review page afterwards ([ADR-0029](../01-architecture/adr/0029-approval-link-from-mcp.md),
owner decision 5 of the Wave 7 order). **[DECIDED]** 2026-10-12.
**[OBSERVED]** (Wave 7 Phase 7) Built as decided: each card shows the
review the server computed (`ApprovalQueueItem.review`): "What ExponetDB
computed" (target and tier, kind and class, creator and client with the
client's own name marked *name not verified*, policy decision with rules
and requirements, staging evidence, the bound schema fingerprint, newest
backup "not known" until Wave 9, expiry, the full plan hash with a copy
button, and per migration compatibility, every statement with its line,
lock and compatibility, drops, rewrite estimates, rollback, checksum), then
"What the plan runs" (the stored files verbatim, numbered, as text only,
with invisible and direction characters shown by code point and non-ASCII
characters marked). A card for a plan an agent made carries a note that an
agent proposed it and cannot approve. No new design system or navigation
(Wave 8).

**[DECIDED]** (owner, 2026-10-21) The plan review page `/changes/plans/<id>`
reads top-down so a person understands it at a glance; **[OBSERVED]** built
in `apps/web/src/features/plans/` (`plan-page.tsx`, `plan-heading.tsx`,
`plan-checks.tsx`, `plan-title.ts`):

1. **Header.** The title says what happens, from the plan's kind and its
   subject, in catalog sentences: "Apply 2 migrations to
   shop/platform/production", "Enroll a node on server tour host", "Suspend
   writes to shop/platform/staging", "Give Ada the role viewer". The subject is
   the target path, or the registry name of the server or cluster (a node plan
   names its node's server), or the person or service account of an access
   plan, as untrusted text (C-26); while a name is not read, or its read
   failed, the title names the subject by its ID. Under the title: the plan
   state as a badge (for a used plan, the state of its operation, such as
   "Awaiting approval"), the expiry countdown, and who created it through
   which interface ("Created by you via Web App"; another identity is "a
   person" or "a service account", its ID only in the details). The one
   production chip sits beside the title. On the right, the actions: Apply
   (primary) while the plan is active, Approve and Reject for a person the
   server lets decide, Plan again (a new plan of the same stored migrations) on a
   migration plan that ended before anything ran, Withdraw on the person's own active plan made in the
   Web App; on a phone they wrap below the title. The actions are the existing
   ones with their plan confirmation, typed target path, re-authentication and
   hash binding. An active plan whose actions are withheld for a reason of the
   view (an out-of-date read, a hash or expiry that is not known) says why
   where the actions would be.
2. **Production, once.** The reserved frame around the review and one short
   sentence at its head; no block repeats a chip
   ([`design-system.md` §4](./design-system.md#4-rules)).
3. **Before it can run** (one checklist card): the policy decision (allowed,
   allowed once approved or once its listed requirements are met, denied; the
   rules that apply, in plain words, only when there are any), the approvals ("1 of 2
   approvals given" or "No approval needed", the agent note, the decisions so
   far, whether the person may decide, the self-approval acknowledgement), the
   staging evidence of a production migration, the expiry, and once an
   operation applies the plan its apply and verification outcomes as two rows
   with a link to the operation page (applied is a row without a verdict, never
   a passed one). A read that failed is a row that says so with "Try again",
   never a passed or an empty row. An operation that needs attention adds the
   next action, "Verify again" when the server says it is retryable and the
   reconciliation steps.
4. **What changes.** For migrations: the migrations with "View SQL" and, for each
   one, the role it runs as, the schemas names are looked up in, and the limits
   for a lock and for a statement, as the plan binds them for `up.sql` (`down.sql`
   for a rollback, the dropped index when giving up; a plan that does not state
   all of them says so); their
   analysis (every statement with its line, lock and compatibility, drops,
   rewrites, rollback, checksum) and the files the plan runs, numbered, as text
   (collapsed after 1,000 lines). For other kinds: the stored change as data in
   a closed "Stored change" disclosure, with the sentence that no text in it
   can approve anything.
5. **Technical details**, closed: plan ID and full plan hash with copy
   buttons, kind, class with its meaning, the subject's IDs, the tier in words,
   statement classes, creator ID and interface, the client with its own name
   marked *name not verified*, exact times, the operation ID, requirements,
   ids of the rules that apply, the bound schema fingerprint and the newest backup.
   A fact that does not apply to the plan's kind is left out (statement classes,
   schema state and backup belong to migrations, the client to a plan made
   through one); "not known" stays only where a fact applies and could not be
   read.

The computed facts a person decides on (target and tier in the title, the
decision, the approvals, the evidence, the analysis) still come before the raw
text of the plan, as ADR-0029 §3 and §4 require; the identifying record (the
full plan hash and the client's own name) moved to the closed details after it,
and the plan confirmation shows the hash it sends at the moment of the decision
([ADR-0029](../01-architecture/adr/0029-approval-link-from-mcp.md), amendment of
2026-10-21). The operation page `/changes/operations/<id>` has the same shape:
the title from the operation's kind and subject, its state and who started it,
the chip beside the title, the actions on the right ("Verify again", cancel,
"Review the plan"), the frame with one sentence, the apply and verification
indicators, attention, error, steps and migrations, and the technical details
closed at the bottom.

**[DECIDED]** (Wave 6, [ADR-0026](../01-architecture/adr/0026-cli-step-up-browser-handoff.md))
The **step-up page** (`/step-up#id=<stu_…>`) confirms a command a person
started in the CLI: it shows the client's registered name, the action, the
plan hash (for a plan) and the expiry, asks for the code the terminal shows
and a fresh passkey or authenticator proof, and offers to cancel. It
survives a sign-in (a safe return target with its id) and shows nothing
for anybody but the person whose CLI asked.

**[DECIDED]** (Wave 6) The **credentials page**
(`/credentials#cluster=<cls_…>&role=<role>`) is the write-only form for
the password of one of ExponetDB's roles on an external cluster
([`credentials-and-roles.md` §5](../03-database-model/credentials-and-roles.md#5-exponetdbs-own-credentials-lifecycle)):
it shows the cluster, the role (selectable) and the state of its latest
submission, takes the password twice, clears both fields when sending,
needs a fresh re-authentication and never shows a password. The CLI opens
it (`exponetdb cluster credential submit <cluster> <role>`) and watches the
credential until the worker verified it. It survives a sign-in (a safe
return target with the cluster and role only).
**[DECIDED]** (maturation DBX, UXT-2 F6/F7) It works without a terminal:
the cluster's name and a link back to its page, the ordered steps for a
first password or a staged rotation, the observer-first rule before the
confirmation, a state line that updates by itself, and after a rotation's
submission the `ALTER ROLE … PASSWORD '<verifier>'` statement derived in the
browser. **[OPEN]** It still renders in the interstitial layout without the
app frame (a route outside `_app`, kept because the CLI and the sign-in
return target link it); moving it into the frame is a WEB-2 pattern change.
A fragment changed by an in-app link (router `pushState`, no `hashchange`)
reloads the page like a typed one, so a role switch by link is never applied
to the previous role's form; a removed fragment reloads too, and a
navigation to another page does not (REV-DBX P3-6). The shell's skip link
focuses `#content` without changing the address, so it never reloads a page
bound to its fragment.

### 5.1 Migration authoring shapes (maturation MIG, rendered by WEB-1)

**[OBSERVED]** What the Web App draws from the migration authoring fields
the server added on `feat/maturation-migration-authoring`
([report MIG](../14-roadmap/maturation/reports/MIG.md#what-web-1-needs-to-render)):

- **Lint findings, on every plan.** Each finding of
  `change.analysis.perMigration[].lint` shows whether it blocks this plan,
  "Will block production" when it does not block here but `blocksProduction`
  is true (a staging plan), its level with "(raised from … for this tier)"
  when `escalatedFrom` differs, the rule and lint code, the migration, file,
  statement number, line and column, the message and the remediation as
  untrusted text. Blocking findings come first, then those that will block
  production; the summary counts both.
- **Discard a pending migration.** Each pending row offers "Discard" beside
  "Revise" to a person who may plan migrations on the target
  (`POST /projects/{p}/bundles/{m}/discard`, optional reason up to 500
  characters, re-authentication when asked). The dialog says that nothing runs
  on a database and that a new revision brings the migration back; a refusal
  (`MIGRATION_BUNDLE_NOT_DISCARDABLE`) names its reason (applied on a target,
  used by a plan or operation, depended on) and the ids. Below the pending
  list, "Discarded migrations" lists `discarded[]` with revision and time.
- **A failed migration on the operation page.** Besides the error code,
  statement and SQLSTATE, the row names PostgreSQL's `condition`. The server
  never keeps PostgreSQL's message on any tier, because it can quote row values
  (MIG D-MIG-4). So for a failed statement the page says where to read it: run
  the statement where the person may read the data, such as a SQL editor draft
  on a nonprod copy. "What to do next" follows the server's `nextSteps` per
  migration:
  - `revise` opens the revise sheet;
  - `discard` opens the discard dialog, only with `migrations.plan` on the
    project or target;
  - `retry` links to the pending list to plan the same revision again;
  - `fix_forward` links to the SQL editor to draft a follow-up migration;
  - `resume` links to the history, whose warning plans the resume.

  An older server without `nextSteps` keeps the earlier sentences.
- **Lock on a new table.** A statement's lock with `onNewTable: true` says
  "on a table this migration creates; waits for nobody" after its mode and
  severity.
- **Lineage difference.** When `content.facts.lineageDifference` lists ids,
  the plan page names those applied on the evidence target but not here (with
  a link to the project's promotion view) and those applied here only (each
  ExponetDB id linked to this target's history search); `legacy:` and
  `baseline:` ids stay untrusted text.
- **Overview ledger.** The target read's own `ledger` summary
  (`appliedCount`, `lastAppliedAt`, `source: cached`) is used when the server
  fills it; the ledger read stays the fallback for an older server.
- **Connection details without `registry.manage`.** Until OD-41 is decided,
  the connect panel says that the roles owner and admin can see addresses,
  and lists the settings that need no address (TLS with `verify-full` and the
  cluster's CA, the team's login role, direct connections only).
- **Not done here:** labeling a satisfied `require` rule "required approval:
  met" needs APR's `requirementMet` field, which is not on this branch.

## 6. States every page must render

Loading (skeleton matching the final layout), **failed read** ("could not read
X: reason; this does not mean that nothing is there"), empty (only after a successful
read), stale (age shown, refresh), partial (with what is missing and why),
not supported (PostgreSQL version or missing capability), not permitted (which
permission or scope is missing). Render tests assert that a failed read never
shows the empty state.

## 7. REOSA Admin and other consumers

ExponetDB's Web App is the place for database management. Consumers integrate
read-only views through `@exponetdb/sdk` ([`../13-integrations/sdk.md`](../13-integrations/sdk.md)):

- REOSA Admin's `/database` route shows ExponetDB data for REOSA's targets
  (health, migration status, connections summary, backup protection) and links
  into ExponetDB for anything beyond.
- REOSA's `/status/database` remains an **incident view** ("what is happening
  with the production database right now"); it may read ExponetDB health and
  link to ExponetDB, but it does not grow into a management surface
  ([`../13-integrations/reosa-integration.md`](../13-integrations/reosa-integration.md)).
