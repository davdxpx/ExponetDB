# REV-CIR: adversarial review of workstream CI-ROOT (two intermittent CI failures)

| | |
|---|---|
| Reviewer | REV-CIR (independent session under the orchestrating session) |
| Reviewed | `fix/maturation-ci-root-causes` at `f7119db0` (3 commits on `origin/main` `9afc6cf0`) |
| Change set | `git diff origin/main...f7119db0`: 15 files, +459 −79; tests, the test kit and docs only |
| Frame | [CI-ROOT report](../reports/CI-ROOT.md), [`local-development.md` §5](../../../12-operations/local-development.md), [`health.md` §2–§3](../../../10-observability/health.md) |
| Date | 2026-12-07 |
| Accepts | nothing; no gate is passed by this review |

## Verdict: merge after one small fix (P2-1)

The diagnosis is right and the fixes address the causes, not the symptoms. No
assertion was removed, no product code changed, every check is green, and the
full integration suite passes. One problem blocks the merge as it stands: the
new VC-015 procedure stops after the first pair whose large run takes more than
200 ms. A single CPU stall on the first large run therefore fails the test,
where the old best-of-four procedure would have passed. That is the same CI
condition the change is meant to fix (**P2-1**, proven below). The fix is one
line. Everything else is P3.

| Open | Count |
|---|---|
| P0 | 0 |
| P1 | 0 |
| P2 | 1 (P2-1) |
| P3 | 6 |

## 1. Checks run by the reviewer

| Check | Result |
|---|---|
| `bun run check` | pass (2,686 files) |
| `bun run typecheck` | pass (29 of 29) |
| `bun run boundaries` | pass |
| `bun run golden:history origin/main` | pass: 453 vectors unchanged, 21 frozen Control Store bundles byte-identical, 138 MCP tool versions unchanged |
| `bun run verify:generated` | pass (10 files) |
| `git diff --stat origin/main...f7119db0` | only `*/test/**`, `packages/testkit/**` (test-only package), `vitest.integration.config.ts` and docs. No product source, contract, bundle or frozen file |
| Full `bun run test:integration` (PostgreSQL 16, 17, 18; `tooling/dev/cloud-session.sh`) | pass: 13 of 13 tasks, 2,397 tests, 0 failed (testkit 3, server 548, diagnostics 529, postgres 498, migrations-engine 295 …) |
| `packages/postgres` `verify-checks.test.ts` alone, 15 times | 15 of 15 pass |
| `packages/postgres` full unit suite, 5 times, run while the integration suite loaded the machine | 5 of 5 pass (1,619 tests each) |
| `waitForQuietServer` against pg17, by hand | quiet server: returns in 10 to 28 ms; a session idle in a transaction for more than 2 s: throws after the deadline, naming the session (`"state":"idle in transaction"`); afterward: returns again |

## 2. Is any test weakened?

**A (`http-registry`, `diagnostics`).** No. The `healthy` assertion is
unchanged. `waitForQuietServer` comes before the sample, not instead of an
assertion. It throws when the server stays busy and never passes silently, as
shown in §1. The diagnostics suite swaps its local `quietCluster` for the shared
helper, which is stricter: it adds the connections check and uses the same
time margins. Every live-sample assertion of `healthy` on a shared server is
covered. `http-wave8-parity` asserts `healthy` only on stored synthetic
samples. `web-cross-surface.e2e` and `observed.int` sample live but do not
assert `healthy`.

**C (`http-performance`).** No. The test still needs the statement in both
samples and a delta of 12. The reset runs under the exclusive
statement-statistics lock, so it cannot hit another suite's sampling window.
The report labels it honestly as NOT EXECUTED on a 5,000-entry server. I did
not run that case either.

**B (VC-015).** The bound did not loosen against quadratic behavior. It got
sharper:

| | Old | New |
|---|---|---|
| Size ratio | 4× | 8× |
| Linear ratio, expected | ≈ 4 | ≈ 8 |
| Quadratic ratio, expected | ≈ 16 | ≈ 64 |
| Bound | 8 (2× linear, 0.5× quadratic) | 24 (3× linear, 0.375× quadratic) |
| Absolute bound | 200 ms, best of 4 | 200 ms, best of the pairs run |

**Proof that B still fails on a quadratic implementation (reviewer, local, reverted).**
I put the old lazy expression back in `src/parser/verify-checks.ts`
(`/^--\s*(check|covers|calls|reads-view):[ \t]*(.*?)\s*$/`). The test fails in
14 s:
`pairs (ms, small/large): 245.79/13768.93: expected 56.0187788170664 to be less than 24`.
The absolute bound would also have failed, by a factor of about 69.

