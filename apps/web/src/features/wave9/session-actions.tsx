import type { Operation } from '@exponetdb/sdk/operations'
import { Button, Label, Textarea } from '@exponetdb/ui'
import { ConfirmDialog } from '@exponetdb/ui-patterns'
import { useQueryClient } from '@tanstack/react-query'
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { ownership } from '../connections/model.ts'
import { useGuardedPlan } from '../targets/plan-request.ts'
import { FormDialog } from './form-dialog.tsx'
import { ActionButton, SelectField, StartedNotice, useHolds, useInlineOperation } from './parts.tsx'

type Session = ResponseOf<'listSessions'>['sessions'][number]

const CONDITIONS = ['stalled', 'idle_in_transaction', 'long_running', 'any'] as const
type Condition = (typeof CONDITIONS)[number]
const CONDITION_KEYS = {
  stalled: 'wave9.session.condition.stalled',
  idle_in_transaction: 'wave9.session.condition.idle',
  long_running: 'wave9.session.condition.long',
  any: 'wave9.session.condition.any',
} as const
function defaultCondition(session: Session): Condition {
  if (session.state.startsWith('idle in transaction')) return 'idle_in_transaction'
  if (session.state === 'active') return 'long_running'
  return 'any'
}

/** What tells one session from another: a process number can be used again. */
const keyOf = (session: Session): string => `${session.pid}:${session.backendStart}`

interface Actions {
  /** Opens the dialog for the session exactly as the person sees it now. */
  readonly ask: (kind: 'cancel' | 'terminate', session: Session) => void
  readonly started: { readonly session: Session; readonly operation: Operation } | undefined
  /** Takes the notice away, asked for by its button. */
  readonly dismiss: (button: HTMLElement) => void
  /** The session whose details are on the page: they carry its notice. */
  readonly setVisible: (key: string | undefined) => void
}

const ActionsContext = createContext<Actions | undefined>(undefined)

/**
 * The dialogs behind cancel and terminate of the Connections page
 * (performance.md §5). They live around the list, not in a row: the page reads
 * every 15 s, and a row moves, folds or leaves a filter when its session
 * changes. A dialog keeps the session it was opened for, with what the person
 * saw and typed, and never moves on to another session or query:
 *
 * - "Cancel query" is an inline operation bound to the process, its backend
 *   start and the start of the query the person saw: it acts only while that
 *   same query runs, and the answer is an operation that started;
 * - "Terminate session" is a plan bound to the process and its backend start,
 *   with the condition that must still hold, re-checked in the terminating
 *   statement; its review page shows who must approve it.
 *
 * The notice of a cancel stands in the details of its session, or above the
 * list when these are no longer shown.
 */
