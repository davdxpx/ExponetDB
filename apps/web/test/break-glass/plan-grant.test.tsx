import '@testing-library/jest-dom/vitest'
import type { ApprovalQueueItem } from '@exponetdb/sdk/operations'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { grantApprovable, type PlanBreakGlass } from '../../src/features/break-glass/plan-grant.tsx'
import {
  hostileItem,
  hostilePlan,
  mountApp,
  OP,
  operationFor,
  PLAN,
  World,
} from '../plans/support.tsx'

afterEach(cleanup)

const GRANT = 'bgl_01JZ0000000000000000000001'
const REMEDIATION =
  'Plan the change again without the grant, or have the person activate a new grant if the emergency continues.'

function grant(over: Partial<PlanBreakGlass> = {}): PlanBreakGlass {
  return {
    grantId: GRANT,
    state: 'active',
    expiresAt: '2099-10-13T09:00:00.000Z',
    approvable: true,
    ...over,
  }
}

/** A plan made under a grant that waits for one approval, as the plan read and the queue send it. */
function grantWorld(breakGlass: PlanBreakGlass): World {
  const world = new World()
  world.queue = [hostileItem({ breakGlass } as Partial<ApprovalQueueItem>)]
  world.plans.set(PLAN, hostilePlan({ breakGlass } as never))
  world.operations.set(OP, operationFor(OP))
  return world
}

async function grantRow(): Promise<HTMLElement> {
  return waitFor(() => {
    const row = document.querySelector('[data-plan-checklist] [data-check="break-glass"]')
    if (!(row instanceof HTMLElement)) throw new Error('no break-glass row yet')
    return row
  })
}

function header(): HTMLElement {
  const element = document.querySelector('[data-slot="page-header"]')
  if (!(element instanceof HTMLElement)) throw new Error('no header')
  return element
}

