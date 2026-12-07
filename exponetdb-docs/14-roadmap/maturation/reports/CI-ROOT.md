# Workstream CI-ROOT: root causes of two intermittent CI failures on `main`

| | |
|---|---|
| Branch | `fix/maturation-ci-root-causes`, from `origin/main` `9afc6cf0` |
| Date | 2026-12-07 |
| Scope | tests and the test kit only; no product code, contract, bundle or frozen file changed |
| Accepts | nothing; no gate is passed by this work |

Labels as in the initiative's [README](../README.md): **IMPLEMENTED**, **TESTED LOCALLY**,
**NOT EXECUTED**.

## 1. Failure A: `http-registry.int.test.ts`, health `degraded` instead of `healthy`

**Symptom** (main push `57e6f039`, job "PostgreSQL integration", job id `146294683287`). Three
tests failed: "registers a nonprod target … health, schema, drift and findings" (health
`state: 'degraded'`, line 472), "the SDK against a live listener … findings" (`'drift'` missing)
and "pagination and organization visibility" (no finding).

**Only one failure is real; two are its echo [OBSERVED].** The first test failed at the health
assertion, before its drift check (`POST …/drift-checks`) that opens the drift finding. The two
later tests read that finding; without it they fail. No separate drift defect exists.

**Root cause: test isolation, not a product bug [OBSERVED].** The health reducer
(`packages/diagnostics/src/reducer.ts`) turns these conditions into `degraded`:
`connections_high`, `stalled_sessions`, `idle_in_transaction` (≥ 10 s), `long_running` (≥ 30 s),
`lock_waits` (≥ 10 s), `xid_age_high`, and failed identity, settings or activity reads. The
activity read (`packages/postgres/src/probes.ts`, `ACTIVITY`) reads `pg_stat_activity` of the
**whole server**, every database. The test servers are shared by every suite of a run, and CI runs
two packages at once. Two sources put the server into a condition while `http-registry` sampled:

1. **Suites that create conditions on purpose.** `packages/postgres/test/probes.int.test.ts`
   holds 60 sessions idle in a transaction for 11 s, and a lock holder and waiter for 11 s, on
   each server (pg17 included); migration suites hold table locks in open transactions. In the
   failing job the `postgres` package (23:33:14, 98 s, `probes.int` 79 s) ran while the `server`
   package (23:32:38, 301 s) ran. The diagnostics suite already knew this (its local
   `quietCluster`); `http-registry` asserted `healthy` without it.
2. **The test kit's own coordination locks.** `withClusterTurn`, `withRolesHeld`/role
   provisioning, `withStatementStatistics`, the verifier-password lock (held exclusively by the
   rotation suite for its whole file, 64 s on CI, while every other target file waits on it
   shared), the template lock and `runAsSuperuser(…, lock)` all waited in `pg_advisory_lock*`: a
   heavyweight lock wait (`wait_event_type = 'Lock'`), so any suite waiting 10 s for its turn was
   itself a `lock_waits` condition for every target on that server. A pg_stat_activity monitor
   during one full local `bun run test:integration` logged 115 one-second samples of such waits
   (`postgres` database, `Lock/advisory`, up to about 50 s), next to the 60 `idle-tx` sessions of
   `probes.int`.

