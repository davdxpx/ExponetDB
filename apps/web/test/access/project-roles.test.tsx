import '@testing-library/jest-dom/vitest'
import {
  BUILT_IN_ROLE_IDS,
  roleNeedsApprovalAbove,
  rolePermissions,
  ScopeRoleSchema,
} from '@exponetdb/contracts'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  approvalAbove,
  type Part,
  ROLES_TO_GIVE,
  type ScopeRole,
} from '../../src/features/access/project-roles-model.ts'
import {
  expectInert,
  HOSTILE,
  ME,
  meWith,
  mountApp,
  OTHER,
  PLAN,
  plan,
  problem,
  T0,
  World,
} from '../admin/support.tsx'

/**
 * The page "Project roles" (authorization.md §3.4): what somebody who manages access for one
 * project sees and can plan there. The server's rules are tested in
 * `apps/server/test/http-scope-roles.int.test.ts`.
 */
afterEach(cleanup)

const PRODUCT = 'prd_01JZ0000000000000000000001'
const WEB = 'prj_01JZ0000000000000000000001'
const API = 'prj_01JZ0000000000000000000002'
const PROD = 'tgt_01JZ0000000000000000000001'
const STAGE = 'tgt_01JZ0000000000000000000002'

let counter = 0
function role(over: Partial<ScopeRole> = {}): ScopeRole {
  counter += 1
  return ScopeRoleSchema.parse({
    bindingId: `rlb_01JZ${String(counter).padStart(22, '0')}`,
    identity: {
      id: OTHER,
      kind: 'human',
      label: 'human #2',
      displayName: 'Grace',
      state: 'active',
    },
    roleId: 'developer',
    scope: { kind: 'project', projectId: WEB },
    scopeName: 'shop/web',
    expiresAt: null,
    givenAbove: false,
    givenBy: { identityId: ME, label: 'human #1', displayName: 'Ada', stillManages: true },
    cannotRemove: null,
    ...over,
  })
}

function target(id: string, name: string, tier: 'prod' | 'nonprod') {
  return {
    id,
    path: `shop/web/${name}`,
    tier,
    state: 'active',
    productId: PRODUCT,
    projectId: WEB,
    environmentId: `env_01JZ000000000000000000000${tier === 'prod' ? 1 : 2}`,
    generation: 1,
    health: null,
  }
}

function projectWorld(roles: readonly ScopeRole[] = []): World {
  const world = new World()
  world.scopes = [{ kind: 'project', projectId: WEB }]
  world.permissions = [...rolePermissions('admin')]
  const project = (id: string, slug: string) => ({
    id,
    slug,
    path: `shop/${slug}`,
    productId: PRODUCT,
    displayName: slug,
    createdAt: T0,
  })
  world.on('GET', '/api/v1/products', {
    items: [{ id: PRODUCT, slug: 'shop', displayName: 'Shop', createdAt: T0 }],
    nextCursor: null,
  })
  world.on('GET', '/api/v1/projects', {
    items: [project(WEB, 'web'), project(API, 'api')],
    nextCursor: null,
  })
  world.on('GET', '/api/v1/targets', {
    items: [target(PROD, 'production', 'prod'), target(STAGE, 'staging', 'nonprod')],
    nextCursor: null,
  })
  world.on('GET', `/api/v1/projects/${WEB}/roles`, { items: roles, nextCursor: null })
  return world
}

const APPROVAL = /has to approve it before it takes effect/

