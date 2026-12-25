import type { Operations } from '@exponetdb/sdk'
import { arg, showCommand } from '../cli/reads.ts'
import type { CommandSpec } from '../cli/types.ts'
import { ago, dash } from '../output/format.ts'
import type { Block } from '../output/model.ts'
import { cleanLine } from '../output/text.ts'

/**
 * Who may do what in a target's database
 * ([database-access.md](../../../../exponetdb-docs/03-database-model/database-access.md)).
 * The words here are the words of the Web App: a sentence never says more
 * than the answer does, and what is not known stands below every answer.
 */
type Database = Operations['getDatabaseAccess']['response']
type OneRole = Operations['getRoleAccess']['response']
type Relation = Operations['getRelationAccess']['response']
type Role = Database['roles'][number]
type Standout = Role['standouts'][number]
type Reaches = Pick<Relation['roles']['items'][number], 'usableByName' | 'asItself' | 'bySwitching'>
type Reach = NonNullable<Reaches['asItself']>
type Way = Reach['ways'][number]

const SCOPES = ['diagnostics.read', 'schema.read']
const TARGET = { name: 'target', description: 'A target id or path.', required: true } as const

const STANDOUT: Readonly<Record<Standout['kind'], string>> = {
  superuser: 'superuser, no check applies',
  runs_server_programs: 'runs programs on the server',
  writes_server_files: 'writes files on the server',
  reads_server_files: 'reads files on the server',
  replication: 'can copy the whole cluster',
  bypass_rls: 'ignores every row policy',
  owns_tables_with_policies: 'owns tables whose policies do not hold the owner',
  writes_all_data: 'may write every table, unless a row policy holds it back',
  reads_all_data: 'may read every table, unless a row policy holds it back',
  reads_query_texts: 'sees the statements of every role',
}

const LIMIT: Readonly<Record<Database['limits'][number], string>> = {
  policy_text_not_judged: 'whether a policy lets through the right rows',
  code_not_read: 'what functions, triggers and rules do with the rights of their owner',
  connection_rules_not_read: 'whether the server lets a role connect (pg_hba.conf)',
  indirect_changes_not_followed:
    'changes through a view, a parent, a partition, a table that shares a child or a foreign key, which the policies of the table may not hold, or by dropping it as owner of its schema or database',
  indirect_reads_not_named:
    'which tables a view, a copy, a parent or a partition shows, unless it leads past their policies; ask about the table',
  system_catalogs_not_covered: 'grants on the tables of PostgreSQL itself (pg_catalog)',
  creating_not_covered: 'whether a role may create schemas, tables or databases',
  other_rights_not_covered:
    'rights on functions that run with the rights of the caller, on sequences, large objects, types, foreign servers and server settings; default privileges on anything but tables; whether a right may be passed on (GRANT OPTION); what is set on the role itself',
  content_of_copies_not_known:
    'which rows a materialized view still holds, also of tables its query no longer names',
  schemas_not_covered: 'anything in the schemas outside the managed ones',
  list_incomplete: 'the rest of a catalog too large to read: a role or a way can be missing',
}

/** Names are catalog text: a line break in one must not look like a line of the answer. */
const text = (lines: readonly string[]): Block => ({ kind: 'text', lines: lines.map(cleanLine) })

const facts = (rows: readonly (readonly [string, string])[]): Block => ({
  kind: 'fields',
  rows: rows.map(([label, value]) => [label, cleanLine(value)]),
})

const standout = (s: Standout): string =>
  [
    s.tables === null ? STANDOUT[s.kind] : `${STANDOUT[s.kind]} (${s.tables})`,
    ...(s.bySwitchingTo === null ? [] : [`after SET ROLE ${s.bySwitchingTo}`]),
    ...(s.through.length === 0 ? [] : [`through ${s.through.join(', ')}`]),
  ].join(', ')

