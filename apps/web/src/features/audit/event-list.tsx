import { Check, CircleAlert, type LucideIcon, X } from '@exponetdb/icons'
import { Button, cn, StatusIcon } from '@exponetdb/ui'
import {
  type KeyValueItem,
  KeyValueList,
  ROW_LINK_ROW,
  TierChip,
  TimestampInfo,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { type ReactNode, useRef } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { withNodes } from '../../lib/i18n/with-nodes.tsx'
import { DayGroup } from '../activity/day-group.tsx'
import { utcDay } from '../activity/timeline.ts'
import { RoundMark } from '../fleet/operation-mark.tsx'
import { accessFacts } from './access-facts.tsx'
import { actorKindLabel, eventLinks, outcomeLabel, phaseLabel } from './event-model.ts'
import { actionWords } from './event-words.ts'
import type { AuditEvent } from './keys.ts'

/** Each outcome has a shape of its own, so the color is never the only signal. */
const MARKS: Readonly<Record<AuditEvent['result']['status'], readonly [LucideIcon, string]>> = {
  succeeded: [Check, 'bg-success/10 text-success-600'],
  failed: [X, 'bg-destructive/10 text-destructive'],
  denied: [CircleAlert, 'bg-warning/10 text-warning-600'],
}

/**
 * The audit events of a search, day by day (UTC) in the order the server sends them, each a row
 * that opens its details in place. The action stands in words where it has any, and always as the
 * server names it. Everything an event carries that a person or a client wrote (the actor's
 * label, the reason, a denial's reason, a target path) is untrusted text; ids and codes are shown
 * as code. Links go only to the plan, the operation and the ledger, built from typed ids through
 * the allowlist (`eventLinks`).
 */
export function EventList({
  events,
  selected,
  onSelect,
}: {
  readonly events: readonly AuditEvent[]
  readonly selected: string | undefined
  /** The event to show the details of, or `undefined` to close them. */
  readonly onSelect: (id: string | undefined) => void
}): ReactNode {
  const days = new Map<string | undefined, AuditEvent[]>()
  for (const event of events) {
    const day = utcDay(Date.parse(event.occurredAt))
    const same = days.get(day)
    if (same === undefined) days.set(day, [event])
    else same.push(event)
  }
  return (
    <div id="audit-events" className="flex flex-col gap-6">
      {[...days].map(([day, list]) => (
        <DayGroup key={day ?? 'unknown'} day={day} headingLevel={2}>
          {list.map((event) => (
            <EventRow
              key={event.id}
              event={event}
              open={selected === event.id}
              onSelect={onSelect}
            />
          ))}
        </DayGroup>
      ))}
    </div>
  )
}

function ActionCode({ action }: { readonly action: string }): ReactNode {
  return <code className="font-mono text-xs break-all">{action}</code>
}

function EventRow(props: {
  readonly event: AuditEvent
  readonly open: boolean
  readonly onSelect: (id: string | undefined) => void
}): ReactNode {
  const { event, open, onSelect } = props
  const button = useRef<HTMLButtonElement>(null)
  const [icon, tint] = MARKS[event.result.status]
  // A refused request is one kind of event; what it asked for is what tells one from another.
  const action = event.denial?.action ?? event.action
  const words = actionWords(action)
  const atMs = Date.parse(event.occurredAt)
  return (
    <li
      data-event={event.id}
      data-outcome={event.result.status}
      data-selected={open ? '' : undefined}
      className="border-b last:border-b-0"
    >
      <div className={cn('flex items-start gap-3 px-4 py-3 text-sm', ROW_LINK_ROW)}>
        <RoundMark icon={icon} tint={tint} />
        <div className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-1 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-col gap-0.5">
            <button
              ref={button}
              type="button"
              aria-expanded={open}
              aria-controls={open ? DETAILS_ID : undefined}
              className="w-fit max-w-full cursor-pointer text-left font-medium outline-hidden after:absolute after:inset-0 after:content-[''] hover:underline focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-solid focus-visible:after:outline-ring"
              onClick={() => onSelect(open ? undefined : event.id)}
            >
              {event.denial === null
                ? (words ?? <ActionCode action={action} />)
                : withNodes(t('audit.action.refused'), {
                    what: words ?? <ActionCode action={action} />,
                  })}
              <span className="sr-only">{`, ${t('audit.details.open', { id: event.id })}`}</span>
            </button>
            <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-light">
              <UntrustedName
                name={event.actor.label}
                expandable={false}
                label={t('audit.column.actor')}
              />
              {event.subject.targetPath === null ? null : (
                <UntrustedName
                  name={event.subject.targetPath}
                  mono
                  expandable={false}
                  label={t('audit.column.target')}
                />
              )}
              {event.subject.tier === 'prod' ? <TierChip tier="prod" /> : null}
              {words === undefined ? null : (
                <code className="font-mono break-all text-foreground-lighter">{action}</code>
              )}
            </span>
          </div>
          <div className="flex shrink-0 flex-col text-xs text-foreground-light sm:items-end">
            <span className="font-medium text-foreground">{outcomeLabel(event.result.status)}</span>
            {/* "Succeeded" of a request that was only taken in, or of a state that was settled
                afterwards, is not a change that worked. */}
            {event.phase === 'requested' ||
            event.phase === 'accepted' ||
            event.phase === 'reconciled' ? (
              <span>{phaseLabel(event.phase)}</span>
            ) : null}
            {event.result.errorCode === null ? null : (
              <code className="font-mono break-all">{event.result.errorCode}</code>
            )}
          </div>
        </div>
        {Number.isNaN(atMs) ? (
          <span className="shrink-0 text-xs text-foreground-light">
            {t('timeline.unknownTime')}
          </span>
        ) : (
          <time
            dateTime={new Date(atMs).toISOString()}
            className="shrink-0 pt-px font-mono text-xs text-foreground-light tabular-nums"
          >
            {new Date(atMs).toISOString().slice(11, 19)}
          </time>
        )}
      </div>
      {open ? (
        <EventDetails
          event={event}
          onClose={() => {
            // The button that closes goes away with the details: back to the row.
            button.current?.focus()
            onSelect(undefined)
          }}
        />
      ) : null}
    </li>
  )
}

function Outcome({ event }: { readonly event: AuditEvent }): ReactNode {
  const status = event.result.status
  return (
    <span className="inline-flex items-center gap-1 text-xs whitespace-nowrap">
      <StatusIcon
        variant={
          status === 'succeeded' ? 'success' : status === 'failed' ? 'destructive' : 'warning'
        }
        hideBackground
        decorative
      />
      {outcomeLabel(status)}
      {event.result.errorCode === null ? null : (
        <code className="font-mono text-foreground-light">{event.result.errorCode}</code>
      )}
    </span>
  )
}

const code = (value: string | null): ReactNode =>
  value === null ? (
    <span className="text-foreground-lighter">{t('audit.details.none')}</span>
  ) : (
    <code className="break-all font-mono text-xs">{value}</code>
  )

const DETAILS_ID = 'audit-event-details'

function EventDetails({
  event,
  onClose,
}: {
  readonly event: AuditEvent
  readonly onClose: () => void
}): ReactNode {
  const Link = useLinkComponent()
  const links = eventLinks(event)
  const facts: KeyValueItem[] = [
    { id: 'id', label: t('audit.details.id'), value: code(event.id), copyText: event.id },
    {
      id: 'time',
      label: t('audit.details.time'),
      value: <TimestampInfo timestamp={event.occurredAt} />,
    },
    { id: 'action', label: t('audit.details.action'), value: code(event.action) },
    { id: 'phase', label: t('audit.details.phase'), value: phaseLabel(event.phase) },
    { id: 'outcome', label: t('audit.details.outcome'), value: <Outcome event={event} /> },
    {
      id: 'actor',
      label: t('audit.details.actor'),
      value: (
        <span className="inline-flex flex-wrap items-baseline gap-x-2">
          <UntrustedName name={event.actor.label} label={t('audit.details.actor')} />
          <span className="text-foreground-light">{actorKindLabel(event.actor.kind)}</span>
          {event.actor.identityId === null ? null : code(event.actor.identityId)}
        </span>
      ),
    },
    {
      id: 'client',
      label: t('audit.details.client'),
      value:
        event.client === null ? (
          <span className="text-foreground-lighter">{t('audit.details.none')}</span>
        ) : (
          <span className="flex flex-col gap-0.5">
            <span>{t('audit.details.clientKind', { kind: event.client.kind })}</span>
            {event.client.clientId === null ? null : code(event.client.clientId)}
            {event.client.grantId === null
              ? null
              : t('audit.details.grant', { id: event.client.grantId })}
          </span>
        ),
    },
    {
      id: 'target',
      label: t('audit.details.target'),
      value:
        event.subject.targetPath === null ? (
          code(event.subject.targetId)
        ) : (
          <span className="inline-flex flex-wrap items-center gap-2">
            <UntrustedName name={event.subject.targetPath} mono label={t('audit.details.target')} />
            {event.subject.tier === null ? null : <TierChip tier={event.subject.tier} />}
          </span>
        ),
    },
    ...(event.subject.clusterId === null
      ? []
      : [
          {
            id: 'cluster',
            label: t('audit.details.cluster'),
            value: code(event.subject.clusterId),
          },
        ]),
    ...(event.subject.nodeId === null
      ? []
      : [{ id: 'node', label: t('audit.details.node'), value: code(event.subject.nodeId) }]),
    ...accessFacts(event),
    {
      id: 'reason',
      label: t('audit.details.reason'),
      value:
        event.reason === null ? (
          <span className="text-foreground-lighter">{t('audit.details.none')}</span>
        ) : (
          <UntrustedText text={event.reason} maxLines={12} label={t('audit.details.reason')} />
        ),
    },
    ...(event.denial === null
      ? []
      : [
          {
            id: 'denial',
            label: t('audit.details.denial'),
            value: (
              <span className="flex flex-col gap-1">
                {code(event.denial.action)}
                {event.denial.tool === null ? null : code(event.denial.tool)}
                <UntrustedText
                  text={event.denial.reason}
                  maxLines={8}
                  label={t('audit.details.denial')}
                />
              </span>
            ),
          },
        ]),
    { id: 'plan-hash', label: t('audit.details.planHash'), value: code(event.refs.planHash) },
    { id: 'job', label: t('audit.details.job'), value: code(event.refs.jobId) },
  ]
  return (
    <section
      id={DETAILS_ID}
      aria-label={t('audit.details.title')}
      className="flex flex-col gap-3 border-t bg-surface-200/50 px-4 py-4 sm:pl-14"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="m-0 text-sm font-medium text-foreground">{t('audit.details.title')}</h3>
        <Button type="button" variant="text" size="tiny" onClick={onClose}>
          {t('audit.details.close')}
        </Button>
      </div>
      <KeyValueList items={facts} />
      {links.plan === undefined &&
      links.operation === undefined &&
      links.ledger === undefined ? null : (
        <nav aria-label={t('audit.details.links')} className="flex flex-wrap gap-3 text-sm">
          {links.plan === undefined ? null : (
            <Link href={links.plan} className="text-foreground underline">
              {t('audit.details.link.plan')}
            </Link>
          )}
          {links.operation === undefined ? null : (
            <Link href={links.operation} className="text-foreground underline">
              {t('audit.details.link.operation')}
            </Link>
          )}
          {links.ledger === undefined ? null : (
            <Link href={links.ledger} className="text-foreground underline">
              {t('audit.details.link.ledger')}
            </Link>
          )}
        </nav>
      )}
    </section>
  )
}
