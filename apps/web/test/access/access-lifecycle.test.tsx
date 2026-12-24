import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { binding, identity, ROLES } from '../admin/fixtures.ts'
import {
  deferred,
  expectInert,
  HOSTILE,
  ME,
  mountApp,
  OTHER,
  PLAN,
  plan,
  problem,
  World,
} from '../admin/support.tsx'

/**
 * The access lifecycle in the Web App (maturation workstream ACC): the access
 * review (F-2), time-bound and incident bindings in the binding form (F-2),
 * the approval rules on the policies page (F-10). Every rule is the server's;
 * the page offers what can pass and sends exactly what was chosen.
 */
afterEach(cleanup)

const TARGET = 'tgt_01JZ0000000000000000000001'

function reviewItem(over: Record<string, unknown> = {}) {
  return {
    binding: binding({
      roleId: 'viewer',
      scope: { kind: 'target', targetId: TARGET },
      expiresAt: null,
      endReason: null,
    }),
    identity: {
      id: OTHER,
      kind: 'human',
      label: 'human #2',
      displayName: HOSTILE,
      state: 'active',
    },
    scopeName: 'demo/app/production',
    grantedBy: { identityId: ME, label: 'human #1' },
    productionTargets: { count: 1, paths: ['demo/app/production'] },
    lastUsedAt: null,
    lastUseRecorded: false,
    flags: ['no_end'],
    ...over,
  }
}

describe('the access review', () => {
  it('shows a failed read as a failure, then the bindings that reach production, with no invented last use', async () => {
    const user = userEvent.setup()
    const world = new World()
    const hold = deferred()
    let fail = true
    world.on('GET', '/api/v1/access-review', async (request) => {
      if (fail) {
        await hold.promise
        return problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.')
      }
      return {
        status: 200,
        json: {
          items:
            request.search.get('reach') === 'all'
              ? [
                  reviewItem(),
                  reviewItem({ flags: [], productionTargets: { count: 0, paths: [] } }),
                ]
              : [
                  reviewItem(),
                  reviewItem({
                    binding: binding({
                      id: 'rbd_01JZ0000000000000000000009',
                      roleId: 'owner',
                      scope: { kind: 'global' },
                      expiresAt: null,
                      endReason: null,
                    }),
                    identity: {
                      id: ME,
                      kind: 'human',
                      label: 'human #1',
                      displayName: 'Olivia',
                      state: 'active',
                    },
                    scopeName: null,
                    grantedBy: { identityId: null, label: null },
                    flags: ['no_end', 'global_scope', 'owner_role'],
                  }),
                ],
          observedAt: new Date().toISOString(),
          nextCursor: null,
        },
      }
    })
    const { container } = mountApp('/access/review', world)
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Access review' }),
    ).toBeInTheDocument()
    hold.resolve()
    expect(await screen.findByText('Could not read access review list')).toBeInTheDocument()
    expect(screen.queryByText('No binding reaches production')).toBeNull()
    fail = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(document.querySelectorAll('#access-review > li')).toHaveLength(2))
    const first = document.querySelector('#access-review > li') as HTMLElement
    expect(first.textContent).toContain('<script>')
    expect(first.textContent).toContain('Viewer')
    expect(first.textContent).toContain('demo/app/production')
    expect(first.textContent).toContain('human #1')
    expect(first.textContent).toContain('No end')
    expect(first.textContent).toContain('Not recorded')
    const owner = document.querySelectorAll('#access-review > li')[1] as HTMLElement
    expect(owner.textContent).toContain('First-owner setup')
    expect(owner.textContent).toContain('Everything')
    expectInert(container)
    expect(await axeViolations(container)).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Show every live binding' }))
    await waitFor(() =>
      expect(
        world.reads('/api/v1/access-review').some((r) => r.search.get('reach') === 'all'),
      ).toBe(true),
    )
  })

  it('shows the last read as stale when a later read fails', async () => {
    const world = new World()
    let fail = false
    world.on('GET', '/api/v1/access-review', () =>
      fail
        ? problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.')
        : {
            status: 200,
            json: { items: [reviewItem()], observedAt: new Date().toISOString(), nextCursor: null },
          },
    )
    const view = mountApp('/access/review', world)
    await waitFor(() => expect(document.querySelectorAll('#access-review > li')).toHaveLength(1))
    fail = true
    await view.queryClient.refetchQueries({ queryKey: ['access', 'review', 'production'] })
    expect(
      await screen.findByText('Showing an earlier read of access review list'),
    ).toBeInTheDocument()
    expect(document.querySelectorAll('#access-review > li')).toHaveLength(1)
  })

  it('shows a cut list as partial and loads the next page with the cursor (REV-ACC R-2)', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.on('GET', '/api/v1/access-review', (request) =>
      request.search.get('cursor') === 'ar1_next'
        ? {
            status: 200,
            json: {
              items: [
                reviewItem({
                  binding: binding({
                    id: 'rbd_01JZ0000000000000000000007',
                    roleId: 'viewer',
                    scope: { kind: 'target', targetId: TARGET },
                    expiresAt: null,
                    endReason: null,
                  }),
                }),
              ],
              observedAt: new Date().toISOString(),
              nextCursor: null,
            },
          }
        : {
            status: 200,
            json: {
              items: [reviewItem()],
              observedAt: new Date().toISOString(),
              nextCursor: 'ar1_next',
            },
          },
    )
    mountApp('/access/review', world)
    expect(await screen.findByText('Showing part of access review list')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Load more bindings' }))
    await waitFor(() => expect(document.querySelectorAll('#access-review > li')).toHaveLength(2))
    expect(screen.queryByText('Showing part of access review list')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Load more bindings' })).toBeNull()
    expect(world.reads('/api/v1/access-review').map((r) => r.search.get('limit'))).toContain('200')
  })

  it('shows empty only after a successful read', async () => {
    const world = new World()
    world.on('GET', '/api/v1/access-review', {
      items: [],
      observedAt: new Date().toISOString(),
      nextCursor: null,
    })
    mountApp('/access/review', world)
    expect(await screen.findByText('No binding reaches production')).toBeInTheDocument()
  })
})

