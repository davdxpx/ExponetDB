import { createFileRoute } from '@tanstack/react-router'
import { PersonPage } from '../../../../features/access/person-page.tsx'

/**
 * `/access/people/<idn_…>`: one person. The id must match `idn_<ULID>` exactly, else "page not
 * found" renders and nothing is requested.
 */
export const Route = createFileRoute('/_app/access/people/$identityId')({
  component: PersonRoute,
})

function PersonRoute() {
  const { identityId } = Route.useParams()
  return <PersonPage identityId={identityId} />
}
