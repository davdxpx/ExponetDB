import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { FailedReadState } from '../../src/states/failed-read-state.tsx'
import { axeViolations } from '../support/axe.ts'

afterEach(cleanup)

describe('a failed read that is a refusal (UXT-3 F-6)', () => {
  it('names what blocks and the next step, with the code, without axe violations', async () => {
    render(
      <FailedReadState
        what="approvals queue"
        error={{
          code: 'PERMISSION_DENIED',
          message: 'The identity lacks the permission at this scope.',
          remediation: 'Ask an administrator for a role with this permission at this scope.',
          facts: [{ label: 'Required scope', value: { kind: 'text', text: 'plans.approve:prod' } }],
        }}
      />,
    )
    expect(screen.getByText('Required scope')).toBeInTheDocument()
    expect(screen.getByText('plans.approve:prod')).toBeInTheDocument()
    expect(document.body.textContent).toContain(
      'Next step: Ask an administrator for a role with this permission at this scope.',
    )
    expect(screen.getByText('PERMISSION_DENIED')).toBeInTheDocument()
    expect(await axeViolations()).toEqual([])
  })

  it('shows neither block when the server sent no details and no remediation', () => {
    render(<FailedReadState what="list" error={{ code: 'INTERNAL', message: 'Down.' }} />)
    expect(document.querySelector('[data-remediation]')).toBeNull()
    expect(document.querySelector('[data-failure-facts]')).toBeNull()
  })
})
