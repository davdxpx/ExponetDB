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
