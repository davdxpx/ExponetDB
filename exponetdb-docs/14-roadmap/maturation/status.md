# Status of the maturation initiative

Updated by the orchestrating session after every integration. Newest first
inside each table.

## Workstreams

Every workstream runs as its own Claude Code session (own chat, own
container) under the orchestrating session, on its own `feat/maturation-*`
branch. A finished workstream gets an independent adversarial review session
(`reviews/REV-*.md`); its findings go back to the author; then the
orchestrating session opens a pull request into `main` (title = changelog
entry), waits for green CI and merges (D-13). Reports: [`reports/`](./reports/),
reviews: [`reviews/`](./reviews/) (on the review branches until merged).

| Id | Scope | Branch | Build | Review | PR |
|---|---|---|---|---|---|
| CI | Green CI on main (VC-056 cast, pgBackRest version, Go 1.26.11, dependency advisories, quickstart memory limit) | session branch | done | orchestrator | **#79 merged** (`ba7e293b`) |
| LAB | Browser walkthrough lab (`tooling/dev/walkthrough`) | `feat/maturation-walkthrough-lab` | done | orchestrator | in #79 |
| REL | Release train with bundling (exponet-bot), PR checks, labels, issue forms, `ci-ok` | `feat/maturation-release-process` | done, review fixes in, 3 P3 being fixed | REV-REL: **merge** (after re-review) | **#80 open**; `PR checks` red only for the platform-appended footer (owner decision pending) |
| SEC | Security findings SEC-01..10 | `feat/maturation-security` | done | REV-SEC: merge after fixes (R-01 bypass of SEC-01 confirmed) | fixes in progress |
| STAB | Stability findings STB-01..19 | `feat/maturation-stability` | done | REV-STAB: running | — |
| AGT | Agent/MCP experience (resolution, guidance, 8 new tools, UXT-5 follow-ups) | `feat/maturation-agent-experience` | done | REV-AGT: merge after fixes | fixes in progress |
| WEB-1 | Web lifecycle completeness + UXT-1/3/4 Web items | `feat/maturation-web-lifecycle` | done | REV-WEB1: merge after fixes | fixes in progress |
| WEB-2 | Web resource patterns, detail pages, typed erasure | `feat/maturation-web-patterns` | done | REV-WEB2: merge after fixes (erasure verified clean; web build over budget) | fixes in progress |
| BG | Break-glass v2 backend | `feat/maturation-break-glass` | done | REV-BG: running | — |
| BG-UI | Break-glass Web App and CLI | `feat/maturation-break-glass-ui` | running | — | — |
| APR | Approval and confirmation UX | `feat/maturation-approvals` | running | — | — |
| MIG | Migration authoring, server side (UXT-1) | `feat/maturation-migration-authoring` | running | — | — |
| UXT-1..5 | Persona walkthroughs (Sonnet) | `feat/maturation-uxt-*` | done ([walkthroughs](./walkthroughs/)) | — | in the docs PR |
| ACC, NODE, DB pages, round 2 | Second wave (see backlog below) | — | queued | — | — |

Numbering registry (avoids collisions between parallel sessions): open
decisions OD-74..77 break-glass, OD-78..82 security, OD-83..84 stability,
OD-85+ migration authoring, OD-90+ approvals; ADR-0041 stability, 0042
break-glass if needed, 0043+ approvals; decisions D-1..D-16 orchestrator,
D-17..D-19 break-glass.

Second-wave backlog: time-bound role bindings and incident access, audit
attribution of access changes (UXT-3 F-2, F-3), approval rules visible on the
policies page (F-10), operations with target path (F-16); node enrollment
reason and lab PKI, credential rotation without a terminal (UXT-2 F2, F6,
F7); PostgreSQL settings and roles on target pages (F9); readable plan change
summary instead of raw JSON (F10); a second walkthrough round on the merged
product.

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
