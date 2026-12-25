import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { firstSteps } from '../../src/features/fleet/first-database.tsx'
import { CLUSTER, fleetFixture, mountApp, World } from './support.tsx'

afterEach(cleanup)

const TITLE = 'Connect your first database'

function emptyWorld(): World {
  const world = new World()
  const base = fleetFixture()
  world.fleet = fleetFixture({
    targets: {
      ...base.targets,
      total: 0,
      decommissioned: 0,
      byTier: { prod: 0, nonprod: 0 },
      byHealth: { healthy: 0, degraded: 0, unhealthy: 0, unreachable: 0, unknown: 0, suspended: 0 },
      bySource: { sampled: 0, cached: 0, inferred: 0 },
    },
  })
  world.permissions = ['registry.manage']
  world.projects = []
  world.clusters = []
  return world
}

const step = (id: string): HTMLElement =>
  document.querySelector(`[data-step="${id}"]`) as HTMLElement

describe('the overview without a database', () => {
  it('leads through the four steps, the first open one marked as next', async () => {
    mountApp('/', emptyWorld())
    await screen.findByRole('heading', { name: TITLE })
    await expect.poll(() => step('server').dataset['state']).toBe('open')
    await expect.poll(() => step('project').dataset['state']).toBe('open')
    expect(step('project')).toHaveAttribute('aria-current', 'step')
    expect(document.querySelectorAll('[data-first-database] [aria-current]')).toHaveLength(1)
    expect(within(step('project')).getByRole('link')).toHaveAttribute('href', '/settings/products')
    expect(within(step('server')).getByRole('link')).toHaveAttribute(
      'href',
      '/infrastructure/clusters',
    )
    expect(within(step('database')).getByRole('link')).toHaveAttribute('href', '/targets/register')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('ticks what is there and leads to the one cluster that waits to be confirmed', async () => {
    const world = emptyWorld()
    const filled = new World()
    world.projects = filled.projects
    world.clusters = [{ ...filled.firstCluster(), state: 'pending' }]
    mountApp('/', world)
    await expect.poll(() => step('server')?.dataset['state']).toBe('done')
    await expect.poll(() => step('project').dataset['state']).toBe('done')
    expect(step('server').textContent).toContain('Done')
    expect(step('confirm')).toHaveAttribute('aria-current', 'step')
    expect(within(step('confirm')).getByRole('link')).toHaveAttribute(
      'href',
      `/infrastructure/clusters/${CLUSTER}`,
    )
  })

  it('claims nothing about a step whose list could not be read', async () => {
    const world = emptyWorld()
    world.failures.set('GET /api/v1/clusters', { status: 503, code: 'CONTROL_PLANE_DEGRADED' })
    mountApp('/', world)
    await expect.poll(() => step('project')?.dataset['state']).toBe('open')
    // The client repeats a 503 before it gives up.
    await expect.poll(() => step('server').dataset['state'], { timeout: 15_000 }).toBe('failed')
    expect(step('server').textContent).toContain('Could not be read')
    expect(step('project')).toHaveAttribute('aria-current', 'step')
  }, 20_000)

  it('reads a step that failed again, also on the databases list', async () => {
    const world = emptyWorld()
    world.failures.set('GET /api/v1/clusters', { status: 500, code: 'INTERNAL' })
    mountApp('/targets', world)
    await expect.poll(() => step('server')?.dataset['state'], { timeout: 15_000 }).toBe('failed')
    world.failures.delete('GET /api/v1/clusters')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await expect.poll(() => step('server').dataset['state']).toBe('open')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  }, 20_000)

  it('tells a person who may not register anything whom to ask', async () => {
    const world = emptyWorld()
    world.permissions = ['targets.read']
    mountApp('/', world)
    await screen.findByText('No database is visible to you')
    expect(screen.queryByText(TITLE)).toBeNull()
    expect(world.gets('/api/v1/clusters')).toHaveLength(0)
  })

  it('does not offer the steps to a person who manages one product only', async () => {
    const world = emptyWorld()
    world.permissionScopes.set('registry.manage', [
      { kind: 'product', productId: 'prd_01M4S9000000000000000000P1' },
    ])
    mountApp('/', world)
    await screen.findByText('No database is visible to you')
    expect(screen.queryByText(TITLE)).toBeNull()
  })

  it('is gone once a database is connected, and while the count is only a floor', async () => {
    const world = emptyWorld()
    world.fleet = fleetFixture({
      targets: { ...world.fleet.targets, lowerBound: true, lowerBoundReason: 'partial' },
    })
    mountApp('/', world)
    await screen.findByRole('list', { name: 'What was checked' })
    expect(screen.queryByText(TITLE)).toBeNull()
    cleanup()
    const connected = emptyWorld()
    connected.fleet = fleetFixture({
      targets: { ...connected.fleet.targets, total: 1, byTier: { prod: 0, nonprod: 1 } },
    })
    mountApp('/', connected)
    await screen.findByRole('list', { name: 'What was checked' })
    expect(screen.queryByText(TITLE)).toBeNull()
  })
})

describe('firstSteps', () => {
  it('does not count a retired cluster', () => {
    const steps = firstSteps([], [], [{ id: CLUSTER, state: 'retired' }])
    expect(steps).toMatchObject({ server: 'open', confirmed: 'open', pendingClusterId: undefined })
  })

  it('calls the first step done only when a project has an environment to choose', () => {
    const project = (environments: Parameters<typeof firstSteps>[1]) =>
      firstSteps([{}], environments, []).project
    expect(project([[]])).toBe('open')
    expect(project([[], [{}]])).toBe('done')
    expect(project([[], 'failed'])).toBe('failed')
    expect(project([[], 'loading'])).toBe('loading')
    expect(firstSteps([], [], []).project).toBe('open')
  })

  it('claims nothing about a list that has not answered or failed', () => {
    expect(firstSteps('loading', [], 'failed')).toEqual({
      project: 'loading',
      server: 'failed',
      confirmed: 'failed',
      pendingClusterId: undefined,
    })
  })
})
