import type { Operations } from '@exponetdb/sdk'
import { checkedBody } from '../cli/planning.ts'
import { arg } from '../cli/reads.ts'
import { must } from '../cli/remote.ts'
import type { CommandInput, CommandSpec } from '../cli/types.ts'
import { UsageError } from '../cli/usage.ts'
import { ago, header } from '../output/format.ts'
import { type Block, result } from '../output/model.ts'
import { LIMIT, relation, SCOPES, shown, some, standout, text } from './database-access-words.ts'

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

export const COMPARISON_LIMIT = {
  matched_by_name:
    'whether something under another name on the other side is the same: it shows as missing there',
  ways_not_compared: 'through which grant or membership a role got a right, only that it has it',
  view_text_not_compared: 'whether views of the same name have the same query',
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

function rows({ rows: r }: Held): string {
  switch (r.state) {
    case 'not_applicable':
      return 'no row policies of its own'
    case 'off':
      return 'every row, row security is off'
    case 'bypassed':
      return 'every row, past the policies'
    case 'policies':
      return r.noRows.length === 0
        ? 'the policies decide'
        : `the policies decide, no row for ${r.noRows.join(', ')}`
  }
}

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
      (a) =>
        `${a.after}${held(a.held)}; ${rows(a.held)}${s.usableByName ? '' : '; not by name, no USAGE on the schema'}`,
    ),
    ...(more > 0 ? [`and after SET ROLE to ${more} more roles`] : []),
  ]
}

const list = (total: number, names: readonly string[]): string => some({ total, names })

const bothSides = (left: readonly string[], right: readonly string[]): string[] => [
  ...left.map((l) => `  left:  ${l}`),
  ...right.map((r) => `  right: ${r}`),
]

const rightsBlock = ({ total, items }: Comparison['rights']): Block[] =>
  total === 0
    ? []
    : [
        text([
          'Different rights:',
          ...items.flatMap((g) => [
            `- ${list(g.roles.total, g.roles.items.map(pair))} on ${list(g.relations.total, g.relations.items.map(relation))}`,
            ...(g.onlyPolicies
              ? [
                  '  the same rights on both sides, but policies of other names apply',
                  ...side(g.left).map((l) => `  both:  ${l}`),
                ]
              : bothSides(side(g.left), side(g.right))),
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
  const defaults = (where: string, tables: Role['newTables']['onlyLeft']) =>
    tables.map(
      (t) =>
        `  on new tables of ${t.createdBy} in ${t.schema === null ? 'any other schema' : `schema ${t.schema}`} only on the ${where}: ${t.privileges.join(', ')}`,
    )
  return [
    `- ${pair(r.role)}`,
    ...past.items.map(
      (t) => `  reads ${relation(t)}: left ${PAST[t.left]}, right ${PAST[t.right]}`,
    ),
    ...(past.total > past.items.length
      ? [`  and ${past.total - past.items.length} more tables past the policies on one side`]
      : []),
    ...(r.differs.includes('standouts') ? bothSides(standsOut(r.left), standsOut(r.right)) : []),
    ...(r.differs.includes('login')
      ? [`  logs in: left ${yes(r.left.login)}, right ${yes(r.right.login)}`]
      : []),
    ...(r.differs.includes('connect')
      ? [`  may connect: left ${yes(r.left.connect)}, right ${yes(r.right.connect)}`]
      : []),
    ...onlyOn('can take on', r.canSwitchTo),
    ...onlyOn('can grant itself', r.canGrantItself),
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
    })[d]
  const p = r.policies
  return [
    `- ${relation(r)}`,
    ...r.differs.flatMap((d) =>
      d === 'policies'
        ? []
        : [`  ${RELATION_DIFFERENCE[d]}: left ${value(r.left, d)}, right ${value(r.right, d)}`],
    ),
    ...(p.onlyLeft.length === 0 ? [] : [`  policies only on the left: ${p.onlyLeft.join(', ')}`]),
    ...(p.onlyRight.length === 0
      ? []
      : [`  policies only on the right: ${p.onlyRight.join(', ')}`]),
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

function functionsBlock({ total, items }: Comparison['functions']): Block[] {
  const of = (f: Comparison['functions']['items'][number]['left']): string =>
    f === null
      ? 'not there'
      : `runs as ${f.owner}, EXECUTE held by ${f.everyRole ? 'every role' : some(f.callers)}`
  return total === 0
    ? []
    : [
        text([
          'Functions that run with the rights of another role:',
          ...items.flatMap((f) => [
            `- ${relation(f)}(${f.arguments})`,
            ...bothSides([of(f.left)], [of(f.right)]),
          ]),
        ]),
        ...shown('different functions', total, items.length),
      ]
}

function oneSideBlock({
  rolesOnOneSide: roles,
  relationsOnOneSide: relations,
}: Comparison): Block[] {
  const lines = (['left', 'right'] as const).flatMap((s) => [
    ...(roles[s].total === 0
      ? []
      : [
          `- roles on the ${s}: ${list(
            roles[s].total,
            roles[s].items.map((r) =>
              r.standouts.length === 0 ? r.name : `${r.name} (stands out)`,
            ),
          )}`,
        ]),
    ...(relations[s].total === 0
      ? []
      : [
          `- tables and views on the ${s}: ${list(relations[s].total, relations[s].items.map(relation))}`,
        ]),
  ])
  return lines.length === 0 ? [] : [text(['Only on one side, so not compared:', ...lines])]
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
        text(
          d.same
            ? ['No difference in what was compared.']
            : [
                `Tables with row security on one side only: ${d.rowSecurityOnOneSide}`,
                `Roles that read past row policies on one side only: ${d.pastPoliciesOnOneSide}`,
              ],
        ),
        ...rolesBlock(d.roles),
        ...rightsBlock(d.rights),
        ...relationsBlock(d.relations),
        ...functionsBlock(d.functions),
        ...oneSideBlock(d),
        notCompared(d),
      ],
    })
  },
}
