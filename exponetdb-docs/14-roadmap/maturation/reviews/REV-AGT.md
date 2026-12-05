# REV-AGT: independent review of workstream AGT (agent and MCP experience)

| | |
|---|---|
| Reviewed | `feat/maturation-agent-experience` at `ed63eb0` (checked out as `feat/maturation-review-agt`, same commit) |
| Change set | `git diff origin/main...HEAD`: exactly AGT's four commits `70aa0d3`, `2f86c19`, `fdfcaa7`, `ed63eb0` (43 files, +6200/−132); nothing else differs |
| Date | 2026-12-05 |
| Reviewer | REV-AGT (adversarial; did not write the change; no code fixed) |
| Inputs read | `CLAUDE.md`, `ai-agent-safety.md`, `05-mcp/*`, `error-model.md`, `operations-engine.md`, AGT report, the whole diff |

## Verdict

**Merge after fixes.** No P0: none of the new tools or fields gives an agent a
power it lacked, and existence concealment held in every probe (plans,
operations, targets, projects, across tier and target restrictions). One P1
and three P2 should be fixed first; they are correctness, guidance and test-coverage
defects, two of which steer an agent toward asking for broader access. Frozen contracts, goldens, generated artifacts and pins are clean.

Labels: **CONFIRMED** = reproduced by a run (probe or suite) or by an exact
code reading with no remaining assumption; **PLAUSIBLE** = follows from the
code but not reproduced.

## Findings

### P1-1 `whoami` is listed for, but refuses, every agent whose person holds only scoped roles; the refusal tells it to ask for a broader role · CONFIRMED

- **Where:** `packages/contracts/src/actions.ts:573` (`credential.current.get`
  = `read(…, 'installation', 'targets.read')`),
  `packages/application/src/application.ts:1190` (`#authorize(…, INSTALLATION)`).
- **Scenario:** a person with `developer` bound at a **project** (or a
  `viewer` at a target) consents an MCP client with `targets.read`.
  `tools/list` offers `whoami` (scope present); calling it checks
  `targets.read` at the *installation* subject, which a project-scoped
  binding does not cover.
- **Evidence (probe, real PostgreSQL 17):**
  `project dev tools has whoami: true`;
  `whoami → Refused: PERMISSION_DENIED … details {action: credential.current.get, reason: role, permission: targets.read, subjectKind: installation}, remediation "Ask an administrator for a role with this permission at this scope.", resolution ask_admin`.
  The same person's `targets_list` succeeds. REST `GET /me/credential` from
  a target-scoped viewer's Web App session: the same 403.
- **Why it matters:** the "describe my own grant" tool fails exactly for
  least-privilege setups, and the guidance pushes the agent (and its human)
  to request a **global** read role just to see its own credential: the
  opposite of the intended direction. AGT-3's premise ("every useful grant
  holds it") is false for scoped bindings. The tool-list pin test does not
  catch it (its shapes use global roles).
- **Fix:** make the action `self` (permission `'self'`, subject the caller's
  own identity), or authorize with "holds `targets.read` at any scope";
  add an integration test with a project-scoped person over MCP and REST.

### P2-1 `PERMISSION_DENIED` always resolves to `ask_admin` "ask for a role", even when no role can help · CONFIRMED (code), PLAUSIBLE (reachability per tool)

- **Where:** `packages/contracts/src/error-guidance.ts:254`
  (`PERMISSION_DENIED: { resolution: ADMIN }`),
  `error-guidance.ts:500-511` (`resolutionOf` ignores `details.reason`),
  catalog remediation `errors.ts:815`.
- **Scenario:** a denial with `details.reason` `human_only` or `client_kind`
  (engine `engine.ts:537-613`: human-only actions, scopes a client kind may
  never receive, the wrong resource) still says "Ask an administrator for a
  role with this permission at this scope" and `ask_admin`. For an agent no
  role grant makes a human-only action possible; the advice invites a
  pointless (and, read literally, escalating) role request instead of "a
  person must do this".
- **Fix:** derive the resolution from the details the application now
  attaches: `human_only`, `client_kind` → `ask_human` with "only a person
  through the Web App or CLI can do this"; `tier_unknown` → `ask_admin`
  "the target's tier must be declared"; `role`/`grant_restriction` keep
  `ask_admin`/`ask_human`. Test each reason end to end.

