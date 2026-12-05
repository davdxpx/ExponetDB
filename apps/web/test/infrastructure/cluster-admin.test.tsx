import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { CLUSTER, cluster, mountApp, NODE, node, PLAN, World } from './support.tsx'

afterEach(cleanup)

const DETAIL = `/infrastructure/clusters/${CLUSTER}`

function slot(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const element = document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
    if (element === null) throw new Error(`no ${name}`)
    return element
  })
}

describe('the administration of a cluster', () => {
  it('declares the memory limit as a plan and opens it', async () => {
    const user = userEvent.setup()
    const world = new World()
    const { router } = mountApp(DETAIL, world)
    await user.click(
      within(await slot('memory-limit')).getByRole('button', { name: 'Declare memory limit' }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Declare the memory limit' })
    // Nothing is preselected: the page cannot read the declared value (REV-WEB1 P2-4).
    expect(within(dialog).getByLabelText('PostgreSQL runs with')).toHaveValue('')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(within(dialog).getByText('Choose what is true on the host.')).toBeVisible()
    expect(world.changes).toHaveLength(0)
    await user.selectOptions(within(dialog).getByLabelText('PostgreSQL runs with'), 'overcommit')
    expect(within(dialog).getByText('The host runs vm.overcommit_memory=2.')).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(world.changes).toEqual([
      {
        method: 'POST',
        path: `/api/v1/clusters/${CLUSTER}/memory-limit`,
        body: { memoryLimit: 'overcommit' },
      },
    ])
  })

  it('returns the focus to its button when the dialog is canceled (REV-WEB1 P1-3)', async () => {
    const user = userEvent.setup()
    mountApp(DETAIL, new World())
    const button = within(await slot('memory-limit')).getByRole('button', {
      name: 'Declare memory limit',
    })
    // A keyboard user opens it from the button (the case WCAG 2.4.3 is about).
    button.focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('dialog', { name: 'Declare the memory limit' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(button).toHaveFocus())
    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(button).toHaveFocus())
  })

  it('offers the agent adoption only for an external cluster', async () => {
    mountApp(DETAIL, new World())
    await slot('memory-limit')
    expect(document.querySelector('[data-slot="agent-adoption"]')).toBeNull()
  })

  it('adopts an external cluster only after the one-way acknowledgement, with a chosen node', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.clusters = [cluster({ managementMode: 'external' })]
    world.nodes = [node()]
    const { router } = mountApp(DETAIL, world)
    await user.click(
      within(await slot('agent-adoption')).getByRole('button', {
        name: 'Adopt with the node agent',
      }),
    )
    const dialog = await screen.findByRole('dialog', {
      name: 'Adopt the cluster with the node agent',
    })
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(within(dialog).getByText('Confirm that the adoption cannot be undone.')).toBeVisible()
    expect(world.changes).toHaveLength(0)
    await waitFor(() =>
      expect(within(dialog).getByRole('option', { name: NODE })).toBeInTheDocument(),
    )
    await user.selectOptions(within(dialog).getByLabelText('Node'), NODE)
    await user.click(within(dialog).getByRole('checkbox'))
    expect(await axeViolations()).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(world.changes[0]).toEqual({
      method: 'POST',
      path: `/api/v1/clusters/${CLUSTER}/agent-adoption`,
      body: { acknowledgeOneWay: true, nodeId: NODE },
    })
  })

  it('shows a refusal with its details in the dialog', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.failures.set('POST /api/v1/clusters', {
      status: 403,
      code: 'SCOPE_INSUFFICIENT',
      message: 'The grant lacks a scope.',
    })
    mountApp(DETAIL, world)
    await user.click(
      within(await slot('memory-limit')).getByRole('button', { name: 'Declare memory limit' }),
    )
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByLabelText('PostgreSQL runs with'), 'none')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('SCOPE_INSUFFICIENT')
  })

  it('names the value declared today when the cluster read carries it, and still preselects nothing', async () => {
    const user = userEvent.setup()
    for (const [declared, text] of [
      ['overcommit', 'Declared today: Strict overcommit on the host.'],
      [null, 'No memory limit is declared for this cluster yet.'],
      [undefined, 'This page cannot read the value declared today.'],
    ] as const) {
      const world = new World()
      world.clusters = [declared === undefined ? cluster() : cluster({ memoryLimit: declared })]
      mountApp(DETAIL, world)
      await user.click(
        within(await slot('memory-limit')).getByRole('button', { name: 'Declare memory limit' }),
      )
      const dialog = await screen.findByRole('dialog')
      expect(dialog.querySelector('[data-declared]')).toHaveTextContent(text)
      expect(within(dialog).getByLabelText('PostgreSQL runs with')).toHaveValue('')
      cleanup()
    }
  })

  it('needs registry.manage for the whole installation, not for one product (REV-WEB1 P2-3)', async () => {
    const world = new World()
    world.permissionScopes.set('registry.manage', [
      { kind: 'product', productId: 'prd_01M4S9000000000000000000P1' },
    ])
    mountApp(DETAIL, world)
    const button = within(await slot('memory-limit')).getByRole('button', {
      name: 'Declare memory limit',
    })
    expect(button).toBeDisabled()
  })

  it('names the missing permission and offers nothing on a retired cluster', async () => {
    const world = new World()
    world.permissions = []
    mountApp(DETAIL, world)
    const button = within(await slot('memory-limit')).getByRole('button', {
      name: 'Declare memory limit',
    })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(/registry\.manage/)
    cleanup()
    const retired = new World()
    retired.clusters = [cluster({ state: 'retired' })]
    mountApp(DETAIL, retired)
    expect(
      await screen.findByText('A retired cluster has nothing left to administer.'),
    ).toBeVisible()
  })
})
