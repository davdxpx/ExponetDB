import { describe, expect, it } from 'vitest'
import { statementFailure } from '../src/views.ts'

/**
 * Maturation F-09 with review REV-MIG P1-2 and P3-2: a failed migration statement explained on
 * the operation view by value-free facts only, and the ways forward that can succeed.
 */
describe('statementFailure', () => {
  it('names the condition and offers revise first while the text may still change', () => {
    expect(statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '42P01', false)).toEqual({
      condition: 'undefined_table',
      nextSteps: ['revise', 'discard', 'retry'],
    })
  })

  it('offers a fix forward, never revise or discard, on production or once applied anywhere', () => {
    expect(statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '22P02', true)).toEqual({
      condition: 'invalid_text_representation',
      nextSteps: ['fix_forward', 'retry'],
    })
    expect(
      statementFailure('not_applied', 'MIGRATION_LOCK_TIMEOUT', '55P03', true)?.nextSteps,
    ).toEqual(['retry', 'fix_forward'])
  })

  it('offers a retry first for a lock timeout or a serialization failure', () => {
    expect(
      statementFailure('not_applied', 'MIGRATION_LOCK_TIMEOUT', '55P03', false)?.nextSteps[0],
    ).toBe('retry')
    expect(
      statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '40P01', false)?.nextSteps[0],
    ).toBe('retry')
  })

  it('offers only a resume when statements took effect', () => {
    expect(
      statementFailure('partially_applied', 'MIGRATION_EXECUTION_FAILED', '23505', false)
        ?.nextSteps,
    ).toEqual(['resume'])
  })

  it('stays out of guard, gate and verification failures', () => {
    expect(statementFailure('not_applied', 'VERIFICATION_FAILED', null, false)).toBeUndefined()
    expect(statementFailure('not_applied', 'PLAN_STALE', null, false)).toBeUndefined()
  })

  it('has no field for message text at all', () => {
    const f = statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', 'P0001', false)
    expect(Object.keys(f ?? {}).sort()).toEqual(['condition', 'nextSteps'])
  })
})
