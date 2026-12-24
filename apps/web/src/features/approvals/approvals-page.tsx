import { AlertTriangle, CircleCheck } from '@exponetdb/icons'
import type { ApprovalQueueItem } from '@exponetdb/sdk/operations'
import { Button, Checkbox, cn } from '@exponetdb/ui'
import { ApprovalWords, PlanOtherFacts, PlanSentence } from '@exponetdb/ui-data'
import {
  Admonition,
  DeadlineTime,
  EmptyState,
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
import { type ReactNode, useEffect, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { operationOf } from '../../lib/navigation/links.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useRenderAt } from '../break-glass/clock.ts'
import { ApprovalGrantLine, grantApprovable } from '../break-glass/plan-grant.tsx'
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
  const Link = useLinkComponent()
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
  // A plan made under a break-glass grant can be approved only until the grant ends (UXT-4 N3):
  // at the end its card stops offering the batch box and it leaves the selection (REV-BGUI R3-1).
  const now = useRenderAt(
    listed.flatMap((i) => (i.breakGlass === undefined ? [] : [i.breakGlass.expiresAt])),
  )
  const approvable = (i: ApprovalQueueItem): boolean => grantApprovable(i.breakGlass, now)
  const stillListed = selected.filter((id) =>
    listed.some((i) => i.operationId === id && approvable(i)),
  )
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
              <div id="no-approvals">
                <EmptyState
                  icon={CircleCheck}
                  title={t('approvals.empty')}
                  description={t('approvals.empty.body')}
                  headingLevel={2}
                >
                  <Button asChild variant="default" size="small">
                    <Link href="/changes/plans">{t('approvals.empty.plans')}</Link>
                  </Button>
                </EmptyState>
              </div>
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
                  grantOpen={approvable(entry)}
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
 * Whether an agent proposed the plan: the server's `actor.agent` fact (maturation AGT) when the
 * review carries it, else, for a server without the fact, a plan made through MCP.
 */
function agentProposed(item: ApprovalQueueItem): boolean {
  const actor = item.review?.plan.actor
  const agent = actor !== undefined && 'agent' in actor ? actor.agent : undefined
  return agent ?? item.actorClient === 'mcp'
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
  grantOpen,
}: {
  readonly item: ApprovalQueueItem
  readonly focused: boolean
  readonly selected: boolean
  readonly onSelect: (on: boolean) => void
  /** The plan's break-glass grant (if any) can still be approved, on the server's word and this clock. */
  readonly grantOpen: boolean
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
        'card @container flex min-w-0 flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4',
        focused && 'focused border-strong ring-2 ring-ring',
      )}
      data-operation={item.operationId}
      aria-labelledby={headingId}
    >
      {/* What a person needs first: where, what, what can go wrong, how it is undone, who asks. */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        {item.tier === null ? (
          <p className="m-0 text-sm font-medium">{t('approvals.item.tierUnknown')}</p>
        ) : (
          <p className="m-0">
            <TierChip tier={item.tier} />
          </p>
        )}
        <p className="m-0 text-sm text-foreground-light">
          {t('approvals.item.count', { given, required: item.required })}
        </p>
      </div>
      <h2 id={headingId} className="m-0 min-w-0 text-base font-medium break-words">
        {item.summary === undefined ? (
          <UntrustedName name={item.kind} mono label={t('approvals.item.kind')} />
        ) : (
          <PlanSentence sentence={item.summary.sentence} facts={item.summary.facts} />
        )}
      </h2>
      <ApprovalWords risks={item.summary?.risks} wayBack={item.summary?.wayBack} headingLevel={3} />
      {item.summary === undefined ? null : (
        <PlanOtherFacts sentence={item.summary.sentence} facts={item.summary.facts} />
      )}
      {/* What makes this plan special stands before who asked, never after it. */}
      {/* Maturation AGT: the actor's `agent` fact (not a person in the Web App or the CLI). */}
      {agentProposed(item) ? <Note>{t('approvals.item.agent')}</Note> : null}
      {/* UXT round 2 F11: a plan made under break-glass says so, with the grant's end (BG). */}
      {item.breakGlass !== undefined ? (
        <Note breakGlass>
          {grantOpen
            ? t('approvals.item.breakGlassUntil', {
                time: formatUtc(item.breakGlass.expiresAt) ?? item.breakGlass.expiresAt,
              })
            : t('approvals.item.breakGlassEnded')}
        </Note>
      ) : (item.review?.plan.overriddenRules.length ?? 0) > 0 ? (
        <Note breakGlass>
          {t('approvals.item.breakGlass', {
            count: item.review?.plan.overriddenRules.length ?? 0,
          })}
        </Note>
      ) : null}
      {item.ownPlan ? (
        <p role="note" className="m-0 text-sm text-foreground-light">
          {t('approvals.item.own')}
        </p>
      ) : null}
      <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-2 border-t border-default pt-3 text-sm @md:grid-cols-2 @md:gap-y-3 @3xl:grid-cols-3">
        <Fact label={t('approvals.item.target')}>
          {targetPath === null ? (
            t('approvals.item.noTarget')
          ) : (
            <UntrustedName name={targetPath} mono label={t('approvals.item.target')} />
          )}
        </Fact>
        <Fact label={t('approvals.item.requester')} hidden={who === null}>
          {who === null ? null : <UntrustedName name={who} label={t('approvals.item.requester')} />}
        </Fact>
        <Fact label={t('approvals.item.through')}>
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
        </Fact>
        <Fact label={t('approvals.item.requested')}>
          <ObservedTime observedAt={item.requestedAt} withDate />
        </Fact>
        <Fact label={t('approvals.item.decideBy')} hidden={item.expiresAt == null}>
          {item.expiresAt == null ? null : formatUtc(item.expiresAt) === undefined ? (
            item.expiresAt
          ) : (
            <DeadlineTime at={item.expiresAt} withDate />
          )}
        </Fact>
        <Fact label={t('approvals.item.kind')}>
          <UntrustedName name={item.kind} mono label={t('approvals.item.kind')} />{' '}
          <span className="whitespace-nowrap rounded-sm border border-default px-1.5 text-xs text-foreground-light">
            {t('approvals.item.class', { class: item.class })}
          </span>
        </Fact>
        {item.breakGlass === undefined ? null : (
          // The grant the plan was made under: approvals are accepted only until it ends (UXT-4 N3).
          <Fact label={t('breakGlass.plan.check')}>
            <ApprovalGrantLine grant={item.breakGlass} open={grantOpen} />
          </Fact>
        )}
      </dl>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
        {href === undefined ? (
          <p className="m-0">{t('approvals.item.noPlan')}</p>
        ) : (
          <Button asChild variant="primary" size="small">
            <Link href={href}>{t('approvals.item.review')}</Link>
          </Button>
        )}
        {!grantOpen ? null : item.class === 'critical' ? (
          <p className="m-0 min-w-0 text-foreground-light">{t('approvals.batch.criticalAlone')}</p>
        ) : (
          <div className="flex items-center gap-2">
            <Checkbox
              id={selectId}
              checked={selected}
              onCheckedChange={(value) => onSelect(value === true)}
            />
            <label htmlFor={selectId}>{t('approvals.batch.select')}</label>
          </div>
        )}
      </div>
    </li>
  )
}

/** What a person has to know about this plan before anything else is read: an agent, break-glass. */
function Note({
  breakGlass = false,
  children,
}: {
  readonly breakGlass?: boolean
  readonly children: ReactNode
}): ReactNode {
  return (
    <p
      role="note"
      className="m-0 flex items-start gap-2 text-sm text-warning-600"
      {...(breakGlass ? { 'data-break-glass': '' } : {})}
    >
      <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

function Fact({
  label,
  hidden = false,
  children,
}: {
  readonly label: string
  /** The server did not say it. */
  readonly hidden?: boolean
  readonly children: ReactNode
}): ReactNode {
  return hidden ? null : (
    // Label beside value on a phone, above it where there is room for columns.
    <div className="grid min-w-0 grid-cols-[6rem_minmax(0,1fr)] items-baseline gap-x-2 @md:flex @md:flex-col @md:items-stretch @md:gap-0.5">
      <dt className="text-xs text-foreground-lighter">{label}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </div>
  )
}
