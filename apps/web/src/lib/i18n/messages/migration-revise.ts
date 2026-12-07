/**
 * Messages of "Revise" (`src/features/migrations/revise.tsx`, UXT-1 F-10, F-13): a new revision
 * of the same migration, planned on this target.
 */
export const migrationReviseMessages = {
  'migrationRevise.button': 'Revise',
  'migrationRevise.button.label': 'Revise migration {migration}',
  'migrationRevise.title': 'Revise this migration',
  'migrationRevise.name': 'Migration name',
  'migrationRevise.intro':
    'To fix a migration that failed or that a gate refused, plan a new revision of it: the same id, name and manifest, with corrected SQL. Do not create a new migration for the same change. Nothing runs until the plan is applied.',
  'migrationRevise.files': 'Files of the newest revision',
  'migrationRevise.noRevision': 'The bundle store holds no revision of this migration.',
  'migrationRevise.noManifest':
    'The newest revision has no migration.yaml in the bundle store, so it cannot be revised here.',
  'migrationRevise.revision': 'Revision {current} is stored. The plan stores revision {next}.',
  'migrationRevise.unchanged': 'Change up.sql or verify.sql to make a new revision.',
  'migrationRevise.upEmpty': 'The up.sql file cannot be empty.',
  'migrationRevise.rollbackIncomplete':
    'The rollback needs its statements and what it does to data, or leave it out.',
  'migrationRevise.roleMissing': 'Choose or enter the execution role alias.',
  'migrationRevise.roleHint':
    'The execution role and search path the revision is planned with, as in the project file.',
  'migrationRevise.plan': 'Plan revision on {environment}',
  'migrationRevise.ready': 'The plan opens for review; the server checks the revision again.',
  'migrationRevise.verify.button': 'Correct verify.sql',
  'migrationRevise.verify.button.label': 'Correct the verify.sql of migration {migration}',
  'migrationRevise.verify.title': 'Correct the checks of this migration',
  'migrationRevise.verify.intro':
    'The change is applied; only its checks failed. If verify.sql is wrong, store a verify revision: the same id and up.sql with a corrected verify.sql (and, if you like, a rollback script). Then run "Verify again" on this migration in the migration history. If the change itself is wrong, write a follow-up migration instead.',
  'migrationRevise.verify.upFixed': 'The applied up.sql stays as it is.',
  'migrationRevise.verify.unchanged':
    'Change verify.sql or the rollback to store a verify revision.',
  'migrationRevise.verify.executionReading':
    'Reading the execution the migration was applied with.',
  'migrationRevise.verify.executionUnknown':
    'The plan that applied this migration does not name its execution role alias and search path unambiguously, so a verify revision cannot be stored here; store it with the CLI and the project file.',
  'migrationRevise.verify.executionNote':
    'As the plan that applied the migration ran it. A verify revision keeps them, so its apply checksum stays the applied one.',
  'migrationRevise.verify.store': 'Store the verify revision',
  'migrationRevise.verify.ready': 'Nothing runs: the revision is stored and checked by the server.',
  'migrationRevise.verify.sameContent':
    'The bundle store already holds exactly these files (revision {revision}): nothing new was stored. "Verify again" checks with that revision.',
  'migrationRevise.verify.otherStatus':
    'The bundle store answered "{status}" for revision {revision}, not a verify revision. Open the migration history before you verify again.',
  'migrationRevise.verify.stored':
    'Stored as revision {revision}. Run "Verify again" on this migration in the migration history to check with it.',
} as const satisfies Readonly<Record<string, string>>
