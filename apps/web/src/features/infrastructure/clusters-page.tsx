import type { Cluster } from '@exponetdb/sdk/operations'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  ROW_LINK_ABOVE,
  ROW_LINK_ROW,
  RowLink,
  StateBadge,
  TierChip,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { holds } from '../access/fields.tsx'
import { ListView } from '../access/list-view.tsx'
import { loadedPages } from '../access/paged-list.ts'
import { LoadMore } from '../target-ops/paged.tsx'
import { clusterPagesQuery, INFRA_PAGE_LIMIT, serversQuery } from './keys.ts'
import { clusterPath, serverPath } from './model.ts'
import { InfraPage, InfraSection, ObjectLink } from './parts.tsx'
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
  const canRegister = holds(me, 'registry.manage')
  const [registering, setRegistering] = useState(false)
  const list = useInfiniteQuery(clusterPagesQuery(client))
  // The servers' names for the Server column (UXT-2 round 2 F-N7, F13); a server this read does
  // not name (not read yet, not permitted, a later page) keeps its id.
  const servers = useQuery(serversQuery(client))
  const serverNames = new Map(
    (servers.data?.items ?? []).map((server) => [server.id, server.displayName] as const),
  )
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
                <ClusterTable clusters={value.items} serverNames={serverNames} />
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
  return href === undefined ? name : <RowLink href={href}>{name}</RowLink>
}

/**
 * One tier cell instead of two chip columns: the derived tier as the one chip (or "no target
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

function ClusterTable({
  clusters,
  serverNames,
}: {
  readonly clusters: readonly Cluster[]
  readonly serverNames: ReadonlyMap<string, string>
}): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{t('infra.clusters.caption')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('infra.column.name')}</TableHead>
          <TableHead scope="col">{t('infra.clusters.column.mode')}</TableHead>
          <TableHead scope="col">{t('infra.clusters.column.state')}</TableHead>
          <TableHead scope="col">{t('infra.clusters.column.version')}</TableHead>
          <TableHead scope="col">{t('infra.clusters.column.server')}</TableHead>
          <TableHead scope="col">{t('infra.column.tier')}</TableHead>
          <TableHead scope="col">{t('infra.clusters.column.health')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {clusters.map((cluster) => (
          <TableRow key={cluster.id} data-cluster={cluster.id} className={ROW_LINK_ROW}>
            <TableCell>
              <span className="flex flex-col gap-0.5">
                <ClusterName cluster={cluster} />
                <code className="font-mono text-xs break-all text-foreground-lighter">
                  {cluster.id}
                </code>
              </span>
            </TableCell>
            <TableCell>{t(`infra.cluster.mode.${cluster.managementMode}`)}</TableCell>
            <TableCell>
              {cluster.state === 'retired' ? (
                <RetiredBadge />
              ) : (
                t(`infra.cluster.state.${cluster.state}`)
              )}
            </TableCell>
            <TableCell>
              {cluster.postgresVersion === null ? (
                t('infra.value.notKnown')
              ) : (
                <UntrustedName
                  name={cluster.postgresVersion}
                  mono
                  label={t('infra.clusters.column.version')}
                />
              )}
            </TableCell>
            <TableCell>
              {cluster.serverId === null ? (
                t('infra.value.none')
              ) : (
                // A second link in a whole-row link row stays above the row's hit area.
                <span className={ROW_LINK_ABOVE}>
                  <ServerCell id={cluster.serverId} name={serverNames.get(cluster.serverId)} />
                </span>
              )}
            </TableCell>
            <TableCell>
              <ClusterTier cluster={cluster} />
            </TableCell>
            <TableCell>
              <ClusterHealth cluster={cluster} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** The server of a cluster by its name, linked to its page; by its id while the name is unknown. */
function ServerCell({
  id,
  name,
}: {
  readonly id: string
  readonly name: string | undefined
}): ReactNode {
  const Link = useLinkComponent()
  const href = serverPath(id)
  if (name === undefined) {
    return <ObjectLink href={href} text={id} label={t('infra.clusters.column.server')} />
  }
  const text = <UntrustedName name={name} label={t('infra.clusters.column.server')} />
  return href === undefined ? (
    text
  ) : (
    <Link href={href} className="text-primary underline focus-ring">
      {text}
    </Link>
  )
}
