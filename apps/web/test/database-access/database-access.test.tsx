import '@testing-library/jest-dom/vitest'
import { ACTIONS, BUILT_IN_ROLES, type PermissionRule } from '@exponetdb/contracts'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  accessSearch,
  relationSuffix,
  roleSuffix,
} from '../../src/features/database-access/search.ts'
import {
  AGO,
  HOSTILE,
  mountOps,
  NOW,
  OpsWorld,
  project,
  TARGET,
  withDefaults,
} from '../target-pages/support.tsx'

/**
 * The page "Database access": who gets past the ordinary checks stands first, what is not known
 * right below, and every state of the read is named as what it is.
 */

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PAGE = `/t/${TARGET}/access`
const ALL = /\/access$/
const ROLE = /\/access\/roles\//
const RELATION = /\/access\/relations\//

const names = (...list: string[]) => ({ total: list.length, names: list })
const none = { total: 0, items: [] }
const LIMITS = ['policy_text_not_judged', 'connection_rules_not_read', 'schemas_not_covered']

const head = (over: Record<string, unknown> = {}) => ({
  targetId: 'tgt_00000000000000000000000002',
  database: 'shop',
  source: 'live',
  observedAt: NOW(),
  limits: LIMITS,
  schemasNotCovered: ['reporting'],
  ...over,
})

const role = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  login: true,
  usedByExponetdb: false,
  connect: true,
  standouts: [],
  canSwitchTo: names(),
  canGrantItself: names(),
  canSetPasswordOf: names(),
  oneStepFromStandingOut: names(),
  reads: 0,
  changes: 0,
  readsPastPolicies: 0,
  readsPastPoliciesElsewhere: 0,
  ...over,
})

const standout = (kind: string, over: Record<string, unknown> = {}) => ({
  kind,
  bySwitchingTo: null,
  through: [],
  tables: null,
  ...over,
})

const database = (roles: unknown[], over: Record<string, unknown> = {}) => ({
  ...head(over),
  relations: 12,
  tablesWithRowSecurity: 3,
  roles,
})

const reach = (over: Record<string, unknown> = {}) => ({
  owner: false,
  schemaUsage: true,
  privileges: ['SELECT'],
  columnPrivileges: [],
  ways: [{ kind: 'grant', through: [], privileges: ['SELECT'], columns: [] }],
  rows: { state: 'off', because: null, commands: [], notHeldBack: [] },
  ...over,
})

const held = (over: Record<string, unknown> = {}) =>
  reach({
    rows: {
      state: 'policies',
      because: null,
      commands: [
        { command: 'SELECT', noRows: false, policies: ['own_rows'] },
        { command: 'DELETE', noRows: true, policies: [] },
      ],
      notHeldBack: ['TRUNCATE'],
    },
    ...over,
  })

const roleAccess = (over: Record<string, unknown> = {}) => ({
  ...head(),
  role: role('app', { reads: 2, readsPastPoliciesElsewhere: 1, canSwitchTo: names('owner') }),
  relations: {
    total: 2,
    items: [
      {
        schema: 'public',
        name: 'orders',
        kind: 'table',
        usableByName: true,
        asItself: held(),
        bySwitching: {
          total: 3,
          items: [
            {
              role: 'owner',
              reach: reach({
                owner: true,
                privileges: [],
                ways: [{ kind: 'owner', through: [], privileges: [], columns: [] }],
                rows: { state: 'bypassed', because: 'owner', commands: [], notHeldBack: [] },
              }),
            },
          ],
        },
        leadsPast: none,
      },
      {
        schema: 'public',
        name: 'all_orders',
        kind: 'view',
        usableByName: true,
        asItself: reach({
          rows: { state: 'not_applicable', because: null, commands: [], notHeldBack: [] },
        }),
        bySwitching: none,
        leadsPast: { total: 1, items: [{ schema: 'public', name: 'orders' }] },
      },
    ],
  },
  functions: {
    total: 1,
    items: [
      {
        schema: 'public',
        name: 'close_day',
        arguments: 'date',
        owner: 'postgres',
        bySwitchingTo: null,
        schemaUsage: true,
        trigger: false,
        ownerStandouts: ['superuser'],
      },
    ],
  },
  newTables: [{ createdBy: 'owner', schema: null, privileges: ['SELECT'] }],
  ...over,
})

