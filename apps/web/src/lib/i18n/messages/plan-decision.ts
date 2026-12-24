/**
 * Messages of the decision about a plan: what still stands before it can run and the dialogs that
 * approve or reject it (`src/features/plans/plan-checks.tsx`, `decision-actions.tsx`).
 */
export const planDecisionMessages = {
  // The page Approvals: nothing waits, and the plans one confirmation can cover.
  'approvals.empty.body': 'A change that needs your approval shows up here.',
  'approvals.empty.plans': 'See all plans',
  'windows.choose': 'Choose plans',
  'plans.checks.title': 'Before it can run',
  'plans.check.policy': 'Policy',
  'plans.check.policy.allow': 'Allowed by the policy.',
  'plans.check.policy.approval': 'Allowed once approved.',
  'plans.check.policy.require': 'Allowed once these requirements are met:',
  'plans.check.policy.met': 'Allowed; its requirements were met when the plan was applied.',
  'plans.check.policy.ended':
    'Its operation was canceled before it ran; nothing waits for these requirements any more.',
  'plans.check.policy.deny': 'Denied by the policy. This plan cannot be applied.',
  'plans.check.policy.unknown': 'The policy decision is not known.',
  'plans.check.policy.rules': 'Rules that apply here',
  'plans.check.policy.requirements': 'Requirements',
  'plans.check.approvals': 'Approvals',
  'plans.check.approvals.none': 'No approval needed.',
  'plans.check.approvals.count': '{given} of {required} approvals given.',
  'plans.check.approvals.countOne': '{given} of 1 approval given.',
  'plans.check.approvals.rejected': 'Rejected: the operation was canceled and nothing ran.',
  'plans.check.approvals.expired':
    'Nobody decided within the approval window: the operation was canceled and nothing ran.',
  'plans.check.approvals.notStarted':
    'Approved, but not started in time, so the approval no longer holds: the operation was canceled and nothing ran.',
  'plans.check.approvals.canceled':
    'Ended without a decision: the operation was canceled before it started.',
  'plans.check.approvals.decidedBy': 'Decided by',
  'plans.check.approvals.approvedBy': 'Approved by',
  'plans.check.approvals.rejectedBy': 'Rejected by',
  'plans.check.approvals.reason': 'Reason given (written by the person who rejected):',
  'plans.check.approvals.noReason': 'The rejection gave no reason.',
  'plans.check.approvals.can': 'You can approve this plan.',
  'plans.check.approvals.canOwn':
    'You can approve this plan. It is your own plan, so approving it is a self-approval.',
  'plans.check.approvals.cannot': 'You cannot approve this plan.',
  'plans.check.approvals.unknown':
    'Whether you can approve this plan is not known, so no decision is offered.',
  'plans.check.approvals.stale':
    'This view may be out of date, so no decision is offered. Refresh it before you decide.',
  'plans.check.evidence': 'Evidence',
  'plans.check.expiry': 'Expiry',
  'plans.check.expiry.open': 'Valid until {at} ({time} left).',
  'plans.check.expiry.expired': 'This plan expired. Create a new plan to make this change.',
  'plans.check.expiry.used': 'Accepted for apply before it expired. A plan is used once.',
  'plans.check.expiry.withdrawn': 'This plan was withdrawn. It cannot be applied.',
  'plans.check.expiry.invalidated': 'A binding changed after the plan was made. Create a new plan.',
  'plans.check.expiry.denied': 'The policy denied this plan. It cannot be applied.',
  'plans.check.expiry.unknown': 'The state or the expiry of this plan is not known.',
  'plans.check.operation': 'Apply',
  'plans.check.operation.none': 'No operation applies this plan yet.',
  'plans.check.operation.reading': 'Reading the operation that applies this plan.',
  'plans.check.operation.failed': 'Could not read the operation that applies this plan: {reason}',
  'plans.check.operation.retry': 'Try again',
  'plans.approve.button': 'Approve',
  'plans.approve.title': 'Approve this plan?',
  'plans.approve.description':
    'Your approval names the plan hash below. A plan with any other hash is another plan, and the server refuses the approval.',
  'plans.approve.action': 'Approve plan',
  'plans.approve.acknowledgeFirst':
    'This is your own plan. Tick the acknowledgement under Approvals to approve it.',
  'plans.approve.done': 'Approved.',
  'plans.approve.doneCooling':
    'Approved. The plan can be applied from {time}, with a fresh confirmation.',
  'plans.approve.whatItDoes': 'What it changes',
  'plans.reject.button': 'Reject',
  'plans.reject.title': 'Reject this plan?',
  'plans.reject.description':
    'The operation is canceled and nothing runs on the target. Making this change again needs a new plan.',
  'plans.reject.action': 'Reject plan',
  'plans.reject.done': 'Rejected; the operation is canceled.',
  'plans.reject.reasonLabel': 'Reason (optional)',
  'plans.reject.reasonHint':
    'Shown to whoever asked for the change, also an agent, as text you wrote; at most {max} characters. It is kept permanently with the approval and in the audit, so write no personal data and no secrets.',
  'plans.reject.reasonTooLong': 'The reason is too long.',
  'plans.reject.reasonUnsafe':
    'The reason holds invisible or direction-changing characters; remove them (tabs and line breaks are fine).',
} as const satisfies Readonly<Record<string, string>>
