import { createFileRoute } from '@tanstack/react-router'
import { ProjectsPage, projectsSearch } from '../../../features/settings/projects-page.tsx'

/** `/settings/projects[?edit=<projectId>]`: projects of the registry; a new one and every change are plans. */
export const Route = createFileRoute('/_app/settings/projects')({
  validateSearch: projectsSearch,
  component: ProjectsRoute,
})

function ProjectsRoute() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <ProjectsPage
      search={projectsSearch(search)}
      onSearch={(next) => void navigate({ search: next })}
    />
  )
}
