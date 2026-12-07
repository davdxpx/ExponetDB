import type { Me } from '../../lib/session/guard.tsx'
import type { TargetRoute } from './params.ts'

type Binding = Me['bindings'][number]

/** Whether a binding's scope covers this target path, judged by the registry names `/me` gives. */
function covers(binding: Binding, target: TargetRoute): boolean {
  const name = binding.scopeName ?? null
  switch (binding.scope.kind) {
    case 'global':
      return true
    case 'product':
      return name === target.product
    case 'project':
      return name === `${target.product}/${target.project}`
    case 'environment':
      return name === `${target.product}/${target.environment}`
    case 'target':
      return name === target.path
  }
}

/**
 * The person's own access to this target that ended in the last seven days,
 * or undefined (maturation round 2, UXT-3 N-4). Only `GET /me` is asked, so
 * this never tells a stranger that a path exists: it names only a scope the
 * person held themself, by the name they saw while they held it. While a live
 * binding of the person still covers the path, a "not found" is about the
 * target, not about access, so nothing is said about an end.
 */
export function endedAccessFor(me: Me, target: TargetRoute): Binding | undefined {
  if (me.bindings.some((b) => b.state === 'active' && covers(b, target))) return undefined
  // The server lists the most recent end first.
  return (me.recentlyEnded ?? []).find((b) => covers(b, target))
}
