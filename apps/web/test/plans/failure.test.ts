import { describe, expect, it } from 'vitest'
import { actionError, ExplainedApiError, refusalFacts } from '../../src/features/plans/failure.ts'
import { problemOf } from '../../src/lib/api/errors.ts'

describe('refusal details', () => {
  it('labels catalog fields, spells unknown ones out and draws machine words as words', () => {
    const facts = refusalFacts({
      requiredScope: 'migrations.apply:prod',
      state: 'needs_attention',
      usedBytes: 1048576,
      overridableByBreakGlass: false,
      someNewField: 'x',
    })
    expect(facts).toEqual([
      {
        label: 'Required scope',
        value: { kind: 'text', text: 'migrations.apply:prod', mono: true },
      },
      { label: 'State', value: { kind: 'text', text: 'Needs attention' } },
      { label: 'Used (bytes)', value: { kind: 'text', text: '1,048,576' } },
      { label: 'Break-glass can override', value: { kind: 'text', text: 'No' } },
      { label: 'Some new field', value: { kind: 'text', text: 'x', mono: false } },
    ])
  })

  it('links a plan id only when it is one, cuts long lists and keeps nested records', () => {
    const items = Array.from({ length: 25 }, (_, i) => `b${i}`)
    const facts = refusalFacts({
      planId: 'not-a-plan',
      blockers: items,
      check: { name: 'lock', result: 'failed' },
    })
    expect(facts[0]?.value).toEqual({ kind: 'text', text: 'not-a-plan', mono: false })
    expect(facts[1]?.value).toMatchObject({ kind: 'list', more: 5 })
    expect(facts[1]?.value.kind === 'list' && facts[1].value.items.length).toBe(20)
    expect(facts[2]?.value).toEqual({
      kind: 'record',
      facts: [
        { label: 'Name', value: { kind: 'text', text: 'lock', mono: false } },
        { label: 'Result', value: { kind: 'text', text: 'Failed' } },
      ],
    })
  })

  it('gives no facts for details that are not a plain object', () => {
    expect(refusalFacts(undefined)).toEqual([])
    expect(refusalFacts('text')).toEqual([])
    expect(refusalFacts([1, 2])).toEqual([])
  })

  it('carries the facts and the remediation of a server refusal to the dialogs', () => {
    const error = problemOf(
      409,
      {
        code: 'PLAN_STALE',
        message: 'The plan is stale.',
        remediation: 'Create a new plan.',
        details: { changedBindings: ['fingerprint'] },
      },
      null,
    )
    const shown = actionError(error)
    expect(shown).toBeInstanceOf(ExplainedApiError)
    expect(shown.remediation).toBe('Create a new plan.')
    expect((shown as ExplainedApiError).facts[0]?.label).toBe('Changed since the plan')
  })

  it('drops details and remediation of a body that is not a catalog problem', () => {
    const error = problemOf(500, { code: 'bad code', remediation: 'x', details: { a: 1 } }, null)
    expect(error.details).toBeUndefined()
    expect(error.remediation).toBeUndefined()
  })
})
