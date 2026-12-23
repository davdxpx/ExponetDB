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
  expressions: [],
  ...over,
})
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
    options: new Set(),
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
    expect(inner?.conditions).toEqual([{ table: 0, column: 'a', kind: 'equal' }])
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
    ['ORDER BY b', index(['a', 'b'], { partial: true }), false],
    ['ORDER BY b', index(['a', 'b'], { method: 'gin' }), false],
    ['ORDER BY b', index(['a'], { unique: true }), true],
  ] as const)('a = $1 %s beside an index %#: fits already is %s', async (sort, existing, fits) => {
    const a = await adviceFor(`SELECT * FROM t WHERE a = $1 ${sort} LIMIT $2`, {
      t: table('t', { indexes: [existing] }),
    })
    expect(codes(a).includes('index_exists')).toBe(fits)
    expect(a.proposals.length).toBe(fits ? 0 : 1)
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

  it('names the index within 63 bytes and beside the names in use', () => {
    const long = table('x'.repeat(63), { taken: new Set([`${'x'.repeat(59)}_idx`]) })
    expect(indexName(long, ['a'])).toBe(`${'x'.repeat(58)}_idx2`)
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
      t: table('t', { ...dead, options: new Set(['autovacuum_vacuum_scale_factor']) }),
    })
    expect(chosen.proposals.find((p) => p.rule === 'dead_rows')?.sql).toBeNull()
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
