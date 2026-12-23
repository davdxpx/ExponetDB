import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  activitySearch,
  seriesPoints,
  withoutPending,
} from '../../src/features/wave9/history-model.ts'
import { activityHistory, BIDI, mountWave9, placedWorld, type Wave9World } from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PATH = '/t/shop/platform/staging/performance/activity'
const APPLICATION = 'api'

function world(over: Parameters<typeof activityHistory>[0] = {}): Wave9World {
  const w = placedWorld()
  w.activityHistory = activityHistory(over)
  return w
}

const asked = (w: Wave9World) => w.requests.filter((r) => r.includes('/activity-history')).at(-1)
const figures = () => document.querySelector('[data-slot="figures"]')

describe('the page of connections and locks', () => {
  it('shows the peaks, the applications and that a sample sees one instant', async () => {
    mountWave9(PATH, world())
    expect(await screen.findByText('app_rw')).toBeInTheDocument()
    expect(figures()).toHaveTextContent('Most connections to this database14')
    expect(figures()).toHaveTextContent('Whole server: up to 40 of 100')
    expect(figures()).toHaveTextContent('2 of 12')
    expect(figures()).toHaveTextContent('Deadlocks1')
    expect(screen.getByText('No name set')).toBeInTheDocument()
    expect(screen.getByText(/sees one instant/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Locks now' })).toHaveAttribute(
      'href',
      '/t/shop/platform/staging/locks',
    )
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('asks for the range a person picks', async () => {
    const w = world()
    mountWave9(PATH, w)
    await screen.findByText('app_rw')
    expect(asked(w)).toContain('/activity-history?range=24h')
    await userEvent.click(screen.getByRole('button', { name: '90 days' }))
    await waitFor(() => expect(asked(w)).toContain('/activity-history?range=90d'))
    expect(screen.getByRole('button', { name: '90 days' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('says why nothing was measured in an empty range, never that nobody was connected', async () => {
    const [, empty] = activityHistory().points
    if (empty === undefined) throw new Error('fixture')
    const sampling = { ...activityHistory().sampling, lastSampleAt: null }
    const nothing = { points: [empty], applications: [] }
    mountWave9(PATH, world({ ...nothing, sampling: { ...sampling, state: 'not_sampled_yet' } }))
    expect(await screen.findByText('Not measured yet')).toBeInTheDocument()
    expect(figures()).toBeNull()
    expect(screen.queryByText(/No application was connected/)).toBeNull()
    cleanup()
    mountWave9(PATH, world({ ...nothing, sampling: { ...sampling, state: 'not_permitted' } }))
    expect(
      await screen.findByText('The observer role may not read the statistics'),
    ).toBeInTheDocument()
  })

  it('keeps the earlier values when measuring fails, and says so', async () => {
    const { sampling } = activityHistory()
    mountWave9(
      PATH,
      world({ sampling: { ...sampling, state: 'failing', lastErrorCode: 'TARGET_UNAVAILABLE' } }),
    )
    expect(await screen.findByText('The last measurement failed')).toBeInTheDocument()
    expect(screen.getByText(/TARGET_UNAVAILABLE/)).toBeInTheDocument()
    expect(figures()).toHaveTextContent('14')
  })

  it('shows hidden characters of an application name, and that more were connected', async () => {
    const [first] = activityHistory().applications
    if (first === undefined) throw new Error('fixture')
    mountWave9(
      PATH,
      world({
        applications: [{ ...first, application: `${APPLICATION}${BIDI}` }],
        applicationsTruncated: true,
      }),
    )
    expect(await screen.findByText(/More applications were connected/)).toBeInTheDocument()
    expect(document.querySelector('td')?.textContent).toContain('U+202E')
  })

  it('shows a failed read as a failure and an old sample as an earlier read', async () => {
    const w = world()
    w.refusals.set('/activity-history', { status: 503, code: 'CONTROL_STORE_UNAVAILABLE' })
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'Could not read connections over time' }),
    ).toBeInTheDocument()
    cleanup()
    mountWave9(PATH, world({ observedAt: new Date(Date.now() - 6 * 3_600_000).toISOString() }))
    expect(
      await screen.findByText('Showing an earlier read of connections over time'),
    ).toBeInTheDocument()
  })
})

describe('the address and the points', () => {
  it('keeps only a known range', () => {
    expect(activitySearch({ range: '7d', x: 1 })).toEqual({ range: '7d' })
    expect(activitySearch({ range: '1y' })).toEqual({})
  })

  it('does not call the interval that just began a gap', () => {
    const tried = (n: number) => n > 0
    expect(withoutPending([1, 0, 0], tried)).toEqual([1, 0])
    expect(withoutPending([0, 1], tried)).toEqual([0, 1])
    expect(withoutPending([], tried)).toEqual([])
  })

  it('makes a missing value a gap with its reason, and keeps zero a value', () => {
    expect(
      seriesPoints(
        [{ v: 0 }, { v: null }],
        () => 't',
        { v: (p) => p.v },
        () => 'why',
      ),
    ).toEqual([
      { time: 't', values: { v: 0 }, gaps: {} },
      { time: 't', values: { v: null }, gaps: { v: 'why' } },
    ])
  })
})
