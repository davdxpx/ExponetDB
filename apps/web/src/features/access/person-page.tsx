import { Badge } from '@exponetdb/ui'
import { UntrustedName } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { NotFoundPage } from '../../shell/not-found.tsx'
import { ProfileAvatar } from '../account/avatar.tsx'
import { AccessDetailFrame } from './detail-frame.tsx'
import { InvitationLink, type RevealedInvitation } from './invitation-link.tsx'
import { isIdentityId } from './keys.ts'
import { identityBindingsQuery, identityQuery } from './people-keys.ts'
import { identityName, identityStateLabel } from './people-model.ts'
import { PersonDetail } from './person-card.tsx'
import { StatusLines, useStatusLine } from './status.tsx'

/**
 * `/access/people/<idn_…>`: one person (`GET /identities/{id}`) on their own page, so audit,
 * approvals and plans can link to them: key facts, their active role bindings
 * (`GET /role-bindings?identity=`) with the form for a new one, then the lifecycle block. A new
 * invitation link is held in this page's state only and shown once. A service account's id
 * opens its own page's content here too (the read is the same identity), but the lists link a
 * service account to its page. An id outside the grammar is "page not found" without a request.
 */
export function PersonPage({ identityId }: { readonly identityId: string }): ReactNode {
  if (!isIdentityId(identityId)) return <NotFoundPage />
  return <PersonRead identityId={identityId} />
}

function PersonRead({ identityId }: { readonly identityId: string }): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canManage = holdsForAll(me, 'access.manage')
  const line = useStatusLine()
  const [revealed, setRevealed] = useState<RevealedInvitation | null>(null)
  const query = useQuery(identityQuery(client, identityId))
  const bindings = useQuery(identityBindingsQuery(client, identityId))
  return (
    <AccessDetailFrame
      query={query}
      what={t('people.page.what')}
      permission="access.read"
      fallbackTitle={t('people.page.title')}
      title={(identity) => (
        <span className="inline-flex min-w-0 items-center gap-3">
          <ProfileAvatar avatar={identity.avatar} name={identityName(identity)} />
          <UntrustedName name={identityName(identity)} label={t('people.name')} />
        </span>
      )}
      badges={(identity) => (
        <>
          {identity.id === me.identity.id ? (
            <Badge variant="default">{t('people.you')}</Badge>
          ) : null}
          {identity.recoveryRequired ? (
            <Badge variant="warning">{t('people.recoveryRequired')}</Badge>
          ) : null}
          <Badge
            variant={identity.state === 'active' ? 'success' : 'default'}
            data-state={identity.state}
          >
            {identityStateLabel(identity.state)}
          </Badge>
        </>
      )}
      description={t('people.page.description')}
    >
      {(identity) => (
        <>
          {canManage ? null : (
            <p className="m-0 text-sm text-foreground-light">{t('access.manage.missing')}</p>
          )}
          <StatusLines line={line} />
          {revealed === null ? null : (
            <InvitationLink revealed={revealed} onHide={() => setRevealed(null)} />
          )}
          <PersonDetail
            identity={identity}
            bindings={bindings.data?.items}
            bindingsPartial={bindings.data?.nextCursor != null}
            line={line}
            canManage={canManage}
            isYou={identity.id === me.identity.id}
            onRevealed={setRevealed}
          />
        </>
      )}
    </AccessDetailFrame>
  )
}
