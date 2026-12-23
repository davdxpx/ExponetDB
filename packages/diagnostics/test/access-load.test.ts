import { RoleAccessSchema } from '@exponetdb/contracts'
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
import { groupsOf } from '../src/access/policy-texts.ts'
import { ANSWER_CHARACTERS, jsonLength } from '../src/access/size.ts'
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

const plain = (i: number) => `r${i}`
/** 63 characters that take six each in JSON. */
const costly = (i: number) => (i === 0 ? 'r0' : `${'\u0001'.repeat(58)}${i}`)

const named = (facts: ReturnType<typeof catalog>, nameOf: (i: number) => string) => ({
  ...facts,
  roles: new Map(
    [...facts.roles.values()].map((r, i): [string, RoleFact] => [r.oid, { ...r, name: nameOf(i) }]),
  ),
})

/** Every role may take on, grant itself and set the password of hundreds, over a long chain. */
function hub(nameOf: (i: number) => string): AccessFacts {
  const facts = named(catalog(2000, false), nameOf)
  facts.relations.set('t0', relation('t0', 'table', id(0)))
  const to = (member: number, role: number, set: boolean) => ({
    member: id(member),
    role: id(role),
    admin: !set,
    inherit: set,
    set,
  })
  return {
    ...facts,
    memberships: [
      ...Array.from({ length: 1700 }, (_, i) => to(300 + i, 0, true)),
      ...Array.from({ length: 150 }, (_, i) => to(0, 1 + i, true)),
      ...Array.from({ length: 149 }, (_, i) => to(0, 151 + i, false)),
    ],
  }
}

/** One table read by 100 views, each over a ladder of 1500 more. */
function longWays(nameOf: (i: number) => string): AccessFacts {
  const facts = named(catalog(20, true), nameOf)
  const add = (name: string, on: string[]) => {
    facts.relations.set(name, {
      ...relation(name, 'view', id(0)),
      name: name === 't0' ? name : `${nameOf(1).slice(0, 50)}${name}`,
    })
    facts.viewReads.set(name, on)
  }
  facts.relations.set('t0', relation('t0', 'table', id(0)))
  for (let i = 0; i < 1500; i++) add(`v${i}`, [i === 0 ? 't0' : `v${i - 1}`])
  for (let i = 0; i < 100; i++) add(`top${i}`, ['v1499'])
  return facts
}

/** 2000 tables that share one access list of roles far down a chain: each repeats the same long ways. */
function shared(grantees: number, nameOf = plain): AccessFacts {
  const facts = named(catalog(2000, true), nameOf)
  const acl = new Map(
    Array.from({ length: grantees }, (_, i) => [id(1999 - i), new Set(['SELECT'])]),
  )
  for (let i = 0; i < 2000; i++) {
    facts.relations.set(`t${i}`, { ...relation(`t${i}`, 'table', id(0)), acl })
  }
  return facts
}

/** One table with as many policies as are read, and a role that takes on others that reach it too. */
function policies(): AccessFacts {
  const facts = catalog(10, false)
  const all = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
  facts.relations.set('t0', {
    ...relation('t0', 'table', id(9)),
    acl: new Map([0, 1, 2].map((i) => [id(i), all])),
    policies: Array.from({ length: ACCESS_CAPS.policies }, (_, i) => ({
      name: `${'p'.repeat(50)}${i}`,
      command: 'all' as const,
      permissive: true,
      oid: String(i),
      textLength: 10,
      textDigest: String(i),
      roles: ['0', ...Array.from({ length: 9 }, (_, r) => id(r))],
    })),
  })
  const membership = { member: id(0), admin: false, inherit: false, set: true }
  return { ...facts, memberships: [1, 2].map((i) => ({ ...membership, role: id(i) })) }
}

/** Longer access lists than roles are read: what each role is held against is the length of the list. */
const crowd = (length: number, held: string) =>
  new Map(Array.from({ length }, (_, i) => [id(5000 + i), new Set([held])]))

