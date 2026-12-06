import { ApiError, CLIENT_CODES } from '../api/errors.ts'
import type { Catalog, MessageKey } from './en.ts'
import { coreMessages } from './messages/core.ts'

export type { MessageKey } from './en.ts'

export type MessageParams = Readonly<Record<string, string | number>>

/**
 * The active catalog. The entry chunk holds only the core messages (the crash and not-found
 * pages, errors); the whole catalog is its own chunk, which the root route loads before any page
 * renders (`loadCatalog`), in parallel with the page's own chunk. Keeping it out of the entry is
 * what keeps the entry within its bundle budget (`scripts/budgets.ts`).
 */
let catalog: Readonly<Partial<Record<MessageKey, string>>> = coreMessages
let loading: Promise<void> | undefined
let complete = false

/**
 * Whether the whole catalog is installed. Before it is (or when its chunk failed to load) only
 * the core messages exist; the crash page then says that the page's words could not be loaded
 * instead of claiming the page failed to draw (review REV-WEB-BUNDLE).
 */
export function catalogLoaded(): boolean {
  return complete
}

/** Replaces the active catalog (a later German catalog; tests). */
export function installCatalog(next: Catalog): void {
  catalog = next
  complete = true
  loading = Promise.resolve()
}

/** The earlier name of `installCatalog`, kept for callers on other branches. */
export const useCatalog = installCatalog

/** Loads the whole English catalog once; every later call answers the same promise. */
export function loadCatalog(): Promise<void> {
  loading ??= import('./en.ts').then(
    (module) => {
      catalog = module.en
      complete = true
    },
    (error: unknown) => {
      // A failed chunk read may succeed on the next navigation.
      loading = undefined
      throw error
    },
  )
  return loading
}

const PLURAL_RULES = new Intl.PluralRules('en')
const COUNT_FORMAT = new Intl.NumberFormat('en-US')

/** `{n, plural, one {# project} other {# projects}}`: the form the count selects, `#` is the count. */
const PLURAL = /\{([A-Za-z]+), plural, one \{([^{}]*)\} other \{([^{}]*)\}\}/g

/**
 * The text of a message key with `{name}` placeholders filled and plural forms chosen. A count is
 * written `{n, plural, one {# project} other {# projects}}` (Intl.PluralRules), never as a
 * trailing "s" (TC-066). Placeholders without a value stay visible (a missing parameter is a bug
 * that shows, never a silent blank). The result is plain text; React renders it as text.
 */
export function t(key: MessageKey, params: MessageParams = {}): string {
  // Before the catalog loaded only the core keys exist; any other key shows as itself, a bug
  // that is visible rather than a crash.
  return (catalog[key] ?? key)
    .replace(PLURAL, (whole, name: string, one: string, other: string) => {
      const value = params[name]
      if (typeof value !== 'number') return whole
      return (PLURAL_RULES.select(value) === 'one' ? one : other).replaceAll(
        '#',
        COUNT_FORMAT.format(value),
      )
    })
    .replace(/\{([A-Za-z]+)\}/g, (whole, name: string) => {
      const value = params[name]
      return value === undefined ? whole : String(value)
    })
}

/**
 * What the page shows for an error: the server's catalog message with its
 * stable code, a fixed text for network and unknown failures and for a
 * canceled confirmation, and the retry time for rate limits. Exception text
 * is never shown.
 */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case CLIENT_CODES.NETWORK:
        return t('error.network')
      case CLIENT_CODES.REAUTH_CANCELED:
        return t('reauth.canceled')
      case CLIENT_CODES.RESPONSE_INVALID:
        return t('error.responseInvalid')
      case CLIENT_CODES.UNKNOWN:
        return t('error.unknown')
      case 'RATE_LIMITED':
        if (error.retryAfterSeconds !== undefined) {
          return t('error.rateLimited', { seconds: Math.ceil(error.retryAfterSeconds) })
        }
        break
    }
    return t('error.withCode', { message: error.message, code: error.code })
  }
  if (error instanceof Error && error.name === 'PasskeyCanceled') {
    return t('passkey.canceled')
  }
  return t('error.unknown')
}
