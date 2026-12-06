import { ApiError, CLIENT_CODES } from '../api/errors.ts'
import { CHUNK_LOADERS, CHUNK_NAMES, type ChunkName, chunksForPath } from './chunks.ts'
import type { Catalog, MessageKey } from './en.ts'
import { coreMessages } from './messages/core.ts'

export type { MessageKey } from './en.ts'

export type MessageParams = Readonly<Record<string, string | number>>

/**
 * The active catalog. The entry chunk holds only the core messages (the crash page, the
 * re-authentication dialog, errors); the rest of the catalog is split into chunks by feature
 * (`chunks.ts`), and the root route loads the chunks a path needs before its page renders
 * (`loadCatalog`), beside the page's own code. Keeping them out of the entry, and each under its
 * own ceiling, is what keeps the bundle budgets (`scripts/budgets.ts`).
 */
let catalog: Readonly<Partial<Record<MessageKey, string>>> = coreMessages
/** The chunks merged into `catalog`, and the loads in flight. */
const loaded = new Set<ChunkName>()
const inFlight = new Map<ChunkName, Promise<void>>()
/**
 * The chunks the page being navigated to needs (the last `loadCatalog` that was not a preload);
 * `undefined` means all. A preload of a hovered link never changes it (REV-WEB-CATALOG-SPLIT F-3).
 */
let needed: readonly ChunkName[] | undefined
let installed = false

/**
 * Whether the words of the page are installed: every chunk its path needs (or, without a path,
 * the whole catalog). Before they are, or when a chunk failed to load, only the core messages
 * exist; the crash page then says that the page's words could not be loaded instead of claiming
 * the page failed to draw (review REV-WEB-BUNDLE).
 */
export function catalogLoaded(): boolean {
  if (installed) return true
  return (needed ?? CHUNK_NAMES).every((name) => loaded.has(name))
}

/** Replaces the active catalog (a later German catalog; tests). */
export function installCatalog(next: Catalog): void {
  catalog = next
  installed = true
}

/** The earlier name of `installCatalog`, kept for callers on other branches. */
export const useCatalog = installCatalog

function loadChunk(name: ChunkName): Promise<void> {
  if (installed || loaded.has(name)) return Promise.resolve()
  let pending = inFlight.get(name)
  if (pending === undefined) {
    pending = CHUNK_LOADERS[name]()
      .then((module) => {
        catalog = { ...catalog, ...module.messages }
        loaded.add(name)
      })
      .finally(() => inFlight.delete(name))
    inFlight.set(name, pending)
  }
  return pending
}

/**
 * Loads the chunks `pathname` needs (`chunksForPath`), or every chunk without a path. Each chunk
 * loads once; a failed one rejects, so the root route shows the crash page with the truthful
 * "words could not be loaded" text, and is tried again on the next navigation. A preload
 * (`preload: true`) loads the chunks but leaves `catalogLoaded()` answering for the page shown.
 */
export function loadCatalog(
  pathname?: string,
  options: { readonly preload?: boolean } = {},
): Promise<void> {
  const names = pathname === undefined ? CHUNK_NAMES : chunksForPath(pathname)
  if (options.preload !== true) needed = pathname === undefined ? undefined : names
  return Promise.all(names.map(loadChunk)).then(() => undefined)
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
