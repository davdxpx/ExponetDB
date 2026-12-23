import type { OperationRead } from '@exponetdb/sdk/operations'
import {
  LinkCard,
  ObservedTime,
  ReadableView,
  TierChip,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { operationPath, stateTextKey } from '../changes/model.ts'
import { fleetQuery, workQueueQuery } from './keys.ts'
import { OPERATIONS_PATH } from './links.ts'
import { kindWords } from './operation-words.ts'
import { SectionHeading } from './section-heading.tsx'
import { useSettled } from './settled.ts'

/**
 * The operations that stopped and wait for a person (`needs_attention`), newest first, each a
 * whole-row link to its operation page, where the next action is. Nothing runs again by itself
 * (C-14); this list only makes the work findable. The section is hidden only while the
 * fleet's counts say that none waits, which the answer at the top of the page says.
 */
export function WorkQueue(): ReactNode {
  const { client } = useApi()
  const counts = useSettled(useQuery(fleetQuery(client)))
  const part = counts.data?.operations
  // Only a counted zero hides the list: while the count is missing the list says what it finds.
  const none = part?.available === true && part.needs_attention === 0 && !part.lowerBound
  const hidden = none || (counts.data === undefined && !counts.isError)
  const work = useQuery({ ...workQueueQuery(client), enabled: !hidden })
  const settled = useSettled(work)
  if (hidden) return null
  return (
    <section aria-labelledby="fleet-work" className="flex min-w-0 flex-col gap-3">
      <SectionHeading
        id="fleet-work"
        title={t('fleet.work.title')}
        href={`${OPERATIONS_PATH}?state=needs_attention`}
        link={t('fleet.work.all')}
      />
      <ReadableView
        readable={toReadable(settled, {
          missing: (value) => (value.nextCursor === null ? undefined : [t('fleet.work.more')]),
        })}
        what={t('fleet.work.what')}
        onRetry={() => void work.refetch()}
        onRefresh={() => void work.refetch()}
        busy={work.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: (value) => value.items.length === 0,
          content: <p className="m-0 text-sm text-foreground-light">{t('fleet.work.empty')}</p>,
        }}
        ready={(value) => <WorkRows items={value.items} />}
      />
    </section>
  )
}

function WorkRows({ items }: { readonly items: readonly OperationRead[] }): ReactNode {
  return (
    <ul aria-label={t('fleet.work.caption')} className="m-0 flex list-none flex-col gap-1.5 p-0">
      {items.map((operation) => {
        const href = operationPath(operation.id)
        const stateKey = stateTextKey(operation.state)
        const subject =
          operation.subject.targetPath ??
          operation.subject.targetId ??
          operation.subject.clusterId ??
          operation.subject.nodeId
        const body = (
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="font-medium">{kindWords(operation.kind)}</span>
            {subject === null ? null : (
              <UntrustedName
                name={subject}
                mono
                expandable={false}
                className="text-xs text-foreground-light"
                label={t('changes.column.target')}
              />
            )}
            {operation.subject.tier === null ? null : <TierChip tier={operation.subject.tier} />}
            <span className="ml-auto flex items-center gap-2 text-xs text-foreground-light">
              <span data-state={operation.state}>
                {stateKey === undefined ? operation.state : t(stateKey)}
              </span>
              <ObservedTime observedAt={operation.updatedAt} />
            </span>
          </span>
        )
        return (
          <li key={operation.id} data-operation={operation.id}>
            {href === undefined ? (
              <div className="rounded-lg border bg-surface-100 px-3 py-2">{body}</div>
            ) : (
              <LinkCard href={href} bare tone="critical" className="px-3 py-2">
                {body}
              </LinkCard>
            )}
          </li>
        )
      })}
    </ul>
  )
}
