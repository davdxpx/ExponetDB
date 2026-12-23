import { useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'

/** The heading of a part of the overview, with the page that shows all of it at its end. */
export function SectionHeading(props: {
  readonly id: string
  readonly title: string
  readonly href?: string
  readonly link?: string
}): ReactNode {
  const Link = useLinkComponent()
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h2 id={props.id} className="m-0 text-base font-medium">
        {props.title}
      </h2>
      {props.href === undefined || props.link === undefined ? null : (
        <Link
          href={props.href}
          className="rounded-sm text-sm text-foreground-light hover:text-foreground focus-ring"
        >
          {props.link}
        </Link>
      )}
    </div>
  )
}