/** Quoted when a dot or a quote in a name would make two tables look alike. */
const relation = ({ schema, name }: { readonly schema: string; readonly name: string }): string =>
  /[."]/.test(schema + name)
    ? [schema, name].map((part) => `"${part.replaceAll('"', '""')}"`).join('.')
    : `${schema}.${name}`

const held = (reach: Reach): string =>
  [
    ...reach.privileges,
    ...reach.columnPrivileges.map((c) => `${c.privilege} (${c.names.join(', ')})`),
  ].join(', ') || 'only what an owner may change'

function way(w: Way): string {
  const through = w.through.length === 0 ? '' : ` through ${w.through.join(', ')}`
  switch (w.kind) {
    case 'superuser':
      return 'superuser'
    case 'owner':
      return `owner${through}`
    case 'grant':
      return through === '' ? 'granted to it' : `granted${through}`
    case 'public':
      return 'granted to every role'
    case 'predefined_role':
      return `predefined role${through}`
  }
}

/** Which rows, in words: `every row` only where nothing holds the role back. */
function rows(reach: Reach, usable: boolean): string {
  if (!reach.schemaUsage && !usable) return 'not by name: no USAGE on the schema'
  const { rows: r } = reach
  const needs = reach.schemaUsage ? '' : ', together with a role that has USAGE on the schema'
  return `${which(reach, r)}${needs}`
}

/** An owner that took its own privileges away. */
const NOTHING_HELD = 'none until it gives itself the right'
const holdsNothing = (reach: Reach): boolean =>
  reach.privileges.length === 0 && reach.columnPrivileges.length === 0
/** Of the rows themselves; the others work on the table. */
const ON_ROWS: readonly string[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
const NO_ROWS = 'none, no right to read or change rows'
const onRows = (reach: Reach): boolean =>
  [...reach.privileges, ...reach.columnPrivileges.map((c) => c.privilege)].some((p) =>
    ON_ROWS.includes(p),
  )

function which(reach: Reach, r: Reach['rows']): string {
  if (holdsNothing(reach)) return NOTHING_HELD
  switch (r.state) {
    case 'not_applicable':
      return 'no row policies of its own'
    case 'off':
      return !onRows(reach) ? NO_ROWS : 'every row, row security is off'
    case 'bypassed':
      if (!onRows(reach)) return NO_ROWS
      return r.because === 'owner'
        ? 'every row, policies do not hold the owner'
        : 'every row, policies do not hold this role'
    case 'policies':
      return (
        [
          ...r.commands.map((c) =>
            c.noRows
              ? `${c.command}: no row, no policy allows it`
              : `${c.command}: policy ${c.policies.join(', ')}`,
          ),
          ...(r.notHeldBack.length === 0 ? [] : [`${r.notHeldBack.join(', ')}: no policy applies`]),
          ...(reach.owner ? ['as the owner it can switch the policies off'] : []),
        ].join('; ') || 'nothing to hold back'
      )
  }
}

/** The same in a few words for a table that must fit a terminal; `schema access table` says it in full. */
function rowsInShort(reach: Reach, usable: boolean): string {
  if (!usable) return 'not by name, no USAGE on the schema'
  const { rows: r } = reach
  const needs = reach.schemaUsage ? '' : '; only with a role that has USAGE'
  return `${whichInShort(reach, r)}${needs}`
}

function whichInShort(reach: Reach, r: Reach['rows']): string {
  if (holdsNothing(reach)) return NOTHING_HELD
  if (r.state !== 'policies' && r.state !== 'not_applicable' && !onRows(reach)) return NO_ROWS
  if (r.state === 'bypassed') return 'every row, past the policies'
  if (r.state === 'not_applicable') return 'no policies of its own'
  if (r.state !== 'policies') return 'every row'
  const by = (noRows: boolean) =>
    r.commands.filter((c) => c.noRows === noRows).map((c) => c.command)
  const [none, some] = [by(true), by(false)]
  const held =
    none.length === 0
      ? 'by policy'
      : some.length === 0
        ? 'none'
        : `${some.join(', ')} by policy, ${none.join(', ')} none`
  return [
    held,
    ...(r.notHeldBack.includes('TRUNCATE') ? ['TRUNCATE all'] : []),
    ...(reach.owner ? ['can switch them off'] : []),
  ].join('; ')
}

const because = (reach: Reach): string =>
  reach.ways.map(way).join('; ') || 'has the rights of the owner'

/** The role as itself, then each role it can take on that reaches further. */
const acting = (r: Reaches): { readonly as: string; readonly reach: Reach }[] => [
  ...(r.asItself === null ? [] : [{ as: 'itself', reach: r.asItself }]),
  ...r.bySwitching.items.map((s) => ({ as: `SET ROLE ${s.role}`, reach: s.reach })),
]

/** Full sentences are lines of text: a table column would cut them on a narrow terminal. */
const inFull = (who: string, r: Reaches): string[] => [
  ...acting(r).flatMap(({ as, reach }) => [
    `${who}, ${as === 'itself' ? 'as itself' : `after ${as}`}: ${held(reach)}`,
    `  rows: ${rows(reach, r.usableByName)}`,
    `  because: ${because(reach)}`,
  ]),
  ...moreSwitches(who, r),
]

const moreSwitches = (who: string, { bySwitching: s }: Reaches): string[] =>
  s.total > s.items.length
    ? [`${who}: ${s.total - s.items.length} more roles it can take on reach it.`]
    : []

const standingOut = (roles: readonly Role[]): Block => {
  const lines = roles.flatMap((r) => r.standouts.map((s) => `- ${r.name}: ${standout(s)}`))
  const near = roles.flatMap((r) =>
    r.oneStepFromStandingOut.total === 0 ? [] : [`- ${r.name}: ${some(r.oneStepFromStandingOut)}`],
  )
  return text([
    ...(lines.length === 0
      ? ['No role has one of the rights that stand out.']
      : ['Stands out, the furthest first:', ...lines]),
    ...(near.length === 0
      ? []
      : ['Can make itself a member of a role that stands out, or set its password:', ...near]),
  ])
}

const some = (list: { readonly total: number; readonly names: readonly string[] }): string =>
  list.total === 0
    ? '-'
    : list.total > list.names.length
      ? `${list.names.join(', ')} and ${list.total - list.names.length} more`
      : list.names.join(', ')

const shown = (what: string, total: number, items: number): Block[] =>
  total > items ? [text([`Showing ${items} of ${total} ${what}.`])] : []

const notKnown = (a: Pick<Database, 'limits' | 'schemasNotCovered'>): Block =>
  text([
    'Not known from here:',
    ...a.limits.map((l) =>
      l === 'schemas_not_covered'
        ? `- ${LIMIT[l]}: ${a.schemasNotCovered.join(', ')}`
        : `- ${LIMIT[l]}`,
    ),
  ])

const roleFacts = (r: Role): [string, string][] => [
  ['Logs in', r.login ? 'yes' : 'no'],
  ['May connect', r.connect ? 'yes' : 'no'],
  ['Can take on', some(r.canSwitchTo)],
  ['Can grant itself', some(r.canGrantItself)],
  ['Can set password of', some(r.canSetPasswordOf)],
  ['Reads', String(r.reads)],
  [
    'Past policies',
    `${r.readsPastPolicies} directly, ${r.readsPastPoliciesElsewhere} by another way`,
  ],
  ['Changes', String(r.changes)],
]

function switchesNotShown(items: OneRole['relations']['items']): Block[] {
  const lines = items.flatMap((r) => moreSwitches(relation(r), r))
  return lines.length === 0 ? [] : [text(lines)]
}

/** The ways around the policies of a table; an answer that was cut can miss some, and says so. */
function pastPolicies({ total, items }: OneRole['relations'], ways: number): Block[] {
  const lines = items.flatMap(({ leadsPast: l, ...r }) =>
    // A view the role cannot name today is not a way.
    !r.usableByName || l.items.length === 0
      ? []
      : [
          `- ${relation(r)} shows rows of ${l.items.map(relation).join(', ')}${
            l.total > l.items.length ? ` and ${l.total - l.items.length} more` : ''
          }`,
        ],
  )
  const cut =
    total > items.length
      ? [
          `Looked for in ${items.length} of the ${total} tables and views it reaches: further ways can be missing here.`,
        ]
      : []
  return lines.length === 0 && (cut.length === 0 || ways === 0)
    ? []
    : [
        text([
          'Past the row policies by another way, no policy of that table applies:',
          ...lines,
          ...cut,
        ]),
      ]
}

/** By name takes USAGE on the schema; what already refers to the function still runs it. */
const CAN = {
  trigger: { byName: 'attach to a table of its own', not: 'not attach by name' },
  call: { byName: 'call', not: 'not call by name' },
} as const

const functionRows = (items: OneRole['functions']['items']): string[][] =>
  items.map((f) => [
    `${relation(f)}(${f.arguments})`,
    f.owner,
    f.bySwitchingTo === null ? 'itself' : `SET ROLE ${f.bySwitchingTo}`,
    CAN[f.trigger ? 'trigger' : 'call'][f.schemaUsage ? 'byName' : 'not'],
    dash(f.ownerStandouts.map((s) => STANDOUT[s]).join('; ')),
  ])

const VIEW_RIGHTS = {
  owner: 'the owner',
  caller: 'whoever asks',
  copy: 'a copy, refreshed as',
} as const

function relatives(title: string, what: string, list: Relation['parents']): Block[] {
  const { total, items } = list
  return items.length === 0
    ? []
    : [
        {
          kind: 'table',
          columns: [
            { title, flexible: true },
            { title: 'ROW SECURITY' },
            { title: 'READ BY', flexible: true },
            { title: 'CHANGED BY', flexible: true },
          ],
          rows: items.map((p) => [
            relation(p),
            p.rowSecurity ? 'on' : 'off',
            some(p.readers),
            some(p.writers),
          ]),
        },
        ...shown(what, total, items.length),
      ]
}

export const databaseAccessCommands: readonly CommandSpec[] = [
  showCommand({
    path: ['schema', 'access'],
    summary: 'Who may do what in a target’s database: every role, the ones that stand out first.',
    group: 'diagnose',
    args: [TARGET],
    action: 'database_access.get',
    scopes: SCOPES,
    output: 'DatabaseAccess',
    title: 'access',
    operation: 'getDatabaseAccess',
    params: (i) => ({ target: arg(i, 'target') }),
    view: (a, now) => [
      facts([
        ['Database', a.database],
        ['Tables and views', String(a.relations)],
        ['With row security', String(a.tablesWithRowSecurity)],
        ['Read', `${a.source}, ${ago(a.observedAt, now)}`],
      ]),
      {
        kind: 'table',
        columns: [
          { title: 'ROLE' },
          { title: 'LOGIN' },
          { title: 'READS', align: 'right' },
          { title: 'PAST POLICIES', align: 'right' },
          { title: 'BY ANOTHER WAY', align: 'right' },
          { title: 'CHANGES', align: 'right' },
        ],
        rows: a.roles.map((r) => [
          r.name,
          r.login ? 'yes' : 'no',
          String(r.reads),
          String(r.readsPastPolicies),
          String(r.readsPastPoliciesElsewhere),
          String(r.changes),
        ]),
        empty: 'No role besides the ones PostgreSQL defines.',
      },
      standingOut(a.roles),
      notKnown(a),
    ],
  }),
  showCommand({
    path: ['schema', 'access', 'role'],
    summary: 'What one role may do in a target’s database, by which way, and which rows.',
    group: 'diagnose',
    args: [TARGET, { name: 'role', description: 'A role of the database.', required: true }],
    action: 'database_access.get',
    scopes: SCOPES,
    output: 'RoleAccess',
    title: 'role access',
    operation: 'getRoleAccess',
    params: (i) => ({ target: arg(i, 'target'), role: arg(i, 'role') }),
    view: (a, now) => [
      facts([
        ['Role', a.role.name],
        ...roleFacts(a.role),
        ['Read', `${a.source}, ${ago(a.observedAt, now)}`],
      ]),
      standingOut([a.role]),
      {
        kind: 'table',
        columns: [
          { title: 'TABLE OR VIEW' },
          { title: 'AS' },
          { title: 'WHICH ROWS' },
          { title: 'MAY', flexible: true },
          { title: 'BECAUSE', flexible: true },
        ],
        rows: a.relations.items.flatMap((r) =>
          acting(r).map((x) => [
            relation(r),
            x.as,
            rowsInShort(x.reach, r.usableByName),
            held(x.reach),
            because(x.reach),
          ]),
        ),
        empty: 'It reaches no table or view of the managed schemas.',
      },
      ...shown('tables and views', a.relations.total, a.relations.items.length),
      ...switchesNotShown(a.relations.items),
      ...pastPolicies(a.relations, a.role.readsPastPoliciesElsewhere),
      ...(a.functions.total === 0
        ? []
        : [
            {
              kind: 'table' as const,
              columns: [
                { title: 'FUNCTION', flexible: true },
                { title: 'RUNS AS' },
                { title: 'AS' },
                { title: 'IT MAY' },
                { title: 'THAT ROLE', flexible: true },
              ],
              rows: functionRows(a.functions.items),
            },
            ...shown('functions', a.functions.total, a.functions.items.length),
          ]),
      ...(a.newTables.length === 0
        ? []
        : [
            {
              kind: 'table' as const,
              columns: [
                { title: 'NEW TABLES CREATED BY' },
                { title: 'IN SCHEMA' },
                { title: 'WILL ALLOW IT', flexible: true },
              ],
              rows: a.newTables.map((n) => [
                n.createdBy,
                n.schema ??
                  (a.newTables.some((o) => o.createdBy === n.createdBy && o.schema !== null)
                    ? 'any other'
                    : 'any'),
                n.privileges.join(', '),
              ]),
            },
          ]),
      notKnown(a),
    ],
  }),
  showCommand({
    path: ['schema', 'access', 'table'],
    summary: 'Who may do what with one table or view, and the other ways to the same rows.',
    group: 'diagnose',
    args: [
      TARGET,
      { name: 'name', description: 'Qualified name, e.g. public.leads.', required: true },
    ],
    action: 'database_access.get',
    scopes: SCOPES,
    output: 'RelationAccess',
    title: 'table access',
    operation: 'getRelationAccess',
    params: (i) => ({ target: arg(i, 'target'), qualifiedName: arg(i, 'name') }),
    view: (a, now) => [
      facts([
        ['Name', relation(a.relation)],
        ['Kind', a.relation.kind.replaceAll('_', ' ')],
        ['Owner', a.relation.owner],
        ['Owner of the schema', `${a.relation.schemaOwner}, may drop it`],
        [
          'Row security',
          !a.relation.rowSecurity
            ? 'off'
            : a.relation.forced
              ? 'on, for the owner too'
              : 'on, but not for the owner',
        ],
        ['Read', `${a.source}, ${ago(a.observedAt, now)}`],
      ]),
      text(
        a.roles.items.length === 0
          ? ['No role reaches it.']
          : a.roles.items.flatMap((r) => inFull(r.role, r)),
      ),
      ...shown('roles', a.roles.total, a.roles.items.length),
      ...(a.views.total === 0
        ? []
        : [
            {
              kind: 'table' as const,
              columns: [
                { title: 'VIEW', flexible: true },
                { title: 'READS', flexible: true },
                { title: 'READS WITH THE RIGHTS OF' },
                { title: 'ROW POLICIES' },
                { title: 'READ BY', flexible: true },
                { title: 'CHANGED BY', flexible: true },
              ],
              rows: a.views.items.map((v) => [
                relation(v),
                relation(v.on),
                v.rightsOf === null
                  ? VIEW_RIGHTS[v.runsAs]
                  : `${VIEW_RIGHTS[v.runsAs]} ${v.rightsOf}`,
                v.runsAs === 'copy'
                  ? 'not known, a copy'
                  : v.rows === null
                    ? 'those of whoever asks'
                    : v.rows === 'bypassed'
                      ? 'none hold it'
                      : v.rows === 'policies'
                        ? 'those of that role'
                        : 'none here',
                some(v.readers),
                some(v.writers),
              ]),
            },
            ...shown('ways through views', a.views.total, a.views.items.length),
          ]),
      ...relatives('PARENT TABLE', 'parent tables', a.parents),
      ...relatives('SHARES A CHILD WITH IT', 'tables that share a child', a.sharesChildren),
      ...relatives('PARTITION OR CHILD', 'partitions and children', a.children),
      ...(a.functions.total === 0
        ? []
        : [
            {
              kind: 'table' as const,
              columns: [
                { title: 'FUNCTION THAT COULD REACH IT', flexible: true },
                { title: 'RUNS AS' },
                { title: 'EXECUTE HELD BY', flexible: true },
              ],
              rows: a.functions.items.map((f) => [
                `${relation(f)}(${f.arguments})${f.trigger ? ', a trigger function' : ''}`,
                f.owner,
                f.everyRole ? 'every role' : some(f.callers),
              ]),
            },
            ...shown('functions', a.functions.total, a.functions.items.length),
          ]),
      ...(a.views.total +
        a.parents.total +
        a.children.total +
        a.sharesChildren.total +
        a.functions.total ===
      0
        ? []
        : [text(['Superusers reach all of these too and are not named there.'])]),
      notKnown(a),
    ],
  }),
]
