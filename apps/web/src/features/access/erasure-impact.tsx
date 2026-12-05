import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { identityBindingsQuery, identityGrantsQuery } from './people-keys.ts'

/**
 * What erasing an identity removes and what it leaves (identity.md §7), shown in the typed
 * erasure dialog: the fixed effects of the plan (the erase kind in
 * `packages/auth/src/access/operations.ts`), then what the Control Store revokes in the same
 * transaction (`oauth.identity_left_active()`: every active grant and API key with the reason
 * `identity_erased`, and a service account's OAuth client disabled), with the counts this page
 * could read. A count that could not be read is said to be unknown, never zero. A service account
 * has no sessions, factors or invitation links, so those are not listed for it.
 */
export function ErasureImpact({
  identityId,
  kind,
  activeApiKeys,
}: {
  readonly identityId: string
  readonly kind: 'person' | 'service'
  /** A service account's active API keys, from its own read. */
  readonly activeApiKeys?: number
}): ReactNode {
  const { client } = useApi()
  const bindings = useQuery(identityBindingsQuery(client, identityId))
  const grants = useQuery(identityGrantsQuery(client, identityId))
  const count = (query: {
    readonly data?: { readonly items: readonly unknown[]; readonly nextCursor: string | null }
  }): string | undefined =>
    query.data === undefined
      ? undefined
      : query.data.nextCursor === null
        ? String(query.data.items.length)
        : t('access.erase.impact.atLeast', { count: query.data.items.length })
  const bindingCount = count(bindings)
  const grantCount = count(grants)
  return (
    <div className="flex flex-col gap-3 text-sm" data-erasure-impact={identityId}>
      <div className="flex flex-col gap-1">
        <p className="m-0 font-medium text-foreground">{t('access.erase.impact.removes')}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-foreground-light">
          <li>
            {kind === 'person'
              ? t('access.erase.impact.person.identity')
              : t('access.erase.impact.service.identity')}
          </li>
          {kind === 'person' ? <li>{t('access.erase.impact.sessions')}</li> : null}
          <li data-impact="bindings">
            {bindingCount === undefined
              ? t('access.erase.impact.bindings.unknown')
              : t('access.erase.impact.bindings', { count: bindingCount })}
          </li>
        </ul>
      </div>
      <div className="flex flex-col gap-1">
        <p className="m-0 font-medium text-foreground">{t('access.erase.impact.revokes')}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-foreground-light">
          <li data-impact="grants">
            {grantCount === undefined
              ? t('access.erase.impact.grants.unknown')
              : t('access.erase.impact.grants', { count: grantCount })}
          </li>
          {kind === 'service' ? (
            <>
              <li data-impact="api-keys">
                {activeApiKeys === undefined
                  ? t('access.erase.impact.apiKeys.unknown')
                  : t('access.erase.impact.apiKeys', { count: activeApiKeys })}
              </li>
              <li data-impact="client">{t('access.erase.impact.client')}</li>
            </>
          ) : null}
        </ul>
      </div>
      <div className="flex flex-col gap-1">
        <p className="m-0 font-medium text-foreground">{t('access.erase.impact.stays')}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-foreground-light">
          <li>{t('access.erase.impact.audit')}</li>
          <li>{t('access.erase.impact.lastOwner')}</li>
        </ul>
      </div>
    </div>
  )
}
