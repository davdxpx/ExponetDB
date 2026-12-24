import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hostileItem, hostilePlan, mountApp, OP, PLAN, World } from '../plans/support.tsx'

/** Truthful states (C-28) of the batch approval and the authorization windows (maturation D-8, D-9). */
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const OWN = { identityId: 'idn_01M4S9000000000000000000ID', kind: 'human', via: 'web' }

async function windowsSection() {
  return screen.findByRole('region', { name: 'Authorize several of your plans at once' })
}

describe('authorization windows: truthful states', () => {
  it('says no window is active and no plan can be covered only after successful reads (empty)', async () => {
    const world = new World()
    mountApp('/approvals', world)
    const section = await windowsSection()
    expect(
      await within(section).findByText('No authorization window is active.'),
    ).toBeInTheDocument()
    expect(
      await within(section).findByText('You have no active plan that a window could cover.'),
    ).toBeInTheDocument()
  })

  it('shows a failed read of the windows as a failure, never as none active', async () => {
    const world = new World()
    world.failures.set('GET /api/v1/authorization-windows', {
      status: 503,
      code: 'UNAVAILABLE',
      message: 'The windows are unavailable.',
    })
    mountApp('/approvals', world)
    const section = await windowsSection()
    expect(
      await within(section).findByText('The windows are unavailable.', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(within(section).queryByText('No authorization window is active.')).toBeNull()
  }, 20_000)

  it('says the list of own plans is partial when the server has more', async () => {
    const world = new World()
    world.plans.set(PLAN, hostilePlan({ state: 'active', operationId: null, actor: OWN } as never))
    world.plansNextCursor = 'next-page'
    mountApp('/approvals', world)
    const section = await windowsSection()
    expect(
      await within(section).findByText(/Only your newest 50 active plans are listed; more exist/),
    ).toBeInTheDocument()
  })

  it('drops the choice of plans when the list closes, so nothing stays selected out of sight', async () => {
    const world = new World()
    world.plans.set(PLAN, hostilePlan({ state: 'active', operationId: null, actor: OWN } as never))
    mountApp('/approvals', world)
    const section = await windowsSection()
    await userEvent.click(await within(section).findByRole('button', { name: 'Choose plans' }))
    await userEvent.click(within(section).getByRole('checkbox'))
    expect(
      await within(section).findByRole('button', { name: 'Authorize 1 plans for 15 minutes' }),
    ).toBeInTheDocument()
    await userEvent.click(within(section).getByRole('button', { name: 'Choose plans' }))
    expect(
      within(section).queryByRole('button', { name: 'Authorize 1 plans for 15 minutes' }),
    ).toBeNull()
    await userEvent.click(within(section).getByRole('button', { name: 'Choose plans' }))
    expect(within(section).getByRole('checkbox')).not.toBeChecked()
  })

  it('keeps an earlier read of the windows with its age when a refresh fails (stale)', async () => {
    const world = new World()
    world.windows = [
      {
        id: 'awn_01M4S9000000000000000000WW',
        client: 'web',
        maxClass: 'high',
        tiers: ['prod'],
        actions: ['plan.apply'],
        digest: `sha256:${'d'.repeat(64)}`,
        createdAt: '2026-10-13T08:05:00.000Z',
        expiresAt: '2099-10-13T08:20:00.000Z',
        revokedAt: null,
        maxUses: 2,
        uses: 1,
        state: 'active',
        plans: [],
      },
    ]
    const { queryClient } = mountApp('/approvals', world)
    const section = await windowsSection()
    const live = await within(section).findByRole('list', {
      name: 'Your active authorization windows',
    })
    // A window's end is a deadline ahead ("in …"), never "dated in the future" (WEB-1 round 2).
    const end = live.querySelector('time')
    expect(end?.textContent).toMatch(/^in .*\(2099-10-13 08:20 UTC\)$/)
    expect(live.textContent).not.toMatch(/future/)
    world.failures.set('GET /api/v1/authorization-windows', {
      status: 500,
      code: 'INTERNAL',
      message: 'Boom.',
    })
    await act(async () => {
      await queryClient.refetchQueries()
    })
    await waitFor(() =>
      expect(section.querySelector('[data-state="stale"]')?.textContent).toMatch(
        /Showing an earlier read of authorization windows/,
      ),
    )
    expect(
      within(section).getByRole('list', { name: 'Your active authorization windows' }),
    ).toBeInTheDocument()
  })
})

describe('batch approval: truthful states', () => {
  it('shows a failed read of the combined impact and offers no decision', async () => {
    const world = new World()
    world.queue = [hostileItem()]
    world.failures.set('GET /api/v1/approvals/impact', {
      status: 503,
      code: 'UNAVAILABLE',
      message: 'The impact is unavailable.',
    })
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const card = list.querySelector(`li.card[data-operation="${OP}"]`) as HTMLElement
    await userEvent.click(
      within(card).getByRole('checkbox', { name: 'Select for a batch approval' }),
    )
    expect(
      await screen.findByText('The impact is unavailable.', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve 1 selected' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  }, 20_000)

  it('keeps an earlier read of the combined impact with its age when a refresh fails (stale)', async () => {
    const world = new World()
    world.queue = [hostileItem()]
    world.impact = () => ({
      count: 1,
      digest: `sha256:${'d'.repeat(64)}`,
      items: [],
      targets: [],
      clusters: [],
      nodes: [],
      classes: { high: 1 },
      tiers: { prod: 1, nonprod: 0, unknown: 0 },
      kinds: [{ kind: 'migration.apply', count: 1 }],
      lockSeverities: {},
      destructive: { yes: 0, no: 0, unknown: 1 },
      evidence: {},
      actors: [],
      alike: { ok: true, reasons: [] },
    })
    const { queryClient } = mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const card = list.querySelector(`li.card[data-operation="${OP}"]`) as HTMLElement
    await userEvent.click(
      within(card).getByRole('checkbox', { name: 'Select for a batch approval' }),
    )
    await screen.findByRole('region', { name: 'Combined impact of the selected operations' })
    world.failures.set('GET /api/v1/approvals/impact', {
      status: 500,
      code: 'INTERNAL',
      message: 'Boom.',
    })
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['approvals', 'impact'] })
    })
    await waitFor(() =>
      expect(document.querySelector('[data-state="stale"]')?.textContent).toMatch(
        /Showing an earlier read of combined impact/,
      ),
    )
  })
})
