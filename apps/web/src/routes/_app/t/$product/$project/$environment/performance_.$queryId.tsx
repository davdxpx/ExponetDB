import { createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import {
  isPgQueryId,
  type StatementSearch,
  statementSearch,
} from '../../../../../../features/wave9/statement-model.ts'
import { StatementPage } from '../../../../../../features/wave9/statement-page.tsx'
import { NotFoundPage } from '../../../../../../shell/not-found.tsx'

/**
 * `/t/<product>/<project>/<environment>/performance/<queryId>`: one statement
 * over time. The id is PostgreSQL's `queryid` (a signed 64-bit number); the
 * range and the role live in validated search parameters, so a link carries
 * them and never any statement text.
 */
export const Route = createFileRoute(
  '/_app/t/$product/$project/$environment/performance_/$queryId',
)({
  validateSearch: statementSearch,
  component: StatementRoute,
})

function StatementRoute() {
  const { queryId } = Route.useParams()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const onSearch = useCallback(
    (next: StatementSearch) => void navigate({ search: next, replace: true }),
    [navigate],
  )
  return isPgQueryId(queryId) ? (
    <StatementPage queryId={queryId} search={search} onSearch={onSearch} />
  ) : (
    <NotFoundPage />
  )
}
