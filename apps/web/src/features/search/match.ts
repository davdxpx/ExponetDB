import type { SchemaObjectRef, TargetSummary } from '@exponetdb/sdk/operations'
import { ULID } from '../../lib/navigation/links.ts'
import { objectHref } from '../schema/search.ts'
import { splitTargetPath, type TargetRoute } from '../target/params.ts'

/**
 * What the search over everything finds, as pure functions. Words match without regard to case,
 * every word must occur, and what a person most likely means comes first: the exact name, then
 * names that begin with it, then a word inside, then anywhere. Names come from databases and
 * people: they are data, shown as text, and never a path by themselves.
 */

/** Lists are searched from this many characters on. */
export const LIST_MIN = 2
/** A word is looked for in databases from this many characters on. */
export const SCHEMA_MIN = 3
/** The longest text the server's schema search takes. */
const TERM_MAX = 128
/** The most databases whose tables one search reads. */
export const SCHEMA_DATABASES_MAX = 8

/** What was typed, as the search takes it. */
export function normalTerm(typed: string): string {
  return typed.trim().replace(/\s+/gu, ' ').slice(0, TERM_MAX)
}

const wordsOf = (term: string): readonly string[] =>
  term
    .toLowerCase()
    .split(' ')
    .filter((word) => word !== '')

/** How well `name` (and other `fields`) fit; `undefined` when a word of the term is in none of them. */
export function scoreOf(
  term: string,
  name: string,
  fields: readonly (string | null | undefined)[] = [],
): number | undefined {
  const words = wordsOf(term)
  if (words.length === 0) return undefined
  const label = name.toLowerCase()
  const rest = fields.flatMap((field) => (typeof field === 'string' ? [field.toLowerCase()] : []))
  if (!words.every((word) => label.includes(word) || rest.some((field) => field.includes(word)))) {
    return undefined
  }
  // `order items` means `order_items` as well.
  const spaced = (text: string) => text.replace(/[_\s-]+/gu, ' ')
  const whole = spaced(words.join(' '))
  const plain = spaced(label)
  if (plain === whole) return 4
  if (plain.startsWith(whole)) return 3
  const at = plain.indexOf(whole)
  if (at > 0) return /[\p{L}\p{N}]/u.test(plain[at - 1] ?? '') ? 1 : 2
  return 0
}

export interface Ranked<T> {
  readonly shown: readonly T[]
  /** Matches beyond the ones shown. */
  readonly hidden: number
}

/** The best `limit` of `items`; equal ones keep the order they came in. */
export function rank<T>(
  items: readonly T[],
  score: (item: T) => number | undefined,
  limit: number,
): Ranked<T> {
  const found = items
    .flatMap((item, index) => {
      const value = score(item)
      return value === undefined ? [] : [{ item, index, value }]
    })
    .sort((a, b) => b.value - a.value || a.index - b.index)
  return {
    shown: found.slice(0, limit).map(({ item }) => item),
    hidden: Math.max(0, found.length - limit),
  }
}

/** Where a pasted id leads. The page itself says whether the thing exists. */
export interface IdLink {
  readonly kind: 'operation' | 'plan' | 'server' | 'cluster' | 'node' | 'client'
  readonly href: `/${string}`
}

const ID_PAGES: readonly (readonly [string, IdLink['kind'], `/${string}`])[] = [
  ['op', 'operation', '/changes/operations/'],
  ['pln', 'plan', '/changes/plans/'],
  ['srv', 'server', '/infrastructure/servers/'],
  ['cls', 'cluster', '/infrastructure/clusters/'],
  ['nod', 'node', '/infrastructure/nodes/'],
  ['cli', 'client', '/access/oauth-clients/'],
]

export function idLink(term: string): IdLink | undefined {
  for (const [prefix, kind, path] of ID_PAGES) {
    if (new RegExp(`^${prefix}_${ULID}$`).test(term)) return { kind, href: `${path}${term}` }
  }
  return undefined
}

export interface SearchedDatabase {
  readonly id: string
  readonly route: TargetRoute
}

