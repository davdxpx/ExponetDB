import { isKeyStateFilter, type KeyStateFilter } from './api-keys-model.ts'

/** The key filter of the overview as a URL parameter (`?keys=expiring`); "all" is not written. */
export interface ServiceAccountsSearch {
  readonly keys?: Exclude<KeyStateFilter, 'all'>
}

export function serviceAccountsSearch(
  raw: Readonly<Record<string, unknown>>,
): ServiceAccountsSearch {
  const keys = raw['keys']
  return typeof keys === 'string' && isKeyStateFilter(keys) && keys !== 'all' ? { keys } : {}
}
