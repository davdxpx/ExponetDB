import type { MigrationStream, SchemaObjectRef, TargetSummary } from '@exponetdb/sdk/operations'
import { describe, expect, it } from 'vitest'
import {
  idLink,
  migrationHits,
  normalTerm,
  objectHits,
  rank,
  SCHEMA_DATABASES_MAX,
  STREAM_PROJECTS_MAX,
  schemaPlan,
  scoreOf,
  streamPlan,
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
    target('crm/app/new', 'registered'),
  ]

  it('looks into every database that is not suspended, the one a person is on first', () => {
    const plan = schemaPlan('orders', targets, ['crm/app/staging'])
    expect(paths(plan)[0]).toBe('crm/app/staging')
    expect(paths(plan)).toHaveLength(4)
    expect(plan).toMatchObject({
      words: { name: 'orders', all: ['orders'] },
      skipped: 0,
      suspended: 1,
    })
  })

  it('puts a database that is named beside the table first, and still looks into the others', () => {
    const plan = schemaPlan('Staging shop orders', targets, ['crm/app/staging'])
    expect(paths(plan)[0]).toBe('shop/app/staging')
    expect(paths(plan)).toHaveLength(4)
    expect(plan.words).toEqual({ name: 'orders', all: ['staging', 'shop', 'orders'] })
  })

  it('takes a place as a name when nothing else is typed', () => {
    expect(schemaPlan('shop staging', targets, []).words).toEqual({
      name: 'staging',
      all: ['shop', 'staging'],
    })
  })

  it('takes the last word that is long enough as the name, after the dot of `schema.name`', () => {
    for (const term of ['Public.orders', 'staging public.orders', 'archive orders', 'orders x']) {
      expect(schemaPlan(term, targets, []).words?.name, term).toBe('orders')
    }
  })

  it('has nothing to ask for when no word is long enough', () => {
    for (const term of ['staging or', 'public.', 'or', 'a b c']) {
      expect(schemaPlan(term, targets, []).words, term).toBeUndefined()
    }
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
  const hits = (term: string, objects: readonly SchemaObjectRef[]) =>
    rank(
      objectHits(route, objects, schemaPlan(term, [target('shop/app/staging')], []).words, false),
      (hit) => hit.score,
      9,
    ).shown.map((hit) => `${hit.object.schema}.${hit.object.name}`)

  it('lists a table before what hangs on it', () => {
    expect(
      hits('orders', [
        object('index', 'public', 'orders_pkey'),
        object('table', 'public', 'orders_all'),
      ]),
    ).toEqual(['public.orders_all', 'public.orders_pkey'])
  })

  it('needs every word in the name, or as a place of the database', () => {
    const objects = [
      object('table', 'public', 'order_items'),
      object('table', 'public', 'items'),
      object('table', 'public', 'staging_items'),
    ]
    expect(hits('order items', objects)).toEqual(['public.order_items'])
    expect(hits('staging items', objects)).toEqual([
      'public.items',
      'public.staging_items',
      'public.order_items',
    ])
    expect(hits('production items', objects)).toEqual([])
  })

  it('finds a schema beside the name in every order a person types, and a name with a dot', () => {
    const objects = [
      object('table', 'public', 'orders'),
      object('table', 'archive', 'orders'),
      object('table', 'public', 'v1.orders'),
    ]
    for (const term of [
      'archive.orders',
      'staging archive.orders',
      'archive.orders staging',
      'archive orders',
    ]) {
      expect(hits(term, objects), term).toEqual(['archive.orders'])
    }
    expect(hits('v1.orders', objects)).toEqual(['public.v1.orders'])
  })

  it('leaves out what has no page', () => {
    const objects = [
      object('table', 'public', 'orders'),
      object('table', 'archive', 'orders'),
      object('cast', 'public', 'orders'),
    ]
    expect(hits('orders', objects)).toHaveLength(2)
  })

  it('leads to the rows of a table where they may be read, and to the structure of the rest', () => {
    const paths = (rows: boolean) =>
      objectHits(
        route,
        ['table', 'materialized_view', 'view', 'index'].map((kind) =>
          object(kind, 'public', `orders_${kind}`),
        ),
        schemaPlan('orders', [], []).words,
        rows,
      ).map((hit) => new URL(hit.href, 'http://localhost').pathname.split('/staging/')[1])
    expect(paths(true)).toEqual(['data', 'data', 'schema/views', 'schema/indexes'])
    expect(paths(false)).toEqual([
      'schema/tables',
      'schema/materialized-views',
      'schema/views',
      'schema/indexes',
    ])
  })

  it.each([
    [false, 'schema/tables'],
    [true, 'data'],
  ])(
    'carries a hostile name in the query of the link, never in its path (rows: %s)',
    (rows, page) => {
      const [hit] = objectHits(
        route,
        [object('table', 'public', '../../orders?y#z')],
        schemaPlan('orders', [], []).words,
        rows,
      )
      const url = new URL(hit?.href ?? '', 'http://localhost')
      expect(url.pathname).toBe(`/t/shop/app/staging/${page}`)
      expect(url.hash).toBe('')
      expect(url.searchParams.get('object')).toContain('../../orders?y#z')
    },
  )
})

