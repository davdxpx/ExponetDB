import { Button } from '@exponetdb/ui'
import { formatUtc, useNavigate } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useCallback, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { ApiError } from '../../lib/api/errors.ts'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import type { PlanSource } from '../plans/plan-model.ts'
import { ActivationDialog } from './activation-dialog.tsx'
import { type Availability, availabilityQuery } from './keys.ts'
import { availabilityStatus, capsOf, grantPath } from './model.ts'
import { RefusalList } from './refusals.tsx'

/**
 * The break-glass block of a denied plan (walkthrough UXT-4: the plan said
 * "break-glass can override it" while activation was refused). It shows only
 * when the plan names a rule break-glass can override, and it says what the
 * availability read answers for this person now: activate (with what
 * notification), re-plan under a grant they already hold, or not available
 * with each reason and what to do. "Re-plan under my grant" makes a new plan
 * of the same bundles under the grant and opens its review page; it is
 * applied there, with a fresh proof and its approvals.
 */
export function overridableRulesOf(plan: PlanSource): readonly string[] {
  const failed = (plan.policyRules ?? [])
    .filter((rule) => rule.overridableByBreakGlass === true && rule.result !== 'pass')
    .map((rule) => rule.id)
  const required = plan.requirements.flatMap((r) =>
    r.kind === 'break_glass' && 'rules' in r ? (r.rules as readonly string[]) : [],
  )
  return [...new Set([...failed, ...required])]
}

export function BreakGlassPlanPanel({ plan }: { readonly plan: PlanSource }): ReactNode {
  const rules = overridableRulesOf(plan)
  const open =
    plan.state === 'denied' ||
    plan.decision === 'deny' ||
    plan.requirements.some((r) => r.kind === 'break_glass')
  if (rules.length === 0 || !open) return null
  return <Panel plan={plan} rules={rules} />
}

/** Makes the new plan under a grant from the availability's re-plan request and opens it. */
export function useReplan(): (
  replan: NonNullable<Availability['replan']>,
  target: string,
  grantId: string,
) => Promise<void> {
  const { client } = useApi()
  const createPlan = usePlanAction()
  return useCallback(
    async (replan, target, grantId) => {
      await createPlan(() =>
        client.operation('planMigrations', {
          params: { target },
          body: {
            migrationIds: replan.body.migrationIds,
            ...(replan.body.defaults === undefined
              ? {}
              : { defaults: replan.body.defaults as never }),
            breakGlassGrantId: grantId,
          },
        }),
      )
    },
    [client, createPlan],
  )
}

