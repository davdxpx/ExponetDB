/**
 * Messages of the prerequisites of backups on a cluster
 * (`src/features/wave9/backup-prerequisites.tsx`, UXT-2 F3): what must be in
 * place before a backup or restore can be planned, read from the registry
 * and the node list, with the step that exists for each and what the Web App
 * cannot do yet.
 */
export const backupPrerequisitesMessages = {
  'backupPrereq.title': 'Before a backup can run',
  'backupPrereq.description':
    'A backup or restore is planned only when every step below is in place. Each line is read now from the registry and the node list.',
  'backupPrereq.reading': 'Reading.',
  'backupPrereq.state.met': 'In place',
  'backupPrereq.state.missing': 'Missing',
  'backupPrereq.state.unknown': 'Not known',
  'backupPrereq.node.title': 'A node agent on the cluster’s server',
  'backupPrereq.node.met': 'A node agent serves this server (state "{state}"):',
  'backupPrereq.node.missing':
    'No active node agent is enrolled on this server. Enroll one from the server’s page.',
  'backupPrereq.node.notServing':
    'The node agent on this server is in the state "{state}", so it cannot run a backup now:',
  'backupPrereq.node.noServer':
    'The cluster names no server, so no node agent can serve it. Its registration needs a server.',
  'backupPrereq.node.unknown': 'The node list could not be read: {reason}',
  'backupPrereq.node.truncated':
    'The node list is longer than one read returns, so whether a node serves this server is not known here.',
  'backupPrereq.node.link': 'Server',
  'backupPrereq.capability.title': 'The node offers the backup capabilities',
  'backupPrereq.capability.met': 'The node offers {list}.',
  'backupPrereq.capability.missing':
    'The node does not offer {list}. The agent on the host needs a version or configuration that provides them.',
  'backupPrereq.capability.waiting': 'Known once a node serves this server.',
  'backupPrereq.repository.title': 'A repository that allows backup runs',
  'backupPrereq.repository.met': '{count} repository allows ExponetDB to start runs.',
  'backupPrereq.repository.metMany': '{count} repositories allow ExponetDB to start runs.',
  'backupPrereq.repository.observedOnly':
    'A repository is adopted for observing only. Use "Allow runs" on it under "Backup repositories" below.',
  'backupPrereq.repository.missing':
    'No repository is in use. Adopt one under "Backup repositories" below, then allow runs on it.',
  'backupPrereq.repository.unknown': 'The repositories could not be read: {reason}',
  'backupPrereq.restore.title': 'A repository to restore from',
  'backupPrereq.restore.met': '{count} repository is observed; drills and restores come from it.',
  'backupPrereq.restore.metMany':
    '{count} repositories are observed; drills and restores come from them.',
  'backupPrereq.restore.missing':
    'No repository is observed. Adopt one under "Backup repositories" below.',
  'backupPrereq.activation.title': 'Backup execution switched on for this tier',
  'backupPrereq.activation.unknown':
    'The Web App cannot read this server setting (EXPONETDB_BACKUP_EXECUTION). Until the operator switches it on, a plan is refused with FEATURE_NOT_ACTIVATED.',
  'backupPrereq.notYet.title': 'Not possible in the Web App yet',
  'backupPrereq.notYet.create':
    'Creating a repository: "Adopt a repository" only takes over one the backup engine already set up on the host.',
  'backupPrereq.notYet.install':
    'Installing the agent or the backup engine on a host: that happens on the host, by the runbook.',
  'backupPrereq.global.title': 'How a cluster gets backups',
  'backupPrereq.global.node':
    'Enroll a node agent on the cluster’s server, from the server’s page:',
  'backupPrereq.global.servers': 'Servers',
  'backupPrereq.global.repository':
    'Adopt the backup repository the engine set up on the host, on the Backups page of a database on the cluster.',
  'backupPrereq.global.check':
    'That page lists each prerequisite of its cluster as in place, missing or not known.',
} as const satisfies Readonly<Record<string, string>>