## 3. Findings

### P2-1: VC-015 fails on a single stall of the first large run (new flake)

`packages/postgres/test/verify-checks.test.ts`, the loop's
`if (l > ABSOLUTE_MS) break`. The early exit is there so a quadratic expression
does not run nine 13-second pairs. But it fires on any large run over 200 ms,
including a linear one slowed by one burst. Once the loop breaks, `large` and
`growth` each come from that one pair, so the test fails on both
`growth < 24` and `large < 200`. The report itself measured the best of four
large runs on CI at about 40 ms during a burst, so a single run above 200 ms is
plausible on that runner.

**Proof (reviewer, local, reverted).** I injected one 250 ms busy-wait into the
timed region of the first 200,000-space run only. The test failed with
`pairs (ms, small/large): 2.65/256.03: expected 96.75 to be less than 24`. The
old procedure takes the minimum of four large runs, so it would have ignored
that one stall.

**Fix.** Break only on evidence that only a quadratic reading produces. Either
use `if (l > 10 * ABSOLUTE_MS) break`, since a quadratic run takes about 13 s
and a stalled linear run tens of milliseconds, or require at least three pairs
before breaking. Quadratic code still fails in seconds either way. After the
fix, re-run the two proofs: the quadratic expression must fail, and the
single-stall injection must pass.

### P3-1: the shared path of `acquireAdvisory` can leak the gate

`packages/testkit/src/advisory.ts`, shared branch. The gate is taken shared,
then the key is tried, then the gate is released, with no `finally`. If the key
try throws on a session that stays alive (cancel, `statement_timeout`), the
session keeps the gate shared. Every later exclusive request on that key then
blocks on the gate forever.

`verifierLoginTurn.enter` makes this worse: its `catch` replaces `client` with a
new session without ending the old one. If the old one is still alive, it holds
the gate for the life of the worker, and `withVerifierPasswordHeld` hangs.
Today the trigger is rare: kit sessions set no timeouts, and a broken
connection releases its locks.

Fix: put the gate release of the shared branch in a `finally`, and end the
discarded client in `verifierLoginTurn`.

### P3-2: no queue order among exclusive waiters, no deadline, not reentrant while an exclusive request waits

- **Order.** Exclusive waiters race for the gate with random back-off, where
  PostgreSQL would serve them in FIFO order. Starvation of one waiter is
  possible in theory but unlikely with the handful of parallel files.
- **Deadline.** `acquireAdvisory` has none. Neither did `pg_advisory_lock`, so
  this is no regression, but a deadline with a diagnostic error would turn a
  hang into a message.
- **Reentrancy.** A session that already holds a key shared and asks for it
  shared again blocks on the gate while an exclusive request waits.
  PostgreSQL's local lock table would grant that re-request. No caller does
  this today: `verifierLoginTurn` guards with `held`, and every other helper
  opens a fresh session.

All three should be stated in the module comment.

**Unchanged.** These properties were checked and behave as before:

- Mutual exclusion and shared/exclusive semantics are correct. The gate is the
  `(int4, int4)` key `(key >> 32, key & 0xffffffff)`, which PostgreSQL keeps
  apart from the `bigint` space (lock tag field 4). It collides with no product
  lock: product locks use key1 `EXDB` = `0x45584442`, while kit gates have
  key1 `0` or `0x4558`.
- The waiter is idle in autocommit, never idle in a transaction.
- No extra connections are opened.
- Locks are session-scoped, as before.
- If the process dies or the connection drops, PostgreSQL releases the key and
  the gate together.
- On a test timeout, the abandoned promise keeps polling, then runs and
  releases as before, and `withSuperuser` ends the client.
- Deadlocks between kit locks taken in different orders hang exactly as
  before. Each kit lock lives on its own session, and the holder sits idle in
  JavaScript, so PostgreSQL's deadlock detector never saw those cycles either.
  The gate adds no new cycle: it is held only inside `acquireAdvisory`.

### P3-3: the growth bound alone admits n^1.5

At 8× input, n^1.5 gives a ratio of 22.6, under the bound of 24. The old 4×/8
pair rejected it at 8.0. The absolute 200 ms bound still catches any realistic
regression of this expression, since regex backtracking is quadratic or worse.
Note only.

### P3-4: the product question is not recorded in `open-decisions.md`

I agree that this is a product question and not a test bug. Each test's own
target was healthy; the probe judged other databases' sessions. `health.md` §2
says only "one query over `pg_stat_activity` (client backends only)" and does
not define the scope. Both readings are defensible:

