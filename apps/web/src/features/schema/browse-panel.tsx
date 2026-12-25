import type { QueryResult, SchemaObject } from '@exponetdb/sdk/operations'
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@exponetdb/ui'
import { type CellValue, cellFromWire, type GridColumn } from '@exponetdb/ui-data'
import {
  Admonition,
  ErrorDisplay,
  FailedReadState,
  formatCount,
  LoadingState,
  NotPermittedState,
  type Readable,
  type ReadFailure,
  readableValue,
  TierChip,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
  useResolvedNow,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
  type Dispatch,
  lazy,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { ApiError } from '../../lib/api/errors.ts'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { targetHref } from '../../shell/navigation.ts'
import { actionError } from '../plans/failure.ts'
import { offerSqlText } from '../sql/handoff.ts'
import { newUlid } from '../sql/sql-model.ts'
import type { TargetRoute } from '../target/params.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { Target } from '../target/queries.ts'
import { useTargetScope } from '../target/scope.tsx'
import { policySettingsQuery } from '../target-ops/keys.ts'
import { type BrowseGate, browseGate, dataReadFor } from './browse-gate.ts'
import {
  type BrowseCursor,
  type BrowsePlan,
  type BrowseRefusal,
  type BrowseRequest,
  buildBrowse,
  editorSql,
  filterFromCell,
  type IgnoredFilter,
  isTextType,
  MAX_LOADED_ROWS,
  nextCursor,
  PAGE_SIZE,
} from './browse-sql.ts'
import { PlainName } from './plain-name.tsx'
import { ReadCost } from './read-cost.tsx'
import { primaryKeyOf } from './schema-model.ts'
import {
  FILTER_OPS,
  FILTER_VALUE_MAX,
  type FilterOp,
  isNullOp,
  MAX_FILTERS,
  type PanelState,
  type RowFilter,
} from './search.ts'

/**
 * The row browser: one page of rows of a table or materialized view,
 * read with the one read-only `SELECT` of `browse-sql.ts` through the
 * data-read endpoint, which admits it as a `data.read` (permission and tier,
 * the target's data-read setting, the parser), audits it, masks sensitive
 * columns and caps it. Nothing here decides what is safe, and nothing here
 * writes: there is no cell editing, no insert, no delete.
 *
 * Every page is an audited read, so every page is the person's press:
 * opening the tab or a link reads nothing (the panel opens idle, with the
 * statement it would send), "Read rows" reads the first page, and "Load more
 * rows" the next one. A sort or a filter that changes after a first read
 * reads the first page again, because the person pressed it to see the rows.
 * A refusal or a failure is shown as that, with the server's message and
 * code, never as an empty table; rows already read stay while a later page
 * fails. A running read can be canceled on the database, and one that a new
 * sort or filter replaces is canceled by itself.
 */
const DataGrid = lazy(async () => {
  const module = await import('@exponetdb/ui-data/grid/data-grid')
  return { default: module.DataGrid }
})

/** Rows read this long ago are shown as an earlier read, with a refresh. */
export const BROWSE_STALE_MS = 5 * 60_000
const HEADING = 5
/** The pause between two requests to cancel the same read, growing to the second value. */
const CANCEL_RETRY_MS = 300
const CANCEL_RETRY_MAX_MS = 2_000
/** After this many requests the page says that the read has not begun. */
const CANCEL_EXPLAIN_AFTER = 3
const CANCEL_FAILURES = 3

interface Failure {
  readonly failure: ReadFailure
  /** The server answered "no" (a 4xx with its code), as opposed to a read that failed. */
  readonly refused: boolean
  /** The read was canceled while it ran: neither a refusal nor a fault. */
  readonly canceled: boolean
}

interface ResultColumn {
  readonly name: string
  readonly type: string
  readonly masked: boolean
}

interface Loaded {
  readonly plan: BrowsePlan
  readonly columns: readonly ResultColumn[]
  readonly rows: readonly (readonly CellValue[])[]
  /** When the first page was read: the age of the rows is measured from it. */
  readonly loadedAt: string
  readonly hasMore: boolean
  readonly cursor: BrowseCursor
  readonly fellBack: boolean
  /** Why the server cut the last page short, in words, when it did. */
  readonly truncated: string | undefined
  readonly rlsRelations: readonly string[]
  readonly durationMs: number
  readonly lastPage: number
}

type More =
  | { readonly kind: 'idle' }
  | { readonly kind: 'reading'; readonly queryId: string }
  | { readonly kind: 'failed'; readonly failure: Failure }

type Phase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'reading'; readonly queryId: string }
  | { readonly kind: 'failed'; readonly failure: Failure }
  | { readonly kind: 'loaded'; readonly data: Loaded; readonly more: More }

function failureOf(error: unknown): Failure {
  const shown = actionError(error)
  const kind = classifyFailure(error).kind
  const refused =
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    kind !== 'session' &&
    kind !== 'rate_limited' &&
    kind !== 'not_found'
  return {
    failure: { code: shown.code, message: shown.message },
    refused,
    canceled: shown.code === 'QUERY_CANCELED',
  }
}

