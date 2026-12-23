import '@testing-library/jest-dom/vitest'
import type { StepUp } from '@exponetdb/sdk/operations'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { pageReload } from '../../src/features/approvals/fragment-binding.ts'
import { BIDI, HASH, mountApp, STEP_UP, World, ZWSP } from '../plans/support.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SECRET_CODE = 'WXYZ-2345'

function stepUp(over: Partial<StepUp> = {}): StepUp {
  return {
    id: STEP_UP,
    action: 'plan.apply',
    bindingDigest: `sha256:${'aa'.repeat(32)}`,
    clientName: `ExponetDB CLI${ZWSP}${BIDI}`,
    expiresAt: '2026-10-13T08:10:00.000Z',
    planHash: HASH,
    receiptExpiresAt: null,
    state: 'pending',
    // A server that ever sent the code back: the page must neither show nor keep it.
    userCode: SECRET_CODE,
    verificationUri: `https://db.example.test/step-up#id=${STEP_UP}`,
    // The server's own record of what the confirmation is for (REV-APR P1-1, P2-1).
    plans: planSet(1),
    ...over,
  }
}

const PLAN_A = 'pln_01M4S9000000000000000000AA'
const PLAN_B = 'pln_01M4S9000000000000000000BB'

function planSet(count: 1 | 2): NonNullable<StepUp['plans']> {
  const ids = count === 1 ? [PLAN_A] : [PLAN_A, PLAN_B]
  return {
    count,
    digest: `sha256:${'cd'.repeat(32)}`,
    items: ids.map((planId) => ({
      planId,
      planHash: HASH,
      operationId: null,
      kind: 'migration.apply',
      class: 'high',
      tier: 'prod',
      actor: { identityId: 'idn_01M4S9000000000000000000ID', kind: 'human', via: 'cli' },
      clientId: null,
      targetId: null,
      targetPath: 'shop/platform/production',
      clusterId: null,
      nodeId: null,
      lockSeverity: 'low',
      destructive: false,
      evidence: 'present',
      requiredApprovals: 0,
      summary: {
        sentence: 'Apply migrations ({count} migrations) on {target}.',
        facts: [
          { name: 'target', label: 'Target', value: `shop/<b>platform</b>/production`, data: true },
          { name: 'count', label: 'Migrations', value: '1', data: false },
        ],
      },
    })),
    targets: [{ id: 'tgt_01M4S9000000000000000000TT', path: 'shop/platform/production' }],
    clusters: [],
    nodes: [],
    classes: { high: count },
    tiers: { prod: count, nonprod: 0, unknown: 0 },
    kinds: [{ kind: 'migration.apply', count }],
    lockSeverities: { low: count },
    destructive: { yes: 0, no: count, unknown: 0 },
    evidence: { present: count },
    actors: [],
    alike: { ok: true, reasons: [] },
  } as unknown as NonNullable<StepUp['plans']>
}

function world(over: Partial<StepUp> = {}): World {
  const w = new World()
  w.stepUps.set(STEP_UP, stepUp(over))
  return w
}

async function open(w: World, fragment = `#id=${STEP_UP}`) {
  const mounted = mountApp(`/step-up${fragment}`, w)
  await screen.findByRole('heading', { level: 1, name: 'Confirm a command from your terminal' })
  return mounted
}

