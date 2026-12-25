# Identity and authentication

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; client kinds and the meaning of "agent" (§11) added on 2026-10-13 for Wave 7, G7 not yet accepted ([G7 record](../14-roadmap/gates/7.md)) |
| Applies to | Wave 3A (humans, sessions, re-authentication), Wave 3B (service accounts, API keys) |
| Read before | [`authorization.md`](./authorization.md), [`../05-mcp/oauth.md`](../05-mcp/oauth.md) |
| Decision | [ADR-0016](../01-architecture/adr/0016-identity-federation.md) |

## 1. Model

**[DECIDED]** ExponetDB has its own identity system. It does not depend on REOSA's
authentication (C-2) and does not offer authentication to anyone else's
applications (C-3).

| Entity | Purpose |
|---|---|
| `identity` (`idn_`) | a person (`kind = human`) or a service account (`kind = service`); states `invited`, `active`, `disabled`, `erased` |
| `identity_provider` | `local` (ExponetDB credentials) or an external OIDC provider (future `auth.exponet.cloud`) |
| `external_subject` | `(provider, issuer, sub)` → identity; a human may have both local credentials and external subjects |
| `identity_credential` | local credentials: WebAuthn passkeys, password hash, TOTP secret (encrypted), recovery codes (hashed) |
| `web_session` (`ses_`) | browser session |
| `oauth_grant`, tokens | delegated access for clients ([`../05-mcp/oauth.md`](../05-mcp/oauth.md)) |
| `api_key` (`key_`) | long-lived secret for service accounts |
| `reauth_event` | recorded proof of presence for step-up |
| `identity_profile` | (Wave 8, §12) a person's own display name and profile picture |

There is **no self-signup**. Identities are created by an admin (or by bootstrap
for the first owner) and invited by a one-time link.

## 2. Human authentication (local, V1)

**[DECIDED]**

- **Passkeys (WebAuthn)** are the primary factor, with user verification
  required. At least two passkeys are recommended per person.
- **Password + TOTP** as a fallback method: passwords hashed with Argon2id
  (memory ≥ 64 MiB, iterations ≥ 3, parallelism 1, per-hash salt); minimum length
  14; checked against a breached-password list (k-anonymity range queries are not
  used, to keep ExponetDB free of third-party calls; a bundled top-N list is used
  instead). TOTP (RFC 6238, SHA-1/6 digits for authenticator compatibility) is
  **mandatory** with passwords.
- **Recovery codes**: 10 single-use codes, hashed; using one forces enrolling a
  new factor.
- No SMS, no e-mail one-time codes as factors (e-mail is used only for
  invitations and security notifications).
- Login rate limiting per identity and per IP hash; progressive delays; lockout
  after repeated failures with owner notification; all failures audited in
  aggregated form.

**[OBSERVED]** REOSA protects its admin console with TOTP and a 30-minute idle
lock, and treats MFA recovery as an out-of-band break-glass flow
(`REOSA/apps/admin/src/lib/operations/catalog/mfa-emergency.ts`). ExponetDB
adopts the idea of an out-of-band recovery for the last owner (§6).

## 3. Web sessions

**[DECIDED]**

- `__Host-exdb_session` cookie: `Secure`, `HttpOnly`, `SameSite=Strict`, path
  `/`; opaque 256-bit id, stored hashed; idle timeout 30 minutes, absolute
  lifetime 12 hours.
