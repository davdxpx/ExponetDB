# Report BG: break-glass v2 backend

| | |
|---|---|
| Workstream | BG (BG-A in [`../status.md`](../status.md)): backend of phases 1 to 3 of [`../discovery/break-glass.md`](../discovery/break-glass.md) §11 |
| Branch | `feat/maturation-break-glass` (not merged; the orchestrating session integrates) |
| Decisions applied | D-1 to D-6 of [`../decisions.md`](../decisions.md); new provisional D-17, D-18, D-19 (owner check: yes; renumbered from D-13 to D-15 when main took those) |
| Accepts | nothing; every gate stays the owner's |
| Labels | IMPLEMENTED, TESTED LOCALLY, NOT DONE, as in [`../README.md`](../README.md) |

## 1. Implemented (IMPLEMENTED, TESTED LOCALLY)

| Finding | What changed | Where |
|---|---|---|
| BG-5 (P1) reason > 256 characters gave HTTP 500 | The activation audit binds the reason by `reasonSha256` and `reasonLength`; the grant keeps the text | `packages/application/src/breakglass.ts` |
| BG-1 (P0) activation impossible on a real installation | Activation works with an enabled webhook channel (`external`) or, without one, in **acknowledged degraded mode** (D-2: `acknowledgeDegradedNotification: true`, capped at 30 min / 3 uses); refused otherwise with `BREAK_GLASS_NOTIFICATION_DEGRADED`; an owner can require a channel (`breakglass.notification-minimum.degradedAllowed`) | application, policy |
| D-1 never silent | One transaction: activation (`breakglass.activations`), one frozen grant per target, audit event per grant (activation id, risk tier, mode, incident ref, policy decision, reason digest), in-product notification to the person and every active owner (`notify.notifications`), external deliveries queued (`notify.deliveries`). No audit, no grant (tested by revoking the audit insert right) | bundle `notification-outbox`, registry `notify.ts` |
| BG-2 (P1) no revocation | Own (`POST /me/break-glass-grants/{id}/revoke`), owner/admin (`POST /break-glass-grants/{id}/revoke`), emergency stop (`POST /break-glass-grants/revoke-all`); no re-authentication. A revocation row sets the frozen `revoked_at` through its own trigger; a direct `UPDATE revoked_at` is refused at commit; never twice | bundle `breakglass-lifecycle` |
| BG-6 grants survive access changes | **System revocation in the same transaction** (database triggers): identity disabled or erased, last active owner binding ended, other sessions ended by recovery; sign-out-everywhere revokes explicitly in its transaction (also with no other session open); the worker audits it and stops the work | bundle triggers, `auth/src/ceremonies/self-service.ts` |
| BG-3 (P1) expiry/revocation did not stop accepted work | Revocation invalidates the grant's active plans and cancels its operations awaiting approval or queued (unclaimed) with `BREAK_GLASS_GRANT_ENDED`. The **dispatch admission** (every kind) refuses a plan under a revoked or expired grant at the DB clock, at dispatch, at execution start and before each further migration (E27 hook) | `application/src/dispatch.ts`, `operations/src/driver.ts`, `migrations-engine/src/kind.ts`, `registry/src/breakglass.ts` |
| BG-4 (P1) use without fresh proof | Accepting a plan whose decision overrides rules needs the activator's re-authentication or CLI step-up within 300 s (`REAUTH_REQUIRED`); the use is recorded with plan and operation (`breakglass.uses`) | `registry/src/apply.ts` |
| BG-7 idempotency | `Idempotency-Key` on both activation routes (replay; another body is `IDEMPOTENCY_KEY_REUSED`, 422) | application |
| refusal audit | Every activation refusal after authorization: `breakglass.activation_refused` (digest only) | application |
| BG-10 one delivery attempt | Outbox: worker task `notify.deliver` (15 s) posts signed webhooks (`exponetdb-signature: t=…,v1=HMAC-SHA256("t.body")`, `exponetdb-delivery`), no redirects, 10 s timeout, retries 1/2/5/10/30/60 min then hourly, abandons after 72 h with an in-product notification to owners and admins and `notification.delivery_abandoned`. Payload: event, activation and grants (target, tier, end), rules, risk tier, mode, incident ref, installation URL; never reason, note or secret | registry `notify.ts`, `apps/server/src/composition/worker-tasks.ts` |
| channels | Webhook channels only through planned, audited operations (`notify.channel.create`, `notify.channel.change`; owner/admin, re-auth 300 s); endpoint and secret sealed together in the secrets store (consumer `worker`), only the host stored and shown; a change is announced on every channel enabled before it; serve cannot write channels | registry `notify-kinds.ts` |
| lifecycle worker | Task `breakglass.lifecycle` (1 min): `expired` once (plans invalidated, work stopped, audited), system revocations audited, `review_due`, `review_overdue` (parameter, audited, announced), escalation after 15 min to every owner and admin when nobody but the activator acknowledged | registry `breakglass-lifecycle.ts` |
| phase 3: multi-target, incident ref, tiers | `POST /break-glass-activations` (1 to 5 targets, one grant each, linked); `incidentRef`; `basedOnPlanId`; `Rule.breakGlass = { risk, tiers }` on the five overridable rules; `BREAK_GLASS_RULE_NOT_APPLICABLE` | policy, contracts |
| phase 3: abuse controls | Rules evaluated by the policy engine for `breakglass.activate`: `breakglass.one-active`, `.rate`, `.review-backlog`, `.notification-minimum`, `.scope` (§8.6/§8.7 defaults as parameters, D-5); refusals `BREAK_GLASS_ALREADY_ACTIVE`, `_LIMIT_REACHED`, `_REVIEW_OVERDUE`, `_NOTIFICATION_DEGRADED` | `packages/policy/src/catalog/breakglass.ts` |
| BG-9 review | `reviewState` (`pending`, `due`, `overdue`, `done`), `reviewOverdueAt`; independent review for v2 grants while another owner/admin exists (`BREAK_GLASS_REVIEW_NOT_INDEPENDENT`); a review waits until no operation under the grant is running; `selfReviewed` in the audit | registry, application |
| reads | Grant detail with timeline (`GET /break-glass-grants/{id}`), own grants, in-product inbox and acknowledgement, channel list, **availability** (`GET /me/break-glass-availability?plan|target`, walkthrough UXT-4) | contracts `rest/breakglass.ts` |
| BG-8 reach | `breakGlassGrantId` on rollback and resume plan requests (shared planner check `planGrant`) | migrations-engine |
| CLI step-up | `breakglass.activate` is a step-up action (bundle widens the `stepup.step_ups` action CHECK); the activation matches and redeems the receipt in its transaction | auth, application |
| agents | `BREAK_GLASS_REQUIRED` remediation names the human path; no new route is an MCP tool; reasons never in notifications, payloads or audit | contracts |
| race bug found by the tests | Losing concurrent acceptance threw `BREAK_GLASS_REQUIRED` without its required details → HTTP 500; fixed | `registry/src/apply.ts` |
| docs drift (report §5) | `operations-engine.md` §8 (overridable set, expiry, banner status, v2 section), `staging-production-policy.md` §4 (D-4), `policy-engine.md` (`node.packages-soak` marked not implemented; activation rules), `audit.md` actions, `authorization.md` §6, `incident-model.md` §5, `threat-model.md` T22, `error-model.md`, `resources.md`, `domain-model.md` prefixes; OD-21 pointer to D-1/D-2 (not resolved) | `exponetdb-docs/` |

