/** Messages of the lint findings of a migration plan (`src/features/plans/plan-lint.tsx`, UXT-1 F-02). */
export const planLintMessages = {
  'planLint.title': 'Lint findings',
  'planLint.none': 'The lint found nothing in these migrations.',
  'planLint.count': '{count} findings, {blocking} of them block this plan.',
  'planLint.blocks': 'Blocks the plan',
  'planLint.doesNotBlock': 'Does not block',
  'planLint.level.error': 'Error',
  'planLint.level.warn': 'Warning',
  'planLint.level.info': 'Info',
  'planLint.rule': 'Lint rule',
  'planLint.migration': 'Migration',
  // MIG F-02: the finding shape of every plan (staging included).
  'planLint.productionCount': '{count} more will block the production plan of these migrations.',
  'planLint.willBlockProduction': 'Will block production',
  'planLint.escalatedFrom': '(raised from {level} for this tier)',
  'planLint.code': 'Lint code',
  'planLint.statement': 'Statement {index}',
  'planLint.lineOnly': 'Line {line}',
  'planLint.lineColumn': 'Line {line}, column {column}',
  'planLint.message': 'Finding',
  'planLint.remediation': 'What to do:',
} as const satisfies Readonly<Record<string, string>>
