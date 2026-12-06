import type { ReactNode } from 'react'

/**
 * What applying a plan will require, as the server computed it
 * (`PlanRead.confirmation`, maturation P4): the page renders the answer and
 * never derives its own ladder. The server checks every requirement again
 * when the request comes.
 */
export interface ConfirmationRequirementsView {
  readonly proof: {
    readonly required: boolean
    readonly withinSeconds: number | null
    readonly sources: readonly string[]
  }
  readonly approvals: number
  readonly coolingSeconds: number | null
  readonly humanOnly: boolean
  readonly typed: string
  readonly selfApproveInOneStep: boolean
  readonly why: readonly string[]
  readonly ruleIds: readonly string[]
  /** A live authorization window of the viewer that covers the apply now (REV-APR P3-2). */
  readonly coveredByWindow?: { readonly windowId: string; readonly expiresAt: string } | null
  /** What an approver will need (UXT-4 F7); null or absent when no approval is needed. */
  readonly approve?: {
    readonly proof: { readonly required: boolean; readonly withinSeconds: number | null }
    readonly selfApprovalAcknowledged: boolean
  } | null
}

function minutes(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`
}

/** The requirements as a short list for the apply dialog. */
export function ConfirmationRequirementsList({
  confirmation,
  title = 'What applying needs',
}: {
  readonly confirmation: ConfirmationRequirementsView
  /** The region's name; the same list serves the dialog and the plan page ("Before you start"). */
  readonly title?: string
}): ReactNode {
  const lines: string[] = []
  const window = confirmation.coveredByWindow ?? null
  lines.push(
    confirmation.proof.required && window !== null
      ? `No new confirmation: your authorization window covers this plan until ${window.expiresAt}.`
      : confirmation.proof.required
        ? `A passkey or authenticator confirmation of at most ${minutes(confirmation.proof.withinSeconds ?? 300)} (asked only if yours is older).`
        : 'No new confirmation of your identity.',
  )
  lines.push(
    confirmation.approvals === 0
      ? 'No approval: the operation starts once applied.'
      : `${confirmation.approvals} human approval${confirmation.approvals === 1 ? '' : 's'} before it runs.`,
  )
  if (confirmation.coolingSeconds !== null && confirmation.coolingSeconds > 0) {
    lines.push(
      `A self-approval of this critical plan waits ${minutes(confirmation.coolingSeconds)}; then apply it again with a fresh confirmation.`,
    )
  }
  if (confirmation.humanOnly) lines.push('Only a person may apply it.')
  const approve = confirmation.approve
  if (approve !== undefined && approve !== null) {
    lines.push(
      approve.proof.required
        ? `The approver confirms their identity in the Web App (a passkey or authenticator, at most ${minutes(approve.proof.withinSeconds ?? 300)} old) when approving${approve.selfApprovalAcknowledged ? '; approving your own plan is recorded as a self-approval' : ''}.`
        : 'The approver decides in the Web App.',
    )
  }
  return (
    <section aria-label={title} className="flex flex-col gap-1 text-sm">
      <p className="m-0 font-medium">{title}</p>
      <ul className="m-0 pl-5" data-confirmation={confirmation.typed}>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  )
}
