# Changelog: ExponetDB

Written by the release train (exponetdb-docs/12-operations/versioning.md); newest first.
Every entry is the title of a merged pull request.

## 0.10.10.0 (2026-12-22)

### Features

- **data-read:** agents read production through a role that sees only granted columns ([#118](https://github.com/davdxpx/ExponetDB/pull/118))

## 0.10.9.0 (2026-12-08)

### Features

- **web:** lifecycle actions, honest refusals and permission-aware navigation in the Web App ([#111](https://github.com/davdxpx/ExponetDB/pull/111))
- **migrations:** promotion in evidence order, failure kinds, strongest lock, rollback analysis ([#110](https://github.com/davdxpx/ExponetDB/pull/110))

## 0.10.7.0 (2026-12-07)

### Major features

- **break-glass:** usable, loud and short-lived emergency access with revocation and review ([#89](https://github.com/davdxpx/ExponetDB/pull/89))

### Features

- **access:** own access and its end, honest lost-access pages, plans that say what a grant allows ([#105](https://github.com/davdxpx/ExponetDB/pull/105))
- **approvals:** rejection reasons, cards that tell changes apart, truthful cancel and expiry ([#104](https://github.com/davdxpx/ExponetDB/pull/104))
- **mcp:** truthful annotations, schema_diff shapes, agent flag and cancel texts by state ([#97](https://github.com/davdxpx/ExponetDB/pull/97))
- **web:** lifecycle actions, structured refusals, UXT-1/UXT-3 fixes and per-area message catalogs ([#95](https://github.com/davdxpx/ExponetDB/pull/95))
- **web,cli:** break-glass activation, banner, grants, review and notifications ([#93](https://github.com/davdxpx/ExponetDB/pull/93))
- **nodes,registry:** enrollment reasons, credential rotation without outage, settings and roles ([#92](https://github.com/davdxpx/ExponetDB/pull/92))
- **migrations:** readable lint and lock facts, explained failures, bundle discard ([#88](https://github.com/davdxpx/ExponetDB/pull/88))
- **access:** time-bound role bindings, incident access, access review and attributed audit ([#87](https://github.com/davdxpx/ExponetDB/pull/87))
- **approvals:** apply and self-approve in one step, authorization windows, batch approval ([#86](https://github.com/davdxpx/ExponetDB/pull/86))
- **web:** one create pattern, access detail pages, typed erasure and quieter lists ([#81](https://github.com/davdxpx/ExponetDB/pull/81))
- **mcp:** next steps after every refusal, bundle authoring tools and operation state for agents ([#82](https://github.com/davdxpx/ExponetDB/pull/82))

### Fixes

- **web,cli:** break-glass grant end on plans and the queue, people as labels, scope-keeping hints ([#103](https://github.com/davdxpx/ExponetDB/pull/103))
- **break-glass:** no approval after the grant ended, people as labels, one checked lock order ([#99](https://github.com/davdxpx/ExponetDB/pull/99))
- **registry,backups:** a failed registration is truthful and recoverable; reserved hosts named ([#98](https://github.com/davdxpx/ExponetDB/pull/98))
- **diagnostics,ci:** a read past its deadline is QUERY_TIMEOUT; tests isolated on shared CI servers ([#91](https://github.com/davdxpx/ExponetDB/pull/91))
- **security:** settings secrets stay out of data reads; node changes stay human; safer defaults ([#84](https://github.com/davdxpx/ExponetDB/pull/84))
- **operations:** a bad operation can no longer wedge the worker; audit and lock order hold ([#83](https://github.com/davdxpx/ExponetDB/pull/83))

### Performance

- **web:** load the message catalog beside the page, not in the entry ([#90](https://github.com/davdxpx/ExponetDB/pull/90))
