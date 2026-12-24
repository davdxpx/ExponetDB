import { createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import { ActivityPage } from '../../../../../../features/wave9/activity-page.tsx'
import {
  type ActivitySearch,
  activitySearch,
} from '../../../../../../features/wave9/history-model.ts'

/** `/t/<product>/<project>/<environment>/performance/activity`: connections and lock waits over time. */
export const Route = createFileRoute(
  '/_app/t/$product/$project/$environment/performance_/activity',
)({
  validateSearch: activitySearch,
  component: ActivityRoute,
})

function ActivityRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const onSearch = useCallback(
    (next: ActivitySearch) => void navigate({ search: next, replace: true }),
    [navigate],
  )
  return <ActivityPage search={search} onSearch={onSearch} />
}
