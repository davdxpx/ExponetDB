# ADR-0048: ExponetDB reads a PgBouncer and changes its general limits: set in the running pooler, kept in a file of its own, without a reload or a restart

| | |
|---|---|
| Status | **Proposed** (2026-12-23). Nothing is built. Revised the same day after an independent review that tried the first draft in containers |
| Date | 2026-12-23 |
| Builds on | [C-1](../../00-product/constitution.md) (ExponetDB is never in the data path), OD-20 (ExponetDB owns a managed include, not the file), [ADR-0014](./0014-node-agent-outbound-mtls.md) (typed capabilities), [ADR-0037](./0037-durable-long-running-node-capabilities.md) (transient units) |
| Related | [`capabilities.md`](../../07-node-agent/capabilities.md), [`performance.md`](../../10-observability/performance.md) (limits per role), [`vision-and-scope.md`](../../00-product/vision-and-scope.md#non-goals) |

## Context

Many applications reach PostgreSQL through PgBouncer. When its pool is too
small, clients wait there while PostgreSQL looks idle; when it is too large, it
takes every connection the server has. Neither shows in PostgreSQL. Today
ExponetDB knows a pooler only as an address of a database.

The scope allows ExponetDB to "configure and observe a pooler". It does not
become one, and does not install one.

**[OBSERVED]** in containers, 2026-12-23, the same with PgBouncer 1.18.0
(Debian 12), 1.22.0 (Ubuntu 24.04) and 1.26.2 (PGDG) unless a version is named:

| Question | Answer |
|---|---|
| Who may use the admin console without a password? | The operating system user PgBouncer runs as, over its Unix socket, as the user `pgbouncer`, whatever `auth_type` says. Any other system user is refused |
| Can a file be checked without loading it? | No. The program has no option for it |
| What does a reload load? | The whole file, with every edit nobody has loaded yet, and the files of passwords and access rules it names. A broken access file locks every application out, while the console still answers |
| What if the reload meets a value it does not accept? | It stops there. Settings of `[pgbouncer]` after that line are at their built-in defaults from then on, in the running pooler |
| Does a reload touch connections? | 1.22.0 replaces every server connection, also when nothing changed |
| What does `SET key = value` on the console do? | It changes that one setting in the running pooler and nothing else. It works while the file beside it is broken. A value that is not a number and an unknown setting are refused, and the old value stays |
| Does it survive? | No. The next reload or start takes the file's value |
| What if an included file is missing or cannot be read? | The reload stops there, and PgBouncer does not start |

So a reload is the dangerous part: it makes ExponetDB answer for the
administrator's whole file. `SET` is not.

## Decision

### 1. An installation without PgBouncer sees nothing new

The operator names a pooler in the node agent's configuration, as for a
PostgreSQL instance: its unit, main file, socket directory and port, its system
user, ExponetDB's file (§3), and the instance it belongs to.

- Without that entry the agent does not report the pooler capabilities. There is
  no menu entry, no empty page, no finding and no warning. The documentation
  says how to add one.
- The agent does not search for a PgBouncer, and ExponetDB does not install,
  start, stop or remove one.
- With the entry, the cluster's page gets a section "Connection pooler". A
  pooler that does not answer is an error there, with its reason, never "no
  pooler".
- An agent from before this decision refuses a configuration with a member it
  does not know, and does not start. So the agent is updated first and the entry
  added after; before going back to an older agent the entry is taken out. The
  runbook says so.

Not covered: a pooler on another host than its database, in a container or run
by a hosted provider, one without a Unix socket or with its socket in `/tmp`,
and several PgBouncer processes on one port.

### 2. Reading: `pooler.inspect@1`

The root helper starts a short transient unit under PgBouncer's system user, as
it does for the backup engine. The unit runs the helper's own program, sends a
fixed list of `SHOW` commands and ends. That login could also stop the pooler,
so the commands are compiled in, and no text of a job becomes part of one. The
agent's PostgreSQL client gets a console mode for it: the simple protocol, and
none of the startup options it sends to PostgreSQL, which PgBouncer refuses.

A `stats_users` entry was not taken because it needs a password on the host;
reading over the network, because it needs one in the Control Plane.

| Read | Leaves the host | Does not |
|---|---|---|
| `SHOW VERSION`, `STATE`, state of the unit | all | |
| `SHOW CONFIG` | the settings of §3 and the pool mode | every other setting is "withheld" |
| `SHOW DATABASES` | name, sizes, limits, mode, paused, whether it points to this instance | host, port, database, forced user |
| `SHOW POOLS`, `SHOW STATS` | connections by state, longest wait, totals | |
| the files | for each setting of §3 its value, and whether it comes from ExponetDB's file, the administrator's or the default | every other line: `[databases]` can hold passwords |
| not read | | `SHOW CLIENTS` and `SERVERS` (addresses, application names), the file of passwords |

When the running value and the file's differ, both are shown: someone used the
console, or an edit is not loaded yet. Names of databases and users are
untrusted text, as everywhere.

A read happens when a person opens the section or makes a plan, not on a timer.
Every answer carries its time. A history needs a bundle of its own and is not
part of this decision.

### 3. What can be changed

| Setting | Values |
|---|---|
| `default_pool_size`, `max_client_conn` | whole number, 1 to 100000 |
| `min_pool_size`, `reserve_pool_size` | whole number, 0 to 100000 |
| `max_db_connections`, `max_user_connections` | whole number, 0 (no limit) to 100000 |
| `query_wait_timeout` | whole seconds, 1 to 86400. `0`, wait forever, is not offered |

The range is checked in the contract, in the planner and in the helper:
PgBouncer itself accepts `max_client_conn = 0`, which lets nobody in. A setting
the running version does not list is refused.

**Where a value stays.** ExponetDB owns one file, for example
`/etc/pgbouncer/exponetdb.ini`. The administrator creates it, empty and readable
by PgBouncer's user, and adds one line at the end of the section `[pgbouncer]`:

```ini
[pgbouncer]
; the administrator's own settings
%include /etc/pgbouncer/exponetdb.ini
```

The file holds `name = number` lines of the table above and comments, never a
section header: a second `[pgbouncer]` header sets everything before it back to
defaults. ExponetDB never writes the main file. A plan is refused, with the step
for the administrator, when the line is missing, stands twice or in another
section, or when a planned setting stands after it and would win.

**Shown, not changed:**

- **The pool mode.** From `session` to `transaction` an application may lose what
  it keeps in a session: settings, temporary tables, `LISTEN`, advisory locks.
  ExponetDB cannot see whether it needs them, so the administrator changes the
  mode together with the application.
- **A database's own sizes.** They stand in one line with the address and
  possibly a password, and need a reload. The plan names the databases with a
  size of their own, which the general size does not reach.
- **PgBouncer's limit for one user.** It needs a reload; 1.18.0 and 1.22.0 do not
  show it, so nobody could verify it; and a second line for a user silently
  replaces the administrator's whole line. The limit of one role is set in
  PostgreSQL (`postgres.roles.apply`), where it also counts for connections that
  do not come through the pooler.

### 4. A change is a plan: `pooler.apply@1`

A new plan kind, `pooler.settings.apply`, of class `high`, in the list of kinds
that need a person's approval on production. It takes the exclusive place of the
cluster's configuration, so it never runs beside a change of PostgreSQL's
settings. It is available in the Web App, the REST API and the command line, and
not through MCP (OD-29).

**The plan shows** each value now and after; what it does to connections (§5);
the pools there are now, times the size after, next to `max_connections` of the
server less its reserved ones; and the way back.

**It is bound to** the keyed digests of the main file and of ExponetDB's file,
the version, and the running values of the planned settings. Apply reads them
again and refuses when one changed.

**The steps.**

1. The helper writes ExponetDB's file, atomically, and keeps the one before.
2. It sends one `SET` for each planned setting, built from a compiled-in name
   and a checked number.
3. It reads `SHOW CONFIG` and compares the planned settings.

The file is written first: when the host stops between the steps, the next start
takes the planned values, and the next read shows running and kept value side by
side. PgBouncer is **not reloaded**, so nothing else in the administrator's file
is loaded by ExponetDB.

**If a `SET` is refused or the read shows another value**, the same job sends the
values from before, puts the file from before back and reads again, as
`postgres.hba.apply` puts back a file PostgreSQL does not accept. When all is as
before, the operation is failed with nothing applied. When it is not, or the
console does not answer, the outcome is unknown; a person has to look, and
nothing is tried again.

**Verified** means a separate read afterwards shows the planned values, running
and in the file. It does not prove that the administrator's file loads at the
next start; nothing can prove that without loading it, and the plan says so.

**The way back** is a new plan. The operation keeps the values from before, and
which of them came from ExponetDB's file. A setting can also be handed back: its
line is taken out, and the running value becomes the administrator's one, or
PgBouncer's default when there is none.

### 5. What happens to running connections

**A change never stops a running statement, and there is no restart.**
**[OBSERVED]** through `SET`, the same with the three versions:

| Change | Running statements | Open clients | New ones |
|---|---|---|---|
| smaller `default_pool_size` | finish | stay | wait until the pool is below the new size; a surplus connection closes when it becomes free |
| larger `default_pool_size` | not touched | stay | those already waiting get a connection at once |
| lower `max_client_conn` | not touched | all stay and go on | refused with "no more connections allowed" until enough have left. The console still answers |
| lower `max_user_connections` or `max_db_connections` | finish | stay | **connections that are open go on being used**: only new ones to PostgreSQL are stopped. The number falls as they close, by `server_idle_timeout` or `server_lifetime` |
| lower `query_wait_timeout` | not touched | **a client that has already waited longer is disconnected** with an error within seconds | the same after the new time |

The plan puts this first whenever a number goes down, with the clients waiting
and the connections open at that moment.

**ExponetDB has no action that reloads, restarts or stops PgBouncer.** With
Debian's and Ubuntu's unit a restart sends `SIGINT`. **[OBSERVED]** (1.26.2, pool
mode `transaction`) a running statement finishes, a client without one is cut off
with "server shutting down", and new clients are refused until the pooler is
back. Settings that need a restart (address, port, socket) are therefore not in
the list, and the administrator installs new versions.

### 6. Rights

- Reading needs the permission that reading the cluster's configuration needs; a
  plan needs the one for changing it, for the cluster's tier. No new permission.
- The operator can turn each capability off by name.
- The helper's unit gets write access to `/etc/pgbouncer`, only where it exists.
  ExponetDB's file has to be a regular file, not a link, in a directory only root
  can write to; otherwise the plan is refused.
- Every refused and every applied change is in the audit, like the other changes
  through a node.

## Consequences

- A person sees whether clients wait in the pooler, and can change the size with
  the server's own limit beside it.
- What only a reload can change stays with the administrator.
- It needs a new version of the node agent.
- The rules rest on how three versions behave. The integration test runs against
  those of Debian, Ubuntu and PGDG and repeats the tables above, so a version
  that behaves differently shows as a failed test.

## Not decided here

A history of waiting clients, proposals from it, poolers on other hosts, changes
that need a reload, other poolers.

## Pieces

| Piece | Contains | State |
|---|---|---|
| 1 | configuration entry, console mode, `pooler.inspect@1`, the test against three versions | planned |
| 2 | REST, command line, section on the cluster's page, runbook | planned |
| 3 | `pooler.apply@1`, plan kind, form, lab with running clients | planned |
