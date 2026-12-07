/**
 * Messages of the enrollment token list (`src/features/infrastructure/enrollment.tsx`):
 * the outcome of each applied enrollment, so "Reveal token" is offered only
 * when the operation created a token that can still be revealed (UXT-2 F2).
 */
export const nodeEnrollmentMessages = {
  'nodeEnrollment.outcome.reading': 'Reading the outcome of this enrollment.',
  'nodeEnrollment.outcome.readFailed':
    'Could not read the outcome of this enrollment, so the token is not offered: {reason}',
  'nodeEnrollment.outcome.retry': 'Read again',
  'nodeEnrollment.outcome.running':
    'The enrollment is still at work ({state}). Its token can be revealed once it succeeded.',
  'nodeEnrollment.outcome.failed':
    'The enrollment ended {state} and created no token to reveal. Plan the enrollment again once the cause is fixed.',
  'nodeEnrollment.outcome.code': 'Error code',
  'nodeEnrollment.outcome.unknownCode': 'The operation names no error code.',
  'nodeEnrollment.outcome.closed':
    'The 30 minutes to reveal this token have passed. Plan the enrollment again.',
  'nodeEnrollment.outcome.operation': 'Operation',
} as const satisfies Readonly<Record<string, string>>
