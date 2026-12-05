/**
 * Messages of the execution settings of a migration draft (`src/features/sql/draft-panel.tsx`):
 * the role alias and search path sent as the project defaults, as the CLI sends them.
 */
export const draftExecutionMessages = {
  'sql.draft.required': '(required)',
  'sql.draft.role': 'Execution role',
  'sql.draft.role.hint':
    'The role alias of the project the migration runs as, and the PostgreSQL role it maps to. Part of the checksum, like the defaults of exponetdb.project.yaml.',
  'sql.draft.role.reading': 'Reading the execution roles of the project.',
  'sql.draft.role.none':
    'The project maps no execution role yet. Enter the alias your project file names (usually migrator); the server refuses an alias the project does not map.',
  'sql.draft.role.unread':
    'The execution roles of the project could not be read. Enter the alias your project file names (usually migrator).',
  'sql.draft.searchPath': 'Search path',
  'sql.draft.searchPath.hint': 'Schema names separated by commas, as in the project file.',
  'sql.draft.searchPath.invalid':
    'Enter one to 32 schema names separated by commas, each at most 63 bytes.',
  'sql.draft.planOn': 'Plans on',
  // UXT-2 F4: the refusal of an unqualified table name, in the main message.
  'sql.error.unqualified':
    'Write the schema of every table: {name} has none. For example public.{name}, or pg_catalog.{name} for a system view.',
} as const satisfies Readonly<Record<string, string>>
