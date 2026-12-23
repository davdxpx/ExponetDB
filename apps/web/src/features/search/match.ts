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
/** The schemas of databases are searched from this many characters on. */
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
  const whole = words.join(' ')
  if (label === whole) return 4
  if (label.startsWith(whole)) return 3
  const at = label.indexOf(whole)
  if (at > 0) return /[\p{L}\p{N}]/u.test(label[at - 1] ?? '') ? 1 : 2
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
  /** What is looked for in each database, or `undefined` when nothing is left to look for. */
  readonly q: string | undefined
  /** Only objects of schemas whose name begins so (`public.orders`). */
  readonly schema: string | undefined
  readonly databases: readonly SearchedDatabase[]
  /** Databases left out because one search reads only so many. */
  readonly skipped: number
  /** Databases left out because they are not active: nothing connects to them. */
  readonly inactive: number
}

/**
 * Which databases to look into for tables, and for what. A word that is exactly the product, the
 * project or the environment of a database narrows the search to such databases ("staging
 * orders"). The database a person is on comes first, then the ones they opened lately.
 */
export function schemaPlan(
  term: string,
  targets: readonly TargetSummary[],
  first: readonly string[],
): SchemaPlan {
  const known = targets.flatMap((target) => {
    const route = splitTargetPath(target.path)
    return route === undefined ? [] : [{ id: target.id, route, active: target.state === 'active' }]
  })
  const slugs = (route: TargetRoute) => [route.product, route.project, route.environment]
  const words = term.split(' ')
  const places =
    words.length < 2
      ? []
      : words.filter((word) => known.some(({ route }) => slugs(route).includes(word.toLowerCase())))
  // Only places typed: the words may as well be names, so nothing narrows.
  const narrows = places.length > 0 && places.length < words.length
  const rest = narrows ? words.filter((word) => !places.includes(word)).join(' ') : term
  const dot = rest.lastIndexOf('.')
  const name = dot > 0 ? rest.slice(dot + 1) : rest
  const wanted = narrows
    ? known.filter(({ route }) =>
        places.every((place) => slugs(route).includes(place.toLowerCase())),
      )
    : known
  const place = (path: string): number => {
    const index = first.indexOf(path)
    return index === -1 ? first.length : index
  }
  const active = wanted
    .filter((database) => database.active)
    .sort((a, b) => place(a.route.path) - place(b.route.path))
  return {
    q: name.length < SCHEMA_MIN && !(dot > 0 && name !== '') ? undefined : name,
    schema: dot > 0 ? rest.slice(0, dot).toLowerCase() : undefined,
    databases: active.slice(0, SCHEMA_DATABASES_MAX).map(({ id, route }) => ({ id, route })),
    skipped: Math.max(0, active.length - SCHEMA_DATABASES_MAX),
    inactive: wanted.length - active.length,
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
}

/** The objects of one database that have a page, best first within equal names. */
export function objectHits(
  route: TargetRoute,
  objects: readonly SchemaObjectRef[],
  schema: string | undefined,
): readonly ObjectHit[] {
  return objects.flatMap((object) => {
    if (schema !== undefined && !object.schema.toLowerCase().startsWith(schema)) return []
    const href = objectHref(route, { kind: object.kind, key: object.key })
    if (href === undefined) return []
    return [{ key: JSON.stringify([route.path, object.kind, object.key]), object, route, href }]
  })
}

/** The score of an object: how well its name fits, then its kind. */
export function objectScore(q: string, hit: ObjectHit): number {
  const order = KIND_ORDER.indexOf(hit.object.kind)
  const kind = order === -1 ? KIND_ORDER.length : order
  // The server matched the name, also where it is part of a longer key: such a hit still counts.
  return (scoreOf(q, hit.object.name) ?? 0) + (KIND_ORDER.length - kind) / 100
}