function Panel({
  plan,
  rules,
}: {
  readonly plan: PlanSource
  readonly rules: readonly string[]
}): ReactNode {
  const { client } = useApi()
  const navigate = useNavigate()
  const headingId = useId()
  const replan = useReplan()
  const [dialog, setDialog] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()
  const byPlan = useQuery(availabilityQuery(client, 'plan', plan.id))
  // A plan the person did not make (an agent's under another grant, a colleague's) is not
  // theirs to re-plan; the availability for the target still says whether they could activate.
  const notMine = byPlan.error instanceof ApiError && byPlan.error.code === 'PLAN_NOT_FOUND'
  const targetId = plan.subject.targetId ?? null
  const byTarget = useQuery({
    ...availabilityQuery(client, 'target', targetId ?? ''),
    enabled: notMine && targetId !== null,
  })
  const read = notMine ? byTarget : byPlan

  let body: ReactNode
  if (read.isPending) {
    body = (
      <p className="m-0 text-sm" role="status">
        {t('breakGlass.panel.loading')}
      </p>
    )
  } else if (read.isError) {
    body = (
      <div className="flex flex-col gap-2">
        <p className="m-0 text-sm text-destructive" role="alert">
          {t('breakGlass.panel.failed', { reason: describeError(read.error) })}
        </p>
        <div>
          <Button type="button" variant="default" size="tiny" onClick={() => void read.refetch()}>
            {t('breakGlass.panel.retry')}
          </Button>
        </div>
      </div>
    )
  } else {
    const av = read.data
    const status = availabilityStatus(av)
    const canReplan = !notMine && av.replan !== null
    const doReplan = (grantId: string): void => {
      if (av.replan === null) return
      setPending(true)
      setFailure(undefined)
      replan(av.replan, av.target.targetId, grantId)
        .catch((error: unknown) => setFailure(describeError(error)))
        .finally(() => setPending(false))
    }
    body = (
      <div className="flex flex-col gap-3">
        {status.kind === 'usable' ? (
          <>
            <p className="m-0 text-sm">
              {t('breakGlass.panel.usable', {
                grant: status.grantId,
                until: formatUtc(status.expiresAt) ?? status.expiresAt,
                uses:
                  status.usesLeft === null
                    ? t('breakGlass.panel.usesUnlimited')
                    : t('breakGlass.panel.usesLeft', { n: status.usesLeft }),
              })}
            </p>
            {canReplan ? (
              <>
                <p className="m-0 text-xs text-foreground-light">
                  {t('breakGlass.panel.replanBody')}
                </p>
                <div>
                  <Button
                    type="button"
                    variant="primary"
                    loading={pending}
                    onClick={() => doReplan(status.grantId)}
                  >
                    {t('breakGlass.panel.replan')}
                  </Button>
                </div>
              </>
            ) : (
              <p className="m-0 text-xs text-foreground-light">
                {notMine ? t('breakGlass.panel.agentPlan') : t('breakGlass.panel.replanNone')}
              </p>
            )}
          </>
        ) : status.kind === 'waiting' ? (
          <p className="m-0 text-sm" data-waiting="">
            {t('breakGlass.panel.waiting', {
              grant: status.grantId,
              opens: formatUtc(status.opensAt) ?? status.opensAt,
            })}
          </p>
        ) : status.kind === 'available' ? (
          <>
            <p className="m-0 text-sm">
              {status.degraded
                ? t('breakGlass.panel.availableDegraded', {
                    target: av.target.path,
                    minutes: capsOf(av, true).maxMinutes,
                    uses: capsOf(av, true).maxUses,
                  })
                : t('breakGlass.panel.available', { target: av.target.path })}
            </p>
            {notMine ? (
              <p className="m-0 text-xs text-foreground-light">{t('breakGlass.panel.agentPlan')}</p>
            ) : null}
            <div>
              <Button type="button" variant="warning" onClick={() => setDialog(true)}>
                {t('breakGlass.panel.activate')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="m-0 text-sm font-medium">{t('breakGlass.panel.unavailable')}</p>
            {status.kind === 'unavailable' ? <RefusalList refusals={status.refusals} /> : null}
          </>
        )}
        {failure === undefined ? null : (
          <p className="m-0 text-sm text-destructive" role="alert">
            {failure}
          </p>
        )}
        <ActivationDialog
          open={dialog}
          onOpenChange={setDialog}
          subject={notMine ? { target: av.target.targetId } : { plan: plan.id }}
          onReplan={
            canReplan && av.replan !== null
              ? (grantId) =>
                  replan(
                    av.replan as NonNullable<Availability['replan']>,
                    av.target.targetId,
                    grantId,
                  )
              : undefined
          }
          onOpenGrant={(grantId) => {
            const path = grantPath(grantId)
            if (path !== undefined) navigate(path)
          }}
        />
      </div>
    )
  }

  return (
    <section
      aria-labelledby={headingId}
      data-break-glass-panel=""
      className="flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
    >
      <h2 id={headingId} className="m-0 text-sm font-medium text-foreground">
        {t('breakGlass.panel.title')}
      </h2>
      <p className="m-0 text-sm text-foreground-light">
        {t('breakGlass.panel.canOverride', { rules: rules.join(', ') })}
      </p>
      {body}
    </section>
  )
}
