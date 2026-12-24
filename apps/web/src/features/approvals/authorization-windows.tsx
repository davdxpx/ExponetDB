import type { PlanRead } from '@exponetdb/sdk/operations'
import { Button, Checkbox } from '@exponetdb/ui'
import { PlanSetImpactBlock } from '@exponetdb/ui-data'
import {
  ConfirmDialog,
  DeadlineTime,
  ReadableView,
  TierChip,
  UntrustedName,
  WarningConfirmDialog,
} from '@exponetdb/ui-patterns'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import type { ApiClient } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { actionError } from '../plans/failure.ts'
import { isPlanId } from '../plans/plan-model.ts'

/**
 * Authorization windows (maturation D-8): the person selects some of their
 * own active plans, reads their combined impact as the server derived it,
 * and with one re-authentication authorizes their apply for at most 15
 * minutes. While a window holds, applying a listed plan at its hash asks for
 * no further proof; the server decides every match (identity, session, hash,
 * class, tier, uses, time) and anything else asks as before. A critical plan
 * is never listed. The person sees the live windows and revokes them here.
 */
const windowKeys = {
  list: () => ['authorization-windows', 'list'] as const,
  ownPlans: () => ['authorization-windows', 'own-plans'] as const,
  preview: (ids: readonly string[]) => ['authorization-windows', 'preview', ...ids] as const,
}

function ownActivePlansQuery(client: ApiClient) {
  return queryOptions({
    queryKey: windowKeys.ownPlans(),
    queryFn: ({ signal }) =>
      client.operation('listPlans', {
        query: { state: 'active', actor: 'self', limit: 50 },
        signal,
      }),
    refetchInterval: 30_000,
  })
}

function windowsQuery(client: ApiClient) {
  return queryOptions({
    queryKey: windowKeys.list(),
    queryFn: ({ signal }) => client.operation('listAuthorizationWindows', { signal }),
    refetchInterval: 30_000,
  })
}

function previewQuery(client: ApiClient, planIds: readonly string[]) {
  const ids = [...planIds].filter(isPlanId).sort()
  return queryOptions({
    queryKey: windowKeys.preview(ids),
    queryFn: ({ signal }) =>
      client.operation('previewAuthorizationWindow', {
        query: { plans: ids.join(',') },
        signal,
      }),
    enabled: ids.length > 0,
  })
}

