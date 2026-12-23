import {
  type CanonicalEntry,
  diffDocuments,
  makeDocument,
  makeEntry,
  scopeHeader,
} from '@exponetdb/postgres'
import { describe, expect, it } from 'vitest'
import { newPartitions } from '../src/index.ts'

/** New partitions that are no deviation (drift-detection.md §7), on documents built here. */
const header = scopeHeader(17, {})
const parent = (name = 'events') =>
  makeEntry('table', ['public', name], {
    owner: 'app',
    partitioned: true,
    partitionKey: 'RANGE (at)',
    parents: [],
  })
const partition = (name: string, over: Record<string, unknown> = {}) =>
  makeEntry('table', ['public', name], {
    owner: 'app',
    partitioned: false,
    partitionBound: `FOR VALUES FROM ('${name}') TO ('${name}z')`,
    parents: [['public', 'events']],
    ...over,
  } as never)
const index = (table: string, name: string, definition: string) =>
  makeEntry('index', ['public', name], { table: ['public', table], definition, unique: false })
const at = (table: string) =>
  index(
    table,
    `${table}_at_idx`,
    `CREATE INDEX ${table}_at_idx ON public.${table} USING btree (at)`,
  )
const key = (table: string, name: string, to: string) =>
  makeEntry('constraint', ['public', table, name], {
    type: 'f',
    definition: `FOREIGN KEY (e) REFERENCES public.${to}(id)`,
    references: ['public', to],
  })

const base = [parent(), partition('p1'), at('p1')]
const names = (
  expected: CanonicalEntry[],
  current: CanonicalEntry[],
  unsure: CanonicalEntry[] = [],
) => {
  const e = makeDocument(header, expected)
  const c = makeDocument(header, current)
  return newPartitions(e, c, diffDocuments(e, c), unsure).map((p) => p.table.key[1])
}

