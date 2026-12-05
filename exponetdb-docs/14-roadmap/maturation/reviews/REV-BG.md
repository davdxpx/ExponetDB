# Review REV-BG: break-glass v2 backend (adversarial)

| | |
|---|---|
| Reviewer | REV-BG, independent session; did not write the code |
| Reviewed | `feat/maturation-break-glass` at `809da1a` (checked out as `feat/maturation-review-bg`), diff `origin/main...809da1a` (63 files) |
| Frame | [`../decisions.md`](../decisions.md) D-1 to D-6 (and BG's provisional D-13 to D-15), [`../discovery/break-glass.md`](../discovery/break-glass.md), [`../reports/BG.md`](../reports/BG.md), `CLAUDE.md` invariants |
| Method | code reading of every changed break-glass path; attacks reproduced against the local PostgreSQL 17 Control Store through the real public app (throwaway test, not committed, §4); the requested suites and repository checks (§5) |
| Accepts | nothing; every gate stays the owner's |

## 1. Verdict

**Merge after fixes.** The design is sound and most of the implementation holds under attack: no
non-owner, service account, API key or MCP client can activate or pass a grant; expiry and use
counting are enforced on the database clock at acceptance; the dispatch admission stops plans
under an ended grant for every kind, including the next migration of a run; activation, audit and
in-product notification are one transaction; the new bundles are additive and frozen bundles are
untouched. But the owner's two hard requirements are each broken by one finding:

- **"Never a permanent backdoor"** is broken by **F-1 (P1)**: a grant created concurrently with the
  person's disablement or owner-role removal is never revoked, and stays usable by a demoted person
  until it expires. Reproduced end to end.
- **"Never silent"** is weakened by **F-2 (P2)** (admins get no in-product notification of an
  activation for 15 minutes, against D-1) and **F-4 (P2)** (abandoned deliveries are announced in a
  separate transaction and can be lost).

F-1 must be fixed before merge; F-2 to F-5 should be. Nothing found is P0.

## 2. Findings

### F-1 (P1, CONFIRMED) A grant created while its holder is disabled or loses the owner role is never revoked

- **Where:** `packages/control-store/migrations/01M93WN10PSR255YCCAVMG5VK7_breakglass-lifecycle/up.sql:140-185`
  (`revoke_for_identity`, `on_identity_change`, `on_binding_change`) with
  `packages/application/src/breakglass.ts:306-327,377` (authorization, then the advisory lock, then
  the grant insert, with no lock on the identity or its owner binding);
  `packages/registry/src/breakglass.ts:80-92` (`grantUsable`) and
  `packages/migrations-engine/src/planner.ts` (`planGrant`) and `packages/registry/src/apply.ts:146-173`
  (use checks the grant only, never that its holder is still an active owner).
- **Scenario:** the activation transaction authorizes the person (owner, active) and then works on
  (lock, policy facts, inserts). Meanwhile another transaction disables the identity, or applies the
  removal of its owner binding, and commits. Its trigger runs `revoke_for_identity`, which cannot
  see the not-yet-committed grant and revokes nothing. The activation then commits its grant. No
  later process looks again: the lifecycle worker only audits revocations that exist, and use
  checks only `grantUsable` (holder, target, not revoked, not expired, uses left).
- **Evidence:** reproduced through the real app with the real code paths; the window was widened by
  holding the activation's own advisory lock (`breakglass/activate/<identity>`) from a second
  connection, which only delays the activation after authorization:
  - A1 (disable): disable `200`, activation `201`, afterwards
    `{"revoked_at":null,"open":true,"state":"disabled"}`, unchanged after `runBreakGlassLifecycle`.
  - A2 (owner binding removed, the person keeps a global `operator` binding): activation `201`;
    afterwards `{"revoked_at":null,"open":true,"roles":["operator:active","owner:revoked"]}`;
    `GET /me/break-glass-grants` lists it `active`; `GET /me/break-glass-availability?target=…`
    answers `usableGrant {"usesLeft":1, …}`, so the demoted person is offered "re-plan under my
    grant".
  Without the injected delay the window is the activation transaction's own duration (several
  queries and inserts), small but real, and it is exactly the moment an owner removes a suspected
  compromised account.
