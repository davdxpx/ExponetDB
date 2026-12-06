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

## 6. Re-review of the fixes (`809da1a..0fdde92`, 2026-12-05)

Scope: BG's commits `aabf5f6` (R-05, DB clock), `acb375b` (own reads from the CLI) and `0fdde92`
(REV-BG fixes), on top of the merge of `origin/main` (`48c6aad`); resolution table in
[`../reports/BG.md`](../reports/BG.md) §6. Same method: code reading, attacks through the real
public app on the local PostgreSQL 17 Control Store (throwaway tests, not committed), the suites
and checks run myself.

### 6.1 Verdict

**Merge after fixes. P1: N-1 only** (one-line class of fix). F-1 to F-5 and F-7 to F-10 are fixed
as claimed for the cases they name. N-2 (P2) is the part of F-1 the fix did not cover; it is not a
backdoor for a non-owner, and it can follow in its own change if the owner accepts that.

### 6.2 New findings

#### N-1 (P1, CONFIRMED) A webhook receiver can crash the worker on every delivery

- **Where:** `packages/registry/src/webhook-fetch.ts` (response handler:
  `res.on('end', () => resolve(new Response(null, { status: res.statusCode ?? 599 })))`), used by
  `apps/server/src/composition/worker-tasks.ts:328`; `apps/server/src` installs no
  `uncaughtException` handler.
- **Scenario:** an enabled channel's endpoint (any public HTTPS host an owner or admin configured,
  or whoever later controls it: a relay service, an expired domain) answers `HTTP/1.1 999` (or any
  final status outside 200 to 599). `new Response` throws `RangeError` inside a socket event
  callback, outside the promise, so the Node process exits. The delivery was claimed with
  `next_attempt_at = now + 60 s` before the post, its outcome is never written, so the worker
  restarts, claims it again a minute later and dies again. Every worker task stops with it:
  operation dispatch (including the break-glass migration the delivery announces), expiry and
  system-revocation audit, escalation. Expiry is still enforced at acceptance and dispatch, but
  nothing is dispatched.
- **Evidence:** `node -e 'new Response(null,{status:999})'` throws `RangeError` (also 100, 199,
  600). A replica of the handler against a local TLS listener answering `999`: `RangeError: init["status"]
  must be in the range of 200 to 599`, `process exit code 1`. (`webhookFetch` itself refuses
  loopback, so the replica used the same `node:https` call and handler with
  `rejectUnauthorized: false`; no external host was contacted.)
- **Fix:** never construct a `Response` from an untrusted status: resolve `{ status }` as a plain
  number (or map anything outside 200 to 599 to 599) inside `try`, and record it as `http_other`;
  add a test with a listener answering 999.

#### N-2 (P2, CONFIRMED) Sign-out everywhere (and recovery) committed before the activation's lock check leaves a usable grant

- **Where:** `breakglass.lock_active_owner` (bundle `breakglass-lifecycle`, `up.sql` end) and
  `HOLDER_ACTIVE` (`packages/registry/src/breakglass.ts`) check the identity state and the owner
  binding only; `revokeOtherSessions` (`packages/auth/src/ceremonies/self-service.ts`) locks the
  identity `FOR UPDATE` and revokes the grants it sees; `finishRecovery` updates the identity, then
  `revokeIdentitySessions` fires the `sessions_revoked` trigger.
- **Scenario:** the activation has authenticated and authorized and is before its
  `lock_active_owner` (any point of the transaction before that call). Sign out everywhere (or a
  recovery) commits: it finds no grant to revoke. The activation then locks: identity `active`,
  owner binding `active`, so it writes the grant. The "a stolen session must not keep one" property
  of D-13 fails in this order; the stolen session itself is revoked, so using the grant still needs
  a live session or step-up and a fresh proof, which is why this is P2 and not P1.
- **Evidence (R2):** activation held on its advisory lock; `POST /me/sessions/revoke-others` `200`;
  lock released; activation `201`; after `runBreakGlassLifecycle`:
  `{"revoked_at":null,"open":true,"state":"active","cause":null}`; `/me/break-glass-grants` →
  `active`; availability `usableGrant {"usesLeft":1}`.
- **Fix:** in the activation, under the identity lock, also require the caller's own credential to
  be live (the web session row not revoked, or the CLI grant not revoked), locking it `FOR SHARE`;
  for sign-out everywhere from the session that activates, decide whether revoke-others should end
  that session's new grant too (then compare a revocation epoch on the identity, bumped by
  revoke-others and recovery, read under the lock).

#### N-3 (P3, CONFIRMED) Two address ranges pass the webhook check

`webhookAddressRefused` allows `::ffff:0:a.b.c.d` (IPv4-translated, `::ffff:0:0/96`, e.g.
`::ffff:0:127.0.0.1`) and `fec0::/10` (deprecated site-local, still routed internally on some
networks). Everything else tried is refused (§6.4). Fix: refuse both.

#### N-4 (P3) The confirmation page does not show everything the digest binds

`activationSummary` omits `basedOnPlanId`, which `activationDigest` binds. Harmless (the person cannot
be tricked into more than shown, only into a different plan reference), but the page should show it.

### 6.3 Fixes verified

