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
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('SCOPE_INSUFFICIENT')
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