- **Impact:** a person who is no longer an owner holds a usable break-glass grant (up to the tier
  cap, 120 min / 10 uses for `elevated`); a disabled identity holds an open grant that comes back if
  it is re-enabled inside the window. This is the "grant outlives disablement / owner removal"
  backdoor the owner forbids.
- **Fix:** (a) in the activation transaction, after the advisory lock, re-read the identity and its
  global owner binding `FOR SHARE` (or `FOR KEY SHARE` plus a state check) and refuse unless both
  are active, so the access change either waits for the grant and revokes it, or commits first and
  the activation refuses; and/or (b) a `breakglass.grants` `AFTER INSERT` constraint trigger
  (`DEFERRABLE INITIALLY DEFERRED`) that refuses a grant whose identity is not active or has no
  active global owner binding at commit; plus (c) defense in depth at use: `planGrant` and the
  accept check require the holder to still hold `breakglass.activate` (owner) and be active. Add a
  regression test that holds the advisory lock as above, in both orders.

### F-2 (P2, CONFIRMED) Admins are not told of an activation (or a revocation) in-product; D-1 says every owner and admin

- **Where:** `packages/application/src/breakglass.ts:371` (`ownersAndAdmins(tx, { admins: false })`
  for the activation's recipients) and `:947` (revocations); the escalation at
  `packages/registry/src/breakglass-lifecycle.ts:296-350` reaches admins only after 15 minutes and
  only if no other owner acknowledged.
- **Scenario:** one owner and two admins, no webhook channel (the production default, degraded
  mode). The owner activates: the only in-product notification goes to the activator. For 15
  minutes nobody else is told anything; the degraded grant lasts at most 30 minutes, so half of its
  window is silent. With a second owner who acknowledges, admins are never told.
- **Evidence:** code; D-1 ("every owner and admin sees a persistent banner until acknowledged") and
  the design §8.2/§8.9 (banner "for every owner and admin"); `GET /me/notifications` is the banner
  source per the report §4.
- **Fix:** `admins: true` for `breakglass.activated` and `breakglass.revoked` recipients; keep
  escalation as the second step for the unacknowledged case.

### F-3 (P2, CONFIRMED) A CLI step-up for activation is not bound to what is activated

- **Where:** `packages/auth/src/stepup.ts:22-28`, `packages/application/src/application.ts:1836-1841`
  (`bound = { planId: null, planHash: null, tokenId: null }`),
  `packages/application/src/breakglass.ts:298-311`; the browser confirmation page
  `apps/web/src/features/step-up/step-up-page.tsx:50-53` has no text for this action, and nothing
  of the activation (targets, rules, duration, uses, tier) is in the step-up record to show.
- **Scenario:** an agent driving the person's CLI (the D-12 threat) requests a step-up for
  `breakglass.activate`; the person confirms "a step-up" in the browser; within 120 s the CLI
  activates on up to five targets, any overridable rules, the maximum duration and uses. D-6 says
  agents never activate; with an unbound receipt, presence is proved but intent is not. (Using the
  grant still needs a `plan.apply` step-up, which is bound to the plan hash, which limits the
  damage.)
- **Evidence:** code; BG report §3 lists "a step-up bound to the activation content" as not done.
- **Fix:** bind the receipt to a digest of the canonical activation request (targets, rules,
  duration, uses, incident ref, acknowledgement; the reason by digest) and show those on the
  confirmation page; refuse an activation whose digest differs. Until then, keep CLI activation off.

### F-4 (P2, CONFIRMED) An abandoned delivery can be abandoned silently

- **Where:** `packages/registry/src/notify.ts:460-471` (abandonment committed in its own
  transaction) and `apps/server/src/composition/worker-tasks.ts:334` with
  `packages/registry/src/breakglass-lifecycle.ts:361-410` (`announceAbandoned`, a second
  transaction, only for the ids returned by the first).
- **Scenario:** the worker abandons deliveries (72 h), then crashes, loses its lease or the audit
  append of `announceAbandoned` fails (audit unavailable, chain contention): the deliveries are
  `abandoned` for good and no `notification.delivery_abandoned` notification or audit event is ever
  written; nothing retries it (no marker of "abandoned but not announced"). Also, a worker stopped
  for more than 72 h abandons every delivery at restart without one attempt.
- **Fix:** abandon and announce in one transaction (or select abandoned deliveries without an
  announcement event, idempotently); attempt at least once before abandoning.

### F-5 (P2, CONFIRMED validator / PLAUSIBLE reach) Webhook endpoints accept host names of internal addresses

- **Where:** `packages/contracts/src/rest/breakglass.ts:365-373`; the worker posts to whatever the
  name resolves to (`apps/server/src/composition/worker-tasks.ts:330`, `fetch(url, init)`).
- **Evidence:** the schema accepts `https://foo.localhost/`, `https://localhost.localdomain/`,
  `https://127.0.0.1.nip.io/`, `https://169.254.169.254.nip.io/latest/meta-data`,
  `https://metadata.google.internal/computeMetadata`, any port (`https://hooks.example.com:6379/x`);
  it refuses IP literals (also `0x7f.0.0.1`, `2130706433`, `[::1]`), `localhost`, credentials and
  fragments (tested with the schema, §4). Not resolved or contacted here (no real hosts). The
  response status lands in `last_error_code` (`http_<status>`), readable in the grant detail: a
  status oracle for internal services. Redirects are not followed (`redirect: 'manual'`, a 3xx is a
  failure): good.
- **Mitigation already present:** only owners and admins plan a channel, with a 300 s
  re-authentication, audited; BG states the residual (D-14).
- **Fix:** resolve at delivery and refuse loopback, link-local, private, CGNAT, ULA, multicast and
  unspecified addresses (IPv4 and IPv6, after resolution, connecting to the checked address to
  defeat rebinding); restrict ports to 443 (or an allowlist); store only the error class, not the
  status.

### F-6 (P3, CONFIRMED) An e-mail notifier counts as an external channel, without the outbox

- **Where:** `packages/application/src/breakglass.ts:328-329,356-357,463-475`.
- **Scenario:** with an e-mail notifier configured and no webhook, the mode is `external`
  (tier caps up to 120 min / 10 uses, no degraded acknowledgement), but the e-mail is the old
  single post-commit attempt without retries or abandonment tracking. D-1 makes durable delivery the
  criterion. Similarly, an enabled webhook channel that always fails keeps the mode `external`.
- **Fix:** count e-mail only once it goes through the outbox; consider falling back to degraded caps
  when every enabled channel has recently failed.

### F-7 (P3, CONFIRMED) Fresh-proof and grant-usable checks compare against the application clock

- **Where:** `packages/registry/src/apply.ts:162-173,205-221` (`context.policy.clock.nowMs() -
  Date.parse(actor.reauthAt)`), `packages/registry/src/breakglass.ts:80-92` (`grantUsable(nowMs)`),
  `planGrant` (`ctx.policy.clock.nowMs()`).
- **Assessment:** expiry, revocation and uses are re-checked on the database clock in
  `countBreakGlassUse` (`expires_at > clock_timestamp()`) and in the dispatch admission, so a skewed
  app clock cannot extend a grant. The 300 s proof window is the only limit still on the app clock:
  an app clock behind the database by *s* seconds accepts proofs up to 300 + *s* seconds old.
  `auth/src/sessions.ts:104-105` already computes `reauth_age` on the database clock. R-05 is
  therefore fixed for expiry, not for the proof window.
- **Fix:** compare `reauth_at` with `clock_timestamp()` in SQL at acceptance.

### F-8 (P3, PLAUSIBLE) A system revocation racing a manual revocation fails the access change

- **Where:** `…breakglass-lifecycle/up.sql:140-153` (`INSERT … SELECT … WHERE revoked_at IS NULL`
  into a table keyed by `grant_id`).
- **Scenario:** an owner revokes a grant manually while another owner disables its holder; the
  disable's trigger selects the grant (not yet revoked in its snapshot), blocks on the revocation's
  primary key, and fails with `unique_violation` when the manual revocation commits. The disable
  (a security action) is rolled back and must be repeated. Not reproduced.
- **Fix:** `ON CONFLICT (grant_id) DO NOTHING` in `revoke_for_identity` and in
  `revokeOtherSessions`.

### F-9 (P3, CONFIRMED) A revocation can leave a plan under the grant `active`

- **Where:** `packages/registry/src/breakglass.ts` `stopWorkUnderGrant` (`FOR UPDATE OF p SKIP
  LOCKED`).
- **Scenario:** an acceptance holds the plan row and waits for the grant row; the revocation skips
  the locked plan and commits; the acceptance then fails (`countBreakGlassUse` sees the revocation).
  The plan stays `active` until its TTL and is not listed as invalidated; the lifecycle worker does
  not revisit it (`revocation_audited` is already recorded). Harmless for safety (any later
  acceptance and the dispatch admission refuse it), but the timeline and counts are incomplete.
- **Fix:** let the lifecycle pass invalidate active plans under ended grants without the
  once-only guard.

### F-10 (P3, CONFIRMED) The lifecycle steps share one failure domain

- **Where:** `packages/registry/src/breakglass-lifecycle.ts:146-355`.
- **Scenario:** the four steps run in sequence in one task run; an exception in step 1 (one
  grant whose processing throws, e.g. an audit append failure) aborts steps 2 to 4 every minute,
  so system revocations are never audited and nothing is escalated. Expiry itself is still
  enforced at acceptance and dispatch.
- **Fix:** isolate steps (and grants) so one failure does not stop escalation.

### Observations (no finding)

- **Activation authority:** an admin gets `403 PERMISSION_DENIED`; another person replaying an
  owner's `Idempotency-Key` gets `403` before the key is read (the principal is the identity, the
  hash binds method, path and body); unacknowledged degraded mode is `409
  BREAK_GLASS_NOTIFICATION_DEGRADED`; degraded with 60 min / 5 uses is `409
  BREAK_GLASS_LIMIT_REACHED` (reproduced, §4).
