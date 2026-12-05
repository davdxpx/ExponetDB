# Status of the maturation initiative

Updated by the orchestrating session after every integration. Newest first
inside each table.

## Workstreams

| Id | Scope | Model | State | Branch / worktree |
|---|---|---|---|---|
| CI | Make CI green (base `main` was red in 4 jobs) | orchestrator + CI-LAB agent | jsonb cast (VC-056), pgBackRest version in TestPglab, Go 1.26.11 (GO-2026-6859) fixed and pushed; quickstart lab test under investigation (CI-LAB) | session branch, worktree |
| WEB-1 | Web entries for backend capabilities without one (execution roles, backup repository lifecycle, cluster admin plans, migration recovery actions), structured refusal details, no confirmation on effect-free plan creation | Opus | running | worktree |
| WEB-2 | One create/edit pattern, Access detail pages, typed erasure, URL state, visual noise | Opus | running | worktree |
| AGT | Agent experience: next steps, error remediation and resolution class, bundle ingest gap, lifecycle visibility, whoami and policy explanation tools | Opus | running | worktree |
| BG-A | Break-glass v2 backend: revocation, dispatch check, fresh proof, idempotency, notification outbox with webhook, degraded mode, tiers, limits, review independence | Opus | running | worktree |
| BG-B | Break-glass Web App and CLI | Opus | waits for BG-A | — |
| SEC | Security findings SEC-01 to SEC-10 | Opus | running | worktree |
| APR | Approval UX: apply and self-approve, batch approval with impact preview, authorization windows, server-computed requirements, declared tier, unattended CLI | Opus | running | worktree |
| STAB | Stability findings STB-01 to STB-19 | Opus | running | worktree |
| LAB | Browser walkthrough lab (`tooling/dev/walkthrough`) | Opus | running | session branch |
| UXT | Persona walkthroughs in the browser | Sonnet | waits for LAB | — |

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
| CI on `main` (last run) | red: image quickstart lab test, Go (govulncheck), TypeScript (the VC-056 test), backup lab (pgBackRest 2.60.1) |
