import { PageBreadcrumbs } from '@exponetdb/ui-patterns'
import { useRouterState } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { breadcrumbTrail, pageId } from './breadcrumb-trail.ts'

/**
 * The breadcrumb row above a schema kind of a database ("Databases ›
 * shop/platform/staging › Schema › tables"), drawn by the shell from the route
 * that is matched, so the page itself stays as it is. Every other detail page
 * has its trail in the header (`header-path.tsx`); below a wide screen, where
 * the header has no room for an id, the id stands here, whole. A page without a trail, or
 * whose slug or kind fails its grammar, gets no row.
 */
export function ShellBreadcrumbs(): ReactNode {
  const match = useRouterState({ select: (state) => state.matches.at(-1) })
  if (match === undefined) return null
  const id = pageId(match.routeId, match.params)
  if (id !== undefined) {
    return (
      <p
        data-slot="page-id"
        aria-current="page"
        className="border-b border-default px-4 py-2 font-mono text-xs text-foreground-light lg:hidden"
      >
        {id}
      </p>
    )
  }
  if (!match.routeId.startsWith('/_app/t/')) return null
  const params: Readonly<Record<string, unknown>> = match.params
  const trail = breadcrumbTrail(match.routeId, params)
  if (trail === undefined) return null
  return <PageBreadcrumbs items={trail} />
}
