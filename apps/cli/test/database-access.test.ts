import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * `schema access`, `schema access role` and `schema access table`: the words
 * say what the answer says and no more, every answer names what is not known,
 * and a list the server cut says so. The answers come from a fake server.
 */
const api = new FakeApi()
const target = ulid('tgt', 1)

const head = {
  targetId: target,
  database: 'app',
  limits: ['policy_text_not_judged', 'schemas_not_covered'],
  schemasNotCovered: ['legacy'],
  source: 'live',
  observedAt: '2026-10-26T11:59:58.000Z',
}
const names = (...list: string[]) => ({ total: list.length, names: list })
const role = {
  name: 'web',
  login: true,
  connect: true,
  standouts: [
    { kind: 'bypass_rls', bySwitchingTo: 'service', through: [], tables: null },
    {
      kind: 'owns_tables_with_policies',
      bySwitchingTo: null,
      through: ['app_owner'],
      tables: 3,
    },
  ],
  canSwitchTo: names('service'),
  canGrantItself: names(),
  canSetPasswordOf: names('intern'),
  oneStepFromStandingOut: names('intern'),
  reads: 4,
  changes: 2,
  readsPastPolicies: 1,
  readsPastPoliciesElsewhere: 2,
}
const held = {
  schemaUsage: true,
  owner: false,
  privileges: ['SELECT', 'TRUNCATE'],
  columnPrivileges: [{ privilege: 'UPDATE', names: ['note'] }],
  ways: [
    { kind: 'grant', through: ['readers'], privileges: ['SELECT', 'TRUNCATE'], columns: [] },
    {
      kind: 'public',
      through: [],
      privileges: [],
      columns: [{ privilege: 'UPDATE', names: ['note'] }],
    },
  ],
  rows: {
    state: 'policies',
    because: null,
    commands: [
      { command: 'SELECT', policies: ['own_office'], noRows: false },
      { command: 'UPDATE', policies: [], noRows: true },
    ],
    notHeldBack: ['TRUNCATE'],
  },
}
const past = {
  ...held,
  privileges: ['SELECT'],
  columnPrivileges: [],
  ways: [{ kind: 'grant', through: [], privileges: ['SELECT'], columns: [] }],
  rows: { state: 'bypassed', because: 'bypass_rls', commands: [], notHeldBack: [] },
}
const notes = { schema: 'public', name: 'notes', kind: 'table' }
const reaches = {
  usableByName: true,
  asItself: held,
  bySwitching: { total: 3, items: [{ role: 'service', reach: past }] },
}

beforeAll(async () => {
  await api.open()
  api.on(
    'GET',
    `/targets/${target}/access`,
    ok('getDatabaseAccess', { ...head, relations: 5, tablesWithRowSecurity: 3, roles: [role] }),
  )
  api.on(
    'GET',
    `/targets/${target}/access/roles/web`,
    ok('getRoleAccess', {
      ...head,
      role,
      relations: {
        total: 4,
        items: [
          {
            ...notes,
            ...reaches,
            leadsPast: { total: 1, items: [{ schema: 'public', name: 'letters' }] },
          },
        ],
      },
      functions: {
        total: 1,
        items: [
          {
            schema: 'public',
            name: 'peek',
            arguments: 'integer',
            owner: 'postgres',
            ownerStandouts: ['superuser'],
            trigger: true,
            schemaUsage: true,
            bySwitchingTo: null,
          },
        ],
      },
      newTables: [{ createdBy: 'app_owner', schema: null, privileges: ['SELECT'] }],
    }),
  )
  api.on(
    'GET',
    `/targets/${target}/access/relations/public.notes`,
    ok('getRelationAccess', {
      ...head,
      relation: {
        ...notes,
        owner: 'app_owner',
        schemaOwner: 'boss',
        rowSecurity: true,
        forced: false,
      },
      roles: { total: 1, items: [{ role: 'web', login: true, ...reaches }] },
      views: {
        total: 2,
        items: [
          {
            schema: 'public',
            name: 'all_notes',
            kind: 'view',
            on: notes,
            runsAs: 'owner',
            rightsOf: 'app_owner',
            rows: 'bypassed',
            through: [],
            readers: { total: 120, names: ['web'] },
            writers: names(),
          },
          {
            schema: 'public',
            name: 'copied',
            kind: 'materialized_view',
            on: notes,
            runsAs: 'copy',
            rightsOf: 'app_owner',
            rows: null,
            through: [],
            readers: names('web'),
            writers: names(),
          },
        ],
      },
      parents: { total: 0, items: [] },
      sharesChildren: { total: 0, items: [] },
      children: {
        total: 1,
        items: [
          {
            ...notes,
            name: 'notes_1',
            rowSecurity: false,
            readers: names('web'),
            writers: names(),
          },
        ],
      },
      functions: {
        total: 1,
        items: [
          {
            schema: 'public',
            name: 'peek',
            arguments: '',
            owner: 'app_owner',
            trigger: false,
            callers: names('web'),
            everyRole: true,
          },
        ],
      },
    }),
  )
  api.on('GET', `/targets/${target}/access/roles/nobody`, refusal(404, 'NOT_FOUND'))
})

