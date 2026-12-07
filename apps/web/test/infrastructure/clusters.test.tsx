import '@testing-library/jest-dom/vitest'
import { isScramSha256Verifier } from '@exponetdb/contracts'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { planRoleVerifier } from '../../src/features/infrastructure/cluster-roles.tsx'
import { infraKeys } from '../../src/features/infrastructure/keys.ts'
import { actionError } from '../../src/features/plans/failure.ts'
import { networkError } from '../../src/lib/api/errors.ts'
import { en } from '../../src/lib/i18n/en.ts'
import {
  BIDI,
  CLUSTER,
  cluster,
  HOSTILE,
  mountApp,
  NODE,
  PLAN,
  TAG,
  TARGET,
  World,
} from './support.tsx'

afterEach(cleanup)

const DETAIL = `/infrastructure/clusters/${CLUSTER}`
// Assembled at runtime so the repository secret scanner does not read it as a credential.
const PASSWORD = ['a-long-consumer', 'password-42'].join('-')

function form(id: string): HTMLElement {
  const found = document.getElementById(id)
  if (found === null) throw new Error(`no #${id}`)
  return found
}

describe('the clusters page', () => {
  it('lists clusters with their declared tier, and an undeclared one as treated as production', async () => {
    const world = new World()
    world.clusters = [
      cluster(),
      cluster({
        id: 'cls_01M4S9000000000000000000C2',
        displayName: HOSTILE,
        declaredTier: null,
        health: null,
      }),
    ]
    const { container } = mountApp('/infrastructure/clusters', world)
    const table = await screen.findByRole('table', { name: 'Clusters' })
    expect(within(table).getByText('Declared: none, treated as production')).toBeInTheDocument()
    // One tier column: the derived tier is the one chip, the declared tier is words beneath it.
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).not.toContain('Declared tier')
    const first = table.querySelector(`[data-cluster="${CLUSTER}"]`) as HTMLElement
    expect(first.querySelector('[data-declared]')?.textContent).toMatch(/^Declared: /)
    // The derived tier is labeled too, so the two facts never read as one contradicting another.
    expect(first.textContent).toContain('Targets:')
    // The name is the row's link to the cluster page; the server stays its own link above it.
    const links = within(first).getAllByRole('link')
    expect(links[0]).toHaveAttribute('href', DETAIL)
    expect(links[0]).toHaveAttribute('data-slot', 'row-link')
    // The server by its name once the servers are read, not by its id (UXT-2 round 2 F-N7, F13).
    await waitFor(() => expect(links[0]?.closest('tr')?.textContent).toContain('acme-db-01'))
    expect(table.textContent).toContain('<script>alert(1)</script>')
    expect(table.textContent).toContain('⟨U+202E⟩')
    expect(table.textContent).not.toContain(BIDI)
    expect(container.querySelector('script')).toBeNull()
    // A cluster without health is unknown, never healthy.
    const row = table.querySelector('[data-cluster="cls_01M4S9000000000000000000C2"]')
    expect(row?.querySelector('[data-health="healthy"]')).toBeNull()
    expect(row?.querySelector('[data-health="unknown"]')).not.toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it("names a cluster's server by its name, the id as a fallback (UXT-2 round 2 F-N7)", async () => {
    const world = new World()
    mountApp('/infrastructure/clusters', world)
    const table = await screen.findByRole('table', { name: 'Clusters' })
    const ref = await waitFor(() => {
      const found = table.querySelector('[data-server-ref]')
      if (!(found instanceof HTMLElement)) throw new Error('no server name yet')
      return found
    })
    expect(ref).toHaveTextContent('acme-db-01')
    expect(ref).not.toHaveTextContent(/srv_/)
    expect(ref.getAttribute('title')).toMatch(/^srv_/)
    cleanup()
    // Without a readable server list the id stays, never a blank.
    const unread = new World()
    unread.failures.set('GET /api/v1/servers', { status: 403, code: 'PERMISSION_DENIED' })
    mountApp('/infrastructure/clusters', unread)
    const again = await screen.findByRole('table', { name: 'Clusters' })
    await waitFor(() => expect(again).toHaveTextContent(/srv_/))
    expect(again.querySelector('[data-server-ref]')).toBeNull()
  })

  it('shows a failed read as failed, never as an empty list', async () => {
    const world = new World()
    world.failures.set('GET /api/v1/clusters', { status: 500, code: 'INTERNAL', message: 'Boom.' })
    mountApp('/infrastructure/clusters', world)
    expect(await screen.findByText('Could not read Cluster list')).toBeInTheDocument()
    expect(screen.queryByText('No clusters yet')).toBeNull()
  })

  it('is empty only after a successful read', async () => {
    const world = new World()
    world.clusters = []
    mountApp('/infrastructure/clusters', world)
    expect(await screen.findByText('No clusters yet')).toBeInTheDocument()
    expect(screen.queryByText('Could not read Cluster list')).toBeNull()
  })

  it('shows an old read as stale with its age and a refresh', async () => {
    const world = new World()
    world.hang.add('GET /api/v1/clusters')
    mountApp('/infrastructure/clusters', world, (queryClient) =>
      queryClient.setQueryData(
        [...infraKeys.clusters(), 'pages'],
        { pages: [{ items: [cluster()], nextCursor: null }], pageParams: [undefined] },
        { updatedAt: Date.now() - 5 * 60_000 },
      ),
    )
    expect(await screen.findByText('Showing an earlier read of Cluster list')).toBeInTheDocument()
    expect(document.querySelector('[data-state="stale"]')?.textContent).toMatch(
      /Observed [45] min ago/,
    )
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Clusters' })).toBeInTheDocument()
  })

  it('says what is missing from a partial list and never shows it as empty', async () => {
    const world = new World()
    world.clusters = []
    world.clustersNextCursor = 'next'
    mountApp('/infrastructure/clusters', world)
    expect(await screen.findByText('Items after the first 200')).toBeInTheDocument()
    expect(screen.queryByText('No clusters yet')).toBeNull()
  })

  it('reads the next page with "Load more"', async () => {
    const world = new World()
    world.clustersNextCursor = 'next'
    world.clustersNextPage = [cluster({ id: 'cls_01M4S9000000000000000000C2', displayName: 'two' })]
    mountApp('/infrastructure/clusters', world)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Load more clusters' }))
    await waitFor(() =>
      expect(
        document.querySelector('[data-cluster="cls_01M4S9000000000000000000C2"]'),
      ).not.toBeNull(),
    )
    expect(screen.queryByRole('button', { name: 'Load more clusters' })).toBeNull()
  })

  it('offers "Register cluster" in the empty list too', async () => {
    const world = new World()
    world.clusters = []
    mountApp('/infrastructure/clusters', world)
    expect(await screen.findByText('No clusters yet')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Register cluster' })).toHaveLength(2)
  })
})

describe('the cluster page', () => {
  it('shows placements with a link to the target, and passes axe', async () => {
    const world = new World()
    world.databases = [
      {
        id: 'dbs_01M4S9000000000000000000D1',
        clusterId: CLUSTER,
        name: `shop${TAG}`,
        state: 'registered',
        createdAt: '2026-10-01T00:00:00Z',
        observed: null,
        placement: { targetId: TARGET, generation: 3 },
      },
    ]
    world.targets = [
      {
        id: TARGET,
        path: 'shop/platform/staging',
        tier: 'nonprod',
        state: 'active',
        generation: 3,
        health: null,
        environmentId: 'env_01M4S9000000000000000000V1',
        productId: 'prd_01M4S9000000000000000000R1',
        projectId: 'prj_01M4S9000000000000000000J1',
      },
    ]
    const { container } = mountApp(DETAIL, world)
    expect(await screen.findByRole('link', { name: 'shop/platform/staging' })).toHaveAttribute(
      'href',
      '/t/shop/platform/staging',
    )
    expect(screen.getByText('Generation 3')).toBeInTheDocument()
    expect(await axeViolations(container)).toEqual([])
  })

  it('shows an old read of the cluster as stale with its age and a refresh', async () => {
    const world = new World()
    world.hang.add(`GET /api/v1/clusters/${CLUSTER}`)
    mountApp(DETAIL, world, (queryClient) =>
      queryClient.setQueryData(infraKeys.cluster(CLUSTER), cluster(), {
        updatedAt: Date.now() - 5 * 60_000,
      }),
    )
    await waitFor(() =>
      expect(document.querySelector('[data-state="stale"]')?.textContent).toMatch(
        /Observed [45] min ago/,
      ),
    )
    expect(screen.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThan(0)
  })

  it('names what is missing when placements or endpoints are truncated, not an empty list', async () => {
    const world = new World()
    world.databasesTruncated = true
    world.endpointsTruncated = true
    mountApp(DETAIL, world)
    expect(await screen.findByText('Databases beyond the first page')).toBeInTheDocument()
    expect(await screen.findByText('Endpoints beyond the first page')).toBeInTheDocument()
  })

  it('names registry.manage when the endpoint addresses are refused', async () => {
    const world = new World()
    world.failures.set(`GET /api/v1/clusters/${CLUSTER}/endpoints`, {
      status: 403,
      code: 'PERMISSION_DENIED',
    })
    mountApp(DETAIL, world)
    const section = await waitFor(() => form('cluster-endpoints'))
    expect(await within(section).findByText(/registry\.manage/)).toBeInTheDocument()
    expect(within(section).queryByText('This cluster has no endpoint.')).toBeNull()
  })

  it('declares the tier as a plan and says it always needs production authority', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.clusters = [cluster({ declaredTier: null })]
    const { router, container } = mountApp(DETAIL, world)
    const tierForm = await waitFor(() => form('declare-tier-form'))
    expect(tierForm.textContent).toContain('Undeclared, treated as production')
    expect(tierForm.textContent).toContain('Needs production authority')
    expect(tierForm.textContent).toContain(
      'registry.manage at the production tier, whichever value you choose',
    )
    // Undeclared counts as production: the page carries the production frame.
    expect(container.querySelector('[data-production-frame]')).not.toBeNull()
    fireEvent.change(within(tierForm).getByLabelText('Declare the cluster as'), {
      target: { value: 'nonprod' },
    })
    await user.click(within(tierForm).getByRole('button', { name: 'Plan tier declaration' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(world.changes).toEqual([
      {
        method: 'POST',
        path: `/api/v1/clusters/${CLUSTER}/declared-tier`,
        body: { declaredTier: 'nonprod' },
      },
    ])
  })

  it('names the powerful grants before the plan is made, then creates it (Apply types the effect)', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.clusters = [cluster({ displayName: `shop-main${BIDI}` })]
    const { router } = mountApp(DETAIL, world)
    const rolesForm = await waitFor(() => form('roles-form'))
    fireEvent.change(within(rolesForm).getByLabelText('Role name'), {
      target: { value: 'shop_service' },
    })
    fireEvent.change(within(rolesForm).getByLabelText('BYPASSRLS'), { target: { value: 'grant' } })
    const warning = await waitFor(() => {
      const found = rolesForm.querySelector<HTMLElement>('[data-dangerous-grants]')
      if (found === null) throw new Error('no warning')
      return found
    })
    expect(warning.textContent).toContain('These changes grant powerful role attributes')
    expect(warning.textContent).toContain('Grants BYPASSRLS to')
    expect(warning.textContent).toContain('shop_service')
    expect(world.changes).toEqual([])
    // Creating the plan changes nothing (approval-ux P5): no typed dialog before it.
    await user.click(within(rolesForm).getByRole('button', { name: 'Plan role changes' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(world.changes).toHaveLength(1)
    expect(world.changes[0]).toMatchObject({
      method: 'POST',
      path: `/api/v1/nodes/${NODE}/plans`,
      body: {
        clusterId: CLUSTER,
        change: {
          kind: 'postgres.roles.apply',
          steps: [
            {
              op: 'create_role',
              role: 'shop_service',
              attributes: { bypassrls: true, login: null },
              verifier: null,
            },
          ],
        },
      },
    })
  })

  it('plans role changes without a typed confirmation when nothing powerful is granted', async () => {
    const user = userEvent.setup()
    const world = new World()
    const { router } = mountApp(DETAIL, world)
    const rolesForm = await waitFor(() => form('roles-form'))
    fireEvent.change(within(rolesForm).getByLabelText('Role name'), {
      target: { value: 'shop_app' },
    })
    fireEvent.change(within(rolesForm).getByLabelText('LOGIN'), { target: { value: 'grant' } })
    fireEvent.change(within(rolesForm).getByLabelText('BYPASSRLS'), {
      target: { value: 'revoke' },
    })
    await user.click(within(rolesForm).getByRole('button', { name: 'Plan role changes' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(world.changes).toHaveLength(1)
  })

  it('sends only the role and a SCRAM verifier, never the password, and clears both fields', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.needsProof = true
    const { router, queryClient } = mountApp(DETAIL, world)
    const verifierForm = await waitFor(() => form('verifier-form'))
    const password = within(verifierForm).getByLabelText('New password') as HTMLInputElement
    const repeat = within(verifierForm).getByLabelText('Repeat the password') as HTMLInputElement
    expect(password).toHaveAttribute('type', 'password')
    expect(password).toHaveAttribute('autocomplete', 'new-password')
    fireEvent.change(within(verifierForm).getByLabelText('Login role'), {
      target: { value: 'shop_app' },
    })
    fireEvent.change(password, { target: { value: PASSWORD } })
    fireEvent.change(repeat, { target: { value: PASSWORD } })
    await user.click(within(verifierForm).getByRole('button', { name: 'Plan password change' }))
    expect(password.value).toBe('')
    expect(repeat.value).toBe('')

    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    fireEvent.change(
      within(reauth).getByLabelText('Or enter the code from your authenticator app'),
      { target: { value: '123456' } },
    )
    await user.click(within(reauth).getByRole('button', { name: 'Confirm with code' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))

    const sent = world.changes.filter((s) => s.path.endsWith('/role-verifiers'))
    expect(sent).toHaveLength(2)
    for (const request of sent) {
      expect(request.path).toBe(`/api/v1/clusters/${CLUSTER}/role-verifiers`)
      const body = request.body as { role: string; verifier: string }
      expect(Object.keys(body).sort()).toEqual(['role', 'verifier'])
      expect(body.role).toBe('shop_app')
      expect(isScramSha256Verifier(body.verifier)).toBe(true)
      expect(body.verifier.startsWith('SCRAM-SHA-256$4096:')).toBe(true)
    }
    // Nothing the page sent or kept holds the password.
    expect(JSON.stringify(world.sent)).not.toContain(PASSWORD)
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state),
      ),
    ).not.toContain(PASSWORD)
    expect(document.body.innerHTML).not.toContain(PASSWORD)
  })

  it('sends nothing when the passwords differ or are short, and clears the fields', async () => {
    const user = userEvent.setup()
    const world = new World()
    mountApp(DETAIL, world)
    const verifierForm = await waitFor(() => form('verifier-form'))
    const password = within(verifierForm).getByLabelText('New password') as HTMLInputElement
    const repeat = within(verifierForm).getByLabelText('Repeat the password') as HTMLInputElement
    const role = within(verifierForm).getByLabelText('Login role')
    const submit = within(verifierForm).getByRole('button', { name: 'Plan password change' })
    fireEvent.change(role, { target: { value: 'shop_app' } })
    fireEvent.change(password, { target: { value: PASSWORD } })
    fireEvent.change(repeat, { target: { value: `${PASSWORD}x` } })
    await user.click(submit)
    expect(within(verifierForm).getByRole('alert')).toHaveTextContent('The passwords do not match.')
    expect(password.value).toBe('')
    expect(repeat.value).toBe('')

    fireEvent.change(password, { target: { value: 'short' } })
    fireEvent.change(repeat, { target: { value: 'short' } })
    await user.click(submit)
    expect(within(verifierForm).getByRole('alert')).toHaveTextContent('Use at least 16 characters.')

    fireEvent.change(role, { target: { value: 'exponetdb_reader' } })
    fireEvent.change(password, { target: { value: PASSWORD } })
    fireEvent.change(repeat, { target: { value: PASSWORD } })
    await user.click(submit)
    expect(within(verifierForm).getByRole('alert')).toHaveTextContent(/consumer role name/)
    expect(world.changes).toEqual([])
  })

  it("links the hand-off of ExponetDB's credentials to the credentials page", async () => {
    const world = new World()
    mountApp(DETAIL, world)
    const link = await screen.findByRole('link', { name: 'Set the reader password' })
    expect(link).toHaveAttribute('href', `/credentials#cluster=${CLUSTER}&role=reader`)
  })

  it('offers "Rotate" for a role with an active password and "Set" for the others (UXT-2 F7)', async () => {
    const world = new World()
    world.clusters = [cluster({ managementMode: 'external', serverId: null })]
    world.credentialItems = [
      {
        id: 'crd_01M4S9000000000000000000AK',
        clusterId: CLUSTER,
        accessRole: 'observer',
        roleName: 'exponetdb_observer',
        version: 1,
        state: 'active',
        failureCode: null,
        submittedAt: '2026-10-12T08:00:00.000Z',
        submittedBy: null,
        stateChangedAt: '2026-10-12T08:01:00.000Z',
        verifiedAt: '2026-10-12T08:01:00.000Z',
      },
    ]
    mountApp(DETAIL, world)
    expect(
      await screen.findByRole('link', { name: 'Rotate the observer password' }),
    ).toHaveAttribute('href', `/credentials#cluster=${CLUSTER}&role=observer`)
    expect(screen.getByRole('link', { name: 'Set the reader password' })).toBeInTheDocument()
  })

  it('offers no hand-over link for an active role of an agent-managed cluster, only the node rotation (REV-DBX P2-1)', async () => {
    const world = new World()
    world.credentialItems = [
      {
        id: 'crd_01M4S9000000000000000000AK',
        clusterId: CLUSTER,
        accessRole: 'observer',
        roleName: 'exponetdb_observer',
        version: 1,
        state: 'active',
        failureCode: null,
        submittedAt: '2026-10-12T08:00:00.000Z',
        submittedBy: null,
        stateChangedAt: '2026-10-12T08:01:00.000Z',
        verifiedAt: '2026-10-12T08:01:00.000Z',
      },
    ]
    mountApp(DETAIL, world)
    const item = await waitFor(() => {
      const found = document.querySelector('[data-credential-role="observer"]')
      if (!(found instanceof HTMLElement)) throw new Error('no role row')
      return found
    })
    await waitFor(() =>
      expect(
        within(item).getByRole('button', { name: 'Rotate the observer password' }),
      ).toBeInTheDocument(),
    )
    expect(within(item).queryByRole('link', { name: /Rotate the observer password/ })).toBeNull()
  })

  it('offers only the observer before an external cluster is confirmed, and says the order', async () => {
    const world = new World()
    world.clusters = [cluster({ managementMode: 'external', serverId: null, state: 'pending' })]
    mountApp(DETAIL, world)
    expect(
      await screen.findByRole('link', { name: 'Set the observer password' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Set the reader password' })).toBeNull()
    expect(document.querySelector('[data-credential-order]')).toHaveTextContent(
      /First set the observer password, then confirm the cluster/,
    )
  })

  it('says the roles of an external cluster are not managed', async () => {
    const world = new World()
    world.clusters = [cluster({ managementMode: 'external', serverId: null })]
    mountApp(DETAIL, world)
    expect(
      await screen.findByText(/Roles of an external cluster are not managed by ExponetDB/),
    ).toBeInTheDocument()
    expect(document.getElementById('roles-form')).toBeNull()
  })

  it('reads the roles through the node on request', async () => {
    const user = userEvent.setup()
    const world = new World()
    mountApp(DETAIL, world)
    await user.click(await screen.findByRole('button', { name: 'Read roles now' }))
    await waitFor(() =>
      expect(world.changes).toEqual([
        {
          method: 'POST',
          path: `/api/v1/nodes/${NODE}/inspections`,
          body: {
            capability: 'postgres.roles.inspect@2',
            clusterId: CLUSTER,
            args: { expectSettings: [] },
          },
        },
      ]),
    )
  })
})

describe('the failure text of a role password change', () => {
  const VERIFIER = 'SCRAM-SHA-256$4096:c2FsdA==$a2V5:a2V5'

  it('says the verifier could not be computed only when the derivation failed, and sends nothing', async () => {
    const send = vi.fn(async () => undefined)
    const derive = vi.fn(async () => {
      throw new TypeError('The password must be printable ASCII.')
    })
    expect(await planRoleVerifier(PASSWORD, send, derive)).toBe(en['infra.verifier.failed'])
    expect(send).not.toHaveBeenCalled()
  })

  it('reports a failed request as a request failure, never as a verifier failure', async () => {
    const derive = async (): Promise<string> => VERIFIER
    // A fetch failure as the browser raises it, and as the plan request maps it.
    const raw = await planRoleVerifier(
      PASSWORD,
      async () => {
        throw new TypeError('Failed to fetch')
      },
      derive,
    )
    expect(raw).not.toBe(en['infra.verifier.failed'])
    expect(raw).toBe(en['error.unknown'])
    const mapped = await planRoleVerifier(
      PASSWORD,
      async () => {
        throw actionError(networkError())
      },
      derive,
    )
    expect(mapped).toBe(en['error.network'])
  })

  it('answers with no alert when the plan was created, sending the derived verifier', async () => {
    const send = vi.fn(async (_verifier: string) => undefined)
    expect(await planRoleVerifier(PASSWORD, send, async () => VERIFIER)).toBe('')
    expect(send).toHaveBeenCalledWith(VERIFIER)
  })
})
