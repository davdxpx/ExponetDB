import {
  Badge,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  PageContainer,
  PageHeader,
  PageHeaderAside,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ROW_LINK_ROW,
  RowLink,
  readableValue,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { ApiKeysOverview } from './api-keys-overview.tsx'
import { ACCESS_PAGE_LIMIT, serviceAccountsQuery } from './keys.ts'
import { ListView } from './list-view.tsx'
import { canManageAccess, type ServiceAccount, serviceStateLabel } from './model.ts'
import { bindingsQuery, identitiesQuery } from './people-keys.ts'
import {
  bindingsOf,
  type Identity,
  identityIndex,
  identityName,
  type RoleBinding,
  roleLabel,
} from './people-model.ts'
import type { ServiceAccountsSearch } from './service-accounts-search.ts'
import { ServiceCreateSheet } from './service-create-form.tsx'

/**
 * `/access/service-accounts` (was `/admin/service-accounts`): the service accounts (identity.md
 * §5) as a list whose rows lead to each account's page, where its keys, grant, API keys and
 * lifecycle live; the overview of every API key above it. "New service account" in the header
 * (and in the empty list) opens the resource sheet and then the new account's page.
 */
export function ServiceAccountsPage({
  search = {},
  onSearch = () => undefined,
}: {
  readonly search?: ServiceAccountsSearch
  readonly onSearch?: (next: ServiceAccountsSearch) => void
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canManage = canManageAccess(me)
  const [creating, setCreating] = useState(false)
  const query = useQuery(serviceAccountsQuery(client))
  const readable = toReadable(query, {
    missing: (page) =>
      page.nextCursor === null
        ? undefined
        : [t('access.services.more', { count: ACCESS_PAGE_LIMIT })],
  })
  // The responsible person is shown by name when the people read gave it, else by ID.
  const people = useQuery(identitiesQuery(client))
  const index = identityIndex(readableValue(toReadable(people))?.items ?? [])
  const accounts = readableValue(readable)?.items
  // The roles of each account, so a review of who has access sees machine identities too.
  const bindings = readableValue(toReadable(useQuery(bindingsQuery(client))))
  const create = canManage ? (
    <CreateButton onClick={() => setCreating(true)}>{t('access.services.new')}</CreateButton>
  ) : undefined

  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('access.services.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('access.services.description')}</PageHeaderDescription>
          </PageHeaderSummary>
          {create === undefined ? null : <PageHeaderAside>{create}</PageHeaderAside>}
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer>
        <div className="flex flex-col gap-4 pt-6">
          {/* One rule in a sentence: plain text under the header, not a boxed callout. */}
          <p className="m-0 max-w-prose text-sm text-foreground-light" id="service-ceiling">
            <span className="font-medium text-foreground">
              {t('access.services.ceiling.title')}
            </span>
            {'. '}
            {t('access.services.ceiling.body')}
          </p>
          {canManage ? null : (
            <p className="m-0 text-sm text-foreground-light">{t('access.manage.missing')}</p>
          )}
        </div>
        <section aria-label={t('access.services.list')} className="flex flex-col gap-4 pt-8">
          <ListView
            readable={readable}
            error={query.error}
            what={t('access.services.what')}
            permission="access.read"
            isEmpty={(page) => page.items.length === 0}
            emptyTitle={t('access.services.empty.title')}
            emptyDescription={t('access.services.empty.body')}
            emptyAction={create}
            onRetry={() => void query.refetch()}
            busy={query.isFetching}
          >
            {(page) =>
              page.items.length === 0 ? null : (
                <ServiceAccountTable
                  accounts={page.items}
                  index={index}
                  bindings={bindings?.items}
                  bindingsPartial={bindings?.nextCursor != null}
                />
              )
            }
          </ListView>
        </section>
        <section aria-label={t('access.services.overview')} className="pt-10 pb-12">
          <ApiKeysOverview
            accounts={accounts}
            filter={search.keys ?? 'all'}
            onFilter={(next) => onSearch(next === 'all' ? {} : { keys: next })}
          />
        </section>
      </PageContainer>
      {creating ? <ServiceCreateSheet onClose={() => setCreating(false)} /> : null}
    </>
  )
}

function ServiceAccountTable({
  accounts,
  index,
  bindings,
  bindingsPartial,
}: {
  readonly accounts: readonly ServiceAccount[]
  readonly index: ReadonlyMap<string, Identity>
  /** Every active binding read, or undefined when the read failed or runs. */
  readonly bindings: readonly RoleBinding[] | undefined
  readonly bindingsPartial: boolean
}): ReactNode {
  return (
    <Table id="service-list">
      <TableCaption className="sr-only">{t('access.services.list')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('access.services.column.name')}</TableHead>
          <TableHead scope="col" className="hidden sm:table-cell">
            {t('access.services.column.state')}
          </TableHead>
          <TableHead scope="col" className="hidden sm:table-cell">
            {t('access.services.column.roles')}
          </TableHead>
          <TableHead scope="col" className="hidden md:table-cell">
            {t('access.services.column.responsible')}
          </TableHead>
          <TableHead scope="col" className="hidden md:table-cell">
            {t('access.services.column.credentials')}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {accounts.map((account) => {
          const responsible = index.get(account.responsibleIdentityId)
          const roles =
            bindings === undefined
              ? undefined
              : [...new Set(bindingsOf(account.id, bindings).map((b) => roleLabel(b.roleId)))]
          const roleText =
            roles === undefined
              ? t('people.roles.unknown')
              : roles.length === 0
                ? bindingsPartial
                  ? t('people.roles.partial')
                  : t('people.roles.none')
                : roles.join(', ')
          const state = (
            <Badge
              variant={account.state === 'active' ? 'success' : 'default'}
              data-state={account.state}
            >
              {serviceStateLabel(account.state)}
            </Badge>
          )
          return (
            <TableRow key={account.id} data-service={account.id} className={ROW_LINK_ROW}>
              <TableCell>
                <RowLink href={`/access/service-accounts/${account.id}`}>
                  <UntrustedName
                    name={account.displayName ?? account.label}
                    label={t('access.service.name')}
                  />
                </RowLink>
                {/* A phone has no room for the columns: state and roles sit under the name. */}
                <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-foreground-light sm:hidden">
                  {state}
                  <span>{roleText}</span>
                </span>
              </TableCell>
              <TableCell className="hidden sm:table-cell">{state}</TableCell>
              <TableCell className="hidden text-sm text-foreground-light sm:table-cell" data-roles>
                {roleText}
              </TableCell>
              <TableCell className="hidden md:table-cell">
                {responsible === undefined ? (
                  <code className="font-mono text-xs">{account.responsibleIdentityId}</code>
                ) : (
                  <UntrustedName
                    name={identityName(responsible)}
                    label={t('access.service.responsible')}
                  />
                )}
              </TableCell>
              <TableCell className="hidden text-sm text-foreground-light md:table-cell">
                {t('access.services.credentials', {
                  keys: account.apiKeys.filter((key) => key.state === 'active').length,
                  grants: account.grants.filter((grant) => grant.state === 'active').length,
                })}
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
