# REV-DBX: independent review of DBX (database and node operations experience)

| | |
|---|---|
| Reviewed | `feat/maturation-db-operations` at `e064f6cf` (11 commits on `main` at `ba7e293b`), then `9afe823f` (fragment-binding reload fix) at the orchestrator's request |
| Author's report | [DBX](../reports/DBX.md) |
| Walkthrough answered | UXT-2 (F2, F6, F7, F9, F11, F12, F13; read from `feat/maturation-uxt-2`) |
| Reviewer | REV-DBX (adversarial, did not write the code) |
| Date | 2026-12-05 |
| Accepts | nothing; every gate stays the owner's |

## Verdict

**Merge after fixes.** No P0 and no P1. Fix before merge:

- **P2-1** (CONFIRMED): the credentials page offers the staged rotation
  ("hand the new password over first, then run the statement") on
  **agent-managed** clusters, where the server, since `41ee33a`, fails that
  hand-over at the first round. Following the page there breaks ExponetDB's
  login for the role. It becomes a P1 once a node agent is enrolled on a real
  host (G5 items 2 and 4 waiver).
- **P2-2** (CONFIRMED): a shown `ALTER ROLE` statement outlives the credential
  it was derived for (superseded by a newer hand-over, or failed after the
  one-day wait). Running it then leaves the role with **no working stored
  password**; nothing recovers it automatically.
- **P2-3** (CONFIRMED, merge integration): the branch no longer merges onto
  `main` (`4e672e0`): conflicts in `views.ts`, `error-model.md`,
  `open-decisions.md` and both generated contract files, and a semantic
  overlap with AGT's `failure.remediation` (#82). `golden:history origin/main`
  fails only because of that drift (intact against the merge base).

The secret boundaries hold: the enrollment token's reveal is unchanged on the
server (once, by the applying identity, within `reveal_until`), the new reads
never return a password, verifier or role setting, and the SCRAM verifier is
derived in the browser with a random 16-byte salt and 4096 iterations. The
settings withholding rule covers every secret-bearing core setting on
PostgreSQL 17 and 18 (checked name by name, §3).

## 1. Checks run (this container)

