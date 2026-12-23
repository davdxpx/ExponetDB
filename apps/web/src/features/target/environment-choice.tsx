import { cn } from '@exponetdb/ui'
import { type Readable, TierChip, useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { targetHref } from '../../shell/navigation.ts'
import type { Environment, EnvironmentList } from './environments.ts'
import type { TargetRoute } from './params.ts'

/**
 * The other environment of a page that compares two (`?to=<environment>`): only one of the
 * project's environments that the person may see; anything else is a named state, and nothing is
 * asked of the server.
 */
export function EnvironmentPicker({
  list,
  route,
  to,
  suffix,
}: {
  readonly list: EnvironmentList
  readonly route: TargetRoute
  readonly to: string | undefined
  /** The page below the target: `/compare`. */
  readonly suffix: string
}): ReactNode {
  const Link = useLinkComponent()
  const others = list.environments.filter((e) => e.slug !== route.environment)
  return (
    <ul className="m-0 flex list-none flex-wrap gap-2 p-0" data-compare-picker>
      {others.map((environment) => {
        const current = environment.slug === to
        return (
          <li key={environment.slug}>
            <Link
              href={`${targetHref(route, suffix)}?to=${environment.slug}`}
              aria-current={current ? 'page' : undefined}
              className={cn(
                'inline-flex items-center gap-2 rounded-md border border-default px-2 py-1 text-sm focus-ring hover:bg-surface-200',
                current && 'bg-surface-200 font-medium',
              )}
            >
              <span className="font-mono">{environment.slug}</span>
              {environment.tier === 'prod' ? (
                <TierChip tier="prod" name={environment.slug} />
              ) : null}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

/** The chosen environment handed to `children`, or why there is none. */
export function ChosenEnvironment({
  route,
  to,
  list,
  listRead,
  same,
  children,
}: {
  readonly route: TargetRoute
  readonly to: string | undefined
  readonly list: EnvironmentList | undefined
  readonly listRead: Readable<EnvironmentList>
  /** What to say when both are the same environment. */
  readonly same: string
  readonly children: (other: Environment) => ReactNode
}): ReactNode {
  if (to === undefined) {
    return (
      <p className="m-0 text-sm text-foreground-light" data-compare-state="pick">
        {t('compare.state.pick')}
      </p>
    )
  }
  if (to === route.environment) {
    return (
      <p className="m-0 text-sm" data-compare-state="same">
        {same}
      </p>
    )
  }
  if (list === undefined) {
    return (
      <p className="m-0 text-sm text-foreground-light" data-compare-state="unchecked">
        {listRead.state === 'failed'
          ? t('compare.state.listFailed', { environment: to })
          : t('compare.state.listLoading')}
      </p>
    )
  }
  const other = list.environments.find((e) => e.slug === to)
  if (other === undefined) {
    return (
      <p className="m-0 text-sm" data-compare-state="unknown-environment">
        {list.missing.length > 0
          ? t('compare.state.notListedPartial', { environment: to })
          : t('compare.state.notListed', { environment: to })}
      </p>
    )
  }
  return children(other)
}
