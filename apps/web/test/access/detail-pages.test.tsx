import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { identityItem, mountApp, oauthClient, serviceAccount, World } from './support.tsx'

afterEach(cleanup)

/**
 * The read states of the Access resource pages (`AccessDetailFrame`, C-28): loading, a failed
 * read as a failure (never "page not found" or an empty page), a refused read naming the
 * permission, an unknown id as "page not found", an earlier read as stale with a refresh.
 */
const ACCOUNT_PATH = (id: string) => `/access/service-accounts/${id}`

describe('the read states of a resource page under Access', () => {
  it('shows a failed read of a service account as failed, never as page not found', async () => {
    const world = new World()
    world.accounts = [serviceAccount()]
    world.failures.set('GET /api/v1/service-accounts/', {
      status: 503,
      code: 'CONTROL_PLANE_DEGRADED',
      message: 'The Control Store is degraded.',
    })
    const id = world.accounts[0]?.id ?? ''
    const { container } = mountApp(ACCOUNT_PATH(id), world)
    expect(
      await screen.findByText('Could not read Service account', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Page not found')).toBeNull()
    expect(document.querySelector('article[data-service]')).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('names the permission when the read is refused', async () => {
    const world = new World()
    world.accounts = [serviceAccount()]
    world.failures.set('GET /api/v1/service-accounts/', { status: 403, code: 'PERMISSION_DENIED' })
    mountApp(ACCOUNT_PATH(world.accounts[0]?.id ?? ''), world)
    expect(await screen.findByText('access.read')).toBeInTheDocument()
    expect(document.querySelector('article[data-service]')).toBeNull()
  })

  it('shows an earlier read as stale with a refresh after a failed refresh, and keeps the page', async () => {
    const world = new World()
    world.accounts = [serviceAccount()]
    const id = world.accounts[0]?.id ?? ''
    const { queryClient } = mountApp(ACCOUNT_PATH(id), world)
    await waitFor(() => expect(document.querySelector('article[data-service]')).not.toBeNull())
    world.failures.set('GET /api/v1/service-accounts/', {
      status: 503,
      code: 'CONTROL_PLANE_DEGRADED',
      message: 'Down.',
    })
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['access', 'service-accounts', 'one', id] })
    })
    expect(
      await screen.findByText('Showing an earlier read of Service account'),
    ).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThan(0)
    expect(document.querySelector('article[data-service]')).not.toBeNull()
  })

  it('is page not found for a person who does not exist, and for an id of another kind', async () => {
    const world = new World()
    world.identities = [identityItem()]
    mountApp('/access/people/idn_01JZ0000000000000000000099', world)
    expect(await screen.findByText('Page not found')).toBeInTheDocument()
    cleanup()
    const other = new World()
    mountApp('/access/people/cli_01JZ0000000000000000000001', other)
    expect(await screen.findByText('Page not found')).toBeInTheDocument()
    expect(other.requests.some((r) => r.path.startsWith('/api/v1/identities/'))).toBe(false)
  })

  it('shows a failed read of a person as failed', async () => {
    const world = new World()
    world.identities = [identityItem()]
    world.failures.set('GET /api/v1/identities/', {
      status: 500,
      code: 'INTERNAL',
      message: 'The server failed.',
    })
    mountApp(`/access/people/${world.identities[0]?.id}`, world)
    expect(
      await screen.findByText('Could not read Person', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Page not found')).toBeNull()
  })
  it('shows a failed read of an OAuth client as failed, and an unknown one as page not found', async () => {
    const world = new World()
    const client = oauthClient()
    world.clients = [client]
    world.failures.set(`GET /api/v1/oauth-clients/${client.id}`, {
      status: 503,
      code: 'CONTROL_PLANE_DEGRADED',
      message: 'Down.',
    })
    mountApp(`/access/oauth-clients/${client.id}`, world)
    expect(
      await screen.findByText('Could not read OAuth client', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    cleanup()
    mountApp('/access/oauth-clients/cli_01JZ0000000000000000000099', new World())
    expect(await screen.findByText('Page not found')).toBeInTheDocument()
  })
})
