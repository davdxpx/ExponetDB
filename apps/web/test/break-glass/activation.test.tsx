import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { confirmWithCode, mountApp, PLAN, problem, TARGET, type World } from '../admin/support.tsx'
import {
  availability,
  BGA,
  degradedAvailability,
  deniedPlan,
  GRANT,
  grantRecord,
  LATER,
  NEW_PLAN,
  ownerWorld,
  PATH,
  refusedAvailability,
} from './fixtures.ts'

afterEach(cleanup)

const AVAILABILITY = '/api/v1/me/break-glass-availability'
const REASON = 'Staging is down and checkout is failing; the hotfix cannot wait for staging.'

function planWorld(answer: object, plan = deniedPlan()): World {
  const world = ownerWorld()
  world.on('GET', `/api/v1/plans/${PLAN}`, plan)
  world.on('GET', AVAILABILITY, answer)
  world.on('GET', '/api/v1/targets', { items: [], nextCursor: null })
  return world
}

async function panel(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-break-glass-panel]')
    if (found === null) throw new Error('no break-glass panel')
    return found
  })
}

function activation() {
  return {
    activationId: BGA,
    riskTier: 'high',
    notificationMode: 'degraded_acknowledged',
    incidentRef: 'INC-4711',
    grants: [
      {
        grantId: GRANT,
        targetId: TARGET,
        rules: ['migration.staging-evidence'],
        reason: REASON,
        createdAt: '2026-10-13T09:00:00Z',
        expiresAt: LATER,
        maxUses: 1,
        uses: 0,
        revokedAt: null,
        reviewedAt: null,
        notifications: { recorded: 2, sent: 0, failed: 0 },
      },
    ],
    notifications: { inProduct: 2, deliveriesQueued: 0 },
  }
}

