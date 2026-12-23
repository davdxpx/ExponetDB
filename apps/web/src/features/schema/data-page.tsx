import type { SchemaObject, SchemaObjectRef } from '@exponetdb/sdk/operations'
import { Button, cn } from '@exponetdb/ui'
import {
  EmptyState,
  ObservedTime,
  ReadableView,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { auditHref } from '../audit/search.ts'
import type { TargetRoute } from '../target/params.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { Target } from '../target/queries.ts'
import { BrowseBody, BrowseGated, useBrowseSession } from './browse-panel.tsx'
import { PAGE_SIZE } from './browse-sql.ts'
import { isBrowsableKind, type ObjectKey } from './object-key.ts'
import { SchemaFilter, visibilityMissing } from './object-list.tsx'
import { PlainName } from './plain-name.tsx'
import { useObjectList, useSchemaObject, useSchemaOverview } from './queries.ts'
import { formatBytes, objectKeyOfRef, refKey } from './schema-model.ts'
import {
  DEFAULT_PANEL_STATE,
  objectHref,
  objectKeyOf,
  objectParam,
  panelStateOf,
  type SchemaSearch,
  withPanelState,
} from './search.ts'
import { useSchemaSearch } from './search-context.tsx'
import { SearchForm } from './search-controls.tsx'

const HEADING = 3
/** The kinds whose rows can be read; the same as `isBrowsableKind`. */
const KINDS: readonly string[] = ['table', 'materialized_view']

/** The search with another table chosen: the sort of the old one leaves with it. */
function choosing(search: SchemaSearch, key: ObjectKey): SchemaSearch {
  return withPanelState({ ...search, object: objectParam(key) }, DEFAULT_PANEL_STATE)
}

/**
 * The data page of a database: its tables and materialized views, and the rows of the one
 * that is chosen, through the row browser of the schema pages (one read-only
 * `SELECT` a press, admitted, masked, capped and audited by the server).
 *
 * Choosing a table in the list is a press, so it reads the first page. A link
 * to a table, the back button and a reload are none: they show the table with
 * "Read rows" and read nothing.
 */
export function DataBody(props: {
  readonly route: TargetRoute
  readonly target: Target
}): ReactNode {
  const Link = useLinkComponent()
  const me = useMe()
  const { search, setSearch } = useSchemaSearch()
  const selected = objectKeyOf(search)
  const selectedKey = selected === undefined ? undefined : refKey(selected)
  const structure = selected === undefined ? undefined : objectHref(props.route, selected)
  const pressed = useRef<string | undefined>(undefined)
  // A press counts for the table it chose while that table is shown, not when a person comes back to it.
  useEffect(() => {
    if (pressed.current !== selectedKey) pressed.current = undefined
  }, [selectedKey])
  // On a small screen the list steps aside once a table is chosen.
  const [listOpen, setListOpen] = useState(false)
  const mayReadAudit = me.effectivePermissions.some((entry) => entry.permission === 'audit.read')

  const choose = (key: ObjectKey): void => {
    setListOpen(false)
    if (refKey(key) === selectedKey) return
    pressed.current = refKey(key)
    setSearch(choosing(search, key))
  }

  return (
    <BrowseGated
      route={props.route}
      target={props.target}
      closed={
        // A link chose the table: what it is made of is still there to read.
        structure === undefined ? null : (
          <p className="text-sm">
            <Link href={structure} className="underline">
              {t('schema.data.structure')}
            </Link>
          </p>
        )
      }
    >
      <div className="flex flex-col gap-6" data-page="data">
        <p className="max-w-prose text-sm text-foreground-light">
          {t('schema.data.intro', { count: PAGE_SIZE })}{' '}
          {mayReadAudit ? (
            <Link
              href={auditHref({ action: 'data.read', target: props.target.id })}
              className="underline"
            >
              {t('schema.data.who')}
            </Link>
          ) : null}
        </p>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]">
          {selected === undefined ? null : (
            <div className="lg:hidden">
              <Button
                type="button"
                variant="outline"
                aria-expanded={listOpen}
                onClick={() => setListOpen((open) => !open)}
              >
                {t('schema.data.another')}
              </Button>
            </div>
          )}
          <section
            aria-labelledby="data-tables-title"
            className={cn(
              'flex-col gap-4 lg:flex',
              selected === undefined || listOpen ? 'flex' : 'hidden',
            )}
          >
            <h2 id="data-tables-title" className="text-lg font-medium">
              {t('schema.data.tables')}
            </h2>
            <TableList
              route={props.route}
              search={search}
              onSearch={(next) => setSearch(next, { replace: true })}
              selected={selectedKey}
              onChoose={choose}
            />
          </section>
          <section aria-label={t('schema.browse.what')} className="min-w-0">
            {selected === undefined ? (
              <EmptyState title={t('schema.data.none')} description={t('schema.data.noneBody')} />
            ) : isBrowsableKind(selected.kind) ? (
              <TableRows
                // Another table is another panel, with rows and filters of its own.
                key={selectedKey}
                route={props.route}
                object={selected}
                pressed={pressed}
              />
            ) : (
              <p role="note" className="text-sm">
                {t('schema.data.notRows')}{' '}
                {structure === undefined ? null : (
                  <Link href={structure} className="underline">
                    {t('schema.data.structure')}
                  </Link>
                )}
              </p>
            )}
          </section>
        </div>
      </div>
    </BrowseGated>
  )
}

