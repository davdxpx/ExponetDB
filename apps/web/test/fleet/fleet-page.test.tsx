import '@testing-library/jest-dom/vitest'
import { cleanup, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  BIDI,
  findingFixture,
  fleetFixture,
  healthFixture,
  iso,
  json,
  mountApp,
  operationFixture,
  World,
} from './support.tsx'

afterEach(cleanup)

/** An overview of the backups: every cluster protected unless a test says otherwise. */
function withBackups(world: World, over: Record<string, number> = {}): World {
  world.handlers.push(({ method, path }) =>
    method === 'GET' && path.startsWith('/api/v1/backups/overview')
      ? json(200, {
          clusters: [],
          counts: { protected: 2, atRisk: 0, unprotected: 0, unproven: 0, unknown: 0, ...over },
          nextCursor: null,
          observedAt: iso(),
          source: 'inferred',
        })
      : undefined,
  )
  return world
}

const NO_WORK = {
  available: true,
  awaiting_approval: 0,
  running: 0,
  needs_attention: 0,
  needs_reconciliation: 0,
  slow: 0,
  failed_recently: 0,
  verification_failed_recently: 0,
  lowerBound: false,
  lowerBoundReason: null,
  observedAt: iso(),
  source: 'live',
} as const

const EVERY_READ = [
  'targets.read',
  'migrations.read',
  'nodes.read',
  'access.read',
  'backups.read',
  'diagnostics.read',
  'schema.read',
] as const

/** A world in which every area is good and may be read. */
function goodWorld(): World {
  const world = withBackups(new World())
  world.permissions = [...EVERY_READ]
  const base = fleetFixture()
  world.fleet = fleetFixture({
    targets: {
      ...base.targets,
      total: 2,
      byHealth: {
        healthy: 2,
        degraded: 0,
        unhealthy: 0,
        unreachable: 0,
        unknown: 0,
        suspended: 0,
      },
    },
    operations: NO_WORK,
    findings: {
      ...NO_WORK,
      open: 0,
      bySeverity: { critical: 0, warning: 0, info: 0 },
    } as never,
  })
  return world
}

const title = (name: string | RegExp) => screen.findByRole('heading', { level: 2, name })
const row = (area: string): HTMLElement =>
  document.querySelector(`[data-area="${area}"]`) as HTMLElement

