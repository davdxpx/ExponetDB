import { describe, expect, it } from 'vitest'
import { withStatementFailure } from '../src/kind.ts'
import { conditionOf } from '../src/sqlstate.ts'

/** Maturation F-09 with review REV-MIG P1-2: only the condition name is kept, on every tier. */
describe('withStatementFailure', () => {
  it('keeps the condition name only', () => {
    expect(withStatementFailure(null, { sqlstate: '22P02' })).toEqual({
      failure: { condition: 'invalid_text_representation' },
    })
  })

  it('keeps an existing gate document and adds nothing without a known code', () => {
    expect(withStatementFailure({ guard: 'x' }, { sqlstate: null })).toEqual({ guard: 'x' })
    expect(withStatementFailure(null, { sqlstate: 'ZZ999' })).toBeNull()
  })
})

describe('conditionOf', () => {
  it('names known codes and falls back to the class', () => {
    expect(conditionOf('42P01')).toBe('undefined_table')
    expect(conditionOf('23505')).toBe('unique_violation')
    expect(conditionOf('42P99')).toBe('syntax_error_or_access_rule_violation')
    expect(conditionOf('ZZ999')).toBeNull()
    expect(conditionOf(null)).toBeNull()
    expect(conditionOf('bad')).toBeNull()
  })
})
