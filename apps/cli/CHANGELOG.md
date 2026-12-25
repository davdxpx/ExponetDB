# Changelog: ExponetDB CLI

Written by the release train (exponetdb-docs/12-operations/versioning.md); newest first.
Every entry is the title of a merged pull request.

## 0.12.0 (2026-12-25)

### Features

- **web:** show who may do what in a database ([#260](https://github.com/davdxpx/ExponetDB/pull/260))
- **breakglass:** a critical grant waits ten minutes while another owner can object ([#310](https://github.com/davdxpx/ExponetDB/pull/310))
- **access:** show who may do what in a target's database ([#288](https://github.com/davdxpx/ExponetDB/pull/288))
- **node:** show the one line that sets a new server up ([#287](https://github.com/davdxpx/ExponetDB/pull/287))
- **diagnostics:** name a database's own connection limit in its health ([#275](https://github.com/davdxpx/ExponetDB/pull/275))

### Fixes

- **backups:** say that a backup policy starts and deletes nothing ([#301](https://github.com/davdxpx/ExponetDB/pull/301))
- **operations:** writes of access, registry and backup records check the worker's lease ([#299](https://github.com/davdxpx/ExponetDB/pull/299))
- **postgres:** never wait without end for a server to close a refused connection ([#297](https://github.com/davdxpx/ExponetDB/pull/297))
- **api:** show discarded and baseline-checked migrations as what they are ([#280](https://github.com/davdxpx/ExponetDB/pull/280))

## 0.11.0 (2026-12-24)

### Features

- **access:** let the administrator of one project give roles there ([#265](https://github.com/davdxpx/ExponetDB/pull/265))
- **web:** the health of a database shows its agent and its backups ([#252](https://github.com/davdxpx/ExponetDB/pull/252))
- **diagnostics:** show what observing costs a database ([#250](https://github.com/davdxpx/ExponetDB/pull/250))
- **diagnostics:** show the limits of each role and propose better ones ([#248](https://github.com/davdxpx/ExponetDB/pull/248))
- **diagnostics:** record connections, locks and growth over time ([#241](https://github.com/davdxpx/ExponetDB/pull/241))
- **backups:** tell missing proofs from real faults and record the checks made by hand ([#240](https://github.com/davdxpx/ExponetDB/pull/240))
- **backups:** show a running check beside its backup and never queue it twice ([#235](https://github.com/davdxpx/ExponetDB/pull/235))
- **node:** heartbeats say how full the agent's job journal is ([#234](https://github.com/davdxpx/ExponetDB/pull/234))
- **node:** update a node agent by a plan that a person approves ([#232](https://github.com/davdxpx/ExponetDB/pull/232))
- **node:** download, check and confirm an agent update by signed jobs ([#227](https://github.com/davdxpx/ExponetDB/pull/227))
- **diagnostics:** propose a fix with evidence for a slow statement ([#231](https://github.com/davdxpx/ExponetDB/pull/231))
- **migrations:** a plan tells the work on existing rows ([#215](https://github.com/davdxpx/ExponetDB/pull/215))
- **audit:** keep a break of the audit log visible until its place is found whole ([#221](https://github.com/davdxpx/ExponetDB/pull/221))
- **migrations:** a production plan names what was changed by hand ([#212](https://github.com/davdxpx/ExponetDB/pull/212))
- **migrations:** a plan names every table its statements lock ([#211](https://github.com/davdxpx/ExponetDB/pull/211))
- **backups:** say how lost rows come back from a restored copy and what can be restored ([#208](https://github.com/davdxpx/ExponetDB/pull/208))
- **migrations:** say what was given up, and what a resume will do ([#207](https://github.com/davdxpx/ExponetDB/pull/207))
- **migrations:** a change by another session ends a running migration before its commit ([#206](https://github.com/davdxpx/ExponetDB/pull/206))
- **migrations:** judge a plan together with the code the target keeps ([#205](https://github.com/davdxpx/ExponetDB/pull/205))
- **migrations:** give up a migration that stopped part-way ([#204](https://github.com/davdxpx/ExponetDB/pull/204))
- **mcp:** let an assistant prepare a restore and say what it would leave out ([#191](https://github.com/davdxpx/ExponetDB/pull/191))
- **diagnostics:** show one statement over time ([#190](https://github.com/davdxpx/ExponetDB/pull/190))

### Fixes

- **diagnostics:** withhold passed-in values of system relations from data reads ([#266](https://github.com/davdxpx/ExponetDB/pull/266))
- **diagnostics:** check a data read by the relations and columns PostgreSQL resolves ([#264](https://github.com/davdxpx/ExponetDB/pull/264))
- **access:** decide about service accounts before their responsible person goes ([#219](https://github.com/davdxpx/ExponetDB/pull/219))
- **audit:** list the events of the databases somebody may read ([#218](https://github.com/davdxpx/ExponetDB/pull/218))
- **control-plane:** finish a stop within the time a container gives by default ([#202](https://github.com/davdxpx/ExponetDB/pull/202))
- **node-agent:** accept jobs again after a full disk without a restart ([#200](https://github.com/davdxpx/ExponetDB/pull/200))
- **nodes:** run no event trigger of a database for an extension change ([#194](https://github.com/davdxpx/ExponetDB/pull/194))
- **postgres:** list at most 50 sessions of one condition ([#198](https://github.com/davdxpx/ExponetDB/pull/198))
- **access:** refuse a target setting for a rule that is not decided per target ([#186](https://github.com/davdxpx/ExponetDB/pull/186))

## 0.10.0 (2026-12-23)

### Features

- **mcp:** answers name the cause and the next step first ([#178](https://github.com/davdxpx/ExponetDB/pull/178))
- **backups:** show what a recovery would leave out before anyone plans it ([#177](https://github.com/davdxpx/ExponetDB/pull/177))
- **web:** answer "is everything all right?" on the start page ([#171](https://github.com/davdxpx/ExponetDB/pull/171))
- **cli:** a guide to the first verified backup, and the two commands it lacked ([#167](https://github.com/davdxpx/ExponetDB/pull/167))
- **cli:** register a target by names, and say what a sign-in is missing ([#156](https://github.com/davdxpx/ExponetDB/pull/156))
- **backups:** verify a logical backup, file by file and row by row ([#149](https://github.com/davdxpx/ExponetDB/pull/149))
- **backups:** a backup is proven only once it was restored and counted ([#124](https://github.com/davdxpx/ExponetDB/pull/124))

### Fixes

- **backups:** keep one WAL range for every timeline ([#180](https://github.com/davdxpx/ExponetDB/pull/180))
- **backups:** refuse a restore that would follow the wrong history ([#179](https://github.com/davdxpx/ExponetDB/pull/179))
- **migrations:** class a statement by everything it deletes ([#170](https://github.com/davdxpx/ExponetDB/pull/170))
- **backups:** say what is missing instead of overdue, never checked and a forward fix ([#165](https://github.com/davdxpx/ExponetDB/pull/165))
- **nodes:** reading a cluster through a node asks for the cluster's own authority ([#144](https://github.com/davdxpx/ExponetDB/pull/144))
- **operations:** a database that cannot be reached at the start of a change is named as the cause ([#138](https://github.com/davdxpx/ExponetDB/pull/138))
- **operations:** the unknown outcome of a migration is looked into after 30 seconds ([#134](https://github.com/davdxpx/ExponetDB/pull/134))
- **backups:** a released run never holds back later backups ([#126](https://github.com/davdxpx/ExponetDB/pull/126))
- **backups:** read the whole backup list and say why when it is incomplete ([#121](https://github.com/davdxpx/ExponetDB/pull/121))

## 0.9.0 (2026-12-22)

### Features

- **data-read:** agents read production through a role that sees only granted columns ([#118](https://github.com/davdxpx/ExponetDB/pull/118))

## 0.8.0 (2026-12-08)

### Features

- **migrations:** promotion in evidence order, failure kinds, strongest lock, rollback analysis ([#110](https://github.com/davdxpx/ExponetDB/pull/110))

## 0.7.0 (2026-12-07)

### Features

- **access:** own access and its end, honest lost-access pages, plans that say what a grant allows ([#105](https://github.com/davdxpx/ExponetDB/pull/105))
- **approvals:** rejection reasons, cards that tell changes apart, truthful cancel and expiry ([#104](https://github.com/davdxpx/ExponetDB/pull/104))
- **mcp:** truthful annotations, schema_diff shapes, agent flag and cancel texts by state ([#97](https://github.com/davdxpx/ExponetDB/pull/97))
- **web,cli:** break-glass activation, banner, grants, review and notifications ([#93](https://github.com/davdxpx/ExponetDB/pull/93))
- **nodes,registry:** enrollment reasons, credential rotation without outage, settings and roles ([#92](https://github.com/davdxpx/ExponetDB/pull/92))
- **migrations:** readable lint and lock facts, explained failures, bundle discard ([#88](https://github.com/davdxpx/ExponetDB/pull/88))
- **break-glass:** usable, loud and short-lived emergency access with revocation and review ([#89](https://github.com/davdxpx/ExponetDB/pull/89))
- **access:** time-bound role bindings, incident access, access review and attributed audit ([#87](https://github.com/davdxpx/ExponetDB/pull/87))
- **approvals:** apply and self-approve in one step, authorization windows, batch approval ([#86](https://github.com/davdxpx/ExponetDB/pull/86))
- **mcp:** next steps after every refusal, bundle authoring tools and operation state for agents ([#82](https://github.com/davdxpx/ExponetDB/pull/82))

### Fixes

- **web,cli:** break-glass grant end on plans and the queue, people as labels, scope-keeping hints ([#103](https://github.com/davdxpx/ExponetDB/pull/103))
- **break-glass:** no approval after the grant ended, people as labels, one checked lock order ([#99](https://github.com/davdxpx/ExponetDB/pull/99))
- **registry,backups:** a failed registration is truthful and recoverable; reserved hosts named ([#98](https://github.com/davdxpx/ExponetDB/pull/98))
- **security:** settings secrets stay out of data reads; node changes stay human; safer defaults ([#84](https://github.com/davdxpx/ExponetDB/pull/84))
