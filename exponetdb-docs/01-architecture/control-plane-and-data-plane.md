# Control Plane and Data Plane

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Read before | [`overview.md`](./overview.md) |
| Decision | [ADR-0002](./adr/0002-control-plane-data-plane.md), [ADR-0005](./adr/0005-own-control-store.md) |

> PostgreSQL remains the Data Plane. ExponetDB is the Control Plane.

## 1. Definitions

| | Control Plane | Data Plane |
|---|---|---|
| What | ExponetDB processes, Control Store, node agents (as executors of control decisions) | Managed PostgreSQL clusters and their databases |
| Holds | inventory, identities, policies, plans, operations, ledger mirrors, samples, audit | application data, the per-target ledger (`exponetdb` schema) |
| Traffic | management: inspections, plans, operations, samples | application queries |
| Availability need | high for changes and visibility; **not** needed for applications to run | as high as the applications need |

**[DECIDED]** Invariants of the separation:

1. Applications never route through ExponetDB (C-1).
2. ExponetDB's outage stops *changes and visibility*, never *application
   traffic*.
3. A data-plane outage never stops ExponetDB from reporting it (C-5): the Control
   Store and the Control Plane processes do not run on a managed data-plane host.
4. The per-target ledger is the one piece of control information stored in the
   data plane, deliberately, so that history travels with the data
   ([ADR-0013](./adr/0013-in-target-ledger.md)).

## 2. Infrastructure: today and later

### 2.1 V1 topology

**[OBSERVED]** facts from REOSA's infrastructure documents (as of 2026-10-04,
`REOSA/reosa-docs/09-operations/self-hosting-04-database-and-auth.md` §3,
`self-hosting-00-stand.md` §4.10, `database-connections.md`):

| Item | Value | Status in REOSA docs |
|---|---|---|
| Private network range | `10.30.0.0/16` | as-built |
| Hetzner Cloud Network name | **`example-net`** | as-built |
| Cloud subnet | `10.30.1.0/24` (zone `eu-central`) | as-built |
| `db-01` | `10.30.1.1` | REOSA's documents (2026-10-04): `10.30.1.2`, **planned**, server not yet ordered; corrected to `10.30.1.1`, **running**, by the owner's Wave 9 order §6 (2026-10-21), see below |
| vSwitch subnet | `10.30.2.0/24`, gateway `10.30.2.1` | as-built |
| vSwitch | **`example-vswitch`**, VLAN 100 | as-built |
| `app-01` private address | `10.30.2.2/24` on `eth0.100` | as-built 2026-10-04 |
| MTU | 1400 (1500 described as a silent `pg_restore` failure cause) | as-built |
| Auto-created subnet `10.30.0.0/24` | "can be deleted"; deletion not recorded | unknown |

**[OBSERVED]** (owner's Wave 9 order §6, 2026-10-21; measured by the owner,
ExponetDB has not connected to the host) `db-01` runs:

| Item | Value |
|---|---|
| Host | Hetzner Cloud, Falkenstein; PostgreSQL **17.11** from PGDG packages; private address **`10.30.1.1`** |
| TLS | server name `db-01.internal.example` (resolves to the private address inside the private network); its own CA with name constraints (`DNS:internal.example`, `IP:10.30.0.0/16`); `hostssl` with SCRAM only; clients connect with `verify-full`. Bun's TLS (BoringSSL) rejects a name-constrained CA, Node (OpenSSL) and Go accept it; ExponetDB's image runs on Node 24 (`Dockerfile`, `node:24.22.1`) and its node agent is Go |
| Clients | containers on `app-01` reach it SNAT'ed from `10.30.2.2`: the source address ExponetDB's worker will have, and REOSA's applications' too |
| Management | external: no node agent; configuration and backups by shell scripts and systemd timers |
| Databases | `reosa_staging`; REOSA production still runs on the hosted provider (**[PLANNED]** to move here in Wave 11, OD-7b) |
| Backups | pgBackRest 2.59.3; repository 1 on Cloudflare R2 (EU), repository 2 a monthly bundle; `aes-256-cbc`; `archive_mode on`, `archive_timeout 300`; systemd timers (differential Monday to Saturday, full on Sunday, monthly bundle) |

**Discrepancies noted, not resolved here:**

- The brand is **Exponet** (`exponet.cloud`); the Hetzner objects are named
  `example-net` / `example-vswitch`. ExponetDB's documents use "Exponet network"
  for the concept and neutral names for the objects. Renaming Hetzner objects is an
  infrastructure decision outside this documentation phase.
- The owner brief describes `db-01` as Hetzner Cloud CX43 with 16 GB RAM;
  REOSA's handbook (HB4) says "8 GB RAM, at least 80 GB NVMe, x86" and states that
  the concrete SKU will be recorded at order time. **[DECIDED]** Nothing in
  ExponetDB depends on the host size; the registry records observed facts (CPU,
  memory, disk) reported by the node agent.
- REOSA's admin UI still labels the private address field "Adresse im Tunnel"
  with placeholder `10.30.0.1` (WireGuard leftovers). Not ExponetDB's concern; noted
  for REOSA.

V1 placement:

```
app-01 (Hetzner dedicated EX44, FSN1; 10.30.2.2)        db-01 (Hetzner Cloud, FSN1; 10.30.1.1) [running]
├── Coolify + Traefik                                    ├── PostgreSQL 17.11 (PGDG) + pgvector, systemd
├── REOSA applications                                   │     reosa_staging; reosa_production [planned, Wave 11]
├── ExponetDB (serve, worker, gateway)                   └── exponetdb-node (+ helper) [planned, not installed]
└── ExponetDB Control Store (Coolify PostgreSQL)
        │                                                          ▲
        └──── private network 10.30.0.0/16, MTU 1400 ───────────────┘
              SQL: ExponetDB → 10.30.1.1:5432 (TLS name db-01.internal.example, verify-full)
              agent: exponetdb-node → 10.30.2.2:7443 (mTLS) [planned]
```

**[DECIDED]** for `db-01` (consistent with REOSA's handbook): PostgreSQL 17
installed directly on the host from PGDG packages, pgvector from PGDG, managed by
systemd; no Docker, no Coolify, no Traefik for PostgreSQL; PostgreSQL listens on
the private address and loopback only.

**[OBSERVED]** (2026-10-21) No node agent runs on `db-01`: it is managed
by the owner's scripts, and ExponetDB will register it as an **external**
cluster (OD-7a). Installing or enrolling the agent there waits for the G5
waiver's expiry condition (items 2 and 4: a run on a real systemd host,
"before a node agent is installed on, or enrolled for, any real host",
[G5 record §11](../14-roadmap/gates/5.md)) and for
[OD-54](../00-product/open-decisions.md#od-54-how-an-external-cluster-gains-the-node-agent):
a cluster registered external never becomes agent-managed as built.

### 2.2 Later topology

**[PLANNED]** (names may change; the domain model does not bind to names):

```
exponet-01      central Exponet services: ExponetDB (serve, worker, gateway), later the Exponet identity service
exponet-db-01   Control Store and other control-plane databases
db-01      REOS/REOSA data plane
(more data-plane hosts as products need them)
```

The move changes deployment configuration (where processes run, where the Control
Store runs, the gateway address the agents dial), not the data model or the
external API. Node agents learn the new gateway address through a signed
configuration update job before the old gateway stops.

## 3. Network paths

**[DECIDED]**

| Path | From → To | Protocol | Authentication | Exposure |
|---|---|---|---|---|
| Users, agents, programs → ExponetDB | internet → Traefik on `app-01` → `serve` | HTTPS | sessions, OAuth tokens, API keys | public (`db.exponet.cloud`) |
| ExponetDB → managed PostgreSQL | `worker` (all roles), `serve` (observer only) → `10.30.1.1:5432` (TLS name `db-01.internal.example`), from `10.30.2.2` | PostgreSQL wire protocol over TLS (`verify-full`, the host's name-constrained CA) | SCRAM per access role | private network only |
| Node agent → ExponetDB | `db-01` → `10.30.2.2:7443` | HTTPS/2 with mutual TLS | client certificate issued at enrollment | private network only; not routed through Traefik; **[PLANNED]** no agent runs there yet |
| ExponetDB → Control Store | containers → Coolify DB on Docker network | PostgreSQL over the internal Docker network | SCRAM per process role | not published |
| Node agent → backup storage | `db-01` → object storage | HTTPS | storage credentials held by the agent's backup engine configuration | outbound internet; **[OBSERVED]** today the owner's pgBackRest setup writes to Cloudflare R2 without an agent (adoption: OD-52, Wave 9 Part B) |
| REOSA apps → managed PostgreSQL | `app-01` containers → `10.30.1.1:5432`, SNAT'ed from `10.30.2.2` | PostgreSQL over TLS | REOSA's own login roles | private network; **not** through ExponetDB |

**[DECIDED]** ([OD-18](../00-product/open-decisions.md#od-18-agent-gateway-exposure),
resolved 2026-10-07) The gateway listens on the private network only in V1. A
database host outside the Exponet private network would need either a
VPN/WireGuard link or a public gateway endpoint with TLS passthrough; that is a
later decision.

## 4. Failure independence

| Failure | Data plane (applications) | Control plane (ExponetDB) | What ExponetDB reports |
|---|---|---|---|
| `db-01` down | applications fail | keeps running | targets `unreachable`, node `offline` (two distinct facts), last good samples with timestamps |
| ExponetDB down | **unaffected** | down | nothing (REOSA's own direct probes keep working, see C-29) |
| Control Store down | unaffected | degraded (no auth, no operations) | `CONTROL_PLANE_DEGRADED` to clients |
| Private network partition | applications on `app-01` lose the database too (same path) | cannot reach targets or receive agent heartbeats | targets `unreachable` **and** node `offline`; a partition looks identical to a host outage from `app-01`; documented ambiguity, resolved by the node's own buffered heartbeats after recovery |
| Node agent down | unaffected | no host capabilities | node `offline`, targets still sampled over SQL (`healthy` if they are) |

## 5. Self-management boundary

**[DECIDED] V1:** ExponetDB does not manage its own infrastructure as targets. The
Control Store is bootstrap infrastructure
([`../02-control-plane/control-database.md` §6](../02-control-plane/control-database.md#6-self-management-boundary)).
ExponetDB's own container lifecycle belongs to Coolify. ExponetDB never restarts,
upgrades or reconfigures itself through its own operations.