## 2. Tested (TESTED LOCALLY, real PostgreSQL 17 Control Store and 16/17/18 targets)

`source /root/exdb-testenv.sh` first. Results of the last run on the branch head:

| Command | Result |
|---|---|
| `bun run --cwd apps/server vitest run --config vitest.integration.config.ts test/http-breakglass.int.test.ts` | 38 passed |
| `… test/http-migrations.int.test.ts` | 29 passed (incl. "break-glass v2 end to end (UXT-4)": availability → degraded grant → re-plan → `REAUTH_REQUIRED` without fresh proof → accept → approve → verified run; revoke cancels the waiting operation and invalidates the other plan; expiry while awaiting approval → dispatch `BREAK_GLASS_GRANT_ENDED`; two concurrent applies under a one-use grant → exactly one) |
| `… test/http-stepup.int.test.ts` | 7 passed (CLI activation through a confirmed step-up, receipt spent once, own revoke from the CLI) |
| `… test/mcp-adversarial.int.test.ts test/mcp-plans.int.test.ts` | 39 passed |
| `bun run --cwd packages/control-store vitest run --config vitest.integration.config.ts` | 118 passed (both bundles apply and verify from empty and on the G3B upgrade path) |
| `bun run --cwd packages/{operations,auth,migrations-engine} vitest run --config vitest.integration.config.ts` | 50, 145, 261 passed |
| `bun run --cwd packages/registry vitest run --config vitest.integration.config.ts` | 54 of 56 in the combined run; the 2 failures (`bootstrap.int.test.ts`, observer bootstrap on PG 16/18) passed 9 of 9 when rerun alone: interference between suites sharing the target clusters, not this change |
| unit: `kernel` 196, `contracts` 222, `policy` 133 (new `breakglass-rules.test.ts`), `registry` 12, `operations` 14, `auth` 125, `application` 79, `migrations-engine` 88, `apps/server` 219 | all passed |
| `bun run typecheck`, `bun run check`, `bun run boundaries`, `bun run golden:check`, `bun run verify:generated`, `bun run secrets` | pass (see §5 for the final run) |

