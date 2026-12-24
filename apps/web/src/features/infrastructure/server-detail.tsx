import {
  KeyValueList,
  ReadableView,
  TierChip,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { NotFoundPage } from '../../shell/not-found.tsx'
import { EnrollmentTokens, EnrollNodeButton } from './enrollment.tsx'
import { clustersQuery, isServerId, nodesQuery, serverQuery } from './keys.ts'
import { clusterPath, nodePath } from './model.ts'
import { InfraPage, InfraSection, NodeStateBadge, ObjectLink } from './parts.tsx'
import { ProviderName } from './provider.tsx'
import { RegisterClusterSheet } from './register-cluster.tsx'
import { RetiredBadge, RetirementSection } from './retirement.tsx'
import { ServerAnswerSection } from './server-answer.tsx'
import { ServerFacts } from './servers-page.tsx'

/**
 * `/infrastructure/servers/<srv_…>`: how the server is doing
 * (`server-answer.tsx`), then the clusters it holds, as their server or with a
 * standby (`memberOf`), and the nodes registered on it (from
 * the node and cluster lists), its facts (`GET /servers/{id}`) and its
 * enrollment: "Plan enrollment" and the tokens the person may reveal.
 * An id outside the grammar, or a server the person cannot see, is "page not
 * found" without a request.
 */
export function ServerDetailPage({ serverId }: { readonly serverId: string }): ReactNode {
  if (!isServerId(serverId)) return <NotFoundPage />
  return <ServerDetail serverId={serverId} />
}

function ServerDetail({ serverId }: { readonly serverId: string }): ReactNode {
  const { client } = useApi()
  const server = useQuery(serverQuery(client, serverId))
  const nodes = useQuery(nodesQuery(client))
  const clusters = useQuery(clustersQuery(client))
  const me = useMe()
  const [registering, setRegistering] = useState(false)
  if (server.isError && classifyFailure(server.error).kind === 'not_found') return <NotFoundPage />
  const value = server.data
  // The server decides both, a new cluster and a new node, for the whole installation.
  const mayRegister =
    value !== undefined && value.state !== 'retired' && holdsForAll(me, 'registry.manage')
  return (
    <InfraPage
      title={
        value === undefined ? (
          t('infra.server.title')
        ) : (
          <span className="inline-flex flex-wrap items-center gap-2">
            <UntrustedName name={value.displayName} label={t('infra.column.name')} />
            {value.state === 'retired' ? <RetiredBadge /> : null}
          </span>
        )
      }
      description={t('infra.server.description')}
      production={value !== undefined && value.derivedTier === 'prod'}
    >
      {/* A retired server left the registry: how the machine does is no longer read. */}
      {value === undefined || value.state === 'retired' ? null : (
        <ServerAnswerSection key={serverId} server={value} />
      )}
      <InfraSection id="server-clusters" title={t('infra.server.clusters.title')}>
        {!mayRegister ? null : (
          <div>
            <CreateButton onClick={() => setRegistering(true)}>
              {t('infra.server.clusters.register')}
            </CreateButton>
          </div>
        )}
        {registering && value !== undefined ? (
          <RegisterClusterSheet
            server={{ id: value.id, displayName: value.displayName }}
            onClose={() => setRegistering(false)}
          />
        ) : null}
        <ReadableView
          readable={toReadable(clusters, {
            missing: (v) =>
              v.nextCursor === null ? undefined : [t('infra.list.more', { count: 200 })],
          })}
          what={t('infra.clusters.what')}
          onRetry={() => void clusters.refetch()}
          onRefresh={() => void clusters.refetch()}
          busy={clusters.isFetching}
          headingLevel={3}
          empty={{
            isEmpty: (v) =>
              v.items.every((cluster) => cluster.serverId !== serverId) &&
              (value?.memberOf ?? []).length === 0,
            content: (
              <p className="text-sm text-foreground-light">{t('infra.server.clusters.none')}</p>
            ),
          }}
          ready={(v) => (
            <ul className="flex flex-col gap-2">
              {v.items
                .filter((cluster) => cluster.serverId === serverId)
                .map((cluster) => (
                  <li key={cluster.id} className="flex flex-wrap items-center gap-3 text-sm">
                    <ClusterLink cluster={cluster} />
                    {cluster.postgresVersion === null ? null : (
                      <span className="text-foreground-light">
                        {t('infra.server.clusters.version', { version: cluster.postgresVersion })}
                      </span>
                    )}
                    {cluster.derivedTier === null ? null : <TierChip tier={cluster.derivedTier} />}
                  </li>
                ))}
              {(value?.memberOf ?? []).map((id) => (
                <li key={id} className="flex flex-wrap items-center gap-3 text-sm">
                  <ClusterLink
                    cluster={
                      v.items.find((cluster) => cluster.id === id) ?? { id, displayName: id }
                    }
                  />
                  <span className="text-foreground-light">
                    {t('infra.server.clusters.standby')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        />
      </InfraSection>
      <InfraSection id="server-nodes" title={t('infra.server.nodes.title')}>
        <ReadableView
          readable={toReadable(nodes, {
            missing: (v) =>
              v.nextCursor === null ? undefined : [t('infra.list.more', { count: 200 })],
          })}
          what={t('infra.nodes.what')}
          onRetry={() => void nodes.refetch()}
          onRefresh={() => void nodes.refetch()}
          busy={nodes.isFetching}
          headingLevel={3}
          empty={{
            isEmpty: (v) => v.items.every((node) => node.serverId !== serverId),
            content: (
              <p className="text-sm text-foreground-light">{t('infra.server.nodes.none')}</p>
            ),
          }}
          ready={(v) => (
            <ul className="flex flex-col gap-2">
              {v.items
                .filter((node) => node.serverId === serverId)
                .map((node) => (
                  <li key={node.id} className="flex flex-wrap items-center gap-3 text-sm">
                    <ObjectLink
                      href={nodePath(node.id)}
                      text={node.id}
                      label={t('infra.column.id')}
                    />
                    <NodeStateBadge state={node.state} />
                  </li>
                ))}
            </ul>
          )}
        />
      </InfraSection>
      <InfraSection id="server-facts" title={t('infra.server.facts.title')}>
        <ReadableView
          readable={toReadable(server)}
          what={t('infra.server.what')}
          onRetry={() => void server.refetch()}
          onRefresh={() => void server.refetch()}
          busy={server.isFetching}
          headingLevel={3}
          ready={(s) => (
            <KeyValueList
              items={[
                {
                  id: 'id',
                  label: t('infra.column.id'),
                  value: <code className="font-mono text-xs">{s.id}</code>,
                },
                {
                  id: 'provider',
                  label: t('infra.servers.column.provider'),
                  value: <ProviderName provider={s.provider} />,
                },
                {
                  id: 'location',
                  label: t('infra.servers.column.location'),
                  value:
                    s.location === null ? (
                      t('infra.value.none')
                    ) : (
                      <UntrustedName name={s.location} label={t('infra.servers.column.location')} />
                    ),
                },
                {
                  id: 'tier',
                  label: t('infra.column.tier'),
                  value:
                    s.derivedTier === null ? (
                      t('infra.tier.noneDerived')
                    ) : (
                      <TierChip tier={s.derivedTier} />
                    ),
                },
                {
                  id: 'facts',
                  label: t('infra.servers.column.facts'),
                  value: <ServerFacts server={s} />,
                },
              ]}
            />
          )}
        />
      </InfraSection>
      {/* A server read as active, and a role that may enroll there; anything else offers nothing. */}
      {value === undefined || !mayRegister ? null : (
        <InfraSection
          id="server-enroll"
          title={t('infra.enroll.title')}
          description={t('infra.enroll.description')}
        >
          <EnrollNodeButton serverId={serverId} />
          <EnrollmentTokens serverId={serverId} />
        </InfraSection>
      )}
      {value === undefined ? null : (
        <InfraSection
          id="server-retire"
          title={t('infra.retire.title')}
          description={t('infra.retire.description')}
        >
          <RetirementSection
            subject={{
              kind: 'server',
              id: value.id,
              state: value.state ?? 'active',
              retiredAt: value.retiredAt ?? null,
              // Removing a server is a production decision whatever it hosts today
              // (`registry.server.retire` needs production authority), so it is confirmed as one.
              tier: 'prod',
            }}
          />
        </InfraSection>
      )}
    </InfraPage>
  )
}

/** A cluster by its name, the id as the link's title; one outside the grammar is no link. */
function ClusterLink({
  cluster,
}: {
  readonly cluster: { readonly id: string; readonly displayName: string }
}): ReactNode {
  const Link = useLinkComponent()
  const name = <UntrustedName name={cluster.displayName} label={t('infra.column.name')} />
  const href = clusterPath(cluster.id)
  if (href === undefined) return name
  return (
    <Link href={href} title={cluster.id} className="rounded-sm text-primary underline focus-ring">
      {name}
    </Link>
  )
}
