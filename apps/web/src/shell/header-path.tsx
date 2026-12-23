import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  cn,
} from '@exponetdb/ui'
import { type PageBreadcrumbItem, useLinkComponent } from '@exponetdb/ui-patterns'
import { useRouterState } from '@tanstack/react-router'
import { Fragment, type ReactNode, useMemo } from 'react'
import { ACCOUNT_TABS } from '../features/account/account-area.tsx'
import { isRecoverySession } from '../features/account/account-model.ts'
import { t } from '../lib/i18n/i18n.ts'
import { useMe } from '../lib/session/guard.tsx'
import { offeredPermissions } from '../lib/session/holds-at.ts'
import { breadcrumbTrail, fleetPath, pageId } from './breadcrumb-trail.ts'
import { PathSeparator } from './path-separator.tsx'

/**
 * Where the page is, in the header of every page outside a database: the installation, the
 * section, the page and, on a detail page, its id ("ExponetDB / Changes / Plans / pln_…"). Each
 * step above the page leads there, so the way back up is in the same place on every page and stays
 * while the page scrolls. On a phone two steps have the room: the page, and the one above it to go
 * back to; the mark before them leads to the fleet. An id is too long for a narrow header, which
 * ends at its list, and the id stands whole above the page (`breadcrumbs.tsx`).
 */
export function HeaderPath({
  level,
  pathname,
}: {
  readonly level: 'fleet' | 'account'
  readonly pathname: string
}): ReactNode {
  const Link = useLinkComponent()
  const me = useMe()
  const match = useRouterState({ select: (state) => state.matches.at(-1) })
  const held = useMemo(() => offeredPermissions(me), [me])
  // The router serves an address with a slash at its end as the same page.
  const path = pathname.replace(/(?<=.)\/+$/, '')
  const steps =
    level === 'account'
      ? accountPath(path, isRecoverySession(me))
      : fleetPath(
          path,
          match === undefined ? undefined : breadcrumbTrail(match.routeId, match.params),
          held,
        )
  const last = steps.length - 1
  // The step that is an id: only a wide header has room for it.
  const idStep =
    match !== undefined && pageId(match.routeId, match.params) !== undefined ? last : undefined
  const phoneLast = idStep === undefined ? last : last - 1
  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="flex-nowrap gap-1 sm:gap-1">
        <Separator className={cn(steps.length > 0 && 'max-md:hidden')} />
        <BreadcrumbItem className={cn('shrink-0', steps.length > 0 && 'max-md:hidden')}>
          <Link href="/" className={cn(STEP, 'font-medium text-foreground')}>
            {t('app.name')}
          </Link>
        </BreadcrumbItem>
        {steps.map((step, index) => {
          const hidden = index < phoneLast - 1 && 'max-md:hidden'
          return (
            <Fragment key={`${step.href ?? ''}|${step.label}`}>
              <Separator className={cn(index === idStep ? 'max-lg:hidden' : hidden)} />
              {/* The way back stays readable; only a long name in it (a project) gives way. */}
              <BreadcrumbItem
                className={cn(
                  index === last ? LAST_STEP : parentStep(step.label),
                  index === idStep ? 'max-lg:hidden' : hidden,
                )}
              >
                <Step step={step} current={index === last} />
              </BreadcrumbItem>
            </Fragment>
          )
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

const LAST_STEP = 'min-w-0 md:min-w-28'
/** The names of the navigation are shorter than this; a project's `product/project` may not be. */
const LONG_NAME = 24
const parentStep = (label: string): string =>
  cn('max-md:max-w-32 max-md:shrink-0', label.length > LONG_NAME ? 'min-w-24' : 'shrink-0')

const STEP = 'block truncate rounded-md px-1 text-sm focus-ring'

function Separator({ className }: { readonly className?: string }): ReactNode {
  return (
    <BreadcrumbSeparator className={cn('[&>svg]:size-4', className)}>
      <PathSeparator />
    </BreadcrumbSeparator>
  )
}

/** One step: a link to a page above this one, the page itself, or a section that has no page. */
function Step({
  step,
  current,
}: {
  readonly step: PageBreadcrumbItem
  readonly current: boolean
}): ReactNode {
  const Link = useLinkComponent()
  if (step.href !== undefined) {
    return (
      <BreadcrumbLink asChild>
        <Link href={step.href} className={STEP}>
          {step.label}
        </Link>
      </BreadcrumbLink>
    )
  }
  if (current) return <BreadcrumbPage className={STEP}>{step.label}</BreadcrumbPage>
  return <span className={STEP}>{step.label}</span>
}

/** The account and its page; a recovery session has one page, on every path of the area. */
function accountPath(pathname: string, recovery: boolean): readonly PageBreadcrumbItem[] {
  const account = { label: t('shell.account') }
  const tab = recovery ? undefined : ACCOUNT_TABS.find((entry) => entry.path === pathname)
  if (tab === undefined) return [account]
  return tab.path === '/account'
    ? [account, { label: tab.label() }]
    : [{ ...account, href: '/account' }, { label: tab.label() }]
}