| Finding | Verdict | How |
|---|---|---|
| F-1 | **Fixed** for disable, erase and owner removal; N-2 remains for session revocation | R1 (disable while the activation waits on its lock): activation `403 PERMISSION_DENIED`, no grant; R3 (owner binding removal applied while the activation waits): `403`, no grant, availability `usableGrant: null`. `lock_active_owner`: `SECURITY DEFINER`, `search_path = ''`, fully qualified names, `REVOKE ALL … FROM PUBLIC`, `EXECUTE` to `exdb_serve` only, returns one boolean. Lock order bindings, then identity: erase takes web sessions, then bindings, then identity (same relative order); disable, recovery and sign-out everywhere touch the identity row only, so no cycle with the activation. `HOLDER_ACTIVE` at planning, acceptance, the use count, dispatch and availability closes the use of any grant that survived a race for a non-owner. |
| F-2 | Fixed | `admins: true` for activation and revocation recipients |
| F-3 | Fixed | `activationDigest` (JCS, version tag) over the resolved, de-duplicated, sorted targets and rules, effective duration and uses, incident ref, based-on plan, degraded flag and reason digest, computed the same way at step-up and at activation and carried in `plan_hash`, which is part of the binding digest; the receipt is single-use and redeemed in the activation transaction. A receipt cannot be reused for other targets, rules, caps or reason (`http-stepup` "more uses than confirmed → REAUTH_REQUIRED"); a target path re-pointed between step-up and activation changes the resolved id and the digest. |
| F-4 | Fixed | abandonment, in-product notification and audit in one transaction; abandoned only after an attempt |
| F-5 | Fixed (N-3 residual) | contract refuses internal suffixes, metadata names, wildcard DNS and ports other than 443; `webhookFetch` resolves with `all: true`, refuses if **any** answer is special (so DNS rebinding and CNAMEs to internal names fail), connects to the checked address (the custom `lookup` is honored by Node, which runs the image, and by Bun: verified), follows no redirect; IP literals refused before resolution; error classes only (`http_4xx`, …). Verified refusals: `127.0.0.1`, `0.0.0.0`, `10/8`, `169.254.169.254`, `100.64/10`, `::`, `::1`, `::ffff:127.0.0.1`, `::ffff:7f00:1`, `64:ff9b::/96`, `fe80::1%eth0`, `fd00::1`, `2001:db8::1`, `2002:7f00:1::`, `::127.0.0.1`, `255.255.255.255`; decimal and octal forms (`2130706433`, `0177.0.0.1`) are not IP addresses for `isIP` and are refused; `https://localhost`, `https://127.0.0.1`, `https://[::1]` to a local listener: refused, 0 connections. |
| F-6 | Decided, not changed | acceptable while no installation has an OD-21 e-mail channel |
| F-7 | Fixed | `proofFreshNow`, `grantUsableNow` on `clock_timestamp()` |
| F-8 | Fixed | `ON CONFLICT (grant_id) DO NOTHING` in both places |
| F-9, F-10 | Fixed (code reading) | sweep of recently ended grants; guarded steps |

**Frozen bundles and contracts:** `golden:history origin/main` and `golden:history 809da1a`: 453
vectors unchanged, 21 frozen Control Store bundles byte-identical, 0 newly frozen, 41 MCP tool
versions unchanged. The fixes change only the not-yet-frozen `breakglass-lifecycle` bundle (it adds
`stepup.step_ups.activation_summary`, a CHECK and `lock_active_owner`; the frozen step-up
`verify.sql` stays true and serve gets no UPDATE right on the new column) and the new break-glass
contracts.

### 6.4 Commands and results (on `0fdde92`)

