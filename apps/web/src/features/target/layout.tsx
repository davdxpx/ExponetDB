import { isProductionTier, readableValue } from '@exponetdb/ui-patterns'
import { useQueryClient } from '@tanstack/react-query'
import { Link, Outlet } from '@tanstack/react-router'
import { type ReactNode, useEffect, useMemo } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { SESSION_QUERY_KEY, useMe } from '../../lib/session/guard.tsx'
import { NotFoundPage } from '../../shell/not-found.tsx'
import { TimeText } from '../sign-in/time-text.tsx'
import { endedAccessFor } from './ended-access.ts'
import { EnvironmentCommands } from './environment-commands.tsx'
import { parseTargetParams, type TargetParams, type TargetRoute } from './params.ts'
import { useTarget } from './queries.ts'
import { rememberTarget } from './recent-storage.ts'
import { TargetScopeProvider } from './scope.tsx'
import { TargetSectionCommands } from './section-commands.tsx'

/**
 * The layout of every page below `/t/<product>/<project>/<environment>`
 * (information-architecture.md sections 2.2 and 3):
 *
 * - the three route parameters must match the slug grammar exactly, or the
 *   shell's "page not found" renders and nothing is requested (a parameter
 *   that failed is never rendered);
 * - the target is read once (`useTarget`); a `NOT_FOUND` answer renders the
 *   same "page not found", whether the target does not exist or is not
 *   visible to the person;
 * - the commands "Switch environment" and the commands that open a section
 *   of this target (the sections themselves are the shell's rail at the
 *   target's level, as Studio lists a project's products), and the page in an
 *   outlet keyed by the target's id, so switching environment remounts
 *   everything the page keeps for its target (tabs, filters, drafts);
 * - a target that was read is remembered as one of the person's recent
 *   databases (five at most, in this browser, under the person's id);
 * - on a production target the root carries `data-tier="production"`; the
 *   chip with the word "Production" is in the header's path and in each page
 *   title (a frame around the whole page is for plans only, design-system.md
 *   §4).
 *
 * Pages read the target from `useTargetScope()` and gate their content with
 * `ContentWrapper`; the layout itself renders the loading and failed states
 * of the target read only through that wrapper, never as "not found".
 */
export function TargetLayout({ params }: { readonly params: TargetParams }): ReactNode {
  const { product, project, environment } = params
  const target = useMemo(
    () => parseTargetParams({ product, project, environment }),
    [product, project, environment],
  )
  if (target === undefined) return <NotFoundPage hint={t('target.notFound.hint')} />
  return <ValidTargetLayout target={target} />
}

function ValidTargetLayout({ target }: { readonly target: TargetRoute }): ReactNode {
  const read = useTarget(target.path)
  const me = useMe()
  const identityId = me.identity.id
  const queryClient = useQueryClient()
  const value = readableValue(read.readable)
  const known = value !== undefined && !read.notFound
  // Only a target the server answered for is remembered, never a path someone typed.
  useEffect(() => {
    if (known) rememberTarget(identityId, target.path)
  }, [known, identityId, target.path])
  // A "not found" may be access that just ended: read `/me` afresh once, so its recent ends are current.
  useEffect(() => {
    if (read.notFound) void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY })
  }, [read.notFound, queryClient])
  if (read.notFound) {
    // Only an end of the person's own access is named (round 2, UXT-3 N-4); otherwise the
    // same "not found" for every path the server does not show, so existence is never told apart (UXT-3 F-7).
    const ended = endedAccessFor(me, target)
    if (ended !== undefined) return <AccessEndedPage binding={ended} />
    return <NotFoundPage hint={t('target.notFound.hint')} />
  }
  const production = value !== undefined && isProductionTier(value.tier)
  // The id once the target is known; its path until then, so a switch always remounts.
  const outletKey = value?.id ?? `path:${target.path}`
  return (
    <TargetScopeProvider
      value={{
        target,
        read: read.readable,
        refetch: read.refetch,
        fetching: read.fetching,
      }}
    >
      <div
        data-slot="target-layout"
        data-tier={value === undefined ? undefined : production ? 'production' : 'nonprod'}
        className="flex min-w-0 flex-col"
      >
        <EnvironmentCommands target={target} />
        <TargetSectionCommands target={target} />
        <div key={outletKey} data-slot="target-outlet" className="min-w-0 flex-1">
          <Outlet />
        </div>
      </div>
    </TargetScopeProvider>
  )
}

/**
 * "Your access ended": the person's own role binding that covered this path
 * ended recently. Only a target binding proves this path named a database
 * (REV-ACC R-19): under an ended global, product, project or environment
 * binding the path may never have existed, so the page says the access here
 * *may* have ended, names the binding that ended, and gives the same hint as
 * "page not found".
 */
function AccessEndedPage({
  binding,
}: {
  readonly binding: NonNullable<ReturnType<typeof endedAccessFor>>
}): ReactNode {
  const certain = binding.scope.kind === 'target'
  return (
    <div
      className="mx-auto flex max-w-xl flex-col gap-3 p-6"
      data-slot="access-ended"
      data-certain={certain ? 'true' : 'false'}
    >
      <h1 className="text-2xl font-semibold">
        {t(certain ? 'target.accessEnded.title' : 'target.accessEnded.maybe.title')}
      </h1>
      <p>
        {endedText(certain, binding.endReason === 'expired', {
          role: binding.roleId,
          scope: binding.scope.kind,
        })}{' '}
        {binding.revokedAt === null ? null : <TimeText value={binding.revokedAt} />}
      </p>
      <p className="text-foreground-light">
        {t(certain ? 'target.accessEnded.hint' : 'target.notFound.hint')}
      </p>
      <p className="flex flex-wrap gap-4">
        <Link to="/account" className="text-primary underline">
          {t('target.accessEnded.account')}
        </Link>
        <Link to="/" className="text-primary underline">
          {t('page.notFound.back')}
        </Link>
      </p>
    </div>
  )
}

function endedText(
  certain: boolean,
  expired: boolean,
  values: { readonly role: string; readonly scope: string },
): string {
  if (certain) {
    return expired
      ? t('target.accessEnded.expired', values)
      : t('target.accessEnded.removed', values)
  }
  return expired
    ? t('target.accessEnded.maybe.expired', values)
    : t('target.accessEnded.maybe.removed', values)
}
