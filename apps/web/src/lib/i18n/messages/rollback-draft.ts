/**
 * Messages of the optional `down.sql` of a SQL draft and of "Revise" (`features/sql/rollback-fields.tsx`,
 * UXT-1 round 2 N-04), worded after failure-and-recovery.md §3.
 */
export const rollbackDraftMessages = {
  'rollbackDraft.include': 'Include a rollback script (down.sql)',
  'rollbackDraft.intro':
    'Optional. down.sql never runs by itself: not when the apply fails, not afterwards. Running it is its own rollback plan, with approval on production. A follow-up migration is the preferred fix; a rollback is the second choice.',
  'rollbackDraft.label': 'Rollback script (down.sql)',
  'rollbackDraft.empty': 'Write the statements that undo this change, or leave the rollback out.',
  'rollbackDraft.safety': 'What the rollback does to data (required)',
  'rollbackDraft.safety.safe':
    'Safe: it undoes the structure and loses no data written since apply.',
  'rollbackDraft.safety.lossy':
    'Lossy: it undoes the structure but discards data written since apply.',
  'rollbackDraft.safety.unsafe':
    'Unsafe: it cannot restore the previous state (data already changed or dropped).',
  'rollbackDraft.safetyNote':
    'The plan shows the lower of what you declare and what the analysis of down.sql finds. A lossy or unsafe rollback is a critical plan.',
  'rollbackDraft.notes': 'Notes for the approver (optional)',
  'rollbackDraft.notesHint': 'Say what is lost or cannot come back.',
} as const satisfies Readonly<Record<string, string>>
