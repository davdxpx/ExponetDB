import { Badge, Button } from '@exponetdb/ui'
import {
  type KeyValueItem,
  KeyValueList,
  PageContainer,
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  TimestampInfo,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { infiniteQueryOptions, useInfiniteQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import type { ApiClient, ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { LoadMore } from '../target-ops/paged.tsx'
import { ListView } from './list-view.tsx'
import { roleLabel } from './people-model.ts'

type Review = ResponseOf<'listAccessReview'>
type Item = Review['items'][number]
type Reach = 'production' | 'all'

/** REV-ACC R-2: the review page by page ("Load more"); a page says when more exist. */
export const ACCESS_REVIEW_PAGE = 200

export function accessReviewQuery(client: ApiClient, reach: Reach) {
  return infiniteQueryOptions({
    queryKey: ['access', 'review', reach] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) =>
      client.operation('listAccessReview', {
        query: {
          reach,
          limit: ACCESS_REVIEW_PAGE,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        signal,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  })
}

const FLAG_KEYS = {
  no_end: 'access.review.flag.no_end',
  global_scope: 'access.review.flag.global_scope',
  owner_role: 'access.review.flag.owner_role',
  service_account: 'access.review.flag.service_account',
} as const

/**
 * `/access/review` (authorization.md §3.3): the live role bindings that reach
 * production, read at one server instant: who holds each, the role and where,
 * who granted it, since and until when, the production targets it covers now,
 * and flags (no end first). The last use of a binding is not recorded, and
 * the page says so instead of showing a time. Names are untrusted text.
 */
export function AccessReviewPage(): ReactNode {
  const { client } = useApi()
  const [reach, setReach] = useState<Reach>('production')
  const review = useInfiniteQuery(accessReviewQuery(client, reach))
  const pages = review.data?.pages
  // The pages loaded so far as one read; "more exist" until the last page's cursor is null.
  const readable = toReadable(
    {
      data:
        pages === undefined
          ? undefined
          : {
              items: pages.flatMap((page) => page.items),
              nextCursor: pages.at(-1)?.nextCursor ?? null,
              observedAt: pages[0]?.observedAt ?? '',
            },
      error: review.error,
      isError: review.isError,
      dataUpdatedAt: review.dataUpdatedAt,
    },
    {
      missing: (value) =>
        value.nextCursor === null
          ? undefined
          : [t('access.review.more', { count: String(value.items.length) })],
    },
  )
  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('access.review.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('access.review.description')}</PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-6">
          <p className="text-xs text-foreground-lighter">{t('access.review.lastUsed.hint')}</p>
          <Button
            type="button"
            variant="outline"
            size="tiny"
            onClick={() => setReach(reach === 'production' ? 'all' : 'production')}
          >
            {reach === 'production' ? t('access.review.all') : t('access.review.production')}
          </Button>
        </div>
        <section aria-label={t('access.review.list')} className="flex flex-col gap-4 pt-6 pb-12">
          <ListView
            readable={readable}
            error={review.error}
            what={t('access.review.what')}
            permission="access.read"
            isEmpty={(value) => value.items.length === 0}
            emptyTitle={t('access.review.empty.title')}
            emptyDescription={t('access.review.empty.body')}
            onRetry={() => void review.refetch()}
            busy={review.isFetching && !review.isFetchingNextPage}
          >
            {(value) => (
              <div className="flex flex-col gap-3">
                <p className="text-xs text-foreground-lighter">
                  {t('access.review.observed', { time: value.observedAt })}
                </p>
                <ul id="access-review" className="cards flex flex-col gap-3">
                  {value.items.map((item) => (
                    <ReviewCard key={item.binding.id} item={item} />
                  ))}
                </ul>
                <LoadMore
                  more={value.nextCursor !== null}
                  loading={review.isFetchingNextPage}
                  onLoad={() => void review.fetchNextPage()}
                  label={t('access.review.loadMore')}
                />
              </div>
            )}
          </ListView>
        </section>
      </PageContainer>
    </>
  )
}

/**
 * Who granted a binding: the granter's display name (text a person typed, so
 * through the untrusted-name pattern) with the audit label beside it, the label
 * alone without a name, or "bootstrap" for the first owner (round 2, UXT-3 N-7).
 */
function GrantedBy({ grantedBy }: { readonly grantedBy: Item['grantedBy'] }): ReactNode {
  const { label } = grantedBy
  const name = grantedBy.displayName ?? null
  if (label === null) return t('access.review.grantedBy.bootstrap')
  if (name === null || name === '') return <span className="font-mono">{label}</span>
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1" data-slot="granted-by">
      <UntrustedName name={name} label={t('access.review.column.grantedBy')} />
      <span className="font-mono text-xs text-foreground-lighter">{label}</span>
    </span>
  )
}

function ReviewCard({ item }: { readonly item: Item }): ReactNode {
  const who = item.identity.displayName ?? item.identity.label
  const facts: KeyValueItem[] = [
    {
      id: 'scope',
      label: t('access.review.column.scope'),
      value:
        item.scopeName === null ? (
          t('access.review.scope.global')
        ) : (
          <UntrustedName name={item.scopeName} mono label={t('access.review.column.scope')} />
        ),
    },
    {
      id: 'granted-by',
      label: t('access.review.column.grantedBy'),
      value: <GrantedBy grantedBy={item.grantedBy} />,
    },
    {
      id: 'since',
      label: t('access.review.column.since'),
      value: <TimestampInfo timestamp={item.binding.createdAt} />,
    },
    {
      id: 'until',
      label: t('access.review.column.until'),
      value:
        item.binding.expiresAt === null || item.binding.expiresAt === undefined ? (
          t('access.review.until.never')
        ) : (
          <TimestampInfo timestamp={item.binding.expiresAt} />
        ),
    },
    {
      id: 'last-used',
      label: t('access.review.column.lastUsed'),
      value: (
        <span className="text-foreground-lighter">{t('access.review.lastUsed.notRecorded')}</span>
      ),
    },
    {
      id: 'covers',
      label: t('access.review.column.covers'),
      value:
        item.productionTargets.count === 0 ? (
          t('access.review.covers.none')
        ) : (
          <span className="flex flex-col gap-0.5">
            <span>
              {t('access.review.covers.count', { count: String(item.productionTargets.count) })}
            </span>
            {item.productionTargets.paths.slice(0, 5).map((path) => (
              <UntrustedName key={path} name={path} mono label={t('access.review.column.covers')} />
            ))}
          </span>
        ),
    },
  ]
  return (
    <li
      className="card flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
      data-binding={item.binding.id}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <UntrustedName name={who} label={t('access.review.column.who')} />
          <span className="text-sm font-medium text-foreground">
            {roleLabel(item.binding.roleId)}
          </span>
        </span>
        <ul className="flex flex-wrap gap-1.5" aria-label={t('access.review.list')}>
          {item.flags.map((flag) => (
            <li key={flag}>
              <Badge variant={flag === 'no_end' ? 'warning' : 'default'}>
                {t(FLAG_KEYS[flag])}
              </Badge>
            </li>
          ))}
        </ul>
      </div>
      <KeyValueList items={facts} layout="stacked" />
    </li>
  )
}
