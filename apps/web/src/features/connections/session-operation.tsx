import { UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { ownership, type Session } from './model.ts'

/** What ExponetDB has to do with a session: only its own login roles prove that it is its own. */
export function SessionOperation({ session }: { readonly session: Session }): ReactNode {
  const owner = ownership(session)
  if (owner === 'other') return t('connections.operation.none')
  if (owner === 'claimed') return t('connections.operation.claimed')
  if (session.exponetdbOperationId === null) return t('connections.operation.own')
  return (
    <UntrustedName
      name={session.exponetdbOperationId}
      mono
      label={t('connections.column.operation')}
    />
  )
}
