import type { Node } from '@exponetdb/sdk/operations'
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
  ObservedTime,
  ROW_LINK_ABOVE,
  ROW_LINK_ROW,
  RowLink,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { ListView } from '../access/list-view.tsx'
import { loadedPages } from '../access/paged-list.ts'
import { LoadMore } from '../target-ops/paged.tsx'
import { EnrollmentTokens } from './enrollment.tsx'
import { INFRA_PAGE_LIMIT, nodePagesQuery } from './keys.ts'
import { nodePath } from './model.ts'
import {
  ClockSkew,
  InfraPage,
  InfraSection,
  NodeStateBadge,
  ObjectLink,
  ServerRef,
} from './parts.tsx'

/**
 * `/infrastructure/nodes`: the node agents (`GET /nodes`, `nodes.read`) with
 * their state, agent version, last heartbeat and its age, clock skew and
 * capability count, page by page ("Load more"), each row leading to the
 * node's page; and the enrollment tokens the person may reveal. A node is
 * enrolled from its server's page ("Plan enrollment").
 */
export function NodesPage(): ReactNode {
  const { client } = useApi()
  const list = useInfiniteQuery(nodePagesQuery(client))
  return (
    <InfraPage title={t('infra.nodes.title')} description={t('infra.nodes.description')}>
      <InfraSection id="nodes" title={t('infra.nodes.list.title')}>
        <ListView
          readable={toReadable(loadedPages(list), {
            missing: (value) =>
              value.nextCursor === null
                ? undefined
                : [t('infra.list.more', { count: value.items.length || INFRA_PAGE_LIMIT })],
          })}
          error={list.error}
          what={t('infra.nodes.what')}
          permission="nodes.read"
          isEmpty={(value) => value.items.length === 0 && value.nextCursor === null}
          emptyTitle={t('infra.nodes.empty.title')}
          emptyDescription={t('infra.nodes.empty.description')}
          onRetry={() => void list.refetch()}
          busy={list.isFetching && !list.isFetchingNextPage}
        >
          {(value) =>
            value.items.length === 0 ? null : (
              <>
                <NodeTable nodes={value.items} />
                <LoadMore
                  more={value.nextCursor !== null}
                  loading={list.isFetchingNextPage}
                  onLoad={() => void list.fetchNextPage()}
                  label={t('infra.nodes.loadMore')}
                />
              </>
            )
          }
        </ListView>
      </InfraSection>
      <InfraSection
        id="node-enrollments"
        title={t('infra.enroll.tokens.title')}
        description={t('infra.enroll.description')}
      >
        <EnrollmentTokens />
      </InfraSection>
    </InfraPage>
  )
}

/** The node's id as the row's one link to its page (only an id of the grammar builds the path). */
function NodeLink({ id }: { readonly id: string }): ReactNode {
  const href = nodePath(id)
  if (href === undefined)
    return <ObjectLink href={undefined} text={id} label={t('infra.column.id')} />
  return (
    <RowLink href={href} className="font-mono text-xs">
      {id}
    </RowLink>
  )
}

function NodeTable({ nodes }: { readonly nodes: readonly Node[] }): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{t('infra.nodes.caption')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('infra.column.id')}</TableHead>
          <TableHead scope="col">{t('infra.nodes.column.server')}</TableHead>
          <TableHead scope="col">{t('infra.nodes.column.state')}</TableHead>
          <TableHead scope="col">{t('infra.nodes.column.version')}</TableHead>
          <TableHead scope="col">{t('infra.nodes.column.heartbeat')}</TableHead>
          <TableHead scope="col">{t('infra.nodes.column.skew')}</TableHead>
          <TableHead scope="col">{t('infra.nodes.column.capabilities')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {nodes.map((node) => (
          <TableRow key={node.id} data-node={node.id} className={ROW_LINK_ROW}>
            <TableCell>
              <NodeLink id={node.id} />
            </TableCell>
            <TableCell>
              <span className={ROW_LINK_ABOVE}>
                <ServerRef serverId={node.serverId} label={t('infra.nodes.column.server')} />
              </span>
            </TableCell>
            <TableCell>
              <span className="inline-flex flex-wrap items-center gap-2">
                <NodeStateBadge state={node.state} />
                {node.duplicateIdentitySeenAt === undefined ? null : (
                  <span className="text-xs text-warning-600">
                    {t('infra.node.duplicate.short')}
                  </span>
                )}
              </span>
            </TableCell>
            <TableCell>
              {node.agentVersion === null ? (
                t('infra.node.version.none')
              ) : (
                <UntrustedName
                  name={node.agentVersion}
                  mono
                  label={t('infra.nodes.column.version')}
                />
              )}
            </TableCell>
            <TableCell>
              {node.lastHeartbeatAt === null ? (
                t('infra.node.heartbeat.none')
              ) : (
                <ObservedTime observedAt={node.lastHeartbeatAt} withDate seconds />
              )}
            </TableCell>
            <TableCell>
              <ClockSkew skewMs={node.clockSkewMs} />
            </TableCell>
            <TableCell>
              {t('infra.node.capabilities.count', { count: node.capabilities.length })}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
