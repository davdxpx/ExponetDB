import { describe, expect, it } from 'vitest'
import { statementFailure } from '../src/views.ts'

/** Maturation F-09: a failed migration statement explained on the operation view. */
describe('statementFailure', () => {
  it('names the condition, keeps the stored nonprod message and offers revise first', () => {
    expect(
      statementFailure(
        {
          failure: {
            condition: 'undefined_table',
            message: 'relation "public.refunds" does not exist',
          },
        },
        'not_applied',
        'MIGRATION_EXECUTION_FAILED',
        '42P01',
      ),
    ).toEqual({
      condition: 'undefined_table',
      serverMessage: 'relation "public.refunds" does not exist',
      nextSteps: ['revise', 'discard', 'retry'],
    })
  })

  it('shows no message for production (none is stored), and still names the condition', () => {
    expect(
      statementFailure(
        { failure: { condition: 'invalid_text_representation', messageWithheld: true } },
        'not_applied',
        'MIGRATION_EXECUTION_FAILED',
        '22P02',
      ),
    ).toEqual({
      condition: 'invalid_text_representation',
      nextSteps: ['revise', 'discard', 'retry'],
    })
  })

  it('explains rows written before the change from their SQLSTATE alone', () => {
    expect(statementFailure(null, 'not_applied', 'MIGRATION_EXECUTION_FAILED', '42P07')).toEqual({
      condition: 'duplicate_table',
      nextSteps: ['revise', 'discard', 'retry'],
    })
  })

  it('offers a retry first for a lock timeout or a serialization failure', () => {
    expect(
      statementFailure(null, 'not_applied', 'MIGRATION_LOCK_TIMEOUT', '55P03')?.nextSteps[0],
    ).toBe('retry')
    expect(
      statementFailure(null, 'not_applied', 'MIGRATION_EXECUTION_FAILED', '40P01')?.nextSteps[0],
    ).toBe('retry')
  })

  it('offers only a resume when statements took effect', () => {
    expect(
      statementFailure(null, 'partially_applied', 'MIGRATION_EXECUTION_FAILED', '23505')?.nextSteps,
    ).toEqual(['resume'])
  })

  it('stays out of guard, gate and verification failures', () => {
    expect(
      statementFailure({ guard: 'current_user' }, 'not_applied', 'VERIFICATION_FAILED', null),
    ).toBeUndefined()
    expect(statementFailure(null, 'not_applied', 'PLAN_STALE', null)).toBeUndefined()
    expect(
      statementFailure({ guard: 'search_path' }, 'not_applied', 'MIGRATION_EXECUTION_FAILED', null),
    ).toBeUndefined()
  })

  it('bounds stored text, appends the hint and ignores malformed members', () => {
    const f = statementFailure(
      { failure: { message: 'x'.repeat(500), hint: 42 } },
      'not_applied',
      'MIGRATION_EXECUTION_FAILED',
      null,
    )
    expect(f?.serverMessage?.length).toBe(200)
    expect(
      statementFailure(
        { failure: { message: 'column "nme" does not exist', hint: 'Perhaps you meant "name".' } },
        'not_applied',
        'MIGRATION_EXECUTION_FAILED',
        '42703',
      )?.serverMessage,
    ).toBe('column "nme" does not exist Hint: Perhaps you meant "name".')
  })
})
