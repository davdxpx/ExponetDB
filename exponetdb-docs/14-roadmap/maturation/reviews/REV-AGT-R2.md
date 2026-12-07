# REV-AGT round 2: review of AGT round 2 (UXT-5 round 2)

| | |
|---|---|
| Reviewed | `20759eb` on `feat/maturation-agent-experience` (contains `main` `694e65c`; AGT's single commit `20759eb`, AGT.md §9) |
| Date | 2026-12-06 |
| Reviewer | REV-AGT (adversarial; did not write the change; no code fixed) |
| Method | diff `20759eb^..20759eb`; a worktree at `20759eb`; an annotation dump of every tool against its action's effect and use case; function-level probe of `failureOf`; the suites below |

## Verdict: **merge after one fix (P2-1)**

The annotations are correct for every write tool, `actor.agent` matches the
policy's own fact and feeds no decision, `TARGET_NOT_FOUND` stays identical
for hidden and unknown targets, and the `operation_list` change is versioned
and documented. One new text states "nothing ran" for operations where that
can be false (P2-1); it is a one-line condition. The rest is P3.

## Focus points

### (1) Annotations per tool · CONFIRMED

The dump, with each tool's name, action effect, `readOnlyHint`,
`destructiveHint`, `idempotentHint` and `openWorldHint`, gives:

- **Not read-only:** every tool whose action is not a read:
  - `drift_check`, `migration_plan`, `migration_rollback_plan`,
    `migration_resume_plan`, `plan_withdraw`, `operation_cancel` and
    `bundle_ingest` (`control_record`);
  - `migration_verify` and `plan_apply` (`consequential`);
  - `advisors_run`, which now carries `recordsHistory`.
- **`plan_apply`** is the only tool with `destructiveHint: true`, which is
  right: it is the one tool that runs SQL on a target.
- **No write tool claims `readOnlyHint`.** A client therefore cannot
  auto-approve a write on the strength of a hint.
- **The new contract test** (`packages/contracts/test/interfaces.test.ts`)
  checks for every tool that `readOnlyHint` is true exactly when the effect
  is `read` and the tool is not `recordsHistory`, and that `openWorldHint`
  is true exactly when the output has untrusted fields.

Residuals: P3-1 to P3-3.

### (2) `actor.agent` · CONFIRMED

- **The predicate is the policy's own.** `views.ts` `actorOf` sets
  `agent = !(kind === 'human' && (via === 'web' || via === 'cli'))`. This is
  the policy fact `agent` in `packages/policy/src/facts.ts:44`, evaluated on
  the stored `client_kind`.
- **The classification holds in both directions:**
  - A person through the Web App or the first-party CLI is `false`.
  - An MCP client, a third-party OAuth client on `/api` (`via: rest`) and a
    service account (`via: ci`) are all `true`, exactly as the policy treats
    them.
  - No person through a first-party client can be marked an agent.
  - No agent can be marked a person: `via` is the stored client kind of the
    authenticated principal, never caller input.
- **Nothing decides on it.** `grep` finds no use of `actor.agent` in policy,
  auth, operations or the application; it is a read field only. C-7 is
  untouched.
- **One inconsistency (P3-4).** The Web App approvals page warns on
  `actorClient === 'mcp'`, not on `agent`. An API-key or service request is
  `agent: true` but gets no warning there.

### (3) `TARGET_NOT_FOUND` · CONFIRMED

Only the catalog remediation text changed (`errors.ts`). It is one static
string, the same for a concealed and an unknown target, on REST and in both
MCP eras, because both build it from the catalog. It names `whoami` and
reveals nothing about the subject. Existence timing is unchanged: the
adversarial suite's "answers a target outside the grant and an unknown one
in the same time class" passes.

### (4) `operation_list` shape · CONFIRMED, not breaking

`withoutMigrationDetail` drops `migrations` and `verifications` from the MCP
items only:

- REST `GET /operations` is unchanged.
- Both fields were already optional in the output schema.
- `operation_list` moves from `toolVersion` 5 to 6, with a new pin.
- The change is documented in `operations-engine.md` and `tool-catalog.md`
  §10a.

A client pinned to version 5 sees the version change, as the versioning
rules intend. The tool-catalog table row was not updated (P3-5).

### (5) The 220 000 cap · CONFIRMED

The cap is a self-imposed contract-test bound
(`packages/contracts/test/mcp-tools.test.ts:181`), not a client limit.
Nothing is cut to meet it: the served list is built whole, and the test
fails if it grows. Headroom at `20759eb`: about 6 700 characters (3 %), as
reported.

The only server-side text truncation applies to catalog text in results,
not to the tool list. It uses `MCP_CATALOG_TEXT_CAPS` and is reported
(`truncated` lists the cut fields), so nothing near the cap is truncated
silently.

The headroom stays thin: every shared description edit costs every tool's
version, and this round re-pinned 37.

### (6) Protocol tests and replay transcripts · CONFIRMED

`mcp-protocol` (both eras), `mcp-replay` (the re-recorded
`plan-staging.modern`, `read-tour.modern` and `refusals.legacy` transcripts),
`mcp-adversarial` and `mcp-lifecycle` all pass in the full run below.
`golden:history origin/main`: 91 released tool versions unchanged, 37 newly
pinned (append-only); 453 vectors and 21 frozen bundles identical.

## Findings

### P2-1 The requester-cancel text ("nothing ran") is applied to operations the executor aborted · CONFIRMED (function), PLAUSIBLE (end to end)

- **Where:** `packages/application/src/views.ts` `failureOf`. The N6
  condition is
  `errorCode === 'OPERATION_CANCELLED' && approvalOutcome !== 'rejected'`,
  with no check of the state or of who canceled.
- **Scenario:** the migration executor also records `OPERATION_CANCELLED`
  when its lease no longer holds:
  - `packages/migrations-engine/src/executor.ts:391`, `:469` and `:700`
    (inside a non-transactional run);
  - `packages/migrations-engine/src/kind.ts:722` (`not_applied` with no
    first error).

  Such an operation ends `failed` or `needs_attention`, possibly
  `partially_applied`. `failureOf` accepts these states.
- **Evidence:** `failureOf(state, 'OPERATION_CANCELLED', null, null, undefined)`
  returns, for `failed`, `needs_attention`, `verification_failed` and
  `canceled` alike:

  > "Canceled by its requester before it started; nothing ran and the plan
  > is consumed. Plan again if the change is still wanted."
- **Why it matters:**
  - For a lease loss in the middle of a non-transactional bundle, "nothing
    ran" is false and "plan again" is the wrong recovery (it should be a
    resume).
  - It is not the requester's cancel either.
  - `resolution` and `nextAction` still come from the state and stay right,
    but the failure text contradicts them (truthful reads, C-13 spirit).