Report §9 coverage: state machine and DB guards (revocation record, never twice, insert-only lifecycle tables, channel and delivery guards) yes; parallel acceptances yes (N = 2, k = 1: the suite's serve pool of 5 connections bounds N); expiry on the DB clock yes; revocation races: revoke before accept (accept refused) and accept-then-revoke (waiting operation canceled) yes, revoke **during** a running multi-migration operation covered by the dispatch admission hook only (no deterministic mid-run test); fresh proof yes; reason lengths yes; idempotency yes; dependency failures: no channel, channel down (503, retry, backoff), unreachable (abandonment), audit write failure, worker stopped (deliveries wait in the outbox) yes; abuse limits yes; reach: rollback/resume compile and pass existing suites, **no dedicated end-to-end test**; agents: existing adversarial suite green, no new MCP surface.

## 3. Not done (NOT DONE)

- **Connection plans under a grant** (D-19, within proposed OD-76): the terminate statement excludes replication and backup sessions in SQL, so overriding `connections.replication-protect` can never take effect; owner question. The availability read still lists that rule as overridable for any tier.
- **Active-grant summary on REST and MCP target reads** and the agent hint on denied plans: the function exists (`BreakGlassUseCases.targetSummary`, contract `BreakGlassTargetSummarySchema`) but is not wired into target views (`application/src/views.ts` and the MCP tools belong to AGT). The plan's `policyRules[].overridableByBreakGlass` plus the availability read cover the UI.
- **Daily re-notification of overdue reviews**: one `review_overdue` event per grant.
- **Co-sign/veto window** (D-3, OD-75), out-of-band declaration (§8.10).
- **E-mail as an outbox channel** stays the old per-person path behind OD-21; `notify.channels.kind = 'email'` exists in the schema only.
- **A formal finding for abandoned deliveries** (an in-product notification and an audit event are written instead).
- **A deferred constraint requiring an activation for every new grant**: not added, so the existing tests that insert grants directly keep working; the application always writes one.
- Web App and CLI commands (BG-B).

## 4. Contract summary for the UI and CLI session

**Routes** (`/api/v1`; none is an MCP tool):

| Route | Action | Who | Notes |
|---|---|---|---|
| `POST /targets/{target}/break-glass-grants` | `breakglass.activate` | owner, human; Web App: a re-authentication bound to this content (below), CLI: a step-up bound the same way | body: `rules`, `reason` (20–2000), `durationMinutes?` (default 30), `maxUses?` (default 1), `incidentRef?`, `basedOnPlanId?`, `acknowledgeDegradedNotification?`; `Idempotency-Key`; 201 `BreakGlassGrant` (+ `activationId`, `riskTier`, `notificationMode`, `incidentRef`, `notifications`) |
| `POST /break-glass-activations` | `breakglass.activate` | same, on every target | body as above + `targets` (1–5); 201 `BreakGlassActivation { activationId, riskTier, notificationMode, incidentRef, grants[], notifications { inProduct, deliveriesQueued } }` |
| `GET /me/break-glass-availability?plan=…` or `?target=…` | `me.breakglass.availability` | `targets.read` on the target, Web App or CLI | `permitted`, `rules[] { id, overridable, applicable, riskTier }`, `riskTier`, `notification { enabledChannels, degradedAllowed }`, `modes.external/degraded { possible, refusals[] { code, details, remediation } }`, `caps`, `capsByRiskTier { elevated, high, critical, degraded: { maxMinutes, maxUses } }`, `usableGrant`, `replan { method, path, body { migrationIds, defaults, breakGlassGrantId } }`, `activateUrl` |
| `GET /break-glass-grants?state&review&reviewState&target&cursor&limit` | `breakglass.list` | owner/admin | items now carry `activation`, `revocation`, `reviewState`, `reviewOverdueAt`, `independentReviewRequired` (optional members) |
| `GET /break-glass-grants/{grant}` | `breakglass.read` | owner/admin | `BreakGlassGrantDetail { grant, siblings, plans, uses, deliveries, acknowledgements, timeline[], observedAt }` |
| `POST /break-glass-grants/{grant}/revoke` | `breakglass.revoke` | owner/admin, no re-auth | body `{ reason? }` (≤ 500); 200 record; ended → `CONFLICT`; `Idempotency-Key` (same key and body → same answer, other body → `IDEMPOTENCY_KEY_REUSED`) |
| `POST /break-glass-grants/revoke-all` | `breakglass.revoke` | owner/admin | body `{ reason, target? }`; 200 `{ revoked[], plansInvalidated, operationsStopped, observedAt }`; `Idempotency-Key` as above |
| `POST /break-glass-grants/{grant}/review` | `breakglass.review` | owner/admin, re-auth 300 s | adds `BREAK_GLASS_REVIEW_NOT_INDEPENDENT`; `CONFLICT` while an operation under the grant runs |
| `GET /me/break-glass-grants?state` | `me.breakglass.list` | `breakglass.activate` (owners), Web App or CLI | own grants |
| `POST /me/break-glass-grants/{grant}/revoke` | `breakglass.revoke_own` | the person (Web App or CLI), no re-auth | `Idempotency-Key` as above |
| `GET /me/notifications?state=unacknowledged|all` | `me.notifications.list` | `policy.manage` (owners, admins), Web App or CLI | `{ items[] { notificationId, kind, createdAt, acknowledgedAt, subject }, unacknowledged }` — the banner source |
| `POST /me/notifications/{notification}/acknowledge` | `me.notifications.acknowledge` | `policy.manage`, Web App or CLI | once; repeat answers the first |
| `GET /notification-channels` | `notify.channel.list` | owner/admin | no URL path, no secret |
| `POST /notification-channels` | `notify.channel.create.plan` | owner/admin, re-auth 300 s | `{ kind: 'webhook', name, webhookEndpoint, secret }` → `PlanView` (apply with `POST /plans/{id}/apply`) |
| `POST /notification-channels/{channel}/change-plans` | `notify.channel.change.plan` | same | `{ state?, webhookEndpoint?, secret? }` (endpoint and secret together) |
| `POST /targets/{t}/migrations/{id}/rollback-plans`, `…/resume-plans` | unchanged | | body accepts `breakGlassGrantId` |
| `POST /auth/reauth/passkey`, `POST /auth/reauth/totp` | `auth.reauth` | the Web App session | optional `breakGlassActivation { targets (1–5), request }` (the activation body): the proof is bound to that content's digest and is the only proof a Web App activation accepts, once, within 300 s; result `boundTo: 'breakglass.activate'`; an unknown target → `TARGET_NOT_FOUND` before any proof |
| `POST /step-ups` | `step_up.request` | CLI | `action: 'breakglass.activate'` (no `planId`/`tokenId`) |

**No route above admits MCP or a service account** (contract test `breakglass-review.test.ts`; integration: web and CLI callers pass, an API key is refused).

**Error codes** (new; all 409): `BREAK_GLASS_GRANT_ENDED { grantId, state }`, `BREAK_GLASS_ALREADY_ACTIVE { grantIds }`, `BREAK_GLASS_LIMIT_REACHED { limit, max, riskTier? }`, `BREAK_GLASS_REVIEW_OVERDUE { grantIds }`, `BREAK_GLASS_NOTIFICATION_DEGRADED { enabledChannels, degradedAllowed }`, `BREAK_GLASS_REVIEW_NOT_INDEPENDENT`, `BREAK_GLASS_RULE_NOT_APPLICABLE { rules }`; each has a remediation. `BREAK_GLASS_REQUIRED` carries no catalog remediation: its agent-facing text (a person activates and re-plans under the grant; an agent never uses one) is AGT's guidance in `packages/contracts/src/error-guidance.ts`, which also classifies the new codes (`ask_human`; `BREAK_GLASS_RULE_NOT_APPLICABLE` is `fix_input`) since the merge of `origin/main` with #82. `BREAK_GLASS_UNAVAILABLE` remains for `rule_not_overridable` and `grant_not_usable`; `notification_channel_not_configured` is no longer returned.

**Audit actions:** `breakglass.activated`, `.activation_refused`, `.used` (+ `useNo`), `.revoked`, `.expired`, `.escalated`, `.review_overdue`, `.reviewed` (+ `selfReviewed`), `notification.acknowledged`, `notification.delivery_abandoned`, `notify.channel.create`, `notify.channel.change`.

**Policy rules (owner-only parameter changes):** `breakglass.one-active`, `.rate`, `.review-backlog`, `.notification-minimum`, `.scope`.

## 5. Final verification run (branch head before this report's commit, 2026-12-05)

| Check | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run boundaries` | boundaries hold (44 components) |
| `bun run golden:check` | golden vectors intact (16 files) |
| `bun run secrets` | no secrets in 3477 tracked files |
| `bun run verify:generated` | up to date (10 files) |
| `bun run check` | no findings (2480 files) |
| unit: kernel 196, contracts 222, policy 133, registry 12, operations 14, auth 125, application 79, migrations-engine 88, apps/server 219 | all passed |
| integration: http-breakglass 38, http-migrations 29, http-stepup 7, mcp-adversarial 28, control-store 118 | all passed |

## 6. Independent review REV-BG: findings and resolution

Review of `809da1a` ([`../reviews/REV-BG.md`](../reviews/REV-BG.md) on `feat/maturation-review-bg`), verdict "merge after fixes", no P0.

| Finding | Sev | Resolution | Evidence |
|---|---|---|---|
| F-1 grant created concurrently with the holder's disablement or owner removal survives | P1 | **Fixed.** The activation locks the person's owner bindings, then the identity, `FOR SHARE` through `breakglass.lock_active_owner` (SECURITY DEFINER, bundle `breakglass-lifecycle`; same order as the erase path, so no deadlock) after its advisory lock, and refuses unless both are active: a concurrent access change either waits and then revokes the committed grant, or commits first and the activation refuses. Sign-out-everywhere locks the identity `FOR UPDATE` first. Defense in depth: every use (planning `planGrant`, acceptance `grantUsableNow`, the use count, the dispatch admission `breakGlassGrantEnded`, the availability's `usableGrant`) requires the holder to be an active identity with an active owner binding, on the database clock | `http-breakglass.int.test.ts` "review fixes (REV-BG)": activation waiting on its lock while the person is disabled refuses and leaves no grant; a binding removal that waits for an activation in flight (locks held, grant uncommitted) revokes the grant with `role_removed`; a grant of a non-owner is never usable |
| F-2 admins not told in-product | P2 | **Fixed.** `breakglass.activated` and `breakglass.revoked` (manual and system) go to every active owner and admin; escalation stays the second step | "F-2: tells every admin…"; the multi-target test counts grants × owners and admins |
| F-3 CLI step-up not bound to the activation content | P2 | **Fixed.** `POST /step-ups` with `action: breakglass.activate` requires `activation { targets, request }`; the receipt binds `activationDigest` (JCS `exponetdb/breakglass-activation/v1` of resolved targets, rules, duration, uses, incident ref, based-on plan, degraded flag, reason SHA-256) in `plan_hash` (the step-up binding format is unchanged); the step-up stores a display summary (`activation_summary`, never the reason) shown by `GET /step-ups/{id}` as `activation`; an activation with other content finds no receipt | `http-stepup.int.test.ts`: unbound request 422; summary shown without the reason; more uses than confirmed → `REAUTH_REQUIRED`; the confirmed content → 201 |
| F-4 abandoned delivery announced in a separate transaction | P2 | **Fixed.** Abandonment, the in-product notification to owners and admins and the audit event `notification.delivery_abandoned` are one transaction; a delivery is abandoned only after at least one attempt (a worker stopped beyond 72 h still tries once) | abandonment test asserts one audit event per abandoned delivery |
| F-5 webhook endpoints accept internal names | P2 | **Fixed.** Contract: https, DNS name, port 443 only, no `localhost`/`.localhost`/`.local`/`.localdomain`/`.internal`/`.intranet`/`.lan`/`.home.arpa`, no `metadata*` host, no wildcard DNS (`nip.io`, `sslip.io`, `xip.io`, `localtest.me`, `lvh.me`). Delivery (`webhookFetch`): the worker resolves the name, refuses any address in loopback, private, CGNAT, link-local/metadata, documentation, benchmarking, multicast, reserved, unspecified ranges and their IPv6 counterparts (ULA, link-local, multicast, documentation, 6to4, Teredo, NAT64 and IPv4-mapped with the embedded address checked), connects to the checked address (pinned through the lookup; TLS still verifies the name), follows no redirect; stores only error classes (`http_4xx`, `http_5xx`, `address_refused`, `timeout`, `unreachable`) | `packages/registry/test/webhook-fetch.test.ts` (names, ports, 29 addresses) |
| F-6 e-mail notifier counts as external without the outbox | P3 | **Decided, not changed:** the e-mail path exists only with an OD-21 channel, which no installation has; when OD-21 is decided, e-mail must become an outbox channel (`notify.channels.kind = 'email'`) before it counts. Falling back to degraded caps when every enabled channel keeps failing is not built (recorded as open) | — |
| F-7 proof window on the application clock | P3 | **Fixed** in `aabf5f6` (R-05): `proofFreshNow`, `grantUsableNow` | "the database clock decides (REV-SEC R-05)" |
| F-8 system revocation racing a manual one fails the access change | P3 | **Fixed.** `ON CONFLICT (grant_id) DO NOTHING` in `revoke_for_identity` and in sign-out-everywhere | code; existing revocation tests |
| F-9 a revocation can leave a plan active | P3 | **Fixed.** The lifecycle worker sweeps grants ended in the last day every run and invalidates any active plan or unstarted operation still under them | code (no deterministic race test) |
| F-10 lifecycle steps share one failure domain | P3 | **Fixed.** Each step runs guarded; a failing step does not stop the others; the first failure is raised after all ran | code |

Later commits for REV-BG's re-review: `aabf5f6` (R-05 DB clock), `48c6aad` (merge of `origin/main`, D-17..D-19), `acb375b` (own reads from the CLI), and `0fdde92` (the fixes above).

### 6.1 Re-review (REV-BG §6, `66b9a15`): findings and resolution

| Finding | Sev | Resolution | Evidence |
|---|---|---|---|
| N-1 an untrusted webhook status throws outside the promise and crashes the worker | P1 | **Fixed** in `942cb37`. `webhookFetch` builds no `Response`: it answers `{ status }` (a number) only; every callback (lookup, response, `end`, `error`, `close`) settles the promise once and cannot throw past it; a failed request is a rejection. The outbox classifies any status outside 100 to 599 as `http_invalid` (`webhookStatusClass`). The network is injectable (resolver, dial, CA) for tests; production uses the system resolver and trust store. Worker check: the maintenance loop awaits each task inside `try`, every task is `async`, and no other task registers a socket or timer callback | `packages/registry/test/webhook-fetch-answers.test.ts`: a raw TLS listener answers 204, 503, **999** (a number, `http_invalid`, no uncaught exception) and four malformed status lines (`abc`, two digits, garbage, four digits: each a rejection, no uncaught exception); a special address still refused after resolution; status classes |
| N-2 a revoked session or CLI grant still yields a grant when the revocation commits before the lock check | P2 | **Fixed** in `7615b6f`. `breakglass.lock_active_owner(identity, session, grant)` takes exactly one credential of the request (the Web App session, or the person's delegated OAuth grant) and, after the owner bindings and the identity, locks that row `FOR SHARE` and requires it live: a session not revoked, not expired and of the identity's current `session_epoch`; a grant `active` and not expired. Any other principal is refused. The bundle `breakglass-lifecycle` is not merged, so its function changes in place | `http-breakglass.int.test.ts` "N-2": an activation waiting on its lock while its session is revoked (`recovery`) refuses with `PERMISSION_DENIED` and leaves no grant; the function answers false for an unknown or foreign session and for two or no credentials. `http-stepup.int.test.ts` "N-2": a CLI activation with a confirmed receipt waiting on its lock while its OAuth grant is revoked refuses and leaves no grant |
| P3 IPv4-mapped `::ffff:0:0/96` | P3 | **Verified and extended.** Mapped addresses were already translated and the embedded IPv4 address checked; the tests now cover the hex spelling (`::ffff:7f00:1`, `::ffff:a9fe:a9fe`), and IPv4-translated `::ffff:0:0:0/96` is refused whatever it embeds | `webhook-fetch.test.ts` |
| P3 `fec0::/10` | P3 | **Fixed** (site-local refused) | `webhook-fetch.test.ts` (`fec0::1`, `feff::1`) |
| P3 `basedOnPlanId` missing from the confirmation summary | P3 | **Fixed.** `activationSummary` and the `StepUp.activation` contract carry `basedOnPlanId` (optional, null when none) | `http-stepup.int.test.ts` summary assertion |

### 6.2 Follow-ups from BG-UI (2026-12-05)

| Item | Resolution | Evidence |
|---|---|---|
| Contracts build: `URL` without the DOM lib | **Fixed** in `0bd96f3`: the webhook endpoint's host and port are read with a pattern in the contract (it stays platform-neutral); the worker parses and checks it again at delivery. `bun run build` (all 23 packages, incl. `packages/contracts` and `apps/cli`) passes | endpoint contract tests unchanged and passing |
| Web activation proof not bound to the content | **Fixed** in `76345ea`: the Web re-authentication carries `breakGlassActivation`; the proof is recorded in `breakglass.activation_proofs` (unmerged lifecycle bundle; insert once naming the session's own re-authentication, use once) bound to the activation digest; the activation consumes one unused proof of its session with that digest, ≤ 300 s old on the database clock; anything else is `REAUTH_REQUIRED`. The session's re-authentication window is still checked | `http-breakglass.int.test.ts` "accepts on the Web only a proof bound to this activation, fresh and unused": a plain re-authentication, a proof for more uses and one for another target → `REAUTH_REQUIRED`; an unknown target in the binding → `TARGET_NOT_FOUND`; the bound proof → 201 and marked used; the same content again → `REAUTH_REQUIRED`; a proof aged past 300 s → `REAUTH_REQUIRED`; the database refuses to reset a used proof (`55000`). CLI: `http-stepup.int.test.ts` (content-bound receipt, unchanged) |
| Availability caps for one tier only | **Fixed** in `34749b0`: `capsByRiskTier { elevated, high, critical, degraded }` from the policy parameters; `caps` unchanged | availability assertion in `http-breakglass.int.test.ts` |
| Revoke routes ignore `Idempotency-Key` | **Fixed** in `34749b0`: revoke, revoke own and revoke all replay the first answer for the same key and body (no second audit event), and refuse another body with `IDEMPOTENCY_KEY_REUSED` | "honors an Idempotency-Key on every revocation route" |

### 6.3 Round 3 (REV-BG §7, `26e61d0`): verdict MERGE; findings and resolution

| Finding | Sev | Resolution | Evidence |
|---|---|---|---|
| R3-1 a repeated emergency stop with the same Idempotency-Key replays the old answer and leaves grants activated since open | P3 (emergency path) | **Fixed.** `revoke-all` always runs: a retry with the same key and body revokes what is open now and answers that result with `replayed: true` (the first answer stays the key's record); another body is still `IDEMPOTENCY_KEY_REUSED`. The single revocations replay as before: each names one grant, and a replay of an ended grant has nothing left to do | "honors an Idempotency-Key on every revocation route; a retried emergency stop always runs": activate, revoke-all with K, activate again, revoke-all with K → the new grant is revoked, `replayed: true` |
| R3-2 sign-out everywhere from the very session whose activation is in flight lets the grant through | P3 | **Fixed** with a sign-out epoch (`breakglass.signout_epochs`, lifecycle bundle): raised by sign-out everywhere (also with no other session) and by the session-revocation trigger for recovery; read when the activation's request begins and locked for share under the activation's lock (after the identity, before the credential), refused when it changed. A timestamp would not do: a sign-out that began before the request and committed after it would carry an earlier time. Sign-out everywhere now locks the identity before any session row (it updated the sessions first, a lock cycle with an activation of a session it revokes) | "R3-2: a sign-out everywhere from the activating session itself, committed meanwhile, refuses the activation": 403 and no grant; a new activation from the same live session then succeeds |

### 6.4 Round 4 (REV-BG §8, `1921bb3`): verdict MERGE; findings and resolution

| Finding | Sev | Resolution | Evidence |
|---|---|---|---|
| N-6 a recovery that ends no web session (the attacker holds only a CLI token) neither raises the epoch nor revokes break-glass grants | P3 (compromise path) | **Fixed.** `breakglass.end_for_identity(identity, cause)` (lifecycle bundle; serve and worker) locks the identity `FOR UPDATE`, raises the sign-out epoch and revokes every open grant; every recovery path calls it first, independent of how many sessions it ends: recovery-code sign-in, completing a recovery, the out-of-band recovery link and the operator's `recover-owner` | `packages/auth/test/login.int.test.ts` (recovery code; completion with no other session left), `identities.int.test.ts` (operator recovery; link redemption with no web session left): each grant revoked as `sessions_revoked`, the epoch raised each time |
| N-5 lock cycle between an activation and erase or a recovery (40P01) | P3 | **Fixed.** One lock order: identity, owner bindings, sign-out epoch, then sessions, OAuth grants and break-glass grants. `lock_active_owner` takes the identity first; erase and every recovery take it `FOR UPDATE` first through `end_for_identity`; sign-out everywhere already does. A 40P01 or 40001 on these paths rolls back the whole transaction and is answered `CONTROL_PLANE_DEGRADED` (retryable) over HTTP; the operator command reports it with nothing changed | `identities.int.test.ts` "a recovery that meets an activation in flight waits for it, with no lock cycle, then ends its grant": with the old order the test fails with 40P01 (verified); erase: `access.int.test.ts` (grant revoked as `identity_erased`, epoch raised) |

### 6.5 Round 5 (REV-BG §9, `0b37154`): verdict MERGE; finding and resolution

| Finding | Sev | Resolution | Evidence |
|---|---|---|---|
| N-7 a role-binding change takes binding → identity (the frozen `auth.role_binding_revision` trigger updates the identity after the binding) while an activation takes identity → bindings (40P01) | P3 (suspect-owner case of the emergency path) | **Fixed.** The worker's `access.role_binding.create` and `access.role_binding.delete` (owner removal among them) lock the identity `FOR UPDATE` before they write the binding, an application-level lock in the same transaction; the frozen trigger is unchanged. Erase and every recovery already lock the identity first (N-5); serve writes no binding | `http-breakglass.int.test.ts` "N-7: an owner removal racing an activation waits for it, with no lock cycle, and revokes its grant": the removal succeeds and the grant is revoked as `role_removed`; with the lock removed the removal fails with a deadlock (verified) |

The notification-channel plan titles in the Web App (`plan-title.test.ts`) were committed to this branch by the orchestrating session (`dec3d4d`).

### 6.6 CI on PR #89

| Finding | Resolution | Evidence |
|---|---|---|
| VC-056: `stopWorkUnderGrant` cast a bare plan body to jsonb (`packages/registry/src/breakglass.ts`), so a stored body with an escaped NUL made a grant's end fail | The guarded cast of the repository, `replace(b.body, '\\u0000', '\\ufffd')::jsonb`; no other bare cast in this branch's files | `tooling/test/plan-body-jsonb.test.ts`; `http-migrations.int.test.ts` "invalidates a plan under an ended grant whose stored body holds an escaped NUL (VC-056)", which fails without the fix |
| A losing concurrent acceptance under a grant with k uses answered 500 (`http-migrations` "accepts exactly k of N") | Root cause: when the loser checked the grant after the winner had committed, `acceptPlan` refused the unmet `break_glass` requirement with `BREAK_GLASS_REQUIRED` but without the `rules` details the catalog requires, so the interface downgraded it to INTERNAL; the later use-count path already set them. The acceptor now names the rules, as it names `newerThan` for `BACKUP_REQUIRED` (VC-066). The test is unchanged | `packages/operations/test/engine.int.test.ts` (an unmet break-glass requirement refuses with `details.rules`; fails without the fix) |

### 6.7 Merge of the access lifecycle (#87)

- The dispatch admission checks the break-glass grant first, then ACC's access-kind re-check.
- The role-binding create and removal lock the identity first (N-7), then run ACC's lapsed-binding mark and its INSERT with the binding's end, and its removal query.
- The breakglass-lifecycle bundle (not merged before) now depends on ACC's role-binding-expiry bundle, so the bundle chain stays linear; no frozen bundle changed.
- ACC's expiry sweep marked a binding first and its identity only through the frozen revision trigger. That is a cycle with erase or a binding removal, which lock the identity first, and with an activation through the audit chain lock. The sweep now locks every candidate identity up front, in identity order and before any binding or audit append, and marks a binding only once its end has passed. Test: `packages/auth/test/binding-expiry.int.test.ts` "the sweep locks the identity before the binding …", which fails with 40P01 on the previous sweep.

## 7. Round-2 walkthrough (UXT-4 round 2, `694e65c9`): server, contract and agent parts

| Finding | Resolution | Evidence |
|---|---|---|
| N3 (P2) an approver can approve after the plan's grant ended | The approval is refused while the grant is revoked or expired (or its holder is no longer an active owner): `BREAK_GLASS_GRANT_ENDED { grantId, state }` with the catalog's remediation, recorded as `authz.denied` (reason `break_glass_grant_ended`) on a best-effort basis, in its own transaction like every denial; a batch approval refuses with `APPROVAL_BATCH_REFUSED` reason `break_glass_grant_ended`. A used-up grant is not refused: the waiting plan counted its use at acceptance, so refusing it would block every one-use grant. The approval list items and the plan read carry `breakGlass { grantId, state, expiresAt, approvable }` on the database clock. The check reads the grant only; dispatch re-checks it anyway, and the identity-first lock order is untouched | `http-migrations.int.test.ts` "refuses an approval once the plan's grant ended …": the queue item and plan show the grant (`used_up`, approvable) before, `expired`/not approvable after; the late approval is 409 with details, nothing recorded, the denial audited; a rejection still works |
| N6 (P2) people are raw `idn_` ids | `label` (`human #n`, the audit attribution rule of #87) next to the identity id on `activatedBy`, `review.reviewedBy`, `revocation.revokedBy`, the notification subject's `activatedBy` (stored with new notifications) and the timeline's `actor` | `http-breakglass.int.test.ts` list, review, inbox, revocation and timeline assertions |
| N12 (P3) a one-use grant reads "review due" while its operation waits | The review state stays `pending` while an operation accepted under the grant is awaiting approval, queued, running, verifying or needs reconciliation, and the worker's review-due step waits for the same | the N3 test: `used_up` and `pending` while the operation waits, `due` once it ended |
| N11 (P3) an agent's `PLAN_DENIED` does not point to a human | The guidance remediation of `PLAN_DENIED` adds: a rule `plan_explain` marks `overridableByBreakGlass` can be overridden only by a person; give the human the plan link | `packages/contracts` guidance tests |

The MCP tools whose output carries `PlanView` (`migration_plan`, `migration_rollback_plan`, `migration_resume_plan`, `plan_get`, `plan_withdraw`) changed their definition by the optional `breakGlass`: each `toolVersion` is raised and a new digest pinned, no earlier pin changed (`bun run golden:history`: 5 newly pinned).

**Not done here (Web App and CLI, routed separately):** the CLI printing the label (`apps/cli` is outside this workstream's files), N9 and N10 (Web pages), and showing `breakGlass` on the plan and approval pages (after WEB-1).

### 7.1 Review round 7 (REV-BG §11, `fd29cf0`): verdict MERGE; findings and resolution

| Finding | Resolution | Evidence |
|---|---|---|
| R7-1 (P3) the late-approval check was a plain read: a revocation committing in between let "approved" through, and dispatch refused later | The approval takes the grant row `FOR SHARE` before it reads the grant's end. To keep the lock order cycle-free, every path that touches a grant row now takes it before plan and operation rows and before the audit chain: a revocation locks its grant first, a revoke-all locks all its grants (grant-id order) before it stops work or writes audit, an acceptance under a grant locks it before `acceptPlan` writes the operation and its audit event, and a batch approval locks the grants of all its plans before its first approval. Identity paths reach grant rows only through the revocation trigger after the identity; the worker never locks a grant row | `http-migrations.int.test.ts` "serializes an approval and a revocation of its grant on the grant row (REV-BG R7-1)": with a revocation holding the grant, the approval waits and then answers `BREAK_GLASS_GRANT_ENDED` (revoked); with an approval holding it, the revocation waits and then cancels the queued operation. Without the approval's lock the test fails (verified) |
| R7-2 (P3) the docs called the denial audit guaranteed | `authz.denied` is written after the refusal in its own transaction, best effort by design; resources.md, operations-engine.md §8 and §7 above say so | — |

### 7.2 Review round 8 (REV-BG §12, `86cc914a`): verdict MERGE; finding and resolution

| Finding | Resolution | Evidence |
|---|---|---|
| R8-1 (P3, failed closed) the worker's lifecycle steps 1 and 2 handled up to 100 grants in one transaction; from the second grant on, the worker held the audit chain while the `breakglass.events` insert took the next grant's key share through its foreign key, so an acceptance or a revoke-all holding that grant for update and then wanting the chain deadlocked with it | Every lifecycle step (expiry, system revocations, reviews due and overdue, escalation, the F-9 sweep, which had the same shape) holds all grant rows it will touch for key share in grant-id order before its first event insert, plan or operation lock and audit event, through `breakglass.hold_rows` in the new additive bundle `breakglass-row-holds` (`01M96G9ST4PVC4CPVXT2PFJSH8`; named `breakglass-worker-grant-hold` with a grants-only function at `68b45bd4`, generalized in round 9 before it reached main; the worker may take no row lock on grants itself). The step keeps its single transaction, so progress and audit semantics are unchanged. The lock order of every path is now identity → grant rows (id order) → plan and operation rows → audit chain, the worker's included; operations-engine.md §8 says so | `http-breakglass.int.test.ts` "R8-1: holds the grant rows of a step before its first audit event": two expired grants, a transaction holds the second for update, the lifecycle runs, the holder then takes the audit chain and commits. Before the fix the worker's step failed with a detected deadlock (`control_store_serialization_failure`, 40P01) (verified); after it both succeed and each grant has its `breakglass.expired` audit event once |

### 7.3 Review round 9 (REV-BG §13, `68b45bd4`): verdict MERGE; finding, sweep and resolution

R9-1 (P3, failed closed): a notification inserted after an audit event takes the recipient's identity key share (chain, then identity), while a sign-out everywhere, `end_for_identity` and the role-binding changes take the identity for update and then the chain. Reproduced as `["A ok","B 40P01"]`; the paths were the worker's system revocations, reviews overdue and escalation, the delivery abandonment, serve's revoke and revoke-all, and the activation.

**Sweep.** Every write in break-glass and notifications, and every path changed in #89 and round 2, was listed with the rows its foreign keys reference and whether it writes them after the audit chain. Only an update lock conflicts with a key share. Of the referenced tables, only identity rows, grant rows, and plan and operation rows are ever locked for update. Activations, channels, notifications, targets and re-authentication events are never locked for update, and sessions only for share.

| Path | Rows referenced after its first audit event (before) | Now |
|---|---|---|
| Activation (serve) | recipients' identities (notifications of target 2 on) | recipients and the person held (key share, id order) before `lock_active_owner`; new grants are its own |
| Revoke (serve) | grant (event), recipients' identities (notification), grant (delivery) | revoker, holder and recipients held, then the grant for update, before any other lock |
| Revoke-all (serve) | as revoke, per grant, after the previous grant's audit | revoker, every holder and the recipients held, then all grants for update, before any other lock |
| Approval, batch approval (serve) | the approver's identity (approval row) came after the grant share lock (no chain, but grant → identity against a binding-expiry sweep) | the approver's identity held before the grant rows |
| Acceptance under a grant (serve) | `breakglass.uses` references the grant (held for update), the plan and its own operation | unchanged; already in order (R7-1) |
| Worker expiry, sweep of plans | grant events after the previous grant's audit | grants held first (R8-1) |
| Worker system revocations | grant events; holder and owners (notifications) | owners, admins and holders held, then the grants |
| Worker reviews due and overdue, escalation | grant events; reviewers (notifications) | reviewers held, then the grants |
| Delivery abandonment (worker) | owners and admins, the delivery's grant (notifications) | held before the first audit event (after the abandoned delivery rows, which only the worker locks) |
| Channel operations (worker) | the channel and its own operation (delivery, channel row) | unchanged; neither is locked for update elsewhere |
| Sign-out everywhere, recovery, erasure, disable, binding changes and sweep (auth) | grant rows through the revocation trigger, after the identity and before their audit | unchanged; in order |
| Notification acknowledgement, Web proof | no audit in the transaction | unchanged |

**Rule in code.** The four writes that reference an identity or a grant (`recordInProduct`, `queueExternal`, `recordBreakGlassEvent`, `revokeBreakGlassGrant`) take a `RowHold` from `holdRows`. They throw an invariant error when a referenced row was not held. A new path cannot call them without a hold, and a hold that misses a row fails its first test. `holdRows` calls `breakglass.hold_rows(identities, grants)`, which holds identities and then grants for key share, each in id order. With `grantMode: 'update'` it locks the grants for update after the identities. The bundle of R8-1 was generalized from grants only (it has not reached main). The lock-order table is in operations-engine.md §8.

**Evidence.** The new `http-breakglass.int.test.ts` test "R9-1: holds every person it tells before its audit event" holds the grant holder's identity for update, lets an admin revoke the grant, then takes the audit chain. Before the fix the revocation failed with a detected deadlock; after it, both succeed, the revocation is audited once and the holder is told once. The R8-1 test still passes.

### 7.4 Review round 10 (REV-BG §14, `2ea1f140`): verdict MERGE; R10-1 taken

R10-1 (P3): the `RowHold` check covered only the four TypeScript writers, so a later raw insert referencing an identity or a grant after an audit event would not be caught.

**Repository check.** `tooling/checks/row-holds.ts` runs in `bun run boundaries`, which CI runs.
- **Guarded tables.** They are read from the migrations: every table of the `breakglass` and `notify` schemas with a column referencing `auth.identities` or `breakglass.grants`, plus any table that references `breakglass.grants`. A table created later is covered from its first bundle.
- **Writes it finds.** Every `INSERT` that writes such a column (all columns when there is no column list) and every `UPDATE` that sets one, in the product TypeScript sources and in the migrations' function bodies.
- **Passes.** A write passes when its enclosing function calls `hold.requireIdentity` or `hold.requireGrant` before it, or when it is named in `ALLOWED` with its reason.
- **Fails.** Every other write, and an `ALLOWED` entry that no longer matches a write.

| Allowed write | Why it is safe by its order |
|---|---|
| `revokeOtherSessions` → `breakglass.revocations` | the person is locked for update first; the grants are theirs; before the audit |
| `#boundReauth` → `breakglass.activation_proofs` | its own transaction, no audit event |
| `acknowledgeNotification` → `notify.acknowledgements` | the acknowledgement row (the acknowledging person) is inserted before the transaction appends `notification.acknowledged`, so its key share comes before the audit chain (reason corrected in round 11) |
| `countBreakGlassUse` → `breakglass.uses` | the acceptance locked the grant for update before the operation and the audit (R7-1) |
| `revoke_for_identity` → `breakglass.revocations` (SQL) | runs after the person is locked for update (`end_for_identity`, sign-out, disable, binding change) and before their audit |
| `bump_signout_epoch`, `lock_active_owner` → `breakglass.signout_epochs` (SQL) | after the person is locked for update, or for share a statement earlier |

**Writers changed with it.** The sweep found three more writers that reference an identity: the grant insert (`identity_id`), the activation insert (`identity_id`) and the review (`reviewed_by`). They now take a `RowHold` too. The grant insert adopts its own new grant into the hold. A review now holds the reviewer's identity before the grant row it updates. Before, an update of the grant row came first, so a self-review of a used-up grant racing the reviewer's own sign-out could close a cycle.

**Evidence.** `tooling/test/row-holds.test.ts` (8 tests) checks that:
- the repository passes, and the guarded tables and columns are derived from the migrations;
- each planted violation fails: a raw insert after an audit event in a function, an insert without a column list in a class method, an update setting `reviewed_by` (an update setting `uses` does not count), and two SQL functions in a new bundle, one of them on a new table that references a grant;
- a writer checking its hold passes;
- a stale allowed entry fails.

The heuristics have limits. A writer counts as held when any `hold.require…` call precedes the write in its function, not one per referenced column; the runtime `RowHold` check covers the columns. SQL built from fragments that never spell `INSERT INTO <table>` would not be seen. Neither form exists today.

### 7.5 Review round 11 (REV-BG §15, `dbf99108`): verdict MERGE; P3s taken

| Finding | Resolution | Evidence |
|---|---|---|
| The `acknowledgeNotification` allowance said its transaction writes no audit event; it does append `notification.acknowledged` | The reason now says what makes it safe: the insert comes before the audit append | §7.4 table, `ALLOWED` in `row-holds.ts` |
| The check missed quoted and spaced identifiers | Writes and migrations match `"schema"."table"`, `schema . table` and quoted column names. A quoted `REFERENCES` target is found too: `\b` after a closing quote never matched, so it is a lookahead now | test "matches quoted and spaced identifiers, in a write and in a migration" |
| A write in a module-level SQL constant was attributed to the nearest function before it, which could count it as held | Each write resolves to its enclosing top-level statement: a function, a class method, an arrow function bound to a constant, or a module-level constant. A constant resolves to every function of its file that uses it, and each use is judged on its own. A constant used in no function of its file is reported under `const <NAME>` and needs an explicit allowance | tests "resolves a module-level SQL constant to the functions that use it" (a constant after a held writer, used by one held and one unheld function: only the unheld use fails) and "reports a SQL constant used in no function of its file under the constant" |
| The check's scope was not stated | operations-engine.md §8: the `breakglass` and `notify` tables, and any table referencing a grant, are checked. Identity-referencing tables elsewhere (`approvals.plan_approvals`, `auth.*`) follow the same order but are not checked; that stays a follow-up | — |

The lock order is unchanged in this round. `tooling/test/row-holds.test.ts` has 11 tests.

### 7.6 Merge of AGT (#97, main `99815b62`)

AGT raised nearly every MCP tool by one version. It pinned `migration_plan`, `migration_rollback_plan`, `plan_get` and `plan_withdraw` at 3 and `migration_resume_plan` at 2, the same numbers this branch had pinned for its own definitions. Main's pins stay. This branch's five definitions are now one above them: 4, 4, 4, 4 and 3, appended to `mcp-tool-versions.json` (history append-only, 5 newly pinned). The catalog digests per grant shape and the replay transcripts are re-recorded on the merged catalog. The bundle chain is unchanged: `breakglass-row-holds` follows `notification-outbox`. AGT's agent flag and cancel texts merged without overlap in code.

### 7.7 Merge of #98 and #100 (main `57e6f039`); `approvable` description (REV-BGUI round 3, R3-2)

The contract description of `PlanBreakGlass.approvable` now names the holder condition: `approvable` is false once the grant was revoked or expired, and also while the grant is still active when its holder is no longer an active owner, as `planGrantStatus` computes it. The text is additive and nothing frozen changed. The field is part of five MCP tool definitions, so their pins are appended once more, never edited: `migration_plan`, `migration_rollback_plan`, `plan_get` and `plan_withdraw` at 5 and `migration_resume_plan` at 4. The catalog digests and replay transcripts are re-recorded. Main brought no Control Store bundle.

