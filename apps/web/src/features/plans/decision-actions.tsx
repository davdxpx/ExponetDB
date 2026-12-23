import type { PlanRead, PlanSummary, PlanView } from '@exponetdb/sdk/operations'
import { Button, Checkbox, Label, Textarea } from '@exponetdb/ui'
import {
  type ApprovalBinding,
  ApprovalWords,
  ConfirmationRequirementsList,
  PlanOtherFacts,
  PlanSentence,
} from '@exponetdb/ui-data'
import { ConfirmDialog, formatUtc, PlanConfirmDialog } from '@exponetdb/ui-patterns'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { actionError } from './failure.ts'
import { approvalKeys, operationKeys, planKeys } from './keys.ts'
import { confirmFactsOf } from './plan-model.ts'

/**
 * The actions of the plan review page. Every one goes through a dialog of
 * the confirmation ladder that shows the plan hash the request then sends,
 * exactly as the page showed it (`PlanBinding`), and through `withReauth`:
 * when the server answers `REAUTH_REQUIRED` the person confirms with a
 * passkey or an authenticator code and the action runs once more. Whether
 * the action is allowed is the server's answer; a refusal is shown in the
 * dialog with its catalog text and stable code.
 */
export type PageMessage = (kind: 'status' | 'alert', text: string) => void

/** Reads the plan, the queue and the operations again after an action. */
function useRefresh(planId: string): () => Promise<void> {
  const queryClient = useQueryClient()
  return async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: planKeys.detail(planId) }),
      queryClient.invalidateQueries({ queryKey: approvalKeys.queue() }),
      queryClient.invalidateQueries({ queryKey: operationKeys.all }),
    ])
  }
}

/** The longest rejection reason the server keeps (characters; UXT-5 N2). */
export const REJECT_REASON_MAX = 1000

/**
 * Characters a rejection reason never holds, the server's set (REV-APR round 3): control
 * characters other than tab and line breaks, C1, bidi, zero-width and other invisible format
 * characters, line and paragraph separators, tags. The page says so before sending.
 */
const REASON_UNSAFE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the purpose
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]|[\u{E0000}-\u{E007F}]/u

/** Why a typed reason cannot be sent, or undefined when it can (blank means no reason). */
export function rejectReasonProblem(reason: string): string | undefined {
  if (reason.length > REJECT_REASON_MAX) return t('plans.reject.reasonTooLong')
  if (REASON_UNSAFE.test(reason)) return t('plans.reject.reasonUnsafe')
  return undefined
}

function later(a: string, b: string): boolean {
  const left = Date.parse(a)
  const right = Date.parse(b)
  return !Number.isNaN(left) && !Number.isNaN(right) && left > right
}

export interface DecisionActionsProps {
  /** What the approvals block hands over: the plan hash it shows and the acknowledgement. */
  readonly binding: ApprovalBinding
  readonly plan: PlanView
  /** The server says approving is a self-approval (`ApprovalQueueItem.ownPlan`). */
  readonly selfApproval: boolean
  /**
   * The person's own critical self-approval that waits for its cooling period:
   * the plan is applied again by its actor from `notBefore`, with a fresh proof.
   */
  readonly release: { readonly notBefore: string } | undefined
  /** What the plan changes in words (the queue's or the plan read's summary; UXT round 2 F10). */
  readonly summary?: PlanSummary | undefined
  readonly onMessage: PageMessage
}

