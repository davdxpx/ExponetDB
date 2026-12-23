import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  AGO,
  auditEvent,
  BIDI,
  finding,
  HOSTILE,
  healthHistory,
  mountOps,
  NOW,
  OpsWorld,
  operation,
  PROD_TARGET,
  project,
  TARGET,
  ulid,
  withDefaults,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PAGE = `/t/${TARGET}/activity`
const AUDIT = /\/api\/v1\/audit-events\?/
const OPERATIONS = /\/api\/v1\/operations\?/
const FINDINGS = /\/api\/v1\/findings\?/
const HEALTH = /\/health\/history\?/

function world(): OpsWorld {
  const w = new OpsWorld()
  project(w)
  w.sample(TARGET)
  return withDefaults(w)
}

async function section(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { level: 2, name })
  const root = heading.closest('[data-slot="page-section"]')
  if (!(root instanceof HTMLElement)) throw new Error(`no section ${name}`)
  return root
}

/** The timeline once it has been read. */
async function timeline(): Promise<HTMLElement> {
  const root = await section('What happened')
  await waitFor(() => expect(root.querySelector('[data-slot="timeline-notes"]')).not.toBeNull())
  return root
}

const row = (root: HTMLElement, selector: string): HTMLElement => {
  const found = root.querySelector(selector)
  if (!(found instanceof HTMLElement)) throw new Error(`no ${selector}`)
  return found
}

