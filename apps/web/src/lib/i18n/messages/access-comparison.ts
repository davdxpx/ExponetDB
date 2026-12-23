/**
 * Who may do what in the databases of two environments. What differs and what is not compared is in
 * the words of the command line (`exponetdb schema access compare`), held together by
 * `tooling/test/database-access-words.test.ts`.
 */
export const accessComparisonMessages = {
  'accessCompare.description':
    'Who can read or change what in the databases of two environments of this project, and where they differ. Nothing is changed.',
  'accessCompare.what': 'Comparison of the two databases',
  'accessCompare.title': '{left} against {right}',
  'accessCompare.pickFirst': 'Choose the environment to compare with.',

  'accessCompare.answer.same': 'No difference in what was compared',
  'accessCompare.answer.open':
    '{count, plural, one {# table has row security in one environment only} other {# tables have row security in one environment only}}',
  'accessCompare.answer.past':
    '{count, plural, one {# role reads past row policies in one environment only} other {# roles read past row policies in one environment only}}',
  'accessCompare.answer.noPast':
    'Row security is on for the same tables, and no role reads past row policies in one environment only',
  'accessCompare.answer.counts':
    'Compared by name: {roles, plural, one {# role} other {# roles}}, {relations, plural, one {# table or view} other {# tables and views}}.',
  'accessCompare.answer.read': 'Read from {environment}',
  'accessCompare.answer.find.roles':
    '{count, plural, one {# role differs in itself} other {# roles differ in themselves}}',
  'accessCompare.answer.find.rights':
    '{count, plural, one {# difference in rights} other {# differences in rights}}',
  'accessCompare.answer.find.relations':
    '{count, plural, one {# table or view is protected differently} other {# tables and views are protected differently}}',
  'accessCompare.answer.find.functions':
    '{count, plural, one {# function that lends rights differs} other {# functions that lend rights differ}}',
  'accessCompare.answer.find.oneSide':
    '{count, plural, one {# role, table or view is in one environment only} other {# roles, tables and views are in one environment only}}',

  'accessCompare.roles.title': 'Roles that differ',
  'accessCompare.roles.description':
    'In what holds for the whole database. Roles that read past the row policies in one environment only come first.',
  'accessCompare.roles.past': 'Reads {relation}',
  'accessCompare.roles.pastMore':
    '{count, plural, one {And # more table past its policies in one environment} other {And # more tables past their policies in one environment}}',
  'accessCompare.roles.noStandouts': 'Nothing stands out',
  'accessCompare.roles.login': 'Logs in',
  'accessCompare.roles.connect': 'May connect',
  'accessCompare.roles.canSwitchTo': 'Can take on',
  'accessCompare.roles.canGrantItself': 'Can grant itself',
  'accessCompare.roles.canSetPasswordOf': 'Can set password of',
  'accessCompare.roles.newTables': 'Gets on new tables',
  'accessCompare.roles.newTablesLine': '{privileges} on those of {role} in {schema}',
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
  'accessCompare.rights.more': 'And after SET ROLE to {count} more roles',
  'accessCompare.rights.owner': 'Rights of the owner',
  'accessCompare.rights.noRow': 'The policies decide, no row for {commands}',
  'accessCompare.rights.past': 'Every row, past the policies',

  'accessCompare.relations.title': 'Tables and views that are protected differently',
  'accessCompare.relations.description':
    'Their owner, row security and policies. The condition of a policy is compared, not shown.',
  'accessCompare.relations.policiesOnly': 'Policies only here: {names}',
  'accessCompare.relations.policy': 'Policy {name} is not the same: {parts}',
  'accessCompare.relations.kind': 'What it is',
  'accessCompare.relations.owner': 'Owner',
  'accessCompare.relations.schema_owner': 'Owner of the schema',
  'accessCompare.relations.row_security': 'Row security',
  'accessCompare.relations.forced': 'Policies hold the owner',
  'accessCompare.relations.security_invoker': 'Reads with the rights of whoever asks',
  'accessCompare.policy.command': 'Command',
  'accessCompare.policy.permissive': 'Allows or restricts',
  'accessCompare.policy.roles': 'Roles',
  'accessCompare.policy.text': 'Condition',

  'accessCompare.functions.title': 'Functions that lend rights',
  'accessCompare.functions.description':
    'Each runs with the rights of its owner. They differ in the owner or in who may run them.',
  'accessCompare.functions.missing': 'Not there',
  'accessCompare.functions.runsAs': 'Runs as {role}',
  'accessCompare.functions.callers': 'EXECUTE held by {roles}',

  'accessCompare.oneSide.title': 'Only in one environment',
  'accessCompare.oneSide.description':
    'Without a counterpart of the same name, so nothing about them was compared.',
  'accessCompare.oneSide.roles': 'Roles',
  'accessCompare.oneSide.relations': 'Tables and views',
  'accessCompare.oneSide.none': 'None',

  'accessCompare.pairs.title': 'The same role under two names',
  'accessCompare.pairs.description':
    'If a role carries the environment in its name, say which two belong together. They are then compared as one.',
  'accessCompare.pairs.label': 'Role in {environment}',
  'accessCompare.pairs.choose': 'Choose a role',
  'accessCompare.pairs.add': 'Compare these two',
  'accessCompare.pairs.line': '{left} with {right}',
  'accessCompare.pairs.remove': 'Compare by name again',
  'accessCompare.pairs.refused':
    'One of the roles named as a pair is not in its database any more, or stands in two pairs.',

  'accessCompare.notCompared.schemas': '{environment}: {schemas}',
  'accessCompare.limits.matched_by_name':
    'Whether something under another name on the other side is the same: it shows as missing there',
  'accessCompare.limits.ways_not_compared':
    'Through which grant or membership a role got a right, only that it has it',
  'accessCompare.limits.view_text_not_compared':
    'Whether views of the same name have the same query',
  'accessCompare.limits.versions_differ':
    'MAINTAIN, which only one of the two PostgreSQL versions knows; the text of a policy can differ only in how each version writes it',
} as const