- CSRF protection as in [`../06-rest-api/architecture.md` §6](../06-rest-api/architecture.md#6-web-app-sessions-and-csrf).
- Sessions are bound to a coarse device fingerprint (user agent family) and
  their secrets rotate on re-authentication and at the end of a recovery.
  **[DECIDED]** (Wave 3A) A role change does not rotate the cookie:
  privileges are never stored in a session, every request evaluates the
  live role bindings, so a removed binding has effect on the next request
  ("stale privileges are invalidated immediately"), and a session token is
  never attacker-chosen (no fixation). Rotating on someone else's role
  change would break that person's requests in flight for no gain.
- Active sessions are listed per identity and can be revoked; revoking a session
  does not revoke OAuth grants (they are listed separately).

## 4. Re-authentication (step-up)

**[DECIDED]** A **reauth event** is a fresh passkey assertion (user verification)
or TOTP code entered in the Web App or CLI. Required within:

| Action | Window |
|---|---|
| Approving a prod-tier plan | 5 min |
| Applying `critical` plans | 5 min |
| Activating break-glass | 2 min |
| Granting `:prod` write scopes to an OAuth client | 5 min |
| Creating API keys, enrollment tokens, role bindings | 5 min |
| Viewing raw statements (`diagnostics.read_sensitive`; **[OBSERVED]** Wave 8 `statement.raw.get`, `reauthWithinSeconds: 900`) | 15 min |

MCP clients cannot perform re-authentication; actions that require it must be
completed by the human in the Web App (approval URL pattern: the
`approvalUrl` `<public origin>/approvals#operation=op_…`,
[ADR-0029](../01-architecture/adr/0029-approval-link-from-mcp.md)).

## 5. Service accounts

**[DECIDED]**

- `kind = service`; owned by a human identity (responsible person); no
  interactive login, no passkeys.
- Authenticate with:
  - **OAuth `client_credentials` with `private_key_jwt`** (RFC 7523): the
    service account's OAuth client registers a public key (JWKS); preferred for CI
    and backends;
  - or an **API key** (`exak_` + 256-bit random): stored as a hash, shown once at
    creation, scoped (scopes + target restrictions + tier), with mandatory expiry
    (default 90 days, maximum 365) and last-used tracking. Leaked-key detection is
    supported by the prefix.
- Service accounts never receive `:prod` *write* scopes by default; granting them
  requires an admin with re-authentication and is listed as a standing finding
  ("service account with production write access").
- Service accounts cannot approve plans, activate break-glass or execute
  `critical` operations (restore).

**[DECIDED]** (Wave 3B, `packages/auth/src/oauth/service-accounts.ts`,
`assertion.ts`.) How it is implemented:

- **Creation** (`service_account.create`, inline, re-authentication): an
  `active` service identity with a display name, a responsible person (an
  active human, by default the creator) and no e-mail, factor, session,
  link or role. The Control Store refuses a session, a factor or a link for
  a service identity, and the `owner` role for it; other roles come through
  the access plans like everyone's.
- **OAuth client** (`service_account.client.register`): one per service
  account, `pre_registered`, kind `ci`, `private_key_jwt`, grant type
  `client_credentials` only, inline public keys (1 to 4, unique `kid`; EC
  P-256/P-384, Ed25519, RSA of at least 2048 bits; private members and
  symmetric keys refused by shape; no `jwks_uri`). Key replacement
  (`service_account.client.keys.replace`) approves the new fingerprint in
  the same change, so a rotation (add the new key, then remove the old)
  never ends the grant.
- **Client assertions** are verified with `jose`: the header names a
  registered `kid` and an allowed algorithm that fits the key (`ES256`,
  `ES384`, `EdDSA`, `PS256`, `RS256`; never `none` or HMAC); `iss` = `sub` =
  the client id; `aud` is exactly the issuer as a single string
  (**[DECIDED]** following draft-ietf-oauth-rfc7523bis: neither the token
  endpoint URL nor an array, so an assertion made for another authorization
  server cannot be replayed here); `exp`, `iat` and `jti` are required; at
  most 5 minutes of lifetime and 5 minutes ahead, 60 seconds of skew; each
  `jti` is recorded (hashed) until the assertion expires, so a replay is
  refused. Attempts are rate-limited per client and caller address (60 per
  minute), counted before the request's transaction and even when refused;
  an endpoint that cannot use an assertion (device authorization) or a
  request refused before authentication (an API key at the revocation
  endpoint) refuses it before verification, so no verified `jti` stays
  unspent.
- **Machine grant** (`service_account.grant.create`, inline,
  re-authentication): one active per client (a new one replaces it), REST
  API only, scopes a `ci` client may hold and whose permissions the creator
  holds (non-escalation), tiered scopes within the tier restriction, at
  most 365 days (default 90); production write authority needs
  `acknowledgeProductionWrite: true`. `client_credentials` then issues a
  10-minute access token (no refresh token), optionally narrowed by `scope`.
- **API keys** (`api_key.create`, `api_key.revoke`, inline,
  re-authentication): the same authority rules; `exak_…` returned once,
  stored as a hash; label (generated when none is given: the account's
  name, the UTC day and the end of the key id; maturation F-14), mandatory
  expiry (at most 365 days); last use recorded at most every 5 minutes, the
  using client is not recorded (the view says so: `lastUse`); REST API only.
  A key's label and a service account's name are written into the
  append-only audit and an erasure does not reach them; the Web App asks for
  no personal data at both inputs (REV-ACC R-8).
- Neither a scope nor a key gives a permission: a service account with no
  role binding is refused everything, whatever its grant lists.
- Disabling or erasing the service identity ends its grants and API keys
  and disables its client in the same transaction (Control Store trigger).

**[DECIDED]** (2026-12-23, under the owner's delegation; ends a gap in which an
account went on without anybody answering for it.)
`packages/auth/src/access/responsibilities.ts`,
`packages/auth/src/oauth/responsible.ts`.

- **Somebody always answers for an active account.** The first responsible
  person is named at creation and that row never changes; every later one is
  an append-only row (account, former and new person, who changed it, when),
  and the view `oauth.current_responsibles` says who it is now.
- **Naming another person** (`service_account.responsible.change`,
  `POST /service-accounts/{identityId}/responsible`, inline,
  re-authentication): an active person, another one than now, who holds every
  permission of the account's live roles at a covering scope (the rule for
  giving a role). Anything else is `RESPONSIBLE_NOT_ELIGIBLE` with the reason.
  Roles, keys and grants of the account stay as they are.