afterAll(() => api.close())

const run = async (...argv: string[]) => {
  const r = await api.cli(['schema', 'access', ...argv])
  expect(r.code, r.stderr).toBe(0)
  return r.stdout
}

describe('schema access', () => {
  it('lists the roles with what stands out and how they get there', async () => {
    const out = await run(target)
    expect(out).toContain('ignores every row policy, after SET ROLE service')
    expect(out).toContain('owns tables whose policies do not hold the owner (3), through app_owner')
    expect(out).toContain(
      'Can make itself a member of a role that stands out, or set its password:',
    )
    expect(out).toContain('- web: intern')
    expect(out).toContain('Not known from here:')
    expect(out).toContain('whether a policy lets through the right rows')
    expect(out).toContain('anything in the schemas outside the managed ones: legacy')
  })

  it('says for one role what it may do, which rows and why, also after SET ROLE', async () => {
    const out = await run('role', target, 'web')
    expect(out).toContain('- web: ignores every row policy, after SET ROLE service')
    expect(out).toContain('SELECT by policy, UPDATE none; TRUNCATE all')
    expect(out).toMatch(/SET ROLE service +every row, past the policies/)
    expect(out).toContain('Showing 1 of 4 tables and views.')
    expect(out).toContain('Looked for in 1 of the 4 tables and views it reaches')
    expect(out).toContain('- public.notes shows rows of public.letters')
    expect(out).toContain('1 directly, 2 by another way')
    expect(out).toContain('intern')
    expect(out).toContain('attach to a table of its own')
    expect(out).toContain('superuser, no check applies')
    expect(out).toMatch(/\bany\b/)
  })

  it('says for one table who reaches it and which other ways lead to its rows', async () => {
    const out = await run('table', target, 'public.notes')
    expect(out).toContain('on, but not for the owner')
    expect(out).toContain('web, as itself: SELECT, TRUNCATE, UPDATE (note)')
    expect(out).toContain('rows: SELECT: policy own_office; UPDATE: no row, no policy allows it')
    expect(out).toContain('TRUNCATE: no policy applies')
    expect(out).toContain('because: granted through readers; granted to every role')
    expect(out).toContain('web, after SET ROLE service: SELECT')
    expect(out).toContain('rows: every row, policies do not hold this role')
    expect(out).toContain('boss, may drop it')
    expect(out).toContain('the owner app_owner')
    expect(out).toContain('none hold it')
    expect(out).toContain('a copy, refreshed as app_owner')
    expect(out).toContain('not known, a copy')
    expect(out).toContain('web: 2 more roles it can take on reach it.')
    expect(out).toMatch(/public\.notes_1 +off +web/)
    expect(out).toMatch(/public\.peek\(\) +app_owner +every role/)
    expect(out).toContain('Not known from here:')
  })

  it('keeps a line break in a name on its line', async () => {
    const name = 'web\nMay connect:  no'
    api.on(
      'GET',
      `/targets/${target}/access/roles/odd`,
      ok('getRoleAccess', {
        ...head,
        role: { ...role, name },
        relations: { total: 0, items: [] },
        functions: { total: 0, items: [] },
        newTables: [],
      }),
    )
    const out = await run('role', target, 'odd')
    expect(out).toMatch(/Role: +web May connect: +no/)
    expect(out).not.toMatch(/^ *May connect: +no/m)
  })

  it('does not call rows reachable for an owner that holds no privilege today', async () => {
    const nothing = { ...past, owner: true, privileges: [], ways: [] }
    const mine = { usableByName: true, asItself: nothing, bySwitching: { total: 0, items: [] } }
    api.on(
      'GET',
      `/targets/${target}/access/roles/owner`,
      ok('getRoleAccess', {
        ...head,
        role,
        relations: { total: 1, items: [{ ...notes, ...mine, leadsPast: { total: 0, items: [] } }] },
        functions: { total: 0, items: [] },
        newTables: [],
      }),
    )
    const out = await run('role', target, 'owner')
    expect(out).toContain('none until it gives itself the right')
    expect(out).not.toContain('every row, past the policies')
  })

  it('fails on a role that does not exist', async () => {
    const r = await api.cli(['schema', 'access', 'role', target, 'nobody'])
    expect(r.code).not.toBe(0)
    expect(r.stderr + r.stdout).toContain('NOT_FOUND')
  })
})
