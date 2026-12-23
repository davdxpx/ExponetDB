/**
 * Who may do what in a target's database. What stands out, what is not known and the ways are in
 * the words of the command line (`exponetdb schema access`), held together by
 * `tooling/test/database-access-words.test.ts`.
 */
export const databaseAccessMessages = {
  'dbAccess.description':
    'Who can read or change what in this database, by which way, and whether the row policies hold them. These are the roles of PostgreSQL, not the people of ExponetDB.',
  'dbAccess.what.all': 'Roles of this database',
  'dbAccess.what.role': 'Access of this role',
  'dbAccess.what.relation': 'Access to this table',
  'dbAccess.back': 'Back to all roles',
  'dbAccess.readAgain': 'Read again',
  'dbAccess.observed': 'Read from the database',
  'dbAccess.incomplete': 'Roles and ways beyond what one read holds',

  'dbAccess.answer.none': 'No role has one of the rights that stand out',
  'dbAccess.answer.some':
    '{count, plural, one {# role has a right that stands out} other {# roles have a right that stands out}}',
  'dbAccess.answer.counts':
    '{roles, plural, one {# role} other {# roles}}, {relations, plural, one {# table or view} other {# tables and views}}, {held, plural, one {# table} other {# tables}} with row security.',

  'dbAccess.standouts.title': 'Stands out',
  'dbAccess.standouts.description':
    'Rights that reach past the ordinary checks, the furthest first.',
  'dbAccess.showMore': 'Show more',
  'dbAccess.standouts.oneStep':
    'Can make itself a member of a role that stands out, or set its password: {roles}',
  'dbAccess.standouts.own': 'ExponetDB itself logs in with it',
  'dbAccess.standouts.noLogin': 'Does not log in itself',
  'dbAccess.changes.title': 'Changes data by ordinary rights',
  'dbAccess.changes.description':
    'By ownership or grants, also after SET ROLE to a role it can take on. The most tables first; row policies can still hold back rows.',
  'dbAccess.changes.line':
    'May change {changes} of {count, plural, one {# table or view} other {# tables and views}}',
  'dbAccess.standouts.elsewhere.title': 'Gets past row policies by another way',
  'dbAccess.standouts.elsewhere.description':
    'Through a view, a copy, a parent table, a partition or a table that shares a child, where no policy of the table applies.',
  'dbAccess.standouts.elsewhere.line':
    '{count, plural, one {Sees rows of # table past its policies} other {Sees rows of # tables past their policies}}',
  'dbAccess.standouts.after': 'After SET ROLE {role}',
  'dbAccess.standouts.through': 'Through {roles}',
  'dbAccess.standouts.superuser': 'Superuser, no check applies',
  'dbAccess.standouts.runs_server_programs': 'Runs programs on the server',
  'dbAccess.standouts.writes_server_files': 'Writes files on the server',
  'dbAccess.standouts.reads_server_files': 'Reads files on the server',
  'dbAccess.standouts.replication': 'Can copy the whole cluster',
  'dbAccess.standouts.bypass_rls': 'Ignores every row policy',
  'dbAccess.standouts.owns_tables_with_policies':
    'Owns tables whose policies do not hold the owner',
  'dbAccess.standouts.writes_all_data': 'May write every table, unless a row policy holds it back',
  'dbAccess.standouts.reads_all_data': 'May read every table, unless a row policy holds it back',
  'dbAccess.standouts.reads_query_texts': 'Sees the statements of every role',

  'dbAccess.roles.title': 'All roles',
  'dbAccess.roles.description':
    'What each role can do, together with every role it can take on. Choose one to see the ways.',
  'dbAccess.roles.filter': 'Find a role',
  'dbAccess.roles.noMatch': 'No role matches',
  'dbAccess.roles.none': 'No role besides the ones PostgreSQL defines',
  'dbAccess.roles.caption': 'Roles of this database',
  'dbAccess.roles.role': 'Role',
  'dbAccess.roles.login': 'Logs in',
  'dbAccess.roles.reads': 'Reads',
  'dbAccess.roles.changes': 'Changes',
  'dbAccess.roles.past': 'Past policies',
  'dbAccess.roles.elsewhere': 'By another way',
  'dbAccess.roles.shown': 'Showing {shown} of {count} roles. Type a name to find another one.',
  'dbAccess.yes': 'Yes',
  'dbAccess.no': 'No',

  'dbAccess.compare.title': 'Compare with another environment',
  'dbAccess.compare.description':
    'Whether the same roles may do the same in staging and production, for example.',
  'dbAccess.compare.go': 'Compare the access of two environments',

  'dbAccess.lookup.title': 'Look at one table',
  'dbAccess.lookup.description': 'Who can read or change it, and by which way.',
  'dbAccess.lookup.label': 'Table or view, with its schema',
  'dbAccess.lookup.example': 'Such as public.orders',
  'dbAccess.lookup.go': 'Show who can use it',
  'dbAccess.lookup.invalid': 'Write the schema, a dot and the name.',

  'dbAccess.role.standouts.none': 'It has none of the rights that stand out.',
  'dbAccess.role.facts': 'Facts about this role',
  'dbAccess.role.login': 'Logs in',
  'dbAccess.role.connect': 'May connect',
  'dbAccess.role.canSwitchTo': 'Can take on',
  'dbAccess.role.canGrantItself': 'Can grant itself',
  'dbAccess.role.canSetPasswordOf': 'Can set password of',
  'dbAccess.role.kept': 'Past policies',
  'dbAccess.role.keptCounts': '{direct} directly, {other} by another way',
  'dbAccess.role.title': 'Role {role}',
  'dbAccess.role.reads': 'Reads',
  'dbAccess.role.changes': 'Changes',
  'dbAccess.role.relations': '{count, plural, one {# table or view} other {# tables and views}}',
  'dbAccess.role.past.title': 'Past the row policies by another way',
  'dbAccess.role.past.description':
    'Each of these can show rows of a table without any policy of that table applying.',
  'dbAccess.role.past.line': '{relation} shows rows of {tables}',
  'dbAccess.role.past.cut':
    'Looked for in {shown} of the {count} tables and views it reaches: further ways can be missing here.',
  'dbAccess.role.tables.title': 'Tables and views it reaches',
  'dbAccess.role.tables.description':
    'As the role itself, and what it gains after SET ROLE to a role it can take on.',
  'dbAccess.role.tables.filter': 'Find a table or view',
  'dbAccess.role.tables.caption': 'Tables and views this role reaches',
  'dbAccess.role.tables.none': 'It reaches no table or view of the managed schemas',
  'dbAccess.role.tables.noMatch': 'No table or view matches',
  'dbAccess.role.tables.relation': 'Table or view',
  'dbAccess.role.tables.may': 'May',
  'dbAccess.role.tables.rows': 'Which rows',
  'dbAccess.role.tables.because': 'Because',
  'dbAccess.role.tables.shown':
    'Showing {shown} of {count} tables and views. Type a name to find another one.',
  'dbAccess.role.tables.cut':
    'The answer holds {shown} of the {count} tables and views it reaches. Look at one table for the others.',
  'dbAccess.role.functions.title': 'Functions that lend it rights',
  'dbAccess.role.functions.description':
    'Each runs with the rights of its owner. What it does with them is not known.',
  'dbAccess.role.functions.caption': 'Functions that run with the rights of their owner',
  'dbAccess.role.functions.function': 'Function',
  'dbAccess.role.functions.owner': 'Runs as',
  'dbAccess.role.functions.can': 'It may',
  'dbAccess.role.functions.call': 'Call',
  'dbAccess.role.functions.attach': 'Attach to a table of its own',
  'dbAccess.role.functions.notAttach': 'Not attach by name',
  'dbAccess.role.functions.notByName': 'Not call by name',
  'dbAccess.role.functions.ownerStandsOut': 'What stands out about that role',
  'dbAccess.role.functions.nothing': 'Nothing',
  'dbAccess.role.newTables.title': 'What it gets on new tables',
  'dbAccess.role.newTables.description':
    'Default privileges of the role itself: these come with every table created from now on. What an owner or a predefined role may do comes on top.',
  'dbAccess.role.newTables.line': '{privileges} on a table that {role} creates in {schema}',
  'dbAccess.role.newTables.otherSchema': 'Any other schema',
  'dbAccess.role.newTables.anySchema': 'Any schema',

  'dbAccess.as.itself': 'As itself',
  'dbAccess.as.after': 'After SET ROLE {role}',
  'dbAccess.as.show':
    '{count, plural, one {Show # more role it can take on} other {Show # more roles it can take on}}',
  'dbAccess.as.more':
    '{count, plural, one {# more role it can take on reaches it.} other {# more roles it can take on reach it.}}',
  'dbAccess.may': 'May',
  'dbAccess.rows': 'Rows',
  'dbAccess.because': 'Because',
  'dbAccess.ownerOnly': 'Only what an owner may change',

  'dbAccess.rows.notByName': 'Not by name: no USAGE on the schema',
  'dbAccess.rows.together': 'Together with a role that has USAGE on the schema',
  'dbAccess.rows.not_applicable': 'No row policies of its own',
  'dbAccess.rows.off': 'Every row, row security is off',
  'dbAccess.rows.bypassedOwner': 'Every row, policies do not hold the owner',
  'dbAccess.rows.bypassed': 'Every row, policies do not hold this role',
  'dbAccess.rows.command': '{command}: policy {policies}',
  'dbAccess.rows.noRow': '{command}: no row, no policy allows it',
  'dbAccess.rows.notHeldBack': '{privileges}: no policy applies',
  'dbAccess.rows.canSwitchOff': 'As the owner it can switch the policies off',
  'dbAccess.rows.untilOwner': 'None until it gives itself the right',
  'dbAccess.rows.noRight': 'None, no right to read or change rows',
  'dbAccess.rows.nothing': 'Nothing to hold back',

  'dbAccess.way.superuser': 'Superuser',
  'dbAccess.way.owner': 'Owner',
  'dbAccess.way.ownerRights': 'Has the rights of the owner',
  'dbAccess.way.grant': 'Granted to it',
  'dbAccess.way.grantThrough': 'Granted',
  'dbAccess.way.public': 'Granted to every role',
  'dbAccess.way.predefined_role': 'Predefined role',

  'dbAccess.relation.facts': 'Facts about this table or view',
  'dbAccess.relation.title': 'Who can use {relation}',
  'dbAccess.relation.kind': 'Kind',
  'dbAccess.relation.kind.table': 'Table',
  'dbAccess.relation.kind.partitioned_table': 'Partitioned table',
  'dbAccess.relation.kind.foreign_table': 'Foreign table',
  'dbAccess.relation.kind.view': 'View',
  'dbAccess.relation.kind.materialized_view': 'Materialized view',
  'dbAccess.relation.owner': 'Owner',
  'dbAccess.relation.schemaOwner': 'Owner of the schema, who may drop it',
  'dbAccess.relation.rowSecurity': 'Row security',
  'dbAccess.relation.on': 'On, but not for the owner',
  'dbAccess.relation.onForced': 'On, for the owner too',
  'dbAccess.relation.relativeOn': 'On',
  'dbAccess.relation.off': 'Off',
  'dbAccess.relation.roles.title': 'Who reaches it',
  'dbAccess.relation.roles.description':
    'The furthest first: roles that see every row past the policies, then roles without policies, then the ones the policies hold.',
  'dbAccess.relation.roles.facts': 'What it may do',
  'dbAccess.relation.roles.none': 'No role reaches it',
  'dbAccess.relation.ways.description':
    'These can show rows of it without a query naming it. A view works only when the role it reads with may read this table. Superusers reach all of them and are not named.',
  'dbAccess.relation.ways.none': 'No view, no other table and no function leads to it',
  'dbAccess.relation.ways.title': 'Other ways to its rows',
  'dbAccess.relation.views.title': 'Views',
  'dbAccess.relation.views.view': 'View',
  'dbAccess.relation.views.reads': 'Reads',
  'dbAccess.relation.views.rights': 'With the rights of',
  'dbAccess.relation.views.policies': 'Row policies',
  'dbAccess.relation.views.through': 'Through {views}',
  'dbAccess.relation.views.owner': 'The owner, {role}',
  'dbAccess.relation.views.caller': 'Whoever asks',
  'dbAccess.relation.views.copy': 'A copy, refreshed as {role}',
  'dbAccess.relation.views.copyRows': 'Not known, a copy',
  'dbAccess.relation.views.callerRows': 'Those of whoever asks',
  'dbAccess.relation.views.bypassed': 'None hold it',
  'dbAccess.relation.views.policed': 'Those of that role',
  'dbAccess.relation.views.noneHere': 'None here',
  'dbAccess.relation.parents.title': 'Parent tables',
  'dbAccess.relation.sharesChildren.title': 'Tables that share a child with it',
  'dbAccess.relation.children.title': 'Partitions and children',
  'dbAccess.relation.relative': 'Table',
  'dbAccess.relation.readers': 'Read by',
  'dbAccess.relation.writers': 'Changed by',
  'dbAccess.relation.functions.title': 'Functions that could reach it',
  'dbAccess.relation.functions.callers': 'EXECUTE held by',
  'dbAccess.relation.functions.everyRole': 'Every role',
  'dbAccess.relation.functions.trigger': 'A trigger function',
  'dbAccess.relation.shown': 'Showing {shown} of {count}.',
  'dbAccess.names.none': 'No role',
  'dbAccess.names.show': 'Show more ({count} left)',
  'dbAccess.names.more': 'And {count} more that this answer leaves out',

  'dbAccess.limits.title': 'Not known from here',
  'dbAccess.limits.description': 'What this answer leaves open.',
  'dbAccess.limits.policy_text_not_judged': 'Whether a policy lets through the right rows',
  'dbAccess.limits.code_not_read':
    'What functions, triggers and rules do with the rights of their owner',
  'dbAccess.limits.connection_rules_not_read':
    'Whether the server lets a role connect (pg_hba.conf)',
  'dbAccess.limits.indirect_changes_not_followed':
    'Changes through a view, a parent, a partition, a table that shares a child or a foreign key, which the policies of the table may not hold, or by dropping it as owner of its schema or database',
  'dbAccess.limits.indirect_reads_not_named':
    'Which tables a view, a copy, a parent or a partition shows, unless it leads past their policies; ask about the table',
  'dbAccess.limits.system_catalogs_not_covered':
    'Grants on the tables of PostgreSQL itself (pg_catalog)',
  'dbAccess.limits.creating_not_covered': 'Whether a role may create schemas, tables or databases',
  'dbAccess.limits.other_rights_not_covered':
    'Rights on functions that run with the rights of the caller, on sequences, large objects, types, foreign servers and server settings; default privileges on anything but tables; whether a right may be passed on (GRANT OPTION); what is set on the role itself',
  'dbAccess.limits.content_of_copies_not_known':
    'Which rows a materialized view still holds, also of tables its query no longer names',
  'dbAccess.limits.schemas_not_covered': 'Anything in the schemas outside the managed ones',
  'dbAccess.limits.list_incomplete':
    'The rest of a catalog too large to read: a role or a way can be missing',
} as const
