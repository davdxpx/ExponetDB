import {
  Activity,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleHelp,
  Clock,
  Lock,
  type LucideIcon,
} from '@exponetdb/icons'
import { cn } from '@exponetdb/ui'
import { ObservedTime, ROW_LINK_ROW, UntrustedName, UntrustedText } from '@exponetdb/ui-patterns'
import { memo, type ReactNode, type RefObject, useId, useRef, useState } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { RoundMark } from '../fleet/operation-mark.tsx'
import { SessionActions } from '../wave9/session-actions.tsx'
import { Observation } from './live-read.tsx'
import {
  blockingFacts,
  countByState,
  formatDuration,
  groupSessions,
  type LockGraph,
  orderSessions,
  ownership,
  PREPARED_TRANSACTION,
  type Session,
  type SessionList,
  type SessionOrder,
  type StateKind,
  sessionAgeMs,
  stateLabel,
  stateOf,
} from './model.ts'
import { RawStatementButton } from './raw-statement.tsx'
import { SessionOperation } from './session-operation.tsx'

/** The one line of a statement in a closed row. */
const PREVIEW_CODE_POINTS = 160
/** In the details a statement is cut short; the full redacted text is one "Show all" away. */
const STATEMENT_CODE_POINTS = 600
const STATEMENT_LINES = 8

/** The id of the row of a process, the target of the "go to row" links of the attention cards. */
export function sessionRowId(pid: number): string {
  return `session-row-${pid}`
}

/** A process number can be used again: the start of its session tells two of them apart. */
const sessionKey = (session: Session): string => `${session.pid}:${session.backendStart}`

export type Layout = 'grouped' | 'flat'

interface ViewProps {
  readonly list: SessionList
  readonly shown: readonly Session[]
  readonly locks: LockGraph | undefined
  readonly targetPath: string
  readonly layout: Layout
  readonly order: SessionOrder
  readonly highlight: number | undefined
  readonly onUnhighlight: () => void
  /**
   * Whether idle sessions may stand behind one line. Not when the lock graph
   * failed or was cut: one of them may hold up others, and nothing would say so.
   */
  readonly foldIdle: boolean
  /** A summary of the filters ("Showing 3 of 40 sessions"), or nothing when none is set. */
  readonly summary: string | undefined
}

/** What every row needs besides its session: the lock graph, the target and which row is open. */
type RowContext = Omit<ViewProps, 'list' | 'shown' | 'layout'> & {
  readonly open: string | undefined
  /**
   * The row that had the focus last or was opened last: it is not folded away
   * from under it. A ref, because a focus alone must draw nothing: a row that
   * leaves between the press and the release of the mouse takes the click away.
   */
  readonly kept: RefObject<string | undefined>
  readonly onOpen: (key: string | undefined) => void
}

/**
 * Sessions grouped by role and application (or in one flat list), a row each:
 * its state and for how long, whom it blocks or waits for, and the first line
 * of its redacted statement. A row opens in place with everything else the
 * read says, the "View raw statement" action for a statement the server gave
 * a digest for, and cancel and terminate for exactly this session.
 *
 * `list` is the read the sessions come from (its source and time are shown);
 * `shown` is the part of it that passed the filters.
 */
export const SessionsView = memo(function SessionsView(props: ViewProps): ReactNode {
  const { list, shown, layout, ...context } = props
  const [open, setOpen] = useState<string | undefined>(undefined)
  const kept = useRef<string | undefined>(undefined)
  const id = useId()
  const onOpen = (key: string | undefined): void => {
    setOpen(key)
    if (key !== undefined) kept.current = key
  }
  const rows: RowContext = { ...context, open, onOpen, kept }
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <ul
          aria-label={t('connections.sessions.summary')}
          className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-sm"
        >
          {countByState(shown).map(({ kind, count }) => (
            <li key={kind} data-state-count={kind}>
              {t('connections.sessions.count', { count, state: stateLabel(kind).toLowerCase() })}
            </li>
          ))}
        </ul>
        <Observation source={list.source} observedAt={list.observedAt} />
      </div>
      {props.summary === undefined ? null : (
        <p className="text-sm text-foreground-light" data-slot="filter-summary">
          {props.summary}
        </p>
      )}
      {layout === 'flat' ? (
        <FlatList {...rows} shown={shown} />
      ) : (
        groupSessions(shown, props.order).map((group, index) => (
          <div key={group.role} className="flex flex-col gap-3" data-role-group="">
            <h3 id={`${id}-${index}`} className="text-sm font-medium text-foreground">
              <span className="text-foreground-light">{t('connections.group.role')}: </span>
              <UntrustedName name={group.role} mono label={t('connections.group.role')} />
            </h3>
            {group.applications.map((application) => (
              <ApplicationGroup
                key={application.application}
                {...rows}
                roleId={`${id}-${index}`}
                application={application.application}
                sessions={application.sessions}
              />
            ))}
          </div>
        ))
      )}
    </div>
  )
})

