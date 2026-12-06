import '@testing-library/jest-dom/vitest'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { NavigationProgress } from '../../src/routes/__root.tsx'

/**
 * While the router loads the next page (its catalog chunks, its code), a thin progress bar
 * shows after a short delay and leaves when the page is there (REV-WEB-CATALOG-SPLIT F-5).
 */

afterEach(cleanup)

function slowApp(ms: number) {
  let release: () => void = () => {}
  const root = createRootRoute({
    component: () => (
      <>
        <NavigationProgress />
        <Outlet />
      </>
    ),
  })
  const home = createRoute({ getParentRoute: () => root, path: '/', component: () => <p>home</p> })
  const slow = createRoute({
    getParentRoute: () => root,
    path: '/slow',
    beforeLoad: () =>
      new Promise<void>((resolve) => {
        release = resolve
        setTimeout(resolve, ms)
      }),
    component: () => <p>slow page</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([home, slow]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  return { router, release: () => release() }
}

describe('the navigation progress bar', () => {
  it('shows while a slow page loads, named for a reader, and leaves when it is there', async () => {
    const { router, release } = slowApp(10_000)
    render(<RouterProvider router={router} />)
    expect(await screen.findByText('home')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()
    act(() => void router.navigate({ to: '/slow' }))
    const bar = await screen.findByRole('progressbar', { name: 'Loading the page' })
    expect(bar).toBeInTheDocument()
    act(() => release())
    expect(await screen.findByText('slow page')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull())
  })

  it('never shows for a navigation faster than its delay', async () => {
    const { router } = slowApp(0)
    render(<RouterProvider router={router} />)
    expect(await screen.findByText('home')).toBeInTheDocument()
    act(() => void router.navigate({ to: '/slow' }))
    expect(await screen.findByText('slow page')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })
})