/** The tables by name, 100 at a time, with the name filter and the schema of the schema pages. */
function TableList(props: {
  readonly route: TargetRoute
  readonly search: SchemaSearch
  readonly onSearch: (next: SchemaSearch) => void
  readonly selected: string | undefined
  readonly onChoose: (key: ObjectKey) => void
}): ReactNode {
  const { search } = props
  const term = search.q ?? ''
  const schema = search.schema ?? null
  const overview = useSchemaOverview(props.route.path, visibilityMissing)
  const list = useObjectList(props.route.path, { kinds: KINDS, schema, q: term })
  const loaded = list.readable.state !== 'loading' && list.readable.state !== 'failed'
  return (
    <>
      <SearchForm
        applied={term}
        label={t('schema.data.search')}
        compact
        onApply={(next) => props.onSearch({ ...search, q: next === '' ? undefined : next })}
      />
      <SchemaFilter
        overview={overview.readable}
        value={schema}
        onChange={(next) => props.onSearch({ ...search, schema: next ?? undefined })}
      />
      <ReadableView
        readable={list.readable}
        what={nounPhrase('schema.data.tables')}
        onRetry={list.refetch}
        onRefresh={list.refetch}
        busy={list.fetching}
        headingLevel={HEADING}
        empty={{
          isEmpty: (value) => value.complete && value.items.length === 0,
          content: (
            <div className="flex flex-col gap-2 text-sm" data-slot="list-empty">
              <p>{term === '' ? t('schema.list.emptyAll') : t('schema.list.empty')}</p>
              <p className="text-foreground-light">{t('schema.data.outside')}</p>
            </div>
          ),
        }}
        ready={(value, meta) =>
          value.items.length === 0 ? (
            // Only an incomplete read gets here: a complete empty one is the empty content above.
            <div className="flex flex-col gap-2 text-sm" data-slot="list-none-read">
              <p>{t('schema.list.noneRead')}</p>
              <p className="text-foreground-light">{t('schema.data.outside')}</p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <p
                className="flex flex-wrap gap-x-3 text-xs text-foreground-light"
                data-slot="list-count"
              >
                <span>
                  {value.hasMore
                    ? t('schema.list.showing', { shown: value.items.length, total: value.total })
                    : t('schema.list.showingAll', { total: value.total })}
                </span>
                <ObservedTime observedAt={meta.observedAt} />
              </p>
              <ul
                aria-label={t('schema.data.list')}
                className="m-0 flex max-h-[32rem] list-none flex-col overflow-y-auto rounded-md border border-default p-1"
              >
                {value.items.map((ref) => (
                  <TableItem
                    key={refKey(ref)}
                    item={ref}
                    current={props.selected === refKey(ref)}
                    onChoose={props.onChoose}
                  />
                ))}
              </ul>
            </div>
          )
        }
      />
      {list.restarted ? (
        <p role="note" className="text-sm">
          {t('schema.list.restarted')}
        </p>
      ) : null}
      {list.loadMoreFailure === undefined ? null : (
        <p role="alert" className="text-sm">
          {t('schema.list.loadMoreFailed', {
            message: list.loadMoreFailure.message,
            code: list.loadMoreFailure.code,
          })}
        </p>
      )}
      {loaded && list.readable.value.hasMore ? (
        <div>
          <Button
            type="button"
            size="tiny"
            variant="outline"
            disabled={list.loadingMore}
            onClick={list.loadMore}
          >
            {t('schema.list.loadMore')}
          </Button>
        </div>
      ) : null}
    </>
  )
}

