import '@testing-library/jest-dom/vitest'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { mountWave9, observationCost, placedWorld, type Wave9World } from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PATH = '/t/shop/platform/staging/performance/observing'

function world(over: Parameters<typeof observationCost>[0] = {}): Wave9World {
  const w = placedWorld()
  w.observationCost = observationCost(over)
  return w
}
const figures = () => document.querySelector('[data-slot="figures"]')
const [health, activity] = observationCost().samplers
if (health === undefined || activity === undefined) throw new Error('fixture')

describe('the page of what observing costs', () => {
  it('says light with the numbers of PostgreSQL and the reads of a day', async () => {
    mountWave9(PATH, world())
    expect(await screen.findByText('Observing is light')).toBeInTheDocument()
    expect(figures()).toHaveTextContent('At least 15 s')
    expect(figures()).toHaveTextContent('0.01 % of the 23 h 55 min that samples cover')
    expect(figures()).toHaveTextContent('5 %')
    expect(figures()).toHaveTextContent('11,808About 2 min of work')
    const row = screen.getByText('Health check').closest('tr')
    expect(row).toHaveTextContent('Health check5,76011,5204.0 ms90.0 ms23 s')
    expect(screen.queryByText('Slow')).toBeNull()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('names why it is noticeable and which read is slow', async () => {
    mountWave9(
      PATH,
      world({
        verdict: 'noticeable',
        reasons: ['database_time', 'slow_sampler'],
        samplers: [{ ...activity, slow: true }, health],
      }),
    )
    expect(await screen.findByText('Observing is noticeable')).toBeInTheDocument()
    expect(document.body).toHaveTextContent('one percent of the time of one processor or more')
    expect(screen.getByText('Slow').closest('tr')).toHaveTextContent('Connections and locks')
  })

  it.each([
    [{ state: 'extension_missing' }, /pg_stat_statements is not in use/],
    [{ state: 'extension_outdated' }, /older version of pg_stat_statements/],
    [{ state: 'not_permitted' }, /pg_read_all_stats/],
    [observationCost().database, /cover less than an hour/],
  ] as const)('never says light without a measurement (%o)', async (database, why) => {
    mountWave9(PATH, world({ verdict: 'not_measured', database, recent: null }))
    expect(await screen.findByText('Not measured by PostgreSQL yet')).toBeInTheDocument()
    expect(document.body).toHaveTextContent(why)
    expect(figures()).toHaveTextContent('Not known')
    expect(screen.queryByText('Observing is light')).toBeNull()
  })

  it('says that young counters prove nothing yet', async () => {
    const { database } = observationCost()
    if (database.state !== 'measured') throw new Error('fixture')
    const young = { ...database, elapsedMs: 1_800_000, executionMs: 450_000 }
    mountWave9(PATH, world({ verdict: 'not_measured', database: young }))
    expect(await screen.findByText(/too short to judge, and the shares below/)).toBeInTheDocument()
    expect(figures()).toHaveTextContent('25 %')
    expect(document.body).not.toHaveTextContent('burden')
  })

  it('shows a partial count as such, a tiny share, and no zero for a time that was not recorded', async () => {
    const { database } = observationCost()
    if (database.state !== 'measured') throw new Error('fixture')
    mountWave9(
      PATH,
      world({
        samplers: [{ ...health, typicalMs: null, longestMs: null, totalMs: 0 }],
        database: { ...database, executionMs: 10, atLeast: true },
      }),
    )
    const row = (await screen.findByText('Health check')).closest('tr')
    expect(row).toHaveTextContent('Not knownNot knownNot known')
    expect(figures()).toHaveTextContent('Under 0.01 %')
    expect(document.body).toHaveTextContent(
      /processor\. The samples.*It has dropped rare statements/,
    )
  })

  it('shows a failed read as a failure, an old one as stale, and an empty day as such', async () => {
    const w = world()
    w.refusals.set('/observation-cost', { status: 503, code: 'TARGET_UNAVAILABLE' })
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'Cannot tell what the target is doing' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()
    cleanup()
    mountWave9(PATH, world({ observedAt: new Date(Date.now() - 6 * 3_600_000).toISOString() }))
    expect(
      await screen.findByText('Showing an earlier read of cost of observing'),
    ).toBeInTheDocument()
    cleanup()
    mountWave9(PATH, world({ samplers: [] }))
    expect(await screen.findByText('Nothing was read in the last 24 hours.')).toBeInTheDocument()
  })
})
