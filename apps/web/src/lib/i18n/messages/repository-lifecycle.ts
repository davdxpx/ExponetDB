/**
 * Messages of a backup repository's lifecycle (`src/features/wave9/repository-lifecycle.tsx`,
 * ADR-0036): allow runs, attest an offline key copy, retire, and the retired filter.
 */
export const repositoryLifecycleMessages = {
  'wave9.repositoryLifecycle.column': 'Manage',
  'wave9.repositoryLifecycle.plan': 'Create plan',
  'wave9.repositoryLifecycle.filter': 'Repositories shown',
  'wave9.repositoryLifecycle.filter.live': 'In use',
  'wave9.repositoryLifecycle.filter.all': 'All, including {count} retired',
  'wave9.repositoryLifecycle.noneLive':
    'Every repository of this cluster is retired ({count}). Show all to see their records.',
  'wave9.repositoryLifecycle.retiredAt': 'Retired',
  'wave9.repositoryLifecycle.retiredNote': 'Retired. The record is kept as history.',
  'wave9.repositoryLifecycle.acknowledge.missing': 'Confirm each statement to create the plan.',
  'wave9.repositoryLifecycle.allowRuns': 'Allow runs',
  'wave9.repositoryLifecycle.allowRuns.title': 'Allow ExponetDB to start runs',
  'wave9.repositoryLifecycle.allowRuns.body':
    'ExponetDB may then start incremental backups and verifications in this repository with the host configuration. The plan opens for review; nothing changes until it is applied.',
  'wave9.repositoryLifecycle.allowRuns.acknowledge':
    'The host configuration, schedules, keys and retention stay as they are; ExponetDB changes none of them.',
  'wave9.repositoryLifecycle.allowRuns.owned':
    'Full ownership, where ExponetDB writes configuration and schedules, is not available yet.',
  'wave9.repositoryLifecycle.attest': 'Attest offline key',
  'wave9.repositoryLifecycle.attest.again': 'Attest offline key again',
  'wave9.repositoryLifecycle.attest.title': 'Attest an offline key copy',
  'wave9.repositoryLifecycle.attest.body':
    'State that an offline copy of this repository’s key exists. It is an attestation, not a proof: no key is read. The plan opens for review.',
  'wave9.repositoryLifecycle.attest.statement':
    'Where the copy is kept and when you last checked it',
  'wave9.repositoryLifecycle.attest.hint':
    'Kept for good in the plan and the audit. Never enter the key or its passphrase.',
  'wave9.repositoryLifecycle.attest.empty': 'Write where the offline copy is kept.',
  'wave9.repositoryLifecycle.attest.long': 'The statement has at most 500 characters.',
  'wave9.repositoryLifecycle.attest.keyLike':
    'This looks like a key or a passphrase. State where the copy is kept, never the key.',
  'wave9.handCheck': 'Record a check',
  'wave9.handCheck.title': 'Record a check you made by hand',
  'wave9.handCheck.body':
    'ExponetDB reads no key and deletes nothing to try it. Record what you checked and saw, also when it failed. The plan opens for review.',
  'wave9.handCheck.subject': 'What you checked',
  'wave9.handCheck.lock': 'Deletion lock',
  'wave9.handCheck.lock.how':
    'With the storage credential of the server: delete a protected backup file, then overwrite it. The provider must refuse both, and still accept a new backup.info. The credential must not be able to change the lock. A lock is checked again within a year.',
  'wave9.handCheck.lock.passed': 'Both were refused, and the credential cannot change the lock',
  'wave9.handCheck.lock.failed': 'A file could be deleted or overwritten, or the lock changed',
  'wave9.handCheck.subkeys': 'Encryption sub-keys',
  'wave9.handCheck.subkeys.how':
    'Run the check published with pgBackRest 2.59.3 on the server. An update alone does not replace a weak sub-key.',
  'wave9.handCheck.subkeys.passed': 'No weak sub-key',
  'wave9.handCheck.subkeys.failed': 'A sub-key is weak, or the check was not possible',
  'wave9.handCheck.outcome': 'Result',
  'wave9.handCheck.outcome.choose': 'Choose',
  'wave9.handCheck.outcome.missing': 'Choose the result.',
  'wave9.handCheck.at': 'When you checked (your local time)',
  'wave9.handCheck.at.missing': 'Give the time of the check, not a later one.',
  'wave9.handCheck.observed': 'What you did and saw',
  'wave9.handCheck.observed.hint':
    'Kept for good and shown to everybody who may read the backups. Name no bucket or address, and never a key.',
  'wave9.handCheck.observed.missing': 'Write what you did and saw.',
  'wave9.handCheck.passed': 'Check passed',
  'wave9.handCheck.failed': 'Check failed',
  'wave9.handCheck.by': 'Recorded by',
  'wave9.repositoryLifecycle.retire': 'Retire',
  'wave9.repositoryLifecycle.retire.title': 'Retire the repository record',
  'wave9.repositoryLifecycle.retire.body':
    'The record leaves ExponetDB for good, with its catalog, runs and drills kept as history. The plan opens for review; open runs or restores block it.',
  'wave9.repositoryLifecycle.retire.storageKept':
    'Nothing in the bucket or on the host is deleted.',
  'wave9.repositoryLifecycle.retire.unprotected':
    'ExponetDB no longer counts this repository as protection for the cluster.',
  'wave9.repositoryLifecycle.retire.reason': 'Reason (optional)',
  'wave9.repositoryLifecycle.retire.long': 'The reason has at most 500 characters.',
} as const satisfies Readonly<Record<string, string>>