/** The rows of one list, in one frame. */
function Rows(props: {
  /** The ids of the headings that name the list. */
  readonly labelledBy: string
  readonly children: ReactNode
}): ReactNode {
  return (
    <ul
      aria-labelledby={props.labelledBy}
      className="m-0 list-none overflow-hidden rounded-lg border border-default bg-surface-100 p-0"
    >
      {props.children}
    </ul>
  )
}

/** All shown sessions in one list; each row names its role and application. */
function FlatList(props: RowContext & { readonly shown: readonly Session[] }): ReactNode {
  const id = useId()
  return (
    <div className="flex flex-col gap-2" data-flat-list="">
      <h3 id={id} className="text-sm font-medium text-foreground">
        {t('connections.flat.title')}
      </h3>
      <Rows labelledBy={id}>
        {orderSessions(props.shown, props.order).map((session) => (
          <SessionRow key={sessionKey(session)} {...props} session={session} owner />
        ))}
      </Rows>
    </div>
  )
}

/** With more idle sessions than this, an application's idle ones wait behind one line. */
const IDLE_ROWS = 3

function ApplicationGroup(
  props: RowContext & {
    readonly roleId: string
    readonly application: string
    readonly sessions: readonly Session[]
  },
): ReactNode {
  const id = useId()
  const [unfolded, setUnfolded] = useState(false)
  const row = (session: Session): ReactNode => (
    <SessionRow key={sessionKey(session)} {...props} session={session} owner={false} />
  )
  // An idle session can still hold a lock that others wait for: that one is never folded.
  const quiet = (session: Session): boolean => {
    if (stateOf(session) !== 'idle') return false
    const facts = blockingFacts(props.locks, session.pid)
    return facts.blocks === 0 && facts.blockedBy.length === 0
  }
  const idle = props.sessions.filter(quiet)
  // A pool keeps most of its sessions idle. What a filter found and what the
  // person sorted is always shown.
  const folds =
    props.foldIdle &&
    props.summary === undefined &&
    props.order === 'default' &&
    idle.length > IDLE_ROWS
  const line = (
    <li key="idle" className="border-b border-default last:border-b-0">
      <button
        type="button"
        aria-expanded={unfolded}
        data-idle-sessions={idle.length}
        className="flex w-full cursor-pointer items-center gap-2 px-4 py-3 text-left text-sm text-foreground-light focus-ring hover:bg-surface-200"
        onClick={() => {
          setUnfolded(!unfolded)
          props.kept.current = undefined
        }}
      >
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'size-4 shrink-0 transition-transform motion-reduce:transition-none',
            !unfolded && '-rotate-90',
          )}
        />
        {t('connections.sessions.idle', { count: idle.length })}
      </button>
    </li>
  )
  // One array for all rows: a session that changes its state keeps its row and the focus in it.
  const rows = folds
    ? [
        ...props.sessions.filter((session) => !quiet(session)).map(row),
        line,
        ...idle
          .filter(
            (session) => unfolded || [props.open, props.kept.current].includes(sessionKey(session)),
          )
          .map(row),
      ]
    : props.sessions.map(row)
  return (
    <div className="flex flex-col gap-2" data-application-group="">
      <h4 id={id} className="text-xs font-medium text-foreground-light">
        {t('connections.group.application')}:{' '}
        {props.application === '' ? (
          t('connections.group.noApplication')
        ) : (
          <UntrustedName name={props.application} mono label={t('connections.group.application')} />
        )}
      </h4>
      <Rows labelledBy={`${props.roleId} ${id}`}>{rows}</Rows>
    </div>
  )
}

