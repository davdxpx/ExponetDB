import { analyzeMigrationSql } from '@exponetdb/postgres/parser'
import { beforeAll, describe, expect, it } from 'vitest'
import type { BundleInput } from '../src/format/index.ts'
import { type LintFinding, lintBundles, prepareLint } from '../src/lint/index.ts'

/** The form of a data change in pieces (ADR-0049 §1, §2), without a database. */
beforeAll(async () => {
  for (const major of [16, 17, 18] as const) await prepareLint(major)
})

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)
const COMPARES =
  'SELECT count(*) = 0 AS ok FROM public.orders WHERE cents IS DISTINCT FROM round(total * 100);\n'

function findings(
  up: string,
  {
    verify = COMPARES as string | null,
    declared = 'data_rewrite',
    transactional = false,
    down = '',
  } = {},
): LintFinding[] {
  const files: [string, string][] = [
    [
      'migration.yaml',
      [
        'schema: exponetdb.migration/v1',
        'id: 01JB2Z6G8M4Q7R9T1V3W5X0001',
        'name: fill-cents',
        'description: "Fills the new column of the orders."',
        'dependsOn: []',
        `execution: { transactional: ${transactional}, searchPath: [public] }`,
        `compatibility: { declared: ${declared}, notes: reviewed }`,
        `verification: { expectations: auto, runtimeChecks: ${verify === null ? 'none' : 'verify.sql'} }`,
        ...(down === '' ? [] : ['rollback: { script: down.sql, safety: lossy, notes: reviewed }']),
        '',
      ].join('\n'),
    ],
    ['up.sql', up],
    ...(verify === null ? [] : ([['verify.sql', verify]] as [string, string][])),
    ...(down === '' ? [] : ([['down.sql', down]] as [string, string][])),
  ]
  const bundle: BundleInput = {
    directory: '01JB2Z6G8M4Q7R9T1V3W5X0001_fill-cents',
    files: new Map(files.map(([name, text]) => [name, utf8(text)])) as BundleInput['files'],
    projectDefaults: {
      role: 'owner',
      lockTimeout: '5s',
      statementTimeout: '15m',
      searchPath: ['public'],
    },
  }
  const reports = ([16, 17, 18] as const).map((major) =>
    lintBundles([bundle], { major, project: null, tier: 'nonprod' }),
  )
  const all = reports.map((r) => r.bundles[0]?.findings ?? [])
  // Every major reads the form alike.
  expect(all[0]).toEqual(all[1])
  expect(all[2]).toEqual(all[1])
  return [...(all[1] ?? [])]
}
const refusals = (found: LintFinding[]) =>
  found.filter((f) => f.rule === 'pieces_refused').map((f) => f.message)
const blocking = (found: LintFinding[]) => [
  ...new Set(found.filter((f) => f.blocking).map((f) => f.rule)),
]

const prepare = (statement: string, types = 'bigint, bigint') =>
  `PREPARE exponetdb_pieces (${types}) AS ${statement};\n`
const RANGE = 'id > $1 AND id <= $2'
const GOOD = `UPDATE public.orders SET cents = round(total * 100) WHERE ${RANGE} AND cents IS NULL AND total IS NOT NULL`

