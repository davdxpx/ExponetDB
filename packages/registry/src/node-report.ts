import type { ChangedBinding } from '@exponetdb/operations'
import type { Body } from './content.ts'
import { RegistryError } from './errors.ts'
import { type AdoptionNode, adoptionNode } from './plans.ts'

/** The node that reports a cluster as it is now ({@link adoptionNode}), or the refusal that says why none qualifies. */
export async function reportingNode(
  ...args: Parameters<typeof adoptionNode>
): Promise<AdoptionNode | string> {
  try {
    return await adoptionNode(...args)
  } catch (error) {
    if (error instanceof RegistryError) {
      const reason = error.details?.['reason']
      return typeof reason === 'string' ? reason : error.code
    }
    throw error
  }
}

/** What of the node a plan bound (`nodeId`, `nodeServerId`, `localName`) is no longer so. */
export function nodeBindings(expected: Body, node: AdoptionNode | string): ChangedBinding[] {
  if (typeof node === 'string') {
    return [{ binding: 'nodeReport', expected: 'reported_once', actual: node }]
  }
  return changedFacts([
    ['nodeId', expected.text('nodeId'), node.nodeId],
    ['nodeServerId', expected.text('nodeServerId'), node.serverId],
    ['localName', expected.text('localName'), node.localName],
  ])
}

export function changedFacts(
  facts: readonly (readonly [string, string | null, string | null])[],
): ChangedBinding[] {
  return facts.flatMap(([binding, expected, actual]) =>
    expected === actual ? [] : [{ binding, expected, actual }],
  )
}
