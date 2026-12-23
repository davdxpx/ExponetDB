# The `exponetdb` CLI

| | |
|---|---|
| Status | **[DECIDED]** Wave 6 (owner order Part C, §39 to §62); part of the G6 evidence; §9 (the CLI and MCP) added on 2026-10-13 for Wave 7, G7 not yet accepted |
| Package | `apps/cli` (Node 24, built with Bun; talks to the REST API only) |
| Related | [`reference.md`](./reference.md) (generated from the command registry), [`install.md`](./install.md) (install, upgrade, uninstall), [`lab.md`](./lab.md) (the local test lab), [`quickstart.md`](./quickstart.md), [`../05-mcp/owner-test-package.md`](../05-mcp/owner-test-package.md) (the Wave 7 owner test package: the lab, the lab's MCP client, real clients), [ADR-0026](../01-architecture/adr/0026-cli-step-up-browser-handoff.md) (step-up), [`../05-mcp/oauth.md` §5](../05-mcp/oauth.md) (sign-in), [`../04-migrations/authoring-and-ci.md`](../04-migrations/authoring-and-ci.md) |

The CLI is one of the product's main interfaces: a person goes from
installation and sign-in through the registry and nodes to a verified
migration result without the Web App, except where a fresh proof of
presence or an approval needs a browser (ADR-0026). It holds no business
logic: every decision is the server's (C-1). It never connects to a
database, never runs SQL it was given, never opens a shell on a host.

## 1. Architecture

```text
src/main.ts                 process entry: streams, terminal, Ctrl-C (a second one exits 130), exit code
src/cli/types.ts            the shared types (command spec, io, run context, remote)
src/cli/usage.ts            usage errors (exit 2)
src/cli/spec.ts             group titles and command names of the registry
src/commands/index.ts       the command registry: the only list of commands
src/commands/*.ts           one module per group (general, auth, profile, tool, registry, node,
                            migration, plan, diagnose, backup, access)
src/cli/args.ts             global and command flags (deterministic, suggestions by edit distance)
src/cli/dispatch.ts         parse, help, run the command, render, exit code
src/cli/run.ts              the run context of one invocation (progress, hints, the remote on demand)
src/cli/help.ts             root, group and command help from the registry
src/cli/reference.ts        reference.md and the agent help from the registry
src/cli/exit.ts             error code to exit code (§5)
src/cli/remote.ts           server and profile precedence (§3); the SDK with the token-store authenticator,
                            bounded and checked against the contracts' response schemas
src/cli/profiles.ts         profiles.json (0600)
src/cli/reads.ts, lists.ts  read commands over one route; complete paged listings, partial ones reported
src/cli/planning.ts         plan requests and the plan view (the server decides; the CLI shows)
src/cli/apply.ts            plan apply: local confirmation, the step-up hand-off, the operation
src/cli/watch.ts            watching an operation (§6)
src/cli/stepup.ts           the browser step-up of ADR-0026
src/output/*                result model, human renderer, JSON/NDJSON, sanitization, widths, views
src/local/*                 completion, project file and link, bundle loader, the parser per major (pure lint/checksum/graph, no server)
src/lab/*                   the local test lab: Docker on the local socket, lab state and runs, the stack, smoke
src/files.ts                new private files (0600, never overwritten) and their checks
src/oauth.ts, src/store.ts  the Wave 3B sign-in and token store, unchanged in their guarantees
```

- **Command registry.** Each command declares its name path, aliases,
  summary, arguments and flags (typed), examples, whether it is local or
  remote, whether it reads, plans or mutates, the action id and scopes it
  needs, its output schema name and its TTY behavior. Help, completion,
  [`reference.md`](./reference.md) and the agent help are generated from it;
  a test proves every listed command dispatches and has help.
- **No transport copies.** Remote commands use the SDK (`packages/sdk`) with
  an authenticator backed by the CLI's token store (refresh under the
  exclusive lock). Responses are read with a size bound and validated
  against the route's response schema from `packages/contracts`; a body
  that does not match is `RESPONSE_INVALID`, never rendered as a result.
