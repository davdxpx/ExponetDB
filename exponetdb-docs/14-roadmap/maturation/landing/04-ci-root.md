## Outcome

Two intermittent CI failures on `main` are fixed at their root, with no test weakened: the registry integration test that saw a target's health `degraded` (main push of #100), and the VC-015 linear-time check that read runner noise as growth (main push of #95). The statement-statistics test is made robust as well. Tests and the test kit only; no product code, contract or bundle changed. A product question the investigation uncovered is opened as OD-101.

## Changes

- Registry health `degraded` (test isolation, not a product bug): the activity probe reads the whole server's `pg_stat_activity`, so any session idle in a transaction or waiting on a lock for 10 s degrades every target on that server. Two sources ran beside `http-registry` on the shared CI server: `packages/postgres` probe tests that hold idle-in-transaction sessions on purpose, and the test kit's own coordination locks, which waited in `pg_advisory_lock` (a heavyweight lock wait).
  - `waitForQuietServer` (the diagnostics suite's `quietCluster`, now shared in the test kit) runs right before a health sample in `http-registry` and `diagnostics`. It fails, never passes, if the server stays busy.
  - Every test-kit lock (cluster turn, role lock, statement statistics, verifier password, template lock, superuser lock) now waits by polling `pg_try_advisory_lock*` (`acquireAdvisory` / `releaseAdvisory`), so a waiting suite is an idle session, not a lock wait. A gate key keeps a waiting exclusive request from being starved by later shared ones. Error paths release the gate and end abandoned sessions.
- VC-015 (`packages/postgres/test/verify-checks.test.ts`): the CI value 8.05 was a growth ratio, not milliseconds. One CPU-starvation burst covering a whole block of large runs read as growth. Now 25k and 200k inputs are measured in interleaved pairs; growth is the lowest per-pair ratio, bounded at 24 (linear ≈ 8, quadratic 40 to 63); the 200 ms absolute bound stays; a single stall is survivable; one large run over 2 s ends the test at once with the per-pair message.
- `http-performance` statement statistics: `pg_stat_statements_reset()` under the exclusive statement-statistics lock before the two samples; assertions unchanged.
- OD-101 (owner): whether target health may judge sessions of other databases on the same server (`health.md` §3 marked `[OPEN: OD-101]`).

## Database / Control Store bundles

None.

## Contracts

None.

## Gates

- check, typecheck (29/29), boundaries, golden:history origin/main (453 vectors, 21 frozen bundles, 138 MCP versions unchanged), verify:generated: green
- Full `bun run test:integration` (14 packages, 2,397 tests) green on the first head; testkit 7, diagnostics 529, postgres 498, apps/server 548 on the reviewed head; verify-checks repeated under load
- Verified again by the orchestrating session: gates, testkit 7, diagnostics 529, postgres 498, apps/server 548 (on `cfe9bc2f`); check and verify-checks 5 of 5 on this head (`68fc026d`, which changes only VC-015 and docs since).

## Docs

`14-roadmap/maturation/reports/CI-ROOT.md`; `12-operations/local-development.md`; `00-product/open-decisions.md` OD-101; `10-observability/health.md` §3.

## Rollback

Revert the merge commit; tests and test kit only.

## Evidence

- `http-registry`: the exact CI assertions reproduced on the old code in 2 of 4 runs with a session idling in a transaction on PostgreSQL 17; 6 of 6 pass with the fix under the same load. A `pg_stat_activity` monitor during a full integration run saw 115 one-second samples of kit lock waits before, 0 after.
- VC-015: a deliberately quadratic implementation fails ("209.14/13306.57: expected 63.62 to be less than 24", 14 s); a single injected 250 ms stall passes.
- `advisory.int`: two regression tests that fail on the first head (gate left locked on a failed shared try; an abandoned verifier session kept alive) and two coverage tests.
- Independent review REV-CIR rounds 1 and 2: merge.

## Open

- OD-101 (owner): scope of the session conditions of target health.
- The ratio bound admits an n^1.5 algorithm; the 200 ms absolute bound catches it (REV-CIR P3-3). `waitForQuietServer` has an 8 s margin race (P3-5). The same block-measurement pattern exists in `cluster-global.test.ts` "takes linear time" (noted, not changed).
