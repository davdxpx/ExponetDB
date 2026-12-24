import type { OperationRead } from '@exponetdb/sdk/operations'
import { Button, cn } from '@exponetdb/ui'
import {
  EmptyState,
  PageContainer,
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ReadableView,
  TierChip,
} from '@exponetdb/ui-patterns'
import { useInfiniteQuery } from '@tanstack/react-query'
import { type ReactNode, useId } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { TOOLBAR_CONTROL, ToolbarField } from '../../lib/ui/toolbar.tsx'
import { Change } from '../activity/change-row.tsx'
import { DayGroup } from '../activity/day-group.tsx'
import { utcDay } from '../activity/timeline.ts'
import { knownKinds } from '../fleet/operation-words.ts'
import { operationListQuery } from './keys.ts'
import {
  isFiltered,
  isKindFilter,
  OPERATION_STATES,
  type OperationsSearch,
  STATE_TEXT,
} from './model.ts'
import { TargetText } from './operation-page.tsx'

interface OperationList {
  readonly items: readonly OperationRead[]
  readonly nextCursor: string | null
}

/**
 * The operations the person may read (`/changes/operations`), newest first and day by day, as a
 * database's Activity page shows them: what it was in words, on which database, who started it,
 * its state and, apart from it, whether it is applied and verified (C-28). The filters (state,
 * kind, who) are kept in the URL (validated by the route); the list follows the cursor with
 * "Show more". A failed read is an error, never an empty list; "no operations" is said only after
 * a successful read.
 */
export function OperationsPage(props: {
  readonly search: OperationsSearch
  readonly onSearch: (next: OperationsSearch) => void
}): ReactNode {
  const { client } = useApi()
  const query = useInfiniteQuery(operationListQuery(client, props.search))
  const pages = query.data?.pages
  const list: OperationList | undefined =
    pages === undefined
      ? undefined
      : {
          items: pages.flatMap((page) => page.items),
          nextCursor: pages.at(-1)?.nextCursor ?? null,
        }
  const readable = toReadable({
    data: list,
    error: query.error,
    isError: query.isError,
    dataUpdatedAt: query.dataUpdatedAt,
  })
  const filtered = isFiltered(props.search)
  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('changes.operations.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('changes.operations.description')}</PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large" className="flex flex-col gap-4 py-6">
        <Toolbar search={props.search} onSearch={props.onSearch} />
        <ReadableView
          readable={readable}
          what={t('changes.operations.what')}
          onRetry={() => void query.refetch()}
          onRefresh={() => void query.refetch()}
          busy={query.isFetching}
          headingLevel={2}
          empty={{
            isEmpty: (value) => value.items.length === 0,
            content: (
              <EmptyState
                title={
                  filtered
                    ? t('changes.operations.noMatch.title')
                    : t('changes.operations.empty.title')
                }
                description={
                  filtered
                    ? t('changes.operations.noMatch.body')
                    : t('changes.operations.empty.body')
                }
                headingLevel={2}
              >
                {filtered ? (
                  <Button
                    type="button"
                    size="small"
                    variant="outline"
                    onClick={() => props.onSearch({})}
                  >
                    {t('changes.filter.clear')}
                  </Button>
                ) : null}
              </EmptyState>
            ),
          }}
          ready={(value) => (
            <div className="flex flex-col gap-3">
              <OperationDays operations={value.items} />
              {value.nextCursor === null ? (
                <p className="text-xs text-foreground-light">
                  {t('changes.operations.all', { count: value.items.length })}
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    size="small"
                    variant="default"
                    loading={query.isFetchingNextPage}
                    disabled={query.isFetchingNextPage}
                    onClick={() => void query.fetchNextPage()}
                  >
                    {t('changes.operations.more')}
                  </Button>
                  <span className="text-xs text-foreground-light">
                    {t('changes.operations.shown', { count: value.items.length })}
                  </span>
                </div>
              )}
              {query.isFetchNextPageError ? (
                <p role="alert" className="text-sm text-destructive">
                  {t('changes.operations.moreFailed')}
                </p>
              ) : null}
            </div>
          )}
        />
      </PageContainer>
    </>
  )
}

