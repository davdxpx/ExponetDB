import type { Operations } from '@exponetdb/sdk'
import { checkedBody } from '../cli/planning.ts'
import { arg } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { CommandInput, CommandSpec } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { ago, header } from '../output/format.ts'
import { type Block, result } from '../output/model.ts'
import {
  LIMIT,
  OWN,
  relation,
  SCOPES,
  shown,
  some,
  standout,
  text,
} from './database-access-words.ts'

/**
 * `schema access compare`: who may do what in two databases, side by side
 * ([database-access.md §6](../../../../exponetdb-docs/03-database-model/database-access.md)).
 * Each line names both sides, because "less than on the other" is only true
 * from one of them.
 */
type Comparison = Operations['createDatabaseAccessComparison']['response']
type Side = Comparison['rights']['items'][number]['left']
type Held = NonNullable<Side['asItself']>
type Role = Comparison['roles']['items'][number]
type Relation = Comparison['relations']['items'][number]
type Pair = Role['role']
type Names = Role['canSwitchTo']['onlyLeft']
type Weaker = Comparison['weaker']['left']
type Defaults = Role['newTables']['onlyLeft']

export const COMPARISON_LIMIT = {
  matched_by_name:
    'whether something under another name on the other side is the same: it shows as missing there',
  ways_not_compared:
    'through which grant or membership a role got a right, only that it has it; for USAGE on a schema and EXECUTE on a function also not whether it takes SET ROLE',
  text_not_compared:
    'whether views and functions of the same name have the same query, code and settings',
  policy_texts_not_read:
    'whether the condition of a policy is the same where it could not be read, for example because a table it names was locked',
  versions_differ:
    'MAINTAIN, which only one of the two PostgreSQL versions knows; the text of a policy can differ only in how each version writes it',
} as const

export const PAST = {
  directly: 'past the policies',
  elsewhere: 'past the policies by another way',
  held_by_policies: 'the policies decide',
  not_read: 'does not read it',
} as const

export const RELATION_DIFFERENCE = {
  kind: 'what it is',
  owner: 'owner',
  schema_owner: 'owner of the schema',
  row_security: 'row security',
  forced: 'policies hold the owner',
  security_invoker: 'reads with the rights of whoever asks',
  parents: 'its rows also show through',
} as const

export const POLICY_DIFFERENCE = {
  command: 'command',
  permissive: 'allows or restricts',
  roles: 'roles',
  text: 'condition',
} as const

const pair = ({ left, right }: Pair): string => (left === right ? left : `${left} / ${right}`)

const held = (h: Held): string =>
  [
    ...h.privileges,
    ...h.columnPrivileges.map((c) => `${c.privilege} (${c.names.join(', ')})`),
    ...(h.owner ? ['rights of the owner'] : []),
  ].join(', ')

