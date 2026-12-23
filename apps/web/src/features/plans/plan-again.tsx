import type { OperationRead } from '@exponetdb/sdk/operations'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import type { Me } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { isMigrationId, PLAN_MIGRATION_CAP } from '../migrations/bundle-model.ts'
import { CreatePlanButton } from './create-plan-button.tsx'
import type { PlanSource } from './plan-model.ts'
import { planBundlesOf } from './stored-files.tsx'

/** What planning the same migrations again sends; `undefined` when the plan is no case for it. */
export interface PlanAgain {
  readonly target: string
  readonly projectId: string
  readonly targetId: string
  readonly body: { readonly migrationIds: string[]; readonly forwardFixFor?: string[] }
}

/**
 * A plan that ended without its migrations having run can be made again in one step: it expired,
 * went stale, was denied or withdrawn, or its operation ended and the server says to plan again.
 * A used plan whose operation did something is no such case: the operation page names what fits.
 */
export function planAgainOf(
  plan: Pick<PlanSource, 'kind' | 'state' | 'change' | 'subject'>,
  operation: Pick<OperationRead, 'nextAction'> | undefined,
): PlanAgain | undefined {
  if (plan.kind !== 'migration.apply' || plan.state === 'active') return undefined
  if (plan.state === 'consumed' && operation?.nextAction !== 'replan') return undefined
  const bundles = planBundlesOf(plan)
  const { targetId } = plan.subject
  if (bundles === undefined || targetId == null) return undefined
  const migrationIds = bundles.items.map((item) => item.migrationId)
  if (migrationIds.length === 0 || migrationIds.length > PLAN_MIGRATION_CAP) return undefined
  const facts = (plan.change?.content as { readonly facts?: unknown } | undefined)?.facts
  const fixes = (facts as { readonly forwardFixFor?: unknown } | null | undefined)?.forwardFixFor
  const forwardFixFor = Array.isArray(fixes) ? fixes.filter(isMigrationId) : []
  return {
    target: targetId,
    targetId,
    projectId: bundles.projectId,
    body: { migrationIds, ...(forwardFixFor.length === 0 ? {} : { forwardFixFor }) },
  }
}

/** "Plan again": a new plan of the same migrations as they are stored now, opened for review. */
export function PlanAgainAction({
  again,
  me,
}: {
  readonly again: PlanAgain
  readonly me: Me
}): ReactNode {
  const { client } = useApi()
  if (!holdsAt(me, 'migrations.plan', { projectId: again.projectId, targetId: again.targetId })) {
    return null
  }
  return (
    <div data-plan-again className="flex min-w-0 flex-col items-start gap-2">
      <CreatePlanButton
        label={t('plans.again.button')}
        variant="primary"
        create={() =>
          client.operation('planMigrations', {
            params: { target: again.target },
            body: again.body,
          })
        }
      />
      <p className="m-0 text-xs text-foreground-light">{t('plans.again.hint')}</p>
    </div>
  )
}