function TableItem(props: {
  readonly item: SchemaObjectRef
  readonly current: boolean
  readonly onChoose: (key: ObjectKey) => void
}): ReactNode {
  const { item } = props
  return (
    <li>
      <button
        type="button"
        aria-current={props.current ? 'true' : undefined}
        onClick={() => props.onChoose(objectKeyOfRef(item))}
        className={cn(
          'focus-inset flex min-h-10 w-full min-w-0 flex-col items-start justify-center rounded-sm px-2 py-1 text-left text-sm hover:bg-surface-200',
          props.current && 'bg-accent font-medium',
        )}
      >
        <PlainName text={item.name} mono max={80} />
        <span className="text-xs font-normal text-foreground-light">
          <PlainName text={item.schema} max={48} />
          {item.kind === 'materialized_view'
            ? `, ${nounPhrase('schema.data.kind.materialized_view')}`
            : null}
        </span>
      </button>
    </li>
  )
}

/** One table: its name, the way to its structure, and its rows. */
function TableRows(props: {
  readonly route: TargetRoute
  readonly object: ObjectKey
  readonly pressed: { current: string | undefined }
}): ReactNode {
  const { route, pressed } = props
  const { search, setSearch } = useSchemaSearch()
  const read = useSchemaObject(route.path, props.object)
  const session = useBrowseSession(route.path)
  const state = useMemo(() => panelStateOf(search), [search])
  const key = refKey(props.object)
  const takePress = useCallback((): boolean => {
    if (pressed.current !== key) return false
    pressed.current = undefined
    return true
  }, [pressed, key])
  const missing = read.readable.state === 'failed' && read.readable.error.code === 'NOT_FOUND'
  return (
    <div className="flex flex-col gap-2">
      <ReadableView
        readable={read.readable}
        what={nounPhrase('schema.object.what')}
        onRetry={read.refetch}
        onRefresh={read.refetch}
        busy={read.fetching}
        headingLevel={HEADING}
        ready={(object) => (
          <div className="flex flex-col gap-4">
            <TableTitle route={route} object={object} />
            <BrowseBody
              route={route}
              object={object}
              session={session}
              state={state}
              onState={(next, options) =>
                setSearch(withPanelState(search, next), { replace: options?.replace ?? true })
              }
              layout="page"
              takePress={takePress}
            />
          </div>
        )}
      />
      {missing ? <p className="text-sm text-foreground-light">{t('schema.data.outside')}</p> : null}
    </div>
  )
}

function TableTitle(props: {
  readonly route: TargetRoute
  readonly object: SchemaObject
}): ReactNode {
  const Link = useLinkComponent()
  const { object } = props
  const structure = objectHref(props.route, objectKeyOfRef(object.ref))
  return (
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <h2 className="text-lg font-medium">
        <UntrustedName
          name={`${object.ref.schema}.${object.ref.name}`}
          mono
          label={t('schema.object.name')}
        />
      </h2>
      {object.sizeBytes === null ? null : (
        <span className="text-sm text-foreground-light">{formatBytes(object.sizeBytes)}</span>
      )}
      {structure === undefined ? null : (
        <Link href={structure} className="text-sm underline">
          {t('schema.data.structure')}
        </Link>
      )}
    </div>
  )
}
