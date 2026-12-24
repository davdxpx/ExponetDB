import type { Cluster } from '@exponetdb/sdk/operations'
import {
  ROW_LINK_ABOVE,
  ROW_LINK_ROW,
  RowLink,
  StateBadge,
  TierChip,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useInfiniteQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { ListView } from '../access/list-view.tsx'
import { loadedPages } from '../access/paged-list.ts'
import { LoadMore } from '../target-ops/paged.tsx'
import { clusterPagesQuery, INFRA_PAGE_LIMIT } from './keys.ts'
import { clusterPath } from './model.ts'
import { InfraPage, InfraSection, ServerRef } from './parts.tsx'
import { RegisterClusterSheet } from './register-cluster.tsx'
import { RetiredBadge } from './retirement.tsx'

/**
 * `/infrastructure/clusters`: the PostgreSQL clusters of the registry
 * (`GET /clusters`, `nodes.read`), page by page ("Load more"), with their
 * management mode, state, version, tier (derived from the targets placed on
 * it, and the declared tier beside it as words; an undeclared cluster is
 * treated as production for registry authority, OD-22) and health with its
 * source; each row leads to the cluster's page. "Register cluster" in the
 * header (and in the empty list) opens the resource sheet that registers an
 * external cluster as a plan.
 */
export function ClustersPage(): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canRegister = holdsForAll(me, 'registry.manage')
  const [registering, setRegistering] = useState(false)
  const list = useInfiniteQuery(clusterPagesQuery(client))
  const register = canRegister ? (
    <CreateButton onClick={() => setRegistering(true)}>{t('infra.clusters.new')}</CreateButton>
  ) : undefined
  return (
    <InfraPage
      title={t('infra.clusters.title')}
      description={t('infra.clusters.description')}
      actions={register}
    >
      {canRegister ? null : (
        <p id="cluster-register" className="m-0 text-sm text-foreground-light">
          {t('infra.register.missing')}
        </p>
      )}
      <InfraSection id="clusters" title={t('infra.clusters.list.title')}>
        <ListView
          readable={toReadable(loadedPages(list), {
            missing: (value) =>
              value.nextCursor === null
                ? undefined
                : [t('infra.list.more', { count: value.items.length || INFRA_PAGE_LIMIT })],
          })}
          error={list.error}
          what={t('infra.clusters.what')}
          permission="nodes.read"
          isEmpty={(value) => value.items.length === 0 && value.nextCursor === null}
          emptyTitle={t('infra.clusters.empty.title')}
          emptyDescription={t('infra.clusters.empty.description')}
          emptyAction={register}
          onRetry={() => void list.refetch()}
          busy={list.isFetching && !list.isFetchingNextPage}
        >
          {(value) =>
            value.items.length === 0 ? null : (
              <>
                <ClusterList clusters={value.items} />
                <LoadMore
                  more={value.nextCursor !== null}
                  loading={list.isFetchingNextPage}
                  onLoad={() => void list.fetchNextPage()}
                  label={t('infra.clusters.loadMore')}
                />
              </>
            )
          }
        </ListView>
      </InfraSection>
      {registering ? <RegisterClusterSheet onClose={() => setRegistering(false)} /> : null}
    </InfraPage>
  )
}

