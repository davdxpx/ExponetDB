# Self-observability

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; Wave 2 implementation (§7) accepted with G2 on 2026-10-05 |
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
| Metrics | OpenTelemetry metrics, also exposed as Prometheus text on an internal port | internal scrape (app-01 private network) | backend-defined |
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
| `targetId`, `clusterId`, `nodeId`, `repositoryId`, `tokenId` | | ids, never connection strings or token secrets |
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
| `exdb_audit_chain_verified` | scope (`incremental`, `full`) | integrity checks: 1 only when the chain holds and matches its exported copies; 0 also when the copies cannot be read, and when the check ends while a break stands ([`audit.md` §4.5](../02-control-plane/audit.md#45-verification)) |
| `exdb_operations`, `exdb_operation_oldest_waiting_seconds` | state (the six that have not finished) | **[OBSERVED]** (VC-037) refreshed by the worker task `metrics.refresh` every 30 s from the Control Store: operations waiting, running or needing attention, and how long the oldest one has waited |
| `exdb_nodes`, `exdb_node_certificate_not_after_timestamp_seconds` | state (`pending_binding`, `active`, `degraded`, `offline`, `binding_failed`, `revoked`, `decommissioned`) | **[OBSERVED]** (VC-037, VC-039) nodes by state with `offline` judged by the heartbeat, and when the soonest certificate of a node that can connect ends, as a Unix time (the year 2100 when none): alert when it minus `time()` is below 86,400. `exdb_metrics_refreshed_timestamp_seconds` is when the worker last set the gauges; alert when it stops advancing, because they are then stale |
| `exdb_node_journal_fill_ratio` | none | **[OBSERVED]** refreshed by `metrics.refresh`: how full the fullest job journal of an active or degraded node is, 0 to 1, from the last heartbeat of each, also of one that is offline since (0 when no agent reports it, and for some seconds after an agent connects: judge the maximum over some minutes). A full journal accepts no job: alert well before 1, for example above 0.8 |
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
with their source, time, reason codes and counts. **What is not built, as a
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
  class and codes (`describeError`). `operations.step_threw` names the
  operation and the step an exception stopped; `record` means an
  exception outside the steps themselves, usually because the Control Store
  could not be written (for example a full disk): an unfinished operation is
  claimed again once its lease has run out.
- **Self-checks** (§5) run as worker maintenance tasks under leases, one
  worker per task: audit partitions (6 h), checkpoint and export (hourly,
  export retries every 5 min), incremental (hourly) and full (daily) chain
  verification, plan expiry (1 min), idempotency-key and heartbeat pruning
  (hourly), data-key re-wrapping after a key rotation (10 min). A failure
  is logged by code; a failing export or chain verification, or a task
  failing three times in a row, turns the worker `degraded`. Findings on the
  installation subject come with the Web App (Wave 8). Sampler, certificate
  and clock-skew checks come with the waves that build those parts.
