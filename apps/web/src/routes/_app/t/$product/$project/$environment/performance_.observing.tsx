import { createFileRoute } from '@tanstack/react-router'
import { ObservingPage } from '../../../../../../features/wave9/observing-page.tsx'

/** `/t/<product>/<project>/<environment>/performance/observing`: what observing costs the database. */
export const Route = createFileRoute(
  '/_app/t/$product/$project/$environment/performance_/observing',
)({
  component: ObservingPage,
})
