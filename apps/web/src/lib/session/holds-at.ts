import type { Me } from '../session/guard.tsx'

type Permission = Me['effectivePermissions'][number]['permission']

/**
 * The subject a permission is asked for, as far as the page knows it. An empty
 * subject is an installation-wide one (a cluster, a server, production authority
 * over the registry): only a global binding covers it.
 */
export interface PermissionSubject {
  readonly productId?: string
  readonly projectId?: string
  readonly environmentId?: string
  readonly targetId?: string
}

/**
 * Whether the session holds `permission` at a scope that covers `subject`
 * (REV-WEB1 P2-3): a global binding covers everything; a product, project,
 * environment or target binding covers a subject that names that product,
 * project, environment or target. It reads `Me.effectivePermissions`, which is
 * information, never authority: the server decides every request, and a tier
 * raised by the action (production authority) is passed as an empty subject.
 * Used to offer, or not, an action the server would refuse anyway.
 */
export function holdsAt(me: Me, permission: Permission, subject: PermissionSubject): boolean {
  return me.effectivePermissions.some(
    (entry) =>
      entry.permission === permission &&
      entry.scopes.some((scope) => {
        switch (scope.kind) {
          case 'global':
            return true
          case 'product':
            return subject.productId !== undefined && scope.productId === subject.productId
          case 'project':
            return subject.projectId !== undefined && scope.projectId === subject.projectId
          case 'environment':
            return (
              subject.environmentId !== undefined && scope.environmentId === subject.environmentId
            )
          case 'target':
            return subject.targetId !== undefined && scope.targetId === subject.targetId
          default:
            return false
        }
      }),
  )
}

/**
 * Whether the session holds `permission` for the whole installation: what servers, clusters,
 * people, roles, policies and new products ask for. A role in one product does not reach them.
 */
export function holdsForAll(me: Me, permission: Permission): boolean {
  return holdsAt(me, permission, {})
}

/** Whether the session holds `permission` for at least one product as a whole, or for all. */
export function holdsForSomeProduct(me: Me, permission: Permission): boolean {
  return me.effectivePermissions.some(
    (entry) =>
      entry.permission === permission &&
      entry.scopes.some((scope) => scope.kind === 'global' || scope.kind === 'product'),
  )
}

/** The same, or for at least one project. */
export function holdsForSomeProject(me: Me, permission: Permission): boolean {
  return (
    holdsForSomeProduct(me, permission) ||
    me.effectivePermissions.some(
      (entry) =>
        entry.permission === permission && entry.scopes.some((scope) => scope.kind === 'project'),
    )
  )
}

/** The permissions the session holds at any scope. Information, as above. */
export function heldPermissions(me: Me): ReadonlySet<string> {
  return new Set(me.effectivePermissions.map((entry) => entry.permission))
}

/** Permissions whose pages belong to the installation: a narrower role reads none of them. */
const INSTALLATION_PAGES: readonly Permission[] = ['access.read', 'nodes.read', 'policy.manage']

/**
 * The permissions the navigation offers pages for: those held at any scope, without the ones
 * that only a role for the whole installation turns into a page. Information, as above.
 */
export function offeredPermissions(me: Me): ReadonlySet<string> {
  const held = new Set(heldPermissions(me))
  for (const permission of INSTALLATION_PAGES) {
    if (!holdsForAll(me, permission)) held.delete(permission)
  }
  // Roles are listed per product and project; managing access of one database has no list.
  if (!holdsForSomeProject(me, 'access.manage')) held.delete('access.manage')
  return held
}
