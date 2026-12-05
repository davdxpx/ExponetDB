import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { ME, mountApp, OTHER, problem, type World } from '../admin/support.tsx'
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
    expect(use.textContent).toContain('Apply applied, verification verified')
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
      await screen.findByText('Could not read Break-glass grant', {}, { timeout: 10_000 }),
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
