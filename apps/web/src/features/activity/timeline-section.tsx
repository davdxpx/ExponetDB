import { Check, CircleAlert, CircleHelp, Info, type LucideIcon, Unlink } from '@exponetdb/icons'
import type { FleetFinding, OperationRead } from '@exponetdb/sdk/operations'
import { Button, cn } from '@exponetdb/ui'
import {
  EmptyState,
  formatUtc,
  NotPermittedState,
  ReadableView,
  ROW_LINK_ABOVE,
  ROW_LINK_ROW,
  RowLink,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { APPLY_TEXT, outcomeKey, stateTextKey, VERIFICATION_TEXT } from '../changes/model.ts'
import { OperationMark, RoundMark } from '../fleet/operation-mark.tsx'
import { kindWords } from '../fleet/operation-words.ts'
import { ActorLine, type ActorWords } from '../plans/plan-heading.tsx'
import { planPath } from '../plans/plan-model.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { Target } from '../target/queries.ts'
import { operationPath } from '../target-ops/ids.ts'
import { useTargetHref } from '../target-ops/links.ts'
import { Section } from '../target-ops/section.tsx'
import { gapCauseKey } from '../target-overview/health-model.ts'
import {
  byDay,
  dayName,
  type Pause,
  relativeDay,
  type Show,
  type Span,
  type TimelineDay,
  type TimelineEntry,
  type Unwell,
  utcClock,
  utcDay,
} from './timeline.ts'
import {
  type OlderOutcome,
  type TimelineRead,
  type TimelineState,
  useTimeline,
} from './use-timeline.ts'

const RED = 'bg-destructive/10 text-destructive'
const AMBER = 'bg-warning/10 text-warning-600'
const GREEN = 'bg-success/10 text-success-600'
const QUIET = 'bg-surface-200 text-foreground-light'

const STARTED: ActorWords = {
  you: 'changes.header.byYou',
  person: 'changes.header.byPerson',
  service: 'changes.header.byService',
  system: 'changes.header.bySystem',
}

const FILTERS: readonly { readonly show: Show | undefined; readonly label: MessageKey }[] = [
  { show: undefined, label: 'timeline.show.all' },
  { show: 'changes', label: 'timeline.show.changes' },
  { show: 'problems', label: 'timeline.show.problems' },
]

/** What happened to this database, newest first, day by day. */
export function TimelineSection(props: {
  readonly target: Target
  readonly show: Show | undefined
}): ReactNode {
  const { show } = props
  const Link = useLinkComponent()
  const href = useTargetHref()
  const timeline = useTimeline(props.target, show)
  return (
    <Section id="timeline" title={t('timeline.title')} description={t('timeline.description')}>
      <nav aria-label={t('timeline.show.label')} className="mb-3 flex flex-wrap gap-1.5">
        {FILTERS.map((filter) => {
          const current = filter.show === show
          return (
            <Link
              key={filter.label}
              href={href(filter.show === undefined ? '/activity' : `/activity?show=${filter.show}`)}
              aria-current={current ? 'true' : undefined}
              className={cn(
                'rounded-full border px-3 py-1 text-sm transition-colors focus-ring',
                current
                  ? 'border-foreground bg-foreground text-background'
                  : 'bg-surface-100 text-foreground-light hover:text-foreground',
              )}
            >
              {t(filter.label)}
            </Link>
          )
        })}
      </nav>
      {'denied' in timeline ? (
        <NotPermittedState
          what={nounPhrase('timeline.what')}
          permission={timeline.denied}
          headingLevel={3}
        />
      ) : (
        <ReadableView
          readable={timeline.readable}
          what={nounPhrase('timeline.what')}
          onRetry={timeline.refetch}
          onRefresh={timeline.refetch}
          busy={timeline.busy}
          headingLevel={3}
          ready={(value) => (
            <div className="flex min-w-0 flex-col gap-6">
              {value.entries.length > 0 ? (
                byDay(value.entries).map((day) => <Day key={day.day ?? 'unknown'} day={day} />)
              ) : (
                <EmptyState
                  title={t(EMPTY[show ?? 'all'])}
                  description={t(
                    value.heldBack === 0 ? 'timeline.empty.description' : 'timeline.empty.heldBack',
                  )}
                  headingLevel={3}
                />
              )}
              <Notes read={value} show={show} />
              <Older key={show ?? 'all'} load={timeline.loadOlder} />
            </div>
          )}
        />
      )}
    </Section>
  )
}

const EMPTY: Readonly<Record<Show | 'all', MessageKey>> = {
  all: 'timeline.empty.all',
  changes: 'timeline.empty.changes',
  problems: 'timeline.empty.problems',
}

/** What the list does not say, in words; an empty list needs it as much as a long one. */
function Notes(props: { readonly read: TimelineRead; readonly show: Show | undefined }): ReactNode {
  const { read, show } = props
  const { health } = read
  const ends = read.readBackToMs
  const problems = read.problemsBackToMs
  const notes = [
    ...(ends === undefined
      ? []
      : [
          t('timeline.until', {
            time: utcTime(ends),
            what: read.endedBy.map((what) => t(what).toLowerCase()).join(', '),
          }),
        ]),
    ...(read.heldBack === 0 ? [] : [t('timeline.heldBack', { count: read.heldBack })]),
    ...(problems === undefined ? [] : [t('timeline.olderProblems', { time: utcTime(problems) })]),
    ...(health === undefined
      ? []
      : health.since === null
        ? [t('timeline.health.none')]
        : [
            t('timeline.health.since', {
              time: formatUtc(health.since) ?? health.since,
              minutes: Math.round(health.bucketSeconds / 60),
            }),
          ]),
    ...(health === undefined || health.shortPauses === 0
      ? []
      : [t('timeline.health.shortPauses', { count: health.shortPauses })]),
    ...(show === 'changes' ? [] : [t('timeline.problem.latest'), t('timeline.problem.scope')]),
    ...(show === 'problems' ? [] : [t('timeline.scope')]),
  ]
  return (
    <ul
      aria-label={t('timeline.notes')}
      className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-foreground-light"
      data-slot="timeline-notes"
    >
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  )
}

/**
 * "Show older entries". What came of a click is kept here, not read off the queries: they are
 * asked again all the time, and an answer to that says nothing about the older page. The live
 * line takes the focus only when the button that had it went because its click read the last page.
 */
function Older({ load }: { readonly load: TimelineState['loadOlder'] }): ReactNode {
  const status = useRef<HTMLParagraphElement>(null)
  const [outcome, setOutcome] = useState<OlderOutcome | 'reading' | undefined>(undefined)
  const gone = load === undefined
  useEffect(() => {
    if (typeof outcome !== 'object' || outcome.kind === 'failed' || outcome.more || !gone) return
    // A button that is removed leaves the focus on the body; anywhere else, the person moved it.
    if (document.activeElement === document.body) status.current?.focus()
  }, [outcome, gone])
  return (
    <div className="flex flex-wrap items-center gap-3">
      {load === undefined ? null : (
        <Button
          variant="default"
          size="small"
          loading={outcome === 'reading'}
          onClick={() => {
            setOutcome('reading')
            void load().then(setOutcome)
          }}
        >
          {t('timeline.older')}
        </Button>
      )}
      <p
        ref={status}
        role="status"
        tabIndex={-1}
        className="m-0 text-xs text-foreground-light outline-hidden"
      >
        {typeof outcome === 'object' ? olderWords(outcome, gone) : ''}
      </p>
    </div>
  )
}

/** Whether everything was read is what the page knows now, not what one click left. */
function olderWords(outcome: OlderOutcome, gone: boolean): string {
  if (outcome.kind === 'failed') return t('timeline.older.failed', { reason: outcome.reason })
  if (gone) return t('timeline.older.all')
  return t(outcome.found === 0 ? 'timeline.older.none' : 'timeline.older.added')
}

const utcTime = (ms: number): string => formatUtc(new Date(ms).toISOString()) ?? ''

function Day({ day }: { readonly day: TimelineDay }): ReactNode {
  const id = `timeline-${day.day ?? 'unknown'}`
  const relative = day.day === undefined ? undefined : relativeDay(day.day, Date.now())
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2">
      <h3 id={id} className="m-0 flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
        {relative === undefined ? null : (
          <span>{t(relative === 'today' ? 'timeline.today' : 'timeline.yesterday')}</span>
        )}
        <span className={cn(relative !== undefined && 'font-normal text-foreground-light')}>
          {day.day === undefined ? t('timeline.unknownDay') : dayName(day.day)}
        </span>
      </h3>
      <ol className="m-0 flex list-none flex-col overflow-hidden rounded-lg border bg-surface-100 p-0 shadow-xs">
        {day.entries.map((entry) => (
          <Entry key={entryKey(entry)} entry={entry} />
        ))}
      </ol>
    </section>
  )
}

