import { createFileRoute } from '@tanstack/react-router'
import { PeoplePage } from '../../../../features/access/people-page.tsx'
import { peopleSearch } from '../../../../features/access/people-search.ts'

/** `/access/people[?q=…&state=…]`: people, each leading to their page (identity.md). */
export const Route = createFileRoute('/_app/access/people/')({
  validateSearch: peopleSearch,
  component: PeopleRoute,
})

function PeopleRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <PeoplePage
      search={peopleSearch(search)}
      onSearch={(next) => void navigate({ search: next, replace: true })}
    />
  )
}