/** Approve and reject (and the release of a cooled-down self-approval) for an eligible person. */
export function DecisionActions({
  binding,
  plan,
  selfApproval,
  release,
  summary,
  onMessage,
}: DecisionActionsProps): ReactNode {
  const { client, confirmIdentity } = useApi()
  const refresh = useRefresh(plan.id)
  const reasonId = useId()
  const rejectReasonId = useId()
  const rejectHintId = useId()
  const [rejectReason, setRejectReason] = useState('')
  const reasonProblem = rejectReasonProblem(rejectReason)
  // The facts the dialogs show: the hash exactly as the approvals block showed it.
  const facts = { ...confirmFactsOf(plan), planHash: binding.planHash }
  const blocked = selfApproval && !binding.acknowledgedSelfApproval

  const approve = async (planHash: string): Promise<void> => {
    try {
      const approval = await withReauth(client, confirmIdentity, () =>
        client.operation('approveOperation', {
          params: { operationId: binding.operationId },
          body: {
            planHash,
            ...(selfApproval && binding.acknowledgedSelfApproval
              ? { acknowledgeSelfApproval: true as const }
              : {}),
          },
        }),
      )
      onMessage(
        'status',
        later(approval.notBefore, approval.decidedAt)
          ? t('plans.approve.doneCooling', {
              time: formatUtc(approval.notBefore) ?? approval.notBefore,
            })
          : t('plans.approve.done'),
      )
    } catch (error) {
      throw actionError(error)
    }
    // The dialog closes now; the page reads the plan, the queue and the operation again.
    void refresh()
  }

  const reject = async (): Promise<void> => {
    if (reasonProblem !== undefined) throw new Error(reasonProblem)
    // A blank reason is no reason; the requester is then told none was given.
    const reason = rejectReason.trim() === '' ? undefined : rejectReason
    try {
      await withReauth(client, confirmIdentity, () =>
        client.operation('rejectOperation', {
          params: { operationId: binding.operationId },
          body: { planHash: binding.planHash, ...(reason === undefined ? {} : { reason }) },
        }),
      )
      setRejectReason('')
      onMessage('status', t('plans.reject.done'))
    } catch (error) {
      throw actionError(error)
    }
    // The dialog closes now; the page reads the plan, the queue and the operation again.
    void refresh()
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <PlanConfirmDialog
          trigger={
            <Button
              variant="primary"
              size="small"
              // The class the browser suites select the decision by (order Appendix C).
              className="primary"
              disabled={blocked}
              focusableWhenDisabled
              aria-describedby={blocked ? reasonId : undefined}
            >
              {t('plans.approve.button')}
            </Button>
          }
          title={t('plans.approve.title')}
          description={t('plans.approve.description')}
          actionLabel={t('plans.approve.action')}
          plan={facts}
          onConfirm={(shown) => approve(shown.planHash)}
        >
          {summary === undefined ? null : <PlanInWords summary={summary} />}
        </PlanConfirmDialog>
        <ConfirmDialog
          trigger={
            <Button variant="default" size="small">
              {t('plans.reject.button')}
            </Button>
          }
          title={t('plans.reject.title')}
          description={t('plans.reject.description')}
          actionLabel={t('plans.reject.action')}
          destructive
          tier={facts.tier}
          onConfirm={reject}
        >
          {/* UXT-5 N2: why, for the requester (a person or an agent), who reads it as data. */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={rejectReasonId}>{t('plans.reject.reasonLabel')}</Label>
            <Textarea
              id={rejectReasonId}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              maxLength={REJECT_REASON_MAX}
              rows={3}
              aria-describedby={rejectHintId}
              aria-invalid={reasonProblem === undefined ? undefined : true}
            />
            <p id={rejectHintId} className="text-xs text-foreground-light">
              {t('plans.reject.reasonHint', { max: REJECT_REASON_MAX })}
            </p>
            {reasonProblem === undefined ? null : (
              <p role="alert" className="text-xs text-destructive">
                {reasonProblem}
              </p>
            )}
          </div>
        </ConfirmDialog>
      </div>
      {blocked ? (
        <p id={reasonId} className="text-sm text-foreground-light">
          {t('plans.approve.acknowledgeFirst')}
        </p>
      ) : null}
      {release === undefined ? null : (
        <div className="flex flex-col items-start gap-2 text-sm">
          <p>
            {t('plans.release.hint', {
              time: formatUtc(release.notBefore) ?? release.notBefore,
            })}
          </p>
          <ApplyAction plan={plan} planHash={binding.planHash} onMessage={onMessage} />
        </div>
      )}
    </div>
  )
}

/** What the plan does, what can go wrong and how it is undone, before anything else in a dialog. */
function PlanInWords({ summary }: { readonly summary: PlanSummary }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-3" data-approve-summary="">
      <div className="flex flex-col gap-1">
        <p className="m-0 text-xs text-foreground-lighter">{t('plans.approve.whatItDoes')}</p>
        <p className="m-0 text-sm font-medium break-words">
          <PlanSentence sentence={summary.sentence} facts={summary.facts} />
        </p>
      </div>
      <ApprovalWords risks={summary.risks} wayBack={summary.wayBack} headingLevel={3} />
      <PlanOtherFacts sentence={summary.sentence} facts={summary.facts} />
    </div>
  )
}

