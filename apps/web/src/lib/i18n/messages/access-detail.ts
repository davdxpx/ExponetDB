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
    'A service account acts as itself with a client, a machine grant or API keys. It can never hold more than the person responsible for it.',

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
