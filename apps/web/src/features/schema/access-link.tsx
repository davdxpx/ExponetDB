import { useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { TARGET_NAV, targetHref } from '../../shell/navigation.ts'
import { relationSuffix } from '../database-access/search.ts'
import type { TargetRoute } from '../target/params.ts'

/** The link to the page that says who can use a table, or without one, to every role. */
export function DatabaseAccessLink({
  target,
  relation,
}: {
  readonly target: TargetRoute
  readonly relation?: { readonly schema: string | null; readonly name: string }
}): ReactNode {
  const Link = useLinkComponent()
  const suffix =
    relation === undefined || relation.schema === null
      ? '/access'
      : relationSuffix({ schema: relation.schema, name: relation.name })
  return (
    <Link href={targetHref(target, suffix)} className="text-sm underline">
      {TARGET_NAV.find((item) => item.id === 'access')?.label}
    </Link>
  )
}
