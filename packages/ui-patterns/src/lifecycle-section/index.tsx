import { cn } from '@exponetdb/ui'
import { type ReactNode, useId } from 'react'

/**
 * The one lifecycle block of a resource page (design-system.md §3, "Detail pages"): every
 * action that changes whether the resource exists or works (disable, enable, revoke, erase,
 * retire) in one place at the end of the page, each as a row with what it does on the left and
 * its button on the right. Quiet on purpose: no red frame and no colored surface; the button of a
 * destroying action carries the danger variant and its confirmation states the consequence.
 * A row whose action the resource's state does not allow is left out by the caller, and an
 * empty block says so in `empty` rather than disappearing silently.
 */
export interface LifecycleSectionProps {
  readonly title: string
  readonly description?: ReactNode
  /** Shown when no action applies (an erased resource): one plain sentence. */
  readonly empty?: ReactNode
  /** Heading level of the title; the actions' titles are one level below. Defaults to 2. */
  readonly headingLevel?: 2 | 3
  readonly children?: ReactNode
  readonly className?: string
  readonly id?: string
}

export function LifecycleSection({
  title,
  description,
  empty,
  headingLevel = 2,
  children,
  className,
  id,
}: LifecycleSectionProps): ReactNode {
  const generated = useId()
  const titleId = `${id ?? generated}-title`
  const Heading = headingLevel === 2 ? 'h2' : 'h3'
  const rows = Array.isArray(children) ? children.filter(Boolean) : children ? [children] : []
  return (
    <section
      id={id}
      aria-labelledby={titleId}
      data-slot="lifecycle-section"
      className={cn('flex flex-col gap-3', className)}
    >
      <div className="flex flex-col gap-1">
        <Heading id={titleId} className="m-0 text-base font-medium text-foreground">
          {title}
        </Heading>
        {description === undefined ? null : (
          <p className="m-0 text-sm text-foreground-light">{description}</p>
        )}
      </div>
      {rows.length === 0 ? (
        empty === undefined ? null : (
          <p className="m-0 text-sm text-foreground-light">{empty}</p>
        )
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border p-0">{children}</ul>
      )}
    </section>
  )
}

export interface LifecycleActionProps {
  readonly title: string
  /** What the action does and what it leaves, in one or two sentences. */
  readonly description: ReactNode
  /** The control: usually a confirmation dialog with its trigger button. */
  readonly action: ReactNode
  /** Heading level of the row's title; one below the section's. Defaults to 3. */
  readonly headingLevel?: 3 | 4
}

/** One action of a `LifecycleSection`. */
export function LifecycleAction({
  title,
  description,
  action,
  headingLevel = 3,
}: LifecycleActionProps): ReactNode {
  const Heading = headingLevel === 3 ? 'h3' : 'h4'
  return (
    <li
      data-slot="lifecycle-action"
      className="flex flex-col gap-3 py-4 first:pt-1 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <Heading className="m-0 text-sm font-medium text-foreground">{title}</Heading>
        <p className="m-0 max-w-prose text-sm text-foreground-light">{description}</p>
      </div>
      <div className="shrink-0">{action}</div>
    </li>
  )
}
