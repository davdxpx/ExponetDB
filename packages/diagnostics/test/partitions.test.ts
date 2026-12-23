import {
  type CanonicalEntry,
  diffDocuments,
  entryId,
  makeDocument,
  makeEntry,
  scopeHeader,
} from '@exponetdb/postgres'
import { describe, expect, it } from 'vitest'
import { newPartitions } from '../src/index.ts'
import {
  type ObjectRef,
  suspectTables,
  unknownPartitions,
  withoutPartitions,
  withPartitions,
} from '../src/partitions.ts'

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
const names = (expected: CanonicalEntry[], current: CanonicalEntry[], unsure: ObjectRef[] = []) => {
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
    expect(names(base, [...base, ...own], [{ class: 'index', key: at('gone').key }])).toEqual([])
    expect(names(base, [...base, ...own], [parent('other')])).toEqual(['p2'])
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
    // Changing or dropping the strict one by hand does not make the lax one the rule.
    const touched = [parent(), strict, at('p1'), lax, partition('p3')]
    expect(names(known, touched)).toEqual([])
    expect(names(known, [parent(), lax, partition('p3')])).toEqual([])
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

  it('follows no sibling that was changed by hand in the same way', () => {
    const [k1, k2] = [key('people', 'k1', 'p1'), key('people', 'k2', 'p2')]
    const people = makeEntry('table', ['public', 'people'], { owner: 'app' })
    const known = [...base, people]
    expect(names(known, [...known, k1, partition('p2'), at('p2'), k2])).toEqual([])
    const stats = (t: string) =>
      makeEntry('statistics', ['public', `${t}_s`], {
        definition: `CREATE STATISTICS public.${t}_s ON a, b FROM public.${t}`,
      })
    expect(names(base, [...base, stats('p1'), partition('p2'), at('p2'), stats('p2')])).toEqual([])
  })

  it('goes on when an object nobody can place is of another table, unless it is an index', () => {
    const grown = [...base, partition('p2'), at('p2')]
    const lost = makeEntry('table', ['public', 'gone'], {})
    expect(names(base, grown, [lost])).toEqual(['p2'])
    expect(names(base, grown, [makeEntry('column', ['public', 'p1', 'x'], {})])).toEqual([])
    const { attributes: _, ...unplaced } = index('p9', 'lost_idx', 'x')
    expect(names(base, grown, [unplaced])).toEqual([])
    expect(names(base, grown, [index('p9', 'lost_idx', 'x')])).toEqual(['p2'])
    expect(names(base, grown, [index('p1', 'lost_idx', 'x')])).toEqual([])
    expect(names(base, grown, [index('p2', 'lost_idx', 'x')])).toEqual([])
  })

  it('takes a proven partition along for a migration, and out again whatever became of it', () => {
    const doc = (...entries: CanonicalEntry[]) => makeDocument(header, entries)
    const seen = doc(...base, partition('p2'), at('p2'))
    const taken = withPartitions(doc(...base), seen, [], new Set())
    expect(taken.partitions).toEqual([['public', 'p2']])
    expect(taken.document.entries.map(entryId)).toEqual(seen.entries.map(entryId))
    const changed = doc(...base, partition('p2', { acl: 'x' }), at('p2'), key('people', 'k', 'p2'))
    expect(withoutPartitions(changed, taken.partitions).entries.map(entryId)).toEqual(
      doc(...base).entries.map(entryId),
    )
    const other = doc(...base, partition('p2', { owner: 'other' }))
    expect(withPartitions(doc(...base), other, [], new Set()).partitions).toEqual([])
    expect(unknownPartitions(doc(...base), other)).toEqual([['public', 'p2']])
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
    const forever = { partitionBound: "FOR VALUES FROM ('2027-01-01') TO ('infinity')" }
    expect(names(base, [...base, partition('p2', forever), at('p2')])).toEqual([])
    const inner = { partitionBound: 'FOR VALUES FROM (1, MINVALUE) TO (2, MINVALUE)' }
    expect(names(base, [...base, partition('p2', inner), at('p2')])).toEqual(['p2'])
  })

  it('never takes a default partition or one that is partitioned itself', () => {
    const own = at('p2')
    expect(names(base, [...base, partition('p2', { partitionBound: 'DEFAULT' }), own])).toEqual([])
    expect(names(base, [...base, partition('p2', { partitioned: true }), own])).toEqual([])
  })

  it('proves nothing of a partition that is not known itself, and compares every right', () => {
    const own = [partition('p2'), at('p2')]
    expect(names(base, [...base, ...own], [partition('p2')])).toEqual([])
    const column = (table: string, over: Record<string, unknown> = {}) =>
      makeEntry('column', ['public', table, 'a'], { type: 'text', ...over } as never)
    const known = [...base, column('p1')]
    expect(names(known, [...known, ...own, column('p2')])).toEqual(['p2'])
    expect(names(known, [...known, ...own, column('p2', { acl: 'x' })])).toEqual([])
    // The siblings disagree in a right on a column, or in forced row security.
    const uneven = [...known, partition('p3'), at('p3'), column('p3', { acl: 'x' })]
    expect(names(uneven, [...uneven, ...own, column('p2')])).toEqual([])
    const forced = [...base, partition('p3', { rowSecurityForced: true }), at('p3')]
    expect(names(forced, [...forced, ...own])).toEqual([])
  })

  it('asks the default partition too who may read', () => {
    const rest = (over: Record<string, unknown>) =>
      partition('rest', { partitionBound: 'DEFAULT', ...over })
    const own = [partition('p2'), at('p2')]
    const same = [...base, rest({})]
    expect(names(same, [...same, ...own])).toEqual(['p2'])
    const strict = [...base, rest({ rowSecurity: true })]
    expect(names(strict, [...strict, ...own])).toEqual([])
  })

  it('needs one parent that is partitioned, and a range open on no side', () => {
    const plain = makeEntry('table', ['public', 'events'], { owner: 'app', parents: [] })
    const known = [plain, partition('p1'), at('p1')]
    expect(names(known, [...known, partition('p2'), at('p2')])).toEqual([])
    const two = {
      parents: [
        ['public', 'events'],
        ['public', 'more'],
      ],
    }
    const both = [parent(), parent('more'), partition('p1', two), at('p1')]
    expect(names(both, [...both, partition('p2', two), at('p2')])).toEqual([])
    const open = { partitionBound: 'FOR VALUES FROM (MINVALUE) TO (5)' }
    expect(names(base, [...base, partition('p2', open), at('p2')])).toEqual([])
  })

  it('suspects what a migration made or moved while a table was changed by hand', () => {
    const doc = (...entries: CanonicalEntry[]) => makeDocument(header, entries)
    const known = [...base, partition('p2')]
    const byHand = [parent(), partition('p1', { acl: 'x' }), at('p1'), partition('p2')]
    const bound = (name: string, of: string, over: Record<string, unknown> = {}) =>
      partition(name, { partitionBound: partition(of).attributes['partitionBound'], ...over })
    const plain = (name: string) => makeEntry('table', ['public', name], { owner: 'app' })
    const suspect = (
      after: CanonicalEntry[],
      { before = byHand, unsure = [] as ObjectRef[], earlier = [] as string[] } = {},
    ) =>
      [
        ...suspectTables(
          doc(...known),
          doc(...before),
          doc(...after),
          unsure,
          new Set(earlier.map((name) => JSON.stringify(['public', name]))),
        ),
      ].map((id) => (JSON.parse(id) as string[])[1])
    // Renamed; detached under another name; the names of two swapped.
    expect(suspect([parent(), bound('old', 'p1', { acl: 'x' }), partition('p2')])).toEqual(['old'])
    expect(suspect([parent(), plain('old'), partition('p2')])).toEqual(['old'])
    expect(suspect([parent(), bound('p1', 'p2'), bound('p2', 'p1', { acl: 'x' })])).toEqual([
      'p1',
      'p2',
    ])
    // Its place taken by another one, and itself elsewhere.
    expect(suspect([...known, plain('old')])).toEqual(['old'])
    // Gone, and another one is changed where it was.
    expect(suspect([parent(), partition('p2', { acl: 'x' })])).toEqual(['p2'])
    // The same with something that only a column or an index of it shows.
    const more = [
      makeEntry('column', ['public', 'p2', 'note'], { type: 'text' }),
      index('p2', 'b_idx', 'CREATE INDEX b_idx ON public.p2 USING a'),
    ]
    for (const entry of more) {
      expect(suspect([parent(), partition('p2'), entry])).toEqual(['p2'])
      expect(suspect([...byHand, entry])).toEqual([])
    }
    // A table from before stays what it was; without a change by hand nothing is suspect.
    expect(suspect([...byHand, partition('p3')])).toEqual(['p3'])
    expect(suspect([...known, partition('p3')], { before: known })).toEqual([])
    // What an earlier migration left unsure or suspect counts as changed by hand.
    const renamed = [parent(), bound('old', 'p1'), partition('p2')]
    const unsure = [index('p1', 'a_idx', 'x')]
    expect(suspect(renamed, { before: known, unsure })).toEqual(['old'])
    expect(suspect(renamed, { before: known, earlier: ['p1'] })).toEqual(['p1', 'old'])
  })

  it('follows no suspect partition, and no partition of a suspect parent', () => {
    const e = makeDocument(header, base)
    const c = makeDocument(header, [...base, partition('p2'), at('p2')])
    const proven = (...suspects: string[]) =>
      newPartitions(
        e,
        c,
        diffDocuments(e, c),
        [],
        new Set(suspects.map((name) => JSON.stringify(['public', name]))),
      )
    expect(proven()).toHaveLength(1)
    expect(proven('other')).toHaveLength(1)
    expect(proven('p1')).toEqual([])
    expect(proven('events')).toEqual([])
  })

  it('touches the table an unsure index was on, also when its name is used elsewhere', () => {
    const elsewhere = [...base, index('events', 'a_idx', 'CREATE INDEX a_idx ON public.x USING a')]
    const now = [...elsewhere, partition('p2'), at('p2')]
    expect(names(elsewhere, now, [index('p1', 'a_idx', 'x')])).toEqual([])
    const twice = [index('p1', 'a_idx', 'x'), index('events_x', 'a_idx', 'x')]
    expect(names(elsewhere, now, twice)).toEqual([])
    const stats = (table: string) =>
      makeEntry('statistics', ['public', 's1'], {
        definition: `CREATE STATISTICS public.s1 ON a, b FROM public.${table}`,
      })
    const reused = [...base, stats('people')]
    const grown = [...reused, partition('p2'), at('p2')]
    expect(names(reused, grown)).toEqual(['p2'])
    expect(names(reused, grown, [stats('p1')])).toEqual([])
  })
})
