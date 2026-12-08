# Rollout on reos-01: exponetdb 0.10.9.0 (2026-12-08)

| | |
|---|---|
| Status | **[OBSERVED]** Running on `exponetdb@0.10.9.0` (release commit `8cf7c751`); at the owner's request (release 2 of the [maturation landing](../../14-roadmap/maturation/README.md)); off-host audit export remains **NOT PROVEN** (open since the [first rollout](./2026-10-06-reos-01.md)) |
| Measured | 2026-12-08 from 00:06 UTC (Control Store backup) to 00:09 UTC (the checks below) |
| Source release | tag `exponetdb@0.10.9.0`, commit `8cf7c751eda51f3daf9e7eb70122f12a4a820f5a` (release commit by exponet-bot over the merges `#110` and `#111`), image tag `sha256-0612121e04371de0e9c99db67ca1d22a8e3117c350b5a38a458a9e452e5f7d9d` |
| Previous release | `exponetdb@0.10.7.0` (`f335113d`, [record](./2026-12-07-reos-01-exponetdb-0.10.7.0.md)), image tag `sha256-99d314feed7c86241902787ce5c865b9dbe9f6a4e4a4291200ed087854d2d6e4` |
| Scope | ExponetDB resources (project `ExponetDB`) on `reos-01`; nothing changed on `reos-db-01` (node agent stays 0.8.0) |
| Gate | This record changes no gate |

This record supersedes the "Source release" and image lines of the earlier
records; the resource list, network and open work of those records stand.

## Release

**[OBSERVED]** exponetdb 0.10.7.0 → 0.10.9.0 (two `feat` merges: `#110`
migration authoring, `#111` the Web App lifecycle). `#111` carried
`release: now`; after the green `ci` push run of its merge (`ac6fab9d`) the
train cut at once. It cut `exponetdb` only: the urgent label belongs to a merge
that touches no other component, so `cli` 0.8.0 (from `#110`) stays a pending
draft for the next daily cut, and the SDK is cut by hand only. The release
commit carries `[skip ci]`; its parent `ac6fab9d` is green.

## Steps

As in the [previous record](./2026-12-07-reos-01-exponetdb-0.10.7.0.md):

1. Image built on `reos-01` from `git archive 8cf7c751` with
   `EXPONETDB_BUILD_COMMIT=8cf7c751…`; labels `org.opencontainers.image.revision`
   `8cf7c751eda51f3daf9e7eb70122f12a4a820f5a` and `org.opencontainers.image.version`
   `0.10.9.0`; pushed to the local registry as the tag above.
2. Preflight from the new image with the gateway's runtime login:
   `control-store status` `current`, 61 of 61, `pending` empty (this release
   adds no Control Store bundle). `node list`: one node, `active`, agent 0.8.0.
   Settings unchanged since the previous rollout.
3. Drain: no operation `running` or `verifying`; the Coolify deployment queue
   empty.
4. Control Store backup `control-20261208T000607Z-pre-0.10.9.0.sql.gz` (229 MB,
   "cluster dump complete", `gzip -t` ok) under `/home/reos/exponetdb-backups/`
   on `reos-01`; copied off the host to the owner's machine (SHA-256 equal);
   restored once into a throwaway `postgres:17.11` container with
   `psql -v ON_ERROR_STOP=1` in 30 s; the container removed.
5. The `exponetdb-migrate` compose and the three roles set to the tag through
   the Coolify API.
6. Migration step at 00:07:44 UTC: exit 0 after 0.6 s; `applied` empty;
   `state.status: current`.
7. `worker`, `serve` and `gateway` deployed together from the same digest; all
   three healthy on the new image 30 s after the deploy request.

## Observed after the rollout

| Check | Result |
|---|---|
| `/healthz/ready` on `serve`, `gateway`, `worker` | 200 each; `/healthz/detail` `ready`, version `0.10.9.0`, no check other than `pass` |
| Build of the running image | `exponetdb version`: `0.10.9.0`, commit `8cf7c751eda51f3daf9e7eb70122f12a4a820f5a`; one image digest for all three roles |
| `exponetdb control-store status` | `current`, 61 of 61 applied, `pending` empty |
| `exponetdb keyring status` | active key `k2026a`, `missing` and `mismatched` empty |
| `exponetdb audit verify` | `ok`, events 1 to 44035 verified |
| Nodes | the one node `active`, agent 0.8.0, heartbeat after the gateway restart |
| REOSA staging read | `reosa/platform/staging` healthy (all probes `ok`, TLS verified) |
| REOSA staging plan | `pln_01M99FPF4PCDGK4052FKTD1P7P` (one additive probe bundle, decision `allow`, no approval) created and withdrawn; nothing applied |
| Downtime | serve (Web App, REST, MCP) about 15 to 20 s, not measured by an outside probe |

No write, plan or apply on REOSA production; no break-glass; no change to a
managed target.

## Not verified here

- `GET /api/v1/installation` (`version` 0.10.9, `releaseVersion` 0.10.9.0) and
  `GET /api/v1/installation/health`: both need a signed-in session, which the
  rollout did not use.
- The worker's stop grace period is still 30 s, not 130 s (open since the
  [previous record](./2026-12-07-reos-01-exponetdb-0.10.7.0.md)).
- Off-host audit export: unchanged, **open**.

## Rollback anchor

No Control Store bundle changed, so `0.10.7.0` runs on this store: set its tag
(above) on the three roles and the `exponetdb-migrate` image line. The dump
above restores the Control Store as before. A fix forward is the usual way.

## Access used

**[OBSERVED]** The session built the image and took the dump on `reos-01` over
SSH as the operations user, copied the dump to the owner's machine, set the
tags, started the migration step and deployed the roles through the Coolify
MCP, and read nodes and targets and created and withdrew the staging plan
through the ExponetDB MCP. No token, address of a person or credential is part
of this record.
