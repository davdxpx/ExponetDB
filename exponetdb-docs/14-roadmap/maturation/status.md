# Status of the maturation initiative

Updated by the orchestrating session after every integration. Newest first
inside each table.

## Workstreams

| Id | Scope | Model | State | Branch / worktree |
|---|---|---|---|---|
| CI | Make CI green (base `main` was red in 4 jobs) | orchestrator | in progress: jsonb cast (VC-056), pgBackRest version in TestPglab, Go 1.26.11 (GO-2026-6859) fixed; quickstart lab test open | session branch |
| WEB-1 | Web entries for every backend capability without one (execution roles, backup repository lifecycle, cluster admin plans, migration recovery actions), structured refusal details, no confirmation on effect-free plan creation | Opus | running | worktree `agent-a5bbd75c…` |
| WEB-2 | One create/edit pattern, Access detail pages, typed erasure, URL state, visual noise | Opus | running | worktree `agent-a7861838…` |
| BG | Break-glass v2 | Opus | design (discovery running) | — |
| APR | Approval and confirmation UX (server-enforced) | Opus | waiting for the security and stability findings | — |
| AGT | Agent experience (errors, next actions, tool gaps) | — | planned | — |
| SEC/STAB | P0 fixes from the security and stability audits | Opus | discovery running | — |
| LAB | Browser walkthrough lab (`tooling/dev/walkthrough`) | Opus | running | session branch |
| UXT | Persona walkthroughs in the browser | Sonnet | waits for LAB | — |

## Discovery

| Report | State |
|---|---|
| [implementation-truth](./discovery/implementation-truth.md) | done (static) |
| [approval-ux](./discovery/approval-ux.md) | done (static) |
| [agent-experience](./discovery/agent-experience.md) | done (127 MCP unit and 85 MCP integration tests executed, all pass) |
| [web-ux](./discovery/web-ux.md) | done (static, web suite executed) |
| break-glass, security, stability | running |

## Baseline (main at `f7e630c4`, this container)

| Check | Result |
|---|---|
| `bun run toolchain` | pass (after installing Node 24.22.1) |
| `bun run typecheck` | pass (29 tasks) |
| `tooling` unit tests | 1 failure (`plan-body-jsonb`, VC-056 regression in `packages/backups/src/auto-refresh.ts`): **fixed** in `745f954d` |
| CI on `main` (last run) | red: image quickstart lab test, Go (govulncheck), TypeScript (the VC-056 test), backup lab (pgBackRest 2.60.1) |
