import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  formatCount,
  TimeSeriesChart,
  UntrustedName,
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
import {
  ACTIVITY_RANGES,
  type ActivityHistory,
  type ActivitySearch,
  largest,
  seriesPoints,
  total,
  withoutPending,
} from './history-model.ts'
import {
  ChartBlock,
  Figure,
  PerformanceLinks,
  RangeButtons,
  SamplingProblem,
} from './history-parts.tsx'
import { activityHistoryQuery, STATS_POLL_MS } from './keys.ts'
import { formatMs } from './model.ts'

/** Applications with a line in the chart; the table names the rest. */
const LINES = 4

/**
 * `/t/<product>/<project>/<environment>/performance/activity`: connections, open transactions and
 * lock waits over time (performance.md §7.1). A sample sees one instant every five minutes, and
 * the page says so: no lock wait here is not "nobody waited". What is there now is on Connections
 * and Locks, which the page links.
 */
export function ActivityPage({
  search,
  onSearch,
}: {
  readonly search: ActivitySearch
  readonly onSearch: (next: ActivitySearch) => void
}): ReactNode {
  return (
    <DiagnosticsFrame section="performance" description={t('wave9.activity.description')}>
      <ActivityBody search={search} onSearch={onSearch} />
    </DiagnosticsFrame>
  )
}

function ActivityBody({
  search,
  onSearch,
}: {
  readonly search: ActivitySearch
  readonly onSearch: (next: ActivitySearch) => void
}): ReactNode {
  const { client } = useApi()
  const path = useTargetScope().target.path
  const range = search.range ?? '24h'
  const query = useQuery(activityHistoryQuery(client, path, range))
  // A sampler that stopped is said by the answer itself.
  const readable = toReadable(query, { staleAfterMs: 20 * STATS_POLL_MS })
  return (
    <section aria-labelledby="activity-title" className="flex flex-col gap-4">
      <PerformanceLinks current="activity" />
      <h2 id="activity-title" className="m-0 text-base font-medium">
        {t('wave9.activity.title')}
      </h2>
      <RangeButtons
        ranges={ACTIVITY_RANGES}
        value={range}
        onChange={(next) => onSearch({ range: next })}
      />
      <LiveReadView
        readable={readable}
        what={nounPhrase('wave9.activity.what')}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
        ready={(value) => <ActivityView history={value} />}
      />
    </section>
  )
}