export function AuthorizationWindows(): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const plans = useQuery(ownActivePlansQuery(client))
  const windows = useQuery(windowsQuery(client))
  const [selected, setSelected] = useState<readonly string[]>([])
  const [message, setMessage] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const chooserId = useId()
  const candidates = (plans.data?.items ?? []).filter(
    (p: PlanRead) => p.class !== 'critical' && p.actor.via === 'web',
  )
  const chosen = selected.filter((id) => candidates.some((p) => p.id === id))
  const preview = useQuery(previewQuery(client, chosen))
  const live = (windows.data?.items ?? []).filter((w) => w.state === 'active')
  const toggle = (planId: string, on: boolean) =>
    setSelected((now) =>
      on ? [...now.filter((id) => id !== planId), planId] : now.filter((id) => id !== planId),
    )

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: windowKeys.list() }),
      queryClient.invalidateQueries({ queryKey: windowKeys.ownPlans() }),
    ])

  const authorize = async (): Promise<void> => {
    const impact = preview.data
    if (impact === undefined) return
    try {
      const created = await withReauth(client, confirmIdentity, () =>
        client.operation('createAuthorizationWindow', {
          body: {
            // The hashes and the digest exactly as the combined impact named them.
            plans: impact.items.map((item) => ({ planId: item.planId, planHash: item.planHash })),
            digest: impact.digest,
          },
        }),
      )
      setMessage(t('windows.done', { count: created.maxUses }))
      setSelected([])
      setChoosing(false)
    } catch (error) {
      throw actionError(error)
    }
    void refresh()
  }

  const revoke = async (windowId: string): Promise<void> => {
    try {
      await client.operation('revokeAuthorizationWindow', { params: { windowId }, body: {} })
      setMessage(t('windows.revoked'))
    } catch (error) {
      throw actionError(error)
    }
    void refresh()
  }

  const count = chosen.length
  const impact = preview.data
  return (
    <section
      aria-labelledby="authorization-windows-heading"
      className="flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
    >
      <h2 id="authorization-windows-heading" className="text-base font-medium">
        {t('windows.title')}
      </h2>
      <p className="m-0 text-sm text-foreground-light">{t('windows.description')}</p>
      {message === null ? null : (
        <p role="status" className="m-0 text-sm">
          {message}
        </p>
      )}
      <ReadableView
        readable={toReadable(windows)}
        what={t('windows.read.live')}
        onRetry={() => void windows.refetch()}
        onRefresh={() => void windows.refetch()}
        busy={windows.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: () => live.length === 0,
          content: <p className="m-0 text-sm">{t('windows.none')}</p>,
        }}
        ready={() => (
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={t('windows.live')}>
            {live.map((window) => (
              <li
                key={window.id}
                data-window={window.id}
                className="flex flex-wrap items-center gap-2 text-sm"
              >
                <span>{t('windows.item', { uses: window.uses, max: window.maxUses })}</span>
                {/* A window's end lies ahead: a deadline, never "dated in the future" (WEB-1). */}
                <DeadlineTime at={window.expiresAt} withDate />
                <ConfirmDialog
                  trigger={
                    <Button variant="default" size="small">
                      {t('windows.revoke')}
                    </Button>
                  }
                  title={t('windows.revoke.title')}
                  description={t('windows.revoke.description')}
                  actionLabel={t('windows.revoke')}
                  onConfirm={() => revoke(window.id)}
                />
              </li>
            ))}
          </ul>
        )}
      />
      <ReadableView
        readable={toReadable(plans)}
        what={t('windows.read.plans')}
        onRetry={() => void plans.refetch()}
        onRefresh={() => void plans.refetch()}
        busy={plans.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: () => candidates.length === 0,
          content: <p className="m-0 text-sm">{t('windows.noPlans')}</p>,
        }}
        ready={(page) => (
          <>
            {page.nextCursor === null || page.nextCursor === undefined ? null : (
              <p role="note" className="m-0 text-sm text-foreground-light">
                {t('windows.partial')}
              </p>
            )}
            <div>
              <Button
                variant="default"
                size="small"
                aria-expanded={choosing}
                aria-controls={chooserId}
                onClick={() => {
                  // Closed, nothing stays selected out of sight.
                  if (choosing) setSelected([])
                  setChoosing(!choosing)
                }}
              >
                {t('windows.choose')}
              </Button>
            </div>
            <div
              id={chooserId}
              hidden={!choosing}
              className="flex flex-col gap-3 [&[hidden]]:hidden"
            >
              <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={t('windows.plans')}>
                {candidates.map((plan) => (
                  <PlanChoice
                    key={plan.id}
                    plan={plan}
                    selected={chosen.includes(plan.id)}
                    onSelect={(on) => toggle(plan.id, on)}
                  />
                ))}
              </ul>
            </div>
          </>
        )}
      />
      {count === 0 ? null : (
        <div className="flex flex-col gap-3">
          <WarningConfirmDialog
            trigger={
              <Button
                variant="primary"
                size="small"
                disabled={impact === undefined || !impact.alike.ok}
                focusableWhenDisabled
              >
                {t('windows.button', { count })}
              </Button>
            }
            title={t('windows.dialog.title', { count })}
            description={t('windows.dialog.description')}
            actionLabel={t('windows.dialog.action', { count })}
            tier={
              impact === undefined || impact.tiers.prod + impact.tiers.unknown > 0
                ? 'prod'
                : 'nonprod'
            }
            checklist={[t('windows.dialog.reviewed', { count })]}
            resetKey={impact?.digest ?? ''}
            onConfirm={authorize}
          >
            {impact === undefined ? null : <PlanSetImpactBlock impact={impact} headingLevel={3} />}
          </WarningConfirmDialog>
          <ReadableView
            readable={toReadable(preview)}
            what={t('windows.read.impact')}
            onRetry={() => void preview.refetch()}
            onRefresh={() => void preview.refetch()}
            busy={preview.isFetching}
            headingLevel={3}
            ready={(v) => (
              <PlanSetImpactBlock impact={v} headingLevel={3} title={t('windows.impact')} />
            )}
          />
        </div>
      )}
    </section>
  )
}

function PlanChoice({
  plan,
  selected,
  onSelect,
}: {
  readonly plan: PlanRead
  readonly selected: boolean
  readonly onSelect: (on: boolean) => void
}): ReactNode {
  const id = useId()
  return (
    <li className="flex items-start gap-2 text-sm" data-plan={plan.id}>
      <Checkbox
        id={id}
        checked={selected}
        onCheckedChange={(value) => onSelect(value === true)}
        className="mt-0.5"
      />
      <label htmlFor={id} className="flex flex-wrap items-center gap-2">
        <UntrustedName name={plan.kind} mono label={t('windows.plan.kind')} />
        <span className="rounded-sm border border-default px-1.5 text-xs text-foreground-light">
          {t('approvals.item.class', { class: plan.class })}
        </span>
        {plan.subject.tier === null ? null : <TierChip tier={plan.subject.tier} />}
        {plan.subject.targetPath === null ? null : (
          <UntrustedName name={plan.subject.targetPath} mono label={t('approvals.item.target')} />
        )}
      </label>
    </li>
  )
}