function refusalFailure(reason: BrowseRefusal): Failure {
  return {
    failure: { code: 'BROWSE_NOT_BUILT', message: t(`schema.browse.refusal.${reason}`) },
    refused: false,
    canceled: false,
  }
}

function requestOf(
  object: SchemaObject,
  state: PanelState,
  filters: readonly RowFilter[],
  cursor?: BrowseCursor,
): BrowseRequest {
  return {
    schema: object.ref.schema,
    name: object.ref.name,
    columns: (object.columns ?? []).map((column) => ({ name: column.name, type: column.type })),
    primaryKey: primaryKeyOf(object),
    sort:
      state.sort === undefined ? undefined : { column: state.sort, direction: state.dir ?? 'asc' },
    filters: filters.map(([column, op, value]) => ({ column, op, value })),
    cursor,
  }
}

// ----- the session -----

/**
 * What the row browser has read, kept above the object's read state. The rows
 * already read, the press that started them and the read in flight must outlive
 * the panel (another tab of the object and back, a sort that changes the link),
 * and the filters are never in the link (a value can be a value of a row), so
 * they live in the component that owns the object's read (`ObjectDetail`) and
 * the browser below only uses them. A read of the object that turns old no
 * longer mounts the panel again: `ReadableView` keeps one shape under a banner.
 */
export interface BrowseSession {
  readonly phase: Phase
  readonly setPhase: Dispatch<SetStateAction<Phase>>
  /**
   * The filters, all of which must hold: kept for the page only, never in an address or in storage
   * ("Open in SQL editor" makes them part of the text of an SQL tab, which this browser keeps).
   */
  readonly filters: readonly RowFilter[]
  readonly setFilters: Dispatch<SetStateAction<readonly RowFilter[]>>
  /** The person pressed "Read rows" at least once. */
  readonly started: MutableRefObject<boolean>
  /** Counts the first-page reads; an answer of an older one is dropped. */
  readonly generation: MutableRefObject<number>
  /** The id of the page that is being read, by which it can be canceled. */
  readonly inFlight: MutableRefObject<string | undefined>
  /** The reads that have not been answered yet, replaced ones included. */
  readonly running: MutableRefObject<Set<string>>
  /** Ends a read nobody waits for any more, on the database. */
  readonly end: (queryId: string) => void
  /** The person's cancel of a read: held here, so that another tab of the object does not drop it. */
  readonly cancel: (queryId: string) => void
  readonly cancelOf: (queryId: string) => CancelState
  /** The sort and filters the rows (or the idle statement) are for; unset until the panel first shows. */
  readonly signature: MutableRefObject<string | undefined>
}

export function useBrowseSession(path: string): BrowseSession {
  const { client } = useApi()
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [filters, setFilters] = useState<readonly RowFilter[]>([])
  const started = useRef(false)
  const generation = useRef(0)
  const inFlight = useRef<string | undefined>(undefined)
  const running = useRef(new Set<string>())
  const signature = useRef<string | undefined>(undefined)

  const [asked, setAsked] = useState<{ readonly queryId: string; readonly state: CancelState }>()

  const untilOver = useCallback(
    (queryId: string, onEarly?: (attempts: number) => void) =>
      cancelUntilOver(
        () => client.operation('cancelQuery', { params: { target: path, queryId } }),
        () => !running.current.has(queryId),
        onEarly,
      ),
    [client, path],
  )
  const end = useCallback(
    (queryId: string): void => {
      // If no cancel arrives, the read ends at its own time limit.
      untilOver(queryId).catch(() => undefined)
    },
    [untilOver],
  )
  const cancel = useCallback(
    (queryId: string): void => {
      const show = (state: CancelState): void => setAsked({ queryId, state })
      show({ kind: 'requested' })
      untilOver(queryId, (attempts) => {
        if (attempts === CANCEL_EXPLAIN_AFTER) show({ kind: 'waiting' })
      }).then(
        (canceled) => {
          if (canceled) show({ kind: 'canceled' })
        },
        (error: unknown) => {
          const answer = actionError(error)
          show({ kind: 'failed', message: answer.message, code: answer.code })
        },
      )
    },
    [untilOver],
  )
  const cancelOf = (queryId: string): CancelState =>
    asked?.queryId === queryId ? asked.state : { kind: 'none' }

  // Another table or another page: a person may run two reads at once, and one that is left
  // behind would take a place from the next. Deferred, because StrictMode mounts twice.
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      setTimeout(() => {
        if (!mounted.current && inFlight.current !== undefined) end(inFlight.current)
      }, 0)
    }
  }, [end])

  return {
    phase,
    setPhase,
    filters,
    setFilters,
    started,
    generation,
    inFlight,
    running,
    end,
    cancel,
    cancelOf,
    signature,
  }
}

// ----- the gate -----

