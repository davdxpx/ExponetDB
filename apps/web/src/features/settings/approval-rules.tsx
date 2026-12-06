import { Badge, Button } from '@exponetdb/ui'
import { type KeyValueItem, KeyValueList } from '@exponetdb/ui-patterns'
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
  line,
  canManage,
}: {
  readonly approvals: ApprovalRules
  readonly line: StatusLine
  readonly canManage: boolean
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const self = approvals.selfApproval
  const source = (s: 'default' | 'setting', revision: number | null) =>
    s === 'default'
      ? t('policies.approvals.source.default')
      : t('policies.approvals.source.setting', { revision: String(revision ?? '') })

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

  const facts: KeyValueItem[] = [
    {
      id: 'approvers',
      label: t('policies.approvals.approvers'),
      value: t('policies.approvals.approvers.body', {
        permission: approvals.approvers.permission,
        roles: approvals.approvers.roles.join(', '),
      }),
    },
    {
      id: 'self',
      label: t('policies.approvals.self'),
      value: (
        <span className="flex flex-col gap-1">
          <span>
            {self.allowed
              ? t('policies.approvals.self.allowed', {
                  minutes: String(Math.round(self.criticalCoolingSeconds / 60)),
                })
              : t('policies.approvals.self.denied')}
          </span>
          <span className="text-xs text-foreground-lighter">
            {source(self.source, self.revision)}
          </span>
        </span>
      ),
    },
    {
      id: 'required',
      label: t('policies.approvals.required'),
      value:
        approvals.requirements.length === 0 ? (
          t('policies.approvals.required.none')
        ) : (
          <ul className="flex flex-col gap-1.5">
            {approvals.requirements.map((rule) => (
              <li key={rule.ruleId} className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-baseline gap-2">
                  <code className="font-mono text-xs">{rule.ruleId}</code>
                  <Badge>
                    {t('policies.approvals.required.count', { count: String(rule.approvals) })}
                  </Badge>
                  <span className="text-xs text-foreground-lighter">
                    {source(rule.source, null)}
                  </span>
                </span>
                <span className="text-xs text-foreground-light">{rule.description}</span>
                {rule.targetOverrides === 0 ? null : (
                  <span className="text-xs text-foreground-lighter">
                    {t('policies.approvals.required.overrides', {
                      count: String(rule.targetOverrides),
                    })}
                  </span>
                )}
              </li>
            ))}
          </ul>
        ),
    },
    {
      id: 'change',
      label: t('policies.approvals.change'),
      value: approvals.changeBy.callerIsOwner
        ? t('policies.approvals.change.owner')
        : t('policies.approvals.change.other', { permission: approvals.changeBy.tighten }),
    },
  ]
  // Forbidding self-approval tightens (policy.manage); allowing it loosens (an owner).
  const mayToggle = canManage && (self.allowed || approvals.changeBy.callerIsOwner)
  return (
    <section
      aria-labelledby="policy-approvals-title"
      className="flex flex-col gap-3 rounded-lg border border-default bg-surface-100 p-5"
      data-slot="approval-rules"
    >
      <h2 id="policy-approvals-title" className="text-base font-medium text-foreground">
        {t('policies.approvals.title')}
      </h2>
      <p className="text-sm text-foreground-light">{t('policies.approvals.description')}</p>
      <KeyValueList items={facts} layout="stacked" />
      {mayToggle ? (
        <div>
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
        </div>
      ) : canManage && !self.allowed ? (
        <p className="text-xs text-foreground-lighter">
          {t('policies.approvals.self.loosenOwnerOnly')}
        </p>
      ) : null}
    </section>
  )
}
