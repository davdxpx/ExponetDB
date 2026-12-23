import { err, type Result } from '@exponetdb/kernel'
import type { ApiError, Operations } from '@exponetdb/sdk'
import type { CommandResult } from '../output/model.ts'
import { exitFor } from './exit.ts'
import type { CommandInput, FlagSpec, Remote } from './types.ts'
import { UsageError } from './usage.ts'

/**
 * Paged listings ([`15-cli/README.md` §4](../../../../exponetdb-docs/15-cli/README.md#4-output-contract-exponetdbcli-outputv1)):
 * `--limit` items (default 50), `--all` for every page (at most 10,000
 * items), `--cursor` to continue. A page that fails after others arrived
 * makes the result partial: the items shown are never the complete list,
 * the error is reported and the exit code is not 0.
 */
const MAX_ITEMS = 10_000
const DEFAULT_LIMIT = 50
/** Pages of one listing at most: a server that never ends is an error. */
const MAX_PAGES = 10_000

/** `--limit`: a whole number from 1 to 10000, never clamped silently (TC-064). */
export function limitOf(flags: Readonly<Record<string, unknown>>): number {
  const limit = Number(flags['limit'] ?? DEFAULT_LIMIT)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ITEMS) {
    throw new UsageError(`--limit is a whole number from 1 to ${MAX_ITEMS}.`)
  }
  return limit
}

export const LIST_FLAGS: readonly FlagSpec[] = [
  {
    name: 'limit',
    type: 'number',
    description: 'Items to show (1 to 10000).',
    default: DEFAULT_LIMIT,
  },
  { name: 'all', type: 'boolean', description: 'Every page (at most 10000 items).' },
  {
    name: 'cursor',
    type: 'string',
    placeholder: 'cursor',
    description: 'Continue after a previous page.',
  },
]

export type ListId = {
  [K in keyof Operations]: Operations[K]['response'] extends {
    readonly items: ReadonlyArray<unknown>
    readonly nextCursor: string | null
  }
    ? K
    : never
}[keyof Operations]

type ItemOf<Id extends ListId> = Operations[Id]['response']['items'][number]

export interface Listing<T> {
  readonly items: T[]
  readonly partial: boolean
  readonly error?: ApiError
  /** The cursor to continue from (null when the list ended). */
  readonly nextCursor: string | null
}

/**
 * The pages for up to `max` items. The last page asks for no more than is still missing, so the
 * cursor it returns continues with the item after the last one shown. A server that repeats a
 * cursor, or does not end within {@link MAX_PAGES} pages, is an error, never an endless loop.
 */
async function* pagesUpTo<Id extends keyof Operations>(
  remote: Remote,
  id: Id,
  params: Operations[Id]['params'] | undefined,
  query: Readonly<Record<string, unknown>>,
  start: string | undefined,
  limit: () => number,
): AsyncGenerator<Result<Operations[Id]['response'], ApiError>> {
  const seen = new Set(start === undefined ? [] : [start])
  let cursor = start
  for (let pages = 1; ; pages++) {
    const page = await remote.sdk.call(id, {
      ...(params === undefined ? {} : { params }),
      query: { ...query, limit: limit(), ...(cursor === undefined ? {} : { cursor }) },
    } as never)
    yield page as Result<Operations[Id]['response'], ApiError>
    if (!page.ok) return
    const next = (page.value as { readonly nextCursor?: string | null }).nextCursor
    if (next === null || next === undefined) return
    if (seen.has(next) || pages >= MAX_PAGES) {
      yield err({ code: 'RESPONSE_INVALID', status: null, requestId: null, retryable: false })
      return
    }
    seen.add(next)
    cursor = next
  }
}