/** Each state has a shape of its own, so the color is never the only signal. */
const MARKS: Readonly<Record<StateKind, readonly [LucideIcon, string]>> = {
  active: [Activity, 'bg-success/10 text-success-600'],
  waiting: [Lock, 'bg-warning/10 text-warning-600'],
  idle_in_transaction: [Clock, 'bg-warning/10 text-warning-600'],
  idle_in_transaction_aborted: [CircleAlert, 'bg-destructive/10 text-destructive'],
  idle: [Circle, 'bg-surface-200 text-foreground-light'],
  other: [CircleHelp, 'bg-surface-200 text-foreground-light'],
}

function Application({ session }: { readonly session: Session }): ReactNode {
  return session.applicationName === '' ? (
    <span>{t('connections.group.noApplication')}</span>
  ) : (
    <UntrustedName
      name={session.applicationName}
      mono
      expandable={false}
      label={t('connections.column.application')}
    />
  )
}

function SessionRow(
  props: RowContext & {
    readonly session: Session
    /** Whether the row names the role and the application: a flat list has no groups that do. */
    readonly owner: boolean
  },
): ReactNode {
  const { session } = props
  const key = sessionKey(session)
  const open = props.open === key
  const detailsId = `session-details-${session.pid}`
  const kind = stateOf(session)
  const [icon, tint] = MARKS[kind]
  const facts = blockingFacts(props.locks, session.pid)
  const processes = facts.blockedBy.filter((pid) => pid !== PREPARED_TRANSACTION)
  const age = sessionAgeMs(session)
  const state = stateLabel(kind)
  const highlighted = props.highlight === session.pid
  return (
    <li
      id={sessionRowId(session.pid)}
      tabIndex={-1}
      data-pid={session.pid}
      data-state-kind={kind}
      data-highlighted={highlighted ? 'true' : undefined}
      onFocus={() => {
        props.kept.current = key
      }}
      onBlur={highlighted ? props.onUnhighlight : undefined}
      className="scroll-mt-24 border-b border-default last:border-b-0 focus-ring focus:bg-surface-200 data-[highlighted=true]:bg-surface-200"
    >
      <div className={cn('flex items-start gap-3 px-4 py-3 text-sm', ROW_LINK_ROW)}>
        <RoundMark icon={icon} tint={tint} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            className="w-fit max-w-full cursor-pointer text-left font-medium outline-hidden after:absolute after:inset-0 after:content-[''] hover:underline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-solid focus-visible:after:outline-ring"
            onClick={() => props.onOpen(open ? undefined : key)}
          >
            {age === undefined
              ? state
              : t('connections.row.state', { state, duration: formatDuration(age) })}
            <span className="sr-only">
              {`, ${t('connections.row.details', { pid: session.pid })}`}
            </span>
          </button>
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-light">
            <span>{t('connections.card.process', { pid: session.pid })}</span>
            {props.owner ? (
              <>
                <Application session={session} />
                <UntrustedName
                  name={session.role}
                  mono
                  expandable={false}
                  label={t('connections.column.role')}
                />
              </>
            ) : null}
            {kind === 'other' ? (
              <UntrustedName
                name={session.state}
                mono
                expandable={false}
                label={t('connections.column.state')}
              />
            ) : null}
            {processes.length === 0 ? null : (
              <span className="font-medium text-foreground">
                {t('connections.blocking.blockedBy', { pids: processes.join(', ') })}
              </span>
            )}
            {processes.length === facts.blockedBy.length ? null : (
              <span className="font-medium text-foreground">{t('locks.prepared.blockedBy')}</span>
            )}
            {facts.blocks === 0 ? null : (
              <span className="font-medium text-foreground">
                {facts.blocks === 1
                  ? t('connections.blocking.blocksOne')
                  : t('connections.blocking.blocks', { count: facts.blocks })}
              </span>
            )}
            {ownership(session) === 'own' ? <span>{t('connections.row.own')}</span> : null}
          </span>
          {open || session.statement === null ? null : (
            <UntrustedName
              name={session.statement.redacted.replace(/[ \t\r\n]+/g, ' ')}
              mono
              expandable={false}
              maxCodePoints={PREVIEW_CODE_POINTS}
              label={t('connections.statement.label')}
              className="block truncate text-xs text-foreground-light [&>span]:whitespace-nowrap"
            />
          )}
        </div>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'mt-1 size-4 shrink-0 text-foreground-lighter transition-transform motion-reduce:transition-none',
            open && 'rotate-180',
          )}
        />
      </div>
      {open ? (
        <SessionDetails id={detailsId} session={session} targetPath={props.targetPath} />
      ) : null}
    </li>
  )
}

