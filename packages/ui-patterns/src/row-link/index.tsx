import { cn } from '@exponetdb/ui'
import type { AnchorHTMLAttributes, ReactNode } from 'react'

import { useLinkComponent } from '../seams/index.ts'

/**
 * The classes of a row (a `TableRow`, a list item) whose `RowLink` covers it: positioned so the
 * link's hit area can stretch over it, and a hover tone so the whole row reads as one target.
 * Another control in the same row (a second link, a button, a menu) adds `ROW_LINK_ABOVE` so it
 * stays reachable and clickable above the stretched area.
 */
export const ROW_LINK_ROW = 'relative transition-colors hover:bg-surface-200/50'
export const ROW_LINK_ABOVE = 'relative z-10'

export type RowLinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'children'> & {
  /** An app path the caller built from typed, validated values. */
  readonly href: string
  /** The row's name: the link's text and its accessible name. */
  readonly children: ReactNode
}

/**
 * A whole-row link (design-system.md §3, "Whole-row links"): the row's name is the one link, and
 * its hit area stretches over the row (`ROW_LINK_ROW` on the row), so a click anywhere on the row
 * opens the resource while the keyboard and a screen reader meet one named link per row, not a
 * row of small text links. Through the link seam, so the router handles the click and "Open in
 * new tab" works. The focus ring is drawn around the whole row.
 */
export function RowLink({ href, children, className, ...props }: RowLinkProps): ReactNode {
  const Link = useLinkComponent()
  return (
    <Link
      href={href}
      data-slot="row-link"
      className={cn(
        'font-medium text-foreground outline-hidden hover:underline',
        "after:absolute after:inset-0 after:rounded-md after:content-['']",
        'focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-solid focus-visible:after:outline-ring',
        className,
      )}
      {...props}
    >
      {children}
    </Link>
  )
}
