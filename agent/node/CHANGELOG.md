# Changelog: ExponetDB Node Agent

Written by the release train (exponetdb-docs/12-operations/versioning.md); newest first.
Every entry is the title of a merged pull request.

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
