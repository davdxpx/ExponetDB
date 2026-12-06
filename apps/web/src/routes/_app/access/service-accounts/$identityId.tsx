import { createFileRoute } from '@tanstack/react-router'
import { ServiceAccountPage } from '../../../../features/access/service-account-page.tsx'

/**
 * `/access/service-accounts/<idn_…>`: one service account. The id must match `idn_<ULID>`
 * exactly, else "page not found" renders and nothing is requested.
 */
export const Route = createFileRoute('/_app/access/service-accounts/$identityId')({
  component: ServiceAccountRoute,
})

function ServiceAccountRoute() {
  const { identityId } = Route.useParams()
  return <ServiceAccountPage identityId={identityId} />
}