function ActivityView({ history }: { readonly history: ActivityHistory }): ReactNode {
  const href = useTargetHref()
  const Link = useLinkComponent()
  const points = withoutPending(
    history.points,
    (p) => p.state === 'measured' || p.failedSamples > 0,
  )
  const measured = points.filter((p) => p.state === 'measured')
  if (measured.length === 0) return <SamplingProblem sampling={history.sampling} nothing />

  const chart = (read: Parameters<typeof seriesPoints<(typeof points)[number]>>[2]) => ({
    state: 'ready' as const,
    value: seriesPoints(
      points,
      (p) => p.from,
      read,
      (p) =>
        t(
          p.state === 'measured'
            ? 'wave9.activity.gap.unknown'
            : p.failedSamples > 0
              ? 'wave9.history.gap.failed'
              : 'wave9.statement.gap.noSample',
        ),
    ),
    source: 'sampled' as const,
    observedAt: history.observedAt,
  })
  const limit = measured.at(-1)?.maxConnections ?? null
  const server = largest(points.map((p) => p.serverConnectionsMax))
  const waits = total(points.map((p) => p.samplesWithLockWaits)) ?? 0
  const samples = points.reduce((n, p) => n + p.samples, 0)
  const wait = largest(points.map((p) => p.longestLockWaitMs))
  const transaction = largest(points.map((p) => p.longestTransactionMs))
  const deadlocks = total(points.map((p) => p.deadlocks))
  const lines = history.applications.slice(0, LINES)
  return (
    <div className="flex flex-col gap-6">
      <Observation source={history.source} observedAt={history.observedAt} />
      <SamplingProblem sampling={history.sampling} nothing={false} />
      <dl
        className="m-0 grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2 lg:grid-cols-4"
        data-slot="figures"
      >
        <Figure
          label={t('wave9.activity.figure.connections')}
          note={
            server === null || limit === null
              ? undefined
              : t('wave9.activity.figure.server', {
                  count: formatCount(server),
                  limit: formatCount(limit),
                })
          }
        >
          {formatCount(largest(points.map((p) => p.connectionsMax)) ?? 0)}
        </Figure>
        <Figure
          label={t('wave9.activity.figure.waits')}
          note={
            wait === null ? undefined : t('wave9.activity.figure.longest', { time: formatMs(wait) })
          }
        >
          {t('wave9.activity.figure.ofSamples', {
            count: formatCount(waits),
            samples: formatCount(samples),
          })}
        </Figure>
        <Figure label={t('wave9.activity.figure.transaction')}>
          {transaction === null ? t('wave9.activity.figure.none') : formatMs(transaction)}
        </Figure>
        <Figure label={t('wave9.activity.figure.deadlocks')}>
          {deadlocks === null ? t('wave9.statement.total.none') : formatCount(deadlocks)}
        </Figure>
      </dl>
      <p className="m-0 text-xs text-foreground-light">
        {t('wave9.activity.instant')}{' '}
        <Link href={href('/connections')} className="underline focus-ring">
          {t('wave9.activity.now.connections')}
        </Link>{' '}
        <Link href={href('/locks')} className="underline focus-ring">
          {t('wave9.activity.now.locks')}
        </Link>
      </p>
      <ChartBlock title={t('wave9.activity.chart.connections')}>
        <TimeSeriesChart
          name={nounPhrase('wave9.activity.chart.connections')}
          data={chart({
            all: (p) => p.connectionsMax,
            active: (p) => p.activeMax,
            idle: (p) => p.idleInTransactionMax,
          })}
          series={[
            { key: 'all', label: t('wave9.activity.series.all') },
            { key: 'active', label: t('wave9.activity.series.active') },
            { key: 'idle', label: t('wave9.activity.series.idle') },
          ]}
        />
      </ChartBlock>
      <ChartBlock title={t('wave9.activity.chart.waits')}>
        <TimeSeriesChart
          name={nounPhrase('wave9.activity.chart.waits')}
          data={chart({ waits: (p) => p.lockWaitsMax })}
          series={[{ key: 'waits', label: t('wave9.activity.series.waits'), slot: 4 }]}
          height={140}
        />
      </ChartBlock>
      <div className="flex min-w-0 flex-col gap-4">
        <h3 className="m-0 text-sm font-medium">{t('wave9.activity.applications')}</h3>
        {lines.length === 0 ? (
          <p className="m-0 text-sm text-foreground-light">{t('wave9.activity.noApplication')}</p>
        ) : (
          <>
            <TimeSeriesChart
              name={nounPhrase('wave9.activity.applications')}
              data={chart(
                Object.fromEntries(
                  lines.map((a, i) => [`a${i}`, (_, at) => a.connections[at] ?? null]),
                ),
              )}
              series={lines.map((a, i) => ({
                key: `a${i}`,
                label: `${a.application === '' ? t('wave9.activity.unnamed') : a.application} (${a.role})`,
              }))}
            />
            <Applications history={history} />
          </>
        )}
      </div>
    </div>
  )
}

function Applications({ history }: { readonly history: ActivityHistory }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="min-w-0 overflow-x-auto">
        <Table>
          <TableCaption className="sr-only">{t('wave9.activity.applications')}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('wave9.activity.column.application')}</TableHead>
              <TableHead scope="col">{t('wave9.activity.column.role')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.activity.column.connections')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.activity.column.idle')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.activity.column.waits')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.applications.map((a) => (
              <TableRow key={JSON.stringify([a.application, a.role])}>
                <TableCell>
                  {a.application === '' ? (
                    <span className="text-foreground-light">{t('wave9.activity.unnamed')}</span>
                  ) : (
                    <UntrustedName name={a.application} mono />
                  )}
                </TableCell>
                <TableCell>
                  <UntrustedName name={a.role} mono />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatCount(a.connectionsMax)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatCount(a.idleInTransactionMax)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatCount(a.lockWaitsMax)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <p className="m-0 text-xs text-foreground-light">{t('wave9.activity.applications.note')}</p>
      {history.applicationsTruncated ? (
        <p className="m-0 text-xs text-foreground-light">{t('wave9.activity.truncated')}</p>
      ) : null}
    </div>
  )
}
