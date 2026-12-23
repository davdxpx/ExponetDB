import {
  AlertTriangle,
  Check,
  CircleAlert,
  CircleHelp,
  Clock,
  Loader2,
  type LucideIcon,
  X,
} from '@exponetdb/icons'
import { cn } from '@exponetdb/ui'
import type { ReactNode } from 'react'

/** An icon and its colors. */
type Mark = readonly [LucideIcon, string]

/** Each state has a shape of its own, so the color is never the only signal. */
const MARKS: Readonly<Record<string, Mark>> = {
  succeeded: [Check, 'bg-success/10 text-success-600'],
  failed: [X, 'bg-destructive/10 text-destructive'],
  verification_failed: [CircleAlert, 'bg-destructive/10 text-destructive'],
  needs_attention: [CircleAlert, 'bg-destructive/10 text-destructive'],
  needs_reconciliation: [AlertTriangle, 'bg-warning/10 text-warning-600'],
  awaiting_approval: [Clock, 'bg-warning/10 text-warning-600'],
  queued: [Clock, 'bg-surface-200 text-foreground-light'],
  running: [Loader2, 'bg-surface-200 text-foreground-light'],
  verifying: [Loader2, 'bg-surface-200 text-foreground-light'],
  canceled: [X, 'bg-surface-200 text-foreground-light'],
}
const UNKNOWN_MARK: Mark = [CircleHelp, 'bg-surface-200 text-foreground-light']

/** The round mark in front of a change in a list, by the state of its operation. */
export function OperationMark({ state }: { readonly state: string }): ReactNode {
  const mark = (Object.hasOwn(MARKS, state) ? MARKS[state] : undefined) ?? UNKNOWN_MARK
  return <RoundMark icon={mark[0]} tint={mark[1]} />
}

/** The round mark itself, for a row of a list that is not an operation. */
export function RoundMark(props: { readonly icon: LucideIcon; readonly tint: string }): ReactNode {
  const { icon: Icon } = props
  return (
    <span
      className={cn('flex size-7 shrink-0 items-center justify-center rounded-full', props.tint)}
    >
      <Icon aria-hidden="true" strokeWidth={2} className="size-3.5" />
    </span>
  )
}
