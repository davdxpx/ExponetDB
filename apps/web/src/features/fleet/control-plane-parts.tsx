import type { InstallationHealth } from '@exponetdb/sdk/operations'
import { cn } from '@exponetdb/ui'
import { ObservedTime } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { inlineName } from '../consent/inline-name.ts'
import { HealthChip } from './health.tsx'
import { componentName, honestReasons, reasonTexts } from './verdict.ts'

type Component = InstallationHealth['components'][number]

const CHIP: Readonly<Record<Component['state'], string>> = {
  operational: 'healthy',
  degraded: 'degraded',
  down: 'unhealthy',
}

const SOURCES: Readonly<Record<string, MessageKey>> = {
  live: 'fleet.cp.source.live',
  sampled: 'fleet.cp.source.sampled',
  cached: 'fleet.cp.source.cached',
  agent_reported: 'fleet.cp.source.agentReported',
  inferred: 'fleet.cp.source.inferred',
}

/** How the state is known, in words; a source the page does not know is shown as it came. */
function sourceText(source: string): string {
  const key = Object.hasOwn(SOURCES, source) ? SOURCES[source] : undefined
  return key === undefined ? (inlineName(source, 24) ?? '') : t(key)
}

/** The oldest observation; a time that cannot be read counts as the oldest. */
function oldest(components: readonly Component[]): string {
  const at = (component: Component) => {
    const ms = Date.parse(component.observedAt)
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms
  }
  return components.reduce((a, b) => (at(b) < at(a) ? b : a)).observedAt
}

/**
 * The parts of ExponetDB in plain words: what is not operational stands open with its reasons;
 * what is operational is counted in one line that opens. Only the server's own word `operational`
 * puts a part into that line.
 */
export function ControlPlaneParts({
  components,
}: {
  readonly components: readonly Component[]
}): ReactNode {
  const good = components.filter((component) => component.state === 'operational')
  const rest = components.filter((component) => component.state !== 'operational')
  return (
    <>
      {rest.length === 0 ? null : (
        <ul aria-label={t('fleet.cp.rest')} className="m-0 flex list-none flex-col p-0">
          {rest.map((component) => (
            <Part key={component.component} component={component} />
          ))}
        </ul>
      )}
      {good.length === 0 ? null : (
        <details data-operational={good.length} className={cn(rest.length > 0 && 'border-t')}>
          <summary className="cursor-pointer px-4 py-3 text-sm focus-inset">
            {t(rest.length === 0 ? 'fleet.cp.good.all' : 'fleet.cp.good', { count: good.length })}{' '}
            <span className="text-xs text-foreground-lighter">
              {t('fleet.cp.oldest')} <ObservedTime observedAt={oldest(good)} />
            </span>
          </summary>
          <ul
            aria-label={t('fleet.cp.caption')}
            className="m-0 flex list-none flex-col border-t p-0"
          >
            {good.map((component) => (
              <Part key={component.component} component={component} />
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

function Part({ component }: { readonly component: Component }): ReactNode {
  const reasons = reasonTexts(honestReasons(component.reasons ?? []))
  return (
    <li
      data-component={component.component}
      className="flex flex-wrap items-start gap-x-3 gap-y-1 border-b px-4 py-2.5 text-sm last:border-b-0"
    >
      <span className="min-w-0 break-words">{componentName(component.component)}</span>
      <HealthChip state={CHIP[component.state]} />
      <span className="ml-auto text-xs text-foreground-lighter">
        {sourceText(component.source)}
        {', '}
        <ObservedTime observedAt={component.observedAt} />
      </span>
      {reasons.length === 0 ? null : (
        <span className="flex w-full min-w-0 flex-col gap-0.5 text-xs text-foreground-light wrap-anywhere">
          {reasons.map((reason) => (
            <span key={reason}>{reason}</span>
          ))}
        </span>
      )}
    </li>
  )
}
