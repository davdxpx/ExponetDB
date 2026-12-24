import { createFileRoute } from '@tanstack/react-router'
import { RoleLimitsPage } from '../../../../../../features/wave9/role-limits-page.tsx'

/** `/t/<product>/<project>/<environment>/performance/roles`: connection and time limits per role. */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/performance_/roles')({
  component: RoleLimitsPage,
})
