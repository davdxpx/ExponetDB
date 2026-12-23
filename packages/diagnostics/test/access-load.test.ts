import { newId } from '@exponetdb/kernel'
import { describe, expect, it } from 'vitest'
import type { AccessFacts, RelationFact, RoleFact } from '../src/access/facts.ts'
import { Turns } from '../src/access/turns.ts'
import { databaseAccessView, relationAccessView, roleAccessView } from '../src/access/views.ts'
import { Work } from '../src/access/work.ts'

/**
 * Whoever may create roles and views in a target decides how large its catalog
 * is. These made-up catalogs are built to blow the calculation up; each must
 * end, with an answer or with CATALOG_TOO_LARGE, and let other work go on.
 */
const TARGET = { targetId: newId('tgt', Date.now()) }
const id = (i: number) => String(20_000 + i)

function catalog(
  roles: number,
  chained: boolean,
): AccessFacts & {
  readonly relations: Map<string, RelationFact>
  readonly viewReads: Map<string, string[]>
} {
  const all = Array.from(
    { length: roles },
    (_, i): RoleFact => ({
      oid: id(i),
      name: `r${i}`,
      login: true,
      superuser: false,
      bypassRls: false,
      replication: false,
      createRole: true,
      predefined: false,
    }),
  )
  return {
    major: 18,
    database: { name: 'd', owner: id(0), allowsConnections: true, acl: new Map() },
    roles: new Map(all.map((r) => [r.oid, r])),
    memberships: chained
      ? all.slice(1).map((r, i) => ({
          member: id(i),
          role: r.oid,
          admin: true,
          inherit: true,
          set: true,
        }))
      : [],
    schemas: new Map([
      ['1', { oid: '1', name: 's', owner: id(0), acl: new Map([['0', new Set(['USAGE'])]]) }],
    ]),
    relations: new Map(),
    viewReads: new Map(),
    parents: new Map(),
    functions: [],
    defaults: [],
    excludedSchemas: [],
    complete: true,
  }
}

const relation = (
  name: string,
  kind: RelationFact['kind'],
  owner: string,
  grantee = '0',
): RelationFact => ({
  oid: name,
  schema: 's',
  schemaOid: '1',
  name,
  kind,
  owner,
  acl: new Map([[grantee, new Set(['SELECT'])]]),
  columns: new Map(),
  rowSecurity: kind === 'table',
  forced: false,
  securityInvoker: false,
  policies: [],
})

/** A chain of 2000 roles, each a member of the next. */
function chain(): AccessFacts {
  const facts = catalog(2000, true)
  for (let i = 0; i < 200; i++) {
    facts.relations.set(`t${i}`, relation(`t${i}`, 'table', id(i * 10), id(1999 - i)))
  }
  return facts
}

/** A view over a table and many copies, each of another owner, over a long ladder of views. */
function ladder(): AccessFacts {
  const facts = catalog(1500, false)
  facts.relations.set('t0', relation('t0', 'table', id(0)))
  const add = (name: string, kind: 'view' | 'materialized_view', owner: string, on: string[]) => {
    facts.relations.set(name, relation(name, kind, owner))
    facts.viewReads.set(name, on)
  }
  for (let i = 0; i < 15_000; i++) add(`v${i}`, 'view', id(0), [i === 0 ? 't0' : `v${i - 1}`])
  const copies = Array.from({ length: 1500 }, (_, i) => `m${i}`)
  for (const [i, name] of copies.entries()) add(name, 'materialized_view', id(i), ['v14999'])
  add('top', 'view', id(0), ['t0', ...copies])
  return facts
}

/** 3000 parents of one child, all named by one view. */
function parents(): AccessFacts {
  const facts = catalog(20, false)
  const names = Array.from({ length: 3000 }, (_, i) => `t${i}`)
  for (const [i, name] of names.entries())
    facts.relations.set(name, relation(name, 'table', id(i % 20)))
  facts.relations.set('kid', relation('kid', 'table', id(0)))
  facts.relations.set('all', relation('all', 'view', id(0)))
  facts.viewReads.set('all', names)
  return { ...facts, parents: new Map([['kid', names]]) }
}

/** The outcome, and the longest time nothing else could run. */
async function measured(run: () => Promise<unknown>) {
  let longest = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 1)
  const outcome = await run().then(
    () => 'answered',
    (e: { code?: string }) => e.code ?? String(e),
  )
  await new Promise((done) => setTimeout(done, 5))
  clearInterval(timer)
  return { outcome, longest }
}

/** The server allows more; what matters here is that it ends. */
const budget = () => new Work(2000)

describe('a catalog made to blow the calculation up', () => {
  it.each([
    ['a chain of roles', chain],
    ['a ladder of views under many copies', ladder],
    ['thousands of parents of one child', parents],
  ])('ends and lets other work go on: %s', { timeout: 90_000 }, async (_, make) => {
    const read = { facts: make(), observedAt: '2026-01-01T00:00:00.000Z' }
    const before = process.memoryUsage().heapUsed
    for (const run of [
      () => databaseAccessView(TARGET, read, budget()),
      () => roleAccessView(TARGET, read, 'r0', budget()),
      () => relationAccessView(TARGET, read, 's.t0', budget()),
    ]) {
      const { outcome, longest } = await measured(run)
      expect(['answered', 'CATALOG_TOO_LARGE']).toContain(outcome)
      // Far above the 15 ms it aims at, far below the seconds it once took.
      expect(longest).toBeLessThan(1000)
    }
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(1_000_000_000)
  })
})

describe('Turns', () => {
  it('runs so many at once, lets the next wait and refuses the rest', async () => {
    const turns = new Turns(1, 1)
    const order: string[] = []
    let end = () => {}
    const first = turns.take(async () => {
      order.push('first')
      await new Promise<void>((done) => {
        end = done
      })
      throw new Error('broken')
    })
    const second = turns.take(async () => order.push('second'))
    await expect(turns.take(async () => order.push('third'))).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterSeconds: 10,
    })
    expect(order).toEqual(['first'])
    end()
    await expect(first).rejects.toThrow('broken')
    await second
    // A failed one gives its place back like any other.
    await turns.take(async () => order.push('fourth'))
    expect(order).toEqual(['first', 'second', 'fourth'])
  })
})