describe('a data change in pieces', () => {
  it('is accepted in its form, tells what it means, and cannot be run yet', () => {
    const found = findings(prepare(GOOD))
    expect(refusals(found)).toEqual([])
    expect(blocking(found)).toEqual(['pieces_not_built'])
    const told = found.filter((f) => f.rule === 'pieces_effect').map((f) => f.message)
    expect(told.join('\n')).toMatch(/looked at when the migration is planned/)
    expect(told.join('\n')).toMatch(/old and in the new form side by side/)
    expect(told.join('\n')).toMatch(/no other migration of this database starts/)
    expect(told.join('\n')).toMatch(/every insert and every update has to keep "cents" right/)
    expect(found.map((f) => f.rule)).not.toContain('pieces_overwrite')
    expect(found.map((f) => f.rule)).not.toContain('pieces_check_weak')
    expect(found.map((f) => f.rule)).not.toContain('needless_nontransactional')
  })

  it.each([
    [
      'an alias',
      `UPDATE orders AS o SET cents = 1 WHERE o.id > $1 AND o.id <= $2 AND o.cents IS NULL`,
    ],
    [
      'the full name',
      `UPDATE public.orders SET cents = 1 WHERE public.orders.id > $1 AND orders.id <= $2 AND cents IS NULL`,
    ],
    [
      'brackets',
      `UPDATE orders SET cents = 1 WHERE (id > $1 AND (id <= $2)) AND (cents IS NULL AND total > 0)`,
    ],
    [
      'a constant',
      `UPDATE orders SET state = 'new' WHERE ${RANGE} AND state IS DISTINCT FROM 'new'`,
    ],
    [
      'a cast',
      `UPDATE orders SET state = 'new'::text WHERE ${RANGE} AND state IS DISTINCT FROM 'new'::text`,
    ],
    [
      'null as the new value',
      `UPDATE orders SET note = NULL WHERE ${RANGE} AND note IS DISTINCT FROM NULL`,
    ],
    ['true', `UPDATE orders SET done = true WHERE ${RANGE} AND done IS DISTINCT FROM true`],
    [
      'another table',
      `UPDATE orders SET cents = r.cents FROM rates r WHERE orders.id > $1 AND orders.id <= $2 AND orders.cents IS NULL AND r.id = orders.rate`,
    ],
    [
      'several columns',
      `UPDATE orders SET (cents, state) = (SELECT 1, 'x') WHERE ${RANGE} AND cents IS NULL`,
    ],
  ])('is read with %s', (_, statement) => {
    expect(refusals(findings(prepare(statement)))).toEqual([])
  })

  it.each([
    [
      'no bounds',
      `UPDATE orders SET cents = 1 WHERE cents IS NULL`,
      /two bounds of a piece are missing/,
    ],
    [
      'bounds under OR',
      `UPDATE orders SET cents = 1 WHERE (${RANGE} OR vip) AND cents IS NULL`,
      /stand under OR/,
    ],
    [
      'a closed lower bound',
      `UPDATE orders SET cents = 1 WHERE id >= $1 AND id <= $2 AND cents IS NULL`,
      /not written as > \$1 and <= \$2/,
    ],
    [
      'an open upper bound',
      `UPDATE orders SET cents = 1 WHERE id > $1 AND id < $2 AND cents IS NULL`,
      /not written as > \$1/,
    ],
    [
      'swapped bounds',
      `UPDATE orders SET cents = 1 WHERE id > $2 AND id <= $1 AND cents IS NULL`,
      /not written as > \$1/,
    ],
    [
      'two columns',
      `UPDATE orders SET cents = 1 WHERE id > $1 AND no <= $2 AND cents IS NULL`,
      /do not compare the same column/,
    ],
    [
      'the key in an expression',
      `UPDATE orders SET cents = 1 WHERE id + 1 > $1 AND id <= $2 AND cents IS NULL`,
      /do not compare the same column/,
    ],
    [
      'the key of another table',
      `UPDATE orders SET cents = 1 FROM r WHERE r.id > $1 AND r.id <= $2 AND cents IS NULL`,
      /do not compare the same column/,
    ],
    [
      'a bound as a value',
      `UPDATE orders SET cents = $2 WHERE ${RANGE} AND cents IS NULL`,
      /used in another place/,
    ],
    [
      'another change in WITH',
      `WITH gone AS (DELETE FROM old RETURNING id) UPDATE orders SET cents = 1 WHERE ${RANGE} AND cents IS NULL`,
      /another data change inside/,
    ],
    [
      'RETURNING',
      `UPDATE orders SET cents = 1 WHERE ${RANGE} AND cents IS NULL RETURNING id`,
      /RETURNING/,
    ],
    [
      'a changed key',
      `UPDATE orders SET id = -id, cents = 1 WHERE ${RANGE} AND cents IS NULL`,
      /column the table is cut by/,
    ],
    ['no test', `UPDATE orders SET price = price * 100 WHERE ${RANGE}`, /changed twice/],
    [
      'a test of a column that is not set',
      `UPDATE orders SET price = price * 100 WHERE ${RANGE} AND note IS NULL`,
      /changed twice/,
    ],
    [
      'a test under OR',
      `UPDATE orders SET cents = 1 WHERE ${RANGE} AND (cents IS NULL OR vip)`,
      /changed twice/,
    ],
    [
      'another constant',
      `UPDATE orders SET state = 'b' WHERE ${RANGE} AND state IS DISTINCT FROM 'a'`,
      /changed twice/,
    ],
    [
      'a test that stays true',
      `UPDATE orders SET cents = NULL WHERE ${RANGE} AND cents IS NULL`,
      /changed twice/,
    ],
    [
      'a part of the tested column',
      `UPDATE orders SET tags[1] = 'a' WHERE ${RANGE} AND tags IS NULL`,
      /changed twice/,
    ],
    [
      'its own table in FROM',
      `UPDATE orders SET cents = 1 FROM orders o WHERE orders.id > $1 AND orders.id <= $2 AND orders.cents IS NULL AND o.id = orders.parent`,
      /reads the table it changes/,
    ],
    [
      'its own table below',
      `UPDATE orders SET cents = (SELECT max(cents) FROM orders) WHERE ${RANGE} AND cents IS NULL`,
      /reads the table it changes/,
    ],
    ['a DELETE of everything', `DELETE FROM orders WHERE ${RANGE}`, /every row would be deleted/],
    [
      'the time as a constant',
      `UPDATE orders SET at = 'now'::timestamptz WHERE ${RANGE} AND at IS DISTINCT FROM 'now'::timestamptz`,
      /changed twice/,
    ],
    [
      'a DELETE that only asks for the key',
      `DELETE FROM orders WHERE ${RANGE} AND id IS NOT NULL`,
      /every row would be deleted/,
    ],
    [
      'its own table behind a WITH of that name',
      `WITH orders AS (SELECT * FROM orders) UPDATE orders SET cents = 1 WHERE ${RANGE} AND cents IS NULL`,
      /reads the table it changes/,
    ],
    [
      'a DELETE with TRUE',
      `DELETE FROM orders WHERE ${RANGE} AND true`,
      /every row would be deleted/,
    ],
    [
      'a DELETE that reads itself',
      `DELETE FROM orders USING orders o WHERE orders.id > $1 AND orders.id <= $2 AND o.parent = orders.id`,
      /reads the table it changes/,
    ],
  ])('is refused with %s', (_, statement, why) => {
    const found = findings(prepare(statement), { declared: 'destructive' })
    expect(refusals(found).join('\n')).toMatch(why)
    expect(blocking(found)).toContain('pieces_refused')
    expect(found.some((f) => f.rule === 'pieces_not_built')).toBe(false)
  })

  it.each([
    'text, text',
    'bigint, integer',
    'bigint',
    'bigint[], bigint[]',
    'my.uuid, my.uuid',
    'date, date',
  ])('is refused with the parameters %s', (types) => {
    expect(refusals(findings(prepare(GOOD, types))).join()).toMatch(/two parameters of the type/)
  })

  it.each(['smallint, smallint', 'integer, integer', 'uuid, uuid'])('takes %s', (types) => {
    expect(refusals(findings(prepare(GOOD, types)))).toEqual([])
  })

  it('stands alone in its migration, outside a transaction, with a check', () => {
    const second = `${prepare(GOOD)}CREATE INDEX CONCURRENTLY i ON public.orders (cents);\n`
    expect(refusals(findings(second)).join()).toMatch(/only statement of its migration/)
    expect(refusals(findings(prepare(GOOD), { verify: null })).join()).toMatch(/needs a verify.sql/)
    expect(blocking(findings(prepare(GOOD), { transactional: true }))).toContain(
      'nontransactional_statement_in_transactional',
    )
  })

  it('stays forbidden under every other name and form, and in down.sql', () => {
    for (const up of [
      `PREPARE other (bigint, bigint) AS ${GOOD};\n`,
      'PREPARE exponetdb_pieces (bigint, bigint) AS SELECT $1 + $2;\n',
      'PREPARE exponetdb_pieces (bigint) AS INSERT INTO public.orders VALUES ($1);\n',
      'EXECUTE exponetdb_pieces (1, 2);\n',
    ]) {
      expect(blocking(findings(up))).toContain('forbidden_statement')
    }
    const down = findings(prepare(GOOD), { down: prepare(GOOD) })
    expect(down.find((f) => f.rule === 'forbidden_statement')).toMatchObject({ file: 'down.sql' })
    // Whoever does not ask for it, above all the executor, reads a forbidden statement.
    const plain = analyzeMigrationSql(17, prepare(GOOD))
    expect(plain.ok && plain.statements[0]?.forbidden).toMatchObject({
      reason: 'cursor_or_prepared',
    })
  })

  it('names what is lost, what a check does not see, and what else is read', () => {
    const over = findings(
      prepare(`UPDATE orders SET state = 'b', cents = 1 WHERE ${RANGE} AND cents IS NULL`),
    )
    expect(over.find((f) => f.rule === 'pieces_overwrite')?.message).toMatch(/what "state" holds/)
    const weak =
      'SELECT NOT EXISTS (SELECT FROM public.orders WHERE cents IS NULL AND total IS NOT NULL) AS ok;\n'
    const rules = (verify: string) => findings(prepare(GOOD), { verify }).map((f) => f.rule)
    expect(rules(weak)).toContain('pieces_check_weak')
    expect(rules(weak + COMPARES)).not.toContain('pieces_check_weak')
    const reads = findings(
      prepare(
        `DELETE FROM orders USING public.closed c WHERE orders.id > $1 AND orders.id <= $2 AND c.id = orders.shop`,
      ),
      { declared: 'destructive' },
    )
    const told = reads.filter((f) => f.rule === 'pieces_effect').map((f) => f.message)
    expect(told.join('\n')).toMatch(/Each piece reads "public.closed" as it is at that moment/)
    expect(told.join('\n')).toMatch(
      /deletes the rows that meet the condition when their piece runs/,
    )
  })

  it('tells a WITH query from a table, and names the time', () => {
    const found = findings(
      prepare(
        `WITH r AS (SELECT id, max(cents) AS cents FROM public.rates WHERE at < now() GROUP BY id) UPDATE orders SET cents = r.cents FROM r WHERE orders.id > $1 AND orders.id <= $2 AND orders.cents IS NULL AND r.id = orders.rate`,
      ),
    )
    expect(refusals(found)).toEqual([])
    const told = found.filter((f) => f.rule === 'pieces_effect').map((f) => f.message)
    expect(told.join('\n')).toMatch(/Each piece reads "public.rates" as/)
    expect(told.join('\n')).toMatch(/uses the current time/)
  })

  it.each([
    ['count', 'SELECT count(cents) = count(*) AS ok FROM public.orders;\n'],
    ['num_nulls', 'SELECT count(*) = 0 AS ok FROM public.orders WHERE num_nulls(cents) > 0;\n'],
  ])('sees that a check with %s only looks for nulls', (_, verify) => {
    expect(findings(prepare(GOOD), { verify }).map((f) => f.rule)).toContain('pieces_check_weak')
  })

  it('answers a statement nested too deep with a finding', () => {
    const deep = `${'('.repeat(3000)}a${' AND b)'.repeat(3000)}`
    const casts = `UPDATE orders SET cents = 1${'::int'.repeat(4000)} WHERE ${RANGE} AND cents IS NULL`
    for (const up of [
      `UPDATE orders SET cents = 1 WHERE ${RANGE} AND cents IS NULL AND ${deep}`,
      casts,
    ]) {
      for (const major of [16, 17, 18] as const) {
        const read = () => analyzeMigrationSql(major, prepare(up), { pieces: true })
        expect(read).not.toThrow()
      }
    }
  })
})
