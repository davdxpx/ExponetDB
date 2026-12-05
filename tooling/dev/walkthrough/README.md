# Walkthrough lab: a complete local ExponetDB for browser and API tests

Development only. One command starts a full local installation (Control
Store, `serve`, `worker`, `gateway`, the Web App, two managed targets with a
migration history), enrolls four test people, and leaves credentials that a
Playwright script or an HTTP client can use. It is the CLI's lab
([`15-cli/lab.md`](../../../exponetdb-docs/15-cli/lab.md)) plus a seed;
every container is a disposable lab container on this machine's Docker,
every address is `@example.test`, and nothing reaches a real host.

## Quick start in a fresh cloud session

```sh
cd /home/user/ExponetDB                 # the repository root
bash tooling/dev/cloud-session.sh       # Node 24, Docker, bun install (about 50 s)
bash tooling/dev/walkthrough/up.sh      # build, lab, seed (about 2 min 45 s cold)
node tooling/dev/walkthrough/walk.ts    # every person, 15 pages, screenshots (about 55 s)
```

`up.sh` ends by printing the URLs and where the credentials are. Then, for
example:

```sh
node tooling/dev/walkthrough/screenshot.ts viewer /tmp/shots / /audit
bun  tooling/dev/walkthrough/token.ts developer                 # REST token
bun  tooling/dev/walkthrough/mcp.ts developer targets_list      # one MCP tool call
bun  tooling/dev/walkthrough/enroll.ts [server] [token file]     # node.enroll and a one-time reveal (0600 file)
bash tooling/dev/walkthrough/down.sh --destroy                  # remove it all
```

| What | Where |
|---|---|
| Web App | `http://localhost:8480` (`EXDB_WALK_PORT` for another port, new lab only) |
| REST API | `http://localhost:8480/api/v1` |
| MCP | `http://localhost:8480/mcp` |
| Identities (passwords, TOTP secrets, passkeys, recovery codes) | `.exdb-walkthrough/identities.json` (0600) |
| Stack facts (IDs, target paths, MCP client ID) | `.exdb-walkthrough/stack.json` |
| Tokens | `.exdb-walkthrough/tokens/<who>-<api\|mcp>.json` |
| Walk report and screenshots | `.exdb-walkthrough/walk/` |
| Lab state of the CLI (secrets, CA bundles) | `.exdb-walkthrough/cli/labs/walk/` |

`.exdb-walkthrough/` is git-ignored; nothing in it is ever committed. Use
`localhost`, not `127.0.0.1`: the WebAuthn RP ID and the cookie origin are
`localhost`.

## What runs

Lab `walk`, Docker network `exdb-lab-walk`: `control` (PostgreSQL 17, the
Control Store), `staging` and `production` (PostgreSQL 17 with TLS), and
`serve`, `worker`, `gateway` from one image. Only `serve` is published, on
`127.0.0.1:8480`. The CLI drives it with its state in
`.exdb-walkthrough/cli`:

```sh
export EXPONETDB_CONFIG_DIR=$PWD/.exdb-walkthrough/cli
bun --conditions=@exponetdb/source apps/cli/src/main.ts dev status --lab walk
bun --conditions=@exponetdb/source apps/cli/src/main.ts dev logs serve --lab walk --tail 50
bun --conditions=@exponetdb/source apps/cli/src/main.ts dev sql staging --lab walk --db app
```

## What the seed creates (`seed.ts`, idempotent)

- Targets `demo/app/staging` (nonprod) and `demo/app/production` (prod,
  evidence from staging): product `demo`, project `app`, clusters
  `lab staging` and `lab production`, database `app` on each, registered the
  way the quickstart does it (bootstrap SQL, SCRAM verifiers, write-only
  credentials verified by the worker, confirm). A sample migration
  (`customers-and-orders`) is applied and verified on staging, then on
  production (self-approved by the owner), and three synthetic customers with
  orders are inserted.
- People, each with a passkey, a password and an authenticator app (TOTP):

| Name | Email | Role |
|---|---|---|
| `owner` | `owner@example.test` | owner (the first owner) |
| `admin` | `admin@example.test` | admin, global |
| `developer` | `developer@example.test` | developer on the staging environment only |
| `viewer` | `viewer@example.test` | viewer, global |

- The lab's MCP client (`exponetdb dev mcp-client`; its ID is in `stack.json`).

## Playwright

`loadPlaywright()` (lib.ts) loads `EXDB_PLAYWRIGHT` if set, else a
`playwright` package Node can resolve, else the repository's pinned
`playwright-core` (1.56.1, installed by `bun install` under `apps/server`).
The browser is `EXDB_CHROMIUM` if set, else the pinned Chromium build if it
is installed, else the cloud container's preinstalled Chromium
(`/opt/pw-browsers/chromium`). In the cloud container the pinned build cannot
be installed: `playwright-core/cli.js install chromium` gets HTTP 403 for
`cdn.playwright.dev` and `playwright.download.prss.microsoft.com` from the
network policy. The preinstalled Chromium (158) works with playwright-core
1.56.1 for everything here, including the virtual WebAuthn authenticator. On
a machine with open network access, `node apps/server/node_modules/playwright-core/cli.js install chromium`
(what CI runs) installs the pinned build and it is used instead.

