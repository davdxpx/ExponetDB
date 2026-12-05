# Engineering maturation initiative (2026-12)

| | |
|---|---|
| Status | In progress (started 2026-12-05) |
| Ordered by | the owner, in the session of 2026-12-05: a broad engineering, product-maturation and hardening mandate (break-glass and the approval/confirmation UX named as strategic priorities) |
| Branch | `xolo/eloquent-archimedes-17t124` (session branch; one draft pull request) |
| Baseline | `main` at `f7e630c4` (`davdxpx/ExponetDB#78`) |
| Accepts | **nothing**: no gate is passed by anything written here; every gate stays the owner's |

This directory is the persistent working state of the initiative, so that a
context reset, a new session or a sub-agent can pick up where the work
stopped. It is kept short on purpose: findings live in the discovery reports,
decisions in [`decisions.md`](./decisions.md), and every behavior change
updates its own document in the same commit (CLAUDE.md "Documentation first").

Labels for every claim (as in [`../PRE-WAVE-11-REVIEW.md`](../PRE-WAVE-11-REVIEW.md)):
**IMPLEMENTED**, **STATIC CHECKED**, **TESTED LOCALLY**, **INDEPENDENTLY
REVIEWED**, **NOT EXECUTED**, **NOT PROVEN**, **PLANNED**.

## 1. Goals

1. P0: no known security, data-loss, authorization or recovery defect left open.
2. P1: break-glass usable in a real emergency without becoming a backdoor;
   approval and confirmation flows that cost a human less work without less
   security; agents that can see what is allowed, what is missing and why.
3. P2: complete, consistent resource lifecycles in the Web App, dependency
   explanations instead of opaque errors.
4. P3: maintainability, documentation, test depth.

## 2. Boundaries kept

- No change to any real installation, target, host, bucket or deployment;
  no use of the ExponetDB or Coolify MCP connectors (they reach production).
- Frozen contracts (`c1`, `ls1`, `ac1`, `se1`, `pv1`, `fp1`), frozen Control
  Store bundles and golden vectors are never changed; extensions are new,
  additive bundles and contract versions.
- Open owner decisions (`OD-n`) are not decided silently; where the work
  needs one, the default taken is named in [`decisions.md`](./decisions.md)
  and stays open for the owner.

## 3. Environment of this session

Linux cloud container; Node 24.22.1, Bun 1.4.4, Go 1.24; Docker with the
pinned images of `tooling/dev/control-store.sh` (PostgreSQL 17.11, versitygw)
and `tooling/dev/targets.sh` (PostgreSQL 16, 17, 18 with TLS, one plaintext).
Chromium and Playwright for browser tests.

## 4. Work state

See [`status.md`](./status.md) (workstreams, owners, progress, test results).
