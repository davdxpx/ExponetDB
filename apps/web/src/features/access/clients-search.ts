import type { ClientStateFilter } from './keys.ts'

/**
 * The state filter of the OAuth clients list and its URL state. A module of its own, without
 * React, so the route's `validateSearch` does not pull the page into the entry chunk.
 */
export const STATE_FILTERS: readonly ClientStateFilter[] = [
  'all',
  'pending',
  'active',
  'rejected',
  'disabled',
]

export function isStateFilter(value: unknown): value is ClientStateFilter {
  return typeof value === 'string' && (STATE_FILTERS as readonly string[]).includes(value)
}

/** The state filter of the list as a URL parameter (`?state=pending`); another value is dropped. */
export interface ClientsSearch {
  readonly state?: Exclude<ClientStateFilter, 'all'>
}

export function clientsSearch(raw: Readonly<Record<string, unknown>>): ClientsSearch {
  const state = raw['state']
  return isStateFilter(state) && state !== 'all' ? { state } : {}
}
