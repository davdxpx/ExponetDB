import { Button } from '@exponetdb/ui'
import { Admonition, StateMessage, useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { useTargetHref } from '../target-ops/links.ts'
import type { ActivityRange, HistorySampling, StorageRange } from './history-model.ts'

/**
 * What the history pages below Performance share. The words stand here and not in
 * `history-model.ts`: pages outside Performance reach that file, and not this chunk of words.
 */

const RANGE_KEYS = {
  '24h': 'wave9.statement.range.24h',
  '7d': 'wave9.statement.range.7d',
  '30d': 'wave9.statement.range.30d',
  '90d': 'wave9.history.range.90d',
  '1y': 'wave9.statement.range.1y',
} as const satisfies Record<ActivityRange | StorageRange, MessageKey>

const HISTORY_SAMPLING_KEYS: Readonly<
  Record<
    Exclude<HistorySampling['state'], 'active'>,
    { readonly title: MessageKey; readonly body: MessageKey }
  >
> = {
  not_sampled_yet: {
    title: 'wave9.history.sampling.notYet.title',
    body: 'wave9.history.sampling.notYet.body',
  },
  not_permitted: {
    title: 'wave9.history.sampling.notPermitted.title',
    body: 'wave9.history.sampling.notPermitted.body',
  },
  failing: {
    title: 'wave9.history.sampling.failing.title',
    body: 'wave9.history.sampling.earlier',
  },
  stopped: {
    title: 'wave9.history.sampling.stopped.title',
    body: 'wave9.history.sampling.earlier',
  },
}

/** The pages of Performance; the current one is marked. */
export function PerformanceLinks({
  current,
}: {
  readonly current: 'statements' | 'tables' | 'activity' | 'growth' | 'roles' | 'observing'
}): ReactNode {
  const href = useTargetHref()
  const Link = useLinkComponent()
  const pages = [
    { id: 'statements', to: '/performance', label: t('wave9.history.links.statements') },
    { id: 'tables', to: '/performance?view=tables', label: t('wave9.history.links.tables') },
    { id: 'activity', to: '/performance/activity', label: t('wave9.history.links.activity') },
    { id: 'growth', to: '/performance/growth', label: t('wave9.history.links.growth') },
    { id: 'roles', to: '/performance/roles', label: t('wave9.history.links.roles') },
    { id: 'observing', to: '/performance/observing', label: t('wave9.history.links.observing') },
  ] as const
  return (
    <nav aria-label={t('wave9.history.links')} className="border-b border-default">
      <ul className="m-0 -mb-px flex list-none flex-wrap gap-x-5 p-0 text-sm">
        {pages.map((page) => (
          <li key={page.id}>
            <Link
              href={href(page.to)}
              aria-current={page.id === current ? 'page' : undefined}
              className="block border-b-2 border-transparent py-2 text-foreground-light focus-ring hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
            >
              {page.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}

export function RangeButtons<R extends keyof typeof RANGE_KEYS>({
  ranges,
  value,
  onChange,
}: {
  readonly ranges: readonly R[]
  readonly value: R
  readonly onChange: (next: R) => void
}): ReactNode {
  return (
    <fieldset className="m-0 flex flex-wrap items-center gap-2 border-0 p-0">
      <legend className="sr-only">{t('wave9.statement.range')}</legend>
      {ranges.map((range) => (
        <Button
          key={range}
          type="button"
          size="tiny"
          variant={value === range ? 'default' : 'outline'}
          aria-pressed={value === range}
          onClick={() => onChange(range)}
        >
          {t(RANGE_KEYS[range])}
        </Button>
      ))}
    </fieldset>
  )
}

/** Why the newest values are missing. Nothing measured at all replaces the page's content. */
export function SamplingProblem({
  sampling,
  nothing,
}: {
  readonly sampling: HistorySampling
  /** No value in the whole range. */
  readonly nothing: boolean
}): ReactNode {
  if (sampling.state === 'active') {
    return nothing ? (
      <p className="m-0 text-sm text-foreground-light">{t('wave9.history.nothing')}</p>
    ) : null
  }
  const words = HISTORY_SAMPLING_KEYS[sampling.state]
  const code =
    sampling.lastErrorCode === null
      ? null
      : t('wave9.statements.sampling.lastError', { code: sampling.lastErrorCode })
  return nothing ? (
    <StateMessage data-state="history-nothing" title={t(words.title)} headingLevel={3}>
      <p>{t(sampling.state === 'not_permitted' ? words.body : NOTHING_YET)}</p>
      {code === null ? null : <p className="text-xs">{code}</p>}
    </StateMessage>
  ) : (
    <Admonition
      type="warning"
      title={t(words.title)}
      description={`${t(words.body)}${code === null ? '' : ` ${code}`}`}
    />
  )
}

const NOTHING_YET = 'wave9.history.sampling.notYet.body'

export function Figure(props: {
  readonly label: string
  readonly children: ReactNode
  readonly note?: string | undefined
}): ReactNode {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-default p-3">
      <dt className="text-xs text-foreground-light">{props.label}</dt>
      <dd className="m-0 text-lg tabular-nums">
        {props.children}
        {props.note === undefined ? null : (
          <span className="block text-xs text-foreground-light">{props.note}</span>
        )}
      </dd>
    </div>
  )
}

export function ChartBlock(props: {
  readonly title: string
  readonly note?: string | undefined
  readonly children: ReactNode
}): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="m-0 text-sm font-medium">{props.title}</h3>
      {props.note === undefined ? null : (
        <p className="m-0 text-xs text-foreground-light">{props.note}</p>
      )}
      {props.children}
    </div>
  )
}
