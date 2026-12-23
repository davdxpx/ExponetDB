import { createFileRoute } from '@tanstack/react-router'
import { ActivityPage } from '../../../../../../features/activity/activity-page.tsx'
import { timelineSearch } from '../../../../../../features/activity/timeline.ts'

/** `/t/<product>/<project>/<environment>/activity[?show=changes|problems]`: an allowlist value. */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/activity')({
  validateSearch: timelineSearch,
  component: ActivityRoute,
})

function ActivityRoute() {
  const search = Route.useSearch()
  return <ActivityPage search={search} />
}