function entryKey(entry: TimelineEntry): string {
  switch (entry.kind) {
    case 'change':
      return entry.operation.id
    case 'problem_found':
    case 'problem_ended':
      return `${entry.kind}-${entry.finding.id}`
    // The start of the range moves with every read, so such an entry is named by being the first.
    case 'unwell':
      return `unwell-${entry.stretch.fromStart ? 'first' : entry.stretch.fromMs}`
    case 'pause':
      return `pause-${entry.pause.fromStart ? 'first' : entry.pause.fromMs}`
  }
}

function Entry({ entry }: { readonly entry: TimelineEntry }): ReactNode {
  switch (entry.kind) {
    case 'change':
      return <Change atMs={entry.atMs} operation={entry.operation} />
    case 'problem_found':
      return <Problem atMs={entry.atMs} finding={entry.finding} ended={false} />
    case 'problem_ended':
      return <Problem atMs={entry.atMs} finding={entry.finding} ended />
    case 'unwell':
      return <UnwellRow stretch={entry.stretch} />
    case 'pause':
      return <PauseRow pause={entry.pause} />
  }
}

function Row(props: {
  readonly atMs: number
  readonly mark: ReactNode
  readonly title: ReactNode
  readonly detail?: ReactNode
  readonly aside?: ReactNode
  readonly linked?: boolean
  /** The words in place of the clock time, for a stretch of time. */
  readonly time?: string
  readonly data: Readonly<Record<`data-${string}`, string>>
}): ReactNode {
  const known = !Number.isNaN(props.atMs)
  return (
    <li
      {...props.data}
      className={cn(
        'flex items-start gap-3 border-b px-4 py-3 text-sm last:border-b-0',
        props.linked === true && ROW_LINK_ROW,
      )}
    >
      {props.mark}
      <div className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-1 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="min-w-0 font-medium">{props.title}</div>
          {props.detail === undefined ? null : (
            <div className="min-w-0 text-xs text-foreground-light">{props.detail}</div>
          )}
        </div>
        {props.aside === undefined ? null : (
          <div className="shrink-0 text-xs text-foreground-light sm:text-right">{props.aside}</div>
        )}
      </div>
      {known ? (
        <time
          dateTime={new Date(props.atMs).toISOString()}
          className="shrink-0 pt-px font-mono text-xs text-foreground-light tabular-nums"
        >
          {props.time ?? utcClock(props.atMs)}
        </time>
      ) : (
        <span className="shrink-0 text-xs text-foreground-light">{t('timeline.unknownTime')}</span>
      )}
    </li>
  )
}

