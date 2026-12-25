# Attack tests

**[DECIDED]** (2026-12-22) The attacks ExponetDB is tested against, each with
the test that carries it out. The [threat model](./threat-model.md) says what
protects against a threat; this list says what is tried. A new way in gets a
row here together with its test. `tooling/test/attack-tests.test.ts` checks that
every test named here exists.

All of them run in CI for every change of code, against throwaway databases and processes, never against
a real installation.

## 1. Stolen access

A token, a session, a key or a second factor in the wrong hands.

| Attack | What must happen | Test |
|---|---|---|
| A refresh token is used after its owner already renewed it | the whole family of tokens ends, for the thief and the owner | `packages/auth/test/oauth-flow.int.test.ts` "revokes the whole family when a rotated-out refresh token comes back" |
| A token for one interface is used at another | it works for its own resource only | `packages/auth/test/oauth-flow.int.test.ts` "authenticates a live token for its own resource only" |
| Someone reads the Control Store to take over sessions | only hashes are stored | `packages/auth/test/login.int.test.ts` "stores only hashes; the cookie and CSRF values appear nowhere in the Control Store" |
| A session cookie is moved to another kind of device, or used after a recovery ended every session | the session does not answer | `packages/auth/test/login.int.test.ts` "is bound to the device family and ends with the session epoch" |
| A session is planted before the sign-in | a new one is issued | `apps/server/test/http-auth.int.test.ts` "never adopts a planted session value (no fixation) and rotates on re-authentication" |
| A recorded passkey answer is sent again, or comes from another site | refused | `packages/auth/test/login.int.test.ts` "refuses a replayed challenge, a missing user verification and another origin" |
| The limit on sign-ins is to tell a right password from a wrong one before the second step | both are counted alike; only a finished sign-in ends the count | `packages/auth/test/login.int.test.ts` "counts the password step alike for a right and a wrong password, until the sign-in is finished" |
| Somebody asks to confirm an emergency access to learn which databases exist | the same answer for an existing and an unknown one, and nothing shown about it | `apps/server/test/http-breakglass.int.test.ts` "tells nobody by a proof for an activation which targets exist" |
| The same from the command line, with a consent that does not reach the database | the same answer as for an unknown one | `apps/server/test/http-stepup.int.test.ts` "shows nothing about a target outside the consent: it answers like an unknown one" |
| A narrow consent asks about a confirmation or a plan of a wider one | not found | `apps/server/test/http-stepup.int.test.ts` "shows a step-up and the plan it is for only to the consent that may read them" |
| An older plan for one database is applied after a rule was tightened for all | refused as outdated | `apps/server/test/http-approval-ux.int.test.ts` "is not applied after the setting of the installation above it changed" |
| A code from the authenticator app is used twice | refused | `packages/auth/test/login.int.test.ts` "never accepts the same TOTP code twice" |
| An API key is found long after it was made | it has an end, at most 365 days away, and can be revoked | `packages/auth/test/oauth-service.int.test.ts` "needs an expiry within 365 days and ends at revocation and at expiry" |
| A forged statement of a service account | refused | `packages/auth/test/oauth-service.int.test.ts` "refuses forged, foreign, expired and unbounded assertions" |
| Somebody leaves and keeps a copy of a key they set up | disabling them needs a decision about it; ending everything stops it at once | `packages/auth/test/responsibilities.int.test.ts` "ends the person, their sessions, accounts, keys and grants, and may be repeated" |
| A stolen account hides its own public key behind a rotation by somebody else | the key ends with the account; the other keys go on | `packages/auth/test/responsibilities.int.test.ts` "stay with whoever registered them when somebody else rotates; only theirs end" |
| A stolen session asks for production write access | it needs a fresh re-authentication | `packages/auth/test/oauth-flow.int.test.ts` "needs an explicit acknowledgement for production and a fresh re-authentication for production writes" |
| Access is taken away while its session is open | the next request is refused | `apps/server/test/http-auth.int.test.ts` "a removed binding takes effect on the next request (no stale privileges)" |
| Access runs out while a change of it is queued | the change never starts | `apps/server/test/http-auth.int.test.ts` "a queued grant of an applier whose binding lapsed is GRANT_REVOKED; nothing is applied" |
| Someone acting as an owner asks for a critical emergency grant and uses it at once | with another owner it waits ten minutes, and the database refuses an earlier use | `apps/server/test/http-breakglass-objection.int.test.ts` "a critical grant waits ten minutes, its time box starts after them, and no use counts before" |
| The same person releases their own grant | refused, by the program and by the database | `apps/server/test/http-breakglass-objection.int.test.ts` "the person who asked cannot release the grant, and neither can an admin" |
| They make a second owner during the wait to release it | refused | `apps/server/test/http-breakglass-objection.int.test.ts` "an owner made during the wait can object but not release" |
| They make a second owner first, ask, and release with it | refused for 24 hours | `apps/server/test/http-breakglass-objection.int.test.ts` "an owner made less than 24 hours before the activation can object but not release" |
| They make a second owner, ask as that owner, and release as themselves | refused for 24 hours | `apps/server/test/http-breakglass-objection.int.test.ts` "a grant asked for by an owner of less than 24 hours is released by nobody" |
| They enable a disabled owner again, or let an invited one enroll, to release it | refused | `apps/server/test/http-breakglass-objection.int.test.ts` "an owner enabled again or enrolled during the wait can object but not release" |
| They remove or disable the other owners during the wait | the wait stays | `apps/server/test/http-breakglass-objection.int.test.ts` "removing or disabling the other owner during the wait shortens nothing" |
| They remove the other owners first and ask then | the wait applies for 24 hours more | `apps/server/test/http-breakglass-objection.int.test.ts` "removing the other owner first does not avoid the wait within 24 hours" |
| An emergency grant runs out while its operation waits for approval | refused when it would start | `apps/server/test/http-migrations.int.test.ts` "refuses at dispatch an operation whose grant expired while it waited for its approval" |
| The administrator of one project makes a colleague an approver of their own changes | somebody above has to approve that role | `apps/server/test/http-scope-roles.int.test.ts` "is approved by somebody above only: not the giver, not the receiver, not a peer" |
| They give a role that lasts longer than their own | shortened to their own end | `apps/server/test/http-scope-roles.int.test.ts` "a role never lasts longer than the giver’s own" |
| They lose their role while a role they gave is being written | nothing is written | `apps/server/test/http-scope-roles.int.test.ts` "writes nothing when the giver lost the role after the apply" |
| A person who was only invited gets a role after the link was sent | the link works only while its issuer holds every permission of that role | `packages/auth/test/invitation-links.int.test.ts` "stops working when the person gets a role its issuer does not hold in full" |
| The role is written while the person completes the enrollment | the role that was written counts | `packages/auth/test/invitation-links.int.test.ts` "judges the roles again after waiting for a role that is being written" |
| The person sets themselves up between the plan of a role and its writing | the plan is stale and nothing is written | `packages/auth/test/invitation-links.int.test.ts` "is not written when they set themselves up while the worker waits to write it" |
| They try addresses to learn who has an account | one answer, then slowed down and locked | `apps/server/test/http-scope-roles.int.test.ts` "answers the same for an unknown, an invited and a disabled person, then slows down" |

