import { createFileRoute } from '@tanstack/react-router'
import { GrantDetailPage } from '../../../../features/break-glass/grant-detail-page.tsx'

/** One break-glass grant: its facts, timeline and post-incident review. */
export const Route = createFileRoute('/_app/settings/break-glass/$grantId')({
  component: GrantDetailRoute,
})

function GrantDetailRoute() {
  const { grantId } = Route.useParams()
  return <GrantDetailPage grantId={grantId} />
}
