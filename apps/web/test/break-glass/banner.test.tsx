import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { ME, mountApp, OTHER, problem, T0, World } from '../admin/support.tsx'
import {
  GRANT,
  grantList,
  grantRecord,
  NOTE,
  notification,
  notificationList,
  ownerWorld,
  PATH,
} from './fixtures.ts'

afterEach(cleanup)

const MINE = '/api/v1/me/break-glass-grants'
const INBOX = '/api/v1/me/notifications'
const LIST = '/api/v1/break-glass-grants'

function quietWorld(w: World = ownerWorld()): World {
  w.on('GET', MINE, grantList([]))
  w.on('GET', INBOX, notificationList([]))
  w.on('GET', LIST, grantList([]))
  w.on('GET', '/api/v1/products', { items: [], nextCursor: null })
  return w
}

async function strip(kind: string): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>(`[data-banner="${kind}"]`)
    if (found === null) throw new Error(`no ${kind} banner`)
    return found
  })
}

describe('the break-glass banner', () => {
  it('shows the activator their active grant on every page, with Revoke', async () => {
    const user = userEvent.setup()
    const w = quietWorld()
    w.on('GET', MINE, grantList([grantRecord({ uses: 1, expiresAt: '2099-01-01T00:00:00Z' })]))
    w.on('POST', `${MINE}/${GRANT}/revoke`, { ...grantRecord({ state: 'revoked' }) })
    const { container } = mountApp('/settings/products', w)
    const banner = await strip('mine')
    expect(banner.textContent).toContain(`Your break-glass grant is active on ${PATH} until`)
    expect(banner.textContent).toContain('1 of 3 uses')
    expect(banner.textContent).not.toContain('hotfix for the checkout')
    expect(await axeViolations(container)).toEqual([])
    await user.click(within(banner).getByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('alertdialog', { name: `Revoke the grant on ${PATH}` })
    // The grant ends: the next read has no active grant, so the strip and its trigger go.
    w.on('GET', MINE, grantList([]))
    await user.click(within(dialog).getByRole('button', { name: 'Revoke grant' }))
    await waitFor(() => expect(w.changes.map((r) => r.path)).toEqual([`${MINE}/${GRANT}/revoke`]))
    await waitFor(() => expect(document.querySelector('[data-banner="mine"]')).toBeNull())
    // Focus lands on the page, not on the document body after the trigger left (R2-1).
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById('content')))
  })

  it('tells every owner and admin about an activation until they acknowledge it', async () => {
    const user = userEvent.setup()
    const w = quietWorld()
    w.on(
      'GET',
      INBOX,
      notificationList([
        notification(),
        notification({
          notificationId: 'ntf_01JZ0000000000000000000003',
          kind: 'breakglass.review_due',
        }),
      ]),
    )
    w.on('POST', `${INBOX}/${NOTE}/acknowledge`, { ...notification(), acknowledgedAt: T0 })
    mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner).toHaveAttribute('data-kind', 'breakglass.activated')
    expect(banner.textContent).toContain(`Break-glass was activated on ${PATH}`)
    expect(within(banner).getByRole('link', { name: '1 more notification' })).toHaveAttribute(
      'href',
      '/settings/notifications',
    )
    expect(within(banner).getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      `/settings/break-glass/${GRANT}`,
    )
    w.on('GET', INBOX, notificationList([]))
    await user.click(within(banner).getByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(document.querySelector('[data-banner="notification"]')).toBeNull())
  })

  const OPENS = '2099-01-01T00:10:00Z'

  it('says that the activator’s grant waits, from when it can be used, and keeps Revoke', async () => {
    const w = quietWorld()
    w.on(
      'GET',
      MINE,
      grantList([
        grantRecord({
          expiresAt: '2099-01-01T00:40:00Z',
          objectionWindow: { opensAt: OPENS, waiting: true, release: null },
        }),
      ]),
    )
    mountApp('/settings/products', w)
    const banner = await strip('mine')
    expect(banner.textContent).toContain(`Your break-glass grant on ${PATH} waits until`)
    expect(banner.textContent).not.toContain('is active')
    expect(within(banner).getByRole('button', { name: 'Revoke' })).toBeInTheDocument()
  })

  it('tells another owner who asked, for what, from when and how to object', async () => {
    const w = quietWorld()
    const base = notification().subject
    w.on(
      'GET',
      INBOX,
      notificationList([
        notification({
          subject: {
            ...base,
            activatedBy: { identityId: OTHER, label: 'human #2' },
            rules: ['migration.destructive-backup'],
            riskTier: 'critical',
            opensAt: OPENS,
          },
        }),
      ]),
    )
    mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner.textContent).toContain(
      `human #2 asked for break-glass on ${PATH} for migration.destructive-backup.`,
    )
    expect(banner.textContent).toContain('It can be used from')
    expect(banner.textContent).toContain('To object or to see its state, open the grant.')
  })

  it('does not stack the activator’s own activation notice under their grant’s strip (UXT-4 N10)', async () => {
    const w = quietWorld()
    w.on('GET', MINE, grantList([grantRecord({ expiresAt: '2099-01-01T00:00:00Z' })]))
    w.on(
      'GET',
      INBOX,
      notificationList([
        notification({
          subject: { ...notification().subject, activatedBy: { identityId: ME } },
        }),
      ]),
    )
    mountApp('/settings/products', w)
    await strip('mine')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(document.querySelector('[data-banner="notification"]')).toBeNull()
  })

  it('names the activator by the audit label (UXT-4 N6)', async () => {
    const w = quietWorld()
    w.on(
      'GET',
      INBOX,
      notificationList([
        notification({
          subject: {
            ...notification().subject,
            activatedBy: { identityId: OTHER, label: 'human #2' },
          },
        }),
      ]),
    )
    mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner.textContent).toContain('Activated by: human #2.')
    expect(banner.textContent).not.toContain(OTHER)
  })

  it('puts an escalation first and names overdue reviews', async () => {
    const w = quietWorld()
    w.on(
      'GET',
      INBOX,
      notificationList([
        notification({
          kind: 'breakglass.review_overdue',
          notificationId: 'ntf_01JZ0000000000000000000004',
        }),
        notification({ kind: 'breakglass.escalated' }),
      ]),
    )
    mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner).toHaveAttribute('data-kind', 'breakglass.escalated')
    expect(banner.textContent).toContain('It was escalated to every owner and admin.')
  })

  it('shows the active grants of a target on its pages, without the reason', async () => {
    const w = quietWorld()
    w.on('GET', LIST, grantList([grantRecord()]))
    mountApp(`/t/${PATH}/migrations`, w)
    const banner = await strip('target')
    expect(banner.textContent).toContain('Break-glass is active on this target until')
    expect(banner.textContent).toContain('1 grant overrides migration.staging-evidence')
    expect(banner.textContent).not.toContain('hotfix for the checkout')
    expect(
      w
        .reads(LIST)
        .some((r) => r.search.get('target') === PATH && r.search.get('state') === 'active'),
    ).toBe(true)
  })

  it('shows nothing, and reads nothing of break-glass, for a person who is neither owner nor admin', async () => {
    const w = new World()
    w.permissions = ['targets.read']
    w.on('GET', '/api/v1/products', { items: [], nextCursor: null })
    mountApp('/settings/products', w)
    await screen.findByRole('heading', { level: 1 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(document.querySelector('[data-banner]')).toBeNull()
    expect(
      w.requests.filter((r) => r.path.includes('break-glass') || r.path.includes('notifications')),
    ).toEqual([])
  })

  it('says it could not read the break-glass state when a read failed, never that none is active', async () => {
    const w = quietWorld()
    w.on('GET', INBOX, () => problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.'))
    mountApp('/settings/products', w)
    const failed = await strip('failed')
    expect(failed.textContent).toContain('This does not mean no grant is active.')
  })

  it('announces a strip politely and drops the activator’s strip once its grant has ended', async () => {
    const w = quietWorld()
    w.on('GET', MINE, grantList([grantRecord({ expiresAt: '2020-01-01T00:00:00Z' })]))
    w.on('GET', INBOX, notificationList([notification()]))
    mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain(
      'Break-glass was activated',
    )
    // The last read still said active; the strip trusts the end time the server gave.
    expect(document.querySelector('[data-banner="mine"]')).toBeNull()
  })
})