function Toolbar(props: {
  readonly search: OperationsSearch
  readonly onSearch: (next: OperationsSearch) => void
}): ReactNode {
  const { search, onSearch } = props
  const ids = useId()
  const kinds = knownKinds()
  const change = (next: Partial<OperationsSearch>) => onSearch({ ...search, ...next })
  return (
    <search className="flex flex-wrap items-start gap-2">
      <ToolbarField id={`${ids}-state`} label={t('changes.filter.state')}>
        <select
          id={`${ids}-state`}
          className={TOOLBAR_CONTROL}
          value={search.state ?? ''}
          onChange={(event) =>
            change({ state: OPERATION_STATES.find((state) => state === event.target.value) })
          }
        >
          <option value="">{t('changes.filter.state.all')}</option>
          {OPERATION_STATES.map((state) => {
            const key = STATE_TEXT[state]
            return (
              <option key={state} value={state}>
                {key === undefined ? state : t(key)}
              </option>
            )
          })}
        </select>
      </ToolbarField>
      <ToolbarField id={`${ids}-kind`} label={t('changes.filter.kind')}>
        <select
          id={`${ids}-kind`}
          className={cn(TOOLBAR_CONTROL, 'max-w-56')}
          value={search.kind ?? ''}
          onChange={(event) =>
            change({ kind: isKindFilter(event.target.value) ? event.target.value : undefined })
          }
        >
          <option value="">{t('changes.filter.kind.all')}</option>
          {/* A kind only the address names stays a choice: the filter shows what it does. */}
          {search.kind === undefined || kinds.some(({ kind }) => kind === search.kind) ? null : (
            <option value={search.kind}>{search.kind}</option>
          )}
          {kinds.map(({ kind, words }) => (
            <option key={kind} value={kind}>
              {words}
            </option>
          ))}
        </select>
      </ToolbarField>
      <ToolbarField id={`${ids}-actor`} label={t('changes.filter.actor')}>
        <select
          id={`${ids}-actor`}
          className={TOOLBAR_CONTROL}
          value={search.actor ?? 'any'}
          onChange={(event) =>
            change({ actor: event.target.value === 'self' ? 'self' : undefined })
          }
        >
          <option value="any">{t('changes.filter.actor.any')}</option>
          <option value="self">{t('changes.filter.actor.self')}</option>
        </select>
      </ToolbarField>
      {isFiltered(search) ? (
        <Button type="button" size="small" variant="outline" onClick={() => onSearch({})}>
          {t('changes.filter.clear')}
        </Button>
      ) : null}
    </search>
  )
}

/** The operations under the day they were asked for, in the order the server gave them. */
function OperationDays({
  operations,
}: {
  readonly operations: readonly OperationRead[]
}): ReactNode {
  const days = new Map<string | undefined, OperationRead[]>()
  for (const operation of operations) {
    const day = utcDay(Date.parse(operation.createdAt))
    const same = days.get(day)
    if (same === undefined) days.set(day, [operation])
    else same.push(operation)
  }
  return (
    <div className="flex flex-col gap-6">
      {[...days].map(([day, list]) => (
        <DayGroup key={day ?? 'unknown'} day={day} headingLevel={2}>
          {list.map((operation) => (
            <Change
              key={operation.id}
              atMs={Date.parse(operation.createdAt)}
              operation={operation}
              where={whereOf(operation)}
            />
          ))}
        </DayGroup>
      ))}
    </div>
  )
}

/** Kinds about no server and no database: they have no tier that could be missing. */
const WITHOUT_TIER =
  /^(?:access|notify)\.|^registry\.(?:product|project)\.|^migration\.revisions\.purge$/

/**
 * What the operation works on, as far as the server named it. A tier the server did not give is
 * said, since it counts as production; only the kinds that never have one stay without a word.
 */
function whereOf({ kind, subject }: OperationRead): ReactNode {
  const named = subject.targetPath ?? subject.targetId ?? subject.clusterId ?? subject.nodeId
  if (named !== null) return <TargetText subject={subject} />
  if (subject.tier !== null) return <TierChip tier={subject.tier} />
  return WITHOUT_TIER.test(kind) ? undefined : t('changes.tier.unknown')
}
