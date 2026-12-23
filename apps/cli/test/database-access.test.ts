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
  canSwitchTo: ['service'],
  canGrantItself: [],
  reads: 4,
  changes: 2,
  readsPastPolicies: 1,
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
const reaches = { asItself: held, bySwitching: [{ role: 'service', reach: past }] }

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
      relations: { total: 4, items: [{ ...notes, ...reaches }] },
      functions: {
        total: 1,
        items: [
          {
            schema: 'public',
            name: 'peek',
            arguments: 'integer',
            owner: 'postgres',
            ownerStandouts: ['superuser'],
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
      relation: { ...notes, owner: 'app_owner', rowSecurity: true, forced: false },
      roles: { total: 1, items: [{ role: 'web', login: true, ...reaches }] },
      views: [
        {
          schema: 'public',
          name: 'all_notes',
          kind: 'view',
          runsAs: 'owner',
          rightsOf: 'app_owner',
          rows: 'bypassed',
          through: [],
          readers: { total: 120, names: ['web'] },
          writers: names(),
        },
      ],
      parents: [],
      children: [
        { ...notes, name: 'notes_1', rowSecurity: false, readers: names('web'), writers: names() },
      ],
      functions: {
        total: 1,
        items: [
          {
            schema: 'public',
            name: 'peek',
            arguments: '',
            owner: 'app_owner',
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
    expect(out).toContain('superuser, no check applies')
    expect(out).toContain('any other')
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
    expect(out).toMatch(/public\.all_notes +its owner, app_owner +none hold it +web/)
    expect(out).toMatch(/public\.notes_1 +off +web/)
    expect(out).toMatch(/public\.peek\(\) +app_owner +every role/)
    expect(out).toContain('Not known from here:')
  })

  it('fails on a role that does not exist', async () => {
    const r = await api.cli(['schema', 'access', 'role', target, 'nobody'])
    expect(r.code).not.toBe(0)
    expect(r.stderr + r.stdout).toContain('NOT_FOUND')
  })
})
