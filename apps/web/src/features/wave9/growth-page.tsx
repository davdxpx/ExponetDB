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
import {
  formatCount,
  ObservedTime,
  StateMessage,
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
  type GrowthSearch,
  growthHref,
  STORAGE_RANGES,
  type StorageHistory,
  type StorageRange,
  seriesPoints,
  type TableHistory,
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
import { storageHistoryQuery, tableHistoryQuery } from './keys.ts'
import { formatBytes } from './model.ts'
import { Missing } from './parts.tsx'

/** The samples come every six hours; older than a day and a half is an earlier read. */
const STALE_MS = 36 * 3_600_000
/** Indexes with a line in a table's chart. */
const LINES = 4
/** `12.0 GiB` in one line: the narrow axis breaks a label at a plain space. */
const formatAxisBytes = (bytes: number) => formatBytes(bytes).replaceAll(' ', '\u00a0')
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)
const noon = (day: string) => `${day}T12:00:00Z`

/**
 * `/t/<product>/<project>/<environment>/performance/growth`: the size of the database per day, the
 * tables that changed most, the indexes nobody reads, and with `?schema&table` one table day by
 * day (performance.md §7.2). An index that enforces a rule is never called unused, one that was
 * not read for a few days neither, and what is unused is so on this server, never "unneeded".
 */
export function GrowthPage({
  search,
  onSearch,
}: {
  readonly search: GrowthSearch
  readonly onSearch: (next: GrowthSearch) => void
}): ReactNode {
  const { schema, table } = search
  const range = search.range ?? '30d'
  return (
    <DiagnosticsFrame section="performance" description={t('wave9.growth.description')}>
      <section aria-labelledby="growth-title" className="flex flex-col gap-4">
        <PerformanceLinks current="growth" />
        {schema === undefined || table === undefined ? (
          <h2 id="growth-title" className="m-0 text-base font-medium">
            {t('wave9.growth.title')}
          </h2>
        ) : (
          <TableHeading schema={schema} table={table} range={range} />
        )}
        <RangeButtons
          ranges={STORAGE_RANGES}
          value={range}
          onChange={(next) => onSearch({ ...search, range: next })}
        />
        {schema === undefined || table === undefined ? (
          <DatabaseGrowth range={range} />
        ) : (
          <TableGrowth schema={schema} table={table} range={range} />
        )}
      </section>
    </DiagnosticsFrame>
  )
}

function TableHeading(props: {
  readonly schema: string
  readonly table: string
  readonly range: StorageRange
}): ReactNode {
  const href = useTargetHref()
  const Link = useLinkComponent()
  return (
    <div className="flex flex-col gap-1">
      <Link
        href={growthHref(href('/performance/growth'), { range: props.range })}
        className="self-start text-sm text-foreground-light underline focus-ring"
      >
        {t('wave9.growth.back')}
      </Link>
      <h2 id="growth-title" className="m-0 text-base font-medium">
        <TableName schema={props.schema} table={props.table} />
      </h2>
    </div>
  )
}

function TableName(props: { readonly schema: string; readonly table: string }): ReactNode {
  return (
    <>
      <UntrustedName name={props.schema} mono />
      <span className="text-foreground-lighter">.</span>
      <UntrustedName name={props.table} mono />
    </>
  )
}

function DatabaseGrowth({ range }: { readonly range: StorageRange }): ReactNode {
  const { client } = useApi()
  const path = useTargetScope().target.path
  const query = useQuery(storageHistoryQuery(client, path, range))
  return (
    <LiveReadView
      readable={toReadable(query, { staleAfterMs: STALE_MS })}
      what={nounPhrase('wave9.growth.what')}
      onRetry={() => void query.refetch()}
      busy={query.isFetching}
      ready={(value) => <DatabaseView history={value} />}
    />
  )
}

const changed = (from: number, to: number): string =>
  from === to
    ? t('wave9.growth.unchanged')
    : t(to > from ? 'wave9.growth.more' : 'wave9.growth.less', {
        size: formatBytes(Math.abs(to - from)),
      })

const noValue = (): string => t('wave9.statement.gap.noSample')

