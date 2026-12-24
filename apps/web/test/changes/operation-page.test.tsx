import '@testing-library/jest-dom/vitest'
import { focusManager } from '@tanstack/react-query'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { operationPolling } from '../../src/features/changes/model.ts'
import {
  BIDI,
  ChangesWorld,
  HASH,
  hostileItem,
  hostilePlan,
  mountChanges,
  nodeEnrollPlan,
  OP,
  OP2,
  operationFor,
  PLAN,
  SERVER,
  serverRecord,
  ZWSP,
} from './support.tsx'

const DEFAULT_POLLING = { ...operationPolling }

afterEach(() => {
  cleanup()
  Object.assign(operationPolling, DEFAULT_POLLING)
  focusManager.setFocused(undefined)
})

beforeEach(() => {
  focusManager.setFocused(true)
})

const label = (cp: number) => `⟨U+${cp.toString(16).toUpperCase().padStart(4, '0')}⟩`

function worldWith(over: Parameters<typeof operationFor>[1] = {}): ChangesWorld {
  const world = new ChangesWorld()
  world.plans.set(PLAN, hostilePlan())
  world.operations.set(OP, operationFor(OP, over))
  return world
}

async function openOperation(world: ChangesWorld, id = OP) {
  const mounted = mountChanges(`/changes/operations/${id}`, world)
  await screen.findByRole('heading', { level: 1, name: /Operation/ })
  const frame = await waitFor(() => {
    const element = document.querySelector(`[data-plan-frame][data-operation="${id}"]`)
    if (!(element instanceof HTMLElement)) throw new Error('no operation yet')
    return element
  })
  const header = document.querySelector('[data-slot="page-header"]') as HTMLElement
  return { ...mounted, frame, header }
}

const outcomeOf = (frame: HTMLElement) =>
  frame.querySelector('[data-plan-block="outcome"]') as HTMLElement