- **Server-wide is right for some conditions.** Connections are counted
  server-wide by definition (`connections_high`). A long transaction anywhere
  holds back the horizon for shared catalogs.
- **Server-wide is wrong for others.** A lock wait or a long query in another
  database says little about this target.

It matters for real data, not just CI. OD-7a puts REOSA staging and its scratch
database on one server (`reos-db-01`), and REOSA production is now there too.
A neighbor's idle transaction marks every target on that server `degraded`.
Worse, the activity notes carry no `datname`, so an operator cannot see that
the cause is in another database.

The report says this is "noted for the owner". CLAUDE.md requires a real open
question to go into
[`open-decisions.md`](../../../00-product/open-decisions.md). Add an OD that
names the scope options (per database, per server, or split by condition) and
the missing `datname` in the notes. Do not change the probe here.

### P3-5: `waitForQuietServer` has a residual race, which is acceptable

The helper leaves an 8 s margin: a session must be 2 s into a condition that
triggers at 10 s. That holds only if the activity read starts within 8 s of the
helper returning. In `http-registry` the next call is
`observation.sampleHealth()`, so it does. Client backends can also jump from
under 60 % to 75 % of the usable slots in that window, but that is unlikely at
the server's limits.

`withClusterGlobalsFrozen` still causes real heavyweight-lock waits (role DDL
waits on `SHARE` locks of the shared catalogs). The report's claim of
"0 lock waits after" covers only the kit's advisory locks. Health-asserting
tests are protected from those waits by `waitForQuietServer`. Note only.

### P3-6: gaps in `advisory.int.test.ts`

The three cases prove the main properties. Not covered: release of the gate
when a key try throws (P3-1), two exclusive waiters, and the error path of
`releaseAdvisory`. The cases use fixed ticks of 300 to 500 ms. On a slow
machine that can only produce a false pass, never a flake.

## 4. Root-cause claims

| Claim | Reviewer |
|---|---|
| A: the probe reads `pg_stat_activity` server-wide (`probes.ts` `ACTIVITY`: no `datname` filter, `backend_type = 'client backend'`) | confirmed by reading |
| A: the kit thresholds match the probe (idle in transaction or `Lock` wait ≥ 10 s via `state_change`; long running ≥ 30 s and stalled ≥ 60 s, both covered by "active ≥ 20 s"; `connections_high` 75 % of `max_connections − superuser_reserved − reserved`) | confirmed: the kit is equal or stricter on each |
| A: the two later failures echo the first, through the drift finding | plausible from the test order; not re-run on the original code |
| A: kit `pg_advisory_lock*` waits were themselves `lock_waits` conditions | confirmed in principle (`wait_event_type = 'Lock'`). The 115-sample monitor run was not repeated |
| B: CI starvation hit a block of one size | plausible. The fix's own early `break` reopens a single-burst failure (P2-1) |
| C: eviction at `pg_stat_statements.max = 5000` | plausible; not reproduced |

## 5. What I did not do

- I did not run the original code under load to reproduce failure A, and did
  not repeat the report's 115-sample monitor.
- I did not run C on a 5,000-entry server.
- No real hosts, no ExponetDB, Coolify, Supabase or REOSA tools, nothing on
  GitHub but this branch.

## Round 2: `cfe9bc2f` (2026-12-07)

Reviewed: `git diff f7119db0 cfe9bc2f`. Two commits: `074990f4` (OD-101, docs only) and
`cfe9bc2f` (VC-015 early exit, the gate and session fixes, four new kit tests).

### Verdict: merge

P2-1 is fixed, P3-1 is fixed with no new leak, and P3-2 and P3-4 are addressed.
P0 0, P1 0, P2 0. Five P3s are left; none blocks.

### Checks run by the reviewer

| Check | Result |
|---|---|
| `check`, `typecheck`, `boundaries`, `golden:history origin/main`, `verify:generated` | all pass |
| Integration suites of `packages/testkit`, `packages/diagnostics`, `packages/postgres` and `apps/server`, all four at once against the same servers (more contention than the turbo run) | 7, 529, 498 and 548 tests: all pass |
| `verify-checks.test.ts` 10 times; the `packages/postgres` unit suite 3 times | 10 of 10; 3 of 3 (1,619 tests each) |
| P2-1 proof: one 250 ms stall injected into the first large run (as in round 1) | passes 3 of 3 (it failed in round 1) |
| Quadratic proof: `(.*?)\s*$` put back | fails: `208.71/13035.61 200.47/12948.61: expected 62.46 to be less than 24`, after 26.4 s |
| The new kit tests against the old `advisory.ts` and `verifier-password.ts` of `f7119db0` | see below |

