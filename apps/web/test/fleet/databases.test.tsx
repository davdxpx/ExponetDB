import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { BIDI, iso, mountApp, targetFixture, World } from './support.tsx'

afterEach(cleanup)

type Health = NonNullable<ReturnType<typeof targetFixture>['health']>
const health = (state: string, minutesAgo = 1): Health =>
  ({ state, source: 'sampled', observedAt: iso(minutesAgo * 60_000) }) as Health

function worldOf(...targets: ReturnType<typeof targetFixture>[]): World {
  const world = new World()
  world.targetPages = [targets]
  return world
}

const LIST = 'Databases, the ones that need a person first'

async function section(): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { level: 2, name: 'Databases' })
  const root = heading.closest('section')
  if (root === null) throw new Error('no databases section')
  return root
}

async function hrefsOf(root: HTMLElement): Promise<(string | null)[]> {
  const list = await within(root).findByRole('list', { name: LIST })
  return within(list)
    .getAllByRole('link')
    .map((link) => link.getAttribute('href'))
}

describe('the databases on the overview', () => {
  it('shows each as one link with its tier, health and age, the one in need first', async () => {
    const world = worldOf(
      targetFixture('shop/platform/staging', { health: health('healthy') }),
      targetFixture('shop/platform/production', { tier: 'prod', health: health('unreachable', 2) }),
      targetFixture('acme/core/staging', { health: null }),
    )
    mountApp('/', world)
    const root = await section()
    expect(await hrefsOf(root)).toEqual([
      '/t/shop/platform/production',
      '/t/acme/core/staging',
      '/t/shop/platform/staging',
    ])
    const first = within(root).getAllByRole('listitem')[0] as HTMLElement
    expect(first.querySelector('[data-tier="production"]')).not.toBeNull()
    expect(first.querySelector('[data-health="unreachable"]')).not.toBeNull()
    expect(first.textContent).toMatch(/Checked\s*[0-9]+ min ago/)
    expect(first.querySelector('a a, a button')).toBeNull()
    const second = within(root).getAllByRole('listitem')[1] as HTMLElement
    expect(second.textContent).toContain('No health sample')
    expect(second.textContent).not.toContain('Checked')
    // One list read, none per database (C-28).
    expect(world.gets('/api/v1/targets')).toHaveLength(1)
    expect(world.apiRequests.every((r) => !/\/targets\/[^?]/.test(r.path))).toBe(true)
  })

  it('shows six at most and links to all of them by number', async () => {
    mountApp(
      '/',
      worldOf(
        ...Array.from({ length: 9 }, (_, i) =>
          targetFixture(`shop/p${i}/staging`, { health: health('degraded') }),
        ),
      ),
    )
    const root = await section()
    expect(await hrefsOf(root)).toHaveLength(6)
    expect(within(root).getByRole('link', { name: 'Show all 9 databases' })).toHaveAttribute(
      'href',
      '/targets',
    )
  })

  it('says a list that stopped at its bound is partial, and names no total', async () => {
    const world = new World()
    world.targetPages = Array.from({ length: 6 }, (_, page) =>
      Array.from({ length: 2 }, (_, i) =>
        targetFixture(`shop/p${page}x${i}/staging`, { health: health('healthy') }),
      ),
    )
    mountApp('/', world)
    const root = await section()
    expect(
      await within(root).findByText(/More databases exist than the 1,?000 this page reads/),
    ).toBeVisible()
    expect(within(root).queryByRole('link', { name: /^Show all/ })).toBeNull()
  })

  it('says none is visible only after a read that succeeded (empty)', async () => {
    mountApp('/', worldOf())
    expect(await within(await section()).findByText('No database is visible to you.')).toBeVisible()
  })

  it('shows a failed read as failed, never as no database', async () => {
    const world = new World()
    world.failures.set('GET /api/v1/targets', {
      status: 500,
      code: 'INTERNAL',
      message: 'The registry did not answer.',
    })
    mountApp('/', world)
    const root = await section()
    expect(await within(root).findByText('The registry did not answer.')).toBeVisible()
    expect(within(root).queryByText('No database is visible to you.')).toBeNull()
  })

  it('shows an earlier read as stale, with a refresh, keeping the cards', async () => {
    const world = worldOf(targetFixture('shop/platform/staging', { health: health('degraded') }))
    const { queryClient } = mountApp('/', world)
    const root = await section()
    await hrefsOf(root)
    world.failures.set('GET /api/v1/targets', { status: 500, code: 'INTERNAL', message: 'Down.' })
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['targets', 'list'] })
    })
    await waitFor(() => expect(root.querySelector('[data-state="stale"]')).not.toBeNull())
    expect(within(root).getByRole('button', { name: 'Refresh' })).toBeVisible()
    expect(await hrefsOf(root)).toEqual(['/t/shop/platform/staging'])
  })

  it('shows a path that is not three slugs as marked text without a link', async () => {
    mountApp(
      '/',
      worldOf(
        targetFixture(`../evil${BIDI}/x/<script>alert(1)</script>`, {
          health: health('unhealthy'),
        }),
        targetFixture('shop/platform/staging', { health: health('degraded') }),
      ),
    )
    const root = await section()
    expect(await hrefsOf(root)).toEqual(['/t/shop/platform/staging'])
    expect(root.textContent).toContain('⟨U+202E⟩')
    expect(root.textContent).not.toContain(BIDI)
    expect(root.querySelector('script')).toBeNull()
  })

  it('has no accessibility violations', async () => {
    mountApp(
      '/',
      worldOf(
        targetFixture('shop/platform/staging', { health: health('degraded') }),
        targetFixture('shop/platform/production', { tier: 'prod', health: health('unhealthy') }),
        targetFixture('acme/core/staging', { health: null }),
      ),
    )
    await hrefsOf(await section())
    expect(await axeViolations(document.body)).toEqual([])
  })
})
