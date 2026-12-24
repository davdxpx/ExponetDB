import { createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import { GrowthPage } from '../../../../../../features/wave9/growth-page.tsx'
import { type GrowthSearch, growthSearch } from '../../../../../../features/wave9/history-model.ts'

/** `/t/<product>/<project>/<environment>/performance/growth`: the size of the database and its tables over time. */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/performance_/growth')({
  validateSearch: growthSearch,
  component: GrowthRoute,
})

function GrowthRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const onSearch = useCallback(
    (next: GrowthSearch) => void navigate({ search: next, replace: true }),
    [navigate],
  )
  return <GrowthPage search={search} onSearch={onSearch} />
}
