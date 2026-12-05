# Workstream CI: the quickstart lab failure

Branch `feat/maturation-ci-quickstart`. Date 2026-12-05.

## 1. Symptom

The CI job "Image (build, three roles from one image, the local test lab)"
has been red on `main` in its step "Quickstart acceptance run (installed CLI,
lab, browser)". One test failed: `apps/server/test/quickstart.lab.test.ts` >
"the lab serves /mcp (Wave 7)" > "the counter-checks: …". The MCP
`sql_query` on the non-production target `shop/platform/staging` was refused
with `DATA_READ_NOT_PERMITTED`.

## 2. Root cause **[OBSERVED]**

The refusal does not come from the `data.read` policy rule (`#policy` in
`packages/application/src/queries.ts`). That rule passes for an agent on
nonprod. It comes from the OD-68 (b) memory check in `#read` (same file):
an agent reads no rows of a target whose cluster declares neither `cgroup`
nor `overcommit` as its memory limit. The error carries
`details.reason: "target_memory_unlimited"`.

This was a deliberate, documented product decision: commit `bc752dc`
(2026-11-02, "a cluster declares its memory limit; agents read rows only
under one (OD-68)"), recorded in
[`open-decisions.md` OD-68](../../../00-product/open-decisions.md#od-68-memory-of-a-data-read-on-the-target),
[`registry.md`](../../../02-control-plane/registry.md) and
[`tool-catalog.md`](../../../05-mcp/tool-catalog.md). That commit updated the
server's MCP test world (`apps/server/test/support/mcp-int-world.ts`) and the
walkthrough seed (`tooling/dev/walkthrough/seed.ts`) so each declares
`cgroup` through REST. It did not update the quickstart lab test, which sets
the lab up only with the installed CLI. The CLI also had **no command** for
the plan `POST /clusters/{id}/memory-limit`, so a person following
`15-cli/quickstart.md` could not declare the limit either.

The product was right and the setup was incomplete: the quickstart test,
the quickstart doc and the CLI all lacked the declaration.

Evidence:

- **Bisect on CI history.** On `main`, the last run with a green image job
  is `334fb3c` (run 41501813175). The first red run is `3a813a1` (run
  41519440254, 2026-11-02), the first `main` commit containing `bc752dc`.
  Every later run is red in the same step.
- **The first red run's log** shows: `{"code":"DATA_READ_NOT_PERMITTED", …,
  "details":{"reason":"target_memory_unlimited"}}`.
- **Local reproduction.** I built the image at `32aa592` and ran the original
  test file with the packed, installed CLI and the image. Result: 20 passed,
  1 failed, with the same error and reason.

Ruled out: tier derivation (the target is `nonprod`, the rule passes),
observed/managed mode (W10-4 rules apply to migration plans, not
`query.run`), another rule applying to `query.run` (only `data.read` does),
and `reauthAt: null` (irrelevant to `data.read`).

## 3. Fix (commit `fba8faa`)

- **The CLI.** New command `exponetdb cluster declare-memory-limit <cluster>
  --limit cgroup|overcommit|none`. It calls the existing plan
  `registry.cluster.declare_memory_limit`, which always needs production
  authority, so `--apply` needs `--yes`. `cluster show` now lists the memory
  limit. The generated `15-cli/reference.md` is regenerated.
- **The lab.** `dev up` now starts the lab's managed targets (`staging`,
  `production`) with `--memory 1g --memory-swap 1g`, a real cgroup limit
  without swap. Declaring `cgroup` for them is therefore true, which matters
  because the walkthrough seed already declared it. The Control Store
  container has no limit. Documented in `15-cli/lab.md`.
- **The quickstart.** After `cluster confirm`, the test and
  `15-cli/quickstart.md` run `cluster declare-memory-limit <cluster> --limit
  cgroup --apply --yes`. The test then checks that `cluster show` reports
  `cgroup`.
- **Fast regression test.** `apps/cli/test/cluster-memory-limit.test.ts`
  (fake REST, under a second) checks three things:
  - the command sends `{memoryLimit}` to `/clusters/{id}/memory-limit`;
  - it accepts the contract's three values and refuses anything else or a
    missing flag without a request;
  - the lab's target containers get the memory arguments, and the Control
    Store's container does not.

  The server-side refusal itself was already covered at integration level by
  `apps/server/test/mcp-data.int.test.ts` and
  `packages/diagnostics/test/data-read.int.test.ts`.

No test was skipped or weakened. The quickstart's expectation (an agent
reads nonprod rows) is unchanged and holds again because the lab now
declares a true memory limit.

## 4. Commands and results

| Command | Result |
|---|---|
| `bash tooling/dev/cloud-session.sh` | ready |
| `docker build … -t exponetdb:ci .` (see note 1) | built |
| `test "$(docker image inspect exponetdb:ci --format '{{.Config.User}}')" = node` | passed |
| `bash tooling/smoke/roles.sh exponetdb:ci` | passed (serve, worker, gateway exit 0) |
| `EXDB_LAB_IMAGE=exponetdb:ci bun run --cwd apps/cli test:lab` | 7/7 passed |
| `bun run --cwd apps/cli pack`, then `npm install --global --offline --prefix <p> apps/cli/dist/artifacts/exponetdb-cli-*.tgz` | installed |
| `EXDB_CLI_BIN=<p>/bin/exponetdb EXDB_LAB_IMAGE=exponetdb:ci bun run --cwd apps/server test:lab test/quickstart.lab.test.ts`, original test | 20 passed, **1 failed** (reproduced: `target_memory_unlimited`) |
| the same, after the fix | **21/21 passed** |
| `bun run typecheck` | 29/29 tasks passed |
| `bun run check` | clean |
| `source /root/exdb-testenv.sh; bun run --cwd apps/cli test` | 12 files, 234 tests passed |

`apps/server` `test:lab` contains only `quickstart.lab.test.ts`, so all the
lab suites and steps of the CI image job pass locally.

Notes on the local environment (nothing in the repository changed for
these):

1. The session proxy re-signs TLS, so `bun install` inside `docker build`
   failed with `SELF_SIGNED_CERT_IN_CHAIN`. I built from a scratch copy of the
   Dockerfile (outside the repository) whose build stage trusts the proxy's
   CA (`--build-context ccr=/root/.ccr`, `--cafile`) with `--network host`.
   The runtime stage is identical. CI uses the unmodified Dockerfile.
2. Chromium 1194, which the pinned Playwright 1.56.1 expects, could not be
   downloaded. Container-local symlinks under `/opt/pw-browsers` point it at
   the pre-installed Chromium build 1243.

## 5. Open points

- **Misleading refusal text.** The remediation of `DATA_READ_NOT_PERMITTED`
  in `packages/contracts/src/errors.ts` is one fixed text per code. It points
  at the `data.read` rule ("by default production rows are for people only")
  even when the reason is `target_memory_unlimited`. An agent, or a person
  reading CI, is sent the wrong way. Fixing it changes contract text, the
  generated `catalog.json` and possibly MCP pins, so it is left for a
  contracts change: for example, a remediation per `details.reason`.
- **Owner action, unchanged from OD-68.** Every real cluster needs its
  memory limit declared (now possible with the CLI as well), or agents read
  no rows of it.
- **CI.** The fix is verified locally, not yet in GitHub Actions.