Whether health should judge the sessions of other databases is a product question, not decided
here: connections are cluster-wide, and a long transaction in another database holds back the
horizon of shared catalogs, so the cluster-wide read is defensible; health.md §3 does not state
the scope. It is recorded for the owner as
[OD-101](../../../00-product/open-decisions.md#od-101-scope-of-the-session-conditions-of-target-health)
(`[OPEN: OD-101]` in health.md §3); nothing is changed.

**Fix — IMPLEMENTED, TESTED LOCALLY (PostgreSQL 16, 17, 18).**

- `@exponetdb/testkit` `waitForQuietServer(server)` (from the diagnostics suite's
  `quietCluster`, now shared): waits until no session is within 8 s of a condition (idle in a
  transaction or a lock wait for 2 s, active for 20 s) and the client backends stay under 60 % of
  the usable slots; it fails with the sessions, never passes, if the server stays busy 40 s.
  `http-registry` calls it right before `observation.sampleHealth()`; the diagnostics suite uses
  it instead of its own copy.
- `@exponetdb/testkit` `acquireAdvisory`/`releaseAdvisory` (`src/advisory.ts`): every kit lock
  waits by polling `pg_try_advisory_lock*`, so a waiter is an idle session, never a lock wait. An
  exclusive request first takes a gate (the same number in the two-`int4` key space) and keeps it
  until it holds the key; a shared request passes the gate before it tries the key, so a waiting
  exclusive request is not starved by later shared ones, as with the queue of a blocking wait.
  `packages/testkit/test/advisory.int.test.ts` (new `test:integration` of the kit) proves on
  PostgreSQL 17: a waiter is never `wait_event_type = 'Lock'` and gets the lock when it is free;
  shared holders together, an exclusive one apart; no new shared holder while an exclusive one
  waits.
- The test-isolation rules in
  [`local-development.md` §5](../../../12-operations/local-development.md) name both.

**Evidence.**

| Run | Result |
|---|---|
| Original code, `http-registry.int.test.ts` four times while a session on pg17 idles in a transaction in 25 s cycles (what `probes.int` does) | 2 of 4 runs fail with exactly the CI assertions: `"state": "degraded"`, `expected [] to include 'drift'`, `expected 0 to be greater than or equal to 1` |
| Fixed code, same load, six times | 6 of 6 pass (24 to 27 s a run, the wait included) |
| Full `bun run test:integration`, monitor on pg17 (one-second samples of sessions in a condition) | before (original kit; the run's `http-registry` result does not count, the file was edited mid-run): 115 samples of kit advisory-lock waits up to about 50 s, plus the 60 `idle-tx` sessions of `probes.int`. After: **0** lock waits; only the 60 `idle-tx` sessions and a `COPY FROM` of the performance suite (5 samples); every package passes (§4) |

## 2. Failure B: VC-015 "is read in linear time" (`packages/postgres/test/verify-checks.test.ts`)

**Symptom** (main push `53eceba3`, job "TypeScript", job id `146226774986`):
`expected 8.04926620000001 to be less than 8`. It is the growth ratio, not a time in
milliseconds (the task said "8.05 ms").

**Root cause: the measurement [OBSERVED].** The test took the best of four runs of 50,000 spaces,
then the best of four runs of 200,000, and required `large / max(small, 5 ms) < 8`. Locally
50,000 takes about 1 ms (floored to 5) and 200,000 about 4.7 ms, a ratio near 1. On CI the best
of the four large runs was about 40 ms: all four, measured back to back after the small block,
fell into one burst of CPU starvation of the 4-vCPU runner running the whole workspace's unit
tests. Best-of-N does not help when the burst covers the whole block of one size. The
implementation is linear (VC-015 fix stands).

**Fix — IMPLEMENTED, TESTED LOCALLY.** The sizes are 25,000 and 200,000 (eight times the input:
linear ≈ 8, measured 8; quadratic 64 in theory, 40 to 63 measured). They are measured in nine
pairs, back to back, alternating which goes first, and the growth is the **lowest per-pair
ratio** (`large / max(small, 1 ms)`): a burst slows both runs of a pair it covers, so only a burst
that hits the large and not the small run of every pair reads as growth. The bound is 24,
between linear and quadratic; the absolute bound (200 ms for 200,000) stays. A pair whose large
run exceeds the absolute bound ends the loop, so a quadratic expression fails in about 14 s,
not minutes. The failure message lists every pair. The bound was not raised to make noise pass.

**Evidence.**

| Experiment | Result |
|---|---|
| The deliberately quadratic expression `(.*?)\s*$` put back in `src/parser/verify-checks.ts` (local only, reverted) | fails: `pairs (ms, small/large): 208.63/13092.07: expected 62.75 to be less than 24` (14 s); with the first version of the fix 341.55/13498.14, 39.5 |
| Linear (current) expression | passes; 46 alternating rounds of old and new procedure during a full `bun run test`, and 25 rounds under synthetic bursty load: 0 failures of either (this container did not starve the old procedure enough to reproduce CI) |
| Replay with real timings and a modeled contiguous starvation burst (CPU share 10 % for 200 ms or 400 ms, 5 % for 1 s or 3 s), burst start swept over 61 offsets | old procedure fails at 1, 2, 3 and 3 offsets; new procedure 0 at every offset (a first version with the ratio of the minima still failed one case, a long burst starting after the first fast small run; the per-pair ratio closes it) |

`packages/postgres/test/cluster-global.test.ts` "takes linear time on the %s family" measures the
same way (best of seven per size, sizes in blocks) with a 25 ms floor; it has not failed, but it
has the same structure. Not changed here.

## 3. Note: `http-performance` "serves the sampled statement statistics with the sampler state"

On a long-lived dev container started with the default `pg_stat_statements.max` (5000), the
statement seen once by the first sample can be evicted (least used) before the second.
**IMPLEMENTED, NOT EXECUTED on a 5000-entry server:** the test now resets the statistics first,
under `withStatementStatistics(pg17, 'reset')` (exclusive against every other suite's sampling
window), then samples twice as before; it still needs the statement in both samples and the delta
12. It passes on the 50,000-entry servers of `tooling/dev/targets.sh`. A server recreated by
`targets.sh` (or `cloud-session.sh`) remains the real remedy.

## 4. Checks

| Check | Result |
|---|---|
| `bun run check` | pass (2,686 files) |
| `bun run typecheck` | pass (29 of 29) |
| `bun run boundaries` | pass |
| `packages/postgres` `verify-checks.test.ts` | pass (10) |
| `packages/testkit` `test:integration` | pass (3) |
| Full `bun run test:integration` (PostgreSQL 16, 17, 18; fixed code) | pass: 14 packages, 2397 tests, 0 failed |

`bun run test` (unit) in this container fails only `@exponetdb/tokens` (`contrast`, `theme`):
the pinned Playwright headless shell is not installed here (`browserType.launch: Executable
doesn't exist`); environmental, unrelated to this change.

## 5. Review REV-CIR (on `f7119db0`) and its fixes

| Finding | Fix | Evidence |
|---|---|---|
| P2-1: VC-015 ended the loop after the first pair whose large run exceeded 200 ms, so one stall failed the test (where the old best-of-four passed) | The loop ends early only after **two** slow pairs, or at once when one large run exceeds 2 s (ten times the absolute bound; review round 2, R2-P3-1: a quadratic case after two pairs took about 26 s against the 30 s unit timeout); the growth stays the lowest per-pair ratio | One 250 ms stall injected into the first large run (local, reverted): `f7119db0` fails (`2.52/255.40`, growth 101.3), the fix passes 3 of 3. The quadratic `(.*?)\s*$` still fails: `209.18/13205.27 207.96/13137.05`, growth 63.1, in 27 s; after round 2 (end at once past 2 s) it fails after one pair: `209.14/13306.57`, growth 63.6, in 14 s, and the single stall still passes 3 of 3 |
| P3-1: the shared path of `acquireAdvisory` released its gate without `finally`; `verifierLoginTurn` forgot a failed client without ending it. Either could leave a lock held by a live session and hang `withVerifierPasswordHeld` | Gate released in `finally`; a client given up on is ended (`drop`); `verifierLoginTurn` takes an optional session factory (tests) | New `advisory.int` cases. **Regression tests** (fail on the `f7119db0` code): "shared try fails" finds `ShareLock` on the gate, and the verifier case finds the given-up session alive. **Coverage** (the `f7119db0` code already handled it): "exclusive try fails" passes there when run alone (in the full file it timed out behind the gate the shared case leaked) and "two exclusive waiters" passes there. With the fix 7 of 7 pass (review round 2, R2-P3-2) |
| P3-2: limits of the primitive undocumented | `advisory.ts` states them: no order among exclusive waiters, no deadline, no reentrancy (one request per key and session) | New case: two exclusive waiters, one at a time, neither a lock wait |
| P3-3: the bound 24 lets an `n^1.5` algorithm (ratio about 22.6) through the ratio check | Left as is, by the review's advice: the absolute bound (200 ms for 200,000) is what catches a slow super-linear reading; the ratio check is aimed at quadratic | — |
| P3-4: the scope question | [OD-101](../../../00-product/open-decisions.md#od-101-scope-of-the-session-conditions-of-target-health), with the review's note that the activity notes carry no `datname` | — |

Checks after the fixes: `bun run check`, `typecheck` (29 of 29) and `boundaries` pass; `turbo run
test:integration` of `testkit` (7), `diagnostics` (529) and `postgres` (498) together, two at a
time as on CI: pass; `verify-checks.test.ts` 20 times while those suites ran: 0 failures.
