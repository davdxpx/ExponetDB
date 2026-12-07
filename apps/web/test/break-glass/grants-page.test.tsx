import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { HOSTILE, mountApp, OTHER, problem, T0 } from '../admin/support.tsx'
import { GRANT, GRANT2, grantList, grantRecord, ownerWorld } from './fixtures.ts'

afterEach(cleanup)

const LIST = '/api/v1/break-glass-grants'

function world(
  items = [
    grantRecord(),
    grantRecord({
      grantId: GRANT2,
      state: 'expired',
      reviewState: 'overdue',
      reviewOverdueAt: T0,
      activatedBy: { identityId: OTHER },
    }),
  ],
) {
  const w = ownerWorld()
  w.on('GET', LIST, grantList(items))
  w.on('GET', '/api/v1/targets', { items: [], nextCursor: null })
  return w
}

function card(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`#break-glass-list li[data-grant="${id}"]`)
  if (found === null) throw new Error(`no grant ${id}`)
  return found
}

describe('the break-glass grants list', () => {
  it('shows each grant with its activation facts, review state and the reason as untrusted text', async () => {
    const w = world([grantRecord({ reason: `Urgent ${HOSTILE} fix of the checkout.` })])
    const { container } = mountApp('/settings/break-glass', w)
    await waitFor(() => expect(card(GRANT)).toBeInTheDocument())
    const text = card(GRANT).textContent ?? ''
    expect(text).toContain('High risk')
    expect(text).toContain('In-product only (degraded mode was accepted)')
    expect(text).toContain('INC-4711')
    expect(text).toContain('Web App')
    expect(text).toContain('Not yet (the grant can still be used)')
    expect(text).toContain('Independent review required')
    expect(text).toContain('<script>')
    expect(container.querySelector('script')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('filters by state and review through the address, and reads the ended states', async () => {
    const w = world()
    const { router } = mountApp('/settings/break-glass', w)
    await waitFor(() => expect(card(GRANT)).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Review'), { target: { value: 'overdue' } })
    await waitFor(() => expect(router.state.location.search).toEqual({ review: 'overdue' }))
    await waitFor(() =>
      expect(w.reads(LIST).some((r) => r.search.get('reviewState') === 'overdue')).toBe(true),
    )
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'ended' } })
    await waitFor(() => {
      const states = w.reads(LIST).map((r) => r.search.get('state'))
      expect(states).toEqual(expect.arrayContaining(['expired', 'revoked', 'used_up']))
    })
  })

  it('revokes an active grant with one confirmation and an optional reason, without a re-authentication', async () => {
    const user = userEvent.setup()
    const w = world()
    w.needsProof = false
    w.on('POST', `/api/v1/break-glass-grants/${GRANT}/revoke`, (request) => {
      expect(request.body).toEqual({ reason: 'Incident over.' })
      return { json: grantRecord({ state: 'revoked' }) }
    })
    mountApp('/settings/break-glass', w)
    await waitFor(() => expect(card(GRANT)).toBeInTheDocument())
    expect(within(card(GRANT2)).queryByRole('button', { name: 'Revoke' })).toBeNull()
    await user.click(within(card(GRANT)).getByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('alertdialog', {
      name: /Revoke the grant on shop\/app\/production/,
    })
    expect(dialog.textContent).toContain('Its plans that are not applied become invalid')
    fireEvent.change(within(dialog).getByLabelText(/Reason \(optional/), {
      target: { value: 'Incident over.' },
    })
    expect(await axeViolations(document.body)).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Revoke grant' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(w.changes.map((r) => r.path)).toEqual([`/api/v1/break-glass-grants/${GRANT}/revoke`])
    expect(w.changes[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('revokes every active grant (emergency stop) only with a reason, and says what it stopped', async () => {
    const user = userEvent.setup()
    const w = world()
    w.on('POST', `${LIST}/revoke-all`, (request) => {
      expect(request.body).toEqual({ reason: 'Account may be compromised.' })
      return {
        json: { revoked: [GRANT], plansInvalidated: 1, operationsStopped: 2, observedAt: T0 },
      }
    })
    mountApp('/settings/break-glass', w)
    await waitFor(() => expect(card(GRANT)).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Revoke all active grants…' }))
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Revoke every active break-glass grant',
    })
    await user.click(within(dialog).getByRole('button', { name: 'Revoke all' }))
    expect(
      await within(dialog)
        .findByText(/Enter a reason of 1 to 500 characters/, {
          selector: '[role=alert] *, [role=alert]',
        })
        .catch(() => within(dialog).getAllByText(/Enter a reason/)[0]),
    ).toBeTruthy()
    expect(w.changes).toEqual([])
    fireEvent.change(within(dialog).getByLabelText(/Why/), {
      target: { value: 'Account may be compromised.' },
    })
    await user.click(within(dialog).getByRole('button', { name: 'Revoke all' }))
    expect(
      await screen.findByText('1 grant revoked; 1 plans invalidated, 2 operations stopped.'),
    ).toBeInTheDocument()
  })

  it('shows a failed read of the list as a failure, never as empty, and empty only after a read', async () => {
    const w = world()
    w.on('GET', LIST, () => problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.'))
    mountApp('/settings/break-glass', w)
    expect(
      await screen.findByText('Could not read Break-glass grants', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No break-glass grants')).toBeNull()
    cleanup()
    mountApp('/settings/break-glass', world([]))
    expect(await screen.findByText('No break-glass grants')).toBeInTheDocument()
  })
})
