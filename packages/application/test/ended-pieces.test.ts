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

  it('says that nothing is broken when somebody else held what it needed', () => {
    const { message, remediation } = endedPiecesAdvice({
      why: 'other',
      code: 'MIGRATION_LOCK_TIMEOUT',
      partial: true,
    })
    expect(message).toMatch(/ended between two pieces\. Nothing is broken\.$/)
    expect(remediation).toMatch(/^The finished pieces stay.*Plan a resume/)
  })

  it('does not send to a resume what cannot be resumed', () => {
    const told = (why: 'other' | 'schema_changed', code: string, partial: boolean) =>
      endedPiecesAdvice({ why, code, partial }).remediation
    expect(told('other', 'MIGRATION_STATEMENT_FORBIDDEN', true)).toMatch(
      /cannot be resumed.*giveUp/,
    )
    expect(told('schema_changed', 'PLAN_STALE', false)).toMatch(/plan the migration again/)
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
