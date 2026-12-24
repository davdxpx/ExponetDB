import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { objectKeyOf, schemaSearch } from '../../src/features/schema/search.ts'
import { mountApp, World } from '../target/support.tsx'

/** The search over everything in the real shell, against the fake server of the target pages. */
beforeEach(() => window.localStorage.clear())
afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

const PAGE = '/settings/notifications'
const ULID = '00000000000000000000000001'
const STAGING = `/api/v1/targets/${encodeURIComponent('shop/platform/staging')}/schema/objects`
const PRODUCTION = `/api/v1/targets/${encodeURIComponent('shop/platform/production')}/schema/objects`

const STREAM = `/api/v1/projects/prj_${ULID}/migrations`
const MIGRATION = '01HZZZZZZZZZZZZZZZZZZZZZ0'

/** The migrations of the project, each with its state in the environments. */
const stream = (bundles: readonly (readonly [string, Record<string, string>])[]) => ({
  projectId: `prj_${ULID}`,
  baselines: [],
  environments: [],
  bundleCount: bundles.length,
  truncated: false,
  bundles: bundles.map(([name, states], index) => ({
    migrationId: `${MIGRATION}${index}`,
    name,
    revision: 1,
    checksum: `sha256:c1:${'0'.repeat(64)}`,
    dependsOn: [],
    states: Object.entries(states).map(([environment, state]) => ({ environment, state })),
  })),
})

/** An environment whose ledger holds rows that are no bundle of the stream. */
const outside = (entriesOutsideStream: number, baselineId: string) => ({
  slug: 'staging',
  mirror: { entriesOutsideStream, baselineId },
})

const page = (items: readonly unknown[], nextCursor: string | null = null) => ({
  items,
  nextCursor,
})
const objects = (
  names: readonly string[],
  over: { complete?: boolean; nextCursor?: string } = {},
) => ({
  items: names.map(table),
  nextCursor: over.nextCursor ?? null,
  total: names.length,
  fingerprint: 'fp1:x',
  complete: over.complete ?? true,
  source: 'live',
  observedAt: new Date().toISOString(),
})
const table = (name: string) => ({
  kind: 'table',
  schema: 'public',
  name,
  signature: null,
  parent: null,
  key: ['public', name],
})

function fleet(): World {
  const world = new World()
  world.permissions = [
    'targets.read',
    'schema.read',
    'nodes.read',
    'access.read',
    'diagnostics.read',
    'migrations.read',
  ]
  const staging = world.add('shop/platform/staging')
  world.add('shop/platform/production', { tier: 'prod' })
  world.answers.set('/api/v1/servers', () =>
    page([{ id: `srv_${ULID}`, displayName: 'orders host', state: 'active' }]),
  )
  world.answers.set('/api/v1/clusters', () => page([]))
  world.answers.set('/api/v1/nodes', () =>
    page([{ id: `nod_${ULID}`, serverId: `srv_${ULID}`, state: 'active' }]),
  )
  world.answers.set('/api/v1/oauth-clients', () =>
    page([{ id: `cli_${ULID}`, name: 'Orders assistant', clientId: 'https://ai.example.test' }]),
  )
  world.answers.set(STREAM, () => stream([['add-orders-index', { staging: 'verified' }]]))
  world.answers.set('/api/v1/identities', () =>
    page([
      {
        id: `idn_${ULID}`,
        kind: 'human',
        state: 'active',
        label: 'ada',
        displayName: 'Ada Orders',
        email: 'ada@example.test',
      },
    ]),
  )
  world.globalFindings = () =>
    page([
      {
        id: `fnd_${ULID}`,
        kind: 'advisor',
        code: 'missing_index',
        severity: 'warning',
        summary: 'orders has no index on customer_id',
        object: 'table public.orders',
        targetId: staging.id,
        targetPath: 'shop/platform/staging',
      },
    ])
  world.answers.set(STAGING, () => objects(['orders']))
  world.answers.set(PRODUCTION, () => objects(['orders']))
  return world
}

async function open(world: World, typed: string) {
  const user = userEvent.setup()
  const { router } = mountApp(PAGE, world)
  await screen.findByRole('heading', { level: 1, name: 'Notifications' })
  await user.keyboard('{Control>}k{/Control}')
  const dialog = await screen.findByRole('dialog')
  await user.type(within(dialog).getByRole('combobox'), typed)
  return { user, router, dialog }
}

