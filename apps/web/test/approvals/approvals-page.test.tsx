import '@testing-library/jest-dom/vitest'
import type { ApprovalQueueItem } from '@exponetdb/sdk/operations'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { pageReload } from '../../src/features/approvals/fragment-binding.ts'
import {
  BIDI,
  HASH,
  hostileItem,
  hostilePlan,
  IDENTITY,
  mountApp,
  OP,
  operationFor,
  PLAN,
  World,
} from '../plans/support.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const OTHER_OP = 'op_01M4S9000000000000000000BB'
const OTHER_PLAN = 'pln_01M4S9000000000000000000BB'

describe('the approvals queue', () => {
  it('lists each waiting operation as a card with a link to its plan review', async () => {
    const world = new World()
    world.queue = [
      hostileItem(),
      hostileItem({ operationId: OTHER_OP, planId: OTHER_PLAN, actorClient: 'web', ownPlan: true }),
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    expect(list).toHaveAttribute('id', 'approval-list')
    const cards = list.querySelectorAll('li.card[data-operation]')
    expect([...cards].map((c) => c.getAttribute('data-operation'))).toEqual([OP, OTHER_OP])
    expect(list.querySelectorAll('li.focused')).toHaveLength(0)
    const first = cards[0] as HTMLElement
    expect(within(first).getByRole('link', { name: 'Review the plan' })).toHaveAttribute(
      'href',
      `/changes/plans/${PLAN}`,
    )
    expect(within(first).getByText(/An agent proposed this plan through MCP/)).toBeInTheDocument()
    expect(within(cards[1] as HTMLElement).getByText(/Your own plan/)).toBeInTheDocument()
    expect(within(first).getByText('0 of 1 approvals given')).toBeInTheDocument()
  })

  it('tells two waiting changes apart: what changes, who asked, through which client, until when (UXT-5 N3)', async () => {
    const world = new World()
    world.queue = [
      {
        ...hostileItem(),
        summary: {
          sentence: 'Apply migrations: {migrations} on {target}.',
          facts: [
            { name: 'migrations', label: 'Migrations', value: `add-order-note${BIDI}`, data: true },
            { name: 'target', label: 'Target', value: 'shop/platform/production', data: true },
          ],
          risks: [{ severity: 'danger', sentence: 'Deletes for good.', facts: [] }],
          wayBack: { possible: 'no', sentence: 'There is no prepared way back.', facts: [] },
        },
        targetPath: 'shop/platform/production',
        requester: {
          identityId: IDENTITY,
          label: 'human #7',
          name: null,
          via: 'mcp',
          clientId: 'cli_01M4S9000000000000000000CL',
          clientName: 'Release <b>bot</b>',
        },
        expiresAt: '2026-10-13T12:00:00.000Z',
      } as ApprovalQueueItem,
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const card = list.querySelector(`li.card[data-operation="${OP}"]`) as HTMLElement
    const sentence = card.querySelector('[data-summary-sentence]')
    expect(sentence?.textContent).toMatch(
      /^Apply migrations: add-order-note.* on shop\/platform\/production\.$/,
    )
    expect(sentence?.textContent).not.toContain(BIDI)
    // The sentence is the card's name; the risks and the way back come before its kind and class.
    expect(within(card).getByRole('heading', { level: 2 })).toContainElement(
      sentence as HTMLElement,
    )
    expect(card.querySelector('[data-risk="danger"]')?.textContent).toContain('Deletes for good.')
    const back = card.querySelector('[data-way-back="no"]') as HTMLElement
    expect(back.textContent).toContain('Cannot be undone.')
    const kind = within(card).getByText('migration.apply')
    expect(back.compareDocumentPosition(kind) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    // No display name served: the pseudonym, never an email.
    expect(within(card).getByText('Requested by').nextElementSibling?.textContent).toBe('human #7')
    const through = within(card).getByText('Through').nextElementSibling as HTMLElement
    expect(through.textContent).toMatch(/Release <b>bot<\/b>/)
    expect(through.querySelector('b')).toBeNull()
    expect(within(card).getByText('Decide by').nextElementSibling?.textContent).toMatch(
      /2026-10-13 12:00/,
    )
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('notes an agent by the server’s actor.agent fact, whatever the client (maturation AGT)', async () => {
    const world = new World()
    const item = hostileItem({ actorClient: 'rest' })
    world.queue = [
      {
        ...item,
        review: {
          ...item.review,
          plan: {
            ...item.review?.plan,
            actor: { ...item.review?.plan.actor, via: 'rest', agent: true },
          },
        },
      } as ApprovalQueueItem,
      hostileItem({ operationId: OTHER_OP, planId: OTHER_PLAN, actorClient: 'web' }),
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const agentCard = list.querySelector(`li.card[data-operation="${OP}"]`) as HTMLElement
    expect(within(agentCard).getByText(/An agent proposed this plan/)).toBeInTheDocument()
    const person = list.querySelector(`li.card[data-operation="${OTHER_OP}"]`) as HTMLElement
    expect(within(person).queryByText(/An agent proposed this plan/)).toBeNull()
  })

  it('says on the card that a plan runs under break-glass (UXT round 2 F11)', async () => {
    const world = new World()
    const item = hostileItem()
    world.queue = [
      {
        ...item,
        review: {
          ...item.review,
          plan: { ...item.review?.plan, overriddenRules: ['migration.evidence-required'] },
        },
      } as ApprovalQueueItem,
      hostileItem({ operationId: OTHER_OP, planId: OTHER_PLAN }),
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const card = list.querySelector(`li.card[data-operation="${OP}"]`) as HTMLElement
    expect(card.querySelector('[data-break-glass]')?.textContent).toMatch(
      /Runs under break-glass: it overrides policy rules \(1\)/,
    )
    const other = list.querySelector(`li.card[data-operation="${OTHER_OP}"]`) as HTMLElement
    expect(other.querySelector('[data-break-glass]')).toBeNull()
  })

  it('names the break-glass grant’s end on the card, and says when it has ended (BG)', async () => {
    const world = new World()
    world.queue = [
      {
        ...hostileItem(),
        breakGlass: {
          grantId: 'bgg_01M4S9000000000000000000BG',
          state: 'active',
          expiresAt: '2099-10-13T09:00:00.000Z',
          approvable: true,
        },
      } as ApprovalQueueItem,
      {
        ...hostileItem({ operationId: OTHER_OP, planId: OTHER_PLAN }),
        breakGlass: {
          grantId: 'bgg_01M4S9000000000000000000BH',
          state: 'revoked',
          expiresAt: '2026-10-13T09:00:00.000Z',
          approvable: false,
        },
      } as ApprovalQueueItem,
      // Still approvable at the read, but its end has passed on this clock: the note says so too.
      {
        ...hostileItem({ operationId: 'op_01M4S9000000000000000000PA' }),
        breakGlass: {
          grantId: 'bgg_01M4S9000000000000000000BJ',
          state: 'active',
          expiresAt: '2020-10-13T09:00:00.000Z',
          approvable: true,
        },
      } as ApprovalQueueItem,
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const live = list.querySelector(`li.card[data-operation="${OP}"] [data-break-glass]`)
    expect(live?.textContent).toMatch(/Made under break-glass; its grant ends 2099-10-13 09:00/)
    const ended = list.querySelector(`li.card[data-operation="${OTHER_OP}"] [data-break-glass]`)
    expect(ended?.textContent).toMatch(
      /has ended or can no longer be used; it can no longer be approved/,
    )
    const passed = list.querySelector(
      'li.card[data-operation="op_01M4S9000000000000000000PA"] [data-break-glass]',
    )
    expect(passed?.textContent).toMatch(/it can no longer be approved/)
  })

  it('says nothing waits only after a successful read, and a failed read is never empty', async () => {
    const world = new World()
    mountApp('/approvals', world)
    const nothing = await screen.findByText('Nothing is waiting for your approval.')
    expect(nothing.closest('#no-approvals')).not.toBeNull()
    expect(screen.getByRole('link', { name: 'See all plans' })).toHaveAttribute(
      'href',
      '/changes/plans',
    )
    cleanup()
    const failing = new World()
    failing.failures.set('GET /api/v1/approvals', {
      status: 503,
      code: 'UNAVAILABLE',
      message: 'The queue is unavailable.',
    })
    mountApp('/approvals', failing)
    expect(
      await screen.findByText('The queue is unavailable.', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Nothing is waiting for your approval.')).toBeNull()
  }, 20_000)

  it('shows an old read of the queue as stale with its age and a refresh, keeping the cards', async () => {
    const world = new World()
    world.queue = [hostileItem()]
    const { queryClient } = mountApp('/approvals', world)
    await screen.findByRole('list', { name: 'Operations waiting for approval' })
    world.failures.set('GET /api/v1/approvals', { status: 500, code: 'INTERNAL', message: 'Boom.' })
    await act(async () => {
      await queryClient.refetchQueries()
    })
    await waitFor(() =>
      expect(document.querySelector('[data-state="stale"]')?.textContent).toMatch(
        /Showing an earlier read of approvals queue.*Observed/,
      ),
    )
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
    expect(
      screen.getByRole('list', { name: 'Operations waiting for approval' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Nothing is waiting for your approval.')).toBeNull()
  })

  it('turns /approvals#operation=op_… into the review page of that operation’s plan', async () => {
    const world = new World()
    world.queue = [hostileItem()]
    world.plans.set(PLAN, hostilePlan())
    world.operations.set(OP, operationFor(OP))
    const { router } = mountApp(`/approvals#operation=${OP}`, world)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    // The review page's title says what the plan does.
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'Apply 1 migration to shop/platform/production',
      }),
    ).toBeInTheDocument()
    // The id is on the page (its breadcrumb names it too).
    expect((await screen.findAllByText(`${PLAN}`)).length).toBeGreaterThan(0)
    // The queue named the plan: the operation itself was not needed for the redirect.
    expect(world.gets(`/api/v1/operations/${OP}`).length).toBeLessThanOrEqual(1)
  })

  it('asks the operation for its plan when it is not in the person’s queue', async () => {
    const world = new World()
    world.operations.set(OTHER_OP, operationFor(OTHER_OP, { planId: OTHER_PLAN, state: 'queued' }))
    const { router } = mountApp(`/approvals#operation=${OTHER_OP}`, world)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${OTHER_PLAN}`))
    expect(world.gets(`/api/v1/operations/${OTHER_OP}`)).toHaveLength(1)
  })

  it('stays on the queue and says why when the operation of the link cannot be read', async () => {
    const world = new World()
    world.queue = [hostileItem()]
    const { router } = mountApp(`/approvals#operation=${OTHER_OP}`, world)
    expect(
      await screen.findByText(
        /Could not read the operation of this link: Not found\. \(OPERATION_NOT_FOUND\)/,
      ),
    ).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/approvals')
    expect(document.querySelector(`li.card[data-operation="${OP}"]`)).not.toHaveClass('focused')
  })

  it('never builds a path from a plan id the server sent that is not one', async () => {
    const world = new World()
    world.queue = [hostileItem({ planId: `../../admin${BIDI}` as typeof PLAN })]
    const { router } = mountApp(`/approvals#operation=${OP}`, world)
    const card = await waitFor(() => {
      const element = document.querySelector(`li.card[data-operation="${OP}"]`)
      if (!(element instanceof HTMLElement)) throw new Error('no card yet')
      return element
    })
    expect(card).toHaveClass('focused')
    expect(within(card).queryByRole('link')).toBeNull()
    expect(
      within(card).getByText('The plan of this operation cannot be opened here.'),
    ).toBeInTheDocument()
    await act(async () => {})
    expect(router.state.location.pathname).toBe('/approvals')
  })

  it('ignores a fragment that is not exactly an operation id, and requests nothing for it', async () => {
    for (const fragment of [
      '#operation=op_x',
      `#operation=${OP}&x=1`,
      `#operation=${OP.toLowerCase()}`,
      '#operation=../../admin',
      `#OPERATION=${OP}`,
      `#operation=${OP}%0A`,
      `#operation=//evil.example`,
    ]) {
      const world = new World()
      world.queue = [hostileItem()]
      const { router } = mountApp(`/approvals${fragment}`, world)
      await screen.findByRole('list', { name: 'Operations waiting for approval' })
      expect(router.state.location.pathname, fragment).toBe('/approvals')
      expect(world.gets('/api/v1/operations'), fragment).toEqual([])
      expect(document.querySelectorAll('li.focused'), fragment).toHaveLength(0)
      cleanup()
    }
  })

  it('reloads the page when the fragment changes, so nothing acts on the previous link', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    const world = new World()
    mountApp('/approvals', world)
    await screen.findByText('Nothing is waiting for your approval.')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('has no accessibility violations', async () => {
    const world = new World()
    world.queue = [hostileItem()]
    mountApp('/approvals', world)
    await screen.findByRole('list', { name: 'Operations waiting for approval' })
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('approves selected alike operations in one decision after showing their combined impact (D-9)', async () => {
    const world = new World()
    world.queue = [
      hostileItem(),
      hostileItem({ operationId: OTHER_OP, planId: OTHER_PLAN, actorClient: 'web', ownPlan: true }),
      hostileItem({
        operationId: 'op_01M4S9000000000000000000CC',
        planId: 'pln_01M4S9000000000000000000CC',
        class: 'critical',
      }),
    ]
    world.impact = (ids) => impactFor(ids)
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const cards = list.querySelectorAll('li.card[data-operation]')
    // A critical plan is approved on its own page: no checkbox.
    expect(
      within(cards[2] as HTMLElement).queryByRole('checkbox', {
        name: 'Select for a batch approval',
      }),
    ).toBeNull()
    expect(
      within(cards[2] as HTMLElement).getByText(/Critical plans are approved one by one/),
    ).toBeInTheDocument()
    await userEvent.click(
      within(cards[0] as HTMLElement).getByRole('checkbox', {
        name: 'Select for a batch approval',
      }),
    )
    await userEvent.click(
      within(cards[1] as HTMLElement).getByRole('checkbox', {
        name: 'Select for a batch approval',
      }),
    )
    const impact = await screen.findByRole('region', {
      name: 'Combined impact of the selected operations',
    })
    // Untrusted text from the plans is shown inert, never as markup.
    expect(impact.querySelector('b')).toBeNull()
    expect(within(impact).getByText(/2 production, 0 non-production/)).toBeInTheDocument()
    expect(await axeViolations(document.body)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Approve 2 selected' }))
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Approve 2 operations in one decision',
    })
    for (const box of within(dialog).getAllByRole('checkbox')) await userEvent.click(box)
    expect(await axeViolations(dialog)).toEqual([])
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve all 2' }))
    await waitFor(() => expect(world.posts('/approvals/batch-approve')).toHaveLength(1))
    const sent = world.posts('/approvals/batch-approve')[0]?.body as Record<string, unknown>
    // The hashes and the digest exactly as the server's combined impact named them.
    expect(sent).toEqual({
      items: [
        { operationId: OP, planHash: HASH },
        { operationId: OTHER_OP, planHash: HASH },
      ],
      digest: DIGEST,
      acknowledgeSelfApproval: true,
      acknowledgeActors: true,
    })
    expect(await screen.findByText('Approved 2 operations in one decision.')).toBeInTheDocument()
  })

  it('offers no batch decision for a set the server says is not alike', async () => {
    const world = new World()
    world.queue = [hostileItem(), hostileItem({ operationId: OTHER_OP, planId: OTHER_PLAN })]
    world.impact = (ids) => ({
      ...impactFor(ids),
      alike: { ok: false, reasons: ['tiers_differ'] },
    })
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    for (const card of list.querySelectorAll('li.card[data-operation]')) {
      await userEvent.click(
        within(card as HTMLElement).getByRole('checkbox', { name: 'Select for a batch approval' }),
      )
    }
    expect(
      (await screen.findAllByText('The plans are on different tiers.')).length,
    ).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Approve 2 selected' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(world.posts('/approvals/batch-approve')).toEqual([])
  })
})

describe('authorization windows on the approvals page (D-8)', () => {
  it('authorizes selected own plans with one confirmation, from the server’s combined impact, and revokes', async () => {
    const world = new World()
    world.plans.set(
      PLAN,
      hostilePlan({
        state: 'active',
        operationId: null,
        actor: { identityId: 'idn_01M4S9000000000000000000ID', kind: 'human', via: 'web' },
      } as never),
    )
    world.plans.set(
      OTHER_PLAN,
      hostilePlan({
        id: OTHER_PLAN,
        state: 'active',
        operationId: null,
        class: 'critical',
        actor: { identityId: 'idn_01M4S9000000000000000000ID', kind: 'human', via: 'web' },
      } as never),
    )
    world.windowPreview = (ids) => ({
      ...impactFor(ids.map(() => OP)),
      items: ids.map((planId) => ({ ...impactFor([OP]).items[0], planId, operationId: null })),
    })
    mountApp('/approvals', world)
    const section = await screen.findByRole('region', {
      name: 'Authorize several of your plans at once',
    })
    // What a window is always shows; the plans come when asked for.
    const choose = await within(section).findByRole('button', { name: 'Choose plans' })
    expect(within(section).getByText(/A critical plan is never included/)).toBeVisible()
    expect(within(section).getByRole('checkbox', { hidden: true })).not.toBeVisible()
    await userEvent.click(choose)
    expect(choose).toHaveAttribute('aria-expanded', 'true')
    const plans = await within(section).findByRole('list', {
      name: 'Your active plans to authorize',
    })
    // A critical plan is never offered.
    expect(plans.querySelectorAll('li[data-plan]')).toHaveLength(1)
    await userEvent.click(within(plans).getByRole('checkbox'))
    const impact = await within(section).findByRole('region', {
      name: 'Combined impact of the selected plans',
    })
    expect(impact.querySelector('b')).toBeNull()
    expect(await axeViolations(section)).toEqual([])
    await userEvent.click(
      within(section).getByRole('button', { name: 'Authorize 1 plans for 15 minutes' }),
    )
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Authorize 1 plans for 15 minutes',
    })
    await userEvent.click(within(dialog).getByRole('checkbox'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Authorize 1 plans' }))
    await waitFor(() => expect(world.posts('/authorization-windows')).toHaveLength(1))
    expect(world.posts('/authorization-windows')[0]?.body).toEqual({
      plans: [{ planId: PLAN, planHash: HASH }],
      digest: DIGEST,
    })
    expect(
      await within(section).findByText('Authorized 1 plans for up to 15 minutes.'),
    ).toBeInTheDocument()
    const live = await within(section).findByRole('list', {
      name: 'Your active authorization windows',
    })
    await userEvent.click(within(live).getByRole('button', { name: 'Revoke' }))
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Revoke this authorization window?',
    })
    await userEvent.click(within(confirm).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(world.posts('/revoke')).toHaveLength(1))
  })
})

const DIGEST = `sha256:${'d'.repeat(64)}`

function impactFor(ids: readonly string[]) {
  return {
    count: ids.length,
    digest: DIGEST,
    items: ids.map((operationId, i) => ({
      planId: i === 0 ? PLAN : OTHER_PLAN,
      planHash: HASH,
      operationId,
      kind: 'migration.apply',
      class: 'high',
      tier: 'prod',
      actor: {
        identityId: 'idn_01M4S9000000000000000000ID',
        kind: 'human',
        via: i === 0 ? 'mcp' : 'web',
      },
      clientId: null,
      targetId: null,
      targetPath: null,
      clusterId: null,
      nodeId: null,
      lockSeverity: 'low',
      destructive: false,
      evidence: 'present',
      requiredApprovals: 1,
    })),
    targets: [{ id: 'tgt_01M4S9000000000000000000TT', path: `shop/<b>x</b>${BIDI}` }],
    clusters: [],
    nodes: [],
    classes: { high: ids.length },
    tiers: { prod: ids.length, nonprod: 0, unknown: 0 },
    kinds: [{ kind: 'migration.apply', count: ids.length }],
    lockSeverities: { low: ids.length },
    destructive: { yes: 0, no: ids.length, unknown: 0 },
    evidence: { present: ids.length },
    actors: [
      {
        actor: { identityId: 'idn_01M4S9000000000000000000ID', kind: 'human', via: 'mcp' },
        clientId: null,
        count: 1,
      },
      {
        actor: { identityId: 'idn_01M4S9000000000000000000ID', kind: 'human', via: 'web' },
        clientId: null,
        count: 1,
      },
    ],
    alike: { ok: true, reasons: [] },
  }
}
