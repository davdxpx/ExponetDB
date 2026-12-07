import { Check, CircleHelp, X } from '@exponetdb/icons'
import { Badge, Button, Textarea } from '@exponetdb/ui'
import {
  ConfirmDialog,
  KeyValueList,
  PageContainer,
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ReadableView,
  TierChip,
  TimestampInfo,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { NotFoundPage } from '../../shell/not-found.tsx'
import { useAccessAction } from '../access/actions.ts'
import { Field } from '../access/fields.tsx'
import { actionFailed, StatusLines, useStatusLine } from '../access/status.tsx'
import { operationPath } from '../changes/model.ts'
import { planPath } from '../plans/plan-model.ts'
import {
  grantStateLabel,
  noteProblem,
  noteProblemText,
  REVIEW_NOTE_MAX,
} from '../settings/break-glass-model.ts'
import { grantFacts } from './grants-page.tsx'
import { breakGlassKeys, type GrantDetail, grantQuery } from './keys.ts'
import { type CheckItem, GRANT_ID_PATTERN, independenceOf, reviewChecklist } from './model.ts'
import { Person } from './person.tsx'
import { RevokeGrantButton } from './revoke.tsx'

/**
 * `/settings/break-glass/<bgl_…>` (break-glass.md §8.9 (3), (4); owners and
 * admins, `breakglass.read`): the grant's facts with its reason as untrusted
 * text, Revoke while it is active, the timeline (activation, plans made
 * under it, uses with their operations and outcomes, notifications,
 * deliveries, acknowledgements, revocation, expiry, review), and the
 * post-incident review: a checklist built from the record, the independence
 * indicator (the activator cannot review a grant that needs an independent
 * review), and the permanent note with a confirmation and a fresh proof.
 */
export function GrantDetailPage({ grantId }: { readonly grantId: string }): ReactNode {
  if (!GRANT_ID_PATTERN.test(grantId)) return <NotFoundPage />
  return <ValidGrantDetail grantId={grantId} />
}

function ValidGrantDetail({ grantId }: { readonly grantId: string }): ReactNode {
  const { client } = useApi()
  const Link = useLinkComponent()
  const read = useQuery(grantQuery(client, grantId))
  const readable = toReadable(read)
  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('breakGlass.detail.what')}</PageHeaderTitle>
            <PageHeaderDescription>
              <code className="font-mono text-xs">{grantId}</code>
            </PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer className="flex flex-col gap-6 pt-6 pb-12">
        <div>
          <Link
            href="/settings/break-glass"
            className="text-sm underline underline-offset-2 focus-ring"
          >
            {t('breakGlass.detail.back')}
          </Link>
        </div>
        <ReadableView
          readable={readable}
          what={t('breakGlass.detail.what')}
          onRetry={() => void read.refetch()}
          onRefresh={() => void read.refetch()}
          busy={read.isFetching}
          headingLevel={2}
          ready={(detail) => <Detail detail={detail} />}
        />
      </PageContainer>
    </>
  )
}

function Detail({ detail }: { readonly detail: GrantDetail }): ReactNode {
  const { grant } = detail
  const me = useMe()
  return (
    <div className="flex flex-col gap-6" data-grant-detail={grant.grantId}>
      <section className="flex flex-col gap-4 rounded-lg border border-default bg-surface-100 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="m-0 flex min-w-0 flex-wrap items-center gap-2 text-base font-medium text-foreground">
            <UntrustedName name={grant.target.path} mono label={t('settings.breakGlass.target')} />
            <TierChip tier={grant.target.tier} />
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={grant.state === 'active' ? 'warning' : 'default'}
              data-state={grant.state}
            >
              {grantStateLabel(grant.state)}
            </Badge>
            {grant.state === 'active' ? (
              <RevokeGrantButton grantId={grant.grantId} target={grant.target.path} own={false} />
            ) : null}
          </div>
        </div>
        <KeyValueList items={grantFacts(grant, me.identity.id)} />
        {detail.siblings.length === 0 ? null : (
          <p className="m-0 text-sm">
            {t('breakGlass.detail.siblings')}:{' '}
            {detail.siblings.map((sibling) => (
              <code key={sibling} className="mr-2 font-mono text-xs">
                {sibling}
              </code>
            ))}
          </p>
        )}
      </section>
      <ReviewSection detail={detail} />
      <UsesSection detail={detail} />
      <Timeline detail={detail} />
    </div>
  )
}

