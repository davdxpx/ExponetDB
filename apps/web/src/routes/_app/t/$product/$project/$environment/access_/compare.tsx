import { createFileRoute } from '@tanstack/react-router'
import { AccessComparePage } from '../../../../../../../features/database-access/compare-page.tsx'
import { accessCompareSearch } from '../../../../../../../features/database-access/search.ts'

/**
 * `/t/<product>/<project>/<environment>/access/compare[?to=<environment>&pairs=…]`: who may do what
 * in the databases of two environments. `to` must be a slug; the page checks it against the
 * project's environments before it asks for a comparison.
 */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/access_/compare')({
  validateSearch: accessCompareSearch,
  component: AccessCompareRoute,
})

function AccessCompareRoute() {
  const search = Route.useSearch()
  return <AccessComparePage search={search} />
}
