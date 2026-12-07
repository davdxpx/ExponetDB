# Rollout on reos-01: exponetdb 0.10.7.0 (2026-12-07)

| | |
|---|---|
| Status | **[OBSERVED]** Running on `exponetdb@0.10.7.0` (release commit `f335113d`); at the owner's request (release 1 of the [maturation landing](../../14-roadmap/maturation/README.md)); off-host audit export remains **NOT PROVEN** (open since the [first rollout](./2026-10-06-reos-01.md)) |
| Measured | 2026-12-07 from 21:39 UTC (Control Store backup) to 21:44 UTC (the checks below) |
| Source release | tag `exponetdb@0.10.7.0`, commit `f335113d7c32999d5dd5ed0a04b5a14fda747e76` (release commit by exponet-bot over the merges `#103`, `#104`, `#105`, `#106`, `#107`), image tag `sha256-99d314feed7c86241902787ce5c865b9dbe9f6a4e4a4291200ed087854d2d6e4` |
| Previous release | `f7e630c4` (merge of `davdxpx/ExponetDB#78`, rolled out 2026-11-20 without a record), image tag `sha256-a69e4776689d1cc4fd0dcd323ea1602a3e1ab3f21a7655d03e016b244b45bd4e` |
| Scope | ExponetDB resources (project `ExponetDB`) on `reos-01`; afterwards, at the owner's request, node agent 0.8.0 on `reos-db-01` (section below) |
| Gate | This record changes no gate |

This record supersedes the "Source release" and image lines of the earlier
records; the resource list, network and open work of those records stand.

## Release

**[OBSERVED]** The first four-part release ([`versioning.md` §3a](../versioning.md)):
exponetdb 0.9.5.1 → 0.10.7.0, published with cli 0.7.0 and node-agent 0.8.0
on the same commit; the SDK stays a draft (cut by hand only). The `ci` push
run of `#106`'s merge (`f8c5bcc5`) was never created (GitHub Actions incident
of 2026-12-07, 19:29 UTC); `#107` (docs only) gave `main` a green `ci` push run
(`f678764f`). The automatic cut then planned no release: `release: now` sat on
`#106`, whose `test:` title counts for no component, so the train did not treat
it as urgent. The owner asked for the release; it was cut by the workflow's
manual `cut` for `exponetdb,cli,node-agent` (a dry run first), with the CI
gate in force. The release commit itself carries `[skip ci]` and has no `ci`
run; its parent `f678764f` is green.

## Steps