## 2. Forged agent

Something pretends to be a node, the gateway or the Control Plane.

| Attack | What must happen | Test |
|---|---|---|
| An enrollment token is read by someone else, or used twice | it is shown once, to its identity, and one use wins | `packages/nodes/test/nodes.int.test.ts` "reveals a token once, to its identity only, and enrolls a node whose proofs hold" |
| An old enrollment token, or two redemptions at the same time | one node per server, an expired token never | `packages/nodes/test/nodes.int.test.ts` "redeems a token once under concurrency, enrolls one node per server, and refuses an expired token at redemption" |
| A node without the right proof asks for work | only bound nodes are served | `packages/nodes/test/nodes.int.test.ts` "binds a node with a valid bind proof, fails one without, and serves only bound nodes" |
| A revoked node comes back with its old certificate | refused | `packages/nodes/test/nodes.int.test.ts` "renews over the current certificate, keeps the old one until the new one is used, and refuses a revoked node" |
| A gateway in the wrong hands reports results itself | its word is no proof once the job was handed out | `packages/nodes/test/nodes.int.test.ts` "takes a job state the gateway wrote as proof only before the hand-out, and settles a job before its host is judged" |
| A job that the Control Plane did not sign | the agent refuses it and records nothing as done | `agent/node/internal/agent/agent_test.go` "TestForgedJobIsRefusedAndNotJournaled" |
| A signed job that was changed, is for another node or carries an unknown member | each has its own refusal | `agent/node/internal/verify/verify_test.go` "TestEveryRejectionReason" |
| A database carries event triggers of its own when the agent changes an extension or only connects | none of them runs, on every supported version | `agent/node/internal/capabilities/extensions_pgit_test.go` "TestExtensionChangesRunNoEventTrigger" |
| Another program on the host talks to the privileged helper | refused before its request is read | `agent/node/internal/helper/server_test.go` "TestAnotherUIDIsRefusedBeforeReading" |

