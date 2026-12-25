import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { draftText, tableOfAdvice } from '../../src/features/wave9/statement-model.ts'
import {
  BIDI,
  mountWave9,
  placedWorld,
  statementAdvice,
  statementHistory,
  type Wave9World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PATH = '/t/shop/platform/staging/performance/-4711'

function world(): Wave9World {
  const w = placedWorld()
  w.statementHistory = statementHistory()
  w.statementAdvice = statementAdvice()
  return w
}

describe('the proposals', () => {
  const section = () => document.querySelector('[data-slot="advice"]')

  it('shows a proposal with evidence, price and way back, and opens it as a draft', async () => {
    const w = world()
    mountWave9(`${PATH}?role=app_rw`, w)
    expect(await screen.findByRole('heading', { name: 'Add an index' })).toBeInTheDocument()
    expect(section()).toHaveTextContent('Likely to help')
    expect(section()).toHaveTextContent('About 3 MB of disk.')
    expect(section()).toHaveTextContent('DROP INDEX CONCURRENTLY IF EXISTS')
    expect(section()).toHaveTextContent('tableRows')
    expect(section()).not.toHaveTextContent('relatedIndex')
    const link = screen.getByRole('link', { name: 'Draft as a migration' })
    const url = new URL(String(link.getAttribute('href')), 'http://localhost')
    expect(url.pathname).toBe('/t/shop/platform/staging/sql')
    expect(url.searchParams.get('mode')).toBe('draft')
    expect(url.searchParams.get('sql')).toBe(
      '-- The way back (down.sql): DROP INDEX CONCURRENTLY IF EXISTS "public"."orders_status_idx";\n' +
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_status_idx"\n  ON "public"."orders" ("status");',
    )
    expect(w.requests.some((r) => r.endsWith('/query-stats/-4711/advice?role=app_rw'))).toBe(true)
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('leads from a table to its rows for a person who may read data, and is text for others', async () => {
    const w = world()
    w.permissions = ['data.read']
    mountWave9(PATH, w)
    const link = await screen.findByRole('link', { name: 'public.orders' })
    const url = new URL(String(link.getAttribute('href')), 'http://localhost')
    expect(url.pathname).toBe('/t/shop/platform/staging/data')
    expect(url.searchParams.get('object')).toBe('["table","public","orders"]')
    cleanup()
    mountWave9(PATH, world())
    await screen.findByRole('heading', { name: 'Add an index' })
    expect(section()).toHaveTextContent('public.orders')
    expect(screen.queryByRole('link', { name: 'public.orders' })).toBeNull()
  })

  it('says no proposal with the reason, and offers no draft without SQL', async () => {
    const w = world()
    w.statementAdvice = statementAdvice({
      proposals: [],
      notes: [{ code: 'index_exists', object: 'public.orders', message: `Fits ${BIDI}x already.` }],
    })
    mountWave9(PATH, w)
    expect(await screen.findByText('No proposal for this statement.')).toBeInTheDocument()
    expect(section()).toHaveTextContent('⟨U+202E⟩')
    expect(screen.queryByRole('link', { name: 'Draft as a migration' })).toBeNull()
  })

  it('shows a failed read as a failure, and old proposals as an earlier read', async () => {
    const w = world()
    w.refusals.set('/query-stats/-4711/advice', { status: 500, code: 'INTERNAL' })
    mountWave9(PATH, w)
    await waitFor(() => expect(section()).toHaveTextContent('Could not read proposals'))
    expect(screen.queryByText('No proposal for this statement.')).toBeNull()
    cleanup()
    const old = world()
    old.statementAdvice = statementAdvice({
      observedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    })
    mountWave9(PATH, old)
    expect(await screen.findByText('Showing an earlier read of proposals')).toBeInTheDocument()
  })

  it('keeps the history when the database cannot be read for proposals', async () => {
    const w = world()
    w.refusals.set('/query-stats/-4711/advice', { status: 503, code: 'TARGET_UNAVAILABLE' })
    mountWave9(PATH, w)
    await waitFor(() =>
      expect(section()?.querySelector('[data-state="cannot-tell"]')).toBeInstanceOf(HTMLElement),
    )
    expect(screen.queryByText('No proposal for this statement.')).toBeNull()
    expect(document.querySelector('[data-slot="totals"]')).toHaveTextContent('1,200')
  })

  it('never lets a name end the comment of the way back', () => {
    expect(draftText({ sql: 'SELECT 1;', rollbackSql: 'DROP INDEX "a\nDROP TABLE b";' })).toBe(
      'SELECT 1;',
    )
    expect(draftText({ sql: 'SELECT 1;', rollbackSql: null })).toBe('SELECT 1;')
  })
})

describe('the table of a proposal', () => {
  const key = (object: string | null, code?: string) =>
    tableOfAdvice(code === undefined ? { object } : { object, code })?.key

  it('reads the label as PostgreSQL quotes it', () => {
    expect(key('public.orders')).toEqual(['public', 'orders'])
    expect(key('public.orders (status)')).toEqual(['public', 'orders'])
    expect(key('"My Schema"."a.b ""c""" ("Status")')).toEqual(['My Schema', 'a.b "c"'])
  })

  it('names no table for a label that is none, or for a table that was not found', () => {
    for (const label of [null, 'orders', 'public.orders, public.users', 'public.Orders', 'a.b.c']) {
      expect(key(label), String(label)).toBeUndefined()
    }
    expect(key('public.orders', 'table_unresolved')).toBeUndefined()
    expect(key('public.orders', 'small_table')).toEqual(['public', 'orders'])
  })
})
