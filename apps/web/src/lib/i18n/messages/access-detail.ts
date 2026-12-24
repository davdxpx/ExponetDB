/**
 * Messages of the resource pages under Access (person, service account, OAuth client): their
 * frames, the lifecycle block and what an erasure removes (design-system.md §3, "Detail pages").
 */
export const accessDetailMessages = {
  'access.detail.facts': 'Details',
  'access.service.id': 'Service account ID',

  // ----- the service account page -----
  'access.service.page.title': 'Service account',
  'access.service.page.what': 'Service account',
  'access.service.page.description':
    'A service account acts as itself with a client, a machine grant or API keys. One person is responsible for it. It keeps its own roles when that person’s roles change.',

  // ----- the service accounts list -----
  'access.services.column.name': 'Name',
  'access.services.column.state': 'State',
  'access.services.column.responsible': 'Responsible',
  'access.services.column.credentials': 'Credentials',
  'access.services.credentials': 'Active API keys: {keys}. Active grants: {grants}.',
  'access.services.new': 'New service account',
  'access.services.sheet.title': 'New service account',
  'access.services.sheet.description':
    'It starts active with no role and no credential. You are the person responsible for it.',

  'access.service.responsible.gone':
    'This person is no longer active, and the account still works. Name another person or disable the account.',
  'access.service.undecided':
    'These people are no longer active, but a key or grant they set up still works here. Decide about it on their page.',
  'access.service.enable.nobody':
    'The person responsible for this account is no longer active. Change the responsible person first. Nothing was changed.',
  'access.service.responsible.change': 'Change responsible person',
  'access.service.responsible.change.body':
    'Another active person answers for this account. They must hold every permission of its roles in the same place. Its roles, keys and grants stay as they are.',
  'access.service.responsible.change.action': 'Change person',
  'access.service.responsible.choose': 'Choose the new responsible person.',
  'access.service.responsible.notActive':
    'The chosen person is not active. Choose somebody else. Nothing was changed.',
  'access.service.responsible.samePerson':
    'The chosen person is the one who gives the account up. Choose somebody else. Nothing was changed.',
  'access.service.responsible.missingPermissions':
    'The chosen person does not hold everything the account may do. Missing: {permissions}. Nothing was changed.',
  'access.service.responsible.changed': 'The responsible person was changed.',

  // ----- what a person leaves behind -----
  'people.answersFor': 'Responsible for these service accounts',
  'people.given.title': 'Roles this person gave',
  'people.given.body':
    'Nothing that happens to this person takes them away. Whoever manages access removes one on the page of its holder. Roles of disabled holders are not listed; they work again once the holder is enabled.',
  'people.given.cut':
    'The newest {shown} of {total}. The access review has the others among all live bindings.',
  'people.given.holder': 'Holder of the role',
  'people.given.since': 'Since',
  'people.given.stay':
    'Disabling this person does not take away {count, plural, one {the role} other {the # roles}} they gave to others.',
  'people.given.stolen':
    'If the account was stolen, check what it gave: whoever used it may have let somebody else in.',
  'people.given.more': 'And {count} more.',
  'people.given.unread':
    'The roles this person gave to others could not be read. Disabling does not take them away.',
  'people.given.afterwards': 'Roles they gave to others were not taken away.',
  'people.leaving.loading': 'Reading what this person is responsible for…',
  'people.leaving.failed':
    'What this person is responsible for could not be read: {reason} You can still end everything in one step.',
  'people.leaving.intro':
    'Service accounts and keys go on working without this person. Decide about each one.',
  'people.leaving.all': 'Stolen account: end everything at once',
  'people.leaving.all.body':
    'Ends every service account this person is responsible for and every API key, client key and grant they set up. Whatever uses them stops at once.',
  'people.leaving.accounts': 'Service accounts they are responsible for',
  'people.leaving.credentials': 'Keys and grants they set up. They may have a copy of the secret.',
  'people.leaving.choose': 'Choose…',
  'people.leaving.account.uses': 'Active API keys: {keys}. Active grants: {grants}.',
  'people.leaving.account.end': 'End the account with its keys and grants',
  'people.leaving.account.give': 'Give it to {name}',
  'people.leaving.key': 'API key {name}',
  'people.leaving.grant': 'Machine grant',
  'people.leaving.clientKeys': 'Public keys of the client',
  'people.leaving.credential.of': 'Of the service account {account}.',
  'people.leaving.credential.end': 'End it',
  'people.leaving.credential.keep': 'Keep it (recorded in the audit)',
  'people.leaving.missing': 'Decide about everything in the list first. Still open: {count}.',
  'people.leaving.erase.disableFirst':
    'This person is responsible for service accounts or set up keys that still work. Disable the person first and decide about each one there; then plan the erasure.',
  'people.leaving.erase.decideFirst':
    'This person left service accounts or keys behind that still work. Decide about each one under “Decide what they left behind”; then plan the erasure.',
  'people.leaving.unread': 'What this person is responsible for could not be read: {reason}',
  'people.leaving.people.failed':
    'The people an account can be given to could not be read: {reason}',
  'people.leaving.people.loading': 'Reading the people an account can be given to…',
  'people.leaving.people.cut': 'There are too many people to list: some are missing here.',
  'people.leaving.decide': 'Decide what they left behind',
  'people.leaving.decide.body':
    'This person can no longer sign in, but service accounts or keys they left behind still work.',
  'people.leaving.decide.action': 'Save decisions',
  'people.leaving.decide.done': 'What this person left behind is decided.',

  // ----- the person page -----
  'people.page.title': 'Person',
  'people.page.what': 'Person',
  'people.page.description':
    'A person signs in with their own factors and acts with the roles bound to them.',
  'people.erase.typed': "The person's name",
  'people.column.name': 'Name',
  'people.column.email': 'Address',
  'people.column.state': 'State',
  'people.column.roles': 'Roles',
  'people.roles.none': 'No role',
  'people.roles.unknown': 'Not read',
  'people.roles.partial': 'Not all read',
  'people.new': 'Invite person',

  // ----- the OAuth client page -----
  'access.client.page.title': 'OAuth client',
  'access.client.page.what': 'OAuth client',
  'access.client.page.description':
    'An application that signs people in with OAuth. Everything it declares about itself is shown as untrusted text.',
  'access.client.lifecycle.title': 'Review and lifecycle',
  'access.client.lifecycle.none': 'Nothing to decide for this client.',
  'access.client.disable.grants': 'Active grants now: {count}.',
  'access.client.disable.grants.notReported': 'The server does not report its active grants.',
  'access.clients.new': 'Add client',
  'access.clients.column.name': 'Name',
  'access.clients.column.registration': 'Registration',
  'access.clients.column.state': 'State',
  'access.clients.column.lastUsed': 'Last used',

  'access.service.roles.description':
    'What the account may do. Its keys and grants can only narrow these roles, never widen them.',
  'access.bindings.none.erased': 'An erased identity holds no role.',
  'people.bindings.none.disabled': 'No role. A disabled person cannot sign in.',
  'access.service.roles.none': 'No role: every request of this account is refused.',
  'people.lifecycle.self':
    'You cannot disable, erase or remove your own roles here. Another owner or administrator can.',
  'people.binding.remove.what': 'This removes the role {role} at {scope}.',
  'people.binding.remove.whatWho': 'This removes the role {role} at {scope} from {who}.',
  'access.services.column.roles': 'Roles',

  // ----- the lifecycle block -----
  'access.lifecycle.title': 'Lifecycle',
  'access.lifecycle.erased': 'An erased identity has no lifecycle actions left.',

  // ----- what an erasure removes -----
  'access.erase.impact.removes': 'The erasure plan removes',
  'access.erase.impact.person.identity':
    'The name, the e-mail address and the profile picture; only the ID and a pseudonymous label stay',
  'access.erase.impact.service.identity':
    'The name of the account; only the ID and a pseudonymous label stay',
  'access.erase.impact.sessions':
    'Every session, sign-in factor and unused invitation or recovery link',
  'access.erase.impact.bindings': 'Its active role bindings: {count}',
  'access.erase.impact.bindings.unknown': 'Its active role bindings (how many could not be read)',
  'access.erase.impact.revokes': 'Revoked in the same step (reason: identity erased)',
  'access.erase.impact.grants': 'Active grants: {count}. Every token of them stops working.',
  'access.erase.impact.grants.unknown': 'Its active grants (how many could not be read).',
  'access.erase.impact.apiKeys': 'Active API keys: {count}.',
  'access.erase.impact.apiKeys.unknown': 'Its active API keys (how many could not be read).',
  'access.erase.impact.client': 'Its OAuth client is disabled.',
  'access.erase.impact.atLeast': 'At least {count}',
  'access.erase.impact.stays': 'Stays',
  'access.erase.impact.audit':
    'Audit events, plans and operations, with the ID and the pseudonymous label',
  'access.erase.impact.lastOwner': 'The last owner of the installation can never be erased',
} as const satisfies Readonly<Record<string, string>>
