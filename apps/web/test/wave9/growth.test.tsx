import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { growthHref, growthSearch } from '../../src/features/wave9/history-model.ts'
import {
  mountWave9,
  placedWorld,
  storageHistory,
  tableHistory,
  tableStats,
  type Wave9World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PERFORMANCE = '/t/shop/platform/staging/performance'
const PATH = `${PERFORMANCE}/growth`

function world(over: Parameters<typeof storageHistory>[0] = {}): Wave9World {
  const w = placedWorld()
  w.storageHistory = storageHistory(over)
  w.tableHistory = tableHistory()
  return w
}

const figures = () => document.querySelector('[data-slot="figures"]')
const indexRows = () => [...document.querySelectorAll('[data-index]')].map((r) => r.textContent)

describe('the growth page', () => {
  it('shows the size, the change and the tables that changed most', async () => {
    mountWave9(PATH, world())
    const link = await screen.findByRole('link', { name: 'public.orders' })
    expect(link).toHaveAttribute('href', `${PATH}?range=30d&schema=public&table=orders`)
    expect(figures()).toHaveTextContent('150.0 MiB')
    expect(figures()).toHaveTextContent('50.0 MiB more')
    expect(document.querySelector('[data-table]')).toHaveTextContent('40.0 MiB more')
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('calls an index unused only after weeks, and never one that enforces a rule', async () => {
    const { indexes } = storageHistory()
    const long = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10)
    const [recent, unique] = indexes
    if (recent === undefined || unique === undefined) throw new Error('fixture')
    mountWave9(
      PATH,
      world({
        indexes: [
          { ...recent, index: 'orders_old_idx', unusedSince: long },
          { ...unique, unusedSince: long },
          recent,
        ],
        // The server counts them all, also those the list leaves out.
        unusedIndexes: { afterDays: 28, count: 70, bytes: 6 * 1024 ** 2 },
      }),
    )
    await screen.findByText('orders_old_idx')
    const [old, enforcing, fresh] = indexRows()
    expect(old).toContain(`Nobody read it since ${long}`)
    expect(enforcing).toContain('but it enforces a rule')
    expect(fresh).toContain('Not read since')
    expect(figures()).toHaveTextContent('Indexes nobody read for 28 days70They take 6.0 MiB')
    expect(screen.getByText(/a standby may read an index/)).toBeInTheDocument()
  })

  it('does not say "read" when the counter just began', async () => {
    const [first] = storageHistory().indexes
    if (first === undefined) throw new Error('fixture')
    mountWave9(
      PATH,
      world({
        indexes: [
          { ...first, use: 'not_known', unusedSince: null },
          { ...first, index: 'orders_busy_idx', use: 'read', unusedSince: null },
        ],
        unusedIndexes: { afterDays: 28, count: null, bytes: null },
      }),
    )
    await screen.findByText('orders_busy_idx')
    expect(figures()).toHaveTextContent('28 daysNot knownNot counted for that long yet')
    const [began, busy] = indexRows()
    expect(began).toContain('Not known yet: new')
    expect(busy).toContain('Read since the measurement before')
  })

  it('does not call a dropped index unused', async () => {
    const base = storageHistory()
    const [index] = base.indexes
    const [table] = base.tables
    const [firstDay] = base.points
    if (index === undefined || table === undefined || firstDay === undefined) {
      throw new Error('fixture')
    }
    mountWave9(
      PATH,
      world({
        tables: [{ ...table, lastDay: firstDay.day, current: false }],
        indexes: [{ ...index, lastDay: firstDay.day, current: false }],
      }),
    )
    expect(await screen.findAllByText(/^Last measured on .*dropped/)).toHaveLength(2)
    expect(screen.queryByText(/read it since|Not read since/)).toBeNull()
  })

  it('says when nothing is measured yet, and what a cut list leaves out', async () => {
    const { sampling, points } = storageHistory()
    const [, gap] = points
    if (gap === undefined) throw new Error('fixture')
    mountWave9(
      PATH,
      world({
        points: [gap],
        tables: [],
        indexes: [],
        sampling: { ...sampling, state: 'not_sampled_yet', lastSampleAt: null },
      }),
    )
    expect(await screen.findByText('Not measured yet')).toBeInTheDocument()
    expect(screen.queryByText(/No table was measured/)).toBeNull()
    cleanup()
    mountWave9(
      PATH,
      world({ tablesTruncated: true, indexesTruncated: true, measuredTruncated: true }),
    )
    expect(await screen.findByText(/Only the 50 tables/)).toBeInTheDocument()
    expect(screen.getByText(/Only 50 indexes/)).toBeInTheDocument()
    expect(screen.getByText(/200 largest tables/)).toBeInTheDocument()
  })

  it('shows one table and asks for it by schema and name', async () => {
    const w = world()
    mountWave9(`${PATH}?range=90d&schema=public&table=orders`, w)
    expect(
      await screen.findByRole('heading', { name: 'Size of the table and its indexes' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'public.orders' })).toBeInTheDocument()
    expect(w.requests.filter((r) => r.includes('/storage-history'))).toEqual([
      expect.stringContaining('/storage-history/table?schema=public&table=orders&range=90d'),
    ])
    expect(screen.getByRole('link', { name: 'All tables' })).toHaveAttribute(
      'href',
      `${PATH}?range=90d`,
    )
    await userEvent.click(screen.getByRole('button', { name: '1 year' }))
    await waitFor(() =>
      expect(w.requests.at(-1)).toContain('/table?schema=public&table=orders&range=1y'),
    )
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('names a table without history', async () => {
    const w = world()
    w.tableHistory = undefined
    mountWave9(`${PATH}?schema=public&table=gone`, w)
    expect(await screen.findByText('No history of this table')).toBeInTheDocument()
  })

  it('shows a failed read as a failure and an old sample as an earlier read', async () => {
    const w = world()
    w.refusals.set('/storage-history', { status: 503, code: 'CONTROL_STORE_UNAVAILABLE' })
    mountWave9(PATH, w)
    expect(
      await screen.findByRole('heading', { name: 'Could not read growth of the database' }),
    ).toBeInTheDocument()
    cleanup()
    mountWave9(PATH, world({ observedAt: new Date(Date.now() - 5 * 86_400_000).toISOString() }))
    expect(
      await screen.findByText('Showing an earlier read of growth of the database'),
    ).toBeInTheDocument()
  })

  it('is reached from the Performance page', async () => {
    const w = world()
    w.tableStats = tableStats()
    mountWave9(PERFORMANCE, w)
    expect(await screen.findByRole('link', { name: 'Growth' })).toHaveAttribute('href', PATH)
    expect(screen.getByRole('link', { name: 'Connections and locks' })).toHaveAttribute(
      'href',
      `${PERFORMANCE}/activity`,
    )
  })
})

describe('the address of one table', () => {
  const read = (href: string) => {
    const raw: Record<string, unknown> = {}
    // As the router does it: a value that is JSON comes back as that.
    for (const [key, value] of new URL(href, 'http://x').searchParams) {
      try {
        raw[key] = JSON.parse(value)
      } catch {
        raw[key] = value
      }
    }
    return growthSearch(raw)
  }

  it('brings any table name back unchanged', () => {
    for (const table of ['orders', '42', '0042', 'true', 'null', '"q"', '1e3', '[x]', 'Ä ö&=?#']) {
      const search = { range: '1y', schema: 'public', table } as const
      expect(read(growthHref('/g', search))).toEqual(search)
    }
  })

  it('needs both names, and no more than a name', () => {
    expect(growthSearch({ schema: 'public' })).toEqual({})
    expect(growthSearch({ schema: 'public', table: 'x'.repeat(64) })).toEqual({})
    expect(growthSearch({ schema: 'public', table: { a: 1 }, range: '24h' })).toEqual({})
  })
})
