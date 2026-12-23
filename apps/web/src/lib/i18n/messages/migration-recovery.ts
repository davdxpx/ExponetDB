/**
 * Messages of the migration centre's recovery actions (`src/features/migrations/recovery.tsx`):
 * verify again, rollback, resume, ledger reconciliation, import analysis and revision purge.
 */
export const migrationRecoveryMessages = {
  'migrationRecovery.notPermitted': 'Needs the permission {permission}.',
  'migrationRecovery.plan': 'Create plan',
  'migrationRecovery.actions': 'Actions',
  'migrationRecovery.actions.label': 'Actions for {migration}',
  'migrationRecovery.verify': 'Verify again',
  'migrationRecovery.verify.title': 'Run the verification again',
  'migrationRecovery.verify.body':
    'Runs verify.sql of this migration on the target as an operation; up.sql never runs. The operation page shows the outcome.',
  'migrationRecovery.verify.submit': 'Start verification',
  'migrationRecovery.rollback': 'Plan rollback',
  'migrationRecovery.rollback.checking': 'Checking whether the applied revision has a down.sql.',
  'migrationRecovery.rollback.noDown':
    'The applied revision has no down.sql. Undo it with a new, forward migration.',
  'migrationRecovery.rollback.unknown':
    'Whether this revision has a down.sql could not be read. Open View SQL to check.',
  'migrationRecovery.actions.notPermitted':
    'Verifying again needs the permission migrations.apply; planning a rollback needs migrations.plan. You hold neither.',
  'migrationRecovery.rowFailure': 'The action on {migration} was refused',
  'migrationRecovery.resume': 'Plan resume of {migration}',
  'migrationRecovery.resume.title': 'Plan resuming the migration',
  'migrationRecovery.resume.body':
    'The non-transactional migration stopped part-way. The plan continues from its recorded progress; its review page shows what runs.',
  'migrationRecovery.resume.cleanup':
    'Clean up what the failed statement left behind (an invalid concurrent index) before continuing.',
  'migrationRecovery.giveUp': 'Give up {migration}',
  'migrationRecovery.giveUp.title': 'Plan giving the migration up',
  'migrationRecovery.giveUp.body':
    'For a migration that shall not be completed. It stays not applied and the target takes migrations again.',
  'migrationRecovery.giveUp.stays':
    'What its finished statements changed stays; nothing is undone.',
  'migrationRecovery.giveUp.dropped':
    'Only an invalid index that the stopped statement left is dropped.',
  'migrationRecovery.giveUp.keep':
    'Leave that index where it is, for example when it cannot be dropped now. Drop it with your next migration: until then the verification of every migration fails.',
  'migrationRecovery.giveUp.next':
    'The plan names both before anything happens. Afterwards the same migration can be planned again; if it is applied nowhere else, it can also be revised or discarded.',
  'migrationRecovery.reconcile': 'Plan ledger reconciliation',
  'migrationRecovery.reconcile.title': 'Plan a ledger reconciliation',
  'migrationRecovery.reconcile.body':
    'The Control Store’s mirror differs from the ledger in the target. No row is deleted anywhere; the plan opens for review.',
  'migrationRecovery.reconcile.adopt.hint':
    'The plan adopts the target’s ledger: the mirror takes what the target records, which is the truth of what was applied.',
  'migrationRecovery.reconcile.flag.unavailable':
    'Flagging the ledger as untrusted instead is not available yet (open decision OD-59).',
  'migrationRecovery.reconcile.note': 'Note',
  'migrationRecovery.reconcile.note.empty': 'Write a note explaining the decision.',
  'migrationRecovery.reconcile.note.long': 'The text has at most 1,000 characters.',
  'migrationRecovery.import': 'Plan an import analysis',
  'migrationRecovery.import.intro':
    'Start by analyzing the target’s legacy migration files: they are replayed on an empty nonprod target of this project and compared with this one, which is only read.',
  'migrationRecovery.import.title': 'Plan a legacy import analysis',
  'migrationRecovery.import.body':
    'The files are read in your browser and sent in the order of their names. The plan opens for review; the analysis runs when it is applied and creates an import report.',
  'migrationRecovery.import.scratch': 'Scratch target',
  'migrationRecovery.import.scratch.empty': 'No nonprod target of this project',
  'migrationRecovery.import.scratch.none': 'Choose an empty nonprod target of this project.',
  'migrationRecovery.import.scratch.hint':
    'It must be registered and empty; the analysis consumes it.',
  'migrationRecovery.import.scratch.unread':
    'The targets of this project could not be read, so no scratch target can be chosen.',
  'migrationRecovery.import.baseline': 'Baseline name',
  'migrationRecovery.import.baseline.hint':
    'Lowercase letters, digits and hyphens. New bundles depend on baseline:<name>.',
  'migrationRecovery.import.baseline.invalid':
    'Name the baseline with lowercase letters, digits and hyphens (at most 64).',
  'migrationRecovery.import.files': 'Legacy SQL files',
  'migrationRecovery.import.files.hint': 'Choose the .sql files of the legacy history.',
  'migrationRecovery.import.files.chosen': '{count} files, from {first} to {last}.',
  'migrationRecovery.import.files.reading': 'The files are still being read.',
  'migrationRecovery.import.files.unreadable':
    'A file could not be read as UTF-8 text. Save the legacy files as UTF-8 and choose them again.',
  'migrationRecovery.import.scratch.noneExists':
    'An analysis needs an empty nonprod target of this project to replay on, and there is none. Register one first.',
  'migrationRecovery.import.files.none': 'Choose at least one legacy .sql file.',
  'migrationRecovery.import.files.name':
    'Every file name must end in .sql and use letters, digits, dots, hyphens and underscores.',
  'migrationRecovery.import.files.tooMany': 'At most 1,000 files can be analyzed at once.',
  'migrationRecovery.import.files.tooLarge':
    'The files are too large: at most 4 MiB each and 8 MiB in all.',
  'migrationRecovery.import.ledgers': 'Legacy ledgers to read (evidence only)',
  'migrationRecovery.purge.heading': 'Bundle revisions of the whole project',
  'migrationRecovery.purge.description':
    'Revisions of this project’s bundles that no plan references and that are older than 90 days can be purged from the bundle store. This affects every environment of the project, not only this target.',
  'migrationRecovery.purge': 'Purge unused revisions',
  'migrationRecovery.purge.title': 'Plan purging unused bundle revisions',
  'migrationRecovery.purge.body':
    'The plan lists the revisions it would delete. Applying it needs a fresh confirmation of your identity; the database refuses any other revision.',
  'migrationRecovery.purge.reason': 'Reason',
  'migrationRecovery.purge.reason.empty': 'Write why the revisions are purged.',
} as const satisfies Readonly<Record<string, string>>
