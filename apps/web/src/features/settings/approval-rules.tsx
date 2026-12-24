import { Badge, Button } from '@exponetdb/ui'
import { type ReactNode, useRef, useState } from 'react'
import type { ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { t } from '../../lib/i18n/i18n.ts'
import type { StatusLine } from '../access/status.tsx'

type ApprovalRules = NonNullable<ResponseOf<'getPolicySettings'>['approvals']>

/**
 * The approval rules in effect (maturation F-10, `approvals` of
 * `GET /policy-settings`): who may approve, whether a person may approve their
 * own plan, which changes need an approval, and who may change them. The
 * self-approval rule is changed through the existing policy plan; loosening it
 * is offered only to an owner (the server refuses anyone else through
 * `access.policy-safety` either way).
 */
export function ApprovalRulesSection({
  approvals,
  refusing,
  line,
  canManage,
}: {
  readonly approvals: ApprovalRules
  /** The rules whose number of approvals cannot be used, so that they refuse everything. */
  readonly refusing: number
  readonly line: StatusLine
  readonly canManage: boolean
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const self = approvals.selfApproval

  const toggleSelf = async (): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    line.clear()
    try {
      await createPlan(() =>
        client.operation('planPolicySettings', {
          body: {
            ruleId: self.ruleId,
            scopeKind: 'installation',
            scopeId: 'installation',
            params: { allowed: !self.allowed, criticalCoolingSeconds: self.criticalCoolingSeconds },
          },
        }),
      )
    } catch (failure) {
      line.fail(failure)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const asking = approvals.requirements.filter((rule) => rule.approvals > 0)
  const counts = asking.map((rule) => rule.approvals)
  const differing = approvals.requirements.filter((rule) => rule.targetOverrides > 0).length
  const seconds = self.criticalCoolingSeconds
  // Forbidding self-approval tightens (policy.manage); allowing it loosens (an owner).
  const mayToggle = canManage && (self.allowed || approvals.changeBy.callerIsOwner)
  return (
    <section
      aria-labelledby="policy-approvals-title"
      className="flex flex-col gap-4"
      data-slot="approval-rules"
    >
      <h2 id="policy-approvals-title" className="text-base font-medium text-foreground">
        {t('policies.approvals.title')}
      </h2>
      <dl className="grid grid-cols-1 divide-y divide-border rounded-lg border border-default bg-surface-100 md:grid-cols-3 md:divide-x md:divide-y-0">
        <Fact
          label={t('policies.approvals.approvers')}
          value={
            <span className="flex flex-wrap gap-1.5">
              {approvals.approvers.roles.map((role) => (
                <Badge key={role}>{role}</Badge>
              ))}
            </span>
          }
          note={t('policies.approvals.approvers.body', {
            permission: approvals.approvers.permission,
          })}
        />
        <Fact
          label={t('policies.approvals.required')}
          value={
            counts.length > 0
              ? manyPeople(Math.min(...counts), Math.max(...counts))
              : refusing > 0
                ? t('policies.approvals.required.unusable')
                : t('policies.approvals.required.none')
          }
          note={[
            t('policies.approvals.required.body', { count: counts.length }),
            ...(refusing === 0
              ? []
              : [t('policies.approvals.required.refusing', { count: refusing })]),
            ...(differing === 0
              ? []
              : [t('policies.approvals.required.differ', { count: differing })]),
          ].join(' ')}
        />
        <Fact
          label={t('policies.approvals.self')}
          value={t(self.allowed ? 'policies.approvals.self.yes' : 'policies.approvals.self.no')}
          note={[
            self.allowed
              ? t('policies.approvals.self.allowed')
              : t('policies.approvals.self.denied'),
            ...(!self.allowed || seconds === 0
              ? []
              : seconds % 60 === 0
                ? [t('policies.approvals.self.coolingMinutes', { minutes: seconds / 60 })]
                : [t('policies.approvals.self.cooling', { seconds })]),
            ...(self.source === 'default'
              ? []
              : [
                  t('policies.approvals.source.setting', { revision: String(self.revision ?? '') }),
                ]),
          ].join(' ')}
        />
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="max-w-prose text-sm text-foreground-light">
          {approvals.changeBy.callerIsOwner
            ? t('policies.approvals.change.owner')
            : t('policies.approvals.change.other', { permission: approvals.changeBy.tighten })}
        </p>
        {mayToggle ? (
          <Button
            type="button"
            variant="outline"
            size="small"
            loading={busy}
            onClick={() => void toggleSelf()}
          >
            {self.allowed
              ? t('policies.approvals.self.forbid')
              : t('policies.approvals.self.allow')}
          </Button>
        ) : null}
      </div>
    </section>
  )
}

function manyPeople(fewest: number, most: number): string {
  return fewest === most
    ? t('policies.approvals.required.count', { count: most })
    : t('policies.approvals.required.range', { fewest, most })
}

function Fact({
  label,
  value,
  note,
}: {
  readonly label: string
  readonly value: ReactNode
  readonly note: string
}): ReactNode {
  return (
    <div className="flex flex-col gap-1.5 p-4">
      <dt className="text-xs text-foreground-lighter">{label}</dt>
      <dd className="flex flex-col gap-1.5">
        <span className="text-base font-medium text-foreground">{value}</span>
        {note === undefined ? null : <span className="text-xs text-foreground-light">{note}</span>}
      </dd>
    </div>
  )
}