### P2-2 Core new logic has no unit tests; several integration assertions would not catch a regression · CONFIRMED

- No test exercises `explainedDenial` (`packages/application/src/denials.ts`)
  in the application: the only `PERMISSION_DENIED` details test is a schema
  test (`packages/contracts/test/error-guidance.test.ts`). Nothing asserts
  that a concealed denial carries no details or that the details carry no
  subject. (The probe here shows they hold today: identical 403 bodies for a
  visible, a hidden and an unknown target at admission; identical 404s for a
  hidden and an unknown project.)
- `approvalOf`, `resolutionOfOperation`, `explainPlan`, `nextActionOf`
  (new `canceled` branch) and `withVerificationResults` (truncation at 5 runs
  × 10 failures, `failuresTotal`) have no unit tests; integration covers only
  the happy path (one passed run, `truncated: false`).
- `mcp-agent-tools.int.test.ts` "plan_explain … Another client's plan is not
  readable by id alone" uses a **random** plan id, so it tests "unknown",
  not "another client's / other tier". (The probe covered the real case:
  nonprod-only and target-restricted grants get `PLAN_NOT_FOUND` for an
  existing production plan, `operation_list {planId}` returns `[]`,
  `operation_get` `OPERATION_NOT_FOUND`.)
- "a resume plan … is refused with a next step" accepts **any** code and any
  resolution kind.
- **Fix:** unit tests for the five functions (all branches); turn the probe
  cases into integration tests (cross-tier plan_explain / operation_list
  planId; PERMISSION_DENIED details vs concealment; scoped-role whoami).

### P2-3 Resolution classes contradict their own remediation or the catalog's `retryable` flag · CONFIRMED (sampled all 136; contradictions below)

Sample of the codes checked against their real semantics (✓ = fits): PLAN_STALE ✓, PLAN_EXPIRED ✓, PLAN_ALREADY_USED ✓, PLAN_BINDING_ACTOR ✓, PLAN_DENIED ✓, APPROVAL_REQUIRED ✓, HUMAN_APPLY_REQUIRED ✓, APPROVALS_PENDING_LIMIT ✓, REAUTH_REQUIRED ✓, APPROVAL_EXPIRED ✓, BREAK_GLASS_REQUIRED ✓, OUTCOME_UNKNOWN ✓, IDEMPOTENCY_KEY_REUSED ✓, MIGRATION_CHECKSUM_MISMATCH ✓, MIGRATION_LINT_BLOCKED ✓, MIGRATION_EXECUTION_FAILED ✓, VERIFICATION_FAILED ✓, SCHEMA_FINGERPRINT_MISMATCH ✓, STAGING_EVIDENCE_MISSING ✓, POLICY_DENIED ✓, BACKUP_REQUIRED ✓, INSUFFICIENT_SCOPE ✓, DATA_READ_NOT_PERMITTED ✓, TARGET_IDENTITY_MISMATCH ✓, QUERY_TIMEOUT ✓, RATE_LIMITED ✓ (poll from details), INTERNAL ✓, and the contradictions:

| Code | Class | Problem |
|---|---|---|
| `MIGRATION_DEPENDENCY_UNVERIFIED` (`error-guidance.ts:128`) | `wait` | `wait` means "observe, do not repeat"; the remediation asks for an action (verify the dependency, then plan again): `fix_input`/`replan` |
| `OPERATION_CONFLICT` (`:84`) | `wait` | remediation says "repeat the request once it finished", which `wait` forbids by definition (`resolution.ts`) |
| `STAGING_EVIDENCE_UNREACHABLE` (`:215`), `NODE_OBSERVATION_STALE` (`:395`) | `retry` | catalog `retryable: false`; an agent sees `retryable:false` and `resolution.kind:retry` in the same body. The test whitelists the contradiction instead of resolving it |
| `APPROVAL_COOLING_PERIOD` (`:57`) | `retry` | remediation: "with a fresh re-authentication (a person only)"; an agent cannot retry it: `ask_human` |
| `MIGRATION_INCOMPLETE` (`:173`) | `ask_human` | the operation resolution for the same situation is `replan` with `migration_resume_plan` (`views.ts`); one situation, two next steps |
| `CLIENT_METADATA_INVALID` (`:284`) | `retry` | remediation: "correct or republish"; `fix_input` |

