import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A page whose words load beside it never shows a missing one: the page before stays until they
 * are there, and when they cannot be read the crash page says so and "Try again" reads them again.
 * The real root route and the real words of the infrastructure pages; modules are fresh, because
 * the test setup installs the whole catalog into the shared instance.
 */

beforeEach(() => vi.resetModules())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.resetModules()
})

const TITLE = 'infra.servers.title'

async function app() {
  const { CHUNK_LOADERS } = await import('../../src/lib/i18n/chunks.ts')
  const i18n = await import('../../src/lib/i18n/i18n.ts')
  const { Route: root } = await import('../../src/routes/__root.tsx')
  const { infrastructureMessages } = await import('../../src/lib/i18n/messages/infrastructure.ts')
  const waiting: { answer: () => void; fail: () => void }[] = []
  vi.spyOn(CHUNK_LOADERS, 'infrastructure').mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        waiting.push({
          answer: () => resolve({ messages: infrastructureMessages }),
          fail: () => reject(new Error('chunk read failed')),
        })
      }),
  )
  const home = createRoute({ getParentRoute: () => root, path: '/', component: () => <p>home</p> })
  const servers = createRoute({
    getParentRoute: () => root,
    path: '/infrastructure/servers',
    component: () => <h1>{i18n.t(TITLE)}</h1>,
  })
  const router = createRouter({
    routeTree: root.addChildren([home, servers]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  // Every text the page ever showed, not only the one at the end.
  const shown = new Set<string>()
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  )
  const observer = new MutationObserver(() => shown.add(container.textContent ?? ''))
  observer.observe(container, { childList: true, subtree: true, characterData: true })
  await screen.findByText('home')
  act(() => router.history.push('/infrastructure/servers'))
  await waitFor(() => expect(waiting).toHaveLength(1))
  return { waiting, shown }
}

const noRawKey = (shown: ReadonlySet<string>) =>
  expect([...shown].filter((text) => text.includes('infra.'))).toEqual([])

describe('a page whose words are still on their way', () => {
  it('is not drawn before they are there', async () => {
    const { waiting, shown } = await app()
    // Longer than the progress bar waits, so the page before is what a person looks at.
    expect(await screen.findByRole('progressbar')).toBeInTheDocument()
    expect(screen.getByText('home')).toBeInTheDocument()
    expect(screen.queryByRole('heading')).toBeNull()
    act(() => waiting[0]?.answer())
    expect(await screen.findByRole('heading', { name: 'Servers' })).toBeInTheDocument()
    noRawKey(shown)
  })

  it('says that they could not be read, and reads them again on "Try again"', async () => {
    const { waiting, shown } = await app()
    act(() => waiting[0]?.fail())
    const again = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.queryByRole('heading', { name: 'Servers' })).toBeNull()
    expect(
      screen.getByRole('heading', { name: 'This page could not load its words' }),
    ).toBeInTheDocument()
    await userEvent.click(again)
    await waitFor(() => expect(waiting).toHaveLength(2))
    act(() => waiting[1]?.answer())
    expect(await screen.findByRole('heading', { name: 'Servers' })).toBeInTheDocument()
    noRawKey(shown)
  })
})