As for the earlier records ([`upgrades.md` §1.1](../upgrades.md#11-the-upgrade-card)):

1. Image built on `reos-01` from `git archive f335113d` with
   `EXPONETDB_BUILD_COMMIT=f335113d…`; labels `org.opencontainers.image.revision`
   `f335113d7c32999d5dd5ed0a04b5a14fda747e76` and `org.opencontainers.image.version`
   `0.10.7.0`; pushed to the local registry as the tag above.
2. Preflight from the new image with the gateway's runtime login:
   `control-store status` `pending`, 52 of 61 applied, pending
   `operation-expired-lease-cancel`, `authorization-windows`, `bundle-discards`,
   `step-up-plan-sets`, `role-binding-expiry`, `breakglass-lifecycle`,
   `notification-outbox`, `breakglass-row-holds`, `approval-rejection-reasons`.
   `node list`: one node, `active`, agent 0.7.1 (kept; protocol and capabilities
   are additive).
3. Settings stored in Coolify (names only): `EXPONETDB_CONTROL_STORE_TLS=disable`
   on `serve`, `gateway`, `worker` and in the `exponetdb-migrate` compose
   ([`deployment.md` §2](../deployment.md#2-configuration)); on the worker
   `EXPONETDB_SHUTDOWN_TIMEOUT_MS=120000`.
4. Drain: no operation `running` or `verifying`; the Coolify deployment queue
   empty (after a REOSA staging rollout of another session had finished).
5. Control Store backup `control-20261207T213919Z-pre-0.10.7.0.sql.gz` (229 MB,
   "cluster dump complete", `gzip -t` ok) under `/home/reos/exponetdb-backups/`
   on `reos-01`; copied off the host to the owner's machine (SHA-256 equal);
   restored once into a throwaway `postgres:17.11` container with
   `psql -v ON_ERROR_STOP=1` in 29 s (databases present afterwards:
   `exponetdb_control`, `postgres`); the container removed.
6. The `exponetdb-migrate` compose and the three roles set to the tag through
   the Coolify API.
7. Migration step at 21:41:29 UTC: exit 0 after 1.2 s; `applied` the nine bundles
   above, each verification `passed`; `state.status: current`.
8. `worker`, `serve` and `gateway` deployed together from the same digest; all
   three healthy on the new image 20 s after the deploy request.

## Migration output (summary)

```
applied: 01M93WHEXTQ6JKYEVVJ236EH20 01M93Y8Y45Z9G5RCGX6NM0VH4E 01M94098XTDH9Y470FYR9P3A2T
         01M9448J7KT2DYMG3G1RGW5ASH 01M9426BME9AS2JV2C8Y5PZYD2 01M93WN10PSR255YCCAVMG5VK7
         01M93WN1ZZDNKQ52TNYJ73X5JG 01M96G9ST4PVC4CPVXT2PFJSH8 01M969TV2ZSQF76DTK1NA6PF2X
verifications: 9 × passed, failedChecks []
state.status: current
```

## Observed after the rollout

| Check | Result |
|---|---|
| `/healthz/ready` on `serve`, `gateway`, `worker` | 200 each; `/healthz/detail` `ready`, version `0.10.7.0`, no check other than `pass` (so `control_store_transport` passes with `disable`) |
| Build of the running image | `exponetdb version`: `0.10.7.0`, commit `f335113d7c32999d5dd5ed0a04b5a14fda747e76`; one image digest for all three roles |
| `exponetdb control-store status` | `current`, 61 of 61 applied, `pending` empty |
| `exponetdb keyring status` | active key `k2026a`, `missing` and `mismatched` empty |
| `exponetdb audit verify` | `ok`, events 1 to 43881 verified |
| Nodes | the one node `active`, agent 0.7.1, heartbeat after the gateway restart (0.8.0 since 22:08 UTC, below) |
| REOSA staging read | `reosa/platform/staging` healthy (all probes `ok`, TLS verified); ledger 714 applied, 0 pending, mirror in sync |
| REOSA staging plan | `pln_01M997D2VE3KST5F7H4N4ZTDM6` (one additive probe bundle, decision `allow`, no approval) created and withdrawn; nothing applied (the probe table does not exist) |
| Downtime | the roles were redeployed 15 to 20 s after the migration; serve (Web App, REST, MCP) about 20 s, not measured by an outside probe |

No write, plan or apply on REOSA production; no break-glass; no change to a
managed target.

## Node agent 0.8.0 on `reos-db-01`

**[OBSERVED]** At the owner's request, after the server rollout, at 22:08 UTC
(no operation `running`):

- built from the tag `node-agent@0.8.0` (commit `f335113d`) with
  `agent/node/packaging/build.sh` in a `golang:1.26.11` container on `reos-01`
  (from a git bundle of the tag, so the binaries carry the commit);
  `SHA256SUMS-0.8.0` checked on the build host (11 files) and again on
  `reos-db-01` for the two amd64 binaries; placed under `/root/exdb-node-0.8.0`;
- no change of the packaging between 0.7.1 and 0.8.0 (only the runbook gained
  §6.1), so the systemd units, sysusers and tmpfiles stay as installed;
- the installed 0.7.1 binaries kept under `/root/exdb-node-0.7.1-installed`
  (rollback: copy them back and restart the same two units);
- `/usr/bin/exponetdb-node` and `/usr/sbin/exponetdb-node-helper` replaced
  (mode and owner kept), `exponetdb-node-helper.service` and
  `exponetdb-node.service` restarted; both and the helper socket `active`;
  `exponetdb-node version` 0.8.0, commit `f335113d`; the agent logged
  "agent started" 2 s after the restart. PostgreSQL was not restarted (active).
- The node is `active` with agent 0.8.0, protocol major 1, its first heartbeat
  at 22:08:52 UTC, clock skew −3 ms, the same 41 capabilities as before.

## Not verified here

- `GET /api/v1/installation` (`version` 0.10.7, `releaseVersion` 0.10.7.0) and
  `GET /api/v1/installation/health`: both need a signed-in session, which the
  rollout did not use; the version and commit come from the image and
  `exponetdb version` above.
- **The worker's stop grace period is still 30 s**, not the 130 s of VC-043
  ([`upgrades.md` §1.1](../upgrades.md#11-the-upgrade-card) step 4): Coolify
  does not pass `--stop-timeout 130` from the custom Docker options to the
  container (`StopTimeout` stays 30). A redeploy of the worker during a running
  step can cut it; the stopped step is reconciled after the restart. Open.
- The roles still start without `--liftoff-only` ([`deployment.md` §2](../deployment.md#2-configuration)); unchanged by this rollout.
- Off-host audit export: unchanged, **open**.

## Rollback anchor

The nine bundles are additive, but `operation-expired-lease-cancel` makes an
older build refuse this store ([`upgrades.md` §1](../upgrades.md#1-exponetdb-server)):
**starting `f7e630c4` again is no rollback**. The rollback is RB-10 with the
dump above (everything written after 21:39 UTC is lost). A fix forward is the
usual way.

## Access used

**[OBSERVED]** The session built the image and took the dump on `reos-01` over
SSH as the operations user, copied the dump to the owner's machine, set the
settings and tags, started the migration step and deployed the roles through
the Coolify MCP, and read nodes and targets and created and withdrew the staging
plan through the ExponetDB MCP. It replaced the agent binaries on `reos-db-01`
over SSH as root with the session's key. No token, address of a person or credential is
part of this record.