- **Agents:** no MCP tool input accepts `breakGlassGrantId` (strict objects); `planGrant` refuses
  `client = mcp` and non-human actors; an MCP `plan_apply` of a human's break-glass plan carries
  `reauthAt = null` and fails the fresh-proof check; `me.*` break-glass reads are Web-only
  (`selfService` `clientKinds: WEB`); notifications and payloads hold no reason (the activator
  appears as the pseudonymous label `person-N`).
- **Use counting:** `countBreakGlassUse` is one `UPDATE … WHERE uses < max_uses AND revoked_at IS
  NULL AND expires_at > clock_timestamp()`; row locking makes N parallel acceptances count at most
  k (BG tested N = 2, k = 1; not re-tested at larger N).
- **Policy parameters:** settings change parameters only; `lowersSafety` answers `null` for the
  break-glass rules, so `access.policy-safety` requires an owner; caps are bounded (≤ 120 min,
  ≤ 100 uses; the frozen table caps 2 h).
- **Signature:** `t=<unix>,v1=HMAC-SHA256(secret, "t.body")`, the body carries `event` and
  `deliveryId`, so receivers can check freshness and replays; the timing-safe comparison is the
  receiver's (document it with a 5-minute tolerance). Secrets are 32 to 256 characters.
- **Frozen bundles:** the two bundles are new; `frozen-bundles.json` and
  `immutable-bundles.test.ts` are unchanged; the step-up `CHECK` is dropped and re-added under the
  same name by the new bundle, the frozen step-up `verify.sql` (≥ 6 check constraints) stays true;
  `golden:history origin/main` result in §5.
