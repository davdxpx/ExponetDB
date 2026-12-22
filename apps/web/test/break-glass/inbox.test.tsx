import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { confirmWithCode, mountApp, problem, T0, type World } from '../admin/support.tsx'
import {
  CHANNEL,
  GRANT,
  NEW_PLAN,
  NOTE,
  NOTE2,
  notification,
  notificationList,
  ownerWorld,
} from './fixtures.ts'

afterEach(cleanup)

const INBOX = '/api/v1/me/notifications'
const CHANNELS = '/api/v1/notification-channels'

function channelList(items: unknown[] = []) {
  return { items, enabledExternal: items.length, source: 'live', observedAt: T0 }
}

function inboxWorld(
  items = [
    notification(),
    notification({
      notificationId: NOTE2,
      kind: 'breakglass.review_overdue',
      acknowledgedAt: null,
    }),
  ],
): World {
  const w = ownerWorld()
  w.on('GET', INBOX, notificationList(items))
  w.on('GET', CHANNELS, channelList())
  return w
}

describe('the notification inbox', () => {
  it('lists the notifications in one sentence each, never with a reason', async () => {
    const { container } = mountApp('/settings/notifications', inboxWorld())
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`[data-notification="${NOTE}"]`)
      if (found === null) throw new Error('no row')
      return found
    })
    expect(row.textContent).toContain('Break-glass was activated on shop/app/production until')
    expect(row.textContent).toContain(
      'Activated by: idn_01JZ0000000000000000000002. High risk. In-product only (degraded mode was accepted).',
    )
    expect(within(row).getByRole('link', { name: 'Open grant' })).toHaveAttribute(
      'href',
      `/settings/break-glass/${GRANT}`,
    )
    expect(document.querySelector(`[data-notification="${NOTE2}"]`)?.textContent).toContain(
      'The review of a break-glass grant on shop/app/production is overdue.',
    )
    expect(screen.getAllByText('2 not acknowledged').length).toBeGreaterThan(0)
    expect(await axeViolations(container)).toEqual([])
  })

  it('acknowledges one notification and reads the inbox again', async () => {
    const user = userEvent.setup()
    const w = inboxWorld([notification()])
    w.on('POST', `${INBOX}/${NOTE}/acknowledge`, { ...notification(), acknowledgedAt: T0 })
    mountApp('/settings/notifications', w)
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`#content [data-notification="${NOTE}"]`)
      if (found === null) throw new Error('no row')
      return found
    })
    const before = w.reads(INBOX).length
    await user.click(within(row).getByRole('button', { name: 'Acknowledge' }))
    expect(await screen.findByText('Notification acknowledged.')).toBeInTheDocument()
    expect(w.changes.map((r) => r.path)).toEqual([`${INBOX}/${NOTE}/acknowledge`])
    expect(w.reads(INBOX).length).toBeGreaterThan(before)
  })

  it('shows all notifications with the filter, and none only after a read', async () => {
    const w = inboxWorld([])
    const { router } = mountApp('/settings/notifications', w)
    expect(await screen.findByText('No notifications')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } })
    await waitFor(() => expect(router.state.location.search).toEqual({ show: 'all' }))
    await waitFor(() =>
      expect(w.reads(INBOX).some((r) => r.search.get('state') === 'all')).toBe(true),
    )
  })

  it('says a failed inbox read failed, and a partial inbox is partial', async () => {
    const w = inboxWorld()
    w.on('GET', INBOX, () => problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.'))
    mountApp('/settings/notifications', w)
    expect(
      await screen.findByText('Could not read Notifications', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No notifications')).toBeNull()
    cleanup()
    const more = inboxWorld()
    more.on('GET', INBOX, notificationList([notification()], 'next'))
    mountApp('/settings/notifications', more)
    expect(await screen.findByText('Showing part of Notifications')).toBeInTheDocument()
  })
})

describe('the external channels', () => {
  it('lists a channel with its host and state, and plans a change instead of changing it', async () => {
    const user = userEvent.setup()
    const w = inboxWorld([])
    w.on(
      'GET',
      CHANNELS,
      channelList([
        {
          channelId: CHANNEL,
          kind: 'webhook',
          name: `on-call${String.fromCodePoint(0x202e)}`,
          endpointHost: 'hooks.example.test',
          state: 'enabled',
          quietHours: null,
          revision: 1,
          changedByOperationId: 'op_01JZ0000000000000000000003',
          changedAt: T0,
          lastDelivery: { status: 'sent', at: T0, errorCode: null },
        },
      ]),
    )
    w.on('POST', `${CHANNELS}/${CHANNEL}/change-plans`, (request) => {
      expect(request.body).toEqual({ state: 'disabled' })
      return { status: 201, json: { id: NEW_PLAN } }
    })
    const { router } = mountApp('/settings/notifications', w)
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`[data-channel="${CHANNEL}"]`)
      if (found === null) throw new Error('no channel')
      return found
    })
    expect(row.textContent).toContain('hooks.example.test')
    // The name is untrusted text: a direction override is named, never applied.
    expect(row.textContent).toContain('⟨U+202E⟩')
    expect(row.textContent).toContain('Enabled')
    await user.click(within(row).getByRole('button', { name: 'Plan to disable' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${NEW_PLAN}`))
  })

  it('shows the quiet hours of a channel and plans to change or end them', async () => {
    const user = userEvent.setup()
    const w = inboxWorld([])
    w.on(
      'GET',
      CHANNELS,
      channelList([
        {
          channelId: CHANNEL,
          kind: 'email',
          name: 'on-call',
          endpointHost: 'smtp.example.test',
          state: 'enabled',
          quietHours: { from: '22:00', to: '06:30', timeZone: 'Europe/Berlin' },
          revision: 1,
          changedByOperationId: 'op_01JZ0000000000000000000003',
          changedAt: T0,
          lastDelivery: null,
        },
      ]),
    )
    const bodies: unknown[] = []
    w.on('POST', `${CHANNELS}/${CHANNEL}/change-plans`, (request) => {
      bodies.push(request.body)
      return { status: 201, json: { id: NEW_PLAN } }
    })
    const { router } = mountApp('/settings/notifications', w)
    expect(await screen.findByText('Quiet from 22:00 to 06:30 (Europe/Berlin)')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Quiet hours… on-call' }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan quiet hours' })
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText('Nothing is changed yet.')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('To'), { target: { value: '22:00' } })
    expect(await within(dialog).findByText('Enter two different times.')).toBeInTheDocument()
    expect(bodies).toEqual([])
    await user.selectOptions(within(dialog).getByLabelText('Quiet hours'), 'no')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${NEW_PLAN}`))
    expect(bodies).toEqual([{ quietHours: null }])
  })

  it('plans a new webhook channel with a fresh proof, checking the endpoint and the secret first', async () => {
    const user = userEvent.setup()
    const w = inboxWorld([])
    w.needsProof = true
    const secret = 's'.repeat(40)
    w.on('POST', CHANNELS, (request) => {
      expect(request.body).toEqual({
        kind: 'webhook',
        name: 'on-call',
        webhookEndpoint: 'https://hooks.example.test/exdb',
        secret,
        quietHours: { from: '22:00', to: '07:00', timeZone: 'Europe/Berlin' },
      })
      return { status: 201, json: { id: NEW_PLAN } }
    })
    const { router } = mountApp('/settings/notifications', w)
    expect(await screen.findByText('No external channel')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add a channel…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan a notification channel' })
    await user.selectOptions(within(dialog).getByLabelText('Kind'), 'webhook')
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'on-call' } })
    fireEvent.change(within(dialog).getByLabelText('Endpoint (https URL)'), {
      target: { value: 'http://10.0.0.1/x' },
    })
    fireEvent.change(within(dialog).getByLabelText('Signing secret'), { target: { value: secret } })
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(/Use an https URL with a host name/)).toBeInTheDocument()
    expect(w.changes).toEqual([])
    fireEvent.change(within(dialog).getByLabelText('Endpoint (https URL)'), {
      target: { value: 'https://hooks.example.test/exdb' },
    })
    await user.selectOptions(within(dialog).getByLabelText('Quiet hours'), 'yes')
    await user.selectOptions(within(dialog).getByLabelText('Time zone'), 'Europe/Berlin')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await confirmWithCode(user)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${NEW_PLAN}`))
  })

  it.each([
    [
      'email',
      {
        'Mail server': 'smtp.example.test',
        'User name': 'alerts',
        'Password or API key': 'mail-pass',
        'Sender address': 'alerts@example.test',
        Recipients: 'one@example.test, two@example.test',
      },
      {
        mail: {
          smtpHost: 'smtp.example.test',
          smtpPort: 587,
          username: 'alerts',
          password: 'mail-pass',
          from: 'alerts@example.test',
          to: ['one@example.test', 'two@example.test'],
        },
      },
      /public host name of the mail server/,
    ],
    [
      'heartbeat',
      { 'Endpoint (https URL)': 'https://watch.example.test/x' },
      { heartbeatEndpoint: 'https://watch.example.test/x' },
      /Use an https URL with a host name/,
    ],
  ])('plans a new channel of the kind %s', async (kind, fields, body, problem) => {
    const user = userEvent.setup()
    const w = inboxWorld([])
    w.on('POST', CHANNELS, (request) => {
      expect(request.body).toEqual({ kind, name: 'outside', ...body })
      return { status: 201, json: { id: NEW_PLAN } }
    })
    const { router } = mountApp('/settings/notifications', w)
    await screen.findByText('No external channel')
    await user.click(screen.getByRole('button', { name: 'Add a channel…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan a notification channel' })
    await user.selectOptions(within(dialog).getByLabelText('Kind'), kind)
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'outside' } })
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(problem)).toBeInTheDocument()
    for (const [label, value] of Object.entries(fields)) {
      fireEvent.change(within(dialog).getByLabelText(label), { target: { value } })
    }
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${NEW_PLAN}`))
  })
})
