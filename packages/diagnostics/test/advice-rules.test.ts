import { parse } from '@exponetdb/postgres/parser'
import { describe, expect, it } from 'vitest'
import {
  advise,
  type ColumnFact,
  estimatedIndexBytes,
  type IndexFact,
  indexName,
  type StatementCost,
  type TableFacts,
} from '../src/advice/rules.ts'
import { MAX_BLOCKS, type StatementShape, shapeOf } from '../src/advice/shape.ts'

async function shape(sql: string): Promise<StatementShape> {
  const parsed = await parse(17, sql)
  if (!parsed.ok || parsed.statements[0] === undefined) throw new Error(`cannot parse: ${sql}`)
  const s = shapeOf(parsed.statements[0])
  if (s === undefined) throw new Error('too many blocks')
  return s
}

const column = (name: string, type = 'bigint', over: Partial<ColumnFact> = {}): ColumnFact => ({
  name,
  type,
  width: 8,
  notNull: true,
  unbounded: false,
  sortable: true,
  ...over,
})
const index = (keys: readonly (string | null)[], over: Partial<IndexFact> = {}): IndexFact => ({
  name: `${keys.join('_')}_key`,
  method: 'btree',
  valid: true,
  unique: false,
  partial: false,
  keys,
  order: keys.map(() => ({ descending: false, nullsFirst: false })),
  plainOrder: keys.map(() => true),
  expressions: [],
  ...over,
})
const AUTOVACUUM: TableFacts['autovacuum'] = {
  on: true,
  vacuumScale: { value: 0.2, ofTable: false },
  analyzeScale: { value: 0.1, ofTable: false },
}
function table(name: string, over: Partial<TableFacts> = {}): TableFacts {
  const columns = [
    column('id'),
    column('a'),
    column('b'),
    column('c', 'bigint', { notNull: false }),
    column('flag', 'boolean', { width: 1 }),
    column('email', 'text', { width: null }),
    column('doc', 'json', { width: null, sortable: false }),
  ]
  return {
    schema: 'public',
    name,
    kind: 'table',
    rows: 100_000,
    pages: 2000,
    liveRows: 100_000,
    deadRows: 0,
    changedSinceAnalyze: 0,
    analyzed: true,
    writesPerDay: null,
    rowSecurity: false,
    autovacuum: AUTOVACUUM,
    columns: new Map(columns.map((c) => [c.name, c])),
    indexes: [index(['id'], { unique: true })],
    taken: new Set(),
    ...over,
  }
}
const COST: StatementCost = {
  calls: 1000,
  totalTimeMs: 500_000,
  rows: 10_000,
  blocks: 2_000_000,
  days: 7,
}
async function adviceFor(
  sql: string,
  tables: Readonly<Record<string, TableFacts>> = { t: table('t'), u: table('u') },
  cost: Partial<StatementCost> = {},
) {
  const s = await shape(sql)
  return advise(
    s,
    { ...COST, ...cost },
    { resolve: (b, i) => tables[s.blocks[b]?.tables[i]?.name ?? ''] },
  )
}
/** The key list of every proposed index, by table. */
const keysOf = (a: Awaited<ReturnType<typeof adviceFor>>) =>
  a.proposals.flatMap((p) => {
    const m = /ON "public"\."(\w+)" \((.*)\);$/.exec(p.sql ?? '')
    return m === null ? [] : [`${m[1]}: ${(m[2] ?? '').replaceAll('"', '')}`]
  })
const codes = (a: Awaited<ReturnType<typeof adviceFor>>) => a.notes.map((n) => n.code)

