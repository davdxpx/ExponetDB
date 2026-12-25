import { Badge, Button, Textarea } from '@exponetdb/ui'
import {
  ConfirmDialog,
  type KeyValueItem,
  KeyValueList,
  TierChip,
  TimestampInfo,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { Field, holds, NativeSelect } from '../access/fields.tsx'
import { ListView } from '../access/list-view.tsx'
import { ActionFailed, actionFailed, StatusLines, useStatusLine } from '../access/status.tsx'
import { grantStateLabel } from '../settings/break-glass-model.ts'
import { targetsQuery } from '../settings/keys.ts'
import { SettingsFrame } from '../settings/settings-frame.tsx'
import { ActivationDialog } from './activation-dialog.tsx'
import {
  breakGlassKeys,
  GRANT_PAGE_LIMIT,
  type GrantFilters,
  type GrantRecord,
  grantsQuery,
  myGrantsQuery,
  type ReviewFilter,
  type StateFilter,
} from './keys.ts'
import {
  grantPath,
  modeLabel,
  REVOKE_REASON_MAX,
  reviewStateText,
  riskLabel,
  usesOf,
  waitsUntil,
} from './model.ts'
import { Person } from './person.tsx'
import { ReleaseGrantButton } from './release.tsx'
import { RevokeGrantButton } from './revoke.tsx'
import type { BreakGlassSearch } from './search.ts'

/**
 * `/settings/break-glass` (break-glass.md §8.9 (1), (3)): where an
 * activation starts when it does not start from a denied plan or a target
 * page (the server's `activateUrl` lands here with `?target=…&plan=…` and
 * opens the dialog at once), the person's own grants with Revoke, and for
 * owners and admins every grant with filters (active, ended; review due,
 * overdue, open, done), Revoke, the emergency stop "Revoke all" and a link to
 * each grant's timeline and review. A reason is shown only here and on the
 * grant page, to the people who may read grants, and always as untrusted
 * text.
 */
export function BreakGlassGrantsPage({ search }: { readonly search: BreakGlassSearch }): ReactNode {
  const me = useMe()
  const navigate = useNavigate()
  const manager = holdsForAll(me, 'policy.manage')
  const canActivate = holds(me, 'breakglass.activate')
  const fromLink = search.target !== undefined || search.plan !== undefined
  const [dialog, setDialog] = useState(fromLink && canActivate)
  const [chosenTarget, setChosenTarget] = useState<string | undefined>(search.target)
  const filters: GrantFilters = {
    state: search.state ?? 'all',
    review: search.review ?? 'all',
  }
  const setFilters = (next: GrantFilters): void => {
    const query = new URLSearchParams()
    if (next.state !== 'all') query.set('state', next.state)
    if (next.review !== 'all') query.set('review', next.review)
    const text = query.toString()
    navigate(`/settings/break-glass${text === '' ? '' : `?${text}`}`)
  }
  const subject =
    search.plan !== undefined
      ? { plan: search.plan, target: search.target }
      : chosenTarget !== undefined
        ? { target: chosenTarget }
        : undefined
  return (
    <SettingsFrame
      title={t('breakGlass.list.title')}
      description={t('breakGlass.list.description')}
    >
      {canActivate ? (
        <StartActivation
          chosen={chosenTarget}
          onChoose={setChosenTarget}
          onStart={() => setDialog(true)}
        />
      ) : null}
      {subject === undefined ? null : (
        <ActivationDialog
          open={dialog}
          onOpenChange={(open) => {
            setDialog(open)
            // A deep link opens the dialog once; closing it leaves a plain page.
            if (!open && fromLink) navigate('/settings/break-glass')
          }}
          subject={subject}
          onOpenGrant={(grantId) => {
            const path = grantPath(grantId)
            if (path !== undefined) navigate(path)
          }}
        />
      )}
      {/* An owner or admin sees their own grants in the full list, with Revoke. */}
      {manager ? null : <MyGrants />}
      {manager ? <AllGrants filters={filters} onFilters={setFilters} /> : null}
    </SettingsFrame>
  )
}

function StartActivation({
  chosen,
  onChoose,
  onStart,
}: {
  readonly chosen: string | undefined
  readonly onChoose: (target: string | undefined) => void
  readonly onStart: () => void
}): ReactNode {
  const { client } = useApi()
  const id = useId()
  const targets = useQuery(targetsQuery(client))
  const items = targets.data?.items ?? []
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
      aria-labelledby={`${id}-title`}
      data-start-activation=""
    >
      <h2 id={`${id}-title`} className="m-0 text-sm font-medium text-foreground">
        {t('breakGlass.list.activate')}
      </h2>
      <p className="m-0 text-sm text-foreground-light">{t('breakGlass.list.activateHint')}</p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 max-w-sm flex-1">
          <Field id={`${id}-target`} label={t('breakGlass.list.chooseTarget')}>
            <NativeSelect
              id={`${id}-target`}
              value={chosen ?? ''}
              options={[
                { value: '', label: t('breakGlass.list.chooseTarget.none') },
                ...items.map((target) => ({ value: target.id, label: target.path })),
                // A target from a link that is not in the first page of the list stays chosen.
                ...(chosen !== undefined && !items.some((target) => target.id === chosen)
                  ? [{ value: chosen, label: chosen }]
                  : []),
              ]}
              onChange={(event) =>
                onChoose(event.target.value === '' ? undefined : event.target.value)
              }
            />
          </Field>
        </div>
        <Button type="button" variant="warning" disabled={chosen === undefined} onClick={onStart}>
          {t('breakGlass.panel.activate')}
        </Button>
      </div>
    </section>
  )
}

