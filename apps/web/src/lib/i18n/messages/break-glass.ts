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
  'breakGlass.activate.reason': 'Reason',
  'breakGlass.activate.reason.hint':
    'Why the rules must be overridden now: at least 20 characters. Every owner and the reviewer read it, and it is kept with the grant. Do not enter personal data or secrets.',
  'breakGlass.activate.reason.count': '{count} of {max} characters (at least {min})',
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
  'breakGlass.banner.revoke.title': 'Revoke your grant on {target}',
  'breakGlass.banner.revoke.action': 'Revoke grant',
  'breakGlass.banner.revoked': 'Grant revoked.',
  'breakGlass.banner.inbox': 'All notifications',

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
  'breakGlass.list.review.done': 'Reviewed',
  'breakGlass.list.mine': 'My grants',
  'breakGlass.list.mine.empty': 'You hold no break-glass grants.',
  'breakGlass.list.mine.what': 'Your break-glass grants',
  'breakGlass.list.details': 'Details and timeline',
  'breakGlass.list.revokeAll': 'Revoke all active grants…',
  'breakGlass.list.revokeAll.title': 'Revoke every active break-glass grant',
  'breakGlass.list.revokeAll.body':
    'Emergency stop: every grant that has not ended is revoked now, with its plans that are not applied and its operations that have not started. A running operation finishes its current migration and starts no further one.',
  'breakGlass.list.revokeAll.reason': 'Why (kept with each revocation; no personal data)',
  'breakGlass.list.revokeAll.action': 'Revoke all',
  'breakGlass.list.revokeAll.done':
    '{n, plural, one {# grant revoked} other {# grants revoked}}; {plans} plans invalidated, {operations} operations stopped.',
  'breakGlass.list.revokeAll.reasonMissing': 'Enter a reason of 1 to 500 characters.',
  'breakGlass.revoke.done': 'Grant revoked.',
  'breakGlass.mode': 'Notification',
  'breakGlass.risk': 'Risk tier',
  'breakGlass.incident.none': 'None given',
  'breakGlass.client': 'Activated from',
  'breakGlass.client.web': 'Web App',
  'breakGlass.client.cli': 'CLI (confirmed in the browser)',
  'breakGlass.reviewState': 'Review',
  'breakGlass.reviewState.overdueAt': 'Due; overdue from {at}',
  'breakGlass.independent': 'Independent review required',
  'breakGlass.revocation': 'Revocation',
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
    'Your in-product notifications: alerts about ExponetDB and its servers, and break-glass activations, escalations, revocations and reviews. Acknowledging one ends its banner and its escalation for you.',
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
    'They carry alerts and break-glass messages outside the product, by e-mail or signed webhook. A heartbeat tells a watcher outside that ExponetDB is alive, so its absence is noticed too. A channel changes only through a plan; addresses and secrets are never shown again.',
  'breakGlass.channels.what': 'Notification channels',
  'breakGlass.channels.empty.title': 'No external channel',
  'breakGlass.channels.empty.body':
    'Break-glass then runs in degraded mode: only the in-product notification tells the owners, with shorter limits.',
  'breakGlass.channels.enabled': 'Enabled',
  'breakGlass.channels.disabled': 'Disabled',
  'breakGlass.channels.host': 'Host',
  'breakGlass.channels.lastDelivery': 'Last delivery',
  'breakGlass.channels.lastDelivery.none': 'None yet',
  'breakGlass.channels.lastCall': 'Last call',
  'breakGlass.channels.kind': 'Kind',
  'breakGlass.channels.kind.email': 'E-mail',
  'breakGlass.channels.kind.email.hint':
    'Through the mail server of any provider. Choose one that does not run on the same server as ExponetDB.',
  'breakGlass.channels.kind.webhook': 'Webhook',
  'breakGlass.channels.kind.webhook.hint': 'A signed POST to an address of yours.',
  'breakGlass.channels.kind.heartbeat': 'Heartbeat',
  'breakGlass.channels.kind.heartbeat.hint':
    'ExponetDB calls this address about once a minute. A watching service behind it alarms you when the calls stop. Set it there to 1 minute and 2 minutes of grace.',
  'breakGlass.channels.smtpHost': 'Mail server',
  'breakGlass.channels.smtpHost.invalid':
    'Use the public host name of the mail server in lower case, for example smtp.example.com.',
  'breakGlass.channels.smtpPort': 'Port',
  'breakGlass.channels.smtpPort.hint': 'Both are encrypted. Some hosting providers block 465.',
  'breakGlass.channels.smtpPort.465': '465 (TLS)',
  'breakGlass.channels.smtpPort.587': '587 (STARTTLS)',
  'breakGlass.channels.username': 'User name',
  'breakGlass.channels.password': 'Password or API key',
  'breakGlass.channels.login.invalid': 'Enter the user name and the password of the mail server.',
  'breakGlass.channels.from': 'Sender address',
  'breakGlass.channels.to': 'Recipients',
  'breakGlass.channels.to.hint': '1 to 10 addresses, separated by commas.',
  'breakGlass.channels.addresses.invalid':
    'Enter a sender address and 1 to 10 recipient addresses.',
  'breakGlass.channels.add': 'Add a channel…',
  'breakGlass.channels.add.title': 'Plan a notification channel',
  'breakGlass.channels.add.description':
    'The plan seals these settings in the secrets store. Apply it on its review page with a fresh proof.',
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
  'breakGlass.channels.quiet': 'Quiet hours',
  'breakGlass.channels.quiet.hint':
    'Warnings wait and come together at the end. Critical alerts and break-glass messages always go out.',
  'breakGlass.channels.quiet.no': 'None',
  'breakGlass.channels.quiet.yes': 'Every day',
  'breakGlass.channels.quiet.from': 'From',
  'breakGlass.channels.quiet.to': 'To',
  'breakGlass.channels.quiet.zone': 'Time zone',
  'breakGlass.channels.quiet.invalid': 'Enter two different times.',
  'breakGlass.channels.quiet.same': 'Nothing is changed yet.',
  'breakGlass.channels.quiet.now': 'Quiet from {from} to {to} ({timeZone})',
  'breakGlass.channels.quiet.change': 'Quiet hours…',
  'breakGlass.channels.quiet.changeOf': 'Quiet hours… {name}',
  'breakGlass.channels.quiet.title': 'Plan quiet hours',
  'breakGlass.channels.quiet.description':
    'The change is made by a plan that you apply on its review page.',
  'breakGlass.channels.disable': 'Plan to disable',
  'breakGlass.channels.enable': 'Plan to enable',
  'breakGlass.channels.ownerOnly': 'Only owners and admins see and change the channels.',
} as const satisfies Readonly<Record<string, string>>
