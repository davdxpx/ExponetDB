import { Badge } from '@exponetdb/ui'
import { UntrustedName } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { NotFoundPage } from '../../shell/not-found.tsx'
import type { RevealedKey } from './api-key-secret.tsx'
import { AccessDetailFrame } from './detail-frame.tsx'
import { isIdentityId, serviceAccountQuery } from './keys.ts'
import { canManageAccess, serviceStateLabel } from './model.ts'
import { identityQuery } from './people-keys.ts'
import { ServiceAccountDetail } from './service-account-card.tsx'
import { StatusLines, useStatusLine } from './status.tsx'

/**
 * `/access/service-accounts/<idn_…>`: one service account (`GET /service-accounts/{id}`) on its
 * own page, so audit, approvals and plans can link to it: its key facts, public keys, machine
 * grant and API keys, then its lifecycle block. The responsible person is read by id
 * (`GET /identities/{id}`) for their name and page. A new API key's secret is held in this page's
 * state only, shown once and gone when hidden, revoked or left. An id outside the grammar is
 * "page not found" without a request.
 */
export function ServiceAccountPage({ identityId }: { readonly identityId: string }): ReactNode {
  if (!isIdentityId(identityId)) return <NotFoundPage />
  return <ServiceAccountRead identityId={identityId} />
}

function ServiceAccountRead({ identityId }: { readonly identityId: string }): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canManage = canManageAccess(me)
  const line = useStatusLine()
  const [revealed, setRevealed] = useState<RevealedKey | null>(null)
  const query = useQuery(serviceAccountQuery(client, identityId))
  const responsibleId = query.data?.responsibleIdentityId ?? ''
  const responsible = useQuery({
    ...identityQuery(client, responsibleId),
    enabled: isIdentityId(responsibleId),
  })
  return (
    <AccessDetailFrame
      query={query}
      what={t('access.service.page.what')}
      permission="access.read"
      fallbackTitle={t('access.service.page.title')}
      title={(account) => (
        <UntrustedName
          name={account.displayName ?? account.label}
          label={t('access.service.name')}
        />
      )}
      badges={(account) => (
        <Badge
          variant={account.state === 'active' ? 'success' : 'default'}
          data-state={account.state}
        >
          {serviceStateLabel(account.state)}
        </Badge>
      )}
      description={t('access.service.page.description')}
    >
      {(account) => (
        <>
          {canManage ? null : (
            <p className="m-0 text-sm text-foreground-light">{t('access.manage.missing')}</p>
          )}
          <StatusLines line={line} />
          <ServiceAccountDetail
            account={account}
            responsible={responsible.data}
            line={line}
            canManage={canManage}
            revealed={revealed}
            onCreated={setRevealed}
            onHideSecret={() => setRevealed(null)}
            onRevoked={(keyId) =>
              setRevealed((current) => (current?.keyId === keyId ? null : current))
            }
          />
        </>
      )}
    </AccessDetailFrame>
  )
}
