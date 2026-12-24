import type { OperationRead } from '@exponetdb/sdk/operations'
import { cn } from '@exponetdb/ui'
import {
  formatUtc,
  ObservedTime,
  ROW_LINK_ABOVE,
  ROW_LINK_ROW,
  RowLink,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import {
  APPLY_TEXT,
  outcomeKey,
  stateTextKey,
  TERMINAL_STATES,
  VERIFICATION_TEXT,
} from '../changes/model.ts'
import { OperationMark } from '../fleet/operation-mark.tsx'
import { kindWords } from '../fleet/operation-words.ts'
import { ActorLine, type ActorWords } from '../plans/plan-heading.tsx'
import { planPath } from '../plans/plan-model.ts'
import { operationPath } from '../target-ops/ids.ts'
import { utcClock, utcDay } from './timeline.ts'

const STARTED: ActorWords = {
  you: 'changes.header.byYou',
  person: 'changes.header.byPerson',
  service: 'changes.header.byService',
  system: 'changes.header.bySystem',
}

/** One entry of a list of what happened: a mark, what it was, what became of it, and when. */
export function Row(props: {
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

/**
 * One change: what it was, who started it and what became of it. It stands at the time it was
 * asked for: as a clock time under a day, or as its age (`time`) in a list without days.
 */
export function Change(props: {
  readonly atMs: number
  readonly operation: OperationRead
  readonly time?: string
  /** What it was done to, in a list that is not about one database. */
  readonly where?: ReactNode | undefined
}): ReactNode {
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
      {...(props.time === undefined ? {} : { time: props.time })}
      data={{ 'data-operation': operation.id, 'data-state': operation.state }}
      linked={href !== undefined}
      mark={<OperationMark state={operation.state} />}
      title={href === undefined ? title : <RowLink href={href}>{title}</RowLink>}
      detail={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {props.where === undefined ? null : <span className={ROW_LINK_ABOVE}>{props.where}</span>}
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
            <span>
              {t('timeline.change.ran', {
                time:
                  props.time === undefined
                    ? moment(ran, props.atMs)
                    : (formatUtc(new Date(ran).toISOString()) ?? ''),
              })}
            </span>
          )}
          {TERMINAL_STATES.has(operation.state) ? null : (
            // How long it has stood like this: what waits or is stuck shows by it.
            <span>
              {t('changes.column.updated')}: <ObservedTime observedAt={operation.updatedAt} />
            </span>
          )}
          {operation.errorCode === null ? null : (
            <span className="font-mono break-all">{operation.errorCode}</span>
          )}
        </span>
      }
    />
  )
}

/** `14:03`, or with its day when that is not the day the entry stands under. */
export function moment(atMs: number, entryMs: number): string {
  if (Number.isNaN(atMs)) return t('timeline.unknownTime')
  const day = utcDay(atMs)
  return day === utcDay(entryMs) ? utcClock(atMs) : `${day} ${utcClock(atMs)}`
}
