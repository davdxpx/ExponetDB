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
} as const satisfies Readonly<Record<string, string>>
