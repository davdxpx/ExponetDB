import type { ReactNode } from 'react'

/** A list of rows that wrap: what a table of names and values is on every width, also a phone. */
export function RowList({
  label,
  children,
}: {
  readonly label: string
  readonly children: ReactNode
}): ReactNode {
  return (
    <ul
      aria-label={label}
      className="m-0 list-none overflow-hidden rounded-lg border border-default bg-surface-100 p-0"
    >
      {children}
    </ul>
  )
}

/** The name on the left and what is said about it on the right; one under the other on a phone. */
export const ROW =
  'grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-1 border-b border-default px-4 py-3 text-sm last:border-b-0 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'

/** The small facts under a value. */
export const FACTS =
  'm-0 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-foreground-light'
