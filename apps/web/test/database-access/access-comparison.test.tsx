import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  accessCompareSearch,
  compareSuffix,
  pairsOf,
} from '../../src/features/database-access/search.ts'
import { chunksForPath } from '../../src/lib/i18n/chunks.ts'
import { safeReturnTo } from '../../src/lib/navigation/links.ts'
import {
  HOSTILE,
  mountOps,
  NOW,
  OpsWorld,
  PROD_TARGET,
  project,
  TARGET,
  withDefaults,
} from '../target-pages/support.tsx'

/**
 * Who may do what in the databases of two environments: the answer first, both sides under the
 * names of their environments, and what was not compared on the page. Nothing is asked before an
 * environment of the project is chosen.
 */
vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PAGE = `/t/${TARGET}/access/compare`
const COMPARISONS = /\/api\/v1\/access-comparisons$/

const names = (...list: string[]) => ({ total: list.length, names: list })
const none = { total: 0, items: [] }
const nobodyThere = { left: names(), right: names() }
const nobody = { onlyLeft: names(), onlyRight: names() }

const place = (over: Record<string, unknown> = {}) => ({
  targetId: 'tgt_00000000000000000000000002',
  database: 'shop',
  pgMajor: 17,
  complete: true,
  schemasNotCovered: [],
  notCompared: 0,
  tablesWithRowSecurity: 3,
  observedAt: NOW(),
  ...over,
})

