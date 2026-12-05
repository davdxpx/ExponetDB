import { createFileRoute } from '@tanstack/react-router'
import { exceptionFilterOf } from '../../../../../features/projects/execution-roles-model.ts'
import { ExecutionRolesPage } from '../../../../../features/projects/execution-roles-page.tsx'

/**
 * `/p/<product>/<project>/execution-roles`: the project's execution roles per environment and
 * its declared BYPASSRLS exceptions (ADR-0034); `show` filters the exceptions (`active`, `all`).
 */
export const Route = createFileRoute('/_app/p/$product/$project/execution-roles')({
  staticData: { title: 'executionRoles.title' },
  validateSearch: (search: Record<string, unknown>) => ({
    show: exceptionFilterOf(search['show']),
  }),
  component: ExecutionRolesRoute,
})

function ExecutionRolesRoute() {
  const { product, project } = Route.useParams()
  const { show } = Route.useSearch()
  return <ExecutionRolesPage product={product} project={project} show={show} />
}
