/**
 * Messages of break-glass v2 in the Web App (`src/features/break-glass/`;
 * maturation BG-UI, discovery report break-glass.md §8.9): the availability
 * panel of a denied plan, the activation dialog, the re-plan under a grant,
 * the app-wide banner, the grants list and detail with the timeline, the
 * post-incident review checklist, the in-product inbox and the external
 * notification channels. The tone is calm and exact: what happens, for how
 * long, who is told, and what to do when it is refused. A reason, a note or
 * a revocation reason is never part of a message: it is shown as untrusted
 * text, and only to people who may read it.
 */
export const breakGlassMessages = {
  // ----- rules a grant can override: what each protects -----
  'breakGlass.rule.migration.staging-evidence':
    'Production takes only bundles that were applied and verified on the evidence environment first.',
  'breakGlass.rule.migration.staging-verify-digest':
    'The evidence environment verified with the same verify.sql that production will run.',
  'breakGlass.rule.migration.dependencies-verified':
    'Every migration a bundle depends on is applied and verified on this target.',
  'breakGlass.rule.migration.destructive-backup':
    'A destructive change needs a recent verified backup of this target.',
  'breakGlass.rule.connections.replication-protect':
    'Replication and backup sessions are never terminated.',
  'breakGlass.rule.unknown': 'A policy rule this version of the Web App does not describe.',
  'breakGlass.risk.elevated': 'Elevated risk',
  'breakGlass.risk.high': 'High risk',
  'breakGlass.risk.critical': 'Critical risk',
  'breakGlass.rule.notApplicable': 'Does not apply on this tier',
  'breakGlass.rule.notOverridable': 'Break-glass cannot override this rule',

  // ----- availability on a denied plan -----
  'breakGlass.panel.title': 'Break-glass',
  'breakGlass.panel.label': 'Break-glass for this plan',
  'breakGlass.panel.loading': 'Checking whether break-glass is available for you on this target…',
  'breakGlass.panel.failed':
    'Could not check whether break-glass is available: {reason} This does not mean it is unavailable.',
  'breakGlass.panel.retry': 'Check again',
  'breakGlass.panel.canOverride': 'Break-glass can override: {rules}.',
  'breakGlass.panel.available':
    'You can activate break-glass for these rules on {target}. It is time-boxed, every owner is told, and it is reviewed afterwards.',
  'breakGlass.panel.availableDegraded':
    'You can activate break-glass for these rules on {target} in degraded notification mode: no external channel is enabled, so only the in-product notification tells the owners, and the grant is capped at {minutes} minutes and {uses} uses.',
  'breakGlass.panel.activate': 'Activate break-glass…',
  'breakGlass.panel.usable':
    'Your grant {grant} on this target is active until {until} and names these rules ({uses}).',
  'breakGlass.panel.usesLeft': '{n, plural, one {# use left} other {# uses left}}',
  'breakGlass.panel.usesUnlimited': 'No use limit',
  'breakGlass.panel.replan': 'Re-plan under my grant',
  'breakGlass.panel.replanBody':
    'A new plan of the same bundles is made under your grant. You review it and apply it with a fresh proof; its approvals still apply.',
  'breakGlass.panel.replanNone':
    'This plan cannot be re-planned from here (it is not a migration plan of stored bundles). Plan the change again and choose your grant.',
  'breakGlass.panel.unavailable': 'Break-glass is not available to you here.',
  'breakGlass.panel.whatToDo': 'What to do',
  'breakGlass.panel.agentPlan':
    'An agent made this plan. Agents never use break-glass: if the emergency needs it, plan the same change yourself and check again on your plan.',

  // ----- why it is not available, and what to do -----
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

  // ----- the activation dialog -----
  'breakGlass.activate.title': 'Activate break-glass',
  'breakGlass.activate.description':
    'Break-glass lets you, and only you, override the rules you name on the targets you name, for a short time. It never approves a plan and never skips an approval. Every owner is told now, the grant shows on every page until it ends, and it is reviewed afterwards.',
  'breakGlass.activate.loading': 'Reading what you can activate…',
  'breakGlass.activate.targets': 'Targets',
  'breakGlass.activate.targets.hint':
    'One grant per target (at most {max}). Add a target only if the same emergency needs it.',
  'breakGlass.activate.targets.add': 'Add a target',
  'breakGlass.activate.targets.addNone': 'Choose a target to add',
  'breakGlass.activate.targets.remove': 'Remove {target}',
  'breakGlass.activate.targets.max': 'At most {max} targets.',
  'breakGlass.activate.rules': 'Rules to override',
  'breakGlass.activate.rules.hint':
    'Preselected from the plan where there is one. The highest risk tier of the rules sets the limits.',
  'breakGlass.activate.rules.none': 'Choose at least one rule.',
  'breakGlass.activate.incident': 'Incident reference (optional)',
  'breakGlass.activate.incident.hint':
    'A ticket or incident id, 1 to 64 characters: letters, digits and . _ : / # -',
  'breakGlass.activate.incident.invalid':
    'Use 1 to 64 letters, digits and . _ : / # -, starting with a letter or digit.',
  'breakGlass.activate.reason': 'Reason',
  'breakGlass.activate.reason.hint':
    'Why the rules must be overridden now: at least 20 characters. Every owner and the reviewer read it, and it is kept with the grant. Do not enter personal data or secrets.',
  'breakGlass.activate.reason.count': '{count} of {max} characters (at least {min})',
  'breakGlass.activate.reason.short': 'Write at least {min} characters.',
  'breakGlass.activate.reason.long': 'Use at most {max} characters.',
  'breakGlass.activate.duration': 'Duration',
  'breakGlass.activate.duration.option': '{n, plural, one {# minute} other {# minutes}}',
  'breakGlass.activate.duration.hintStrictest':
    'At most {max} minutes: the limit of the strictest rule offered here. Choosing only lower-risk rules does not raise it in this dialog.',
  'breakGlass.activate.notMyPlan':
    'The link names a plan that is not yours, so its rules are not preselected and the grant is not tied to it. This asks about its target, {target}; plan the change yourself under the grant.',
  'breakGlass.activate.duration.hint':
    'At most {max} minutes for this risk tier. There is no extension.',
  'breakGlass.activate.uses': 'Uses',
  'breakGlass.activate.uses.hint':
    'How many plans you may accept under the grant: 1 to {max}. One is usually enough.',
  'breakGlass.activate.uses.invalid': 'Enter a whole number from 1 to {max}.',
  'breakGlass.activate.channel': 'Who is told',
  'breakGlass.activate.channel.external':
    '{n, plural, one {# external channel is} other {# external channels are}} enabled. Every owner gets an in-product notification now; the channels are told with retries until delivered.',
  'breakGlass.activate.channel.degraded':
    'No external notification channel is enabled. Only the in-product notification tells the owners, so the grant is capped at {minutes} minutes and {uses} uses, and another owner or admin must review it.',
  'breakGlass.activate.channel.ack':
    'I understand that only the in-product notification tells the owners, and accept the shorter limits.',
  'breakGlass.activate.channel.ackMissing':
    'Acknowledge the degraded notification mode to continue.',
  'breakGlass.activate.channel.required':
    'No external notification channel is enabled, and the policy requires one. Break-glass cannot be activated until an owner enables a channel.',
  'breakGlass.activate.confirm': 'Type {path} to confirm production',
  'breakGlass.activate.confirm.hint':
    'Break-glass on production overrides the rules that protect it. Type the target path exactly.',
  'breakGlass.activate.confirm.mismatch': 'Type the target path exactly as shown.',
  'breakGlass.activate.proof':
    'Next, confirm with your passkey or authenticator code. Nothing is activated before that.',
  'breakGlass.activate.submit': 'Activate break-glass',
  'breakGlass.activate.cancel': 'Cancel',
  'breakGlass.activate.close': 'Close',
  'breakGlass.activate.refused': 'Not activated.',
  'breakGlass.activate.unavailable':
    'Break-glass cannot be activated for you on {target} right now.',
  'breakGlass.activate.done.title': 'Break-glass is active',
  'breakGlass.activate.done.body':
    'Active on {targets} until {until}. {uses} The owners were told: {inProduct} in the product, {queued} external deliveries queued.',
  'breakGlass.activate.done.uses': '{n, plural, one {# use} other {# uses}}.',
  'breakGlass.activate.done.next':
    'Re-plan the change under the grant, review the new plan and apply it. Revoke the grant as soon as the emergency is over.',
  'breakGlass.activate.done.replan': 'Re-plan under this grant',
  'breakGlass.activate.done.view': 'View the grant',

  // ----- the app-wide banner -----
  'breakGlass.banner.label': 'Break-glass',
  'breakGlass.banner.mine': 'Your break-glass grant is active on {target} until {until} ({uses}).',
  'breakGlass.banner.mineUses': '{uses} of {max} uses',
  'breakGlass.banner.mineUnlimited': '{uses} uses',
  'breakGlass.banner.revoke': 'Revoke',
  'breakGlass.banner.revoke.title': 'Revoke your grant on {target}',
  'breakGlass.banner.revoke.body':
    'The grant ends now. Its plans that are not applied become invalid and its operations that have not started are canceled. A running operation finishes its current migration and starts no further one.',
  'breakGlass.banner.revoke.action': 'Revoke grant',
  'breakGlass.banner.revoked': 'Grant revoked.',
  'breakGlass.banner.activated':
    'Break-glass was activated on {target} until {until}. Activated by: {who}. {risk}. {mode}.',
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
  'breakGlass.banner.inbox': 'All notifications',
  'breakGlass.banner.target':
    'Break-glass is active on this target until {until}: {n, plural, one {# grant overrides} other {# grants override}} {rules}.',
  'breakGlass.banner.targetActivate': 'Activate break-glass…',
  'breakGlass.banner.failed':
    'Could not read the break-glass state: {reason} This does not mean no grant is active.',
  'breakGlass.mode.external': 'External channels told',
  'breakGlass.mode.degraded_acknowledged': 'In-product only, acknowledged',
  'breakGlass.someone': 'A person',
  'breakGlass.you': 'You',

  // ----- grants list -----
  'breakGlass.list.title': 'Break-glass',
  'breakGlass.list.description':
    'Every break-glass grant: who activated it, where, which rules, how long, its uses and its review. Owners and admins can revoke a grant at any time; reducing privilege never needs a re-authentication.',
  'breakGlass.list.activate': 'Activate break-glass…',
  'breakGlass.list.activateHint':
    'To activate, start from a denied plan or a target page, or choose a target here.',
  'breakGlass.list.chooseTarget': 'Target for a new activation',
  'breakGlass.list.chooseTarget.none': 'Choose a target',
  'breakGlass.list.filter.state': 'State',
  'breakGlass.list.filter.review': 'Review',
  'breakGlass.list.filter.all': 'All',
  'breakGlass.list.state.active': 'Active',
  'breakGlass.list.state.ended': 'Ended',
  'breakGlass.list.review.due': 'Review due',
  'breakGlass.list.review.overdue': 'Review overdue',
  'breakGlass.list.review.open': 'Review open',
  'breakGlass.list.review.done': 'Reviewed',
  'breakGlass.list.mine': 'My grants',
  'breakGlass.list.mine.empty': 'You hold no break-glass grants.',
  'breakGlass.list.mine.what': 'Your break-glass grants',
  'breakGlass.list.details': 'Details and timeline',
  'breakGlass.list.revoke': 'Revoke',
  'breakGlass.list.revokeAll': 'Revoke all active grants…',
  'breakGlass.list.revokeAll.title': 'Revoke every active break-glass grant',
  'breakGlass.list.revokeAll.body':
    'Emergency stop: every grant that has not ended is revoked now, with its plans that are not applied and its operations that have not started. A running operation finishes its current migration and starts no further one.',
  'breakGlass.list.revokeAll.reason': 'Why (kept with each revocation; no personal data)',
  'breakGlass.list.revokeAll.action': 'Revoke all',
  'breakGlass.list.revokeAll.done':
    '{n, plural, one {# grant revoked} other {# grants revoked}}; {plans} plans invalidated, {operations} operations stopped.',
  'breakGlass.list.revokeAll.reasonMissing': 'Enter a reason of 1 to 500 characters.',
  'breakGlass.revoke.title': 'Revoke the grant on {target}',
  'breakGlass.revoke.reason': 'Reason (optional; kept with the revocation; no personal data)',
  'breakGlass.revoke.reason.long': 'Use at most 500 characters.',
  'breakGlass.revoke.action': 'Revoke grant',
  'breakGlass.revoke.done': 'Grant revoked.',
  'breakGlass.mode': 'Notification',
  'breakGlass.risk': 'Risk tier',
  'breakGlass.incident': 'Incident',
  'breakGlass.incident.none': 'None given',
  'breakGlass.client': 'Activated from',
  'breakGlass.client.web': 'Web App',
  'breakGlass.client.cli': 'CLI (confirmed in the browser)',
  'breakGlass.reviewState': 'Review',
  'breakGlass.reviewState.pending': 'Not yet (the grant can still be used)',
  'breakGlass.reviewState.due': 'Due',
  'breakGlass.reviewState.overdue': 'Overdue since {at}',
  'breakGlass.reviewState.done': 'Reviewed',
  'breakGlass.reviewState.overdueAt': 'Due; overdue from {at}',
  'breakGlass.independent': 'Independent review required',
  'breakGlass.revocation': 'Revocation',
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
  'breakGlass.revocation.reason': 'Revocation reason',

  // ----- grant detail -----
  'breakGlass.detail.what': 'Break-glass grant',
  'breakGlass.detail.back': 'All grants',
  'breakGlass.detail.siblings': 'Same activation',
  'breakGlass.detail.timeline': 'Timeline',
  'breakGlass.detail.timeline.empty': 'No events recorded.',
  'breakGlass.detail.system': 'The system',
  'breakGlass.detail.plan': 'Plan',
  'breakGlass.detail.operation': 'Operation',
  'breakGlass.detail.plans': 'Plans under the grant',
  'breakGlass.detail.plans.empty': 'No plan was made under this grant.',
  'breakGlass.detail.uses': 'Uses',
  'breakGlass.detail.uses.empty': 'The grant was never used.',
  'breakGlass.detail.use': 'Use {n}',
  'breakGlass.detail.outcome': 'Apply {apply}, verification {verification}',
  'breakGlass.detail.deliveries': 'External deliveries',
  'breakGlass.detail.deliveries.empty': 'No external delivery (in-product notification only).',
  'breakGlass.detail.delivery':
    '{event} to channel {channel}: {status} after {n, plural, one {# attempt} other {# attempts}}',
  'breakGlass.detail.acknowledgements': 'Acknowledged by',
  'breakGlass.detail.acknowledgements.empty': 'Nobody acknowledged the notification yet.',
  'breakGlass.timeline.activated': 'Activated',
  'breakGlass.timeline.planned': 'Plan made under the grant',
  'breakGlass.timeline.used': 'Used',
  'breakGlass.timeline.revoked': 'Revoked',
  'breakGlass.timeline.expired': 'Expired',
  'breakGlass.timeline.plans_invalidated': 'Plans invalidated',
  'breakGlass.timeline.operations_stopped': 'Operations stopped',
  'breakGlass.timeline.review_due': 'Review due',
  'breakGlass.timeline.review_overdue': 'Review overdue',
  'breakGlass.timeline.escalated': 'Escalated to every owner and admin',
  'breakGlass.timeline.notified': 'Owners notified in the product',
  'breakGlass.timeline.delivered': 'Delivered externally',
  'breakGlass.timeline.delivery_failed': 'External delivery failed (retried)',
  'breakGlass.timeline.delivery_abandoned': 'External delivery given up',
  'breakGlass.timeline.acknowledged': 'Acknowledged',
  'breakGlass.timeline.reviewed': 'Reviewed',

  // ----- review -----
  'breakGlass.review.title': 'Post-incident review',
  'breakGlass.review.checklist': 'Checklist (from the record)',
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
  'breakGlass.review.independent.required':
    'Another owner or admin than the activator must record this review.',
  'breakGlass.review.independent.you':
    'You activated this grant, so you cannot review it. Ask another owner or admin.',
  'breakGlass.review.independent.ok': 'You are not the activator: your review is independent.',
  'breakGlass.review.independent.self':
    'Self-review is allowed for this grant (no other owner or admin, or a grant from before v2).',

  // ----- notifications inbox and channels -----
  'breakGlass.inbox.title': 'Notifications',
  'breakGlass.inbox.description':
    'Your in-product notifications: break-glass activations, escalations, revocations and reviews. Acknowledging one ends its banner and its escalation for you.',
  'breakGlass.inbox.what': 'Notifications',
  'breakGlass.inbox.filter': 'Show',
  'breakGlass.inbox.filter.unacknowledged': 'Not acknowledged',
  'breakGlass.inbox.filter.all': 'All',
  'breakGlass.inbox.empty.title': 'No notifications',
  'breakGlass.inbox.empty.body': 'The read succeeded and found no notifications with this filter.',
  'breakGlass.inbox.acknowledged': 'Acknowledged',
  'breakGlass.inbox.more': 'Only the 50 newest notifications are shown; older ones exist.',
  'breakGlass.inbox.acknowledge': 'Acknowledge',
  'breakGlass.inbox.acknowledgeDone': 'Notification acknowledged.',
  'breakGlass.inbox.grant': 'Open grant',
  'breakGlass.inbox.unread': '{n, plural, one {# not acknowledged} other {# not acknowledged}}',
  'breakGlass.channels.title': 'External channels',
  'breakGlass.channels.description':
    'Signed webhooks that tell the owners about break-glass outside the product. A channel changes only through a plan; the URL path and the secret are never shown again.',
  'breakGlass.channels.what': 'Notification channels',
  'breakGlass.channels.empty.title': 'No external channel',
  'breakGlass.channels.empty.body':
    'Break-glass then runs in degraded mode: only the in-product notification tells the owners, with shorter limits.',
  'breakGlass.channels.enabled': 'Enabled',
  'breakGlass.channels.disabled': 'Disabled',
  'breakGlass.channels.host': 'Host',
  'breakGlass.channels.lastDelivery': 'Last delivery',
  'breakGlass.channels.lastDelivery.none': 'None yet',
  'breakGlass.channels.add': 'Add a webhook channel…',
  'breakGlass.channels.add.title': 'Plan a webhook channel',
  'breakGlass.channels.add.description':
    'The plan seals the address and the signing secret in the secrets store. Apply it on its review page with a fresh proof.',
  'breakGlass.channels.name': 'Name',
  'breakGlass.channels.name.invalid':
    'Use 1 to 64 letters, digits, spaces and . _ -, starting with a letter or digit.',
  'breakGlass.channels.endpoint': 'Endpoint (https URL)',
  'breakGlass.channels.endpoint.invalid':
    'Use an https URL with a host name (no IP address, no localhost, no credentials, no fragment).',
  'breakGlass.channels.secret': 'Signing secret',
  'breakGlass.channels.secret.hint':
    '32 to 256 visible characters. The receiver checks the HMAC-SHA256 signature with it.',
  'breakGlass.channels.secret.invalid': 'Use 32 to 256 visible ASCII characters without spaces.',
  'breakGlass.channels.plan': 'Create plan',
  'breakGlass.channels.disable': 'Plan to disable',
  'breakGlass.channels.enable': 'Plan to enable',
  'breakGlass.channels.ownerOnly': 'Only owners and admins see and change the channels.',
} as const satisfies Readonly<Record<string, string>>
