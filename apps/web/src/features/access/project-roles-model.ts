import type { ResponseOf } from '../../lib/api/client.ts'
import type { Me } from '../../lib/session/guard.tsx'
import { holdsAt, holdsForAll, type PermissionSubject } from '../../lib/session/holds-at.ts'
import type { BindingScope, RoleId } from './people-model.ts'
import type {
  EnvironmentChoice,
  ProductChoice,
  ProjectChoice,
  TargetChoice,
} from './scope-reads.ts'

/**
 * What the page "Project roles" offers (authorization.md §3.4), from the session's own roles and
 * the registry: the products and projects where the person manages access, the parts of one that
 * a role can apply to, and whether somebody above them has to approve. Information, never
 * authority: the server decides every plan again.
 */
export type ScopeRole = ResponseOf<'listProjectRoles'>['items'][number]

const SCOPE = /^(?:prd|prj)_[0-7][0-9A-HJKMNP-TV-Z]{25}$/

/** The validated search: anything but the id of a product or project is dropped. */
export function projectRolesSearch(raw: Readonly<Record<string, unknown>>): { scope?: string } {
  const scope = raw['scope']
  return typeof scope === 'string' && SCOPE.test(scope) ? { scope } : {}
}

/** One product or project where the person manages access. */
export interface Place {
  readonly id: string
  readonly kind: 'product' | 'project'
  /** `shop` or `shop/api`. */
  readonly name: string
  readonly productId: string
}

export function placesOf(
  me: Me,
  products: readonly ProductChoice[],
  projects: readonly ProjectChoice[],
): Place[] {
  return [
    ...products
      .filter((p) => holdsAt(me, 'access.manage', { productId: p.id }))
      .map((p): Place => ({ id: p.id, kind: 'product', name: p.slug, productId: p.id })),
    ...projects
      .filter((p) => holdsAt(me, 'access.manage', { productId: p.productId, projectId: p.id }))
      .map((p): Place => ({ id: p.id, kind: 'project', name: p.path, productId: p.productId })),
  ].sort((a, b) => a.name.localeCompare(b.name))
}

/** What a role given on the page can apply to: the whole place, one environment or one database. */
export interface Part {
  readonly id: string
  readonly name: string
  readonly scope: Exclude<BindingScope, { kind: 'global' }>
  readonly subject: PermissionSubject
  readonly tier: 'prod' | 'nonprod' | null
}

export function partsOf(
  place: Place,
  environments: readonly EnvironmentChoice[],
  targets: readonly TargetChoice[],
): Part[] {
  const whole: Part =
    place.kind === 'product'
      ? {
          id: place.id,
          name: place.name,
          scope: { kind: 'product', productId: place.id },
          subject: { productId: place.id },
          tier: null,
        }
      : {
          id: place.id,
          name: place.name,
          scope: { kind: 'project', projectId: place.id },
          subject: { productId: place.productId, projectId: place.id },
          tier: null,
        }
  return [
    whole,
    // Projects share the environments of their product: only the product's list offers them.
    ...(place.kind === 'product' ? environments : []).map(
      (e): Part => ({
        id: e.id,
        name: `${place.name}/${e.slug}`,
        scope: { kind: 'environment', environmentId: e.id },
        subject: { productId: place.id, environmentId: e.id },
        tier: e.tier,
      }),
    ),
    ...targets
      .filter(
        (t) =>
          t.state !== 'decommissioned' &&
          (place.kind === 'product' ? t.productId === place.id : t.projectId === place.id),
      )
      .map(
        (t): Part => ({
          id: t.id,
          name: t.path,
          scope: { kind: 'target', targetId: t.id },
          subject: {
            productId: t.productId,
            projectId: t.projectId,
            environmentId: t.environmentId,
            targetId: t.id,
          },
          tier: t.tier,
        }),
      ),
  ]
}

/**
 * The roles the page offers. Whoever manages access somewhere holds every permission of these
 * there; the owner role belongs to the installation. A test holds both lists against the
 * contracts.
 */
export const ROLES_TO_GIVE = [
  'viewer',
  'developer',
  'operator',
  'admin',
  'auditor',
] as const satisfies readonly RoleId[]

/** The roles that manage access or approve. */
const STRONG_ROLES: readonly RoleId[] = ['admin', 'operator']

/** Whether somebody above the person has to approve this role (authorization.md §3.4). */
export function approvalAbove(me: Me, role: RoleId, part: Part): boolean {
  return (
    !holdsForAll(me, 'access.manage') &&
    STRONG_ROLES.includes(role) &&
    !(part.scope.kind === 'target' && part.tier === 'nonprod')
  )
}
