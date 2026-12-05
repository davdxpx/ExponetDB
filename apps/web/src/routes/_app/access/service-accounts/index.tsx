import { createFileRoute } from '@tanstack/react-router'
import { ServiceAccountsPage } from '../../../../features/access/service-accounts-page.tsx'
import { serviceAccountsSearch } from '../../../../features/access/service-accounts-search.ts'

/**
 * `/access/service-accounts[?keys=…]`: service accounts, each leading to its page (identity.md
 * §5; was `/admin/service-accounts`), with the overview of every API key filtered by `keys`.
 */
export const Route = createFileRoute('/_app/access/service-accounts/')({
  validateSearch: serviceAccountsSearch,
  component: ServiceAccountsRoute,
})

function ServiceAccountsRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <ServiceAccountsPage
      search={serviceAccountsSearch(search)}
      onSearch={(next) => void navigate({ search: next, replace: true })}
    />
  )
}