/** Applied and verified stay two statements (C-28): "Succeeded" alone never stands for both. */
function outcomeWords(operation: OperationRead): string | undefined {
  if (operation.applyOutcome === 'not_started') return undefined
  if (operation.applyOutcome === 'applied' && operation.verificationOutcome === 'passed') {
    return t('timeline.change.appliedVerified')
  }
  const apply = outcomeKey(APPLY_TEXT, operation.applyOutcome)
  const verification = outcomeKey(VERIFICATION_TEXT, operation.verificationOutcome)
  return t('timeline.change.outcome', {
    applied:
      operation.applyOutcome === 'applied'
        ? t('timeline.change.applied')
        : apply === undefined
          ? operation.applyOutcome
          : t(apply),
    verified: verification === undefined ? operation.verificationOutcome : t(verification),
  })
}

/** When a change began to run, if that was a minute or more after it was asked for. */
function ranLater(operation: OperationRead): number | undefined {
  const started = operation.steps
    .flatMap((step) => (step.startedAt === null ? [] : [Date.parse(step.startedAt)]))
    .filter((ms) => !Number.isNaN(ms))
  const first = started.length === 0 ? undefined : Math.min(...started)
  return first !== undefined && first - Date.parse(operation.createdAt) >= 60_000
    ? first
    : undefined
}