function DatabaseView({ history }: { readonly history: StorageHistory }): ReactNode {
  const measured = history.points.filter((p) => p.databaseBytes !== null)
  const first = measured[0]
  const last = measured.at(-1)
  if (first === undefined || last === undefined) {
    return <SamplingProblem sampling={history.sampling} nothing />
  }
  const unused = history.unusedIndexes
  return (
    <div className="flex flex-col gap-6">
      <Observation source={history.source} observedAt={history.observedAt} />
      <SamplingProblem sampling={history.sampling} nothing={false} />
      <dl className="m-0 grid grid-cols-[minmax(0,1fr)] gap-3 sm:grid-cols-3" data-slot="figures">
        <Figure label={t('wave9.growth.figure.size')}>
          {formatBytes(last.databaseBytes ?? 0)}
        </Figure>
        <Figure
          label={t('wave9.growth.figure.change')}
          note={t('wave9.growth.since', { day: first.day })}
        >
          {first === last
            ? t('wave9.growth.oneDay')
            : changed(first.databaseBytes ?? 0, last.databaseBytes ?? 0)}
        </Figure>
        <Figure
          label={t('wave9.growth.figure.unused', { days: unused.afterDays })}
          note={
            unused.count === 0
              ? undefined
              : t('wave9.growth.figure.unusedSize', {
                  size: formatBytes(unused.bytes),
                })
          }
        >
          {formatCount(unused.count)}
        </Figure>
      </dl>
      <ChartBlock title={t('wave9.growth.chart.size')}>
        <TimeSeriesChart
          name={nounPhrase('wave9.growth.chart.size')}
          data={{
            state: 'ready',
            value: seriesPoints(
              withoutPending(history.points, (p) => p.state === 'measured'),
              (p) => noon(p.day),
              { size: (p) => p.databaseBytes },
              noValue,
            ),
            source: 'sampled',
            observedAt: history.observedAt,
          }}
          series={[{ key: 'size', label: t('wave9.growth.chart.size') }]}
          formatValue={formatAxisBytes}
        />
      </ChartBlock>
      <TablesByGrowth history={history} lastDay={last.day} />
      <IndexesByUse history={history} lastDay={last.day} />
      {history.measuredTruncated ? (
        <p className="m-0 text-xs text-foreground-light">{t('wave9.growth.measuredTruncated')}</p>
      ) : null}
    </div>
  )
}

const counted = (value: number | null): ReactNode =>
  value === null ? <Missing>{t('wave9.growth.notKnown')}</Missing> : formatCount(value)

interface ListProps {
  readonly history: StorageHistory
  /** The newest measured day; what ends before it was dropped or is no longer among the largest. */
  readonly lastDay: string
}

