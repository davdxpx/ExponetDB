# Status of the maturation initiative

Updated by the orchestrating session after every integration. Newest first
inside each table.

## Workstreams

Since 2026-12-05 19:54 UTC every workstream runs as its own Claude Code
session (own chat, own container) under the orchestrating session, on its
own branch; the orchestrating session integrates the branches into
`xolo/eloquent-archimedes-17t124` (draft PR `davdxpx/ExponetDB#79`). A first
attempt with in-process sub-agents was stopped at the owner's request; its
little unfinished work was moved onto the `feat/maturation-web-*` branches.
Each session writes its report to [`reports/<ID>.md`](./reports/).

| Id | Scope | Session | Branch | State |
|---|---|---|---|---|
| BG | Break-glass v2 backend (revocation, dispatch check, fresh proof, idempotency, notification outbox with webhook, degraded mode, tiers, limits, independent review) | `session_01LmQmgAPX18DqYsenssCkkQ` | `feat/maturation-break-glass` | running |
| SEC | Security findings SEC-01 to SEC-10 | `session_01LmQmg925NdbgpaCpQgcGPj` | `feat/maturation-security` | done ([report](./reports/SEC.md)); reworking SEC-07 to warn by default (refusing a plaintext Control Store would stop reos-01 at its next deploy) |
| STAB | Stability findings STB-01 to STB-19 | `session_01LmQmgBG1aHyLZJDNZSCjSi` | `feat/maturation-stability` | running |
| APR | Approval UX: apply and self-approve, batch approval with impact preview, authorization windows, server-computed requirements, declared tier, unattended CLI | `session_01LmQmg98mDBa2FxAdbrmzCb` | `feat/maturation-approvals` | running |
| AGT | Agent experience: next steps, error remediation, bundle ingest gap, lifecycle visibility, whoami and policy explanation | `session_01LmQmg7wjALgHbmZTUfQ4st` | `feat/maturation-agent-experience` | running |
| WEB-1 | Web entries for every backend capability without one, structured refusal details, no confirmation on effect-free plan creation | `session_01LmQmg8oGSeheSBiHdZuzkq` | `feat/maturation-web-lifecycle` | running |
| WEB-2 | One create/edit pattern, Access detail pages, typed erasure, URL state, visual noise | `session_01LmQmgBMFr5MEobWL2TJZbh` | `feat/maturation-web-patterns` | running |
| CI | Quickstart lab test (`DATA_READ_NOT_PERMITTED` on staging) | `session_01LmQmg85EM6jYLDcEMMz4By` | `feat/maturation-ci-quickstart` | **done, integrated** (`96c4d10e`): root cause OD-68 (b) memory check (agents read no rows of a cluster without a declared memory limit, since `bc752dc`); new CLI `cluster declare-memory-limit`, lab targets under a real 1 GiB cgroup limit; quickstart lab 21/21 locally ([report](./reports/CI.md)); misleading remediation text handed to AGT |
| LAB | Browser walkthrough lab (`tooling/dev/walkthrough`) | `session_01LmQmg8F4Cpe3mtYawN6QBD` | `feat/maturation-walkthrough-lab` | **done, integrated** (`db6540fe`): 60/60 pages rendered for 4 people with passkey sign-in, password+TOTP 8/8, REST and MCP ([report](./reports/LAB.md)) |
| REL | Release train with bundling (exponet-bot), PR template and checks, labels, issue forms, CI aggregate check | `session_01LmQmgATmz8nDr3FTFVdTs4` | `feat/maturation-release-process` | running |
| MIG | Migration authoring, server side (UXT-1: lint semantics and visibility, revise/discard of pending bundles, developer read permissions, failure messages, lock-risk false alarm, connection info for developers) | `session_01LmQmg7zR8hAL51VMhpWngz` | `feat/maturation-migration-authoring` | running |
| BG-UI | Break-glass Web App and CLI | — | — | waits for BG |
| UXT-1 | Walkthrough: newcomer + developer (Sonnet) | `session_01LmQmg7Esm1iBRdU1vRwixa` | `feat/maturation-uxt-1` | **done** ([report](./walkthroughs/UXT-1.md)): the Web App cannot plan a migration (P1), denied plans hide their lint findings (P1), no way forward for a blocked bundle (P1), developers cannot see how to connect (P1); handed to WEB-1 and MIG |
| UXT-2 | Walkthrough: PostgreSQL admin + infrastructure engineer (Sonnet) | `session_01LmQmg7RPmnYaidySjjkgbo` | `feat/maturation-uxt-2` | running |
| UXT-3 | Walkthrough: security admin + restricted users (Sonnet) | `session_01LmQmg7ixD7pExQQ9fhqCUT` | `feat/maturation-uxt-3` | **done** ([report](./walkthroughs/UXT-3.md)): no exploit; no Web path to give a service account a role, no expiring bindings, audit of access changes says "system:worker" (P1s); handed to WEB-2, APR, WEB-1 and a second-wave ACC session |
| UXT-4 | Walkthrough: incident responder + expiring authorization (Sonnet) | `session_01LmQmgAc16BWxJENMqBDMM4` | `feat/maturation-uxt-4` | running |
| UXT-5 | Walkthrough: autonomous AI agent over MCP (Sonnet) | `session_01LmQmgBJCnv7kxoURKWf4yD` | `feat/maturation-uxt-5` | **done, partial** ([report](./walkthroughs/UXT-5.md)): production apply not executed (the tester's own permission guard refused it); bundle format undiscoverable over MCP, denied plans returned as success (P1s); handed to AGT |
| REV | Independent adversarial reviews of each integrated workstream | — | — | waits for integration |

Done in the orchestrating session: CI fixes on the integration branch (VC-056
jsonb cast, pgBackRest version in TestPglab, Go 1.26.11 for GO-2026-6859),
`tooling/dev/cloud-session.sh` (setup of a fresh session container).

## Discovery

| Report | State |
|---|---|
| [implementation-truth](./discovery/implementation-truth.md) | done (static) |
| [approval-ux](./discovery/approval-ux.md) | done (static) |
| [agent-experience](./discovery/agent-experience.md) | done (127 MCP unit and 85 MCP integration tests executed, all pass) |
| [web-ux](./discovery/web-ux.md) | done (static, web suite executed) |
| [break-glass](./discovery/break-glass.md) | done (13 break-glass and 25 migration integration tests executed, pass) |
| [security](./discovery/security.md) | done: no P0/P1, one P2 (SEC-01, reproduced), nine P3 |
| [stability](./discovery/stability.md) | done: two P1 (STB-01, STB-02, reproduced), eight P2, nine P3 |

## Baseline (main at `f7e630c4`, this container)

| Check | Result |
|---|---|
| `bun run toolchain` | pass (after installing Node 24.22.1) |
| `bun run typecheck` | pass (29 tasks) |
| `tooling` unit tests | 1 failure (`plan-body-jsonb`, VC-056 regression in `packages/backups/src/auto-refresh.ts`): **fixed** in `745f954d` |
| `bun run test:integration` | pass (12 of 12 tasks) |
| `bun run test` (unit) | `packages/postgres` admission timing test (2 s bound on a large IN list) failed twice while the container ran many parallel agents (2.1 and 3.1 s); turbo stopped after it, so the run is incomplete; to be rerun quietly |
| CI on `main` (last run) | red: image quickstart lab test, Go (govulncheck), TypeScript (the VC-056 test), backup lab (pgBackRest 2.60.1) |
