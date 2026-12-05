# LAB: browser walkthrough lab (report)

| | |
|---|---|
| Workstream | LAB of the engineering maturation initiative ([README](../README.md)) |
| Branch | `feat/maturation-walkthrough-lab` (integrated by the orchestrating session) |
| Date | 2026-12-05 |
| Status | done; **TESTED LOCALLY** from a clean state in a cloud container |
| Accepts | nothing; dev tooling only, no gate is touched |

## 1. Result

`tooling/dev/walkthrough/` gives a fresh session a complete local ExponetDB
in one command, four signed-in-able test people, a Playwright sign-in helper,
a smoke walk with screenshots, REST and MCP tokens, and teardown. Its
[README](../../../../tooling/dev/walkthrough/README.md) is self-contained and
carries the verified commands and timings.

What runs: the CLI lab (`exponetdb dev up`) named `walk` with Control Store,
`serve`, `worker`, `gateway` and two lab PostgreSQL 17 servers with TLS,
registered by the seed as managed targets `demo/app/staging` (nonprod) and
`demo/app/production` (prod, evidence from staging), each with one sample
migration applied **and verified** (production through the owner's
self-approval) and synthetic rows. People: `owner` (first owner), `admin`
(global), `developer` (staging only), `viewer` (global), each with a passkey,
a password and TOTP. Credentials live only in the git-ignored
`.exdb-walkthrough/` (0600). Nothing contacts a real host; every address is
`@example.test`.

## 2. How a fresh session uses it

```sh
cd /home/user/ExponetDB
bash tooling/dev/cloud-session.sh        # 48 s
bash tooling/dev/walkthrough/up.sh       # 2 min 40 s to 2 min 50 s cold (image build included)
node tooling/dev/walkthrough/walk.ts     # 52 s: 4 people x 15 pages, report.json + PNGs
bun  tooling/dev/walkthrough/token.ts developer            # REST token
bun  tooling/dev/walkthrough/mcp.ts developer targets_list  # MCP call
bash tooling/dev/walkthrough/down.sh --destroy              # 3 s
```

In a script: `signIn(page, 'viewer')` (passkey via Chrome's virtual
authenticator) or `signIn(page, 'viewer', { method: 'password' })` (password
and TOTP), `reauth(page, who)` for re-authentication dialogs, and
`loadPlaywright()` for the browser; see the README.

## 3. What changed against the first, unverified attempt

The seed, up/down scripts, login and token helpers worked end to end on the
first run; the review found these gaps, now closed:

1. **Playwright not found** (blocking). `loadPlaywright` assumed a
   preinstalled `playwright` package; the container has none, only Chromium
   under `/opt/pw-browsers`, and the network policy refuses Playwright's
   download hosts (HTTP 403 for `cdn.playwright.dev` and
   `playwright.download.prss.microsoft.com`), so the pinned Chromium build
   cannot be installed. It now falls back to the repository's pinned
   `playwright-core` 1.56.1 and launches the preinstalled Chromium 158 when
   the pinned build is missing (`EXDB_CHROMIUM` overrides). Pages,
   screenshots and the virtual WebAuthn authenticator work with it.
2. **`token.ts` failed for a viewer** (`SCOPE_NOT_DELEGABLE`): the default
   scope set is a developer's. Without `--scope` it now drops the scopes the
   person does not hold and says so; with `--scope` it stays exact.
3. New `walk.ts`: the smoke walk with a per-page record (heading, alerts,
   refused reads, console errors) and screenshots, so persona sessions start
   from a known baseline.
4. New `mcp.ts`: one JSON-RPC call to `/mcp` with a stored or fresh token.
5. `down.sh --destroy` also removes the walk output.

No production code was changed.

## 4. Evidence (TESTED LOCALLY, 2026-12-05)

- Cold start from no lab and no image: 2 min 50 s and 2 min 40 s (two runs).
- `walk.ts` after the second cold start: 60/60 pages rendered; passkey
  sign-in 0.5 to 0.7 s, page loads 0.7 to 1.2 s. Password + TOTP sign-in for
  all four people: 8/8, about 1 s each.
- Role behavior seen: owner and admin read every page; the developer gets
  403 for Control Plane health, approvals, clusters, servers, people, role
  bindings, audit, installation and the staging cluster's backups, and 404
  for `demo/app/production` and the project's cross-environment migrations;
  the viewer gets 403 for approvals, people, role bindings, audit and saved
  queries. Every refusal is shown as an error with its code, not as an empty
  list (C-5 "truthful reads" holds on these pages).
- REST: owner token, `GET /api/v1/targets` 200 with both targets. MCP:
  developer `targets_list` returns only staging; `schema_inspect` works;
  viewer `tools/list` works with read scopes.
- Stop 2 s, resume 11 s (seed is idempotent), destroy 3 s with no `walk`
  container, volume or network left.
- `bunx biome check tooling/dev/walkthrough` clean; `tsc -p tsconfig.json`
  (covers `tooling/**/*.ts`) clean.
- Screenshots: `tooling/dev/walkthrough/proof/` (four PNGs, 340 KB).

## 5. Limits

- No node agent in the lab: node and host-operation pages have nothing to
  operate. No backup repository: backup pages show empty or refused states.
- The browser is newer than the pinned Playwright expects. It works for the
  CDP features used here; a future Playwright feature may not. On a machine
  with open network access the pinned build is installed as CI does and is
  then used automatically.
- Port 8480 and lab name `walk` by default: one lab per container unless
  `EXDB_WALK_LAB`, `EXDB_WALK_PORT` and `EXDB_WALK_STATE` are set.
- The developer's overview raises a visible "Could not read Control Plane
  health" alert. That is the truthful-read rule working, but a persona
  walkthrough may judge it as noise for a developer (an input for UXT, not a
  LAB defect).
