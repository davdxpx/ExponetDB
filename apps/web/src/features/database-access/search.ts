import { quotedRelation } from '../schema/identifiers.ts'
import { isSlug } from '../target/params.ts'

/** What the access page shows: every role, one role, or one table or view (never two at once). */
export interface AccessSearch {
  readonly role?: string
  readonly relation?: string
}

/** The lengths the API takes (`RoleAccessParamsSchema`, `RelationAccessParamsSchema`). */
const ROLE_MAX = 63
const RELATION_MAX = 2048

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value !== '' && value.length <= max ? value : undefined

/** The keys are always returned: the router merges them over the raw ones. */
export function accessSearch(search: Readonly<Record<string, unknown>>): AccessSearch {
  const role = text(search['role'], ROLE_MAX)
  const relation = role === undefined ? text(search['relation'], RELATION_MAX) : undefined
  return { role, relation: relation === undefined || relation.length < 3 ? undefined : relation }
}

export const roleSuffix = (role: string): string => `/access?role=${encodeURIComponent(role)}`

export const relationSuffix = (r: { readonly schema: string; readonly name: string }): string =>
  `/access?relation=${encodeURIComponent(quotedRelation(r.schema, r.name))}`

/** For a name typed by a person: as it was typed. */
export const typedRelationSuffix = (name: string): string =>
  `/access?relation=${encodeURIComponent(name)}`

/** Two roles that belong together although their names differ. */
export interface RolePair {
  readonly left: string
  readonly right: string
}

/** `/access/compare?to=<environment>&pairs=<left>:<right>,…` */
export interface AccessCompareSearch {
  readonly to?: string | undefined
  readonly pairs?: string | undefined
}

/** What the API takes at most. */
export const PAIRS_MAX = 50

const decoded = (part: string): string | undefined => {
  try {
    return text(decodeURIComponent(part), ROLE_MAX)
  } catch {
    return undefined
  }
}

/** The pairs of an address; one that is not two names is dropped. */
export function pairsOf(value: string | undefined): readonly RolePair[] {
  const pairs = (value ?? '').split(',').flatMap((entry) => {
    const [left, right, ...rest] = entry.split(':').map(decoded)
    return left === undefined || right === undefined || rest.length > 0 ? [] : [{ left, right }]
  })
  return pairs.slice(0, PAIRS_MAX)
}

export function accessCompareSearch(
  search: Readonly<Record<string, unknown>>,
): AccessCompareSearch {
  const to = search['to']
  const pairs = search['pairs']
  return {
    to: isSlug(to) ? to : undefined,
    pairs: typeof pairs === 'string' && pairsOf(pairs).length > 0 ? pairs : undefined,
  }
}

/** Colons and commas of a name are written as codes, so they never look like the ones between names. */
export function compareSuffix(to: string, pairs: readonly RolePair[]): string {
  const list = pairs
    .map((p) => `${encodeURIComponent(p.left)}:${encodeURIComponent(p.right)}`)
    .join(',')
  return `/access/compare?to=${to}${list === '' ? '' : `&pairs=${encodeURIComponent(list)}`}`
}
