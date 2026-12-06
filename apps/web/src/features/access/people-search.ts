import type { IdentityStateFilter } from './people-keys.ts'

/**
 * The filters of the people list as URL parameters (`/access/people?q=…&state=…`): a value is
 * kept only when it has the shape the page takes, so a link can never put anything else into a
 * request or onto the page. `state` is the API's own filter; `q` filters the read in the page.
 */
export interface PeopleSearch {
  readonly q?: string
  readonly state?: Exclude<IdentityStateFilter, 'all'>
}

const STATES = ['invited', 'active', 'disabled', 'erased'] as const
const Q_MAX = 200

/** The validated search (the router's `validateSearch`): an unknown shape is dropped, never echoed. */
export function peopleSearch(raw: Readonly<Record<string, unknown>>): PeopleSearch {
  const search: { q?: string; state?: PeopleSearch['state'] } = {}
  const q = raw['q']
  if (typeof q === 'string') {
    const text = q.trim()
    if (text !== '' && text.length <= Q_MAX && !/\p{Cc}/u.test(text)) search.q = text
  }
  const state = raw['state']
  if (typeof state === 'string' && (STATES as readonly string[]).includes(state)) {
    search.state = state as PeopleSearch['state']
  }
  return search
}