describe('the step-up page', () => {
  it('asks for the link the terminal shows when the fragment is not exactly a step-up id', async () => {
    for (const fragment of [
      '',
      '#id=stu_x',
      `#id=${STEP_UP}&x=1`,
      `#ID=${STEP_UP}`,
      `#id=${STEP_UP.toLowerCase()}`,
      '#id=../../account',
      `#id=${STEP_UP}%0A`,
      `#token=${STEP_UP}`,
    ]) {
      const w = world()
      await open(w, fragment)
      expect(
        await screen.findByText('Open the link your terminal shows.'),
        fragment,
      ).toHaveAttribute('id', 'step-up-missing')
      expect(w.gets('/api/v1/step-ups'), fragment).toEqual([])
      cleanup()
    }
  })

  it('shows the client, the action, the plan hash and the expiry, and never the code', async () => {
    const w = world()
    const { queryClient } = await open(w)
    const section = await waitFor(() => {
      const element = document.getElementById('step-up')
      if (element === null) throw new Error('no step-up yet')
      return element
    })
    const client = document.getElementById('step-up-client') as HTMLElement
    expect(client.textContent).toContain('ExponetDB CLI')
    expect(client.textContent).toContain('⟨U+200B⟩')
    expect(client.textContent).toContain('⟨U+202E⟩')
    expect(client.textContent).not.toContain(BIDI)
    expect(document.getElementById('step-up-action')).toHaveTextContent('Apply a plan')
    // The hash row and the plan in the server's plan set (REV-APR P2-1).
    expect(within(section).getAllByText(HASH)).toHaveLength(2)
    expect(within(section).getByText('2026-10-13 08:10 UTC')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain(SECRET_CODE)
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(SECRET_CODE)
    const code = screen.getByLabelText('Code from the terminal')
    expect(code).toHaveAttribute('id', 'step-up-code')
    expect(code).toHaveAttribute('autocomplete', 'off')
    expect(code).toHaveAttribute('spellcheck', 'false')
    expect(code).toHaveAttribute('maxlength', '9')
    expect(code).toHaveValue('')
    expect(section.querySelectorAll('button.primary')).toHaveLength(1)
    expect(section.querySelector('button.primary')).toHaveTextContent('Confirm command')
  })

  it('names an action it does not know by its id, as marked text', async () => {
    const w = world({ action: `node.reveal${BIDI}`, planHash: null })
    await open(w)
    const action = await waitFor(() => {
      const element = document.getElementById('step-up-action')
      if (element === null) throw new Error('no action yet')
      return element
    })
    expect(action.textContent).toContain('node.reveal⟨U+202E⟩')
    expect(screen.queryByText('Plan hash')).toBeNull()
  })

  it('shows the break-glass activation a step-up confirms (targets, rules, limits, mode), never a reason', async () => {
    const w = world({
      action: 'breakglass.activate',
      planHash: null,
      activation: {
        targets: [
          { targetId: 'tgt_01M4S9000000000000000000AC', path: 'shop/app/production', tier: 'prod' },
        ],
        rules: ['migration.staging-evidence'],
        durationMinutes: 30,
        maxUses: 1,
        incidentRef: 'INC-4711',
        degraded: true,
        reasonLength: 58,
      },
    } as Partial<StepUp>)
    await open(w)
    const shown = await waitFor(() => {
      const element = document.getElementById('step-up-break-glass')
      if (element === null) throw new Error('no activation yet')
      return element
    })
    expect(document.getElementById('step-up-action')?.textContent).toBe('Activate break-glass')
    expect(shown.textContent).toContain('shop/app/production (prod)')
    expect(shown.textContent).toContain('migration.staging-evidence')
    expect(shown.textContent).toContain('For 30 minutes, at most 1 use.')
    expect(shown.textContent).toContain('Degraded notification mode')
    expect(shown.textContent).toContain('INC-4711')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('sends the typed code, empties the field before the request and says it is done', async () => {
    const user = userEvent.setup()
    const w = world()
    let fieldAtSend: string | undefined
    w.onRequest = (sent) => {
      if (sent.path.endsWith('/confirm')) {
        fieldAtSend = (document.getElementById('step-up-code') as HTMLInputElement).value
      }
    }
    await open(w)
    await user.type(await screen.findByLabelText('Code from the terminal'), 'ABCD-EFGH')
    await user.click(screen.getByRole('button', { name: 'Confirm command' }))
    expect(await screen.findByText(/^Confirmed\. Return to the terminal/)).toHaveAttribute(
      'id',
      'step-up-done',
    )
    expect(screen.getByText(/until 2026-10-13 08:12 UTC/)).toBeInTheDocument()
    expect(fieldAtSend).toBe('')
    expect(w.posts('/confirm')).toHaveLength(1)
    expect(w.posts('/confirm')[0]).toMatchObject({
      path: `/api/v1/step-ups/${STEP_UP}/confirm`,
      body: { userCode: 'ABCD-EFGH' },
    })
  })

  it('sends nothing for an empty code', async () => {
    const user = userEvent.setup()
    const w = world()
    await open(w)
    await user.click(await screen.findByRole('button', { name: 'Confirm command' }))
    expect(
      await screen.findByText('Enter the code your terminal shows. Nothing was sent.'),
    ).toBeInTheDocument()
    expect(w.posts('/confirm')).toEqual([])
  })

  it('asks for a fresh proof and confirms once more with the same code', async () => {
    const user = userEvent.setup()
    const w = world()
    w.reauthNeeded = true
    await open(w)
    await user.type(await screen.findByLabelText('Code from the terminal'), 'ABCD-EFGH')
    await user.click(screen.getByRole('button', { name: 'Confirm command' }))
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    await user.type(
      within(reauth).getByLabelText('Or enter the code from your authenticator app'),
      '123456',
    )
    await user.click(within(reauth).getByRole('button', { name: 'Confirm with code' }))
    expect(await screen.findByText(/^Confirmed\./)).toBeInTheDocument()
    expect(w.posts('/confirm').map((s) => s.body)).toEqual([
      { userCode: 'ABCD-EFGH' },
      { userCode: 'ABCD-EFGH' },
    ])
  })

  it('shows a refused code with the catalog text and its code, and keeps no code in the field', async () => {
    const user = userEvent.setup()
    const w = world()
    await open(w)
    const field = await screen.findByLabelText('Code from the terminal')
    await user.type(field, 'ZZZZ-ZZZZ')
    await user.click(screen.getByRole('button', { name: 'Confirm command' }))
    expect(
      await screen.findByText('The code does not match. (STEP_UP_CODE_INVALID)'),
    ).toBeInTheDocument()
    expect(field).toHaveValue('')
    expect(document.getElementById('step-up-done')).toBeNull()
  })

  it('cancels the command', async () => {
    const user = userEvent.setup()
    const w = world()
    await open(w)
    await user.click(await screen.findByRole('button', { name: 'Cancel command' }))
    expect(await screen.findByText('Canceled. The terminal command stops.')).toHaveAttribute(
      'id',
      'step-up-canceled',
    )
    expect(w.posts('/cancel')).toHaveLength(1)
  })

  it('says a step-up that is no longer pending is over', async () => {
    const w = world({ state: 'expired' })
    await open(w)
    expect(
      await screen.findByText(
        'This confirmation is expired. Start again from the terminal if needed.',
      ),
    ).toHaveAttribute('id', 'step-up-state')
    expect(screen.queryByLabelText('Code from the terminal')).toBeNull()
  })

  it('reads a step-up of anybody else as a failed read, never as a form', async () => {
    const w = new World()
    await open(w)
    expect(await screen.findByText('Could not read Confirmation request')).toBeInTheDocument()
    expect(screen.queryByLabelText('Code from the terminal')).toBeNull()
  })

  it('reloads the page when the fragment changes', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    const w = world()
    await open(w)
    await screen.findByLabelText('Code from the terminal')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('has no accessibility violations', async () => {
    const w = world()
    await open(w)
    await screen.findByLabelText('Code from the terminal')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('shows the plans a window authorizes, in words, from the server, before anything is confirmed (REV-APR P1-1)', async () => {
    const w = world({ action: 'authorization_window.create', planHash: null, plans: planSet(2) })
    await open(w)
    const set = await screen.findByRole('region', {
      name: 'The 2 plans this confirmation authorizes',
    })
    expect(
      screen.getByText(/Authorize the apply of the plans shown here for up to 15 minutes/),
    ).toBeInTheDocument()
    expect(within(set).getAllByRole('region', { name: /^Plan [12] of 2$/ })).toHaveLength(2)
    expect(within(set).getByText(/2 production, 0 non-production/)).toBeInTheDocument()
    // Names stay inert: never markup.
    expect(set.querySelector('b')).toBeNull()
    expect(document.getElementById('step-up')?.textContent).toContain(`sha256:${'aa'.repeat(32)}`)
    expect(screen.getByRole('button', { name: 'Confirm command' })).toBeEnabled()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('says what happens before who asks and before any hash, and keeps every hash above the button', async () => {
    const w = world()
    await open(w)
    const words = await screen.findByRole('region', { name: 'What happens' })
    const section = document.getElementById('step-up') as HTMLElement
    const order = [
      words,
      document.getElementById('step-up-client') as HTMLElement,
      within(section).getByText('Bound to'),
      document.getElementById('step-up-code') as HTMLElement,
    ]
    for (const [i, node] of order.slice(0, -1).entries()) {
      const next = order[i + 1] as HTMLElement
      expect(
        node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING,
        `${i}`,
      ).not.toBe(0)
    }
    expect(within(words).getByText('Production')).toBeInTheDocument()
  })

  it('never offers a confirmation that authorizes plans it cannot show', async () => {
    const w = world({ action: 'authorization_window.create', planHash: null, plans: null })
    await open(w)
    expect(
      await screen.findByText(/The plans this confirmation is for cannot be shown/),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm command' })).toBeDisabled()
  })

  it('never lists a plan that can no longer be applied as active; confirm says why it is off (REV-APR R2-P3-3)', async () => {
    const set = planSet(2)
    const plans = {
      ...set,
      items: set.items.map((item, i) => ({ ...item, state: i === 0 ? 'active' : 'withdrawn' })),
    } as NonNullable<StepUp['plans']>
    const w = world({ action: 'authorization_window.create', planHash: null, plans })
    await open(w)
    const region = await screen.findByRole('region', {
      name: 'The 2 plans this confirmation authorizes',
    })
    const withdrawn = region.querySelector(`[data-plan="${PLAN_B}"]`)
    expect(withdrawn?.textContent).toContain(
      'This plan was withdrawn and can no longer be applied.',
    )
    expect(region.querySelector(`[data-plan="${PLAN_A}"]`)?.textContent).not.toContain(
      'can no longer be applied',
    )
    expect(
      screen.getByText(/1 of these plans are no longer active, so the window cannot be created/),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm command' })).toBeDisabled()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('a single plan applied on its own shows its hash, not a set digest (REV-APR R2-P3-5)', async () => {
    const one = planSet(1)
    const w = world({
      plans: {
        ...one,
        items: one.items.map((item) => ({ ...item, state: 'consumed' })),
      } as NonNullable<StepUp['plans']>,
    })
    await open(w)
    const region = await screen.findByRole('region', { name: 'The plan this confirmation applies' })
    expect(within(region).queryByText('Set digest')).toBeNull()
    expect(region.textContent).toContain(
      'This plan was already applied; it cannot be applied again.',
    )
    expect(
      screen.getByText(/This plan is no longer active, so it cannot be applied/),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm command' })).toBeDisabled()
  })
})
