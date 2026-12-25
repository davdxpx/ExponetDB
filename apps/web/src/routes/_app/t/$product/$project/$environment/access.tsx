import { createFileRoute } from '@tanstack/react-router'
import { DatabaseAccessPage } from '../../../../../../features/database-access/access-page.tsx'
import { accessSearch } from '../../../../../../features/database-access/search.ts'

/**
 * `/t/<product>/<project>/<environment>/access[?role= | ?relation=]`: every role of the database,
 * one role, or one table. A name is only sent to the server as it is and shown as untrusted text.
 */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/access')({
  validateSearch: accessSearch,
  component: AccessRoute,
})

function AccessRoute() {
  const search = Route.useSearch()
  return <DatabaseAccessPage search={search} />
}