function MyGrants(): ReactNode {
  const { client } = useApi()
  const mine = useQuery(myGrantsQuery(client, 'all'))
  const readable = toReadable(mine)
  return (
    <section aria-label={t('breakGlass.list.mine')} className="flex flex-col gap-3">
      <h2 className="m-0 text-base font-medium text-foreground">{t('breakGlass.list.mine')}</h2>
      <ListView
        readable={readable}
        error={mine.error}
        what={t('breakGlass.list.mine.what')}
        permission="breakglass.activate"
        isEmpty={(page) => page.items.length === 0}
        emptyTitle={t('breakGlass.list.mine.empty')}
        emptyDescription={t('settings.breakGlass.empty.body')}
        onRetry={() => void mine.refetch()}
        busy={mine.isFetching}
      >
        {(page) => (
          <ul className="cards m-0 flex list-none flex-col gap-3 p-0" data-list="mine">
            {page.items.map((grant) => (
              <GrantCard key={grant.grantId} grant={grant} own />
            ))}
          </ul>
        )}
      </ListView>
    </section>
  )
}

const STATE_FILTERS: readonly StateFilter[] = ['all', 'active', 'ended']
const REVIEW_FILTERS: readonly ReviewFilter[] = ['all', 'due', 'overdue', 'open', 'done']

function stateFilterLabel(filter: StateFilter): string {
  return filter === 'all'
    ? t('breakGlass.list.filter.all')
    : filter === 'active'
      ? t('breakGlass.list.state.active')
      : t('breakGlass.list.state.ended')
}

function reviewFilterLabel(filter: ReviewFilter): string {
  switch (filter) {
    case 'all':
      return t('breakGlass.list.filter.all')
    case 'due':
      return t('breakGlass.list.review.due')
    case 'overdue':
      return t('breakGlass.list.review.overdue')
    case 'open':
      return t('breakGlass.list.review.open')
    case 'done':
      return t('breakGlass.list.review.done')
  }
}