**Fix:** correct the classes; make the test assert `retryable ⇔ kind ∈ {retry, wait}` without a whitelist, and the `wait` remediations free of "repeat".

### P3-1 Guidance for grant-scope refusals nudges toward a wider consent · CONFIRMED (text)

`TARGET_NOT_IN_GRANT` and `TIER_NOT_PERMITTED` (`error-guidance.ts:255-264`)
say "Ask your human for a new consent that includes the target / with this
tier". Not unsafe (a person consents, and target-level cases are concealed
as `TARGET_NOT_FOUND` before these codes), but for a nonprod agent it reads
as "ask for production". Suggest: "This grant does not cover it. Report it to
your human; a wider consent is their decision, and only if the task needs
it."

### P3-2 `plan_explain` resolution `none` for "apply it now" · CONFIRMED (code)

`views.ts` `explainPlan`: an active `allow` plan or a `require` plan with only
an approval requirement answers `kind: none`, reason "Apply it with
plan_apply". `none` is defined as "nothing to do". Either a dedicated kind
(open set allows it) or keep `none` and say so in the schema description.

### P3-3 Tool-list bound set at the measured value · CONFIRMED

The new whole-list bound is 220 000 characters; the served list measures
**213 867** (37 tools; the seven wave-M tools 29 259). 2.8 % headroom: the
next additive field fails the test. The Wave 7 budget raise 150 000 → 175 000
is justified by the measured 157 866 and by the new whole-list bound, which
did not exist; but ~53 000 tokens for a full grant is large for an agent:
consider trimming descriptions (the operation and plan outputs repeat the
`Operation` schema across six tools).

### P3-4 Smaller points · CONFIRMED (code)

- `views.ts` re-implements `PAST_APPROVAL_WINDOW`
  (`packages/operations/src/approval-window.ts:21`) inline for
  `approval_expires_at`. Same formula today, DB clock (`clock_timestamp`
  vs. `created_at`/`not_before`) consistent with the worker; but two copies
  drift. Export one expression.
- `withVerificationResults` (`apps/server/src/interfaces/mcp/registry.ts`)
  runs on **every** tool result, not only `operation_get`; harmless today
  (other outputs strip the key) but a future strict output with
  `verifications` would raise `output_contract_violation`. Apply it only for
  `operation_get`.
- `bundles()` (`packages/application/src/migrations.ts`) silently ignores a
  malformed REST cursor and returns the first page (truthful reads: refuse
  with `VALIDATION_FAILED`). Over MCP the cursor is sealed, so REST only.
- `nextAction` of a canceled operation changes from `none` to `replan` after
  a rejection or expiry: a semantic change of an existing v1 field (the enum
  value existed). The Web App and CLI render it (`plan-page.tsx:691`,
  `operation-page.tsx:200`, `apps/cli/src/output/views.ts:375`); fine, but
  state it as a behavior change in the PR body.
- `ingestRef` authorizes the project twice (`#projectRef` + `#project`, then
  `ingest` again); one extra lookup, no correctness issue.

## What was checked and held (no finding)

- **bundle_ingest:** same `ingest` use case as REST/CLI (validation, hashing,
  quota, audit); input `BundleSubmissionSchema` and the 16 MiB bundle body
  tier like `migration_plan`; file layout checked by the shared bundle
  validator (no path from the client is used as a path); nothing is planned
  or executed; stored bundles still need `migration_plan` → policy
  (`migration.staging-evidence`, `migration.agent-production`) →
  `plan_apply` → human approval on production. Not offered to restricted
  grants (AGT-6; confirmed in `tools/list` for a target-restricted grant).
- **migration_resume_plan:** creates a `migration.resume` plan only; the
  kind is in `AGENT_PRODUCTION_KINDS` (`packages/policy/src/catalog/migrations.ts:22,32`),
  so an agent's production resume requires a human approval. No bypass.
  (Resume is not in `MIGRATION_KINDS`, so the staging-evidence rule does not
  apply to it; pre-existing for people as well, out of AGT's scope.)
- **whoami:** only the caller's own identity id, client, grant id, scopes,
  restrictions (≤ 200 target ids of its own grant) and a count; no token,
  no secret (probe output inspected).
- **Concealment:** probes listed in P2-2; PERMISSION_DENIED details appear
  only after the engine's concealment step (`engine.ts:714-788` returns
  `*_NOT_FOUND` with `concealed` first) and name only catalog facts.
