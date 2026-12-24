/**
 * The policy rules in plain words, for whoever approves a plan (design-system.md §4, "Approval
 * words"): what a rule wants (`.wants`) and why it applies to this plan (`.here`). The second is
 * said only for a rule that applied, never for one that could not be checked, and names every
 * cause the rule can have. The rule's id and its own message stay below these words. A test holds
 * this list against the rule catalog (`packages/policy/src/catalog`); a rule without words here
 * shows its own message.
 */
export const policyRuleMessages = {
  // Migrations
  'policyRule.migration.agent-production.wants':
    'A person has to agree before an AI agent or a program changes or checks a production database.',
  'policyRule.migration.agent-production.here':
    'This plan was not made by a person in the Web App or the command line.',
  'policyRule.migration.agent-procedural.wants':
    'A person has to agree when an AI agent or a program plans SQL that runs code of its own.',
  'policyRule.migration.agent-procedural.here':
    'This plan was not made by a person in the Web App or the command line, and its SQL runs or creates code, or nobody could tell.',
  'policyRule.migration.procedural-nontransactional.wants':
    'SQL that runs code of its own must be undone as a whole when it fails.',
  'policyRule.migration.procedural-nontransactional.here':
    'This migration keeps each finished statement, and it runs or creates code, or nobody could tell. What such code does could not be undone.',
  'policyRule.migration.compatibility.wants':
    'A person has to agree when a change does more than add something to production.',
  'policyRule.migration.compatibility.here':
    'This change can break an application, change or delete data, or its effect is not known.',
  'policyRule.migration.lock-risk.wants':
    'A person has to agree when applications may have to wait for a production table.',
  'policyRule.migration.lock-risk.here':
    'While this runs, applications may not be able to read or write a table, or nobody could tell.',
  'policyRule.migration.nontransactional.wants':
    'A person has to agree when a change on production can stop halfway and stay half done.',
  'policyRule.migration.nontransactional.here':
    'Each finished statement of this change stays, also when a later one fails.',
  'policyRule.migration.destructive-backup.wants':
    'A checked backup from the last 24 hours has to exist before something on production is removed or overwritten.',
  'policyRule.migration.destructive-backup.here':
    'This change removes something or overwrites data, or nobody could tell what it does.',
  'policyRule.migration.staging-evidence.wants':
    'A change has to run and pass its check on the test environment before production.',
  'policyRule.migration.staging-evidence.here':
    'There is no proof that this change ran and passed its check there.',
  'policyRule.migration.staging-verify-digest.wants':
    'The check that passed on the test environment has to be the one used on production.',
  'policyRule.migration.staging-verify-digest.here':
    'The check of this change is not the one that passed there.',
  'policyRule.migration.dependencies-verified.wants':
    'Whatever a change builds on has to have passed its check on production.',
  'policyRule.migration.dependencies-verified.here':
    'Something this change builds on has no passed check here.',
  'policyRule.migration.fingerprint-lineage.wants':
    'A person has to agree when the test environment was not like production.',
  'policyRule.migration.fingerprint-lineage.here':
    'The structure of the two databases differed, so the test may not show what happens here.',
  'policyRule.migration.fingerprint-lineage-legacy.wants':
    'The test environment should be like production.',
  'policyRule.migration.fingerprint-lineage-legacy.here':
    'The two databases differ, or nobody could compare them. Their history came from another tool.',
  'policyRule.migration.execution-role-parity.wants':
    'The role that runs a change should have the same rights on the test environment as on production.',
  'policyRule.migration.execution-role-parity.here':
    'The rights differ, or nobody could compare them, so the test proves less.',
  'policyRule.migration.execution-role-exception.wants':
    'The role that runs a change should obey the row rules of the database.',
  'policyRule.migration.execution-role-exception.here':
    'An exception was recorded for this role: it sees all rows.',
  'policyRule.migration.execution-role.wants':
    'A change runs only as a role that was set up for it, that cannot sign in and that holds no administrator rights.',
  'policyRule.migration.execution-role.here': 'That role is not set up, or it cannot be used.',
  'policyRule.migration.import-execution-role.wants':
    'The replay of an old history runs only as a role that was set up for it, that cannot sign in and that holds no administrator rights.',
  'policyRule.migration.import-execution-role.here': 'That role cannot be used on the test copy.',
  'policyRule.migration.lint-errors.wants': 'Nothing may be found that blocks a change.',
  'policyRule.migration.lint-errors.here':
    'At least one thing was found, in its files or in how this database is set up. The list stands under What changes.',
  'policyRule.migration.pg-version.wants':
    'The database server has to have a version the change is made for.',
  'policyRule.migration.pg-version.here': 'This server has another version.',
  'policyRule.migration.extensions.wants':
    'The extensions a change needs have to be installed first.',
  'policyRule.migration.extensions.here': 'One is missing here or has another version.',
  'policyRule.migration.observed-target.wants':
    'ExponetDB never changes a database that it only watches.',
  'policyRule.migration.observed-target.here': 'This database is only watched.',
  'policyRule.migration.verify-consumer-code.wants':
    'A person has to agree when the check afterwards runs code from the database.',
  'policyRule.migration.verify-consumer-code.here': 'The check of this change runs such code.',
  'policyRule.migration.verify-supersedes-production.wants':
    'A person has to agree before a new check closes a stuck change on production.',
  'policyRule.migration.verify-supersedes-production.here': 'This check closes one.',
  'policyRule.migration.rollback-production.wants':
    'A person has to agree before a change on production is taken back.',
  'policyRule.migration.rollback-production.here': 'This plan takes one back.',
  'policyRule.migration.give-up-production.wants':
    'A person has to agree before a stopped change on production is given up.',
  'policyRule.migration.give-up-production.here': 'This plan gives one up.',
  'policyRule.migration.baseline-production.wants':
    'A person has to agree before the old history of a production database is recorded as done.',
  'policyRule.migration.baseline-production.here': 'This plan records it.',
  'policyRule.migration.ledger-reconcile-production.wants':
    'A person has to agree before ExponetDB accepts the list of changes found in a production database as the true one.',
  'policyRule.migration.ledger-reconcile-production.here': 'This plan accepts it.',
  'policyRule.drift.accept-prod.wants':
    'A person has to agree before the present structure of a production database counts as right.',
  'policyRule.drift.accept-prod.here': 'This plan accepts it for a production database.',
  // Restores and backups
  'policyRule.restore.human-only.wants':
    'Only a person restores a backup, tries one out or throws a restored copy away.',
  'policyRule.restore.human-only.here':
    'This plan was not made by a person in the Web App or the command line.',
  'policyRule.restore.recovery-approval.wants':
    'A person has to agree before a backup is restored for real use.',
  'policyRule.restore.recovery-approval.here': 'This plan restores one.',
  'policyRule.restore.recovery-discard-approval.wants':
    'A person has to agree before a restored copy is thrown away.',
  'policyRule.restore.recovery-discard-approval.here':
    'This plan deletes a copy that was restored for real use.',
  'policyRule.restore.source-verified.wants':
    'A restore starts only from a checked backup, with everything up to the chosen moment.',
  'policyRule.restore.source-verified.here':
    'The backup has no passed check, or a part up to that moment may be missing.',
  'policyRule.restore.target-identity.wants': 'A restore never goes over a database that exists.',
  'policyRule.restore.target-identity.here':
    'The place this plan names is not a new one, or not the one for this kind of restore.',
  'policyRule.restore.clone-masking.wants':
    'A copy of a database for other use has to hide personal data first.',
  'policyRule.restore.clone-masking.here': 'ExponetDB cannot do that yet, so it makes no copy.',
  'policyRule.backup.change-prod-approval.wants':
    'A person has to agree before the backup store, the backup settings or a recorded check of production change.',
  'policyRule.backup.change-prod-approval.here': 'This plan changes them.',
  'policyRule.backup.repository-runs-allowed.wants':
    'ExponetDB makes a backup only where it is allowed to.',
  'policyRule.backup.repository-runs-allowed.here':
    'This backup store does not allow it, or not this kind of backup.',
  'policyRule.backup.run-agent-prod-approval.wants':
    'A person has to agree before an AI agent or a program starts a backup of production.',
  'policyRule.backup.run-agent-prod-approval.here':
    'This plan was not made by a person in the Web App or the command line.',
  // Servers, clusters and connections
  'policyRule.node.prod-apply-approval.wants':
    'A person has to agree before something changes on a production server.',
  'policyRule.node.prod-apply-approval.here': 'This plan changes one.',
  'policyRule.node.lifecycle-reauth.wants':
    'Whoever takes a server out of ExponetDB proves first who they are.',
  'policyRule.node.lifecycle-reauth.here': 'This plan takes one out.',
  'policyRule.target.register-prod-approval.wants':
    'A person has to agree before ExponetDB starts to manage a production database.',
  'policyRule.target.register-prod-approval.here': 'This plan registers one.',
  'policyRule.registry.execution-role-exception-production.wants':
    'A person has to agree before a role on production may see all rows, or may no longer.',
  'policyRule.registry.execution-role-exception-production.here': 'This plan changes that.',
  'policyRule.registry.cluster-adopt-agent-approval.wants':
    'A person has to agree before ExponetDB takes over a production database server.',
  'policyRule.registry.cluster-adopt-agent-approval.here': 'This plan takes one over.',
  'policyRule.connections.replication-protect.wants':
    'Connections of backups, standby servers and the background work of PostgreSQL itself are not stopped here.',
  'policyRule.connections.replication-protect.here': 'This connection is one of them.',
  'policyRule.connections.no-superuser-terminate.wants':
    'Connections of the database administrator and of ExponetDB itself are never stopped here.',
  'policyRule.connections.no-superuser-terminate.here': 'This connection is one of them.',
  'policyRule.connections.prod-terminate-approval.wants':
    'A person has to agree before an AI agent or a program ends a connection on production.',
  'policyRule.connections.prod-terminate-approval.here':
    'This plan was not made by a person in the Web App or the command line.',
  'policyRule.data.read.wants': 'Rows of this database are read only by those its settings allow.',
  'policyRule.data.read.here': 'The settings do not allow it for this caller.',
  // Access
  'policyRule.access.no-self-escalation.wants':
    'Nobody gives a role to themselves, or one with rights they do not hold.',
  'policyRule.access.no-self-escalation.here': 'This plan gives such a role.',
  'policyRule.access.within-reach.wants':
    'Whoever manages access for one product or project gives and takes roles only there, only to other people, and never more or longer than their own.',
  'policyRule.access.within-reach.here': 'This plan goes beyond that.',
  'policyRule.access.approval-above.wants':
    'When somebody who manages access for only one product or project gives a role that can manage access or approve, a person whose own role reaches further has to agree. Only a role for a single test database is exempt.',
  'policyRule.access.approval-above.here': 'This plan gives such a role.',
  'policyRule.access.owner-only.wants':
    'Only an owner gives or takes the owner role, changes any role of an owner, or locks, unlocks or erases an owner.',
  'policyRule.access.owner-only.here': 'This plan affects an owner and was not made by one.',
  'policyRule.access.last-owner.wants': 'At least one owner always stays.',
  'policyRule.access.last-owner.here': 'This plan would take away the last one.',
  'policyRule.access.policy-safety.wants': 'Only an owner makes the protection rules weaker.',
  'policyRule.access.policy-safety.here':
    'This plan makes them weaker, or nobody could tell, and was not made by an owner.',
  'policyRule.access.erase-approval.wants':
    'A person has to agree before the data of a person is erased.',
  'policyRule.access.erase-approval.here': 'This plan erases it.',
  'policyRule.approval.self-approval.wants':
    'Whether people may approve their own plans is a setting.',
  'policyRule.approval.self-approval.here': 'It is switched off, so somebody else has to approve.',
  'policyRule.approval.batch-limits.wants': 'Only so many changes are approved at once.',
  'policyRule.approval.batch-limits.here': 'These are more.',
  'policyRule.authorization.window-limits.wants':
    'One confirmation of your identity covers only so many of your own plans, and only for a short time.',
  'policyRule.authorization.window-limits.here': 'This one covers more, or lasts longer.',
  // Emergency access
  'policyRule.breakglass.one-active.wants':
    'A person can have only so many emergency accesses for a database at a time.',
  'policyRule.breakglass.one-active.here': 'This person already has as many as allowed.',
  'policyRule.breakglass.rate.wants':
    'Emergency access is limited: how often for a person and how long for a database, within 24 hours.',
  'policyRule.breakglass.rate.here': 'A limit of the last 24 hours is reached.',
  'policyRule.breakglass.review-backlog.wants':
    'Earlier emergency access is reviewed before there is a new one.',
  'policyRule.breakglass.review-backlog.here': 'Reviews for this person are overdue.',
  'policyRule.breakglass.notification-minimum.wants':
    'The owners are told outside ExponetDB when emergency access is used, unless going on without that is allowed and accepted.',
  'policyRule.breakglass.notification-minimum.here':
    'No such way is set up, and going on without it was not accepted or is not allowed.',
  'policyRule.breakglass.scope.wants': 'Emergency access ends soon and is used only a few times.',
  'policyRule.breakglass.scope.here': 'This one asks for more.',
} as const satisfies Readonly<Record<string, string>>
