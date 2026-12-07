import type { ReactNode } from 'react'
import { type PersonRef, personText } from './model.ts'

/**
 * A person on the break-glass pages (UXT-4 N6): "You", or the audit's label ("human #1") the
 * audit page uses, with the identity id kept as the hover text and `data-identity` for
 * whoever needs the exact id. Without a label from the server, the id itself in monospace.
 */
export function Person({
  person,
  viewer,
}: {
  readonly person: PersonRef
  readonly viewer?: string | undefined
}): ReactNode {
  const text = personText(person, viewer)
  if (text === person.identityId) {
    return (
      <code className="font-mono text-xs" data-identity={person.identityId}>
        {text}
      </code>
    )
  }
  return (
    <span title={person.identityId} data-identity={person.identityId}>
      {text}
    </span>
  )
}