describe('break-glass on a denied plan', () => {
  it('says break-glass can override the rule and offers activation when available', async () => {
    const world = planWorld(availability())
    const { container } = mountApp(`/changes/plans/${PLAN}`, world)
    const block = await panel()
    expect(block.textContent).toContain('Break-glass can override: migration.staging-evidence.')
    expect(
      await within(block).findByText(
        /You can activate break-glass for these rules on shop\/app\/production/,
      ),
    ).toBeInTheDocument()
    expect(within(block).getByRole('button', { name: 'Activate break-glass…' })).toBeInTheDocument()
    expect(world.reads(AVAILABILITY)[0]?.search.get('plan')).toBe(PLAN)
    expect(await axeViolations(container)).toEqual([])
  })

  it('names the degraded notification mode and its caps when no external channel exists', async () => {
    mountApp(`/changes/plans/${PLAN}`, planWorld(degradedAvailability()))
    const block = await panel()
    expect(
      await within(block).findByText(
        /degraded notification mode: no external channel is enabled.*30 minutes and 3 uses/,
      ),
    ).toBeInTheDocument()
  })

  it.each([
    [
      'only an owner may activate',
      [{ code: 'PERMISSION_DENIED' }],
      'Only an owner of this target can activate break-glass.',
      'Hand the incident to an owner',
    ],
    [
      'a grant is already active',
      [{ code: 'BREAK_GLASS_ALREADY_ACTIVE', details: { grantIds: [GRANT] } }],
      `You already hold an active grant on this target: ${GRANT}.`,
      'revoke it before you activate a new one',
    ],
    [
      'a limit is reached',
      [{ code: 'BREAK_GLASS_LIMIT_REACHED', details: { limit: 'activations_per_day', max: 4 } }],
      'A break-glass limit is reached: Activations per person in 24 hours (at most 4).',
      'wait until the 24-hour window allows it',
    ],
    [
      'reviews are overdue',
      [{ code: 'BREAK_GLASS_REVIEW_OVERDUE', details: { grantIds: [GRANT] } }],
      `Reviews of your earlier grants are overdue: ${GRANT}.`,
      'Have another owner or admin review those grants',
    ],
    [
      'the policy requires an external channel',
      [
        {
          code: 'BREAK_GLASS_NOTIFICATION_DEGRADED',
          details: { enabledChannels: 0, degradedAllowed: false },
        },
      ],
      'No external notification channel is enabled, and the policy requires one.',
      'An owner enables a webhook channel',
    ],
    [
      'the rule cannot apply on this tier',
      [
        {
          code: 'BREAK_GLASS_RULE_NOT_APPLICABLE',
          details: { rules: ['migration.staging-evidence'] },
        },
      ],
      'A named rule cannot apply to this target, so overriding it would grant nothing: migration.staging-evidence.',
      'Name only the rules',
    ],
    [
      'the rule is not overridable',
      [{ code: 'BREAK_GLASS_UNAVAILABLE', details: { reason: 'rule_not_overridable' } }],
      'A rule that blocks this plan cannot be overridden by break-glass.',
      'Fix the cause the rule names',
    ],
  ])('is unavailable when %s, and says why and what to do', async (_name, refusals, text, fix) => {
    const world = planWorld(
      refusedAvailability(refusals as never, {
        permitted: refusals[0]?.code !== 'PERMISSION_DENIED',
      }),
    )
    const { container } = mountApp(`/changes/plans/${PLAN}`, world)
    const block = await panel()
    expect(
      await within(block).findByText('Break-glass is not available to you here.'),
    ).toBeInTheDocument()
    expect(block.textContent).toContain(text)
    expect(block.textContent).toContain(fix)
    expect(block.textContent).toContain(refusals[0]?.code ?? '')
    expect(within(block).queryByRole('button', { name: 'Activate break-glass…' })).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })

  it('says a failed availability read failed, never that break-glass is unavailable', async () => {
    const world = planWorld({})
    world.on(
      'GET',
      AVAILABILITY,
      problem(503, 'CONTROL_PLANE_DEGRADED', 'The control plane is degraded.'),
    )
    mountApp(`/changes/plans/${PLAN}`, world)
    const block = await panel()
    expect(
      await within(block).findByText(/Could not check whether break-glass is available/),
    ).toBeInTheDocument()
    expect(block.textContent).toContain('This does not mean it is unavailable.')
    expect(block.textContent).not.toContain('not available to you')
  })

  it('shows nothing on a plan without an overridable rule', async () => {
    const world = planWorld(availability(), deniedPlan({ policyRules: [] }))
    mountApp(`/changes/plans/${PLAN}`, world)
    await screen.findByText('Policy')
    expect(document.querySelector('[data-break-glass-panel]')).toBeNull()
    expect(world.reads(AVAILABILITY)).toEqual([])
  })

  it('re-plans under a grant the person already holds and opens the new plan', async () => {
    const user = userEvent.setup()
    const world = planWorld(
      availability({ usableGrant: { grantId: GRANT, expiresAt: LATER, usesLeft: 2 } }),
    )
    world.on('POST', `/api/v1/targets/${TARGET}/migrations/plans`, (request) => {
      expect(request.body).toEqual({
        migrationIds: ['01M4S9000000000000000000AB'],
        breakGlassGrantId: GRANT,
      })
      return { json: { ...deniedPlan(), id: NEW_PLAN, state: 'active', decision: 'require' } }
    })
    const { router } = mountApp(`/changes/plans/${PLAN}`, world)
    const block = await panel()
    expect(
      await within(block).findByText(/Your grant .* is active until .* \(2 uses left\)/),
    ).toBeInTheDocument()
    await user.click(within(block).getByRole('button', { name: 'Re-plan under my grant' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${NEW_PLAN}`))
  })

  it('says until when a grant the person holds waits, and offers neither a re-plan nor a second grant', async () => {
    mountApp(
      `/changes/plans/${PLAN}`,
      planWorld(
        availability({
          waitingGrant: { grantId: GRANT, opensAt: '2026-10-13T09:10:00Z', expiresAt: LATER },
        }),
      ),
    )
    const block = await panel()
    expect(
      await within(block).findByText(/Your grant .* waits until .* another owner can object/),
    ).toBeInTheDocument()
    expect(within(block).queryByRole('button')).toBeNull()
  })
})

describe('the activation dialog', () => {
  async function openDialog(world: World) {
    const user = userEvent.setup()
    const mounted = mountApp(`/changes/plans/${PLAN}`, world)
    const block = await panel()
    await user.click(await within(block).findByRole('button', { name: 'Activate break-glass…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Activate break-glass' })
    await within(dialog).findByText('Rules to override')
    return { user, dialog, ...mounted }
  }

  it('preselects the plan rule with its risk tier and what it protects, and never prefills the reason', async () => {
    const { dialog } = await openDialog(planWorld(availability()))
    const rule = within(dialog).getByRole('checkbox', { name: /migration\.staging-evidence/ })
    expect(rule).toBeChecked()
    expect(dialog.textContent).toContain('High risk')
    expect(dialog.textContent).toContain(
      'Production takes only bundles that were applied and verified',
    )
    expect(within(dialog).getByLabelText('Reason')).toHaveValue('')
    expect(dialog.textContent).toContain('Do not enter personal data')
    expect(dialog.textContent).toContain('1 external channel is enabled')
    // Production: the typed path is asked for.
    expect(within(dialog).getByLabelText(`Type ${PATH} to confirm production`)).toBeInTheDocument()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('says before the activation that a critical grant waits while there is another owner', async () => {
    const critical = {
      rules: [
        {
          id: 'migration.staging-evidence',
          overridable: true,
          applicable: true,
          riskTier: 'high' as const,
        },
        {
          id: 'migration.destructive-backup',
          overridable: true,
          applicable: true,
          riskTier: 'critical' as const,
        },
      ],
      riskTier: 'critical' as const,
    }
    const window = { minutes: 10, riskTiers: ['critical' as const] }
    const { user, dialog } = await openDialog(
      planWorld(availability({ ...critical, objectionWindow: window })),
    )
    const notice = () => dialog.querySelector('[data-objection-window]')
    expect(notice()?.textContent).toContain('can be used only after 10 minutes')
    expect(notice()?.textContent).toContain('You cannot release it yourself.')
    // Without the critical rule nothing waits.
    await user.click(
      within(dialog).getByRole('checkbox', { name: /migration\.destructive-backup/ }),
    )
    expect(notice()).toBeNull()
    cleanup()
    // The only owner: no window, no notice.
    const alone = await openDialog(planWorld(availability({ ...critical, objectionWindow: null })))
    expect(alone.dialog.querySelector('[data-objection-window]')).toBeNull()
  })

  it('offers durations and uses within the tier caps only', async () => {
    const { dialog } = await openDialog(planWorld(availability()))
    const duration = within(dialog).getByLabelText('Duration') as HTMLSelectElement
    expect([...duration.options].map((o) => o.value)).toEqual(['15', '30', '60'])
    expect(duration.value).toBe('30')
    expect(within(dialog).getByLabelText('Uses')).toHaveAttribute('max', '5')
  })

  it('checks every field before anything is sent', async () => {
    const world = planWorld(degradedAvailability())
    const { user, dialog } = await openDialog(world)
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'too short' } })
    fireEvent.change(within(dialog).getByLabelText('Incident reference (optional)'), {
      target: { value: 'not valid!' },
    })
    fireEvent.change(within(dialog).getByLabelText('Uses'), { target: { value: '9' } })
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    expect(dialog.textContent).toContain('Write at least 20 characters.')
    expect(dialog.textContent).toContain('Use 1 to 64 letters, digits')
    expect(dialog.textContent).toContain('Enter a whole number from 1 to 3.')
    expect(dialog.textContent).toContain('Acknowledge the degraded notification mode to continue.')
    expect(dialog.textContent).toContain('Type the target path exactly as shown.')
    expect(world.changes).toEqual([])
  })

  it('activates in degraded mode after the acknowledgement and a fresh proof, then re-plans', async () => {
    const world = planWorld(degradedAvailability())
    world.needsProof = true
    world.on('POST', '/api/v1/break-glass-activations', (request) => {
      expect(request.body).toEqual({
        targets: [TARGET],
        rules: ['migration.staging-evidence'],
        reason: REASON,
        durationMinutes: 30,
        maxUses: 1,
        incidentRef: 'INC-4711',
        basedOnPlanId: PLAN,
        acknowledgeDegradedNotification: true,
      })
      return { status: 201, json: activation() }
    })
    world.on('POST', `/api/v1/targets/${TARGET}/migrations/plans`, (request) => {
      expect((request.body as { breakGlassGrantId?: string }).breakGlassGrantId).toBe(GRANT)
      return { json: { ...deniedPlan(), id: NEW_PLAN, state: 'active', decision: 'require' } }
    })
    const { user, dialog, router } = await openDialog(world)
    expect(dialog.textContent).toContain('No external notification channel is enabled.')
    expect(dialog.textContent).toContain('capped at 30 minutes and 3 uses')
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: REASON } })
    fireEvent.change(within(dialog).getByLabelText('Incident reference (optional)'), {
      target: { value: 'INC-4711' },
    })
    await user.click(
      within(dialog).getByRole('checkbox', { name: /I understand that only the in-product/ }),
    )
    await user.type(within(dialog).getByLabelText(`Type ${PATH} to confirm production`), PATH)
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    await confirmWithCode(user)
    const done = await screen.findByRole('dialog', { name: 'Break-glass is active' })
    expect(done.textContent).toContain('2 in the product, 0 external deliveries queued')
    const posts = world.changes.filter((r) => r.path === '/api/v1/break-glass-activations')
    expect(posts).toHaveLength(2)
    // One Idempotency-Key per submission, the same on the repeat after the proof.
    expect(posts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
    expect(posts[1]?.headers['idempotency-key']).toBe(posts[0]?.headers['idempotency-key'])
    // The proof is bound to exactly the activation that is then sent (no other content).
    const proof = world.requests.find((r) => r.path === '/auth/reauth/totp')
    const { targets, ...request } = (posts[1]?.body ?? {}) as { targets: string[] }
    expect(proof?.body).toEqual({
      code: '123456',
      breakGlassActivation: { targets, request },
    })
    expect(await axeViolations(document.body)).toEqual([])
    await user.click(within(done).getByRole('button', { name: 'Re-plan under this grant' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${NEW_PLAN}`))
  })

  it('shows a refusal of the server with its code and what to do, and keeps the input', async () => {
    const world = planWorld(availability())
    world.on('POST', '/api/v1/break-glass-activations', () =>
      Response.json(
        {
          code: 'BREAK_GLASS_LIMIT_REACHED',
          message: 'The activation exceeds a break-glass limit of the policy.',
          details: { limit: 'tier_duration', max: 60, riskTier: 'high' },
        },
        { status: 409 },
      ),
    )
    const { user, dialog } = await openDialog(world)
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: REASON } })
    await user.type(within(dialog).getByLabelText(`Type ${PATH} to confirm production`), PATH)
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    const refusal = await within(dialog).findByText('Not activated.')
    const block = refusal.closest('[data-refusal]') as HTMLElement
    expect(block).toHaveAttribute('data-refusal', 'BREAK_GLASS_LIMIT_REACHED')
    expect(block.textContent).toContain('Duration for this risk tier (at most 60 minutes)')
    expect(block.textContent).toContain('Ask for less')
    expect(within(dialog).getByLabelText('Reason')).toHaveValue(REASON)
  })

  it('opens from the server activate link, adds a second production target and asks to type each path', async () => {
    const user = userEvent.setup()
    const world = planWorld(availability())
    world.on('GET', '/api/v1/targets', {
      items: [
        { id: TARGET, path: PATH, tier: 'prod' },
        { id: 'tgt_01JZ0000000000000000000002', path: 'shop/api/production', tier: 'prod' },
      ],
      nextCursor: null,
    })
    world.on('GET', '/api/v1/break-glass-grants', {
      items: [],
      nextCursor: null,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    world.on('POST', '/api/v1/break-glass-activations', (request) => {
      expect((request.body as { targets: string[] }).targets).toEqual([
        TARGET,
        'tgt_01JZ0000000000000000000002',
      ])
      return { status: 201, json: activation() }
    })
    mountApp(`/settings/break-glass?target=${TARGET}&plan=${PLAN}`, world)
    const dialog = await screen.findByRole('dialog', { name: 'Activate break-glass' })
    await within(dialog).findByText('Rules to override')
    const add = await within(dialog).findByLabelText('Add a target')
    fireEvent.change(add, { target: { value: 'tgt_01JZ0000000000000000000002' } })
    expect(within(dialog).getByText('shop/api/production')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: REASON } })
    await user.type(within(dialog).getByLabelText(`Type ${PATH} to confirm production`), PATH)
    // Typing the first path does not confirm the second production target.
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    expect(dialog.textContent).toContain('Type the target path exactly as shown.')
    expect(world.changes).toEqual([])
    await user.type(
      within(dialog).getByLabelText('Type shop/api/production to confirm production'),
      'shop/api/production',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    const done = await screen.findByRole('dialog', { name: 'Break-glass is active' })
    // The result names the targets by path, not by id.
    expect(done.textContent).toContain(`Active on ${PATH} until`)
    expect(done.textContent).not.toContain(`Active on ${TARGET}`)
  })

  it('falls back to the target when the linked plan is not the person’s, and ties nothing to it', async () => {
    const user = userEvent.setup()
    const world = planWorld({})
    world.on('GET', AVAILABILITY, (request) =>
      request.search.get('plan') !== null
        ? problem(404, 'PLAN_NOT_FOUND', 'The plan does not exist.')
        : { json: availability({ replan: null }) },
    )
    world.on('GET', '/api/v1/break-glass-grants', {
      items: [],
      nextCursor: null,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    world.on('POST', '/api/v1/break-glass-activations', (request) => {
      expect(request.body).not.toHaveProperty('basedOnPlanId')
      return { status: 201, json: activation() }
    })
    mountApp(`/settings/break-glass?target=${TARGET}&plan=${PLAN}`, world)
    const dialog = await screen.findByRole('dialog', { name: 'Activate break-glass' })
    expect(
      await within(dialog).findByText(/The link names a plan that is not yours/),
    ).toBeInTheDocument()
    expect(within(dialog).queryByText(/Could not check/)).toBeNull()
    expect(world.reads(AVAILABILITY).some((r) => r.search.get('target') === TARGET)).toBe(true)
    // Nothing is preselected from a plan that is not the person's.
    const rule = within(dialog).getByRole('checkbox', { name: /migration\.staging-evidence/ })
    expect(rule).not.toBeChecked()
    await user.click(rule)
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: REASON } })
    await user.type(within(dialog).getByLabelText(`Type ${PATH} to confirm production`), PATH)
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    const done = await screen.findByRole('dialog', { name: 'Break-glass is active' })
    expect(within(done).queryByRole('button', { name: 'Re-plan under this grant' })).toBeNull()
  })

  it('says why it cannot activate instead of a form when the server would refuse', async () => {
    const world = planWorld(
      refusedAvailability([{ code: 'BREAK_GLASS_ALREADY_ACTIVE', details: { grantIds: [GRANT] } }]),
    )
    world.on('GET', '/api/v1/break-glass-grants', {
      items: [grantRecord()],
      nextCursor: null,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    mountApp(`/settings/break-glass?target=${TARGET}`, world)
    const dialog = await screen.findByRole('dialog', { name: 'Activate break-glass' })
    expect(
      await within(dialog).findByText(/cannot be activated for you on shop\/app\/production/),
    ).toBeInTheDocument()
    expect(dialog.textContent).toContain('BREAK_GLASS_ALREADY_ACTIVE')
    expect(within(dialog).queryByLabelText('Reason')).toBeNull()
  })

  it('preselects no rule when it starts from a target, and asks for one', async () => {
    const user = userEvent.setup()
    const world = planWorld(availability())
    world.on('GET', '/api/v1/break-glass-grants', {
      items: [],
      nextCursor: null,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    mountApp(`/settings/break-glass?target=${TARGET}`, world)
    const dialog = await screen.findByRole('dialog', { name: 'Activate break-glass' })
    await within(dialog).findByText('Rules to override')
    expect(
      within(dialog).getByRole('checkbox', { name: /migration\.staging-evidence/ }),
    ).not.toBeChecked()
    await user.click(within(dialog).getByRole('button', { name: 'Activate break-glass' }))
    expect(dialog.textContent).toContain('Choose at least one rule.')
    expect(world.changes).toEqual([])
  })

  it('shows the caps of the chosen rules from the per-tier caps, not the strictest offered rule', async () => {
    const user = userEvent.setup()
    const world = planWorld(
      availability({
        rules: [
          {
            id: 'migration.staging-verify-digest',
            overridable: true,
            applicable: true,
            riskTier: 'elevated',
          },
          {
            id: 'migration.destructive-backup',
            overridable: true,
            applicable: true,
            riskTier: 'critical',
          },
        ],
        riskTier: 'critical',
        caps: { maxMinutes: 30, maxUses: 3, degradedMaxMinutes: 30, degradedMaxUses: 3 },
        capsByRiskTier: {
          elevated: { maxMinutes: 120, maxUses: 10 },
          high: { maxMinutes: 60, maxUses: 5 },
          critical: { maxMinutes: 30, maxUses: 3 },
          degraded: { maxMinutes: 30, maxUses: 3 },
        },
      }),
    )
    world.on('GET', '/api/v1/break-glass-grants', {
      items: [],
      nextCursor: null,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    mountApp(`/settings/break-glass?target=${TARGET}`, world)
    const dialog = await screen.findByRole('dialog', { name: 'Activate break-glass' })
    await within(dialog).findByText('Rules to override')
    await user.click(
      within(dialog).getByRole('checkbox', { name: /migration\.staging-verify-digest/ }),
    )
    const duration = within(dialog).getByLabelText('Duration') as HTMLSelectElement
    expect([...duration.options].map((o) => o.value)).toEqual(['15', '30', '60', '90', '120'])
    expect(within(dialog).getByLabelText('Uses')).toHaveAttribute('max', '10')
    fireEvent.change(duration, { target: { value: '120' } })
    // Adding the critical rule lowers the caps, and the chosen duration falls back within them.
    await user.click(
      within(dialog).getByRole('checkbox', { name: /migration\.destructive-backup/ }),
    )
    expect([...duration.options].map((o) => o.value)).toEqual(['15', '30'])
    expect(duration.value).toBe('30')
    expect(within(dialog).getByLabelText('Uses')).toHaveAttribute('max', '3')
  })
})
