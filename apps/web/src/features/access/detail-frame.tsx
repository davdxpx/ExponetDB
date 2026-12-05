import {
  NotPermittedState,
  PageContainer,
  PageHeader,
  PageHeaderAside,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ReadableView,
} from '@exponetdb/ui-patterns'
import type { UseQueryResult } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { classifyFailure } from '../../lib/query/errors.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { NotFoundPage } from '../../shell/not-found.tsx'

/**
 * The frame of a resource page under Access (design-system.md §3, "Detail pages"): the
 * resource's name as the page title with its state beside it, one line of what it is, then the
 * page read truthfully (loading, failed, refused with the permission named; a resource that does
 * not exist or cannot be seen is "page not found"), then the page's sections in a fixed order:
 * key facts, the resource's own sections, and the one lifecycle block last.
 */
export function AccessDetailFrame<T>({
  query,
  what,
  permission,
  title,
  fallbackTitle,
  badges,
  description,
  children,
}: {
  readonly query: UseQueryResult<T, unknown>
  /** What is read, for the read states: "Service account". */
  readonly what: string
  readonly permission: string
  /** The title once the read has a value (an untrusted name goes through `UntrustedName`). */
  readonly title: (value: T) => ReactNode
  /** The title while the read has no value. */
  readonly fallbackTitle: string
  readonly badges?: (value: T) => ReactNode
  readonly description: ReactNode
  readonly children: (value: T) => ReactNode
}): ReactNode {
  if (query.isError && query.data === undefined) {
    const kind = classifyFailure(query.error).kind
    if (kind === 'not_found') return <NotFoundPage />
  }
  const value = query.data
  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{value === undefined ? fallbackTitle : title(value)}</PageHeaderTitle>
            <PageHeaderDescription>{description}</PageHeaderDescription>
          </PageHeaderSummary>
          {value === undefined || badges === undefined ? null : (
            <PageHeaderAside>
              <span className="flex flex-wrap items-center gap-2">{badges(value)}</span>
            </PageHeaderAside>
          )}
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer>
        <div className="flex flex-col gap-10 pt-6 pb-12">
          {query.isError &&
          value === undefined &&
          classifyFailure(query.error).kind === 'not_permitted' ? (
            <NotPermittedState what={what} permission={permission} headingLevel={2} />
          ) : (
            <ReadableView
              readable={toReadable(query)}
              what={what}
              onRetry={() => void query.refetch()}
              onRefresh={() => void query.refetch()}
              busy={query.isFetching}
              headingLevel={2}
              ready={children}
            />
          )}
        </div>
      </PageContainer>
    </>
  )
}

/** A titled section of a resource page; sections are separated by space, not frames. */
export function DetailSection({
  id,
  title,
  description,
  children,
}: {
  readonly id: string
  readonly title: string
  readonly description?: ReactNode
  readonly children: ReactNode
}): ReactNode {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={`${id}-title`} className="m-0 text-base font-medium text-foreground">
          {title}
        </h2>
        {description === undefined ? null : (
          <p className="m-0 text-sm text-foreground-light">{description}</p>
        )}
      </div>
      {children}
    </section>
  )
}