function useBrowseGate(target: Target): {
  readonly gate: BrowseGate
  /** The data-read setting could not be read; the server decides. */
  readonly settingUnread: ReadFailure | undefined
} {
  const me = useMe()
  const { client } = useApi()
  const canReadPolicy = holdsForAll(me, 'access.read')
  // The setting is read once, not polled: it only decides whether to offer the panel.
  const policy = useQuery({
    ...policySettingsQuery(client),
    enabled: canReadPolicy,
    refetchInterval: false,
  })
  const model = policy.data === undefined ? undefined : dataReadFor(policy.data, target)
  const gate = browseGate({ permissions: me.effectivePermissions, target, policy: model })
  const failure =
    canReadPolicy && policy.isError && policy.data === undefined
      ? classifyFailure(policy.error)
      : undefined
  return {
    gate,
    settingUnread:
      failure === undefined ? undefined : { code: failure.code, message: failure.message },
  }
}

/**
 * The row browser of an object, behind its gate: a person without `data.read`
 * for the target and a target whose data reads are off each get a named state
 * that says so (and not that the object has no rows).
 */
export function BrowsePanel(props: {
  readonly route: TargetRoute
  readonly object: SchemaObject
  readonly session: BrowseSession
  readonly state: PanelState
  readonly onState: (next: PanelState, options?: { readonly replace?: boolean }) => void
}): ReactNode {
  const scope = useTargetScope()
  const target = readableValue(scope.read)
  if (target === undefined) return null
  return (
    <BrowseGated route={props.route} target={target}>
      <BrowseBody
        route={props.route}
        object={props.object}
        session={props.session}
        state={props.state}
        onState={props.onState}
      />
    </BrowseGated>
  )
}

/** What reads rows of a target, behind the gate: the named state instead of it when the gate is closed. */
export function BrowseGated(props: {
  readonly route: TargetRoute
  readonly target: Target
  /** What a person can still open when the gate is closed. */
  readonly closed?: ReactNode
  readonly children: ReactNode
}): ReactNode {
  const Link = useLinkComponent()
  const { gate, settingUnread } = useBrowseGate(props.target)
  switch (gate.kind) {
    case 'not_permitted':
      return (
        <div className="flex flex-col gap-3">
          <NotPermittedState
            what={nounPhrase('schema.browse.gate.what')}
            permission={gate.permission}
            scope={gate.scope}
            headingLevel={HEADING}
          />
          {props.closed}
        </div>
      )
    case 'reads_off':
      return (
        <div className="flex flex-col gap-3">
          <Admonition
            type="warning"
            title={t('schema.browse.off.title')}
            description={
              <span data-state="reads-off">
                {t('schema.browse.off.body')}{' '}
                <Link
                  href={`${targetHref(props.route, '/configuration')}#data-read`}
                  className="underline"
                >
                  {t('schema.browse.off.link')}
                </Link>
              </span>
            }
          />
          {props.closed}
        </div>
      )
    case 'open':
      return (
        <div className="flex flex-col gap-3" data-slot="browse" data-tier={props.target.tier}>
          {props.target.tier === 'prod' ? (
            <p className="flex flex-wrap items-center gap-2 text-sm" data-production-cue="true">
              <TierChip tier="prod" />
              <span>{t('schema.browse.production')}</span>
            </p>
          ) : null}
          {settingUnread === undefined ? null : (
            <p role="note" className="text-xs text-foreground-light" data-slot="policy-unread">
              {t('schema.browse.policyUnread', {
                reason: `${settingUnread.message} (${settingUnread.code})`,
              })}
            </p>
          )}
          {props.children}
        </div>
      )
  }
}

// ----- the body -----

const OP_LABEL: Readonly<Record<FilterOp, MessageKey>> = {
  '=': 'schema.op.eq',
  '<>': 'schema.op.ne',
  '<': 'schema.op.lt',
  '<=': 'schema.op.le',
  '>': 'schema.op.gt',
  '>=': 'schema.op.ge',
  'IS NULL': 'schema.op.isNull',
  'IS NOT NULL': 'schema.op.isNotNull',
  ILIKE: 'schema.op.ilike',
}

