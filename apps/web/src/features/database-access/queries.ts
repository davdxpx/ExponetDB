import { queryOptions } from '@tanstack/react-query'
import type { ApiClient } from '../../lib/api/client.ts'
import { isTargetPath } from '../target/params.ts'
import type { RolePair } from './search.ts'

/**
 * Each answer reads the whole catalog of the database, so an open page does not ask again by
 * itself: it says when it was read and offers to read again.
 */
const options = {
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const

export const accessKeys = {
  all: (path: string) => ['database-access', path] as const,
  role: (path: string, role: string) => ['database-access', path, 'role', role] as const,
  relation: (path: string, name: string) => ['database-access', path, 'relation', name] as const,
  comparison: (left: string, right: string, pairs: readonly RolePair[]) =>
    ['database-access', left, 'compare', right, pairs] as const,
}

export function databaseAccessQuery(client: ApiClient, path: string) {
  return queryOptions({
    queryKey: accessKeys.all(path),
    queryFn: ({ signal }) =>
      client.operation('getDatabaseAccess', { params: { target: path }, signal }),
    enabled: isTargetPath(path),
    ...options,
  })
}

export function roleAccessQuery(client: ApiClient, path: string, role: string) {
  return queryOptions({
    queryKey: accessKeys.role(path, role),
    queryFn: ({ signal }) =>
      client.operation('getRoleAccess', { params: { target: path, role }, signal }),
    enabled: isTargetPath(path),
    ...options,
  })
}

export function relationAccessQuery(client: ApiClient, path: string, qualifiedName: string) {
  return queryOptions({
    queryKey: accessKeys.relation(path, qualifiedName),
    queryFn: ({ signal }) =>
      client.operation('getRelationAccess', { params: { target: path, qualifiedName }, signal }),
    enabled: isTargetPath(path),
    ...options,
  })
}

export function accessComparisonQuery(
  client: ApiClient,
  left: string,
  right: string,
  pairs: readonly RolePair[],
) {
  return queryOptions({
    queryKey: accessKeys.comparison(left, right, pairs),
    queryFn: ({ signal }) =>
      client.operation('createDatabaseAccessComparison', {
        body: {
          left: { target: left },
          right: { target: right },
          ...(pairs.length === 0 ? {} : { rolePairs: pairs }),
        },
        signal,
      }),
    enabled: isTargetPath(left) && isTargetPath(right) && left !== right,
    ...options,
    // It reads two databases: a failure is shown with "Try again" at once.
    retry: false,
  })
}
