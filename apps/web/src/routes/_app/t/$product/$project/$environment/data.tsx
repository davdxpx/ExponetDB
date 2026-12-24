import { createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import {
  cleanSearch,
  type SchemaSearch,
  schemaSearch,
} from '../../../../../../features/schema/search.ts'
import { SchemaSearchProvider } from '../../../../../../features/schema/search-context.tsx'
import { TargetSectionPage } from '../../../../../../features/target/section-page.tsx'

/**
 * `/t/<product>/<project>/<environment>/data`: the rows of a table. The chosen
 * table, the name filter, the schema and the sort live in the validated search
 * of the schema browser; a filter of the rows never does, because its value
 * can be a value of a row.
 */
export const Route = createFileRoute('/_app/t/$product/$project/$environment/data')({
  validateSearch: schemaSearch,
  component: DataPage,
})

function DataPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const onSearch = useCallback(
    (next: SchemaSearch, options?: { readonly replace?: boolean }) =>
      void navigate({ search: cleanSearch(next), replace: options?.replace ?? false }),
    [navigate],
  )
  return (
    <SchemaSearchProvider search={search} onSearch={onSearch}>
      <TargetSectionPage section="data" />
    </SchemaSearchProvider>
  )
}
