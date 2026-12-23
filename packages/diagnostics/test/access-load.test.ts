import { newId } from '@exponetdb/kernel'
import type { TargetRow } from '@exponetdb/postgres'
import { describe, expect, it } from 'vitest'
import { accessComparisonView } from '../src/access/compare.ts'
import {
  ACCESS_CAPS,
  type AccessFacts,
  type AccessReader,
  type RelationFact,
  type RoleFact,
  readAccessFacts,
} from '../src/access/facts.ts'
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

/** The same tables without a grant. */
const plainTables = () =>
  new Map(
    Array.from({ length: 5000 }, (_, i) => {
      const rel = { ...relation(`t${i}`, 'table', '1'), acl: new Map() }
      return [rel.oid, rel] as const
    }),
  )

/** 200 roles to take on, one group of them all, and a column of its own granted on every table. */
function columns(): AccessFacts {
  const facts = catalog(202, false)
  const to = (member: number, role: number, set: boolean) => ({
    member: id(member),
    role: id(role),
    admin: false,
    inherit: !set,
    set,
  })
  const memberships = Array.from({ length: 200 }, (_, i) => [
    to(0, i + 1, true),
    to(i + 1, 201, false),
  ])
  for (let i = 0; i < 5000; i++) {
    const rel = relation(`t${i}`, 'table', id(201), id(201))
    const column = `c${i}`.padEnd(63, 'x')
    const grants = new Map([[column, new Map([[id(201), new Set(['SELECT'])]])]])
    facts.relations.set(rel.oid, { ...rel, owner: '1', acl: new Map(), columns: grants })
  }
  return { ...facts, memberships: memberships.flat() }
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
    const read = { facts: make(), own: new Set<string>(), observedAt: '2026-01-01T00:00:00.000Z' }
    const before = process.memoryUsage().heapUsed
    for (const run of [
      () => databaseAccessView(TARGET, read, budget()),
      () => roleAccessView(TARGET, read, 'r0', budget()),
      () => relationAccessView(TARGET, read, 's.t0', budget()),
      () => accessComparisonView([TARGET, TARGET], [read, read], [], budget()),
    ]) {
      const { outcome, longest } = await measured(run)
      expect(['answered', 'CATALOG_TOO_LARGE']).toContain(outcome)
      // Far above the 15 ms it aims at, far below the seconds it once took.
      expect(longest).toBeLessThan(1000)
    }
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(1_000_000_000)
  })

  it('holds no names of what differs in memory', { timeout: 60_000 }, async () => {
    const read = (facts: AccessFacts) => ({
      facts,
      own: new Set<string>(),
      observedAt: '2026-01-01T00:00:00.000Z',
    })
    const reads = [read(columns()), read({ ...columns(), relations: plainTables() })] as const
    const before = process.memoryUsage().heapUsed
    let most = 0
    const timer = setInterval(() => {
      most = Math.max(most, process.memoryUsage().heapUsed - before)
    }, 20)
    const { outcome } = await measured(() =>
      accessComparisonView([TARGET, TARGET], reads, [], new Work(8000)),
    )
    clearInterval(timer)
    expect(['answered', 'CATALOG_TOO_LARGE']).toContain(outcome)
    // 1.4 GB once, when what differs was told apart by its text.
    expect(most).toBeLessThan(500_000_000)
  })
})

describe('Turns', () => {
  const limits = { atOnce: 2, waiting: 3, waitingPerKey: 1, waitMs: 10_000 }
  /** A run that lasts until it is told to end. */
  const held = () => {
    let end = () => {}
    const until = new Promise<void>((done) => {
      end = done
    })
    return { end, run: () => until }
  }

  it('runs one for each key, passes a busy key by and refuses past the line', async () => {
    const turns = new Turns(limits)
    const order: string[] = []
    const slow = held()
    const other = held()
    const first = turns.take('slow', async () => {
      await slow.run()
      throw new Error('broken')
    })
    const second = turns.take('other', other.run)
    const again = turns.take('slow', async () => order.push('slow again'))
    const third = turns.take('third', async () => order.push('third'))
    await expect(turns.take('slow', async () => 0)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterSeconds: 10,
    })
    // The free place goes to the next key; the slow target holds one place only.
    other.end()
    await Promise.all([second, third])
    expect(order).toEqual(['third'])
    slow.end()
    await expect(first).rejects.toThrow('broken')
    await again
    expect(order).toEqual(['third', 'slow again'])
    // A failed one gave its place back like any other.
    expect(await turns.take('slow', async () => 'free')).toBe('free')
  })

  it('gives an answer about two targets both places at once, so two never block each other', async () => {
    const turns = new Turns(limits)
    const single = held()
    const pair = held()
    const first = turns.take('a', single.run)
    const order: string[] = []
    // One place is free, but it takes none until both are.
    const two = turns.take(['b', 'a'], async () => {
      order.push('b and a')
      await pair.run()
    })
    expect(await turns.take('b', async () => 'free')).toBe('free')
    single.end()
    await first
    const reverse = turns.take(['a', 'b'], async () => order.push('a and b'))
    const waits = turns.take('c', async () => order.push('c'))
    expect(order).toEqual(['b and a'])
    pair.end()
    await Promise.all([two, reverse, waits])
    expect(order).toEqual(['b and a', 'a and b', 'c'])
    expect(await turns.take(['a', 'a'], async () => 'once')).toBe('once')
  })

  it('refuses one that waited too long and never runs it', async () => {
    const turns = new Turns({ ...limits, waitMs: 5 })
    const slow = held()
    const first = turns.take('slow', slow.run)
    let ran = false
    const late = turns.take('slow', async () => {
      ran = true
    })
    await expect(late).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    slow.end()
    await first
    expect(await turns.take('slow', async () => 'free')).toBe('free')
    expect(ran).toBe(false)
  })
})

describe('readAccessFacts', () => {
  it('refuses more access list entries than it may hold, and never cuts a list', async () => {
    const acl = Array.from({ length: ACCESS_CAPS.grants / 1000 + 1 }, (_, i) => [id(i), 'USAGE'])
    const values: Record<string, unknown> = { oid: '1', name: 's', owner: id(0), managed: true }
    const row = {
      text: (column: string) => String(values[column] ?? '1'),
      textOrNull: () => null,
      bool: (column: string) => values[column] === true,
      jsonArray: () => acl,
    } as unknown as TargetRow
    const reader = (schemas: number): AccessReader => ({
      facts: { major: 18 },
      query: async (statement) => {
        const text = JSON.stringify(statement)
        if (text.includes('pg_catalog.pg_namespace n')) return Array(schemas).fill(row)
        return text.includes('pg_catalog.pg_database d') ? [row] : []
      },
    })
    const scope = { include: null, exclude: [] }
    await expect(readAccessFacts(reader(10), scope)).resolves.toMatchObject({ complete: true })
    await expect(readAccessFacts(reader(1000), scope)).rejects.toMatchObject({
      code: 'CATALOG_TOO_LARGE',
    })
  })
})