- **planId filter:** added to the same visibility-filtered scan; a grant
  that cannot read the plan's target gets `[]` (probe).
- **Approval block:** `expiresAt` from the DB (`created_at`, latest approved
  `not_before`, `clock_timestamp` domain) matches the worker's expiry
  predicate; rejected vs. expired vs. withdrawn distinguished correctly;
  replan after rejection/expiry is correct: the lifecycle test shows the plan
  consumed and `plan_apply` returning the same canceled operation.
- **`needs_attention` advice (suspected, refuted):** the resolution of a
  `needs_attention` operation suggests `migration_verify`, and
  `migration.verify` declares the same `target:<id>:schema` domain
  (`reverify.ts:375`). The probe (stuck operation forced to
  `needs_attention` holding the domain lock, then `migration_verify` by the
  agent) shows the verify operation `queued`, then `succeeded` after one
  worker pass: it is not blocked. The advice is usable as written.
- **blockedBy:** only `needs_attention`/`needs_reconciliation` of the
  operation `waitingFor` already names; no new id is revealed.
- **plan_explain texts:** rule messages and remediations are server-written
  templates (ids, enums), the same text `plan_get` already returns; verification
  failure `object` is marked untrusted.
- **Contracts:** additive only (`PlanRead` ⊇ `PlanView`, new optional
  fields, new routes); 41 released MCP tool versions unchanged, 16 newly
  pinned (append-only); catalog digests re-pinned with reasons.

## Commands and results

| Command | Result |
|---|---|
| `git diff --stat origin/main...HEAD` | only AGT's 4 commits |
| `bun run typecheck` | pass (29/29) |
| `bun run check` | pass (2481 files) |
| `bun run boundaries` | pass |
| `bun run golden:check` | pass (16 files locked) |
| `bun run golden:history origin/main` | pass: 453 vectors unchanged, 21 frozen bundles identical, 41 tool versions unchanged, 16 newly pinned |
| `bun run verify:generated` | pass (10 files) |
| `bun run secrets` | pass |
| `apps/server` unit (`vitest run test/`) | 218 pass |
| `packages/contracts` unit | 229 pass |
| `apps/server` MCP integration (`test/mcp-*.int.test.ts`, PG 17) | 8 files, 82 pass (`mcp-adversarial`, `mcp-agent-tools`, `mcp-data`, `mcp-evals`, `mcp-lifecycle`, `mcp-plans`, `mcp-replay`, `mcp-smoke`); the other 29 integration files were not run |
| Scratch probe (not committed): cross-tier and target-restricted reads, PERMISSION_DENIED vs. concealment, scoped-role whoami | 4 probes pass; outputs quoted in P1-1, P2-2 and "checked and held" |
| `bun run mcp:conformance`, browser lab (`walkthrough/up.sh`) | NOT EXECUTED (time; Docker Hub rate limits delayed the setup) |

Environment note: `tooling/dev/cloud-session.sh` failed twice on Docker Hub
`429 Too Many Requests` for the pinned images; pulled with backoff, then the
script succeeded. No real host was contacted; no ExponetDB, Coolify,
Supabase or REOSA connector was used.

## Addendum: re-review of the fix delta (2026-12-05)

| | |
|---|---|
| Reviewed | `ed63eb0..ee7a25f` on `feat/maturation-agent-experience`; AGT's own commits are `a4ca0ba`, `bef351b`, `5f344d3`, `ee7a25f` (the rest of the range is the merge of `main`/#79 and the integration branch, `bc647f7`, not reviewed again) |
| Method | diff `bc647f7..ee7a25f`; a git worktree at `ee7a25f`; a scratch probe against real PostgreSQL 17 (not committed); the suites below |

### Final verdict: **merge**

All P1 and P2 findings are fixed and have tests. The new surface
(`migration_validate`, `plan_list`, `PLAN_DENIED` as an error, `failure`,
`clientId`, `pending[].planned`, `selfApproval`/`applyBefore`, idempotent
withdraw) gives an agent no new power and conceals what it must. The
remaining points are P3 and can follow.

