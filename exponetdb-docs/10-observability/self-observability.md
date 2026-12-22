# Self-observability

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; Wave 2 implementation (§7) accepted with G2 on 2026-10-05; the self-watch and its alerts (§8) since 2026-12-22 |
| Applies to | Wave 2 (logging, tracing, metrics foundations), every later wave |
| Read before | [`../03-database-model/statement-redaction.md` §6](../03-database-model/statement-redaction.md#6-logs-of-exponetdb-itself), [`../08-auth-and-security/secrets.md`](../08-auth-and-security/secrets.md) |

ExponetDB must be able to explain its own behavior: why a plan was refused,
why an operation is slow, why a sample is missing. It must do that without
becoming a second store of the data it protects.

## 1. Signals

**[DECIDED]** shapes, **[PLANNED]** backends.

| Signal | Format | Destination (V1) | Retention |
|---|---|---|---|
| Logs | structured JSON lines (one event per line), fields below | container stdout → Coolify log collection; optional shipping to the Exponet log store when it exists | 30 days |
| Traces | OpenTelemetry spans (W3C trace context) | OTLP exporter, disabled by default in V1; enabled when an Exponet tracing backend exists | backend-defined |
| Metrics | OpenTelemetry metrics, also exposed as Prometheus text on an internal port | internal scrape (reos-01 private network) | backend-defined |
| Errors | error events with stable codes | Sentry-compatible endpoint, **optional**, with the same redaction as logs | 30 days |
| Audit | not a telemetry signal | Control Store audit tables ([`../02-control-plane/audit.md`](../02-control-plane/audit.md)) | permanent |

Audit and telemetry are separate: telemetry may be sampled, dropped or lost;
audit may not.

## 2. Log fields

| Field | Example | Notes |
|---|---|---|
| `ts`, `level`, `msg` | | `msg` is a stable event name (`operation.step.finished`), not prose |
| `role` | `serve` / `worker` / `gateway` | process role |
| `requestId`, `traceId`, `spanId` | | correlation with API responses (`requestId` is returned in every error) |
| `operationId`, `planId`, `jobId` | `op_01K…` | when applicable |
| `targetId`, `clusterId`, `nodeId`, `tokenId` | | ids, never connection strings or token secrets |
| `actor` | `{kind: human, id: idn_…}` / `{kind: agent, client: cli_…, on_behalf_of: idn_…}` | ids only, no names or e-mail addresses |
| `code` | `PLAN_STALE` | error codes from [`../02-control-plane/error-model.md`](../02-control-plane/error-model.md) |
| `durationMs` | | |
| `tool`, `toolVersion`, `catalogDigest`, `argumentsDigest`, `era`, `protocolVersion`, `rpcMethod`, `rpcCode`, `grantId`, `clientId` | `targets_list`, `1`, `sha256:…`, `hmac-sha256:…`, `modern`, `2026-07-28`, `tools/call` | one `mcp.request` line per `/mcp` request (Wave 7); shapes only, never arguments, results, client names or the token; a value outside its shape is dropped. A tool call names the tool's contract version, a `tools/list` the digest of the list it served, so a changed catalog is visible in the log (rug-pull detection, Wave 7 order §30). **[DECIDED]** (Wave 7 follow-up) The line of a *refused* tool call (an edge denial after the body was read, an unknown tool, or any outcome other than a result) also carries `argumentsDigest`: `hmac-sha256:<hex>` over the RFC 8785 text of the call's `arguments`, under the installation's pseudonym key and the kind `tool_arguments` (the construction of `ipHash` and `userAgentHash`, [`audit.md` §1](../02-control-plane/audit.md)), so a repeated or retried refusal can be recognized and no value is logged; an answered call has none, and an edge composed without the key logs none, never a plain hash. The edge waits at most 250 ms for the digest (the key is loaded from the Control Store once per process): a slow store never holds up a refusal, the line is then written without it |
| `reason` of `authz.denial_concealed` | `role_scope`, `target_restriction`, `tier_restriction` | a refusal that answered like an unknown object (error-model.md §4): REST and `/mcp` log the true reason with the request id and the route, never the requested path or id |

Never logged: secrets, tokens (even hashed), connection strings with passwords,
raw statement text (only redacted text and digests), PostgreSQL `DETAIL`, row
data, request bodies of `data.read`, IP addresses in clear (hashed, as in
audit), cookies, authorization headers. The logger is wrapped with a field
allowlist per event and a pattern denylist as a second line
([`../08-auth-and-security/secrets.md` §2](../08-auth-and-security/secrets.md#2-envelope-encryption)).

## 3. Core metrics

| Metric | Labels | Why |
|---|---|---|
| `exdb_http_requests_total`, `exdb_http_request_duration_seconds` | route template, method, status class, client kind | API health |
| `exdb_mcp_requests_total` | era (`modern`, `legacy`, `none`), status class | MCP traffic by protocol era (when legacy can be retired) |
| `exdb_mcp_tool_calls_total`, `exdb_mcp_tool_call_duration_seconds` | tool, outcome code (`ok` or the error code), era | agent behavior |
| `exdb_mcp_denied_total` | reason (closed set: `origin`, `host`, `invalid_token`, `insufficient_scope`, `rate_limited`, `version`, …) | refusals at the `/mcp` edge |
| `exdb_policy_decisions_total` | rule id, decision | which rules bite **[PLANNED]** |
| `exdb_operations_total` | kind, class, outcome | **[PLANNED]** |
| `exdb_operation_step_duration_seconds` | kind, step | slow steps **[PLANNED]** |
| `exdb_sampler_lag_seconds` | sampler | freshness of health data **[PLANNED]** |
| `exdb_sample_failures_total` | sampler, cause | gaps **[PLANNED]** |
| `exdb_agent_connected` | node | gateway view **[PLANNED]** |
| `exdb_agent_job_duration_seconds` | capability, outcome | **[PLANNED]** |
| `exdb_control_store_query_duration_seconds` | process role, query class | Control Store pressure |
| `exdb_lock_wait_seconds` | domain kind | exclusivity contention **[PLANNED]** |
| `exdb_audit_chain_verified` | scope (`incremental`, `full`) | integrity checks |
| `exdb_operations`, `exdb_operation_oldest_waiting_seconds` | state (the six that have not finished) | **[OBSERVED]** (VC-037) refreshed by the worker task `metrics.refresh` every 30 s from the Control Store: operations waiting, running or needing attention, and how long the oldest one has waited |
| `exdb_nodes`, `exdb_node_certificate_not_after_timestamp_seconds` | state (`pending_binding`, `active`, `degraded`, `offline`, `binding_failed`, `revoked`, `decommissioned`) | **[OBSERVED]** (VC-037, VC-039) nodes by state with `offline` judged by the heartbeat, and when the soonest certificate of a node that can connect ends, as a Unix time (the year 2100 when none): alert when it minus `time()` is below 86,400. `exdb_metrics_refreshed_timestamp_seconds` is when the worker last set the gauges; alert when it stops advancing, because they are then stale |
| `exdb_operation_oldest_seconds`, `exdb_operation_leases_expired` | state (the six that have not finished) | **[OBSERVED]** (maturation STB-09, 2026-12-05) refreshed by `metrics.refresh`: per state, how long its oldest operation has been in it since its last transition (a lease renewal does not count); and how many operations hold a worker lease that ran out (a lost or stuck worker). Alert on `running`, `verifying` or `needs_reconciliation` older than the longest job window, and on any expired lease that persists |
| `exdb_backup_catalog_refresh_failed_24h`, `exdb_maintenance_task_running_seconds` | none | **[OBSERVED]** (STB-09, STB-08) catalog refresh operations that ended without success in the last 24 hours; how long the longest-running maintenance task has been running. A cluster no node serves is not planned and stays a `backups.system_refresh_unreachable` warning (nothing was refreshed, nothing failed) |
| `exdb_worker_heartbeat_age_seconds` | none | **[OBSERVED]** (STB-09) exported by `serve` from its `workers` readiness check: seconds since the newest heartbeat of a running worker (-1 for none). The worker's own gauges freeze with a dead worker; this one does not |
| `exdb_targets` | state (the six health states) | **[OBSERVED]** (VC-037) registered targets by health state

Labels never contain target names, user ids or other high-cardinality or
personal values; target-level detail belongs in the Control Store's health
tables, not in metrics.

## 4. Tracing

One trace per API request or MCP tool call, continued into worker steps and
agent jobs (the trace id travels in the signed job envelope as metadata, not as
part of the signed payload's authority). SQL spans record the query **class**
and digest, never text. Sampling: 100 % for errors and for operations, 10 % for
reads (configurable).

## 5. Self-checks

Scheduled checks whose failures become findings on the **installation** subject
(shown in the Web App and in `GET /installation/health`):

- audit hash chain verification (hourly, incremental) and checkpoint export;
- sampler lag and failure rate;
- keyring: exactly one active key, every secret decryptable (sampled);
- certificate expiry of the gateway, issuing CA, job-signing key age;
- Control Store size growth and partition maintenance success;
- clock skew between processes and the Control Store.

**[OBSERVED]** (2026-10-13, Wave 8 server batch S1;
`packages/application/src/installation-health.ts`) `GET /installation/health`
serves the Control Plane's health as components (Control Store, workers,
maintenance tasks, samplers, data-read workers, gateway, keyring, audit chain)
with their source, time, reason codes and counts. Since 2026-12-22 the answer also carries the open alerts of the self-watch
(`alerts`, §8) for callers who manage the installation. **What is not built, as a
limit and not a gap in the answer:** these self-checks do not write findings.
A finding belongs to a target (`observation.findings` needs one), and the
Control Store is never a managed target, so "findings on the installation
subject" is not stored anywhere; the health read derives the components when
asked, from the process heartbeats, the maintenance task table, the serving
process's readiness checks, the keyring and the audit tables. Of the checks
listed above the read covers audit chain verification and export (the outcome
of the worker's tasks), sampler lag, the keyring (keys loaded against keys
referenced), and the maintenance tasks' failures (partition maintenance
included). It does **not** cover the sampled
decryptability of every secret, the Control Store's size growth, the
job-signing key's age, or the gateway's certificate (minted in memory, recorded
nowhere); `GET /nodes/certificates` shows the certificates the store holds and
names the ones it cannot know. Anything the read cannot observe is listed in
`unobserved` with a reason, never counted as operational.
**[DECIDED]** (verification campaign fix VC-003, 2026-11-02) Every role's
readiness has the degrading check `audit_clock`: it warns `audit_clock_skew`
when the newest audit event lies more than a minute ahead of the database
clock (a clock step forward and back). Every audited change is then refused
with 503 `AUDIT_CLOCK_SKEW` naming both times, reads keep working, and the
role stays in service ([RB-16](../12-operations/incident-model.md),
[OD-69](../00-product/open-decisions.md#od-69-audit-chain-and-clock-skew)).
**[DECIDED]** (verification campaign fix VC-042) The degrading check `audit_partitions`
reads the monthly partitions of `audit.audit_events` (`audit.partition_inventory`):
it fails `audit_partition_missing` when the current month has no partition (every
audited change then fails and answers 503 `CONTROL_PLANE_DEGRADED`, reads go on),
fails `audit_partition_ending` when now + 7 days is not covered, and warns
`audit_partition_margin_low` under 30 days of cover. The worker task `audit.partitions`
keeps three months ahead; the check notices when it did not (a long worker outage, a
Control Store restored from an older dump into a later month).

**[DECIDED]** (verification campaign fix VC-040) Every role's readiness has the degrading
check `clock_skew`: it warns `clock_skew` when the process clock differs from the Control
Store's by more than 5 seconds. A plan's `created_at` and `expires_at`, a node's offline
judgement and an enrollment token's reveal window are taken from the database's clock, and the
worker keeps its belief about its operation lease on the monotonic clock, so a stepped or
skewed process clock neither stretches a plan's life nor flaps the nodes nor decides the lease.

**[OPEN: D-SEC-3]** (maturation SEC-07, staged; built, a provisional [decision](../14-roadmap/maturation/decisions.md) the owner confirms) Every role's readiness has the degrading check
`control_store_transport`: it warns `control_store_plaintext` (no TLS) or
`control_store_unverified` (TLS that skips the certificate or name check, as the `pg` driver reads the URL) when the role reaches a Control
Store on another host without verifying the server and without
`EXPONETDB_CONTROL_STORE_TLS=disable`; the role also logs `startup.control_store_transport`
once at startup with the same reason (never the URL). The role stays `degraded`, never
`not_ready`, so the finding cannot take an installation down
([deployment.md §2](../12-operations/deployment.md#2-configuration)).

## 6. What happens when observability is down

Nothing in ExponetDB's correctness depends on telemetry. If the log shipper,
metrics scraper or tracing backend is down, operations proceed; audit is still
written. If **audit writing** fails, mutations stop (fail closed, C-31).

## 7. Implementation (Wave 2)

**[OBSERVED]** (Wave 2) [`packages/observability`](../../packages/observability/README.md)
and the composition root of [`apps/server`](../../apps/server/README.md):

- **Logs.** One JSON line per event on stdout (one-shot commands log to
  stderr and print their result on stdout). A log line can only carry
  allowlisted fields with validated values (ids must be well-formed ids,
  codes must be tokens; there is no free-text field); unknown or invalid
  fields are dropped and named. A second line of defense, a secret-shape
  denylist, runs over every string; **[OBSERVED]** (Wave 8 completion,
  2026-10-20) its repetitions are bounded so that it runs in linear time on
  long adversarial text (`redaction.test.ts`, "redaction stays linear"). Errors become class, code (ExponetDB
  code or SQLSTATE) and cause code; messages, PostgreSQL `DETAIL`/`WHERE`
  and stacks are never logged. **[DECIDED]** (test campaign TC-013, D-09) Every
request the REST API answers `500 INTERNAL` writes one `http.request_failed` line
with the error class, its code, the cause code (a SQLSTATE such as `42501`) and the
route template (`route` takes a path, so an operation id is dropped); before this an
error with a code outside the catalog was answered `500` and never logged, so the
cause of a 500 could not be found. The redaction corpus
  (`packages/observability/test/redaction.test.ts`) covers credential URLs,
  conninfo, `Authorization` and `Cookie` values, JWTs, private keys, cloud
  keys, every ExponetDB token prefix (since Wave 3A also session `exst_`,
  CSRF `exck_`, setup `exsu_`, invitation `exiv_`, recovery `exrc_` and
  ceremony `exch_`), setup and invitation links with the token in the
  fragment, `otpauth://` enrollment URIs, bare TOTP secrets, recovery codes
  with and without separators, OTP fields, `PASSWORD '…'` in SQL, IP
  addresses, nested objects, arrays and PostgreSQL errors with statement
  text; a canary proves the sanitizer runs. The repository secret scan
  (`bun run secrets`) knows the same token prefixes and `otpauth://` URIs.
- **Metrics.** Prometheus text on each role's internal listener
  (`EXPONETDB_INTERNAL_LISTEN`, default `127.0.0.1:9464`, `/metrics`). Every
  label declares a closed value set or a capped pattern; id-like values
  become `other`. Wave 2 registers `exdb_build_info`,
  `exdb_http_requests_total` and `exdb_http_request_duration_seconds`
  (route template, never the raw path), `exdb_control_store_query_duration_seconds`,
  `exdb_audit_chain_verified`, `exdb_maintenance_task_runs_total` (task,
  outcome) and `exdb_operations_loop_total` (outcome: `idle`, `waiting`,
  `lease_lost`, `start_failed` (STB-01, 2026-12-05), `done`, `error`; a loop
  failure is logged as `operations.loop_failed` with the error's class, its
  stable code and its cause's code, never a message). The other metrics of
  §3 come with the waves that build their subjects.
- **Tracing.** W3C trace context always; OTLP/HTTP export only when
  `EXPONETDB_OTLP_ENDPOINT` is set; span attributes allowlisted; SQL spans
  carry the query class only.
- **Probes.** Public probes on `serve` only, status and request id
  ([`health.md` §8](./health.md#8-control-plane-health)); per-check detail on
  the internal listener (`/healthz/detail`). Readiness checks per role:
  `control_store`, `role_credential`, `installation`, `schema`, `keyring`
  and `heartbeat` (critical); for `serve`, `workers` (a live worker,
  degrading); for `worker`, `audit_export`, `audit_chain` and `maintenance`
  (degrading). (STB-08, 2026-12-05) `maintenance` also warns
  `maintenance_task_overdue` while a task runs past its budget (15 minutes;
  30 minutes for `audit.verify_incremental`, 2 hours for `audit.verify_full`);
  the worker renews a running task's 300 s lease every minute, so a long task
  is never claimed and run a second time by another worker, and logs
  `maintenance.task_overdue` once. A task is never abandoned for running long.
  When a renewal is refused (the lease ran out, for example after a Control
  Store outage longer than 300 s), the worker logs `maintenance.lease_lost`
  and aborts the task's signal: the audit chain verification stops at its
  next batch; the other tasks are short and idempotent and finish their run
  (REV-STAB F5).
  `maintenance.loop_failed` and `operations.loop_failed` carry the error's
  class and codes (`describeError`).
- **Self-checks** (§5) run as worker maintenance tasks under leases, one
  worker per task: audit partitions (6 h), checkpoint and export (hourly,
  export retries every 5 min), incremental (hourly) and full (daily) chain
  verification, plan expiry (1 min), idempotency-key and heartbeat pruning
  (hourly), data-key re-wrapping after a key rotation (10 min). A failure
  is logged by code; a failing export or chain verification, or a task
  failing three times in a row, turns the worker `degraded`. Findings on the
  installation subject come with the Web App (Wave 8). Sampler, certificate
  and clock-skew checks come with the waves that build those parts.

## 8. Self-watch: silent failures become alerts

**[OBSERVED]** (2026-12-22) A backup that quietly stops is worse than an error
message. The worker therefore judges every 15 seconds whether ExponetDB and the
servers it looks after still do their work, and turns what does not into an
**alert**: in words, once per cause, to people and to the outside. Rules:
`evaluateWatch` in [`packages/observability`](../../packages/observability/README.md)
(pure); facts: `apps/server/src/composition/self-watch.ts` (reads the Control
Store only); storage and announcements: `packages/registry/src/alerts.ts`
(table `notify.alerts`).

### 8.1 What is watched

| Alert | Raised when | Severity |
|---|---|---|
| `web_down`, `gateway_down` | no sign of life of the role for 150 s, or 3 crashes in 10 minutes (the gateway only while nodes exist) | critical |
| `node_unreachable` | the node agent sent no heartbeat for 2 minutes | critical |
| `node_refuses_jobs` | the agent is connected and refuses jobs, for example because its journal is full or damaged or its clock is not trusted | critical |
| `node_jobs_unanswered` | the agent is connected and leaves jobs unanswered for 2 minutes, or connects again and again while the jobs of several operations run out (then the alert takes about 20 to 40 minutes, longer with more storages) | critical |
| `capability_failing` | a job ExponetDB runs by itself (`backup.list`, `wal.archive_status`) failed twice in a row for the same cluster | warning |
| `backup_storage_unreadable`, `backup_storage_mismatch` | the last read the storage itself answered failed, or it holds another database cluster. A job that expired, was refused or interrupted, or found no helper says nothing about the storage | critical |
| `backup_list_stale` | the last good read of the storage is older than 15 minutes | warning |
| `backup_list_incomplete` | the storage was only partly read for 30 minutes; the alert names what is missing ([reasons](../09-backups-and-restore/architecture.md#3-catalog)) | warning |
| `backup_too_old` | the next backup, with the time a backup usually takes, is 2 hours overdue by the backup policy or, without one, by the rhythm of the last backups; or a storage has no backup 26 hours after it was added. For 30 minutes not judged while the newest backups may be missing from the list | critical |
| `backup_storage_missing` | a cluster holds a production database that ExponetDB manages, and for 24 hours no backup repository of it has been registered (counted from the first of these databases, or from the retirement of the last repository). Also for a cluster without the server agent; not for databases that are only observed, such as a provider's | warning |
| `wal_archive_failing` | the last attempt of PostgreSQL to archive its change log (WAL) failed (warning), and the answer of the server before it said the same with nothing archived in between (critical); or archiving is turned off although a storage for physical backups needs it (warning) | warning, critical |
| `restore_drill_due` | the drill findings of the cluster: failed, overdue, never run | critical when failed, else warning |
| `node_certificate_expiring` | the node's certificate ends within 12 hours | critical |
| `clock_skewed` | the clock of a node, or of the worker, is more than 30 s from the Control Store's | warning |
| `disk_filling` | a watched file system or its inodes are 90 % full (critical from 95 %); ends below 88 % | warning, critical |
| `database_unreachable` | for 2 minutes no address of a database can be reached (told apart: its login or its certificate is refused), one of several addresses cannot, or an address answers simple queries and fails the extended protocol. One that is only slow is no alert | critical |
| `database_replaced` | for 2 minutes another database, or one without the identity mark, answers under the address | critical |
| `database_at_limit` | for 2 minutes 90 % of the connections of the server are taken, or the transaction numbers of a database are 1.2 billion old | critical |
| `database_unwatched` | for 2 minutes ExponetDB has no usable address or login of a database, or cannot read its identity mark, its limits or its connections; or there was no sample of it for 3 minutes. Critical when there is none of any database: then the sampler stopped | warning, critical |
| `operation_needs_person` | an operation in `needs_attention` has held what other changes need for 4 minutes (not the refresh of a backup list, which starts anew by itself) | warning |
| `operations_stuck` | a request that nothing blocks waits for 5 minutes while nothing runs, or a worker lost its claim for 2 minutes | critical |
| `channel_failing` | through an enabled channel nothing goes out: at least three attempts in a row failed over about 3 minutes (about 4 when the reason may pass by itself, such as no answer), whatever messages they carried, or the calls of a heartbeat fail for 4 minutes | critical |
| `maintenance_failing` | a background task fails repeatedly or runs far past its budget | warning; critical when the audit chain is found changed or damaged |

### 8.2 Rules

- **One cause, one alert.** A node that does not answer explains its unread
  backup list, its old disk figures and its unanswered jobs. Only the cause is
  reported. A gateway that is gone explains every silent node.
- **Each database has its own alert**, and so has each change that waits for a person: an open
  alert never covers one that fails later. Those that fail within a minute of each other open in
  the same round and go out as one message (§8.3). The connections are those of the whole
  server, so they are one alert per cluster.
- **What cannot be judged is not judged.** When the facts of a condition are too
  old, it opens nothing, and an open alert of it stays open instead of being
  called over. A gateway that missed its heartbeats is not yet gone, but its
  nodes are no longer judged.
- **No alarm about a restart.** After its own start, or after a gap of more than
  60 seconds in its own runs, the watch waits 2 minutes before it calls another
  part gone or stuck; a backup list gets 15 minutes from the return of the watch,
  the gateway or its server. With several workers, all of them wait: the end of the gap
  is stored with the task.
- **No all-clear after one good answer.** An alert ends when its condition has
  been absent for 2 minutes. One that comes and goes needs longer, by how often it
  opened within 24 hours: 10 minutes the second time, 30 the third, then an hour. It
  stays open meanwhile and nobody is told again, unless somebody had acknowledged it (§8.3). A gap
  in the watch counts for no all-clear. The alert about a damaged audit log ends only when a
  check of the whole log passes. A severity only rises while an alert is open.
- **A faulty alert costs only itself.** A condition that lacks a text, or that the table would
  refuse, is told as an alert that names its code and says that its text is faulty; all others of
  the round go on, and the worker logs `self_watch.alert_faulty`.
- **Every alert says** what happened, why, what follows from it and what to do
  next, in stored text without identifiers, secrets or error text of a server.

### 8.3 How an alert reaches people

Opening, a rise of the severity and the end are each announced in the
transaction that changes the alert:

- in the Web App: a notification for every owner and admin (kinds
  `installation.alert`, `installation.alert_resolved`), the banner, and the open
  alerts beside the Control Plane's health on Overview;
- through `GET /installation/health`, field `alerts`, for callers with
  `policy.manage`; other callers get no such field;
- on every enabled webhook channel: event `alert.opened`, `alert.escalated`,
  `alert.resolved` or, for several at once, `alert.summary`, with the whole message in `text` and the fields in `alert`,
  signed and retried like every other delivery;
- by e-mail through every enabled e-mail channel: the title in the subject, then
  what happened, what follows and the next step. Any SMTP server with TLS and a
  password will do (port 465, or 587 with STARTTLS; `AUTH PLAIN` or `LOGIN`, no
  OAuth). Without a valid certificate neither the
  password nor the text is sent. The mail server should not run on the same host as
  ExponetDB: when that host fails, the mail about it would fail too.

A channel of each kind is added under Settings, Notifications, or with
`POST /notification-channels`. Its settings are sealed in the secrets store. Adding
one sends a first message, so a wrong address or password shows at once as the
last delivery of the channel. The codes of a mail that failed are `mail_tls`,
`mail_login`, `mail_login_later` (the server puts off the login), `mail_refused`,
`mail_later` (the server asks to try again),
`timeout`, `unreachable` and `address_refused`. When the server
refuses some recipients, the others get the mail, with the code
`mail_recipient_refused`; those it asks to try later get it later as a delivery of
their own. When the answer of the mail
server is lost, the message is sent again with the same `Message-ID`. After a failure
the channel is tried every minute until it is known to fail, then every 5
minutes, with its newest message or, when none is left, with a test message
(`notify.channel_test`). After a refused login all its messages wait: 1 minute, 2 after the second
refusal in a row, then 30 (10 when the server only puts the login off), so that the
account is not locked. How the attempts went is kept per channel and per revision of
its settings (`notify.channel_health`), so what was tried with old settings never
counts for new ones. Except for a refused login, wrong encryption or a
refused address, a failure may be the fault of the message: one that is older than
the last success never makes the channel fail. A test message then tells whether it
is the message or the channel, with growing pauses from 1 minute to 12 hours that
start over when the channel failed in between; a message that only just began to
fail is tested within 5 minutes. A new message is tested the same way when
it fails a second time and no newer one waits. A webhook therefore has to accept
`notify.channel_test` like any other event. When a message gets through again, those that wait follow at once. A
channel that gets new settings is announced at the new place, not at the old one;
a mail that still waits for some recipients then goes to all of the new ones.

**Fewer and better messages** (`packages/registry/src/alert-messages.ts`). They hold
for webhook and e-mail channels; the Web App shows every alert on its own, at once.

- **One round, one message.** What one round of the watch finds is told together, as the
  event `alert.summary`: the critical ones first, what is over last. Its `text` has every
  word when it fits, else titles and next steps; `alerts` names the first ten with
  their ids. A single change keeps its own event.
- **Quiet hours** belong to a channel: from, to and an IANA time zone, every day, set
  under Settings, Notifications or as `quietHours` of the channel. Warnings and their end wait
  in `notify.alert_queue` and are told together within about 15 seconds after the quiet
  hours. A critical alert goes out at once, with all that waits, and so does its end.
  A channel that is added or enabled again is told every open alert.
  Break-glass messages, changes of a channel (which name the quiet hours) and test messages never wait. A heartbeat has no
  quiet hours. A time zone the runtime does not know keeps nothing back.
- **Reminders** (`alert.reminder`, also in quiet hours): an open critical alert that no owner or
  admin acknowledged is told again after 1 hour, 3 hours later, then every 24 hours.
  Acknowledging its notification in the Web App ends that, for everybody. An
  acknowledgement from before it became critical does not count, and neither does one from
  before the alert was gone for 2 minutes and came back: then there is a new notification
  to acknowledge, and the channels are told like of a new alert, at most once an hour: within
  an hour of the last message the first reminder does it. After a gap in the watch an
  alert is repeated only once the watch has judged for 2 minutes or seen it.
- **The weekly message** (`notify.weekly`): Monday from 08:00 in the time zone of the
  quiet hours, else UTC, after them if they last longer. It says that all is well, or
  which alerts are open, as of when, and on which day the next one comes, so that its absence is
  noticed. It goes out only while the watch and the delivery work, once per channel and
  week (`notify.weekly_messages`), beginning with the first Monday after the channel was added.
  When nothing worked on that Monday, it comes as soon as it works again; the same holds for a channel that was disabled.
  It also finds a channel that broke while nothing was sent, by a revoked key for example: the
  message fails on it, and `channel_failing` opens within about 4 minutes.

Reminders and the weekly message are the task `notify.reminders`, in a lane of its own.

Alerts are **not audited** on purpose: an alert has to go out while the audit
chain cannot be written. Names of servers and paths come from outside: characters
that break a line, hide or turn text are stored as their code points. The rows of `notify.alerts` cannot be deleted, reopened
or reworded (guard trigger).

**Time to the alarm.** The slowest path is a backup storage that stops being
readable right after it was read: 4 minutes to the next automatic read, up to
15 seconds each for the watch and the delivery, up to 5 seconds each for the
loop to notice that a task is due. That is under 5 minutes, and a test asserts
the sum of the intervals. So that the sum holds while other work goes on:

- `self.watch`, `notify.deliver`, `backups.catalog_refresh` and `health.sample` each run in a
  lane of their own, beside the lane of all other background tasks;
- the operation `backup.catalog.refresh` has a loop of its own beside the common
  one, which a backup or a restore keeps busy until it ends;
- a receiver that does not answer costs one attempt per run, not one per message;
  the channels take turns, those that hung before come last, and a run ends after 45
  seconds.

### 8.4 When ExponetDB itself is gone

Nothing inside an installation can report that the installation is gone. A
**heartbeat** channel turns this around: the task `notify.heartbeat` calls an address
(HTTPS `GET`, no content) about once a minute, and a watching service outside
raises the alarm when the calls stop. It does so by its own mail, so it needs
nothing of ExponetDB.

- ExponetDB calls only while its alarm path works: `self.watch` and
  `notify.deliver` both ended without a failure within the last 2 minutes, and not
  every message channel fails (`channel_failing`). A worker that runs but no longer
  looks or sends is as silent as one that is gone, so the alarm outside can also
  mean: ExponetDB runs, but its messages do not get out. The calls begin again when a
  message gets through, about 5 minutes after the channel
  works again (up to 30 after a refused login, at once with new settings).
- Set the service to a period of 1 minute and 2 minutes of grace. A host that is gone
  is then reported after about 3 minutes, a watch that hangs after at most 5. A
  restart of the worker takes less than the grace.
- Any service that expects regular calls will do. It must run on other machines.
- A heartbeat carries no message. It does not count as an external channel for
  break-glass.

### 8.5 Limits

- A channel that comes and goes for hours and then stays away can be noticed late,
  while nothing new is sent through it: the pauses between test messages have grown
  by then. A new message shows it within about 4 minutes.
- The self-watch cannot report its own failure: it shows as a failing task in the
  installation's health.
- Refreshes of several clusters run one after the other. A server that is connected
  and never answers can delay the others by some minutes.
- The self-watch is a task of the worker. When the worker, its Control Store or
  the whole host is gone, only a watcher outside raises an alarm (§8.4). Without a
  heartbeat channel nothing does.
- `backup_too_old`, `backup_list_stale` and `backup_list_incomplete` need the
  time of their limit by nature; the five minutes count from that limit.
- A database that answers now and then is not reported: one good sample within 2 minutes
  begins the count anew. Health in the Web App shows it.
- When the connections run out completely, the database can no longer be reached either; that is a
  second alert, and the first one stays open.
- The Web App lists 100 open alerts, the critical ones first, and each is acknowledged by itself.
- When a server or a pooler hangs and does not refuse, the attempts through it take up the few
  connections ExponetDB allows itself per cluster. With five and more databases there, one that
  still works through another address can then count as away.
- A change that ExponetDB clears up by itself later (it looks again after 5 minutes, a migration
  after 30 seconds) can have raised `operation_needs_person` before; others waited for it.
- PostgreSQL counts only attempts to archive that failed. A command that never returns, or none
  at all with archiving turned on, shows late: as a disk that fills or a backup that is overdue.
- `wal_archive_failing` as a warning can be a single failure that PostgreSQL makes good a minute
  later. It is told at once, because the next look comes only 4 minutes later.
- Findings (drift, advisors, slow statements, long transactions, waits) are not alerts. They are
  shown in the Web App and tell nobody outside. A suspended database is judged only by its identity.
- A cluster without a registered backup repository raises an alert only for production
  databases that ExponetDB manages. For others its protection reads `unknown`. Without a backup policy no restore drill is due.
- A server that is gone and the database on it are two alerts, told in one message when they
  begin in the same round: the database may also be unreachable while its server answers.
- A failure of a job that people start (a backup, a restore) is shown on its
  operation, not as an alert. A missing backup is alerted when it is overdue.
- How full the agent's journal is, is not known; the alert comes when the agent
  refuses a job. On a server without a backup storage ExponetDB starts no job by
  itself, so there a full journal shows with the first job a person starts.
- A request that waits for another one to give up a lock is not reported as stuck. When that
  other one waits for a person, that is reported (`operation_needs_person`).
- Only file systems the agent is configured to report are watched.
- An alert that keeps coming back stays open for up to an hour after its cause is gone.
- A watch that stopped sends no reminders either; the watcher outside notices that (§8.4).
- The end of an alert that ended while a channel was disabled is not told there.
- A channel that breaks while nothing is sent shows with the next message, at the latest the
  weekly one. A mail its server took and then lost, or that ends as spam, counts as sent: only
  the weekly message that does not come shows it.
- A round that cannot judge a condition starts its all-clear anew. With an all-clear of an
  hour, a condition that cannot be judged once an hour does not end.
- Alerts that begin in different rounds, 15 seconds apart, are separate messages.