function UsesSection({ detail }: { readonly detail: GrantDetail }): ReactNode {
  const Link = useLinkComponent()
  const id = useId()
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="m-0 text-base font-medium text-foreground">
        {t('breakGlass.detail.uses')}
      </h2>
      {detail.uses.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">{t('breakGlass.detail.uses.empty')}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {detail.uses.map((use) => {
            const op = operationPath(use.operationId)
            return (
              <li
                key={use.useNo}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm"
                data-use={use.useNo}
              >
                <span className="font-medium">{t('breakGlass.detail.use', { n: use.useNo })}</span>
                <TimestampInfo timestamp={use.usedAt} />
                {op === undefined ? (
                  <code className="font-mono text-xs">{use.operationId}</code>
                ) : (
                  <Link
                    href={op}
                    className="font-mono text-xs underline underline-offset-2 focus-ring"
                  >
                    {use.operationId}
                  </Link>
                )}
                <span data-outcome={use.operation.state}>
                  {use.operation.state} ·{' '}
                  {t('breakGlass.detail.outcome', {
                    apply: use.operation.applyOutcome,
                    verification: use.operation.verificationOutcome,
                  })}
                  {use.operation.errorCode === null ? '' : ` · ${use.operation.errorCode}`}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      <h3 className="m-0 text-sm font-medium text-foreground">{t('breakGlass.detail.plans')}</h3>
      {detail.plans.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">{t('breakGlass.detail.plans.empty')}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {detail.plans.map((plan) => {
            const href = planPath(plan.planId)
            return (
              <li key={plan.planId} className="flex flex-wrap items-baseline gap-x-3">
                {href === undefined ? (
                  <code className="font-mono text-xs">{plan.planId}</code>
                ) : (
                  <Link
                    href={href}
                    className="font-mono text-xs underline underline-offset-2 focus-ring"
                  >
                    {plan.planId}
                  </Link>
                )}
                <span className="text-foreground-light">
                  {plan.kind} · {plan.state}
                </span>
                <TimestampInfo timestamp={plan.createdAt} />
              </li>
            )
          })}
        </ul>
      )}
      <h3 className="m-0 text-sm font-medium text-foreground">
        {t('breakGlass.detail.deliveries')}
      </h3>
      {detail.deliveries.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">
          {t('breakGlass.detail.deliveries.empty')}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {detail.deliveries.map((d) => (
            <li key={d.deliveryId} data-delivery={d.status}>
              {t('breakGlass.detail.delivery', {
                event: d.event,
                channel: d.channelId,
                status: d.status,
                n: d.attempts,
              })}
              {d.lastErrorCode === null ? '' : ` (${d.lastErrorCode})`}
            </li>
          ))}
        </ul>
      )}
      <h3 className="m-0 text-sm font-medium text-foreground">
        {t('breakGlass.detail.acknowledgements')}
      </h3>
      {detail.acknowledgements.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">
          {t('breakGlass.detail.acknowledgements.empty')}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {detail.acknowledgements.map((a) => (
            <li
              key={`${a.identityId}-${a.acknowledgedAt}`}
              className="flex flex-wrap items-baseline gap-x-2"
            >
              <Person person={a} />
              <TimestampInfo timestamp={a.acknowledgedAt} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Timeline({ detail }: { readonly detail: GrantDetail }): ReactNode {
  const id = useId()
  const entries = [...detail.timeline].sort((a, b) => a.at.localeCompare(b.at))
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="m-0 text-base font-medium text-foreground">
        {t('breakGlass.detail.timeline')}
      </h2>
      {entries.length === 0 ? (
        <p className="m-0 text-sm text-foreground-light">{t('breakGlass.detail.timeline.empty')}</p>
      ) : (
        <ol
          className="m-0 flex list-none flex-col gap-0 border-l border-default p-0 pl-4"
          data-timeline=""
        >
          {entries.map((entry, index) => (
            <li
              // Entries have no id; the order is the server's time order.
              // biome-ignore lint/suspicious/noArrayIndexKey: stable order of one read
              key={`${entry.at}-${entry.kind}-${index}`}
              data-kind={entry.kind}
              className="flex flex-col gap-0.5 py-2 text-sm"
            >
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium">{t(`breakGlass.timeline.${entry.kind}`)}</span>
                <TimestampInfo timestamp={entry.at} />
              </span>
              <span className="text-xs text-foreground-light">
                {entry.actor === null ? (
                  t('breakGlass.detail.system')
                ) : (
                  <Person person={entry.actor} />
                )}
                {entry.planId === null ? '' : ` · ${t('breakGlass.detail.plan')} ${entry.planId}`}
                {entry.operationId === null
                  ? ''
                  : ` · ${t('breakGlass.detail.operation')} ${entry.operationId}`}
                {Object.entries(entry.detail).length === 0
                  ? ''
                  : ` · ${Object.entries(entry.detail)
                      .map(([key, value]) => `${key}: ${String(value)}`)
                      .join(', ')}`}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

function CheckIcon({ ok }: { readonly ok: boolean | null }): ReactNode {
  if (ok === true)
    return <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success-600" />
  if (ok === false)
    return <X aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
  return (
    <CircleHelp aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground-lighter" />
  )
}

function Checklist({ items }: { readonly items: readonly CheckItem[] }): ReactNode {
  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-checklist="">
      {items.map((item) => (
        <li
          key={item.id}
          className="flex gap-2 text-sm"
          data-check={item.id}
          data-ok={String(item.ok)}
        >
          <CheckIcon ok={item.ok} />
          <span>{item.text}</span>
        </li>
      ))}
    </ul>
  )
}

function ReviewSection({ detail }: { readonly detail: GrantDetail }): ReactNode {
  const me = useMe()
  const id = useId()
  const { grant } = detail
  const items = reviewChecklist(detail)
  const independence = independenceOf(grant, me.identity.id)
  const blocked =
    grant.state === 'active' ||
    items.some((item) => item.id === 'running' && item.ok === false) ||
    independence === 'you-activated'
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-4 rounded-lg border border-default p-5"
      data-review-section=""
      data-independence={independence}
    >
      <h2 id={id} className="m-0 text-base font-medium text-foreground">
        {t('breakGlass.review.title')}
      </h2>
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-sm font-medium text-foreground">
          {t('breakGlass.review.checklist')}
        </h3>
        <Checklist items={items} />
      </div>
      <p className="m-0 text-sm" data-independence-text="">
        {grant.independentReviewRequired === true
          ? `${t('breakGlass.review.independent.required')} `
          : ''}
        {independence === 'you-activated'
          ? t('breakGlass.review.independent.you')
          : independence === 'independent'
            ? t('breakGlass.review.independent.ok')
            : t('breakGlass.review.independent.self')}
      </p>
      {grant.review === null ? (
        <ReviewForm grantId={grant.grantId} blocked={blocked} active={grant.state === 'active'} />
      ) : (
        <div className="flex flex-col gap-2">
          <p className="m-0 flex flex-wrap items-baseline gap-x-2 text-sm text-foreground-light">
            {t('settings.breakGlass.review.by')}{' '}
            <Person person={grant.review.reviewedBy} viewer={me.identity.id} />
            <TimestampInfo timestamp={grant.review.reviewedAt} />
          </p>
          <UntrustedText
            text={grant.review.note}
            maxLines={20}
            label={t('settings.breakGlass.review.note')}
          />
        </div>
      )}
    </section>
  )
}

function ReviewForm({
  grantId,
  blocked,
  active,
}: {
  readonly grantId: string
  readonly blocked: boolean
  readonly active: boolean
}): ReactNode {
  const action = useAccessAction()
  const line = useStatusLine()
  const id = useId()
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [confirming, setConfirming] = useState(false)

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const problem = noteProblem(note)
    if (problem !== undefined) {
      setError(noteProblemText(problem))
      return
    }
    setError(undefined)
    setConfirming(true)
  }

  return (
    <>
      <form className="review-form flex flex-col gap-3" noValidate onSubmit={submit}>
        <h3 className="m-0 text-sm font-medium text-foreground">
          {t('settings.breakGlass.review.record')}
        </h3>
        {active ? (
          <p className="m-0 text-sm text-foreground-light" data-note="active">
            {t('settings.breakGlass.review.stillActive')}
          </p>
        ) : null}
        <Field
          id={`${id}-note`}
          label={t('settings.breakGlass.review.note')}
          description={t('settings.breakGlass.review.warning', { max: REVIEW_NOTE_MAX })}
          error={error}
        >
          <Textarea
            id={`${id}-note`}
            rows={4}
            maxLength={REVIEW_NOTE_MAX}
            value={note}
            aria-invalid={error !== undefined}
            aria-describedby={`${id}-note-description`}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
        <p className="m-0 text-xs text-foreground-lighter" aria-live="polite">
          {t('settings.breakGlass.review.count', { count: note.length, max: REVIEW_NOTE_MAX })}
        </p>
        <div>
          <Button type="submit" variant="default" size="small" disabled={blocked}>
            {t('settings.breakGlass.review.submit')}
          </Button>
        </div>
        <StatusLines line={line} />
      </form>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('settings.breakGlass.review.confirm.title')}
        description={t('settings.breakGlass.review.confirm.body')}
        actionLabel={t('settings.breakGlass.review.confirm.action')}
        onConfirm={async () => {
          line.clear()
          try {
            await action.run(
              () =>
                action.client.operation('reviewBreakGlassGrant', {
                  params: { grant: grantId },
                  body: { note },
                }),
              breakGlassKeys.all,
            )
          } catch (failure) {
            throw actionFailed(failure)
          }
          setNote('')
          line.say(t('settings.breakGlass.review.done'))
        }}
      >
        <UntrustedText text={note} maxLines={12} label={t('settings.breakGlass.review.note')} />
      </ConfirmDialog>
    </>
  )
}
