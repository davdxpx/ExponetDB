import { describe, expect, it } from 'vitest'
import { leadingColumn, unindexedFilters } from '../../src/features/schema/filter-index.ts'
import type { RowFilter } from '../../src/features/schema/search.ts'
import type { PlanWords, TableReadHow } from '../../src/features/sql/plan-words.ts'
import { ordersObject, ref } from './browse-support.tsx'

const words = (how: TableReadHow, weight: PlanWords['weight'] = 'noticeable'): PlanWords => ({
  weight,
  totalCost: 5_000,
  rows: 101,
  matching: 900,
  reads: [{ table: 'orders', how, indexes: [] }],
  sorts: false,
})
const index = (definition: string) => ({ name: 'i', definition, unique: false, valid: true })
const byUser: RowFilter[] = [['user_id', '=', 'x']]

describe('leadingColumn', () => {
  it.each([
    ['CREATE INDEX i ON public.orders USING btree (user_id, total DESC)', 'user_id'],
    ['CREATE INDEX i ON public."a (b)" USING btree ("Odd ""name""")', 'Odd "name"'],
    ['PRIMARY KEY (id)', 'id'],
    ['CREATE INDEX i ON public.orders USING btree (lower(status))', undefined],
  ])('%s', (definition, expected) => {
    expect(leadingColumn(definition)).toBe(expected)
  })
})

describe('unindexedFilters', () => {
  it('names a filtered column that no index starts with', () => {
    expect(unindexedFilters(ordersObject(), byUser, words('start'))).toEqual(['user_id'])
    const second = ordersObject({ indexes: [index('… USING btree (total, user_id)')] })
    expect(unindexedFilters(second, byUser, words('start'))).toEqual(['user_id'])
  })

  it('is silent when an index would not help or is there already', () => {
    const none = (object = ordersObject(), filters = byUser, plan = words('start')) =>
      expect(unindexedFilters(object, filters, plan)).toEqual([])
    none(ordersObject({ indexes: [index('… USING btree (user_id)')] }))
    none(ordersObject(), [['id', '=', 'x']])
    none(ordersObject(), [['user_id', '<>', 'x']])
    none(ordersObject(), [['status', 'ILIKE', '%x%']])
    none(ordersObject(), byUser, words('index'))
    // Which conditions the index answers is not known here, so none is named.
    none(ordersObject(), byUser, words('index_checked'))
    none(ordersObject(), byUser, words('start', 'light'))
    none(ordersObject({ indexes: null }))
    none(ordersObject({ ref: ref({ name: 'orders', kind: 'view' }) }))
  })
})
