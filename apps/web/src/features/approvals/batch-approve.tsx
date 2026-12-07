import type { ApprovalQueueItem } from '@exponetdb/sdk/operations'
import { Button } from '@exponetdb/ui'
import { PlanSetImpactBlock } from '@exponetdb/ui-data'
import { ReadableView, WarningConfirmDialog } from '@exponetdb/ui-patterns'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ApiClient } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { actionError } from '../plans/failure.ts'
import { approvalKeys, operationKeys, planKeys } from '../plans/keys.ts'
import { isOperationId } from '../plans/plan-model.ts'

/**
 * Batch approval (maturation D-9, P7): the person selects alike operations
 * in the queue, reads their combined impact as the server derived it from
 * the stored plans, and approves them in one decision. The page only shows
 * the server's answers: whether the set is alike, what it affects, and the
 * digest the decision names. The server checks everything again (each
 * hash, the permission at each plan's subject, the approval guard per row)
 * and refuses the whole batch when one operation does not qualify.
 */
export function approvalImpactQuery(client: ApiClient, operationIds: readonly string[]) {
  const ids = [...operationIds].filter(isOperationId).sort()
  return queryOptions({
    queryKey: ['approvals', 'impact', ...ids] as const,
    queryFn: ({ signal }) =>
      client.operation('approvalImpact', { query: { operations: ids.join(',') }, signal }),
    enabled: ids.length > 0,
  })
}

export function BatchApproval({
  selected,
  items,
  onClear,
  onMessage,
}: {
  readonly selected: readonly string[]
  readonly items: readonly ApprovalQueueItem[]
  readonly onClear: () => void
  readonly onMessage: (kind: 'status' | 'alert', text: string) => void
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const impact = useQuery(approvalImpactQuery(client, selected))
  if (selected.length === 0) return null
  const own = items.some((i) => selected.includes(i.operationId) && i.ownPlan)
  const value = impact.data
  const actors = value?.actors.length ?? 0
  const count = selected.length

  const approve = async (): Promise<void> => {
    if (value === undefined) return
    try {
      const result = await withReauth(client, confirmIdentity, () =>
        client.operation('approveOperationBatch', {
          body: {
            // The hashes and the digest exactly as the combined impact showed them.
            items: value.items.flatMap((item) =>
              item.operationId === null
                ? []
                : [{ operationId: item.operationId, planHash: item.planHash }],
            ),
            digest: value.digest,
            ...(own ? { acknowledgeSelfApproval: true as const } : {}),
            ...(actors > 1 ? { acknowledgeActors: true as const } : {}),
          },
        }),
      )
      onMessage('status', t('approvals.batch.done', { count: result.items.length }))
      onClear()
    } catch (error) {
      throw actionError(error)
    }
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: approvalKeys.queue() }),
      queryClient.invalidateQueries({ queryKey: planKeys.all }),
      queryClient.invalidateQueries({ queryKey: operationKeys.all }),
    ])
  }

  const checklist = [
    t('approvals.batch.reviewed', { count }),
    ...(own ? [t('approvals.batch.own')] : []),
    ...(actors > 1 ? [t('approvals.batch.actors', { count: actors })] : []),
  ]
  const production = value === undefined || value.tiers.prod + value.tiers.unknown > 0

  return (
    <section
      aria-label={t('approvals.batch.toolbar')}
      className="flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="m-0 text-sm font-medium" role="status">
          {t('approvals.batch.selected', { count })}
        </p>
        <WarningConfirmDialog
          trigger={
            <Button
              variant="primary"
              size="small"
              disabled={value === undefined || !value.alike.ok}
              focusableWhenDisabled
            >
              {t('approvals.batch.button', { count })}
            </Button>
          }
          title={t('approvals.batch.title', { count })}
          description={t('approvals.batch.description')}
          actionLabel={t('approvals.batch.action', { count })}
          tier={production ? 'prod' : 'nonprod'}
          checklist={checklist}
          resetKey={value?.digest ?? ''}
          onConfirm={approve}
        >
          {value === undefined ? null : <PlanSetImpactBlock impact={value} headingLevel={3} />}
        </WarningConfirmDialog>
        <Button variant="default" size="small" onClick={onClear}>
          {t('approvals.batch.clear')}
        </Button>
      </div>
      {value !== undefined && !value.alike.ok ? (
        <p className="m-0 text-sm text-foreground-light">{t('approvals.batch.notAlike')}</p>
      ) : null}
      <ReadableView
        readable={toReadable(impact)}
        what={t('approvals.batch.impact.what')}
        onRetry={() => void impact.refetch()}
        onRefresh={() => void impact.refetch()}
        busy={impact.isFetching}
        headingLevel={2}
        ready={(v) => (
          <PlanSetImpactBlock impact={v} headingLevel={2} title={t('approvals.batch.impact')} />
        )}
      />
    </section>
  )
}
