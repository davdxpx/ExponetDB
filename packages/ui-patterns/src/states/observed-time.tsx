import type { ReactNode } from 'react'

import { formatAge, formatUntil, formatUtc, type NowInput, toIso } from './format.ts'
import { useResolvedNow } from './use-now.ts'

export interface ObservedTimeProps {
  /** ISO 8601 time of the observation. */
  observedAt: string
  /** Also show the absolute time in UTC after the age: "4 min ago (2026-10-13 14:03 UTC)". */
  withDate?: boolean
  /** Show seconds below one minute ("12 s ago"). */
  seconds?: boolean
  /** The time ages are measured against; without it the shared clock is used. */
  now?: NowInput
  className?: string
}

/** The words and the UTC time in brackets: a line may break between the two, never inside one. */
function WithDate({
  text,
  utc,
}: {
  readonly text: string
  readonly utc: string | undefined
}): ReactNode {
  if (utc === undefined) return text
  return (
    <>
      <span className="whitespace-nowrap">{text}</span>{' '}
      <span className="whitespace-nowrap">({utc})</span>
    </>
  )
}

/**
 * When something was observed, as a `<time>` element. A value that is not a
 * date is shown as "time unknown": a wrong or missing time is never replaced by
 * a plausible one.
 */
export function ObservedTime({
  observedAt,
  withDate = false,
  seconds = false,
  now,
  className,
}: ObservedTimeProps): ReactNode {
  const current = useResolvedNow(now)
  const iso = toIso(observedAt)
  const age = formatAge(observedAt, current, { seconds })
  const utc = formatUtc(observedAt)
  if (iso === undefined || age === undefined) {
    return <span className={className}>time unknown</span>
  }
  return (
    <time dateTime={iso} className={className}>
      <WithDate text={age} utc={withDate ? utc : undefined} />
    </time>
  )
}

export interface DeadlineTimeProps {
  /** ISO 8601 time of the deadline. */
  at: string
  /** Also show the absolute time in UTC: "in 29 min (2026-10-13 14:03 UTC)". */
  withDate?: boolean
  /** The time the remainder is measured against; without it the shared clock is used. */
  now?: NowInput
  className?: string
}

/**
 * A deadline that lies ahead (an expiry, a wait limit), as a `<time>` element:
 * "in 29 min", or "passed 4 min ago" once it is over. A value that is not a
 * date is "time unknown". Use {@link ObservedTime} for times in the past.
 */
export function DeadlineTime({
  at,
  withDate = false,
  now,
  className,
}: DeadlineTimeProps): ReactNode {
  const current = useResolvedNow(now)
  const iso = toIso(at)
  const until = formatUntil(at, current)
  const utc = formatUtc(at)
  if (iso === undefined || until === undefined) {
    return <span className={className}>time unknown</span>
  }
  return (
    <time dateTime={iso} className={className}>
      <WithDate text={until} utc={withDate ? utc : undefined} />
    </time>
  )
}
