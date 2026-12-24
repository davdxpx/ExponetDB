import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  BIDI,
  ChangesWorld,
  M1,
  M2,
  mountChanges,
  PROJECT,
  PROJECT2,
  project,
  stream,
  TAG,
} from './support.tsx'

afterEach(cleanup)

const label = (cp: number) => `⟨U+${cp.toString(16).toUpperCase().padStart(4, '0')}⟩`

function promotionWorld(): ChangesWorld {
  const world = new ChangesWorld()
  world.projects = [
    project(PROJECT, 'shop/platform'),
    project(PROJECT2, `shop/billing${BIDI}${TAG}<script>x</script>`),
  ]
  world.streams.set(PROJECT, stream())
  return world
}

async function openPromotion(world: ChangesWorld, path = `/changes/promotion?project=${PROJECT}`) {
  const mounted = mountChanges(path, world)
  await screen.findByRole('heading', { level: 1, name: 'Promotion' })
  return mounted
}

const timeline = () => document.querySelector(`[data-stream="${PROJECT}"]`) as HTMLElement | null

describe('the promotion view', () => {
  it('asks to pick a project, lists them as links and renders hostile paths as text', async () => {
    const world = promotionWorld()
    await openPromotion(world, '/changes/promotion')
    expect(await screen.findByText(/Pick a project/)).toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Projects' })
    expect(await within(nav).findByRole('link', { name: /shop.*platform/ })).toHaveAttribute(
      'href',
      `/changes/promotion?project=${PROJECT}`,
    )
    expect(nav.textContent).toContain(label(0x202e))
    expect(nav.textContent).toContain(label(0xe0041))
    expect(document.querySelector('script')).toBeNull()
    expect(world.gets('/migrations')).toHaveLength(0)
  })

  it('shows the only project at once, without a list to pick from', async () => {
    const world = promotionWorld()
    world.projects = [project(PROJECT, 'shop/platform')]
    await openPromotion(world, '/changes/promotion')
    expect(await screen.findByRole('list', { name: 'Environments in order' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('shop/platform')
    expect(screen.queryByRole('navigation', { name: 'Projects' })).toBeNull()
  })

  it('says per environment what to know, in the order the server gives', async () => {
    const world = promotionWorld()
    const read = stream()
    // Ranks that contradict the evidence: the server's order holds everywhere.
    world.streams.set(PROJECT, {
      ...read,
      environments: read.environments.map((environment) => ({
        ...environment,
        rank: environment.slug === 'production' ? 0 : 1,
      })),
    })
    await openPromotion(world)
    const steps = await screen.findByRole('list', { name: 'Environments in order' })
    const [first, second] = within(steps).getAllByRole('listitem')
    expect(first?.textContent).toContain('Staging')
    expect(first?.textContent).toContain('1 applied, no check recorded')
    expect(first?.textContent).toContain('1 of 2 migrations verified.')
    // Divergent before unknown: the worst comes first.
    expect(second?.textContent).toContain('1 needs a look')
    expect(second?.textContent).toContain('0 of 2 migrations verified.')
    const columns = [...document.querySelectorAll('[data-environment-index]')]
    expect(columns.map((c) => c.textContent?.startsWith('Staging'))).toEqual([true, false])
    const options = within(screen.getByLabelText('Environment')).getAllByRole('option')
    expect(options[0]).toHaveTextContent('staging')
  })

  it('shows a discarded and a baseline-checked migration as what they are', async () => {
    const world = promotionWorld()
    const read = stream()
    const cell = read.bundles[0]?.states[0]
    const at = '2026-12-24T08:00:00.000Z'
    world.streams.set(PROJECT, {
      ...read,
      bundles: read.bundles.map((bundle) => ({
        ...bundle,
        ...(bundle.migrationId === M2 ? { discardedAt: at } : {}),
        states: [
          {
            ...cell,
            environment: 'staging',
            ...(bundle.migrationId === M2
              ? { state: 'not_applied', checksumMatches: null }
              : { verification: { status: 'passed', verifiedAt: at, via: 'baseline:shop' } }),
          },
        ],
      })),
    } as ReturnType<typeof stream>)
    await openPromotion(world)
    const steps = await screen.findByRole('list', { name: 'Environments in order' })
    const [first] = within(steps).getAllByRole('listitem')
    expect(first?.textContent).toContain('1 checked by a baseline')
    expect(first?.textContent).toContain('0 of 1 migration verified.')
    expect(first?.textContent).toContain('1 discarded, not applied.')
    const markers = [...(timeline()?.querySelectorAll('[data-marker-state]') ?? [])].map((m) =>
      m.getAttribute('data-marker-state'),
    )
    expect(markers).toContain('covered')
    expect(markers).toContain('discarded')
  })

  it('ignores a project parameter that is not a project id and requests nothing for it', async () => {
    const world = promotionWorld()
    await openPromotion(world, `/changes/promotion?project=${encodeURIComponent('prj_../x')}`)
    expect(await screen.findByText(/Pick a project/)).toBeInTheDocument()
    expect(world.gets('/migrations')).toHaveLength(0)
  })

  it('shows a failed projects read as failed, not as none', async () => {
    const world = promotionWorld()
    world.failures.set('GET /api/v1/projects?', {
      status: 500,
      code: 'INTERNAL',
      message: 'The registry is unavailable.',
    })
    await openPromotion(world, '/changes/promotion')
    expect(await screen.findByText('The registry is unavailable.')).toBeInTheDocument()
  })

  it('shows bundles in dependency order, environments in evidence order, and an absent cell as unknown', async () => {
    await openPromotion(promotionWorld())
    await waitFor(() => expect(timeline()?.querySelector('[data-marker-state]')).not.toBeNull())
    const root = timeline() as HTMLElement
    const environments = [...root.querySelectorAll('[data-environment-index]')].map(
      (e) => e.textContent ?? '',
    )
    expect(environments[0]).toContain('Staging')
    expect(environments[1]).toContain('Production')
    expect(root.querySelector('[data-tier="production"]')).not.toBeNull()
    const markers = [...root.querySelectorAll('[data-marker-row]')].map((m) => [
      m.getAttribute('data-marker-row'),
      m.getAttribute('data-marker-col'),
      m.querySelector('[data-marker-state]')?.getAttribute('data-marker-state') ??
        m.getAttribute('data-marker-state'),
    ])
    // Row 0 is the dependency (create_accounts), row 1 depends on it (add_notes).
    expect(markers).toContainEqual(['0', '0', 'verified'])
    expect(markers).toContainEqual(['0', '1', 'drifted'])
    expect(markers).toContainEqual(['1', '0', 'applied'])
    // The mirror holds nothing for add_notes on production: unknown, never "not applied".
    expect(markers).toContainEqual(['1', '1', 'unknown'])
    expect(markers.some((m) => m[2] === 'not_applied')).toBe(false)
    expect(root.textContent).toContain(M1.slice(0, 6))
    expect(root.textContent).not.toContain('undefined')
    void M2
  })

  it('shows the loading state, then a failed stream read as failed and not as empty', async () => {
    const loading = promotionWorld()
    loading.held.add(`/projects/${PROJECT}/migrations`)
    await openPromotion(loading)
    await waitFor(() => expect(timeline()?.querySelector('[data-state="loading"]')).not.toBeNull())
    cleanup()
    const world = promotionWorld()
    world.failures.set(`/projects/${PROJECT}/migrations`, {
      status: 503,
      code: 'STORE_UNAVAILABLE',
      message: 'The migration stream cannot be read now.',
    })
    await openPromotion(world)
    expect(await screen.findByText('The migration stream cannot be read now.')).toBeInTheDocument()
    expect(screen.queryByText('No migration bundles')).toBeNull()
  })

  it('tells a person refused the project stream who can promote, not "could not read" (UXT-1 round 2 N-03)', async () => {
    for (const [status, code] of [
      [403, 'PERMISSION_DENIED'],
      [404, 'NOT_FOUND'],
    ] as const) {
      const world = promotionWorld()
      world.failures.set(`/projects/${PROJECT}/migrations`, { status, code, message: 'Refused.' })
      await openPromotion(world)
      expect(
        await screen.findByText(
          /ask an owner, an administrator or someone with a project-wide role/,
        ),
      ).toBeInTheDocument()
      expect(screen.queryByText('Refused.')).toBeNull()
      cleanup()
    }
  })

  it('says there are no bundles only after a successful read', async () => {
    const world = promotionWorld()
    world.streams.set(PROJECT, stream({ bundles: [], bundleCount: 0, heads: [] }))
    await openPromotion(world)
    expect(await screen.findByText('No migration bundles')).toBeInTheDocument()
  })

  it('names what is missing when the stream is truncated or its graph is invalid', async () => {
    const world = promotionWorld()
    world.streams.set(
      PROJECT,
      stream({
        truncated: true,
        bundleCount: 1500,
        graph: {
          valid: false,
          errors: [{ code: 'MIGRATION_DEPENDENCY_CYCLE', migrationIds: [M1] }],
        },
      }),
    )
    await openPromotion(world)
    expect(await screen.findByText(/Only the newest 2 of 1500 migrations/)).toBeInTheDocument()
    expect(screen.getByText(/MIGRATION_DEPENDENCY_CYCLE/)).toBeInTheDocument()
  })

  it('shows a stale stream with its age when a refresh fails', async () => {
    const world = promotionWorld()
    const { queryClient } = await openPromotion(world)
    await waitFor(() => expect(timeline()?.querySelector('[data-marker-state]')).not.toBeNull())
    world.failures.set(`/projects/${PROJECT}/migrations`, {
      status: 500,
      code: 'INTERNAL',
      message: 'The mirror is unavailable.',
    })
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['projects', 'stream', PROJECT] })
    })
    await waitFor(() => expect(timeline()?.querySelector('[data-state="stale"]')).not.toBeNull())
    // Said before the first figure, not under it.
    const notice = timeline()?.querySelector('[data-state="stale"]') as HTMLElement
    const steps = screen.getByRole('list', { name: 'Environments in order' })
    expect(steps.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(0)
    expect(timeline()?.querySelector('[data-marker-state]')).not.toBeNull()
  })

  it('has no accessibility violations', async () => {
    await openPromotion(promotionWorld())
    await waitFor(() => expect(timeline()?.querySelector('[data-marker-state]')).not.toBeNull())
    await act(async () => {})
    expect(await axeViolations(document.body)).toEqual([])
  })
})

