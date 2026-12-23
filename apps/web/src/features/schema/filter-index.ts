import type { SchemaObject } from '@exponetdb/sdk/operations'
import type { PlanWords } from '../sql/plan-words.ts'
import type { FilterOp, RowFilter } from './search.ts'

/** The operators an ordinary index can answer; `<>` and a search inside a text are not among them. */
const INDEXABLE: ReadonlySet<FilterOp> = new Set(['=', '<', '<=', '>', '>=', 'IS NULL'])

/** The first column of `USING btree (a, b)` or `PRIMARY KEY (a, b)`; an expression has none. */
const FIRST_COLUMN = /^[^(]*\(\s*("(?:[^"]|"")*"|[a-z_][a-z0-9_$]*)(?=[\s,)])/

export function leadingColumn(definition: string): string | undefined {
  const using = definition.search(/ USING [a-z_]+ \(/)
  const found = FIRST_COLUMN.exec(using < 0 ? definition : definition.slice(using))?.[1]
  if (found === undefined) return undefined
  return found.startsWith('"') ? found.slice(1, -1).replaceAll('""', '"') : found
}

/**
 * The filtered columns no index starts with, when that is what makes the read
 * dear: the plan walks through the table without an index condition, and the
 * read is more than a light one. Nothing for a view (its tables have the
 * indexes) and nothing when the indexes were not read.
 */
export function unindexedFilters(
  object: SchemaObject,
  filters: readonly RowFilter[],
  words: PlanWords,
): readonly string[] {
  if (object.ref.kind !== 'table' && object.ref.kind !== 'materialized_view') return []
  if (words.weight === 'light' || object.indexes === null) return []
  if (words.reads.some((read) => read.how === 'index' || read.how === 'index_checked')) return []
  const keys = (object.constraints ?? []).filter(
    (entry) => entry.type === 'primary_key' || entry.type === 'unique',
  )
  const leading = new Set(
    [...object.indexes, ...keys].map((entry) => leadingColumn(entry.definition)),
  )
  const columns = new Set((object.columns ?? []).map((column) => column.name))
  return [
    ...new Set(
      filters
        .filter(([column, op]) => INDEXABLE.has(op) && columns.has(column) && !leading.has(column))
        .map(([column]) => column),
    ),
  ]
}
