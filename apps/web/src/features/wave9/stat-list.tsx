import type { ReactNode } from 'react'

/**
 * A list of measured things (statements, tables, indexes), a row each: what it
 * is, its figures under their names, and optionally the part it has of a whole
 * as a bar. The figures stand in columns where there is room and below the
 * name on a phone, so nothing has to be scrolled sideways.
 */
export function StatList(props: {
  readonly label: string
  readonly children: ReactNode
}): ReactNode {
  return (
    <ul
      aria-label={props.label}
      className="@container m-0 list-none overflow-hidden rounded-lg border border-default bg-surface-100 p-0"
    >
      {props.children}
    </ul>
  )
}

export interface Figure {
  readonly name: string
  readonly value: ReactNode
  readonly note?: ReactNode
}

export function StatRow(props: {
  readonly figures: readonly Figure[]
  /** The part of the whole, 0 to 1, with the words that say of what. */
  readonly share?: { readonly part: number; readonly text: string } | undefined
  readonly children: ReactNode
  readonly 'data-row': string
}): ReactNode {
  const { share } = props
  return (
    <li
      data-row={props['data-row']}
      className="flex flex-col gap-3 border-b border-default px-4 py-3 last:border-b-0 @5xl:flex-row @5xl:gap-6"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm">
        {props.children}
        {share === undefined ? null : (
          <div className="flex items-center gap-3 text-xs text-foreground-light">
            <span
              aria-hidden="true"
              className="h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-surface-300"
            >
              <span
                className="block h-full rounded-full bg-primary"
                style={{ width: `${Math.min(1, Math.max(0, share.part)) * 100}%` }}
              />
            </span>
            <span data-share="">{share.text}</span>
          </div>
        )}
      </div>
      <dl className="m-0 grid shrink-0 grid-cols-2 gap-x-6 gap-y-3 text-sm @2xl:grid-cols-5 @5xl:auto-cols-[7rem] @5xl:grid-flow-col @5xl:grid-cols-none">
        {props.figures.map((figure) => (
          <div key={figure.name} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-foreground-light">{figure.name}</dt>
            <dd className="m-0 tabular-nums">{figure.value}</dd>
            {figure.note === undefined ? null : (
              <dd className="m-0 text-xs text-foreground-light tabular-nums">{figure.note}</dd>
            )}
          </div>
        ))}
      </dl>
    </li>
  )
}
