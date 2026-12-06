import type { GrantFilter } from './people-keys.ts'

export const FILTERS: readonly GrantFilter[] = ['active', 'revoked', 'expired', 'all']

/**
 * The grant filter of the connected applications and its URL state. A module of its own, without
 * React, so the route's `validateSearch` does not pull the page into the entry chunk.
 */
export function isFilter(value: unknown): value is GrantFilter {
  return typeof value === 'string' && (FILTERS as readonly string[]).includes(value)
}

/** The grant filter as a URL parameter (`?state=revoked`); "active" is the default and not written. */
export interface ConnectedAppsSearch {
  readonly state?: Exclude<GrantFilter, 'active'>
}

export function connectedAppsSearch(raw: Readonly<Record<string, unknown>>): ConnectedAppsSearch {
  const state = raw['state']
  return isFilter(state) && state !== 'active' ? { state } : {}
}
