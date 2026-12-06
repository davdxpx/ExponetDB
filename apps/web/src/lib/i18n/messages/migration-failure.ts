/**
 * Messages of a failed migration on the operation page (`src/features/changes/operation-page.tsx`,
 * MIG F-09, D-MIG-4): PostgreSQL's condition, where to read its message (never kept), and the server's next steps per migration.
 */
export const migrationFailureMessages = {
  'migrationFailure.condition': 'Condition',
  'migrationFailure.withheld':
    'PostgreSQL’s message is not kept, because it can quote row values. To read it, run the statement where you may read the data, for example as a draft in the SQL editor on a nonprod copy.',
  'migrationFailure.steps.for': 'For the migration',
  'migrationFailure.step.retry':
    'The same revision can run again once the cause is gone: a lock timeout, deadlock or serialization failure clears by itself, anything else (a missing table, say) needs what it uses to exist first. Then plan it again from the pending migrations.',
  'migrationFailure.step.retryTransient':
    'The failure is transient (a lock timeout, deadlock, serialization failure or a canceled statement): plan the same revision again from the pending migrations.',
  'migrationFailure.step.retryEnvironment':
    'The database server could not do it (out of disk, memory or connections, or a system or configuration error): once that is fixed on the server, plan the same revision again from the pending migrations.',
  'migrationFailure.step.retryLink': 'Open the pending migrations',
  'migrationFailure.step.resume':
    'It stopped part-way: plan its resume from the warning in the migration history.',
  'migrationFailure.step.resumeLink': 'Open the migration history',
  'migrationFailure.step.fixForward':
    'It is applied somewhere, so it is not revised or discarded: write a follow-up migration that depends on it.',
  'migrationFailure.step.fixForwardLink': 'Draft it in the SQL editor',
  'migrationFailure.step.revise': 'Fix its SQL in a new revision of the same migration:',
  'migrationFailure.step.discard': 'Or, if it is no longer wanted, discard it:',
} as const satisfies Readonly<Record<string, string>>
