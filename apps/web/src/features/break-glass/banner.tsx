import { Button } from '@exponetdb/ui'
import { formatUtc, useLinkComponent } from '@exponetdb/ui-patterns'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { holds } from '../access/fields.tsx'
import { targetOfPathname } from '../target/params.ts'
import { useRenderAt } from './clock.ts'
import {
  BANNER_REFRESH_MS,
  breakGlassKeys,
  type GrantRecord,
  type InProductNotification,
  myGrantsQuery,
  notificationsQuery,
  targetGrantsQuery,
} from './keys.ts'
import {
  activatePath,
  bannerOrder,
  grantPath,
  notificationText,
  usesOf,
  waitsUntil,
} from './model.ts'
import { RevokeGrantButton } from './revoke.tsx'

/**
 * The app-wide break-glass banner (break-glass.md §8.9 (2); decision D-1:
 * "never silent"). Above every signed-in page, in this order:
 *
 * 1. For the activator: each of their active grants, "active on X until T,
 *    n of m uses" (or "waits until T" in its objection window), with Revoke (no re-authentication: reducing privilege is
 *    never blocked).
 * 2. For every person with unacknowledged in-product notifications (every
 *    owner and admin after an activation; escalations, revocations,
 *    reviews due and overdue): the most urgent one in one sentence, with
 *    Acknowledge, and how many more wait in the inbox.
 * 3. On a target's pages, for owners and admins: the active grants on that
 *    target (how many, until when, which rules), never the reason.
 *
 * A read the server does not offer (404) or the person may not make shows
 * nothing; any other failed read says so in one line and never reads as
 * "no break-glass" (C-28).
 */
export function BreakGlassBanner({ pathname }: { readonly pathname: string }): ReactNode {
  const me = useMe()
  const target = targetOfPathname(pathname)
  const manager = holdsForAll(me, 'policy.manage')
  return (
    <div className="flex flex-col empty:hidden" data-break-glass-banner="">
      {holds(me, 'breakglass.activate') ? <OwnGrants /> : null}
      {/* The inbox is the owners' and admins' (policy.manage); activators are owners. */}
      {manager ? <Notifications manager={manager} /> : null}
      {target === undefined ? null : (
        <TargetGrants
          path={target.path}
          manager={manager}
          canActivate={holds(me, 'breakglass.activate')}
          overview={pathname.replace(/\/$/, '') === `/t/${target.path}`}
        />
      )}
    </div>
  )
}

/** Whether a failed banner read is worth a line: not for a route the server lacks or a read not permitted. */
function shows(error: unknown): boolean {
  const kind = classifyFailure(error).kind
  return kind !== 'not_found' && kind !== 'not_permitted' && kind !== 'session'
}

function Failed({ error }: { readonly error: unknown }): ReactNode {
  if (!shows(error)) return null
  return (
    <p
      className="m-0 border-b border-default bg-surface-100 px-4 py-1.5 text-xs text-foreground-light"
      data-banner="failed"
    >
      {t('breakGlass.banner.failed', { reason: describeError(error) })}
    </p>
  )
}

const STRIP_WARNING =
  'flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning-500 bg-warning/10 px-4 py-2 text-sm text-foreground'
const STRIP_NEUTRAL =
  'flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-default bg-surface-100 px-4 py-2 text-sm text-foreground'

/** Moves focus to the page after a strip that held the focused control went away (a revoke). */
function focusPage(): void {
  document.getElementById('content')?.focus()
}

function OwnGrants(): ReactNode {
  const { client } = useApi()
  const read = useQuery({ ...myGrantsQuery(client, 'active'), refetchInterval: BANNER_REFRESH_MS })
  const items = read.data?.items ?? []
  const now = useRenderAt(items.map((grant) => grant.expiresAt))
  if (read.isError) return <Failed error={read.error} />
  const active = items.filter(
    (grant) => grant.state === 'active' && Date.parse(grant.expiresAt) > now,
  )
  if (active.length === 0) return null
  return (
    <section aria-label={t('breakGlass.banner.label')} data-banner="mine">
      {active.map((grant) => (
        <div key={grant.grantId} className={STRIP_WARNING} data-banner-grant={grant.grantId}>
          <p className="m-0 min-w-0 flex-1" role="status" aria-live="polite">
            <OwnGrantText grant={grant} />
          </p>
          <RevokeGrantButton
            grantId={grant.grantId}
            target={grant.target.path}
            own
            label={t('breakGlass.banner.revoke')}
            focusAfterRevoke={focusPage}
          />
        </div>
      ))}
    </section>
  )
}

function OwnGrantText({ grant }: { readonly grant: GrantRecord }): ReactNode {
  const opensAt = waitsUntil(grant)
  const until = formatUtc(grant.expiresAt) ?? grant.expiresAt
  return opensAt === undefined
    ? t('breakGlass.banner.mine', { target: grant.target.path, until, uses: usesOf(grant) })
    : t('breakGlass.banner.mineWaiting', {
        target: grant.target.path,
        opens: formatUtc(opensAt) ?? opensAt,
        until,
      })
}