const equal = { withoutRowSecurity: 0, pastPolicies: 0, pastPoliciesAlone: 0 }
const comparison = (over: Record<string, unknown> = {}) => ({
  left: place(),
  right: place({ schemasNotCovered: ['reporting'] }),
  limits: ['policy_text_not_judged', 'schemas_not_covered', 'matched_by_name'],
  same: false,
  compared: { roles: 4, relations: 12 },
  weaker: { left: equal, right: equal },
  rolesOnOneSide: { left: none, right: none },
  schemasOnOneSide: nobodyThere,
  relationsOnOneSide: { left: none, right: none },
  roles: none,
  schemas: none,
  rights: none,
  relations: none,
  functions: none,
  source: 'live',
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

const attributes = (over: Record<string, unknown> = {}) => ({
  login: true,
  connect: true,
  createsRoles: false,
  standouts: [],
  ...over,
})

const changedRole = (name: string, over: Record<string, unknown> = {}) => ({
  role: { left: name, right: name },
  differs: [],
  left: attributes(),
  right: attributes(),
  pastPolicies: none,
  canSwitchTo: nobody,
  usesRightsOf: nobody,
  usesRightsAfterSwitching: nobody,
  canGrant: nobody,
  canSetPasswordOf: nobody,
  newTables: { onlyLeft: none, onlyRight: none },
  ...over,
})

const held = (over: Record<string, unknown> = {}) => ({
  schemaUsage: true,
  owner: false,
  privileges: ['SELECT'],
  columnPrivileges: [],
  rows: { state: 'policies', noRows: [] },
  ...over,
})
const side = (asItself: unknown, bySwitching: unknown = none, usableByName = true) => ({
  usableByName,
  asItself,
  bySwitching,
})

function world(answer: Record<string, unknown> = comparison()): OpsWorld {
  const w = new OpsWorld()
  project(w)
  w.sample(TARGET)
  withDefaults(w)
  return w.on('POST', COMPARISONS, answer)
}

const list = async (name: string): Promise<HTMLElement> =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-list="${name}"]`)
    if (el === null) throw new Error(`no list ${name} yet`)
    return el
  })

describe('the address of the comparison', () => {
  it('holds pairs of any names and drops what is not two names', () => {
    const pairs = [
      { left: 'app:staging,x', right: 'app&production=' },
      { left: HOSTILE.slice(0, 40), right: 'b' },
    ]
    const suffix = compareSuffix('production', pairs)
    const search = Object.fromEntries(new URLSearchParams(suffix.split('?')[1]))
    expect(pairsOf(accessCompareSearch(search).pairs)).toEqual(pairs)
    expect(pairsOf('a,b:c:d,%E0%A4%A:x,:y,ok:fine')).toEqual([{ left: 'ok', right: 'fine' }])
    expect(accessCompareSearch({ to: '../x', pairs: 'a' })).toEqual({
      to: undefined,
      pairs: undefined,
    })
    expect(compareSuffix('production', [])).toBe('/access/compare?to=production')
  })

  it('is a page a sign-in may return to, with its own texts', () => {
    expect(safeReturnTo(PAGE)).toBe(PAGE)
    expect(chunksForPath(PAGE)).toEqual(
      expect.arrayContaining(['database-access', 'access-comparison']),
    )
    expect(chunksForPath(`/t/${TARGET}/access`)).not.toContain('access-comparison')
  })
})

describe('the comparison of two environments', () => {
  it('asks for an environment first and requests nothing before', async () => {
    const w = world()
    mountOps(PAGE, w)
    expect(await screen.findByText(/Pick an environment above/)).toBeVisible()
    expect(screen.getByRole('link', { name: /production/ })).toHaveAttribute(
      'href',
      `${PAGE}?to=production`,
    )
    expect(w.callsTo('POST', COMPARISONS)).toHaveLength(0)
  })

  it('says first who reads past the policies in one environment only', async () => {
    const w = world(
      comparison({
        weaker: { left: equal, right: { ...equal, pastPolicies: 1 } },
        roles: {
          total: 3,
          items: [
            changedRole('reporter', {
              differs: ['past_policies', 'standouts', 'can_switch_to', 'new_tables'],
              right: {
                login: true,
                connect: true,
                createsRoles: false,
                standouts: [
                  { kind: 'bypass_rls', bySwitchingTo: 'service', through: [], tables: null },
                ],
              },
              pastPolicies: {
                total: 3,
                items: [
                  {
                    schema: 'public',
                    name: 'orders',
                    left: 'held_by_policies',
                    right: 'elsewhere',
                  },
                ],
              },
              canSwitchTo: { onlyLeft: names(), onlyRight: names('service') },
              newTables: {
                onlyLeft: {
                  total: 101,
                  items: [
                    {
                      createdBy: 'owner',
                      schema: null,
                      except: names('archive'),
                      privileges: ['SELECT'],
                    },
                  ],
                },
                onlyRight: none,
              },
            }),
            changedRole(HOSTILE, {
              differs: ['connect'],
              right: attributes({ connect: false }),
            }),
          ],
        },
        rights: { total: 2, items: [] },
      }),
    )
    mountOps(`${PAGE}?to=production`, w)
    expect(
      await screen.findByRole('heading', {
        name: '1 role reads past the policies of a table in production, but not of that table in staging',
      }),
    ).toBeVisible()
    expect(w.callsTo('POST', COMPARISONS)[0]?.body).toEqual({
      left: { target: TARGET },
      right: { target: PROD_TARGET },
    })
    const roles = await list('roles')
    const text = (roles.textContent ?? '').replace(/\s+/g, ' ')
    expect(text).toContain(
      'Reads public.ordersstagingThe policies decideproductionPast the policies by another way',
    )
    expect(text).toContain('And 2 more tables past their policies in one environment')
    expect(text).toContain('Ignores every row policy, after SET ROLE service')
    expect(text).toContain('stagingNothing moreproductionOnly here: service')
    expect(text).toContain('SELECT on those of owner in any schema except archiveAnd 100 more')
    expect(text).toContain('May connectstagingYesproductionNo')
    expect(screen.getByText('Showing 2 of 3.')).toBeVisible()
    expect((await list('found')).textContent).toContain('2 differences in rights')
    // A name leads to the environment it is from.
    expect(within(roles).getAllByRole('link', { name: 'service' })[0]).toHaveAttribute(
      'href',
      `/t/${PROD_TARGET}/access?role=service`,
    )
    expect(document.querySelector('script')).toBeNull()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('does not call two databases the same when a part was in neither list', async () => {
    mountOps(
      `${PAGE}?to=production`,
      world(comparison({ same: false, right: place({ notCompared: 7 }) })),
    )
    expect(
      await screen.findByRole('heading', {
        name: 'No difference found, but not everything was compared',
      }),
    ).toBeVisible()
    expect((await list('found')).textContent).toContain(
      '7 schemas, tables, views and functions of production not compared',
    )
  })

  it('draws what one entry holds step by step', async () => {
    const many = Array.from({ length: 100 }, (_, i) => `t${i}`)
    const switching = {
      total: 25,
      items: many.slice(0, 20).map((role) => ({ role, held: held() })),
    }
    const past = many.map((name) => ({
      schema: 'public',
      name,
      left: 'held_by_policies',
      right: 'directly',
    }))
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          same: false,
          roles: {
            total: 1,
            items: [
              changedRole('app', {
                differs: ['past_policies'],
                pastPolicies: { total: 100, items: past },
              }),
            ],
          },
          rights: {
            total: 1,
            items: [
              {
                roles: { total: 1, items: [{ left: 'app', right: 'app' }] },
                left: side(null),
                right: side(held(), switching),
                onlyPolicies: false,
                relations: { total: 1, items: [{ schema: 'public', name: 'orders' }] },
              },
            ],
          },
        }),
      ),
    )
    const roles = await list('roles')
    expect(within(roles).getAllByText('The policies decide')).toHaveLength(10)
    await userEvent.click(within(roles).getByRole('button', { name: 'Show more (90 left)' }))
    expect(within(roles).getAllByText('The policies decide')).toHaveLength(100)
    const rights = await list('rights')
    expect(within(rights).getAllByText(/After SET ROLE/)).toHaveLength(2)
    // What the page holds back and what the answer left out are two numbers.
    expect(rights.textContent).toContain('Show more (18 left)')
    expect(rights.textContent).toContain('And after SET ROLE to 5 more roles')
  })

  it('names both sides of a right, a table and a function', async () => {
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          weaker: {
            left: { ...equal, pastPolicies: 3 },
            right: { ...equal, withoutRowSecurity: 1, pastPoliciesAlone: 2 },
          },
          rights: {
            total: 2,
            items: [
              {
                roles: { total: 1, items: [{ left: 'app_staging', right: 'app' }] },
                left: side(held({ rows: { state: 'policies', noRows: ['SELECT'] } })),
                right: side(null, {
                  total: 3,
                  items: [
                    {
                      role: 'service',
                      held: held({
                        privileges: ['SELECT', 'TRUNCATE'],
                        rows: { state: 'off', noRows: [] },
                      }),
                    },
                  ],
                }),
                onlyPolicies: false,
                relations: { total: 120, items: [{ schema: 'public', name: 'orders' }] },
              },
              {
                roles: { total: 1, items: [{ left: 'visitor', right: 'visitor' }] },
                left: side(held(), none, false),
                right: side(held(), none, false),
                onlyPolicies: true,
                relations: { total: 1, items: [{ schema: 'public', name: 'notes' }] },
              },
            ],
          },
          relations: {
            total: 1,
            items: [
              {
                schema: 'public',
                name: 'orders',
                differs: ['row_security', 'policies', 'owner'],
                left: {
                  kind: 'table',
                  owner: 'owner',
                  schemaOwner: 'owner',
                  rowSecurity: true,
                  forced: false,
                  securityInvoker: false,
                },
                right: {
                  kind: 'table',
                  owner: 'admin',
                  schemaOwner: 'owner',
                  rowSecurity: false,
                  forced: false,
                  securityInvoker: false,
                },
                policies: {
                  onlyLeft: ['own_shop'],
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
                name: 'close_day',
                arguments: 'date',
                left: {
                  owner: 'owner',
                  trigger: false,
                  everyRole: false,
                  callers: names('app'),
                  withoutUsage: names('app'),
                },
                right: null,
              },
            ],
          },
        }),
      ),
    )
    const read = async (name: string) => ((await list(name)).textContent ?? '').replace(/\s+/g, ' ')
    const rights = await read('rights')
    expect(rights).toContain('app_staging / app on public.orders and 119 more')
    expect(rights).toContain('stagingSELECT; the policies decide, no row for SELECT')
    expect(rights).toContain(
      'productionAfter SET ROLE service: SELECT, TRUNCATE; every row, row security is off',
    )
    expect(rights).toContain('And after SET ROLE to 2 more roles')
    expect(rights).toContain('The same rights in both, but policies of other names apply.')
    expect(rights).toContain('not by name: no USAGE on the schema')
    const relations = await read('relations')
    expect(relations).toContain('Row securitystagingOnproductionOff')
    expect(relations).toContain('stagingPolicies only here: own_shopproductionNothing more')
    expect(relations).toContain('Policy own_rows is not the same: roles, condition')
    expect(relations).toContain('Ownerstagingownerproductionadmin')
    const functions = await read('functions')
    expect(functions).toContain('public.close_day(date)')
    expect(functions).toContain('Runs as ownerEXECUTE held by app')
    expect(functions).toContain('Not by name, no USAGE on the schema: app')
    expect(functions).toContain('productionNone that runs with the rights of its owner')
    // A table without row security in one environment weighs more than a role that gets past it.
    expect(
      screen.getByRole('heading', {
        name: 'Row security is off in production for 1 table that has it in staging',
      }),
    ).toBeVisible()
    expect(await read('found')).toContain(
      '3 roles read past the policies of a table in staging, but not of that table in production2 roles read past row policies in production, and staging has none of that name',
    )
    expect(await axeViolations(document.body)).toEqual([])
  })
  it('never sounds safe when one environment alone has what gets past the policies', async () => {
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          weaker: { left: equal, right: { ...equal, pastPoliciesAlone: 1 } },
          rolesOnOneSide: {
            left: none,
            right: { total: 1, items: [role('viewer', { readsPastPoliciesElsewhere: 5 })] },
          },
        }),
      ),
    )
    expect(
      await screen.findByRole('heading', {
        name: '1 role reads past row policies in production, and staging has none of that name',
      }),
    ).toBeVisible()
    expect((await list('one-side')).textContent).toContain('viewer (reads past row policies)')
  })

  it('says of an answer that was cut and shows none that not everything was compared', async () => {
    mountOps(`${PAGE}?to=production`, world(comparison({ limits: ['list_incomplete'] })))
    expect(
      await screen.findByRole('heading', {
        name: 'No difference found, but not everything was compared',
      }),
    ).toBeVisible()
  })

  it('puts what no comparison answers last, and what makes this one uncertain first', async () => {
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          limits: ['matched_by_name', 'policy_texts_not_read'],
          rolesOnOneSide: { left: none, right: { total: 1, items: [role('viewer')] } },
        }),
      ),
    )
    const found = await list('found')
    expect(found.textContent).toContain('The condition of a policy could not be read everywhere')
    const limits = await list('limits')
    const oneSide = await list('one-side')
    expect(oneSide.compareDocumentPosition(limits)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    const link = screen.getByRole('link', { name: /^Not everything can be compared/ })
    const target = document.getElementById(link.getAttribute('href')?.slice(1) ?? '')
    expect(target).toContainElement(limits)
  })

  it('never takes what was not read for a difference that is certain', async () => {
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          limits: ['list_incomplete'],
          left: place({ tablesWithRowSecurity: 0 }),
          right: place({ tablesWithRowSecurity: 0, complete: false }),
          rolesOnOneSide: { left: none, right: { total: 1, items: [role('viewer')] } },
        }),
      ),
    )
    const found = (await list('found')).textContent
    expect(found).toContain('The catalog of production was too large to read to the end')
    expect(found).not.toContain('No table has row security')
    expect((await list('one-side')).textContent).toContain(
      'stagingNot known, production was not read to the end',
    )
  })

  it('shows schemas, parents and roles that only share their name', async () => {
    const reads = side(null, { total: 1, items: [{ role: 'x', held: held() }] })
    const table = {
      kind: 'table',
      owner: 'owner',
      schemaOwner: 'owner',
      rowSecurity: true,
      forced: true,
      securityInvoker: false,
      parents: none,
    }
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          schemasOnOneSide: { left: names(), right: names('drafts') },
          schemas: {
            total: 2,
            items: [
              {
                name: 'archive',
                differs: ['owner', 'usage'],
                left: { owner: 'owner' },
                right: { owner: 'admin' },
                usage: { onlyLeft: names(), onlyRight: names('app') },
              },
              {
                name: 'paired',
                differs: ['owner'],
                left: { owner: 'x' },
                right: { owner: 'x' },
                usage: nobody,
              },
            ],
          },
          rights: {
            total: 1,
            items: [
              {
                roles: { total: 1, items: [{ left: 'app', right: 'app' }] },
                left: reads,
                right: reads,
                onlyPolicies: false,
                relations: { total: 1, items: [{ schema: 'public', name: 'secret' }] },
              },
            ],
          },
          relations: {
            total: 1,
            items: [
              {
                schema: 'public',
                name: 'secret',
                differs: ['forced', 'parents'],
                left: table,
                right: {
                  ...table,
                  rowSecurity: false,
                  forced: false,
                  parents: { total: 1, items: [{ schema: 'public', name: 'pub' }] },
                },
                policies: { onlyLeft: [], onlyRight: [], changed: [] },
              },
            ],
          },
        }),
      ),
    )
    const read = async (name: string) => (await list(name)).textContent ?? ''
    expect(await read('schemas')).toContain('Ownerstagingownerproductionadmin')
    expect(await read('schemas')).toContain('stagingxproductionxThe names are the same')
    expect(await read('schemas')).toContain('stagingNothing moreproductionOnly here: app')
    expect(await read('one-side')).toContain('SchemasstagingNoneproductiondrafts')
    expect(await read('rights')).toContain('The names are the same, the roles are not')
    expect(await read('rights')).not.toContain('not shown here')
    expect(await read('relations')).toContain(
      'Its rows also show throughstagingNo other tableproductionpublic.pub',
    )
    expect(await read('relations')).toContain('Row security is off in production, so its policies')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('says what a policy does not hold, and when it has no effect at all', async () => {
    const open = {
      kind: 'table',
      owner: 'owner',
      schemaOwner: 'owner',
      rowSecurity: false,
      forced: false,
      securityInvoker: false,
      parents: none,
    }
    const orders = { total: 1, items: [{ schema: 'public', name: 'orders' }] }
    // More roles than an answer spells out.
    const beyond = { total: 30, items: [{ role: 'service', held: held() }] }
    const of = (name: string) => ({ total: 1, items: [{ left: name, right: name }] })
    mountOps(
      `${PAGE}?to=production`,
      world(
        comparison({
          rights: {
            total: 2,
            items: [
              {
                roles: of('app'),
                left: side(held({ privileges: ['SELECT', 'TRUNCATE'], owner: true })),
                right: side(held({ privileges: ['TRUNCATE'], schemaUsage: false })),
                onlyPolicies: false,
                relations: orders,
              },
              {
                roles: of('many'),
                left: side(held(), beyond),
                right: side(held(), beyond),
                onlyPolicies: false,
                relations: orders,
              },
            ],
          },
          relations: {
            total: 1,
            items: [
              {
                schema: 'public',
                name: 'orders',
                differs: ['policies'],
                left: open,
                right: open,
                policies: { onlyLeft: [], onlyRight: ['own_rows'], changed: [] },
              },
            ],
          },
        }),
      ),
    )
    const rights = await list('rights')
    const text = (rights.textContent ?? '').replace(/\s+/g, ' ')
    expect(text).toContain(
      'SELECT, TRUNCATE, rights of the owner; the policies decide, no policy applies to TRUNCATE, as the owner it can switch the policies off',
    )
    expect(text).toContain(
      'productionTRUNCATE; no policy applies to TRUNCATE; together with a role that has USAGE on the schema',
    )
    expect(text).toContain('The difference is among those not shown here.')
    expect((await list('relations')).textContent).toContain('its policies have no effect')
    // The same table, once for each environment.
    for (const [name, target] of [
      ['production', PROD_TARGET],
      ['staging', TARGET],
    ] as const) {
      expect(within(rights).getAllByRole('link', { name })[0]).toHaveAttribute(
        'href',
        `/t/${target}/access?relation=${encodeURIComponent('"public"."orders"')}`,
      )
    }
  })

  it('says that there is no difference only after a successful read, and still what was not compared', async () => {
    mountOps(`${PAGE}?to=production`, world(comparison({ same: true })))
    expect(
      await screen.findByRole('heading', { name: 'No difference in what was compared' }),
    ).toBeVisible()
    const limits = (await list('limits')).textContent
    expect(limits).toContain('Whether something under another name on the other side is the same')
    expect(limits).toContain('production: reporting')
    expect(limits).not.toContain('staging:')
  })

  it('compares two roles with different names when a person says that they belong together', async () => {
    const user = userEvent.setup()
    const w = world(
      comparison({
        rolesOnOneSide: {
          left: { total: 1, items: [role('app_staging')] },
          right: { total: 250, items: [role('app_production')] },
        },
      }),
    )
    const { router } = mountOps(`${PAGE}?to=production`, w)
    expect((await list('one-side')).textContent).toContain('app_production and 249 more')
    const add = screen.getByRole('button', { name: 'Compare these two' })
    expect(add).toBeDisabled()
    await user.selectOptions(screen.getByLabelText('Role in staging'), 'app_staging')
    await user.selectOptions(screen.getByLabelText('Role in production'), 'app_production')
    await user.click(add)
    await waitFor(() => expect(w.callsTo('POST', COMPARISONS)).toHaveLength(2))
    expect(w.callsTo('POST', COMPARISONS)[1]?.body).toMatchObject({
      rolePairs: [{ left: 'app_staging', right: 'app_production' }],
    })
    const pairs = await list('pairs')
    expect(pairs.textContent).toContain('app_staging with app_production')
    await user.click(within(pairs).getByRole('link', { name: 'Compare by name again' }))
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty('pairs', 'x'))
    await waitFor(() => expect(document.querySelector('[data-list="pairs"]')).toBeNull())
  })

  it('offers the way back from a pair the server refuses', async () => {
    const w = world().fail('POST', COMPARISONS, 422, 'VALIDATION_FAILED')
    mountOps(`${PAGE}?to=production&pairs=gone:app`, w)
    expect(await screen.findByRole('alert')).toHaveTextContent('One of the roles named as a pair')
    expect(await list('pairs')).toHaveTextContent('gone with app')
  })

  it('keeps an earlier comparison as stale with its age when a refresh fails', async () => {
    const user = userEvent.setup()
    const w = world(comparison({ same: true }))
    mountOps(`${PAGE}?to=production`, w)
    await screen.findByRole('heading', { name: 'No difference in what was compared' })
    w.fail('POST', COMPARISONS, 503, 'TARGET_UNAVAILABLE')
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    await waitFor(() => expect(document.querySelector('[data-state="stale"]')).not.toBeNull())
    expect(
      screen.getByRole('heading', { name: 'No difference in what was compared' }),
    ).toBeVisible()
  })

  it('names a refused, a failed and a cut answer as what it is', async () => {
    mountOps(
      `${PAGE}?to=production`,
      world().fail('POST', COMPARISONS, 403, 'INSUFFICIENT_PERMISSIONS'),
    )
    expect(await screen.findByText(/diagnostics\.read, schema\.read/)).toBeVisible()
    cleanup()
    mountOps(`${PAGE}?to=production`, world().fail('POST', COMPARISONS, 503, 'TARGET_UNAVAILABLE'))
    expect((await screen.findAllByText(/TARGET_UNAVAILABLE/))[0]).toBeVisible()
    expect(document.body.textContent).not.toContain('No difference')
    cleanup()
    mountOps(
      `${PAGE}?to=production`,
      world(comparison({ limits: ['list_incomplete', 'matched_by_name'] })),
    )
    expect(await screen.findByText(/roles and ways beyond what one read holds/i)).toBeVisible()
  })
})
