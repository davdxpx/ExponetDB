import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { mountWave9, OPERATION, PLAN, placedWorld, session, type Wave9World } from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PATH = '/t/shop/platform/staging/connections'

function world(): Wave9World {
  const w = placedWorld()
  w.permissions = ['connections.operate']
  w.sessions = [
    session(),
    session({ pid: 202, state: 'idle in transaction', queryStart: null }),
    session({
      pid: 303,
      role: 'exponetdb_migrator',
      applicationName: 'exponetdb/op_01M4S9000000000000000000P2',
      exponetdbOperationId: 'op_01M4S9000000000000000000P2',
    }),
  ]
  return w
}

/** Opens the row of a process: the actions on it are in its details. */
async function panel(pid = 101): Promise<HTMLElement> {
  await userEvent.click(
    await screen.findByRole('button', { name: new RegExp(`, Details of process ${pid}$`) }),
  )
  return document.querySelector(
    `li[data-pid="${pid}"] section[data-slot="session-actions"]`,
  ) as HTMLElement
}

function action(root: HTMLElement, name: string): HTMLElement {
  return root.querySelector(`[data-action="${name}"]`) as HTMLElement
}

describe('cancel and terminate on Connections', () => {
  it('cancels the running query bound to the process, backend start and query start', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(PATH, w)
    const root = await panel()
    expect(screen.queryByText(/not available yet/)).toBeNull()
    await user.click(
      within(action(root, 'cancel-query')).getByRole('button', { name: 'Cancel query' }),
    )
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel query' }))
    await waitFor(() => expect(root.querySelector(`[data-started="${OPERATION}"]`)).not.toBeNull())
    const sent = w.sent.find((s) => s.path.endsWith('/sessions/101/cancel'))
    expect(sent?.body).toEqual({
      backendStart: '2026-10-13T08:00:00.000Z',
      queryStart: '2026-10-13T08:10:00.000Z',
    })
  })

  it('plans the termination with the condition and opens the plan page', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    const root = await panel(202)
    // An idle session runs no query, so there is nothing to cancel.
    expect(within(action(root, 'cancel-query')).getByRole('button')).toBeDisabled()
    expect(action(root, 'cancel-query')).toHaveTextContent('This session runs no query right now.')
    await user.click(within(action(root, 'terminate-session')).getByRole('button'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('Terminate only while it is')).toHaveValue(
      'idle_in_transaction',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.sent.find((s) => s.path.endsWith('/sessions/202/terminate'))?.body).toEqual({
      backendStart: '2026-10-13T08:00:00.000Z',
      condition: 'idle_in_transaction',
    })
  })

  it("offers neither action for ExponetDB's own session, nor without the permission", async () => {
    const w = world()
    mountWave9(PATH, w)
    const root = await panel(303)
    expect(action(root, 'terminate-session')).toHaveTextContent(
      'This is a session of ExponetDB itself, which it never ends from here.',
    )
    expect(within(action(root, 'terminate-session')).getByRole('button')).toBeDisabled()
    expect(within(action(root, 'cancel-query')).getByRole('button')).toBeDisabled()
    cleanup()
    const none = world()
    none.permissions = []
    mountWave9(PATH, none)
    const other = await panel()
    expect(within(action(other, 'terminate-session')).getByRole('button')).toBeDisabled()
    expect(action(other, 'terminate-session')).toHaveTextContent('(connections.operate)')
  })

  it('keeps an open dialog, what was typed and its session while the list reads on', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(PATH, w)
    const root = await panel(202)
    await user.click(within(action(root, 'terminate-session')).getByRole('button'))
    const dialog = await screen.findByRole('dialog', { name: 'Terminate PID 202' })
    await user.type(within(dialog).getByRole('textbox'), 'holds the orders table')
    // The process number is used again by another session before the plan is asked for.
    w.sessions = [session({ pid: 202, backendStart: '2026-10-13T09:00:00.000Z' })]
    // The page behind the dialog reads again, as it does every 15 s.
    fireEvent.click(screen.getByText('Refresh'))
    await waitFor(() => expect(root).not.toBeInTheDocument())
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(w.sent).toHaveLength(1))
    expect(w.sent[0]?.body).toEqual({
      backendStart: '2026-10-13T08:00:00.000Z',
      condition: 'idle_in_transaction',
      reason: 'holds the orders table',
    })
  })

  it('cancels the query the person saw, not the one that runs by then', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(PATH, w)
    const root = await panel()
    await user.click(within(action(root, 'cancel-query')).getByRole('button'))
    const dialog = await screen.findByRole('alertdialog')
    // The first query ends and the session goes idle: it leaves the row's action behind.
    w.sessions = [session({ state: 'idle', queryStart: null })]
    fireEvent.click(screen.getByText('Refresh'))
    await waitFor(() =>
      expect(action(root, 'cancel-query')).toHaveTextContent('This session runs no query'),
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel query' }))
    await waitFor(() => expect(w.sent).toHaveLength(1))
    expect(w.sent[0]?.body).toEqual({
      backendStart: '2026-10-13T08:00:00.000Z',
      queryStart: '2026-10-13T08:10:00.000Z',
    })
  })

  it('takes the notice of a cancel away on request and keeps the focus with the session', async () => {
    const user = userEvent.setup()
    mountWave9(PATH, world())
    const root = await panel()
    await user.click(within(action(root, 'cancel-query')).getByRole('button'))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel query' }))
    await user.click(await within(root).findByRole('button', { name: 'Dismiss' }))
    expect(document.querySelector('[data-started]')).toBeNull()
    expect(root).toHaveFocus()
  })

  it('gives the focus back to the button that opened the cancel dialog', async () => {
    const user = userEvent.setup()
    mountWave9(PATH, world())
    const root = await panel()
    const button = within(action(root, 'cancel-query')).getByRole('button')
    await user.click(button)
    await screen.findByRole('alertdialog')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(button).toHaveFocus())
  })

  it('still says that a cancel started when the session has left the filter', async () => {
    const user = userEvent.setup()
    const w = world()
    mountWave9(`${PATH}?state=active`, w)
    const root = await panel()
    await user.click(within(action(root, 'cancel-query')).getByRole('button'))
    const dialog = await screen.findByRole('alertdialog')
    w.sessions = [session({ state: 'idle', queryStart: null })]
    await user.click(within(dialog).getByRole('button', { name: 'Cancel query' }))
    await waitFor(() => expect(root).not.toBeInTheDocument())
    expect(document.querySelector(`[data-started="${OPERATION}"]`)).toHaveTextContent(
      'Cancel requested for PID 101.',
    )
    const dismiss = screen.getByRole('button', { name: 'Dismiss' })
    await user.click(dismiss)
    expect(document.querySelector('[data-started]')).toBeNull()
    expect(document.body).not.toHaveFocus()
  })

  it('has no axe violations', async () => {
    mountWave9(PATH, world())
    await panel()
    expect(await axeViolations(document.body)).toEqual([])
  })
})
