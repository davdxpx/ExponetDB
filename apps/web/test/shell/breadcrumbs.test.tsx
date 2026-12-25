import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { mountApp, project, World } from '../target/support.tsx'

afterEach(cleanup)

const ULID = `01M4S9${'0'.repeat(19)}A`

/** A person who may read the nodes: the infrastructure pages are offered to them. */
function reader(): World {
  const world = new World()
  world.permissions = ['nodes.read', 'targets.read']
  return world
}

const crumbs = (): Promise<HTMLElement> => screen.findByRole('navigation', { name: 'Breadcrumb' })

function names(nav: HTMLElement): string[] {
  return within(nav)
    .getAllByRole('listitem')
    .map((item) => item.textContent ?? '')
}

describe('the breadcrumbs of detail pages', () => {
  it.each([
    [
      `/changes/plans/pln_${ULID}`,
      ['ExponetDB', 'Changes', 'Plans', `pln_${ULID}`],
      ['/', '/changes', '/changes/plans'],
    ],
    [
      `/changes/operations/op_${ULID}`,
      ['ExponetDB', 'Changes', 'Operations', `op_${ULID}`],
      ['/', '/changes', '/changes/operations'],
    ],
    [
      `/infrastructure/servers/srv_${ULID}`,
      ['ExponetDB', 'Infrastructure', 'Servers', `srv_${ULID}`],
      ['/', '/infrastructure/servers'],
    ],
    [
      `/infrastructure/clusters/cls_${ULID}`,
      ['ExponetDB', 'Infrastructure', 'Clusters', `cls_${ULID}`],
      ['/', '/infrastructure/servers', '/infrastructure/clusters'],
    ],
    [
      `/infrastructure/nodes/nod_${ULID}`,
      ['ExponetDB', 'Infrastructure', 'Nodes', `nod_${ULID}`],
      ['/', '/infrastructure/servers', '/infrastructure/nodes'],
    ],
  ] as const)('shows the trail of %s, linking only the parents', async (path, labels, hrefs) => {
    mountApp(path, reader())
    const nav = await crumbs()
    expect(names(nav)).toEqual([...labels])
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual([...hrefs])
    // The last crumb is the current page and is not a link.
    const current = within(nav).getByText(labels[3])
    expect(current).toHaveAttribute('aria-current', 'page')
    expect(current.closest('a')).toBeNull()
  })

  it('shows the trail of a schema kind below its database', async () => {
    const world = new World()
    project(world)
    mountApp('/t/shop/platform/staging/schema/materialized-views', world)
    const nav = await crumbs()
    expect(names(nav)).toEqual([
      'Databases',
      'shop/platform/staging',
      'Schema',
      'materialized views',
    ])
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/targets', '/t/shop/platform/staging', '/t/shop/platform/staging/schema'])
  })

  it('goes to a parent page through the router when a crumb is followed', async () => {
    const user = userEvent.setup()
    const { router } = mountApp(`/changes/plans/pln_${ULID}`, new World())
    const nav = await crumbs()
    await user.click(within(nav).getByRole('link', { name: 'Plans' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/changes/plans'))
    await screen.findByRole('heading', { level: 1, name: 'Plans' })
    expect(names(await crumbs())).toEqual(['ExponetDB', 'Changes', 'Plans'])
  })

  it('stands in the header once, not again above the page', async () => {
    mountApp(`/changes/plans/pln_${ULID}`, new World())
    const nav = await crumbs()
    expect(screen.getByRole('banner')).toContainElement(nav)
    expect(screen.getByRole('main')).not.toContainElement(nav)
    expect(screen.getAllByRole('navigation', { name: 'Breadcrumb' })).toHaveLength(1)
    expect(screen.getByRole('navigation', { name: 'Changes pages' })).toBeInTheDocument()
  })

  it('shows the whole id above the page where the header has no room for it', async () => {
    mountApp(`/changes/plans/pln_${ULID}`, new World())
    const nav = await crumbs()
    const line = screen.getByRole('main').querySelector('[data-slot="page-id"]')
    expect(line).toHaveTextContent(`pln_${ULID}`)
    expect(line).toHaveClass('lg:hidden')
    expect(line).toHaveAttribute('aria-current', 'page')
    const step = (name: string) => within(nav).getByText(name).closest('li')
    expect(step(`pln_${ULID}`)).toHaveClass('max-lg:hidden')
    expect(step('Changes')).not.toHaveClass('max-md:hidden')
    expect(step('Plans')).not.toHaveClass('max-md:hidden')
  })

  it.each([
    ['/', ['ExponetDB'], ['/']],
    ['/findings', ['ExponetDB', 'Overview', 'Findings'], ['/', '/']],
    ['/changes', ['ExponetDB', 'Changes', 'All changes'], ['/']],
    ['/changes/plans', ['ExponetDB', 'Changes', 'Plans'], ['/', '/changes']],
    ['/approvals', ['ExponetDB', 'Changes', 'Approvals'], ['/', '/changes']],
    ['/infrastructure/servers', ['ExponetDB', 'Infrastructure', 'Servers'], ['/']],
    ['/targets', ['ExponetDB', 'Databases'], ['/']],
    ['/settings/projects', ['ExponetDB', 'Settings', 'Projects'], ['/', '/settings/products']],
    ['/changes/plans/', ['ExponetDB', 'Changes', 'Plans'], ['/', '/changes']],
    ['/targets/register', ['ExponetDB', 'Databases', 'Register database'], ['/', '/targets']],
    ['/account', ['ExponetDB', 'Account', 'Profile'], ['/']],
    ['/account/security', ['ExponetDB', 'Account', 'Security'], ['/', '/account']],
  ] as const)('says where %s is, and links the steps above it', async (path, labels, hrefs) => {
    mountApp(path, reader())
    const nav = await crumbs()
    expect(names(nav)).toEqual([...labels])
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual([...hrefs])
  })

  it.each([
    '/t/shop/platform/staging',
    '/t/shop/platform/staging/locks',
    '/t/shop/platform/staging/schema',
  ])('has no trail on %s, whose place the database bar names', async (path) => {
    const world = new World()
    project(world)
    mountApp(path, world)
    await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull()
  })

  it.each([
    ['/changes/plans/pln_short', 'Plans'],
    [`/changes/plans/op_${ULID}`, 'Plans'],
    [`/changes/operations/OP_${ULID}`, 'Operations'],
    [`/infrastructure/servers/${ULID}`, 'Servers'],
    ['/infrastructure/nodes/nod_%3Cscript%3E', 'Nodes'],
  ])(
    'ends at the list above %s, whose id fails its grammar, and shows nothing of the address',
    async (path, list) => {
      mountApp(path, reader())
      await screen.findByRole('heading', { name: 'Page not found' })
      const nav = await crumbs()
      expect(names(nav).at(-1)).toBe(list)
      expect(within(nav).getByRole('link', { name: list })).toBeInTheDocument()
      expect(nav.querySelector('[aria-current]')).toBeNull()
      expect(document.body.textContent).not.toContain('script')
    },
  )

  it.each([
    '/t/shop/platform/staging/schema/public.users',
    '/t/Shop/platform/staging/schema/tables',
    '/t/shop/%3Cscript%3E/staging/schema/tables',
  ])('shows no trail for %s, whose slug or kind fails its grammar', async (path) => {
    mountApp(path, new World())
    await screen.findByRole('heading', { name: 'Page not found' })
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull()
    expect(document.body.textContent).not.toContain('script')
  })

  it('has no accessibility violations with the trail', async () => {
    mountApp(`/changes/operations/op_${ULID}`, new World())
    await crumbs()
    expect(await axeViolations()).toEqual([])
  })
})
