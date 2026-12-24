/**
 * Messages of the access lifecycle (maturation workstream ACC): time-bound
 * role bindings and incident access, the access review, who got what in the
 * audit, the approval rules on the policies page and what an API key's last
 * use says.
 */
export const accessLifecycleMessages = {
  // ----- time-bound bindings and incident access (binding form) -----
  'access.terms.ends': 'Access ends',
  'access.terms.ends.hint':
    'The end is set on the server clock when the plan is created and named in the plan. Access stops at that moment, also if the plan waits for an approval: a long wait shortens the access, and a plan approved after its end is refused.',
  'access.terms.ends.never': 'No end (stays until removed)',
  'access.terms.ends.hours': 'After {hours} hours',
  'access.terms.ends.minutes': 'After {minutes} minutes',
  'access.terms.ends.hour': 'After 1 hour',
  'access.terms.ends.days': 'After {days} days',
  'access.terms.ends.ownerNever': 'The owner role never ends.',
  'access.terms.incident': 'Incident access',
  'access.terms.incident.hint':
    'One target, viewer, operator or developer, at most 24 hours, with a reason. Developer is the role that reads rows.',
  'access.terms.incident.reason': 'Reason (required)',
  'access.terms.incident.reason.missing': 'Incident access needs a reason.',
  'access.terms.incident.target': 'Incident access applies to one target: choose Target above.',
  'access.terms.incident.role': 'Incident access grants viewer, operator or developer.',
  'access.terms.noEnd.production':
    'Without an end this access stays until someone removes it. It is flagged in the access review.',
  'access.binding.untilLabel': 'Ends',
  'access.binding.allows': 'What this role allows ({count} permissions)',
  'access.binding.allows.list': 'Permissions of {role}',

  // ----- the access review -----
  'access.review.title': 'Access review',
  'access.review.description':
    'Every role binding that reaches production right now: who holds it, where, who granted it, since and until when.',
  'access.review.what': 'Access review list',
  'access.review.list': 'Bindings that reach production',
  'access.review.all': 'Show every live binding',
  'access.review.production': 'Show production only',
  'access.review.empty.title': 'No binding reaches production',
  'access.review.empty.body':
    'No live role binding covers a production scope. Owners always do; if none is listed, the read was cut.',
  'access.review.column.who': 'Who',
  'access.review.column.scope': 'Where',
  'access.review.column.grantedBy': 'Granted by',
  'access.review.column.since': 'Since',
  'access.review.column.until': 'Until',
  'access.review.column.lastUsed': 'Last used',
  'access.review.column.covers': 'Production targets now',
  'access.review.until.never': 'No end',
  'access.review.grantedBy.bootstrap': 'First-owner setup',
  'access.review.lastUsed.notRecorded': 'Not recorded',
  'access.review.covers.none': 'None registered yet',
  'access.review.covers.count': '{count} targets',
  'access.review.flag.no_end': 'No end',
  'access.review.flag.global_scope': 'Everything',
  'access.review.flag.owner_role': 'Owner',
  'access.review.flag.service_account': 'Service account',
  'access.review.flag.no_responsible_person': 'Nobody responsible',
  'access.review.without.title': 'Service accounts somebody left behind',
  'access.review.without.body':
    'These accounts still work, but the person responsible for them is no longer active, or a key or grant of somebody who left still works. Open each one and decide.',
  'access.review.without.loading': 'Looking for service accounts somebody left behind.',
  'access.review.without.failed':
    'Service accounts somebody left behind could not be read: {reason}',
  'access.review.without.more': 'Only the first {count} are listed.',
  'access.review.observed': 'Read at {time}.',
  'access.review.more': 'Bindings after the first {count}',
  'access.review.loadMore': 'Load more bindings',
  'access.review.scope.global': 'Everything',
  'access.review.lastUsed.hint':
    'Use of a single binding is not recorded, so no time is shown instead of an invented one.',

  // ----- who got what in the audit -----
  'audit.details.access': 'Access change',
  'audit.details.access.executor': 'Executed by {executor} for the actor.',
  'audit.details.access.subject': 'Identity',
  'audit.details.access.role': 'Role {role} at {scope}',
  'audit.details.access.ends': 'Ends {time}',
  'audit.details.access.noEnd': 'No end',
  'audit.details.access.incident': 'Incident access',
  'audit.details.access.key': 'API key',
  'audit.details.access.account': 'Service account',
  'audit.details.access.label': 'Label',
  'audit.details.access.scopes': 'Scopes',
  'audit.details.access.tiers': 'Tiers: {tiers}',
  'audit.details.access.rule': 'Rule {rule}, revision {revision}',

  // ----- approval rules on the policies page -----
  'policies.approvals.title': 'Who approves a change',
  'policies.approvals.approvers': 'Who may approve',
  'policies.approvals.approvers.body':
    'People who hold {permission}. Agents and service accounts never approve.',
  'policies.approvals.self': 'Approving your own plan',
  'policies.approvals.self.yes': 'Allowed',
  'policies.approvals.self.no': 'Not allowed',
  'policies.approvals.self.allowed':
    'With an explicit confirmation. A role given in one product or project may need somebody else.',
  'policies.approvals.self.cooling':
    'A critical plan waits {seconds, plural, one {# second} other {# seconds}} and needs a fresh confirmation at apply.',
  'policies.approvals.self.coolingMinutes':
    'A critical plan waits {minutes, plural, one {# minute} other {# minutes}} and needs a fresh confirmation at apply.',
  'policies.approvals.self.denied':
    'Another person must approve. What an agent planned for you does not count as your own.',
  'policies.approvals.source.setting': 'Set (revision {revision}).',
  'policies.approvals.required': 'How many it takes',
  'policies.approvals.required.none': 'No approval',
  'policies.approvals.required.body':
    'At the installation, {count, plural, one {# rule below asks} other {# rules below ask}} for an approval.',
  'policies.approvals.required.differ':
    '{count, plural, one {# rule has} other {# rules have}} settings of single targets.',
  'policies.approvals.required.refusing':
    '{count, plural, one {# rule refuses} other {# rules refuse}} everything: the setting cannot be used.',
  'policies.approvals.required.count': '{count, plural, one {# person} other {# people}}',
  'policies.approvals.required.range': '{fewest} to {most} people',
  'policies.approvals.required.unusable': 'Refuses everything',
  'policies.approvals.required.unusable.why':
    'A value set here cannot be used. The rule refuses everything it covers until it is fixed.',
  'policies.approvals.required.overrides':
    '{count, plural, one {# target has its own setting} other {# targets have their own setting}}',
  'policies.approvals.change.owner':
    'You are an owner: you may make these rules stricter or looser.',
  'policies.approvals.change.other':
    'Whoever holds {permission} may forbid approving your own plan. Allowing it, or changing how many people a rule needs, takes an owner.',
  'policies.approvals.self.allow': 'Plan allowing self-approval',
  'policies.approvals.self.forbid': 'Plan requiring another person',

  // ----- API key last use -----
  'access.keys.lastUse.client': 'Which client used it is not recorded.',
} as const satisfies Readonly<Record<string, string>>
