import { CardContent } from '@exponetdb/ui'
import { UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { TimeText } from '../sign-in/time-text.tsx'
import type { Me } from './account-model.ts'
import { AccountCard, AccountSection } from './section.tsx'

type Binding = Me['bindings'][number]

/**
 * The person's own access (maturation round 2, UXT-3 N-4): each live role
 * binding with its role, where it applies (the registry name of the scope,
 * shown through the untrusted-name pattern) and when it ends, and below them
 * the bindings that ended in the last seven days with when and why. Both come
 * from `GET /me`; nothing here is read from another identity. A server that
 * does not send `recentlyEnded` shows no "recently ended" part at all, never
 * an empty one.
 */
export function AccessSection({ me }: { readonly me: Me }): ReactNode {
  const live = me.bindings.filter((binding) => binding.state === 'active')
  const ended = me.recentlyEnded
  return (
    <AccountSection title={t('account.access')} description={t('account.access.description')}>
      <AccountCard>
        <CardContent className="flex flex-col gap-4">
          {live.length === 0 ? (
            <p id="my-access-none" className="text-sm text-foreground-light">
              {t('account.access.none')}
            </p>
          ) : (
            <ul
              id="my-access"
              aria-label={t('account.access.list')}
              className="flex flex-col divide-y divide-border"
            >
              {live.map((binding) => (
                <li key={binding.id} className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0">
                  <BindingLine binding={binding} />
                  <span className="text-xs text-foreground-light" data-slot="my-access-ends">
                    {binding.expiresAt === null || binding.expiresAt === undefined ? (
                      t('account.access.noEnd')
                    ) : (
                      <>
                        {t('account.access.ends')} <TimeText value={binding.expiresAt} />
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {ended === undefined ? null : (
            <div className="flex flex-col gap-2 border-t pt-4">
              <h3 className="text-sm font-medium text-foreground">{t('account.access.ended')}</h3>
              {ended.length === 0 ? (
                <p id="my-access-ended-none" className="text-sm text-foreground-light">
                  {t('account.access.ended.none')}
                </p>
              ) : (
                <ul
                  id="my-access-ended"
                  aria-label={t('account.access.ended')}
                  className="flex flex-col divide-y divide-border"
                >
                  {ended.map((binding) => (
                    <li
                      key={binding.id}
                      className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0"
                    >
                      <BindingLine binding={binding} />
                      <span className="text-xs text-foreground-light">
                        {t(
                          binding.endReason === 'expired'
                            ? 'account.access.ended.expired'
                            : 'account.access.ended.removed',
                        )}{' '}
                        {binding.revokedAt === null ? (
                          t('account.time.unknown')
                        ) : (
                          <TimeText value={binding.revokedAt} />
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </CardContent>
      </AccountCard>
    </AccountSection>
  )
}

function BindingLine({ binding }: { readonly binding: Binding }): ReactNode {
  const name = binding.scopeName ?? null
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 text-sm text-foreground">
      <span className="font-medium">{binding.roleId}</span>
      <span aria-hidden="true" className="text-foreground-lighter">
        ·
      </span>
      {binding.scope.kind === 'global' ? (
        <span>{t('account.access.global')}</span>
      ) : name === null ? (
        <span>{t('account.access.unnamed', { kind: binding.scope.kind })}</span>
      ) : (
        <UntrustedName name={name} mono label={t('account.access.scope')} />
      )}
      {binding.scope.kind === 'global' ? null : (
        <span className="text-xs text-foreground-lighter">({binding.scope.kind})</span>
      )}
    </span>
  )
}