- **Fix:** apply the requester text only when `state === 'canceled'` and the
  approval outcome is neither `rejected` nor `expired`. Better still, key it
  on the cancel event's actor being the requester. Add a unit case for
  `failed` and `needs_attention` with `OPERATION_CANCELLED`.

### P3-1 The read-only rule depends on a hand-set flag · CONFIRMED

The test reads "read-only exactly when effect `read` and not
`recordsHistory`", but `recordsHistory` is set by hand and nothing derives
it from the use case. Today it holds: the live reads of `schema_inspect`
and `schema_diff` store a schema snapshot (`currentSchema`,
`packages/diagnostics/src/schema.ts:87`), but that is an observation cache,
not history, and fine for MCP's "does not modify its environment". A future
read that records history without the flag would pass the test. Suggest an
action-level marker that the use case's write path asserts.

### P3-2 `sql_cancel` is `readOnlyHint: true` · CONFIRMED (low risk)

It stops a running query, the caller's own only. The action is a read, so
the rule makes it read-only. That is harmless, but it is not what the
"stores nothing" wording suggests: it changes something.

### P3-3 Pre-existing idempotent and destructive hints · CONFIRMED

- **`migration_verify`** says `idempotentHint: true`, but without an
  `idempotencyKey` every call creates a new operation, and on production an
  approval request.
- **`operation_cancel` and `plan_withdraw`** say `destructiveHint: false`,
  although each irreversibly consumes a plan; only ExponetDB records are
  affected.

