import { createFileRoute } from '@tanstack/react-router'
import { BreakGlassGrantsPage } from '../../../../features/break-glass/grants-page.tsx'
import { breakGlassSearch } from '../../../../features/break-glass/search.ts'

/**
 * Break-glass: activation (also from the server's `activateUrl`,
 * `?target=…&plan=…`), the person's grants, and for owners and admins every
 * grant with filters, revocation and the emergency stop.
 */
export const Route = createFileRoute('/_app/settings/break-glass/')({
  validateSearch: breakGlassSearch,
  component: BreakGlassRoute,
})

function BreakGlassRoute() {
  const search = Route.useSearch()
  return <BreakGlassGrantsPage search={search} />
}
