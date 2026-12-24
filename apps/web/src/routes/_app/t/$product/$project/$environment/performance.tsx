import { createFileRoute } from '@tanstack/react-router'
import { PerformancePage } from '../../../../../../features/wave9/performance-page.tsx'

/**
 * `/t/<product>/<project>/<environment>/performance[?view=tables]`: statement
 * statistics, or the health of tables and indexes. Any other view is dropped.
 */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/performance')({
  validateSearch: (search: Readonly<Record<string, unknown>>): { readonly view?: 'tables' } =>
    search['view'] === 'tables' ? { view: 'tables' } : {},
  component: PerformanceRoute,
})

function PerformanceRoute() {
  return <PerformancePage view={Route.useSearch().view} />
}
