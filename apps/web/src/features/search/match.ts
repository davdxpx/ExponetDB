import type { MigrationStream, SchemaObjectRef, TargetSummary } from '@exponetdb/sdk/operations'
import { ULID } from '../../lib/navigation/links.ts'
import { stringifySearch } from '../../lib/navigation/search.ts'
import { targetHref } from '../../shell/navigation.ts'
import { objectHref, rowsHref } from '../schema/search.ts'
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

/** The most projects whose migrations one search reads. */
export const STREAM_PROJECTS_MAX = 8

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
   * The words for objects, or `undefined` when none is long enough to ask a server for. `name` is
   * what the server looks for in names. Each of `all` must be in `schema.name`, or be the
   * product, the project or the environment of the database.
   */
  readonly words: { readonly name: string; readonly all: readonly string[] } | undefined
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
 * Which databases to look into for tables, and for which words. The last word that is no place and
 * long enough is the name ("staging orders", "archive orders"); in `public.orders` it is what
 * follows the dot. A database that is named in the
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
  const words = wordsOf(term)
  const isPlace = (word: string) => known.some(({ route }) => slugsOf(route).includes(word))
  const names = words.filter((word) => !isPlace(word))
  const name = (names.length > 0 ? names : words)
    .map((word) => word.slice(word.lastIndexOf('.') + 1))
    .findLast((word) => word.length >= SCHEMA_MIN)
  const open = nearestFirst(
    known.filter((database) => !database.suspended),
    words,
    first,
  )
  return {
    words: name === undefined ? undefined : { name, all: words },
    databases: open.slice(0, SCHEMA_DATABASES_MAX).map(({ id, route }) => ({ id, route })),
    skipped: Math.max(0, open.length - SCHEMA_DATABASES_MAX),
    suspended: known.length - open.length,
  }
}

/** Databases named in the search first, then the one a person is on, then the ones opened lately. */
function nearestFirst<T extends { readonly route: TargetRoute }>(
  databases: readonly T[],
  words: readonly string[],
  first: readonly string[],
): readonly T[] {
  const order = (route: TargetRoute): number => {
    const recent = first.indexOf(route.path)
    const named = words.filter((word) => slugsOf(route).includes(word)).length
    return (recent === -1 ? first.length : recent) - named * (first.length + 1)
  }
  return [...databases].sort((a, b) => order(a.route) - order(b.route))
}

export interface SearchedProject {
  readonly id: string
  /** Its databases, the one a hit should lead to first. */
  readonly routes: readonly TargetRoute[]
}

/** The projects of `targets` whose migrations a search reads, the nearest first, and how many it leaves out. */
export function streamPlan(
  term: string,
  targets: readonly TargetSummary[],
  first: readonly string[],
): { readonly projects: readonly SearchedProject[]; readonly skipped: number } {
  const known = targets.flatMap((target) => {
    const route = splitTargetPath(target.path)
    return route === undefined ? [] : [{ projectId: target.projectId, route }]
  })
  const projects = new Map<string, TargetRoute[]>()
  for (const { projectId, route } of nearestFirst(known, wordsOf(term), first)) {
    const routes = projects.get(projectId)
    if (routes === undefined) projects.set(projectId, [route])
    else routes.push(route)
  }
  const all = [...projects].map(([id, routes]) => ({ id, routes }))
  return {
    projects: all.slice(0, STREAM_PROJECTS_MAX),
    skipped: Math.max(0, all.length - STREAM_PROJECTS_MAX),
  }
}

export interface MigrationHit {
  readonly id: string
  readonly name: string
  /** The database whose page the hit opens. */
  readonly route: TargetRoute
  readonly href: string
  readonly score: number
}

/** The states of a migration that its row in the history of a database shows. */
const IN_HISTORY: readonly string[] = ['applied', 'verified', 'failed', 'reverted']

/**
 * The migrations of a project that fit, by name or id. A hit opens the history of the nearest
 * database that has it, else the list of what is not applied yet. An environment named in the
 * search is the one it opens. A database whose record differs or is missing comes last: there the
 * page may not show the migration.
 */
export function migrationHits(
  term: string,
  { routes }: SearchedProject,
  stream: MigrationStream,
): readonly MigrationHit[] {
  const words = wordsOf(term)
  const named = routes.filter((route) => words.includes(route.environment))
  const places = named.length > 0 ? named : routes
  const [nearest] = places
  if (nearest === undefined) return []
  return stream.bundles.flatMap((bundle) => {
    const score = scoreOf(term, bundle.name, [
      bundle.migrationId,
      ...new Set(routes.flatMap(slugsOf)),
    ])
    if (score === undefined) return []
    // The words are all the name of a place: every migration of it would fit.
    const own = [bundle.name.toLowerCase(), bundle.migrationId.toLowerCase()]
    if (!words.some((word) => own.some((text) => text.includes(word)))) return []
    const inState = (states: readonly string[]) =>
      places.find((place) =>
        bundle.states.some(
          (cell) => cell.environment === place.environment && states.includes(cell.state),
        ),
      )
    const has = inState(IN_HISTORY)
    const pending = has === undefined ? inState(['not_applied']) : undefined
    const differs = pending === undefined ? inState(['divergent']) : undefined
    const history = has ?? differs
    const route = history ?? pending ?? nearest
    return [
      {
        id: bundle.migrationId,
        name: bundle.name,
        route,
        href: targetHref(
          route,
          `/migrations${stringifySearch(
            history === undefined ? { view: 'pending' } : { q: bundle.migrationId },
          )}`,
        ),
        score,
      },
    ]
  })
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
  words: SchemaPlan['words'],
  /** The person may read rows there: a table leads to them, everything else to its structure. */
  rows: boolean,
): readonly ObjectHit[] {
  if (words === undefined) return []
  const slugs = slugsOf(route)
  return objects.flatMap((object) => {
    const name = object.name.toLowerCase()
    const full = `${object.schema.toLowerCase()}.${name}`
    if (!name.includes(words.name)) return []
    if (!words.all.every((word) => full.includes(word) || slugs.includes(word))) return []
    const inName = words.all.filter((word) => name.includes(word)).length
    const key = { kind: object.kind, key: object.key }
    const href = (rows ? rowsHref(route, key) : undefined) ?? objectHref(route, key)
    if (href === undefined) return []
    const order = KIND_ORDER.indexOf(object.kind)
    const kind = KIND_ORDER.length - (order === -1 ? KIND_ORDER.length : order)
    return [
      {
        key: JSON.stringify([route.path, object.kind, object.key]),
        object,
        route,
        href,
        score: (scoreOf(words.name, object.name) ?? 0) + inName + kind / 100,
      },
    ]
  })
}
