/**
 * Who may do what in the databases of two environments. What differs and what is not compared is in
 * the words of the command line (`exponetdb schema access compare`), held together by
 * `tooling/test/database-access-words.test.ts`.
 */
export const accessComparisonMessages = {
  'accessCompare.description':
    'Who can read or change what in the databases of two environments of this project, and where they differ. This page only reads.',
  'accessCompare.what': 'Comparison of the two databases',
  'accessCompare.needsBoth':
    'It needs both permissions in both environments, {left} and {right}, and both databases have to answer.',
  'accessCompare.same': 'This is {environment} itself. Choose another environment.',

  'accessCompare.answer.same': 'No difference in what was compared',
  'accessCompare.answer.differs': 'Access differs between {left} and {right}',
  'accessCompare.answer.incomplete': 'No difference found, but not everything was compared',
  'accessCompare.answer.withoutRowSecurity':
    'Row security is off in {here} for {count, plural, one {# table that has it} other {# tables that have it}} in {there}',
  'accessCompare.answer.pastPolicies':
    '{count, plural, one {# role reads} other {# roles read}} past the policies of a table in {here}, but not of that table in {there}',
  'accessCompare.answer.pastPoliciesAlone':
    '{count, plural, one {# role reads} other {# roles read}} past row policies in {here}, and {there} has none of that name',
  'accessCompare.answer.cut':
    'The catalog of {environment} was too large to read to the end: differences can be missing, and what is shown as missing or stricter there can be only unread',
  'accessCompare.answer.notCompared':
    '{count, plural, one {# schema, table, view or function} other {# schemas, tables, views and functions}} of {environment} not compared: the other side does not cover the schema, or was not read to the end',
  'accessCompare.answer.textsNotRead':
    'The condition of a policy could not be read everywhere, so a difference in one can be missing',
  'accessCompare.answer.leavesOpen': 'Not everything can be compared: what this answer leaves open',
  'accessCompare.answer.unprotected': 'No table has row security in either environment',
  'accessCompare.answer.counts':
    'Compared by name: {roles, plural, one {# role} other {# roles}}, {relations, plural, one {# table or view} other {# tables and views}}.',
  'accessCompare.answer.read': 'Read from {environment}',
  'accessCompare.answer.find.roles':
    '{count, plural, one {# role differs} other {# roles differ}} in what holds for the whole database',
  'accessCompare.answer.find.rights':
    '{count, plural, one {# difference in rights} other {# differences in rights}}',
  'accessCompare.answer.find.relations':
    '{count, plural, one {# table or view is protected differently} other {# tables and views are protected differently}}',
  'accessCompare.answer.find.schemas':
    '{count, plural, one {# schema differs} other {# schemas differ}} in its owner or in who may use it',
  'accessCompare.answer.find.functions':
    '{count, plural, one {# function that lends rights differs} other {# functions that lend rights differ}}',
  'accessCompare.answer.find.oneSide':
    '{count, plural, one {# role, schema, table or view is in one environment only} other {# roles, schemas, tables and views are in one environment only}}',

  'accessCompare.roles.title': 'Roles that differ',
  'accessCompare.roles.description':
    'In what holds for the whole database. Roles that read past the row policies in one environment only come first. An environment leads to its own page about the role.',
  'accessCompare.roles.past': 'Reads {relation}',
  'accessCompare.roles.pastMore':
    '{count, plural, one {And # more table past its policies in one environment} other {And # more tables past their policies in one environment}}',
  'accessCompare.roles.noStandouts': 'Nothing stands out',
  'accessCompare.roles.login': 'Logs in',
  'accessCompare.roles.connect': 'May connect',
  'accessCompare.roles.createsRoles': 'Creates roles',
  'accessCompare.roles.canSwitchTo': 'Can take on',
  'accessCompare.roles.usesRightsOf': 'Uses the rights of',
  'accessCompare.roles.usesRightsAfterSwitching': 'Uses after SET ROLE the rights of',
  'accessCompare.roles.canGrant': 'Can make itself or others a member of',
  'accessCompare.roles.canSetPasswordOf': 'Can set password of',
  'accessCompare.roles.newTables': 'Gets on new tables',
  'accessCompare.roles.newTablesLine': '{privileges} on those of {role} in {schema}',
  'accessCompare.roles.newTablesExcept': 'Any schema except {schemas}',
  'accessCompare.roles.newTablesMore': 'And {count} more',
  'accessCompare.roles.onlyHere': 'Only here: {names}',
  'accessCompare.roles.nothingMore': 'Nothing more',

  'accessCompare.past.directly': 'Past the policies',
  'accessCompare.past.elsewhere': 'Past the policies by another way',
  'accessCompare.past.held_by_policies': 'The policies decide',
  'accessCompare.past.not_read': 'Does not read it',

  'accessCompare.rights.title': 'Different rights',
  'accessCompare.rights.description':
    'Roles and tables that differ in the same way stand together.',
  'accessCompare.rights.line': '{roles} on {relations}',
  'accessCompare.rights.nothing': 'Nothing',
  'accessCompare.rights.onlyPolicies':
    'The same rights in both, but policies of other names apply.',
  'accessCompare.rights.both': 'In both',
  'accessCompare.rights.after': 'After SET ROLE {role}: {held}',
  'accessCompare.rights.more':
    'And after SET ROLE to {count, plural, one {# more role} other {# more roles}}',
  'accessCompare.rights.owner': 'Rights of the owner',
  'accessCompare.rights.noRow': 'No row for {commands}',
  'accessCompare.rights.free': 'No policy applies to {privileges}',
  'accessCompare.rights.past': 'Every row, past the policies',

  'accessCompare.relations.title': 'Tables and views that are protected differently',
  'accessCompare.relations.description':
    'Their owner, row security and policies. The condition of a policy is compared, not shown.',
  'accessCompare.relations.noEffect':
    'Row security is off in both environments, so its policies have no effect.',
  'accessCompare.relations.noEffectThere':
    'Row security is off in {environment}, so its policies have no effect there.',
  'accessCompare.relations.policiesOnly': 'Policies only here: {names}',
  'accessCompare.relations.policy': 'Policy {name} is not the same: {parts}',
  'accessCompare.relations.kind': 'What it is',
  'accessCompare.relations.owner': 'Owner',
  'accessCompare.relations.schema_owner': 'Owner of the schema',
  'accessCompare.relations.row_security': 'Row security',
  'accessCompare.relations.forced': 'Policies hold the owner',
  'accessCompare.relations.security_invoker': 'Reads with the rights of whoever asks',
  'accessCompare.relations.parents': 'Its rows also show through',
  'accessCompare.relations.noParents': 'No other table',
  'accessCompare.policy.command': 'Command',
  'accessCompare.policy.permissive': 'Allows or restricts',
  'accessCompare.policy.roles': 'Roles',
  'accessCompare.policy.text': 'Condition',

  'accessCompare.schemas.title': 'Schemas that differ',
  'accessCompare.schemas.description':
    'In their owner or in who may use them, also those without a table.',
  'accessCompare.schemas.owner': 'Owner',
  'accessCompare.schemas.usage': 'USAGE held by',

  'accessCompare.functions.title': 'Functions that lend rights',
  'accessCompare.functions.description':
    'Each runs with the rights of its owner. They differ in the owner, in who may run them, or are in one environment only.',
  'accessCompare.functions.missing': 'None that runs with the rights of its owner',
  'accessCompare.functions.runsAs': 'Runs as {role}',
  'accessCompare.functions.callers': 'EXECUTE held by {roles}',

  'accessCompare.functions.trigger': 'A trigger function',
  'accessCompare.functions.withoutUsage': 'Not by name, no USAGE on the schema: {roles}',
  'accessCompare.notShown': 'The difference is among those not shown here.',

  'accessCompare.sameNames':
    'The names are the same, the roles are not: one belongs to a role of another name.',

  'accessCompare.oneSide.title': 'Only in one environment',
  'accessCompare.oneSide.description':
    'Without a counterpart of the same name, so nothing about them was compared.',
  'accessCompare.oneSide.roles': 'Roles',
  'accessCompare.oneSide.schemas': 'Schemas',
  'accessCompare.oneSide.relations': 'Tables and views',
  'accessCompare.oneSide.past': 'Reads past row policies',
  'accessCompare.oneSide.none': 'None',
  'accessCompare.oneSide.notKnown': 'Not known, {environment} was not read to the end',

  'accessCompare.pairs.title': 'The same role under two names',
  'accessCompare.pairs.description':
    'If a role carries the environment in its name, say which two belong together. They are then compared as one.',
  'accessCompare.pairs.label': 'Role in {environment}',
  'accessCompare.pairs.choose': 'Choose a role',
  'accessCompare.pairs.more':
    'Only roles named on this page can be chosen; {count, plural, one {# more is} other {# more are}} not.',
  'accessCompare.pairs.full': 'No more than {count} pairs fit.',
  'accessCompare.pairs.add': 'Compare these two',
  'accessCompare.pairs.line': '{left} with {right}',
  'accessCompare.pairs.remove': 'Compare by name again',
  'accessCompare.pairs.refused':
    'One of the roles named as a pair is not in its database, or stands in two pairs.',

  'accessCompare.notCompared.schemas': '{environment}: {schemas}',
  'accessCompare.limits.matched_by_name':
    'Whether something under another name on the other side is the same: it shows as missing there',
  'accessCompare.limits.ways_not_compared':
    'Through which grant or membership a role got a right, only that it has it; for USAGE on a schema and EXECUTE on a function also not whether it takes SET ROLE',
  'accessCompare.limits.text_not_compared':
    'Whether views and functions of the same name have the same query, code and settings',
  'accessCompare.limits.policy_texts_not_read':
    'Whether the condition of a policy is the same where it could not be read, for example because a table it names was locked',
  'accessCompare.limits.versions_differ':
    'MAINTAIN, which only one of the two PostgreSQL versions knows; the text of a policy can differ only in how each version writes it',
} as const
