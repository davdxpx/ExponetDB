import {
  Badge,
  Input,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  Admonition,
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
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { ProfileAvatar } from '../account/avatar.tsx'
import { Field, NativeSelect } from './fields.tsx'
import { InvitationLink, type RevealedInvitation } from './invitation-link.tsx'
import { InviteSheet } from './invite-form.tsx'
import { ACCESS_PAGE_LIMIT } from './keys.ts'
import { ListView } from './list-view.tsx'
import { NoMatch } from './no-match.tsx'
import { bindingsQuery, type IdentityStateFilter, identitiesQuery } from './people-keys.ts'
import {
  bindingsOf,
  type Identity,
  identityMatches,
  identityName,
  identityStateLabel,
  type RoleBinding,
  roleLabel,
} from './people-model.ts'
import type { PeopleSearch } from './people-search.ts'
import { StatusLines, useStatusLine } from './status.tsx'

const STATE_FILTERS: readonly IdentityStateFilter[] = [
  'all',
  'invited',
  'active',
  'disabled',
  'erased',
]

function isStateFilter(value: string): value is IdentityStateFilter {
  return (STATE_FILTERS as readonly string[]).includes(value)
}

function stateFilterLabel(filter: IdentityStateFilter): string {
  return filter === 'all' ? t('people.filter.state.all') : identityStateLabel(filter)
}

/**
 * `/access/people[?q=…&state=…]`: the people of the installation (identities of kind `human`;
 * service accounts have their own page) as a list whose rows lead to each person's page, where
 * their roles and lifecycle live. Reading needs `access.read`; every change needs
 * `access.manage`, and the server decides each again. "Invite person" in the header (and in the
 * empty list) opens the resource sheet; the one-time invitation link is held in this page's
 * state only and shown once above the list, with "Assign a role" leading to the person's page.
 *
 * The list can be limited to a state (the API's filter) and searched by name, address or ID (in
 * the page: the read is unchanged); both live in the URL, so a filtered list can be linked and
 * Back restores it. A filter that leaves nobody is "No match" with a way back, never the empty
 * state of a list that was read and holds nobody.
 */
export function PeoplePage({
  search = {},
  onSearch = () => undefined,
}: {
  readonly search?: PeopleSearch
  readonly onSearch?: (next: PeopleSearch) => void
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const navigate = useNavigate()
  const canManage = holdsForAll(me, 'access.manage')
  const line = useStatusLine()
  const searchId = useId()
  const stateId = useId()
  const [inviting, setInviting] = useState(false)
  const [revealed, setRevealed] = useState<RevealedInvitation | null>(null)
  // What the person types shows at once; the address follows it.
  const [text, setText] = useState(search.q ?? '')
  const state: IdentityStateFilter = search.state ?? 'all'
  const identities = useQuery(identitiesQuery(client, state))
  const bindings = useQuery(bindingsQuery(client))
  const readable = toReadable(identities, {
    missing: (page) =>
      page.nextCursor === null ? undefined : [t('people.more', { count: ACCESS_PAGE_LIMIT })],
  })
  const bindingValue = readableValue(toReadable(bindings))
  const filtering = text.trim() !== '' || state !== 'all'
  const update = (next: { q?: string; state?: IdentityStateFilter }): void => {
    const q = (next.q ?? text).trim()
    const s = next.state ?? state
    onSearch({ ...(q === '' ? {} : { q }), ...(s === 'all' ? {} : { state: s }) })
  }
  const reset = (): void => {
    setText('')
    onSearch({})
  }
  const invite = canManage ? (
    <CreateButton onClick={() => setInviting(true)}>{t('people.new')}</CreateButton>
  ) : undefined

  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('people.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('people.description')}</PageHeaderDescription>
          </PageHeaderSummary>
          {invite === undefined ? null : <PageHeaderAside>{invite}</PageHeaderAside>}
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer>
        <div className="flex flex-col gap-4 pt-6">
          {bindings.isError && bindingValue === undefined ? (
            <Admonition
              type="warning"
              title={t('people.bindings.failed.title')}
              description={t('people.bindings.failed.body', {
                reason: describeError(bindings.error),
              })}
            />
          ) : null}
          {bindingValue !== undefined && bindingValue.nextCursor !== null ? (
            <Admonition
              type="warning"
              title={t('people.bindings.partial.title')}
              description={t('people.bindings.partial.body', { count: ACCESS_PAGE_LIMIT })}
            />
          ) : null}
          {canManage ? null : (
            <p className="m-0 text-sm text-foreground-light">{t('access.manage.missing')}</p>
          )}
          <StatusLines line={line} />
          {revealed === null ? null : (
            <InvitationLink
              revealed={revealed}
              onHide={() => setRevealed(null)}
              onAssign={
                canManage
                  ? (invitation) => navigate(`/access/people/${invitation.identityId}`)
                  : undefined
              }
            />
          )}
        </div>
        <section aria-label={t('people.list')} className="flex flex-col gap-4 pt-8 pb-12">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field
              id={searchId}
              label={t('people.filter.text')}
              description={t('people.filter.text.hint')}
            >
              <Input
                id={searchId}
                type="search"
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
                aria-describedby={`${searchId}-description`}
                value={text}
                onChange={(event) => {
                  setText(event.target.value)
                  update({ q: event.target.value })
                }}
              />
            </Field>
            <Field id={stateId} label={t('people.filter.state')}>
              <NativeSelect
                id={stateId}
                value={state}
                options={STATE_FILTERS.map((value) => ({
                  value,
                  label: stateFilterLabel(value),
                }))}
                onChange={(event) => {
                  if (isStateFilter(event.target.value)) update({ state: event.target.value })
                }}
              />
            </Field>
          </div>
          <ListView
            readable={readable}
            error={identities.error}
            what={t('people.what')}
            permission="access.read"
            // A filter that leaves nobody is "No match" (below), not an empty list.
            isEmpty={(page) => !filtering && page.items.every((item) => item.kind !== 'human')}
            emptyTitle={t('people.empty.title')}
            emptyDescription={t('people.empty.body')}
            emptyAction={invite}
            onRetry={() => void identities.refetch()}
            busy={identities.isFetching}
          >
            {(page) => {
              const people = page.items.filter((identity) => identity.kind === 'human')
              const shown = people.filter((identity) => identityMatches(identity, text))
              if (shown.length === 0) {
                return people.length === 0 && !filtering ? null : <NoMatch onReset={reset} />
              }
              return (
                <>
                  {filtering ? (
                    <p className="text-sm text-foreground-light">
                      {t('people.filter.count', { shown: shown.length, total: people.length })}
                    </p>
                  ) : null}
                  <PeopleTable
                    people={shown}
                    bindings={bindingValue?.items}
                    bindingsPartial={bindingValue?.nextCursor != null}
                    you={me.identity.id}
                  />
                </>
              )
            }}
          </ListView>
        </section>
      </PageContainer>
      {inviting ? (
        <InviteSheet line={line} onRevealed={setRevealed} onClose={() => setInviting(false)} />
      ) : null}
    </>
  )
}

function PeopleTable({
  people,
  bindings,
  bindingsPartial,
  you,
}: {
  readonly people: readonly Identity[]
  /** Every active binding read, or undefined when the read failed or runs. */
  readonly bindings: readonly RoleBinding[] | undefined
  /** The binding read stopped at its bound: a person with none read may still hold a role. */
  readonly bindingsPartial: boolean
  readonly you: string
}): ReactNode {
  return (
    <Table id="people-list">
      <TableCaption className="sr-only">{t('people.list')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('people.column.name')}</TableHead>
          <TableHead scope="col" className="hidden md:table-cell">
            {t('people.column.email')}
          </TableHead>
          <TableHead scope="col" className="hidden sm:table-cell">
            {t('people.column.state')}
          </TableHead>
          <TableHead scope="col" className="hidden sm:table-cell">
            {t('people.column.roles')}
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {people.map((identity) => {
          const roles =
            bindings === undefined
              ? undefined
              : [...new Set(bindingsOf(identity.id, bindings).map((b) => roleLabel(b.roleId)))]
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
              variant={identity.state === 'active' ? 'success' : 'default'}
              data-state={identity.state}
            >
              {identityStateLabel(identity.state)}
            </Badge>
          )
          return (
            <TableRow key={identity.id} data-identity={identity.id} className={ROW_LINK_ROW}>
              <TableCell>
                <span className="flex min-w-0 items-center gap-3">
                  <ProfileAvatar avatar={identity.avatar} name={identityName(identity)} />
                  <RowLink href={`/access/people/${identity.id}`}>
                    <UntrustedName name={identityName(identity)} label={t('people.name')} />
                  </RowLink>
                  {identity.id === you ? <Badge variant="default">{t('people.you')}</Badge> : null}
                </span>
                {/* A phone has no room for the columns: state and roles sit under the name. */}
                <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-foreground-light sm:hidden">
                  {state}
                  <span>{roleText}</span>
                </span>
              </TableCell>
              <TableCell className="hidden text-sm text-foreground-light md:table-cell">
                {identity.email === null ? (
                  t('people.email.none')
                ) : (
                  <UntrustedName name={identity.email} mono label={t('people.email')} />
                )}
              </TableCell>
              <TableCell className="hidden sm:table-cell">{state}</TableCell>
              <TableCell className="hidden text-sm text-foreground-light sm:table-cell" data-roles>
                {roleText}
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