describe('the shape of a statement', () => {
  it('reads each arm of a UNION, each subquery and each WITH query on its own', async () => {
    const s = await shape(
      'WITH w AS (SELECT * FROM t WHERE a = $1) SELECT * FROM w WHERE b = $2 UNION SELECT * FROM u WHERE c IN (SELECT id FROM t WHERE b > $3)',
    )
    expect(
      s.blocks
        .map((b) => `${b.tables.map((t) => t.name)}:${b.conditions.map((c) => c.column + c.kind)}`)
        .sort(),
    ).toEqual(['t:aequal', 't:brange', 'u:'])
  })

  it('takes a WITH name for no table, and a column of the enclosing query for one value', async () => {
    const s = await shape('SELECT * FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.a = t.id)')
    const inner = s.blocks.find((b) => b.tables[0]?.name === 'u')
    expect(inner?.conditions).toEqual([{ table: 0, column: 'a', kind: 'equal', casts: [] }])
  })

  it('never takes a negated or one-sided condition for one that holds', async () => {
    const [not, or, unequal] = await Promise.all([
      shape('SELECT * FROM t WHERE NOT (a = $1)'),
      shape('SELECT * FROM t WHERE a = $1 OR b = $2'),
      shape('SELECT * FROM t WHERE a <> $1 AND b NOT IN ($2, $3) AND email NOT LIKE $4'),
    ])
    for (const s of [not, or, unequal]) {
      expect(s.blocks[0]?.conditions).toEqual([])
      expect(s.blocks[0]?.patterns).toEqual([])
      expect(s.blocks[0]?.filtered).toBe(true)
    }
    expect([not, or, unequal].map((s) => s.blocks[0]?.or)).toEqual([false, true, false])
  })

  it('gives up on a statement with too many parts', async () => {
    const parsed = await parse(
      17,
      Array.from({ length: MAX_BLOCKS + 1 }, () => 'SELECT * FROM t').join(' UNION ALL '),
    )
    expect(parsed.ok && parsed.statements[0] && shapeOf(parsed.statements[0])).toBeUndefined()
  })
})