describe('the answer to "is everything all right?"', () => {
  it('is one sentence with the five areas it rests on', async () => {
    const world = goodWorld()
    mountApp('/', world)
    await title('Everything is all right.')
    const areas = screen.getByRole('list', { name: 'What was checked' })
    expect(areas.querySelectorAll('[data-area]')).toHaveLength(5)
    expect(areas.querySelectorAll('[data-level="ok"]')).toHaveLength(5)
    expect(document.querySelector('[data-verdict-basis]')).toHaveTextContent(/^Checked just now/)
    // Nothing is listed as needing a person, because nothing does.
    expect(screen.queryByRole('heading', { name: 'Operations that need a person' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Newest open critical findings' })).toBeNull()
    // No read grows with the number of databases (C-28).
    expect(world.gets('/api/v1/fleet')).toHaveLength(1)
    expect(world.gets('/api/v1/findings')).toHaveLength(0)
    expect(world.gets('/api/v1/backups/overview')[0]?.path).toContain('limit=1')
  })

  it('names what is wrong, each line a link that says its level in words', async () => {
    const world = withBackups(new World(), { unprotected: 1 })
    world.permissions = ['nodes.read']
    mountApp('/', world)
    // One unhealthy database, three stopped changes, two critical findings, one open cluster.
    await title('7 things need you now.')
    expect(
      within(row('databases')).getByRole('link', { name: /^Problem: ?1 database is/ }),
    ).toHaveAttribute('href', '/targets?health=unhealthy')
    expect(
      within(row('databases')).getByRole('link', {
        name: /^Not known: ?2 databases have no current/,
      }),
    ).toHaveAttribute('href', '/targets?sort=health')
    expect(
      within(row('backups')).getByRole('link', { name: /^Problem: ?1 cluster is not/ }),
    ).toHaveAttribute('href', '/backups?state=unprotected')
    expect(row('exponetdb')).toHaveAttribute('data-level', 'ok')
  })

  it('does not say all right when a read failed: the area says it could not be read', async () => {
    const world = goodWorld()
    world.failures.set('GET /api/v1/backups/overview', { status: 500, code: 'INTERNAL' })
    mountApp('/', world)
    await title('No problem found, but not everything could be checked.')
    expect(row('backups')).toHaveTextContent('Could not be read. This does not mean it is fine.')
    expect(row('backups')).toHaveAttribute('data-level', 'unknown')
    expect(document.querySelector('[data-verdict-basis]')).toHaveTextContent(
      'Some areas could not be read.',
    )
  })

  it('does not say all right to a person who may not see an area', async () => {
    const world = goodWorld()
    world.permissions = EVERY_READ.filter((permission) => permission !== 'nodes.read')
    mountApp('/', world)
    await title('No problem found, but not everything could be checked.')
    expect(row('exponetdb')).toHaveTextContent('You may not see this')
    expect(world.gets('/api/v1/installation/health')).toHaveLength(0)
  })

  it('does not trust an old count (stale) or a partial one', async () => {
    const world = goodWorld()
    world.fleet = {
      ...world.fleet,
      operations: { ...NO_WORK, observedAt: iso(30 * 60_000) },
      targets: { ...world.fleet.targets, lowerBound: true, lowerBoundReason: 'bounded' },
    } as typeof world.fleet
    mountApp('/', world)
    await title('No problem found, but not everything could be checked.')
    expect(row('changes')).toHaveTextContent('The last answer is old.')
    expect(row('databases')).toHaveTextContent('Only part of it could be counted.')
  })

  it('names the changes that did not end well or do not move, from the one fleet read', async () => {
    const world = goodWorld()
    world.fleet = {
      ...world.fleet,
      operations: { ...NO_WORK, failed_recently: 2, slow: 1, verification_failed_recently: 1 },
    }
    mountApp('/', world)
    await title('4 things are worth a look.')
    expect(row('changes')).toHaveTextContent('2 changes failed in the last two days.')
    expect(row('changes')).toHaveTextContent(
      '1 change did not pass the check in the last two days.',
    )
    expect(row('changes')).toHaveTextContent('for over half an hour')
    // The list below leaves out the system's own regular reads.
    const lists = world.gets('/api/v1/operations').map((r) => r.path)
    expect(lists).toHaveLength(1)
    expect(lists[0]).toContain('routine=exclude')
  })

  it('stays with its answer while a failed read is asked again', async () => {
    const world = goodWorld()
    world.failures.set('GET /api/v1/fleet', { status: 403, code: 'PERMISSION_DENIED' })
    world.operations = [operationFixture()]
    const { queryClient } = mountApp('/', world)
    await title('No problem found, but not everything could be checked.')
    await screen.findByRole('heading', { name: 'Operations that need a person' })
    let release: () => void = () => {}
    world.delays.set('/api/v1/fleet', new Promise<void>((resolve) => (release = resolve)))
    const asked = world.gets('/api/v1/fleet').length
    void queryClient.refetchQueries({ queryKey: ['fleet', 'counts'] })
    await expect.poll(() => queryClient.getQueryState(['fleet', 'counts'])?.status).toBe('pending')
    expect(screen.queryByText('Checking…')).toBeNull()
    expect(
      screen.getByText('No problem found, but not everything could be checked.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Operations that need a person' })).toBeVisible()
    release()
    await expect.poll(() => world.gets('/api/v1/fleet').length).toBeGreaterThan(asked)
  })

  it('does not say all right to a person who may not see every kind of change', async () => {
    const world = goodWorld()
    // The server leaves out what this person may not read, without a word: a zero proves nothing.
    world.permissionScopes.set('access.read', [
      { kind: 'product', productId: 'prd_01M4S9000000000000000000P1' },
    ])
    mountApp('/', world)
    await title('No problem found, but not everything could be checked.')
    expect(row('changes')).toHaveTextContent('You may not see every kind of change')
  })

  it('still lists stopped changes and critical findings when the fleet read failed', async () => {
    const world = goodWorld()
    world.failures.set('GET /api/v1/fleet', { status: 500, code: 'INTERNAL' })
    world.operations = [operationFixture()]
    world.findings = [findingFixture('shop/platform/production')]
    mountApp('/', world)
    await screen.findByRole('list', { name: 'Operations that need attention, newest first' })
    await screen.findByRole('list', { name: 'Newest open critical findings' })
    expect(screen.queryByText('Everything is all right.')).toBeNull()
  })

  it('names what needs a person beside the first steps, while no database is connected', async () => {
    const world = withBackups(goodWorld(), {})
    world.handlers.unshift(({ path }) =>
      path.startsWith('/api/v1/backups/overview')
        ? json(200, {
            clusters: [],
            counts: { protected: 0, atRisk: 0, unprotected: 1, unproven: 0, unknown: 0 },
            nextCursor: null,
            observedAt: iso(),
            source: 'inferred',
          })
        : undefined,
    )
    world.fleet = {
      ...world.fleet,
      targets: {
        ...world.fleet.targets,
        total: 0,
        byHealth: { ...world.fleet.targets.byHealth, healthy: 0 },
      },
    }
    mountApp('/', world)
    const list = await screen.findByRole('list', { name: 'Also worth knowing' })
    expect(list.querySelectorAll('[data-area]')).toHaveLength(1)
    expect(list).toHaveTextContent('1 cluster is not protected.')
    expect(screen.queryByText('Everything is all right.')).toBeNull()
  })

  it('says it is checking while the reads run, never a state', async () => {
    const world = goodWorld()
    let release: () => void = () => {}
    world.delays.set('/api/v1/fleet', new Promise<void>((resolve) => (release = resolve)))
    mountApp('/', world)
    await title('Checking…')
    release()
    await title('Everything is all right.')
  })

  it('reads every part again on Refresh', async () => {
    const world = goodWorld()
    mountApp('/', world)
    await title('Everything is all right.')
    const paths = ['/api/v1/fleet', '/api/v1/backups/overview', '/api/v1/installation/health']
    const before = paths.map((path) => world.gets(path).length)
    screen.getByRole('button', { name: 'Refresh' }).click()
    for (const [i, path] of paths.entries()) {
      await expect.poll(() => world.gets(path).length).toBeGreaterThan(before[i] ?? 0)
    }
  })
})

describe('the recent changes', () => {
  const world = (over: Record<string, unknown> = {}): World => {
    const w = goodWorld()
    w.handlers.push(({ path }) =>
      path.startsWith('/api/v1/operations') && path.includes('routine=exclude')
        ? json(200, {
            items: [operationFixture({ state: 'succeeded', ...over })],
            nextCursor: null,
          })
        : undefined,
    )
    return w
  }

  it('says what happened in plain words, with its state, linked to the change', async () => {
    mountApp('/', world())
    const list = await screen.findByRole('list', { name: 'Recent changes' })
    expect(within(list).getByRole('link', { name: 'Migration' })).toHaveAttribute(
      'href',
      '/changes/operations/op_01M4S9000000000000000000Q1',
    )
    expect(list).toHaveTextContent('shop/platform/production')
    expect(list).toHaveTextContent('Succeeded')
  })

  it('shows a kind it does not know as the server sent it, marked', async () => {
    mountApp('/', world({ kind: `odd${BIDI}.kind` }))
    const list = await screen.findByRole('list', { name: 'Recent changes' })
    expect(list).toHaveTextContent('⟨U+202E⟩')
    expect(list.textContent).not.toContain(BIDI)
  })

  it('says none has run only after a successful read (empty)', async () => {
    mountApp('/', goodWorld())
    expect(await screen.findByText(/^No change has run yet/)).toBeInTheDocument()
  })
})

describe('the newest critical findings', () => {
  it('lists them with a link to the findings page of the target', async () => {
    const world = new World()
    world.findings = [findingFixture('shop/platform/production')]
    mountApp('/', world)
    const link = await screen.findByRole('link', {
      name: 'Open the findings of shop/platform/production',
    })
    expect(link).toHaveAttribute('href', '/t/shop/platform/production/findings')
    // The whole row is the link; a long summary is cut without a button inside it.
    expect(link.querySelector('a, button')).toBeNull()
    expect(link).toHaveAccessibleDescription('The schema differs from the baseline.')
    const request = world.gets('/api/v1/findings')[0]?.path ?? ''
    expect(request).toContain('severity=critical')
    expect(request).toContain('state=open')
  })

  it('shows a target path it cannot link as marked text, not as a link', async () => {
    const world = new World()
    world.findings = [
      findingFixture(`../admin${BIDI}/x`, {
        id: 'fnd_01M4S9000000000000000000A2',
        summary: '<script>window.__x = 1</script> [click](https://evil.example)',
      }),
    ]
    mountApp('/', world)
    const list = await screen.findByRole('list', { name: 'Newest open critical findings' })
    expect(within(list).queryByRole('link')).toBeNull()
    expect(list.textContent).toContain('⟨U+202E⟩')
    expect(list.textContent).not.toContain(BIDI)
    expect(list.querySelector('script')).toBeNull()
    expect(list.textContent).toContain('<script>window.__x = 1</script>')
  })

  it('shows a failed findings read as failed, not as none', async () => {
    const world = new World()
    world.failures.set('GET /api/v1/findings', {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'You may not read findings.',
    })
    mountApp('/', world)
    expect(await screen.findByText('You may not read findings.')).toBeInTheDocument()
    expect(screen.queryByText('The read succeeded and no critical finding is open.')).toBeNull()
    // The answer above is unaffected.
    expect(row('findings')).toHaveTextContent('2 critical findings are open.')
  })

  it('names what is missing when more findings exist than the list shows', async () => {
    const world = new World()
    world.findings = [findingFixture('shop/platform/production')]
    world.findingsNextCursor = 'next'
    mountApp('/', world)
    expect(
      await screen.findByText(/More critical findings exist than this list shows/),
    ).toBeInTheDocument()
  })
})

/** A person who may read the infrastructure, so the overview reads the Control Plane's health. */
function cpWorld(): World {
  const world = new World()
  world.permissions = ['nodes.read']
  return world
}

describe('the Control Plane health', () => {
  it('says quietly that the health needs nodes.read, and reads nothing (UXT-1 round 2 F-16)', async () => {
    mountApp('/', new World())
    expect(
      await screen.findByText(
        /people who may read the servers of the whole installation \(nodes\.read\)/,
      ),
    ).toBeInTheDocument()
    expect(document.querySelector('[data-operational]')).toBeNull()
  })

  it('asks for no health with a role in one product, and says so instead of a refusal', async () => {
    const world = goodWorld()
    for (const permission of EVERY_READ) {
      world.permissionScopes.set(permission, [
        { kind: 'product', productId: 'prd_01JZ0000000000000000000001' },
      ])
    }
    mountApp('/', world)
    expect(await screen.findByText(/people who may read the servers of the whole/)).toBeVisible()
    await title('No problem found, but not everything could be checked.')
    expect(world.gets('/api/v1/installation/health')).toHaveLength(0)
  })

  /** The parts of one list, whether or not the line above it is open. */
  const parts = (name: string) => screen.queryByRole('list', { name, hidden: true })
  const at = new Date().toISOString()

  it('counts the operational parts in one closed line that opens to words, source and age', async () => {
    mountApp('/', cpWorld())
    const line = await screen.findByText(/The one part observed is operational\./)
    const fold = line.closest('details') as HTMLDetailsElement
    expect(fold.open).toBe(false)
    expect(line).toHaveTextContent('Oldest observation:')
    const list = parts('Operational parts') as HTMLElement
    expect(fold).toContainElement(list)
    expect(list).toHaveTextContent('ExponetDB’s own database')
    expect(list).toHaveTextContent('Read directly')
    expect(list.querySelector('time')).not.toBeNull()
    expect(screen.getByText('Overall: Operational')).toBeInTheDocument()
    expect(parts('Parts that are not operational')).toBeNull()
  })

  it('keeps every part that is not operational open, with its reasons in words', async () => {
    const world = cpWorld()
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString()
    world.controlPlane = healthFixture({
      state: 'down',
      components: [
        { component: 'keyring', state: 'operational', source: 'live', observedAt: at },
        { component: 'samplers', state: 'operational', source: 'sampled', observedAt: old },
        {
          component: 'audit_chain',
          state: 'degraded',
          source: 'sampled',
          observedAt: at,
          reasons: ['checkpoint_stale', `odd${BIDI}`],
        },
        {
          component: 'gateway',
          state: 'down',
          source: 'inferred',
          observedAt: at,
          reasons: ['gateway_not_live'],
        },
      ],
    })
    mountApp('/', world)
    const list = await screen.findByRole('list', { name: 'Parts that are not operational' })
    expect(list.closest('details')).toBeNull()
    const [audit, gateway] = within(list).getAllByRole('listitem')
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(audit).toHaveTextContent('Audit log')
    expect(audit).toHaveTextContent('Degraded')
    expect(audit).toHaveTextContent('The last checkpoint is more than two hours old.')
    expect(audit).toHaveTextContent('odd⟨U+202E⟩')
    expect(gateway).toHaveTextContent('Unhealthy')
    expect(gateway).toHaveTextContent('The gateway is not running.')
    expect(gateway).toHaveTextContent('Concluded from other signals')
    expect(list.querySelector('[data-health="healthy"]')).toBeNull()
    const line = screen.getByText(/2 other parts are operational\./)
    // The line speaks for all of them, so it carries the oldest of their times.
    expect(line.querySelector('time')).toHaveAttribute('datetime', old)
    expect(screen.getByText('Overall: Down')).toBeInTheDocument()
  })

  it('shows no line of operational parts when there is none', async () => {
    const world = cpWorld()
    world.controlPlane = healthFixture({
      state: 'degraded',
      components: [{ component: 'workers', state: 'degraded', source: 'inferred', observedAt: at }],
    })
    mountApp('/', world)
    await screen.findByRole('list', { name: 'Parts that are not operational' })
    expect(parts('Operational parts')).toBeNull()
    expect(document.querySelector('[data-operational]')).toBeNull()
  })

  it('lists unobserved parts as not observed, never green, and says why once', async () => {
    const world = cpWorld()
    world.controlPlane = healthFixture({
      unobserved: [
        { component: 'maintenance', reason: 'never_registered' },
        { component: `worker${BIDI}`, reason: 'No heartbeat was received.' },
      ],
    })
    mountApp('/', world)
    const box = await screen.findByText('Not observed')
    const region = box.closest('[data-unobserved]') as HTMLElement
    expect(region.querySelectorAll('[data-health="unknown"]')).toHaveLength(2)
    expect(region.querySelector('[data-health="healthy"]')).toBeNull()
    expect(region.textContent).toContain('They are not healthy: nothing is known about them.')
    expect(region.textContent).toContain('Regular tasks')
    expect(region.textContent).toContain('⟨U+202E⟩')
    // The partial banner names the same parts as missing, with the reason.
    const section = region.closest('section') as HTMLElement
    expect(section).toHaveTextContent('Regular tasks: It has never run yet.')
    expect(section.textContent?.split('No heartbeat was received.')).toHaveLength(2)
    expect(region.closest('details')).toBeNull()
    expect(screen.getByText(/The one part observed is operational\./)).toBeInTheDocument()
  })

  it('still says why a part is missing while the values are old', async () => {
    const world = cpWorld()
    world.controlPlane = healthFixture({
      observedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      unobserved: [
        { component: 'gateway', reason: 'not_applicable' },
        { component: 'maintenance', reason: 'never_registered' },
      ],
    })
    mountApp('/', world)
    const box = await screen.findByText('Not observed')
    const region = box.closest('[data-unobserved]') as HTMLElement
    expect(document.querySelector('#fleet-cp ~ * [data-state="partial"]')).toBeNull()
    const [gateway, tasks] = within(region).getAllByRole('listitem')
    expect(gateway).toHaveTextContent('Not needed here.')
    expect(tasks).toHaveTextContent('It has never run yet.')
  })

  it('takes an unreadable time for the oldest, and shows a source it does not know as it came', async () => {
    const world = cpWorld()
    world.controlPlane = healthFixture({
      components: [
        { component: 'keyring', state: 'operational', source: 'live', observedAt: at },
        {
          component: 'workers',
          state: 'operational',
          source: `guess${BIDI}` as 'live',
          observedAt: 'never',
        },
      ],
    })
    mountApp('/', world)
    const line = await screen.findByText(/All 2 parts observed are operational\./)
    expect(line).toHaveTextContent('Oldest observation: time unknown')
    expect(parts('Operational parts')).toHaveTextContent('guess⟨U+202E⟩')
  })

  it('shows a failed read as failed', async () => {
    const world = cpWorld()
    world.failures.set('GET /api/v1/installation/health', {
      status: 500,
      code: 'INTERNAL',
      message: 'Health is unavailable.',
    })
    mountApp('/', world)
    expect(await screen.findByText('Health is unavailable.')).toBeInTheDocument()
    expect(document.querySelector('[data-operational]')).toBeNull()
  })
})

describe('accessibility', () => {
  it('has no violations with every card, the findings and the Control Plane read', async () => {
    const world = new World()
    world.findings = [findingFixture('shop/platform/production')]
    world.controlPlane = healthFixture({ unobserved: [{ component: 'worker', reason: 'None.' }] })
    world.permissions = ['nodes.read']
    mountApp('/', world)
    world.operations = [operationFixture()]
    await screen.findByText(/The one part observed is operational\./)
    await screen.findByRole('list', { name: 'Newest open critical findings' })
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('has no violations when the parts are unavailable', async () => {
    const world = new World()
    world.fleet = fleetFixture({
      findings: { available: false, reason: 'permission_denied' },
      operations: { available: false, reason: 'permission_denied' },
    })
    mountApp('/', world)
    await screen.findByText('1 database is unhealthy.', { selector: 'span' })
    expect(await axeViolations(document.body)).toEqual([])
  })
})

describe('the operations that need a person', () => {
  it('lists them newest first, each row a link to its operation page', async () => {
    const world = new World()
    world.operations = [operationFixture()]
    mountApp('/', world)
    // Named by what it shows (kind, subject, tier, state), not by a label that hides it.
    const link = await screen.findByRole('link', {
      name: /^Migration.*shop\/platform\/production/,
    })
    expect(link).toHaveAttribute('href', '/changes/operations/op_01M4S9000000000000000000Q1')
    expect(link.textContent).toContain('Migration')
    expect(link.textContent).toContain('shop/platform/production')
    expect(link.querySelector('a, button')).toBeNull()
    const requests = world.gets('/api/v1/operations').map((r) => r.path)
    expect(requests.some((p) => p.includes('state=needs_attention') && p.includes('limit=5'))).toBe(
      true,
    )
  })

  it('says none needs attention only after a successful read (empty)', async () => {
    mountApp('/', new World())
    expect(
      await screen.findByText('The read succeeded and no operation needs attention.'),
    ).toBeInTheDocument()
  })

  it('shows a failed read as failed, never as no operation', async () => {
    const world = new World()
    world.failures.set('GET /api/v1/operations', {
      status: 500,
      code: 'INTERNAL',
      message: 'Operations could not be listed.',
    })
    mountApp('/', world)
    // The stopped ones and the recent ones are two reads; both say so.
    await expect.poll(() => screen.queryAllByText('Operations could not be listed.').length).toBe(2)
    expect(screen.queryByText(/^No change has run yet/)).toBeNull()
    expect(screen.queryByText('The read succeeded and no operation needs attention.')).toBeNull()
  })

  it('names what is missing when more operations need attention than the list shows', async () => {
    const world = new World()
    world.operations = [operationFixture()]
    world.operationsNextCursor = 'next'
    mountApp('/', world)
    expect(
      await screen.findByText(/More operations need attention than this list shows/),
    ).toBeInTheDocument()
  })
})