function Fact(props: { readonly name: string; readonly children: ReactNode }): ReactNode {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
      <dt className="shrink-0 text-foreground-light sm:w-36">{props.name}</dt>
      <dd className="m-0 min-w-0">{props.children}</dd>
    </div>
  )
}

/** Everything the read says about one session, and the two actions on it. */
function SessionDetails(props: {
  readonly id: string
  readonly session: Session
  readonly targetPath: string
}): ReactNode {
  const { session } = props
  const { statement } = session
  return (
    <div
      id={props.id}
      className="flex flex-col gap-4 border-t border-default px-4 py-4 text-xs sm:pl-14"
    >
      <dl className="m-0 flex flex-col gap-2">
        <Fact name={t('connections.column.statement')}>
          {statement === null ? (
            t('connections.statement.none')
          ) : (
            <div className="flex flex-col items-start gap-1 *:max-w-full">
              <UntrustedText
                text={statement.redacted}
                mono
                maxCodePoints={STATEMENT_CODE_POINTS}
                maxLines={STATEMENT_LINES}
                label={t('connections.statement.label')}
              />
              {statement.truncated ? (
                <span className="text-foreground-light">
                  {t('connections.statement.truncated')}
                </span>
              ) : null}
              {statement.digest === null ? null : (
                <RawStatementButton
                  targetPath={props.targetPath}
                  digest={statement.digest}
                  pid={session.pid}
                  backendStart={session.backendStart}
                />
              )}
            </div>
          )}
        </Fact>
        <Fact name={t('connections.column.timing')}>
          <Timing session={session} />
        </Fact>
        <Fact name={t('connections.column.wait')}>
          {session.waitEvent === null ? (
            t('connections.wait.none')
          ) : (
            <UntrustedName
              name={t('connections.wait.event', {
                type: session.waitEvent.type,
                event: session.waitEvent.event,
              })}
              mono
              label={t('connections.column.wait')}
            />
          )}
        </Fact>
        <Fact name={t('connections.column.role')}>
          <UntrustedName name={session.role} mono label={t('connections.column.role')} />
        </Fact>
        <Fact name={t('connections.column.application')}>
          {session.applicationName === '' ? (
            t('connections.group.noApplication')
          ) : (
            <UntrustedName
              name={session.applicationName}
              mono
              label={t('connections.column.application')}
            />
          )}
        </Fact>
        <Fact name={t('connections.column.started')}>
          <ObservedTime observedAt={session.backendStart} withDate />
        </Fact>
        <Fact name={t('connections.column.operation')}>
          <SessionOperation session={session} />
        </Fact>
      </dl>
      <SessionActions session={session} />
    </div>
  )
}

function Timing({ session }: { readonly session: Session }): ReactNode {
  const lines: string[] = []
  if (session.stateAgeMs !== null) {
    lines.push(t('connections.timing.inState', { duration: formatDuration(session.stateAgeMs) }))
  }
  if (session.transactionAgeMs !== null) {
    lines.push(
      t('connections.timing.transaction', { duration: formatDuration(session.transactionAgeMs) }),
    )
  }
  if (session.queryAgeMs !== null && stateOf(session) === 'active') {
    lines.push(t('connections.timing.query', { duration: formatDuration(session.queryAgeMs) }))
  }
  if (lines.length === 0) return <span>{t('connections.timing.unknown')}</span>
  return (
    <>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </>
  )
}