- **Allowed dependencies:** `@exponetdb/contracts`, `@exponetdb/kernel`,
  `@exponetdb/sdk` and the pure subpaths of `@exponetdb/migrations`
  (`format`, `graph`, `lint`) with the parser assets
  (`tooling/boundaries/graph.json`). Never `control-store`, an executor, a
  secret store or a database driver. The CLI has no third-party runtime
  dependency of its own: YAML (`exponetdb.yaml`, plan request files) is read
  only through the strict reader of `@exponetdb/migrations/format` (the
  pinned `yaml` 2.9.1, ISC license; one document, no anchors, aliases, tags,
  merge keys or duplicate keys), which the packaged CLI bundles.
  **[DECIDED]**

## 2. Global flags

| Flag | Meaning |
|---|---|
| `-h`, `--help` | help of the command (or the root help) |
| `--version` | the CLI version and build; no network |
| `--server <url>` | the server origin (https; http only on loopback) |
| `--profile <name>` | a named profile |
| `--workdir <dir>` | the directory the project file is searched from (default: the current one) |
| `-o`, `--output <table\|json\|ndjson>`, `--json` | output format (`--json` = `--output json`) |
| `--color <auto\|always\|never>`, `--no-color` | color; `NO_COLOR`, `TERM=dumb` and a non-TTY turn it off in `auto` |
| `--no-input` | never prompt and never open a browser; a missing input or proof ends with its exit code |
| `--yes` | skip local, non-security confirmations only; never replaces a permission, approval, re-authentication or evidence. **[DECIDED]** (maturation D-12) a production apply from the CLI always needs a step-up confirmed in the browser or a matching authorization window; the server refuses it otherwise (`REAUTH_REQUIRED`), whatever `--yes` says. `plan apply` prints what applying needs as the server computed it (`PlanRead.confirmation`) |
| `-q`, `--quiet` | results only, no hints |
| `-v`, `--verbose` | safe diagnostics on stderr (request ids, timings); never a secret |
| `--timeout <duration>` | per-request deadline (default 30s) |

Global flags may stand before or after the command. `--` ends flag parsing.
An unknown flag, a missing value, a repeated single-valued flag with a
different value and an unknown command are usage errors (exit 2) with a
concrete suggestion when one is close.

## 3. Profiles, context and precedence

A profile binds a normalized server origin, the installation id it saw
there, the authentication method (`oauth` for a person; `service-account`
with a key file; `api-key` with a key file) and non-secret defaults (output,
default target). It never holds a token; tokens stay in the token store
(`credentials.json`, 0600 in a 0700 directory). Profiles live in
`<config dir>/profiles.json` (0600).

Precedence, first wins: explicit flags → explicitly set environment
variables (`EXPONETDB_URL`, `EXPONETDB_PROFILE`, `EXPONETDB_OUTPUT`) → the
named or current profile → the validated project file
(`exponetdb.project.yaml`, its `server` and `defaults`) → safe defaults. A
`--server` that differs from the profile's origin uses no credential of the
profile (credentials are keyed by origin) and says so. When the server's
installation id differs from the one the profile recorded, remote commands
stop with exit 5 until `exponetdb profile add --force` records the new one.

A planned mutation always shows server, profile, target or cluster, tier
and plan id. `plan apply` applies the stored plan; current defaults never
change its target.

### Sign-in scopes and presets

**[DECIDED]** (2026-10-21, after the owner found that a plain
`exponetdb login` asked for `targets.read` only and nothing said how to get
more; `apps/cli/src/presets.ts`.) A scope stays an upper bound: the consent
page offers only the scopes the person holds, production and administrative
scopes stay explicit opt-ins in the browser, and every request is still
checked against the person's permissions, the target's tier and policy.