describe('time-bound and incident bindings', () => {
  function personWorld(): World {
    const world = new World()
    world.on('GET', '/api/v1/identities', { items: [identity()], nextCursor: null })
    world.on('GET', '/api/v1/role-bindings', {
      items: [binding({ expiresAt: '2026-12-06T10:00:00.000000Z', endReason: null })],
      nextCursor: null,
    })
    world.on('GET', '/api/v1/roles', ROLES)
    return world
  }

  it('shows the end of a time-bound binding', async () => {
    mountApp(`/access/people/${OTHER}`, personWorld())
    await waitFor(() =>
      expect(document.querySelector('[data-slot="binding-ends"]')).toBeInTheDocument(),
    )
  })

  it('plans incident access only with a target, an incident role and a reason, and sends the terms', async () => {
    const user = userEvent.setup()
    const world = personWorld()
    world.on('POST', '/api/v1/role-bindings', (request) => {
      expect(request.body).toEqual({
        identityId: OTHER,
        roleId: 'developer',
        scope: { kind: 'target', targetId: TARGET },
        validForMinutes: 240,
        purpose: 'incident',
        reason: 'INC-42 rows',
      })
      return { status: 201, json: plan() }
    })
    const { router } = mountApp(`/access/people/${OTHER}`, world)
    const form = await screen.findByRole('form', { name: 'Plan a role binding' })
    // Without an end the form says the access stays until removed.
    expect(form.querySelector('[data-slot="binding-no-end"]')).toBeInTheDocument()
    await user.click(within(form).getByLabelText('Incident access'))
    expect(within(form).getByLabelText('Access ends')).toHaveValue('240')
    expect(form.querySelector('[data-slot="binding-no-end"]')).toBeNull()
    await user.selectOptions(within(form).getByLabelText('Role'), 'developer')
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    expect(await within(form).findByText(/applies to one target/)).toBeInTheDocument()
    await user.selectOptions(within(form).getByLabelText('Applies to'), 'target')
    fireEvent.change(within(form).getByLabelText('Target ID'), { target: { value: TARGET } })
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    expect(await within(form).findByText('Incident access needs a reason.')).toBeInTheDocument()
    // REV-ACC R-5: zero-width characters alone are no reason.
    fireEvent.change(within(form).getByLabelText('Reason (required)'), {
      target: { value: '\u200B\u200D' },
    })
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    expect(await within(form).findByText('Incident access needs a reason.')).toBeInTheDocument()
    expect(world.changes).toEqual([])
    fireEvent.change(within(form).getByLabelText('Reason (required)'), {
      target: { value: '  INC-42 rows ' },
    })
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })
})

