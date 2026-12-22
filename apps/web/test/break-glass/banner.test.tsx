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
  NOTE2,
  type Notification,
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

describe('alerts of the self-watch in the banner', () => {
  const ALERT = 'alr_01JZ0000000000000000000001'
  const alert = (over: Partial<NonNullable<Notification['subject']['alert']>> = {}) => ({
    alertId: ALERT,
    code: 'node_refuses_jobs',
    severity: 'critical' as const,
    title: 'The server db one refuses every job.',
    cause: 'The agent answers, but its job journal is full.',
    consequence: 'No backup check runs there.',
    nextStep: 'Update the agent on this server.',
    openedAt: T0,
    resolvedAt: null,
    ...over,
  })
  const about = (kind: Notification['kind'], id: string, a = alert()) =>
    notification({
      notificationId: id,
      kind,
      subject: { ...notification().subject, grantId: null, activationId: null, alert: a },
    })

  it('says what broke in one sentence and links to what to do', async () => {
    const w = quietWorld()
    w.on('GET', INBOX, notificationList([about('installation.alert', NOTE)]))
    const { container } = mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner).toHaveAttribute('aria-label', 'Alert')
    expect(banner.textContent).toContain('The server db one refuses every job.')
    expect(within(banner).getByRole('link', { name: 'What to do' })).toHaveAttribute(
      'href',
      '/settings/notifications',
    )
    expect(await axeViolations(container)).toEqual([])
  })

  it('never calls something broken after its end arrived', async () => {
    const w = quietWorld()
    w.on(
      'GET',
      INBOX,
      notificationList([
        about('installation.alert_resolved', NOTE2, alert({ resolvedAt: T0 })),
        about('installation.alert', NOTE),
      ]),
    )
    mountApp('/settings/products', w)
    const banner = await strip('notification')
    expect(banner.dataset['kind']).toBe('installation.alert_resolved')
    expect(banner.textContent).toContain('Over: The server db one refuses every job.')
    expect(within(banner).queryByRole('link', { name: 'What to do' })).toBeNull()
  })

  it('explains cause, consequence and next step in the inbox, with hidden characters visible', async () => {
    const w = quietWorld()
    const hostile = `The server a${String.fromCodePoint(0x202e)}b refuses every job.`
    w.on(
      'GET',
      INBOX,
      notificationList([about('installation.alert', NOTE, alert({ title: hostile }))]),
    )
    w.on('GET', '/api/v1/notification-channels', {
      items: [],
      enabledExternal: 0,
      source: 'live',
      observedAt: T0,
    })
    mountApp('/settings/notifications', w)
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`#content [data-notification="${NOTE}"]`)
      if (found === null) throw new Error('no row')
      return found
    })
    expect(row.textContent).toContain('⟨U+202E⟩')
    expect(row.textContent).toContain('its job journal is full')
    expect(row.textContent).toContain('No backup check runs there.')
    expect(row.textContent).toContain('What to do')
    expect(row.textContent).toContain('Update the agent on this server.')
  })
})
