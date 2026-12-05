/**
 * Messages of a failed migration on the operation page (`src/features/changes/operation-page.tsx`,
 * MIG F-09): PostgreSQL's condition, its message on nonprod targets as untrusted text, the note
 * that production withholds it, and the server's next steps per migration.
 */
export const migrationFailureMessages = {
  'migrationFailure.condition': 'Condition',
  'migrationFailure.serverMessage': 'PostgreSQL said',
  'migrationFailure.withheld':
    'PostgreSQL’s message is withheld on production because it can quote row values. Reproduce the failure on staging to read it.',
  'migrationFailure.steps.for': 'For the migration',
  'migrationFailure.step.retry':
    'The failure is transient (a lock timeout, deadlock or serialization failure): plan the same revision again from the pending migrations.',
  'migrationFailure.step.retryLink': 'Open the pending migrations',
  'migrationFailure.step.resume':
    'It stopped part-way: plan its resume from the warning in the migration history.',
  'migrationFailure.step.resumeLink': 'Open the migration history',
  'migrationFailure.step.revise': 'Fix its SQL in a new revision of the same migration:',
  'migrationFailure.step.discard': 'Or, if it is no longer wanted, discard it:',
} as const satisfies Readonly<Record<string, string>>