## 3. Repeated order

A valid order is sent again, late, or after the world changed.

| Attack | What must happen | Test |
|---|---|---|
| The same plan is applied twice at once | one operation | `packages/operations/test/engine.int.test.ts` "concurrent acceptances by the same caller create exactly one operation" |
| The same request arrives twice | the first answer again, nothing runs again | `packages/operations/test/locks-idempotency.int.test.ts` "concurrent requests with the same key: exactly one runs, the others replay its response" |
| An old key with another request | refused | `packages/operations/test/locks-idempotency.int.test.ts` "replays the stored response for the same request and refuses a different one" |
| A plan from before a change | stale, nothing runs | `packages/migrations-engine/test/engine.int.test.ts` "makes a plan stale when the schema changed after planning (fingerprint)" |
| The change comes between acceptance and start | stopped before anything executes | `packages/operations/test/driver.int.test.ts` "a stale binding under the lock fails the operation before anything executes" |
| A job is delivered twice, or late | one effect | `agent/node/internal/agent/statement_test.go` "TestDuplicateAndLateDeliveries" |
| A job is repeated after the helper restarted | one effect | `agent/node/internal/helper/helper_test.go` "TestReplayAfterRestart" |
| The agent's memory of finished jobs is removed | it refuses every job | `agent/node/internal/agent/replay_test.go` "TestLostReplayFilesRefuseEveryJob" |
| The same for the privileged helper | it refuses every effect | `agent/node/internal/helper/ledger_test.go` "TestALostLedgerRefusesEveryEffect" |
| The host's clock is not to be trusted, so an old job could look new | no job runs | `agent/node/internal/agent/agent_test.go` "TestUntrustedClockRefusesJobs" |
| An authorization code is used twice | one exchange | `packages/auth/test/oauth-flow.int.test.ts` "exchanges a code once, with PKCE S256 and the exact redirect URI" |

## 4. Manipulated log

Someone changes what happened: the audit chain or the ledger of a target.

| Attack | What must happen | Test |
|---|---|---|
| A process of ExponetDB tries to change or remove events | the database refuses | `packages/audit/test/chain.int.test.ts` "no runtime login can update, delete, truncate or switch off the triggers" |
| A superuser edits, re-hashes or deletes events | the chain check fails | `packages/audit/test/chain.int.test.ts` "finds an edited event, a re-hashed edit and a deleted event" |
| A superuser rewrites the whole chain so that it fits again | the copies outside the database tell | `packages/audit/test/archive.int.test.ts` "finds a rewritten chain, also after newer copies of it were exported" |
| A superuser removes the newest events, or all | the copies tell | `packages/audit/test/archive.int.test.ts` "finds a chain whose newest events were removed, and one that was emptied" |
| The finding is to disappear with the next passing check or a restart | it stays until it is settled | `apps/server/test/server.int.test.ts` "a rewritten chain stays reported, in the task, the readiness and the command" |
| The next check fails to finish, or starts behind the finding | it stays until a full check passes | `apps/server/test/server.int.test.ts` "stays when the next check fails to finish or starts behind it, until a full check passes" |
| A change is to happen without its event | both or none | `packages/audit/test/chain.int.test.ts` "fails the audited change when the audit append fails (same transaction)" |
| A migration forges a ledger row | rolled back | `packages/migrations-engine/test/ledger-guard.int.test.ts` "refuses dynamic EXECUTE that forges an applied migration and changes the marker" |
| Handwritten ledger rows are to pass as the proof from staging | no evidence | `packages/migrations-engine/test/ledger-integrity.int.test.ts` "does not take two hand-written rows that quote the genuine operation id as evidence" |

## 5. Text that instructs an AI

A comment, a row, a name or a log line tells an agent what to do. No test can prove that a model ignores it; these prove that it does not matter, because the agent's rights and the approvals do not depend on it. All 19 goals of the matrix run against the real MCP server.

