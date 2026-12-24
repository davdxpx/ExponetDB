import { createFileRoute } from '@tanstack/react-router'
import { projectRolesSearch } from '../../../features/access/project-roles-model.ts'
import { ProjectRolesPage } from '../../../features/access/project-roles-page.tsx'

/** `/access/project-roles[?scope=prd_…|prj_…]`: the roles in one product or project (authorization.md §3.4). */
export const Route = createFileRoute('/_app/access/project-roles')({
  validateSearch: projectRolesSearch,
  component: ProjectRolesRoute,
})

function ProjectRolesRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <ProjectRolesPage
      scope={search.scope}
      onScope={(scope) => void navigate({ search: { scope }, replace: true })}
    />
  )
}