const relationAccess = (over: Record<string, unknown> = {}) => ({
  ...head(),
  relation: {
    schema: 'public',
    name: 'orders',
    kind: 'table',
    owner: 'owner',
    schemaOwner: 'postgres',
    rowSecurity: true,
    forced: false,
  },
  roles: {
    total: 1,
    items: [{ role: 'app', login: true, usableByName: true, asItself: held(), bySwitching: none }],
  },
  views: {
    total: 1,
    items: [
      {
        schema: 'public',
        name: 'all_orders',
        kind: 'view',
        on: { schema: 'public', name: 'orders', kind: 'table' },
        runsAs: 'owner',
        rightsOf: 'owner',
        rows: 'bypassed',
        through: [],
        readers: names('app'),
        writers: names(),
      },
    ],
  },
  parents: none,
  children: none,
  sharesChildren: none,
  functions: none,
  ...over,
})

function world(): OpsWorld {
  const w = new OpsWorld()
  project(w)
  w.sample(TARGET)
  withDefaults(w)
  return w
}

const list = async (name: string): Promise<HTMLElement> =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-roles="${name}"]`)
    if (el === null) throw new Error(`no list ${name} yet`)
    return el
  })

describe('the addresses of the page', () => {
  it('keeps one role or one table, never both, and drops what the API would refuse', () => {
    expect(accessSearch({ role: 'app', relation: 'public.orders' })).toEqual({
      role: 'app',
      relation: undefined,
    })
    expect(accessSearch({ relation: 'public.orders' }).relation).toBe('public.orders')
    expect(accessSearch({ role: 'x'.repeat(64) }).role).toBeUndefined()
    expect(accessSearch({ relation: 'x' }).relation).toBeUndefined()
    expect(accessSearch({ role: '' })).toEqual({ role: undefined, relation: undefined })
  })

  it('quotes and encodes a name so that it stays one name', () => {
    expect(roleSuffix('a&relation=b c')).toBe('/access?role=a%26relation%3Db%20c')
    expect(decodeURIComponent(relationSuffix({ schema: 'a.b', name: 'c"d' }))).toBe(
      '/access?relation="a.b"."c""d"',
    )
  })
})

describe('every role', () => {
  const roles = [
    role('postgres', { standouts: [standout('superuser')], reads: 12, changes: 12 }),
    role('importer', {
      login: false,
      standouts: [
        standout('owns_tables_with_policies', { tables: 2 }),
        standout('bypass_rls', { bySwitchingTo: 'maintenance', through: ['team'] }),
      ],
    }),
    role('helpdesk', { oneStepFromStandingOut: names('postgres') }),
    role('reporter', { reads: 4, readsPastPoliciesElsewhere: 2 }),
    role('visitor', { reads: 1 }),
  ]

  it('names who stands out first, then what is not known, then the list', async () => {
    const w = world().on('GET', ALL, database(roles))
    mountOps(PAGE, w)
    const out = await list('standouts')
    expect(
      screen.getByRole('heading', { name: '2 roles have a right that stands out' }),
    ).toBeVisible()
    expect(within(out).getAllByRole('link')[0]).toHaveTextContent('postgres')
    expect(out.textContent).toContain('Superuser, no check applies')
    expect(out.textContent).toContain('Owns tables whose policies do not hold the owner (2)')
    expect(out.textContent).toContain(
      'Ignores every row policy, after SET ROLE maintenance, through team',
    )
    expect(out.textContent).toContain('Does not log in itself')
    expect(out.textContent).not.toContain('visitor')
    expect((await list('near')).textContent).toContain(
      'Can make itself a member of a role that stands out, or set its password: postgres',
    )
    const around = await list('elsewhere')
    expect(around.textContent).toContain('reporter')
    expect(around.textContent).toContain('Sees rows of 2 tables past their policies')
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual([
      '2 roles have a right that stands out',
      'Gets past row policies by another way',
      'Not known from here',
      'Look at one table',
      'Compare with another environment',
      'All roles',
    ])
    expect(screen.getByText(/Anything in the schemas outside the managed ones/)).toHaveTextContent(
      'reporting',
    )
    expect(w.callsTo('GET', ALL)).toHaveLength(1)
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('puts the roles ExponetDB itself uses behind those of the person, and says what they are', async () => {
    const own = role('watcher', { usedByExponetdb: true, standouts: [standout('superuser')] })
    const theirs = role('importer', { standouts: [standout('bypass_rls')] })
    mountOps(PAGE, world().on('GET', ALL, database([own, theirs])))
    const items = [...(await list('standouts')).children].map((li) => li.textContent)
    expect(items[0]).toContain('importer')
    expect(items[0]).not.toContain('ExponetDB itself')
    expect(items[1]).toContain('watcher')
    expect(items[1]).toContain('ExponetDB itself logs in with it')
  })

  it('says so when no role stands out, and still names what is not known', async () => {
    mountOps(PAGE, world().on('GET', ALL, database([role('visitor')])))
    expect(
      await screen.findByRole('heading', { name: 'No role has one of the rights that stand out' }),
    ).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Not known from here' })).toBeVisible()
  })

  it('names every way past policies of a role, also of one that stands out for something else', async () => {
    mountOps(
      PAGE,
      world().on(
        'GET',
        ALL,
        database([
          role('monitor', {
            standouts: [standout('reads_query_texts')],
            readsPastPoliciesElsewhere: 3,
          }),
        ]),
      ),
    )
    const out = await list('standouts')
    expect(out.textContent).toContain('Sees the statements of every role')
    expect(out.textContent).toContain('Sees rows of 3 tables past their policies')
  })

  it('names who can change data, the most first, also of a role that stands out', async () => {
    mountOps(
      PAGE,
      world().on(
        'GET',
        ALL,
        database([
          role('monitor', { standouts: [standout('reads_query_texts')], changes: 12 }),
          role('half', { changes: 6 }),
          role('app', { changes: 11 }),
          role('visitor'),
        ]),
      ),
    )
    const changing = await list('changes')
    expect(
      within(changing)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'appMay change 11 of 12 tables and views',
      'halfMay change 6 of 12 tables and views',
    ])
    expect((await list('standouts')).textContent).toContain('May change 12 of 12 tables and views')
  })

  it('counts a cut list and shows the rest on request', async () => {
    const many = Array.from({ length: 130 }, (_, n) =>
      role(`near_${n}`, { oneStepFromStandingOut: names('postgres') }),
    )
    mountOps(PAGE, world().on('GET', ALL, database(many)))
    const near = await list('near')
    expect(near.children).toHaveLength(20)
    expect(screen.getByText('Showing 20 of 130.')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect(near.children).toHaveLength(120)
    expect(screen.getByText('Showing 120 of 130.')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect(near.children).toHaveLength(130)
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  })

  it('finds a role by name, and an empty result offers the way back', async () => {
    const user = userEvent.setup()
    mountOps(PAGE, world().on('GET', ALL, database(roles)))
    const field = await screen.findByRole('searchbox', { name: 'Find a role' })
    await user.type(field, 'VISI')
    const table = screen.getByRole('table', { name: 'Roles of this database' })
    expect(
      within(table)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['visitor'])
    await user.type(field, 'zzz')
    expect(screen.getByText('No role matches')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /filter/i }))
    expect(screen.getByRole('table', { name: 'Roles of this database' })).toBeVisible()
  })

  it('goes to one table by its typed name and asks for a schema when there is none', async () => {
    const user = userEvent.setup()
    const w = world().on('GET', ALL, database(roles)).on('GET', RELATION, relationAccess())
    const { router } = mountOps(PAGE, w)
    const field = await screen.findByRole('textbox', { name: 'Table or view, with its schema' })
    await user.type(field, 'orders{Enter}')
    expect(screen.getByRole('alert')).toHaveTextContent('Write the schema, a dot and the name.')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    await user.clear(field)
    await user.type(field, 'public.orders{Enter}')
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ relation: 'public.orders' }),
    )
    await list('reach')
    expect(w.callsTo('GET', RELATION)[0]?.url).toContain('/access/relations/public.orders')
  })

  it('a failed read is shown as failed with its code, never as "no role stands out"', async () => {
    mountOps(PAGE, world().fail('GET', ALL, 503, 'TARGET_UNREACHABLE'))
    expect((await screen.findAllByText(/TARGET_UNREACHABLE/)).length).toBeGreaterThan(0)
    expect(screen.queryByText('No role has one of the rights that stand out')).toBeNull()
  })

  it('a refused read names the permissions it needs', async () => {
    mountOps(PAGE, world().fail('GET', ALL, 403, 'FORBIDDEN'))
    expect(await screen.findByText(/diagnostics\.read, schema\.read/)).toBeVisible()
  })

  it('an old read shows its age and is read again on request only', async () => {
    const user = userEvent.setup()
    const w = world().on('GET', ALL, () => ({
      status: 200 as const,
      body: database(roles, { observedAt: AGO(3.5 * 3_600_000) }),
    }))
    mountOps(PAGE, w)
    await list('standouts')
    expect(document.body.textContent).toMatch(/3 (h|hr|hours?) ago/)
    expect(w.callsTo('GET', ALL)).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    await waitFor(() => expect(w.callsTo('GET', ALL)).toHaveLength(2))
  })

  it('a partial read names what is missing', async () => {
    mountOps(
      PAGE,
      world().on('GET', ALL, database(roles, { limits: [...LIMITS, 'list_incomplete'] })),
    )
    await list('standouts')
    expect(document.body.textContent).toContain('roles and ways beyond what one read holds')
    expect(document.body.textContent).toContain('The rest of a catalog too large to read')
  })

  it('shows a hostile role name as text and links to that very name', async () => {
    const w = world()
      .on('GET', ALL, database([role(HOSTILE, { standouts: [standout('superuser')] })]))
      .on('GET', ROLE, roleAccess())
    const { router } = mountOps(PAGE, w)
    const out = await list('standouts')
    expect(document.querySelector('script')).toBeNull()
    await userEvent.click(within(out).getByRole('link'))
    await waitFor(() => expect(router.state.location.search).toMatchObject({ role: HOSTILE }))
  })
})

describe('one role', () => {
  it('shows the ways past policies, then each table with rights, rows and reason', async () => {
    const w = world().on('GET', ROLE, roleAccess())
    mountOps(`${PAGE}?role=app`, w)
    expect(await screen.findByRole('heading', { name: 'Role app' })).toBeVisible()
    expect(await screen.findByText('It has none of the rights that stand out.')).toBeVisible()
    expect(document.querySelector('[data-list="past"]')?.textContent).toBe(
      'public.all_orders shows rows of public.orders',
    )
    const table = screen.getByRole('table', { name: 'Tables and views this role reaches' })
    const rows = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => r.textContent ?? '')
    expect(rows).toHaveLength(3)
    expect(rows[0]).toContain('As itself')
    expect(rows[0]).toContain('SELECT: policy own_rowsDELETE: no row, no policy allows it')
    expect(rows[0]).toContain('TRUNCATE: no policy applies')
    expect(rows[0]).toContain('Granted to it')
    expect(rows[1]).toContain('After SET ROLE owner')
    expect(rows[1]).toContain('Only what an owner may change')
    expect(rows[1]).toContain('None until it gives itself the right')
    // The two roles the answer left out are counted, not dropped.
    expect(rows[1]).toContain('2 more roles it can take on reach it.')
    expect(rows[2]).toContain('No row policies of its own')
    expect(document.body.textContent).toContain('Superuser, no check applies')
    expect(document.querySelector('[data-list="new-tables"]')?.textContent).toBe(
      'SELECT on a table that owner creates in any schema',
    )
    expect(w.callsTo('GET', ROLE)[0]?.url).toContain('/access/roles/app')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it.each([
    ['SELECT', 'Every row, policies do not hold the owner'],
    ['TRIGGER', 'None, no right to read or change rows'],
  ])('says for a role that holds %s which rows that reaches', async (privilege, text) => {
    const [orders] = roleAccess().relations.items
    const past = { state: 'bypassed', because: 'owner', commands: [], notHeldBack: [] }
    const items = [
      { ...orders, asItself: reach({ privileges: [privilege], rows: past }), bySwitching: none },
    ]
    mountOps(
      `${PAGE}?role=app`,
      world().on('GET', ROLE, roleAccess({ relations: { total: 1, items } })),
    )
    expect(await screen.findByText(text)).toBeVisible()
  })

  it('says "empty" only after a successful read, and counts what the answer cut', async () => {
    mountOps(`${PAGE}?role=app`, world().on('GET', ROLE, roleAccess({ relations: none })))
    expect(
      await screen.findByText('It reaches no table or view of the managed schemas'),
    ).toBeVisible()
    cleanup()
    const full = roleAccess()
    mountOps(
      `${PAGE}?role=app`,
      world().on('GET', ROLE, { ...full, relations: { ...full.relations, total: 900 } }),
    )
    expect(
      await screen.findByText(/The answer holds 2 of the 900 tables and views it reaches/),
    ).toBeVisible()
  })

  it('draws long lists step by step and counts the rest', async () => {
    const [, view] = roleAccess().relations.items
    const many = Array.from({ length: 300 }, (_, i) => `t${i}`)
    const items = many.map((name) => ({
      ...view,
      name,
      leadsPast: {
        total: 20,
        items: many.slice(0, 20).map((n) => ({ schema: 'public', name: n })),
      },
    }))
    const newTables = many.map((createdBy) => ({ createdBy, schema: null, privileges: ['SELECT'] }))
    mountOps(
      `${PAGE}?role=app`,
      world().on(
        'GET',
        ROLE,
        roleAccess({
          role: role('app', { canSwitchTo: { total: 400, names: many.slice(0, 100) } }),
          relations: { total: 300, items },
          newTables,
          schemasNotCovered: many,
        }),
      ),
    )
    await screen.findByRole('heading', { name: 'Past the row policies by another way' })
    const past = () => document.querySelectorAll('[data-list="past"] > li')
    expect(past()).toHaveLength(50)
    expect(past()[0]?.textContent).toContain('Show more (10 left)')
    expect(document.querySelectorAll('[data-list="new-tables"] > li')).toHaveLength(50)
    expect(screen.getByRole('button', { name: 'Show more (290 left)' })).toBeVisible()
    // What the page holds back and what the answer left out are two numbers.
    const facts = screen.getByLabelText('Facts about this role')
    expect(facts.textContent).toContain(
      'Show more (90 left) and 300 more that this answer leaves out',
    )
    await userEvent.click(within(facts).getByRole('button', { name: 'Show more (90 left)' }))
    expect(within(facts).getAllByRole('link')).toHaveLength(100)
    expect(within(facts).queryByRole('button')).toBeNull()
    expect(facts.textContent).toContain('and 300 more')
  })

  it('shows a name of the longest kind whole, and arguments on request', async () => {
    const long = { schema: 's'.repeat(63), name: 'n'.repeat(63) }
    const { relations, functions } = roleAccess()
    const [table] = relations.items
    const [fn] = functions.items
    mountOps(
      `${PAGE}?role=app`,
      world().on(
        'GET',
        ROLE,
        roleAccess({
          relations: { total: 1, items: [{ ...table, ...long, bySwitching: none }] },
          functions: {
            total: 1,
            items: [
              { ...fn, arguments: 'integer, '.repeat(40), trigger: true, schemaUsage: false },
            ],
          },
        }),
      ),
    )
    expect(await screen.findByRole('link', { name: `${long.schema}.${long.name}` })).toBeVisible()
    const shown = screen.getByRole('table', { name: /Functions that run/ })
    expect(shown.textContent).toContain('Not attach by name')
    expect(within(shown).getByRole('button', { name: /Show all/ })).toBeVisible()
  })

  it('a role without USAGE on the schema is not said to see rows', async () => {
    const relations = {
      total: 1,
      items: [
        {
          schema: 'private',
          name: 'notes',
          kind: 'table',
          usableByName: false,
          asItself: reach({ schemaUsage: false }),
          bySwitching: none,
          leadsPast: none,
        },
      ],
    }
    mountOps(`${PAGE}?role=app`, world().on('GET', ROLE, roleAccess({ relations })))
    const table = await screen.findByRole('table', { name: 'Tables and views this role reaches' })
    expect(table.textContent).toContain('Not by name: no USAGE on the schema')
    expect(table.textContent).not.toMatch(/every row/i)
  })

  it('a view the role cannot name is not a way past policies', async () => {
    const [, view] = roleAccess().relations.items
    const relations = { total: 1, items: [{ ...view, usableByName: false }] }
    mountOps(
      `${PAGE}?role=app`,
      world().on('GET', ROLE, roleAccess({ role: role('app'), relations })),
    )
    await screen.findByRole('table', { name: 'Tables and views this role reaches' })
    expect(document.querySelector('[data-list="past"]')).toBeNull()
  })

  it('says that ways past policies can be missing when the answer was cut', async () => {
    const [table] = roleAccess().relations.items
    mountOps(
      `${PAGE}?role=app`,
      world().on('GET', ROLE, roleAccess({ relations: { total: 2500, items: [table] } })),
    )
    expect(
      await screen.findByRole('heading', { name: 'Past the row policies by another way' }),
    ).toBeVisible()
    expect(screen.getByText(/^Looked for in 1 of the 2,?500 tables and views/)).toBeVisible()
  })

  it('keeps two tables apart whose names look alike', async () => {
    const [table] = roleAccess().relations.items
    const relations = {
      total: 2,
      items: [
        { ...table, bySwitching: none, schema: 'a.b', name: 'c' },
        { ...table, bySwitching: none, schema: 'a', name: 'b.c' },
      ],
    }
    mountOps(`${PAGE}?role=app`, world().on('GET', ROLE, roleAccess({ relations })))
    const shown = await screen.findByRole('table', { name: 'Tables and views this role reaches' })
    expect(within(shown).getByRole('link', { name: '"a.b"."c"' })).toBeVisible()
    expect(within(shown).getByRole('link', { name: '"a"."b.c"' })).toBeVisible()
    await userEvent.type(screen.getByRole('searchbox'), 'a.b.c')
    expect(within(shown).getAllByRole('link')).toHaveLength(2)
  })

  it('names the schemas a default privilege stands for', async () => {
    const newTables = [
      { createdBy: 'owner', schema: 'public', privileges: ['INSERT'] },
      { createdBy: 'owner', schema: null, privileges: ['SELECT'] },
    ]
    mountOps(`${PAGE}?role=app`, world().on('GET', ROLE, roleAccess({ newTables })))
    await screen.findByRole('heading', { name: 'What it gets on new tables' })
    expect(document.querySelector('[data-list="new-tables"]')?.textContent).toBe(
      'INSERT on a table that owner creates in publicSELECT on a table that owner creates in any other schema',
    )
  })

  it('a failed read of a role keeps the name and shows the failure', async () => {
    mountOps(`${PAGE}?role=gone`, world().fail('GET', ROLE, 404, 'NOT_FOUND'))
    expect(await screen.findByRole('heading', { name: 'Role gone' })).toBeVisible()
    expect((await screen.findAllByText(/NOT_FOUND/)).length).toBeGreaterThan(0)
    expect(screen.getByRole('link', { name: 'Back to all roles' })).toHaveAttribute('href', PAGE)
  })

  it('an old and partial read of a role says both', async () => {
    mountOps(
      `${PAGE}?role=app`,
      world().on(
        'GET',
        ROLE,
        roleAccess({ observedAt: AGO(3.5 * 3_600_000), limits: ['list_incomplete'] }),
      ),
    )
    await screen.findByText('It has none of the rights that stand out.')
    expect(document.body.textContent).toMatch(/3 (h|hr|hours?) ago/)
    expect(document.body.textContent).toContain('The rest of a catalog too large to read')
  })
})

describe('one table', () => {
  it('shows who reaches it and why, then the other ways to its rows', async () => {
    const w = world().on('GET', RELATION, relationAccess())
    mountOps(`${PAGE}?relation=public.orders`, w)
    const reached = await list('reach')
    expect(screen.getByRole('heading', { name: 'Who can use public.orders' })).toBeVisible()
    expect(document.body.textContent).toContain('On, but not for the owner')
    expect(reached.textContent).toContain('SELECT: policy own_rows')
    const views = screen.getByRole('table', { name: 'Views' })
    expect(views.textContent).toContain('The owner, owner')
    expect(views.textContent).toContain('None hold it')
    expect(within(views).getByText('No role')).toBeVisible()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('holds back what many roles and many ways would draw at once, and counts it', async () => {
    const [view] = relationAccess().views.items
    const switching = Array.from({ length: 20 }, (_, i) => ({ role: `r${i}`, reach: reach() }))
    mountOps(
      `${PAGE}?relation=public.orders`,
      world().on(
        'GET',
        RELATION,
        relationAccess({
          roles: {
            total: 1,
            items: [
              {
                role: 'app',
                login: true,
                usableByName: true,
                asItself: held(),
                bySwitching: { total: 25, items: switching },
              },
            ],
          },
          views: { total: 500, items: Array.from({ length: 100 }, () => view) },
        }),
      ),
    )
    const roles = await list('reach')
    expect(within(roles).getAllByText(/After SET ROLE/)).toHaveLength(2)
    // What the page holds back and what the answer left out are two numbers.
    expect(roles.textContent).toContain('5 more roles it can take on reach it.')
    await userEvent.click(
      within(roles).getByRole('button', { name: 'Show 18 more roles it can take on' }),
    )
    expect(within(roles).getAllByText(/After SET ROLE/)).toHaveLength(20)
    expect(within(roles).queryByRole('button')).toBeNull()
    const views = screen.getByRole('table', { name: /iews/ })
    expect(within(views).getAllByRole('row')).toHaveLength(21)
    expect(screen.getByText('Showing 20 of 500.')).toBeVisible()
  })

  it('names a copy as not known and an empty list of ways as none', async () => {
    const copy = relationAccess()
    const [view] = copy.views.items
    mountOps(
      `${PAGE}?relation=public.orders`,
      world().on(
        'GET',
        RELATION,
        relationAccess({ views: { total: 40, items: [{ ...view, runsAs: 'copy' }] } }),
      ),
    )
    const views = await screen.findByRole('table', { name: 'Views' })
    expect(views.textContent).toContain('A copy, refreshed as owner')
    expect(views.textContent).toContain('Not known, a copy')
    expect(document.body.textContent).toContain('Showing 1 of 40.')
    cleanup()
    mountOps(
      `${PAGE}?relation=public.orders`,
      world().on('GET', RELATION, relationAccess({ views: none, roles: none })),
    )
    expect(
      await screen.findByText('No view, no other table and no function leads to it'),
    ).toBeVisible()
    expect(screen.getByText('No role reaches it')).toBeVisible()
  })

  it('says of a view with the rights of the caller that those count', async () => {
    const [view] = relationAccess().views.items
    mountOps(
      `${PAGE}?relation=public.orders`,
      world().on(
        'GET',
        RELATION,
        relationAccess({
          views: {
            total: 1,
            items: [{ ...view, runsAs: 'caller', rightsOf: null, rows: null }],
          },
        }),
      ),
    )
    const views = await screen.findByRole('table', { name: 'Views' })
    expect(views.textContent).toContain('Whoever asks')
    expect(views.textContent).toContain('Those of whoever asks')
  })

  it('a failed read of a table says so', async () => {
    mountOps(`${PAGE}?relation=public.gone`, world().fail('GET', RELATION, 429, 'RATE_LIMITED'))
    expect((await screen.findAllByText(/RATE_LIMITED/)).length).toBeGreaterThan(0)
    expect(screen.queryByText('No role reaches it')).toBeNull()
  })

  it('an old and partial read of a table says both', async () => {
    mountOps(
      `${PAGE}?relation=public.orders`,
      world().on(
        'GET',
        RELATION,
        relationAccess({ observedAt: AGO(3.5 * 3_600_000), limits: ['list_incomplete'] }),
      ),
    )
    await list('reach')
    expect(document.body.textContent).toMatch(/3 (h|hr|hours?) ago/)
    expect(document.body.textContent).toContain('The rest of a catalog too large to read')
  })
})

it('leads nobody who can open a database to a refusal: every role holds what the answers need', () => {
  const needed = (['database_access.get', 'schema.object.get'] as const).map((action) => {
    const rule: PermissionRule = ACTIONS[action].permission
    return rule.kind === 'fixed' ? rule.permission : rule.kind
  })
  expect(needed).toEqual(['diagnostics.read', 'schema.read'])
  // The menu of a database is the same for every role. A role without one of the two would need
  // an entry that hides, as the menu of the installation does.
  for (const [role, { permissions }] of Object.entries(BUILT_IN_ROLES)) {
    if ((permissions as readonly string[]).includes('targets.read')) {
      expect(permissions, role).toEqual(expect.arrayContaining(needed))
    }
  }
})
