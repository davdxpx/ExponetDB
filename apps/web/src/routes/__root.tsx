import { createRootRoute, Outlet, useRouterState } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { RouteErrorPage } from '../app/error-page.tsx'
import { titleOf } from '../app/title.ts'
import { catalogPathOf } from '../lib/i18n/chunks.ts'
import { loadCatalog, t } from '../lib/i18n/i18n.ts'
import { NotFoundPage } from '../shell/not-found.tsx'

/**
 * The root of the client routes. A path no route knows renders "page not
 * found" in the page (the server answers every page path with the app,
 * ADR-0031); it never redirects and never shows the address it was given.
 * Signed-in paths below the shell are caught by `_app/$` first, so the shell,
 * its command menu and its shortcuts stay. A route that fails to render shows the crash page
 * (`RouteErrorPage`): the router's own fallback prints the exception's message, and the root
 * has one too, so a tree built without `createAppRouter` never shows it.
 */
/**
 * The catalog chunks a path needs load before its page renders, on every navigation and
 * preload, beside the page's own code (`chunks.ts`, `i18n.ts`). `beforeLoad` runs before each
 * match; a root `loader` could be served stale while a new page renders without its words. The
 * chunks follow the matched routes, not the typed address: the router matches without regard
 * to case (REV-WEB-CATALOG-SPLIT F-1). The options arrive untyped: typing the root's own
 * matches from inside the root route is circular for the compiler; the router passes them.
 */
function loadRouteCatalog(options: unknown): Promise<void> {
  const { location, matches, preload } = options as {
    readonly location: { readonly pathname: string }
    readonly matches: ReadonlyArray<{ readonly routeId: string }>
    readonly preload: boolean
  }
  return loadCatalog(
    catalogPathOf(
      matches.map((match) => match.routeId),
      location.pathname,
    ),
    { preload },
  )
}

export const Route = createRootRoute({
  beforeLoad: (options) => loadRouteCatalog(options),
  errorComponent: RouteErrorPage,
  component: () => (
    <>
      <DocumentTitle />
      <NavigationProgress />
      <Outlet />
    </>
  ),
  notFoundComponent: () => <NotFoundPage landmark />,
})

/** Keeps `document.title` on "<Page> · ExponetDB" for the current page (`src/app/title.ts`). */
function DocumentTitle(): ReactNode {
  const title = useRouterState({
    select: (state) =>
      titleOf(
        state.location.pathname,
        state.matches.map((match) => match.staticData?.title),
      ),
  })
  useEffect(() => {
    document.title = title
  }, [title])
  return null
}

/** How long a navigation may take before the progress bar shows, so a fast one never flickers. */
const PROGRESS_DELAY_MS = 150

/**
 * A thin bar at the top while the router loads the next page: its catalog chunks and its code
 * (REV-WEB-CATALOG-SPLIT F-5: a slow chunk kept the previous page up with no sign). It shows
 * after a short delay and names itself for a reader; its words are in the core.
 */
export function NavigationProgress(): ReactNode {
  const loading = useRouterState({ select: (state) => state.isLoading })
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!loading) {
      setShown(false)
      return
    }
    const timer = setTimeout(() => setShown(true), PROGRESS_DELAY_MS)
    return () => clearTimeout(timer)
  }, [loading])
  if (!shown) return null
  return (
    <div
      role="progressbar"
      aria-label={t('nav.loading')}
      data-navigation-progress=""
      className="fixed inset-x-0 top-0 z-50 h-0.5 animate-pulse bg-foreground"
    />
  )
}
