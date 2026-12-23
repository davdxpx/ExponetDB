import type { SchemaObjectRef, TargetSummary } from '@exponetdb/sdk/operations'
import { describe, expect, it } from 'vitest'
import {
  idLink,
  normalTerm,
  objectHits,
  objectScore,
  rank,
  SCHEMA_DATABASES_MAX,
  schemaPlan,
  scoreOf,
} from '../../src/features/search/match.ts'
import { splitTargetPath, type TargetRoute } from '../../src/features/target/params.ts'

const target = (path: string, state: TargetSummary['state'] = 'active'): TargetSummary =>
  ({ id: `tgt_${path}`, path, state }) as TargetSummary
const paths = (plan: ReturnType<typeof schemaPlan>) => plan.databases.map((d) => d.route.path)

describe('how well a name fits', () => {
  it('puts the exact name first, then the beginning, then a word inside, then anywhere', () => {
    const names = ['reorders', 'my_orders', 'orders_2024', 'Orders']
    expect(rank(names, (name) => scoreOf('orders', name), 9).shown).toEqual([
      'Orders',
      'orders_2024',
      'my_orders',
      'reorders',
    ])
  })

  it('needs every word, in the name or in another field', () => {
    expect(scoreOf('ada example', 'Ada', ['ada@example.test'])).toBeDefined()
    expect(scoreOf('ada other', 'Ada', ['ada@example.test'])).toBeUndefined()
    expect(scoreOf('', 'Ada')).toBeUndefined()
  })

  it('counts the matches it does not show', () => {
    expect(rank(['a1', 'a2', 'a3'], (name) => scoreOf('a', name), 2)).toEqual({
      shown: ['a1', 'a2'],
      hidden: 1,
    })
  })

  it('takes the text without outer and double spaces, and never more than the server accepts', () => {
    expect(normalTerm('  staging   orders ')).toBe('staging orders')
    expect(normalTerm('x'.repeat(500))).toHaveLength(128)
  })
})

describe('a pasted id', () => {
  const ulid = '01MAG1MH4YZRPFBG41K7NNEBRP'
  it('leads to its page', () => {
    expect(idLink(`op_${ulid}`)).toEqual({
      kind: 'operation',
      href: `/changes/operations/op_${ulid}`,
    })
    expect(idLink(`pln_${ulid}`)?.href).toBe(`/changes/plans/pln_${ulid}`)
  })
  it('is only an id as a whole', () => {
    for (const term of [`op_${ulid}/../x`, `x op_${ulid}`, 'op_1', `zzz_${ulid}`]) {
      expect(idLink(term), term).toBeUndefined()
    }
  })
})

describe('where tables are looked for', () => {
  const targets = [
    target('shop/app/production'),
    target('shop/app/staging'),
    target('crm/app/staging'),
    target('crm/app/old', 'suspended'),
  ]

  it('looks into every active database, the one a person is on first, and counts the others', () => {
    const plan = schemaPlan('orders', targets, ['crm/app/staging'])
    expect(paths(plan)).toEqual(['crm/app/staging', 'shop/app/production', 'shop/app/staging'])
    expect(plan).toMatchObject({ q: 'orders', schema: undefined, skipped: 0, inactive: 1 })
  })

  it('narrows to a database that is named beside the table', () => {
    const plan = schemaPlan('Staging shop orders', targets, [])
    expect(paths(plan)).toEqual(['shop/app/staging'])
    expect(plan).toMatchObject({ q: 'orders', inactive: 0 })
  })

  it('does not narrow when only a place is typed', () => {
    expect(schemaPlan('staging', targets, []).q).toBe('staging')
    expect(paths(schemaPlan('staging', targets, []))).toHaveLength(3)
    expect(schemaPlan('shop staging', targets, []).q).toBe('shop staging')
  })

  it('reads `schema.name` as a schema and a name', () => {
    expect(schemaPlan('Public.orders', targets, [])).toMatchObject({
      q: 'orders',
      schema: 'public',
    })
    expect(schemaPlan('public.', targets, []).q).toBeUndefined()
  })

  it('asks for nothing when too little is left beside the place', () => {
    expect(schemaPlan('staging or', targets, []).q).toBeUndefined()
  })

  it('reads a bounded number of databases and says how many it left out', () => {
    const many = Array.from({ length: SCHEMA_DATABASES_MAX + 3 }, (_, i) => target(`a/b/e${i}`))
    const plan = schemaPlan('orders', many, [])
    expect(plan.databases).toHaveLength(SCHEMA_DATABASES_MAX)
    expect(plan.skipped).toBe(3)
  })
})

describe('the objects of a database', () => {
  const route = splitTargetPath('shop/app/staging') as TargetRoute
  const object = (kind: string, schema: string, name: string): SchemaObjectRef =>
    ({ kind, schema, name, signature: null, parent: null, key: [schema, name] }) as SchemaObjectRef

  it('lists a table before what hangs on it', () => {
    const hits = objectHits(
      route,
      [object('index', 'public', 'orders_pkey'), object('table', 'public', 'orders_all')],
      undefined,
    )
    expect(
      rank(hits, (hit) => objectScore('orders', hit), 9).shown.map((hit) => hit.object.name),
    ).toEqual(['orders_all', 'orders_pkey'])
  })

  it('keeps only the schema that was typed, and leaves out what has no page', () => {
    const objects = [
      object('table', 'public', 'orders'),
      object('table', 'archive', 'orders'),
      object('cast', 'public', 'orders'),
    ]
    expect(objectHits(route, objects, 'pub').map((hit) => hit.object.schema)).toEqual(['public'])
    expect(objectHits(route, objects, undefined)).toHaveLength(2)
  })

  it('carries a hostile name in the query of the link, never in its path', () => {
    const [hit] = objectHits(route, [object('table', 'public', '../../x?y#z')], undefined)
    const url = new URL(hit?.href ?? '', 'http://localhost')
    expect(url.pathname).toBe('/t/shop/app/staging/schema/tables')
    expect(url.hash).toBe('')
  })
})
