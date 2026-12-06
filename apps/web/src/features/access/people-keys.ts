import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import type { ApiClient } from '../../lib/api/client.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { ACCESS_PAGE_LIMIT, ACCESS_POLL_MS, isIdentityId } from './keys.ts'

/**
 * Query keys and options of People, Roles and Connected applications. The
 * cache holds the lists as the server sent them; an invitation link is never
 * in it (it exists only in the answer that issued it, which is not cached).
 */
export const peopleKeys = {
  identities: ['access', 'identities'] as const,
  bindings: ['access', 'role-bindings'] as const,
  roles: ['access', 'roles'] as const,
  grants: (state: string) => ['access', 'grants', state] as const,
  grantsAll: ['access', 'grants'] as const,
}

function pollUnless(error: unknown): number | false {
  const kind = classifyFailure(error).kind
  return kind === 'not_permitted' || kind === 'session' ? false : ACCESS_POLL_MS
}

export type IdentityStateFilter = 'all' | 'invited' | 'active' | 'disabled' | 'erased'

/**
 * The identity list, all states or one (`state` is the API's own filter). The
 * key of a state sits under the list's key, so a change to a person reads
 * every state again.
 */
export function identitiesQuery(client: ApiClient, state: IdentityStateFilter = 'all') {
  return queryOptions({
    queryKey: state === 'all' ? peopleKeys.identities : [...peopleKeys.identities, state],
    queryFn: ({ signal }) =>
      client.operation('listIdentities', {
        query: state === 'all' ? { limit: ACCESS_PAGE_LIMIT } : { state, limit: ACCESS_PAGE_LIMIT },
        signal,
      }),
    refetchInterval: (query) => pollUnless(query.state.error),
  })
}

export function bindingsQuery(client: ApiClient) {
  return queryOptions({
    queryKey: peopleKeys.bindings,
    queryFn: ({ signal }) =>
      client.operation('listRoleBindings', {
        query: { state: 'active', limit: ACCESS_PAGE_LIMIT },
        signal,
      }),
    refetchInterval: (query) => pollUnless(query.state.error),
  })
}

export function rolesQuery(client: ApiClient) {
  return queryOptions({
    queryKey: peopleKeys.roles,
    queryFn: ({ signal }) => client.operation('listRoles', { signal }),
    staleTime: 5 * 60_000,
  })
}

export type GrantFilter = 'active' | 'revoked' | 'expired' | 'all'

/**
 * The grants, page by page through the server's cursor ("Load more"): a grant past the first
 * page can still be found and revoked. A refetch reads the pages loaded so far again.
 */
export function grantsQuery(client: ApiClient, state: GrantFilter) {
  return infiniteQueryOptions({
    queryKey: peopleKeys.grants(state),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      client.operation('listGrants', {
        query: {
          ...(state === 'all' ? {} : { state }),
          limit: ACCESS_PAGE_LIMIT,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        signal,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (query) => pollUnless(query.state.error),
  })
}

/**
 * One identity (`GET /identities/{id}`) for a person's page. Under the identities' key: every
 * change of a person reads it again.
 */
export function identityQuery(client: ApiClient, identityId: string) {
  return queryOptions({
    queryKey: [...peopleKeys.identities, 'one', identityId] as const,
    queryFn: ({ signal }) => client.operation('getIdentity', { params: { identityId }, signal }),
    enabled: isIdentityId(identityId),
    refetchInterval: (query) => pollUnless(query.state.error),
  })
}

/** The active role bindings of one identity (the API's `identity` filter), under the bindings' key. */
export function identityBindingsQuery(client: ApiClient, identityId: string) {
  return queryOptions({
    queryKey: [...peopleKeys.bindings, 'of', identityId] as const,
    queryFn: ({ signal }) =>
      client.operation('listRoleBindings', {
        query: { identity: identityId, state: 'active', limit: ACCESS_PAGE_LIMIT },
        signal,
      }),
    enabled: isIdentityId(identityId),
    refetchInterval: (query) => pollUnless(query.state.error),
  })
}

/** The active grants of one identity (delegated consents and machine grants), under the grants' key. */
export function identityGrantsQuery(client: ApiClient, identityId: string) {
  return queryOptions({
    queryKey: [...peopleKeys.grantsAll, 'of', identityId] as const,
    queryFn: ({ signal }) =>
      client.operation('listGrants', {
        query: { identity: identityId, state: 'active', limit: ACCESS_PAGE_LIMIT },
        signal,
      }),
    enabled: isIdentityId(identityId),
  })
}
