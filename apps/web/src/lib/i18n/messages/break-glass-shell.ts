/**
 * The break-glass messages the shell of every signed-in page can show (`src/features/break-glass/`:
 * the app-wide banner, its revoke dialog and the words of the model they use). Split from
 * `break-glass.ts` so that they load with the shell (`catalog-app`), while the page-only copy
 * loads in the `break-glass` chunk (`src/lib/i18n/chunks.ts`). The keys are unchanged; which
 * part a key belongs to follows what the shell reaches (`test/i18n/catalog-chunks.test.ts`).
 */
export const breakGlassShellMessages = {
  'breakGlass.rule.unknown': 'A policy rule this version of the Web App does not describe.',
  'breakGlass.risk.elevated': 'Elevated risk',
  'breakGlass.risk.high': 'High risk',
  'breakGlass.risk.critical': 'Critical risk',
  'breakGlass.refusal.PERMISSION_DENIED': 'Only an owner of this target can activate break-glass.',
  'breakGlass.refusal.PERMISSION_DENIED.fix':
    'Hand the incident to an owner. They see this plan and can activate break-glass for it.',
  'breakGlass.refusal.BREAK_GLASS_UNAVAILABLE':
    'A rule that blocks this plan cannot be overridden by break-glass.',
  'breakGlass.refusal.BREAK_GLASS_UNAVAILABLE.fix':
    'Fix the cause the rule names; break-glass never overrides it.',
  'breakGlass.refusal.BREAK_GLASS_RULE_NOT_APPLICABLE':
    'A named rule cannot apply to this target, so overriding it would grant nothing: {rules}.',
  'breakGlass.refusal.BREAK_GLASS_RULE_NOT_APPLICABLE.fix':
    'Name only the rules the denied plan shows as overridable for this target.',
  'breakGlass.refusal.BREAK_GLASS_ALREADY_ACTIVE':
    'You already hold an active grant on this target: {grants}.',
  'breakGlass.refusal.BREAK_GLASS_ALREADY_ACTIVE.fix':
    'Use that grant (re-plan under it), or revoke it before you activate a new one.',
  'breakGlass.refusal.BREAK_GLASS_LIMIT_REACHED': 'A break-glass limit is reached: {limit}.',
  'breakGlass.refusal.BREAK_GLASS_LIMIT_REACHED.fix':
    'Ask for less (a shorter time or fewer uses), wait until the 24-hour window allows it, or ask another owner.',
  'breakGlass.refusal.BREAK_GLASS_REVIEW_OVERDUE':
    'Reviews of your earlier grants are overdue: {grants}.',
  'breakGlass.refusal.BREAK_GLASS_REVIEW_OVERDUE.fix':
    'Have another owner or admin review those grants (Settings, Break-glass) first.',
  'breakGlass.refusal.BREAK_GLASS_NOTIFICATION_DEGRADED':
    'No external notification channel is enabled, and the policy requires one.',
  'breakGlass.refusal.BREAK_GLASS_NOTIFICATION_DEGRADED.ack':
    'No external notification channel is enabled. Activating needs your acknowledgement of the degraded mode.',
  'breakGlass.refusal.BREAK_GLASS_NOTIFICATION_DEGRADED.fix':
    'An owner enables a webhook channel (Settings, Notifications), or allows the degraded mode (rule breakglass.notification-minimum).',
  'breakGlass.refusal.REAUTH_REQUIRED': 'A fresh confirmation of your identity is needed.',
  'breakGlass.refusal.REAUTH_REQUIRED.fix': 'Confirm with your passkey or authenticator code.',
  'breakGlass.refusal.POLICY_DENIED': 'The policy refuses the activation.',
  'breakGlass.refusal.POLICY_DENIED.fix':
    'Ask an owner to check the break-glass rules (Settings, Policies).',
  'breakGlass.refusal.other': 'The server refused the activation ({code}).',
  'breakGlass.refusal.other.fix': 'Read the message below; nothing was activated.',
  'breakGlass.limit.activations_per_day': 'Activations per person in 24 hours (at most {max})',
  'breakGlass.limit.grant_minutes_per_target':
    'Grant minutes on a target in 24 hours (at most {max})',
  'breakGlass.limit.tier_duration': 'Duration for this risk tier (at most {max} minutes)',
  'breakGlass.limit.tier_uses': 'Uses for this risk tier (at most {max})',
  'breakGlass.limit.degraded_duration': 'Duration in degraded mode (at most {max} minutes)',
  'breakGlass.limit.degraded_uses': 'Uses in degraded mode (at most {max})',
  'breakGlass.limit.other': '{limit} (at most {max})',
  'breakGlass.activate.incident.invalid':
    'Use 1 to 64 letters, digits and . _ : / # -, starting with a letter or digit.',
  'breakGlass.activate.reason.short': 'Write at least {min} characters.',
  'breakGlass.activate.reason.long': 'Use at most {max} characters.',
  'breakGlass.activate.uses.invalid': 'Enter a whole number from 1 to {max}.',
  'breakGlass.banner.label': 'Break-glass',
  'breakGlass.banner.mine': 'Your break-glass grant is active on {target} until {until} ({uses}).',
  'breakGlass.banner.mineWaiting':
    'Your break-glass grant on {target} waits until {opens}, while another owner can object or release it. It then ends {until}.',
  'breakGlass.banner.mineUses': '{uses} of {max} uses',
  'breakGlass.banner.mineUnlimited': '{uses} uses',
  'breakGlass.banner.revoke': 'Revoke',
  'breakGlass.banner.revoke.body':
    'The grant ends now. Its plans that are not applied become invalid and its operations that have not started are canceled. A running operation finishes its current migration and starts no further one.',
  'breakGlass.banner.activated':
    'Break-glass was activated on {target} until {until}. Activated by: {who}. {risk}. {mode}.',
  'breakGlass.banner.activatedWaiting':
    '{who} asked for break-glass on {target} for {rules}. It can be used from {opens}, or once another owner releases it, and ends {until}. To object or to see its state, open the grant.',
  'breakGlass.banner.escalated':
    'Nobody acknowledged the break-glass activation on {target} yet. It was escalated to every owner and admin.',
  'breakGlass.banner.revokedNote': 'A break-glass grant on {target} was revoked.',
  'breakGlass.banner.reviewDue': 'A break-glass grant on {target} ended and waits for its review.',
  'breakGlass.banner.reviewOverdue': 'The review of a break-glass grant on {target} is overdue.',
  'breakGlass.banner.abandoned':
    'An external break-glass notification could not be delivered for 72 hours and was given up.',
  'breakGlass.banner.more': '{n, plural, one {# more notification} other {# more notifications}}',
  'breakGlass.banner.acknowledge': 'Acknowledge',
  'breakGlass.banner.open': 'Open',
  'breakGlass.banner.target':
    'Break-glass is active on this target until {until}: {n, plural, one {# grant overrides} other {# grants override}} {rules}.',
  'breakGlass.banner.targetActivate': 'Activate break-glass…',
  'breakGlass.banner.failed':
    'Could not read the break-glass state: {reason} This does not mean no grant is active.',
  'breakGlass.mode.external': 'External channels told',
  'breakGlass.mode.degraded_acknowledged': 'In-product only (degraded mode was accepted)',
  'breakGlass.someone': 'A person',
  'breakGlass.you': 'You',
  'breakGlass.list.review.open': 'Review open',
  'breakGlass.list.revoke': 'Revoke',
  'breakGlass.revoke.title': 'Revoke the grant on {target}',
  'breakGlass.revoke.reason': 'Reason (optional; kept with the revocation; no personal data)',
  'breakGlass.revoke.reason.long': 'Use at most 500 characters.',
  'breakGlass.revoke.action': 'Revoke grant',
  // The objection window of a critical grant (OD-75 (b)).
  'breakGlass.window': 'Objection window',
  'breakGlass.window.badge': 'Waiting',
  'breakGlass.window.waiting': 'Cannot be used before',
  'breakGlass.window.until': 'Until',
  'breakGlass.window.released': 'Released by',
  'breakGlass.object': 'Object',
  'breakGlass.object.title': 'Object to the grant on {target}',
  'breakGlass.object.body':
    'This grant ends now and can never be used. Grants on other targets from the same request stay: object to each of them. The person who asked can ask again, which starts a new wait.',
  'breakGlass.release': 'Release',
  'breakGlass.release.title': 'Release the grant on {target}',
  'breakGlass.release.body':
    'The grant can be used at once instead of after its objection window. Release it only if you checked the emergency with the person who asked. Your name is kept with it. The server accepts it only if you and the person who asked have both been active owners, without a change, since 24 hours before the request.',
  'breakGlass.release.action': 'Release grant',
  'breakGlass.reviewState.pending': 'Not yet (the grant can still be used)',
  'breakGlass.reviewState.due': 'Due',
  'breakGlass.reviewState.overdue': 'Overdue since {at}',
  'breakGlass.reviewState.done': 'Reviewed',
  'breakGlass.revocation.by': '{kind} ({cause})',
  'breakGlass.revocation.kind.self': 'By the activator',
  'breakGlass.revocation.kind.owner': 'By an owner',
  'breakGlass.revocation.kind.admin': 'By an admin',
  'breakGlass.revocation.kind.system': 'By the system',
  'breakGlass.revocation.cause.manual': 'Manual',
  'breakGlass.revocation.cause.emergency_stop': 'Emergency stop',
  'breakGlass.revocation.cause.identity_disabled': 'The person was disabled',
  'breakGlass.revocation.cause.identity_erased': 'The person was erased',
  'breakGlass.revocation.cause.role_removed': 'The owner role was removed',
  'breakGlass.revocation.cause.sessions_revoked': 'Sessions ended by a recovery',
  'breakGlass.review.check.ended': 'The grant has ended',
  'breakGlass.review.check.endedNo': 'The grant is still active: revoke it or wait until it ends.',
  'breakGlass.review.check.running': 'No operation under the grant is still running',
  'breakGlass.review.check.runningNo':
    'An operation under the grant is still running; the review waits until it finishes.',
  'breakGlass.review.check.outcomes': 'Every use has an outcome: {summary}',
  'breakGlass.review.check.outcomesNone': 'The grant was never used.',
  'breakGlass.review.check.verified': '{verified} of {total} uses verified',
  'breakGlass.review.check.deliveries': 'External notifications: {summary}',
  'breakGlass.review.check.deliveriesNone':
    'In-product notification only (degraded mode or no channel).',
  'breakGlass.review.check.acks':
    '{n, plural, one {# person} other {# people}} acknowledged the notification',
  'breakGlass.review.check.acksNone': 'Nobody acknowledged the notification.',
  'breakGlass.review.check.revocation': 'Revocation recorded: {how}',
  'breakGlass.review.check.noRevocation': 'Not revoked: {how}',
  'breakGlass.endedBy.expired': 'It ended at the end of its time box.',
  'breakGlass.endedBy.used_up': 'It ended when its uses were used up.',
  'breakGlass.review.check.staging':
    'Bring the evidence environment in line: apply and verify the same bundles there (the staging catch-up).',
  'breakGlass.incident': 'Incident',
  // The grant a plan was made under, on the plan page and the approvals list (UXT-4 N3).
  'breakGlass.plan.check': 'Break-glass grant',
  'breakGlass.plan.active':
    'Made under break-glass grant {grant}, which ends {until} ({time} left). An approval is accepted only until then.',
  'breakGlass.plan.usedUp':
    'Made under break-glass grant {grant}; its uses are counted and this plan still holds until the grant ends {until} ({time} left). An approval is accepted only until then.',
  'breakGlass.plan.ended':
    'The break-glass grant {grant} this plan was made under ended {until}. An approval is refused and nothing further under it starts.',
  'breakGlass.plan.revoked':
    'The break-glass grant {grant} this plan was made under was revoked. An approval is refused and nothing further under it starts.',
  'breakGlass.plan.unusable':
    'The break-glass grant {grant} this plan was made under can no longer be used, although its time box runs until {until} (its holder may no longer hold the owner role). An approval is refused and nothing further under it starts.',
  'breakGlass.plan.endedFix':
    'Plan the change again without the grant, or have the person activate a new grant if the emergency continues.',
  'breakGlass.plan.applied': 'Made under break-glass grant {grant} (it ends {until}).',
  'breakGlass.plan.openGrant': 'Open the grant',
  'breakGlass.plan.noApprove':
    'The break-glass grant this plan was made under has ended, so no approval is offered.',
  'breakGlass.plan.noApproveUnusable':
    'The break-glass grant this plan was made under can no longer be used, so no approval is offered.',
  'breakGlass.approvals.until': 'Break-glass grant ends {until}; approve before then',
  'breakGlass.approvals.ended': 'Break-glass grant ended; an approval is refused',
  'breakGlass.approvals.unusable':
    'Break-glass grant can no longer be used; an approval is refused',
} as const satisfies Readonly<Record<string, string>>