/** A schema whose long list opens it to none of the roles, and partitions that all differ. */
function closedSchema(): AccessFacts {
  const facts = catalog(2000, false)
  const parts = Array.from({ length: 100 }, (_, i) => `p${i}`)
  facts.relations.set('t0', relation('t0', 'table', id(0), id(0)))
  for (const [i, name] of parts.entries()) {
    facts.relations.set(name, relation(name, 'table', id(i), id(i)))
  }
  const schema = { oid: '1', name: 's', owner: id(4999), acl: crowd(100_000, 'USAGE') }
  return {
    ...facts,
    schemas: new Map([['1', schema]]),
    parents: new Map(parts.map((name) => [name, ['t0']])),
  }
}

/** A function that a role may execute only as the last of the many it can take on. */
function crowdedFunction(): AccessFacts {
  const facts = catalog(2000, false)
  facts.relations.set('t0', relation('t0', 'table', id(0)))
  const acl = new Map([...crowd(100_000, 'EXECUTE'), [id(1999), new Set(['EXECUTE'])]])
  const fn = {
    schemaOid: '1',
    schema: 's',
    name: 'f',
    args: '',
    signature: '',
    trigger: false,
    owner: id(0),
    acl,
  }
  const membership = { member: id(0), admin: false, inherit: false, set: true }
  return {
    ...facts,
    functions: [fn],
    memberships: Array.from({ length: 1999 }, (_, i) => ({ ...membership, role: id(i + 1) })),
  }
}

/** Every role gets something on what each of two roles creates, in schema after schema. */
function manyDefaults(): AccessFacts {
  const facts = catalog(2000, false)
  facts.relations.set('t0', relation('t0', 'table', id(0)))
  const acl = new Map([['0', new Set(['SELECT', 'INSERT'])]])
  const schemas = Array.from({ length: 2000 }, (_, i) => {
    const oid = String(i + 1)
    return [oid, { oid, name: `s${i}`, owner: id(0), acl: new Map() }] as const
  })
  return {
    ...facts,
    schemas: new Map(schemas),
    defaults: [0, 1].flatMap((creator) =>
      schemas.map(([, { name }]) => ({ creator: id(creator), schema: name, acl })),
    ),
  }
}

