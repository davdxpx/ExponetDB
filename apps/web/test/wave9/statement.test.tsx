import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  chartPoints,
  statementHref,
  statementSearch,
} from '../../src/features/wave9/statement-model.ts'
import {
  BIDI,
  mountWave9,
  placedWorld,
  queryStats,
  statementAdvice,
  statementHistory,
  type Wave9World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const LIST = '/t/shop/platform/staging/performance'
const PATH = `${LIST}/-4711`

function world(): Wave9World {
  const w = placedWorld()
  w.statementHistory = statementHistory()
  w.statementAdvice = statementAdvice()
  return w
}

/** The last history that was asked for; the proposals beside it are a read of their own. */
const asked = (w: Wave9World) => w.requests.filter((r) => r.includes('/history')).at(-1)

describe('the statement page', () => {
  it('shows the statement, its totals and the migrations of the time as a coincidence', async () => {
    const w = world()
    mountWave9(PATH, w)
    expect(await screen.findByText('select * from orders where id = $1')).toBeInTheDocument()
    const totals = document.querySelector('[data-slot="totals"]')
    expect(totals).toHaveTextContent('2.8 ms')
    expect(totals).toHaveTextContent('1,200')
    const events = document.querySelector('[data-slot="events"]')
    expect(events).toHaveTextContent('Migration applied: orders-status')
    expect(events).toHaveTextContent('The same time does not prove a cause.')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('asks for the range a person picks and for the role of the address', async () => {
    const w = world()
    mountWave9(`${PATH}?role=app_rw`, w)
    await screen.findByText('select * from orders where id = $1')
    expect(asked(w)).toContain('/query-stats/-4711/history?range=7d&role=app_rw')
    await userEvent.click(screen.getByRole('button', { name: '30 days' }))
    await waitFor(() =>
      expect(asked(w)).toContain('/query-stats/-4711/history?range=30d&role=app_rw'),
    )
    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('says a ledger that was never read is not "no migrations", and sampling that stopped', async () => {
    const w = world()
    w.statementHistory = statementHistory({
      migrations: null,
      migrationsState: 'ledger_unknown',
      sampling: { state: 'failing', lastSampleAt: null, lastErrorCode: 'TARGET_UNAVAILABLE' },
    })
    mountWave9(PATH, w)
    expect(await screen.findByText(/the ledger of this target was never read/)).toBeInTheDocument()
    expect(screen.queryByText(/No migration, restart or reset/)).toBeNull()
    expect(screen.getByText('Sampling is failing')).toBeInTheDocument()
  })

  it('says when a person may not read the migrations', async () => {
    const w = world()
    w.statementHistory = statementHistory({ migrations: null, migrationsState: 'not_permitted' })
    mountWave9(PATH, w)
    expect(await screen.findByText(/but not the migrations of this target/)).toBeInTheDocument()
    expect(screen.queryByText(/was never read/)).toBeNull()
  })

  it('shows hidden characters of the statement by code point', async () => {
    const w = world()
    w.statementHistory = statementHistory({ normalizedText: `select 1 ${BIDI}x` })
    mountWave9(PATH, w)
    await waitFor(() => expect(document.body.textContent).toContain('⟨U+202E⟩'))
  })

  it('names an unknown statement, and an address that is no query id as not found', async () => {
    const w = world()
    w.statementHistory = undefined
    mountWave9(PATH, w)
    expect(await screen.findByText('No history of this statement')).toBeInTheDocument()
    cleanup()
    const other = world()
    mountWave9(`${LIST}/abc`, other)
    await screen.findByText(/not found/i)
    expect(other.requests.some((r) => r.includes('/history'))).toBe(false)
  })

  it('says that only one role is shown, and offers all roles when that role is forgotten', async () => {
    const w = world()
    w.statementHistory = undefined
    mountWave9(`${PATH}?role=app_rw&range=1y`, w)
    expect(await screen.findByText(/no value of this statement for this role/)).toBeInTheDocument()
    expect(document.querySelector('[data-slot="role-filter"]')).toHaveTextContent('app_rw')
    const all = screen.getByRole('link', { name: 'Show all roles' })
    expect(all).toHaveAttribute('href', `${PATH}?range=1y`)
  })

  it('shows an empty range as not measured, not as zero', async () => {
    const w = world()
    w.statementHistory = statementHistory({
      points: [],
      total: { calls: null, totalTimeMs: null, meanTimeMs: null },
    })
    mountWave9(PATH, w)
    await screen.findByText('select * from orders where id = $1')
    expect(document.querySelector('[data-slot="totals"]')?.textContent).toBe(
      'Mean time per callNot measuredCallsNot measuredTotal timeNot measured',
    )
    expect(screen.queryByText('Show all roles')).toBeNull()
  })

  it('says which list is cut and that more roles ran it', async () => {
    const w = world()
    w.statementHistory = statementHistory({
      rolesTruncated: true,
      migrationsTruncated: true,
      resetsTruncated: true,
    })
    mountWave9(PATH, w)
    expect(await screen.findByText(/More roles ran it\./)).toBeInTheDocument()
    expect(screen.getByText(/50 newest migrations/)).toBeInTheDocument()
    expect(screen.getByText(/50 newest restarts and resets/)).toBeInTheDocument()
  })

  it('shows a failed read as a failure and an old sample as an earlier read', async () => {
    const w = world()
    w.refusals.set('/query-stats/-4711/history', { status: 503, code: 'CONTROL_STORE_UNAVAILABLE' })
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'Could not read statement history' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No history of this statement')).toBeNull()
    cleanup()
    const old = world()
    old.statementHistory = statementHistory({
      observedAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
    })
    mountWave9(PATH, old)
    expect(
      await screen.findByText('Showing an earlier read of statement history'),
    ).toBeInTheDocument()
  })

  it('is reached from the list of statements', async () => {
    const w = world()
    const base = queryStats()
    const first = base.statements[0]
    if (first === undefined) throw new Error('fixture')
    w.queryStats = queryStats({ statements: [{ ...first, queryId: '-4711' }] })
    mountWave9(LIST, w)
    const link = await screen.findByRole('link', { name: 'Show history and proposals' })
    expect(link).toHaveAttribute('href', `${PATH}?role=app_rw`)
  })
})

describe('the address and the points', () => {
  it('keeps only a known range and a possible role', () => {
    expect(statementSearch({ range: '30d', role: 'app' })).toEqual({ range: '30d', role: 'app' })
    expect(statementSearch({ range: '5y', role: 'x'.repeat(64) })).toEqual({})
    expect(statementSearch({ role: 42 })).toEqual({ role: '42' })
    expect(statementHref('/p', '-1', 'a&b')).toBe('/p/-1?role=a%26b')
  })

  it('makes a gap with its reason of every interval without a value', () => {
    const points = chartPoints(statementHistory().points, 'calls', (state) => state)
    expect(points.map((p) => p.values['calls'])).toEqual([1200, null, null])
    expect(points.map((p) => p.gaps?.['calls'])).toEqual([undefined, 'not_recorded', 'no_sample'])
  })
})
