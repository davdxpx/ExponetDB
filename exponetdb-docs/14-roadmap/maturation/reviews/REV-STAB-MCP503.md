# REV-STAB-MCP503: review of the `/mcp` 503 CONTROL_PLANE_DEGRADED change

| | |
|---|---|
| Reviewed | `345507c` on `feat/maturation-stability` (PR #91, head `c7fecfd`), plus a skim of `851ce78..c7fecfd` |
| Date | 2026-12-06 |
| Reviewer | REV-AGT (adversarial; did not write the change; no code fixed) |
| Method | code reading; scratch probes appended to `apps/server/test/mcp-protocol.test.ts` in a throwaway worktree (not committed); the regression test run with the fix reverted |

## Verdict: **merge**

The change is safe. It turns only `CONTROL_PLANE_DEGRADED` into a 503.
Refusals cannot reach that path, and nothing secret leaks. The regression
test fails without the fix and passes with it. One documentation defect
(P2) should be corrected in the same PR or right after it; the rest is P3.

## What was checked and held

- **Only a degraded Control Store maps to 503.** `errorCodeOf`
  (`apps/server/src/interfaces/http/request.ts:204`) returns
  `CONTROL_PLANE_DEGRADED` for exactly three errors:
  - a `ControlStoreError` with `control_store_unavailable`, `_timeout` or `_serialization_failure`;
  - an `AuditWriteError` `audit_append_failed`;
  - an error whose own code is `CONTROL_PLANE_DEGRADED`.

  Everything else escaping to the top-level catch stays a 500. Probe:
  `PERMISSION_DENIED`, `PLAN_STALE`, `TARGET_UNAVAILABLE` and
  `control_store_query_failed`, thrown at the edge, all answer **500 without
  `Retry-After`**. A target that cannot be reached is `TARGET_UNAVAILABLE`,
  never this code (C-29).
- **Refusals never reach the top-level catch.** The tool host catches every
  error of a tool's use case (`apps/server/src/interfaces/mcp/registry.ts:844`)
  and answers it as a 200 `isError` tool error with its own code. A
  permission, policy or stale-plan refusal therefore cannot become a
  retriable 503.
- **Audit failure.** The edge writes no audit itself (`edge.ts` has no audit
  call), so `AuditWriteError` can reach this path only from authentication,
  which is theoretical today. Inside a tool the mapping to
  `CONTROL_PLANE_DEGRADED` is pre-existing and the same as REST. The audit
  append runs inside the mutation's transaction
  (`packages/audit/src/writer.ts:195-212`), so the change is not committed.
  A retry cannot apply anything twice, and `plan_apply` is idempotent by
  `planId` anyway. The hint is futile while the outage lasts, but it is not
  unsafe.
- **No leak.** The body is a fixed text, `data: {code, requestId}`, no `id`.
  The probe threw an error whose message held a connection string, a
  SQLSTATE and the word "secret"; none of it appeared in the answer. The
  cause goes only to the log (`mcp.request_failed`).
- **Both eras.** Probe:
  - The legacy `tools/call` with authentication failing answers 503,
    `Retry-After: 5`, `-32603`, `data.code CONTROL_PLANE_DEGRADED`.
  - The modern era gives the same answer (the PR's test).
  - An SSE-only `Accept` gets the same JSON 503 (see P3-2).
  - A batch answers 503 while the store is down (see P3-3); it is not processed.
- **Regression test.** With `edge.ts` reverted to `345507c~1`, "answers 503
  CONTROL_PLANE_DEGRADED …" **fails** (`expected 500 to be 503`) and the 500
  case passes. With the fix, all 73 tests of `mcp-protocol.test.ts` pass.
- **The rest of `851ce78..c7fecfd` is test-only and weakens nothing:**
  - `TEST_CONNECTION_LIMITS` (serve and worker 120, gateway 60) is set only
    in `packages/control-store/src/testing` (`ensureTestRoles`, in one
    transaction after the product role SQL). The product
    `ROLE_CONNECTION_LIMITS` (`roles.ts:35`) and the bootstrap SQL are
    unchanged.
  - The CI and dev `max_connections=400` applies only to the test servers.
  - The cluster fingerprint test reads under `withClusterGlobalsFrozen`
    (SHARE locks on the shared role catalogs); it still compares two reads.
  - The activity cap test now counts only its own 60 sessions and still
    asserts the cap of 50 and `truncated`. A broken cap would still fail it.
  - The host and node worlds reuse one serve pool.
  - No test is skipped, and no assertion was loosened to accept 503.

## Findings

### P2-1 The documents say every `CONTROL_PLANE_DEGRADED` at `/mcp` is a 503; inside a tool call it is a 200 `isError` · CONFIRMED

- **Where:**
  - `exponetdb-docs/02-control-plane/error-model.md` (the `/mcp` table:
    "`CONTROL_PLANE_DEGRADED` | HTTP 503, `Retry-After`").
  - The new row of `exponetdb-docs/05-mcp/protocol-baseline.md` §5 ("while
    the request is served (authentication, **the request's own reads**;
    `53300` included) | 503").
- **Evidence (probe):** a `target_get` whose use case throws
  `control_store_unavailable` (53300) answers **HTTP 200**, `isError`,
  "Refused: CONTROL_PLANE_DEGRADED. Next step: Retry later…", and no
  `Retry-After`. Only failures outside the tool host answer 503:
  authentication, the grant read of `tools/list`, the edge's own reads.
- **Why it matters:** a client built from the documents waits for a 503
  that, for the most common case (a tool's own reads), never comes. The
  behavior itself is safe: the tool error carries `resolution: retry`.
- **Fix:** state both answers, the 503 before the tool runs and the 200
  `isError` tool error once it runs, or decide to make them one answer.
  Either way, correct "the request's own reads" in the baseline row.

### P3-1 Two retry intervals for one code · CONFIRMED

The edge sends `Retry-After: 5`. The tool error's resolution says
`pollAfterSeconds: 30` (`error-guidance.ts`, `CONTROL_PLANE_DEGRADED`). Use
one value. Under connection exhaustion (53300), the shorter 5 s also adds load.

### P3-2 The 503 has no JSON-RPC `id` and ignores an SSE-only `Accept` · CONFIRMED (pre-existing for the 500)

`rpcError` without `id` and a JSON body even when the client accepts only
`text/event-stream`. The baseline's 504 row carries the request's `id`;
for a single request the 503 could too.

### P3-3 A batch during an outage answers 503, not 400 · CONFIRMED

Authentication runs before the batch check, so a batch gets 503 and, once
the store is back, 400. This is harmless and costs one wasted retry.

### P3-4 The tool-call metric labels a degraded edge failure `INTERNAL` · PLAUSIBLE

`deps.metrics.toolCalls.inc({ outcome: ctx.outcome ?? 'INTERNAL' })`. When
the failure escapes after the tool was named, `ctx.outcome` is unset. Set
it to `CONTROL_PLANE_DEGRADED` in the new branch so dashboards tell an
outage from a bug.

## Commands and results (worktree at `c7fecfd`)

| Command | Result |
|---|---|
| `bun run typecheck` | pass |
| `apps/server` unit (`vitest run test/`) | 21 files, 239 pass |
| `mcp-protocol.test.ts` with the fix | 73 pass |
| `mcp-protocol.test.ts` "Control Store is away" with `edge.ts` from `345507c~1` | 1 fail (`expected 500 to be 503`), 1 pass |
| Scratch probe: legacy and modern eras, outage inside a tool, audit failure at the edge, four non-degraded codes, SSE-only Accept, batch, leak check | outputs quoted above |
| Integration suites, conformance | NOT EXECUTED (the change is edge-only and covered by the unit world) |
