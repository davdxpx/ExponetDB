import type { TargetHealthHistory } from '@exponetdb/sdk/operations'
import {
  Button,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  DatePicker,
  type DatePickerRange,
  formatCount,
  ObservedTime,
  ReadableView,
  TimeSeriesChart,
  type TimeSeriesSeries,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { type ReactNode, useMemo, useState } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { nounPhrase } from '../target/phrases.ts'
import { Block, HealthStateChip } from './block.tsx'
import {
  gapCauseKey,
  gapReasonKey,
  historyPoints,
  historyTotals,
  SERIES_KEYS,
  seriesLabelKey,
  worstOf,
} from './health-model.ts'
import {
  DEFAULT_SELECTION,
  dayString,
  HISTORY_MAX_DAYS,
  HISTORY_RANGES,
  type HistoryRange,
  type HistorySelection,
  historyWindow,
  pickableDays,
  RETENTION_DEFAULT_DAYS,
  RETENTION_MIN_DAYS,
} from './history-range.ts'
import { type BlockRead, type HealthHistory, useHealthHistory } from './queries.ts'

const HEADING = 3

const RANGE_LABEL = {
  '1h': 'overview.history.range.1h',
  '6h': 'overview.history.range.6h',
  '24h': 'overview.history.range.24h',
  '7d': 'overview.history.range.7d',
  '14d': 'overview.history.range.14d',
} as const

/** Words for one gap: its cause and, when the server derived one, the reason. */
export function gapWords(gap: TargetHealthHistory['gaps'][number]): string {
  const cause = t(gapCauseKey(gap.cause))
  return gap.reason === null ? cause : `${cause} (${t(gapReasonKey(gap.reason)).toLowerCase()})`
}

/**
 * The chart's series, labelled when they are drawn: a label made
 * at module scope would read the message catalog before it is loaded (it loads beside the
 * page, WEB-BUNDLE) and keep the raw key.
 */
function historySeries(): readonly TimeSeriesSeries[] {
  return SERIES_KEYS.map((key) => ({ key, label: t(seriesLabelKey(key)) }))
}

/** How many samples of the range had which state, worst first; a state without one is left out. */
function sampleCounts(history: TargetHealthHistory): string {
  const totals = historyTotals(history)
  const parts = [...SERIES_KEYS]
    .reverse()
    .filter((key) => totals[key] > 0)
    .map((key) =>
      t('overview.history.samples.part', {
        count: formatCount(totals[key]),
        state: t(seriesLabelKey(key)),
      }),
    )
  return parts.length === 0 ? '0' : parts.join(', ')
}

/**
 * The health history: buckets with their worst state and counts as a chart, a
 * gap drawn as a break (never interpolated) with its cause, the same data as a
 * table (the chart's own data-table alternative) and a list of the gaps.
 */
export function HistoryBlock(props: { readonly path: string }): ReactNode {
  const [selection, setSelection] = useState<HistorySelection>(DEFAULT_SELECTION)
  // The days the person is choosing in the calendar; a custom range is applied once both are chosen.
  const [picked, setPicked] = useState<DatePickerRange | undefined>(undefined)
  const read = useHealthHistory(props.path, selection, (value) =>
    value.gapsTruncated
      ? [t('overview.history.gaps.truncated', { count: value.gaps.length })]
      : undefined,
  )
  const days = pickableDays(Date.now())
  const customWindow =
    selection.kind === 'custom' ? historyWindow(selection, Date.now()) : undefined
  const choosePreset = (range: HistoryRange): void => {
    setPicked(undefined)
    setSelection({ kind: 'preset', range })
  }
  return (
    <Block
      id="history"
      title={t('overview.history.title')}
      description={t('overview.history.description')}
    >
      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="sr-only">{t('overview.history.range')}</legend>
        {HISTORY_RANGES.map((value) => (
          <Button
            key={value}
            type="button"
            size="tiny"
            variant={
              selection.kind === 'preset' && selection.range === value ? 'default' : 'outline'
            }
            aria-pressed={selection.kind === 'preset' && selection.range === value}
            onClick={() => choosePreset(value)}
          >
            {t(RANGE_LABEL[value])}
          </Button>
        ))}
        <DatePicker
          mode="range"
          label={t('overview.history.custom')}
          value={picked}
          minDate={days.min}
          maxDate={days.max}
          onValueChange={(range) => {
            setPicked(range)
            if (range?.from !== undefined && range.to !== undefined) {
              setSelection({
                kind: 'custom',
                fromDay: dayString(range.from),
                toDay: dayString(range.to),
              })
            }
          }}
        />
      </fieldset>
      <p className="text-xs text-foreground-light" data-slot="retention">
        {t('overview.history.retention', {
          defaultDays: RETENTION_DEFAULT_DAYS,
          minDays: RETENTION_MIN_DAYS,
          maxDays: HISTORY_MAX_DAYS,
        })}
      </p>
      {selection.kind === 'custom' ? (
        <p className="text-xs text-foreground-light" data-slot="custom-range">
          {customWindow === undefined
            ? t('overview.history.custom.empty')
            : t('overview.history.custom.note')}
          {customWindow?.clamped === true
            ? ` ${t('overview.history.custom.clamped', { maxDays: HISTORY_MAX_DAYS })}`
            : ''}
        </p>
      ) : null}
      <HistoryView read={read} />
    </Block>
  )
}

export function HistoryView(props: { readonly read: BlockRead<HealthHistory> }): ReactNode {
  const { read } = props
  return (
    <ReadableView
      readable={read.readable}
      what={nounPhrase('overview.history.what')}
      onRetry={read.refetch}
      onRefresh={read.refetch}
      busy={read.fetching}
      headingLevel={HEADING}
      empty={{
        isEmpty: (value) => value.buckets.length === 0 && value.gaps.length === 0,
        content: <NoSamples />,
      }}
      ready={(value) => <HistoryBody history={value} />}
    />
  )
}

function NoSamples(): ReactNode {
  return (
    <div data-slot="no-samples" className="flex flex-col gap-1 text-sm">
      <p className="font-medium">{t('overview.history.chart.empty')}</p>
      <p>{t('overview.history.chart.emptyDescription')}</p>
      <p className="text-foreground-light">{t('overview.history.noFirstSample')}</p>
    </div>
  )
}

function HistoryBody({ history }: { readonly history: TargetHealthHistory }): ReactNode {
  const points = useMemo(() => historyPoints(history, gapWords), [history])
  const worst = worstOf(history)
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {worst === null ? null : (
          <>
            <span>{t('overview.history.worst')}</span>
            <HealthStateChip state={worst} />
          </>
        )}
        <span className="text-foreground-light">
          {t('overview.history.bucket', { seconds: history.bucketSeconds })}
        </span>
      </div>
      <TimeSeriesChart
        name={nounPhrase('overview.history.chart.name')}
        data={{
          state: 'ready',
          value: points,
          source: 'sampled',
          observedAt: history.observedAt,
        }}
        series={historySeries()}
        variant="line"
        emptyTitle={t('overview.history.chart.empty')}
        emptyDescription={t('overview.history.chart.emptyDescription')}
      />
      <p className="text-sm text-foreground-light" data-slot="sample-counts">
        {t('overview.history.samples', { counts: sampleCounts(history) })}
      </p>
      {history.firstSampleAt === null ? (
        <p className="text-sm text-foreground-light">{t('overview.history.noFirstSample')}</p>
      ) : (
        <p className="text-sm text-foreground-light">
          {t('overview.history.firstSample')}{' '}
          <ObservedTime observedAt={history.firstSampleAt} withDate />.{' '}
          {t('overview.history.firstSampleNote')}
        </p>
      )}
      <GapList history={history} />
    </div>
  )
}