describe('the activity page', () => {
  it('asks for the operations and the audit events of this target only', async () => {
    const w = world()
    mountOps(PAGE, w)
    await timeline()
    await screen.findByRole('list', { name: 'Audit events of this target, newest first' })
    for (const pattern of [OPERATIONS, AUDIT]) {
      const query = new URL(w.callsTo('GET', pattern)[0]?.url ?? '', 'http://x').searchParams
      expect(query.get('target')).toBe('tgt_00000000000000000000000002')
    }
  })

  it('keeps applied and verified apart in a change and links the operation and plan', async () => {
    mountOps(PAGE, world())
    const change = row(await timeline(), `[data-operation="op_${ulid(1)}"]`)
    expect(within(change).getByText('Applied. Verification failed.')).toBeInTheDocument()
    expect(within(change).getByText('Verification failed')).toBeInTheDocument()
    expect(within(change).getByRole('link', { name: /^Migration/ })).toHaveAttribute(
      'href',
      `/changes/operations/op_${ulid(1)}`,
    )
    expect(within(change).getByRole('link', { name: 'View plan' })).toHaveAttribute(
      'href',
      `/changes/plans/pln_${ulid(1)}`,
    )
  })

  it('says "Applied and verified" only for both, and names the migrations', async () => {
    const w = world()
    const done = { state: 'succeeded', errorCode: null, applyOutcome: 'applied' }
    const migration = (name: string) => ({
      migrationId: ulid(3),
      name,
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
      statementIndex: null,
      sqlstate: null,
      errorCode: null,
    })
    w.on('GET', OPERATIONS, {
      items: [
        operation(3, {
          ...done,
          verificationOutcome: 'passed',
          migrations: [migration('add-orders'), migration('add-invoices')],
        }),
        operation(2, { ...done, verificationOutcome: 'not_applicable' }),
      ],
      nextCursor: null,
    })
    mountOps(PAGE, w)
    const root = await timeline()
    const verified = row(root, `[data-operation="op_${ulid(3)}"]`)
    expect(within(verified).getByText('Applied and verified')).toBeInTheDocument()
    expect(within(verified).getByText('add-orders')).toBeInTheDocument()
    expect(within(verified).getByText('(+1)')).toBeInTheDocument()
    const unverified = row(root, `[data-operation="op_${ulid(2)}"]`)
    expect(within(unverified).getByText('Applied. No verification.')).toBeInTheDocument()
    expect(within(unverified).queryByText(/and verified/)).toBeNull()
  })

  it('shows a problem when it was found and when it ended, bad health and long pauses', async () => {
    const w = world()
    w.on('GET', FINDINGS, {
      items: [
        finding(2, { state: 'resolved', resolution: 'cleared', resolvedAt: AGO(3_600_000) }),
        finding(1),
      ],
      nextCursor: null,
    })
    w.on(
      'GET',
      HEALTH,
      healthHistory({
        buckets: [
          {
            start: AGO(7_200_000),
            worst: 'unreachable',
            samples: 160,
            counts: { healthy: 154, unreachable: 6 },
          },
        ],
        gaps: [
          {
            from: AGO(90_000_000),
            to: AGO(86_400_000),
            durationSeconds: 3_600,
            cause: 'control_plane_down',
            reason: null,
          },
          { from: AGO(1e8), to: AGO(1e8), durationSeconds: 60, cause: 'unknown', reason: null },
        ],
      }),
    )
    mountOps(PAGE, w)
    const root = await timeline()
    expect(row(root, `[data-problem="fnd_${ulid(1)}"]`).textContent).toContain('Still open')
    expect(row(root, `[data-problem="fnd_${ulid(2)}"]`).textContent).not.toContain('Still open')
    expect(row(root, `[data-problem-ended="fnd_${ulid(2)}"]`).textContent).toContain(
      'Problem ended',
    )
    expect(row(root, '[data-unwell="unreachable"]').textContent).toContain(
      '6 of 160 health samples between',
    )
    expect(row(root, '[data-pause]').textContent).toContain('ExponetDB was down')
    expect(root.querySelectorAll('[data-pause]')).toHaveLength(1)
    expect(root.textContent).toContain('1 pause of less than 10 minutes')
  })

  it('names a part that could not be read and shows the others, never as empty', async () => {
    const w = world()
    w.fail('GET', FINDINGS, 500, 'INTERNAL_ERROR')
    w.fail('GET', HEALTH, 403, 'PERMISSION_DENIED')
    w.on('GET', OPERATIONS, { items: [], nextCursor: null })
    mountOps(PAGE, w)
    const root = await timeline()
    expect(within(root).getByText(/^Problems: could not be read\./)).toBeInTheDocument()
    expect(
      within(root).getByText('Health: you do not have the permission diagnostics.read.'),
    ).toBeInTheDocument()
    expect(root.querySelector('[data-state="partial"]')).not.toBeNull()
  })

  it('asks only for what the chosen part shows', async () => {
    const w = world()
    w.fail('GET', FINDINGS, 500, 'INTERNAL_ERROR')
    mountOps(`${PAGE}?show=changes`, w)
    const root = await timeline()
    expect(w.callsTo('GET', FINDINGS)).toHaveLength(0)
    expect(w.callsTo('GET', HEALTH)).toHaveLength(0)
    expect(within(root).queryByText(/could not be read/)).toBeNull()
    expect(within(root).getByRole('link', { name: 'Changes' })).toHaveAttribute(
      'aria-current',
      'true',
    )
  })

  it('ends where the oldest change read so far is, and goes on from there', async () => {
    const w = world()
    w.on('GET', OPERATIONS, (request) =>
      request.url.includes('cursor=c2')
        ? {
            status: 200,
            body: { items: [operation(1, { createdAt: AGO(9 * 86_400_000) })], nextCursor: null },
          }
        : {
            status: 200,
            body: { items: [operation(2, { createdAt: AGO(60_000) })], nextCursor: 'c2' },
          },
    )
    // Found a day ago: between it and the newest change there may be changes nobody read yet.
    w.on('GET', FINDINGS, { items: [finding(1)], nextCursor: null })
    mountOps(PAGE, w)
    const root = await timeline()
    expect(root.querySelector('[data-problem]')).toBeNull()
    expect(
      within(root).getByText(/^The list ends at .* not read yet \(changes\)/),
    ).toBeInTheDocument()
    const { default: userEvent } = await import('@testing-library/user-event')
    await userEvent.setup().click(within(root).getByRole('button', { name: 'Show older entries' }))
    await waitFor(() => expect(root.querySelector('[data-problem]')).not.toBeNull())
    expect(root.querySelectorAll('[data-operation]')).toHaveLength(2)
    expect(within(root).queryByText(/^The list ends at/)).toBeNull()
    expect(within(root).queryByRole('button', { name: 'Show older entries' })).toBeNull()
    // The button is gone; the focus is on the line that says why, not lost.
    expect(document.activeElement).toBe(within(root).getByText('There are no older pages.'))
  })

  it('says what was not read below an empty list', async () => {
    const w = world()
    w.on('GET', OPERATIONS, { items: [], nextCursor: 'c2' })
    w.on(
      'GET',
      HEALTH,
      healthHistory({
        firstSampleAt: null,
        gaps: [
          {
            from: AGO(1e8),
            to: AGO(99_940_000),
            durationSeconds: 60,
            cause: 'unknown',
            reason: null,
          },
        ],
      }),
    )
    mountOps(PAGE, w)
    const root = await timeline()
    expect(within(root).getByText('No entry to show')).toBeInTheDocument()
    expect(within(root).getByText(/^The list ends at/)).toBeInTheDocument()
    expect(within(root).getByText(/^No health sample of this database is kept/)).toBeInTheDocument()
    expect(within(root).getByText(/^1 pause of less than 10 minutes/)).toBeInTheDocument()
    expect(within(root).getByText(/Changes you may not see are left out/)).toBeInTheDocument()
  })

  it('shows an outage that goes on, though the changes read so far began after it', async () => {
    const w = world()
    const to = NOW()
    w.on('GET', OPERATIONS, {
      items: [operation(2, { createdAt: AGO(60_000) })],
      nextCursor: 'c2',
    })
    w.on(
      'GET',
      HEALTH,
      healthHistory({
        to,
        buckets: [
          {
            start: AGO(3_000_000),
            worst: 'unreachable',
            samples: 200,
            counts: { healthy: 0, unreachable: 200 },
          },
        ],
        gaps: [
          { from: AGO(2_000_000), to, durationSeconds: 2_000, cause: 'unknown', reason: null },
        ],
      }),
    )
    mountOps(PAGE, w)
    const root = await timeline()
    expect(within(row(root, '[data-unwell="unreachable"]')).getByText('Now')).toBeInTheDocument()
    const pause = row(root, '[data-pause]')
    expect(within(pause).getByText('Now')).toBeInTheDocument()
    expect(pause.textContent).toMatch(/No health sample since \d/)
  })

  it('names the time from which pauses are missing when the server cut them', async () => {
    const w = world()
    w.on(
      'GET',
      HEALTH,
      healthHistory({
        gapsTruncated: true,
        gaps: [
          {
            from: '2026-12-01T10:00:00.000Z',
            to: '2026-12-01T11:00:00.000Z',
            durationSeconds: 3_600,
            cause: 'unknown',
            reason: null,
          },
        ],
      }),
    )
    mountOps(PAGE, w)
    expect(
      within(await timeline()).getByText(/after 2026-12-01 11:00 UTC are too many to be listed/),
    ).toBeInTheDocument()
  })

  it('says at the button that an older page could not be read, not that the list is old', async () => {
    const w = world()
    w.on('GET', OPERATIONS, (request) =>
      request.url.includes('cursor=c2')
        ? { status: 400, code: 'VALIDATION_FAILED' }
        : { status: 200, body: { items: [operation(2)], nextCursor: 'c2' } },
    )
    mountOps(PAGE, w)
    const root = await timeline()
    const { default: userEvent } = await import('@testing-library/user-event')
    await userEvent.setup().click(within(root).getByRole('button', { name: 'Show older entries' }))
    expect(await within(root).findByText(/^Older entries could not be read\./)).toBeInTheDocument()
    expect(root.querySelector('[data-state="stale"], [data-state="partial"]')).toBeNull()
    expect(within(root).getByRole('button', { name: 'Show older entries' })).toBeInTheDocument()
  })

  it('names the permission when every read of a part is refused', async () => {
    const w = world()
    w.fail('GET', FINDINGS, 403, 'PERMISSION_DENIED')
    w.fail('GET', HEALTH, 403, 'PERMISSION_DENIED')
    mountOps(`${PAGE}?show=problems`, w)
    const root = await section('What happened')
    expect(await within(root).findByText('diagnostics.read')).toBeInTheDocument()
    expect(within(root).queryByText('No problem to show')).toBeNull()
  })

  it('shows an audit event with actor, client marked unverified, action, outcome and links', async () => {
    mountOps(PAGE, world())
    const audit = await section('Audit events')
    const list = await within(audit).findByRole('list', {
      name: 'Audit events of this target, newest first',
    })
    expect(within(list).getByText('human #1')).toBeInTheDocument()
    expect(within(list).getByText('migration.apply (completed)')).toBeInTheDocument()
    expect(within(list).getByText('Succeeded')).toBeInTheDocument()
    expect(within(list).getAllByText(/name not verified/i).length).toBeGreaterThan(0)
    expect(within(list).getByRole('link', { name: 'View plan' })).toHaveAttribute(
      'href',
      `/changes/plans/pln_${ulid(1)}`,
    )
    expect(within(list).getByRole('link', { name: 'View operation' })).toHaveAttribute(
      'href',
      `/changes/operations/op_${ulid(1)}`,
    )
  })

  it('shows a named "not permitted" state, not an empty list, without audit.read', async () => {
    const w = world()
    w.fail('GET', AUDIT, 403, 'PERMISSION_DENIED')
    mountOps(PAGE, w)
    const audit = await section('Audit events')
    expect(await within(audit).findByText('audit.read')).toBeInTheDocument()
    expect(within(audit).getByText(/You do not have access to audit events/)).toBeInTheDocument()
    expect(within(audit).queryByRole('list')).toBeNull()
    expect(within(audit).queryByText(/found no audit events/)).toBeNull()
    // The timeline still shows.
    expect((await timeline()).querySelector('[data-operation]')).not.toBeNull()
  })

  it('shows a failed audit read as failed, never as empty', async () => {
    const w = world()
    w.fail('GET', AUDIT, 500, 'INTERNAL_ERROR')
    mountOps(PAGE, w)
    const audit = await section('Audit events')
    expect(await within(audit).findByText(/Could not read audit events/)).toBeInTheDocument()
    expect(within(audit).queryByText(/found no audit events/)).toBeNull()
  })

  it('says empty only after a successful read', async () => {
    const w = world()
    w.on('GET', AUDIT, { items: [], nextCursor: null })
    w.on('GET', OPERATIONS, { items: [], nextCursor: null })
    mountOps(PAGE, w)
    expect(await screen.findByText(/found no audit events/)).toBeInTheDocument()
    expect(await screen.findByText('No entry to show')).toBeInTheDocument()
  })

  it('says more pages exist and loads them with the cursor', async () => {
    const w = world()
    w.on('GET', AUDIT, (request) =>
      request.url.includes('cursor=c2')
        ? { status: 200, body: { items: [auditEvent(2)], nextCursor: null } }
        : { status: 200, body: { items: [auditEvent(1)], nextCursor: 'c2' } },
    )
    mountOps(PAGE, w)
    const audit = await section('Audit events')
    expect(await within(audit).findByText(/Showing part of audit events/)).toBeInTheDocument()
    const { default: userEvent } = await import('@testing-library/user-event')
    await userEvent.setup().click(within(audit).getByRole('button', { name: 'Load more' }))
    await within(audit).findByText('human #2')
    expect(within(audit).getByText('human #1')).toBeInTheDocument()
  })

  it('renders hostile actor, client and reason text as marked text', async () => {
    const w = world()
    w.on('GET', AUDIT, {
      items: [
        auditEvent(1, {
          actor: { identityId: null, kind: 'human', label: HOSTILE },
          client: { clientId: null, grantId: null, kind: 'mcp', sessionId: null },
          reason: `because ${HOSTILE}`,
        }),
      ],
      nextCursor: null,
    })
    w.on('GET', OPERATIONS, {
      items: [operation(1, { kind: `x.${HOSTILE}`, errorCode: null })],
      nextCursor: null,
    })
    w.on('GET', FINDINGS, { items: [finding(1, { summary: HOSTILE })], nextCursor: null })
    mountOps(PAGE, w)
    const audit = await section('Audit events')
    await within(audit).findByRole('list', { name: 'Audit events of this target, newest first' })
    expect(audit.querySelector('script')).toBeNull()
    expect(audit.textContent).toContain('⟨U+202E⟩')
    expect(audit.textContent).not.toContain(BIDI)
    const root = await timeline()
    expect(root.querySelector('script')).toBeNull()
    expect(row(root, '[data-problem]').textContent).toContain('⟨U+202E⟩')
    expect(root.textContent).not.toContain(BIDI)
  })

  it('says Production by the title of a production target', async () => {
    const w = new OpsWorld()
    project(w)
    w.sample(PROD_TARGET)
    withDefaults(w, PROD_TARGET)
    mountOps(`/t/${PROD_TARGET}/activity`, w)
    await section('What happened')
    await waitFor(() =>
      expect(document.querySelector('[data-slot="page-header-production-cue"]')).not.toBeNull(),
    )
  })

  it('has no accessibility violations', async () => {
    mountOps(PAGE, world())
    await timeline()
    await screen.findByRole('list', { name: 'Audit events of this target, newest first' })
    expect(await axeViolations(document.body)).toEqual([])
  })
})