/** A word as a POSIX shell reads it back. */
const shellWord = (v: string): string =>
  /^[A-Za-z0-9_.,:/@=+-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`

/** The command that shows the next page: the same arguments and filters, with the cursor. */
export function nextPage(
  path: readonly string[],
  args: readonly { readonly name: string }[],
  input: CommandInput,
  cursor: string,
): string {
  const words = args.flatMap((a) => {
    const v = input.args[a.name]
    return typeof v === 'string' ? [shellWord(v)] : []
  })
  const flags = Object.entries(input.flags).flatMap(([name, v]) => {
    if (name === 'cursor' || v === undefined || v === false) return []
    if (name === 'limit' && v === DEFAULT_LIMIT) return []
    return v === true
      ? [`--${name}`]
      : [`--${name}=${shellWord(Array.isArray(v) ? v.join(',') : String(v))}`]
  })
  return ['exponetdb', ...path, ...words, ...flags, '--cursor', shellWord(cursor)].join(' ')
}

export async function collect<Id extends ListId>(
  remote: Remote,
  id: Id,
  params: Operations[Id]['params'] | undefined,
  query: Omit<Operations[Id]['query'], 'limit' | 'cursor'>,
  flags: Readonly<Record<string, unknown>>,
  pageMax = 200,
  /** Keeps only these items, before the limit counts them (a filter the route does not have). */
  keep?: (item: ItemOf<Id>) => boolean,
): Promise<Listing<ItemOf<Id>>> {
  const max = flags['all'] === true ? MAX_ITEMS : limitOf(flags)
  const cursor = typeof flags['cursor'] === 'string' ? flags['cursor'] : undefined
  const items: ItemOf<Id>[] = []
  let nextCursor: string | null = null
  // With a filter of the CLI's own the items still missing do not say how many must be read.
  const limit = () => (keep === undefined ? Math.min(pageMax, max - items.length) : pageMax)
  let start = cursor
  for await (const page of pagesUpTo(remote, id, params, query, cursor, limit)) {
    if (!page.ok) {
      return { items, partial: items.length > 0, error: page.error, nextCursor }
    }
    const value = page.value as unknown as { items: ItemOf<Id>[]; nextCursor: string | null }
    let used = 0
    for (const item of value.items) {
      if (items.length >= max) break
      used++
      if (keep === undefined || keep(item)) items.push(item)
    }
    nextCursor = value.nextCursor
    if (items.length >= max) {
      if (used < value.items.length) {
        // The page holds more than is shown: ask for the cursor behind the last item used.
        const exact = await remote.sdk.call(id, {
          ...(params === undefined ? {} : { params }),
          query: { ...query, limit: used, ...(start === undefined ? {} : { cursor: start }) },
        } as never)
        if (!exact.ok) return { items, partial: true, error: exact.error, nextCursor: null }
        nextCursor = (exact.value as unknown as { nextCursor: string | null }).nextCursor
      }
      break
    }
    start = nextCursor ?? undefined
  }
  return { items, partial: false, nextCursor: items.length >= max ? nextCursor : null }
}

/**
 * A listing's failure as a result. A listing that failed after some pages arrived keeps the
 * items that did and is marked partial; one that failed before any item arrived is the typed
 * error alone, with no table, no count and no `data` (an empty list would read as "none",
 * TC-030).
 */
export function listingFailure<T>(
  command: string,
  listing: Listing<T>,
  fallback: Omit<CommandResult, 'command' | 'status' | 'exitCode' | 'error'>,
): CommandResult | undefined {
  if (listing.error === undefined) return undefined
  const e = listing.error
  const kept =
    listing.items.length === 0
      ? { blocks: [] }
      : { ...fallback, partial: listing.partial, items: listing.items }
  return {
    ...kept,
    command,
    status: 'error',
    exitCode: exitFor(e.code),
    error: {
      code: e.code,
      message: e.message ?? 'The server refused the request.',
      ...(e.remediation === undefined ? {} : { remediation: e.remediation }),
      ...(e.details === undefined ? {} : { details: e.details }),
    },
    ...(e.requestId === null ? {} : { requestId: e.requestId }),
  }
}

type ResponseOf<Id extends keyof Operations> = Operations[Id]['response']

/** The fields of a response that hold a list. */
export type ArrayField<R> = {
  [K in keyof R]: R[K] extends ReadonlyArray<unknown> ? K : never
}[keyof R] &
  string

export type ElementOf<R, K extends keyof R> = R[K] extends ReadonlyArray<infer T> ? T : never

/**
 * A paged listing whose items are in a named field (`clusters`, `backups`,
 * `runs`, …) next to facts of the whole answer (protection, counts, source
 * and time): the items of every page asked for, with the facts of the
 * first page. The same bounds and partial reporting as `collect`.
 */
export async function collectField<
  Id extends keyof Operations,
  K extends ArrayField<ResponseOf<Id>>,
>(
  remote: Remote,
  id: Id,
  params: Operations[Id]['params'] | undefined,
  query: Readonly<Record<string, unknown>>,
  flags: Readonly<Record<string, unknown>>,
  field: K,
  pageMax = 200,
): Promise<Listing<ElementOf<ResponseOf<Id>, K>> & { readonly first: ResponseOf<Id> | undefined }> {
  type Item = ElementOf<ResponseOf<Id>, K>
  const max = flags['all'] === true ? MAX_ITEMS : limitOf(flags)
  const cursor = typeof flags['cursor'] === 'string' ? flags['cursor'] : undefined
  const items: Item[] = []
  let first: ResponseOf<Id> | undefined
  let nextCursor: string | null = null
  const limit = () => Math.min(pageMax, max - items.length)
  for await (const page of pagesUpTo(remote, id, params, query, cursor, limit)) {
    if (!page.ok) {
      return { items, partial: items.length > 0, error: page.error, nextCursor, first }
    }
    const value = page.value as ResponseOf<Id>
    first ??= value
    for (const item of value[field] as unknown as readonly Item[]) {
      if (items.length < max) items.push(item)
    }
    nextCursor = (value as { readonly nextCursor?: string | null }).nextCursor ?? null
    if (items.length >= max) break
  }
  return { items, partial: false, nextCursor: items.length >= max ? nextCursor : null, first }
}