describe('the promotion view: plan bundles on an environment', () => {
  async function panel(): Promise<HTMLElement> {
    return waitFor(() => {
      const element = document.querySelector(`[data-promote="${PROJECT}"]`)
      if (!(element instanceof HTMLElement)) throw new Error('no promotion panel yet')
      return element
    })
  }

  it('plans the bundles production lacks by id, names the evidence, and opens the plan', async () => {
    const user = userEvent.setup()
    const world = promotionWorld()
    const { router } = await openPromotion(world)
    const root = await panel()
    // Staging holds every bundle; production lacks add_notes (no record), so it opens there.
    expect(within(root).getByLabelText('Environment')).toHaveValue('production')
    const table = within(root).getByRole('table', { name: 'Bundles not applied on production' })
    const row = table.querySelector(`[data-candidate="${M2}"]`) as HTMLElement
    expect(within(row).getByText('Not known whether it is applied (no record)')).toBeInTheDocument()
    // Staging has no mirror in this read: the evidence is not known here, and the server decides.
    expect(within(row).getByText(/Not known whether it is verified on staging/)).toBeInTheDocument()
    // create_accounts is divergent on production: it is not offered.
    expect(table.querySelector(`[data-candidate="${M1}"]`)).toBeNull()
    await user.click(within(row).getByRole('checkbox', { name: `Select migration ${M2}` }))
    // The production cue sits next to the action; creating the plan needs no dialog (approval-ux P5).
    const action = root.querySelector('[data-plan-action="production"]') as HTMLElement
    expect(action.querySelector('[data-tier="production"]')).not.toBeNull()
    await user.click(within(root).getByRole('button', { name: 'Plan on production' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/changes/plans/pln_01M4S9000000000000000000AA'),
    )
    const sent = world.posts('/migrations/plans')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.path).toBe('/api/v1/targets/shop%2Fplatform%2Fproduction/migrations/plans')
    expect(sent[0]?.body).toEqual({ migrationIds: [M2] })
  })

  it('lists another environment’s bundles when it is picked, and says when none waits there', async () => {
    const user = userEvent.setup()
    await openPromotion(promotionWorld())
    const root = await panel()
    await user.selectOptions(within(root).getByLabelText('Environment'), 'staging')
    expect(
      await within(root).findByText(/Nothing listed here waits for staging/),
    ).toBeInTheDocument()
    // Nothing to choose, so no button that can never be pressed.
    expect(within(root).queryByRole('button', { name: 'Plan on staging' })).toBeNull()
  })

  it('links the compare page of production against its evidence environment', async () => {
    await openPromotion(promotionWorld())
    const root = await panel()
    expect(
      within(root).getByRole('link', { name: 'Compare the schema of production with staging' }),
    ).toHaveAttribute('href', '/t/shop/platform/production/compare?to=staging')
  })

  it('opens the stored SQL of a bundle from the promotion view', async () => {
    const user = userEvent.setup()
    const world = promotionWorld()
    await openPromotion(world)
    const root = await panel()
    await user.click(within(root).getByRole('button', { name: `View SQL of migration ${M2}` }))
    expect(await screen.findByRole('dialog', { name: 'Migration SQL' })).toBeInTheDocument()
    await waitFor(() =>
      expect(
        world
          .gets(`/projects/${PROJECT}/bundles/${M2}`)
          .map((s) => s.path)
          .sort(),
      ).toEqual(
        [
          `/api/v1/projects/${PROJECT}/bundles/${M2}`,
          `/api/v1/projects/${PROJECT}/bundles/${M2}/revisions/1/files/up.sql`,
          `/api/v1/projects/${PROJECT}/bundles/${M2}/revisions/1/files/verify.sql`,
        ].sort(),
      ),
    )
  })
})

describe('all changes', () => {
  it('links the plans, the operations (with state filters), approvals and the promotion view', async () => {
    mountChanges('/changes', new ChangesWorld())
    await screen.findByRole('heading', { level: 1, name: 'All changes' })
    const links = [...document.querySelectorAll('main a, #content a')].map((a) =>
      a.getAttribute('href'),
    )
    for (const href of [
      '/changes/plans',
      '/approvals',
      '/changes/operations',
      '/changes/operations?state=running',
      '/changes/operations?state=needs_attention',
      '/changes/operations?state=failed',
      '/changes/promotion',
    ]) {
      expect(links, href).toContain(href)
    }
    expect(await axeViolations(document.body)).toEqual([])
  })
})
