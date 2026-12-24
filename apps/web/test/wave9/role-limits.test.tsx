import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { firstForm, limitSteps, plannable } from '../../src/features/wave9/role-limits-model.ts'
import {
  BIDI,
  CLUSTER,
  mountWave9,
  NODE,
  placedWorld,
  roleLimits,
  type Wave9World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PATH = '/t/shop/platform/staging/performance/roles'
const SERVER = 'srv_01M4S9000000000000000000SV'

function world(over: Parameters<typeof roleLimits>[0] = {}): Wave9World {
  const w = placedWorld()
  w.roleLimits = roleLimits(over)
  w.cluster = {
    id: CLUSTER,
    displayName: 'main',
    serverId: SERVER,
    managementMode: 'agent',
    state: 'active',
  }
  w.nodes = { items: [{ id: NODE, serverId: SERVER, state: 'active' }], nextCursor: null }
  w.inspection = 'succeeded'
  return w
}
const [proposed, fits, superuser] = roleLimits().roles
if (proposed === undefined || fits === undefined || superuser === undefined) {
  throw new Error('fixture')
}
const row = async (name: string) => (await screen.findByText(name)).closest('tr') as HTMLElement
const open = async (name: string) =>
  userEvent.click(await screen.findByRole('button', { name: `Change the limits of ${name}` }))
const posts = (w: Wave9World) => w.sent.filter((s) => s.method === 'POST')

describe('the page of limits per role', () => {
  it('shows limit, use and proposal of each role, and offers nothing for a superuser', async () => {
    mountWave9(PATH, world())
    const app = await row('app_rw')
    expect(app).toHaveTextContent('No limit612Proposal')
    expect(app).toHaveTextContent('25 connections would leave room')
    expect(await row('reports')).toHaveTextContent('20')
    expect(within(await row('postgres')).queryByRole('button')).toBeNull()
    expect(document.querySelector('[data-slot="figures"]')).toHaveTextContent('14 of 97')
    await open('app_rw')
    expect(screen.getByText(/In 4 samples it sat idle in a transaction/)).toBeInTheDocument()
    expect(await screen.findByLabelText('Connections at once')).toHaveValue('25')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('reads the roles on the node first and then makes a plan, and changes nothing itself', async () => {
    const w = world()
    mountWave9(PATH, w)
    await open('app_rw')
    await userEvent.click(await screen.findByRole('button', { name: 'Prepare a plan' }))
    await waitFor(() => expect(posts(w)).toHaveLength(2), { timeout: 5000 })
    expect(posts(w).map((s) => s.path)).toEqual([
      `/api/v1/nodes/${NODE}/inspections`,
      `/api/v1/nodes/${NODE}/plans`,
    ])
    expect(posts(w)[1]?.body).toMatchObject({
      clusterId: CLUSTER,
      change: {
        kind: 'postgres.roles.apply',
        steps: [
          { op: 'alter_role', role: 'app_rw', attributes: { connectionLimit: 25, login: null } },
          {
            op: 'set_role_setting',
            role: 'app_rw',
            setting: 'idle_in_transaction_session_timeout',
            value: '5min',
          },
        ],
      },
    })
  })

  it('makes no plan when the node failed to report the roles', async () => {
    const w = world()
    w.inspection = 'failed'
    mountWave9(PATH, w)
    await open('app_rw')
    await userEvent.click(await screen.findByRole('button', { name: 'Prepare a plan' }))
    expect(await screen.findByText(/no plan was made/, {}, { timeout: 5000 })).toBeInTheDocument()
    expect(posts(w)).toHaveLength(1)
  })

  it('shows the SQL and the way back where ExponetDB has no agent', async () => {
    const w = world({ managementMode: 'external' })
    mountWave9(PATH, w)
    await open('app_rw')
    expect(screen.getByText(/An administrator can run this/)).toBeInTheDocument()
    expect(document.body).toHaveTextContent('ALTER ROLE "app_rw" CONNECTION LIMIT 25;')
    expect(document.body).toHaveTextContent('ALTER ROLE "app_rw" CONNECTION LIMIT -1;')
    expect(screen.queryByRole('button', { name: 'Prepare a plan' })).toBeNull()
  })

  it('shows hidden characters of a role name and gives such a role no plan', async () => {
    mountWave9(PATH, world({ roles: [{ ...proposed, name: `app${BIDI}` }] }))
    await waitFor(() => expect(document.querySelector('td')?.textContent).toContain('U+202E'))
    await userEvent.click(screen.getByRole('button', { name: /^Change the limits of/ }))
    expect(screen.getByText(/A plan cannot name this role/)).toBeInTheDocument()
  })

  it('shows a failed read as a failure, an old one as stale, a partial and an empty history as such', async () => {
    const w = world()
    w.refusals.set('/role-limits', { status: 503, code: 'TARGET_UNAVAILABLE' })
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'Cannot tell what the target is doing' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()
    cleanup()
    mountWave9(PATH, world({ observedAt: new Date(Date.now() - 6 * 3_600_000).toISOString() }))
    expect(
      await screen.findByText('Showing an earlier read of limits per role'),
    ).toBeInTheDocument()
    cleanup()
    const { history } = roleLimits()
    mountWave9(
      PATH,
      world({
        history: {
          ...history,
          samples: 0,
          from: null,
          sampling: { ...history.sampling, state: 'not_sampled_yet', lastSampleAt: null },
        },
        roles: [{ ...fits, connectionLimit: -1, peak: null, verdict: 'not_enough_samples' }],
      }),
    )
    expect(await screen.findByText(/it needs a week of samples/)).toBeInTheDocument()
    expect(screen.getByText('Not measured yet')).toBeInTheDocument()
    expect(await row('reports')).toHaveTextContent('Not seen')
  })
})

describe('the steps of the form', () => {
  it('starts from the proposal, or from what is set now', () => {
    expect(firstForm(proposed)).toEqual({ limit: '25', idle: '5min' })
    expect(firstForm(fits)).toEqual({ limit: '20', idle: 'keep' })
  })

  it('leaves alone what wins over the role in this database', async () => {
    const stored = {
      name: 'idle_in_transaction_session_timeout' as const,
      value: '1h',
      setFor: 'role_in_database' as const,
    }
    mountWave9(
      PATH,
      world({ roles: [{ ...proposed, timeouts: [stored], idleTransactionProposal: null }] }),
    )
    await open('app_rw')
    expect(await screen.findByLabelText('End a transaction left idle')).toBeDisabled()
    expect(screen.getByText(/stored for this role in this database, and it wins/)).toBeVisible()
  })

  it('does not undo what somebody else changed while the form was open', () => {
    // The form was opened at -1 and never touched; the role has 25 by now.
    const opened = { ...proposed, connectionLimitProposal: null }
    expect(limitSteps(opened, { ...firstForm(opened), idle: '1min' })).toMatchObject([
      { op: 'set_role_setting', value: '1min' },
    ])
  })

  it('sends only what differs, and can take a stored time limit back', () => {
    expect(limitSteps(fits, { limit: '20', idle: 'keep' })).toEqual([])
    expect(limitSteps(fits, { limit: ' -1 ', idle: 'reset' })).toMatchObject([
      { op: 'alter_role', attributes: { connectionLimit: -1 } },
      { op: 'reset_role_setting', value: null },
    ])
    for (const limit of ['', '-2', '1.5', '100001', 'ten']) {
      expect(limitSteps(fits, { limit, idle: 'keep' })).toBe('invalid')
    }
  })

  it('makes no plan for a role a plan must not or cannot name', () => {
    expect(plannable(proposed)).toBe(true)
    expect(plannable(superuser)).toBe(false)
    expect(plannable({ ...proposed, name: 'App' })).toBe(false)
  })
})