describe('a plan made under a break-glass grant (UXT-4 N3)', () => {
  it('says when the grant ends and that an approval is accepted only until then', async () => {
    mountApp(`/changes/plans/${PLAN}`, grantWorld(grant()))
    const row = await grantRow()
    expect(row).toHaveAttribute('data-grant-state', 'active')
    expect(row).toHaveTextContent(`Made under break-glass grant ${GRANT}, which ends`)
    expect(row).toHaveTextContent('An approval is accepted only until then.')
    expect(within(row).getByRole('link', { name: 'Open the grant' })).toHaveAttribute(
      'href',
      `/settings/break-glass/${GRANT}`,
    )
    await waitFor(() =>
      expect(within(header()).getByRole('button', { name: 'Approve' })).toBeInTheDocument(),
    )
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('offers no approval once the server says the grant ended, and says what to do instead', async () => {
    mountApp(
      `/changes/plans/${PLAN}`,
      grantWorld(
        grant({ state: 'expired', expiresAt: '2026-10-13T08:10:00.000Z', approvable: false }),
      ),
    )
    const row = await grantRow()
    expect(row).toHaveAttribute('data-grant-state', 'expired')
    expect(row).toHaveTextContent('An approval is refused and nothing further under it starts.')
    expect(row).toHaveTextContent(REMEDIATION)
    const approvals = document.querySelector(
      '[data-plan-checklist] [data-check="approvals"]',
    ) as HTMLElement
    expect(approvals).toHaveTextContent(
      'The break-glass grant this plan was made under has ended, so no approval is offered.',
    )
    expect(within(header()).queryByRole('button', { name: 'Approve' })).toBeNull()
  })

  it('names a revoked grant as revoked', async () => {
    mountApp(`/changes/plans/${PLAN}`, grantWorld(grant({ state: 'revoked', approvable: false })))
    const row = await grantRow()
    expect(row).toHaveTextContent(
      `The break-glass grant ${GRANT} this plan was made under was revoked.`,
    )
  })

  it('takes Approve away at the grant’s end on this clock, before the next read', async () => {
    const soon = new Date(Date.now() + 1_500).toISOString()
    mountApp(`/changes/plans/${PLAN}`, grantWorld(grant({ expiresAt: soon })))
    await waitFor(() =>
      expect(within(header()).getByRole('button', { name: 'Approve' })).toBeInTheDocument(),
    )
    await waitFor(
      () => expect(within(header()).queryByRole('button', { name: 'Approve' })).toBeNull(),
      { timeout: 4_000 },
    )
    // The row and the gate flip on their own timers at the same instant: within one render pass.
    await waitFor(
      () =>
        expect(document.querySelector('[data-check="break-glass"]')).toHaveTextContent(
          'An approval is refused',
        ),
      { timeout: 500 },
    )
  })

  it('shows the remediation and the grant of a late approval the server refuses', async () => {
    const user = userEvent.setup()
    const world = grantWorld(grant())
    world.failures.set('POST /api/v1/approvals', {
      status: 409,
      code: 'BREAK_GLASS_GRANT_ENDED',
      message:
        'The break-glass grant this plan was made under was revoked or expired; nothing further under it starts.',
      remediation: REMEDIATION,
      details: { grantId: GRANT, state: 'expired' },
    })
    mountApp(`/changes/plans/${PLAN}`, world)
    await waitFor(() =>
      expect(within(header()).getByRole('button', { name: 'Approve' })).toBeInTheDocument(),
    )
    await user.click(within(header()).getByRole('button', { name: 'Approve' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve this plan?' })
    await user.type(
      within(dialog).getByLabelText(/To confirm, type the target path/),
      'shop/platform/production',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Approve plan' }))
    expect(await within(dialog).findByText('BREAK_GLASS_GRANT_ENDED')).toBeInTheDocument()
    expect(within(dialog).getByText(REMEDIATION)).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: GRANT })).toHaveAttribute(
      'href',
      `/settings/break-glass/${GRANT}`,
    )
  })

  it('names the grant’s end in the approvals list, and an ended grant cannot be batch-approved', async () => {
    const world = new World()
    world.queue = [
      hostileItem({ breakGlass: grant() } as Partial<ApprovalQueueItem>),
      hostileItem({
        operationId: 'op_01M4S9000000000000000000BB',
        planId: 'pln_01M4S9000000000000000000BB',
        breakGlass: grant({ state: 'expired', approvable: false }),
      } as Partial<ApprovalQueueItem>),
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const [open, ended] = [...list.querySelectorAll('li.card[data-operation]')] as HTMLElement[]
    expect(open?.querySelector('[data-approval-grant]')).toHaveTextContent(
      /Break-glass grant ends .*; approve before then/,
    )
    expect(within(open as HTMLElement).getByRole('checkbox')).toBeInTheDocument()
    expect(ended?.querySelector('[data-approval-grant="ended"]')).toHaveTextContent(
      'Break-glass grant ended; an approval is refused',
    )
    expect(within(ended as HTMLElement).queryByRole('checkbox')).toBeNull()
  })
  it('drops a plan from the batch selection and its box when the grant ends on this clock (REV-BGUI R3-1)', async () => {
    const user = userEvent.setup()
    const world = new World()
    const soon = new Date(Date.now() + 1_500).toISOString()
    world.queue = [
      hostileItem({ breakGlass: grant({ expiresAt: soon }) } as Partial<ApprovalQueueItem>),
      hostileItem({
        operationId: 'op_01M4S9000000000000000000BB',
        planId: 'pln_01M4S9000000000000000000BB',
      }),
    ]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    const [underGrant, plain] = [
      ...list.querySelectorAll('li.card[data-operation]'),
    ] as HTMLElement[]
    await user.click(within(underGrant as HTMLElement).getByRole('checkbox'))
    await user.click(within(plain as HTMLElement).getByRole('checkbox'))
    const toolbar = await screen.findByRole('region', { name: 'Batch approval' })
    expect(within(toolbar).getByText('2 selected')).toBeInTheDocument()
    // At the grant's end its box goes and the selection keeps only what can still be approved.
    await waitFor(
      () => expect(within(underGrant as HTMLElement).queryByRole('checkbox')).toBeNull(),
      { timeout: 4_000 },
    )
    expect(underGrant?.querySelector('[data-approval-grant="ended"]')).toBeInTheDocument()
    expect(
      within(screen.getByRole('region', { name: 'Batch approval' })).getByText('1 selected'),
    ).toBeInTheDocument()
    expect(within(plain as HTMLElement).getByRole('checkbox')).toBeChecked()
  })

  it('says a grant the server no longer lets be used before its end cannot be used, not that it ended (REV-BGUI R3-2)', async () => {
    // An active grant with its end ahead that the server calls not approvable: its holder lost
    // the owner role. Not "ended 2099-…".
    const unusable = grant({ state: 'active', approvable: false })
    mountApp(`/changes/plans/${PLAN}`, grantWorld(unusable))
    const row = await grantRow()
    expect(row).toHaveTextContent(
      `The break-glass grant ${GRANT} this plan was made under can no longer be used, although its time box runs until`,
    )
    expect(row).not.toHaveTextContent(/ended/)
    expect(row).toHaveTextContent(REMEDIATION)
    expect(within(header()).queryByRole('button', { name: 'Approve' })).toBeNull()
    // The approvals check says the same, not that the grant ended (REV-BGUI R4-1).
    const approvals = document.querySelector(
      '[data-plan-checklist] [data-check="approvals"]',
    ) as HTMLElement
    expect(approvals).toHaveTextContent(
      'The break-glass grant this plan was made under can no longer be used, so no approval is offered.',
    )
    expect(approvals).not.toHaveTextContent(/ended/)
    cleanup()
    const world = new World()
    world.queue = [hostileItem({ breakGlass: unusable } as Partial<ApprovalQueueItem>)]
    mountApp('/approvals', world)
    const list = await screen.findByRole('list', { name: 'Operations waiting for approval' })
    expect(list.querySelector('[data-approval-grant="unusable"]')).toHaveTextContent(
      'Break-glass grant can no longer be used; an approval is refused',
    )
    expect(within(list).queryByRole('checkbox')).toBeNull()
  })
})

describe('grantApprovable', () => {
  it('follows the server and the clock, and holds for a plan made under no grant', () => {
    const now = Date.parse('2026-10-13T08:00:00Z')
    expect(grantApprovable(undefined, now)).toBe(true)
    expect(grantApprovable(grant({ expiresAt: '2026-10-13T08:00:01Z' }), now)).toBe(true)
    expect(grantApprovable(grant({ expiresAt: '2026-10-13T08:00:00Z' }), now)).toBe(false)
    expect(grantApprovable(grant({ approvable: false }), now)).toBe(false)
    // A used-up grant still holds a plan it was used for.
    expect(grantApprovable(grant({ state: 'used_up' }), now)).toBe(true)
  })
})