export interface ApplyActionProps {
  /** A plan read (`GET /plans/{id}`) carries the server's `confirmation` (maturation P4). */
  readonly plan: PlanView | PlanRead
  /** The plan hash the page shows next to the action. */
  readonly planHash: string
  readonly onMessage: PageMessage
  readonly variant?: 'primary' | 'default'
}

/**
 * Applies the plan (`POST /plans/{id}/apply`): the first apply of an active
 * plan, or the actor's release of a cooled-down critical self-approval. The
 * plan confirmation asks for the typed target path for `high` and `critical`
 * plans and the typed effect for `critical` ones.
 */
export function ApplyAction({
  plan,
  planHash,
  onMessage,
  variant = 'default',
}: ApplyActionProps): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const refresh = useRefresh(plan.id)
  const selfApproveId = useId()
  // What applying needs, as the server computed it (P4); the dialog renders it, never derives it.
  const confirmation = 'confirmation' in plan ? plan.confirmation : undefined
  // D-7: the server says the plan's own person may apply and self-approve in one request.
  const oneStep = confirmation?.selfApproveInOneStep === true
  const [selfApprove, setSelfApprove] = useState(false)
  const apply = async (shown: { readonly planHash: string }): Promise<void> => {
    try {
      const operation = await withReauth(client, confirmIdentity, () =>
        client.operation('applyPlan', {
          params: { planId: plan.id },
          body:
            oneStep && selfApprove
              ? {
                  selfApprove: { planHash: shown.planHash, acknowledgeSelfApproval: true as const },
                }
              : {},
        }),
      )
      onMessage(
        'status',
        // No state here: it would stay on the page after the operation moved on (UXT-3 F-4c).
        t('plans.apply.done', { id: operation.id }),
      )
      // The server named the operation that applies the plan: the page shows its outcome
      // at once instead of after the next plan read (which carries the same id).
      queryClient.setQueryData<PlanRead>(planKeys.detail(plan.id), (old) =>
        old !== undefined && (old.operationId ?? null) === null
          ? { ...old, operationId: operation.id }
          : old,
      )
    } catch (error) {
      throw actionError(error)
    }
    // The dialog closes now; the page reads the plan, the queue and the operation again.
    void refresh()
  }
  return (
    <PlanConfirmDialog
      trigger={
        <Button variant={variant} size="small">
          {t('plans.apply.button')}
        </Button>
      }
      title={t('plans.apply.title')}
      description={t('plans.apply.description')}
      actionLabel={oneStep && selfApprove ? t('plans.apply.actionSelf') : t('plans.apply.action')}
      plan={{
        ...confirmFactsOf(plan),
        planHash,
        ...(confirmation === undefined ? {} : { typed: confirmation.typed }),
      }}
      onConfirm={apply}
    >
      {confirmation === undefined ? null : (
        <>
          {confirmation.summary === undefined ? null : (
            <PlanInWords summary={confirmation.summary} />
          )}
          <ConfirmationRequirementsList confirmation={confirmation} />
        </>
      )}
      {oneStep ? (
        <div className="flex items-start gap-2 text-sm">
          <Checkbox
            id={selfApproveId}
            checked={selfApprove}
            onCheckedChange={(value) => setSelfApprove(value === true)}
            className="mt-0.5"
          />
          <label htmlFor={selfApproveId}>{t('plans.apply.selfApprove')}</label>
        </div>
      ) : null}
    </PlanConfirmDialog>
  )
}