describe('the search over everything', () => {
  it('finds tables, servers, people and findings, each in its group', async () => {
    const { dialog } = await open(fleet(), 'orders')
    const tables = await within(dialog).findByRole('group', { name: 'Tables and other objects' })
    await waitFor(() => expect(within(tables).getAllByRole('option')).toHaveLength(2))
    for (const [group, name] of [
      ['Servers, clusters and agents', /orders host.*Server/],
      ['Servers, clusters and agents', /orders host.*Node agent/],
      ['Migrations', /add-orders-index/],
      ['OAuth clients', /Orders assistant/],
      ['People and service accounts', /Ada Orders/],
      ['Open findings', /no index on customer_id/],
    ] as const) {
      const found = within(dialog).getByRole('group', { name: group })
      expect(within(found).getByRole('option', { name })).toBeInTheDocument()
    }
    expect(await axeViolations()).toEqual([])
  })

  it('selects a result that arrives into an empty list, and Enter opens it', async () => {
    const world = fleet()
    world.globalFindings = () => page([])
    const { user, router, dialog } = await open(world, 'staging orders')
    const found = await within(dialog).findByRole('option', { name: /public\.orders/ })
    await waitFor(() => expect(found).toHaveAttribute('aria-selected', 'true'))
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/t/shop/platform/staging/schema/tables'),
    )
    // What the address selects, not how it writes it.
    expect(objectKeyOf(schemaSearch({ ...router.state.location.search }))).toEqual({
      kind: 'table',
      key: ['public', 'orders'],
    })
  })

  it('opens the rows of a table for a person who may read data there', async () => {
    const world = fleet()
    world.permissions = [...world.permissions, 'data.read']
    world.globalFindings = () => page([])
    const { user, router, dialog } = await open(world, 'staging orders')
    await user.click(await within(dialog).findByRole('option', { name: /public\.orders/ }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/t/shop/platform/staging/data'),
    )
    expect(objectKeyOf(schemaSearch({ ...router.state.location.search }))).toEqual({
      kind: 'table',
      key: ['public', 'orders'],
    })
  })

  it('leads to rows only in the database where the person may read them', async () => {
    const world = fleet()
    const reports = world.add('shop/platform/reports')
    world.answers.set(
      `/api/v1/targets/${encodeURIComponent('shop/platform/reports')}/schema/objects`,
      () => objects(['orders']),
    )
    world.permissions = [...world.permissions, 'data.read']
    world.scopes.set('data.read', [{ kind: 'target', targetId: reports.id }])
    for (const [database, page] of [
      ['reports', 'data'],
      ['staging', 'schema/tables'],
    ] as const) {
      const { user, router, dialog } = await open(world, `${database} orders`)
      const hit = await within(dialog).findByRole('option', {
        name: new RegExp(`public\\.orders.*${database}`),
      })
      await user.click(hit)
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/t/shop/platform/${database}/${page}`),
      )
      cleanup()
    }
  })

  it('does not move the selection a person sees when more results arrive', async () => {
    const world = fleet()
    let release: () => void = () => {}
    world.delays.set(STAGING, new Promise<void>((resolve) => (release = resolve)))
    const { dialog } = await open(world, 'staging orders')
    const first = await within(dialog).findByRole('option', { name: /no index on customer_id/ })
    await waitFor(() => expect(first).toHaveAttribute('aria-selected', 'true'))
    release()
    await within(dialog).findByRole('option', { name: /public\.orders/ })
    expect(first).toHaveAttribute('aria-selected', 'true')
  })

  it('opens a database with the keyboard alone', async () => {
    const { user, router, dialog } = await open(fleet(), 'production')
    await within(dialog).findByRole('group', { name: 'Databases' })
    await waitFor(() =>
      expect(
        within(dialog)
          .getAllByRole('option')
          .filter((option) => option.getAttribute('aria-selected') === 'true'),
      ).toHaveLength(1),
    )
    await user.keyboard('{Enter}')
    await waitFor(() => expect(router.state.location.pathname).toBe('/t/shop/platform/production'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('asks for nothing before a person types, and for no table after two letters', async () => {
    const world = fleet()
    const { dialog } = await open(world, 'o')
    expect(world.requests.filter((request) => /servers|schema/.test(request))).toEqual([])
    await userEvent.type(within(dialog).getByRole('combobox'), 'r')
    expect(
      await within(dialog).findByText('Type a longer word to search tables and migrations too.'),
    ).toBeInTheDocument()
    expect(world.requests.filter((request) => request.includes('/schema/'))).toEqual([])
  })

  it('asks only for what the person may read', async () => {
    const world = fleet()
    world.permissions = ['targets.read']
    const { dialog } = await open(world, 'orders')
    expect(
      await within(dialog).findByText('Nothing matches in what you may read.'),
    ).toBeInTheDocument()
    expect(
      world.requests.filter((r) =>
        /servers|clusters|nodes|identities|clients|migrations|findings|schema/.test(r),
      ),
    ).toEqual([])
  })

  it('leads from a pasted id to its page and reads no list', async () => {
    const world = fleet()
    const { user, router, dialog } = await open(world, `op_${ULID}`)
    await user.click(await within(dialog).findByRole('option', { name: new RegExp(ULID) }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/changes/operations/op_${ULID}`),
    )
  })
})

