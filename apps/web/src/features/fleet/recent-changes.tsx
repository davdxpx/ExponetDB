import {
  AlertTriangle,
  Check,
  CircleAlert,
  CircleHelp,
  Clock,
  Loader2,
  type LucideIcon,
  X,
} from '@exponetdb/icons'
import type { OperationRead } from '@exponetdb/sdk/operations'
import { cn } from '@exponetdb/ui'
import {
  ObservedTime,
  ReadableView,
  ROW_LINK_ROW,
  RowLink,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { operationPath, stateTextKey } from '../changes/model.ts'
import { recentChangesQuery } from './keys.ts'
import { OPERATIONS_PATH } from './links.ts'
import { kindWords } from './operation-words.ts'
import { SectionHeading } from './section-heading.tsx'
import { useSettled } from './settled.ts'

/** Each state has a shape of its own, so the color is never the only signal. */
const MARKS: Readonly<Record<string, readonly [LucideIcon, string]>> = {
  succeeded: [Check, 'bg-success/10 text-success-600'],
  failed: [X, 'bg-destructive/10 text-destructive'],
  verification_failed: [CircleAlert, 'bg-destructive/10 text-destructive'],
  needs_attention: [CircleAlert, 'bg-destructive/10 text-destructive'],
  needs_reconciliation: [AlertTriangle, 'bg-warning/10 text-warning-600'],
  awaiting_approval: [Clock, 'bg-warning/10 text-warning-600'],
  queued: [Clock, 'bg-surface-200 text-foreground-light'],
  running: [Loader2, 'bg-surface-200 text-foreground-light'],
  verifying: [Loader2, 'bg-surface-200 text-foreground-light'],
  canceled: [X, 'bg-surface-200 text-foreground-light'],
}
const UNKNOWN_MARK = [CircleHelp, 'bg-surface-200 text-foreground-light'] as const

/** The newest changes in plain words, whatever became of them: what happened here lately. */
export function RecentChanges(): ReactNode {
  const { client } = useApi()
  const recent = useQuery(recentChangesQuery(client))
  const settled = useSettled(recent)
  return (
    <section aria-labelledby="fleet-recent" className="flex min-w-0 flex-col gap-3">
      <SectionHeading
        id="fleet-recent"
        title={t('fleet.recent.title')}
        href={OPERATIONS_PATH}
        link={t('fleet.recent.all')}
      />
      <ReadableView
        readable={toReadable(settled)}
        what={t('fleet.recent.what')}
        onRetry={() => void recent.refetch()}
        onRefresh={() => void recent.refetch()}
        busy={recent.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: (value) => value.items.length === 0,
          content: <p className="m-0 text-sm text-foreground-light">{t('fleet.recent.none')}</p>,
        }}
        ready={(value) => (
          <ul
            aria-label={t('fleet.recent.title')}
            className="m-0 flex list-none flex-col overflow-hidden rounded-lg border bg-surface-100 p-0 shadow-xs"
          >
            {value.items.map((operation) => (
              <RecentRow key={operation.id} operation={operation} />
            ))}
          </ul>
        )}
      />
    </section>
  )
}

function RecentRow({ operation }: { readonly operation: OperationRead }): ReactNode {
  const [Icon, tint] =
    (Object.hasOwn(MARKS, operation.state) ? MARKS[operation.state] : undefined) ?? UNKNOWN_MARK
  const stateKey = stateTextKey(operation.state)
  const href = operationPath(operation.id)
  const words = kindWords(operation.kind)
  const subject = operation.subject.targetPath
  return (
    <li
      data-operation={operation.id}
      data-state={operation.state}
      className={cn(
        'flex items-center gap-3 border-b px-4 py-2.5 text-sm last:border-b-0',
        href !== undefined && ROW_LINK_ROW,
        href !== undefined && 'transition-colors hover:bg-surface-200/60',
      )}
    >
      <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full', tint)}>
        <Icon aria-hidden="true" strokeWidth={2} className="size-3.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {href === undefined ? (
          <span className="font-medium">{words}</span>
        ) : (
          <RowLink href={href} className="font-medium">
            {words}
          </RowLink>
        )}
        {subject === null ? null : (
          <UntrustedName
            name={subject}
            expandable={false}
            className="text-xs text-foreground-light"
            label={t('changes.column.target')}
          />
        )}
      </span>
      <span className="flex shrink-0 flex-col items-end text-xs text-foreground-light">
        <span>{stateKey === undefined ? operation.state : t(stateKey)}</span>
        <span className="text-foreground-lighter">
          <ObservedTime observedAt={operation.updatedAt} />
        </span>
      </span>
    </li>
  )
}