/** The declared tier: a chip, or "undeclared, treated as production". */
export function DeclaredTier({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const declared = cluster.declaredTier ?? null
  if (declared === null) {
    return (
      <span data-declared="undeclared" className="text-sm">
        {t('infra.cluster.tier.undeclared')}
      </span>
    )
  }
  return (
    <span data-declared={declared}>
      <TierChip tier={declared} />
    </span>
  )
}

/** A cluster's health: the badge with its source and time, or "not known" (never green). */
export function ClusterHealth({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const health = cluster.health
  if (health === null) {
    return <StateBadge state="unknown" />
  }
  const state =
    health.state === 'healthy'
      ? 'healthy'
      : health.state === 'degraded'
        ? 'degraded'
        : health.state === 'unhealthy' || health.state === 'unreachable'
          ? 'unhealthy'
          : 'unknown'
  const source =
    health.source === 'live' ||
    health.source === 'sampled' ||
    health.source === 'cached' ||
    health.source === 'agent_reported' ||
    health.source === 'inferred'
      ? health.source
      : undefined
  return (
    <StateBadge
      state={state}
      observedAt={health.observedAt}
      {...(source === undefined ? {} : { source })}
    />
  )
}

/** The cluster's name as the row's one link to its page (the id only builds the path). */
function ClusterName({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const name = <UntrustedName name={cluster.displayName} label={t('infra.column.name')} />
  const href = clusterPath(cluster.id)
  return href === undefined ? (
    name
  ) : (
    <RowLink href={href} className="break-words">
      {name}
    </RowLink>
  )
}

/**
 * One figure instead of two chips: the derived tier as the one chip (or "no target
 * yet"), the declared tier in words beneath it (OD-22).
 */
function ClusterTier({ cluster }: { readonly cluster: Cluster }): ReactNode {
  const declared = cluster.declaredTier ?? null
  return (
    // Two different facts, each labeled: what the placed targets make it, what was declared.
    <span className="flex flex-col items-start gap-1">
      <span className="inline-flex flex-wrap items-center gap-1.5 text-sm">
        <span className="text-xs text-foreground-light">{t('infra.clusters.tier.targets')}</span>
        {cluster.derivedTier === null ? (
          <span>{t('infra.tier.noneDerived')}</span>
        ) : (
          <span data-derived={cluster.derivedTier}>
            <TierChip tier={cluster.derivedTier} />
          </span>
        )}
      </span>
      <span data-declared={declared ?? 'undeclared'} className="text-xs text-foreground-light">
        {declared === null
          ? t('infra.clusters.declared.none')
          : t('infra.clusters.declared', {
              tier: t(declared === 'prod' ? 'settings.tier.prod' : 'settings.tier.nonprod'),
            })}
      </span>
    </span>
  )
}

/**
 * A row per cluster: its name and health, and what it is in named figures that stand beside the
 * name where there is room and below it on a phone, so nothing is scrolled sideways.
 */
function ClusterList({ clusters }: { readonly clusters: readonly Cluster[] }): ReactNode {
  return (
    <ul
      aria-label={t('infra.clusters.caption')}
      className="@container m-0 list-none overflow-hidden rounded-lg border border-default bg-surface-100 p-0"
    >
      {clusters.map((cluster) => (
        <li
          key={cluster.id}
          data-cluster={cluster.id}
          className={`${ROW_LINK_ROW} flex flex-col gap-3 border-b border-default px-4 py-3 text-sm last:border-b-0 @5xl:flex-row @5xl:gap-6`}
        >
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
            <span className="max-w-full font-medium">
              <ClusterName cluster={cluster} />
            </span>
            <code className="font-mono text-xs break-all text-foreground-lighter">
              {cluster.id}
            </code>
            {/* Above the row's hit area, so its source and time show on hover. */}
            <span
              className={`${ROW_LINK_ABOVE} inline-flex items-center gap-1.5 text-xs text-foreground-light`}
            >
              {t('infra.clusters.column.health')} <ClusterHealth cluster={cluster} />
            </span>
          </div>
          <dl className="m-0 grid grid-cols-2 gap-x-5 gap-y-3 @3xl:grid-cols-[6rem_5rem_9rem_8rem_minmax(0,1fr)] @5xl:shrink-0 @5xl:grid-cols-[6rem_5rem_9rem_7rem_16rem]">
            <Figure name={t('infra.clusters.column.mode')}>
              {t(`infra.cluster.mode.${cluster.managementMode}`)}
            </Figure>
            <Figure name={t('infra.clusters.column.state')}>
              {cluster.state === 'retired' ? (
                <RetiredBadge />
              ) : (
                t(`infra.cluster.state.${cluster.state}`)
              )}
            </Figure>
            <Figure name={t('infra.clusters.column.version')}>
              {cluster.postgresVersion === null ? (
                t('infra.value.notKnown')
              ) : (
                <UntrustedName
                  name={cluster.postgresVersion}
                  mono
                  label={t('infra.clusters.column.version')}
                />
              )}
            </Figure>
            <Figure name={t('infra.clusters.column.server')}>
              {cluster.serverId === null ? (
                t('infra.value.none')
              ) : (
                // A second link in a whole-row link row stays above the row's hit area.
                <span className={ROW_LINK_ABOVE}>
                  <ServerRef
                    serverId={cluster.serverId}
                    label={t('infra.clusters.column.server')}
                  />
                </span>
              )}
            </Figure>
            <Figure name={t('infra.column.tier')}>
              <ClusterTier cluster={cluster} />
            </Figure>
          </dl>
        </li>
      ))}
    </ul>
  )
}

function Figure(props: { readonly name: string; readonly children: ReactNode }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-foreground-light">{props.name}</dt>
      <dd className="m-0 min-w-0 break-words">{props.children}</dd>
    </div>
  )
}