/** An activation notice about the viewer's own activation. */
function ownActivation(n: InProductNotification, viewer: string): boolean {
  return n.kind === 'breakglass.activated' && n.subject.activatedBy?.identityId === viewer
}

function Notifications({ manager }: { readonly manager: boolean }): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const Link = useLinkComponent()
  const queryClient = useQueryClient()
  const [failure, setFailure] = useState<string | undefined>()
  const [pending, setPending] = useState(false)
  const read = useQuery({
    ...notificationsQuery(client, 'unacknowledged'),
    refetchInterval: BANNER_REFRESH_MS,
  })
  if (read.isError) return <Failed error={read.error} />
  const unread = (read.data?.items ?? []).filter((n) => n.acknowledgedAt === null)
  // The activator's own activation notice is not stacked under their own grant's strip (UXT-4
  // N10): the strip says the same; the notice stays in the inbox to acknowledge there.
  const items = bannerOrder(unread.filter((n) => !ownActivation(n, me.identity.id)))
  const first = items[0]
  if (first === undefined) return null
  const hidden = unread.length - items.length
  const more = Math.max((read.data?.unacknowledged ?? unread.length) - hidden, items.length) - 1
  const grant = first.subject.grantId === null ? undefined : grantPath(first.subject.grantId)
  const urgent = first.kind === 'breakglass.activated' || first.kind === 'breakglass.escalated'
  const acknowledge = (): void => {
    setPending(true)
    setFailure(undefined)
    client
      .operation('acknowledgeMyNotification', { params: { notification: first.notificationId } })
      .then(() => queryClient.invalidateQueries({ queryKey: breakGlassKeys.all }))
      .then(focusPage)
      .catch((error: unknown) => setFailure(describeError(error)))
      .finally(() => setPending(false))
  }
  return (
    <section
      aria-label={t('breakGlass.banner.label')}
      className={urgent ? STRIP_WARNING : STRIP_NEUTRAL}
      data-banner="notification"
      data-kind={first.kind}
    >
      {/* A polite live region: a new activation or escalation is announced when it arrives. */}
      <p className="m-0 min-w-0 flex-1 basis-full sm:basis-0" role="status" aria-live="polite">
        {notificationText(first, me.identity.id, (iso) => formatUtc(iso) ?? iso)}
        {more > 0 ? (
          <>
            {' '}
            <Link
              href="/settings/notifications"
              className="underline underline-offset-2 focus-ring"
            >
              {t('breakGlass.banner.more', { n: more })}
            </Link>
          </>
        ) : null}
      </p>
      {manager && grant !== undefined ? (
        <Link href={grant} className="text-sm underline underline-offset-2 focus-ring">
          {t('breakGlass.banner.open')}
        </Link>
      ) : null}
      <Button type="button" variant="default" size="tiny" loading={pending} onClick={acknowledge}>
        {t('breakGlass.banner.acknowledge')}
      </Button>
      {failure === undefined ? null : (
        <p className="m-0 w-full text-xs text-destructive" role="alert">
          {failure}
        </p>
      )}
    </section>
  )
}

function TargetGrants({
  path,
  manager,
  canActivate,
  overview,
}: {
  readonly path: string
  readonly manager: boolean
  readonly canActivate: boolean
  readonly overview: boolean
}): ReactNode {
  const { client } = useApi()
  const Link = useLinkComponent()
  const read = useQuery({ ...targetGrantsQuery(client, path), enabled: manager })
  if (manager && read.isError) return <Failed error={read.error} />
  // A grant in its objection window overrides nothing yet.
  const active = (read.data?.items ?? []).filter(
    (grant) => grant.state === 'active' && waitsUntil(grant) === undefined,
  )
  if (active.length === 0) {
    // The way into an activation from a target: on its overview, for a person who may activate.
    return canActivate && overview ? (
      <p className="m-0 border-b border-default px-4 py-1.5 text-xs" data-banner="target-activate">
        <Link
          href={activatePath(path)}
          className="text-foreground-light underline underline-offset-2 focus-ring"
        >
          {t('breakGlass.banner.targetActivate')}
        </Link>
      </p>
    ) : null
  }
  const until =
    active
      .map((grant) => grant.expiresAt)
      .sort()
      .at(-1) ?? ''
  const rules = [...new Set(active.flatMap((grant) => grant.rules))].join(', ')
  return (
    <section
      aria-label={t('breakGlass.banner.label')}
      className={STRIP_WARNING}
      data-banner="target"
    >
      <p className="m-0 min-w-0 flex-1">
        {t('breakGlass.banner.target', {
          until: formatUtc(until) ?? until,
          n: active.length,
          rules,
        })}
      </p>
    </section>
  )
}
