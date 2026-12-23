import { describe, expect, it } from 'vitest'
import { endedPiecesAdvice, PIECES_ENDED_BY } from '../src/operation-advice.ts'

describe('the end of a data change in pieces before its last piece', () => {
  it.each([...PIECES_ENDED_BY, 'other'] as const)(
    'never says of a run with finished pieces that nothing was applied: %s',
    (why) => {
      const { message, remediation } = endedPiecesAdvice({
        why,
        code: 'GRANT_REVOKED',
        partial: true,
      })
      expect(`${message} ${remediation}`).not.toMatch(/nothing was (applied|changed)/i)
      expect(remediation).toContain('migration_resume_plan')
    },
  )

  it('says that a run at its largest number of pieces is only to be resumed', () => {
    expect(
      endedPiecesAdvice({ why: 'too_many', code: 'MIGRATION_EXECUTION_FAILED', partial: true }),
    ).toMatchObject({
      message: expect.stringContaining('Nothing is wrong with the change'),
      reason: 'too_many_pieces',
    })
  })

  it('says that only the record is missing when the schema was changed', () => {
    const { message } = endedPiecesAdvice({
      why: 'schema_changed',
      code: 'PLAN_STALE',
      partial: true,
    })
    expect(message).toMatch(/Every row is done.*not recorded as applied/)
  })
})
