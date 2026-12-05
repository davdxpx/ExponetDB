# Walkthrough lab: a complete local ExponetDB for browser tests

Development only. A scripted way to start a full local installation, sign in
with Playwright as one of several test people, take screenshots, get API or
MCP tokens, and tear it all down. It is the CLI's lab
([`15-cli/lab.md`](../../../exponetdb-docs/15-cli/lab.md)) plus a seed; every
container is a disposable lab container on this machine's Docker, every
address is `@example.test`, and nothing reaches a real host.

## Start

```sh
tooling/dev/walkthrough/up.sh             # idempotent: create, resume or leave running; then seed
tooling/dev/walkthrough/up.sh --rebuild   # new image from the working tree, lab recreated (data lost)
tooling/dev/walkthrough/up.sh --no-seed   # only the stack
```

The first run builds the image (about one minute), creates the lab and seeds
it (about five minutes: the worker verifies database credentials every 30 s).
Later runs return in seconds.

| What | Where |
|---|---|
| Web App | `http://localhost:8480` (`EXDB_WALK_PORT` for another port, new lab only) |
| REST API | `http://localhost:8480/api/v1` |
| MCP | `http://localhost:8480/mcp` |
| Identities (passwords, TOTP secrets, passkeys, recovery codes) | `.exdb-walkthrough/identities.json` (0600, git-ignored) |
| Stack facts (IDs, target paths, MCP client ID) | `.exdb-walkthrough/stack.json` |
| Lab state of the CLI (secrets, CA bundles, logs) | `.exdb-walkthrough/cli/labs/walk/` |

What runs (lab `walk`, Docker network `exdb-lab-walk`): `control`
(PostgreSQL 17, the Control Store), `staging` and `production` (PostgreSQL 17
with TLS), and `serve`, `worker`, `gateway` of one image. Only `serve` is
published, on `127.0.0.1:8480`. The CLI drives it with its state in
`.exdb-walkthrough/cli`:

```sh
export EXPONETDB_CONFIG_DIR=$PWD/.exdb-walkthrough/cli
bun --conditions=@exponetdb/source apps/cli/src/main.ts dev status --lab walk
bun --conditions=@exponetdb/source apps/cli/src/main.ts dev logs serve --lab walk --tail 50
bun --conditions=@exponetdb/source apps/cli/src/main.ts dev sql staging --lab walk --db app
```

## What the seed creates (`seed.ts`)

- Targets `demo/app/staging` (nonprod) and `demo/app/production` (prod,
  evidence from staging): product `demo`, project `app`, clusters
  `lab staging` and `lab production`, database `app` on each, registered the
  way the quickstart does it (bootstrap SQL, SCRAM verifiers, write-only
  credentials, confirm). A sample migration (`customers-and-orders`) is
  applied and verified on staging, then on production (self-approved by the
  owner), and three synthetic customers with orders are inserted.
- People, each with a passkey, a password and an authenticator app (TOTP):

| Name | Email | Role |
|---|---|---|
| `owner` | `owner@example.test` | owner (the first owner) |
| `admin` | `admin@example.test` | admin, global |
| `developer` | `developer@example.test` | developer on the staging environment only |
| `viewer` | `viewer@example.test` | viewer, global |

- The lab's MCP client (`exponetdb dev mcp-client`; its ID is in `stack.json`).

## Sign in with Playwright (`login.ts`)

```ts
import { chromium } from 'playwright'            // or loadPlaywright() from ./lib.ts
import { signIn, reauth } from './tooling/dev/walkthrough/login.ts'

const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
await signIn(page, 'owner')                                  // passkey (default)
await signIn(page, 'developer', { method: 'password', next: '/targets' })  // password + TOTP
await reauth(page, 'owner')   // confirms the re-authentication dialog of a sensitive action
```

- `passkey` puts the person's passkey into a Chrome virtual authenticator
  (CDP) and presses "Sign in with a passkey"; many agents can do this in
  parallel for the same person.
- `password` fills the email and password, then a TOTP code. The server
  accepts each 30-second step once per person, so codes come from
  `nextTotp` (lib.ts), which hands out unused steps across processes and
  waits up to 30 s when they are used up. Prefer `passkey` for speed.
- Playwright: the sandbox's preinstalled `playwright` (with its Chromium in
  `PLAYWRIGHT_BROWSERS_PATH`) is found by `loadPlaywright()` from any
  directory; `EXDB_PLAYWRIGHT=<package dir>` names another one. The
  repository's pinned `playwright-core` needs its own Chromium build.

Example (Node 24 or Bun): sign in and screenshot the main pages:

```sh
node tooling/dev/walkthrough/screenshot.ts                       # owner, default pages
node tooling/dev/walkthrough/screenshot.ts viewer /tmp/shots / /targets /changes/plans
```

Useful paths: `/`, `/targets`, `/t/demo/app/staging` (and `/schema`, `/sql`),
`/t/demo/app/production`, `/changes/plans`, `/infrastructure/servers`,
`/access/people`, `/account`, `/account/security`.

## API and MCP tokens (`token.ts`)

```sh
bun tooling/dev/walkthrough/token.ts owner                       # /api/v1, nonprod scopes
bun tooling/dev/walkthrough/token.ts developer --resource mcp    # /mcp with the lab MCP client
bun tooling/dev/walkthrough/token.ts owner --tier nonprod,prod --scope "targets.read migrations.apply:prod"
curl -H "authorization: Bearer $(jq -r .access_token .exdb-walkthrough/tokens/owner-api.json)" \
  http://localhost:8480/api/v1/targets
```

The consent is given over HTTP with the person's passkey session, as on the
consent page. An access token lives 10 minutes; run the script again for a
new one (or use the `refresh_token` at `/oauth/token`). Production scopes
(`:prod`) need `--tier nonprod,prod`. For REST calls with a person's cookie session (as the Web App
makes them), `sessionOf('owner')` in `lib.ts` returns a signed-in `Session`
with `call`, `must` and `reauth`.

## Stop, reset, remove

```sh
tooling/dev/walkthrough/down.sh             # stop; data and identities stay; up.sh resumes
tooling/dev/walkthrough/down.sh --destroy   # remove the lab and the walkthrough state
tooling/dev/walkthrough/down.sh --destroy && tooling/dev/walkthrough/up.sh   # a fresh lab
```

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
`dev up --image exponetdb-walkthrough:<commit>`. The lab itself
(bootstrap SQL, migrate, keyring, one login per role) is unchanged.

## Limits

- No node agent (the lab has none; `15-cli/lab.md` §2), so host operations
  and node pages show nothing to operate.
- The OD-68 memory-limit declaration of both clusters is set to `cgroup` so
  agent data reads work; the lab containers have no real memory limit.
- The lab's sessions are on `http://localhost:8480`; use `localhost`, not
  `127.0.0.1` (the WebAuthn RP ID and the cookie origin are `localhost`).
