import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  type ActionFailure,
  actionFailureOf,
  FailureReport,
} from '../../src/confirmations/failure-report.tsx'
import { axeViolations } from '../support/axe.ts'
import { containsInvisible } from '../support/untrusted.ts'

afterEach(cleanup)

const refusal: ActionFailure = {
  code: 'PLAN_STALE',
  message: 'The plan no longer matches the target.',
  remediation: 'Create a new plan.',
  facts: [
    {
      label: 'Changed since the plan',
      value: {
        kind: 'list',
        items: [
          { kind: 'text', text: 'fingerprint', mono: true },
          { kind: 'text', text: 'ledger‮evil', mono: true },
        ],
        more: 3,
      },
    },
    { label: 'Plan', value: { kind: 'link', text: 'pln_1', href: '/changes/plans/pln_1' } },
    {
      label: 'Blocker',
      value: {
        kind: 'record',
        facts: [{ label: 'Role', value: { kind: 'text', text: '<b>x</b>' } }],
      },
    },
  ],
}

describe('FailureReport', () => {
  it('shows the message, the labeled facts, the next step and the code', async () => {
    render(<FailureReport failure={refusal} />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('The plan no longer matches the target.')
    expect(alert).toHaveTextContent('Changed since the plan')
    expect(alert).toHaveTextContent('fingerprint')
    expect(alert).toHaveTextContent('and 3 more')
    expect(alert).toHaveTextContent('Next step: Create a new plan.')
    expect(within(alert).getByText('PLAN_STALE')).toBeInTheDocument()
    expect(within(alert).getByRole('link')).toHaveAttribute('href', '/changes/plans/pln_1')
    expect(await axeViolations()).toEqual([])
  })

  it('draws server text as text: markup stays text and a direction character shows by code point', () => {
    const { container } = render(<FailureReport failure={refusal} />)
    expect(container.querySelector('b')).toBeNull()
    expect(container).toHaveTextContent('<b>x</b>')
    expect(containsInvisible(container.textContent ?? '')).toBe(false)
    expect(container).toHaveTextContent('U+202E')
  })

  it('omits the facts and the next step when the refusal has none', () => {
    render(<FailureReport failure={{ code: 'CONFLICT', message: 'Conflict.' }} />)
    const alert = screen.getByRole('alert')
    expect(alert.querySelector('[data-failure-facts]')).toBeNull()
    expect(alert.querySelector('[data-remediation]')).toBeNull()
  })
})

describe('actionFailureOf', () => {
  it('keeps the remediation and the prepared facts of an error', () => {
    const error = Object.assign(new Error('Stale.'), {
      code: 'PLAN_STALE',
      remediation: ' Re-plan. ',
      facts: refusal.facts,
    })
    expect(actionFailureOf(error)).toEqual({
      code: 'PLAN_STALE',
      message: 'Stale.',
      remediation: 'Re-plan.',
      facts: refusal.facts,
    })
  })

  it('never shows exception text of an error without a stable code', () => {
    expect(actionFailureOf(new TypeError('secret at 10.0.0.1')).code).toBe('UNKNOWN')
  })
})