| Command | Result |
|---|---|
| `bun run typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | all pass (secrets: 3502 files) |
| `bun run golden:history origin/main`, `bun run golden:history 809da1a` | intact (above) |
| `apps/server` integration: `http-breakglass`, `http-migrations`, `http-stepup`, `mcp-adversarial` + `mcp-plans` | 43, 29, 7, 39 passed |
| `apps/server` `http-auth.test.ts` | 21 passed |
| `packages/control-store` unit, integration | 27, 118 passed |
| `packages/auth` unit, integration | 125, 145 passed |
| `packages/policy`, `packages/application` | 133, 79 passed |
| `packages/registry` unit (incl. `webhook-fetch.test.ts`), integration | 14 passed; 54 of 56 in the combined run, the 2 failures are `bootstrap.int.test.ts` on PG 16/18, which passes 9 of 9 alone (the interference BG reported) |
| Throwaway re-review tests R1, R2, R3 (lock held as in §4) | R1, R3: refused, no grant (F-1 fixed); R2: N-2 |
| Address classifier and `webhookFetch` against a local listener (Bun and Node) | as in F-5 row and N-3 |
| Status replica against a local TLS listener answering 999 (Node) | `RangeError`, process exit 1 (N-1) |

## 7. Round 3 (`0fdde92..a5b3e34`, 2026-12-06)

Scope: BG's `942cb37` (N-1), `7615b6f` (N-2), `07d9d17` (records), `9325ff6`, `0bd96f3`
(contracts without the global `URL`), `76345ea` (Web proof bound to the activation), `34749b0`
(caps per risk tier, idempotent revocations), `ba359c9` (docs), and the merges `754583f` (#83)
and `a5b3e34` (#82). Same method: code reading, throwaway attacks through the real public app on
the local PostgreSQL 17 Control Store (not committed), suites and checks run myself.

### 7.1 Verdict

**Merge.** No P0, P1 or P2 is open. N-1, N-2, N-3 and N-4 are fixed; the new Web activation proof
held every attack I tried. Two P3 notes follow (§7.3); neither blocks.

### 7.2 What was attacked and the result

| Attack | Result |
|---|---|
| **N-1** a receiver answering a status outside 200 to 599 | Fixed: `createWebhookFetch` resolves `{ status }` as a number, every callback settles inside the promise (`try`/`catch`), `webhookStatusClass` maps anything outside 100 to 599 to `http_invalid`; `webhook-fetch-answers.test.ts` covers it against a local listener |
| **N-2** a stolen session activates while the victim signs out everywhere from **another** session (W6: second browser logged in with the same passkey; activation held on its advisory lock; the victim's `revoke-others` commits first, `{"revoked":1}`) | Fixed: activation `403 PERMISSION_DENIED`, no grant. `lock_active_owner(identity, session, grant)` now also locks the caller's own web session (live, unexpired, current `session_epoch`) or CLI OAuth grant (`delegated`, active, unexpired), exactly one of them; still `SECURITY DEFINER`, `search_path = ''`, `EXECUTE` to `exdb_serve` only; lock order bindings → identity → credential, no cycle with erase, disable, recovery or sign-out (they lock the identity before touching sessions) |
| **N-3** `::ffff:0:0/96`, `fec0::/10` | Fixed (both refused in `v6Refused`) |
| **N-4** summary lacks `basedOnPlanId` | Fixed per BG §6 (not re-tested) |
| **Web proof for other content** (proof for `maxUses: 1`, POST `maxUses: 3`; W1, W7) | `401 REAUTH_REQUIRED` |
| **Same content, different field order** in the proof body | `201` (the digest is JCS over the canonical fields, so order cannot matter); explicit defaults equal implicit ones (`durationMinutes: 30, maxUses: 1` ≡ omitted): `201`, same effective content, by design |
| **Extra or unknown field** in `breakGlassActivation.request` | `422 VALIDATION_FAILED` (`strictObject` on both the binding and the activation request) |
| **Target order, duplicates, path vs id** | resolved to ids, de-duplicated and sorted before digesting, on both sides; a path re-pointed between proof and POST changes the digest (refused) |
| **Reuse** of a used proof (W7: a matching proof used, then the same POST again) | `401 REAUTH_REQUIRED`; proof rows `[unused (other content), used]`. W1's apparent reuse was two distinct proofs with the same digest (the first proof's content equaled the default), each used once |
| **Concurrent activations with one proof** | the claim is `SELECT … FOR UPDATE` on the newest unused proof and the use is written in the same transaction; the second waits and then finds the row used (code reading; READ COMMITTED re-checks `used_at IS NULL`) |
| **Cross-session**: a proof of session A consumed by session B | the claim filters `p.session_id = caller's session`; the insert takes the session's own `reauth_event_id`, and the guard requires that event to belong to that session and identity (code reading) |
| **Stale proof** (created 301 s earlier, W3) | `401 REAUTH_REQUIRED` (database clock) |
| **Revive or forge a proof as serve** (W2) | `UPDATE … SET used_at = NULL` → `55000` (guard); `UPDATE digest`, `UPDATE created_at`, `DELETE` → `42501` (no privilege) |
| **Idempotency, other principal, same key** (W5) | treated as a new request of that principal (the key is per identity); no replay of someone else's answer |
| **Idempotency, cross-route key reuse** (W5: revoke-all key reused on the activation route) | `422 IDEMPOTENCY_KEY_REUSED` (the hash binds method, path and body) |
| **Idempotency, replay after revoke-all** | an activation replay returns the earlier answer and creates no grant; a revoke-all replay: see R3-1 |
| **`capsByRiskTier`** | read from the effective `breakglass.scope` parameters on the server (`param('breakglass.scope', tier)`), display only; the activation still enforces the caps through the policy engine, so a client value is never trusted |
| **Frozen bundles and contracts after the merges** | `golden:history origin/main` (`b7a33556dbef`): 453 vectors unchanged, **21 frozen bundles byte-identical**, 0 newly frozen, 80 MCP tool versions unchanged. Against `0fdde92`: the same, with 39 MCP tool versions newly pinned, which come from main (#82), not from break-glass |
| **`dependsOn`** | `notification-outbox` → `breakglass-lifecycle` → `operation-expired-lease-cancel` (main, #83) → `01M6VGR6…`: a chain; the two break-glass bundles are still unfrozen, so moving the lifecycle bundle after #83's bundle is allowed and leaves no frozen file changed |

### 7.3 P3 notes (no fix required for merge)

- **R3-1 (P3, CONFIRMED) An emergency stop replayed with the same key revokes nothing new.**
  W5: revoke-all with key *k* → `200`; a new grant is activated; revoke-all again with *k* and the
  same body → `200` with the **earlier** `revoked` list and `observedAt`, and the new grant stays
  open. This is correct idempotency, but for the emergency stop a script that reuses a fixed key
  is told "done" while a grant is active. Suggest marking replays (an `Idempotency-Replayed: true`
  header or a `replayed` member) and saying in the CLI and the Web App that a retried stop is a
  replay; or let revoke-all ignore the key's earlier answer when open grants exist.
- **R3-2 (P3, CONFIRMED) Sign out everywhere does not end a grant being activated from the session
  it keeps.** W4: activation from session A held on its lock; A itself calls `revoke-others`
  (`200`); the activation then succeeds and its grant is open (`cause: null`). A survives by
  definition of revoke-others, so `lock_active_owner` sees a live credential. No other person or
  session gains anything (W6 is the attack and is refused), but D-13's "sign out everywhere ends
  the person's grants" holds only for grants committed before it. Document it, or have
  revoke-others bump a revocation epoch the activation compares under the lock.
- **Note.** The proof row is inserted in its own transaction after the ceremony and reads the
  session's *current* `reauth_event_id`; two concurrent re-authentications of one session can bind
  the first content to the second event (and fail the second insert on the primary key). The
  content stays the one the person confirmed; harmless.

### 7.4 Commands and results (on `a5b3e34`)

| Command | Result |
|---|---|
| `bun run typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | all pass (secrets: 3596 files) |
| `bun run golden:history origin/main`, `bun run golden:history 0fdde92` | intact (§7.2) |
| `apps/server` integration: `http-breakglass`, `http-migrations`, `http-stepup`, `mcp-adversarial` + `mcp-plans`, `http-auth` | 48, 29, 8, 39, 34 passed; `http-auth.test.ts` (unit) 21 |
| `packages/control-store` unit, integration | 28, 119 passed |
| `packages/auth` unit, integration | 125, 145 passed |
| `packages/registry` unit, integration | 19, 56 passed (the bootstrap interference no longer occurs) |
| `packages/policy`, `packages/application` | 133, 90 passed |
| Throwaway round-3 tests W1 to W7 | as in §7.2 |

## 8. Round 4 (`c5179de`, head `96a5085`, 2026-12-06)

Scope: BG's `c5179de` only (R3-1, R3-2); `96a5085` merges main (#81, Web only).

### 8.1 Verdict

**Merge.** R3-1 and R3-2 are fixed. Nothing above P3 is open. Three P3 notes (§8.3), all fail
closed or leave no one but the grant's own holder able to use a grant.

### 8.2 Checked

| Item | Result |
|---|---|
| **R3-1** revoke-all on a replayed key | Fixed: the key is still checked (another body under it is `IDEMPOTENCY_KEY_REUSED`), but a replay always runs, revokes what is open now, answers `replayed: true`, and does not overwrite the stored first answer. A different principal's key is a different key. |
| **R3-2** sign-out epoch | Fixed: `breakglass.signout_epochs` (insert/update only through `bump_signout_epoch`, `SECURITY DEFINER`, `search_path = ''`, `EXECUTE` to serve only; serve has `SELECT` only); the activation reads the epoch before anything else in the request, and `lock_active_owner` locks the row `FOR SHARE` after the identity and before the credential and refuses on any change. Sign-out everywhere raises it unconditionally (also with no other session) after locking the identity first. |
| Lock order against **sign-out everywhere**, **disable**, **recovery-code login**, **owner removal** | No cycle: these take the identity row (or only a binding) before any session or epoch row; the identity serializes them with the activation. |
| Lock order against **erase**, **out-of-band and operator recovery** | Cycles exist (N-5 below). |
| Paths that revoke sessions without raising the epoch | `factors_changed` (passkey, password, TOTP changes), `identity_disabled`, `identity_erased`, `operation`: by design not sign-outs, and disable/erase end grants through the identity state. Recoveries raise the epoch only through the per-row trigger, so a recovery that revokes **no** web session raises nothing (N-6). |
| `golden:history origin/main` and `golden:history a5b3e34` | intact: 453 vectors unchanged, 21 frozen bundles byte-identical, 0 newly frozen, 80 MCP tool versions unchanged |
| `typecheck`, `check`, `boundaries`, `verify:generated`, `secrets` | pass (secrets: 3621 files) |
| `apps/server` integration `http-breakglass` + `http-stepup` + `http-auth`; `control-store` and `auth` integration | 91, 119, 145 passed |

### 8.3 P3 notes

- **N-5 (P3, CONFIRMED for erase, PLAUSIBLE for recovery) Lock cycles with the activation.**
  `lock_active_owner` locks bindings → identity → epoch → credential. Erase updates web sessions,
  then bindings, then the identity; out-of-band recovery (`enrollment.ts`) and operator recovery
  (`operator.ts`) revoke web sessions (the trigger then takes the epoch row) and OAuth grants
  before they update the identity. Reproduced for erase with two connections running the erase
  statements and `lock_active_owner` with its real triggers: `40P01 deadlock detected` (PostgreSQL
  aborted the activation; it may as well abort the erase). Fail closed either way: no grant
  without its locks, but an erase operation or a recovery can fail and must be repeated, and the
  activation answers an internal error. Fix: in erase and both recoveries lock the identity
  `FOR UPDATE` first (as sign-out everywhere now does); map `40P01` in the activation to a
  retryable answer.
- **N-6 (P3, CONFIRMED by code) A recovery that ends no web session neither raises the epoch nor
  revokes grants.** `on_sessions_revoked` runs per revoked session row; the recovery-code login,
  out-of-band and operator recovery have no explicit `bump_signout_epoch` or grant revocation as
  sign-out everywhere has. With no other web session open (e.g. an attacker holding only a CLI
  token), a recovery leaves the person's open break-glass grants open (and the operator recovery
  revokes the OAuth grants, so the attacker loses the CLI, but the grants stay usable by the
  holder). This predates round 4 (the trigger was the mechanism since round 1). Fix: call
  `bump_signout_epoch` and `revoke_for_identity(…, 'sessions_revoked')` explicitly in each recovery
  path.
- **Note.** A replayed revoke-all returns a fresh result that differs from the stored first one; a
  client that compares answers by key should rely on `replayed`.

## 9. Round 5 (`3b45dec`, merges `b61d295` and `607128b`, head `dec3d4d`, 2026-12-06)

### 9.1 Verdict

**Merge.** N-6 is fixed. N-5 is fixed for erase and every recovery path, but the new single lock
order (identity before owner bindings) reverses the order a role-binding change takes, so an owner
removal racing an activation now deadlocks (N-7, P3, reproduced). It fails closed: one
transaction rolls back, and no grant exists that a person who is no longer an owner could use.
The #86 merge is coherent and no frozen bundle changed.

### 9.2 Checked

| Item | Result |
|---|---|
| **N-6** `breakglass.end_for_identity(identity, cause)` | `SECURITY DEFINER`, `search_path = ''`, a cause allowlist (`sessions_revoked`, `identity_erased`), `EXECUTE` to serve and the worker, not the gateway. It locks the identity `FOR UPDATE`, raises the sign-out epoch and revokes every open grant, whatever the number of sessions. Called first in the recovery-code login (`login.ts`, after its identity update), the completed recovery (`finishRecovery`), the out-of-band recovery link (`enrollment.ts`), the operator's `recoverOwner` (`operator.ts`) with cause `sessions_revoked`, and in erase (`IdentityEraseKind`) with `identity_erased`. Fixed. |
| **N-5** erase and recoveries | each now takes the identity first (`end_for_identity`), then sessions, bindings and OAuth grants; no cycle with the activation. Fixed for these paths. |
| `lock_active_owner` order | now identity → owner bindings → sign-out epoch → credential |
| Sign-out everywhere, disable | identity first: no cycle |
| **Owner removal** (`auth.kind.binding_delete`), and any update of an owner binding | **cycle (N-7)** |
| `40P01` / `40001` | mapped in `packages/control-store/src/errors.ts` to `control_store_serialization_failure` (the whole transaction is rolled back by the store), which HTTP answers as `CONTROL_PLANE_DEGRADED` |
| **#86 merge** (`step_ups_action_check`) | `authorization-windows` (main, unchanged against `origin/main`) widens it to three actions; `breakglass-lifecycle` now depends on `operation-expired-lease-cancel` and `step-up-plan-sets` (which depends on `authorization-windows`), so it runs last and re-adds the CHECK with all four actions. `authorization-windows/verify.sql` (`LIKE '%authorization_window.create%'`) and `breakglass-lifecycle/verify.sql` (`LIKE '%breakglass.activate%'`) both stay true. The `step_ups_activation_summary` CHECK is false for the other three actions, as before. |
| `golden:history origin/main` (`ee6f27f`), `golden:history 96a5085` | intact: 453 vectors unchanged, 21 frozen bundles byte-identical, 0 newly frozen, 80 MCP tool versions unchanged |
| `typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` | pass (secrets: 3646 files) |
| `apps/server` integration `http-breakglass` + `http-stepup` + `http-auth` | 91 passed |
| `packages/control-store` integration; `packages/auth` unit and integration (incl. the new per-path and lock-order tests) | 119; 132 and 146 passed |

### 9.3 N-7 (P3, CONFIRMED) Owner removal deadlocks with an activation under the new order

- **Where:** `breakglass.lock_active_owner` (identity `FOR SHARE`, then owner bindings `FOR SHARE`)
  against the frozen `auth.role_binding_revision` trigger (bundle `access-control`): every
  `UPDATE auth.role_bindings` updates `auth.identities.authz_revision` in an `AFTER` trigger, so
  the removal locks binding → identity.
- **Evidence:** connection A takes the identity `FOR SHARE` (the first statement of
  `lock_active_owner`); connection B runs the removal update of the owner binding (it waits in the
  revision trigger for the identity); A then calls `lock_active_owner`. Result:
  `["A ok true", "B 40P01 deadlock detected"]`. In this run PostgreSQL aborted the **removal** and
  the activation got its locks. That is the worst case: the activation commits its grant and the
  owner removal of a suspected account fails at the same moment, so the owner has to apply it again.
  The removal's binding trigger then revokes the grant, so this is a delay, not a backdoor.
- **Fix:** the binding-change kinds (`binding_delete`, and creation and update when the role is
  `owner`) lock the identity `FOR UPDATE` before they touch the binding, which completes the single
  order the round-5 commit describes; and a lock-order test for owner removal next to the erase test.

## 10. Round 6 (`dec3d4d..970b190`, 2026-12-06)

**Verdict: merge.** N-7 is fixed. I found no remaining lock cycle between an activation and any
path that writes a role binding.

| Item | Result |
|---|---|
| The fix | `lockIdentityFirst` in `packages/auth/src/access/operations.ts` locks the identity `FOR UPDATE` before `access.role_binding.create` inserts and before `access.role_binding.delete` revokes (for the delete it resolves the binding's identity in the same statement). This completes the order identity → owner bindings → epoch → sessions and grants. |
| Every binding-write path | In this tree: create (`operations.ts`, lock first), delete, i.e. owner removal through the access apply path (lock first), erase (`end_for_identity` locks the identity first). The only other write is the bootstrap function of the frozen `access-control` bundle, which updates the identity before it inserts the first owner binding. That is identity first, and no activation can exist before the first owner. No other `INSERT`/`UPDATE auth.role_bindings` in `packages/*/src`, `apps/*/src` or `tooling`. |
| The test fails on the old order | With only the delete's `lockIdentityFirst` reverted: `N-7` fails (`expected 'failed' to be 'succeeded'`: the removal is the transaction PostgreSQL aborts), 49 others pass. Restored: 50 of 50. |
| ACC (`feat/maturation-access-lifecycle`, `b0a9799`, not merged) | Its expiry sweep (`packages/auth/src/access/expiry.ts`) locks lapsed bindings `FOR UPDATE SKIP LOCKED` and revokes them, so the revision trigger then updates the identity: binding → identity. No cycle with an activation, because that branch's `role_bindings_owner_never_expires` CHECK keeps owner bindings out of the sweep, and the activation waits on owner bindings only. When ACC is merged, its own copies of the create, delete and erase paths (written before this fix) must keep `lockIdentityFirst` and `end_for_identity`. Any new binding-write path ACC adds for owners (e.g. an expiry extension or role change) must lock the identity first. Check this in the integration review. |
| Checks on `970b190` | `http-breakglass` 50 passed; `packages/auth` integration 146 passed; `typecheck`, `check`, `secrets` pass; `golden:history origin/main`: 21 frozen bundles byte-identical, nothing newly frozen |

## 11. Round 7 (`694e65c..a30d909`: `6bafb89`, `a30d909`; 2026-12-06)

Break-glass v2 is on main (#89, #93). This round covers BG's two follow-up commits: N3 (a late
approval refused), N6 (labels), N11 (agent remediation), N12 (review pending while work is open),
and the re-versioned MCP plan tools. Same method: code reading and the suites run myself.

### 11.1 Verdict

**Merge.** No P0, P1 or P2. Two P3 notes (§11.3).

### 11.2 Checked

| Focus | Result |
|---|---|
| **(1) the `used_up` exception** | It cannot get a second plan approved. An operation exists only after an acceptance, and an acceptance of a plan that overrides rules counts one use in the same transaction (`countBreakGlassUse`, `uses < max_uses` on the database clock). So every operation awaiting approval under a grant already holds its own use. A second plan under a one-use grant is refused at acceptance and has no operation to approve. A batch of two plans needs two operations, hence two counted uses. A resume or rollback plan is a new plan: `planGrant` refuses a used-up grant, and its acceptance counts a use. `approvable` is not tied to `breakglass.uses.operation_id`, but by the above it does not need to be. If a plan carries a grant without overriding a rule, no use is counted and nothing is overridden. |
| **(2) revocation racing the approval** | The check (`grantEndedFor`, `breakGlassGrantEnded` incl. `HOLDER_ACTIVE`, database clock) is a plain read in the approval transaction, not a lock. A revocation that commits between the check and the approval lets the approval commit; the revocation's `stopWorkUnderGrant` skips an operation row the approval holds (`SKIP LOCKED`). The operation then reaches dispatch, and the dispatch admission refuses it (`BREAK_GLASS_GRANT_ENDED`); the lifecycle sweep (F-9) stops what is left. Nothing runs. The approval path takes no identity, binding or grant lock, so the identity-first order is untouched and no new cycle exists. |
| **(3) the refusal audit** | `#auditDenial` (the existing `authz.denied` mechanism) writes in its own transaction in the background: best effort by design, a failure goes to `onBackgroundError`, and the refusal stands. It runs after the approver's authorization (no grant-state oracle for the unauthorized). It records the action, the reason `break_glass_grant_ended`, the client and the plan subject; the grant id and state go only into the answer to an authorized approver. No reason, note or identity data. |
| **(4) labels** | `human #n` / `service #n` from `auth.identities.kind` and `label_number`, the attributed-audit rule (#87), via `LABEL` in SQL and `personLabel`, which validates the format. Shown only where the identity id was already shown: grant records and timeline (owners and admins), notification subjects (their recipients), the holder's own list. Labels are nullable and optional in the contracts, so old notification rows without a label parse. An erased identity keeps its pseudonymous number, as in the audit. |
| **(5) `WORK_OPEN` bound** | The open states are bounded. `awaiting_approval` under an expired or revoked grant is canceled by the lifecycle (`stopWorkUnderGrant`), at the latest when the grant's time box ends (≤ 2 h). `queued`, `running` and `verifying` end by execution. `needs_reconciliation` is a transient driver state that reconciles to `verifying`, `failed` or `needs_attention`. `needs_attention` (the stuck state) is **not** in `WORK_OPEN`, so a stuck operation does not keep the review pending. |
| **(6) MCP versions** | `mcp-tool-versions.json` only appends `migration_plan` v3, `migration_resume_plan` v2, `migration_rollback_plan` v3, `plan_get` v3, `plan_withdraw` v3; the earlier digests are unchanged. `golden:history origin/main` (`694e65c`): 91 versions unchanged, 5 newly pinned, 453 vectors unchanged, 21 frozen bundles byte-identical. |
| Checks on `a30d909` | `typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` pass. **Whole `apps/server` integration: 39 files, 536 passed**; `apps/server` unit 239; registry 19 + 64; auth 137 + 161; operations 17 + 63; control-store 28 + 119 (unit + integration). |

### 11.3 P3 notes

- **R7-1 (P3) The late-approval refusal is a read, not a lock.** A revocation can commit between the
  check and the approval (§11.2 (2)). It is safe, because the dispatch admission refuses, but the
  approver is told "approved" for an operation that will then fail with
  `BREAK_GLASS_GRANT_ENDED`. Taking the grant row `FOR SHARE` in the approval transaction (the
  revocation locks it `FOR UPDATE` first) would make the answer truthful.
- **R7-2 (P3) The denial audit is best effort.** This is the pre-existing `authz.denied` design
  (a background transaction that never fails the request), now also used for
  `break_glass_grant_ended`. A refused late approval is therefore not guaranteed to appear in the
  audit if the store is degraded at that instant. It is acceptable for a refusal (nothing
  happened), but say so in the operations-engine text that calls it audited.

## 12. Round 8 (`a30d909..86cc914`, 2026-12-06)

**Verdict: merge.** R7-1 is fixed (the approval holds its grant row `FOR SHARE` before the
ended read; BG's test serializes an approval and a revocation on the row). R7-2 is documented.
The new grant-row order holds on every request path I traced. One residual cycle in the lifecycle
worker (R8-1, P3, fails closed).

| Item | Result |
|---|---|
| Approval (`grantEndedFor`) | grant `FOR SHARE` → ended read (new statement, so it sees a revocation that committed while it waited) → approval and operation rows → audit chain |
| Single revoke | grant `FOR UPDATE` first → `stopWorkUnderGrant` (plans and operations `SKIP LOCKED`, never waits) → audit |
| Revoke-all | all open grants `FOR UPDATE` in grant-id order before any work is stopped or audit written |
| Acceptance under a grant | grant `FOR UPDATE` right after the fresh-proof check, before `acceptPlan` writes the operation and the audit chain; the use is counted under that lock |
| Batch approval | the grants of all named plans `FOR SHARE` in id order up front; the ended check per plan after its authorization. The up-front step reads plans of operation ids the caller may not decide but returns nothing about them (only lock waits are observable). It can hold share locks on grants of foreign plans for the length of one batch transaction, which delays a revocation of those grants by at most that long. Acceptable. |
| Identity paths (disable, erase, recoveries, sign-out everywhere, owner removal) | identity → (bindings, epoch) → grant via the revocation trigger → audit after; no audit is written before the trigger in any of them (binding create appends audit for lapsed **non-owner** bindings first, but touches no grant row: owner bindings never expire and the revoke trigger acts on owner bindings only) |
| Activation | identity → bindings → epoch → credential → new grant rows (inserts) → audit; no existing grant row locked |
| Review | grant row `UPDATE` → audit |
| Dispatch admission, notification outbox | plain reads; no grant locks |
| Statement timeout | lock waits are bounded by the 30 s statement timeout (`control_store_timeout`); a detected deadlock is `control_store_serialization_failure`; both roll the whole transaction back |
| Suites on `86cc914` | `typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` pass; **whole `apps/server` integration 39 files, 537 passed** (incl. the new R7-1 test); `apps/server` unit 239; registry 19 + 64; auth 137 + 161; operations 17 + 63; control-store 28 + 119; `golden:history origin/main`: 21 frozen bundles byte-identical |

### R8-1 (P3, lock cycle CONFIRMED in isolation, trigger PLAUSIBLE) The lifecycle worker can deadlock with an acceptance or revoke-all

`runBreakGlassLifecycle` steps 1 (expiry) and 2 (system revocations) process up to 100 grants in
**one** transaction. Per grant they insert into `breakglass.events` and then append audit, so from
the second grant on the worker **holds the audit chain** (a transaction-level advisory lock) and
then inserts an event whose foreign key takes `FOR KEY SHARE` on the next grant row. `KEY SHARE`
conflicts with `FOR UPDATE`. An acceptance (which now locks its grant `FOR UPDATE` before it writes
the audit chain) or a revoke-all on that grant closes the cycle: grant → chain against chain →
grant.

Reproduced with the two lock steps alone: A holds a grant `FOR UPDATE` and then asks for the chain
lock; B holds the chain lock and inserts a `breakglass.events` row for that grant. Result:
`["A ok", "B 40P01"]`.

In practice it needs a competitor on a grant the worker is processing, i.e. one that has just
expired or was revoked by a trigger. Examples: an acceptance under it (the grant is locked before
its end is judged) or a revoke-all at the expiry boundary. It fails closed: one side rolls back,
the worker retries on its next run, and the acceptance answers `CONTROL_PLANE_DEGRADED`.

**Fix:** lock the batch's grant rows `FOR UPDATE` in id order at the start of each lifecycle step
(as revoke-all does), or process each grant in its own transaction.

## 13. Round 9 (`86cc914..68b45bd`, 2026-12-06)

**Verdict: merge.** R8-1 is fixed for grant rows. A residual of the same pattern on identity rows
remains (R9-1, P3, fails closed).

| Item | Result |
|---|---|
| `breakglass.hold_grants(text[])` (new bundle `01M96G9ST4PVC4CPVXT2PFJSH8_breakglass-worker-grant-hold`) | `SECURITY DEFINER`, `SET search_path = ''`, owner `exdb_migrate`, everything schema-qualified. It locks only rows of `breakglass.grants` whose id is in the argument, in id order, `FOR KEY SHARE` (the weakest row lock: it conflicts only with `FOR UPDATE`, key updates and deletes; a revocation's `UPDATE … revoked_at` and an approval's `FOR SHARE` are not blocked). It returns only the number of rows held, and the worker already has `SELECT` on the table, so nothing leaks. An unknown id is ignored. `EXECUTE` is revoked from `PUBLIC` and granted to `exdb_worker` only, which `verify.sql` checks (not serve, gateway or public; definer, owner and search path checked too). Abuse is bounded: the worker could already take the same lock through any foreign-key insert, and a waiter is cut off by the 30 s statement timeout. |
| Additivity and `dependsOn` | One new function, no change to an earlier bundle; it depends on `notification-outbox` (`01M93WN1ZZDNKQ52TNYJ73X5JG`), the end of the break-glass chain. The bundle graph already has several heads (e.g. `bundle-discards`), so this is coherent. Whichever of this bundle and APR's lands second re-chains if the runner requires it. `golden:history` (against `53eceba`): 21 frozen bundles byte-identical, nothing newly frozen. |
| Lifecycle steps | expiry, system revocations, reviews (due and overdue as one union), escalation (grants of all due activations collected first) and the F-9 sweep each call `hold_grants` with every grant they will touch before the first event insert, plan or operation lock or audit write. Each step is its own transaction. |
| Suites on `68b45bd` | `typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` pass. **Whole `apps/server` integration 39 files, 538 passed** (incl. the new R8-1 test); `apps/server` unit 239; registry 19 + 64; auth 137 + 161; operations 17 + 63; control-store 28 + 119. |

### R9-1 (P3, lock cycle CONFIRMED in isolation, trigger PLAUSIBLE) The same pattern on identity rows

After a transaction has appended audit, it often inserts in-product notifications. The foreign key
`notify.notifications.recipient_identity_id` takes `FOR KEY SHARE` on each recipient's
`auth.identities` row, i.e. **audit chain → identity**. The identity-first paths take the opposite
order: they lock the identity `FOR UPDATE` and then write audit (sign out everywhere,
`end_for_identity` in every recovery and erase, `lockIdentityFirst` in a binding create or delete).
Plain `UPDATE`s of an identity, such as disable, are `NO KEY UPDATE` and do not conflict.

Reproduced with the two lock steps alone: A locks an admin's identity `FOR UPDATE` and then asks
for the chain; B holds the chain and inserts a notification for that admin. Result:
`["A ok", "B 40P01"]`.

Paths that write audit and then notifications in the same transaction:
- the worker's system-revocation, review-overdue and escalation steps (audit, then `tell`, for
  each grant after the first);
- `announceAbandoned` (per delivery);
- serve's `#revokeOne` (audit, then the owners' and admins' notifications) and revoke-all;
- an activation on several targets (the second target's notifications come after the first
  target's audit).

The competitor is an owner or admin recipient who signs out everywhere, recovers, or whose binding
changes at that moment. It fails closed: one side rolls back and is retried, by the worker on its
next run or by the caller after `CONTROL_PLANE_DEGRADED`.

**Fix:** in those transactions take the recipients' identity rows `FOR KEY SHARE` in id order
before the first audit append (identity first, as everywhere else), or write all notifications
before any audit event. A test like BG's R8-1 test, with a recipient's sign-out everywhere,
would pin it.

## 14. Round 10 (`68b45bd..2ea1f14`, 2026-12-06)

**Verdict: merge.** R9-1 is fixed, and the class sweep is complete for the writers that matter. No new finding. One P3 note.

| Focus | Result |
|---|---|
| **(1) `breakglass.hold_rows(identities, grants)` granted to serve** | `SECURITY DEFINER`, `search_path = ''`, owner `exdb_migrate`, schema-qualified; it takes only `FOR KEY SHARE` (identities, then grants, each in id order), on rows named in its arguments, and returns a count. It has no update mode. The `'update'` mode of `holdRows` is a plain `SELECT … FOR UPDATE` run as serve, a lock serve could already take (it updates `breakglass.grants`). Only single revoke (after authorization, on the grant it revokes) and revoke-all (an authorized owner or admin, on the open grants it revokes) use it. Serve calls `hold_rows` only with ids computed from the database (the caller, the holder, owners and admins, the grants of a plan or step), never with a client-supplied array; KEY SHARE is a lock serve already takes through any foreign-key insert. A hold delays an owner's or admin's sign-out everywhere, recovery or binding change by at most the holding transaction, cut off by the 30 s statement timeout. The arrays are not capped in SQL, but their size is that of the owner/admin set plus at most one batch of grants. Acceptable. |
| **(2) completeness** | Writers that reference identities or grants after an audit event go through `recordInProduct`, `queueExternal`, `recordBreakGlassEvent` or `revokeBreakGlassGrant`, which throw `InvariantError` unless the referenced rows are in the `RowHold`. The other foreign-key writers are safe by order (checked one by one): `notify.acknowledgements` is inserted before its audit event; the channel-change delivery and `notify.channels` reference only channel and own-operation rows (nothing locks channels for update); `breakglass.grants`, `activations` and `grant_activation` in an activation reference the activator (already held `FOR SHARE` by `lock_active_owner`) and `registry.targets` (no path locks targets for update); `breakglass.uses` is written under the acceptance's grant lock; sign-out everywhere's revocation insert runs under its identity lock; `activation_proofs` is written in a transaction with no audit event; the DB triggers (`revoke_for_identity`, `end_for_identity`) run inside identity-first transactions. The `InvariantError` check is a convention in the four TypeScript writers: a raw SQL insert elsewhere bypasses it (P3 note below). |
| **(3) the bundle** | `01M96G9ST4PVC4CPVXT2PFJSH8_breakglass-row-holds` is not on `origin/main`, so generalizing it in place is allowed. It adds one function, is additive, and depends on `notification-outbox`. `verify.sql` checks `EXECUTE` (serve and worker yes, gateway and public no), definer, the empty search path and the owner. `golden:history` (`53eceba`): 21 frozen bundles byte-identical, nothing newly frozen. |
| **(4) suites on `2ea1f14`** | `typecheck`, `check`, `boundaries`, `golden:check`, `verify:generated`, `secrets` pass. **Whole `apps/server` integration 39 files, 539 passed** (incl. the new R9-1 test); `apps/server` unit 239; registry 19 + 64; auth 137 + 161; operations 17 + 63; control-store 28 + 119. |

**P3 note (R10-1).** The `RowHold` rule is enforced only inside the four writers. A future raw
`INSERT` into a table that references `auth.identities` or `breakglass.grants`, written after an
audit event, would not be caught. A repository check (like `boundaries`) that allows such inserts
only in the listed modules would make the lock-order rule mechanical.

## 15. Round 11 (`2ea1f14..dbf9910`, 2026-12-06)

**Verdict: merge.** R10-1 is done. The three new holds keep the order; six of the seven allowlist
reasons are accurate as written; the check is a useful guard with known heuristic limits (P3 notes).

| Item | Result |
|---|---|
| New holds | `recordBreakGlassActivation` requires the activator's identity, which is held (key share of the recipients after `lock_active_owner` locked the activator for share, all before any audit event). `recordBreakGlassGrant` requires the holder's identity and adopts its own new grant row, which no other transaction can see before commit. `reviewBreakGlassGrant` holds the reviewer's identity before it updates the grant row (`reviewed_by` references the reviewer), then writes audit. Order identity → grant → audit in all three. |
| Allowlist (7) | (1) `revokeOtherSessions`: true, the identity is locked `FOR UPDATE` first and the revocations are written before the audit event. (2) `#boundReauth` proofs: true, own transaction, no audit. **(3) `acknowledgeNotification`: the reason is wrong.** The transaction does write an audit event (`notification.acknowledged`, appended right after the insert in `BreakGlassUseCases.acknowledge`). It is safe only because the insert precedes that event; correct the reason. (4) `countBreakGlassUse`: true, the acceptance locks the grant `FOR UPDATE` first; the plan and operation rows are its own. (5) `revoke_for_identity`: true for every caller (`end_for_identity`, and the identity, session and binding triggers, whose transactions lock the person first and write audit after). (6) `bump_signout_epoch`: true (also called by the session trigger, inside the same identity-first transactions). (7) `lock_active_owner`: true, the identity is locked a statement earlier. |
| Bypass beyond fragment-assembled SQL (probed with `guardedWrites`) | **Not detected:** quoted or spaced table names (`"notify"."notifications"`, `notify . notifications`). **Falsely held:** a `hold.require…` call for a different id passes; a module-level SQL constant placed after a function that calls `require` is attributed to that function. An arrow-function writer with no earlier `require` in the file is reported as `<top>` and fails (fail-closed). **Out of scope by design:** only `breakglass.*`, `notify.*` and tables referencing `breakglass.grants` are guarded; writes in other schemas that reference `auth.identities` after an audit event (e.g. approvals, role bindings) follow the same lock-order rule but are not checked. |
| Checks on `dbf9910` | `bun run boundaries` (incl. the row-holds check), `typecheck`, `check` pass; `tooling/test/row-holds.test.ts` 8 passed; **whole `apps/server` integration 39 files, 539 passed**; registry integration 64 passed; `golden:history origin/main` intact (21 frozen bundles byte-identical) |

P3 notes: fix allowlist reason (3); match quoted and spaced identifiers; resolve SQL constants to
their use site (or forbid guarded writes outside a function); consider widening the guarded set to
every table with a foreign key to `auth.identities`, or document the scope next to the lock-order
table in `operations-engine.md` §8.
