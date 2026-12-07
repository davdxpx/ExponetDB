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
 * The permissions the session holds at any scope, for the navigation (UXT-3 round 2 F-9): a page
 * none of whose permissions the person holds anywhere is not offered. Information, as above.
 */
export function heldPermissions(me: Me): ReadonlySet<string> {
  return new Set(me.effectivePermissions.map((entry) => entry.permission))
}
