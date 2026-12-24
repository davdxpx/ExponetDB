/**
 * Messages of the infrastructure pages (`src/features/infrastructure/`):
 * servers, clusters, nodes, certificates, enrollment, roles and role
 * verifiers (information-architecture.md §2.1, §2.3).
 */
export const infrastructureMessages = {
  // Removing a server or a cluster from ExponetDB (registry.md §4.4).
  'infra.retire.title': 'Remove from ExponetDB',
  'infra.retire.description':
    'Retire the record when this resource no longer belongs to ExponetDB. Its dependents are removed first, one by one, never by cascade.',
  'infra.retire.what': 'What a removal would meet',
  'infra.retire.does.server':
    'Retires the server record for good. Its history, operations and audit stay readable.',
  'infra.retire.doesNot.server':
    'Does not delete or stop the machine, its files, its databases or any backup. Remove those at the host yourself if you want to.',
  'infra.retire.does.cluster':
    'Retires the cluster record for good, with its endpoint and credential records. Its history, operations and audit stay readable.',
  'infra.retire.doesNot.cluster':
    'Does not drop, stop or change the PostgreSQL cluster, any database on it, any backup or any secret.',
  'infra.retire.notPermitted.title': 'Removal needs registry administration',
  'infra.retire.notPermitted.body':
    'Removing this record needs the registry.manage permission for the whole installation. Blocking resources may exist; ExponetDB did not read them for you.',
  'infra.retire.retired.server': 'This server was removed from ExponetDB',
  'infra.retire.retired.cluster': 'This cluster was removed from ExponetDB',
  'infra.retire.blockers.title': 'Before it can be removed',
  'infra.retire.clear':
    'Nothing blocks the removal now. The plan and its apply check again before anything changes.',
  'infra.retire.group.cluster':
    '{count, plural, one {# cluster on this server is not retired} other {# clusters on this server are not retired}}',
  'infra.retire.group.cluster_member':
    '{count, plural, one {# membership in a cluster has not ended} other {# memberships in a cluster have not ended}}',
  'infra.retire.group.node':
    '{count, plural, one {# node of this server is not decommissioned} other {# nodes of this server are not decommissioned}}',
  'infra.retire.group.enrollment_token':
    '{count, plural, one {# enrollment token can still be redeemed} other {# enrollment tokens can still be redeemed}}',
  'infra.retire.group.node_job':
    '{count, plural, one {# node job is not finished} other {# node jobs are not finished}}',
  'infra.retire.group.database':
    '{count, plural, one {# database is registered on this cluster} other {# databases are registered on this cluster}}',
  'infra.retire.group.endpoint':
    '{count, plural, one {# endpoint is active} other {# endpoints are active}}',
  'infra.retire.group.credential':
    '{count, plural, one {# credential submission is being verified} other {# credential submissions are being verified}}',
  'infra.retire.group.operation':
    '{count, plural, one {# operation on it is not finished} other {# operations on it are not finished}}',
  'infra.retire.hint.cluster':
    'Open each cluster and remove it first: decommission its targets, retire its databases, then retire the cluster.',
  'infra.retire.hint.cluster_member':
    'The server holds a standby of the cluster. Remove the member first: exponetdb cluster member-remove.',
  'infra.retire.hint.node':
    'Open the node, revoke it and then decommission it. A revoked node still blocks.',
  'infra.retire.hint.enrollment_token':
    'Wait until the token expires (at most 30 minutes after it was made or revealed).',
  'infra.retire.hint.node_job':
    'Wait for the job to finish. A job whose outcome is unknown needs a look at the node first.',
  'infra.retire.hint.database':
    'Decommission the target on each database, then retire the database record. The database on the cluster is not touched.',
  'infra.retire.hint.endpoint': 'Active endpoints are retired with the cluster.',
  'infra.retire.hint.credential':
    'Wait until the worker has verified the submission; it then becomes active or failed.',
  'infra.retire.hint.operation': 'Let it finish, or cancel it on its operation page.',
  'infra.retire.more': 'And {count} more not listed here.',
  'infra.retire.with.title': 'Retired with it, in the same operation',
  'infra.retire.with.endpoint':
    '{count, plural, one {# active endpoint} other {# active endpoints}}',
  'infra.retire.with.credential':
    '{count, plural, one {# active credential (its secret is not erased)} other {# active credentials (their secrets are not erased)}}',
  'infra.retire.kept':
    '{count, plural, one {# retired record stays as history.} other {# retired records stay as history.}}',
  'infra.retire.backups.not_installed':
    'Backups: no backup engine records anything yet (Wave 9), so no backup can be bound to it.',
  'infra.retire.backups.none': 'Backups: the backup engine holds no binding to it.',
  'infra.retire.backups.blocking':
    'Backups: the backup engine still binds backups to it. They are never orphaned by a removal.',
  'infra.retire.backups.unknown':
    'Backups: the backup engine could not tell. The removal is refused until it can.',
  'infra.retire.observed': 'Read live',
  'infra.retire.action.server': 'Plan removal of this server',
  'infra.retire.action.cluster': 'Plan removal of this cluster',
  'infra.retire.blockedWhy': 'Resolve the items above first.',
  'infra.retire.blockedWhy.backups':
    'The backup engine binds it or could not answer (see Backups below). The removal waits for it.',
  'infra.retire.blockedWhy.retired': 'It is already removed from ExponetDB.',
  'infra.retire.blockedWhy.other': 'The server refuses the removal now. Refresh to read it again.',
  'infra.retire.confirm.title.server': 'Plan the removal of this server?',
  'infra.retire.confirm.title.cluster': 'Plan the removal of this cluster?',
  'infra.retire.confirm.body.server':
    'This creates a plan. Nothing changes until it is reviewed and applied on its own page, with a fresh confirmation of your identity.',
  'infra.retire.confirm.body.cluster':
    'This creates a plan. Nothing changes until it is reviewed and applied on its own page, with a fresh confirmation of your identity.',
  'infra.retire.confirm.action': 'Create plan',
  'infra.retire.confirm.legend': 'Confirm both before you continue',
  'infra.retire.confirm.check.final':
    'I understand the record is retired for good and cannot be brought back.',
  'infra.retire.confirm.check.physical.server':
    'I understand the machine and its data stay where they are; ExponetDB deletes nothing on it.',
  'infra.retire.confirm.check.physical.cluster':
    'I understand the PostgreSQL cluster and its databases stay as they are; ExponetDB drops nothing.',
  'infra.state.retired': 'Retired',
  'infra.database.retire': 'Retire record',
  'infra.database.retire.label': 'Retire the record of database {database}',
  'infra.database.retire.title': 'Plan retiring this database record?',
  'infra.database.retire.body':
    'The registry record ends for good; the name can be registered again later. This creates a plan that is reviewed and applied on its own page.',
  'infra.database.retire.check.untouched':
    'I understand the database on the cluster is not dropped or changed.',
  'infra.cluster.placements.actions': 'Actions',
  // Shared.
  'infra.column.name': 'Name',
  'infra.column.id': 'ID',
  'infra.column.tier': 'Tier',
  'infra.value.none': 'None',
  'infra.value.notKnown': 'Not known',
  'infra.list.more': 'Items after the first {count}',
  'infra.tier.prod': 'Production',
  'infra.tier.nonprod': 'Non-production',
  'infra.tier.noneDerived': 'No database yet',
  'infra.source.agent': 'Reported by the agent',
  'infra.source.store': 'Read from the Control Store',

  // Servers.
  'infra.servers.title': 'Servers',
  'infra.servers.description':
    'Hosts in the registry and what their agent last reported. A server holds no address; endpoint addresses are on its clusters.',
  'infra.servers.list.title': 'All servers',
  'infra.servers.what': 'Server list',
  'infra.servers.caption': 'Servers',
  'infra.servers.empty.title': 'No servers yet',
  'infra.servers.empty.description':
    'A server is a host your clusters run on. Register one to enroll a node agent on it.',
  'infra.servers.column.provider': 'Provider',
  'infra.servers.column.location': 'Location',
  'infra.servers.column.facts': 'Reported facts',
  'infra.servers.provider.hetzner_cloud': 'Hetzner Cloud',
  'infra.servers.provider.hetzner_robot': 'Hetzner Dedicated (Robot)',
  'infra.servers.provider.aws': 'Amazon Web Services (AWS)',
  'infra.servers.provider.google_cloud': 'Google Cloud',
  'infra.servers.provider.azure': 'Microsoft Azure',
  'infra.servers.provider.oracle_cloud': 'Oracle Cloud Infrastructure',
  'infra.servers.provider.ibm_cloud': 'IBM Cloud',
  'infra.servers.provider.alibaba_cloud': 'Alibaba Cloud',
  'infra.servers.provider.digitalocean': 'DigitalOcean',
  'infra.servers.provider.akamai_linode': 'Akamai Cloud (Linode)',
  'infra.servers.provider.vultr': 'Vultr',
  'infra.servers.provider.upcloud': 'UpCloud',
  'infra.servers.provider.scaleway': 'Scaleway',
  'infra.servers.provider.exoscale': 'Exoscale',
  'infra.servers.provider.stackit': 'STACKIT',
  'infra.servers.provider.ovhcloud': 'OVHcloud',
  'infra.servers.provider.ionos': 'IONOS',
  'infra.servers.provider.netcup': 'Netcup',
  'infra.servers.provider.contabo': 'Contabo',
  'infra.servers.provider.on_premises': 'On premises (own hardware)',
  'infra.servers.provider.other': 'Other',
  'infra.servers.provider.unknown': 'Not known',
  'infra.servers.providerGroup.cloud': 'Cloud platforms',
  'infra.servers.providerGroup.dedicated': 'Dedicated and hosting',
  'infra.servers.providerGroup.other': 'Own hardware and other',
  'infra.servers.facts.none': 'Nothing reported yet',
  'infra.servers.facts.os': 'Operating system',
  'infra.servers.facts.kernel': 'Kernel',
  'infra.servers.facts.size': '{cpus} CPUs, {memory} GiB memory',
  'infra.servers.facts.reported': 'Reported',
  'infra.servers.register.name': 'Display name',
  'infra.servers.register.provider': 'Provider',
  'infra.servers.register.location': 'Location (optional)',
  'infra.servers.register.providerRef': 'Provider reference (optional)',
  'infra.servers.register.submit': 'Plan server registration',
  'infra.servers.register.nameInvalid':
    'Enter a display name of 1 to 128 characters without control characters.',
  'infra.servers.register.providerInvalid': 'Choose a provider.',
  'infra.servers.register.labelInvalid':
    'The location and the provider reference must not contain control characters.',

  // Server detail.
  'infra.server.title': 'Server',
  'infra.server.description': 'One server, the nodes and clusters on it, and its enrollment.',
  'infra.server.what': 'Server',
  'infra.server.answer.title': 'State of this server',
  'infra.server.answer.loading': 'Checking this server.',
  'infra.server.answer.ok': 'The agent reports, and the disks it watches have room.',
  'infra.server.answer.okLimits':
    'This report does not say whether the databases run. The page of each database does.',
  'infra.server.answer.attention': 'Something on this server needs a look.',
  'infra.server.answer.problem': 'This server needs help now.',
  'infra.server.answer.offline':
    'The agent on this server is silent. How the server is doing is not known.',
  'infra.server.answer.noAgent':
    'No agent is connected for this server, so ExponetDB cannot see how it is doing.',
  'infra.server.answer.pending': 'The agent is enrolled but not connected yet.',
  'infra.server.answer.unknown': 'How this server is doing is not known.',
  'infra.server.answer.stale': 'The last report is too old to say how this server is doing.',
  'infra.server.answer.noDisk': 'The agent reports, but not how full the disks are.',
  'infra.server.answer.clustersUnread':
    'The agent reports, but the clusters registered on this server could not all be read.',
  'infra.server.answer.failed':
    'How this server is doing could not be read. This does not mean that it is fine.',
  'infra.server.answer.causes': 'What needs a look',
  'infra.server.answer.openAgent': 'Open the agent',
  'infra.server.cause.diskCritical': 'A disk is almost full. PostgreSQL can stop when it is full.',
  'infra.server.cause.diskHigh': 'A disk is filling up.',
  'infra.server.cause.clusterNotReached':
    'A registered PostgreSQL cluster did not answer the agent when it last connected. The agent looks again when it reconnects, for example after its restart.',
  'infra.server.cause.degraded': 'The agent works with limits.',
  'infra.server.cause.clock': 'The clock of this server is off by more than 30 seconds.',
  'infra.server.cause.certificate':
    "The agent's certificate was not renewed in time. When it expires, the agent goes silent.",
  'infra.server.cause.certificateExpired': "The agent's certificate has expired.",
  'infra.server.host.load': 'Load',
  'infra.server.host.cpus': '({count} CPUs)',
  'infra.server.host.memory': 'Memory used',
  'infra.server.host.gib': '{gib} GiB',
  'infra.server.host.ofTotal': '(of {total} GiB)',
  'infra.server.host.disk': 'Fullest disk the agent watches',
  'infra.server.host.percent': '{percent} % full',
  'infra.server.host.reported': 'Reported by the agent',
  'infra.server.host.lastReported': 'Last reported by the agent',
  'infra.server.facts.title': 'Server',
  'infra.server.nodes.title': 'Nodes on this server',
  'infra.server.nodes.none': 'No node agent is enrolled on this server.',
  'infra.server.clusters.title': 'Clusters on this server',
  'infra.server.clusters.version': 'PostgreSQL {version}',
  'infra.server.clusters.none': 'This server holds no cluster.',
  'infra.server.clusters.standby': 'Standby',
  // The servers of a cluster side by side.
  'infra.replication.title': 'Servers',
  'infra.replication.description':
    'The primary takes writes, a standby receives them. Each row is what that server said when last checked. Following does not prove equal data.',
  'infra.replication.more': 'Further servers',
  'infra.replication.column.server': 'Server',
  'infra.replication.column.role': 'Role',
  'infra.replication.column.state': 'Last answer',
  'infra.replication.column.behind': 'Behind',
  'infra.replication.column.position': 'Position',
  'infra.replication.column.checked': 'Checked',
  'infra.replication.role.primary': 'Primary',
  'infra.replication.role.member': 'Standby',
  'infra.replication.state.not_checked': 'Not checked yet',
  'infra.replication.state.primary': 'Is the primary',
  'infra.replication.state.streaming': 'Streaming',
  'infra.replication.follows.yes': 'Follows the primary',
  'infra.replication.follows.unknown': 'Streaming, source not proven',
  'infra.replication.follows.no': 'Streaming, does not match this primary',
  'infra.replication.state.other_timeline': 'Streaming on another timeline',
  'infra.replication.state.not_streaming': 'Not streaming',
  'infra.replication.says.primary': 'Says it is a primary',
  'infra.replication.says.standby': 'Says it is a standby',
  'infra.replication.paused': '{state}, replay paused',
  'infra.replication.hidden': '(not visible to you)',
  'infra.replication.noNode': 'No node agent',
  'infra.replication.timeline': 'Timeline {timeline}',
  'infra.replication.unexpected.title': 'A server is not what it is registered as',
  'infra.replication.unexpected.body':
    'Check again first. If two servers say they are the primary, applications may write to both, and their data drifts apart: find out which one the applications use before you change anything.',
  'infra.replication.timelines.title': 'A standby is on another timeline than the primary',
  'infra.replication.timelines.body':
    'Check again first. If it stays, the standby may receive from another server, or the primary was put back: do not switch.',
  'infra.replication.foreign.title': 'A standby does not follow this primary',
  'infra.replication.foreign.body':
    'The standby receives from another server, or the primary was put back to an earlier state: do not switch, even if this message goes away. Only a slot that was made again is harmless.',
  'infra.replication.settings.title': 'The standby has lower settings than the primary',
  'infra.replication.settings.body':
    'Raise {settings} on the standby. Otherwise it can stop replaying or not start.',
  'infra.replication.alone': 'This cluster has no standby.',
  'infra.replication.check': 'Check now',
  'infra.replication.check.asking': 'Asking the servers.',
  'infra.replication.check.answered': '{n} of {of} servers answered.',
  'infra.replication.check.unread': 'The check did not succeed.',
  'infra.replication.check.late': 'It has not answered within a minute.',
  'infra.replication.check.failed':
    'No new answer: {reason} The table may still show the one before.',

  // Enrollment.
  'infra.enroll.title': 'Enroll a node',
  'infra.enroll.description':
    'Enrollment has two steps: apply the node.enroll plan, then reveal its token here, once, within 30 minutes. Only the person who applied the plan can reveal it.',
  'infra.enroll.planHint':
    'Planning creates no token yet. Apply the plan on its review page with a fresh confirmation.',
  'infra.enroll.plan': 'Plan enrollment',
  'infra.enroll.reveal': 'Reveal token',
  'infra.enroll.tokens.title': 'Enrollment tokens to reveal',
  'infra.enroll.tokens.what': 'Enrollment tokens',
  'infra.enroll.tokens.none': 'You have no applied enrollment plan whose token can be revealed.',
  'infra.enroll.tokens.more': 'Older enrollment plans',
  'infra.enroll.tokens.server': 'Server',
  'infra.enroll.tokens.planned': 'Planned',
  'infra.enroll.tokens.revealed': 'Revealed. It is not shown again.',
  'infra.enroll.tokens.until': 'Revealable until',
  'infra.enroll.tokens.onlyYou': 'Only you, who applied the plan, can reveal it, once.',
  'infra.enroll.tokens.used': 'A node agent used this token to enroll.',
  'infra.enroll.tokens.expired':
    'This token expired without being used. Plan the enrollment again for a new one.',
  'infra.enroll.tokens.notYours':
    'The enrollment succeeded, but its token is not yours to reveal: only the person who applied the plan can.',
  'infra.enroll.tokens.failed': 'The enrollment failed ({code}).',
  'infra.enroll.tokens.noCode': 'No error code',
  'infra.enroll.tokens.noToken': 'No token was created, so there is nothing to reveal.',
  'infra.enroll.tokens.openOperation': 'Open the operation',
  'infra.enroll.tokens.running':
    'The enrollment is still running; its token can be revealed once it succeeds.',
  'infra.enroll.tokens.windowOver':
    'The 30 minutes to reveal this token have passed. Plan the enrollment again for a new token.',
  'infra.enroll.tokens.unreadable':
    'The state of this enrollment could not be read, so no reveal is offered.',
  'infra.enroll.tokens.reading': 'Reading the state of this enrollment.',
  'infra.enroll.tokens.gone':
    'The server no longer reveals this token: it was revealed already, its 30 minutes passed, or another person applied the plan. Plan the enrollment again for a new token.',
  'infra.enroll.tokens.window':
    'A token can be revealed once, within 30 minutes after its plan was applied. After that, plan the enrollment again.',
  'infra.enroll.token.region': 'Enrollment token',
  'infra.enroll.token.title': 'Copy the enrollment token now',
  'infra.enroll.token.once':
    'It is shown only this once and is not stored anywhere. Leaving or reloading this page removes it for good.',
  'infra.enroll.token.expires': 'The host must redeem it before',
  'infra.enroll.token.copy': 'Copy token',
  'infra.enroll.token.hide': 'Hide token',
  'infra.enroll.token.copied': 'Token copied',
  'infra.enroll.token.copyFailed': 'Could not copy the token. Select it and copy it by hand.',
  'infra.enroll.commands.title': 'On the host',
  'infra.enroll.commands.body':
    'Put the token into a file of mode 0600, never onto a command line, enroll as the agent user, and remove the file at the end. For JOB_KEY_FINGERPRINT, run "exponetdb node enrollment instructions" with a file that holds the token on your computer.',
  'infra.enroll.setup.title': 'Paste this line on the new server',
  'infra.enroll.setup.body':
    'It installs node agent {version}. It asks for the token above, lists what it will change, and goes on only when you type yes. The server needs systemd and a running PostgreSQL. As root on a server without sudo, leave the word sudo out.',
  'infra.enroll.setup.copy': 'Copy line',
  'infra.enroll.setup.copied': 'Line copied',
  'infra.enroll.setup.copyFailed': 'Could not copy the line. Select it and copy it by hand.',
  'infra.enroll.setup.none':
    'This ExponetDB carries no signed agent release that sets a server up with one line. Use the package of a release (node runbook, section 2.1, "Without the line"), or install the agent by hand (section 2.2) and enroll it with these commands.',
  'infra.enroll.setup.unread':
    'Could not read whether there is one line for this. This page asks again by itself; do not reload it, or the token is gone. Without the line: node runbook, section 2.1.',

  // Clusters.
  'infra.clusters.title': 'Clusters',
  'infra.clusters.description':
    'PostgreSQL clusters with their management mode, tier and health. An undeclared cluster is treated as production.',
  'infra.clusters.list.title': 'All clusters',
  'infra.clusters.what': 'Cluster list',
  'infra.clusters.caption': 'Clusters',
  'infra.clusters.empty.title': 'No clusters yet',
  'infra.clusters.empty.description':
    'Register an external cluster, or let a node agent report the clusters of its server.',
  'infra.clusters.column.mode': 'Management',
  'infra.clusters.column.state': 'State',
  'infra.clusters.column.version': 'PostgreSQL version',
  'infra.clusters.column.server': 'Server',
  'infra.clusters.column.derived': 'Derived tier',
  'infra.clusters.column.declared': 'Declared tier',
  'infra.clusters.column.health': 'Health',
  'infra.cluster.mode.agent': 'Node agent',
  'infra.cluster.mode.external': 'External',
  'infra.cluster.state.pending': 'Pending confirmation',
  'infra.cluster.state.active': 'Active',
  'infra.cluster.state.retired': 'Retired',

  // Cluster detail.
  'infra.cluster.title': 'Cluster',
  'infra.cluster.description':
    'Placements, endpoints, the declared tier and roles as cluster-wide desired state. Every change is a plan.',
  'infra.cluster.what': 'Cluster',
  'infra.cluster.overview.title': 'Cluster',
  'infra.cluster.confirmedAt': 'Confirmed',
  'infra.cluster.systemIdentifier': 'System identifier',
  'infra.cluster.systemIdentifier.none': 'Not pinned yet',
  'infra.cluster.confirm.title': 'Confirm this cluster',
  'infra.cluster.confirm.description':
    'Confirming pins its system identifier; a pending cluster hosts no target. Enter the identifier you expect (pg_controldata) to refuse any other.',
  'infra.cluster.confirm.systemIdentifier': 'Expected system identifier (optional)',
  'infra.cluster.confirm.invalid': 'A system identifier is 1 to 20 digits.',
  'infra.cluster.confirm.submit': 'Plan confirmation',
  'infra.cluster.tier.title': 'Declared tier',
  'infra.cluster.tier.description':
    'The tier the cluster is meant for. Production: every database registered on it needs production authority.',
  'infra.cluster.tier.current': 'Currently:',
  'infra.cluster.tier.undeclared': 'Undeclared, treated as production',
  'infra.cluster.tier.authority.title': 'Needs production authority',
  'infra.cluster.tier.authority.body':
    'Declaring or changing the tier always needs registry.manage at the production tier, whichever value you choose, and a fresh confirmation when the plan is applied.',
  'infra.cluster.tier.choice': 'Declare the cluster as',
  'infra.cluster.tier.submit': 'Plan tier declaration',
  'infra.cluster.tier.same': 'The cluster is already declared with this tier.',
  'infra.cluster.tier.retired': 'A retired cluster keeps its tier.',
  'infra.cluster.placements.title': 'Placements',
  'infra.cluster.placements.what': 'Databases on this cluster',
  'infra.cluster.placements.none': 'No database is registered on this cluster.',
  'infra.cluster.placements.truncated': 'Databases beyond the first page',
  'infra.cluster.placements.targetsFailed':
    'Could not read the target list, so targets are shown by their ID.',
  'infra.cluster.placements.database': 'Database',
  'infra.cluster.placements.state': 'State',
  'infra.cluster.placements.target': 'Target',
  'infra.cluster.placements.owner': 'Owner (observed)',
  'infra.cluster.placements.unplaced': 'No target',
  'infra.cluster.placements.generation': 'Generation {generation}',
  'infra.cluster.database.registered': 'Registered',
  'infra.cluster.database.retired': 'Retired',
  'infra.cluster.endpoints.title': 'Endpoints',
  'infra.cluster.endpoints.description':
    'Addresses are shown only to people with registry.manage. Applications connect to them directly, never through ExponetDB.',
  'infra.cluster.endpoints.what': 'Endpoints',
  'infra.cluster.endpoints.none': 'This cluster has no endpoint.',
  'infra.cluster.endpoints.truncated': 'Endpoints beyond the first page',
  'infra.cluster.endpoints.kind': 'Kind',
  'infra.cluster.endpoints.address': 'Address',
  'infra.cluster.endpoints.tls': 'TLS server name',
  'infra.cluster.endpoints.state': 'State',
  'infra.cluster.endpoint.active': 'Active',
  'infra.cluster.endpoint.retired': 'Retired',
  'infra.cluster.credentials.title': "ExponetDB's credentials",
  'infra.cluster.credentials.description':
    "Enter the password of one of ExponetDB's own roles on this cluster on the credentials page. It is write-only.",
  'infra.cluster.credentials.link': 'Set the {role} password',
  'infra.cluster.credentials.rotateLink': 'Rotate the {role} password',
  'infra.cluster.credentials.afterConfirm': 'After the cluster is confirmed',
  'infra.cluster.credentials.order':
    'First set the observer password, then confirm the cluster; the other roles follow after the confirmation.',

  // Registering a cluster, adding and retiring endpoints, registering a database, rotating a password.
  'infra.register.title': 'Register an external cluster',
  'infra.register.description':
    'An external cluster has no node agent: ExponetDB reaches it over the network with verified TLS. Registering it is a plan. Once the plan is applied the cluster is pending until you run its role bootstrap SQL, submit the role passwords and confirm it.',
  'infra.register.notPermitted': 'Cluster registration',
  'infra.register.name': 'Display name',
  'infra.register.name.invalid': 'Enter 1 to 120 characters without control characters.',
  'infra.register.ca': 'CA bundle (PEM)',
  'infra.register.ca.hint':
    'The CA certificates that signed the server certificate, as PEM. Certificates only: never paste a private key.',
  'infra.register.ca.required': 'Paste at least one PEM certificate (-----BEGIN CERTIFICATE-----).',
  'infra.register.ca.key':
    'This looks like a private key. A CA bundle holds certificates only: remove the key.',
  'infra.register.ca.long': 'A CA bundle is at most 65,536 characters.',
  'infra.register.endpoints': 'Endpoints',
  'infra.register.endpoints.hint':
    'One to eight addresses ExponetDB and applications reach the cluster on. An endpoint is never edited later: a changed address is a new endpoint.',
  'infra.register.endpoint.row': 'Endpoint {row}',
  'infra.register.endpoint.add': 'Add another endpoint',
  'infra.register.endpoint.remove': 'Remove endpoint {row}',
  'infra.register.submit': 'Create cluster registration plan',
  'infra.endpoint.kind': 'Kind',
  'infra.endpoint.kind.private': 'Direct, private network',
  'infra.endpoint.kind.public': 'Direct, public',
  'infra.endpoint.kind.pooler': 'Pooler',
  'infra.endpoint.kind.local_socket': 'Local socket (the host only)',
  'infra.endpoint.poolerMode': 'Pooler mode',
  'infra.endpoint.poolerMode.choose': 'Choose a mode',
  'infra.endpoint.poolerMode.session': 'Session',
  'infra.endpoint.poolerMode.transaction': 'Transaction',
  'infra.endpoint.poolerMode.required': 'Choose the pooler mode.',
  'infra.endpoint.label': 'Label',
  'infra.endpoint.label.invalid': 'Enter 1 to 64 characters without control characters.',
  'infra.endpoint.host': 'Host',
  'infra.endpoint.host.hint': 'A DNS name or an IP address: never a URL or a connection string.',
  'infra.endpoint.host.invalid':
    'Use letters, digits, dots, colons and hyphens, up to 253 characters. A URL is not a host.',
  'infra.endpoint.port': 'Port',
  'infra.endpoint.port.invalid': 'Enter a port from 1 to 65535.',
  'infra.endpoint.tls': 'TLS server name',
  'infra.endpoint.tls.hint':
    'The name the server certificate carries. For a DNS host it is the host itself and can stay empty; for an IP address it is required.',
  'infra.endpoint.tls.required': 'An IP address needs the DNS name its server certificate carries.',
  'infra.endpoint.tls.invalid':
    'Use letters, digits, dots and hyphens, starting and ending with a letter or digit.',
  'infra.endpoint.add.title': 'Add an endpoint',
  'infra.endpoint.add.description':
    'An endpoint is never edited: a changed address is a new endpoint, and the old one is retired afterwards. Adding one is a plan.',
  'infra.endpoint.add.submit': 'Create endpoint plan',
  'infra.endpoint.add.pending': 'This cluster is retired, so it takes no new endpoint.',
  'infra.endpoint.manage.notPermitted':
    'Adding or retiring an endpoint needs the permission registry.manage for the whole installation. Every change is a plan.',
  'infra.endpoint.actions': 'Actions',
  'infra.endpoint.retire': 'Retire',
  'infra.endpoint.retire.label': 'Retire the endpoint {endpoint}',
  'infra.endpoint.retire.title': 'Create the endpoint retirement plan?',
  'infra.endpoint.retire.body':
    'The plan retires this endpoint. Once it is applied, ExponetDB and applications can no longer use this address. The last direct endpoint of a cluster with live targets cannot be retired. Nothing changes until the plan is applied.',
  'infra.endpoint.retire.action': 'Create retirement plan',
  'infra.endpoint.retire.legend': 'Confirm each statement',
  'infra.endpoint.retire.check.use':
    'Nothing I know of connects through this address any more, or its replacement is added.',
  'infra.endpoint.retire.check.final':
    'A retired endpoint is not brought back: a new address is a new endpoint.',
  'infra.database.register.title': 'Register a database',
  'infra.database.register.description':
    'Brings a database that already exists on this cluster under management. Registering it is a plan; ExponetDB reads the database through its observer role.',
  'infra.database.register.external':
    'After the plan is applied, run the role bootstrap SQL again: it lists every registered database.',
  'infra.database.register.name': 'Database name',
  'infra.database.register.name.hint': 'The name of a database that exists on the cluster.',
  'infra.database.register.name.invalid': 'Enter 1 to 63 characters without control characters.',
  'infra.database.register.submit': 'Create database registration plan',
  'infra.database.register.unconfirmed':
    'Confirm the cluster first: a database is registered on a confirmed cluster.',
  'infra.database.register.retired': 'This cluster is retired, so no database is registered on it.',
  'infra.database.register.notPermitted':
    'Registering a database needs the permission registry.manage for the whole installation. Every change is a plan.',
  'infra.bootstrap.title': 'Role bootstrap SQL',
  'infra.bootstrap.description':
    "A person runs this once on the external cluster with the provider's administrative tools. It creates ExponetDB's roles and contains no password.",
  'infra.bootstrap.what': 'Role bootstrap SQL',
  'infra.bootstrap.notPermitted': 'The role bootstrap SQL',
  'infra.bootstrap.steps': 'In this order',
  'infra.bootstrap.step.run': 'Run the script below on the cluster as an administrator.',
  'infra.bootstrap.step.password':
    'Set each login password yourself with psql \\password: psql sends a verifier, never the password.',
  'infra.bootstrap.step.submit':
    'Enter the same password once on the credentials page. It is write-only.',
  'infra.bootstrap.step.confirm': 'Confirm the cluster. That pins its system identifier.',
  'infra.bootstrap.roles': 'Roles it creates',
  'infra.bootstrap.databases': 'Databases it covers',
  'infra.bootstrap.databases.none':
    'No database is registered yet. Register one, then run the script again: it lists every registered database.',
  'infra.bootstrap.noPassword': 'The script contains no password.',
  'infra.bootstrap.script': 'Bootstrap SQL script',
  'infra.bootstrap.copy': 'Bootstrap SQL',
  'infra.bootstrap.copy.label': 'Copy bootstrap SQL',
  'infra.bootstrap.check':
    'Read the script before you run it. Characters that are marked are not what they look like.',
  'infra.credential.rotate': 'Rotate',
  'infra.credential.rotate.label': 'Rotate the {role} password',

  // Roles.
  'infra.roles.title': 'Roles',
  'infra.roles.description':
    'Roles are cluster-wide desired state, applied through the node agent; on a production cluster every role change is a production change.',
  'infra.roles.external':
    'Roles of an external cluster are not managed by ExponetDB: there is no node agent to apply them.',
  'infra.roles.noNode':
    'No node agent serves this cluster, so its roles cannot be read or planned.',
  'infra.roles.node': 'Through node',
  'infra.roles.observed.title': 'Roles the node observed',
  'infra.roles.observed.what': 'Roles observation',
  'infra.roles.observed.none':
    'No roles observation yet. Read the roles now; a role plan needs one at most 10 minutes old.',
  'infra.roles.observed.when': 'Observed by the node',
  'infra.roles.observed.unreadable': '{count} entries of the observation could not be read.',
  'infra.roles.inspect.button': 'Read roles now',
  'infra.roles.inspect.started': 'Reading the roles (operation {id}). The result appears here.',
  'infra.roles.column.role': 'Role',
  'infra.roles.column.attributes': 'Attributes',
  'infra.roles.column.password': 'Password',
  'infra.roles.desired.title': 'Desired roles',
  'infra.roles.desired.hint':
    'List the roles to create or change and the attributes to grant or revoke. Attributes left as they are stay unchanged. Passwords are never part of a plan.',
  'infra.roles.desired.row': 'Role {row}',
  'infra.roles.desired.name': 'Role name',
  'infra.roles.desired.op': 'Change',
  'infra.roles.desired.limit': 'Connection limit',
  'infra.roles.desired.add': 'Add role',
  'infra.roles.desired.remove': 'Remove role',
  'infra.roles.desired.submit': 'Plan role changes',
  'infra.roles.op.create_role': 'Create',
  'infra.roles.op.alter_role': 'Alter',
  'infra.roles.choice.keep': 'Leave as it is',
  'infra.roles.choice.grant': 'Grant',
  'infra.roles.choice.revoke': 'Revoke',
  'infra.roles.problem.name':
    'Role {row}: a role name is lowercase letters, digits, _, $ or -, starting with a letter or _.',
  'infra.roles.problem.duplicate': 'Role {row} names a role listed above.',
  'infra.roles.problem.limit': 'Role {row}: the connection limit is a number from -1 to 100000.',
  'infra.roles.dangerous.title': 'These changes grant powerful role attributes',
  'infra.roles.dangerous.description':
    'They bypass row security, read the whole cluster through replication or create other roles. The plan is critical: applying it asks for its effect typed.',
  'infra.roles.dangerous.list': 'Powerful attributes this plan grants',
  'infra.roles.dangerous.grant': 'Grants {attribute} to',

  // Role verifiers.
  'infra.verifier.title': "Set a role's password",
  'infra.verifier.hint':
    'Your browser turns the password into a SCRAM-SHA-256 verifier; only the verifier is sent, never the password. Use at least {min} printable ASCII characters.',
  'infra.verifier.role': 'Login role',
  'infra.verifier.password': 'New password',
  'infra.verifier.confirm': 'Repeat the password',
  'infra.verifier.submit': 'Plan password change',
  'infra.verifier.roleInvalid':
    "Enter a consumer role name. Predefined pg_ roles and ExponetDB's own roles are not accepted.",
  'infra.verifier.mismatch':
    'The passwords do not match. Both fields were cleared; enter them again.',
  'infra.verifier.short':
    'Use at least {min} characters. Both fields were cleared; enter them again.',
  'infra.verifier.ascii':
    'Use printable ASCII characters only. Both fields were cleared; enter them again.',
  'infra.verifier.failed': 'The browser could not compute the verifier. Nothing was sent.',

  // Nodes.
  'infra.nodes.title': 'Nodes',
  'infra.nodes.description':
    'Node agents with their state, version, heartbeat and clock skew. A node is enrolled from its server page.',
  'infra.nodes.list.title': 'All nodes',
  'infra.nodes.what': 'Node list',
  'infra.nodes.caption': 'Nodes',
  'infra.nodes.empty.title': 'No nodes yet',
  'infra.nodes.empty.description': 'Open a server and plan its enrollment to add a node agent.',
  'infra.nodes.column.server': 'Server',
  'infra.nodes.column.state': 'State',
  'infra.nodes.column.version': 'Agent version',
  'infra.nodes.column.heartbeat': 'Last heartbeat',
  'infra.nodes.column.skew': 'Clock skew',
  'infra.nodes.column.capabilities': 'Capabilities',
  'infra.node.version.none': 'Not reported',
  'infra.node.heartbeat.none': 'No heartbeat received',
  'infra.node.capabilities.count': '{count} capabilities',

  // Node detail.
  'infra.node.title': 'Node {id}',
  'infra.node.description': 'Agent status, capabilities, recent jobs and node operations.',
  'infra.node.what': 'Node status',
  'infra.node.status.title': 'Status',
  'infra.node.protocol': '(protocol {major})',
  'infra.node.certificate': 'Node certificate',
  'infra.node.duplicate.short': 'Seen twice',
  'infra.node.duplicate.title': 'This agent may be running on two servers',
  'infra.node.duplicate.body':
    'A certificate this node had already replaced was used again. Either a copy of its server is running, or the server was restored from an older image. Stop any copy, plan the revocation of this node below, and enroll the right server again. The agent with the current certificate keeps working until then.',
  'infra.node.duplicate.seen': 'Last seen',
  'infra.node.host': 'Host',
  'infra.node.host.none': 'Not reported',
  'infra.node.host.value': 'Load {load}, {memory} GiB memory used, disk {disk} % used',
  'infra.node.reported': 'Source',
  'infra.node.capabilities.title': 'Capabilities',
  'infra.node.capabilities.none': 'No capabilities reported',
  'infra.node.clusters.title': 'Clusters the agent reports',
  'infra.node.clusters.none': 'The agent reports no cluster.',
  'infra.node.clusters.local': 'Local name',
  'infra.node.clusters.unmapped': 'Not mapped to a registry cluster',
  'infra.node.clusters.running': 'Running',
  'infra.node.clusters.stopped': 'Not running',
  'infra.node.clusters.pendingRestart': 'Restart pending',
  'infra.node.jobs.title': 'Recent jobs',
  'infra.node.jobs.description':
    'Never the signed envelope, the arguments or the node’s completion. "Not known" means the store cannot know.',
  'infra.node.jobs.what': 'Job history',
  'infra.node.jobs.caption': 'Recent jobs',
  'infra.node.jobs.none': 'This node has run no job yet.',
  'infra.node.jobs.more': 'Jobs before the newest {count}',
  'infra.node.jobs.column.capability': 'Capability',
  'infra.node.jobs.column.state': 'State',
  'infra.node.jobs.column.outcome': 'Reported outcome',
  'infra.node.jobs.column.signature': 'Result signature',
  'infra.node.jobs.column.created': 'Created',
  'infra.node.jobs.column.started': 'Started',
  'infra.node.jobs.column.finished': 'Finished',
  'infra.node.jobs.column.operation': 'Operation',
  'infra.node.jobs.noResult': 'No result yet',
  'infra.node.jobs.verified': 'Verified',
  'infra.node.jobs.notVerified': 'Did not verify',
  'infra.node.jobs.notJudged': 'Not judged yet',
  'infra.node.jobs.notStarted': 'Not started',
  'infra.node.jobs.open': 'Still open',
  'infra.node.operations.title': 'Node operations',
  'infra.node.operations.description':
    'Each creates a plan you review and apply on the plan page, with a fresh confirmation.',
  'infra.node.operations.terminal': 'This node is no longer served; no operation is offered.',
  'infra.node.config.title': 'Update job keys',
  'infra.node.config.description':
    'Add staged or active job keys the node does not trust yet, or retire keys it still trusts. At most two each, by key ID.',
  'infra.node.config.add': 'Keys to add',
  'infra.node.config.retire': 'Keys to retire',
  'infra.node.config.submit': 'Plan job key update',
  'infra.node.config.empty': 'Name at least one key to add or retire.',
  'infra.node.config.invalid':
    'A key ID is lowercase letters, digits and _, starting with a letter; at most two keys each.',
  'infra.node.config.twice': 'Name each key once.',
  'infra.node.agentUpdate.button': 'Plan agent update',
  'infra.node.agentUpdate.description':
    'Takes the agent on this host to the release that came with this ExponetDB. The host checks its signature and goes back to the installed version by itself if the new one does not work. PostgreSQL keeps running.',
  'infra.node.revoke.button': 'Plan revocation',
  'infra.node.revoke.description':
    'Once applied, the gateway refuses the node and its waiting jobs are canceled. A revoked node does not come back; the host must enroll again.',
  'infra.node.decommission.button': 'Plan decommissioning',
  'infra.node.decommission.description':
    'Once applied, the node is retired for good and its waiting jobs are canceled.',

  // Certificates.
  'infra.certificates.title': 'Certificates',
  'infra.certificates.description':
    'The agent PKI, the PostgreSQL CA and the certificate expiry of each node. Never a key or a certificate itself.',
  'infra.certificates.what': 'Certificates',
  'infra.certificates.nodesTruncated': 'Nodes beyond the first 1000',
  'infra.certificates.authorities.title': 'Certificate authorities',
  'infra.certificates.authorities.none': 'The Control Store holds no certificate authority yet.',
  'infra.certificates.column.role': 'Role',
  'infra.certificates.column.subject': 'Subject',
  'infra.certificates.column.validity': 'Validity',
  'infra.certificates.column.fingerprint': 'SHA-256 fingerprint',
  'infra.certificates.column.node': 'Node certificate',
  'infra.certificates.column.server': 'PostgreSQL server certificates (agent reported)',
  'infra.certificates.role.root_ca': 'Agent root CA',
  'infra.certificates.role.issuing_ca': 'Agent issuing CA',
  'infra.certificates.role.gateway_server_ca': 'Gateway server CA',
  'infra.certificates.role.postgres_ca': 'PostgreSQL CA',
  'infra.certificates.role.other': 'Other ({role})',
  'infra.certificates.notRecorded.title': 'Authorities not recorded',
  'infra.certificates.notRecorded.item': '{role}: not initialized in the Control Store yet.',
  'infra.certificates.nodes.title': 'Node certificates',
  'infra.certificates.nodes.description':
    'Node certificates live 72 hours and renew at 48; under a day left means a missed renewal.',
  'infra.certificates.nodes.none': 'No node can connect, so no node certificate is listed.',
  'infra.certificates.server.none': 'None reported',
  'infra.certificates.notKnown.title': 'Not known to ExponetDB',
  'infra.certificates.notKnown.none': 'Nothing is listed as unknown.',
  'infra.certificates.notKnown.gateway_leaf':
    'The gateway’s TLS certificate: minted in memory for 72 hours and recorded nowhere.',
  'infra.certificates.notKnown.external_server_certificates':
    'Server certificates of external clusters: ExponetDB does not connect to them to read them.',
  'infra.certificates.notKnown.other': 'Not known: {subject}.',
} as const satisfies Readonly<Record<string, string>>
