import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  BIDI,
  CLUSTER,
  mountApp,
  PLAN,
  targetDetailFixture,
  targetFixture,
  World,
} from '../fleet/support.tsx'

afterEach(cleanup)

const PRODUCT = 'prd_01M4S9000000000000000000P1'
const PROJECT = 'prj_01M4S9000000000000000000J1'
const STAGING = 'env_01M4S9000000000000000000E1'
const PRODUCTION = 'env_01M4S9000000000000000000E2'
const DATABASE = 'dbs_01M4S9000000000000000000D1'

async function choose(label: string, value: string): Promise<void> {
  const select = await screen.findByLabelText(label)
  await waitFor(() => expect(select).not.toBeDisabled())
  fireEvent.change(select, { target: { value } })
}

async function fillAll(environment = STAGING): Promise<void> {
  await choose('Product', PRODUCT)
  await choose('Project', PROJECT)
  await choose('Environment', environment)
  await choose('Cluster', CLUSTER)
  await choose('Database', DATABASE)
}

describe('the register target page', () => {
  it('shows an old read of a choice as stale with its age and a refresh, keeping the choices', async () => {
    const world = new World()
    const { queryClient } = mountApp('/targets/register', world)
    const product = await screen.findByLabelText('Product')
    await waitFor(() => expect(within(product).getAllByRole('option').length).toBeGreaterThan(1))
    world.failures.set('GET /api/v1/products', {
      status: 500,
      code: 'INTERNAL',
      message: 'The registry did not answer.',
    })
    await act(async () => {
      await queryClient.refetchQueries()
    })
    await waitFor(() =>
      expect(document.querySelector('[data-state="stale"]')?.textContent).toMatch(
        /Showing an earlier read of .*Observed/,
      ),
    )
    expect(screen.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThan(0)
    expect(within(screen.getByLabelText('Product')).getAllByRole('option').length).toBeGreaterThan(
      1,
    )
  })

  it('offers each choice only after the one it depends on', async () => {
    const world = new World()
    mountApp('/targets/register', world)
    expect(await screen.findByLabelText('Project')).toBeDisabled()
    expect(screen.getByLabelText('Environment')).toBeDisabled()
    expect(screen.getByLabelText('Database')).toBeDisabled()
    expect(world.gets('/environments')).toHaveLength(0)
    await choose('Product', PRODUCT)
    await choose('Project', PROJECT)
    const environment = await screen.findByLabelText('Environment')
    await waitFor(() => expect(within(environment).getAllByRole('option')).toHaveLength(3))
    await choose('Cluster', CLUSTER)
    // Only a database that is registered and placed nowhere can be chosen.
    const database = await screen.findByLabelText('Database')
    await waitFor(() => expect(within(database).getAllByRole('option')).toHaveLength(2))
    expect(within(database).getByRole('option', { name: 'orders' })).toBeInTheDocument()
    expect(within(database).queryByRole('option', { name: 'taken' })).toBeNull()
  })

  it('shows the declared tier of the cluster, and says what an undeclared one means', async () => {
    const world = new World()
    mountApp('/targets/register', world)
    await choose('Cluster', CLUSTER)
    expect(await screen.findByText('This cluster is declared non-production.')).toBeInTheDocument()
    cleanup()
    const prod = new World()
    prod.clusters = [{ ...prod.firstCluster(), declaredTier: 'prod' }]
    mountApp('/targets/register', prod)
    await choose('Cluster', CLUSTER)
    expect(await screen.findByText('This cluster is declared production.')).toBeInTheDocument()
    cleanup()
    const undeclared = new World()
    undeclared.clusters = [{ ...undeclared.firstCluster(), declaredTier: null }]
    mountApp('/targets/register', undeclared)
    await choose('Cluster', CLUSTER)
    expect(
      await screen.findByText(/no declared tier\. It is treated as production/),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/needs production authority to register, whatever the environment says/),
    ).toBeInTheDocument()
  })

  it("links the cluster's own tier section, not the cluster list or the credentials page (UXT-2 F12)", async () => {
    mountApp('/targets/register', new World())
    await choose('Cluster', CLUSTER)
    expect(
      await screen.findByRole('link', { name: "Change this cluster's declared tier on its page" }),
    ).toHaveAttribute('href', `/infrastructure/clusters/${CLUSTER}#cluster-tier`)
    expect(screen.queryByRole('link', { name: 'Open the credentials page' })).toBeNull()
  })

  it('leads from a cluster without a free database to the cluster page to register one (UXT-2 F12)', async () => {
    const world = new World()
    world.databases = world.databases.filter((d) => d.placement !== null)
    mountApp('/targets/register', world)
    await choose('Cluster', CLUSTER)
    const hint = await waitFor(() => {
      const found = document.querySelector('[data-free-database-hint]')
      if (!(found instanceof HTMLElement)) throw new Error('no hint yet')
      return found
    })
    expect(hint).toHaveTextContent('Every registered database of this cluster is already a target')
    expect(
      within(hint).getByRole('link', { name: 'Register a database on the cluster page' }),
    ).toHaveAttribute('href', `/infrastructure/clusters/${CLUSTER}#cluster-placements`)
    cleanup()
    const empty = new World()
    empty.databases = []
    mountApp('/targets/register', empty)
    await choose('Cluster', CLUSTER)
    expect(
      await screen.findByText(/No database of this cluster is registered yet/),
    ).toBeInTheDocument()
  })

  it('offers a database whose registration is not finished, names the target it resumes and refuses another path (UXT-2 round 2 F-N1)', async () => {
    const world = new World()
    const unfinished = 'tgt_01M4S9000000000000000000AC'
    world.databases = world.databases.map((d) =>
      d.placement === null
        ? { ...d, placement: { generation: 1, targetId: unfinished, targetState: 'registered' } }
        : d,
    )
    world.targetDetails.set(
      unfinished,
      targetDetailFixture(targetFixture('shop/platform/production', { state: 'registered' })),
    )
    mountApp('/targets/register', world)
    await choose('Product', PRODUCT)
    await choose('Project', PROJECT)
    await choose('Environment', STAGING)
    await choose('Cluster', CLUSTER)
    expect(
      await screen.findByRole('option', { name: 'orders (registration not finished)' }),
    ).toBeInTheDocument()
    // The other database is a real target: not offered, and the page does not claim all are targets.
    expect(screen.queryByRole('option', { name: /taken/ })).toBeNull()
    expect(document.querySelector('[data-free-database-hint]')).toBeNull()
    await choose('Database', DATABASE)
    const note = await waitFor(() => {
      const found = document.querySelector('[data-unfinished-registration]')
      if (
        !(found instanceof HTMLElement) ||
        !found.textContent?.includes('shop/platform/production')
      )
        throw new Error('no note yet')
      return found
    })
    expect(note).toHaveTextContent('the target shop/platform/production is registered, not active')
    expect(note).toHaveTextContent('The target chosen above is not shop/platform/production')
    await choose('Environment', PRODUCTION)
    await waitFor(() => expect(note).not.toHaveTextContent('The target chosen above is not'))
  })

  it('says next to the summary why a non-production environment registers as production (UXT-2 F12)', async () => {
    const world = new World()
    world.clusters = [{ ...world.firstCluster(), declaredTier: null }]
    mountApp('/targets/register', world)
    await fillAll()
    const reason = await waitFor(() => {
      const found = document.querySelector('[data-tier-reason]')
      if (!(found instanceof HTMLElement)) throw new Error('no reason yet')
      return found
    })
    expect(reason).toHaveTextContent(/the cluster has no declared tier/)
    expect(
      screen.getByText(/only when its cluster is declared non-production too/),
    ).toBeInTheDocument()
  })

  it('offers to create a project when the product has none, only to a person who may plan one', async () => {
    const world = new World()
    world.permissions = ['registry.manage']
    world.projects = []
    mountApp('/targets/register', world)
    await choose('Product', PRODUCT)
    expect(await screen.findByText('This product has no project.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Create a project' })).toHaveAttribute(
      'href',
      '/settings/projects',
    )
    cleanup()

    const plain = new World()
    plain.projects = []
    mountApp('/targets/register', plain)
    await choose('Product', PRODUCT)
    expect(await screen.findByText('This product has no project.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Create a project' })).toBeNull()
  })

  it('does not offer the project link while the project list is unread or has projects', async () => {
    const world = new World()
    world.permissions = ['registry.manage']
    mountApp('/targets/register', world)
    await choose('Product', PRODUCT)
    await screen.findByLabelText('Project')
    expect(screen.queryByRole('link', { name: 'Create a project' })).toBeNull()
    cleanup()

    const failing = new World()
    failing.permissions = ['registry.manage']
    failing.failures.set('GET /api/v1/projects', {
      status: 500,
      code: 'INTERNAL',
      message: 'The registry did not answer.',
    })
    mountApp('/targets/register', failing)
    await choose('Product', PRODUCT).catch(() => undefined)
    expect(await screen.findByText(/Could not read Project/)).toBeInTheDocument()
    expect(screen.queryByText('This product has no project.')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Create a project' })).toBeNull()
  })

  it('summarizes the target and shows the production cue for a production environment', async () => {
    mountApp('/targets/register', new World())
    await fillAll(PRODUCTION)
    const summary = (await screen.findByRole('heading', { name: 'Summary' })).closest('[data-tier]')
    expect(summary).toHaveAttribute('data-tier', 'prod')
    expect(summary?.textContent).toContain('shop')
    expect(summary?.textContent).toContain('production')
    expect(summary?.querySelector('[data-tier="production"]')).not.toBeNull()
    expect(summary?.textContent).toContain('orders')
  })

  it('does not call the server for an incomplete form and names the missing choices', async () => {
    const world = new World()
    mountApp('/targets/register', world)
    await screen.findByLabelText('Product')
    fireEvent.click(screen.getByRole('button', { name: 'Create registration plan' }))
    expect(await screen.findAllByText('Choose one.')).not.toHaveLength(0)
    expect(screen.getByText('Choose every field to see the summary.')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(world.posts('/api/v1/targets')).toHaveLength(0)
  })

  it('asks for confirmation, creates the plan and opens it for review', async () => {
    const world = new World()
    const { router } = mountApp('/targets/register', world)
    await fillAll()
    fireEvent.click(await screen.findByRole('button', { name: 'Create registration plan' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('Create the registration plan?')).toBeInTheDocument()
    // Nothing was sent before the confirmation.
    expect(world.posts('/api/v1/targets')).toHaveLength(0)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    const posts = world.posts('/api/v1/targets')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.body).toEqual({
      projectId: PROJECT,
      environmentId: STAGING,
      databaseId: DATABASE,
    })
  })

  it('shows the production cue in the confirmation of a production registration', async () => {
    mountApp('/targets/register', new World())
    await fillAll(PRODUCTION)
    fireEvent.click(await screen.findByRole('button', { name: 'Create registration plan' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.querySelector('[data-slot="confirm-frame"]')).toHaveAttribute('data-tier', 'prod')
    expect(dialog.textContent).toContain('This changes a production target.')
  })

  it('cancels without sending anything', async () => {
    const world = new World()
    mountApp('/targets/register', world)
    await fillAll()
    fireEvent.click(await screen.findByRole('button', { name: 'Create registration plan' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(world.posts('/api/v1/targets')).toHaveLength(0)
  })

  it('shows the refusal with its code in the dialog and stays on the page', async () => {
    const world = new World()
    world.failures.set('POST /api/v1/targets', {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Production authority is needed.',
    })
    const { router } = mountApp('/targets/register', world)
    await fillAll()
    fireEvent.click(await screen.findByRole('button', { name: 'Create registration plan' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(/Production authority is needed\./)).toBeInTheDocument()
    expect(within(dialog).getByText(/PERMISSION_DENIED/)).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/targets/register')
  })

  it('shows a failed read of the clusters as failed, not as "no cluster"', async () => {
    const world = new World()
    world.failures.set('GET /api/v1/clusters', {
      status: 500,
      code: 'INTERNAL',
      message: 'The registry did not answer.',
    })
    mountApp('/targets/register', world)
    expect(await screen.findByText('The registry did not answer.')).toBeInTheDocument()
    expect(screen.getByText(/Could not read Cluster/)).toBeInTheDocument()
    expect(screen.queryByText('No cluster is registered.')).toBeNull()
    expect(screen.queryByLabelText('Cluster')).toBeNull()
  })

  it('says a list is empty only after a successful read', async () => {
    const world = new World()
    world.clusters = []
    mountApp('/targets/register', world)
    expect(await screen.findByText('No cluster is registered.')).toBeInTheDocument()
  })

  it('shows names with hidden characters as marked text', async () => {
    const world = new World()
    world.clusters = [
      { ...world.firstCluster(), displayName: `main${BIDI}<script>alert(1)</script>` },
    ]
    mountApp('/targets/register', world)
    await fillAll()
    const summary = (await screen.findByRole('heading', { name: 'Summary' })).closest('div')
    await waitFor(() => expect(summary?.textContent).toContain('⟨U+202E⟩'))
    expect(summary?.textContent).not.toContain(BIDI)
    expect(document.querySelector('script')).toBeNull()
  })

  it('has no accessibility violations empty, filled and with the dialog open', async () => {
    mountApp('/targets/register', new World())
    await screen.findByLabelText('Product')
    expect(await axeViolations(document.body)).toEqual([])
    await fillAll(PRODUCTION)
    await screen.findByRole('heading', { name: 'Summary' })
    expect(await axeViolations(document.body)).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Create registration plan' }))
    await screen.findByRole('alertdialog')
    expect(await axeViolations(document.body)).toEqual([])
  })
})