export interface SchemaPlan {
  /**
   * The words for objects, or `undefined` when none is long enough to ask a server for. `main`
   * must be in the name; each of `others` in the name, or be the product, the project or the
   * environment of the database.
   */
  readonly words: { readonly main: string; readonly others: readonly string[] } | undefined
  /** Only objects of schemas whose name begins so (`public.orders`). */
  readonly schema: string | undefined
  readonly databases: readonly SearchedDatabase[]
  /** Databases left out because one search reads only so many. */
  readonly skipped: number
  /** Databases left out because they are suspended: nothing connects to them. */
  readonly suspended: number
}

const slugsOf = (route: TargetRoute): readonly string[] => [
  route.product,
  route.project,
  route.environment,
]

/**
 * Which databases to look into for tables, and for which words. A database that is named in the
 * search ("staging orders") comes first, then the one a person is on, then the ones they opened
 * lately.
 */
export function schemaPlan(
  term: string,
  targets: readonly TargetSummary[],
  first: readonly string[],
): SchemaPlan {
  const known = targets.flatMap((target) => {
    const route = splitTargetPath(target.path)
    return route === undefined
      ? []
      : [{ id: target.id, route, suspended: target.state === 'suspended' }]
  })
  const dot = term.lastIndexOf('.')
  const words = wordsOf(dot > 0 ? term.slice(dot + 1) : term)
  const isPlace = (word: string) => known.some(({ route }) => slugsOf(route).includes(word))
  const names = words.filter((word) => !isPlace(word))
  const longest = (list: readonly string[]) =>
    [...list].sort((a, b) => b.length - a.length)[0] ?? ''
  const main = longest(names.length > 0 ? names : words)
  const others = words.filter((word) => word !== main)
  const order = (route: TargetRoute): number => {
    const recent = first.indexOf(route.path)
    const named = others.filter((word) => slugsOf(route).includes(word)).length
    return (recent === -1 ? first.length : recent) - named * (first.length + 1)
  }
  const open = known
    .filter((database) => !database.suspended)
    .sort((a, b) => order(a.route) - order(b.route))
  return {
    words: main.length < SCHEMA_MIN ? undefined : { main, others },
    schema: dot > 0 ? term.slice(0, dot).toLowerCase() : undefined,
    databases: open.slice(0, SCHEMA_DATABASES_MAX).map(({ id, route }) => ({ id, route })),
    skipped: Math.max(0, open.length - SCHEMA_DATABASES_MAX),
    suspended: known.length - open.length,
  }
}

/** Kinds a person means first when they type a name; what hangs on a table comes last. */
const KIND_ORDER = [
  'table',
  'view',
  'materialized_view',
  'function',
  'procedure',
  'type',
  'schema',
  'sequence',
  'extension',
  'index',
  'trigger',
  'policy',
]

export interface ObjectHit {
  readonly key: string
  readonly object: SchemaObjectRef
  readonly route: TargetRoute
  readonly href: string
  readonly score: number
}

/** The objects of one database that fit the words and have a page. */
export function objectHits(
  route: TargetRoute,
  objects: readonly SchemaObjectRef[],
  plan: Pick<SchemaPlan, 'words' | 'schema'>,
): readonly ObjectHit[] {
  const { words, schema } = plan
  if (words === undefined) return []
  const slugs = slugsOf(route)
  return objects.flatMap((object) => {
    if (schema !== undefined && !object.schema.toLowerCase().startsWith(schema)) return []
    const name = object.name.toLowerCase()
    const inName = words.others.filter((word) => name.includes(word))
    if (!name.includes(words.main)) return []
    if (!words.others.every((word) => inName.includes(word) || slugs.includes(word))) return []
    const href = objectHref(route, { kind: object.kind, key: object.key })
    if (href === undefined) return []
    const order = KIND_ORDER.indexOf(object.kind)
    const kind = KIND_ORDER.length - (order === -1 ? KIND_ORDER.length : order)
    return [
      {
        key: JSON.stringify([route.path, object.kind, object.key]),
        object,
        route,
        href,
        score: (scoreOf(words.main, object.name) ?? 0) + inName.length + kind / 100,
      },
    ]
  })
}