function AllGrants({
  filters,
  onFilters,
}: {
  readonly filters: GrantFilters
  readonly onFilters: (filters: GrantFilters) => void
}): ReactNode {
  const { client } = useApi()
  const id = useId()
  const grants = useQuery(grantsQuery(client, filters))
  const readable = toReadable(grants, {
    missing: (page) =>
      page.nextCursor === null
        ? undefined
        : [t('settings.breakGlass.more', { count: GRANT_PAGE_LIMIT })],
  })
  return (
    <section aria-label={t('settings.breakGlass.list')} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 className="m-0 text-base font-medium text-foreground">
          {t('settings.breakGlass.list')}
        </h2>
        <RevokeAll />
      </div>
      <div className="flex flex-wrap gap-4">
        <div className="w-44">
          <Field id={`${id}-state`} label={t('breakGlass.list.filter.state')}>
            <NativeSelect
              id={`${id}-state`}
              value={filters.state}
              options={STATE_FILTERS.map((value) => ({ value, label: stateFilterLabel(value) }))}
              onChange={(event) => {
                const value = STATE_FILTERS.find((f) => f === event.target.value)
                if (value !== undefined) onFilters({ ...filters, state: value })
              }}
            />
          </Field>
        </div>
        <div className="w-44">
          <Field id={`${id}-review`} label={t('breakGlass.list.filter.review')}>
            <NativeSelect
              id={`${id}-review`}
              value={filters.review}
              options={REVIEW_FILTERS.map((value) => ({ value, label: reviewFilterLabel(value) }))}
              onChange={(event) => {
                const value = REVIEW_FILTERS.find((f) => f === event.target.value)
                if (value !== undefined) onFilters({ ...filters, review: value })
              }}
            />
          </Field>
        </div>
      </div>
      <ListView
        readable={readable}
        error={grants.error}
        what={t('settings.breakGlass.what')}
        permission="policy.manage"
        isEmpty={(page) => page.items.length === 0}
        emptyTitle={t('settings.breakGlass.empty.title')}
        emptyDescription={t('settings.breakGlass.empty.body')}
        onRetry={() => void grants.refetch()}
        busy={grants.isFetching}
      >
        {(page) => (
          <ul
            id="break-glass-list"
            className="cards m-0 flex list-none flex-col gap-3 p-0"
            data-list="all"
          >
            {page.items.map((grant) => (
              <GrantCard key={grant.grantId} grant={grant} own={false} />
            ))}
          </ul>
        )}
      </ListView>
    </section>
  )
}