describe('the page "Project roles"', () => {
  it('lists the roles that reach the project and offers to take away only what can be', async () => {
    const world = projectWorld([
      role(),
      role({
        identity: {
          id: ME,
          kind: 'human',
          label: 'human #1',
          displayName: 'Ada',
          state: 'active',
        },
        roleId: 'admin',
        givenBy: null,
        cannotRemove: 'own',
      }),
      role({
        identity: {
          id: OTHER,
          kind: 'service',
          label: 'service #3',
          displayName: HOSTILE,
          state: 'active',
        },
        scope: { kind: 'product', productId: PRODUCT },
        scopeName: 'shop',
        givenAbove: true,
        givenBy: { identityId: OTHER, label: 'human #9', displayName: null, stillManages: false },
        cannotRemove: 'above',
      }),
    ])
    const { container } = mountApp('/access/project-roles', world)
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Project roles' }),
    ).toBeInTheDocument()
    // The product and the other project are not theirs: neither is offered.
    const place = await screen.findByLabelText('Product or project')
    expect(
      within(place)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['shop/web'])
    const list = within(await screen.findByRole('region', { name: 'Roles that reach shop/web' }))
    expect(await list.findByText('Grace')).toBeInTheDocument()
    expect(list.getAllByRole('button', { name: /^Remove role Developer of Grace/ })).toHaveLength(1)
    expect(list.getByText(/This is your own role/)).toBeInTheDocument()
    expect(list.getByText('Setup of the installation')).toBeInTheDocument()
    expect(list.getByText('Given above')).toBeInTheDocument()
    expect(list.getByText('No longer manages access here')).toBeInTheDocument()
    expectInert(container)
    expect(await axeViolations(container)).toEqual([])
  })

  it('opens no other project for a link to one that is not theirs', async () => {
    const user = userEvent.setup()
    mountApp(`/access/project-roles?scope=${API}`, projectWorld([role()]))
    expect(await screen.findByRole('heading', { name: 'Not available to you' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create plan to give this role' })).toBeNull()
    expect(screen.queryByText('Grace')).toBeNull()
    await user.selectOptions(screen.getByLabelText('Product or project'), 'shop/web')
    expect(await screen.findByText('Grace')).toBeInTheDocument()
  })

  it('says before the plan that somebody above has to approve, exactly where the server asks', async () => {
    const user = userEvent.setup()
    mountApp('/access/project-roles', projectWorld())
    const choose = async (label: string, option: string) =>
      user.selectOptions(await screen.findByLabelText(label), option)
    await screen.findByRole('option', { name: 'Database shop/web/staging' })
    expect(screen.queryByText(APPROVAL)).toBeNull()
    await choose('Role', 'Operator')
    expect(screen.getByText(APPROVAL)).toBeInTheDocument()
    await choose('Applies to', 'Database shop/web/staging')
    expect(screen.queryByText(APPROVAL)).toBeNull()
    await choose('Applies to', 'Database shop/web/production')
    expect(screen.getByText(APPROVAL)).toBeInTheDocument()
    await choose('Role', 'Viewer')
    expect(screen.queryByText(APPROVAL)).toBeNull()
  })

  it('sends the address, the role and the scope, and says when no account has the address', async () => {
    const user = userEvent.setup()
    const world = projectWorld()
    world.on('POST', '/api/v1/role-bindings', (request) =>
      (request.body as { email: string }).email === 'grace@example.test'
        ? { status: 201, json: plan() }
        : problem(404, 'NOT_FOUND'),
    )
    const { router } = mountApp('/access/project-roles', world)
    const submit = await screen.findByRole('button', { name: 'Create plan to give this role' })
    await user.click(submit)
    expect(screen.getByText('Enter the email address of the person.')).toBeInTheDocument()
    expect(world.changes).toHaveLength(0)
    const email = screen.getByLabelText('Email address of their account')
    // Not `user.type`: without a layout its click lands on the resize handle of the section menu.
    fireEvent.change(email, { target: { value: 'nobody@example.test' } })
    await user.click(submit)
    expect(await screen.findByText(/No active account has this address/)).toBeInTheDocument()
    fireEvent.change(email, { target: { value: 'grace@example.test' } })
    await user.click(submit)
    await expect.poll(() => router.state.location.pathname).toBe(`/changes/plans/${PLAN}`)
    expect(world.changes.at(-1)?.body).toEqual({
      email: 'grace@example.test',
      roleId: 'viewer',
      scope: { kind: 'project', projectId: WEB },
    })
  })

  it('shows a cut list as partial and loads the rest, and says that an old list is old', async () => {
    const user = userEvent.setup()
    const world = projectWorld()
    const first = role()
    const last = role({ roleId: 'auditor' })
    world.on('GET', `/api/v1/projects/${WEB}/roles`, (request) =>
      request.search.get('cursor') === null
        ? { json: { items: [first], nextCursor: 'sr1_next' } }
        : { json: { items: [last], nextCursor: null } },
    )
    const { queryClient } = mountApp('/access/project-roles', world)
    expect(await screen.findByText('The first 1 roles are listed.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Load more/ }))
    const list = within(screen.getByRole('region', { name: 'Roles that reach shop/web' }))
    expect(await list.findByText('Auditor')).toBeInTheDocument()
    expect(screen.queryByText('The first 1 roles are listed.')).toBeNull()

    world.on('GET', `/api/v1/projects/${WEB}/roles`, () => problem(503, 'CONTROL_PLANE_DEGRADED'))
    await queryClient.invalidateQueries({ queryKey: ['access', 'project-roles'] })
    expect(await list.findByText(/Showing an earlier read of project roles/i)).toBeInTheDocument()
    expect(list.getByText('Auditor')).toBeInTheDocument()
  })

  it('says that an empty list holds nobody', async () => {
    mountApp('/access/project-roles', projectWorld())
    expect(await screen.findByText('Nobody has a role here')).toBeInTheDocument()
  })

  it('shows a failed list as a failure, never as nobody', async () => {
    const world = projectWorld()
    world.on('GET', `/api/v1/projects/${WEB}/roles`, () => problem(503, 'CONTROL_PLANE_DEGRADED'))
    mountApp('/access/project-roles', world)
    expect(await screen.findByText(/Could not read project roles/i)).toBeInTheDocument()
    expect(screen.queryByText('Nobody has a role here')).toBeNull()
  })
})

describe('what the page knows about the rules', () => {
  it('is what the contracts say', () => {
    const manages = BUILT_IN_ROLE_IDS.filter((r) => rolePermissions(r).includes('access.manage'))
    for (const giver of manages) {
      for (const given of ROLES_TO_GIVE) {
        const held = rolePermissions(giver)
        expect(
          rolePermissions(given).every((p) => held.includes(p)),
          `${giver} gives ${given}`,
        ).toBe(true)
      }
    }
    expect([...ROLES_TO_GIVE, 'owner'].sort()).toEqual([...BUILT_IN_ROLE_IDS].sort())

    const partly = meWith(['access.manage'], [{ kind: 'product', productId: PRODUCT }])
    const everywhere = meWith(['access.manage'])
    for (const kind of ['product', 'project', 'environment', 'target'] as const) {
      for (const tier of ['prod', 'nonprod', null] as const) {
        const part = { scope: { kind }, tier } as unknown as Part
        for (const given of ROLES_TO_GIVE) {
          expect(approvalAbove(partly, given, part), `${given} ${kind} ${tier}`).toBe(
            roleNeedsApprovalAbove(given, kind, tier),
          )
          expect(approvalAbove(everywhere, given, part)).toBe(false)
        }
      }
    }
  })
})
