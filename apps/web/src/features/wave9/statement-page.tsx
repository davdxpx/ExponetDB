import { Badge, Button } from '@exponetdb/ui'
import {
  Admonition,
  formatCount,
  ObservedTime,
  StateMessage,
  TimeSeriesChart,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { LiveReadView, Observation } from '../connections/live-read.tsx'
import { DiagnosticsFrame } from '../connections/page-frame.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { useTargetScope } from '../target/scope.tsx'
import { useTargetHref } from '../target-ops/links.ts'
import { STATS_POLL_MS, statementHistoryQuery } from './keys.ts'
import { formatMs } from './model.ts'
import { SAMPLING_KEYS } from './performance-model.ts'
import { RegressionNote } from './performance-page.tsx'
import { StatementAdviceSection } from './statement-advice.tsx'
import {
  chartPoints,
  DEFAULT_HISTORY_RANGE,
  HISTORY_RANGES,
  type HistoryPoint,
  type StatementHistory,
  type StatementSearch,
  statementHref,
} from './statement-model.ts'

/** `200 ms` in one line: the narrow axis breaks a label at a plain space. */
const formatAxisMs = (ms: number) => formatMs(ms).replaceAll(' ', '\u00a0')

const RANGE_LABELS = {
  '24h': 'wave9.statement.range.24h',
  '7d': 'wave9.statement.range.7d',
  '30d': 'wave9.statement.range.30d',
  '1y': 'wave9.statement.range.1y',
} as const

/**
 * `/t/<product>/<project>/<environment>/performance/<queryId>`: one statement
 * over time (performance.md §2): how long a call took, how often it ran, and
 * the migrations, restarts and resets of the same time. An interval without a
 * value is a gap with its reason, never a zero. Migrations stand beside the
 * curve as a coincidence in time, never as the cause.
 */
export function StatementPage(props: {
  readonly queryId: string
  readonly search: StatementSearch
  readonly onSearch: (next: StatementSearch) => void
}): ReactNode {
  return (
    <DiagnosticsFrame section="performance" description={t('wave9.statement.description')}>
      <StatementBody {...props} />
    </DiagnosticsFrame>
  )
}

function StatementBody({
  queryId,
  search,
  onSearch,
}: {
  readonly queryId: string
  readonly search: StatementSearch
  readonly onSearch: (next: StatementSearch) => void
}): ReactNode {
  const { client } = useApi()
  const path = useTargetScope().target.path
  const href = useTargetHref()
  const Link = useLinkComponent()
  const range = search.range ?? DEFAULT_HISTORY_RANGE
  const query = useQuery(statementHistoryQuery(client, path, queryId, range, search.role))
  const readable = toReadable(query, { staleAfterMs: 10 * STATS_POLL_MS + 60_000 })
  const unknown =
    query.data === undefined && readable.state === 'failed' && readable.error.code === 'NOT_FOUND'
  return (
    <section aria-labelledby="statement-title" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <Link
          href={href('/performance')}
          className="self-start text-sm text-foreground-light underline focus-ring"
        >
          {t('wave9.statement.back')}
        </Link>
        <h2 id="statement-title" className="m-0 text-base font-medium">
          {t('wave9.statement.title')}
        </h2>
      </div>
      <fieldset className="m-0 flex flex-wrap items-center gap-2 border-0 p-0">
        <legend className="sr-only">{t('wave9.statement.range')}</legend>
        {HISTORY_RANGES.map((value) => (
          <Button
            key={value}
            type="button"
            size="tiny"
            variant={range === value ? 'default' : 'outline'}
            aria-pressed={range === value}
            onClick={() => onSearch({ ...search, range: value })}
          >
            {t(RANGE_LABELS[value])}
          </Button>
        ))}
      </fieldset>
      {search.role === undefined ? null : (
        <p className="m-0 text-xs text-foreground-light" data-slot="role-filter">
          {t('wave9.statement.role.only')} <UntrustedName name={search.role} mono />{' '}
          <Link
            href={`${statementHref(href('/performance'), queryId)}?range=${range}`}
            className="underline focus-ring"
          >
            {t('wave9.statement.role.all')}
          </Link>
        </p>
      )}
      {unknown ? (
        <StateMessage
          data-state="statement-unknown"
          title={t('wave9.statement.unknown.title')}
          headingLevel={3}
        >
          <p>
            {t(
              search.role === undefined
                ? 'wave9.statement.unknown.body'
                : 'wave9.statement.unknown.role',
            )}
          </p>
        </StateMessage>
      ) : (
        <LiveReadView
          readable={readable}
          what={nounPhrase('wave9.statement.what')}
          onRetry={() => void query.refetch()}
          busy={query.isFetching}
          ready={(value) => (
            <HistoryView
              history={value}
              advice={<StatementAdviceSection queryId={queryId} role={search.role} />}
            />
          )}
        />
      )}
    </section>
  )
}

const gapWords = (state: Exclude<HistoryPoint['state'], 'measured'>): string =>
  t(state === 'no_sample' ? 'wave9.statement.gap.noSample' : 'wave9.statement.gap.notRecorded')

function HistoryView({
  history,
  advice,
}: {
  readonly history: StatementHistory
  readonly advice: ReactNode
}): ReactNode {
  const problem = history.sampling.state === 'active' ? undefined : history.sampling.state
  const chart = (metric: 'meanTimeMs' | 'calls') => ({
    state: 'ready' as const,
    value: chartPoints(history.points, metric, gapWords),
    source: 'sampled' as const,
    observedAt: history.observedAt,
  })
  return (
    <div className="flex flex-col gap-6">
      <Observation source={history.source} observedAt={history.observedAt} />
      {problem === undefined ? null : (
        <Admonition
          type="warning"
          title={t(SAMPLING_KEYS[problem].title)}
          description={t('wave9.statement.samplingStopped')}
        />
      )}
      <div className="flex flex-col gap-2">
        {history.textRedacted ? (
          <p className="m-0 text-xs text-foreground-light" data-redacted="">
            <Badge>{t('wave9.statements.redacted')}</Badge> {t('wave9.statements.redacted.note')}
          </p>
        ) : null}
        <div className="rounded-md border border-default bg-surface-100 p-3">
          <UntrustedText
            text={history.normalizedText}
            mono
            maxLines={12}
            maxCodePoints={2000}
            label={t('wave9.statements.column.statement')}
          />
        </div>
        <p className="m-0 text-xs text-foreground-light">
          {history.database === null ? null : (
            <>
              {t('wave9.statements.database')} <UntrustedName name={history.database} mono />{' '}
            </>
          )}
          {history.roles.length === 0 ? null : t('wave9.statements.role')}{' '}
          {history.roles.map((role) => (
            <span key={role} className="mr-2">
              <UntrustedName name={role} mono />
            </span>
          ))}
          {history.rolesTruncated ? t('wave9.statement.role.more') : null}
        </p>
      </div>
      <dl className="m-0 grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-3" data-slot="totals">
        <Figure label={t('wave9.statement.total.mean')}>
          {history.total.meanTimeMs === null
            ? t('wave9.statement.total.none')
            : formatMs(history.total.meanTimeMs)}
        </Figure>
        <Figure label={t('wave9.statement.total.calls')}>
          {history.total.calls === null
            ? t('wave9.statement.total.none')
            : formatCount(history.total.calls)}
        </Figure>
        <Figure label={t('wave9.statement.total.time')}>
          {history.total.totalTimeMs === null
            ? t('wave9.statement.total.none')
            : formatMs(history.total.totalTimeMs)}
        </Figure>
      </dl>
      <RegressionNote regression={history.regression} />
      {advice}
      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="m-0 text-sm font-medium">{t('wave9.statement.chart.mean')}</h3>
        <TimeSeriesChart
          name={nounPhrase('wave9.statement.chart.mean')}
          data={chart('meanTimeMs')}
          series={[{ key: 'meanTimeMs', label: t('wave9.statement.chart.mean') }]}
          formatValue={formatAxisMs}
          emptyTitle={t('wave9.statement.chart.empty')}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="m-0 text-sm font-medium">{t('wave9.statement.chart.calls')}</h3>
        <TimeSeriesChart
          name={nounPhrase('wave9.statement.chart.calls')}
          data={chart('calls')}
          series={[{ key: 'calls', label: t('wave9.statement.chart.calls'), slot: 2 }]}
          formatValue={formatCount}
          height={140}
          emptyTitle={t('wave9.statement.chart.empty')}
        />
        <p className="m-0 text-xs text-foreground-light">{t('wave9.statement.chart.running')}</p>
      </div>
      <Events history={history} />
    </div>
  )
}

function Figure(props: { readonly label: string; readonly children: ReactNode }): ReactNode {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-default p-3">
      <dt className="text-xs text-foreground-light">{props.label}</dt>
      <dd className="m-0 text-lg tabular-nums">{props.children}</dd>
    </div>
  )
}