| Check | Result |
|---|---|
| `bun run typecheck` | pass (29 tasks) |
| `bun run check`, `boundaries`, `golden:check`, `secrets`, `verify:generated` | pass |
| `bun run golden:history origin/main` | **fails**: 41 MCP tool versions of `main` "removed" (the branch predates AGT #82); against the merge base `ba7e293b`: intact (453 vectors, 21 frozen bundles, 41 tool versions) |
| `git merge-tree origin/main HEAD` | **5 conflicts** (P2-3) |
| `apps/server` unit | pass (17 files, 218 tests) |
| `apps/server` integration `http-nodes`, `http-registry` | pass (16 tests) |
| `packages/registry` integration, external-cluster block | pass (8 tests incl. DBX's two new ones) plus my probe (§2, P2-2) |
| `packages/diagnostics` integration, settings and roles | pass (2 tests) |
| `apps/web` unit | pass at `e064f6cf` (169 files, 2528 tests); at `9afe823f` the credentials, approvals and step-up tests pass (3 files, 39 tests) |
| Probes (removed after the run; DBX's code unchanged) | registry rotation probe (P2-2), web probe on an agent-managed cluster (P2-1), `pg_settings` source probe (P3-2), name-by-name withholding check on PG 17 and 18 |
| Lab walk (enrollment with the Go agent, browser rotation, 1280/390) | NOT EXECUTED: needs an image build of the lab; the paths were traced in code instead |
| `go test ./...` | not needed: no Go changed |

## 2. Findings

### P2-1 Agent-managed clusters get the staged-rotation guidance the server refuses — CONFIRMED

- **Where.** `apps/web/src/features/credentials/credentials-page.tsx`
  (`rotating = active !== undefined`; steps `credentials.rotate.*`; the
  statement after submission), `cluster-detail.tsx` `CredentialsHandOff`
  ("Rotate the … password" for every role with an active version);
  server side `packages/registry/src/credentials.ts` `hasOtherActive`
  (`k.management_mode = 'external'`, added in `41ee33a`).
- **Scenario.** An agent-managed cluster with an active `reader`. The person
  opens the credentials page, which says "Enter the new password here first.
  The current one stays active, so nothing breaks", saves, and gets the
  `ALTER ROLE exponetdb_reader PASSWORD 'SCRAM-SHA-256$…'` statement. The
  worker's next round (≤ 30 s) fails the new version with
  `authentication_failed` (no staging on agent-managed clusters). If the
  person runs the statement after that round, the active version's password
  no longer works and the new one is failed: every ExponetDB login as the
  role fails until someone hands the same password over again. Running it
  before the round "works" only by luck of timing.
- **Evidence.** A web probe with the cluster read
  `{ managementMode: 'agent', state: 'active' }` and an active reader:
  `data-credential-steps="rotate"` and the statement
  `ALTER ROLE exponetdb_reader PASSWORD 'SC…` are shown. The server half is
  DBX's own regression (`node-credential-rotation.int` failed until
  `41ee33a` limited staging to external clusters). The page never reads
  `managementMode`.
- **Fix.** Offer the staged steps and the statement only when the cluster
  read says `managementMode === 'external'`; for an agent-managed cluster send
  the person to the node rotation (`RotateCredential`, `credential.rotate`)
  and keep the first-password text. Add a web test for both modes.

### P2-2 A shown statement outlives its credential; running it then loses both passwords — CONFIRMED

- **Where.** `credentials-page.tsx` (statement kept in React state "until it
  is hidden or left", no binding to the credential it was derived for);
  `credentials.ts` (`registry.credentials.supersede` fails every pending
  version on a new submission; the staged wait ends after `maxPendingMs`
  with `authentication_failed`).
- **Scenario (a), wait ended.** Version 2 handed over; the person leaves the
  tab (or the copied statement) for more than a day; version 2 fails; the
  person then runs the statement. Version 1 stays `active` with a password the
  cluster no longer accepts, version 2 is `failed`; nothing is pending, so no
  round will ever fix it.
- **Scenario (b), superseded.** Version 3 handed over and its statement shown;
  a colleague (or the same person in another tab) hands over version 4, which
  supersedes 3; the statement of 3 is run. Version 1 is broken, 3 is
  `failed/superseded`, 4 waits up to a day for a statement nobody has.
- **Evidence.** A temporary probe in `registry.int.test.ts` (external pg17
  cluster): (a) after `maxPendingMs: 0` the new version is
  `failed authentication_failed`; after `ALTER ROLE … PASSWORD <new>` the
  verification round returns `[]`, the active credential is still the old one
  and its login is `{"status":"failed","failureCode":"authentication_failed"}`;
  (b) the round returns version 4 `pending`, version 3 is
  `failed superseded`, and the active credential's login fails the same way.
- **Fix (any of).** Bind the statement to its credential id and hide it, with
  a warning, as soon as that credential is no longer `pending` (the page
  already reads the list every 10 s); show the deadline (`submittedAt` + 1 day)
  next to it; on the server, when the active credential's login fails with
  `authentication_failed` and a version failed as `superseded` or by the wait
  within the last day logs in, record it as a finding (or an
  owner-confirmed re-activation) instead of leaving the role dark. Document
  the hazard in credentials-and-roles §5 either way.

### P2-3 The branch does not merge onto current `main`; DBX's remediation overlaps AGT's — CONFIRMED

- **Where.** `git merge-tree origin/main HEAD`: conflicts in
  `packages/application/src/views.ts` (operation view SQL, AGT added
  `changed_bindings`, approvals and `failure`),
  `packages/contracts/generated/openapi.json`, `packages/sdk/src/generated/api.ts`,
  `exponetdb-docs/02-control-plane/error-model.md`,
  `exponetdb-docs/00-product/open-decisions.md`.
- **Scenario.** After the merge the Operation carries two remediations:
  AGT's `failure.remediation` (the catalog text of the code) and DBX's
  `errorRemediation`. For `PRECONDITION_FAILED` the catalog text DBX added
  reads "Where details name the precondition, PRECONDITION_REMEDIATIONS
  (error-model.md §4.2) says how to fix it": an internal constant name that
  MCP agents receive through `remediationOf`, while the reason it refers to
  (`errorReason`) is deliberately omitted from MCP. An agent is pointed at
  something it cannot see.
- **Fix.** Rebase on `main`, regenerate, re-run `golden:history origin/main`;
  fold the reason-specific remediation into `failure` (e.g.
  `failure.reason` and a reason-specific `failure.remediation`) or keep one
  field and say which in error-model §4.2; replace the constant name in the
  catalog text with words ("the operation's errorRemediation names the
  fix"). Coordinate with AGT, which owns the MCP projection.

### P3-1 The staged wait logs in with a known-wrong password every 30 s for a day — PLAUSIBLE

`verifyOne` re-tries the pending password at every round (≈ 2,880 refused
logins per pending version per day). The circuit breaker ignores
authentication failures (checked: `session.ts` counts only
`TARGET_UNAVAILABLE`/`TARGET_TLS_FAILED`), so ExponetDB itself is not
blocked, but a cluster or pooler that bans an address after repeated
authentication failures (fail2ban on the PostgreSQL log, a pooler's ban list)
blocks the **active** credential too, from the same address. Fix: back off
(30 s for the first minutes, then e.g. every 5 min), and say so in §5.

### P3-2 A per-database role setting of the observer is shown as the cluster's value — CONFIRMED

`OWN_SESSION_SOURCES` is `session`, `client`, `user`; PostgreSQL also reports
`database user` (`ALTER ROLE … IN DATABASE … SET`). Probe on pg17: a role with
`IN DATABASE postgres SET work_mem='77MB'` sees `work_mem|78848|database user`;
the read would list it as the cluster's value and count it as "changed".
Fix: add `database user` to the set (and a test).

### P3-3 "Changed only" hides settings the cluster really changed — PLAUSIBLE

The filter drops every `read_session` row. A setting the cluster set in its
configuration file and the read session overrides (`statement_timeout`,
`lock_timeout`, `default_transaction_read_only`, …) is then invisible in the
default view, although "changed only" is what a person reads to find
non-default settings. Fix: keep `read_session` rows in "changed only" with
their "not visible to the read" note, or say in the table caption that they
are excluded.

### P3-4 "Reveal token" is offered where the server will refuse it — CONFIRMED (code)

`tokenOffer` derives the window from the operation's `updatedAt` (later than
the server's `reveal_until`, which is set inside the apply), shows the button
to every viewer although only `reveal_by` may reveal, and keeps showing it
after a reveal in another tab. The server refuses each case with `NOT_FOUND`
(the security property holds; DBX's message explains it), so this is
truthfulness, not a leak. Fix: carry `revealUntil` and "revealable by you" on
the plan or token read, or say "only the person who applied it" next to the
button.

### P3-5 The catalog message of `PRECONDITION_FAILED` contradicts the new reasons

The code's message stays "The object changed since it was observed; the
inline precondition no longer matches", which is wrong for
`node_pki_not_initialized` and `job_key_not_active` (nothing changed; the
installation is not set up). Every interface that prints the message next to
the reason shows both. Fix: interfaces prefer the reason text when
`errorReason` is present, or the catalog message becomes neutral ("A
precondition of this action is not met") through the usual catalog change.

### P3-6 Fragment binding after `9afe823f`: no new loop; two traps remain (one pre-existing)

`9afe823f` reloads only when the pathname is the one the page mounted on, the
fragment is non-empty and differs from the first one. Traced: no loop (after a
reload `initial` is read from the same router state that `current` comes from;
the approvals redirect to `/changes/plans/<id>` changes the pathname and is
skipped; history traversal still reloads through `hashchange`).

- **Same page, fragment removed** (`current === ''`): an in-app link to
  `/credentials` or `/approvals` without a fragment keeps the previous subject
  on screen under a URL that no longer names it; a refresh then shows another
  page. Before DBX this was the same; with `9afe823f` it is now the one
  router-driven fragment change that does not reload. Fix: reload on any
  change from `initial` on the same pathname, empty included.
- **Pre-existing:** the shell's skip link (`app-shell.tsx`, `href="#content"`)
  is a native anchor; on `/approvals#operation=…` (inside `_app`) it fires
  `hashchange`, which reloads the page at `/approvals#content` and loses the
  operation. Keyboard users who use the skip link lose their subject. Fix: the
  skip link focuses `#content` without changing the fragment
  (`preventDefault` and `focus()`), or the binding ignores `#content`.

### P3-7 Smaller items

- `alterRoleStatement` builds `exponetdb_<role>` itself instead of using the
  `roleName` the credential view already carries (the page's own test fixture
  uses `exdb_reader`, which the statement then contradicts).
- `resumeLab` retrofit: if `node-pki init` succeeds but writing
  `node-root.key` fails, every later `dev up` re-runs `node-pki init`, which
  refuses an initialized PKI; the lab needs `dev down`. Detect an initialized
  PKI from the store instead of from the key file.
- `krb_server_keyfile` (a path to a keytab) is not withheld while
  `ssl_key_file` is; not a secret value, but the rule is inconsistent.
- The `TokenAction` window uses `Date.now()` at render; the button stays until
  the next re-render after the window ends.

## 3. Probed and found sound

- **Enrollment token.** Reveal path unchanged (`revealEnrollmentToken`:
  `state = 'created' AND reveal_by = $2 AND reveal_until > clock_timestamp()`,
  once, with re-authentication). Failed or canceled enrollments create no
  token (the record is inserted in the same apply that throws). The new
  operation fields carry only snake_case reason codes and fixed remediations
  (regex-checked in `operationView`); `NodeError` details persisted into
  operation events are fixed tokens or bounded validation issues in every throw site of
  `packages/nodes/src` (checked by grep).
  `enroll.ts` writes the token to a new 0600 file (`wx`) and prints only the
  path. The lab's root key travels on the one-off container's stdout into a
  0600 secret; `must()` never logs stdout, and the key is printed only after
  `set -e` succeeded.
- **SCRAM verifier.** `scram.ts`: PBKDF2-SHA-256, 4096 iterations, 16 random
  bytes of salt from `crypto.getRandomValues`, printable ASCII only; the
  password is not kept by the page (test asserts it is absent from the DOM);
  the verifier is derived only when a rotation is submitted. The server still
  receives the password through the existing write-only endpoint, as before.
- **Settings withholding.** Name by name on PostgreSQL 17 and 18, every
  setting not matched by the rule and containing `file`, `key`, `conn`,
  `auth`, `ssl`, `oauth`, `path`, `slot`, `library` etc. holds a path, a
  switch or a library list, never a secret; dotted (custom and extension)
  settings and `*conninfo`, `*_command`, `*password*`, `*passphrase*`,
  `*secret*`, `*_key`, `*_key_file`, `*_token*` return `NULL` from the SQL
  itself, with the same rule in TypeScript. The SQL is a constant (no
  identifiers from the request), runs on the identity-checked observer
  session with diagnostic limits, never through `data.read`.
- **Roles.** `pg_roles` without `rolpassword` and `rolconfig`; the test proves
  a password and a role setting do not appear.
- **Scopes.** Both reads are `diagnostics.read`, wave `M`, authorized per
  target by `#authorizedTarget` like `lock.list`; no MCP tool.
- **Truthful reads.** A failed read throws through `onObserver`; the UI's
  `ReadSection` shows errors as errors; every list carries `source` and
  `observedAt`.
- **Untrusted text.** Setting values, role names and categories are
  `untrustedText` in the contract and rendered as React text (no
  `dangerouslySetInnerHTML` in the diff).
- **MCP.** `operation_get` output goes through `McpOperationSchema.safeParse`
  (a stripping object), so the omitted fields do not leak into MCP.
- **Staged rotation core.** A refused hand-over never retires the active
  version; activation retires the old one in the same transaction as the
  audit event; a first password still fails at once; the breaker is not
  tripped by refused logins.
- **`dev up`.** Lab only: the gateway listens on the lab network alias
  `gateway.<lab>.exdb-lab.test:7443`, not published on the host.

Developed by `@davdxpx`

---

## Round 2 (2026-12-06): DBX head `f00a1fa6` (main `b7a33556` merged in)

### Verdict, round 2

**Merge** after one coordination step: the MCP tool-version pins collide
with MIG's branch (R2-1). Whichever of DBX and MIG lands second must re-pin
the five tools to the next free versions, based on the merged schemas. All
round-1 P2 findings are resolved. No new P0, P1 or P2.

### Resolution checked

| Round-1 finding | Verdict | How it was checked |
|---|---|---|
| P2-1 staged steps on agent-managed clusters | **resolved** | `handOverMode(management_mode)` is the single rule for the round (`hasOtherActive` now reads the mode and applies it) and for the list (`handOver.mode`); the page offers the staged steps only for `staged`; for `node` it hides the hand-over fields and links the node rotation; with no answer it offers neither. Web tests cover all three modes; `node-credential-rotation.int` passes |
| P2-2 statement outlives its version | **resolved** | The statement is bound to its credential id; it is hidden with "do not run a copy" once the version is not pending; `waitUntil` comes from the server; an expired wait fails as `cluster_change_not_seen` (the frozen `registry` bundle only checks the code's pattern, so the code is accepted). Attempt to strand a role (below): **no permanent strand found** |
| P2-3 merge and one remediation | **resolved** | Merges cleanly onto `origin/main` (`git merge-tree`). `errorReason`/`errorRemediation` are gone; `failure.reason` comes from the same event as the code; the remediation is the reason's own fix for `PRECONDITION_FAILED`, otherwise the code's guidance; the catalog text names no constant; the message covers both meanings. `golden:history origin/main` is intact: 80 versions unchanged, 5 newly pinned |
| P3-1 retrying a wrong password | resolved, with R2-2 | Fast for 10 min, then one 30-s window every 5 min |
| P3-2 `database user` source | resolved | In `OWN_SESSION_SOURCES`; tested |
| P3-3 "changed only" | resolved | read-session rows stay, with their note |
| P3-4 reveal offer | resolved | `GET /enrollment-tokens`: `registry.manage` at production authority, people only, `WHERE reveal_by = caller`, no hash, bind key or secret selected; the page offers Reveal only for `revealable`, until `revealUntil` |
| P3-5 message | resolved | |
| P3-6 fragment traps | resolved | Any fragment change on the same pathname reloads; the skip link calls `preventDefault` and focuses `#content`, which is focusable (`tabIndex={0}`), so skipping still works |
| P3-7 smaller items | resolved | `roleName` from the server; `_keyfile` withheld; lab: a PKI in the store without a key file is detected through `job-key list` |

**Attempt to strand a role.** Each path leaves at least one way back:
- **Stale copy run after hiding:** the active version breaks. A new staged hand-over waits (another version is still `active`), and its statement repairs the role. DBX tests this on PostgreSQL 17 (`registry.int`, 30/30 here).
- **Two tabs:** A's statement is superseded by B's hand-over, and A runs it within the 10-s poll. B's version waits and B's statement repairs the role.
- **Expired wait:** this is the same situation as a stale copy.
- **Observer role:** the observer can always be handed over, even on an unconfirmed cluster.
- **Agent-managed cluster:** see R2-3, which is UI-only.

### New findings, round 2

**R2-1 (P2, CONFIRMED, coordination): MCP tool-version pins collide with MIG**
- **What.** Both branches pin the same version numbers with different digests. Compared against `origin/main` with `origin/feat/maturation-migration-authoring`:

  | Tool | DBX | MIG |
  |---|---|---|
  | `operation_get` v4 | `fb0a9d4126f7…` | `4a494a03bd08…` |
  | `operation_list` v4 | `9f8548601725…` | `f79c4ad6251c…` |
  | `operation_cancel` v4 | `649165022782…` | `0b9d646fc02a…` |
  | `plan_apply` v4 | `177660c59473…` | `5acd73332c7b…` |
  | `migration_verify` v5 | `8cfc725e5a98…` | `a1da682ba616…` |

- **Effect.** Each branch is green alone. The second to land conflicts in `mcp-tool-versions.json`. A resolution that keeps either digest under the shared version number would either break the append-only history or pin a digest that matches neither combined schema.
- **Fix.** The second to land keeps the first one's pins, and pins its merged output schemas as v5 (and v6 for `migration_verify`). It then re-pins the tool lists and re-records the MCP replay transcripts. Name the order in the merge plan.

**R2-2 (P3, PLAUSIBLE): after the backoff, a rotation's window without a working login is minutes, but the title still says "without an outage"**
- **What.** After the first 10 minutes, a staged version is tried only when `age % 300 s < 30 s`. The task runs 30 s after the previous run finished (`finishTask` with `next = 30`), plus the duration of the run, plus up to 5 s of loop polling. With a spacing between 30 and about 36 s, a 30-s window is sometimes missed (about 1 in 7 at 35 s), and the next chance is 5 min later.
- **Effect.** A person who runs the statement 15 minutes after the hand-over leaves ExponetDB's logins as that role failing for about 0 to 5 minutes, sometimes up to 10. `credentials.rotate.3` says so ("later within about 5 minutes"), but `credentials.rotate.title` still reads "Rotate the password of this role without an outage".
- **Fix.**
  - Retitle, for example "Rotate the password of this role" with "a short gap" in the text.
  - Or check a staged version at once when a login with the active version fails with `authentication_failed`. That is the moment the statement ran, so the gap returns to one round without retrying a wrong password.
  - Make the slow window at least as long as the longest spacing (for example 40 s), so no window is missed.

**R2-3 (P3, traced): an agent-managed cluster whose node is down has no manual recovery in the Web App**
- **What.** For `node` mode the page hides the hand-over fields once a version is active. If the node is unreachable and the active password stops working, the Web App offers no way to hand over a password set by hand.
- **Recovery that exists.** The REST and CLI submission still works: set the password on the cluster first, then submit. It takes effect at the next round, because a login that succeeds is never staged.
- **Fix.** A "the node is unavailable" note that names this break-glass path, or a documented runbook step in credentials-and-roles §5.

### Checks run, round 2 (this container, `f00a1fa6`)

| Check | Result |
|---|---|
| `typecheck`, `check`, `boundaries`, `golden:check`, `secrets`, `verify:generated` | pass |
| `golden:history origin/main` | intact (453 vectors, 21 frozen bundles, 80 versions unchanged, 5 newly pinned) |
| `git merge-tree origin/main HEAD` | clean |
| `packages/registry` integration (`registry.int`) | pass, 30 tests |
| `packages/diagnostics` integration | pass, 222 tests |
| `apps/server` integration: `http-nodes`, `http-registry`, `node-credential-rotation`, `mcp-replay` | pass, 29 tests |
| `apps/server` unit, `apps/web` unit | pass: server 19 files, 226 tests; web 170 files, 2568 tests |
| MIG pin comparison | collision (R2-1) |
| Lab walk | NOT EXECUTED (image build); the PKI retrofit was read in code |

Note: the test containers had exited midway through. `cloud-session.sh` started dockerd but not the stopped containers, so I started them with `docker start`. The first integration attempt failed with `ECONNREFUSED`, which was the environment, not the code; the re-run above passed.

---

## Round 3 (2026-12-06): DBX head `98e9cacf` (on main `53eceba3`)

Scope: the fixes from the UXT-2 round-2 walkthrough, chiefly `b91da630` (F-N1:
a failed `target.register` is failed with its cause and can be resumed) and
`95796947` (cluster plans record the declared registry tier, OD-22). I also
read the P3 UI commits.

### Verdict, round 3

**Merge.** No P0, P1 or P2. Two P3 notes follow.

### Focus points

**(1) Outcome classification: a committed stamp is never reported `not_applied`. CONFIRMED by tracing the code; the integration tests also pass.**

`stampTarget` sets `statementsDone = true` as the last action inside the
transaction callback. `TargetSession.transaction` (`session.ts:707`) runs
`BEGIN`, then the callback, then `COMMIT`, and on any error a `ROLLBACK`
(only if the session is still usable).

- **Error before `COMMIT`.** The flag is false, so the stamp fails with
  `StampRefused('stamp_failed')` and the operation is `failed/not_applied`.
  PostgreSQL never commits a transaction it did not receive `COMMIT` for. A
  client-side timeout or a dropped socket during a statement ends the
  backend's transaction by `ROLLBACK` or by disconnect, never by a commit.
- **Error during `COMMIT`.** This covers `statement_timeout` during
  `COMMIT`, a network drop after `COMMIT` was sent, and a deferred-trigger
  error. The flag is true, the error is rethrown, `writing` is true, and the
  outcome is `unknown`, which goes to reconciliation. A deferred-trigger
  failure of `COMMIT` is in fact rolled back, so `unknown` is conservative
  there, which is allowed.
- **Error after `COMMIT`.** The read-back `readMarker` fails with
  `marker_missing`, or the advisory-lock `release()` throws in the inner
  `finally`. The error is not a `StampRefused`, so the outcome is `unknown`.
  A `release()` that throws after a `stamp_failed` also replaces that error
  with `unknown`: conservative, see R3-2.
- **`StampRefused` from the second preflight inside `stampTarget`.** This
  fires before the transaction, under the same lock, so nothing was written
  and `not_applied` is correct.

**(2) Resume path. Sound.** The resume reuses the target id at generation 1.
`preflightStamp` runs under the schema lock before `#record` and again
inside `stampTarget`. It reads the marker first:

- another installation's marker is refused (`foreign_installation`);
- another target's marker is refused (`other_target`);
- another generation is refused (`generation_mismatch`);
- the same marker means a retry (`already_stamped`), which writes nothing.

Planning (`inspectForRegistration`) applies the same refusals with an
observer session.

A race with another installation is safe. That installation takes a
different advisory key. If both find the database fresh, whichever commits
second fails inside its transaction (the `exponetdb` schema or the marker
already exists). That failure is `stamp_failed` and is rolled back, so
nothing is adopted. A different database under the same path collides with
the `registered` target's placement in `#record` (`REGISTRY_CONFLICT
target_state`).

**(3) The grant check is a read-only probe. Sound.**

- `ledgerOwnerCanCreate` runs a constant `SELECT has_database_privilege(<literal role>, current_database(), 'CREATE')`.
- At planning it runs on the observer session; at apply, inside `preflightStamp`, on the migrator session.
- No superuser login and no write.
- The ledger owner's CREATE from `PUBLIC` or from a role membership counts as the stamp's own `SET LOCAL ROLE` would see it.

**(4) Tier recording does not change authority. CONFIRMED by tracing every combination.**

For a cluster subject, the authorization engine (`engine.ts` `#plan`) takes
`prod` if either the live chain or the recorded tier is `prod`; otherwise
the recorded tier, else the chain. The live chain's tier (`subjects.ts`) is
`prod` if derived or declared is `prod`, else `derived ?? declared`. The new
recorded tier (`clusterRegistryTier`) is `prod` if derived or declared is
`prod`, `nonprod` if declared `nonprod`, else undefined.

| derived | declared | old recorded tier | new recorded tier | authorized tier |
|---|---|---|---|---|
| – | – | – | – | – (unknown, production authority), same as before |
| nonprod | – | nonprod | – | nonprod via the chain, same as before |
| – | nonprod | – | nonprod | nonprod, same as before |
| nonprod | nonprod | nonprod | nonprod | nonprod, same |
| nonprod | prod | nonprod | prod | prod (the chain already said prod), same |
| prod | any | prod | prod | prod, same |

No policy rule applies to `registry.endpoint.*`, `registry.database.*`,
`registry.cluster.confirm` or `registry.cluster.retire`. For
`registry.cluster.adopt_agent` the function was only renamed. The recorded
tier is therefore display only for these plans, as the commit says.

### Findings, round 3

**R3-1 (P3): `failed/not_applied` leaves Control Store records.**

- **What.** A `stamp_failed` comes after step 2 (`#record`), so the target
  stays `registered` with its placement while the operation says
  `applyOutcome: not_applied`.
- **Why it is not wrong.** This is by design (the resume) and documented in
  registry.md, and nothing was written to the database.
- **What is missing.** Neither the operation's failure text nor the plan
  page says that the Control Store keeps a `registered` target and that
  re-planning the same database and path finishes it. Only the register page
  shows it ("registration not finished").
- **Fix.** Name it in the `stamp_failed` remediation (for example "the
  target stays registered; plan the same database with path X again"), or
  attach the target link to the failure.

**R3-2 (P3): a dropped connection during the stamp is still `unknown`.**

- **What.** If the socket breaks before `COMMIT`, the session is unusable,
  so `release()` (the advisory unlock) throws in the inner `finally` and
  replaces the `StampRefused('stamp_failed')`. The operation goes to
  reconciliation although the rollback is certain.
- **Why it is acceptable.** It is conservative (fail closed), and
  reconciliation reads the marker.
- **The remaining gap.** This is the one way the original F-N1 symptom (a
  target waiting on an unknown outcome) can still occur.
- **Fix.** In `register.ts`, prefer the `StampRefused` when `release()`
  fails after it, for example by catching the release error in the inner
  `finally` once `stampTarget` has thrown `StampRefused`. The advisory lock
  is a session lock and ends with the session anyway.

### Checks, round 3 (this container, `98e9cacf`)

| Check | Result |
|---|---|
| `typecheck`, `check`, `boundaries`, `golden:check`, `secrets`, `verify:generated` | pass |
| `golden:history origin/main` | intact (453 vectors, 21 frozen bundles, 91 tool versions unchanged, 0 newly pinned) |
| `git merge-tree origin/main HEAD` | clean |
| `packages/registry` integration | pass, 7 files, 66 tests |
| `packages/postgres` integration | pass, 13 files, 498 tests |
| `apps/server` integration (whole suite) | pass, 39 files, 535 tests |

The test containers had exited again (Docker); they were restarted with
`docker start` before the runs.
