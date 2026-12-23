import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { ME, mountApp, OTHER, problem, T0, World } from '../admin/support.tsx'
import { GRANT, grantDetail, grantRecord, NEW_PLAN, OP2, ownerWorld } from './fixtures.ts'

afterEach(cleanup)

const DETAIL = `/api/v1/break-glass-grants/${GRANT}`

function detailWorld(detail = grantDetail(), w: World = ownerWorld()): World {
  w.on('GET', DETAIL, detail)
  return w
}

async function section(): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-review-section]')
    if (found === null) throw new Error('no review')
    return found
  })
}

describe('the grant detail', () => {
  it('shows the timeline in time order with plans, uses and their outcomes', async () => {
    const { container } = mountApp(`/settings/break-glass/${GRANT}`, detailWorld())
    await section()
    const timeline = document.querySelector('[data-timeline]') as HTMLElement
    expect([...timeline.querySelectorAll('li')].map((li) => li.getAttribute('data-kind'))).toEqual([
      'activated',
      'notified',
      'planned',
      'used',
      'revoked',
    ])
    expect(timeline.textContent).toContain('The system')
    expect(timeline.textContent).toContain(NEW_PLAN)
    const use = document.querySelector('[data-use="1"]') as HTMLElement
    expect(use.textContent).toContain('Apply applied, verification passed')
    expect(within(use).getByRole('link', { name: OP2 })).toHaveAttribute(
      'href',
      `/changes/operations/${OP2}`,
    )
    expect(screen.getByRole('link', { name: NEW_PLAN })).toHaveAttribute(
      'href',
      `/changes/plans/${NEW_PLAN}`,
    )
    expect(document.body.textContent).toContain(
      'No external delivery (in-product notification only).',
    )
    expect(await axeViolations(container)).toEqual([])
  })

  it('names people by the audit label, never by a raw identity id (UXT-4 N6)', async () => {
    const d = grantDetail()
    const labeled = {
      ...d,
      grant: {
        ...d.grant,
        activatedBy: { identityId: OTHER, label: 'human #2' },
        review: {
          reviewedBy: { identityId: OTHER, label: 'human #2' },
          reviewedAt: T0,
          note: 'Checked with the incident log.',
        },
        revocation: {
          kind: 'owner' as const,
          cause: 'manual' as const,
          revokedBy: { identityId: OTHER, label: 'human #2' },
          recordedAt: T0,
          reason: null,
        },
      },
      timeline: d.timeline.map((entry) =>
        entry.actor === null
          ? entry
          : { ...entry, actor: { identityId: OTHER, label: 'human #2' } },
      ),
    }
    mountApp(`/settings/break-glass/${GRANT}`, detailWorld(labeled))
    await section()
    const facts = document.querySelector('[data-grant-detail]') as HTMLElement
    expect(facts.textContent).toContain('human #2')
    expect(facts.querySelector(`[data-identity="${OTHER}"]`)).toHaveAttribute('title', OTHER)
    const timeline = document.querySelector('[data-timeline]') as HTMLElement
    expect(timeline.textContent).toContain('human #2')
    expect(timeline.textContent).not.toContain(OTHER)
    expect(document.querySelector('[data-review-section]')?.textContent).toContain('human #2')
    // A label of any other shape is not shown as a name: the id stands in for it.
    cleanup()
    mountApp(
      `/settings/break-glass/${GRANT}`,
      detailWorld({
        ...d,
        grant: { ...d.grant, activatedBy: { identityId: OTHER, label: '<b>Admin</b>' } },
      }),
    )
    await section()
    const other = document.querySelector('[data-grant-detail]') as HTMLElement
    expect(other.textContent).not.toContain('Admin')
    expect(other.querySelector(`code[data-identity="${OTHER}"]`)).toHaveTextContent(OTHER)
  })

  it('builds the review checklist from the record', async () => {
    mountApp(`/settings/break-glass/${GRANT}`, detailWorld())
    const review = await section()
    const check = (id: string) => review.querySelector(`[data-check="${id}"]`) as HTMLElement
    expect(check('ended')).toHaveAttribute('data-ok', 'true')
    expect(check('running')).toHaveAttribute('data-ok', 'true')
    expect(check('outcomes').textContent).toContain('1 of 1 uses verified')
    expect(check('acks').textContent).toContain('1 person acknowledged')
    expect(check('revocation').textContent).toContain('By the activator (Manual)')
    expect(check('staging').textContent).toContain('staging catch-up')
  })

  it('says the activator cannot review a grant that needs an independent review, and lets another owner', async () => {
    mountApp(`/settings/break-glass/${GRANT}`, detailWorld())
    let review = await section()
    expect(review).toHaveAttribute('data-independence', 'you-activated')
    expect(review.textContent).toContain('You activated this grant, so you cannot review it.')
    expect(within(review).getByRole('button', { name: 'Record review' })).toBeDisabled()
    cleanup()

    const other = grantDetail()
    mountApp(
      `/settings/break-glass/${GRANT}`,
      detailWorld({ ...other, grant: { ...other.grant, activatedBy: { identityId: OTHER } } }),
    )
    review = await section()
    expect(review).toHaveAttribute('data-independence', 'independent')
    expect(review.textContent).toContain('your review is independent')
    expect(within(review).getByRole('button', { name: 'Record review' })).toBeEnabled()
  })

  it('waits with the review while an operation under the grant is still running', async () => {
    const d = grantDetail()
    const running = {
      ...d,
      grant: { ...d.grant, activatedBy: { identityId: OTHER } },
      uses: d.uses.map((u) => ({
        ...u,
        operation: { ...u.operation, state: 'running', verificationOutcome: 'pending' },
      })),
    }
    mountApp(`/settings/break-glass/${GRANT}`, detailWorld(running))
    const review = await section()
    expect(review.querySelector('[data-check="running"]')).toHaveAttribute('data-ok', 'false')
    expect(within(review).getByRole('button', { name: 'Record review' })).toBeDisabled()
  })

  const OPENS = '2026-10-13T09:10:00Z'
  const waitingDetail = (activatedBy: string) => {
    const d = grantDetail({ uses: [], plans: [], timeline: [] })
    return {
      ...d,
      grant: grantRecord({
        activatedBy: { identityId: activatedBy, label: 'human #2' },
        objectionWindow: { opensAt: OPENS, waiting: true, release: null },
      }),
    }
  }

  it('lets another owner object to a waiting grant or release it, and says from when it is usable', async () => {
    const user = userEvent.setup()
    const w = detailWorld(waitingDetail(OTHER))
    w.on('POST', `${DETAIL}/release`, grantRecord())
    w.on('POST', `${DETAIL}/revoke`, grantRecord({ state: 'revoked' }))
    const { container } = mountApp(`/settings/break-glass/${GRANT}`, w)
    await section()
    const facts = document.querySelector('[data-grant-detail]') as HTMLElement
    expect(facts.querySelector('[data-state="active"]')).toHaveTextContent('Waiting')
    expect(facts.textContent).toContain('Cannot be used before')
    expect(await axeViolations(container)).toEqual([])
    await user.click(within(facts).getByRole('button', { name: 'Release' }))
    let dialog = await screen.findByRole('alertdialog', { name: /^Release the grant on/ })
    await user.click(within(dialog).getByRole('button', { name: 'Release grant' }))
    await waitFor(() => expect(w.changes.map((r) => r.path)).toEqual([`${DETAIL}/release`]))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await user.click(within(facts).getByRole('button', { name: 'Object' }))
    dialog = await screen.findByRole('alertdialog', { name: /^Object to the grant on/ })
    await user.click(within(dialog).getByRole('button', { name: 'Revoke grant' }))
    await waitFor(() => expect(w.changes.at(-1)?.path).toBe(`${DETAIL}/revoke`))
  })

  it('offers the person who asked no release, and an admin only the objection', async () => {
    mountApp(`/settings/break-glass/${GRANT}`, detailWorld(waitingDetail(ME)))
    await section()
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Object' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument()
    cleanup()
    mountApp(`/settings/break-glass/${GRANT}`, detailWorld(waitingDetail(OTHER), new World()))
    await section()
    expect(screen.queryByRole('button', { name: 'Release' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Object' })).toBeInTheDocument()
  })

  it('names who released a grant, and offers no objection wording any more', async () => {
    const d = waitingDetail(OTHER)
    mountApp(
      `/settings/break-glass/${GRANT}`,
      detailWorld({
        ...d,
        grant: {
          ...d.grant,
          objectionWindow: {
            opensAt: OPENS,
            waiting: false,
            release: { releasedBy: { identityId: ME, label: 'human #1' }, releasedAt: T0 },
          },
        },
      }),
    )
    await section()
    const facts = document.querySelector('[data-grant-detail]') as HTMLElement
    expect(facts.textContent).toContain('Released by')
    expect(facts.querySelector('[data-state="active"]')).toHaveTextContent('Active')
    expect(screen.queryByRole('button', { name: 'Object' })).toBeNull()
  })

  it('says no events and no uses after a read with none', async () => {
    mountApp(
      `/settings/break-glass/${GRANT}`,
      detailWorld(grantDetail({ timeline: [], uses: [], plans: [], acknowledgements: [] })),
    )
    await section()
    expect(screen.getByText('No events recorded.')).toBeInTheDocument()
    expect(screen.getAllByText('The grant was never used.')).toHaveLength(2)
    expect(screen.getByText('Nobody acknowledged the notification yet.')).toBeInTheDocument()
  })

  it('shows a failed read as a failure, and a malformed grant id as not found', async () => {
    const w = ownerWorld()
    w.on('GET', DETAIL, () => problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.'))
    mountApp(`/settings/break-glass/${GRANT}`, w)
    expect(
      await screen.findByText('Could not read break-glass grant', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    cleanup()
    const bad = ownerWorld()
    mountApp('/settings/break-glass/bgl_not-an-id', bad)
    expect(await screen.findByText(/page not found/i)).toBeInTheDocument()
    expect(bad.requests.filter((r) => r.path.startsWith('/api/v1/break-glass-grants/'))).toEqual([])
    expect(ME).toBeDefined()
    expect(grantRecord).toBeDefined()
  })
})
