import { Badge, Button, Input } from '@exponetdb/ui'
import {
  ConfirmDialog,
  type KeyValueItem,
  KeyValueList,
  PageContainer,
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  TierChip,
  TimestampInfo,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { infiniteQueryOptions, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import type { ApiClient } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { ApiError } from '../../lib/api/errors.ts'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { LoadMore } from '../target-ops/paged.tsx'
import {
  type BindingTerms,
  BindingTermsFields,
  incidentProblem,
  NO_TERMS,
  termsBody,
} from './binding-terms.tsx'
import { Field, NativeSelect } from './fields.tsx'
import { ACCESS_PAGE_LIMIT } from './keys.ts'
import { ListView } from './list-view.tsx'
import { roleLabel } from './people-model.ts'
import {
  approvalAbove,
  type Part,
  type Place,
  partsOf,
  placesOf,
  ROLES_TO_GIVE,
  type ScopeRole,
} from './project-roles-model.ts'
import {
  environmentChoicesQuery,
  productChoicesQuery,
  projectChoicesQuery,
  targetChoicesQuery,
} from './scope-reads.ts'
import { actionFailed, StatusLines, useStatusLine } from './status.tsx'

/** The live roles that reach one product or project, page by page. */
export function scopeRolesQuery(client: ApiClient, place: Place) {
  return infiniteQueryOptions({
    queryKey: ['access', 'project-roles', place.id] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) => {
      const query = {
        limit: ACCESS_PAGE_LIMIT,
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      }
      return place.kind === 'product'
        ? client.operation('listProductRoles', { params: { productId: place.id }, query, signal })
        : client.operation('listProjectRoles', { params: { projectId: place.id }, query, signal })
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  })
}

/**
 * `/access/project-roles` (authorization.md §3.4): for whoever manages access, in the installation
 * or in one product or project only. It lists every live role that reaches the chosen one, and
 * gives or takes away a role there. Both make a plan; before it is made the page says when
 * somebody above has to approve.
 */
export function ProjectRolesPage({
  scope,
  onScope,
}: {
  readonly scope: string | undefined
  readonly onScope: (scope: string) => void
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const id = useId()
  const products = useQuery(productChoicesQuery(client))
  const projects = useQuery(projectChoicesQuery(client))
  const failed = products.error ?? projects.error
  const loading = products.data === undefined || projects.data === undefined
  const places = loading ? [] : placesOf(me, products.data.items, projects.data.items)
  // A link to a place that is not theirs opens no other one: a role would be given in the wrong place.
  const place = scope === undefined ? places[0] : places.find((p) => p.id === scope)
  const cut = !loading && (products.data.nextCursor ?? projects.data.nextCursor) !== null
  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('projectRoles.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('projectRoles.description')}</PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer className="flex flex-col gap-8 pt-6 pb-12">
        {failed !== null && loading ? (
          <p role="alert" className="m-0 text-sm text-foreground-light">
            {t('projectRoles.where.failed', { reason: describeError(failed) })}
          </p>
        ) : loading ? null : places.length === 0 ? (
          <div className="flex flex-col gap-1">
            <h2 className="m-0 text-base font-medium text-foreground">
              {t('projectRoles.where.none')}
            </h2>
            <p className="m-0 text-sm text-foreground-light">{t('projectRoles.where.none.body')}</p>
          </div>
        ) : (
          <>
            <div className="max-w-md">
              <Field id={`${id}-place`} label={t('projectRoles.where')}>
                <NativeSelect
                  id={`${id}-place`}
                  value={place?.id ?? ''}
                  options={[
                    ...(place === undefined
                      ? [{ value: '', label: t('projectRoles.where.choose') }]
                      : []),
                    ...places.map((p) => ({
                      value: p.id,
                      label:
                        p.kind === 'product'
                          ? t('projectRoles.where.product', { name: p.name })
                          : p.name,
                    })),
                  ]}
                  onChange={(event) => onScope(event.target.value)}
                />
              </Field>
              {cut ? (
                <p className="m-0 mt-1.5 text-xs text-foreground-lighter">
                  {t('projectRoles.where.cut', { count: ACCESS_PAGE_LIMIT })}
                </p>
              ) : null}
            </div>
            {place === undefined ? (
              <div role="status" className="flex flex-col gap-1">
                <h2 className="m-0 text-base font-medium text-foreground">
                  {t('projectRoles.where.gone')}
                </h2>
                <p className="m-0 text-sm text-foreground-light">
                  {t('projectRoles.where.gone.body')}
                </p>
              </div>
            ) : (
              <>
                <RolesOf key={place.id} place={place} />
                <GiveRole key={`${place.id}-give`} place={place} />
              </>
            )}
          </>
        )}
      </PageContainer>
    </>
  )
}

function RolesOf({ place }: { readonly place: Place }): ReactNode {
  const { client } = useApi()
  const roles = useInfiniteQuery(scopeRolesQuery(client, place))
  const pages = roles.data?.pages
  const readable = toReadable(
    {
      data:
        pages === undefined
          ? undefined
          : {
              items: pages.flatMap((page) => page.items),
              nextCursor: pages.at(-1)?.nextCursor ?? null,
            },
      error: roles.error,
      isError: roles.isError,
      dataUpdatedAt: roles.dataUpdatedAt,
    },
    {
      missing: (value) =>
        value.nextCursor === null
          ? undefined
          : [t('projectRoles.list.more', { count: value.items.length })],
    },
  )
  const heading = useId()
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-3">
      <h2 id={heading} className="m-0 text-base font-medium text-foreground">
        {t('projectRoles.list', { name: place.name })}
      </h2>
      <ListView
        readable={readable}
        error={roles.error}
        what={t('projectRoles.list.what')}
        permission="access.manage"
        isEmpty={(value) => value.items.length === 0}
        emptyTitle={t('projectRoles.list.empty')}
        emptyDescription={t('projectRoles.list.empty.body')}
        onRetry={() => void roles.refetch()}
        busy={roles.isFetching && !roles.isFetchingNextPage}
      >
        {(value) => (
          <div className="flex flex-col gap-3">
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {value.items.map((role) => (
                <RoleCard key={role.bindingId} role={role} />
              ))}
            </ul>
            <LoadMore
              more={value.nextCursor !== null}
              loading={roles.isFetchingNextPage}
              onLoad={() => void roles.fetchNextPage()}
              label={t('access.review.loadMore')}
            />
          </div>
        )}
      </ListView>
    </section>
  )
}

const KEEP = {
  own: 'projectRoles.keep.own',
  owner: 'projectRoles.keep.owner',
  above: 'projectRoles.keep.above',
  service_account: 'projectRoles.keep.service_account',
  beyond_own_role: 'projectRoles.keep.beyond_own_role',
} as const

function RoleCard({ role }: { readonly role: ScopeRole }): ReactNode {
  const { identity, givenBy } = role
  const facts: KeyValueItem[] = [
    {
      id: 'where',
      label: t('projectRoles.role.where'),
      value:
        role.scopeName === null ? (
          t('projectRoles.role.everywhere')
        ) : (
          <UntrustedName name={role.scopeName} mono label={t('projectRoles.role.where')} />
        ),
    },
    {
      id: 'until',
      label: t('projectRoles.role.until'),
      value:
        role.expiresAt === null ? (
          t('projectRoles.role.until.never')
        ) : (
          <TimestampInfo timestamp={role.expiresAt} />
        ),
    },
    {
      id: 'given-by',
      label: t('projectRoles.role.givenBy'),
      value:
        givenBy === null ? (
          t('projectRoles.role.givenBy.setup')
        ) : (
          <span className="inline-flex flex-wrap items-baseline gap-x-2">
            <UntrustedName
              name={givenBy.displayName ?? givenBy.label}
              label={t('projectRoles.role.givenBy')}
            />
            {givenBy.stillManages ? null : (
              <span className="text-xs text-foreground-lighter">
                {t('projectRoles.role.givenBy.gone')}
              </span>
            )}
          </span>
        ),
    },
  ]
  return (
    <li
      className="card flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
      data-binding={role.bindingId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <UntrustedName
            name={identity.displayName ?? identity.label}
            label={t('projectRoles.role.name')}
          />
          <span className="text-sm font-medium text-foreground">{roleLabel(role.roleId)}</span>
          {role.givenAbove ? <Badge>{t('projectRoles.role.above')}</Badge> : null}
          {identity.kind === 'service' ? <Badge>{t('projectRoles.role.service')}</Badge> : null}
          {identity.state === 'disabled' ? (
            <Badge variant="warning">{t('projectRoles.role.disabled')}</Badge>
          ) : null}
        </span>
        {role.cannotRemove === null ? <RemoveRole role={role} /> : null}
      </div>
      <KeyValueList items={facts} layout="stacked" className="sm:grid sm:grid-cols-3 sm:gap-4" />
      {role.cannotRemove === null ? null : (
        <p className="m-0 text-xs text-foreground-lighter">{t(KEEP[role.cannotRemove])}</p>
      )}
    </li>
  )
}

function RemoveRole({ role }: { readonly role: ScopeRole }): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const words = {
    role: roleLabel(role.roleId),
    scope: role.scopeName ?? t('projectRoles.role.everywhere'),
    who: role.identity.displayName ?? role.identity.label,
  }
  return (
    <ConfirmDialog
      trigger={
        <Button
          type="button"
          variant="outline"
          size="tiny"
          aria-label={t('projectRoles.remove', words)}
        >
          {t('people.binding.remove')}
        </Button>
      }
      title={t('people.binding.remove.title')}
      description={`${t('people.binding.remove.whatWho', words)} ${t('people.binding.remove.body')}`}
      actionLabel={t('people.binding.remove.action')}
      onConfirm={async () => {
        try {
          await createPlan(() =>
            client.operation('planRoleBindingRemoval', { params: { bindingId: role.bindingId } }),
          )
        } catch (error) {
          throw actionFailed(error)
        }
      }}
    />
  )
}

function partLabel(part: Part): string {
  const { name } = part
  switch (part.scope.kind) {
    case 'product':
      return t('projectRoles.give.covers.product', { name })
    case 'project':
      return t('projectRoles.give.covers.project', { name })
    case 'environment':
      return t('projectRoles.give.covers.environment', { name })
    case 'target':
      return t('projectRoles.give.covers.target', { name })
  }
}

const ABOUT = {
  viewer: 'projectRoles.about.viewer',
  developer: 'projectRoles.about.developer',
  operator: 'projectRoles.about.operator',
  admin: 'projectRoles.about.admin',
  auditor: 'projectRoles.about.auditor',
} as const

function GiveRole({ place }: { readonly place: Place }): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const createPlan = usePlanAction()
  const line = useStatusLine()
  const id = useId()
  const environments = useQuery({
    ...environmentChoicesQuery(client, place.productId),
    enabled: place.kind === 'product',
  })
  const targets = useQuery(targetChoicesQuery(client))
  const [email, setEmail] = useState('')
  const [emailError, setEmailError] = useState<string | undefined>()
  const [partId, setPartId] = useState(place.id)
  const [role, setRole] = useState<(typeof ROLES_TO_GIVE)[number]>('viewer')
  const [terms, setTerms] = useState<BindingTerms>(NO_TERMS)
  const [termsError, setTermsError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const parts = partsOf(place, environments.data?.items ?? [], targets.data?.items ?? [])
  const part = parts.find((p) => p.id === partId) ?? parts[0]
  if (part === undefined) return null
  const unread = targets.error ?? (place.kind === 'product' ? environments.error : null)
  const cut = (targets.data?.nextCursor ?? null) !== null

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const address = email.trim()
    const missing = address === '' ? t('projectRoles.give.email.missing') : undefined
    const problem = incidentProblem(terms, role, part.scope.kind)
    setEmailError(missing)
    setTermsError(problem)
    if (missing !== undefined || problem !== undefined || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    line.clear()
    try {
      await createPlan(() =>
        client.operation('planRoleBinding', {
          body: { email: address, roleId: role, scope: part.scope, ...termsBody(terms) },
        }),
      )
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'NOT_FOUND') {
        setEmailError(t('projectRoles.give.notFound'))
      } else {
        line.fail(failure)
      }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <section
      aria-labelledby={`${id}-give`}
      className="flex flex-col gap-4 rounded-lg border border-default bg-surface-100 p-4"
    >
      <h2 id={`${id}-give`} className="m-0 text-base font-medium text-foreground">
        {t('projectRoles.give')}
      </h2>
      <form
        className="flex flex-col gap-4"
        noValidate
        onSubmit={submit}
        aria-labelledby={`${id}-give`}
      >
        <Field
          id={`${id}-email`}
          label={t('projectRoles.give.email')}
          description={t('projectRoles.give.email.hint')}
          error={emailError}
        >
          <Input
            id={`${id}-email`}
            type="email"
            autoComplete="off"
            spellCheck={false}
            maxLength={254}
            value={email}
            aria-invalid={emailError !== undefined}
            aria-describedby={`${id}-email-description`}
            onChange={(event) => {
              setEmail(event.target.value)
              setEmailError(undefined)
            }}
          />
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <Field id={`${id}-part`} label={t('projectRoles.give.covers')}>
              <NativeSelect
                id={`${id}-part`}
                value={part.id}
                options={parts.map((p) => ({ value: p.id, label: partLabel(p) }))}
                onChange={(event) => setPartId(event.target.value)}
              />
            </Field>
            {part.tier === null ? null : (
              <span>
                <TierChip tier={part.tier} />
              </span>
            )}
            {unread === null ? null : (
              <p role="status" className="m-0 text-xs text-foreground-lighter">
                {t('projectRoles.give.covers.failed', { reason: describeError(unread) })}
              </p>
            )}
            {cut ? (
              <p className="m-0 text-xs text-foreground-lighter">
                {t('projectRoles.give.covers.cut', { count: ACCESS_PAGE_LIMIT })}
              </p>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Field id={`${id}-role`} label={t('people.binding.role')}>
              <NativeSelect
                id={`${id}-role`}
                value={role}
                aria-describedby={`${id}-role-for`}
                options={ROLES_TO_GIVE.map((value) => ({ value, label: roleLabel(value) }))}
                onChange={(event) => {
                  const next = ROLES_TO_GIVE.find((r) => r === event.target.value)
                  if (next !== undefined) setRole(next)
                }}
              />
            </Field>
            <p id={`${id}-role-for`} className="m-0 text-xs text-foreground-lighter">
              {t(ABOUT[role])}
            </p>
          </div>
        </div>
        {approvalAbove(me, role, part) ? (
          <p
            role="status"
            className="m-0 rounded-md border border-strong bg-surface-200 p-3 text-sm text-foreground"
            data-slot="approval-above"
          >
            {t('projectRoles.give.above')}
          </p>
        ) : null}
        <BindingTermsFields
          idBase={id}
          role={role}
          terms={terms}
          problem={termsError}
          onChange={(next) => {
            setTerms(next)
            setTermsError(undefined)
          }}
        />
        {termsError === undefined ||
        termsError === t('access.terms.incident.reason.missing') ? null : (
          <p role="alert" className="m-0 text-xs text-destructive">
            {termsError}
          </p>
        )}
        <div>
          <Button type="submit" variant="default" size="small" loading={busy}>
            {t('projectRoles.give.submit')}
          </Button>
        </div>
      </form>
      <StatusLines line={line} />
    </section>
  )
}
