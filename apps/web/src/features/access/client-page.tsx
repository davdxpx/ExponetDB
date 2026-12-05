import { Badge } from '@exponetdb/ui'
import { UntrustedName } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { NotFoundPage } from '../../shell/not-found.tsx'
import { ClientDetail, stateVariant } from './client-card.tsx'
import { AccessDetailFrame } from './detail-frame.tsx'
import { isOAuthClientId, oauthClientQuery } from './keys.ts'
import { canManageAccess, clientStateLabel } from './model.ts'
import { StatusLines, useStatusLine } from './status.tsx'

/**
 * `/access/oauth-clients/<cli_…>`: one OAuth client (`GET /oauth-clients/{id}`) on its own page,
 * so audit, approvals and the connected applications can link to it: its facts, then its review
 * and lifecycle block. The name is untrusted and marked "name not verified" unless the client is
 * first party. An id outside the grammar is "page not found" without a request.
 */
export function ClientPage({ oauthClientId }: { readonly oauthClientId: string }): ReactNode {
  if (!isOAuthClientId(oauthClientId)) return <NotFoundPage />
  return <ClientRead oauthClientId={oauthClientId} />
}

function ClientRead({ oauthClientId }: { readonly oauthClientId: string }): ReactNode {
  const { client: api } = useApi()
  const me = useMe()
  const canManage = canManageAccess(me)
  const line = useStatusLine()
  const query = useQuery(oauthClientQuery(api, oauthClientId))
  return (
    <AccessDetailFrame
      query={query}
      what={t('access.client.page.what')}
      permission="access.read"
      fallbackTitle={t('access.client.page.title')}
      title={(client) => (
        <UntrustedName
          name={client.name}
          unverified={!client.firstParty}
          label={t('access.client.name')}
        />
      )}
      badges={(client) => (
        <>
          {client.firstParty ? <Badge>{t('access.client.firstParty')}</Badge> : null}
          <Badge variant={stateVariant(client.state)} data-state={client.state}>
            {clientStateLabel(client.state)}
          </Badge>
        </>
      )}
      description={t('access.client.page.description')}
    >
      {(client) => (
        <>
          {canManage ? null : (
            <p className="m-0 text-sm text-foreground-light">{t('access.manage.missing')}</p>
          )}
          <StatusLines line={line} />
          <ClientDetail client={client} line={line} canManage={canManage} />
        </>
      )}
    </AccessDetailFrame>
  )
}