- **Presets.** `exponetdb login --preset <name>` asks for a named list of
  scopes defined once in the CLI's registry (`exponetdb auth presets` lists
  them from the CLI version in use). A preset is shorthand only; it never
  widens what the server grants.

  | Preset | Scopes |
  |---|---|
  | `read` | `targets.read schema.read migrations.read diagnostics.read backups.read nodes.read audit.read` |
  | `developer:nonprod` | `read` + `migrations.plan migrations.apply:nonprod` |
  | `developer:prod` | `developer:nonprod` + `migrations.apply:prod` |
  | `operator:nonprod` | `developer:nonprod` + `data.read:nonprod connections.operate:nonprod backups.run restore.plan nodes.plan nodes.operate:nonprod` |
  | `operator:prod` | `operator:nonprod` + `migrations.apply:prod data.read:prod connections.operate:prod nodes.operate:prod` |
  | `admin` | `developer:nonprod` + `registry.manage access.read access.manage policy.manage migrations.import schema.manage` |

  Only a preset named `…:prod` holds a production scope. No preset holds
  `restore.execute`, `operations.recover`, `breakglass.activate`,
  `diagnostics.read_sensitive` or `data.read_sensitive`; they are named with
  `--scope`. `--preset` and `--scope` combine (the union), e.g.
  `--preset admin --scope migrations.apply:prod`. Break-glass from the CLI
  (`exponetdb break-glass …`, an owner) signs in with
  `--preset admin --scope breakglass.activate` (`admin` holds `policy.manage`
  for `list`, `show`, `revoke --admin|--all` and the read scopes for
  `availability`); without `policy.manage`, `--scope "targets.read
  breakglass.activate"` is enough for `activate`, `availability`,
  `list --mine` and revoking your own grant. Not with `--device`.
- **The remembered request.** Without `--scope` or `--preset`, `login` asks
  again for the scopes granted at the last sign-in: those of the profile in
  use (an `oauth` profile records them in `profiles.json`, non-secret, as
  `auth.scopes` with the request as `auth.requestedScopes`), else those of
  the sign-in the token store still holds for the server, else
  `targets.read`. `profile add --auth oauth --scopes …` sets the first
  request. A remembered scope this CLI version does not know is dropped with
  a hint. **Production scopes are never remembered** (C-24: production is its
  own opt-in each time); a production sign-in names them again with a
  `…:prod` preset or `--scope`. `--scope` and `--preset` replace the
  remembered request, and a sign-in replaces the grant; the next sign-in
  remembers what was granted then. A profile that was removed, given another
  authentication method or moved to another server while the browser was
  open is left as it is (the sign-in still counts).
