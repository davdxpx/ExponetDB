import { useRef } from 'react'
import type { QueryLike } from '../../lib/query/readable.ts'

/**
 * A read that failed and is asked again stays failed until it answers. The query library calls it
 * pending again on every attempt, so without this the answer on the page, and what a screen
 * reader hears, would go back and forth between "checking" and "failed" at every poll.
 */
export function useSettled<T>(query: QueryLike<T>): QueryLike<T> {
  const failure = useRef<unknown>(undefined)
  if (query.data !== undefined) failure.current = undefined
  else if (query.isError) failure.current = query.error
  return {
    data: query.data,
    dataUpdatedAt: query.dataUpdatedAt,
    isError: query.isError || failure.current !== undefined,
    error: query.isError ? query.error : failure.current,
  }
}
