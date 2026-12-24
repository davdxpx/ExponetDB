import { TimestampInfo, UntrustedName, useLinkComponent } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { DetailSection } from './detail-frame.tsx'
import type { Responsibilities } from './leaving.ts'
import { responsibilitiesQuery } from './people-keys.ts'
import { roleLabel, scopeKindLabel, scopeText } from './people-model.ts'

/**
 * The roles a person gave to others (identity.md §7). Nothing takes them away when the person is
 * disabled, and nothing asks about them, so the dialog that disables says so and the page of the person lists
 * them. A role is taken away on the page of whoever holds it.
 */
type GivenRole = Responsibilities['rolesGiven']['items'][number]

/** How many the dialog names; the page has the list. */
const NAMED = 5

/** "Project shop/platform", or the id where the registry has no name any more. */
const where = (role: GivenRole): string =>
  role.scopeName === null
    ? scopeText(role.scope)
    : t('people.scope.withId', { kind: scopeKindLabel(role.scope.kind), id: role.scopeName })

function RoleLine({ role, link }: { readonly role: GivenRole; readonly link: boolean }): ReactNode {
  const Link = useLinkComponent()
  const name = (
    <UntrustedName name={role.displayName ?? role.label} label={t('people.given.holder')} />
  )
  return (
    <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 break-words">
      {link ? (
        <Link
          href={`/access/${role.kind === 'service' ? 'service-accounts' : 'people'}/${role.identityId}`}
          className="min-w-0 text-foreground underline focus-ring"
        >
          {name}
        </Link>
      ) : (
        <span className="min-w-0 text-foreground">{name}</span>
      )}
      <span className="font-medium text-foreground">{roleLabel(role.roleId)}</span>
      <span className="min-w-0 break-all font-mono text-xs text-foreground-light">
        {where(role)}
      </span>
      {link ? (
        <span className="text-xs text-foreground-light">
          {t('people.given.since')} <TimestampInfo timestamp={role.createdAt} />
          {role.expiresAt === null ? null : (
            <>
              {' '}
              {t('access.binding.untilLabel')} <TimestampInfo timestamp={role.expiresAt} />
            </>
          )}
        </span>
      ) : null}
    </li>
  )
}

/** In the dialog that disables the person: that these roles are not taken away, and the newest. */
export function RolesGivenHint({ identityId }: { readonly identityId: string }): ReactNode {
  const { client } = useApi()
  const query = useQuery(responsibilitiesQuery(client, identityId))
  const given = query.data?.rolesGiven
  if (given === undefined) {
    // Not known is not none: a stolen account can be ended without this read.
    return query.isError ? (
      <p className="m-0 text-sm text-foreground-light" data-roles-given="unread">
        {t('people.given.unread')} {t('people.given.stolen')}
      </p>
    ) : null
  }
  if (given.total === 0) return null
  const named = given.items.slice(0, NAMED)
  return (
    <div className="flex flex-col gap-2 text-sm" data-roles-given="hint">
      <p className="m-0 text-foreground-light">
        {t('people.given.stay', { count: given.total })} {t('people.given.stolen')}
      </p>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {named.map((role) => (
          <RoleLine key={role.bindingId} role={role} link={false} />
        ))}
      </ul>
      {given.total > named.length ? (
        <p className="m-0 text-foreground-light">
          {t('people.given.more', { count: given.total - named.length })}
        </p>
      ) : null}
    </div>
  )
}

/** On the page of the person: each role with a way to whoever holds it; nothing while there is none. */
export function RolesGivenSection({ identityId }: { readonly identityId: string }): ReactNode {
  const { client } = useApi()
  const query = useQuery(responsibilitiesQuery(client, identityId))
  const given = query.data?.rolesGiven
  if (given === undefined) {
    return query.isError ? (
      <DetailSection id="person-roles-given" title={t('people.given.title')}>
        <p className="m-0 text-sm text-foreground-light">{t('people.given.unread')}</p>
      </DetailSection>
    ) : null
  }
  if (given.total === 0) return null
  return (
    <DetailSection id="person-roles-given" title={t('people.given.title')}>
      <p className="m-0 text-sm text-foreground-light">{t('people.given.body')}</p>
      {given.total > given.items.length ? (
        <p className="m-0 text-sm text-foreground-light">
          {t('people.given.cut', { shown: given.items.length, total: given.total })}
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm" data-roles-given="list">
        {given.items.map((role) => (
          <RoleLine key={role.bindingId} role={role} link />
        ))}
      </ul>
    </DetailSection>
  )
}