describe('the migrations it finds', () => {
  it('opens the history of a database that has the migration, filtered to it', async () => {
    const { user, router, dialog } = await open(fleet(), 'orders index')
    await user.click(await within(dialog).findByRole('option', { name: /add-orders-index/ }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/t/shop/platform/staging/migrations'),
    )
    expect(router.state.location.search).toMatchObject({ q: `${MIGRATION}0` })
  })

  it('opens what is not applied yet for a migration no database has', async () => {
    const world = fleet()
    world.answers.set(STREAM, () => stream([['drop-old-rows', { staging: 'not_applied' }]]))
    const { user, router, dialog } = await open(world, 'production old rows')
    await user.click(await within(dialog).findByRole('option', { name: /drop-old-rows/ }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/t/shop/platform/production/migrations'),
    )
    expect(router.state.location.search).toMatchObject({ view: 'pending' })
  })

  it('reads a project once, asks for none after two letters, and says when it failed', async () => {
    const world = fleet()
    const reads = () => world.requests.filter((r) => r.includes('/migrations'))
    const { user, dialog } = await open(world, 'or')
    await within(dialog).findByText(/Type a longer word/)
    expect(reads()).toEqual([])
    const field = within(dialog).getByRole('combobox')
    await user.type(field, 'd')
    await within(dialog).findByRole('option', { name: /add-orders-index/ })
    await user.type(field, 'ers')
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(reads()).toHaveLength(1)
    cleanup()
    const down = fleet()
    down.failures.set(STREAM, { status: 503, code: 'CONTROL_PLANE_DEGRADED' })
    const again = await open(down, 'invoices')
    expect(await within(again.dialog).findByRole('alert')).toHaveTextContent(
      'Could not be searched: Migrations. A match may exist there.',
    )
  })

  it.each([
    ['more bundles than one answer lists', { truncated: true }, true],
    ['imported entries it only counts', { environments: [outside(2, 'baseline:start')] }, true],
    ['the baseline alone', { environments: [outside(1, 'baseline:start')] }, false],
  ])('says whether migrations are missing for %s', async (_case, over, said) => {
    const world = fleet()
    world.answers.set(STREAM, () => ({ ...stream([]), ...over }))
    const { dialog } = await open(world, 'invoices')
    const note = /Only part could be read of: Migrations\. A match may be missing\./
    expect(
      await within(dialog).findByText(said ? note : 'Nothing matches your search.'),
    ).toBeInTheDocument()
    if (!said) expect(dialog).not.toHaveTextContent(note)
  })

  it('does not ask for the migrations of a project it may read in one database only', async () => {
    const world = fleet()
    const staging = world.targets.get('shop/platform/staging')
    world.scopes.set('migrations.read', [{ kind: 'target', targetId: staging?.id ?? '' }])
    world.answers.set(STAGING, () => objects([]))
    world.answers.set(PRODUCTION, () => objects([]))
    const { dialog } = await open(world, 'invoices')
    expect(
      await within(dialog).findByText('Nothing matches in what you may read.'),
    ).toBeInTheDocument()
    expect(world.requests.filter((r) => r.includes('/migrations'))).toEqual([])
  })
})

describe('what the search did not look at', () => {
  it('names a database that failed, keeps the rest, and never says nothing matches', async () => {
    const world = fleet()
    world.failures.set(PRODUCTION, { status: 503, code: 'TARGET_UNREACHABLE' })
    world.answers.set(STAGING, () => objects([]))
    const { user, dialog } = await open(world, 'invoices')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Could not be searched: Tables and objects in shop/platform/production. A match may exist there.',
    )
    expect(await within(dialog).findByText('Nothing found so far.')).toBeInTheDocument()
    world.failures.clear()
    world.answers.set(PRODUCTION, () => objects(['invoices']))
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByRole('option', { name: /invoices/ })).toBeInTheDocument()
  })

  it('says what is still being searched', async () => {
    const world = fleet()
    let release: () => void = () => {}
    world.delays.set(PRODUCTION, new Promise<void>((resolve) => (release = resolve)))
    world.answers.set(STAGING, () => objects([]))
    world.answers.set(PRODUCTION, () => objects([]))
    const { dialog } = await open(world, 'invoices')
    expect(
      await within(dialog).findByText(
        'Still searching: Tables and objects in shop/platform/production.',
      ),
    ).toBeInTheDocument()
    expect(within(dialog).queryByText('Nothing matches your search.')).toBeNull()
    release()
    expect(await within(dialog).findByText('Nothing matches your search.')).toBeInTheDocument()
  })

  it('says when a list was cut and when a database is suspended', async () => {
    const world = fleet()
    world.update('shop/platform/production', { state: 'suspended' })
    world.answers.set('/api/v1/identities', () => page([], 'more'))
    const { dialog } = await open(world, 'invoices')
    expect(
      await within(dialog).findByText(
        'Only part could be read of: People. A match may be missing.',
      ),
    ).toBeInTheDocument()
    expect(
      await within(dialog).findByText(
        'Tables of 1 database were not searched, because it is suspended.',
      ),
    ).toBeInTheDocument()
  })

  it('never says nothing matches before it has searched, or when a word is too short', async () => {
    const world = fleet()
    const { user, dialog } = await open(world, 'q')
    const field = within(dialog).getByRole('combobox')
    expect(within(dialog).getByText('Nothing found so far.')).toBeInTheDocument()
    expect(within(dialog).getByText(/one more letter to search everything/)).toBeInTheDocument()
    await user.clear(field)
    await user.type(field, 'qqq')
    // The typing has not rested: no table was asked for yet.
    expect(within(dialog).queryByText('Nothing matches your search.')).toBeNull()
    expect(await within(dialog).findByText('Nothing matches your search.')).toBeInTheDocument()
    for (const short of ['staging zz', 'public.']) {
      await user.clear(field)
      await user.type(field, short)
      expect(await within(dialog).findByText(/Type a longer word/), short).toBeInTheDocument()
      expect(within(dialog).queryByText('Nothing matches your search.'), short).toBeNull()
    }
  })

  it('says which of several words it took for the name when no table was found', async () => {
    const world = fleet()
    world.globalFindings = () => page([])
    const { dialog } = await open(world, 'orders public')
    expect(
      await within(dialog).findByText(/Tables were searched for the name “public”/),
    ).toBeInTheDocument()
    expect(within(dialog).queryByText('Nothing matches your search.')).toBeNull()
  })

  it('says when part of a schema is missing from the answer', async () => {
    const world = fleet()
    world.answers.set(STAGING, () => objects([], { complete: false }))
    const { dialog } = await open(world, 'invoices')
    expect(
      await within(dialog).findByText(/Only part could be read of: .*staging\./),
    ).toBeInTheDocument()
    expect(within(dialog).queryByText('Nothing matches your search.')).toBeNull()
  })
})

