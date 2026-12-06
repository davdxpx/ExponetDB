import { createFileRoute } from '@tanstack/react-router'
import { ConnectedAppsPage } from '../../../features/access/connected-apps-page.tsx'
import { connectedAppsSearch } from '../../../features/access/connected-apps-search.ts'

/** `/access/connected-apps[?state=…]`: connected applications of every person (`GET /grants`). */
export const Route = createFileRoute('/_app/access/connected-apps')({
  validateSearch: connectedAppsSearch,
  component: ConnectedAppsRoute,
})

function ConnectedAppsRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <ConnectedAppsPage
      search={connectedAppsSearch(search)}
      onSearch={(next) => void navigate({ search: next, replace: true })}
    />
  )
}
