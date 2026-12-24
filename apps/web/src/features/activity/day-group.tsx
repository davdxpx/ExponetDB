import { cn } from '@exponetdb/ui'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { dayName, relativeDay } from './timeline.ts'

/** The rows of one day (UTC) under its name; `day` is absent for a time that could not be read. */
export function DayGroup(props: {
  readonly day: string | undefined
  readonly headingLevel: 2 | 3
  readonly children: ReactNode
}): ReactNode {
  const { day } = props
  const id = `timeline-${day ?? 'unknown'}`
  const relative = day === undefined ? undefined : relativeDay(day, Date.now())
  const Heading = `h${props.headingLevel}` as const
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <Heading id={id} className="m-0 flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
        {relative === undefined ? null : (
          <span>{t(relative === 'today' ? 'timeline.today' : 'timeline.yesterday')}</span>
        )}
        <span className={cn(relative !== undefined && 'font-normal text-foreground-light')}>
          {day === undefined ? t('timeline.unknownDay') : dayName(day)}
        </span>
      </Heading>
      <ol className="m-0 flex list-none flex-col overflow-hidden rounded-lg border bg-surface-100 p-0 shadow-xs">
        {props.children}
      </ol>
    </section>
  )
}