All three are unchanged from `main`; record them or make them exact.

### P3-4 Two notions of "agent" in the approval UI · CONFIRMED

`apps/web/src/features/approvals/approvals-page.tsx:220` warns on
`actorClient === 'mcp'`. Use `actor.agent`, so a REST API-key or service
request gets the same note.

### P3-5 Tool-catalog table row for `operation_list` not updated · CONFIRMED

`exponetdb-docs/05-mcp/tool-catalog.md:185` still describes the items
without mentioning that the per-migration detail is gone. The §10a
paragraph does.

## Commands and results (worktree at `20759eb`)

| Command | Result |
|---|---|
| `apps/server` unit | 21 files, 239 pass |
| `apps/server` integration (`vitest.integration.config.ts`, all files, PG 16 to 18) | 39 files, 542 pass |
| `packages/contracts` unit | 233 pass |
| `packages/application` unit | 99 pass |
| `bun run golden:history origin/main` | pass: 91 released tool versions unchanged, 37 newly pinned |
| `bun run verify:generated` | pass |
| Annotation dump of all 39 tools; `failureOf` probe | as quoted |
| conformance, browser lab | NOT EXECUTED |

Docker stopped again during setup; `cloud-session.sh` and `docker start` of
the exited `exdb-*` containers restored it.

## Addendum: confirmation round on `d3820e0` (2026-12-06)

The fix is `0ee47e9` and the transcripts are `d3820e0`.

### Verdict: **merge** (P2-1 resolved)

- **P2-1 resolved.** `failureOf` now delegates `OPERATION_CANCELLED` to
  `cancelRemediation`:
  - The requester text appears only when the state is `canceled` and the
    cancel event's `detail.canceledBy` equals the operation's `actor_id`.
  - `failed`, `needs_attention` and `verification_failed` get a text by
    `applyOutcome`: plan again for `not_started` or `not_applied`, resume or
    reconcile (never replan from the start) for `partially_applied`, verify
    or fix forward for `applied`, and a person inspects for `unknown`.
  - A stray `canceledBy` cannot turn an executor abort into the requester
    text; the unit test checks every state and outcome.
- **`canceledBy` cannot be absent or spoofed in a harmful way:**
  - It is written in one place only, the requester cancel path
    (`application.ts:2772`, `detail: { canceledBy: actor.identityId }`),
    which already allows only the identity and client that applied the plan.
  - It is server data, never caller input.
  - An approver's rejection (`packages/auth/src/approvals.ts:598`) writes no
    `canceledBy` and gets the catalog text.
  - A requester cancel recorded before this change has no `canceledBy` and
    gets the catalog text, which is less specific but not false.
  - A lease loss never reaches the `canceled` state.
- **`nextAction` and `resolution` agree with the texts:**
  - `failed` + `not_applied` gives `replan` both ways.
  - `failed` + `partially_applied` gives `resume` and `replan` with "plan a
    resume", matching the text.
  - `needs_attention` gives `ask_human` with a text that names a person or a
    resume.
  - One residual (P3): `failed` + `applied` resolves `ask_human` while the
    text also offers `migration_verify`. The two are compatible, not
    contradictory.
- **Both eras are tested.** The new `mcp-agent-tools.int` case loops over
  `modern` and `legacy` for each state and asserts no "requester" or
  "nothing ran".
- **P3s:**
  - `migration_verify` is no longer `idempotentHint`.
  - v7 was re-pinned in place. That is legitimate: `origin/main` pins
    `migration_verify` 1 to 6 only, so v7 is unreleased.
    `golden:history origin/main` passes (91 released unchanged, 37 newly
    pinned).
  - The `destructiveHint` and `sql_cancel` rules are now written down in
    `tool-catalog.md`, and the reasons hold.
  - The `operation_list` table row is updated.

| Command at `d3820e0` | Result |
|---|---|
| `apps/server` unit | 21 files, 239 pass |
| `apps/server` integration, whole suite | 39 files, 543 pass |
| `packages/application` unit | 100 pass |
| `packages/contracts` unit | 233 pass |
| `bun run golden:history origin/main` | pass |
| `bun run verify:generated` | pass |