/** The kind in words and the first migration it runs, as text: names are data, never markup. */
function ChangeTitle({ operation }: { readonly operation: OperationRead }): ReactNode {
  const migrations = operation.migrations ?? []
  const first = migrations[0]
  return (
    <>
      {kindWords(operation.kind)}
      {first === undefined ? null : (
        <>
          {' '}
          <UntrustedName
            name={first.name}
            expandable={false}
            className="font-normal"
            label={t('timeline.change.migration')}
          />
        </>
      )}
      {migrations.length < 2 ? null : (
        <span className="font-normal">
          {' '}
          {t('timeline.change.more', { count: migrations.length - 1 })}
        </span>
      )}
    </>
  )
}

function Change(props: { readonly atMs: number; readonly operation: OperationRead }): ReactNode {
  const { operation } = props
  const Link = useLinkComponent()
  const me = useMe()
  const href = operationPath(operation.id)
  const plan = planPath(operation.planId)
  const state = stateTextKey(operation.state)
  const outcome = outcomeWords(operation)
  const ran = ranLater(operation)
  const title = <ChangeTitle operation={operation} />
  return (
    <Row
      atMs={props.atMs}
      data={{ 'data-operation': operation.id, 'data-state': operation.state }}
      linked={href !== undefined}
      mark={<OperationMark state={operation.state} />}
      title={href === undefined ? title : <RowLink href={href}>{title}</RowLink>}
      detail={
        <span className="flex flex-wrap gap-x-3">
          <ActorLine actor={operation.actor} meId={me.identity.id} words={STARTED} />
          {plan === undefined ? null : (
            <Link
              href={plan}
              className={cn(
                ROW_LINK_ABOVE,
                'rounded-sm underline hover:text-foreground focus-ring',
              )}
            >
              {t('activity.viewPlan')}
            </Link>
          )}
        </span>
      }
      aside={
        <span className="flex flex-col">
          <span className="font-medium text-foreground">
            {state === undefined ? operation.state : t(state)}
          </span>
          {outcome === undefined ? null : <span>{outcome}</span>}
          {ran === undefined ? null : (
            <span>{t('timeline.change.ran', { time: moment(ran, props.atMs) })}</span>
          )}
          {operation.errorCode === null ? null : (
            <span className="font-mono break-all">{operation.errorCode}</span>
          )}
        </span>
      }
    />
  )
}

function problemMark(finding: FleetFinding): readonly [LucideIcon, string] {
  if (finding.severity === 'critical') return [CircleAlert, RED]
  return finding.severity === 'warning' ? [CircleAlert, AMBER] : [Info, QUIET]
}

const SEVERITY: Readonly<Record<string, MessageKey>> = {
  critical: 'findings.severity.critical',
  warning: 'findings.severity.warning',
  info: 'findings.severity.info',
}

const ENDED: Readonly<Record<string, readonly [MessageKey, string]>> = {
  cleared: ['timeline.problem.ended', GREEN],
  accepted: ['timeline.problem.accepted', QUIET],
  superseded: ['timeline.problem.superseded', QUIET],
}
/** Closed for a reason this page does not know: not called solved. */
const CLOSED = ['timeline.problem.closed', QUIET] as const

function Problem(props: {
  readonly atMs: number
  readonly finding: FleetFinding
  readonly ended: boolean
}): ReactNode {
  const { finding, ended } = props
  const href = useTargetHref()
  const [endedKey, endedTint] =
    (finding.resolution !== null && Object.hasOwn(ENDED, finding.resolution)
      ? ENDED[finding.resolution]
      : undefined) ?? CLOSED
  const mark: readonly [LucideIcon, string] = ended ? [Check, endedTint] : problemMark(finding)
  const what = ended
    ? t(endedKey)
    : t(finding.severity === 'info' ? 'timeline.problem.noted' : 'timeline.problem.found')
  const severity = Object.hasOwn(SEVERITY, finding.severity)
    ? SEVERITY[finding.severity]
    : undefined
  return (
    <Row
      atMs={props.atMs}
      data={{ [ended ? 'data-problem-ended' : 'data-problem']: finding.id }}
      linked
      mark={<RoundMark icon={mark[0]} tint={mark[1]} />}
      title={
        <RowLink href={href(finding.state === 'open' ? '/findings' : '/findings?state=resolved')}>
          <UntrustedName
            name={finding.summary}
            maxCodePoints={200}
            expandable={false}
            label={t('findings.column.finding')}
          />
          {/* The found and the ended row of a problem have the same text: the link says which. */}
          <span className="sr-only">{` (${what})`}</span>
        </RowLink>
      }
      detail={<span aria-hidden="true">{what}</span>}
      aside={
        ended ? undefined : (
          <span className="flex flex-col">
            <span className="font-medium text-foreground">
              {severity === undefined ? finding.severity : t(severity)}
            </span>
            {finding.state === 'open' ? <span>{t('timeline.problem.open')}</span> : null}
          </span>
        )
      }
    />
  )
}