/** The rows of one object; the caller has passed the gate (`BrowseGated`). */
export function BrowseBody(props: {
  readonly route: TargetRoute
  readonly object: SchemaObject
  readonly session: BrowseSession
  readonly state: PanelState
  /**
   * `page`: the rows are what the page is for, so they come first; the filter form opens on
   * request, and the statement and the notes on order and paging stand below the rows.
   */
  readonly layout?: 'panel' | 'page'
  /** Whether a press outside of this panel already asked for the rows; true at most once a press. */
  readonly takePress?: () => boolean
  readonly onState: (next: PanelState, options?: { readonly replace?: boolean }) => void
}): ReactNode {
  const { route, object, state, onState } = props
  const { client } = useApi()
  const me = useMe()
  const navigate = useNavigate()
  const { phase, setPhase, filters, setFilters, started, generation, inFlight, running, end } =
    props.session
  const lastSignature = props.session.signature
  const [filterOpen, setFilterOpen] = useState(false)

  const columns = object.columns ?? []
  const preview = useMemo(
    () => buildBrowse(requestOf(object, state, filters)),
    [object, state, filters],
  )
  const editor = useMemo(
    () => editorSql(requestOf(object, state, filters)),
    [object, state, filters],
  )
  const openInEditor = (sql: string): void => {
    // The text holds the filter values, so it goes over in memory and not in the address.
    offerSqlText({ identityId: me.identity.id, path: route.path, sql })
    void navigate({ to: targetHref(route, '/sql') })
  }

  const readPage = useCallback(
    async (cursor: BrowseCursor | undefined, previous: Loaded | undefined): Promise<void> => {
      if (inFlight.current !== undefined) return
      const built = buildBrowse(requestOf(object, state, filters, cursor))
      const mine = generation.current
      if (!built.ok) {
        const failure = refusalFailure(built.reason)
        if (previous === undefined) setPhase({ kind: 'failed', failure })
        else setPhase({ kind: 'loaded', data: previous, more: { kind: 'failed', failure } })
        return
      }
      const { plan } = built
      const queryId = `qry_${newUlid()}`
      inFlight.current = queryId
      running.current.add(queryId)
      if (previous === undefined) setPhase({ kind: 'reading', queryId })
      else setPhase({ kind: 'loaded', data: previous, more: { kind: 'reading', queryId } })
      try {
        const result = await client.operation('runQuery', {
          params: { target: route.path },
          body: { sql: plan.sql, params: [...plan.params], queryId },
        })
        // A sort, a filter or another object arrived while this was read: the answer is not for the page any more.
        if (generation.current !== mine) return
        const page = result.rows.slice(0, PAGE_SIZE)
        const shown = page.map((row) =>
          row.map((value, index) => cellFromWire(result.columns[index]?.type ?? 'text', value)),
        )
        const rows = [...(previous?.rows ?? []), ...shown]
        const next = nextCursor(plan, result.columns, page, rows.length)
        setPhase({
          kind: 'loaded',
          more: { kind: 'idle' },
          data: {
            plan: previous?.plan ?? plan,
            columns: result.columns,
            rows,
            loadedAt: previous?.loadedAt ?? new Date().toISOString(),
            hasMore: result.rows.length > PAGE_SIZE || result.truncated,
            cursor: next.cursor,
            fellBack: previous?.fellBack === true || next.fellBack,
            truncated: result.truncated ? truncationText(result.truncation) : undefined,
            rlsRelations: result.rlsRelations,
            durationMs: result.durationMs,
            lastPage: page.length,
          },
        })
      } catch (error) {
        if (generation.current !== mine) return
        const failure = failureOf(error)
        if (previous === undefined) setPhase({ kind: 'failed', failure })
        else setPhase({ kind: 'loaded', data: previous, more: { kind: 'failed', failure } })
      } finally {
        running.current.delete(queryId)
        // Only the read that is current gives the slot back; a stale answer must not free it.
        if (generation.current === mine) inFlight.current = undefined
      }
    },
    [client, object, route.path, state, filters, setPhase, generation, inFlight, running],
  )

  const readFirst = useCallback((): void => {
    started.current = true
    generation.current += 1
    // Nobody waits for the replaced read any more, so the database need not finish it.
    if (inFlight.current !== undefined) end(inFlight.current)
    inFlight.current = undefined
    void readPage(undefined, undefined)
  }, [readPage, end, started, generation, inFlight])

  const loadMore = (): void => {
    if (phase.kind !== 'loaded' || phase.more.kind === 'reading') return
    void readPage(phase.data.cursor, phase.data)
  }

  // A sort or filter that changes after rows were read reads the first page again;
  // before the first press it only changes the statement the panel shows.
  const signature = JSON.stringify([state.sort, state.dir, filters])
  const readFirstRef = useRef(readFirst)
  readFirstRef.current = readFirst
  useEffect(() => {
    if (lastSignature.current === signature) return
    const first = lastSignature.current === undefined
    lastSignature.current = signature
    if (first) return
    if (started.current) readFirstRef.current()
    else setPhase({ kind: 'idle' })
  }, [signature, setPhase, started, lastSignature])

  // The press that chose this table on the data page is the press that reads it, once.
  const { takePress } = props
  useEffect(() => {
    if (takePress?.() === true) readFirstRef.current()
  }, [takePress])

  const onPage = props.layout === 'page'
  const reading = phase.kind === 'reading'
  const loaded = phase.kind === 'loaded' ? phase.data : undefined
  const ignored = preview.ok ? preview.plan.ignoredFilters : []

  if (columns.length === 0) {
    return (
      <p role="note" className="text-sm" data-state="no-columns">
        {t('schema.browse.noColumns')}
      </p>
    )
  }

  const statement = (
    <>
      <p className="text-xs text-foreground-light">{t('schema.browse.openSqlNote')}</p>
      {preview.ok ? (
        <details className="rounded-md border border-default p-3" data-slot="statement">
          <summary className="cursor-pointer text-sm">{t('schema.browse.statement')}</summary>
          <div className="flex flex-col gap-2 pt-2">
            <UntrustedText
              text={preview.plan.sql}
              mono
              maxCodePoints={4000}
              maxLines={20}
              label={t('schema.browse.statement')}
              className="text-xs"
            />
            <p className="text-xs text-foreground-light">{t('schema.browse.statementNote')}</p>
          </div>
        </details>
      ) : (
        <p role="alert" className="text-sm" data-state="not-built">
          {t(`schema.browse.refusal.${preview.reason}`)}
        </p>
      )}
    </>
  )

  return (
    <div className="flex flex-col gap-3">
      {onPage ? null : <p className="text-sm text-foreground-light">{t('schema.browse.intro')}</p>}
      {onPage && !filterOpen ? null : (
        <FilterEditor object={object} filters={filters} onFilters={setFilters} ignored={ignored} />
      )}
      <SortChip state={state} columns={columns.map((column) => column.name)} onState={onState} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="primary"
          size="tiny"
          disabled={reading || !preview.ok}
          onClick={readFirst}
        >
          {loaded === undefined ? t('schema.browse.read') : t('schema.browse.readAgain')}
        </Button>
        {onPage ? (
          <Button
            type="button"
            variant="outline"
            size="tiny"
            aria-expanded={filterOpen}
            onClick={() => setFilterOpen((open) => !open)}
          >
            {filters.length === 0
              ? t('schema.browse.filter.title')
              : t('schema.browse.filter.count', { count: filters.length })}
          </Button>
        ) : null}
        {editor === undefined ? null : (
          <Button type="button" variant="outline" size="tiny" onClick={() => openInEditor(editor)}>
            {t('schema.browse.openSql')}
          </Button>
        )}
      </div>
      {preview.ok ? (
        <ReadCost
          key={JSON.stringify([preview.plan.sql, preview.plan.params])}
          path={route.path}
          object={object}
          plan={preview.plan}
          filters={filters}
        />
      ) : null}
      {onPage && preview.ok ? null : statement}
      {preview.ok && preview.plan.sortIgnored ? (
        <p role="note" className="text-xs text-foreground-light" data-slot="sort-ignored">
          {t('schema.browse.sort.ignored')}
        </p>
      ) : null}
      <section aria-label={t('schema.browse.title')} className="flex min-w-0 flex-col gap-3">
        {phase.kind === 'idle' ? null : (
          <Results
            phase={phase}
            state={state}
            onState={onState}
            onRefresh={readFirst}
            onMore={loadMore}
            session={props.session}
            onPage={onPage}
            onFilterValue={
              filters.length >= MAX_FILTERS
                ? undefined
                : (filter) => {
                    setFilters((current) => [...current, filter])
                    // A filter that is in force is never out of sight.
                    setFilterOpen(true)
                  }
            }
          />
        )}
      </section>
      {onPage && preview.ok ? statement : null}
    </div>
  )
}