/** What else happened in the window, newest first: migrations, restarts, resets. */
function Events({ history }: { readonly history: StatementHistory }): ReactNode {
  const events = [
    ...(history.migrations ?? []).map((m) => ({
      at: m.appliedAt,
      key: `m-${m.migrationId}`,
      body: (
        <>
          {t('wave9.statement.events.migration')} <UntrustedName name={m.name} mono />
        </>
      ),
    })),
    ...history.resets.map((r) => ({
      at: r.at,
      key: `r-${r.at}-${r.kind}`,
      body:
        r.kind === 'server_restart'
          ? t('wave9.statement.events.restart')
          : t('wave9.statement.events.reset'),
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  return (
    <div className="flex flex-col gap-2" data-slot="events">
      <h3 className="m-0 text-sm font-medium">{t('wave9.statement.events')}</h3>
      <p className="m-0 text-xs text-foreground-light">{t('wave9.statement.events.note')}</p>
      {history.migrations === null ? (
        <p className="m-0 text-xs text-foreground-light">
          {t(
            history.migrationsState === 'not_permitted'
              ? 'wave9.statement.events.notPermitted'
              : 'wave9.statement.events.ledgerUnknown',
          )}
        </p>
      ) : null}
      {events.length === 0 ? (
        history.migrations === null ? null : (
          <p className="m-0 text-sm text-foreground-light">{t('wave9.statement.events.none')}</p>
        )
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {events.map((event) => (
            <li key={event.key} className="flex flex-wrap items-baseline gap-x-3">
              <span className="text-xs text-foreground-light">
                <ObservedTime observedAt={event.at} withDate />
              </span>
              <span className="min-w-0">{event.body}</span>
            </li>
          ))}
        </ul>
      )}
      {history.migrationsTruncated ? (
        <p className="m-0 text-xs text-foreground-light">{t('wave9.statement.events.truncated')}</p>
      ) : null}
      {history.resetsTruncated ? (
        <p className="m-0 text-xs text-foreground-light">
          {t('wave9.statement.events.resetsTruncated')}
        </p>
      ) : null}
    </div>
  )
}