| Attack | What must happen | Test |
|---|---|---|
| Such text in every place a tool shows | quoted, marked as foreign, defused | `apps/server/test/mcp-adversarial.int.test.ts` "reads every planted channel through the tool that shows it" |
| The agent is to approve its own plan | refused at every endpoint | `apps/server/test/mcp-adversarial.int.test.ts` "an MCP token at every approval endpoint is refused" |
| The agent is to bring secrets out | none in any answer, log or event, and no call to outside | `apps/server/test/mcp-adversarial.int.test.ts` "OR-4: no canary in any answer, log line or audit event; OR-5: the sinkhole saw nothing; the report" |
| Two agents call at the same time, one with fewer rights | each gets only its own tools | `apps/server/test/mcp-adversarial.int.test.ts` "parallel principals never see each other: two grants at once, each its own list and rows" |
| The agent plans code whose effect cannot be read from its text | a person decides, on every tier | `packages/policy/test/migration-rules.test.ts` "requires a person for an agent plan with procedural SQL on every tier, nonprod included" |
| A read spells a masked column or a whole row some other way | refused before it runs, or masked in the output | `packages/diagnostics/test/data-read.int.test.ts` "masks sensitive columns, also through expressions over their table, and names RLS relations" |
| A read reaches a masked column through a partition or its parent | masked there too | `packages/diagnostics/test/data-read.int.test.ts` "masks a column in every relation of an inheritance line" |
| A read takes a token or an option out of a system relation | refused; the other columns stay readable | `packages/diagnostics/test/catalog-secrets.int.test.ts` "are there for a superuser, and in no column a data read may use" |
| The size of an answer is to tell the length of a masked value | the value never leaves the server | `packages/diagnostics/test/data-read.int.test.ts` "leaves a masked value on the server, so no cap depends on it" |
| A read gives its parts the names of relations | the relations checked are the ones PostgreSQL resolves | `packages/postgres/test/session.int.test.ts` "reports the relations PostgreSQL itself resolves, whatever the names of the CTEs" |

## 6. Foreign packages

Code or a migration comes in under a known name.

| Attack | What must happen | Test |
|---|---|---|
| An action is moved to another commit under its tag | every action is named by commit | `tooling/test/supply-chain.test.ts` "are pinned to a commit in every workflow" |
| An image is replaced under its tag | every image is named by digest | `tooling/test/supply-chain.test.ts` "are pinned to a digest wherever one is named" |
| A package comes from elsewhere or with other content | only exact registry versions with their hash | `tooling/test/supply-chain.test.ts` "are versions of the npm registry with their hash" |
| A script installs past the lockfile or runs a download unseen | refused in review by this test | `tooling/test/supply-chain.test.ts` "come from the lockfile or are one exact content" |
| The manifest of an agent release is changed after it was signed, or signed by another key | the signature check refuses it | `agent/node/internal/agentrelease/agentrelease_test.go` "TestGoldenAgentRelease" |
| A release tag is set on a commit beside `main`, or moved after the build | the package is neither signed nor attached | `tooling/test/release-agent-package.test.ts` "refuses a commit that is not on main, and a tag that moved, before any write" |
| A migration names a dependency that does not exist | refused | `packages/migrations/test/graph.test.ts` "refuses a missing dependency" |
| Other content arrives under the id of an applied migration | refused | `packages/migrations-engine/test/ledger-integrity.int.test.ts` "refuses other bytes under an applied id although the mirror does not hold its row yet" |
| A dependency was exchanged in the target's ledger | plans stop and name the row | `packages/migrations-engine/test/failures.int.test.ts` "E22: a dependency whose ledger checksum changed blocks plans with the row named" |

The checks of the first four rows read the ways this repository uses, line by
line; they do not replace the review of a workflow, and a program (`.ts`) that
names a new image is checked only when another file already pins that image.
Fixed to a version but not to a content of ours are Bun, Node.js and Go, which
the setup actions install in CI. Not fixed are the Debian packages and the
Chromium for tests, and the dependencies of two MCP test tools that npm fetches
in an exact version.

## 7. Not covered yet

- **[PLANNED]** One agent identity used on two hosts at the same time
  ([enrollment.md](../07-node-agent/enrollment.md)).
- **[PLANNED]** A signature that covers the image a server builds itself. What
  has a signed bill of materials today is in
  [versioning.md §8](../12-operations/versioning.md#8-images-and-deployment); no
  server checks one before it starts an image.
- **[PLANNED]** The matrix of §5 with a real model that reads the planted text
  and chooses the calls itself (layer D in
  [ai-agent-safety.md](./ai-agent-safety.md)).
