import type { TargetSummary } from '@exponetdb/sdk/operations'
import {
  LinkCard,
  ObservedTime,
  ReadableView,
  TierChip,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { TARGET_MAX_PAGES, TARGET_PAGE_LIMIT, targetListQuery } from '../targets/keys.ts'
import { targetHrefOf, targetPathParts } from '../targets/model.ts'
import { HealthChip } from './health.tsx'
import { DATABASE_CARDS, databasesByNeed } from './model.ts'
import { SectionHeading } from './section-heading.tsx'
import { useSettled } from './settled.ts'

/**
 * The databases as cards, the one that needs a person most first (`databasesByNeed`), from the
 * same list read as the Databases page: one cached read however many there are, no read per card.
 * A list that stopped at its bound says so; a failed read is an error, never an empty grid.
 */
export function Databases(): ReactNode {
  const { client } = useApi()
  const list = useQuery(targetListQuery(client))
  const settled = useSettled(list)
  const count = list.data === undefined ? 0 : databasesByNeed(list.data.items).length
  return (
    <section aria-labelledby="fleet-databases" className="flex min-w-0 flex-col gap-3">
      <SectionHeading
        id="fleet-databases"
        title={t('fleet.databases.title')}
        href="/targets"
        link={
          count > DATABASE_CARDS && list.data?.more === false
            ? t('fleet.databases.all', { count })
            : t('fleet.databases.open')
        }
      />
      <ReadableView
        readable={toReadable(settled, {
          missing: (value) =>
            value.more
              ? [t('fleet.databases.more', { count: TARGET_PAGE_LIMIT * TARGET_MAX_PAGES })]
              : undefined,
        })}
        what={t('targets.read.what')}
        onRetry={() => void list.refetch()}
        onRefresh={() => void list.refetch()}
        busy={list.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: (value) => databasesByNeed(value.items).length === 0,
          content: <p className="m-0 text-sm text-foreground-light">{t('fleet.databases.none')}</p>,
        }}
        ready={(value) => (
          <ul
            aria-label={t('fleet.databases.caption')}
            className="m-0 grid list-none grid-cols-[minmax(0,1fr)] gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3"
          >
            {databasesByNeed(value.items)
              .slice(0, DATABASE_CARDS)
              .map((target) => (
                <li key={target.id} data-target={target.id} data-tier={target.tier}>
                  <DatabaseCard target={target} />
                </li>
              ))}
          </ul>
        )}
      />
    </section>
  )
}

/** One database: the whole card is the link; a path that is not three slugs is plain, marked text. */
function DatabaseCard({ target }: { readonly target: TargetSummary }): ReactNode {
  const href = targetHrefOf(target.path)
  const parts = targetPathParts(target.path)
  const body = (
    <>
      <span className="flex items-start justify-between gap-3">
        <span className="flex min-w-0 flex-col gap-0.5">
          {parts === undefined ? (
            <UntrustedName
              name={target.path}
              mono
              expandable={false}
              label={t('fleet.databases.name')}
            />
          ) : (
            <>
              <span className="truncate text-xs text-foreground-lighter">
                {parts.product} / {parts.project}
              </span>
              <span className="truncate text-base font-semibold">{parts.environment}</span>
            </>
          )}
        </span>
        <TierChip tier={target.tier} />
      </span>
      <span className="flex items-center justify-between gap-3">
        <HealthChip state={target.health?.state ?? null} />
        {target.health === null ? null : (
          <span className="text-xs text-foreground-lighter">
            {t('fleet.databases.checked')} <ObservedTime observedAt={target.health.observedAt} />
          </span>
        )}
      </span>
    </>
  )
  const layout = 'h-full gap-5 p-4'
  return href === undefined ? (
    <div className={`flex flex-col rounded-lg border bg-surface-100 ${layout}`}>{body}</div>
  ) : (
    <LinkCard href={href} bare className={layout}>
      {body}
    </LinkCard>
  )
}
