import { createFileRoute } from '@tanstack/react-router'
import { ClientPage } from '../../../../features/access/client-page.tsx'

/**
 * `/access/oauth-clients/<cli_…>`: one OAuth client. The id must match `cli_<ULID>` exactly,
 * else "page not found" renders and nothing is requested.
 */
export const Route = createFileRoute('/_app/access/oauth-clients/$oauthClientId')({
  component: ClientRoute,
})

function ClientRoute() {
  const { oauthClientId } = Route.useParams()
  return <ClientPage oauthClientId={oauthClientId} />
}
