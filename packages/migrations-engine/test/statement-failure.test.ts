import { describe, expect, it } from 'vitest'
import { withStatementFailure } from '../src/kind.ts'
import { conditionOf } from '../src/sqlstate.ts'

/** Maturation F-09: what the engine keeps of a failed statement, by tier. */
describe('withStatementFailure', () => {
  const server = {
    message: 'invalid input syntax for type integer: "jane.doe@example.com 123456789"',
    hint: null,
  }

  it('keeps the redacted message on a nonprod target', () => {
    const gate = withStatementFailure(null, { sqlstate: '22P02', server }, 'nonprod')
    expect(gate).toEqual({
      failure: {
        condition: 'invalid_text_representation',
        message: 'invalid input syntax for type integer: "<email> <number>"',
      },
    })
  })

  it('never keeps the message on production, and says so', () => {
    const gate = withStatementFailure(null, { sqlstate: '22P02', server }, 'prod')
    expect(gate).toEqual({
      failure: { condition: 'invalid_text_representation', messageWithheld: true },
    })
    expect(JSON.stringify(gate)).not.toContain('jane')
  })

  it('keeps an existing gate document and adds nothing without a code or a message', () => {
    expect(withStatementFailure({ guard: 'x' }, { sqlstate: null }, 'nonprod')).toEqual({
      guard: 'x',
    })
    expect(withStatementFailure(null, { sqlstate: null }, 'prod')).toBeNull()
  })

  it('bounds the message and removes control characters', () => {
    const gate = withStatementFailure(
      null,
      { sqlstate: 'P0001', server: { message: `a\u0000b${'c'.repeat(400)}`, hint: 'try\nagain' } },
      'nonprod',
    ) as { failure: { message: string; hint: string } }
    expect(gate.failure.message.length).toBeLessThanOrEqual(200)
    expect(gate.failure.message.startsWith('a b')).toBe(true)
    expect(gate.failure.hint).toBe('try again')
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
