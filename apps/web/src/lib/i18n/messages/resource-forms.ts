/**
 * Messages of the create-and-edit sheets of the registry and infrastructure lists
 * (`ResourceSheet`, design-system.md §3 "Create and edit"): the pages' primary actions, the
 * sheets' titles and descriptions, and the edit entries of a row.
 */
export const resourceFormMessages = {
  'resource.plan.note':
    'This creates a plan. Nothing changes until the plan is approved and applied; its review page opens next.',

  // ----- products -----
  'settings.products.new': 'New product',
  'settings.products.sheet.title': 'New product',
  'settings.products.sheet.description':
    'A product is the first part of every target path, such as shop in shop/platform/production.',

  // ----- projects -----
  'settings.projects.new': 'New project',
  'settings.projects.sheet.title': 'New project',
  'settings.projects.sheet.description':
    'A project is the second part of every target path. Its managed schemas decide what fingerprints and drift checks cover.',
  'settings.projects.edit.title': 'Edit project {path}',
  'settings.projects.edit.description':
    'Change the display name or the managed schemas. The slug stays: target paths never change.',

  // ----- environments -----
  'settings.environments.new': 'New environment',
  'settings.environments.sheet.title': 'New environment',
  'settings.environments.sheet.description':
    'An environment is the last part of every target path. Its tier decides whether changes are production changes.',
  'settings.environments.sheet.product': 'Product',
  'settings.environments.sheet.product.placeholder': 'Choose a product',
  'settings.environments.sheet.product.required': 'Choose a product.',
  'settings.environments.edit.title': 'Edit environment {slug}',
  'settings.environments.edit.description':
    'Change the name, tier, order or the evidence a change needs before it reaches this environment.',
  'settings.environments.edit.label': 'Edit environment {slug}',

  // ----- servers -----
  'infra.servers.new': 'Register server',
  'infra.servers.sheet.title': 'Register a server',
  'infra.servers.loadMore': 'Load more servers',
  'infra.servers.sheet.description':
    'A server is a host your clusters run on. It holds no address: endpoint addresses belong to a cluster.',

  // ----- clusters -----
  'infra.clusters.new': 'Register cluster',
  'infra.clusters.loadMore': 'Load more clusters',
  'infra.nodes.loadMore': 'Load more nodes',
  'infra.clusters.declared': 'Declared: {tier}',
  'infra.clusters.declared.none': 'Declared: none, treated as production',
  'infra.clusters.tier.targets': 'Targets:',
  'infra.register.server': 'Server',
  'infra.register.server.hint':
    'The server the cluster runs on, if it is registered. The server then lists it, and the server cannot be removed while it is there.',
  'infra.register.server.none': 'No server (not known or not registered)',
  'infra.register.server.failed':
    'The servers could not be read; the cluster is registered without a server.',
  'infra.register.server.fixed': 'Runs on the server',
  'infra.server.clusters.register': 'Register cluster on this server',
  'infra.register.missing': 'Registering a cluster needs the permission registry.manage.',
} as const satisfies Readonly<Record<string, string>>
