import '@testing-library/jest-dom/vitest'
import { onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  BIDI,
  findingFixture,
  minutesAgo,
  mountApp,
  placementFixture,
  project,
  World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const STAGING = 'shop/platform/staging'
const OVERVIEW = '/t/shop/platform/staging'

const condition = (name: string, severity: 'info' | 'warning' | 'critical') => ({
  condition: name,
  severity,
  count: null,
  observedAt: new Date().toISOString(),
})

const PASSED = {
  probes: [
    {
      probe: 'simple' as const,
      outcome: 'ok' as const,
      durationMs: 4,
      errorClass: null,
      observedAt: new Date().toISOString(),
      tls: 'verified' as const,
      endpoint: { id: null, kind: 'private' as const, label: 'primary', verified: true },
    },
  ],
}

/** An answer that never comes, and whether it was asked for (the world counts answers only). */
function neverAnswered(): { readonly held: Promise<void>; readonly asked: () => boolean } {
  let asked = false
  const held = {
    // biome-ignore lint/suspicious/noThenProperty: awaiting it is what tells that it was asked for
    then: () => {
      asked = true
    },
  }
  return { held: held as unknown as Promise<void>, asked: () => asked }
}

const HEALTH = '/api/v1/targets/shop%2Fplatform%2Fstaging/health'

/** The health chip of the bar, once it shows the state. */
function bar(state: string): Promise<HTMLElement> {
  return waitFor(() => {
    const chip = document.querySelector<HTMLElement>('[data-slot="target-health"]')
    expect(chip).toHaveAttribute('data-health', state)
    return chip as HTMLElement
  })
}

async function hero(): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { level: 2, name: /shop\/platform\/staging/ })
  return heading.closest('[data-block="hero"]') as HTMLElement
}