describe('what a search asks a database', () => {
  const schemaReads = (world: World) => world.requests.filter((r) => r.includes('/schema/'))

  it('asks each database once while a person goes on typing the same word', async () => {
    const world = fleet()
    const { user, dialog } = await open(world, 'ord')
    await within(dialog).findAllByRole('option', { name: /public\.orders/ })
    await user.type(within(dialog).getByRole('combobox'), 'ers')
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(within(dialog).getAllByRole('option', { name: /public\.orders/ })).toHaveLength(2)
    expect(schemaReads(world)).toHaveLength(2)
  })

  it('asks a database that failed only once while the typing goes on', async () => {
    const world = fleet()
    world.failures.set(PRODUCTION, { status: 503, code: 'TARGET_UNREACHABLE' })
    const { user, dialog } = await open(world, 'ord')
    await within(dialog).findByRole('alert')
    for (const letter of 'ers') {
      await user.type(within(dialog).getByRole('combobox'), letter)
      expect(within(dialog).getByRole('alert')).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 350))
    }
    expect(schemaReads(world).filter((r) => r.includes('production'))).toHaveLength(1)
  })

  it('says more exist, not that something was not searched, when only the list is shortened', async () => {
    const world = fleet()
    world.answers.set(STAGING, () => objects(Array.from({ length: 20 }, (_, i) => `invoices_${i}`)))
    const { dialog } = await open(world, 'invoices')
    expect(await within(dialog).findByText(/8 matches shown, and more exist/)).toBeInTheDocument()
  })

  it('asks again with the whole word when the first answer was cut', async () => {
    const world = fleet()
    world.answers.set(STAGING, (url) =>
      url.searchParams.get('q') === 'invoices'
        ? objects(['invoices'])
        : objects(['inventory'], { nextCursor: 'more' }),
    )
    const { dialog } = await open(world, 'invoices')
    expect(await within(dialog).findByRole('option', { name: /invoices/ })).toBeInTheDocument()
    expect(schemaReads(world)).toHaveLength(3)
  })

  it('drops the hits of the word before, and selects what is left', async () => {
    const world = fleet()
    world.globalFindings = () => page([])
    const { user, dialog } = await open(world, 'orders')
    await within(dialog).findAllByRole('option', { name: /public\.orders/ })
    const field = within(dialog).getByRole('combobox')
    await user.clear(field)
    await user.type(field, 'theme')
    expect(within(dialog).queryByRole('option', { name: /public\.orders/ })).toBeNull()
    await waitFor(() =>
      expect(within(dialog).getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true'),
    )
  })
})
