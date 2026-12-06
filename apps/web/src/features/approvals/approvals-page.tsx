import type { ApprovalQueueItem } from '@exponetdb/sdk/operations'
import { Checkbox, cn } from '@exponetdb/ui'
import {
  Admonition,
  formatUtc,
  ObservedTime,
  PageContainer,
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ReadableView,
  TierChip,
  UntrustedName,
  useLinkComponent,
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { Fragment, type ReactNode, useEffect, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { operationOf } from '../../lib/navigation/links.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { approvalQueueQuery, operationQuery } from '../plans/keys.ts'
import { planPath } from '../plans/plan-model.ts'
import { AuthorizationWindows } from './authorization-windows.tsx'
import { BatchApproval } from './batch-approve.tsx'
import { useFragmentBinding } from './fragment-binding.ts'

/**
 * The approvals queue (`/approvals`, OD-9): the operations waiting for the
 * person's decision, each with what it changes and a link to its plan review
 * page, where the decision is taken. `/approvals#operation=op_…` (the link
 * the server, the CLI and MCP emit, ADR-0029) is a redirect to the review
 * page of that operation's plan: the queue item names the plan, and for an
 * operation that is not in the person's queue the operation view does. The
 * fragment is read once; another fragment reloads the page.
 */
export function ApprovalsPage(): ReactNode {
  const fragment = useFragmentBinding()
  const focus = operationOf(fragment)
  const { client } = useApi()
  const navigate = useNavigate()
  const queue = useQuery(approvalQueueQuery(client))
  const item =
    focus === undefined ? undefined : queue.data?.items.find((entry) => entry.operationId === focus)
  // Not in the person's queue (decided already, or not theirs to decide): the operation names its plan.
  const askOperation =
    focus !== undefined && (queue.isError || (queue.isSuccess && item === undefined))
  const operation = useQuery({
    ...operationQuery(client, focus ?? ''),
    enabled: askOperation,
  })
  const planId = item?.planId ?? (askOperation ? operation.data?.planId : undefined)
  const destination = focus === undefined ? undefined : planPath(planId)
  // Batch approval (D-9): the operations selected in the queue, in the order the person ticked them.
  const [selected, setSelected] = useState<readonly string[]>([])
  const [message, setMessage] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null)
  const listed = queue.data?.items ?? []
  const stillListed = selected.filter((id) => listed.some((i) => i.operationId === id))
  const toggle = (operationId: string, on: boolean) =>
    setSelected((now) =>
      on
        ? [...now.filter((id) => id !== operationId), operationId]
        : now.filter((id) => id !== operationId),
    )

  useEffect(() => {
    if (destination !== undefined) navigate(destination, { replace: true })
  }, [destination, navigate])

  let linkNote: ReactNode = null
  if (destination !== undefined) {
    linkNote = (
      <p role="status" className="text-sm text-foreground-light">
        {t('approvals.link.opening')}
      </p>
    )
  } else if (askOperation && operation.isError) {
    linkNote = (
      <Admonition
        type="warning"
        title={t('approvals.link.failed.title')}
        description={t('approvals.link.failed', { reason: describeError(operation.error) })}
      />
    )
  } else if (askOperation && operation.isSuccess) {
    linkNote = <Admonition type="warning" title={t('approvals.link.noPlan')} />
  }

  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('approvals.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('approvals.description')}</PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large" className="flex flex-col gap-4 py-6">
        {linkNote}
        {message === null ? null : (
          <p role={message.kind} className="text-sm">
            {message.text}
          </p>
        )}
        <BatchApproval
          selected={stillListed}
          items={listed}
          onClear={() => setSelected([])}
          onMessage={(kind, text) => setMessage({ kind, text })}
        />
        <ReadableView
          readable={toReadable(queue)}
          what={t('approvals.read.what')}
          onRetry={() => void queue.refetch()}
          onRefresh={() => void queue.refetch()}
          busy={queue.isFetching}
          headingLevel={2}
          empty={{
            isEmpty: (value) => value.items.length === 0,
            content: (
              <p id="no-approvals" className="text-sm">
                {t('approvals.empty')}
              </p>
            ),
          }}
          ready={(value) => (
            <ul
              id="approval-list"
              className="cards flex flex-col gap-3"
              aria-label={t('approvals.list.label')}
            >
              {value.items.map((entry) => (
                <QueueItem
                  key={entry.operationId}
                  item={entry}
                  focused={entry.operationId === focus}
                  selected={stillListed.includes(entry.operationId)}
                  onSelect={(on) => toggle(entry.operationId, on)}
                />
              ))}
            </ul>
          )}
        />
        <AuthorizationWindows />
      </PageContainer>
    </>
  )
}

/**
 * What the plan changes in one sentence (UXT-5 N3): ExponetDB's own text with each `{fact}`
 * rendered inert (names, paths and migration names are data the server marks untrusted).
 */
function SummarySentence({
  summary,
}: {
  readonly summary: NonNullable<ApprovalQueueItem['summary']>
}): ReactNode {
  const byName = new Map(summary.facts.map((f) => [f.name, f]))
  const parts = summary.sentence.split(/(\{[A-Za-z][A-Za-z0-9_]*\})/)
  return (
    <p className="m-0 text-sm" data-summary-sentence="">
      {parts.map((part, i) => {
        const match = /^\{(.+)\}$/.exec(part)
        const fact = match === null ? undefined : byName.get(match[1] ?? '')
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
          <Fragment key={i}>
            {fact === undefined ? (
              match === null ? (
                part
              ) : (
                '…'
              )
            ) : fact.data ? (
              <UntrustedName name={fact.value} label={fact.label} maxCodePoints={200} />
            ) : (
              fact.value
            )}
          </Fragment>
        )
      })}
    </p>
  )
}

