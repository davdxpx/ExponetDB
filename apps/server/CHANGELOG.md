# Changelog: ExponetDB

Written by the release train (exponetdb-docs/12-operations/versioning.md); newest first.
Every entry is the title of a merged pull request.

## 0.10.66.0 (2026-12-25)

### Features

- **web:** show who may do what in a database ([#260](https://github.com/davdxpx/ExponetDB/pull/260))
- **breakglass:** a critical grant waits ten minutes while another owner can object ([#310](https://github.com/davdxpx/ExponetDB/pull/310))
- **diagnostics:** propose row security where the neighbours have it ([#262](https://github.com/davdxpx/ExponetDB/pull/262))
- **web:** show the databases list with less in the way ([#302](https://github.com/davdxpx/ExponetDB/pull/302))
- **access:** show who may do what in a target's database ([#288](https://github.com/davdxpx/ExponetDB/pull/288))
- **web:** lead from every table to its rows ([#294](https://github.com/davdxpx/ExponetDB/pull/294))
- **node:** show the one line that sets a new server up ([#287](https://github.com/davdxpx/ExponetDB/pull/287))
- **web:** show the settings of a database on a phone ([#282](https://github.com/davdxpx/ExponetDB/pull/282))
- **web:** say per environment how far a project's migrations are ([#279](https://github.com/davdxpx/ExponetDB/pull/279))
- **web:** show which statement takes the time on the Performance page ([#278](https://github.com/davdxpx/ExponetDB/pull/278))
- **web:** show connections as rows and act on a session in its row ([#276](https://github.com/davdxpx/ExponetDB/pull/276))
- **diagnostics:** name a database's own connection limit in its health ([#275](https://github.com/davdxpx/ExponetDB/pull/275))

### Fixes

- **node:** the root helper changes nothing once its agent is gone ([#285](https://github.com/davdxpx/ExponetDB/pull/285))
- **web:** keep the page when the window crosses the phone width ([#303](https://github.com/davdxpx/ExponetDB/pull/303))
- **backups:** say that a backup policy starts and deletes nothing ([#301](https://github.com/davdxpx/ExponetDB/pull/301))
- **operations:** writes of access, registry and backup records check the worker's lease ([#299](https://github.com/davdxpx/ExponetDB/pull/299))
- **control-store:** a verification never waits without end for its connection to close ([#298](https://github.com/davdxpx/ExponetDB/pull/298))
- **postgres:** never wait without end for a server to close a refused connection ([#297](https://github.com/davdxpx/ExponetDB/pull/297))
- **auth:** bind an invitation link to the roles of the invited person ([#286](https://github.com/davdxpx/ExponetDB/pull/286))
- **nodes:** access rules count as verified once their loading is proven ([#283](https://github.com/davdxpx/ExponetDB/pull/283))
- **api:** show discarded and baseline-checked migrations as what they are ([#280](https://github.com/davdxpx/ExponetDB/pull/280))
- **web:** tell ExponetDB's own sessions by their role on Connections ([#277](https://github.com/davdxpx/ExponetDB/pull/277))

### Performance

- **web:** load the words of the infrastructure pages with those pages only ([#281](https://github.com/davdxpx/ExponetDB/pull/281))

## 0.10.54.0 (2026-12-24)

### Features

- **access:** let the administrator of one project give roles there ([#265](https://github.com/davdxpx/ExponetDB/pull/265))
- **web:** say on a server's page how the server is doing ([#256](https://github.com/davdxpx/ExponetDB/pull/256))
- **web:** show objects and verification first on the schema and migrations pages ([#255](https://github.com/davdxpx/ExponetDB/pull/255))
- **web:** say where every page is at the top, and reach a database's pages by keys ([#254](https://github.com/davdxpx/ExponetDB/pull/254))
- **web:** the health of a database shows its agent and its backups ([#252](https://github.com/davdxpx/ExponetDB/pull/252))
- **diagnostics:** show what observing costs a database ([#250](https://github.com/davdxpx/ExponetDB/pull/250))
- **diagnostics:** show the limits of each role and propose better ones ([#248](https://github.com/davdxpx/ExponetDB/pull/248))
- **diagnostics:** record connections, locks and growth over time ([#241](https://github.com/davdxpx/ExponetDB/pull/241))
- **backups:** tell missing proofs from real faults and record the checks made by hand ([#240](https://github.com/davdxpx/ExponetDB/pull/240))
- **web:** the overview of a database says each thing once, in plain words ([#245](https://github.com/davdxpx/ExponetDB/pull/245))
- **web:** one sentence says whether a database is all right ([#244](https://github.com/davdxpx/ExponetDB/pull/244))
- **web:** give the pages one rhythm and empty lists a clear state ([#243](https://github.com/davdxpx/ExponetDB/pull/243))
- **registry:** check a role's first password within seconds ([#239](https://github.com/davdxpx/ExponetDB/pull/239))
- **web:** name the parts of ExponetDB in words and fold away what works ([#229](https://github.com/davdxpx/ExponetDB/pull/229))
- **backups:** show a running check beside its backup and never queue it twice ([#235](https://github.com/davdxpx/ExponetDB/pull/235))
- **node:** heartbeats say how full the agent's job journal is ([#234](https://github.com/davdxpx/ExponetDB/pull/234))
- **node:** the Control Plane image carries the signed agent release ([#233](https://github.com/davdxpx/ExponetDB/pull/233))
- **node:** update a node agent by a plan that a person approves ([#232](https://github.com/davdxpx/ExponetDB/pull/232))
- **node:** download, check and confirm an agent update by signed jobs ([#227](https://github.com/davdxpx/ExponetDB/pull/227))
- **web:** tell the history of a database as one timeline ([#224](https://github.com/davdxpx/ExponetDB/pull/224))
- **diagnostics:** propose a fix with evidence for a slow statement ([#231](https://github.com/davdxpx/ExponetDB/pull/231))
- **migrations:** a plan tells the work on existing rows ([#215](https://github.com/davdxpx/ExponetDB/pull/215))
- **web:** search databases, tables, people and findings from everywhere ([#223](https://github.com/davdxpx/ExponetDB/pull/223))
- **web:** a Data page to look at and filter the rows of a table, and what a read costs ([#222](https://github.com/davdxpx/ExponetDB/pull/222))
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
- **web:** offer pages and actions as far as a role reaches ([#258](https://github.com/davdxpx/ExponetDB/pull/258))
- **web:** show a failure's reason in reading type, and one shared cause once ([#257](https://github.com/davdxpx/ExponetDB/pull/257))
- **diagnostics:** check a data read by the relations and columns PostgreSQL resolves ([#264](https://github.com/davdxpx/ExponetDB/pull/264))
- **diagnostics:** remove daily statement statistics after 400 days ([#251](https://github.com/davdxpx/ExponetDB/pull/251))
- **web:** a failed read is told in a right sentence ([#246](https://github.com/davdxpx/ExponetDB/pull/246))
- **diagnostics:** read a schema once for views that ask together, and find a recent one by its index ([#238](https://github.com/davdxpx/ExponetDB/pull/238))
- **web:** give the letters of selects and buttons their room ([#228](https://github.com/davdxpx/ExponetDB/pull/228))
- **operations:** answer a repeated plan request from the plan itself ([#230](https://github.com/davdxpx/ExponetDB/pull/230))
- **access:** decide about service accounts before their responsible person goes ([#219](https://github.com/davdxpx/ExponetDB/pull/219))
- **approvals:** show project approvers what waits for them ([#220](https://github.com/davdxpx/ExponetDB/pull/220))
- **audit:** list the events of the databases somebody may read ([#218](https://github.com/davdxpx/ExponetDB/pull/218))
- **registry:** show the health of a cluster from its databases ([#209](https://github.com/davdxpx/ExponetDB/pull/209))
- **node-agent:** keep the connection sound when a clock jumps ([#203](https://github.com/davdxpx/ExponetDB/pull/203))
- **control-plane:** finish a stop within the time a container gives by default ([#202](https://github.com/davdxpx/ExponetDB/pull/202))
- **node-agent:** accept jobs again after a full disk without a restart ([#200](https://github.com/davdxpx/ExponetDB/pull/200))
- **backups:** give restored databases no rights in the hand-run restore commands ([#195](https://github.com/davdxpx/ExponetDB/pull/195))
- **nodes:** run no event trigger of a database for an extension change ([#194](https://github.com/davdxpx/ExponetDB/pull/194))
- **postgres:** list at most 50 sessions of one condition ([#198](https://github.com/davdxpx/ExponetDB/pull/198))
- **web:** a request is sent again only for the same person ([#187](https://github.com/davdxpx/ExponetDB/pull/187))
- **access:** refuse a target setting for a rule that is not decided per target ([#186](https://github.com/davdxpx/ExponetDB/pull/186))
- **access:** say when a list of people, grants, clients or keys goes on ([#185](https://github.com/davdxpx/ExponetDB/pull/185))
- **access:** show the policy settings of single targets ([#184](https://github.com/davdxpx/ExponetDB/pull/184))

### Performance

- **backups:** unpack an observed backup list once per protection read ([#253](https://github.com/davdxpx/ExponetDB/pull/253))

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