- **The device flow** still carries no explicit-consent scope
  ([`../05-mcp/oauth.md` §5](../05-mcp/oauth.md#5-tokens)): `--device` with
  `admin`, a `…:prod` preset or a remembered request holding such a scope is
  refused before anything is sent, naming the scopes; `--device --preset
  developer:nonprod` (or `read`, `operator:nonprod`) works.
- **A missing scope.** When the server refuses with `INSUFFICIENT_SCOPE`,
  `next` holds the exact sign-in that would allow the command: the scopes
  granted now plus the one the server named (`details.requiredScope`, else
  the command's declared scopes), as the smallest preset that covers them
  (when one does) and as an explicit `--scope` list, so signing in again
  never drops what the person already had. A scope the CLI can never hold
  (a Web App scope) gives no sign-in, only `exponetdb auth scopes`; a key
  profile is pointed at `profile show`, since a key's scopes change on the
  server. Suggested commands carry only contract scope names and the server
  origin, whose host the CLI accepts only as letters, digits, dots and dashes
  (or an IP address), so a copied `next` line holds no shell syntax.
- **`whoami` and `doctor`** show the granted scopes, the presets they cover,
  what each preset still lacks (`doctor` names the sign-in that adds the
  next non-production preset and keeps the scopes held now), and (with an
  `oauth` profile) the requested scopes that were not granted: the account does not hold them or the person
  did not tick them on the consent page. **[OPEN: OD-50]** The CLI cannot
  read what the account could be granted (`GET /me` is a Web App action);
  until OD-50 is decided the consent page is where the person sees it.

## 4. Output contract `exponetdb.cli-output/v1`

**JSON** (`--output json`) prints exactly one document:

```json
{
  "schema": "exponetdb.cli-output/v1",
  "command": "migration plan",
  "status": "ok | accepted | requires_action | failed | error",
  "context": { "server": "https://…", "profile": "local", "installationId": "ins_…" },
  "requestId": "req_…",
  "planId": "pln_…",
  "operationId": "op_…",
  "data": { },
  "error": { "code": "POLICY_DENIED", "message": "…", "remediation": "…", "details": { } },
  "next": ["exponetdb plan apply pln_… --wait"]
}
```

`requestId`, `planId`, `operationId`, `data`, `error` and `next` appear only
when known. **NDJSON** (`--output ndjson`) prints one typed record per line:
`{"schema":…,"type":"item","data":…}` for each list item,
`{"type":"progress",…}` while watching, and exactly one final
`{"type":"result",…}` or `{"type":"error",…}` record with the same fields as
the JSON document. A paged listing that fails part-way ends with an
`error` record (`"partial": true`) and a non-zero exit; items printed before
it are never a complete list. **[DECIDED]** (test campaign TC-030, principle 5)
A list that fails before any item arrived is the typed error alone: nothing on
stdout (no table, no count, no "No backups …" text) and no `data` key in the JSON
document, so a script that ignores the exit code cannot read "none" from a failed
read. **[DECIDED]** (test campaign TC-031 to TC-033) A name that does not exist is an
error, never an empty answer: `node list --server <id>` lists only the nodes of that
server (the route has no such filter, so the CLI filters every page before the limit
counts) and answers `NOT_FOUND` for an unknown server, as does
`node enrollment status <server>`; `migration import scratch-check` and
`scratch-copy-commands` resolve the scratch target first (`TARGET_NOT_FOUND`), and
`scratch-check` exits 1 with `SCRATCH_NOT_READY` (the result stays in `data`) while the
scratch cannot take the replay, whereas `scratch-copy-commands`, which a scratch that is
not ready needs, stays exit 0. A command may not name an action the CLI client kind is
refused (a test checks every command): `access grants` was removed, because its action
(`oauth.grant.list_own`) is the browser session's by design, so a delegated token never
reaches it (it always answered `PERMISSION_DENIED`); your connected applications are in
the Web App. Dates are ISO 8601 UTC; ids are never
shortened; absent values are omitted, unknown values are `null` with a
reason field where the contract has one. Neither format carries a token, a
credential, a banner, a hint, color or progress noise; human hints go to
stderr. The human renderer and JSON render the same typed result: no
format decides differently.

A usage error (exit 2) is reported on stderr as text and, when the
invocation asked for JSON or NDJSON (`--json`, `--output`, `-o` or
`EXPONETDB_OUTPUT`, read from the raw arguments even when they did not
parse), also as the error document with `"code": "usage"`, the suggestion as
`remediation` and the help command in `next`.

A plan command takes its request from typed arguments and flags or, with
`--file <json|yaml>`, from a file that is the whole request body: then the
typed flags and body arguments must be left out (a usage error names them;
nothing is silently ignored). The file is bounded (256 KiB), read by the
strict YAML reader or as JSON, and checked against the route's request
schema before anything is sent.

## 5. Exit codes

| Code | Meaning |
|---:|---|
| 0 | the command's contract is met; for a waiting mutation: applied **and** verified |
| 1 | an operation, verification or domain failure (also `partially_applied`) |
| 2 | invalid arguments or input (usage) |
| 3 | sign-in, scope or re-authentication missing or refused |
| 4 | policy, approval or evidence blocks; a person must act (also every `BREAK_GLASS_*` refusal: required, unavailable, grant ended, already active, limit reached, review overdue, notification degraded, review not independent, rule not applicable) |
| 5 | transport failure, server unavailable or incompatible contract |
| 6 | the observation timed out, or the outcome needs reconciliation |
| 130 | the person interrupted the local flow (Ctrl-C) |

A failed verification, a parser, API or network error and an incomplete
list never exit 0. `--no-wait` may exit 0 for an accepted operation; its
output then says `accepted` with the state (`queued`,
`awaiting_approval`), never `succeeded`. CI gates use `--wait`. Wave 3B's
`login`/`logout`/`whoami` keep their flags and messages; their exit codes
follow this table (a refused or revoked sign-in is 3, an unreachable server
5; an unconfirmed revocation on `logout` stays 1).

## 6. Watching operations

`plan apply` and the commands that apply wait by default (deadline 15
minutes, `--timeout-wait`), polling `GET /operations/{id}` (1 s, growing by
half up to 5 s; the SDK honors `Retry-After`); each change of state or
event prints one progress line (state, apply and verification outcome, the
running step, the migration and statement in progress, the operation it
waits for). A lost connection marks the shown state as stale, never as
failed, and polling continues until the deadline.

| State while watching | What the CLI does | Exit |
|---|---|---|
| `succeeded` | ends: applied and verified | 0 |
| `failed`, `verification_failed`, `canceled` | ends with the error code and the inspect command | 1 |
| `needs_attention` | ends; a person decides (`operation show`, `migration resume`) | 6 |
| `awaiting_approval` | prints the bound approval URL once and waits; with `--no-input` ends at once | 4 |
| `queued`, `running`, `verifying`, `needs_reconciliation` | waits: reconciliation is the worker's job and ends in one of the states above | (deadline: 6, `WATCH_TIMEOUT`) |

Ctrl-C stops watching (the server operation continues), restores the
terminal, and prints the operation id and `exponetdb operation watch <id>`
(exit 130). `operation cancel` is a separate, authorized request that the
server admits only before apply starts (`OPERATION_NOT_CANCELABLE`
otherwise).

## 7. Terminal safety

Every remote string (names, notes, messages, error details, SQL, catalog
text) is untrusted. The renderer removes C0/C1 controls, ANSI CSI/OSC/DCS
sequences and bidirectional overrides before printing, measures display
width by grapheme, and marks truncation with `…`. SQL that a person reads to
judge it (statements, definitions, expressions, stored files, scripts on a
terminal) is the exception: there nothing is removed, because a removed
sequence could take a statement with it. What cannot be seen is shown by its
code point, `⟨U+200B⟩`, and so are the characters of these marks themselves,
so SQL cannot imitate one. In a table a long run of hidden characters or
spaces is shortened to its number, and `⏎` marks the line end that closes a
`--` comment. `schema show` prints an expression that does not fit its
table whole below it. The scripts of `cluster bootstrap-sql` and `migration
import scratch-reset-sql` are the exact text in a pipe; every other output keeps
the marks there, and `--json` holds the exact text. Raw bundle bytes are
never printed unescaped; an export writes them to an explicit new file.
Without a TTY there is no spinner, cursor movement or color.

## 8. What the CLI does not do

No remote SQL, `exec`, `ssh`, `db reset --prod`, `migration apply --force`,
ledger repair or self-update; no approval endpoint of its own (ADR-0026 §6);
no command that restores directly (§10). A command for a capability a node
does not offer is not offered.

`dev sql` and `dev shell` are the one local exception: they open the local
test lab's own containers through the local Docker socket, checked by
label and recorded ID, never a server or a registered target
([`lab.md`](./lab.md)).

## 9. The CLI and MCP (Wave 7)

**[OBSERVED]** (2026-10-13; `apps/cli/src/commands/dev.ts`, [`reference.md`](./reference.md),
[`lab.md`](./lab.md); G7 not yet accepted)

- The CLI does not speak MCP. It talks to the REST API only, as above. It
  is the first-party human client (client kind `cli`): a person using it is
  not an "agent" in the sense of OD-13, while the same person's token inside
  an MCP client is
  ([`../08-auth-and-security/identity.md`](../08-auth-and-security/identity.md) §11).
- `exponetdb dev mcp-client` registers the local test lab's MCP client
  through Dynamic Client Registration, as any MCP client would: a public
  client, PKCE, loopback redirect URIs on any port (Claude Code, Codex, VS
  Code, the MCP Inspector, the SDK harness). **[DECIDED]** (owner decision
  2026-10-13, OD-5 revised) The lab runs with
  `EXPONETDB_OAUTH_CLIENT_REGISTRATION=open`, so the registration is
  approved automatically: the output reports `state: active` and
  `clientsAt: <server>/access/oauth-clients` (the client list, where an
  administrator can still disable it), and there is no approval step; you
  consent at sign-in. `exponetdb dev up` serves
  `/mcp` in the lab, and `exponetdb dev test smoke` checks that it answers
  `401` with its resource metadata.
- `exponetdb audit list --client <cli_…>` and `--grant <grt_…>` filter the
  audit by the client and the grant an agent acted through (runbook RB-11).
- What an agent cannot do, a person does here: a `critical` plan (for
  example a `lossy` rollback on production) an agent proposed is refused to
  the agent (`HUMAN_APPLY_REQUIRED`). A plan is bound to the caller who made
  it, so the agent's plan id cannot be applied by the person either
  (`PLAN_BINDING_ACTOR`): the person makes the plan again with the CLI (for
  a rollback `exponetdb migration rollback <migration> --target …`), reviews
  it with `exponetdb plan show <planId>` and applies it with
  `exponetdb plan apply <planId>` after a fresh re-authentication. A
  production plan that waits for approval is approved in the Web App, never
  by the CLI (ADR-0026 §6).
- To check Wave 7 yourself, with the lab and with real MCP clients, follow
  [`../05-mcp/owner-test-package.md`](../05-mcp/owner-test-package.md).

## 10. Backups, restores, statistics and session actions (Wave 9 Part B)

**[OBSERVED]** (2026-10-26; `apps/cli/src/commands/backup.ts`,
`apps/cli/src/commands/diagnose.ts`, `apps/cli/test/backups.test.ts`,
[`reference.md`](./reference.md); G9 not yet accepted. The commands are
built over the committed Part B contracts and the generated SDK; the
server side is in progress, so they are proven against a contract-checked
fake server only, not yet against a running installation.)

- **Reads** carry their source and time and show the measured protection
  as the server computed it (`backup overview`, `backup list <cluster>`,
  `backup repositories`, `backup policy show`, `backup runs`,
  `restore list`, `drill list`, `cluster findings`). A value the server
  could not measure reads as unknown or "not measured", never a guess. The
  paged reads take `--limit`, `--all` and `--cursor` like every list; the
  facts of the answer (protection, counts, WAL coverage) come from its
  first page. A repository location is shown only when the server returns
  it (callers with `registry.manage`); no key, passphrase or storage
  credential is ever read or shown.
- **Plans.** `backup adopt` and `backup policy set` take
  their request only from `--file` (JSON or YAML), checked against the
  contract before anything is sent. `backup ownership --to adopted_runs`
  needs `--host-configuration-unchanged` and `backup retire-repository`
  needs `--storage-kept` and `--no-longer-protected`: each acknowledgement
  is a flag the person types, never a default; without it nothing is sent
  (exit 2). There is no `--force` or other bypass.
  **[DECIDED]** (2026-11-07) `backup attest-offline-key <repository>
  --statement "…"` plans a person's attestation that an offline copy of
  the repository's key exists (ADR-0036 §4); without a statement nothing
  is sent (exit 2). It is applied like every high plan, with
  `exponetdb plan apply <plan>` and its step-up; production also waits for
  an approval.
- **No direct restore.** `restore preview` shows what a recovery would leave
  out and plans nothing. `restore plan` takes the repository, the node, the
  reason and `--at` or `--backup` as flags, or the whole request with
  `--file`; it plans a recovery and shows it with the same preview; it
  has no `--apply`. A person reviews it and applies it with
  `exponetdb plan apply <plan>`, which takes the fresh re-authentication
  through the browser step-up (ADR-0026); `restore.execute` is in no scope
  preset (§3). `drill plan` (always into scratch) and `restore discard`
  offer `--apply`, which is the same `plan apply` path with its step-up.
- **Inline operations** (`backup refresh`, `backup verify`,
  `session cancel`) send an idempotency key and wait by default like
  `plan apply` (§6); with `--no-wait` they report `accepted` (exit 0)
  unless the operation already ended.
- **The offline runbook** (`restore runbook <cluster> --repository <bkr_>
  --out <file>`) is checked against its digest, then written to a new file
  with mode 0700, never over an existing file (an existing path is refused
  before the audited download). `--out -` prints the script alone on
  stdout and the digest and placeholders on stderr; a script with terminal
  control characters is refused there. `drill record-offline --file`
  records a drill run from it as an attestation, labeled as such.
- **Diagnostics:** `diagnose query-stats` (CAPABILITY_UNAVAILABLE without
  pg_stat_statements), `diagnose table-stats` (bloat labeled an
  estimate), `diagnose advisors --category …` (rules that did not run are
  listed with their reason, never a pass), `finding summary`, and
  `finding list`, which now reads the findings across the targets you may
  read (`finding.list`) with `--target`, `--kind drift|health|advisor|statements`
  and `--code`. Statement text, engine labels and catalog text are
  untrusted and printed inert (§7).
- **Sessions:** `session list` shows the pid, backend start and query start
  the actions take; `session cancel <target> <pid> --backend-start
  --query-start` cancels only while the same query runs; `session
  terminate <target> <pid> --backend-start --condition
  stalled|idle_in_transaction|long_running|any` plans a termination whose
  condition is re-checked when it runs.
- **[OPEN]** `drill record-offline` needs a fresh re-authentication, and the
  server has no step-up binding for `restore.drill.offline.record` yet
  (only `plan.apply` and `node.enrollment_token.reveal`), so from the CLI it
  ends with `REAUTH_REQUIRED` and points to the Web App until one exists.


## 11. The CLI and the Web App

**[DECIDED]** (2026-12-23, under the owner's delegation) The CLI and the Web
App are meant to offer the same reads and actions, and to call them the same. What one side
offers and the other does not is written down with its reason in
`apps/cli/test/web-app-parity/registry.ts`; `web-app-parity.test.ts` compares
the operations the two sources name and the pages of the navigation with it,
and fails when one side gains an operation or a page the other lacks. It does
not compare flags, filters or what a page shows.

Differences that stay:

- **Actions of the browser session**, such as approving, passkeys and other
  factors, your own profile, sessions and connected applications, typing a
  password, saving a query, raw statement text and the audit export. The
  server refuses these actions to the CLI (`clientKinds` in
  `packages/contracts`): a person does them in the browser.
- **SQL on a database and its rows.** The CLI runs none (§8).
- **Actions that ask for a proof made moments ago** and that the step-up
  hand-off (ADR-0026) is not built for, such as inviting a person or creating an
  API key.

Nothing else is missing today. A gap somebody means to close later is marked
`open` in the registry.

**Names.** The plain word of the Web App wins. A renamed command keeps its old
name as an alias, for the command and its help. The `command` field of the JSON
output (§4) shows the new name, also when the old one was typed.

| Command | Old name, still accepted |
|---|---|
| `server remove`, `cluster remove` | `server retire`, `cluster retire` |
| `operation verify-again` | `operation retry-verification` |
| `schema compare` | `schema diff` |
| `access oauth-clients` | `access clients` |

`database list` and `database show` are aliases of `target list` and `target
show`: the Web App says "Databases".

**One database.** **[OBSERVED]** (`apps/cli/src/commands/database.ts`,
`apps/cli/test/database.test.ts`, `apps/server/test/cli-import.int.test.ts`)
`lock list`, `health history`, `schema list`, `drift list`, `target settings`
and `target roles` show what the pages of a database show. What is read from the
database names its source and time, and a list the server cut says so. `health
history` leaves a time without samples out of its stretches, never as healthy,
and marks samples that stand alone between two gaps; a
setting that can carry a secret is listed without its values, and one that
ExponetDB's own read session sets as not visible. The command offered for the
next page repeats the arguments and filters of the list and goes on behind the
last item shown.
`drift accept <finding> --reason "…"` plans the acceptance
of a target's open drift like the Web App does: the plan is applied, and
approved where the policy asks for it, like every other plan.

**The whole installation.** **[OBSERVED]** (`apps/cli/src/commands/installation.ts`,
`apps/cli/test/installation.test.ts`, `apps/server/test/cli-import.int.test.ts`)
`overview` counts databases, open findings and operations; a count that is not
complete says "at least", and a part the caller may not read says so instead of
showing zero. `installation health` is the health of ExponetDB itself and names
the parts nobody observed. `certificate list` shows when the certificates of
nodes and PostgreSQL expire. `node jobs` keeps what a node reported apart from
whether its signature was verified. `audit chain` ends with exit code 1 when the
chain does not hold, when copies of its checkpoints are missing and when the
last check of the worker failed: the read itself starts at the latest
checkpoint, so it proves nothing about what lies before it. `server remove-check` and
`cluster remove-check` list what blocks a removal, as the Web App does before it
offers the plan; `server remove` and `cluster remove` plan it.

**Who may do what.** **[OBSERVED]** (`apps/cli/src/commands/access-detail.ts`,
`apps/cli/src/commands/settings.ts`, `apps/cli/test/access-detail.test.ts`,
`apps/server/test/cli-import.int.test.ts`)
`access review` shows every live role binding that reaches production, those
without an end first; `--reach all` shows every live one. `access identity` and
`access service-account` show one person or program, `access grants` and
`access api-keys` what programs may do, with every scope and database.
`access oauth-client` shows where a client may send people and whether the
approval was for the metadata it has now. These reads need `access.read` for the
whole installation: without it they are refused, never shortened to a part.
`policy list` and `policy show` print the rules for changes and what is in
effect, `notification list`, `notification acknowledge` and
`notification channels` the notifications about break-glass.
`plan authorizations` lists the windows `plan authorize` made, and
`plan revoke-authorization` ends one. A use nobody recorded reads as "no use
recorded", which does not prove that there was none.

**Changing who may do what.** **[OBSERVED]** (`apps/cli/src/commands/access-change.ts`,
`apps/cli/test/access-change.test.ts`, `apps/server/test/cli-import.int.test.ts`)
`access bind-role`, `access remove-role`, `access enable-identity`, `access
erase-identity`, `policy change`, `notification add-channel` and `notification
change-channel` make the same plans as the Web App and stop there: none offers
`--apply`. The plan shows whole what changes: the roles before and after, each
parameter of a rule now and after, what an erasure removes for good. `plan apply`
then asks for the confirmation in the browser (ADR-0026) and waits for the
approvals the server requires. `policy change` sends only the parameters named
with `--set`; the server keeps the others. The endpoint and the signing secret of
a channel are typed or read with `--stdin`, never taken from the command line,
and never shown; the plan names the host. `access enable-identity` names the
roles that count again. A denied plan names the rule that denies it. `access add-oauth-client` and
`access refresh-oauth-client` have the server fetch the metadata of a client,
which a person then approves in the Web App.

**Stored migrations.** **[OBSERVED]** (`apps/cli/src/commands/bundles.ts`,
`apps/cli/test/bundles.test.ts`, `apps/server/test/cli-import.int.test.ts`)
`migration promotion <project>` shows how far every stored migration is in each
environment, from what ExponetDB recorded; `--environment <slug>` lists what a
plan can take there with what the evidence environment says, counts what is
reverted, failed or divergent, and names the command that plans. `migration bundle show` and `migration bundle file` show the
stored revisions and their text; characters that cannot be seen are shown by
their code point. `migration discard` takes a migration that is
applied nowhere out of the pending ones: an audited record, not a plan, like in
the Web App. `migration purge-revisions` plans deleting old revisions; the plan
lists each one, and applying it needs the confirmation in the browser.