describe('the proposed index', () => {
  it('puts equality first, then the sort of a limited query or one range', async () => {
    expect(keysOf(await adviceFor('SELECT * FROM t WHERE b > $1 AND a = $2'))).toEqual(['t: a, b'])
    expect(
      keysOf(await adviceFor('SELECT * FROM t WHERE a = $1 AND b > $2 ORDER BY c DESC LIMIT $3')),
    ).toEqual(['t: a, c DESC'])
    expect(
      keysOf(
        await adviceFor('SELECT * FROM t WHERE a = $1 ORDER BY c DESC NULLS LAST, b LIMIT $2'),
      ),
    ).toEqual(['t: a, c DESC NULLS LAST, b'])
    // Several values for one column give no order; without a LIMIT every row is read anyway.
    expect(
      keysOf(await adviceFor('SELECT * FROM t WHERE a = ANY($1) ORDER BY b LIMIT $2')),
    ).toEqual(['t: a'])
    expect(keysOf(await adviceFor('SELECT * FROM t WHERE a = $1 ORDER BY b'))).toEqual(['t: a'])
  })

  it('looks at both sides of a join and says that it is less certain', async () => {
    for (const on of ['ON t.id = u.a', 'ON u.a = t.id']) {
      const a = await adviceFor(`SELECT * FROM t JOIN u ${on} WHERE t.b = $1`)
      expect(keysOf(a).sort(), on).toEqual(['t: b', 'u: a'])
      expect(a.proposals.map((p) => p.confidence)).toEqual(['possible', 'possible'])
    }
    expect(keysOf(await adviceFor('SELECT * FROM t JOIN u USING (a)')).sort()).toEqual([
      't: a',
      'u: a',
    ])
  })

  it('places an unqualified column only when one table has it', async () => {
    const own = table('u', { columns: new Map([['only_u', column('only_u')]]) })
    expect(
      keysOf(
        await adviceFor('SELECT * FROM t, u WHERE only_u = $1 AND a = $2', {
          t: table('t'),
          u: own,
        }),
      ).sort(),
    ).toEqual(['t: a', 'u: only_u'])
    expect(keysOf(await adviceFor('SELECT * FROM t, u WHERE a = $1'))).toEqual([])
  })

  it('proposes nothing for a type without an order, a boolean alone or an unknown column', async () => {
    for (const where of ['doc = $1', 'flag = $1', 'gone = $1']) {
      const a = await adviceFor(`SELECT * FROM t WHERE ${where}`)
      expect(a.proposals, where).toEqual([])
      expect(codes(a), where).toEqual(['no_usable_condition'])
    }
  })

  it.each([
    ['ORDER BY b', index(['a', 'b']), true],
    // An index can be read backward, but only as a whole.
    ['ORDER BY b DESC', index(['a', 'b']), true],
    ['ORDER BY b, c DESC', index(['a', 'b', 'c']), false],
    // `c` can be null: descending means nulls first, which backward gives, NULLS LAST does not.
    ['ORDER BY c DESC', index(['a', 'c']), true],
    ['ORDER BY c DESC NULLS LAST', index(['a', 'c']), false],
    ['ORDER BY b DESC NULLS LAST', index(['a', 'b']), true],
    ['ORDER BY b', index(['a']), false],
    ['ORDER BY b', index(['b', 'a']), false],
    ['ORDER BY b', index(['a', 'b'], { valid: false }), false],
    ['ORDER BY b', index(['a', 'b'], { method: 'gin' }), false],
    ['ORDER BY b', index(['a'], { unique: true }), true],
  ] as const)('a = $1 %s beside an index %#: fits already is %s', async (sort, existing, fits) => {
    const a = await adviceFor(`SELECT * FROM t WHERE a = $1 ${sort} LIMIT $2`, {
      t: table('t', { indexes: [existing] }),
    })
    expect(codes(a).includes('index_exists')).toBe(fits)
    expect(a.proposals.length).toBe(fits ? 0 : 1)
  })

  it('recognizes an index behind more equality columns than a proposal has', async () => {
    const all = 'SELECT * FROM t WHERE a = $1 AND b = $2 AND c = $3 AND id = $4'
    for (const existing of [
      index(['id', 'c', 'b', 'a'], { unique: true }),
      index(['c', 'a', 'id', 'b']),
      index(['b', 'c', 'a']),
    ]) {
      const a = await adviceFor(all, { t: table('t', { indexes: [existing] }) })
      expect(codes(a), existing.name).toEqual(['index_exists'])
      expect(a.proposals).toEqual([])
    }
    expect(keysOf(await adviceFor(all, { t: table('t', { indexes: [] }) }))).toEqual(['t: a, b, c'])
  })

  it('leaves a table alone that the join reaches by its key', async () => {
    const a = await adviceFor('SELECT * FROM t JOIN u ON u.id = t.a WHERE t.id = $1 AND u.b = $2')
    expect(a.proposals).toEqual([])
    expect(codes(a)).toEqual(['index_exists', 'index_exists'])
    // Reached by a column without an index, that column belongs into the key.
    expect(
      keysOf(await adviceFor('SELECT * FROM t JOIN u ON u.a = t.id WHERE t.id = $1 AND u.b = $2')),
    ).toEqual(['u: b, a'])
    expect(
      keysOf(
        await adviceFor('SELECT * FROM t JOIN u ON u.a = t.id WHERE t.id = $1 AND u.flag = $2'),
      ),
    ).toEqual(['u: a'])
  })

  it('takes no condition of an outer join for one on the side it keeps', async () => {
    expect(
      keysOf(await adviceFor('SELECT * FROM t LEFT JOIN u ON u.id = t.a AND t.b = $1')),
    ).toEqual([])
    expect(
      keysOf(await adviceFor('SELECT * FROM t RIGHT JOIN u ON u.id = t.id AND u.b = $1')),
    ).toEqual([])
    expect(
      keysOf(await adviceFor('SELECT * FROM t FULL JOIN u ON u.a = t.b AND t.b = $1')),
    ).toEqual([])
    expect(
      keysOf(await adviceFor('SELECT * FROM t LEFT JOIN u ON u.a = t.id AND u.b = $1')),
    ).toEqual(['u: b'])
    // What WHERE says holds for every row, whatever the join.
    expect(
      keysOf(await adviceFor('SELECT * FROM t LEFT JOIN u ON u.id = t.a WHERE t.b = $1')),
    ).toEqual(['t: b'])
  })

  it('reads ORDER BY of an output name as that output, not as the column', async () => {
    const sort = async (sql: string) => (await shape(sql)).blocks[0]
    expect(await sort('SELECT id, a % 7 AS a FROM t ORDER BY a LIMIT $1')).toMatchObject({
      sort: [],
      sortUnreadable: true,
    })
    expect(await sort('SELECT b AS a FROM t ORDER BY a LIMIT $1')).toMatchObject({
      sort: [{ column: 'b' }],
    })
    expect(await sort('SELECT id FROM t ORDER BY a LIMIT $1')).toMatchObject({
      sort: [{ column: 'a' }],
    })
  })

  it('is less certain when the rows returned prove nothing', async () => {
    const confidence = async (sql: string) => (await adviceFor(sql)).proposals[0]?.confidence
    expect(await confidence('SELECT * FROM t WHERE a = $1')).toBe('likely')
    expect(await confidence('SELECT * FROM t WHERE a = $1 ORDER BY b LIMIT $2')).toBe('likely')
    expect(await confidence('SELECT sum(b) FROM t WHERE a = $1')).toBe('possible')
    expect(await confidence('SELECT * FROM t WHERE a = $1 LIMIT $2')).toBe('possible')
    expect(await confidence('SELECT * FROM t WHERE a = $1 AND c > $2 ORDER BY b LIMIT $3')).toBe(
      'possible',
    )
    // An aggregate of a subquery does not make the outer query one.
    expect(
      keysOf(await adviceFor('SELECT id, (SELECT count(*) FROM u) FROM t ORDER BY b LIMIT $1')),
    ).toEqual(['t: b'])
  })

  it('points at a partial index instead of proposing the same key again', async () => {
    const a = await adviceFor('SELECT * FROM t WHERE c IS NULL ORDER BY b DESC LIMIT $1', {
      t: table('t', { indexes: [index(['b'], { partial: true })] }),
    })
    expect(a.proposals).toEqual([])
    expect(codes(a)).toEqual(['partial_index'])
  })

  it('counts an index for a sort or a range only in the order of the type', async () => {
    const other = { t: table('t', { indexes: [index(['email'], { plainOrder: [false] })] }) }
    for (const [sql, fits] of [
      ['SELECT * FROM t ORDER BY email LIMIT $1', false],
      ['SELECT * FROM t WHERE email > $1', false],
      ['SELECT * FROM t WHERE email = $1', true],
    ] as const) {
      expect(codes(await adviceFor(sql, other)).includes('index_exists'), sql).toBe(fits)
    }
  })

  it('looks for the expression behind the columns compared with one value', async () => {
    const sql = 'SELECT * FROM t WHERE a = $1 AND lower(email) = $2'
    const own = index(['a', null], { unique: true, expressions: ['lower(email)'] })
    const served = await adviceFor(sql, { t: table('t', { indexes: [own] }) })
    expect([served.proposals, codes(served)]).toEqual([[], ['index_exists']])
    expect(keysOf(await adviceFor(sql))).toEqual(['t: a, lower(email)'])
    const byKey = await adviceFor('SELECT * FROM t WHERE id = $1 AND lower(email) = $2')
    expect([byKey.proposals, codes(byKey)]).toEqual([[], ['index_exists']])
    // A function of somebody's own schema is not the built-in one.
    const custom = await adviceFor('SELECT * FROM t WHERE app.lower(email) = $1')
    expect(custom.proposals.map((p) => [p.rule, p.sql])).toEqual([['function_on_column', null]])
  })

  it('does not propose what a text search or expression index may do already', async () => {
    const like = await adviceFor('SELECT * FROM t WHERE email ILIKE $1', {
      t: table('t', { indexes: [index(['email'], { method: 'gin' })] }),
    })
    const day = await adviceFor("SELECT * FROM t WHERE date_trunc('day', a) = $1", {
      t: table('t', { indexes: [index([null], { expressions: ["date_trunc('day'::text, a)"] })] }),
    })
    for (const a of [like, day]) {
      expect(a.proposals).toEqual([])
      expect(codes(a)).toContain('index_exists')
    }
  })

  it('asks once for an index two parts of the statement want', async () => {
    const a = await adviceFor(
      'SELECT * FROM t WHERE a = $1 UNION ALL SELECT * FROM t WHERE a = $2 UNION ALL SELECT * FROM t WHERE b = $3',
    )
    expect(keysOf(a)).toEqual(['t: a', 't: b'])
  })

  it('finds an index on the same expression however PostgreSQL prints it', async () => {
    const sql = 'SELECT * FROM t WHERE lower(email) = $1'
    expect(keysOf(await adviceFor(sql))).toEqual(['t: lower(email)'])
    for (const printed of ['lower(email)', 'lower((email)::text)', 'lower("email")']) {
      const a = await adviceFor(sql, {
        t: table('t', { indexes: [index([null], { expressions: [printed] })] }),
      })
      expect(codes(a), printed).toEqual(['index_exists'])
      expect(a.proposals).toEqual([])
    }
  })

  it('keeps the join out of the way of a condition of its own', async () => {
    // Where the join starts is not known: the condition gets its index, as a possibility.
    const own = await adviceFor('SELECT * FROM t JOIN u ON u.id = t.a WHERE u.b = $1 AND t.c = $2')
    expect(own.proposals.map((p) => p.confidence)).toEqual(['possible', 'possible'])
    expect(keysOf(own).sort()).toEqual(['t: c, a', 'u: b'])
    // A boolean on the other side narrows nothing, so the join does not start there.
    const flag = await adviceFor(
      'SELECT * FROM t JOIN u ON u.id = t.a WHERE u.b = $1 AND t.flag = $2',
    )
    expect(keysOf(flag)).toContain('u: b')
    const lower = await adviceFor('SELECT * FROM t JOIN u ON u.id = t.a WHERE lower(t.email) = $1')
    expect(keysOf(lower)).toContain('t: lower(email)')
  })

  it('names an output column as PostgreSQL does', async () => {
    for (const target of ['a::text', 'a::text COLLATE "C"', 'CASE WHEN b = 1 THEN 2 ELSE a END']) {
      const s = await shape(`SELECT id, ${target} FROM t ORDER BY a LIMIT $1`)
      expect(s.blocks[0]?.sortUnreadable, target).toBe(true)
    }
    const other = await shape('SELECT id, a + 1 FROM t ORDER BY a LIMIT $1')
    expect(other.blocks[0]?.sort).toMatchObject([{ column: 'a' }])
  })

  it('is not certain beside a condition it cannot read, or in a part of a statement', async () => {
    for (const sql of [
      'SELECT * FROM t WHERE email LIKE $1 ORDER BY b LIMIT $2',
      'SELECT * FROM t WHERE (a = $1 OR c = $2) ORDER BY b LIMIT $3',
      "SELECT * FROM t WHERE doc->>'x' = $1 ORDER BY b LIMIT $2",
      'SELECT * FROM t WHERE c IS NULL ORDER BY b LIMIT $1',
      'WITH x AS (SELECT * FROM t WHERE a = $1) SELECT count(*) FROM x',
      'SELECT * FROM t WHERE a = $1 UNION ALL SELECT * FROM t WHERE b = $2',
      'SELECT stddev(b) FROM t WHERE a = $1',
      'SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY b) FROM t WHERE a = $1',
    ]) {
      const a = await adviceFor(sql)
      const indexes = a.proposals.filter((p) => p.rule === 'missing_index')
      expect(indexes.length, sql).toBeGreaterThan(0)
      expect(new Set(indexes.map((p) => p.confidence)), sql).toEqual(new Set(['possible']))
    }
  })

  it('leaves out an index that another proposal covers', async () => {
    for (const [sql, keys] of [
      ['SELECT * FROM t WHERE a = $1 UNION SELECT * FROM t WHERE a = $1 AND b > $2', ['t: a, b']],
      [
        'SELECT * FROM t WHERE a = $1 AND b = $2 UNION SELECT * FROM t WHERE b = $3 AND a = $4',
        ['t: a, b'],
      ],
      [
        'WITH n AS (SELECT * FROM t ORDER BY b LIMIT $1) SELECT * FROM t ORDER BY b DESC LIMIT $2',
        // One index gives both orders: `b` has no nulls, so backward is the exact opposite.
        ['t: b DESC'],
      ],
    ] as const) {
      expect(keysOf(await adviceFor(sql)), sql).toEqual(keys)
    }
  })

  it('sees partial, related and partitioned indexes of an expression', async () => {
    const sql = 'SELECT * FROM t WHERE lower(email) = $1'
    const lower = (over: Partial<IndexFact>) =>
      index([null], { expressions: ['lower(email)'], ...over })
    for (const [over, kind, code] of [
      [{ partial: true }, 'table', 'partial_index'],
      [{ method: 'hash' }, 'table', 'index_exists'],
      [{}, 'partitioned', 'index_exists'],
    ] as const) {
      const a = await adviceFor(sql, { t: table('t', { kind, indexes: [lower(over)] }) })
      expect([a.proposals, codes(a)], code).toEqual([[], [code]])
    }
    const most = await adviceFor(sql, undefined, { rows: 50_000_000 })
    expect(codes(most)).toEqual(['reads_most_rows'])
    // An index on the second column is a start already.
    const related = await adviceFor('SELECT * FROM t WHERE a = $1 AND b = $2', {
      t: table('t', { indexes: [index(['b'])] }),
    })
    expect(related.proposals[0]).toMatchObject({
      confidence: 'possible',
      evidence: { relatedIndex: 'b_key' },
    })
  })

  it('reads a cast between text types as the column itself', async () => {
    const a = await adviceFor('SELECT * FROM t WHERE email::text = $1', {
      t: table('t', { indexes: [index(['email'])] }),
    })
    expect([a.proposals, codes(a)]).toEqual([[], ['index_exists']])
    const cut = await adviceFor('SELECT * FROM t WHERE email::varchar(3) = $1')
    expect(cut.proposals.map((p) => p.rule)).toEqual(['function_on_column'])
    const key = await adviceFor('SELECT * FROM t WHERE id = $1 AND email LIKE $2')
    expect([key.proposals, codes(key)]).toEqual([[], ['index_exists']])
  })

  it('proposes nothing where the value makes PostgreSQL convert the column', async () => {
    for (const where of [
      'a = $1::numeric',
      'a > $1::float8',
      'email = $1 COLLATE "C"',
      'lower(email) = $1::citext',
      'a = ANY($1::numeric[])',
    ]) {
      const a = await adviceFor(`SELECT * FROM t WHERE ${where}`)
      expect(a.proposals, where).toEqual([])
      expect(codes(a), where).toContain('value_converted')
    }
    for (const [where, keys] of [
      ['a = $1::int4', 't: a'],
      ['a = ANY($1::int8[])', 't: a'],
      ['email = $1::varchar', 't: email'],
      ['a::int8 = $1', 't: a'],
    ] as const) {
      const a = await adviceFor(`SELECT * FROM t WHERE ${where}`)
      expect([keysOf(a), a.proposals[0]?.confidence], where).toEqual([[keys], 'likely'])
    }
    const array = await adviceFor('SELECT * FROM t WHERE email::text[] = $1')
    expect(array.proposals.map((p) => p.rule)).toEqual(['function_on_column'])
  })

  it('is not certain when a function may give each row another value', async () => {
    const confidence = async (value: string) =>
      (await adviceFor(`SELECT * FROM t WHERE a = ${value}`)).proposals[0]?.confidence
    expect(await confidence('current_tenant()')).toBe('possible')
    expect(await confidence('app.now()')).toBe('possible')
    expect(await confidence('now()')).toBe('likely')
  })

  it('gives two different keys two different names', async () => {
    const names = await Promise.all(
      [
        'SELECT * FROM t WHERE a = $1 AND c > $2',
        'SELECT * FROM t WHERE a = $1 ORDER BY c DESC LIMIT $2',
        'SELECT * FROM t WHERE a = $1 ORDER BY c DESC NULLS LAST LIMIT $2',
      ].map(
        async (sql) =>
          /EXISTS "([^"]+)"/.exec(String((await adviceFor(sql)).proposals[0]?.sql))?.[1],
      ),
    )
    expect(new Set(names).size).toBe(3)
    expect(names.map((n) => n?.replace(/_[0-9a-f]{8}_idx$/, ''))).toEqual([
      't_a_c',
      't_a_c_desc',
      't_a_c_desc_nulls_last',
    ])
    // Words joined with `_` say the same for different indexes.
    for (const [one, other] of [
      [indexName(table('user_account'), ['ref']), indexName(table('user'), ['account_ref'])],
      [indexName(table('t'), ['email_lower']), indexName(table('t'), ['email', 'lower'])],
      [indexName(table('t'), ['a b']), indexName(table('t'), ['a_b'])],
      [indexName(table('t'.repeat(60)), ['a']), indexName(table('t'.repeat(60)), ['b'])],
    ]) {
      expect(one).not.toBe(other)
    }
  })

  it('names the index within 63 bytes and beside the names in use', () => {
    const name = indexName(table('t'), ['a'])
    expect(name).toMatch(/^t_a_[0-9a-f]{8}_idx$/)
    expect(indexName(table('t', { taken: new Set([name]) }), ['a'])).toBe(`${name}2`)
    expect(indexName(table('x'.repeat(63)), ['a'])).toMatch(/^x{50}_[0-9a-f]{8}_idx$/)
    expect(indexName(table('Größe;--'), ['a "b"'])).toMatch(/^[a-z0-9_]+_idx$/)
    expect(estimatedIndexBytes(table('t', { rows: 0, liveRows: 0 }), ['a'])).toBe(16_384)
  })
})