describe('the operation page', () => {
  it('renders "page not found" for a path that is not an operation id, and requests nothing', async () => {
    for (const bad of ['op_x', 'OP_01M4S9000000000000000000AA', 'op_01M4S9000000000000000000A']) {
      const world = new ChangesWorld()
      mountChanges(`/changes/operations/${bad}`, world)
      expect(await screen.findByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
      expect(world.gets('/api/v1/operations')).toEqual([])
      cleanup()
    }
  })

  it('renders "page not found" for an operation the server does not show', async () => {
    mountChanges(`/changes/operations/${OP}`, new ChangesWorld())
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
  })

  it('shows the loading state while the operation is read', async () => {
    const world = worldWith()
    world.held.add(`GET /api/v1/operations/${OP}`)
    mountChanges(`/changes/operations/${OP}`, world)
    expect(await screen.findByRole('heading', { level: 1, name: /Operation/ })).toBeVisible()
    await waitFor(() => expect(document.querySelector('[data-state="loading"]')).not.toBeNull())
    expect(document.querySelector('[data-plan-frame]')).toBeNull()
  })

  it('shows a failed read as failed, never as an empty page', async () => {
    const world = worldWith()
    world.failures.set(`GET /api/v1/operations/${OP}`, {
      status: 500,
      code: 'INTERNAL',
      message: 'The operation store is unavailable.',
    })
    mountChanges(`/changes/operations/${OP}`, world)
    expect(await screen.findByText('The operation store is unavailable.')).toBeInTheDocument()
    expect(screen.getByText('Could not read operation')).toBeInTheDocument()
    expect(screen.getByText('This does not mean that nothing is there.')).toBeInTheDocument()
    expect(document.querySelector('[data-plan-frame]')).toBeNull()
  })

  it('says that a migration given up is not applied, only once that is verified', async () => {
    const over = { kind: 'migration.give_up', applyOutcome: 'applied' } as const
    const done = await openOperation(
      worldWith({ ...over, state: 'succeeded', verificationOutcome: 'passed' }),
    )
    expect(
      within(done.frame).getByText(/^The migration is given up\. It is not applied/),
    ).toBeVisible()
    cleanup()
    const open = await openOperation(
      worldWith({ ...over, state: 'verifying', verificationOutcome: 'pending' }),
    )
    expect(within(open.frame).queryByText(/given up/)).toBeNull()
  })

  it('frames a production operation, links its plan and keeps apply and verify apart', async () => {
    const world = worldWith({
      state: 'verifying',
      applyOutcome: 'applied',
      verificationOutcome: 'pending',
    })
    const { frame } = await openOperation(world)
    expect(frame).toHaveAttribute('data-tier', 'production')
    // Production is said once: the chip beside the title, the frame and one sentence.
    expect(within(frame).getByText('This operation changes production.')).toBeInTheDocument()
    expect(
      screen
        .getByRole('heading', { level: 1 })
        .parentElement?.querySelector('[data-tier="production"]'),
    ).not.toBeNull()
    expect(
      document.querySelectorAll('[data-tier="production"]:not([data-plan-frame])'),
    ).toHaveLength(1)
    expect(document.querySelectorAll('[data-production-notice]')).toHaveLength(1)
    // The title says what happens; the header names the state and who started it.
    // The count comes from the plan the operation applies, once it is read.
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Apply 1 migration to shop/platform/production',
      ),
    )
    const header = document.querySelector('[data-slot="page-header"]') as HTMLElement
    expect(header).toHaveTextContent('Started by you via MCP (an AI agent)')
    expect(within(header).getByRole('link', { name: 'Review the plan' })).toHaveAttribute(
      'href',
      `/changes/plans/${PLAN}`,
    )
    // The facts are technical details, closed until opened.
    const details = frame.querySelector(
      'details[data-operation-block="facts"]',
    ) as HTMLDetailsElement
    expect(details.open).toBe(false)
    const planLink = within(frame).getByRole('link', { name: `Review plan ${PLAN}` })
    expect(planLink).toHaveAttribute('href', `/changes/plans/${PLAN}`)
    expect(await within(frame).findByText(HASH)).toBeInTheDocument()
    const outcome = outcomeOf(frame)
    expect(outcome.querySelector('[data-indicator="apply"]')).toHaveAttribute(
      'data-outcome',
      'applied',
    )
    expect(outcome.querySelector('[data-indicator="verification"]')).toHaveAttribute(
      'data-outcome',
      'running',
    )
    // Applied is never one success: no done tone and no "succeeded" while verification runs.
    expect(outcome.querySelector('[data-tone="done"]')).toBeNull()
    expect(within(frame).queryByText('Succeeded')).toBeNull()
    expect(frame.querySelector('[data-state="verifying"]')?.textContent).toBe('Verifying')
  })

  it('titles a node operation by the server its plan names, and says why it is production', async () => {
    const world = new ChangesWorld()
    world.plans.set(PLAN, nodeEnrollPlan({ state: 'consumed', operationId: OP }))
    world.servers.set(SERVER, serverRecord('tour host'))
    world.operations.set(
      OP,
      operationFor(OP, {
        kind: 'node.enroll',
        state: 'queued',
        actor: { identityId: 'idn_01M4S9000000000000000000AZ', kind: 'human', via: 'web' },
        subject: { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: null },
      }),
    )
    const { frame, header } = await openOperation(world)
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Enroll a node on server tour host' }),
    ).toBeInTheDocument()
    expect(header).toHaveTextContent('Started by a person via Web App')
    expect(header.textContent).not.toContain('idn_01M4S9000000000000000000AZ')
    expect(
      within(frame).getByText('This operation has no target tier; it is treated as production.'),
    ).toBeInTheDocument()
    expect(
      document.querySelectorAll('[data-tier="production"]:not([data-plan-frame])'),
    ).toHaveLength(1)
    // Cancel is an action of the header while the operation has not started.
    expect(within(header).getByRole('button', { name: 'Cancel operation' })).toBeInTheDocument()
  })

  it('titles an operation read without a path by its plan’s path for the same target only', async () => {
    const world = worldWith({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
      subject: { ...operationFor(OP).subject, targetPath: null },
    })
    await openOperation(world)
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Apply 1 migration to shop/platform/production',
      ),
    )
    cleanup()
    const other = worldWith({
      subject: {
        ...operationFor(OP).subject,
        targetId: 'tgt_01M4S9000000000000000000AE',
        targetPath: null,
      },
    })
    await openOperation(other)
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        'Apply 1 migration to tgt_01M4S9000000000000000000AE',
      ),
    )
  })

  it('shows a non-production operation without the production frame', async () => {
    const world = worldWith({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
      subject: {
        ...operationFor(OP).subject,
        targetPath: 'shop/platform/staging',
        tier: 'nonprod',
      },
    })
    const { frame } = await openOperation(world)
    expect(frame).toHaveAttribute('data-tier', 'nonprod')
    expect(within(frame).queryByText('This operation changes production.')).toBeNull()
    expect(document.querySelector('[data-tier="production"]')).toBeNull()
    expect(within(frame).getByRole('link', { name: /shop/ })).toHaveAttribute(
      'href',
      '/t/shop/platform/staging',
    )
  })

  it('names the target by its id when the read gives no path, never as "no target"', async () => {
    const world = worldWith({
      subject: {
        ...operationFor(OP).subject,
        targetId: 'tgt_01M4S9000000000000000000AE',
        targetPath: null,
      },
    })
    const { frame } = await openOperation(world)
    expect(within(frame).getAllByText('tgt_01M4S9000000000000000000AE').length).toBeGreaterThan(0)
    expect(within(frame).queryByText('No target')).toBeNull()
  })

  it('offers no Verify again when the server says the operation is not retryable', async () => {
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'partially_applied',
      verificationOutcome: 'pending',
      nextAction: 'forward_fix',
      retryable: false,
      errorCode: 'MIGRATION_EXECUTION_FAILED',
    })
    const { frame } = await openOperation(world)
    expect(
      within(frame).getByText('Verification cannot be retried for this operation.'),
    ).toBeInTheDocument()
    expect(within(frame).queryByRole('button', { name: 'Verify again' })).toBeNull()
    expect(within(frame).getByRole('heading', { name: 'Before you act' })).toBeInTheDocument()
    const error = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(within(error).getByText('A migration statement failed.')).toBeInTheDocument()
  })

  it('verifies again on production only after the typed target path, once per press', async () => {
    const user = userEvent.setup()
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
      nextAction: 'inspect',
      retryable: true,
      errorCode: 'VERIFICATION_ERROR',
    })
    const { frame, header } = await openOperation(world)
    await within(frame).findByText(HASH)
    // Verify again is an action of the page header, not of the frame.
    expect(within(frame).queryByRole('button', { name: 'Verify again' })).toBeNull()
    await user.click(within(header).getByRole('button', { name: 'Verify again' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Verify this change again?' })
    // The plan confirmation: target, class and the full plan hash of the plan.
    expect(within(dialog).getByText(HASH)).toBeInTheDocument()
    const action = within(dialog).getByRole('button', { name: 'Verify change again' })
    expect(action).toHaveAttribute('aria-disabled', 'true')
    await user.click(action)
    expect(world.posts(`/operations/${OP}/retry-verification`)).toHaveLength(0)
    await user.type(
      within(dialog).getByLabelText(/To confirm, type the target path/),
      'shop/platform/production',
    )
    world.held.add(`POST /api/v1/operations/${OP}/retry-verification`)
    await user.dblClick(action)
    await user.click(action)
    await waitFor(() => expect(world.posts(`/operations/${OP}/retry-verification`)).toHaveLength(1))
    await act(async () => {})
    expect(world.posts(`/operations/${OP}/retry-verification`)).toHaveLength(1)
    expect(world.posts(`/operations/${OP}/retry-verification`)[0]?.body).toEqual({})
  })

  it('verifies again on non-production with a plain confirmation and says so', async () => {
    const user = userEvent.setup()
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
      retryable: true,
      subject: {
        ...operationFor(OP).subject,
        targetPath: 'shop/platform/staging',
        tier: 'nonprod',
      },
    })
    const { header } = await openOperation(world)
    await user.click(within(header).getByRole('button', { name: 'Verify again' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Verify this change again?' })
    await user.dblClick(within(dialog).getByRole('button', { name: 'Verify change again' }))
    await waitFor(() => expect(world.posts(`/operations/${OP}/retry-verification`)).toHaveLength(1))
    expect(
      await screen.findByText(`Verification of operation ${OP} starts again.`),
    ).toBeInTheDocument()
    expect(world.posts(`/operations/${OP}/retry-verification`)).toHaveLength(1)
  })

  it('asks for the typed target path when the plan cannot be read, and says the plan is missing', async () => {
    const user = userEvent.setup()
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
      retryable: true,
    })
    world.failures.set(`GET /api/v1/plans/${PLAN}`, {
      status: 500,
      code: 'INTERNAL',
      message: 'The plan store is unavailable.',
    })
    await openOperation(world)
    expect(
      await screen.findByText(/Could not read the plan of this operation: The plan store/),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Verify again' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Verify this change again?' })
    expect(within(dialog).getByLabelText(/To confirm, type the target path/)).toBeInTheDocument()
  })

  // VC-006: needs_attention of a kind without a retry or recovery plan had no exit at all.
  it('releases an operation that needs attention with a stated outcome and a reason, once', async () => {
    const user = userEvent.setup()
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'unknown',
      verificationOutcome: 'pending',
      retryable: false,
    })
    const { header, ...mounted } = await openOperation(world)
    expect(within(header).queryByRole('button', { name: 'Verify again' })).toBeNull()
    await user.click(within(header).getByRole('button', { name: 'Release operation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Release this operation?' })
    const action = within(dialog).getByRole('button', { name: 'Plan the release' })
    // Without a reason nothing is sent.
    await user.click(action)
    expect(world.posts(`/operations/${OP}/force-release`)).toHaveLength(0)
    await user.click(within(dialog).getByRole('radio', { name: /Not applied/ }))
    await user.type(
      within(dialog).getByRole('textbox', { name: /Why/ }),
      'Checked on the target: the table does not exist.',
    )
    await user.dblClick(action)
    await waitFor(() => expect(world.posts(`/operations/${OP}/force-release`)).toHaveLength(1))
    expect(world.posts(`/operations/${OP}/force-release`)[0]?.body).toEqual({
      outcome: 'not_applied',
      reason: 'Checked on the target: the table does not exist.',
    })
    // The plan page applies it, with a fresh re-authentication.
    await waitFor(() => expect(mounted.router.state.location.pathname).toContain(PLAN))
  })

  it('offers no release for an operation that does not need attention', async () => {
    const world = worldWith({ state: 'queued' })
    const { header } = await openOperation(world)
    expect(within(header).queryByRole('button', { name: 'Release operation' })).toBeNull()
  })

  it('cancels an operation that has not started, through a confirmation', async () => {
    const user = userEvent.setup()
    const world = worldWith({ state: 'queued' })
    const { header } = await openOperation(world)
    await user.click(within(header).getByRole('button', { name: 'Cancel operation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel this operation?' })
    expect(dialog).toHaveTextContent(
      'Only the person or client that applied the plan can cancel it.',
    )
    expect(world.posts('/cancel')).toHaveLength(0)
    await user.click(within(dialog).getByRole('button', { name: 'Cancel operation' }))
    await waitFor(() => expect(world.posts(`/operations/${OP}/cancel`)).toHaveLength(1))
    expect(await screen.findByText(`Operation ${OP} is canceled.`)).toBeInTheDocument()
  })

  it('shows a refused cancel with its catalog text and code', async () => {
    const user = userEvent.setup()
    const world = worldWith({ state: 'awaiting_approval' })
    world.failures.set(`POST /api/v1/operations/${OP}/cancel`, {
      status: 409,
      code: 'PLAN_BINDING_ACTOR',
      message: 'Only the identity and client that created the plan may use it.',
    })
    const { header } = await openOperation(world)
    await user.click(within(header).getByRole('button', { name: 'Cancel operation' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel this operation?' })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel operation' }))
    expect(
      await within(dialog).findByText(/Only the identity and client that created the plan/),
    ).toBeInTheDocument()
    expect(within(dialog).getByText(/PLAN_BINDING_ACTOR/)).toBeInTheDocument()
  })

  it('offers no cancel once the operation runs', async () => {
    await openOperation(worldWith({ state: 'running' }))
    expect(screen.queryByRole('button', { name: 'Cancel operation' })).toBeNull()
  })

  it('names an unknown error code as unknown, never as text it is not', async () => {
    const world = worldWith({ state: 'failed', applyOutcome: 'not_applied', errorCode: 'NEW_CODE' })
    const { frame } = await openOperation(world)
    const error = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(within(error).getByText(/does not know this code/)).toBeInTheDocument()
  })

  it('explains an operation its break-glass grant ended before: the server remediation and next step (UXT-4 N4)', async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'BREAK_GLASS_GRANT_ENDED',
      nextAction: 'replan',
      failure: {
        code: 'BREAK_GLASS_GRANT_ENDED',
        message:
          'The break-glass grant this plan was made under was revoked or expired; nothing further under it starts.',
        remediation:
          'Plan the change again without the grant, or have the person activate a new grant if the emergency continues.',
      },
    })
    const { frame } = await openOperation(world)
    const error = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(error.querySelector('[data-error-text]')).toHaveTextContent(
      'The break-glass grant this plan was made under was revoked or expired',
    )
    expect(error).not.toHaveTextContent(/does not know this code/)
    expect(error.querySelector('[data-error-remediation]')).toHaveTextContent(
      /Plan the change again without the grant/,
    )
    expect(error.querySelector('[data-error-next]')).toHaveTextContent(
      'Create a new plan for this change.',
    )
  })

  it('names the missing precondition of a failed enrollment, its remediation and where to look (UXT-2 F2)', async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'PRECONDITION_FAILED',
      failure: {
        code: 'PRECONDITION_FAILED',
        message: 'A precondition of this action is not met.',
        reason: 'node_pki_not_initialized',
        remediation: 'An operator runs `exponetdb node-pki init` once.',
      },
    })
    const { frame } = await openOperation(world)
    const error = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(error.querySelector('[data-error-reason]')).toHaveTextContent(
      /agent PKI of this installation is not initialized/,
    )
    expect(error.querySelector('[data-error-remediation]')).toHaveTextContent(/node-pki init/)
    expect(within(error).getByRole('link', { name: /certificates page/ })).toHaveAttribute(
      'href',
      '/infrastructure/certificates',
    )
  })

  it('shows an unknown reason as its code, never as text it is not', async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'CONFLICT',
      failure: { code: 'CONFLICT', message: 'Conflict.', reason: 'brand_new_reason' },
    })
    const { frame } = await openOperation(world)
    const error = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(error.querySelector('[data-error-reason]')).toHaveTextContent('brand_new_reason')
    expect(error.querySelector('[data-error-remediation]')).toBeNull()
    expect(within(error).queryByRole('link', { name: /certificates page/ })).toBeNull()
  })

  it('shows a stale reading with a note and withholds Verify again until it is read again', async () => {
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
      retryable: true,
    })
    const { header, queryClient } = await openOperation(world)
    expect(within(header).getByRole('button', { name: 'Verify again' })).toBeInTheDocument()
    world.failures.set(`GET /api/v1/operations/${OP}`, {
      status: 503,
      code: 'UNAVAILABLE',
      message: 'The operation store is unavailable.',
    })
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['operations', 'detail', OP] })
    })
    expect(await screen.findByText(/may be out of date/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Verify again' })).toBeNull()
  })

  it('shows the steps in order and the migrations with apply and verify apart', async () => {
    const world = worldWith({
      state: 'running',
      applyOutcome: 'not_started',
      steps: [
        { index: 1, name: `verify${BIDI}`, state: 'pending', startedAt: null, finishedAt: null },
        {
          index: 0,
          name: 'apply',
          state: 'running',
          startedAt: '2026-10-13T08:00:00.000Z',
          finishedAt: null,
        },
      ],
      migrations: [
        {
          migrationId: '01M4S9000000000000000000AB',
          name: `add_notes<script>`,
          applyOutcome: 'applied',
          verificationOutcome: 'pending',
          errorCode: null,
          sqlstate: null,
          statementIndex: null,
        },
      ],
    })
    const { frame } = await openOperation(world)
    const steps = [...frame.querySelectorAll('[data-plan-block="steps"] li[data-step]')]
    expect(steps.map((step) => step.getAttribute('data-step'))).toEqual(['0', '1'])
    expect(steps[1]?.textContent).toContain(label(0x202e))
    const row = frame.querySelector('[data-operation-block="migrations"] tr[data-migration]')
    expect(row?.querySelector('[data-indicator="apply"]')).toHaveAttribute(
      'data-outcome',
      'applied',
    )
    expect(row?.querySelector('[data-indicator="verification"]')).toHaveAttribute(
      'data-outcome',
      'pending',
    )
    expect(document.querySelector('script')).toBeNull()
  })

  it('says what the SQLSTATE of a failed statement means and what to do next (UXT-1 F-09)', async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'not_applied',
      migrations: [
        {
          migrationId: '01M4S9000000000000000000AB',
          name: 'bad_refunds',
          applyOutcome: 'not_applied',
          verificationOutcome: 'not_applicable',
          errorCode: 'MIGRATION_EXECUTION_FAILED',
          sqlstate: '42P01',
          statementIndex: 0,
        },
      ],
    })
    const { frame } = await openOperation(world)
    const row = frame.querySelector('[data-operation-block="migrations"] tr[data-migration]')
    expect(row?.querySelector('[data-sqlstate-meaning]')?.textContent).toContain('undefined table')
    const next = frame.querySelector('[data-operation-block="next"]') as HTMLElement
    expect(next.textContent).toContain('did not change the target')
    const link = within(next).getByRole('link', {
      name: 'Open the pending migrations of this target',
    })
    expect(link.getAttribute('href')).toMatch(/\/migrations\?view=pending$/)
    // When the plan names its project, "Revise" starts right here (UXT-4 (c)).
    const revise = await waitFor(() => {
      const found = next.querySelector<HTMLElement>('[data-revise-from-operation]')
      if (found === null) throw new Error('no revise')
      return found
    })
    expect(
      within(revise).getByRole('button', { name: 'Revise migration 01M4S9000000000000000000AB' }),
    ).toBeInTheDocument()
  })

  it("shows the condition, the redacted message on staging and the server's next steps (MIG F-09)", async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'not_applied',
      subject: {
        ...operationFor(OP).subject,
        targetPath: 'shop/platform/staging',
        tier: 'nonprod',
      },
      migrations: [
        {
          migrationId: '01M4S9000000000000000000AB',
          name: 'bad_refunds',
          applyOutcome: 'not_applied',
          verificationOutcome: 'not_applicable',
          errorCode: 'MIGRATION_EXECUTION_FAILED',
          sqlstate: '42P01',
          statementIndex: 1,
          condition: 'undefined_table',
          nextSteps: ['revise', 'discard'],
        },
      ],
    })
    world.permissions = ['migrations.plan']
    const { frame } = await openOperation(world)
    const row = frame.querySelector(
      '[data-operation-block="migrations"] tr[data-migration]',
    ) as HTMLElement
    expect(row.querySelector('[data-condition]')).toHaveTextContent('Condition undefined_table')
    // The message is never kept on any tier (it can quote row values): the page says where to read it.
    expect(row.querySelector('[data-server-message]')).toBeNull()
    expect(row.querySelector('[data-server-message-withheld]')).toHaveTextContent(
      'PostgreSQL’s message is not kept, because it can quote row values.',
    )
    const next = frame.querySelector('[data-operation-block="next"]') as HTMLElement
    const steps = next.querySelector(
      '[data-next-steps="01M4S9000000000000000000AB"]',
    ) as HTMLElement
    expect(steps.querySelector('[data-step="retry"]')).toBeNull()
    const revise = await waitFor(() => {
      const found = steps.querySelector<HTMLElement>('[data-step="revise"]')
      if (found === null) throw new Error('no revise')
      return found
    })
    expect(
      within(revise).getByRole('button', { name: 'Revise migration 01M4S9000000000000000000AB' }),
    ).toBeInTheDocument()
    expect(
      within(steps.querySelector('[data-step="discard"]') as HTMLElement).getByRole('button', {
        name: 'Discard',
      }),
    ).toBeInTheDocument()
    expect(await axeViolations()).toEqual([])
  })

  it('offers retry, resume and a follow-up migration as links, and no discard without the permission', async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'partially_applied',
      migrations: [
        {
          migrationId: '01M4S9000000000000000000AB',
          name: 'locked_out',
          applyOutcome: 'not_applied',
          verificationOutcome: 'not_applicable',
          errorCode: 'MIGRATION_EXECUTION_FAILED',
          sqlstate: '55P03',
          statementIndex: 0,
          condition: 'lock_not_available',
          nextSteps: ['retry', 'revise', 'discard', 'fix_forward'],
          failureKind: 'transient',
        },
        {
          migrationId: '01M4S9000000000000000000AC',
          name: 'half_done',
          applyOutcome: 'partially_applied',
          verificationOutcome: 'not_applicable',
          errorCode: 'MIGRATION_EXECUTION_FAILED',
          sqlstate: '57014',
          statementIndex: 2,
          nextSteps: ['resume'],
        },
      ],
    })
    const { frame } = await openOperation(world)
    const rows = frame.querySelectorAll('[data-operation-block="migrations"] tr[data-migration]')
    expect(rows[0]?.querySelector('[data-server-message-withheld]')).not.toBeNull()
    const next = frame.querySelector('[data-operation-block="next"]') as HTMLElement
    const first = next.querySelector(
      '[data-next-steps="01M4S9000000000000000000AB"]',
    ) as HTMLElement
    expect(
      within(first.querySelector('[data-step="retry"]') as HTMLElement).getByRole('link', {
        name: 'Open the pending migrations',
      }),
    ).toHaveAttribute('href', expect.stringMatching(/\/migrations\?view=pending$/))
    // The server's failure kind words the retry (UXT-1 round 2 N-02): transient clears by itself.
    const retry = first.querySelector('[data-step="retry"]') as HTMLElement
    expect(retry).toHaveAttribute('data-failure-kind', 'transient')
    expect(retry).toHaveTextContent('The failure is transient')
    expect(first.querySelector('[data-step="discard"]')).toBeNull()
    expect(
      within(first.querySelector('[data-step="fix_forward"]') as HTMLElement).getByRole('link', {
        name: 'Draft it in the SQL editor',
      }),
    ).toHaveAttribute('href', expect.stringMatching(/\/sql$/))
    const second = next.querySelector(
      '[data-next-steps="01M4S9000000000000000000AC"]',
    ) as HTMLElement
    expect(
      within(second.querySelector('[data-step="resume"]') as HTMLElement).getByRole('link', {
        name: 'Open the migration history',
      }),
    ).toHaveAttribute('href', expect.stringMatching(/\/migrations\?view=history$/))
    expect(second.querySelector('[data-step="revise"]')).toBeNull()
  })

  it('says what the prepare step of Verify again does: up.sql never runs (UXT-1 round 2 N-11)', async () => {
    const world = worldWith({
      kind: 'migration.verify',
      steps: [{ index: 0, name: 'prepare', state: 'succeeded', startedAt: null, finishedAt: null }],
    } as never)
    const { frame } = await openOperation(world)
    expect(frame.textContent).toContain('up.sql never runs here')
  })

  it('words a retry by the failure kind the server sends, never transient for a server problem (N-02)', async () => {
    const failed = (failureKind?: string) => ({
      migrationId: '01M4S9000000000000000000AB',
      name: 'disk_full',
      applyOutcome: 'not_applied',
      verificationOutcome: 'not_applicable',
      errorCode: 'MIGRATION_EXECUTION_FAILED',
      sqlstate: '53100',
      statementIndex: 0,
      nextSteps: ['retry', 'revise', 'discard'],
      ...(failureKind === undefined ? {} : { failureKind }),
    })
    for (const [kind, text] of [
      ['environment', 'once that is fixed on the server'],
      ['unknown', 'once the cause is gone'],
      [undefined, 'once the cause is gone'],
    ] as const) {
      const world = worldWith({
        state: 'failed',
        applyOutcome: 'not_applied',
        migrations: [failed(kind)],
      } as never)
      const { frame } = await openOperation(world)
      const retry = frame.querySelector('[data-step="retry"]') as HTMLElement
      expect(retry, String(kind)).toHaveTextContent(text)
      expect(retry).not.toHaveTextContent('transient')
      cleanup()
    }
  })

  it("shows the server's message, remediation and next step for a code it has no words for (UXT-4 round 2 N4)", async () => {
    const world = worldWith({
      state: 'canceled',
      applyOutcome: 'not_started',
      verificationOutcome: 'not_applicable',
      errorCode: 'SOME_FUTURE_CODE',
      failure: {
        code: 'SOME_FUTURE_CODE',
        message: 'The grant this plan was made under ended.',
        remediation: 'Plan the change again without the grant.',
      },
      nextAction: 'replan',
    } as never)
    const { frame } = await openOperation(world)
    const block = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(block.querySelector('[data-error-text]')).toHaveTextContent(
      'The server says: The grant this plan was made under ended.',
    )
    expect(block.querySelector('[data-error-remediation]')).toHaveTextContent(
      'Plan the change again without the grant.',
    )
    expect(block.querySelector('[data-error-next]')).toHaveTextContent(
      'Next step: Create a new plan for this change.',
    )
    expect(block).not.toHaveTextContent('does not know this code')
    // A canceled operation that never applied says its checks did not run (round 2 F4).
    expect(frame).toHaveTextContent('Nothing was applied, so the checks did not run.')
  })

  it('shows the remediation of a known code too, without a reason', async () => {
    const world = worldWith({
      state: 'failed',
      applyOutcome: 'not_started',
      verificationOutcome: 'not_applicable',
      errorCode: 'BREAK_GLASS_GRANT_ENDED',
      failure: {
        code: 'BREAK_GLASS_GRANT_ENDED',
        message: 'ignored for a known code',
        remediation: 'Plan the change again without the grant.',
      },
      nextAction: 'replan',
    } as never)
    const { frame } = await openOperation(world)
    const block = frame.querySelector('[data-operation-block="error"]') as HTMLElement
    expect(block.querySelector('[data-error-text]')).not.toHaveTextContent('The server says')
    expect(block.querySelector('[data-error-remediation]')).toHaveTextContent(
      'Plan the change again without the grant.',
    )
    expect(block.querySelector('[data-error-next]')).not.toBeNull()
  })

  it('counts a failed verify.sql check in its own layer and says what to do next (UXT-1 N-01)', async () => {
    const layer = (status: string, checks: number, failed: number) => ({
      status,
      checks,
      failed,
      firstFailure: null,
    })
    const world = worldWith({
      state: 'verification_failed',
      applyOutcome: 'applied',
      verificationOutcome: 'failed',
      verifications: [
        {
          verificationId: 'vrf_01JZ00000000000000000000V1',
          migrationId: '01M96F3AAAAAAAAAAAAAAAAAAA',
          status: 'failed',
          structural: { ...layer('passed', 4, 0), excused: 0 },
          runtime: layer('failed', 1, 1),
          engine: layer('skipped', 0, 0),
        },
      ],
    } as never)
    const { frame } = await openOperation(world)
    const block = frame.querySelector('[data-operation-block="verification"]') as HTMLElement
    expect(block.querySelector('[data-verification-layer="structural"]')).toHaveTextContent(
      'Schema expectations: 0 of 4 failed',
    )
    expect(block.querySelector('[data-verification-layer="runtime"]')).toHaveTextContent(
      'Checks of verify.sql: 1 of 1 failed.',
    )
    expect(block.querySelector('[data-verification-layer="engine"]')).toBeNull()
    const next = block.querySelector('[data-verification-next]') as HTMLElement
    expect(next).toHaveTextContent('The change is applied and stays applied')
    expect(within(next).getAllByRole('link').length).toBeGreaterThan(0)
  })

  it('offers "Correct verify.sql" only with migrations.plan and only for a failed run (REV-WEB1 R3-3)', async () => {
    const layer = (status: string, checks: number, failed: number) => ({
      status,
      checks,
      failed,
      firstFailure: null,
    })
    const run = (id: string, migrationId: string, status: string) => ({
      verificationId: id,
      migrationId,
      status,
      structural: { ...layer('passed', 1, 0), excused: 0 },
      runtime: layer(status === 'failed' ? 'failed' : 'error', 1, status === 'failed' ? 1 : 0),
      engine: layer('skipped', 0, 0),
    })
    const migration = (migrationId: string, name: string) => ({
      migrationId,
      name,
      applyOutcome: 'applied',
      verificationOutcome: 'failed',
      errorCode: null,
      sqlstate: null,
      statementIndex: null,
    })
    const over = {
      state: 'verification_failed',
      applyOutcome: 'applied',
      verificationOutcome: 'failed',
      migrations: [
        migration('01M4S9000000000000000000AB', 'wrong_check'),
        migration('01M4S9000000000000000000AC', 'timed_out'),
      ],
      verifications: [
        run('vrf_01JZ00000000000000000000V1', '01M4S9000000000000000000AB', 'failed'),
        run('vrf_01JZ00000000000000000000V2', '01M4S9000000000000000000AC', 'error'),
      ],
    } as never
    const denied = await openOperation(worldWith(over))
    await waitFor(() =>
      expect(denied.frame.querySelector('[data-operation-block="verification"]')).not.toBeNull(),
    )
    expect(denied.frame.querySelector('[data-revise-mode="verify"]')).toBeNull()
    cleanup()

    const world = worldWith(over)
    world.permissions = ['migrations.plan']
    const { frame } = await openOperation(world)
    const buttons = await waitFor(() => {
      const found = frame.querySelectorAll('[data-revise-mode="verify"]')
      if (found.length === 0) throw new Error('no verify revision')
      return [...found]
    })
    expect(buttons.map((b) => b.getAttribute('data-revise'))).toEqual([
      '01M4S9000000000000000000AB',
    ])
  })

  it('renders a hostile client name as marked text with "name not verified", and a hostile path unlinked', async () => {
    const world = worldWith({
      state: 'awaiting_approval',
      subject: {
        ...operationFor(OP).subject,
        targetPath: `shop/platform/prod${BIDI}<script>x</script>`,
      },
    })
    world.queue = [hostileItem()]
    const { frame } = await openOperation(world)
    const facts = frame.querySelector('[data-operation-block="facts"]') as HTMLElement
    expect(await within(facts).findByText(/name not verified/)).toBeInTheDocument()
    expect(facts.textContent).toContain(label(0x200b))
    expect(facts.textContent).toContain(label(0x202e))
    expect(facts.querySelector('b')).toBeNull()
    expect(document.querySelector('script')).toBeNull()
    expect(within(facts).queryByRole('link', { name: /shop/ })).toBeNull()
    expect(facts.textContent).toContain('<script>x</script>')
    expect(facts.textContent).not.toContain(ZWSP)
  })

  it('polls while at work, pauses while the tab is hidden and stops once terminal', async () => {
    Object.assign(operationPolling, { activeMs: 40, slowMs: 40, waitingMs: 40, maxMs: 80 })
    const world = worldWith({ state: 'running', updatedAt: new Date().toISOString() })
    await openOperation(world)
    const reads = () => world.gets(`/api/v1/operations/${OP}`).length
    await waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3))
    // Hidden: the query cache does not poll.
    act(() => focusManager.setFocused(false))
    await new Promise((resolve) => setTimeout(resolve, 60))
    const hidden = reads()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(reads()).toBe(hidden)
    // Visible again and then terminal: one more read, and then none.
    world.operations.set(
      OP,
      operationFor(OP, {
        state: 'succeeded',
        applyOutcome: 'applied',
        verificationOutcome: 'passed',
      }),
    )
    act(() => focusManager.setFocused(true))
    await waitFor(() =>
      expect(
        document.querySelector('[data-slot="page-header"] [data-state="succeeded"]'),
      ).not.toBeNull(),
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    const terminal = reads()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(reads()).toBe(terminal)
  })

  it('has no accessibility violations', async () => {
    const world = worldWith({
      state: 'needs_attention',
      applyOutcome: 'applied',
      verificationOutcome: 'error',
      retryable: true,
      errorCode: 'VERIFICATION_ERROR',
      waitingFor: { operationId: OP2 },
    })
    await openOperation(world)
    await act(async () => {})
    expect(await axeViolations(document.body)).toEqual([])
  })
})