### Sign in (`login.ts`)

```ts
import { loadPlaywright } from './tooling/dev/walkthrough/lib.ts'
import { reauth, signIn } from './tooling/dev/walkthrough/login.ts'

const browser = await loadPlaywright().chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
await signIn(page, 'owner')                                               // passkey (default)
await signIn(page, 'developer', { method: 'password', next: '/targets' }) // password + TOTP
await reauth(page, 'owner')   // confirms the re-authentication dialog of a sensitive action
```

- `passkey` puts the person's passkey into a Chrome virtual authenticator
  (CDP) and presses "Sign in with a passkey". Many agents can do this in
  parallel for the same person (the signature counter is time-based).
- `password` fills email and password, then a TOTP code. The server accepts
  each 30-second step once per person, so codes come from `nextTotp`
  (lib.ts), which hands out unused steps across processes and waits up to
  30 s when they are used up. Prefer `passkey` for speed.
- The scripts run under Node 24 (type stripping) or Bun. `seed.ts` needs Bun
  (it imports a workspace package).

### Walk and screenshots

`walk.ts` signs each person in and visits the main pages (`PAGES` in the
file: overview, databases, the staging target with migrations and schema,
the production target, plans, operations, approvals, clusters, servers,
people, audit, installation settings, account security). Per page it records
the final path, the heading, the visible alerts, the refused `/api/` reads
and the console errors, and takes a 1440x900 screenshot.

```sh
node tooling/dev/walkthrough/walk.ts                                 # everyone, every page
node tooling/dev/walkthrough/walk.ts --who viewer,developer --password
node tooling/dev/walkthrough/walk.ts --out /tmp/w --who admin /backups /settings/policies
```

It exits 1 only when a page did not render or bounced to `/login`. A refused
read (HTTP 403 for a role without the permission, 404 for something outside
the person's scope) is recorded, not a failure: it is what the role sees.

`screenshot.ts [who] [out-dir] [path ...]` is the minimal example.

Other paths: `/t/demo/app/staging/sql`, `/t/demo/app/staging/drift`,
`/changes/promotion`, `/infrastructure/nodes`, `/access/roles`,
`/settings/policies`, `/settings/environments`, `/account`, `/backups`.

## API and MCP tokens (`token.ts`, `mcp.ts`)

```sh
bun tooling/dev/walkthrough/token.ts owner                       # /api/v1, nonprod scopes
bun tooling/dev/walkthrough/token.ts developer --resource mcp    # /mcp with the lab MCP client
bun tooling/dev/walkthrough/token.ts owner --tier nonprod,prod --scope "targets.read migrations.apply:prod"
T=$(bun -e "console.log(require('./.exdb-walkthrough/tokens/owner-api.json').access_token)")
curl -H "authorization: Bearer $T" http://localhost:8480/api/v1/targets

bun tooling/dev/walkthrough/mcp.ts developer tools/list
bun tooling/dev/walkthrough/mcp.ts developer targets_list
bun tooling/dev/walkthrough/mcp.ts developer schema_inspect '{"target":"demo/app/staging"}'
```

The consent is given over HTTP with the person's passkey session, as on the
consent page. Without `--scope`, `token.ts` asks for a developer's scope set
and drops the scopes the person does not hold (a viewer gets the read
scopes); with `--scope` it asks for exactly those and fails if one is not
delegable. An access token lives 10 minutes; `mcp.ts` fetches a new one when
the stored one is older than 9 minutes. Production scopes (`:prod`) need
`--tier nonprod,prod`. For REST calls with a person's cookie session (as the
Web App makes them), `sessionOf('owner')` in `lib.ts` returns a signed-in
`Session` with `call`, `must` and `reauth`.

## Stop, resume, remove

```sh
bash tooling/dev/walkthrough/down.sh             # stop; data and identities stay
bash tooling/dev/walkthrough/up.sh               # resume (about 10 s; the seed only checks)
bash tooling/dev/walkthrough/down.sh --destroy   # remove containers, volumes, network, state
bash tooling/dev/walkthrough/up.sh --rebuild     # new image from the working tree, lab recreated
bash tooling/dev/walkthrough/up.sh --no-seed     # only the stack
```

`down.sh` acts only on the objects the lab recorded; the integration-test
containers (`exdb-control`, `exdb-target-*`) are never touched. The built
image stays after `--destroy`; `up.sh` builds a new one whenever `HEAD`
changes or the tree is dirty.

## Why the image is built this way

