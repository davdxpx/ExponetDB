/**
 * Messages of discarding a pending migration bundle (`src/features/migrations/discard.tsx`,
 * MIG D-MIG-3): an append-only, audited record that takes the bundle out of the pending list.
 */
export const bundleDiscardMessages = {
  'bundleDiscard.button': 'Discard',
  'bundleDiscard.title': 'Discard this migration',
  'bundleDiscard.description':
    'The migration leaves the pending list of every environment and its revision cannot be planned again. Nothing runs on a database and no applied history changes; a new revision of the same migration brings it back.',
  'bundleDiscard.reason': 'Reason (optional)',
  'bundleDiscard.reason.hint': 'Recorded in the audit log under your account.',
  'bundleDiscard.reason.long': 'The reason is longer than {max} characters.',
  'bundleDiscard.submit': 'Discard migration',
  'bundleDiscard.done': 'Discarded revision {revision} of {name}.',
  'bundleDiscard.unchanged': '{name} was discarded already; nothing changed.',
  'bundleDiscard.list.title': 'Discarded migrations',
  'bundleDiscard.list.description':
    'Taken out of the pending list. A new revision of the same migration brings one back.',
  'bundleDiscard.list.revision': 'Revision {revision}',
  'bundleDiscard.list.when': 'Discarded',
} as const satisfies Readonly<Record<string, string>>
