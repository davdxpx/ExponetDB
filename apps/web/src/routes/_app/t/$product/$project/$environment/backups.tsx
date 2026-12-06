import { createFileRoute } from '@tanstack/react-router'
import { TargetBackupsPage } from '../../../../../../features/wave9/backups-page.tsx'

/**
 * `/t/<product>/<project>/<environment>/backups[?repositories=all]`: the protection of the
 * target's cluster, its backups, drills and restores; `repositories=all` lists retired
 * repository records too.
 */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/backups')({
  validateSearch: (search: Record<string, unknown>) => ({
    repositories: search['repositories'] === 'all' ? ('all' as const) : undefined,
  }),
  component: BackupsRoute,
})

function BackupsRoute() {
  const { repositories } = Route.useSearch()
  return <TargetBackupsPage showRetired={repositories === 'all'} />
}