- **What the responsible person holds later does not limit the account.** A
  person grants an account only what they hold at that moment (above); taking
  a role from the person afterwards does not take it from the account, and is
  never refused because of it. The account's own roles are reviewed and
  removed like everyone's.
- **An account is enabled only while somebody answers for it**: planning to
  enable one whose responsible person is no longer active is refused, and the
  worker checks again and holds that person while it enables the account.
- **The client's public keys have holders.** `oauth.client_key_holders`, filled
  by a trigger, names who registered each key; a rotation by somebody else
  leaves the first holder on record, and the same key under another `kid`, or
  on the client of another account, is the same key. Ending a person's keys removes them from the client and ends
  its access tokens; the other keys go on. A client left without a key is
  disabled, which ends its grant, and is active again when new keys are
  registered (`.../oauth-client/keys`). A key of a person who left is not
  registered again, on any client (`VALIDATION_FAILED`, naming the key), and a
  disabled client that carries one is not approved again: it gets new keys. A
  decision to keep a key holds only while the key is in use; a key an active
  client has may stay in a rotation. A grant is not created while the client
  carries a key of a person who left that nobody decided to keep. The client of
  a disabled account is approved after the account is enabled. Keys are
  compared by what the private key belongs to, and a key is registered in its
  one canonical spelling only (RFC 7518 §6). A rotation that takes a key out
  also ends the client's access tokens, since a token does not say which key it
  was issued to; the keys that stay fetch new ones. Until the Control Store has
  the bundle that records all this, an ended key can be registered again, and
  a client whose creator left gets no new grant.