**Do the new tests fail on the old code?** I ran them against the old
`advisory.ts` and `verifier-password.ts` of `f7119db0`.

| Case | On the old code | For the right reason? |
|---|---|---|
| "shared try fails" | fails: `expected [ 'ShareLock:2:1145204919' ] to deeply equal []`, the leaked gate | yes |
| "ends a verifier-login session it gives up on" | in the full run, fails with `expected two sessions`, because the old code has no session factory | no, so I also ran it with only the factory parameter added to the old logic: it fails with `expected 1 to be +0` (the abandoned session is still alive) |
| "exclusive try fails" | times out in the full run, but passes when run alone | no: the old exclusive path already released its gate in a `finally`, and the timeout came from the gate the preceding shared case leaked |
| "two exclusive waiters" | passes | no; it is a coverage test |

So the claim "four cases that fail on f7119db0" is true for the full run only.
Two of the four are regression tests; the other two are coverage tests
(R2-P3-2).

### Finally paths: no new leak or ordering problem

- **Shared branch.** The gate release now sits in a `finally`.
  - If the key try fails, the gate is released and the original error is
    raised.
  - If the release itself fails after the key was taken, the caller gets an
    error while the session still holds the key. Every caller then ends that
    session: `withSuperuser` closes its client, and `verifierLoginTurn` now
    calls `drop()`. Either way PostgreSQL releases both locks.
- **`verifierLoginTurn`.** `drop()` clears `client` before it awaits the old
  session, then ends it. A retry in `enter` therefore always gets a fresh
  session and never the abandoned one. `leave` drops the session when its
  release fails, so the lock goes with it. `close` is unchanged. Each file runs
  `verifierLoginTurn` sequentially, so there is no race on `client`.
  The default factory is the old body, unchanged; only tests pass another
  factory.
- **Exclusive branch.** Unchanged from round 1, and correct.

**Correction to my round 1 (P3-2, reentrancy).** I wrote that a repeated shared
request on the same session "blocks on the gate". That is wrong. PostgreSQL
never makes a session conflict with its own locks, so that request passes both
the gate and the key. The new module comment states this correctly ("would
pass the gate and the key and break the exclusion"). No caller does it.

### Status of the round-1 findings

| Round 1 | Status |
|---|---|
| P2-1 (an early exit on a single stall) | **fixed**: the loop ends only after two slow pairs. Proven: the single-stall injection passes and the quadratic expression still fails |
| P3-1 (gate and session leak) | **fixed**, with regression tests (see the table above) |
| P3-2 (order, deadline, reentrancy) | **documented** in the `advisory.ts` comment, accurately |
| P3-3 (the ratio bound admits n^1.5) | open, note only |
| P3-4 (the product question as an OD) | **fixed**: OD-101 with options (a) to (c), recommendation (b), default (a), the missing `datname` named, and an **[OPEN: OD-101]** note in `health.md` §3. Two documentation slips remain (R2-P3-3) |
| P3-5 (a residual 8 s race) | open, note only |
| P3-6 (test gaps) | **fixed**: the error paths and two exclusive waiters are covered |

### Remaining findings (all P3)

- **R2-P3-1. A slow quadratic run could fail by timeout, not by its bound.**
  With two slow pairs, a quadratic expression now runs for 26 s locally,
  against the 30 s unit test timeout (`vitest.shared.ts`). On a slower runner
  it fails with "Test timed out" instead of the per-pair message. It still
  fails, so detection holds; only the diagnosis is worse. An optional fix:
  break as soon as one large run exceeds 10 × `ABSOLUTE_MS` (2 s), which a
  stalled linear run never reaches, and keep the two-pair rule for the
  200 ms bound.
- **R2-P3-2. The report overstates the new tests.** CI-ROOT §5 says four new
  cases "fail on f7119db0". Only two do so for the reason they test (see the
  table above). Reword the claim.
- **R2-P3-3. OD-101 has two documentation slips.**
  - Option (b) says `xid_age_high` stays "server-wide (they are)". It is not
    server-wide: `ACTIVITY` reads `age(datfrozenxid)` of
    `current_database()`, the target's own database.
  - OD-101 and the `health.md` note spell "neighbour". CLAUDE.md requires US
    spelling: "neighbor".
- **Carried over:** round-1 P3-3 (the ratio bound admits n^1.5) and P3-5 (the
  8 s race of `waitForQuietServer`) stay as notes.