/** The commands a row policy can hold back; it never applies to the other privileges. */
const POLICED: readonly string[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE']

function rows({ rows: r, privileges, columnPrivileges, owner }: Held): string {
  switch (r.state) {
    case 'not_applicable':
      return 'no row policies of its own'
    case 'off':
      return 'every row, row security is off'
    case 'bypassed':
      return 'every row, past the policies'
    case 'policies': {
      const all = [...new Set([...privileges, ...columnPrivileges.map((c) => c.privilege)])]
      const free = all.filter((p) => !POLICED.includes(p))
      return [
        ...(free.length === all.length ? [] : ['the policies decide']),
        ...(r.noRows.length === 0 ? [] : [`no row for ${r.noRows.join(', ')}`]),
        ...(free.length === 0 ? [] : [`no policy applies to ${free.join(', ')}`]),
        ...(owner ? ['as the owner it can switch the policies off'] : []),
      ].join(', ')
    }
  }
}

/** Whether it can name the table at all, and what it takes. */
const naming = (h: Held, usable: boolean): string =>
  !usable
    ? '; not by name, no USAGE on the schema'
    : h.schemaUsage
      ? ''
      : '; together with a role that has USAGE on the schema'

/** What a role may do on one side; every line stands for all relations of the entry. */
function side(s: Side): string[] {
  const acting = [
    ...(s.asItself === null ? [] : [{ after: '', held: s.asItself }]),
    ...s.bySwitching.items.map((x) => ({ after: `after SET ROLE ${x.role}: `, held: x.held })),
  ]
  if (acting.length === 0) return ['nothing']
  const more = s.bySwitching.total - s.bySwitching.items.length
  return [
    ...acting.map(
      (a) => `${a.after}${held(a.held)}; ${rows(a.held)}${naming(a.held, s.usableByName)}`,
    ),
    ...(more > 0 ? [`and after SET ROLE to ${more} more ${more === 1 ? 'role' : 'roles'}`] : []),
  ]
}

const list = (total: number, names: readonly string[]): string => some({ total, names })

/**
 * Two sides with the same words still differ: the answer spells out the first names only (`cut`),
 * or a role of that name is paired with one of another name.
 */
const bothSides = (left: readonly string[], right: readonly string[], cut = false): string[] => [
  ...left.map((l) => `  left:  ${l}`),
  ...right.map((r) => `  right: ${r}`),
  ...(left.join('\n') !== right.join('\n')
    ? []
    : cut
      ? ['  the difference is among those not shown here']
      : [SAME_NAMES]),
]

const SAME_NAMES =
  '  the names are the same, the roles are not: one belongs to a role of another name'

const namesakes = (left: string, right: string): string[] => (left === right ? [SAME_NAMES] : [])

const isCut = (l: { total: number }, shownOf: number): boolean => l.total > shownOf

const rightsBlock = ({ total, items }: Comparison['rights']): Block[] =>
  total === 0
    ? []
    : [
        text([
          'Different rights:',
          ...items.flatMap((g) => [
            `- ${list(g.roles.total, g.roles.items.map(pair))} on ${list(g.relations.total, g.relations.items.map(relation))}`,
            ...(g.onlyPolicies
              ? ['  the same rights on both sides, but policies of other names apply']
              : []),
            ...(g.onlyPolicies && side(g.left).join('\n') === side(g.right).join('\n')
              ? side(g.left).map((l) => `  both:  ${l}`)
              : bothSides(
                  side(g.left),
                  side(g.right),
                  [g.left, g.right].some((s) => isCut(s.bySwitching, s.bySwitching.items.length)),
                )),
          ]),
        ]),
        ...shown('differences in rights', total, items.length),
      ]

/** A list of names that only one side has. */
const onlyOn = (what: string, { onlyLeft, onlyRight }: { onlyLeft: Names; onlyRight: Names }) => [
  ...(onlyLeft.total === 0 ? [] : [`  ${what} only on the left: ${some(onlyLeft)}`]),
  ...(onlyRight.total === 0 ? [] : [`  ${what} only on the right: ${some(onlyRight)}`]),
]

const standsOut = (s: Role['left']): string[] =>
  s.standouts.length === 0 ? ['nothing stands out'] : s.standouts.map(standout)

function roleLines(r: Role): string[] {
  const yes = (value: boolean) => (value ? 'yes' : 'no')
  const past = r.pastPolicies
  const defaults = (where: string, { total, items }: Defaults) => [
    ...items.map((t) => {
      const schema =
        t.schema !== null
          ? `schema ${t.schema}`
          : `any schema${t.except.total === 0 ? '' : ` except ${some(t.except)}`}`
      return `  on new tables of ${t.createdBy} in ${schema} only on the ${where}: ${t.privileges.join(', ')}`
    }),
    ...(total > items.length
      ? [`  and ${total - items.length} more kinds of new tables only on the ${where}`]
      : []),
  ]
  return [
    `- ${pair(r.role)}`,
    ...past.items.map(
      (t) => `  reads ${relation(t)}: left ${PAST[t.left]}, right ${PAST[t.right]}`,
    ),
    ...(past.total > past.items.length
      ? [`  and past the policies of ${past.total - past.items.length} more on one side only`]
      : []),
    ...(r.differs.includes('standouts') ? bothSides(standsOut(r.left), standsOut(r.right)) : []),
    ...(r.differs.includes('login')
      ? [`  logs in: left ${yes(r.left.login)}, right ${yes(r.right.login)}`]
      : []),
    ...(r.differs.includes('connect')
      ? [`  may connect: left ${yes(r.left.connect)}, right ${yes(r.right.connect)}`]
      : []),
    ...(r.differs.includes('creates_roles')
      ? [`  creates roles: left ${yes(r.left.createsRoles)}, right ${yes(r.right.createsRoles)}`]
      : []),
    ...onlyOn('can take on', r.canSwitchTo),
    ...onlyOn('uses the rights of', r.usesRightsOf),
    ...onlyOn('uses after SET ROLE the rights of', r.usesRightsAfterSwitching),
    ...onlyOn('can make itself or others a member of', r.canGrant),
    ...onlyOn('can set password of', r.canSetPasswordOf),
    ...defaults('left', r.newTables.onlyLeft),
    ...defaults('right', r.newTables.onlyRight),
  ]
}

const rolesBlock = ({ total, items }: Comparison['roles']): Block[] =>
  total === 0
    ? []
    : [
        text([
          'Different roles, whatever they hold on single tables:',
          ...items.flatMap(roleLines),
        ]),
        ...shown('different roles', total, items.length),
      ]

function relationLines(r: Relation): string[] {
  const on = (value: boolean) => (value ? 'on' : 'off')
  const yes = (value: boolean) => (value ? 'yes' : 'no')
  const value = (s: Relation['left'], d: keyof typeof RELATION_DIFFERENCE): string =>
    ({
      kind: s.kind.replaceAll('_', ' '),
      owner: s.owner,
      schema_owner: s.schemaOwner,
      row_security: on(s.rowSecurity),
      forced: yes(s.forced),
      security_invoker: yes(s.securityInvoker),
      parents:
        s.parents.total === 0
          ? 'no other table'
          : list(s.parents.total, s.parents.items.map(relation)),
    })[d]
  const p = r.policies
  return [
    `- ${relation(r)}`,
    ...r.differs.flatMap((d) =>
      d === 'policies'
        ? []
        : [
            `  ${RELATION_DIFFERENCE[d]}: left ${value(r.left, d)}, right ${value(r.right, d)}`,
            ...(d === 'owner' || d === 'schema_owner'
              ? namesakes(value(r.left, d), value(r.right, d))
              : []),
          ],
    ),
    ...(p.onlyLeft.length === 0 ? [] : [`  policies only on the left: ${p.onlyLeft.join(', ')}`]),
    ...(p.onlyRight.length === 0
      ? []
      : [`  policies only on the right: ${p.onlyRight.join(', ')}`]),
    ...(!(r.differs.includes('policies') || r.differs.includes('forced')) ||
    (r.left.rowSecurity && r.right.rowSecurity)
      ? []
      : [
          `  row security is off on ${r.left.rowSecurity ? 'the right' : r.right.rowSecurity ? 'the left' : 'both sides'}, so its policies have no effect${r.left.rowSecurity || r.right.rowSecurity ? ' there' : ''}`,
        ]),
    ...p.changed.map(
      (c) =>
        `  policy ${c.name}: not the same ${c.differs.map((d) => POLICY_DIFFERENCE[d]).join(', ')}`,
    ),
  ]
}

const relationsBlock = ({ total, items }: Comparison['relations']): Block[] =>
  total === 0
    ? []
    : [
        text(['Different protection of a table or view:', ...items.flatMap(relationLines)]),
        ...shown('different tables and views', total, items.length),
      ]

const schemasBlock = ({ total, items }: Comparison['schemas']): Block[] =>
  total === 0
    ? []
    : [
        text([
          'Different schemas:',
          ...items.flatMap((s) => [
            `- ${s.name}`,
            ...(s.differs.includes('owner')
              ? [
                  `  owner: left ${s.left.owner}, right ${s.right.owner}`,
                  ...namesakes(s.left.owner, s.right.owner),
                ]
              : []),
            ...onlyOn('USAGE held by', s.usage),
          ]),
        ]),
        ...shown('different schemas', total, items.length),
      ]

function functionsBlock({ total, items }: Comparison['functions']): Block[] {
  const of = (f: Comparison['functions']['items'][number]['left']): string =>
    f === null
      ? 'none that runs with the rights of its owner'
      : [
          `runs as ${f.owner}`,
          ...(f.trigger ? ['a trigger function'] : []),
          `EXECUTE held by ${f.everyRole ? 'every role' : some(f.callers)}`,
          ...(f.withoutUsage.total === 0
            ? []
            : [`not by name, no USAGE on the schema: ${some(f.withoutUsage)}`]),
        ].join(', ')
  return total === 0
    ? []
    : [
        text([
          'Functions that run with the rights of another role:',
          ...items.flatMap((f) => [
            `- ${relation(f)}(${f.arguments})`,
            ...bothSides(
              [of(f.left)],
              [of(f.right)],
              [f.left, f.right].some(
                (s) =>
                  s !== null &&
                  (isCut(s.callers, s.callers.names.length) ||
                    isCut(s.withoutUsage, s.withoutUsage.names.length)),
              ),
            ),
          ]),
        ]),
        ...shown('different functions', total, items.length),
      ]
}

type Alone = Comparison['rolesOnOneSide']['left']['items'][number]

const marks = (r: Alone): string[] => [
  ...(r.standouts.length === 0 ? [] : ['stands out']),
  ...(r.readsPastPolicies + r.readsPastPoliciesElsewhere === 0 ? [] : ['reads past row policies']),
  ...(r.usedByExponetdb ? [OWN] : []),
]

function oneSideBlock({
  rolesOnOneSide: roles,
  schemasOnOneSide: schemas,
  relationsOnOneSide: relations,
  ...d
}: Comparison): Block[] {
  const lines = (['left', 'right'] as const).flatMap((s) => [
    ...(roles[s].total === 0
      ? []
      : [
          `- roles on the ${s}: ${list(
            roles[s].total,
            roles[s].items.map((r) =>
              marks(r).length === 0 ? r.name : `${r.name} (${marks(r).join(', ')})`,
            ),
          )}`,
        ]),
    ...(schemas[s].total === 0 ? [] : [`- schemas on the ${s}: ${some(schemas[s])}`]),
    ...(relations[s].total === 0
      ? []
      : [
          `- tables and views on the ${s}: ${list(relations[s].total, relations[s].items.map(relation))}`,
        ]),
  ])
  // Of the other side nothing is said to be missing here, because this one was not read to the end.
  const unread = (['left', 'right'] as const).flatMap((s) =>
    d[s].complete
      ? []
      : [`- the ${s} was not read to the end, so what is missing there is not known`],
  )
  return lines.length + unread.length === 0
    ? []
    : [text(['Only on one side, so not compared:', ...lines, ...unread])]
}

function notCompared(d: Comparison): Block {
  const words: Readonly<Record<Comparison['limits'][number], string>> = {
    ...LIMIT,
    ...COMPARISON_LIMIT,
  }
  const schemas = (s: Comparison['left']) =>
    s.schemasNotCovered.length === 0 ? 'none' : s.schemasNotCovered.join(', ')
  return text([
    'Not known from here:',
    ...d.limits.map((l) =>
      l === 'schemas_not_covered'
        ? `- ${words[l]}: left ${schemas(d.left)}; right ${schemas(d.right)}`
        : `- ${words[l]}`,
    ),
  ])
}

/** What weighs most, first: what one side does not protect and the other does. */
function answer(d: Comparison): string[] {
  if (d.same) return ['No difference in what was compared.']
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const sides = [
    ['left', 'right'],
    ['right', 'left'],
  ] as const
  const each = (line: (side: 'left' | 'right', other: string, n: Weaker) => string | null) =>
    sides.flatMap(([side, other]) => line(side, other, d.weaker[side]) ?? [])
  const lines = [
    ...each((side, other, { withoutRowSecurity: n }) =>
      n === 0
        ? null
        : `Row security is off on the ${side} for ${count(n, 'table that has it', 'tables that have it')} on the ${other}.`,
    ),
    ...each((side, other, { pastPolicies: n }) =>
      n === 0
        ? null
        : `${count(n, 'role reads', 'roles read')} past the policies of a table on the ${side}, but not of that table on the ${other}.`,
    ),
    ...each((side, _, { pastPoliciesAlone: n }) =>
      n === 0
        ? null
        : `${count(n, 'role', 'roles')} without a counterpart ${n === 1 ? 'reads' : 'read'} past row policies on the ${side}.`,
    ),
  ]
  const found = [d.rolesOnOneSide, d.schemasOnOneSide, d.relationsOnOneSide].reduce(
    (n, list) => n + list.left.total + list.right.total,
    d.roles.total + d.schemas.total + d.rights.total + d.relations.total + d.functions.total,
  )
  return [
    ...(found === 0 ? ['No difference found, but not everything was compared.'] : []),
    ...(['left', 'right'] as const).flatMap((s) =>
      d[s].complete
        ? []
        : [
            `The catalog on the ${s} was too large to read to the end: differences can be missing, and what is shown as missing or stricter there can be only unread.`,
          ],
    ),
    ...lines,
    ...(['left', 'right'] as const).flatMap((s) =>
      d[s].notCompared === 0
        ? []
        : [
            `${count(d[s].notCompared, 'schema, table, view or function', 'schemas, tables, views and functions')} on the ${s} ${d[s].notCompared === 1 ? 'was' : 'were'} not compared: the other side does not cover the schema, or was not read to the end.`,
          ],
    ),
    ...(d.left.complete &&
    d.right.complete &&
    d.left.tablesWithRowSecurity + d.right.tablesWithRowSecurity === 0
      ? ['No table has row security on either side.']
      : []),
  ]
}

const ROLE_PAIR = 'role-pair'

function rolePairs(input: CommandInput): { left: string; right: string }[] {
  const given = input.flags[ROLE_PAIR]
  return (Array.isArray(given) ? given : []).map((v) => {
    const [left = '', right = '', ...rest] = String(v).split('=')
    if (left === '' || right === '' || rest.length > 0) {
      throw new UsageError(`--${ROLE_PAIR} takes <left role>=<right role>.`)
    }
    return { left, right }
  })
}

export const compareAccess: CommandSpec = {
  path: ['schema', 'access', 'compare'],
  summary: 'Compare who may do what in two databases, e.g. staging and production.',
  group: 'diagnose',
  args: [
    { name: 'left', description: 'A target id or path.', required: true },
    { name: 'right', description: 'A target id or path.', required: true },
  ],
  flags: [
    {
      name: ROLE_PAIR,
      type: 'repeat',
      placeholder: 'left=right',
      description:
        'Two roles that belong together although their names differ, e.g. app_staging=app_production (repeat for more).',
    },
  ],
  locality: 'remote',
  effect: 'read',
  action: 'database_access.get',
  scopes: SCOPES,
  output: 'DatabaseAccessComparison',
  async run(ctx, input) {
    const [left, right] = [arg(input, 'left'), arg(input, 'right')]
    const pairs = rolePairs(input)
    const body = checkedBody('createDatabaseAccessComparison', {
      left: { target: left },
      right: { target: right },
      ...(pairs.length === 0 ? {} : { rolePairs: pairs }),
    }) as Operations['createDatabaseAccessComparison']['body']
    const remote = await ctx.remote()
    const d = must(await remote.sdk.call('createDatabaseAccessComparison', { body }))
    const now = ctx.io.now()
    const about = (name: string, s: Comparison['left']) =>
      `${name}, database ${s.database}, PostgreSQL ${s.pgMajor}, read ${ago(s.observedAt, now)}`
    return result({
      command: 'schema access compare',
      data: d,
      blocks: [
        header('access comparison', remote.context),
        text([
          `Left:  ${about(left, d.left)}`,
          `Right: ${about(right, d.right)}`,
          `On both sides: ${d.compared.roles} roles, ${d.compared.relations} tables and views`,
        ]),
        ...(answer(d).length === 0 ? [] : [text(answer(d))]),
        ...rolesBlock(d.roles),
        ...schemasBlock(d.schemas),
        ...rightsBlock(d.rights),
        ...relationsBlock(d.relations),
        ...functionsBlock(d.functions),
        ...oneSideBlock(d),
        notCompared(d),
      ],
    })
  },
}