function TablesByGrowth({ history, lastDay }: ListProps): ReactNode {
  const href = useTargetHref()
  const Link = useLinkComponent()
  if (history.tables.length === 0) {
    return <p className="m-0 text-sm text-foreground-light">{t('wave9.growth.noTables')}</p>
  }
  return (
    <ChartBlock title={t('wave9.growth.tables')} note={t('wave9.growth.tables.note')}>
      <div className="min-w-0 overflow-x-auto">
        <Table>
          <TableCaption className="sr-only">{t('wave9.growth.tables')}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('wave9.tables.column.table')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.growth.column.change')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.tables.column.size')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.tables.column.tuples')}
              </TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.growth.column.vacuums')}
              </TableHead>
              <TableHead scope="col">{t('wave9.growth.column.lastVacuum')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.tables.map((row) => (
              <TableRow key={JSON.stringify([row.schema, row.table])} data-table="">
                <TableCell className="align-top">
                  <Link
                    href={growthHref(href('/performance/growth'), {
                      range: history.range,
                      schema: row.schema,
                      table: row.table,
                    })}
                    className="block w-max underline focus-ring"
                  >
                    <TableName schema={row.schema} table={row.table} />
                  </Link>
                  {row.lastDay === lastDay ? null : (
                    <div className="text-xs text-foreground-light">
                      {t('wave9.growth.lastSeen', { day: row.lastDay })}
                    </div>
                  )}
                </TableCell>
                <TableCell className="text-right align-top text-xs whitespace-nowrap tabular-nums">
                  <div>{changed(row.firstBytes, row.lastBytes)}</div>
                  <div className="text-foreground-light">
                    {t('wave9.growth.since', { day: row.firstDay })}
                  </div>
                </TableCell>
                <TableCell className="text-right align-top text-xs whitespace-nowrap tabular-nums">
                  <div>{formatBytes(row.sizeBytes)}</div>
                  <div className="text-foreground-light">
                    {t('wave9.tables.indexSize', { size: formatBytes(row.indexBytes) })}
                  </div>
                </TableCell>
                <TableCell className="text-right align-top text-xs whitespace-nowrap tabular-nums">
                  <div>{t('wave9.tables.live', { count: formatCount(row.liveRows) })}</div>
                  <div>{t('wave9.tables.dead', { count: formatCount(row.deadRows) })}</div>
                </TableCell>
                <TableCell className="text-right align-top tabular-nums">
                  {counted(total([row.vacuums, row.autovacuums]))}
                </TableCell>
                <TableCell className="align-top text-xs whitespace-nowrap">
                  {row.lastVacuumAt === null ? (
                    <Missing>{t('wave9.tables.never')}</Missing>
                  ) : (
                    <ObservedTime observedAt={row.lastVacuumAt} />
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {history.tablesTruncated ? (
        <p className="m-0 text-xs text-foreground-light">{t('wave9.growth.tables.truncated')}</p>
      ) : null}
    </ChartBlock>
  )
}

function IndexesByUse({ history, lastDay }: ListProps): ReactNode {
  const href = useTargetHref()
  const Link = useLinkComponent()
  if (history.indexes.length === 0) return null
  return (
    <ChartBlock title={t('wave9.growth.indexes')} note={t('wave9.growth.indexes.note')}>
      <div className="min-w-0 overflow-x-auto">
        <Table>
          <TableCaption className="sr-only">{t('wave9.growth.indexes')}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('wave9.growth.column.index')}</TableHead>
              <TableHead scope="col">{t('wave9.tables.column.table')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('wave9.tables.column.size')}
              </TableHead>
              <TableHead scope="col">{t('wave9.growth.column.use')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.indexes.map((row) => (
              <TableRow key={JSON.stringify([row.schema, row.table, row.index])} data-index="">
                <TableCell className="align-top">
                  <UntrustedName name={row.index} mono />
                </TableCell>
                <TableCell className="align-top">
                  <div className="w-max">
                    <TableName schema={row.schema} table={row.table} />
                  </div>
                </TableCell>
                <TableCell className="text-right align-top text-xs whitespace-nowrap tabular-nums">
                  <div>{formatBytes(row.sizeBytes)}</div>
                  <div className="text-foreground-light">
                    {changed(row.firstBytes, row.sizeBytes)}
                  </div>
                </TableCell>
                <TableCell className="align-top text-xs whitespace-nowrap">
                  {row.lastDay !== lastDay ? (
                    t('wave9.growth.lastSeen', { day: row.lastDay })
                  ) : row.unusedSince === null ? (
                    t(row.use === 'read' ? 'wave9.growth.use.read' : 'wave9.growth.use.notKnown')
                  ) : row.enforces ? (
                    t('wave9.growth.use.enforces', { day: row.unusedSince })
                  ) : daysBetween(row.unusedSince, row.lastDay) <
                    history.unusedIndexes.afterDays ? (
                    t('wave9.growth.use.unread', { day: row.unusedSince })
                  ) : (
                    <Badge variant="warning">
                      {t('wave9.growth.use.unused', { day: row.unusedSince })}
                    </Badge>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {history.indexesTruncated ? (
        <p className="m-0 text-xs text-foreground-light">{t('wave9.growth.indexes.truncated')}</p>
      ) : null}
      <p className="m-0 text-xs text-foreground-light">
        {t('wave9.tables.advisorsHint')}{' '}
        <Link href={href('/advisors')} className="text-primary underline focus-ring">
          {t('wave9.tables.advisorsLink')}
        </Link>
      </p>
    </ChartBlock>
  )
}

// ----- one table -----

function TableGrowth(props: {
  readonly schema: string
  readonly table: string
  readonly range: StorageRange
}): ReactNode {
  const { client } = useApi()
  const path = useTargetScope().target.path
  const query = useQuery(tableHistoryQuery(client, path, props.schema, props.table, props.range))
  const readable = toReadable(query, { staleAfterMs: STALE_MS })
  if (
    query.data === undefined &&
    readable.state === 'failed' &&
    readable.error.code === 'NOT_FOUND'
  ) {
    return (
      <StateMessage
        data-state="table-unknown"
        title={t('wave9.growth.unknown.title')}
        headingLevel={3}
      >
        <p>{t('wave9.growth.unknown.body')}</p>
      </StateMessage>
    )
  }
  return (
    <LiveReadView
      readable={readable}
      what={nounPhrase('wave9.growth.table.what')}
      onRetry={() => void query.refetch()}
      busy={query.isFetching}
      ready={(value) => <TableView history={value} />}
    />
  )
}

function TableView({ history }: { readonly history: TableHistory }): ReactNode {
  const points = withoutPending(history.points, (p) => p.state === 'measured')
  const chart = (read: Parameters<typeof seriesPoints<(typeof points)[number]>>[2]) => ({
    state: 'ready' as const,
    value: seriesPoints(
      points,
      (p) => noon(p.day),
      read,
      (p) =>
        t(p.state === 'measured' ? 'wave9.growth.gap.counter' : 'wave9.statement.gap.noSample'),
    ),
    source: 'sampled' as const,
    observedAt: history.observedAt,
  })
  const lines = history.indexes.slice(0, LINES)
  return (
    <div className="flex flex-col gap-6">
      <Observation source={history.source} observedAt={history.observedAt} />
      <SamplingProblem sampling={history.sampling} nothing={false} />
      <ChartBlock title={t('wave9.growth.chart.table')}>
        <TimeSeriesChart
          name={nounPhrase('wave9.growth.chart.table')}
          data={chart({ table: (p) => p.sizeBytes, indexes: (p) => p.indexBytes })}
          series={[
            { key: 'table', label: t('wave9.growth.series.table') },
            { key: 'indexes', label: t('wave9.growth.series.indexes') },
          ]}
          formatValue={formatAxisBytes}
        />
      </ChartBlock>
      <ChartBlock title={t('wave9.growth.chart.rows')} note={t('wave9.growth.chart.rows.note')}>
        <TimeSeriesChart
          name={nounPhrase('wave9.growth.chart.rows')}
          data={chart({ live: (p) => p.liveRows, dead: (p) => p.deadRows })}
          series={[
            { key: 'live', label: t('wave9.growth.series.live') },
            { key: 'dead', label: t('wave9.growth.series.dead') },
          ]}
        />
      </ChartBlock>
      <ChartBlock
        title={t('wave9.growth.chart.vacuums')}
        note={t('wave9.growth.chart.vacuums.note')}
      >
        <TimeSeriesChart
          name={nounPhrase('wave9.growth.chart.vacuums')}
          data={chart({ auto: (p) => p.autovacuums, byHand: (p) => p.vacuums })}
          series={[
            { key: 'auto', label: t('wave9.growth.series.auto') },
            { key: 'byHand', label: t('wave9.growth.series.byHand') },
          ]}
          height={140}
        />
      </ChartBlock>
      {lines.length === 0 ? null : (
        <ChartBlock
          title={t('wave9.growth.chart.indexes')}
          note={
            history.indexes.length > LINES || history.indexesTruncated
              ? t('wave9.growth.chart.indexes.note', { count: LINES })
              : undefined
          }
        >
          <TimeSeriesChart
            name={nounPhrase('wave9.growth.chart.indexes')}
            data={chart(
              Object.fromEntries(lines.map((x, i) => [`i${i}`, (_, at) => x.sizes[at] ?? null])),
            )}
            series={lines.map((x, i) => ({ key: `i${i}`, label: x.index }))}
            formatValue={formatAxisBytes}
          />
        </ChartBlock>
      )}
    </div>
  )
}