`exponetdb dev up` without `--image` runs the repository's `Dockerfile`,
whose build stage runs `bun install` inside `docker build`. In a sandbox
whose outbound traffic goes through a loopback proxy with its own TLS
authority, the build container cannot reach the registry
([`local-development.md`](../../../exponetdb-docs/12-operations/local-development.md) §5a).
`up.sh` therefore runs the build stage's two commands on the host
(`bun run --cwd apps/web build`, `bun run --cwd apps/server bundle`) and
`Dockerfile.runtime` copies the bundle into the same pinned runtime image
with the same labels, user, healthcheck and entrypoint; the lab gets it with
`dev up --image exponetdb-walkthrough:<commit>`. The lab itself (bootstrap
SQL, migrate, keyring, one login per role) is unchanged.

## Limits

- No node agent (the lab has none; `15-cli/lab.md` §2), so host operations
  and node pages show nothing to operate.
- No backups configured: backup pages show their empty or refused state.
- The OD-68 memory-limit declaration of both clusters is set to `cgroup` so
  agent data reads work; the lab containers have no real memory limit.
- One lab per machine at port 8480 by default; `EXDB_WALK_LAB`,
  `EXDB_WALK_PORT` and `EXDB_WALK_STATE` select another one.

## Verified

2026-12-05, cloud container (Linux 6.18, Docker, Bun 1.4.4, Node 24.22.3,
Chromium 158 from `/opt/pw-browsers`, playwright-core 1.56.1), commit
`3e1a97b` of `feat/maturation-walkthrough-lab`:

| Step | Command | Time | Result |
|---|---|---|---|
| Session setup | `bash tooling/dev/cloud-session.sh` | 48 s | ready |
| Cold start, no image | `bash tooling/dev/walkthrough/up.sh` | 2 min 50 s / 2 min 40 s (two runs) | lab up, 2 targets, migration applied and verified on both, 4 people enrolled |
| Walk, passkey | `node tooling/dev/walkthrough/walk.ts` | 52 s | 60/60 pages rendered (4 people x 15 pages); sign-in 0.5 to 0.7 s; page 0.7 to 1.2 s |
| Walk, password + TOTP | `node tooling/dev/walkthrough/walk.ts --password ... / /t/demo/app/staging/sql` | 12 s | 8/8; sign-in about 1 s each |
| REST token | `bun tooling/dev/walkthrough/token.ts owner`, then `GET /api/v1/targets` | about 1 s | HTTP 200, both targets |
| MCP | `bun tooling/dev/walkthrough/mcp.ts developer targets_list` | about 1 s | `demo/app/staging` only (developer is bound to staging) |
| MCP, viewer | `bun tooling/dev/walkthrough/mcp.ts viewer tools/list` | about 1 s | token narrowed to read scopes; tools listed |
| Stop | `bash tooling/dev/walkthrough/down.sh` | 2 s | containers stopped |
| Resume | `bash tooling/dev/walkthrough/up.sh` | 11 s | seed only checks; developer walk 2/2 |
| Destroy | `bash tooling/dev/walkthrough/down.sh --destroy` | 3 s | no `walk` container, volume or network left |

What the roles saw (from `report.json`): owner and admin read every page
without a refused read. The developer is refused (403) Control Plane health,
approvals, clusters, servers, people, role bindings, audit and installation,
gets 404 for `demo/app/production` ("Page not found") and for the project's
cross-environment migrations, and 403 for the staging cluster's backups.
The viewer is refused approvals, people, role bindings, audit and saved
queries. The pages show these refusals as errors with the code
`PERMISSION_DENIED`, never as empty lists.

`proof/` holds four of the screenshots: the owner's overview, the
developer's staging migrations, the developer's production target (not
visible) and the viewer's approvals (refused).

## Node enrollment in the lab (maturation DBX)

`dev up` initializes the agent PKI for `gateway.walk.exdb-lab.test:7443`
(lab network only), so `enroll.ts` plans and applies `node.enroll` as the
owner and reveals the token into a new 0600 file. The Go agent can redeem it
from a throwaway container on the lab network (verified on 2026-12-05:
`enrolled as nod_…`, a 72-hour certificate):

```sh
S=$(mktemp -d); (cd agent/node && CGO_ENABLED=0 go build -o $S/exponetdb-node ./cmd/exponetdb-node)
printf '{"schema":"exponetdb.node-config/v1","stateDirectory":"/var/lib/exponetdb-node","helperSocket":"/run/exponetdb-node/helper.sock","disabledCapabilities":[],"instances":[]}' > $S/config.json
head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n' > $S/machine-id
docker run --rm --network exdb-lab-walk -v $S/machine-id:/etc/machine-id:ro \
  -v $S/exponetdb-node:/usr/local/bin/exponetdb-node:ro -v $S/config.json:/etc/exponetdb-node/config.json:ro \
  -v <token file>:/root/token:ro --tmpfs /var/lib/exponetdb-node:mode=0700 --entrypoint sh <a lab target image> \
  -c 'exponetdb-node enroll --config /etc/exponetdb-node/config.json --token-file /root/token'
```

Only enrollment is exercised this way: `run` needs the helper, systemd and a
local PostgreSQL (`dev test host:<scenario>`, 15-cli/lab.md).