- **D-15:** `connections.replication-protect` can still be activated (the suites activate it)
  although no connection plan takes a grant: a grant that cannot be used. Better refused until
  OD-78.

## 3. Coverage of the brief

| Brief item | Result |
|---|---|
| 1 Backdoor potential | F-1 (P1), F-3 (P2); others hold (observations) |
| 2 Never silent | F-2, F-4 (P2), F-6 (P3); audit and in-product in the activation transaction hold; SSRF F-5 |
| 3 Stops everything not started | holds (dispatch admission for every kind, E27 hook, cancel of waiting/queued); F-9 (P3) |
| 4 Fresh proof on the DB clock | F-7 (P3): proof window on the app clock; expiry on the DB clock |
| 5 Frozen-bundle safety | holds (§5) |
| 6 Agents | holds; F-3 is the indirect path through the CLI |
| 7 Dependency failures | F-4, F-10; expiry enforced at dispatch without the worker |
| 8 Tests | §5 |

## 4. Reproduction (throwaway, not committed)

A copy of the fixtures of `apps/server/test/http-breakglass.int.test.ts` (lines 1-308, 617-690)
plus four tests, run with `source /root/exdb-testenv.sh` and
`bunx vitest run --config vitest.integration.config.ts test/zz-revbg.int.test.ts`. The race tests
hold `pg_advisory_xact_lock(EXDB_LOCK_NAMESPACE, lockKey2('breakglass/activate/<identity>'))` in a
superuser connection, start the activation through the app (`connections.replication-protect` on
the nonprod target, degraded acknowledged), disable the identity (A1) or drive the applied removal
of its owner binding (A2), release the lock, then read `breakglass.grants`, run
`runBreakGlassLifecycle`, and read `/me/break-glass-grants` and `/me/break-glass-availability`.
Output lines are quoted in F-1 and in the observations. The webhook endpoint check ran
`WebhookEndpointSchema.safeParse` on the URLs listed in F-5.