describe('new partitions', () => {
  it('proves one built like an expected sibling, whatever PostgreSQL named its index', () => {
    const own = index('p2', 'any_name', 'CREATE INDEX any_name ON public.p2 USING btree (at)')
    expect(names(base, [...base, partition('p2'), own])).toEqual(['p2'])
  })

  it('reads names that PostgreSQL quotes', () => {
    const odd = 'P "2" ON x'
    const quoted = '"P ""2"" ON x"'
    const own = index(odd, 'select', `CREATE INDEX "select" ON public.${quoted} USING btree (at)`)
    expect(names(base, [...base, partition(odd), own])).toEqual([odd])
  })

  it('needs every index, and none twice', () => {
    expect(names(base, [...base, partition('p2')])).toEqual([])
    const twice = index('p2', 'again', 'CREATE INDEX again ON public.p2 USING btree (at)')
    expect(names(base, [...base, partition('p2'), at('p2'), twice])).toEqual([])
  })

  it('compares with a partition that is expected and unchanged only', () => {
    const extra = (t: string) =>
      index(t, `${t}_x`, `CREATE INDEX ${t}_x ON public.${t} USING btree (x)`)
    // Both have an index nobody expected: the new one is not proven by the deviation of the other.
    expect(names(base, [...base, extra('p1'), partition('p2'), at('p2'), extra('p2')])).toEqual([])
    expect(names([parent()], [parent(), partition('p1'), partition('p2')])).toEqual([])
  })

  it('needs a parent that is expected and unchanged', () => {
    const own = [partition('p2'), at('p2')]
    const changed = makeEntry('table', ['public', 'events'], {
      owner: 'somebody',
      partitioned: true,
      partitionKey: 'RANGE (at)',
      parents: [],
    })
    expect(names(base, [changed, ...base.slice(1), ...own])).toEqual([])
    const column = makeEntry('column', ['public', 'events', 'x'], { position: 1, type: 'text' })
    expect(names(base, [...base, column, ...own])).toEqual([])
  })

  it('proves nothing about a table whose expected form is not known', () => {
    const own = [partition('p2'), at('p2')]
    expect(names(base, [...base, ...own], [at('p1')])).toEqual([])
    expect(names(base, [...base, ...own], [parent()])).toEqual([])
    // An index neither schema has could belong to any table.
    expect(names(base, [...base, ...own], [at('gone')])).toEqual([])
    expect(names(base, [...base, ...own], [parent('other')])).toEqual([])
  })

  it('takes the foreign keys of other tables that PostgreSQL repeats for it, and needs all of them', () => {
    const before = [...base, key('runs', 'k', 'events'), key('runs', 'k1', 'p1')]
    const own = [partition('p2'), at('p2')]
    expect(names(before, [...before, ...own])).toEqual([])
    const after = [...before, ...own, key('runs', 'k2', 'p2')]
    expect(names(before, after)).toEqual(['p2'])
    const e = makeDocument(header, before)
    const c = makeDocument(header, after)
    const [proven] = newPartitions(e, c, diffDocuments(e, c))
    expect(proven?.covers.size).toBe(3)
    // One that nobody repeated for the others stays a deviation.
    expect(names(before, [...after, key('people', 'own', 'p2')])).toEqual([])
  })

  it('takes a table that refers to itself, and two new partitions at once', () => {
    const before = [...base, key('p1', 'k', 'events'), key('p1', 'k1', 'p1')]
    const after = [
      ...before,
      key('p1', 'k2', 'p2'),
      key('p1', 'k3', 'p3'),
      ...['p2', 'p3'].flatMap((p) => [
        partition(p),
        at(p),
        key(p, 'k', 'events'),
        key(p, 'k1', 'p1'),
        key(p, 'k2', 'p2'),
        key(p, 'k3', 'p3'),
      ]),
    ]
    expect(names(before, after)).toEqual(['p2', 'p3'])
  })

  it('needs a sibling in the same schema: who may enter the schema decides who reads the table', () => {
    const inner = makeEntry('table', ['priv', 'p1'], partition('p1').attributes)
    expect(names([parent(), inner], [parent(), inner, partition('p2')])).toEqual([])
    const second = makeEntry('table', ['priv', 'p2'], partition('p2').attributes)
    expect(names([parent(), inner], [parent(), inner, second])).toEqual(['p2'])
  })

  it('follows no example when the expected partitions disagree about who may read them', () => {
    const strict = partition('p1', { rowSecurity: true })
    const lax = partition('p2')
    const known = [parent(), strict, lax]
    expect(names(known, [...known, partition('p3')])).toEqual([])
    expect(names(known, [...known, partition('p3', { rowSecurity: true })])).toEqual([])
    const policy = makeEntry('policy', ['public', 'p1', 'own'], { using: 'true' })
    const uneven = [...base, policy, partition('p2'), at('p2')]
    expect(names(uneven, [...uneven, partition('p3'), at('p3')])).toEqual([])
    // Other differences between them are none of access: one of them is the pattern.
    const plain = [...base, partition('p2')]
    expect(names(plain, [...plain, partition('p3')])).toEqual(['p3'])
  })

  it('compares extended statistics and the listing in publications', () => {
    const stats = (t: string) =>
      makeEntry('statistics', ['public', `${t}_s`], {
        definition: `CREATE STATISTICS public.${t}_s (ndistinct) ON a, b FROM public.${t}`,
      })
    const known = [...base, stats('p1')]
    expect(names(known, [...known, partition('p2'), at('p2')])).toEqual([])
    expect(names(known, [...known, partition('p2'), at('p2'), stats('p2')])).toEqual(['p2'])
    const listed = (...tables: string[]) =>
      makeEntry('publication', ['feed'], {
        tables: tables.map((name) => ({ schema: 'public', name, rowFilter: null, columns: null })),
      })
    const fed = [...base, listed('p1')]
    expect(names(fed, [...fed, partition('p2'), at('p2')])).toEqual([])
    expect(names(fed, [...base, listed('p1', 'p2'), partition('p2'), at('p2')])).toEqual(['p2'])
  })

  it('compares rules, and refuses a range without an end', () => {
    const rule = (t: string, rest = ' DO INSTEAD NOTHING;') =>
      makeEntry('rule', ['public', t, 'r'], {
        definition: `CREATE RULE r AS\n    ON DELETE TO public.${t}${rest}`,
      })
    const known = [...base, rule('p1')]
    expect(names(known, [...known, partition('p2'), at('p2'), rule('p2')])).toEqual(['p2'])
    const where = '\n   WHERE (old.a > 1) DO INSTEAD NOTHING;'
    expect(names(known, [...known, partition('p2'), at('p2'), rule('p2', where)])).toEqual([])
    const endless = { partitionBound: "FOR VALUES FROM ('2027-01-01') TO (MAXVALUE)" }
    expect(names(base, [...base, partition('p2', endless), at('p2')])).toEqual([])
    const inner = { partitionBound: 'FOR VALUES FROM (1, MINVALUE) TO (2, MINVALUE)' }
    expect(names(base, [...base, partition('p2', inner), at('p2')])).toEqual(['p2'])
  })

  it('never takes a default partition or one that is partitioned itself', () => {
    const own = at('p2')
    expect(names(base, [...base, partition('p2', { partitionBound: 'DEFAULT' }), own])).toEqual([])
    expect(names(base, [...base, partition('p2', { partitioned: true }), own])).toEqual([])
  })
})