describe('the projects whose migrations are read', () => {
  it('starts with the one named, then the recent one, and counts what it leaves out', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      ...target(`shop/app${i}/staging`),
      projectId: `prj_${i}`,
    }))
    const plan = streamPlan('app7 orders', many, ['shop/app3/staging'])
    expect(plan.projects.map(({ id }) => id).slice(0, 2)).toEqual(['prj_7', 'prj_3'])
    expect(plan.projects).toHaveLength(STREAM_PROJECTS_MAX)
    expect(plan.skipped).toBe(2)
  })
})

describe('the migrations that fit', () => {
  const route = {
    product: 'shop',
    project: 'app',
    environment: 'staging',
    path: 'shop/app/staging',
  }
  const id = '01HZZZZZZZZZZZZZZZZZZZZZZ0'
  const stream = {
    bundles: [{ migrationId: id, name: 'add-orders-index', states: [] }],
  } as unknown as MigrationStream
  const found = (term: string) => migrationHits(term, { id: 'prj_1', routes: [route] }, stream)

  it('finds one by its name, its id, or its name in a place, and not by the place alone', () => {
    for (const term of ['orders index', id.toLowerCase(), 'staging orders']) {
      expect(found(term), term).toHaveLength(1)
    }
    expect(found('staging')).toEqual([])
    expect(found('orders missing')).toEqual([])
  })

  it('opens the database that shows it, or the environment that was named', () => {
    const places = ['production', 'staging'].map((environment) => ({
      ...route,
      environment,
      path: `shop/app/${environment}`,
    }))
    const opened = (term: string, production: string, staging: string) => {
      const [hit] = migrationHits(term, { id: 'prj_1', routes: places }, {
        bundles: [
          {
            migrationId: id,
            name: 'add-orders-index',
            states: [
              { environment: 'production', state: production },
              { environment: 'staging', state: staging },
            ],
          },
        ],
      } as unknown as MigrationStream)
      return hit?.href.replace('/t/shop/app/', '').replace(id, 'ID')
    }
    expect(opened('orders', 'verified', 'verified')).toBe('production/migrations?q=ID')
    expect(opened('orders', 'not_applied', 'verified')).toBe('staging/migrations?q=ID')
    // A record that differs may be a row that is gone from the database.
    expect(opened('orders', 'divergent', 'verified')).toBe('staging/migrations?q=ID')
    expect(opened('orders', 'divergent', 'unknown')).toBe('production/migrations?q=ID')
    expect(opened('orders', 'unknown', 'not_applied')).toBe('staging/migrations?view=pending')
    expect(opened('production orders', 'not_applied', 'verified')).toBe(
      'production/migrations?view=pending',
    )
  })
})
