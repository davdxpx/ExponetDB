# Changelog: ExponetDB Node Agent

Written by the release train (exponetdb-docs/12-operations/versioning.md); newest first.
Every entry is the title of a merged pull request.

## 0.11.0 (2026-12-25)

### Features

- **node:** show the one line that sets a new server up ([#287](https://github.com/davdxpx/ExponetDB/pull/287))

### Fixes

- **node:** give the setup's database sessions the agent's own settings ([#309](https://github.com/davdxpx/ExponetDB/pull/309))
- **node:** the root helper changes nothing once its agent is gone ([#285](https://github.com/davdxpx/ExponetDB/pull/285))
- **node:** a stop of the agent lets a begun change end ([#284](https://github.com/davdxpx/ExponetDB/pull/284))
- **node:** a late order for a removed copy leaves nothing behind ([#274](https://github.com/davdxpx/ExponetDB/pull/274))

## 0.10.0 (2026-12-24)

### Features

- **registry:** check a role's first password within seconds ([#239](https://github.com/davdxpx/ExponetDB/pull/239))
- **node:** heartbeats say how full the agent's job journal is ([#234](https://github.com/davdxpx/ExponetDB/pull/234))
- **node:** the Control Plane image carries the signed agent release ([#233](https://github.com/davdxpx/ExponetDB/pull/233))
- **node:** update a node agent by a plan that a person approves ([#232](https://github.com/davdxpx/ExponetDB/pull/232))
- **node:** download, check and confirm an agent update by signed jobs ([#227](https://github.com/davdxpx/ExponetDB/pull/227))
- **node:** report the state of every PostgreSQL instance with each heartbeat ([#213](https://github.com/davdxpx/ExponetDB/pull/213))
- **node:** take the agent off a server with one command ([#217](https://github.com/davdxpx/ExponetDB/pull/217))
- **node:** set up a new database server with one command ([#210](https://github.com/davdxpx/ExponetDB/pull/210))
- **node:** switch to another agent version and return by itself ([#193](https://github.com/davdxpx/ExponetDB/pull/193))

### Fixes

- **node:** say why a hold ended when its time runs out in a query ([#247](https://github.com/davdxpx/ExponetDB/pull/247))
- **node-agent:** go on when a mount hangs ([#226](https://github.com/davdxpx/ExponetDB/pull/226))
- **node-agent:** keep the connection sound when a clock jumps ([#203](https://github.com/davdxpx/ExponetDB/pull/203))
- **node-agent:** open and compact a full journal in little memory ([#201](https://github.com/davdxpx/ExponetDB/pull/201))
- **node-agent:** accept jobs again after a full disk without a restart ([#200](https://github.com/davdxpx/ExponetDB/pull/200))
- **nodes:** run no event trigger of a database for an extension change ([#194](https://github.com/davdxpx/ExponetDB/pull/194))

## 0.9.0 (2026-12-23)

### Features

- **node:** make a new PostgreSQL major version from a copy ([#157](https://github.com/davdxpx/ExponetDB/pull/157))
- **node-agent:** the host-side steps that make a standby from a copy and rebuild it ([#151](https://github.com/davdxpx/ExponetDB/pull/151))
- **backups:** verify a logical backup, file by file and row by row ([#149](https://github.com/davdxpx/ExponetDB/pull/149))
- **backups:** a backup is proven only once it was restored and counted ([#124](https://github.com/davdxpx/ExponetDB/pull/124))
- **node:** a signed manifest for every agent release and the agent's check of it ([#123](https://github.com/davdxpx/ExponetDB/pull/123))

### Fixes

- **node:** do not take a starting process for an ended one when a copy is discarded ([#160](https://github.com/davdxpx/ExponetDB/pull/160))
- **node:** do not take a starting process for one that has ended ([#158](https://github.com/davdxpx/ExponetDB/pull/158))
- **node:** an order with an old end never promotes a standby that follows since ([#140](https://github.com/davdxpx/ExponetDB/pull/140))
- **node-agent:** backup checks and discards act only on what they are meant for ([#135](https://github.com/davdxpx/ExponetDB/pull/135))
- **backups:** a released run never holds back later backups ([#126](https://github.com/davdxpx/ExponetDB/pull/126))
- **backups:** read the whole backup list and say why when it is incomplete ([#121](https://github.com/davdxpx/ExponetDB/pull/121))

## 0.8.1 (2026-12-22)

### Fixes

- **node:** a full job journal frees itself instead of refusing every job ([#114](https://github.com/davdxpx/ExponetDB/pull/114))

## 0.8.0 (2026-12-07)

### Features

- **nodes,registry:** enrollment reasons, credential rotation without outage, settings and roles ([#92](https://github.com/davdxpx/ExponetDB/pull/92))
- **mcp:** next steps after every refusal, bundle authoring tools and operation state for agents ([#82](https://github.com/davdxpx/ExponetDB/pull/82))