describe('the top of a target overview', () => {
  it('names the target with its tier and the first facts, each linking to its page', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, { placement: placementFixture('agent') })
    mountApp(OVERVIEW, world)
    const block = await hero()
    expect(block).toHaveTextContent('17.2')
    expect(within(block).getByRole('link', { name: /applied|ledger/ })).toHaveAttribute(
      'href',
      '/t/shop/platform/staging/migrations',
    )
    expect(within(block).getByRole('link', { name: /open/ })).toHaveAttribute(
      'href',
      '/t/shop/platform/staging/findings',
    )
    // The backup fact reads the cluster's protection; a read that fails says so with its code,
    // never a state (test/wave9 covers the read that succeeds).
    expect(await within(block).findByText(/Could not read \(NOT_FOUND\)/)).toBeInTheDocument()
  })

  it('answers first whether the database is all right, and why not', async () => {
    const world = new World()
    project(world)
    world.sample(STAGING, {
      state: 'unhealthy',
      conditions: [
        condition('long_running', 'info'),
        condition('disk_high', 'warning'),
        condition(`new_code${BIDI}`, 'critical'),
        condition('lock_waits', 'warning'),
      ],
    })
    mountApp(OVERVIEW, world)
    const block = await hero()
    await within(block).findByText('This database has a problem')
    const answer = block.querySelector('[data-slot="answer"]') as HTMLElement
    expect(answer).toHaveAttribute('data-level', 'problem')
    const causes = within(answer).getAllByRole('listitem')
    // The worst first, a code the page does not know as marked text, then how many more.
    expect(causes).toHaveLength(3)
    expect(causes[0]).toHaveTextContent('new_code⟨U+202E⟩')
    expect(causes[2]).toHaveTextContent('1 more below')
  })

  it('shows a failed health read as not read and an old one as out of date, never as well', async () => {
    const failed = new World()
    project(failed)
    failed.failuresExact.set('/api/v1/targets/shop%2Fplatform%2Fstaging/health', {
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Down.',
    })
    mountApp(OVERVIEW, failed)
    const text = await within(await hero()).findByText('Its health could not be read')
    expect(text.closest('[data-slot="answer"]')).toHaveAttribute('data-level', 'unknown')
    cleanup()
    const old = new World()
    project(old)
    old.sample(STAGING, { observedAt: minutesAgo(30) })
    mountApp(OVERVIEW, old)
    const stale = await within(await hero()).findByText('Its current health is not known')
    expect(stale.closest('[data-slot="answer"]')).toHaveTextContent(/Last sample (29|30) min ago/)
  })

  it('takes the green back when the reads stop coming, without any error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const world = new World()
      project(world)
      world.sample(STAGING, PASSED)
      mountApp(OVERVIEW, world)
      const good = await within(await hero()).findByText('This database is healthy')
      // The sentence is heard when it changes; the age beside it is not read out every minute.
      expect(good).toHaveAttribute('aria-live', 'polite')
      expect(good.closest('[data-slot="answer"]')?.querySelectorAll('[aria-live]')).toHaveLength(1)
      onlineManager.setOnline(false)
      await act(() => vi.advanceTimersByTimeAsync(5 * 60_000))
      const answer = (await hero()).querySelector('[data-slot="answer"]')
      expect(answer).toHaveAttribute('data-level', 'unknown')
      expect(answer).toHaveTextContent('Its current health is not known')
    } finally {
      onlineManager.setOnline(true)
      vi.useRealTimers()
    }
  })

  it('is not green while the findings failed, and stays so while they are asked again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const world = new World()
      project(world)
      world.sample(STAGING, PASSED)
      world.failures.set('/findings', { status: 500, code: 'INTERNAL_ERROR', message: 'Down.' })
      mountApp(OVERVIEW, world)
      const block = await hero()
      await within(block).findByText('Healthy in its last sample, open findings not known')
      const again = neverAnswered()
      world.delays.set('/findings', again.held)
      await act(() => vi.advanceTimersByTimeAsync(45_000))
      expect(again.asked()).toBe(true)
      expect(
        within(await hero()).getByText('Healthy in its last sample, open findings not known'),
      ).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays with a failed health read while it is asked again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const world = new World()
      project(world)
      const path = '/api/v1/targets/shop%2Fplatform%2Fstaging/health'
      world.failuresExact.set(path, { status: 500, code: 'INTERNAL_ERROR', message: 'Down.' })
      mountApp(OVERVIEW, world)
      await within(await hero()).findByText('Its health could not be read')
      const again = neverAnswered()
      world.delays.set('staging/health', again.held)
      await act(() => vi.advanceTimersByTimeAsync(45_000))
      expect(again.asked()).toBe(true)
      expect(within(await hero()).getByText('Its health could not be read')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts open findings only from a read that has them all', async () => {
    const world = new World()
    project(world)
    world.sample(STAGING, PASSED)
    world.findings = [findingFixture()]
    mountApp(OVERVIEW, world)
    expect(await within(await hero()).findByRole('link', { name: '1 open finding' })).toBeVisible()
    cleanup()
    world.findingsNext = 'next'
    mountApp(OVERVIEW, world)
    expect(
      await within(await hero()).findByRole('link', { name: 'More than 1 open findings' }),
    ).toHaveAttribute('href', '/t/shop/platform/staging/findings')
  })

  it('says that a finding comes from an earlier read once the read is stale', async () => {
    const world = new World()
    project(world)
    world.sample(STAGING, PASSED)
    world.findings = [findingFixture({ severity: 'critical' })]
    mountApp(OVERVIEW, world)
    await within(await hero()).findByRole('link', { name: '1 open finding' })
    world.failures.set('/findings', { status: 500, code: 'INTERNAL_ERROR', message: 'Down.' })
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Refresh the reads of this page' })).getByRole(
        'button',
      ),
    )
    const block = await hero()
    await within(block).findByRole('link', { name: 'Open findings of an earlier read' })
    expect(within(block).getByText('It answers, but a critical finding is open')).toBeVisible()
  })

  it('gives the bar the health this page reads, so the two never disagree', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, {
      health: { state: 'healthy', source: 'sampled', observedAt: minutesAgo(0) },
    })
    world.sample(STAGING, { ...PASSED, state: 'unhealthy' })
    mountApp(OVERVIEW, world)
    await within(await hero()).findByText('This database has a problem')
    // The answer names no agent, and the page draws no conclusion from that.
    expect(document.querySelector('[data-block="health"]')).not.toHaveTextContent(/agent/i)
    const bar = document.querySelector('[data-slot="target-health"]')
    await waitFor(() => expect(bar).toHaveAttribute('data-health', 'unhealthy'))
    // It listens only: the page's own read is the one request.
    expect(world.requests.filter((request) => request.endsWith('staging/health'))).toHaveLength(1)
  })

  it.each([
    {
      name: 'an old sample is out of date, and no read is said to have failed',
      sample: { ...PASSED, source: 'cached' as const, observedAt: minutesAgo(1.5) },
      state: 'outdated',
      says: 'No newer sample has arrived. The last one was healthy, cached, 1 min ago.',
    },
    {
      name: 'a refused health read is not read, and the database is not said to be unread',
      sample: undefined,
      state: 'notRead',
      says: 'The health could not be read, so ExponetDB cannot tell how this database is.',
    },
    {
      name: 'a database that was never sampled has no sample, whatever time the answer carries',
      sample: {
        state: 'unknown' as const,
        source: 'inferred' as const,
        unknownBecause: 'never_sampled',
      },
      state: 'none',
      says: 'The target has not been sampled yet, so its health is not known.',
    },
  ])('explains the health in the bar: $name', async ({ sample, state, says }) => {
    const user = userEvent.setup()
    const world = new World()
    project(world)
    world.update(STAGING, {
      health: { state: 'healthy', source: 'sampled', observedAt: minutesAgo(0) },
    })
    if (sample === undefined) {
      world.failuresExact.set(HEALTH, { status: 403, code: 'FORBIDDEN', message: 'No.' })
    } else {
      world.sample(STAGING, sample)
    }
    mountApp(OVERVIEW, world)
    const chip = await bar(state)
    await user.hover(chip)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(says)
  })

  it('shows what is newer in the bar once the page that read the health is left', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, {
      health: { state: 'healthy', source: 'sampled', observedAt: minutesAgo(0.5) },
    })
    world.sample(STAGING, { ...PASSED, state: 'degraded', observedAt: minutesAgo(0.25) })
    const { router, queryClient } = mountApp(OVERVIEW, world)
    await bar('degraded')
    await act(() => router.navigate({ href: `${OVERVIEW}/findings` }))
    await screen.findByRole('heading', { level: 1, name: 'Findings' })
    // The page's answer holds the newer sample until the target's own read has one.
    await bar('degraded')
    world.update(STAGING, {
      health: { state: 'unreachable', source: 'sampled', observedAt: minutesAgo(0) },
    })
    await act(() => queryClient.refetchQueries({ queryKey: ['targets', 'detail', STAGING] }))
    await bar('unreachable')
  })

  it('keeps an old sample out of date on every page, whichever read holds it', async () => {
    const world = new World()
    project(world)
    const old = { source: 'cached' as const, observedAt: minutesAgo(1.5) }
    world.update(STAGING, { health: { state: 'healthy', ...old } })
    world.sample(STAGING, { ...PASSED, ...old })
    const { router } = mountApp(OVERVIEW, world)
    await bar('outdated')
    await act(() => router.navigate({ href: `${OVERVIEW}/findings` }))
    await screen.findByRole('heading', { level: 1, name: 'Findings' })
    await bar('outdated')
  })

  it('does not carry a failed health read over to another database', async () => {
    const world = new World()
    project(world)
    world.update('shop/platform/development', {
      health: { state: 'healthy', source: 'sampled', observedAt: minutesAgo(0) },
    })
    world.failuresExact.set(HEALTH, { status: 500, code: 'INTERNAL_ERROR', message: 'Down.' })
    const { held, asked } = neverAnswered()
    world.delays.set('development/health', held)
    const { router } = mountApp(OVERVIEW, world)
    await bar('notRead')
    await act(() => router.navigate({ href: '/t/shop/platform/development' }))
    await waitFor(() => expect(asked()).toBe(true))
    await bar('healthy')
  })

  it("shows the database's own health again once the page whose health read failed is left", async () => {
    const world = new World()
    project(world)
    world.update(STAGING, {
      health: { state: 'healthy', source: 'sampled', observedAt: minutesAgo(0) },
    })
    world.failuresExact.set(HEALTH, { status: 500, code: 'INTERNAL_ERROR', message: 'Down.' })
    const { router } = mountApp(OVERVIEW, world)
    await bar('notRead')
    await act(() => router.navigate({ href: `${OVERVIEW}/findings` }))
    await bar('healthy')
  })

  it("keeps the record's count of open findings while the list is not read", async () => {
    const world = new World()
    project(world)
    world.update(STAGING, { openFindingCount: 3 })
    world.sample(STAGING, PASSED)
    world.failures.set('/findings', { status: 500, code: 'INTERNAL_ERROR', message: 'Down.' })
    mountApp(OVERVIEW, world)
    const block = await hero()
    await within(block).findByText('Healthy in its last sample, open findings not known')
    expect(within(block).getByRole('link', { name: '3 open' })).toBeInTheDocument()
  })

  it('counts the findings from the read the sentence uses', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, { openFindingCount: 0 })
    world.sample(STAGING, PASSED)
    world.findings = [findingFixture()]
    mountApp(OVERVIEW, world)
    const block = await hero()
    await within(block).findByRole('link', { name: '1 open finding' })
    expect(within(block).getByRole('link', { name: '1 open' })).toBeInTheDocument()
  })

  it('says beside a healthy database that its backups are not good, and leads to them', async () => {
    const world = new World()
    project(world)
    world.sample(STAGING, {
      ...PASSED,
      backups: { state: 'unprotected', source: 'inferred', observedAt: new Date().toISOString() },
    })
    mountApp(OVERVIEW, world)
    const block = await hero()
    expect(await within(block).findByText('This database is healthy')).toBeInTheDocument()
    const link = within(block).getByRole('link', { name: 'Not protected by a backup' })
    expect(link).toHaveAttribute('href', '/t/shop/platform/staging/backups')
    expect(link.closest('[data-slot="backup-note"]')).toHaveAttribute('data-level', 'problem')
    expect(document.querySelector('p[data-slot="backups"]')).toHaveTextContent(
      'Backup protection: unprotected, source inferred, observed',
    )
  })

  it('says why the agent and the backups are not in the answer, and nothing when they are good', async () => {
    const world = new World()
    project(world)
    world.sample(STAGING, {
      ...PASSED,
      missing: { node: 'not_permitted', backups: 'not_permitted' },
    })
    mountApp(OVERVIEW, world)
    const note = await within(await hero()).findByText('Backup protection is not shown to you')
    expect(note.closest('a')).toBeNull()
    const health = document.querySelector('[data-block="health"]') as HTMLElement
    expect(health).toHaveTextContent('The agent on its server is not shown to you.')
    expect(health).toHaveTextContent('Backup protection is not shown to you.')
    cleanup()

    world.sample(STAGING, {
      ...PASSED,
      missing: { node: 'no_node' },
      backups: { state: 'protected', source: 'inferred', observedAt: new Date().toISOString() },
    })
    mountApp(OVERVIEW, world)
    const block = await hero()
    await within(block).findByText('This database is healthy')
    expect(block.querySelector('[data-slot="backup-note"]')).toBeNull()
    expect(document.querySelector('[data-block="health"]')).toHaveTextContent(
      'No agent was enrolled for its cluster.',
    )
  })

  it('draws where it runs as the recorded layers and links the cluster, nothing invented', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, { placement: placementFixture('agent') })
    mountApp(OVERVIEW, world)
    const block = await hero()
    const topology = block.querySelector('[data-topology="placed"]') as HTMLElement
    expect(topology).toHaveAttribute(
      'href',
      '/infrastructure/clusters/cls_00000000000000000000000001',
    )
    expect(topology).toHaveTextContent('db-01')
    expect(topology).toHaveTextContent('main')
    expect(topology).toHaveTextContent('Agent-managed')
    // Below the large width one line names the cluster and the server.
    const line = topology.querySelector('[data-slot="topology-line"]') as HTMLElement
    expect(line).toHaveTextContent('main, db-01')
    expect(line.className).toContain('lg:hidden')
    expect(line.className).not.toMatch(/(^| )hidden/)
    expect(topology.querySelector('a a, a button')).toBeNull()
    expect(topology.textContent).not.toMatch(/region|vCPU|GB/i)
  })

  it('says no placement is recorded instead of drawing one (none)', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, { placement: null })
    mountApp(OVERVIEW, world)
    const block = await hero()
    expect(block.querySelector('[data-topology="none"]')).toHaveTextContent(
      'It is not recorded where this database runs.',
    )
    expect(block.querySelector('[data-topology="placed"]')).toBeNull()
  })

  it('renders hostile server and cluster names as marked text inside the link', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, {
      placement: { ...placementFixture('external'), serverName: `x${BIDI}<b>y</b>` },
    })
    mountApp(OVERVIEW, world)
    const topology = (await hero()).querySelector('[data-topology="placed"]') as HTMLElement
    expect(topology.textContent).toContain('⟨U+202E⟩')
    expect(topology.innerHTML).not.toContain('<b>')
    expect(topology).toHaveTextContent('External')
  })

  it('has no accessibility violations', async () => {
    const world = new World()
    project(world)
    world.update(STAGING, { placement: placementFixture('agent') })
    mountApp(OVERVIEW, world)
    await hero()
    expect(await axeViolations(document.body)).toEqual([])
  })
})