const CLIENTS: Readonly<Record<ApprovalQueueItem['actorClient'], MessageKey>> = {
  web: 'approvals.via.web',
  rest: 'approvals.via.rest',
  mcp: 'approvals.via.mcp',
  cli: 'approvals.via.cli',
  ci: 'approvals.via.ci',
  system: 'approvals.via.system',
}

function QueueItem({
  item,
  focused,
  selected,
  onSelect,
}: {
  readonly item: ApprovalQueueItem
  readonly focused: boolean
  readonly selected: boolean
  readonly onSelect: (on: boolean) => void
}): ReactNode {
  const Link = useLinkComponent()
  const selectId = useId()
  const href = planPath(item.planId)
  const targetPath = item.targetPath ?? item.review?.plan.subject.targetPath ?? null
  // UXT-5 N3: who asked, by the server's label, or the display name where the server gives one.
  const requester = item.requester
  const who = requester?.name ?? requester?.label ?? null
  const given = item.approvals.filter((approval) => approval.decision === 'approved').length
  const client = Object.hasOwn(CLIENTS, item.actorClient) ? CLIENTS[item.actorClient] : undefined
  const headingId = `approval-${item.operationId}`
  return (
    <li
      className={cn(
        'card flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4',
        focused && 'focused border-strong ring-2 ring-ring',
      )}
      data-operation={item.operationId}
      aria-labelledby={headingId}
    >
      <h2 id={headingId} className="flex flex-wrap items-center gap-2 text-base font-medium">
        <UntrustedName name={item.kind} mono label={t('approvals.item.kind')} />
        <span className="rounded-sm border border-default px-1.5 text-xs text-foreground-light">
          {t('approvals.item.class', { class: item.class })}
        </span>
        {item.tier === null ? null : <TierChip tier={item.tier} />}
      </h2>
      {item.summary === undefined ? null : <SummarySentence summary={item.summary} />}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
        <dt className="text-foreground-lighter">{t('approvals.item.target')}</dt>
        <dd className="m-0 min-w-0">
          {targetPath === null ? (
            t('approvals.item.noTarget')
          ) : (
            <UntrustedName name={targetPath} mono label={t('approvals.item.target')} />
          )}
        </dd>
        <dt className="text-foreground-lighter">{t('approvals.item.requested')}</dt>
        <dd className="m-0">
          <ObservedTime observedAt={item.requestedAt} withDate />
        </dd>
        {who === null ? null : (
          <>
            <dt className="text-foreground-lighter">{t('approvals.item.requester')}</dt>
            <dd className="m-0 min-w-0">
              <UntrustedName name={who} label={t('approvals.item.requester')} />
            </dd>
          </>
        )}
        <dt className="text-foreground-lighter">{t('approvals.item.through')}</dt>
        <dd className="m-0 min-w-0">
          {client === undefined ? (
            <UntrustedName name={item.actorClient} mono label={t('approvals.item.through')} />
          ) : (
            t(client)
          )}
          {requester?.clientName == null ? null : (
            <>
              {' '}
              (
              <UntrustedName name={requester.clientName} label={t('approvals.item.clientName')} />
              {t('approvals.item.clientUnverified')})
            </>
          )}
        </dd>
        {item.expiresAt == null ? null : (
          <>
            <dt className="text-foreground-lighter">{t('approvals.item.decideBy')}</dt>
            <dd className="m-0">{formatUtc(item.expiresAt) ?? item.expiresAt}</dd>
          </>
        )}
        <dt className="text-foreground-lighter">{t('approvals.item.approvals')}</dt>
        <dd className="m-0">{t('approvals.item.count', { given, required: item.required })}</dd>
      </dl>
      {/* TODO(maturation AGT): key this on the plan actor's `agent` once ActorSchema.agent is on main. */}
      {item.actorClient === 'mcp' ? (
        <p role="note" className="text-sm text-warning-600">
          {t('approvals.item.agent')}
        </p>
      ) : null}
      {item.ownPlan ? (
        <p role="note" className="text-sm text-foreground-light">
          {t('approvals.item.own')}
        </p>
      ) : null}
      {item.class === 'critical' ? (
        <p className="text-sm text-foreground-light">{t('approvals.batch.criticalAlone')}</p>
      ) : (
        <div className="flex items-start gap-2 text-sm">
          <Checkbox
            id={selectId}
            checked={selected}
            onCheckedChange={(value) => onSelect(value === true)}
            className="mt-0.5"
          />
          <label htmlFor={selectId}>{t('approvals.batch.select')}</label>
        </div>
      )}
      <p className="text-sm">
        {href === undefined ? (
          t('approvals.item.noPlan')
        ) : (
          <Link href={href} className="text-primary underline focus-ring">
            {t('approvals.item.review')}
          </Link>
        )}
      </p>
    </li>
  )
}
