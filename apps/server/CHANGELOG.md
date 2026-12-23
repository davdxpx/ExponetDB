# Changelog: ExponetDB

Written by the release train (exponetdb-docs/12-operations/versioning.md); newest first.
Every entry is the title of a merged pull request.

## 0.10.20.2 (2026-12-23)

### Features

- **mcp:** answers name the cause and the next step first ([#178](https://github.com/davdxpx/ExponetDB/pull/178))
- **backups:** show what a recovery would leave out before anyone plans it ([#177](https://github.com/davdxpx/ExponetDB/pull/177))
- **web:** answer "is everything all right?" on the start page ([#171](https://github.com/davdxpx/ExponetDB/pull/171))
- **diagnostics:** a deviation says when it was made, by what, and the way back ([#163](https://github.com/davdxpx/ExponetDB/pull/163))
- **web:** the overview leads to the first database while none is connected ([#162](https://github.com/davdxpx/ExponetDB/pull/162))
- **secrets:** a master key changes in three steps, without a role that stops being ready ([#150](https://github.com/davdxpx/ExponetDB/pull/150))
- **backups:** verify a logical backup, file by file and row by row ([#149](https://github.com/davdxpx/ExponetDB/pull/149))
- **audit:** the chain is compared with its exported checkpoint copies ([#146](https://github.com/davdxpx/ExponetDB/pull/146))
- **control-store:** prove a dump of the Control Store and rehearse its loss ([#145](https://github.com/davdxpx/ExponetDB/pull/145))
- **backups:** a backup is proven only once it was restored and counted ([#124](https://github.com/davdxpx/ExponetDB/pull/124))

### Fixes

- **backups:** keep one WAL range for every timeline ([#180](https://github.com/davdxpx/ExponetDB/pull/180))
- **backups:** refuse a restore that would follow the wrong history ([#179](https://github.com/davdxpx/ExponetDB/pull/179))
- **web:** keep row filter values out of the address and open a selected object ([#172](https://github.com/davdxpx/ExponetDB/pull/172))
- **migrations:** class a statement by everything it deletes ([#170](https://github.com/davdxpx/ExponetDB/pull/170))
- **web:** ordinary line ends of a certificate are no hidden characters in a confirmation ([#168](https://github.com/davdxpx/ExponetDB/pull/168))
- **migrations:** a resume that stops again can be resumed ([#166](https://github.com/davdxpx/ExponetDB/pull/166))
- **backups:** say what is missing instead of overdue, never checked and a forward fix ([#165](https://github.com/davdxpx/ExponetDB/pull/165))
- **diagnostics:** one change made outside shows as one deviation ([#152](https://github.com/davdxpx/ExponetDB/pull/152))
- **nodes:** reading a cluster through a node asks for the cluster's own authority ([#144](https://github.com/davdxpx/ExponetDB/pull/144))
- **diagnostics:** drift findings no longer pile up after a corrected verification ([#142](https://github.com/davdxpx/ExponetDB/pull/142))
- **deps:** es-toolkit and hono without their known vulnerabilities ([#141](https://github.com/davdxpx/ExponetDB/pull/141))
- **operations:** a database that cannot be reached at the start of a change is named as the cause ([#138](https://github.com/davdxpx/ExponetDB/pull/138))
- **operations:** the unknown outcome of a migration is looked into after 30 seconds ([#134](https://github.com/davdxpx/ExponetDB/pull/134))
- **control-store:** requests at the same moment no longer wait for each other until a timeout ([#131](https://github.com/davdxpx/ExponetDB/pull/131))
- **backups:** a released run never holds back later backups ([#126](https://github.com/davdxpx/ExponetDB/pull/126))
- **backups:** read the whole backup list and say why when it is incomplete ([#121](https://github.com/davdxpx/ExponetDB/pull/121))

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
