import { createFileRoute } from '@tanstack/react-router'
import { clientsSearch } from '../../../../features/access/clients-search.ts'
import { OAuthClientsPage } from '../../../../features/access/oauth-clients-page.tsx'

/** `/access/oauth-clients[?state=…]`: OAuth and MCP clients, each leading to its page (was `/admin/clients`). */
export const Route = createFileRoute('/_app/access/oauth-clients/')({
  validateSearch: clientsSearch,
  component: ClientsRoute,
})

function ClientsRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <OAuthClientsPage
      search={clientsSearch(search)}
      onSearch={(next) => void navigate({ search: next, replace: true })}
    />
  )
}