// ----- sort and filters -----

function SortChip(props: {
  readonly state: PanelState
  readonly columns: readonly string[]
  readonly onState: (next: PanelState, options?: { readonly replace?: boolean }) => void
}): ReactNode {
  const { state } = props
  if (state.sort === undefined || !props.columns.includes(state.sort)) return null
  return (
    <p className="flex flex-wrap items-center gap-2 text-sm" data-slot="sort">
      <span>{t('schema.browse.sort.by')}</span>
      <UntrustedName name={state.sort} mono maxCodePoints={48} label={t('schema.browse.sort.by')} />
      <span>
        {state.dir === 'desc'
          ? nounPhrase('schema.browse.sort.desc')
          : nounPhrase('schema.browse.sort.asc')}
      </span>
      <Button
        type="button"
        size="tiny"
        variant="outline"
        onClick={() =>
          props.onState({ ...state, sort: undefined, dir: undefined }, { replace: true })
        }
      >
        {t('schema.browse.sort.clear')}
      </Button>
    </p>
  )
}

function FilterEditor(props: {
  readonly object: SchemaObject
  readonly filters: readonly RowFilter[]
  readonly onFilters: (next: readonly RowFilter[]) => void
  readonly ignored: readonly IgnoredFilter[]
}): ReactNode {
  const { object, filters, onFilters } = props
  const base = useId()
  const columns = object.columns ?? []
  const [column, setColumn] = useState('')
  const [op, setOp] = useState<FilterOp>('=')
  const [value, setValue] = useState('')
  const chosen = column === '' ? undefined : columns[Number(column)]
  const operators = FILTER_OPS.filter(
    (candidate) => candidate !== 'ILIKE' || isTextType(chosen?.type ?? ''),
  )
  const full = filters.length >= MAX_FILTERS
  const needsValue = !isNullOp(op)
  const ready = chosen !== undefined && !full && (!needsValue || value.length > 0)

  const add = (event: { preventDefault(): void }): void => {
    event.preventDefault()
    if (chosen === undefined || !ready) return
    const entry: RowFilter = [chosen.name, op, needsValue ? value : '']
    onFilters([...filters, entry])
    setValue('')
  }
  const remove = (index: number): void => onFilters(filters.filter((_, i) => i !== index))

  return (
    <fieldset
      className="flex flex-col gap-2 rounded-md border border-default p-3"
      data-slot="filters"
    >
      <legend className="px-1 text-sm font-medium">{t('schema.browse.filter.title')}</legend>
      <form className="flex flex-wrap items-end gap-2" onSubmit={add}>
        <div className="flex min-w-40 flex-col gap-1.5">
          <Label htmlFor={`${base}-column`}>{t('schema.browse.filter.column')}</Label>
          <Select
            value={column}
            onValueChange={(next) => {
              setColumn(next)
              const type = columns[Number(next)]?.type ?? ''
              if (op === 'ILIKE' && !isTextType(type)) setOp('=')
            }}
          >
            <SelectTrigger id={`${base}-column`} className="w-48">
              <SelectValue placeholder={t('schema.browse.filter.choose')} />
            </SelectTrigger>
            <SelectContent>
              {columns.map((entry, index) => (
                <SelectItem key={entry.name} value={String(index)}>
                  <PlainName text={entry.name} mono max={48} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-w-40 flex-col gap-1.5">
          <Label htmlFor={`${base}-op`}>{t('schema.browse.filter.operator')}</Label>
          <Select
            value={op}
            onValueChange={(next) => setOp(operators.find((o) => o === next) ?? '=')}
          >
            <SelectTrigger id={`${base}-op`} className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {operators.map((candidate) => (
                <SelectItem key={candidate} value={candidate}>
                  {t(OP_LABEL[candidate])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {needsValue ? (
          <div className="flex min-w-40 flex-1 flex-col gap-1.5">
            <Label htmlFor={`${base}-value`}>{t('schema.browse.filter.value')}</Label>
            <Input
              id={`${base}-value`}
              value={value}
              maxLength={FILTER_VALUE_MAX}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setValue(event.target.value)}
            />
          </div>
        ) : null}
        <Button type="submit" variant="default" size="tiny" disabled={!ready}>
          {t('schema.browse.filter.add')}
        </Button>
      </form>
      {op === 'ILIKE' ? (
        <p className="text-xs text-foreground-light">{t('schema.browse.filter.ilikeHint')}</p>
      ) : null}
      {full ? (
        <p className="text-xs text-foreground-light">
          {t('schema.browse.filter.max', { max: MAX_FILTERS })}
        </p>
      ) : null}
      {filters.length === 0 ? (
        <p className="text-xs text-foreground-light">{t('schema.browse.filter.none')}</p>
      ) : (
        <ul
          aria-label={t('schema.browse.filter.list')}
          className="m-0 flex list-none flex-col gap-1 p-0"
        >
          {filters.map(([name, operator, filterValue], index) => {
            const dropped = props.ignored.find(
              (entry) =>
                entry.filter.column === name &&
                entry.filter.op === operator &&
                entry.filter.value === filterValue,
            )
            return (
              <li
                // The same filter can stand twice; the position tells them apart.
                // biome-ignore lint/suspicious/noArrayIndexKey: filters have no identity of their own
                key={index}
                className="flex flex-wrap items-center gap-2 text-sm"
                data-ignored={dropped === undefined ? undefined : 'true'}
              >
                <UntrustedName
                  name={name}
                  mono
                  maxCodePoints={48}
                  label={t('schema.browse.filter.column')}
                />
                <span>{nounPhrase(OP_LABEL[operator])}</span>
                {isNullOp(operator) ? null : (
                  <UntrustedName
                    name={filterValue}
                    mono
                    maxCodePoints={80}
                    label={t('schema.browse.filter.value')}
                  />
                )}
                {dropped === undefined ? null : (
                  <span className="text-xs text-foreground-light">
                    {t('schema.browse.filter.ignoredTag')}
                    <span className="sr-only">
                      {': '}
                      {t(`schema.browse.filter.ignored.${dropped.reason}` as MessageKey)}
                    </span>
                  </span>
                )}
                <Button type="button" size="tiny" variant="outline" onClick={() => remove(index)}>
                  {t('schema.browse.filter.remove')}
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </fieldset>
  )
}

// ----- the result -----

function cellFilter(
  columns: readonly ResultColumn[],
  index: number,
  value: CellValue,
): RowFilter | undefined {
  const column = columns[index]
  return column === undefined ? undefined : filterFromCell(column, value)
}

function truncationText(truncation: QueryResult['truncation']): string {
  if (truncation === null) return t('schema.browse.truncation.unknown')
  return truncation.reason === 'rows'
    ? t('schema.browse.truncation.rows', { cap: formatCount(truncation.cap) })
    : t('schema.browse.truncation.bytes', { cap: formatCount(truncation.cap) })
}

function Results(props: {
  readonly phase: Exclude<Phase, { kind: 'idle' }>
  readonly state: PanelState
  readonly onState: (next: PanelState, options?: { readonly replace?: boolean }) => void
  readonly onRefresh: () => void
  readonly onMore: () => void
  readonly session: BrowseSession
  readonly onPage: boolean
  readonly onFilterValue: ((filter: RowFilter) => void) | undefined
}): ReactNode {
  const { phase } = props
  switch (phase.kind) {
    case 'reading':
      return (
        <div className="flex flex-col gap-3">
          <RunningRead key={phase.queryId} queryId={phase.queryId} session={props.session} />
          <LoadingState what={nounPhrase('schema.browse.what')} lines={4} />
        </div>
      )
    case 'failed':
      return <FailureView failure={phase.failure} onRetry={props.onRefresh} />
    case 'loaded':
      return (
        <LoadedRows
          data={phase.data}
          more={phase.more}
          state={props.state}
          onState={props.onState}
          onRefresh={props.onRefresh}
          onMore={props.onMore}
          session={props.session}
          onPage={props.onPage}
          onFilterValue={props.onFilterValue}
        />
      )
  }
}

type CancelAnswer = Promise<{ readonly outcome: 'canceled' | 'finished' }>

/**
 * Cancels a read however late it begins. The server answers "finished" both for a read that has
 * ended and for one that has not reached it yet (a slow line, a busy server), so the cancel is
 * asked for again until the server took it (`true`) or the read has its answer (`false`). A
 * request that fails is repeated too; it throws when `CANCEL_FAILURES` in a row have failed.
 */
async function cancelUntilOver(
  ask: () => CancelAnswer,
  isOver: () => boolean,
  onEarly?: (attempts: number) => void,
): Promise<boolean> {
  let pause = CANCEL_RETRY_MS
  let failures = 0
  for (let attempts = 1; !isOver(); attempts += 1) {
    try {
      if ((await ask()).outcome === 'canceled') return true
      failures = 0
    } catch (error) {
      failures += 1
      if (failures >= CANCEL_FAILURES) throw error
    }
    if (isOver()) return false
    onEarly?.(attempts)
    await new Promise((resolve) => setTimeout(resolve, pause))
    pause = Math.min(pause * 1.5, CANCEL_RETRY_MAX_MS)
  }
  return false
}

type CancelState =
  | { readonly kind: 'none' }
  | { readonly kind: 'requested' }
  | { readonly kind: 'canceled' }
  /** Asked for, and the read has not begun on the server: asked again until it has. */
  | { readonly kind: 'waiting' }
  | { readonly kind: 'failed'; readonly message: string; readonly code: string }

/** A read that is running and the button that ends it on the database, not only on the page. */
function RunningRead(props: {
  readonly queryId: string
  readonly session: BrowseSession
}): ReactNode {
  const cancel = props.session.cancelOf(props.queryId)
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm" data-slot="running-read">
      <Button
        type="button"
        size="tiny"
        variant="outline"
        disabled={cancel.kind !== 'none' && cancel.kind !== 'failed'}
        onClick={() => props.session.cancel(props.queryId)}
      >
        {t('schema.browse.cancel')}
      </Button>
      <p role="status" className="text-foreground-light">
        {cancel.kind === 'none'
          ? null
          : cancel.kind === 'requested'
            ? t('sql.cancel.requested')
            : cancel.kind === 'canceled'
              ? t('sql.cancel.canceled')
              : cancel.kind === 'waiting'
                ? t('schema.browse.cancelWaiting')
                : t('sql.cancel.failed', { message: cancel.message, code: cancel.code })}
      </p>
    </div>
  )
}

function FailureView(props: {
  readonly failure: Failure
  readonly onRetry: () => void
}): ReactNode {
  const { failure } = props
  if (failure.canceled) {
    return (
      <p role="status" className="text-sm" data-state="canceled">
        {t('schema.browse.canceled')}
      </p>
    )
  }
  if (!failure.refused) {
    return (
      <FailedReadState
        what={nounPhrase('schema.browse.what')}
        error={failure.failure}
        onRetry={props.onRetry}
        headingLevel={HEADING}
      />
    )
  }
  return (
    <ErrorDisplay
      data-state="refused"
      title={t('schema.browse.refused.title')}
      message={failure.failure.message}
      code={failure.failure.code}
      headingLevel={HEADING}
    >
      <p className="px-4 py-3 text-sm text-foreground-light">{t('schema.browse.refused.body')}</p>
    </ErrorDisplay>
  )
}

function LoadedRows(props: {
  readonly data: Loaded
  readonly more: More
  readonly state: PanelState
  readonly onState: (next: PanelState, options?: { readonly replace?: boolean }) => void
  readonly onRefresh: () => void
  readonly onMore: () => void
  readonly session: BrowseSession
  readonly onPage: boolean
  readonly onFilterValue: ((filter: RowFilter) => void) | undefined
}): ReactNode {
  const { data, more, state, onState, onFilterValue } = props
  const now = useResolvedNow()
  const gridColumns = useMemo<GridColumn[]>(
    () =>
      data.columns.map((column) => ({
        name: column.name,
        type: column.type,
        masked: column.masked,
      })),
    [data.columns],
  )
  const loadedCount = data.rows.length
  const capped = loadedCount >= MAX_LOADED_ROWS
  const canLoadMore = data.hasMore && !capped
  const age = now - Date.parse(data.loadedAt)
  const stale = Number.isFinite(age) && age > BROWSE_STALE_MS
  const rows: Readable<readonly (readonly CellValue[])[]> = stale
    ? { state: 'stale', value: data.rows, source: 'live', observedAt: data.loadedAt }
    : data.hasMore && !props.onPage
      ? {
          state: 'partial',
          value: data.rows,
          source: 'live',
          observedAt: data.loadedAt,
          missing: [t('schema.browse.partialMissing', { count: formatCount(loadedCount) })],
        }
      : { state: 'ready', value: data.rows, source: 'live', observedAt: data.loadedAt }
  const masked = data.columns.filter((column) => column.masked).length
  const sortIndex = data.columns.findIndex((column) => column.name === state.sort)
  const ordered = data.plan.order

  const notes = (
    <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-foreground-light">
      <li data-note="order">{t(`schema.browse.order.${ordered}`)}</li>
      {data.hasMore ? (
        <li data-note="paging">
          {data.fellBack
            ? t('schema.browse.paging.fellBack')
            : data.cursor.kind === 'keyset'
              ? t('schema.browse.paging.keyset')
              : t('schema.browse.paging.offset')}
        </li>
      ) : null}
    </ul>
  )

  return (
    <div className="flex min-w-0 flex-col gap-3" data-slot="rows" data-rows={loadedCount}>
      <p className="text-sm" data-result-meta="true">
        {props.onPage
          ? data.hasMore
            ? t('schema.browse.metaFirst', {
                total: formatCount(loadedCount),
                ms: formatCount(data.durationMs),
              })
            : t('schema.browse.metaAll', { ms: formatCount(data.durationMs) })
          : t('schema.browse.meta', {
              rows: formatCount(data.lastPage),
              ms: formatCount(data.durationMs),
              total: formatCount(loadedCount),
            })}
      </p>
      {props.onPage ? null : notes}
      {masked === 0 ? null : (
        <p className="text-sm text-foreground-light" data-note="masked">
          {t('schema.browse.masked', { count: masked })}
        </p>
      )}
      {data.rlsRelations.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-sm text-foreground-light" data-note="rls">
          <p>{t('schema.browse.rls', { count: data.rlsRelations.length })}</p>
          <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
            {data.rlsRelations.slice(0, 20).map((relation) => (
              <li key={relation}>
                <UntrustedName name={relation} maxCodePoints={80} label="relation" />
              </li>
            ))}
          </ul>
        </div>
      )}
      <Suspense fallback={<LoadingState what={nounPhrase('schema.browse.what')} lines={4} />}>
        <DataGrid
          label={t('schema.browse.gridLabel')}
          columns={gridColumns}
          rows={rows}
          {...(data.truncated === undefined ? {} : { truncated: { reason: data.truncated } })}
          page={{
            hasMore: canLoadMore,
            loading: more.kind === 'reading',
            onLoadMore: props.onMore,
          }}
          sort={{
            column: sortIndex < 0 ? null : sortIndex,
            direction: state.dir ?? 'asc',
            onSortChange: (next) =>
              onState(
                next === null
                  ? { ...state, sort: undefined, dir: undefined }
                  : {
                      ...state,
                      sort: data.columns[next.column]?.name,
                      dir: next.direction,
                    },
                { replace: true },
              ),
          }}
          {...(onFilterValue === undefined
            ? {}
            : {
                cellAction: {
                  label: t('schema.browse.filterByValue'),
                  isAvailable: (index: number, value: CellValue) =>
                    cellFilter(data.columns, index, value) !== undefined,
                  onSelect: (index: number, value: CellValue) => {
                    const filter = cellFilter(data.columns, index, value)
                    if (filter !== undefined) onFilterValue(filter)
                  },
                },
              })}
          fileName="table-rows"
          what={nounPhrase('schema.browse.what')}
          onRefresh={props.onRefresh}
          busy={more.kind === 'reading'}
          maxHeight={480}
        />
      </Suspense>
      {more.kind === 'reading' ? (
        <RunningRead key={more.queryId} queryId={more.queryId} session={props.session} />
      ) : null}
      {props.onPage ? notes : null}
      {capped && data.hasMore ? (
        <p role="note" className="text-sm font-medium" data-note="limit">
          {t('schema.browse.limit', { max: formatCount(MAX_LOADED_ROWS) })}
        </p>
      ) : null}
      {more.kind === 'failed' ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 text-sm"
          data-state="more-failed"
        >
          <p>
            {more.failure.canceled
              ? t('schema.browse.canceledMore')
              : t('schema.browse.loadMoreFailed', {
                  message: more.failure.failure.message,
                  code: more.failure.failure.code,
                })}
          </p>
          <Button type="button" size="tiny" variant="outline" onClick={props.onMore}>
            {t('schema.browse.retryMore')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
