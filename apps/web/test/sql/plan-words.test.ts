import { describe, expect, it } from 'vitest'
import { costWeight, planWords } from '../../src/features/sql/plan-words.ts'

type Node = Record<string, unknown>
const node = (type: string, more: Node = {}, ...plans: Node[]): Node => ({
  'Node Type': type,
  'Total Cost': 50,
  'Plan Rows': 10,
  ...more,
  ...(plans.length === 0 ? {} : { Plans: plans }),
})
const words = (root: Node) => planWords([{ Plan: root }])
/** A LIMIT that is reached before its input ends. */
const limit = (child: Node) => node('Limit', { 'Plan Rows': 5, 'Total Cost': 5 }, child)
const how = (root: Node) => words(root)?.reads.map((read) => read.how)
const seq = (name = 'orders', more: Node = {}) =>
  node('Seq Scan', { 'Relation Name': name, Schema: 'public', ...more })

describe('planWords', () => {
  it('weighs the work by the total cost', () => {
    expect([0, 999, 1_000, 99_999, 100_000].map(costWeight)).toEqual([
      'light',
      'light',
      'noticeable',
      'noticeable',
      'heavy',
    ])
  })

  it('tells a whole read from one a LIMIT ends early', () => {
    expect(how(seq())).toEqual(['every'])
    expect(how(limit(seq()))).toEqual(['start'])
    expect(how(limit(node('Gather', {}, seq())))).toEqual(['start'])
    expect(how(limit(node('Sort', {}, seq())))).toEqual(['every'])
    expect(how(limit(node('Aggregate', { Strategy: 'Hashed' }, seq())))).toEqual(['every'])
    expect(how(limit(node('Aggregate', { Strategy: 'Sorted' }, seq())))).toEqual(['start'])
  })

  it('reads the inner side of a join and a subplan in full', () => {
    expect(how(limit(node('Nested Loop', {}, seq('a'), seq('b'))))).toEqual(['start', 'every'])
    expect(how(limit(seq('a', { Plans: [seq('b', { 'Subplan Name': 'SubPlan 1' })] })))).toEqual([
      'start',
      'other',
    ])
    const outerFirst = node('Nested Loop', {}, seq('x', { 'Subplan Name': 'InitPlan 1' }), seq('a'))
    expect(how(limit(outerFirst))).toEqual(['other', 'start'])
    expect(how(node('Nested Loop', { 'Join Type': 'Semi' }, seq('a'), seq('b')))).toEqual([
      'every',
      'other',
    ])
  })

  it('says every row when fewer rows are expected than the LIMIT asks for', () => {
    const few = { 'Plan Rows': 1 }
    expect(how(node('Limit', few, seq('orders', few)))).toEqual(['every'])
    // OFFSET 199950 LIMIT 101 of 200,000 rows: the LIMIT costs as much as the whole table.
    const last = { 'Plan Rows': 50, 'Total Cost': 4_273 }
    expect(how(node('Limit', last, seq('orders', { ...last, 'Plan Rows': 200_000 })))).toEqual([
      'every',
    ])
    // Under an outer LIMIT that is reached, the inner one that is not still ends early.
    expect(how(limit(node('Limit', {}, seq())))).toEqual(['start'])
  })

  it('does not claim how far a merge join reads', () => {
    const join = (a: Node, b: Node) => node('Merge Join', {}, a, b)
    expect(how(join(seq('a'), node('Sort', {}, seq('b'))))).toEqual(['other', 'every'])
  })

  it('does not claim how far a window reads', () => {
    expect(how(limit(node('WindowAgg', {}, seq())))).toEqual(['other'])
    expect(how(node('WindowAgg', {}, seq()))).toEqual(['every'])
  })

  it('names the index, and tells a condition on it from a walk along it', () => {
    const scan = (more: Node) =>
      node('Index Scan', { 'Relation Name': 'orders', 'Index Name': 'orders_pk', ...more })
    expect(how(scan({ 'Index Cond': '(id = ?)' }))).toEqual(['index'])
    expect(how(scan({ 'Index Cond': '(id = ?)', Filter: '(a = ?)' }))).toEqual(['index_checked'])
    expect(how(scan({}))).toEqual(['every_order'])
    expect(how(limit(scan({})))).toEqual(['order'])
    const bitmap = node(
      'Bitmap Heap Scan',
      { 'Relation Name': 'orders' },
      node('BitmapOr', {}, node('Bitmap Index Scan', { 'Index Name': 'a' }), {
        ...node('Bitmap Index Scan', { 'Index Name': 'b' }),
      }),
    )
    expect(words(bitmap)?.reads).toEqual([{ table: 'orders', how: 'index', indexes: ['a', 'b'] }])
  })

  it('names a table once for each way it is read, and says when rows are sorted', () => {
    const plan = words(node('Sort', {}, node('Append', {}, seq(), seq())))
    expect(plan?.reads).toHaveLength(1)
    expect(plan?.sorts).toBe(true)
  })

  it('gives the matching rows under a LIMIT', () => {
    const plan = words(node('Limit', { 'Plan Rows': 101 }, seq('orders', { 'Plan Rows': 9_000 })))
    expect(plan).toMatchObject({ rows: 101, matching: 9_000 })
    const cte = seq('c', { 'Plan Rows': 7, 'Subplan Name': 'CTE c' })
    expect(
      words(node('Limit', { 'Plan Rows': 101 }, cte, seq('orders', { 'Plan Rows': 9_000 }))),
    ).toMatchObject({ matching: 9_000 })
    expect(words(seq())).toMatchObject({ rows: 10, matching: null })
  })

  it('says nothing about a plan it cannot read', () => {
    expect(planWords(null)).toBeUndefined()
    expect(planWords([{ Plan: { 'Node Type': 'Seq Scan' } }])).toBeUndefined()
  })
})
