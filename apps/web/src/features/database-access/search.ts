import { quotedRelation } from '../schema/identifiers.ts'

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