function GapList({ history }: { readonly history: TargetHealthHistory }): ReactNode {
  if (history.gaps.length === 0) {
    return (
      <p className="text-sm" data-slot="no-gaps">
        {t('overview.history.gaps.none', { seconds: history.gapThresholdSeconds })}
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-2" data-slot="gaps">
      <h4 className="text-sm font-medium">{t('overview.history.gaps.title')}</h4>
      <Table>
        <TableCaption className="sr-only">{t('overview.history.gaps.caption')}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('overview.history.gaps.column.from')}</TableHead>
            <TableHead scope="col">{t('overview.history.gaps.column.to')}</TableHead>
            <TableHead scope="col">{t('overview.history.gaps.column.duration')}</TableHead>
            <TableHead scope="col">{t('overview.history.gaps.column.cause')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {history.gaps.map((gap) => (
            <TableRow key={`${gap.from}-${gap.to}`}>
              <TableCell>
                <ObservedTime observedAt={gap.from} withDate />
              </TableCell>
              <TableCell>
                <ObservedTime observedAt={gap.to} withDate />
              </TableCell>
              <TableCell>{duration(gap.durationSeconds)}</TableCell>
              <TableCell>
                {/* The cause words are the catalog's; a cause the page does not know is shown as marked text. */}
                {t(gapCauseKey(gap.cause))}
                {gap.reason === null ? null : <> ({t(gapReasonKey(gap.reason)).toLowerCase()})</>}
                {isKnownCause(gap.cause) ? null : (
                  <>
                    {' '}
                    <UntrustedName
                      name={gap.cause}
                      mono
                      label={t('overview.history.gaps.column.cause')}
                    />
                  </>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {history.gapsTruncated ? (
        <p className="text-sm" data-slot="gaps-truncated">
          {t('overview.history.gaps.truncated', { count: history.gaps.length })}
        </p>
      ) : null}
    </div>
  )
}

function isKnownCause(cause: string): boolean {
  return cause === 'control_plane_down' || cause === 'sampler_lagging' || cause === 'unknown'
}

function duration(seconds: number): string {
  if (seconds < 120) return `${Math.round(seconds)} s`
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`
  return `${(seconds / 3600).toFixed(1)} h`
}