## 5. Commands and results

All on this checkout (`809da1a`), `source /root/exdb-testenv.sh` first, local PostgreSQL 17 Control
Store and the 16/17/18 targets of `tooling/dev/cloud-session.sh`; nothing contacted a real host.

| Command | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check` | no findings (2480 files) |
| `bun run boundaries` | boundaries hold (44 components) |
| `bun run golden:check` | golden vectors intact (16 files, all locked) |
| `bun run golden:history origin/main` | intact against `ba7e293b200f`: 453 vectors unchanged, **21 frozen Control Store bundles byte-identical, 0 newly frozen**, 41 MCP tool versions unchanged |
| `bun run verify:generated` | up to date (10 files, deterministic) |
| `bun run secrets` | no secrets in 3478 tracked files |
| `apps/server`: `vitest run --config vitest.integration.config.ts test/http-breakglass.int.test.ts` | 38 passed |
| `… test/http-migrations.int.test.ts` | 29 passed |
| `… test/http-stepup.int.test.ts` | 7 passed |
| `… test/mcp-adversarial.int.test.ts test/mcp-plans.int.test.ts` | 39 passed |
| `apps/server`: `vitest run test/http-auth.test.ts` | 21 passed |
| `packages/control-store`: unit, integration | 27, 118 passed |
| `packages/auth`: unit, integration | 125, 145 passed |
| `packages/policy`, `packages/registry`, `packages/application` (unit) | 133, 12, 79 passed |
| REV-BG throwaway attack test (§4) | A1 and A2 reproduce F-1; A4 observations as stated; A3 (API key) not reached: the suite helper could not mint a key with the scopes tried, so the API-key refusal rests on code (`planActor` refuses every bearer that is not a person's first-party CLI access token; `breakglass.activate` is `humanOnly` with `clientKinds` web and cli) |

**Do the tests fail without the code? (spot reverts, each restored with `git checkout` afterwards)**

| Revert | Result |
|---|---|
| dispatch admission ignores an ended grant (`packages/application/src/dispatch.ts`, `if (ended !== undefined && false)`) | `http-migrations`: 1 failed ("refuses at dispatch an operation whose grant expired while it waited for its approval"), 28 passed |
| fresh-proof checks removed at acceptance (`packages/registry/src/apply.ts`, both checks) | `http-migrations`: 1 failed ("tells the truth about availability, activates degraded, re-plans, needs a fresh proof and runs"), 28 passed |

Gaps in the suites: no test for F-1 (activation racing an access change), none for admins' in-product
notification (F-2), none for an abandonment whose announcement fails (F-4), none for name-based
internal webhook hosts (F-5), and no end-to-end test of rollback and resume plans under a grant
(acknowledged in the BG report §2).
