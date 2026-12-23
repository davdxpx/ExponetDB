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
  usedByExponetdb: false,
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

const rights = (privileges: string[], state = 'policies', noRows: string[] = []) => ({
  schemaUsage: true,
  owner: false,
  privileges,
  columnPrivileges: [],
  rows: { state, noRows },
})
const web = { left: 'web_staging', right: 'web' }
const oneSide = {
  ...head,
  limits: undefined,
  source: undefined,
  pgMajor: 17,
  complete: true,
  notCompared: 0,
  tablesWithRowSecurity: 3,
}
const protects = { withoutRowSecurity: 0, pastPolicies: 0, pastPoliciesAlone: 0 }
const relationSide = {
  kind: 'table',
  owner: 'app_owner',
  schemaOwner: 'app_owner',
  rowSecurity: true,
  forced: true,
  securityInvoker: false,
  parents: { total: 0, items: [] },
}
const comparison = {
  left: oneSide,
  right: {
    ...oneSide,
    targetId: ulid('tgt', 2),
    pgMajor: 18,
    schemasNotCovered: [],
    notCompared: 1,
  },
  limits: ['schemas_not_covered', 'matched_by_name', 'versions_differ'],
  same: false,
  compared: { roles: 6, relations: 40 },
  weaker: {
    left: { ...protects, pastPoliciesAlone: 1 },
    right: { ...protects, withoutRowSecurity: 2, pastPolicies: 1 },
  },
  rolesOnOneSide: { left: { total: 1, items: [role] }, right: { total: 0, items: [] } },
  schemasOnOneSide: { left: names(), right: names('drafts') },
  relationsOnOneSide: {
    left: { total: 0, items: [] },
    right: { total: 300, items: [{ schema: 'public', name: 'extra' }] },
  },
  roles: {
    total: 1,
    items: [
      {
        role: web,
        differs: [
          'past_policies',
          'standouts',
          'connect',
          'creates_roles',
          'can_switch_to',
          'uses_rights_of',
          'uses_rights_after_switching',
          'new_tables',
        ],
        left: { login: true, connect: true, createsRoles: false, standouts: [] },
        right: {
          login: true,
          connect: false,
          createsRoles: true,
          standouts: role.standouts.slice(0, 1),
        },
        pastPolicies: {
          total: 2,
          items: [
            { schema: 'public', name: 'notes', left: 'held_by_policies', right: 'elsewhere' },
          ],
        },
        canSwitchTo: { onlyLeft: names(), onlyRight: names('service') },
        usesRightsOf: { onlyLeft: names('pg_checkpoint'), onlyRight: names() },
        usesRightsAfterSwitching: { onlyLeft: names(), onlyRight: names('pg_monitor') },
        canGrant: { onlyLeft: names(), onlyRight: names() },
        canSetPasswordOf: { onlyLeft: names(), onlyRight: names() },
        newTables: {
          onlyLeft: {
            total: 4,
            items: [
              {
                createdBy: 'app_owner',
                schema: null,
                except: names('archive'),
                privileges: ['SELECT'],
              },
            ],
          },
          onlyRight: { total: 0, items: [] },
        },
      },
    ],
  },
  schemas: {
    total: 1,
    items: [
      {
        name: 'archive',
        differs: ['owner', 'usage'],
        left: { owner: 'app_owner' },
        right: { owner: 'boss' },
        usage: { onlyLeft: names(), onlyRight: names('web') },
      },
    ],
  },
  rights: {
    total: 2,
    items: [
      {
        roles: { total: 1, items: [web] },
        left: {
          usableByName: true,
          asItself: rights(['SELECT', 'TRUNCATE'], 'policies', ['SELECT']),
          bySwitching: { total: 0, items: [] },
        },
        right: {
          usableByName: true,
          asItself: null,
          bySwitching: { total: 3, items: [{ role: 'service', held: rights(['SELECT'], 'off') }] },
        },
        onlyPolicies: false,
        relations: { total: 120, items: [{ schema: 'public', name: 'notes' }] },
      },
    ],
  },
  relations: {
    total: 1,
    items: [
      {
        schema: 'public',
        name: 'notes',
        differs: ['row_security', 'policies', 'parents'],
        left: relationSide,
        right: {
          ...relationSide,
          rowSecurity: false,
          parents: { total: 1, items: [{ schema: 'public', name: 'all_notes' }] },
        },
        policies: {
          onlyLeft: ['own_office'],
          onlyRight: [],
          changed: [{ name: 'own_rows', differs: ['roles', 'text'] }],
        },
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
        left: {
          owner: 'app_owner',
          trigger: false,
          everyRole: true,
          callers: names('web'),
          withoutUsage: names('web'),
        },
        right: null,
      },
    ],
  },
  source: 'live',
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
  api.on('POST', '/access-comparisons', ok('createDatabaseAccessComparison', comparison))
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

  it('compares two databases and names both sides in every line', async () => {
    const out = await run(
      'compare',
      target,
      'shop/app/production',
      '--role-pair',
      'web_staging=web',
    )
    expect(api.requests.at(-1)?.body).toEqual({
      left: { target },
      right: { target: 'shop/app/production' },
      rolePairs: [web],
    })
    for (const line of [
      'On both sides: 6 roles, 40 tables and views',
      '- web_staging / web',
      'reads public.notes: left the policies decide, right past the policies by another way',
      'and past the policies of 1 more on one side only',
      'left:  nothing stands out',
      'right: ignores every row policy, after SET ROLE service',
      'may connect: left yes, right no',
      'can take on only on the right: service',
      'creates roles: left no, right yes',
      'uses the rights of only on the left: pg_checkpoint',
      'on new tables of app_owner in any schema except archive only on the left: SELECT',
      'and 3 more kinds of new tables only on the left',
      'Row security is off on the right for 2 tables that have it on the left.',
      '1 schema, table, view or function on the right was not compared: the other side',
      '1 role reads past the policies of a table on the right, but not of that table on the left.',
      'uses after SET ROLE the rights of only on the right: pg_monitor',
      '- archive',
      'owner: left app_owner, right boss',
      'USAGE held by only on the right: web',
      '- schemas on the right: drafts',
      'its rows also show through: left no other table, right public.all_notes',
      'row security is off on the right, so its policies have no effect there',
      '1 role without a counterpart reads past row policies on the left.',
      'the policies decide, no row for SELECT, no policy applies to TRUNCATE',
      'roles on the left: web (stands out, reads past row policies)',
      '- web_staging / web on public.notes and 119 more',
      'right: after SET ROLE service: SELECT; every row, row security is off',
      'right: and after SET ROLE to 2 more roles',
      'Showing 1 of 2 differences in rights.',
      'row security: left on, right off',
      'policies only on the left: own_office',
      'policy own_rows: not the same roles, condition',
      'left:  runs as app_owner, EXECUTE held by every role',
      'right: none that runs with the rights of its owner',
      '- tables and views on the right: public.extra and 299 more',
      'anything in the schemas outside the managed ones: left legacy; right none',
      'MAINTAIN, which only one of the two PostgreSQL versions knows',
    ]) {
      expect(out).toContain(line)
    }
    expect(out).not.toContain('No difference')
  })

  it('does not say that nothing differs when a part was not compared', async () => {
    const none = { total: 0, items: [] }
    const nobody = { total: 0, names: [] }
    api.on(
      'POST',
      '/access-comparisons',
      ok('createDatabaseAccessComparison', {
        ...comparison,
        same: false,
        limits: ['policy_texts_not_read'],
        rolesOnOneSide: { left: none, right: none },
        schemasOnOneSide: { left: nobody, right: nobody },
        relationsOnOneSide: { left: none, right: none },
        roles: none,
        schemas: none,
        rights: none,
        relations: none,
        functions: none,
      }),
    )
    const out = await run('compare', target, target)
    expect(out).toContain('No difference found, but not everything was compared.')
    expect(out).toContain(
      'whether the condition of a policy is the same where it could not be read',
    )
  })

  it('says of a catalog that was cut that a difference can be only unread', async () => {
    const same = { ...relationSide, rowSecurity: true }
    const service = { total: 1, items: [{ role: 'x', held: rights(['SELECT'], 'policies') }] }
    const reads = { usableByName: true, asItself: null, bySwitching: service }
    api.on(
      'POST',
      '/access-comparisons',
      ok('createDatabaseAccessComparison', {
        ...comparison,
        limits: ['list_incomplete'],
        right: { ...comparison.right, complete: false, tablesWithRowSecurity: 0 },
        left: { ...comparison.left, tablesWithRowSecurity: 0 },
        rights: { total: 1, items: [{ ...comparison.rights.items[0], left: reads, right: reads }] },
        relations: {
          total: 1,
          items: [{ ...comparison.relations.items[0], left: same, right: same }],
        },
      }),
    )
    const out = await run('compare', target, target)
    expect(out).toContain('The catalog on the right was too large to read to the end')
    expect(out).toContain('can be only unread')
    expect(out).toContain(
      'the right was not read to the end, so what is missing there is not known',
    )
    expect(out).not.toContain('No table has row security')
    // Nothing was left out of the list: the two roles only share their name.
    expect(out).toContain('the names are the same, the roles are not')
    expect(out).not.toContain('among those not shown here')
  })

  it('refuses a pair of roles it cannot read', async () => {
    const r = await api.cli(['schema', 'access', 'compare', target, target, '--role-pair', 'web'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--role-pair takes <left role>=<right role>.')
  })

  it('fails on a role that does not exist', async () => {
    const r = await api.cli(['schema', 'access', 'role', target, 'nobody'])
    expect(r.code).not.toBe(0)
    expect(r.stderr + r.stdout).toContain('NOT_FOUND')
  })
})
