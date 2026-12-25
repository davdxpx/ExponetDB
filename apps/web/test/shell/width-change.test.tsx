import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountApp as mountInfrastructure, World as Servers } from '../infrastructure/support.tsx'
import { mountApp, World } from '../target/support.tsx'

/**
 * A turned phone or a resized window crosses the phone breakpoint. What a
 * person typed, and what a page shows only once, must still be there: the page
 * stays mounted while the menus around it change.
 */
const WIDE = 1280
const PHONE = 390
const listeners = new Set<() => void>()
const original = window.innerWidth

function setWidth(value: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value })
}

function startAt(width: number): void {
  setWidth(width)
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      }) as unknown as MediaQueryList,
  )
}

function resizeTo(width: number): void {
  act(() => {
    setWidth(width)
    for (const listener of [...listeners]) listener()
  })
}

afterEach(() => {
  cleanup()
  listeners.clear()
  vi.restoreAllMocks()
  setWidth(original)
})

/** The panel of the section menu; an open sheet hides the page from the accessibility tree. */
const menu = () => document.querySelector('nav[aria-label="Infrastructure pages"]')

describe('a page while the window crosses the phone breakpoint', () => {
  it.each([
    ['from wide to phone and back', WIDE, PHONE],
    ['from phone to wide and back', PHONE, WIDE],
  ])('keeps what a person typed beside a section menu, %s', async (_name, first, second) => {
    startAt(first)
    const user = userEvent.setup()
    const world = new Servers()
    // Two pages of the section, so there is a menu.
    world.permissions = ['registry.manage', 'nodes.read']
    mountInfrastructure('/infrastructure/servers', world)
    await user.click(await screen.findByRole('button', { name: 'Register server' }))
    const field = await screen.findByRole('textbox', { name: 'Display name' })
    await user.type(field, 'acme-db-07')
    const page = document.getElementById('content')

    for (const width of [second, first]) {
      resizeTo(width)
      await waitFor(() =>
        width === WIDE ? expect(menu()).not.toBeNull() : expect(menu()).toBeNull(),
      )
      expect(document.getElementById('content')).toBe(page)
      expect(screen.getByRole('textbox', { name: 'Display name' })).toBe(field)
      expect(field).toHaveValue('acme-db-07')
    }
  })

  it.each([
    ['a page of the account', '/account/preferences'],
    ['a page of a database', '/t/shop/platform/staging'],
  ])('keeps %s', async (_name, path) => {
    startAt(WIDE)
    mountApp(path, new World())
    await screen.findByRole('heading', { level: 1 })
    const page = document.getElementById('content')
    const heading = screen.getByRole('heading', { level: 1 })
    for (const width of [PHONE, WIDE]) {
      resizeTo(width)
      expect(document.getElementById('content')).toBe(page)
      expect(screen.getByRole('heading', { level: 1 })).toBe(heading)
    }
  })
})
