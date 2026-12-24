import '@testing-library/jest-dom/vitest'
import { ACTIONS, BUILT_IN_ROLES, type BuiltInRoleId, ROUTE_LIST } from '@exponetdb/contracts'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AppProviders } from '../../src/app/providers.tsx'
import { createAppRouter } from '../../src/app/router.ts'
import { createReauthBridge } from '../../src/features/reauth/reauth.tsx'
import { ApiClient } from '../../src/lib/api/client.ts'
import { createQueryClient } from '../../src/lib/query/client.ts'
import type { Me } from '../../src/lib/session/guard.tsx'
import { offeredPermissions } from '../../src/lib/session/holds-at.ts'
import { GLOBAL_NAV, navItemShown, shownSections } from '../../src/shell/navigation.ts'

/**
 * No entry of the menu leads to a refusal. Every page the navigation offers is opened with a
 * server that refuses what the action of the route asks for and the role does not hold, as the
 * contracts say it. A page that needs a permission its entry does not name turns this red.
 */
afterEach(cleanup)

const PRODUCT = 'prd_01JZ0000000000000000000001'
/** Subjects of the installation: a role in one product reaches none of them. */
const OF_THE_INSTALLATION: ReadonlySet<string> = new Set([
  'installation',
  'access',
  'identity',
  'cluster',
  'server',
])
/** This list admits any role and leaves out the clusters it does not reach. */
const ADMITS_ANY_SCOPE: ReadonlySet<string> = new Set(['backup.overview'])

function meWith(role: BuiltInRoleId | undefined, scope: { kind: string; productId?: string }) {
  return {
    identity: {
      id: 'idn_01JZ0000000000000000000000',
      kind: 'human',
      state: 'active',
      label: 'human #2',
      displayName: null,
      email: 'person@example.test',
    },
    session: {},
    bindings: [],
    effectivePermissions: (role === undefined ? [] : BUILT_IN_ROLES[role].permissions).map(
      (permission) => ({ permission, scopes: [scope] }),
    ),
  } as unknown as Me
}

const EMPTY_PAGE = { items: [], nextCursor: null }

function routeOf(pathname: string) {
  const path = pathname.replace(/^\/api\/v1/, '')
  return ROUTE_LIST.find(
    (r) => r.method === 'get' && new RegExp(`^${r.path.replace(/\{\w+\}/g, '[^/]+')}$`).test(path),
  )
}

/** Whether the server refuses this read to the person, by the contract of its route. */
function refuses(me: Me, route: ReturnType<typeof routeOf>): boolean {
  const action = ACTIONS[route?.action as keyof typeof ACTIONS]
  // Neither a session's own reads nor those judged per plan are refused as a whole.
  if (action?.permission.kind !== 'fixed') return false
  const { permission } = action.permission
  const scopes = me.effectivePermissions.find((e) => e.permission === permission)?.scopes ?? []
  const installationOnly =
    OF_THE_INSTALLATION.has(action.subject) && !ADMITS_ANY_SCOPE.has(route?.action ?? '')
  return !scopes.some((s) => s.kind === 'global' || !installationOnly)
}

async function open(
  me: Me,
  path: string,
): Promise<{ text: string; refused: string[]; at: string }> {
  const refused: string[] = []
  const answer = (body: unknown, status: number) => new Response(JSON.stringify(body), { status })
  const fetchFn = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/v1/me') return answer(me, 200)
    const route = routeOf(url.pathname)
    if (refuses(me, route)) {
      refused.push(url.pathname)
      return answer({ code: 'PERMISSION_DENIED', message: 'Not permitted.' }, 403)
    }
    // An empty list where the contract has a list; other reads fail, which is no refusal.
    if (route?.response.schema?.safeParse(EMPTY_PAGE).success) return answer(EMPTY_PAGE, 200)
    return answer({ code: 'NOT_FOUND', message: 'Not found.' }, 404)
  })
  const client = new ApiClient({
    fetch: fetchFn as unknown as typeof fetch,
    cookies: () => '__Host-exdb_csrf=t',
    onSessionGone: vi.fn(),
  })
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }))
  render(
    <AppProviders
      services={{
        queryClient: createQueryClient(),
        client,
        reauth: createReauthBridge(),
        navigate: (to) => void router.navigate({ href: to }),
      }}
    >
      <RouterProvider router={router} />
    </AppProviders>,
  )
  await screen.findByRole('main')
  // The reads of the page and the lines they lead to.
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)))
  const text = screen.getByRole('main').textContent ?? ''
  expect(text).not.toMatch(/Something went wrong/)
  cleanup()
  return { text, refused, at: router.state.location.pathname }
}

const REFUSAL = /You do not have access to|PERMISSION_DENIED|Missing permission/

const ROLES: readonly (BuiltInRoleId | undefined)[] = [
  undefined,
  'admin',
  'operator',
  'developer',
  'viewer',
  'auditor',
]

it.each(ROLES)(
  'leads somebody with the role %s in one product to no refusal',
  async (role) => {
    const me = meWith(role, { kind: 'product', productId: PRODUCT })
    const offered = GLOBAL_NAV.filter((item) => navItemShown(item, offeredPermissions(me)))
    expect(offered.length).toBeGreaterThan(3)
    const dead: string[] = []
    for (const item of offered) {
      const { text, refused } = await open(me, item.path)
      const hit = REFUSAL.exec(text)
      if (hit !== null) dead.push(`${item.path}: ${hit[0]} (${refused.join(', ')})`)
    }
    expect(dead).toEqual([])
  },
  60_000,
)

it('sees the refusal of a page that the navigation does not offer', async () => {
  const me = meWith('viewer', { kind: 'product', productId: PRODUCT })
  expect((await open(me, '/access/connected-apps')).text).toMatch(REFUSAL)
  expect((await open(meWith(undefined, { kind: 'global' }), '/backups')).text).toMatch(REFUSAL)
})

it('goes from the address of a section to its first page the person is offered', async () => {
  const admin = meWith('admin', { kind: 'global' })
  expect((await open(admin, '/settings')).at).toBe('/settings/products')
  expect((await open(admin, '/access')).at).toBe('/access/people')
  // Whoever is not offered the first page goes where the rail takes them, not to a refusal.
  const developer = meWith('developer', { kind: 'product', productId: PRODUCT })
  for (const id of ['settings', 'access'] as const) {
    const rail = shownSections(offeredPermissions(developer)).find((section) => section.id === id)
    const { at, text } = await open(developer, `/${id}`)
    expect(at).toBe(rail?.path)
    expect(text).not.toMatch(REFUSAL)
  }
  expect((await open(developer, '/access')).at).not.toBe('/access/people')
  // Somebody offered no page of the section reads what is missing, never a page that is not there.
  const nobody = await open(meWith(undefined, { kind: 'global' }), '/settings')
  expect(nobody.at).toBe('/settings/products')
  expect(nobody.text).toMatch(REFUSAL)
})