### Original findings

| Finding | Status | Evidence |
|---|---|---|
| P1-1 whoami refuses scoped-role agents | **Fixed** | `currentCredential` admits at any scope (`#admit`). Probe: the agent of a viewer bound to one target gets its own identity, client, grant, scopes and restrictions; no other identity or target appears. `mcp-agent-tools.int` covers a project-bound developer over MCP and REST |
| P2-1 PERMISSION_DENIED always `ask_admin` | **Fixed** | `byReason`: `human_only`, `client_kind`, `grant_restriction` → `ask_human`; `tier_unknown` → `ask_admin`; `role` and no reason keep `ask_admin` with the catalog text. `remediation` and `resolution` both follow the reason (`problem.ts`); the test covers every reason |
| P2-2 missing unit tests, weak assertions | **Fixed** | `packages/application/test/agent-views.test.ts` (311 lines: `explainedDenial`, `approvalOf`, `nextActionOf`, `resolutionOfOperation`, `failureOf`, `explainPlan`); `mcp-verification-results.test.ts` (truncation at 5 runs × 10 failures, `failuresTotal`); the cross-tier case uses a real production plan; the resume refusal asserts `NOT_FOUND` |
| P2-3 contradictory classes | **Fixed** | The test is now `retryable ⇔ kind ∈ {retry, wait}` for every code and every `byReason` entry, with no whitelist, plus "no repeat/again in a wait remediation". Spot checks: `MIGRATION_DEPENDENCY_UNVERIFIED`, `MIGRATION_INCOMPLETE`, `MAINTENANCE_WINDOW_REQUIRED`, `NODE_OBSERVATION_STALE` → `replan`; `OPERATION_CONFLICT`, `AUDIT_CLOCK_SKEW` → `retry`; `TOKEN_EXPIRED` → `fix_input`. `APPROVAL_COOLING_PERIOD` stays `retry`; its text now says only a person meets it, which is acceptable because an agent never applies a critical plan |
| P3-1 consent-widening wording | **Fixed** | "a wider consent is their decision, and only if the task needs it" |
| P3-2 `none` for "apply now" | Kept, documented | acceptable |
| P3-3 list headroom | **Fixed** | 208 484 / 220 000, reached by shortening descriptions; the cap was not raised (see R-3) |
| P3-4 small points | **Fixed** | one `approvalWindowStart()` shared by the expiry job and the read; the summary is only on `operation_get`; a malformed bundle cursor answers `VALIDATION_FAILED` |

### New surface: checked

- **`migration_validate`** (`POST /targets/{t}/migrations/validate`, action `migration.validate` = `migrations.read` on the **target**). It reads no target database, stores nothing and opens no plan. It calls the same `lintProject` as `migration_lint` with the same bounds: at most 50 bundles, the 16 MiB bundle body tier, rate class `read`. Probe with a nonprod-only grant:
  - On staging it returns the aliases (`["owner"]`) and the lint.
  - The graph errors name only the ids the caller sent (`MIGRATION_DEPENDENCY_UNKNOWN [own id, unknown dependency]`).
  - Production and an unknown target both answer `TARGET_NOT_FOUND`, the same text.
- **`plan_list`** (`GET /plans`, unchanged visibility filter `#mayRead` per plan, slim items). Probe:
  - The nonprod-only grant sees only `nonprod` plans.
  - With `target` = production it gets `TARGET_NOT_FOUND`.
  - It does not see installation or registry plans (null tier), because a restricted grant covers no non-target subject.
  - See R-1 on `actor: self`.
- **`PLAN_DENIED` over MCP**:
  - The error carries `planId`, of a plan the caller just created, and `details.rules`.
  - Rule ids are regex-filtered catalog values, at most 32; no message, fact or SQL is included.
  - Probe: `details: {rules: ["migration.staging-evidence"]}`.
  - The tool version is `migration_plan` 2, which is not yet released on `main`, so changing a result to an error is not a break of a released version.
- **Idempotent withdraw.** Probe:
  - Withdrawing the creator's own plan again returns the plan, and no audit entry is written again.
  - Withdrawing **another person's** withdrawn plan is refused with `PLAN_BINDING_ACTOR` (`sameCaller` is checked after `#authorize`).
  - A different grant of the same identity and client is treated as the creator, which is consistent with the plan binding.
