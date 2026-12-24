import { readableValue, UntrustedName, useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { useMe } from '../../lib/session/guard.tsx'
import { useTargetScope } from '../target/scope.tsx'
import { mayReadRows } from './browse-gate.ts'

/** Three quoted PostgreSQL names (`"schema"."table" ("column")`), each quote doubled: always shown whole. */
const FULL_NAME_MAX = 400

/** Whether the person may read rows of the database the page belongs to; no while it is not known. */
export function useMayReadRows(): boolean {
  const me = useMe()
  return mayReadRows(me, readableValue(useTargetScope().read))
}

/**
 * The name of a table on a page of a database. It leads to the data page for a person who may read
 * data there, and is plain text for anyone else and for a name without an address.
 */
export function TableLink(props: {
  /** The name as the answer gives it: untrusted text. */
  readonly name: string
  readonly href: string | undefined
}): ReactNode {
  const Link = useLinkComponent()
  const may = useMayReadRows()
  if (props.href === undefined || !may) {
    return <UntrustedName name={props.name} mono maxCodePoints={FULL_NAME_MAX} />
  }
  return (
    <Link href={props.href} className="text-primary focus-ring">
      {/* The name is a box of its own, which takes no underline from the link around it. */}
      <UntrustedName
        name={props.name}
        mono
        expandable={false}
        maxCodePoints={FULL_NAME_MAX}
        className="underline"
      />
    </Link>
  )
}