describe('when there is nothing or something else to propose', () => {
  it('says why for little time, few pages, small tables and most of the rows', async () => {
    const sql = 'SELECT * FROM t WHERE a = $1'
    const small = { t: table('t', { pages: 10 }) }
    for (const [tables, cost, code] of [
      [undefined, { totalTimeMs: 59_000 }, 'little_time'],
      [undefined, { blocks: 5000 }, 'reads_little'],
      [undefined, { rows: 20_000_000, calls: 1000 }, 'reads_most_rows'],
      [small, {}, 'small_table'],
    ] as const) {
      const a = await adviceFor(sql, tables, cost)
      expect(codes(a), code).toContain(code)
      expect(
        a.proposals.filter((p) => p.sql !== null),
        code,
      ).toEqual([])
    }
  })

  it('lets a table be cleaned up sooner, unless somebody chose a value already', async () => {
    const dead = { deadRows: 50_000, changedSinceAnalyze: 50_000 }
    const sql = 'SELECT * FROM t WHERE id = $1'
    const a = await adviceFor(sql, { t: table('t', dead) })
    expect(a.proposals.map((p) => [p.rule, p.sql, p.rollbackSql])).toEqual([
      [
        'stale_statistics',
        'ALTER TABLE "public"."t" SET (autovacuum_analyze_scale_factor = 0.02);',
        'ALTER TABLE "public"."t" RESET (autovacuum_analyze_scale_factor);',
      ],
      [
        'dead_rows',
        'ALTER TABLE "public"."t" SET (autovacuum_vacuum_scale_factor = 0.02);',
        'ALTER TABLE "public"."t" RESET (autovacuum_vacuum_scale_factor);',
      ],
    ])
    const chosen = await adviceFor(sql, {
      t: table('t', {
        ...dead,
        autovacuum: { ...AUTOVACUUM, vacuumScale: { value: 0.01, ofTable: false } },
      }),
    })
    expect(chosen.proposals.find((p) => p.rule === 'dead_rows')?.sql).toBeNull()
    const off = await adviceFor(sql, {
      t: table('t', { ...dead, autovacuum: { ...AUTOVACUUM, on: false } }),
    })
    expect(off.proposals.map((p) => p.sql)).toEqual([null, null])
    expect(off.proposals[0]?.remediation).toContain('switched off')
    // A few pages a call pass over no dead rows worth a change.
    expect((await adviceFor(sql, { t: table('t', dead) }, { blocks: 4000 })).proposals).toEqual([])
  })

  it('leaves to the application what no index can do', async () => {
    const a = await adviceFor(
      'SELECT * FROM t WHERE created::date = $1 AND email LIKE $2 ORDER BY b LIMIT $3 OFFSET $4',
      {
        t: table('t', {
          columns: new Map([
            ...table('t').columns,
            ['created', column('created', 'timestamp with time zone')],
          ]),
        }),
      },
      { rows: 6_000_000 },
    )
    const rules = a.proposals.map((p) => p.rule)
    for (const rule of ['function_on_column', 'pattern_search', 'large_offset', 'many_rows']) {
      expect(rules).toContain(rule)
    }
    for (const p of a.proposals.filter((x) => x.rule !== 'missing_index')) {
      expect([p.sql, p.rollbackSql]).toEqual([null, null])
    }
    const fast = await adviceFor('SELECT * FROM t WHERE id = $1', undefined, {
      calls: 1_000_000,
      totalTimeMs: 200_000,
      rows: 1_000_000,
      blocks: 4_000_000,
    })
    expect(fast.proposals.map((p) => p.rule)).toEqual(['many_calls'])
  })
})