describe('the binding form, round 2 (UXT-3 N-1, N-3)', () => {
  function personWorld(): World {
    const world = new World()
    world.on('GET', '/api/v1/identities', { items: [identity()], nextCursor: null })
    world.on('GET', '/api/v1/role-bindings', { items: [], nextCursor: null })
    world.on('GET', '/api/v1/roles', ROLES)
    return world
  }

  it('offers 30 minutes, the server minimum, as the shortest end and sends it', async () => {
    const user = userEvent.setup()
    const world = personWorld()
    world.on('POST', '/api/v1/role-bindings', (request) => {
      expect(request.body).toMatchObject({ roleId: 'developer', validForMinutes: 30 })
      return { status: 201, json: plan() }
    })
    const { router } = mountApp(`/access/people/${OTHER}`, world)
    const form = await screen.findByRole('form', { name: 'Plan a role binding' })
    await user.selectOptions(within(form).getByLabelText('Role'), 'developer')
    const ends = within(form).getByLabelText('Access ends') as HTMLSelectElement
    const values = Array.from(ends.options).map((option) => option.value)
    expect(values.slice(0, 3)).toEqual(['', '30', '60'])
    expect(within(ends).getByRole('option', { name: 'After 30 minutes' })).toBeInTheDocument()
    await user.selectOptions(ends, '30')
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it('discloses what the chosen role allows, from the role catalog', async () => {
    const user = userEvent.setup()
    mountApp(`/access/people/${OTHER}`, personWorld())
    const form = await screen.findByRole('form', { name: 'Plan a role binding' })
    await user.selectOptions(within(form).getByLabelText('Role'), 'developer')
    const allows = await waitFor(() => {
      const found = form.querySelector('[data-slot="binding-role-allows"]')
      expect(found).not.toBeNull()
      return found as HTMLElement
    })
    expect(within(allows).getByText('What this role allows (2 permissions)')).toBeInTheDocument()
    const list = within(allows).getByRole('list', {
      name: 'Permissions of Developer',
      hidden: true,
    })
    expect(list.textContent).toContain('targets.read')
    expect(list.textContent).toContain('migrations.plan')
    expect(await axeViolations(form)).toEqual([])
  })
})

describe('the granter in the access review (UXT-3 N-7)', () => {
  it('names the granter by display name beside the audit label, as untrusted text', async () => {
    const world = new World()
    world.on('GET', '/api/v1/access-review', {
      items: [
        reviewItem({ grantedBy: { identityId: ME, label: 'human #1', displayName: HOSTILE } }),
        reviewItem({
          binding: binding({
            id: 'rbd_01JZ0000000000000000000007',
            roleId: 'viewer',
            scope: { kind: 'target', targetId: TARGET },
            expiresAt: null,
            endReason: null,
          }),
          grantedBy: { identityId: ME, label: 'human #1', displayName: null },
        }),
      ],
      observedAt: new Date().toISOString(),
      nextCursor: null,
    })
    const { container } = mountApp('/access/review', world)
    await waitFor(() => expect(document.querySelectorAll('#access-review > li')).toHaveLength(2))
    const [named, unnamed] = Array.from(document.querySelectorAll('#access-review > li'))
    const by = (named as HTMLElement).querySelector('[data-slot="granted-by"]') as HTMLElement
    expect(by.textContent).toContain('<script>')
    expect(by.textContent).toContain('human #1')
    expect((unnamed as HTMLElement).querySelector('[data-slot="granted-by"]')).toBeNull()
    expect((unnamed as HTMLElement).textContent).toContain('human #1')
    expectInert(container)
  })
})

describe('the binding form never blocks silently (REV-ACC R-6)', () => {
  it('drops the incident terms when the role becomes owner, and plans the owner binding', async () => {
    const user = userEvent.setup()
    const world = new World()
    world.on('GET', '/api/v1/identities', { items: [identity()], nextCursor: null })
    world.on('GET', '/api/v1/role-bindings', { items: [], nextCursor: null })
    world.on('GET', '/api/v1/roles', ROLES)
    world.on('POST', '/api/v1/role-bindings', (request) => {
      expect(request.body).toEqual({
        identityId: OTHER,
        roleId: 'owner',
        scope: { kind: 'global' },
      })
      return { status: 201, json: plan() }
    })
    const { router } = mountApp(`/access/people/${OTHER}`, world)
    const form = await screen.findByRole('form', { name: 'Plan a role binding' })
    await user.click(within(form).getByLabelText('Incident access'))
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    // A problem the reason field does not hold is named next to the button.
    expect(form.querySelector('[data-slot="binding-terms-problem"]')).toHaveTextContent(
      /applies to one target/,
    )
    await user.selectOptions(within(form).getByLabelText('Role'), 'owner')
    expect(within(form).queryByLabelText('Incident access')).toBeNull()
    expect(form.querySelector('[data-slot="binding-terms-problem"]')).toBeNull()
    await user.click(within(form).getByRole('button', { name: 'Create plan to bind role' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })
})

describe('the approval rules on the policies page', () => {
  function policyWorld(callerIsOwner: boolean, allowed: boolean): World {
    const world = new World()
    world.on('GET', '/api/v1/policy-settings', {
      rules: [
        {
          appliesTo: ['access.identity.erase'],
          defaults: { approvals: 1 },
          description: 'Erasing an identity needs a human approval.',
          id: 'access.erase-approval',
          settings: [],
          severity: 'require',
          version: 1,
        },
      ],
      approvals: {
        approvers: {
          permission: 'plans.approve',
          roles: ['owner', 'admin', 'operator'],
          humanOnly: true,
        },
        selfApproval: {
          ruleId: 'approval.self-approval',
          allowed,
          criticalCoolingSeconds: 600,
          source: 'default',
          revision: null,
        },
        requirements: [
          {
            ruleId: 'access.erase-approval',
            description: 'Erasing an identity needs a human approval.',
            appliesTo: ['access.identity.erase'],
            approvals: 1,
            source: 'default',
            targetOverrides: 2,
          },
        ],
        changeBy: {
          planKind: 'access.policy_settings.update',
          tighten: 'policy.manage',
          loosen: 'owner',
          callerIsOwner,
        },
      },
    })
    return world
  }

  it('states who may approve, self-approval and the required approvals; a tightening is planned', async () => {
    const user = userEvent.setup()
    const world = policyWorld(false, true)
    world.on('POST', '/api/v1/policy-settings/plans', (request) => {
      expect(request.body).toEqual({
        ruleId: 'approval.self-approval',
        scopeKind: 'installation',
        scopeId: 'installation',
        params: { allowed: false, criticalCoolingSeconds: 600 },
      })
      return { status: 201, json: plan() }
    })
    const { container, router } = mountApp('/settings/policies', world)
    const section = await screen.findByRole('region', { name: 'Who approves a change' })
    for (const role of ['owner', 'admin', 'operator']) {
      expect(within(section).getByText(role)).toBeInTheDocument()
    }
    expect(section.textContent).toContain('waits 10 minutes')
    expect(section.textContent).toContain('1 rule has settings of single targets.')
    expect(section.textContent).toContain('takes an owner')
    const rule = document.querySelector('[data-rule="access.erase-approval"]')
    expect(rule?.textContent).toContain('access.erase-approval')
    expect(rule?.textContent).toContain('1 person')
    expect(rule?.textContent).toContain('2 targets have their own setting')
    expect(await axeViolations(container)).toEqual([])
    await user.click(within(section).getByRole('button', { name: 'Plan requiring another person' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it('offers allowing self-approval only to an owner', async () => {
    mountApp('/settings/policies', policyWorld(false, false))
    const section = await screen.findByRole('region', { name: 'Who approves a change' })
    expect(within(section).queryByRole('button')).toBeNull()
    expect(section.textContent).toContain(
      'Allowing it, or changing how many people a rule needs, takes an owner.',
    )
    cleanup()
    mountApp('/settings/policies', policyWorld(true, false))
    const owner = await screen.findByRole('region', { name: 'Who approves a change' })
    expect(
      within(owner).getByRole('button', { name: 'Plan allowing self-approval' }),
    ).toBeInTheDocument()
  })
})