- **`failure`** is catalog text only, never stored exception text. `changedBindings` is regex-filtered, at most 32.
- **`clientId`** on operations and the `client` filter run inside the existing visibility filter. Probe: an unknown `cli_` id returns `[]`.
- **`pending[].planned`** comes from plans and unfinished operations of the same target. It is a boolean that `migrations.read` on that target already covers.
- **`selfApproval`** is read from the effective `approval.self-approval` parameter at the plan's target, which a caller who can read the plan can see. `applyBefore` is the plan's own expiry.
- **Pins and goldens.** `golden:history origin/main`: 41 released tool versions unchanged, **38 newly pinned** (append-only), 453 vectors and 21 frozen bundles identical. The newly pinned versions come from shortened shared schema descriptions, which raise every tool's digest. That is legitimate, but it is churn, and see R-3.

### Remaining (P3, none blocking)

- **R-1 `plan_list {actor: self}` is identity-wide, not client-wide · CONFIRMED.** For the agent the probe listed the person's Web App plans (`clientId: null`), including registry plans with no tier, next to its own. The description "A lost plan id: state active, actor self" implies "mine". A plan of another client answers `PLAN_BINDING_ACTOR` on apply, so nothing unsafe follows; this is the same visibility REST `GET /plans` already gives a CLI token. Suggest a `client` filter, as on `operation_list`, or wording that says "your identity's plans through any client; yours carry your clientId (whoami)".
- **R-2 Stale authoring guide · CONFIRMED.** `packages/contracts/src/mcp/resources.ts:162-166` and `exponetdb-docs/05-mcp/resources/migration-authoring.md:95` still say "no tool lists the aliases, so ask your human" and offer `migration_lint` only for grants covering both tiers. `migration_validate` now does both for any grant on the target. Agents read this resource.
- **R-3 Descriptions shortened past usefulness.** `OperationNextAction` became "What a person does next (resources.md, Operations)". `entityId` lost its pattern text, and `ObservationSource` and `ActorSchema.via` lost their meanings. An agent cannot read `resources.md`. The trade was made to fit the 220 000 bound; prefer trimming repeated operation schemas over the definitions agents need.
- **R-4 `migration_validate` is an authorization choice for the owner.** It lets a target- or tier-restricted grant lint against project state (the aliases, and graph checks against the stored stream), although AGT-6 keeps the project tools from such grants. The probe shows nothing beyond the aliases and the caller's own ids leaks. Record it as a provisional decision (AGT-7) in `decisions.md` rather than only in the §7 table.
- **R-5 `planned` can be stale for up to one expiry-job interval.** The SQL counts `state = 'active'` without `expires_at > clock_timestamp()` (`packages/migrations-engine/src/reads.ts`). Add the predicate.
- **R-6 Text after an idempotent withdraw.** The server line for a withdrawn plan still ends "Apply it with plan_apply." (`registry.ts` `serverLines` checks only `decision`). Use "state withdrawn: it cannot be applied".
- **R-7 Lint `message` is not marked untrusted.** It can echo identifiers from the submitted SQL. This is not new: `migration_lint` already has it. It is the caller's own input, so the risk is low; mark it for consistency.

### Commands and results at `ee7a25f` (worktree)

| Command | Result |
|---|---|
| `bun run typecheck` | pass (29/29) |
| `bun run check` | pass (2487 files) |
| `bun run boundaries` | pass |
| `bun run golden:check` | pass |
| `bun run golden:history origin/main` | pass: 453 vectors, 21 frozen bundles unchanged; 41 released tool versions unchanged, 38 newly pinned |
| `bun run verify:generated` | pass (10 files) |
| `bun run secrets` | pass (3537 files) |
| `packages/contracts` unit | 231 pass |
| `packages/application` unit | 90 pass |
| `apps/server` unit | 221 pass |
| `apps/server` MCP integration (`test/mcp-*.int.test.ts`, 8 files, PG 17) | 89 pass |
| Scratch probe (validate across tiers, PLAN_DENIED, planned, plan_list self/any/prod, withdraw by creator/other person/same identity, scoped whoami, client filter) | pass; outputs quoted above |
| conformance, browser lab, the 29 non-MCP integration files | NOT EXECUTED |