export function SessionActionsHost(props: {
  readonly targetPath: string
  readonly tier: 'prod' | 'nonprod'
  readonly children: ReactNode
}): ReactNode {
  const { client } = useApi()
  const start = useInlineOperation()
  const createPlan = useGuardedPlan()
  const queryClient = useQueryClient()
  const id = useId()
  const [dialog, setDialog] = useState<'cancel' | 'terminate' | undefined>(undefined)
  const [session, setSession] = useState<Session | undefined>(undefined)
  const [condition, setCondition] = useState<Condition>('any')
  const [reason, setReason] = useState('')
  const [started, setStarted] = useState<Actions['started']>(undefined)
  const [visible, setVisible] = useState<string | undefined>(undefined)
  // Where the focus returns to: the button that asked, or the list when its row is gone.
  const opener = useRef<HTMLElement | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const actions = useMemo<Actions>(
    () => ({
      ask: (kind, asked) => {
        opener.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        setSession(asked)
        setCondition(defaultCondition(asked))
        setReason('')
        setDialog(kind)
      },
      started,
      dismiss: (notice) => {
        // The button goes with its notice: the focus stays with the session, or with the list.
        const near = notice.closest<HTMLElement>('[data-slot="session-actions"]') ?? list.current
        near?.focus({ preventScroll: true })
        setStarted(undefined)
      },
      setVisible,
    }),
    [started],
  )
  return (
    <ActionsContext.Provider value={actions}>
      {started === undefined || keyOf(started.session) === visible ? null : (
        <CancelNotice started={started} onDismiss={actions.dismiss} />
      )}
      <div ref={list} tabIndex={-1} className="flex flex-col gap-3 outline-hidden">
        {props.children}
      </div>
      {session === undefined ? null : (
        <>
          <ConfirmDialog
            open={dialog === 'cancel'}
            onOpenChange={(open) => setDialog(open ? 'cancel' : undefined)}
            title={t('wave9.session.cancel.title', { pid: session.pid })}
            description={t('wave9.session.cancel.body')}
            actionLabel={t('wave9.session.cancel.action')}
            tier={props.tier}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const target = opener.current?.isConnected ? opener.current : list.current
              target?.focus({ preventScroll: true })
            }}
            onConfirm={async () => {
              // The action is offered only for a session that runs a query.
              const { queryStart } = session
              if (queryStart === null) return
              const operation = await start(() =>
                client.operation('cancelSessionQuery', {
                  params: { target: props.targetPath, pid: session.pid },
                  body: { backendStart: session.backendStart, queryStart },
                }),
              )
              setStarted({ session, operation })
              void queryClient.invalidateQueries({
                queryKey: ['diagnostics', 'sessions', props.targetPath],
              })
            }}
          />
          <FormDialog
            open={dialog === 'terminate'}
            onOpenChange={(open) => setDialog(open ? 'terminate' : undefined)}
            title={t('wave9.session.terminate.title', { pid: session.pid })}
            description={t('wave9.session.terminate.body')}
            submitLabel={t('wave9.session.terminate.submit')}
            destructive
            returnFocusTo={list}
            onSubmit={() =>
              createPlan(() =>
                client.operation('planSessionTermination', {
                  params: { target: props.targetPath, pid: session.pid },
                  body: {
                    backendStart: session.backendStart,
                    condition,
                    ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
                  },
                }),
              )
            }
          >
            <SelectField
              label={t('wave9.session.condition')}
              value={condition}
              options={CONDITIONS.map((value) => ({ value, label: t(CONDITION_KEYS[value]) }))}
              onChange={setCondition}
            />
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-reason`}>{t('wave9.session.reason')}</Label>
              <Textarea
                id={`${id}-reason`}
                rows={2}
                maxLength={500}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
              <p className="m-0 text-xs text-foreground-lighter">{t('audit.reason.warning')}</p>
            </div>
          </FormDialog>
        </>
      )}
    </ActionsContext.Provider>
  )
}

function CancelNotice(props: {
  readonly started: NonNullable<Actions['started']>
  readonly onDismiss: Actions['dismiss']
}): ReactNode {
  const { session, operation } = props.started
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <StartedNotice
        key={operation.id}
        operation={operation}
        message={t('wave9.session.cancelStarted', { pid: session.pid })}
      />
      <Button
        type="button"
        variant="text"
        size="tiny"
        onClick={(event) => props.onDismiss(event.currentTarget)}
      >
        {t('wave9.session.dismiss')}
      </Button>
    </div>
  )
}

/**
 * Cancel and terminate for one session, in the details of its row, inside a
 * `SessionActionsHost`. ExponetDB's own sessions, those named like them,
 * replication, backup and superuser sessions are refused by the server; the
 * page offers neither action where the role or the name tells. Both need `connections.operate`.
 */
export function SessionActions({ session }: { readonly session: Session }): ReactNode {
  const holds = useHolds()
  const actions = useContext(ActionsContext)
  if (actions === undefined) throw new Error('SessionActions needs a SessionActionsHost')
  const { ask, started, dismiss, setVisible } = actions
  const key = keyOf(session)
  useEffect(() => {
    setVisible(key)
    return () => setVisible(undefined)
  }, [key, setVisible])
  const owner = ownership(session)
  const refused = holds('connections.operate')
    ? owner === 'other'
      ? undefined
      : t(owner === 'own' ? 'wave9.session.own' : 'wave9.session.claimed')
    : t('wave9.action.notPermitted', { permission: 'connections.operate' })
  const noQuery =
    session.state !== 'active' || session.queryStart === null
      ? t('wave9.session.noQuery')
      : undefined
  return (
    <section
      aria-label={t('wave9.session.title')}
      tabIndex={-1}
      className="flex flex-col gap-2 outline-hidden"
      data-slot="session-actions"
    >
      <div className="flex flex-wrap items-start gap-4">
        <ActionButton
          label={t('wave9.session.cancel')}
          disabledReason={refused ?? noQuery}
          onClick={() => ask('cancel', session)}
          data-action="cancel-query"
        />
        <ActionButton
          label={t('wave9.session.terminate')}
          disabledReason={refused}
          onClick={() => ask('terminate', session)}
          destructive
          data-action="terminate-session"
        />
      </div>
      {started === undefined || keyOf(started.session) !== key ? null : (
        <CancelNotice started={started} onDismiss={dismiss} />
      )}
    </section>
  )
}
