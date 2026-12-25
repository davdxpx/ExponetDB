import type { InstallationHealth } from '@exponetdb/sdk/operations'
import { Card, cn } from '@exponetdb/ui'
import { ReadableView } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { ControlPlaneParts } from './control-plane-parts.tsx'
import { HealthChip } from './health.tsx'
import { controlPlaneQuery } from './keys.ts'
import { componentName, reasonText } from './verdict.ts'

const CP_CHIP = { operational: 'healthy', degraded: 'degraded', down: 'unhealthy' } as const

/**
 * How ExponetDB itself is doing (C-29: the Control Plane's health is not a target's): the overall
 * state, then its parts in words (`ControlPlaneParts`), and the parts it could not observe, which
 * are never shown as healthy.
 */
export function ControlPlane({ className }: { readonly className?: string }): ReactNode {
  // The health read is a `nodes.read` read: without it the overview says so quietly instead of
  // a red failure card (UXT-1 round 2 F-16). The server decides every request.
  const canRead = holdsForAll(useMe(), 'nodes.read')
  if (!canRead) {
    return (
      <section aria-labelledby="fleet-cp" className={cn('flex min-w-0 flex-col gap-3', className)}>
        <h2 id="fleet-cp" className="m-0 text-base font-medium">
          {t('fleet.cp.title')}
        </h2>
        <p className="m-0 text-sm text-foreground-light" data-cp-not-permitted="true">
          {t('fleet.cp.notPermitted')}
        </p>
      </section>
    )
  }
  return <ControlPlaneRead className={className} />
}

function ControlPlaneRead({ className }: { readonly className?: string }): ReactNode {
  const { client } = useApi()
  const health = useQuery(controlPlaneQuery(client))
  return (
    <section aria-labelledby="fleet-cp" className={cn('flex min-w-0 flex-col gap-3', className)}>
      <h2 id="fleet-cp" className="m-0 text-base font-medium">
        {t('fleet.cp.title')}
      </h2>
      <ReadableView
        readable={toReadable(health, {
          missing: (value) =>
            (value.unobserved ?? []).length === 0
              ? undefined
              : (value.unobserved ?? []).map((u) =>
                  // Plain text: a word the page does not know has its hidden characters marked.
                  t('fleet.cp.unobserved.row', {
                    component: componentName(u.component),
                    reason: reasonText(u.reason),
                  }),
                ),
        })}
        what={t('fleet.cp.what')}
        onRetry={() => void health.refetch()}
        onRefresh={() => void health.refetch()}
        busy={health.isFetching}
        headingLevel={3}
        ready={(value, read) => (
          <ControlPlaneBody health={value} bannerSaysWhy={read.state === 'partial'} />
        )}
      />
    </section>
  )
}

function ControlPlaneBody({
  health,
  bannerSaysWhy,
}: {
  readonly health: InstallationHealth
  /** The banner above names each missing part with its reason; that of an old value does not. */
  readonly bannerSaysWhy: boolean
}): ReactNode {
  const unobserved = health.unobserved ?? []
  return (
    <Card className="flex flex-col">
      <p className="m-0 flex items-center gap-2 border-b px-4 py-3 text-sm">
        <HealthChip state={CP_CHIP[health.state]} />
        <span>{t('fleet.cp.state', { state: t(`fleet.cp.state.${health.state}`) })}</span>
      </p>
      {health.components.length === 0 ? (
        <p className="m-0 px-4 py-3 text-sm text-foreground-light">{t('fleet.cp.none')}</p>
      ) : (
        <ControlPlaneParts components={health.components} />
      )}
      {unobserved.length === 0 ? null : (
        <div data-unobserved className="flex flex-col gap-1 border-t border-strong px-4 py-3">
          <h3 className="m-0 text-sm font-medium">{t('fleet.cp.unobserved.title')}</h3>
          <p className="m-0 text-xs text-foreground-light">{t('fleet.cp.unobserved.body')}</p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
            {unobserved.map((u) => (
              <li key={u.component} className="flex flex-wrap items-center gap-2">
                <HealthChip state="unknown" />
                <span className="min-w-0 flex-1 break-words">{componentName(u.component)}</span>
                {bannerSaysWhy ? null : (
                  <span className="w-full text-xs text-foreground-light wrap-anywhere">
                    {reasonText(u.reason)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  )
}
