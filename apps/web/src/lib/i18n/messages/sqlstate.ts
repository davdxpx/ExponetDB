/**
 * Messages of SQLSTATE meanings (`src/features/plans/sqlstate.ts`), worded after the condition
 * names and class titles of the PostgreSQL documentation (appendix A), and the next step of a
 * migration that failed on the target (UXT-1 F-09).
 */
export const sqlstateMessages = {
  'sqlstate.code.42P01': 'A table or view the statement names does not exist (undefined table).',
  'sqlstate.code.42703': 'A column the statement names does not exist (undefined column).',
  'sqlstate.code.42P07': 'The table or relation already exists (duplicate table).',
  'sqlstate.code.42701': 'The column already exists (duplicate column).',
  'sqlstate.code.42710': 'The object already exists (duplicate object).',
  'sqlstate.code.42883':
    'No function or operator matches the given names and types (undefined function).',
  'sqlstate.code.42601': 'The statement is not valid SQL (syntax error).',
  'sqlstate.code.42501':
    'The execution role lacks a privilege the statement needs (insufficient privilege).',
  'sqlstate.code.42704': 'An object the statement names does not exist (undefined object).',
  'sqlstate.code.23505': 'A row would duplicate a unique key (unique violation).',
  'sqlstate.code.23502': 'A row would have a NULL in a NOT NULL column (not null violation).',
  'sqlstate.code.23503': 'A row would break a foreign key (foreign key violation).',
  'sqlstate.code.23514': 'A row would break a check constraint (check violation).',
  'sqlstate.code.55P03': 'A lock could not be taken in time (lock not available).',
  'sqlstate.code.57014': 'The statement was canceled, usually by its timeout (query canceled).',
  'sqlstate.code.40P01': 'Two transactions waited for each other (deadlock detected).',
  'sqlstate.code.25001':
    'The statement cannot run inside a transaction block (active SQL transaction).',
  'sqlstate.code.22P02': 'A value has the wrong form for its type (invalid text representation).',
  'sqlstate.class.08': 'Connection exception.',
  'sqlstate.class.0A': 'Feature not supported.',
  'sqlstate.class.22': 'Data exception: a value does not fit its type or range.',
  'sqlstate.class.23': 'Integrity constraint violation.',
  'sqlstate.class.25': 'Invalid transaction state.',
  'sqlstate.class.28': 'Invalid authorization specification.',
  'sqlstate.class.40': 'Transaction rollback.',
  'sqlstate.class.42': 'Syntax error or access rule violation.',
  'sqlstate.class.53': 'Insufficient resources.',
  'sqlstate.class.54': 'Program limit exceeded.',
  'sqlstate.class.55': 'Object not in prerequisite state.',
  'sqlstate.class.57': 'Operator intervention: the statement was canceled or the server shut down.',
  'sqlstate.class.58': 'System error outside PostgreSQL.',
  'sqlstate.class.XX': 'Internal error of PostgreSQL.',
  'sqlstate.next.title': 'What to do next',
  'sqlstate.next.notApplied':
    'The failed migration did not change the target. Fix its SQL with a new revision of the same migration ("Revise" in the pending list), or withdraw the plan if the change is no longer wanted.',
  'sqlstate.next.revise': 'Open the pending migrations of this target',
  'sqlstate.next.partial':
    'The migration stopped part-way. Plan its resume, or giving it up, from the warning in the migration history of this target.',
  'sqlstate.next.history': 'Open the migration history of this target',
} as const satisfies Readonly<Record<string, string>>