const UNWELL: Readonly<Record<string, readonly [MessageKey, LucideIcon, string]>> = {
  unreachable: ['timeline.unwell.unreachable', Unlink, RED],
  unhealthy: ['timeline.unwell.unhealthy', CircleAlert, RED],
  degraded: ['timeline.unwell.degraded', CircleAlert, AMBER],
  // Set by a person, or by ExponetDB when the database is not the one it knows.
  suspended: ['timeline.unwell.suspended', CircleAlert, AMBER],
}
const UNWELL_UNKNOWN = ['timeline.unwell.unknown', CircleHelp, QUIET] as const

function UnwellRow({ stretch }: { readonly stretch: Unwell }): ReactNode {
  const [key, icon, tint] =
    (Object.hasOwn(UNWELL, stretch.worst) ? UNWELL[stretch.worst] : undefined) ?? UNWELL_UNKNOWN
  return (
    <Row
      atMs={stretch.toNow ? stretch.fromMs : stretch.toMs}
      time={spanTime(stretch)}
      data={{ 'data-unwell': stretch.worst }}
      mark={<RoundMark icon={icon} tint={tint} />}
      title={t(key)}
      detail={
        <>
          {t(stretch.toNow ? 'timeline.unwell.since' : 'timeline.unwell.detail', {
            count: stretch.notHealthy,
            samples: stretch.samples,
            from: moment(stretch.fromMs, stretch.toMs),
            until: utcClock(stretch.toMs),
          })}
          {stretch.fromStart ? ` ${t('timeline.fromStart')}` : ''}
        </>
      }
    />
  )
}

function PauseRow({ pause }: { readonly pause: Pause }): ReactNode {
  const times = {
    from: moment(pause.fromMs, pause.toMs),
    until: utcClock(pause.toMs),
    count: pause.samplesAtMost,
  }
  return (
    <Row
      atMs={pause.toNow ? pause.fromMs : pause.toMs}
      time={spanTime(pause)}
      data={{ 'data-pause': '' }}
      mark={<RoundMark icon={CircleHelp} tint={QUIET} />}
      title={t(pause.samplesAtMost === 0 ? 'timeline.pause.title' : 'timeline.pause.titleBarely')}
      detail={
        <>
          {t(pause.samplesAtMost === 0 ? 'timeline.pause.none' : 'timeline.pause.atMost', times)}
          {pause.causes.map((cause) => ` ${t(gapCauseKey(cause))}.`)}
          {pause.fromStart ? ` ${t('timeline.fromStart')}` : ''}
          {pause.toNow ? ` ${t('timeline.pause.toNow')}` : ''}
          {pause.cut ? ` ${t('timeline.pause.cut')}` : ''}
        </>
      }
    />
  )
}

/** "To 14:03" where a stretch ends, "From 14:00" while the read does not show an end. */
function spanTime(span: Span): string {
  return span.toNow
    ? t('timeline.from', { time: moment(span.fromMs, span.toMs) })
    : t('timeline.to', { time: utcClock(span.toMs) })
}

/** `14:03`, or with its day when that is not the day the entry stands under. */
function moment(atMs: number, entryMs: number): string {
  if (Number.isNaN(atMs)) return t('timeline.unknownTime')
  const day = utcDay(atMs)
  return day === utcDay(entryMs) ? utcClock(atMs) : `${day} ${utcClock(atMs)}`
}
