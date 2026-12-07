import type { ApprovalQueueItem } from '@exponetdb/sdk/operations'
import { formatRemaining, type PlanCheck, usePlanClock } from '@exponetdb/ui-data'
import { formatUtc, useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { useRenderAt } from './clock.ts'
import { grantPath } from './model.ts'

/** The break-glass grant a plan was made under, as the plan read and the approval queue send it. */
export type PlanBreakGlass = NonNullable<ApprovalQueueItem['breakGlass']>

/**
 * Whether an approval of a plan made under a grant can still be given (UXT-4 N3): the server's
 * `approvable` at the read, and no longer once the grant's end has passed on this clock, so
 * Approve goes away at the end instead of after a typed path and a passkey that the server then
 * refuses (`BREAK_GLASS_GRANT_ENDED`). The server decides again on every approval.
 */
export function grantApprovable(grant: PlanBreakGlass | undefined, now: number): boolean {
  if (grant === undefined) return true
  if (!grant.approvable) return false
  const end = Date.parse(grant.expiresAt)
  return !Number.isFinite(end) || end > now
}

/**
 * Why no approval is offered for a plan made under a grant, or undefined while one can be given:
 * `ended` (revoked or past its end) or `unusable` (the server refuses it while its time box still
 * runs, such as when its holder lost the owner role; REV-BGUI R3-2, R4-1).
 */
export type GrantRefusal = 'ended' | 'unusable'

export function grantRefusal(
  grant: PlanBreakGlass | undefined,
  now: number,
): GrantRefusal | undefined {
  if (grant === undefined || grantApprovable(grant, now)) return undefined
  return stillRunning(grant, now) ? 'unusable' : 'ended'
}

/** `grantRefusal` that re-renders its caller at the grant's end. */
export function useGrantRefusal(grant: PlanBreakGlass | undefined): GrantRefusal | undefined {
  const now = useRenderAt(grant === undefined ? [] : [grant.expiresAt])
  return grantRefusal(grant, now)
}

function until(grant: PlanBreakGlass): string {
  return formatUtc(grant.expiresAt) ?? grant.expiresAt
}

function GrantLink({ grantId }: { readonly grantId: string }): ReactNode {
  const Link = useLinkComponent()
  const path = grantPath(grantId)
  if (path === undefined) return null
  return (
    <Link href={path} className="text-sm underline underline-offset-2 focus-ring">
      {t('breakGlass.plan.openGrant')}
    </Link>
  )
}

/**
 * The plan's row for the grant it was made under (UXT-4 N3), in "Before it can run": when the
 * grant ends and that an approval is accepted only until then; once it ended, that an approval
 * is refused and what to do instead (the remediation of `BREAK_GLASS_GRANT_ENDED`). After the
 * plan was applied (`progressed`) the grant's end no longer holds the plan up.
 */
export function breakGlassGrantCheck(
  grant: PlanBreakGlass | undefined,
  now: number,
  progressed: boolean,
): PlanCheck | undefined {
  if (grant === undefined) return undefined
  const base = {
    id: 'break-glass',
    title: t('breakGlass.plan.check'),
    action: <GrantLink grantId={grant.grantId} />,
    data: { 'data-grant': grant.grantId, 'data-grant-state': grant.state },
  } as const
  if (progressed) {
    return {
      ...base,
      state: 'passed',
      line: t('breakGlass.plan.applied', { grant: grant.grantId, until: until(grant) }),
    }
  }
  const end = Date.parse(grant.expiresAt)
  if (grantApprovable(grant, now)) {
    return {
      ...base,
      state: 'waiting',
      line: t(grant.state === 'used_up' ? 'breakGlass.plan.usedUp' : 'breakGlass.plan.active', {
        grant: grant.grantId,
        until: until(grant),
        time: Number.isFinite(end) ? formatRemaining(end - now) : '?',
      }),
    }
  }
  return {
    ...base,
    state: 'blocked',
    line: t(endedKey(grant, now), { grant: grant.grantId, until: until(grant) }),
    children: <p className="m-0">{t('breakGlass.plan.endedFix')}</p>,
  }
}

/**
 * Why an approval under the grant is refused: revoked; ended at its time box; or, while the time
 * box still runs, the server no longer lets it be used (its holder lost the owner role, REV-BGUI
 * R3-2), which is not an end and is not worded as one.
 */
function endedKey(
  grant: PlanBreakGlass,
  now: number,
): 'breakGlass.plan.revoked' | 'breakGlass.plan.ended' | 'breakGlass.plan.unusable' {
  if (grant.state === 'revoked') return 'breakGlass.plan.revoked'
  return stillRunning(grant, now) ? 'breakGlass.plan.unusable' : 'breakGlass.plan.ended'
}

/** The grant's time box has not ended on this clock, although no approval is accepted. */
function stillRunning(grant: PlanBreakGlass, now: number): boolean {
  const end = Date.parse(grant.expiresAt)
  return grant.state !== 'revoked' && grant.state !== 'expired' && Number.isFinite(end) && end > now
}

/** `breakGlassGrantCheck` on a clock that ticks until the grant's end (the time left). */
export function useBreakGlassGrantCheck(
  grant: PlanBreakGlass | undefined,
  progressed: boolean,
): PlanCheck | undefined {
  const end = grant === undefined ? Number.NaN : Date.parse(grant.expiresAt)
  const tick = usePlanClock(undefined, Number.isFinite(end) ? end : null)
  // The row flips at the end itself, with the Approve gate (`useGrantRefusal`), not up to a
  // tick of the per-second clock later.
  const flip = useRenderAt(grant === undefined ? [] : [grant.expiresAt])
  return breakGlassGrantCheck(grant, Math.max(tick, flip), progressed)
}

/** The approvals row's line for a plan made under a grant (UXT-4 N3, F11). */
export function ApprovalGrantLine({
  grant,
  open,
}: {
  readonly grant: PlanBreakGlass
  /** Whether it can still be approved (`grantApprovable` on the queue's clock). */
  readonly open: boolean
}): ReactNode {
  // Only the server's word can make a grant unusable before its end; the row follows the server.
  const unusable = !open && grant.approvable === false && stillRunning(grant, Date.now())
  return (
    <span
      className={open ? 'text-warning-600' : 'text-destructive'}
      data-approval-grant={open ? 'open' : unusable ? 'unusable' : 'ended'}
    >
      {open
        ? t('breakGlass.approvals.until', { until: until(grant) })
        : unusable
          ? t('breakGlass.approvals.unusable')
          : t('breakGlass.approvals.ended')}
    </span>
  )
}