function RevokeAll(): ReactNode {
  const { client } = useApi()
  const queryClient = useQueryClient()
  const line = useStatusLine()
  const id = useId()
  const [reason, setReason] = useState('')
  const [open, setOpen] = useState(false)
  return (
    <div className="flex flex-col items-end gap-1">
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setReason('')
        }}
        trigger={
          <Button type="button" variant="danger" size="tiny" data-revoke-all="">
            {t('breakGlass.list.revokeAll')}
          </Button>
        }
        title={t('breakGlass.list.revokeAll.title')}
        description={t('breakGlass.list.revokeAll.body')}
        actionLabel={t('breakGlass.list.revokeAll.action')}
        destructive
        onConfirm={async () => {
          if (reason.trim() === '') {
            throw new ActionFailed(
              'VALIDATION_FAILED',
              t('breakGlass.list.revokeAll.reasonMissing'),
            )
          }
          line.clear()
          try {
            const result = await client.operation('revokeAllBreakGlassGrants', {
              body: { reason },
              idempotencyKey: crypto.randomUUID(),
            })
            line.say(
              t('breakGlass.list.revokeAll.done', {
                n: result.revoked.length,
                plans: result.plansInvalidated,
                operations: result.operationsStopped,
              }),
            )
          } catch (failure) {
            throw actionFailed(failure)
          } finally {
            void queryClient.invalidateQueries({ queryKey: breakGlassKeys.all })
          }
        }}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-reason`} className="text-sm">
            {t('breakGlass.list.revokeAll.reason')}
          </label>
          <Textarea
            id={`${id}-reason`}
            rows={2}
            value={reason}
            maxLength={REVOKE_REASON_MAX}
            onChange={(event) => setReason(event.target.value)}
          />
          {reason.trim() === '' ? (
            <p className="m-0 text-xs text-foreground-lighter">
              {t('breakGlass.list.revokeAll.reasonMissing')}
            </p>
          ) : null}
        </div>
      </ConfirmDialog>
      <StatusLines line={line} />
    </div>
  )
}

export function grantFacts(grant: GrantRecord, viewer?: string): KeyValueItem[] {
  const activation = grant.activation ?? null
  const revocation = grant.revocation ?? null
  const window = grant.objectionWindow ?? null
  return [
    {
      id: 'grant',
      label: t('settings.breakGlass.grant'),
      value: <code className="font-mono text-xs">{grant.grantId}</code>,
    },
    {
      id: 'activated-by',
      label: t('settings.breakGlass.activatedBy'),
      value: <Person person={grant.activatedBy} viewer={viewer} />,
    },
    {
      id: 'time-box',
      label: t('settings.breakGlass.timeBox'),
      value: (
        <span className="inline-flex flex-wrap items-baseline gap-x-2">
          <TimestampInfo timestamp={grant.createdAt} />
          <span aria-hidden="true">–</span>
          <span className="sr-only">{t('settings.breakGlass.until')}</span>
          <TimestampInfo timestamp={grant.expiresAt} />
        </span>
      ),
    },
    ...(window === null
      ? []
      : [
          {
            id: 'objection-window',
            label: t('breakGlass.window'),
            value: (
              <span className="inline-flex flex-wrap items-baseline gap-x-2">
                {window.release !== null
                  ? t('breakGlass.window.released')
                  : window.waiting
                    ? t('breakGlass.window.waiting')
                    : t('breakGlass.window.until')}
                {window.release === null ? null : (
                  <Person person={window.release.releasedBy} viewer={viewer} />
                )}
                <TimestampInfo timestamp={window.release?.releasedAt ?? window.opensAt} />
              </span>
            ),
          },
        ]),
    { id: 'uses', label: t('settings.breakGlass.usesLabel'), value: usesOf(grant) },
    {
      id: 'rules',
      label: t('settings.breakGlass.rules'),
      value: <span className="font-mono text-xs">{grant.rules.join(', ')}</span>,
    },
    ...(activation === null
      ? []
      : [
          {
            id: 'risk',
            label: t('breakGlass.risk'),
            value: riskLabel(activation.riskTier) ?? activation.riskTier,
          },
          {
            id: 'mode',
            label: t('breakGlass.mode'),
            value: modeLabel(activation.notificationMode),
          },
          {
            id: 'incident',
            label: t('breakGlass.incident'),
            value:
              activation.incidentRef === null ? (
                t('breakGlass.incident.none')
              ) : (
                <UntrustedName
                  name={activation.incidentRef}
                  mono
                  label={t('breakGlass.incident')}
                />
              ),
          },
          {
            id: 'client',
            label: t('breakGlass.client'),
            value:
              activation.clientKind === 'cli'
                ? t('breakGlass.client.cli')
                : t('breakGlass.client.web'),
          },
        ]),
    { id: 'review-state', label: t('breakGlass.reviewState'), value: reviewStateText(grant) },
    ...(revocation === null
      ? []
      : [
          {
            id: 'revocation',
            label: t('breakGlass.revocation'),
            value: (
              <span className="inline-flex flex-wrap items-baseline gap-x-2">
                {t('breakGlass.revocation.by', {
                  kind: t(`breakGlass.revocation.kind.${revocation.kind}`),
                  cause: t(`breakGlass.revocation.cause.${revocation.cause}`),
                })}
                {revocation.revokedBy === null ? null : (
                  <Person person={revocation.revokedBy} viewer={viewer} />
                )}
                <TimestampInfo timestamp={revocation.recordedAt} />
              </span>
            ),
          },
          ...(revocation.reason === null
            ? []
            : [
                {
                  id: 'revocation-reason',
                  label: t('breakGlass.revocation.reason'),
                  value: (
                    <UntrustedText
                      text={revocation.reason}
                      maxLines={6}
                      label={t('breakGlass.revocation.reason')}
                    />
                  ),
                },
              ]),
        ]),
    {
      id: 'reason',
      label: t('settings.breakGlass.reason'),
      value: (
        <UntrustedText text={grant.reason} maxLines={12} label={t('settings.breakGlass.reason')} />
      ),
    },
  ]
}

/** The grant's state; an active grant in its objection window says that it waits. */
export function GrantStateBadge({ grant }: { readonly grant: GrantRecord }): ReactNode {
  const waiting = waitsUntil(grant) !== undefined
  return (
    <Badge
      variant={grant.state === 'active' ? 'warning' : 'default'}
      data-state={grant.state}
      data-waiting={waiting || undefined}
    >
      {waiting ? t('breakGlass.window.badge') : grantStateLabel(grant.state)}
    </Badge>
  )
}

/**
 * What the viewer can do with a grant that has not ended: revoke it, and while someone else's
 * grant waits for its objection window, object to it (the same revocation) or, as an owner,
 * release it. The server decides who may release.
 */
export function GrantActions({
  grant,
  own,
}: {
  readonly grant: GrantRecord
  /** Revoke through the person's own route (someone who holds no `policy.manage`). */
  readonly own: boolean
}): ReactNode {
  const me = useMe()
  if (grant.state !== 'active') return null
  const others = grant.activatedBy.identityId !== me.identity.id
  const waiting = others && waitsUntil(grant) !== undefined
  return (
    <>
      {waiting && holds(me, 'breakglass.activate') ? (
        <ReleaseGrantButton grantId={grant.grantId} target={grant.target.path} />
      ) : null}
      <RevokeGrantButton
        grantId={grant.grantId}
        target={grant.target.path}
        own={own}
        objection={waiting}
      />
    </>
  )
}

function GrantCard({
  grant,
  own,
}: {
  readonly grant: GrantRecord
  readonly own: boolean
}): ReactNode {
  const Link = useLinkComponent()
  const me = useMe()
  const path = grantPath(grant.grantId)
  const overdue = grant.reviewState === 'overdue'
  return (
    <li
      className={`card state-${grant.state} flex flex-col gap-4 rounded-lg border border-default bg-surface-100 p-5`}
      data-grant={grant.grantId}
      data-review={grant.review === null ? 'open' : 'done'}
      data-review-state={grant.reviewState}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3 className="m-0 flex min-w-0 flex-wrap items-center gap-2 text-base font-medium text-foreground">
          <UntrustedName name={grant.target.path} mono label={t('settings.breakGlass.target')} />
          <TierChip tier={grant.target.tier} />
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <GrantStateBadge grant={grant} />
          <Badge variant={grant.review !== null ? 'success' : overdue ? 'destructive' : 'warning'}>
            {grant.review !== null
              ? t('settings.breakGlass.review.badgeDone')
              : overdue
                ? t('breakGlass.list.review.overdue')
                : t('settings.breakGlass.review.open')}
          </Badge>
          {grant.independentReviewRequired === true ? (
            <Badge variant="default">{t('breakGlass.independent')}</Badge>
          ) : null}
        </div>
      </div>
      <KeyValueList items={grantFacts(grant, me.identity.id)} />
      <div className="flex flex-wrap items-center gap-3">
        {path === undefined || own ? null : (
          <Link href={path} className="text-sm underline underline-offset-2 focus-ring">
            {t('breakGlass.list.details')}
          </Link>
        )}
        <GrantActions grant={grant} own={own} />
      </div>
    </li>
  )
}
