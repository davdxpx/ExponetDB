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
  'planLint.line': ', line {line}',
  'planLint.message': 'Finding',
  'planLint.remediation': 'What to do:',
} as const satisfies Readonly<Record<string, string>>
