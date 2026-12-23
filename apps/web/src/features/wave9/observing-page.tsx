import {
  Badge,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import { Admonition, formatCount, ObservedTime } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { LiveReadView, Observation } from '../connections/live-read.tsx'
import { DiagnosticsFrame } from '../connections/page-frame.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { useTargetScope } from '../target/scope.tsx'
import { Figure, PerformanceLinks } from './history-parts.tsx'
import { observationCostQuery, STATS_POLL_MS } from './keys.ts'
import { formatMs } from './model.ts'

type ObservationCost = ResponseOf<'getObservationCost'>

const READS: Readonly<Record<ObservationCost['samplers'][number]['name'], MessageKey>> = {
  health: 'wave9.cost.read.health',
  statements: 'wave9.cost.read.statements',
  activity: 'wave9.cost.read.activity',
  storage: 'wave9.cost.read.storage',
  schema: 'wave9.cost.read.schema',
  advisors: 'wave9.cost.read.advisors',
}
const REASONS: Readonly<Record<ObservationCost['reasons'][number], MessageKey>> = {
  database_time: 'wave9.cost.reason.time',
  slow_sampler: 'wave9.cost.reason.slow',
}
const NOT_MEASURED: Readonly<Record<ObservationCost['database']['state'], MessageKey>> = {
  extension_missing: 'wave9.cost.notMeasured.extension',
  extension_outdated: 'wave9.cost.notMeasured.outdated',
  not_permitted: 'wave9.cost.notMeasured.permission',
  measured: 'wave9.cost.notMeasured.recent',
}

/** Cut, not rounded, so that a share just below a limit never reads as the limit. */
function percent(part: number, whole: number): string {
  const share = whole === 0 ? 0 : Math.floor((part / whole) * 10_000) / 100
  return share < 0.01
    ? t('wave9.cost.percent.tiny')
    : t('wave9.cost.percent', { percent: String(share) })
}
const duration = (ms: number | null): string =>
  ms === null ? t('wave9.cost.figure.unknown') : formatMs(ms)

/**
 * `/t/<product>/<project>/<environment>/performance/observing`: what ExponetDB's own reading costs
 * the database (performance.md §9). "Light" is only said when PostgreSQL itself counted.
 */
export function ObservingPage(): ReactNode {
  return (
    <DiagnosticsFrame section="performance" description={t('wave9.cost.description')}>
      <ObservingBody />
    </DiagnosticsFrame>
  )
}

function ObservingBody(): ReactNode {
  const { client } = useApi()
  const query = useQuery(observationCostQuery(client, useTargetScope().target.path))
  return (
    <section aria-labelledby="observing-title" className="flex flex-col gap-4">
      <PerformanceLinks current="observing" />
      <h2 id="observing-title" className="m-0 text-base font-medium">
        {t('wave9.cost.title')}
      </h2>
      <LiveReadView
        readable={toReadable(query, { staleAfterMs: 5 * STATS_POLL_MS })}
        what={nounPhrase('wave9.cost.what')}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
        ready={(value) => <CostView cost={value} />}
      />
    </section>
  )
}

function Verdict({ cost }: { readonly cost: ObservationCost }): ReactNode {
  switch (cost.verdict) {
    case 'light':
      return (
        <Admonition
          type="success"
          title={t('wave9.cost.light')}
          description={`${t('wave9.cost.light.body')}${cost.database.state === 'measured' && cost.database.atLeast ? ` ${t('wave9.cost.dropped')}` : ''}`}
        />
      )
    case 'noticeable':
      return (
        <Admonition
          type="warning"
          title={t('wave9.cost.noticeable')}
          description={cost.reasons.map((r) => t(REASONS[r])).join(' ')}
        />
      )
    case 'not_measured':
      return (
        <Admonition
          type="info"
          title={t('wave9.cost.notMeasured')}
          description={
            cost.recent !== null && cost.database.state === 'measured'
              ? t('wave9.cost.notMeasured.young')
              : t(NOT_MEASURED[cost.database.state])
          }
        />
      )
  }
}

function CostView({ cost }: { readonly cost: ObservationCost }): ReactNode {
  const { database, recent } = cost
  const connections = cost.samplers.reduce((sum, s) => sum + s.connections, 0)
  return (
    <div className="flex flex-col gap-6">
      <Observation source={cost.source} observedAt={cost.observedAt} />
      <Verdict cost={cost} />
      <dl
        className="m-0 grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-2 lg:grid-cols-4"
        data-slot="figures"
      >
        <Figure
          label={t('wave9.cost.figure.day')}
          note={
            recent === null
              ? undefined
              : t('wave9.cost.figure.covered', {
                  share: percent(recent.executionMs, recent.coveredMs),
                  time: formatMs(recent.coveredMs),
                })
          }
        >
          {recent === null
            ? t('wave9.cost.figure.unknown')
            : t('wave9.cost.figure.atLeast', { time: formatMs(recent.executionMs) })}
        </Figure>
        {database.state === 'measured' ? (
          <>
            <Figure label={t('wave9.cost.figure.processor')} note={t('wave9.cost.figure.since')}>
              {percent(database.executionMs, database.elapsedMs)}
            </Figure>
            <Figure label={t('wave9.cost.figure.all')} note={t('wave9.cost.figure.since')}>
              {percent(database.executionMs, database.allExecutionMs)}
            </Figure>
          </>
        ) : null}
        <Figure
          label={t('wave9.cost.figure.connections')}
          note={t('wave9.cost.figure.about', { time: formatMs(cost.connectionMs) })}
        >
          {formatCount(connections)}
        </Figure>
      </dl>
      {database.state === 'measured' ? (
        <p className="m-0 text-xs text-foreground-light">
          {t('wave9.cost.since')} <ObservedTime observedAt={database.since} />
          {database.atLeast && cost.verdict !== 'light' ? ` ${t('wave9.cost.dropped')}` : null}
        </p>
      ) : null}
      <Reads samplers={cost.samplers} />
    </div>
  )
}

function Reads({ samplers }: { readonly samplers: ObservationCost['samplers'] }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="m-0 text-sm font-medium">{t('wave9.cost.reads')}</h3>
      {samplers.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">{t('wave9.cost.reads.none')}</p>
      ) : (
        <div className="min-w-0 overflow-x-auto">
          <Table>
            <TableCaption className="sr-only">{t('wave9.cost.reads')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('wave9.cost.column.read')}</TableHead>
                {(['runs', 'connections', 'typical', 'longest', 'total'] as const).map((c) => (
                  <TableHead key={c} scope="col" className="text-right">
                    {t(COLUMNS[c])}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {samplers.map((s) => (
                <TableRow key={s.name}>
                  <TableCell>
                    <span className="flex flex-wrap items-center gap-2">
                      {t(READS[s.name])}
                      {s.slow ? <Badge variant="warning">{t('wave9.cost.slow')}</Badge> : null}
                    </span>
                  </TableCell>
                  {[
                    formatCount(s.runs),
                    formatCount(s.connections),
                    duration(s.typicalMs),
                    duration(s.longestMs),
                    // Without a single timed run the sum of nothing is not a zero.
                    duration(s.typicalMs === null ? null : s.totalMs),
                  ].map((text, i) => (
                    <TableCell
                      // biome-ignore lint/suspicious/noArrayIndexKey: the columns are fixed
                      key={i}
                      className="text-right whitespace-nowrap tabular-nums"
                    >
                      {text}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="m-0 text-xs text-foreground-light">{t('wave9.cost.reads.note')}</p>
    </div>
  )
}

const COLUMNS = {
  runs: 'wave9.cost.column.runs',
  connections: 'wave9.cost.column.connections',
  typical: 'wave9.cost.column.typical',
  longest: 'wave9.cost.column.longest',
  total: 'wave9.cost.column.total',
} as const satisfies Record<string, MessageKey>
