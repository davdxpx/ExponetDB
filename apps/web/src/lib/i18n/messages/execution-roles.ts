/**
 * Messages of a project's execution roles (`/p/<product>/<project>/execution-roles`,
 * `src/features/projects/execution-roles-page.tsx`, ADR-0034).
 */
export const executionRolesMessages = {
  'executionRoles.title': 'Execution roles',
  'executionRoles.description':
    'The PostgreSQL roles migrations of this project run as, per environment, and the roles allowed to serve although they bypass row-level security.',
  'executionRoles.what': 'Execution roles',
  'executionRoles.notListed':
    'This project is not in the projects this page reads, so its execution roles cannot be shown.',
  'executionRoles.notPermitted': 'Needs the permission {permission}.',
  'executionRoles.plan': 'Create plan',
  'executionRoles.map.title': 'Project map',
  'executionRoles.map.description':
    'Each alias a migration names and the role it takes in every environment that binds nothing else. The map is part of the project configuration.',
  'executionRoles.map.empty': 'The project defines no execution role alias.',
  'executionRoles.environments.title': 'Environments',
  'executionRoles.environments.description':
    'The role each alias takes in an environment: the project map, or a role bound for that environment only.',
  'executionRoles.environments.empty': 'The project has no environment yet.',
  'executionRoles.environment.caption': 'Execution roles of {environment}',
  'executionRoles.column.alias': 'Alias',
  'executionRoles.column.role': 'Role',
  'executionRoles.column.effective': 'Role used',
  'executionRoles.column.source': 'From',
  'executionRoles.column.environment': 'Environment',
  'executionRoles.column.state': 'State',
  'executionRoles.column.reason': 'Reason',
  'executionRoles.column.actions': 'Actions',
  'executionRoles.role.none': 'Not set',
  'executionRoles.source.project': 'Project map',
  'executionRoles.source.environment': 'Bound here',
  'executionRoles.source.instead': 'Project map:',
  'executionRoles.bindings.change': 'Change roles',
  'executionRoles.bindings.noAliases': 'The project defines no alias to bind.',
  'executionRoles.bindings.title': 'Change the roles of {environment}',
  'executionRoles.bindings.body':
    'Bind an alias to another role for this environment only. Leave a field empty to use the project map. The plan opens for review; nothing changes until it is applied.',
  'executionRoles.bindings.none':
    'No alias is bound: the plan removes every binding of this environment.',
  'executionRoles.bindings.count': '{count} aliases bound to their own role.',
  'executionRoles.bindings.countOne': '1 alias bound to its own role.',
  'executionRoles.bindings.problem': '{alias}: {problem}',
  'executionRoles.role.empty': 'Enter the PostgreSQL role.',
  'executionRoles.role.tooLong': 'A role name has at most 63 bytes.',
  'executionRoles.role.control': 'A role name has no control character.',
  'executionRoles.role.reserved':
    'Roles starting with pg_ or exponetdb_ cannot be execution roles.',
  'executionRoles.reason.short': 'Write a reason of at least 20 characters.',
  'executionRoles.reason.long': 'A reason has at most 1,000 characters.',
  'executionRoles.reason.control':
    'A reason has no control character other than a line break or a tab.',
  'executionRoles.reason.hint':
    'Recorded in the plan and the audit for good. Never paste a password or a key.',
  'executionRoles.reviewBy': 'Review by (optional)',
  'executionRoles.reviewBy.hint':
    'After this date the exception excuses nothing until a person declares it again.',
  'executionRoles.reviewBy.invalid': 'Enter the review date as a date.',
  'executionRoles.reviewBy.past': 'The review date must be after today.',
  'executionRoles.exceptions.title': 'BYPASSRLS exceptions',
  'executionRoles.exceptions.description':
    'A role that bypasses row-level security serves as an execution role only where an exception for it is declared. Nothing but BYPASSRLS is ever excused.',
  'executionRoles.exceptions.filter': 'Exceptions shown',
  'executionRoles.exceptions.show.active': 'Not revoked',
  'executionRoles.exceptions.show.all': 'All, including {count} revoked',
  'executionRoles.exceptions.empty.active': 'No exception is declared.',
  'executionRoles.exceptions.empty.all': 'No exception was ever declared for this project.',
  'executionRoles.exception.bypassrls': 'BYPASSRLS excused',
  'executionRoles.exception.state.active': 'In force',
  'executionRoles.exception.state.expired': 'Review date passed, excuses nothing',
  'executionRoles.exception.state.revoked': 'Revoked',
  'executionRoles.exception.declared': 'Declared',
  'executionRoles.exception.reviewBy': 'Review by {date}',
  'executionRoles.exception.revoked': 'Revoked',
  'executionRoles.exception.revokeReason': 'Why revoked:',
  'executionRoles.declare': 'Declare an exception',
  'executionRoles.declare.title': 'Declare a BYPASSRLS exception',
  'executionRoles.declare.body':
    'Allow one role with BYPASSRLS to serve as an execution role in one environment. The plan opens for review; nothing changes until it is applied.',
  'executionRoles.declare.production':
    'This is a production environment: the plan needs an approval by another person.',
  'executionRoles.revoke': 'Revoke',
  'executionRoles.revoke.title': 'Revoke the exception',
  'executionRoles.revoke.body':
    'Once applied, the role no longer serves where it bypasses row-level security, and open plans that relied on the exception become stale.',
} as const satisfies Readonly<Record<string, string>>
