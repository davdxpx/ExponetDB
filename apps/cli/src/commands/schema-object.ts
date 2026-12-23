import type { SchemaObject } from '@exponetdb/sdk'
import { ago } from '../output/format.ts'
import type { Block } from '../output/model.ts'
import { hiddenWarning, reveal, revealCell } from '../output/text.ts'

/**
 * What `schema show` prints of one catalog object. A person judges a table by it, so names and
 * expressions show what cannot be seen, and no expression, role or privilege is ever cut: the
 * tables hold what is short, the rest follows whole below them.
 */
const DEFAULT_SHOWN = 24

type Expression = readonly [label: string, sql: string]

const table = (columns: readonly string[], rows: readonly (readonly string[])[]): Block => ({
  kind: 'table',
  columns: columns.map((title) => ({ title })),
  rows,
})

/** The expressions, each whole under its label, and one warning when any holds hidden characters. */
function whole(expressions: readonly Expression[]): Block[] {
  if (expressions.length === 0) return []
  const lines: string[] = []
  let hidden = 0
  for (const [label, sql] of expressions) {
    const shown = reveal(sql)
    hidden += shown.hidden
    lines.push(`${label}:`)
    for (const line of shown.lines) lines.push(`  ${line}`)
  }
  return [...warning(hidden), { kind: 'text', lines }]
}

const warning = (hidden: number): Block[] =>
  hidden === 0 ? [] : [{ kind: 'text', tone: 'warn', lines: hiddenWarning(hidden) }]

function rowSecurity(o: SchemaObject): string {
  const r = o.rowLevelSecurity
  if (r === null) return 'unknown'
  if (!r.enabled) return 'off'
  const on = r.forced ? 'on and forced for the owner' : 'on'
  return o.policies?.length === 0 ? `${on}, without a policy` : on
}

function columns(o: SchemaObject): Block[] {
  if (o.columns === null) return []
  const long: Expression[] = []
  const rows = o.columns.map((c) => {
    const name = revealCell(c.name)
    const expression = c.generated ?? c.default
    let value = c.identity === null ? '-' : `identity (${c.identity.replace('_', ' ')})`
    if (expression !== null) {
      const cell = revealCell(expression)
      const exact = reveal(expression)
      const label = c.generated === null ? 'default' : 'generated'
      // The cell holds it only as it is: on one line, short, with nothing to warn about.
      const short =
        cell.length <= DEFAULT_SHOWN && exact.hidden === 0 && cell === exact.lines.join('\n')
      if (!short) long.push([`${name}, ${label}`, expression])
      value = `${c.generated === null ? '' : 'generated: '}${short ? cell : '(below)'}`
    }
    return [name, revealCell(c.type), c.nullable ? 'yes' : 'no', value]
  })
  return [table(['COLUMN', 'TYPE', 'NULL', 'DEFAULT'], rows), ...whole(long)]
}

function indexes(o: SchemaObject): Block[] {
  if (o.indexes === null || o.indexes.length === 0) return []
  return [
    table(
      ['INDEX', 'UNIQUE', 'VALID'],
      o.indexes.map((x) => [revealCell(x.name), x.unique ? 'yes' : 'no', x.valid ? 'yes' : 'NO']),
    ),
    ...whole(o.indexes.map((x) => [revealCell(x.name), x.definition])),
  ]
}

function constraints(o: SchemaObject): Block[] {
  if (o.constraints === null || o.constraints.length === 0) return []
  return [
    table(
      ['CONSTRAINT', 'TYPE', 'VALIDATED'],
      o.constraints.map((c) => [
        revealCell(c.name),
        c.type.replaceAll('_', ' '),
        c.validated ? 'yes' : 'NO',
      ]),
    ),
    ...whole(o.constraints.map((c) => [revealCell(c.name), c.definition])),
  ]
}

function policies(o: SchemaObject): Block[] {
  if (o.policies === null || o.policies.length === 0) return []
  return [
    table(
      ['POLICY', 'FOR', 'KIND'],
      o.policies.map((p) => [
        revealCell(p.name),
        p.command,
        p.permissive ? 'permissive' : 'restrictive',
      ]),
    ),
    ...whole(
      o.policies.flatMap((p) => {
        const name = revealCell(p.name)
        return [
          [`${name}, roles`, p.roles.join('\n')] as const,
          ...(p.using === null ? [] : [[`${name}, using`, p.using] as const]),
          ...(p.withCheck === null ? [] : [[`${name}, with check`, p.withCheck] as const]),
        ]
      }),
    ),
  ]
}

function grants(o: SchemaObject): Block[] {
  if (o.grants === null || o.grants.length === 0) return []
  return [
    ...whole(o.grants.map((g) => [`Granted to ${revealCell(g.grantee)}`, g.privileges.join(', ')])),
  ]
}

function definition(o: SchemaObject): Block[] {
  if (o.definition === null) return []
  const { lines, hidden } = reveal(o.definition)
  return [...warning(hidden), { kind: 'text', lines }]
}

export function schemaObjectBlocks(o: SchemaObject, now: number): Block[] {
  return [
    {
      kind: 'fields',
      rows: [
        ['Owner', revealCell(o.owner)],
        ['Comment', o.comment ?? 'none'],
        ...(o.rowLevelSecurity === null
          ? []
          : [['Row level security', rowSecurity(o)] as [string, string]]),
        ['Observed', ago(o.observedAt, now)],
      ],
    },
    ...columns(o),
    ...indexes(o),
    ...constraints(o),
    ...policies(o),
    ...grants(o),
    ...definition(o),
  ]
}