/** Every column with a long list of its own, and roles that take on no other. */
function crowdedColumns(): AccessFacts {
  const facts = catalog(300, false)
  const acl = new Map(Array.from({ length: 300 }, (_, i) => [id(i), new Set(['SELECT'])]))
  const columns = new Map(Array.from({ length: 1600 }, (_, i) => [`c${i}`, acl]))
  facts.relations.set('t0', { ...relation('t0', 'table', id(0), id(0)), columns })
  return facts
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
    ['thousands of policies of one table', policies],
    ['a long list of a schema', closedSchema],
    ['a long list of a function', crowdedFunction],
    ['long lists of columns', crowdedColumns],
    ['default privileges in every schema', manyDefaults],
  ])('ends and lets other work go on: %s', { timeout: 90_000 }, async (_, make) => {
    const read = { facts: make(), own: new Set<string>(), observedAt: '2026-01-01T00:00:00.000Z' }
    const before = process.memoryUsage().heapUsed
    for (const run of [
      () => databaseAccessView(TARGET, read, budget()),
      () => roleAccessView(TARGET, read, 'r0', budget()),
      () => relationAccessView(TARGET, read, 's.t0', budget()),
      () => accessComparisonView([TARGET, TARGET], [read, read], [], budget()),
      () => accessComparisonView([TARGET, TARGET], [read, bare(read)], [], budget()),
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

/** The same roles and relations with nothing granted: everything there is differs. */
const bare = (read: { facts: AccessFacts; own: ReadonlySet<string>; observedAt: string }) => ({
  ...read,
  facts: {
    ...read.facts,
    memberships: [],
    defaults: [],
    relations: new Map(
      [...read.facts.relations].map(([oid, rel]) => [
        oid,
        { ...rel, acl: new Map(), columns: new Map(), policies: [] },
      ]),
    ),
  },
})

describe('the size of an answer', () => {
  it.each([
    ['many names for each role', hub, plain],
    ['many costly names for each role', hub, costly],
    ['costly ways over a chain', (n: typeof plain) => shared(200, n), costly],
    ['long ways through views', longWays, plain],
    ['long and costly ways through views', longWays, costly],
  ])('is bounded whatever fills it: %s', { timeout: 60_000 }, async (_, make, nameOf) => {
    const read = {
      facts: make(nameOf),
      own: new Set<string>(),
      observedAt: '2026-01-01T00:00:00.000Z',
    }
    for (const run of [
      () => databaseAccessView(TARGET, read),
      () => roleAccessView(TARGET, read, nameOf(0)),
      () => relationAccessView(TARGET, read, 's.t0'),
      () => accessComparisonView([TARGET, TARGET], [read, bare(read)], []),
    ]) {
      const answer = await run().catch((e: { code?: string }) => e.code ?? String(e))
      if (typeof answer === 'string') expect(answer).toBe('CATALOG_TOO_LARGE')
      else expect(JSON.stringify(answer).length).toBeLessThanOrEqual(ANSWER_CHARACTERS)
    }
  })

  it('is counted as JSON writes it', async () => {
    const value = { a: ['x', '\u0001"', 1, null, true], b: { c: [] } }
    const length = await jsonLength(value, new Work(), 1000)
    const written = JSON.stringify(value).length
    expect(length).toBeGreaterThanOrEqual(written)
    expect(length).toBeLessThan(written + 10)
    expect(await jsonLength(Array(1000).fill('word'), new Work(), 100)).toBeGreaterThan(100)
  })

  it.each([20, 100, 250, 450])(
    'is bounded when 2000 tables repeat the same %i ways',
    { timeout: 60_000 },
    async (grantees) => {
      const read = {
        facts: shared(grantees),
        own: new Set<string>(),
        observedAt: '2026-01-01T00:00:00.000Z',
      }
      const answer = await roleAccessView(TARGET, read, 'r0')
      expect(answer.relations.total).toBe(2000)
      expect(answer.relations.items.length).toBeGreaterThan(0)
      expect(answer.relations.items.length).toBeLessThan(2000)
      // What the server does with it in one go.
      const before = performance.now()
      const checked = RoleAccessSchema.safeParse(answer)
      expect(checked.error).toBeUndefined()
      expect(JSON.stringify(checked.data).length).toBeLessThanOrEqual(ANSWER_CHARACTERS)
      expect(performance.now() - before).toBeLessThan(5000)

      // One table can take more than one answer may spell out: then it is refused.
      const table = await relationAccessView(TARGET, read, 's.t0').catch((e) => e.code)
      if (table !== 'CATALOG_TOO_LARGE') {
        expect(table.roles.items.length).toBeGreaterThan(0)
        expect(JSON.stringify(table).length).toBeLessThanOrEqual(ANSWER_CHARACTERS)
      }
    },
  )

  it('leaves the list of an ordinary database whole', async () => {
    const facts = catalog(20, true)
    for (let i = 0; i < 2000; i++) {
      facts.relations.set(`t${i}`, relation(`t${i}`, 'table', id(0), id(i % 20)))
    }
    const read = { facts, own: new Set<string>(), observedAt: '2026-01-01T00:00:00.000Z' }
    const { relations } = await roleAccessView(TARGET, read, 'r0')
    expect([relations.total, relations.items.length]).toEqual([2000, 2000])
  })
})

describe('the conditions of policies', () => {
  it('are read in groups that name few tables, and one that is too long is not read', () => {
    const policy = (textLength: number) => ({
      oid: '1',
      name: 'p',
      command: 'all' as const,
      permissive: true,
      textLength,
      textDigest: null,
      roles: [],
    })
    const sizes = (...lengths: number[]) =>
      groupsOf(lengths.map(policy)).map((g) => g.map((p) => p.textLength))
    expect(sizes()).toEqual([])
    expect(sizes(150_000, 60_000, 200_001, 140_000, 1)).toEqual([[150_000], [60_000, 140_000], [1]])
    expect(groupsOf(Array.from({ length: 401 }, () => policy(0))).map((g) => g.length)).toEqual([
      200, 200, 1,
    ])
  })
})

describe('the time of an answer', () => {
  it('is what the process works, not how long the target takes', async () => {
    const work = new Work(40)
    for (let i = 0; i < 3; i++) {
      await work.outside(() => new Promise((done) => setTimeout(done, 30)))
      await expect(work.pause()).resolves.toBeUndefined()
    }
    const until = performance.now() + 60
    while (performance.now() < until);
    await expect(work.pause()).rejects.toMatchObject({ code: 'CATALOG_TOO_LARGE' })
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