- An installation may hold accounts, keys and grants of people who were
  disabled or erased before this rule. An update never switches them off,
  because a service may depend on them. They are listed in the access review
  ([authorization.md §3.3](./authorization.md#33-access-review)), counted on the
  start page and decided on the page of the person or the account. **Limit:**
  who registered which client key was not recorded before, so for those keys
  the person who registered the client and the last one who replaced its keys
  count as holders of all of them; somebody who replaced keys in between is
  found only in the audit log (`oauth.client_keys_replaced`).

## 6. Bootstrap and recovery of the first owner

- The first owner is created by a one-time bootstrap command executed inside the
  server container (`exponetdb bootstrap owner --email …`), which prints a setup
  link valid for 30 minutes ([`../12-operations/bootstrap.md`](../12-operations/bootstrap.md)).
- **Last-owner recovery** (lost all factors): an out-of-band flow modeled on
  REOSA's MFA emergency: an operator with shell access to the ExponetDB container
  runs a recovery command that issues a single-use recovery link; requires a
  written reason; ends all sessions and grants of that identity; notifies all
  owners; audited as `out_of_band_recovery_used`. **[DECIDED]** (Wave 3A) It is
  the command `exponetdb auth recover-owner --email … --reason-file …`; there
  is no environment-variable variant (a variable outlives the recovery and
  leaks into process listings). **[DECIDED]** (Wave 3B) The same
  transaction revokes every delegated grant of the identity
  (`out_of_band_recovery`), and the audit event counts them
  (`grantsRevoked`).

## 7. Identity lifecycle and erasure

- Disabling an identity revokes sessions, grants, tokens and API keys immediately.
- **[DECIDED]** (2026-12-23, under the owner's delegation) **A person's service
  accounts need a decision before the person goes.** An account and its keys act
  on their own, so ending the person does not end them. `POST
  /identities/{identityId}/disable` refuses with `RESPONSIBILITIES_OPEN`, and
  changes nothing, until the request says for each
  - active service account the person is responsible for: `end` it, or
    `transfer` it to a named person (§5);
  - live API key, machine grant or client key the person set up on an account
    that goes on, since they may have a copy of the secret: `end` it, or `keep`
    it on purpose. Client keys count with or without a grant: the next grant
    would work for that person too.

  The refusal counts all of them, not a page. `GET
  /identities/{identityId}/responsibilities` lists them. Everything happens in
  one transaction, and every change that decides who stands behind an account
  or gives one a credential follows the one before it (one lock,
  `ACCOUNTABILITY_LOCK`), so nothing arrives between the check and the
  disabling. More than 1,000 choices of one kind do not fit one request: name
  other people for the accounts to keep first, then use `endEverything`.
- **A stolen account is ended in one step**: `endEverything: true` disables the
  person and ends all of the above without a list, also what was kept on
  purpose before. It may be repeated.
- **For somebody who left already** the same request decides what they left
  behind (before this rule, or because an account was enabled since). A decision
  to keep something is recorded in `oauth.kept_credentials` and in the audit;
  a person who came back and leaves again is asked again.
- **Erasure** is refused while the person is responsible for an active account,
  or a key or grant they set up is live without a decision to keep it; both at
  planning and again when the worker executes it (`PLAN_STALE`). Disable the
  person first, or name another person.
- Taking a **role** from a person never waits for any of this.
- Erasure (data protection request): the identity row is pseudonymized (name,
  e-mail removed), credentials deleted, external subjects removed; audit events
  remain with the pseudonymous label ([`../02-control-plane/audit.md` §6](../02-control-plane/audit.md#6-personal-data)).
- Plans and operations keep the identity id; they never stored names.
- **[OBSERVED]** (Wave 8, owner decision S10; `packages/auth/src/access/operations.ts`,
  `packages/auth/test/access.int.test.ts`) erasure also deletes the person's
  profile (display name and picture, §12) in the same transaction, and its
  verification checks that none is left; the Control Store allows that delete
  only once the identity is `erased`.

## 8. Browser ceremonies (Wave 3A)

**[DECIDED]** (Wave 3A, `packages/contracts/src/auth/ceremonies.ts`.) The
first-party Web App authenticates through ceremony routes under `/auth`,
outside `/api/v1`: client kind `web` only, `POST` only, exact `Origin`,
`Cache-Control: no-store`, `Referrer-Policy: no-referrer`. Pre-session
ceremonies carry their state in a short-lived `__Host-exdb_ceremony` cookie
(`HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`); everything else uses the
session cookie and the CSRF token.

| Route | Purpose |
|---|---|
| `POST /auth/login/passkey/options` | start a passkey sign-in; discoverable credentials, so no account is named and nothing can be enumerated |
| `POST /auth/login/passkey` | finish it with user verification; a new session |
| `POST /auth/login/password` | first step of the fallback; the same answer for every e-mail address and password |
| `POST /auth/login/totp` | second step with a TOTP code; a new session |
| `POST /auth/login/recovery-code` | second step with a recovery code; a restricted session that may only set up new factors |
| `POST /auth/logout` | revoke the current session and clear its cookies |
| `POST /auth/reauth/passkey/options` | start a re-authentication with a passkey |
| `POST /auth/reauth/passkey` | finish it; the session secret and CSRF token rotate |
| `POST /auth/reauth/totp` | re-authenticate with a TOTP code; rotation as above |
| `POST /auth/enrollment/redeem` | redeem a one-time link (first owner, invitation, out-of-band recovery); the token comes from the URL fragment, in the body |
| `POST /auth/enrollment/passkey/options` | passkey registration options for the identity being enrolled |
| `POST /auth/enrollment/passkey` | register the passkey |
| `POST /auth/enrollment/password` | set the fallback password |
| `POST /auth/enrollment/totp/options` | a new TOTP secret, shown once |
| `POST /auth/enrollment/totp` | confirm it with a valid code |
| `POST /auth/enrollment/complete` | activate the identity once passkey, password and TOTP are set; the recovery codes are shown once; a new session |
| `POST /auth/passkeys/options` | registration options for an additional passkey |
| `POST /auth/passkeys` | register it |
| `POST /auth/passkeys/{factorId}/remove` | remove a passkey (never the last one) |
| `POST /auth/password` | set a new fallback password |
| `POST /auth/totp/options` | a new TOTP secret replacing the current one once confirmed |
| `POST /auth/totp` | confirm the replacement |
| `POST /auth/recovery-codes` | replace all recovery codes with ten new ones, shown once |

## 9. Wave 3A behavior

**[DECIDED]** (Wave 3A, `packages/auth`.) Everything below is enforced on
the server and, where the Control Store can, by its guards as well
([`control-database.md` §5b](../02-control-plane/control-database.md)).

**Sign-in.**

- Passkey sign-in uses discoverable credentials: the options name no
  account, so they reveal nothing. The assertion must carry user
  verification, the exact origin and RP id from configuration, a challenge
  of this ceremony (5 minutes, consumed by the first attempt, failed or
  not), and the user handle of the identity that owns the credential.
  `id` and `rawId` must equal the credential id inside the signed data. A
  counter that does not increase is refused; synchronized passkeys that
  always report 0 are accepted.
- The password step answers identically for an unknown address, a wrong
  password, an identity that is not active or has no TOTP, and a right
  password: the same body and a ceremony cookie. Only for a right password
  does the cookie name a stored ceremony; otherwise it is a decoy that is
  never stored. Argon2id work is the same (a dummy hash for unknown
  addresses) and runs outside any database transaction.
- Every failure of the second step (wrong or replayed code, decoy, expired
  ceremony, locked identity) is the same `AUTHENTICATION_FAILED`, so the
  second step is no oracle for the first; every answer of the second step
  also takes at least 250 ms, so the work behind a real ceremony is no
  timing oracle either. A TOTP code is accepted once
  (the step is stored and only grows, also in the database guard).
- Rate limits count failures per bucket in a 15-minute window, stored as
  HMAC values under the installation's rate-limit key (no address is
  stored):

  | Bucket | Delay from | Lock at | Lock |
  |---|---|---|---|
  | account address as typed (`acct`, exists or not) | 3rd failure (1, 2, 4 … s, max 30 s) | 10 | 15 min |
  | client address (`ip`) | 20th failure | 100 | 15 min |
  | identity (`idn`: second step, re-authentication, enrollment TOTP) | 3rd failure | 10 | 15 min |

  The password step locks its buckets' rows and counts the attempt as a
  failure **before** the password is checked, right or wrong, so concurrent guesses take turns and a burst cannot pass the check
  before the first failure is recorded. **[DECIDED]** (2026-12-24) Only the
  finished sign-in gives the attempt back: the account bucket is cleared, the
  client bucket loses this one attempt. The limit is therefore the same for
  a right and a wrong password; whoever starts the second step several times
  without finishing it waits like after a wrong password.
  A blocked bucket answers `RATE_LIMITED` with `Retry-After` before any
  credential is checked, except the identity bucket at the second step,
  which fails like a wrong code. A lock of an identity's bucket notifies
  the person and every other active owner (§2). Failures are audited in aggregate (`auth.login.failures`,
  `auth.reauth.failures`, `auth.enrollment.failures`, `access.person_lookup.failures`
  for addresses without an account when a role is given,
  [authorization.md §3.4](./authorization.md#34-roles-given-in-one-product-or-project)): at 5, at every
  doubling and at the lock, with the bucket kind and count, never the
  address. A successful sign-in clears the account and identity buckets.
- The client address is the TCP peer, or the address reported by a
  configured trusted proxy (`EXPONETDB_TRUSTED_PROXIES`); `X-Forwarded-For`
  from any other peer is ignored.

**Cookies of an ended session.** Only signing out and revoking the current
session clear the session cookies. A refusal (`SESSION_EXPIRED`) never does:
it can arrive after the person has signed in again in the same browser, and
would then remove the cookies of the new session. The cookies of an ended
session open nothing; the next sign-in replaces them.

**Recovery codes.** Ten codes of 80 bits, shown once, stored as hashes bound
to their set. Using one opens a `recovery` session (the code is its proof),
marks the identity `recovery_required`, ends every other session and
notifies the person. A recovery session may only read its own data, sign
out, re-authenticate and set up factors; it ends when the person has
registered a new passkey and confirmed a new authenticator in it: the
session becomes a full one with new secrets and every other session ends.
A recovery-code proof never counts as re-authentication for anything else.

**Enrollment** through a one-time link (first owner, invitation,
out-of-band recovery): redeeming consumes the link at once and opens a
30-minute ceremony. Passkey (user verification), password and a confirmed
TOTP stay `pending` until completion activates them together and shows ten
recovery codes once. A first owner becomes owner only through the Control
Store function that re-checks every precondition under the owner lock; an
invited person gets no role. Redeeming a recovery link ends every session
of the identity and deletes all its old factors.

**An invitation and roles** **[OBSERVED]**. A role may be bound before the
person has set themselves up. An invitation link works only while whoever
issued it holds every permission of the roles the person has by then, each at
a scope covering that role. This is asked when the link is redeemed and at
every step up to completion, with the identity locked, so a role that is being
written at that moment counts. Otherwise the answer is `LINK_INVALID`, and
somebody who holds those permissions issues a new link; anybody else gets
`PERMISSION_DENIED` for it. An invitation of a person without a role is not
affected. The plan of a role is bound to whether the person had set themselves
up when it was planned: if that changed before the role is written, the plan is
stale (`PLAN_STALE`) and the role is planned again.

**First-owner bootstrap.** `exponetdb bootstrap owner --email …` issues the
setup link (30 minutes). While a first owner is pending, a new link needs
`--reissue`; the old link stops working, and a corrected address replaces
the pending identity's address (there is never a second first-owner
identity). Once an owner exists the command refuses.

**Out-of-band recovery.** `exponetdb auth recover-owner --email …
--reason-file …` works only for the last active owner (another owner uses
the administrative flow), requires a written reason of 20 to 1000
characters, ends every session at once, issues a 30-minute recovery link,
notifies the owners and writes `auth.out_of_band_recovery_used` with the
reason and the actor `system:maintenance`.

**Notifications.** The Control Store records the kind, the recipient and a
truthful status (`unavailable` without a channel, `sent` or `failed` after
a delivery attempt), never content, links or addresses. Wave 3A ships no
e-mail channel: invitations report `not_configured` and the inviting
person passes the link on.

**Keys.** The audit pseudonym key and the rate-limit key are separate
256-bit secrets of the `auth` consumer, created on first use under a lock.

**Residual risks** (also in the [threat model](./threat-model.md)): the
ciphertext of a replaced, deleted or erased identity's TOTP secret stays in
the append-only secrets store of Wave 2 (its subject is the factor id,
which is no longer linked to anyone; removing it would change the accepted
secrets-store design and is an owner decision). Asking for TOTP options
again shows the open, unconfirmed secret again instead of storing another,
so stored secrets grow only with confirmed setups; serve
holds the auth consumer's keys, so a fully compromised serve process can
act as any signed-in person (C-31 audit still records what it does).


## 10. Delegation ceremonies (Wave 3B)

**[DECIDED]** (Wave 3B, `packages/contracts/src/auth/ceremonies.ts`.) Consent
and device verification are Web App ceremonies like those of §8: client kind
`web`, `POST` only, exact `Origin`, the session cookie and the CSRF token,
`Cache-Control: no-store`. The authorization request itself is the OAuth
protocol endpoint `GET /oauth/authorize` ([`../05-mcp/oauth.md`](../05-mcp/oauth.md));
it stores the validated request on the server and sends the browser to the
consent page with an opaque handle in the URL fragment and a binding cookie
`__Host-exdb_oauth` (`HttpOnly`, `Secure`, `SameSite=Strict`), so only the
browser that started a request can decide it.

| Route | Purpose |
|---|---|
| `POST /auth/oauth/consent/view` | what a pending authorization request asks for: the client (registration, trust, redirect host, lookalike warning), the resource, each scope with whether the person may delegate it now (live role bindings), the default restrictions and lifetime |
| `POST /auth/oauth/consent` | allow (with the chosen scopes, tiers and lifetime) or deny; the server re-checks everything and answers with the client redirect (`code`, `state`, `iss`, or `error=access_denied`) |
| `POST /auth/oauth/device/view` | what a device authorization of the first-party CLI asks for, found by the user code the device shows |
| `POST /auth/oauth/device` | allow or deny it; the device receives its tokens when it polls next. A device authorization never carries a scope that needs explicit consent (production, human-only), so this page never offers one (G3B final hardening) |

## 11. Client kinds and "agent" (Wave 7)

**[OBSERVED]** (2026-10-13; `packages/contracts/src/scopes.ts`,
`packages/application/src/queries.ts`, `packages/policy/src/catalog/data.ts`,
`packages/policy/src/catalog/migrations.ts`; G7 not yet accepted)

- **Client kinds of the authorization model** (`CLIENT_KINDS`): `web` (a Web
  App session), `cli` (the first-party CLI with a person's session), `mcp` (an
  MCP client acting for a person through an OAuth grant) and `ci` (a service
  account's client or API key). The recorded client kind of audit events,
  plans and operations has six values and is explained in
  [`../00-product/glossary.md`](../00-product/glossary.md) ("Client kind") and
  [`../02-control-plane/audit.md` §1](../02-control-plane/audit.md#1-event-shape).
  An MCP client holds the audience `mcp` only: its token is no REST credential
  (`401` at `/api/v1`), and an `/api` token is no `/mcp` credential
  ([`../05-mcp/oauth.md`](../05-mcp/oauth.md)).
- **[DECIDED]** ([OD-13](../00-product/open-decisions.md), option (a),
  2026-10-12) **An agent is every caller that is not a person in the Web App
  or the first-party CLI**: an MCP client, a service account, an API key, CI.
  The test is the caller, never a header, a client name or the reasoning of
  the model. A person who signs in to the Web App or the CLI is not an agent;
  the same person's token in an MCP client is. The rule is implemented in
  `callerClassOf` (`queries.ts`: a person through `web` or `cli`, otherwise an
  agent) and in the `data.read` rule (`catalog/data.ts`), and it decides:
  the caps of a data read (500 rows for an agent, 5 000 for a person), no
  `EXPLAIN ANALYZE` for an agent, and `humans_only` on production targets by
  default. The production-migration approval rule
  (`migration.agent-production`) treats an MCP client and every non-person
  the same way. An agent can never approve a plan, activate break-glass or
  apply a `critical` plan (§5; `HUMAN_APPLY_REQUIRED`).
- **Grants.** A delegated grant records its last use: the minute and the class
  (`read`, `plan`, `apply`, `data`, `rest`), at most one write a minute, never
  an input to a decision (bundle `grant-last-use`;
  [`../02-control-plane/data-retention.md`](../02-control-plane/data-retention.md)).
- **[DECIDED]** (owner decision 2026-10-13, a Wave 7 follow-up) The policy
  fact `agent` of the `principal` provider (`packages/policy/src/facts.ts`)
  follows the same definition: `false` only for a person through `web` or
  `cli`, `true` for every other caller (before, it was `true` for `mcp`
  only; no rule decided on it, so no earlier decision was wrong). Tested in
  `packages/policy/test/engine.test.ts`.

## 12. Profile (Wave 8, owner decision S10)

**[DECIDED]** (owner decision S10 of 2026-10-13: a full account area like
Supabase's, with a display name and a profile picture) **[OBSERVED]**
(`packages/application/src/profiles.ts`, `packages/application/src/avatar-image.ts`,
bundle `01M4V7PRFXK2N9QB4ZH6WD3TME_identity-profiles`,
`apps/server/test/http-profile.int.test.ts`)

- **What it is.** One profile per person (`profiles.identity_profiles`): a
  **display name** the person chose and a **profile picture**, with a revision
  that grows by one with every change. It is the person's own record, not an
  access-control fact: nothing decides on it. It is separate from the
  identity's `displayName`, which an admin may give at invitation.
  **[PLANNED]** The Web App shows the profile's name first, then the
  invitation name, then the pseudonymous label.
- **Who changes it.** Only the person, in the Web App: `PUT /me/profile`,
  `PUT /me/avatar` and `DELETE /me/avatar` are self-service actions
  (`me.profile.update`, `me.avatar.set`, `me.avatar.delete`; session scope
  `api`; human; `web` only; not in a recovery session). **[DECIDED]** No
  re-authentication: §4 lists none for a profile, and a profile grants
  nothing. No route names another identity, and the Control Store enforces
  the same: `serve` holds no write right on the table and changes a row only
  through three security-definer functions, for an active person only, with
  the name changed at the revision it is based on (`409 CONFLICT` when stale).
- **The name** is untrusted text: one line of 1 to 64 characters, no
  control, line-separator, zero-width or bidirectional formatting character,
  no leading or trailing white space (the contract and a CHECK). It is shown
  as text and never interpreted.
- **The picture** is PNG, JPEG (baseline or progressive) or WebP, still, at
  most 256 KiB, 32 to 1024 pixels each way, checked by the server from its
  bytes (no image library, nothing decoded); SVG, GIF, animation, a type that
  does not match the bytes and data after the end of the image are refused
  ([`threat-model.md`](./threat-model.md), Wave 8). **[DECIDED]** It is
  stored **without its metadata** (personal data such as a camera's GPS
  position, author or capture time;
  [OD-8](../00-product/open-decisions.md#od-8-audit-retention-and-personal-data)):
  PNG keeps its critical chunks and the drawing-relevant ancillary ones
  (`tRNS`, `gAMA`, `cHRM`, `sRGB`, `iCCP`, `cICP`, `mDCV`, `cLLI`, `sBIT`,
  `bKGD`, `pHYs`) and drops every other (`eXIf`, `tEXt`, `iTXt`, `zTXt`,
  `tIME`, private chunks); JPEG keeps the image segments, a plain JFIF `APP0`
  without a thumbnail, the `APP2` ICC profile and the 12-byte Adobe `APP14`
  (its transform flag decides the colors) and drops every other `APP0` to
  `APP15` segment (Exif, XMP, IPTC, thumbnails, MPF images) and every `COM`;
  WebP drops `EXIF` and `XMP ` and clears their VP8X flags with a corrected
  RIFF size; bytes after the end of the image are dropped too. The stripped
  file passes the same structural check again. **[OBSERVED]**
  (`packages/application/src/avatar-image.ts`,
  `packages/application/test/avatar-image.test.ts`,
  `apps/server/test/http-profile.int.test.ts`) The stored bytes, their SHA-256,
  the audit's size and the served bytes are those of the stripped file. It is
  stored in the Control Store with that SHA-256 and served same-origin at
  `/api/v1/identities/{identityId}/avatar?v=<sha256>` with the stored media
  type, `nosniff`, `default-src 'none'; sandbox` and `Cache-Control: private,
  no-cache` with a strong `ETag`: a browser keeps the picture but asks again
  each time, so a person who loses `access.read` or a removed picture stops
  being shown at once, and an unchanged picture costs a `304` without the
  bytes (only after authorization). A remote picture (a URL) is never stored
  or shown.
- **Who sees it.** The person (`GET /me` carries `displayName`, `avatar` and
  `profileRevision`), and callers with `access.read` (the identity reads carry
  `profileDisplayName` and `avatar`; the picture route answers them). Anyone
  else receives `404` for a picture, as for one that does not exist.
- **Personal data** ([OD-8](../00-product/open-decisions.md#od-8-audit-retention-and-personal-data)).
  **[DECIDED]** The audit records each change (`me.profile.update`,
  `me.avatar.set`, `me.avatar.delete`) with the revision, whether a name is
  set and, for a picture, its hash, size, media type and dimensions; never the
  name and never the bytes, so erasing a profile never touches the hash chain
  ([`../02-control-plane/audit.md` §6](../02-control-plane/audit.md#6-personal-data)).
  Erasure deletes the profile (§7).
