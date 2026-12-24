import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { looksLikeKey } from '../../src/features/wave9/repository-lifecycle.tsx'
import {
  CLUSTER,
  catalog,
  mountWave9,
  PLAN,
  placedWorld,
  REPO,
  repository,
  type Wave9World,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PATH = '/t/shop/platform/staging/backups'
const RETIRED = 'brp_01M4S9000000000000000000R9'

function world(repositories = [repository({ ownership: 'adopted_observed' })]): Wave9World {
  const w = placedWorld()
  w.permissions = ['backups.read', 'registry.manage']
  w.catalog = catalog()
  w.repositories = {
    clusterId: CLUSTER,
    repositories,
    source: 'control_store',
    observedAt: new Date().toISOString(),
  }
  return w
}

const retired = () =>
  repository({
    id: RETIRED,
    state: 'retired',
    retiredAt: new Date(Date.now() - 3_600_000).toISOString(),
  })

async function row(id = REPO): Promise<HTMLElement> {
  await screen.findByRole('heading', { name: 'Repositories' })
  return await waitFor(() => {
    const element = document.querySelector<HTMLElement>(`[data-repository="${id}"]`)
    if (element === null) throw new Error('no row')
    return element
  })
}

describe('a key-like statement', () => {
  it('is refused like the contract refuses it', () => {
    expect(looksLikeKey('In the safe of office 2, checked on 2026-11-30.')).toBe(false)
    expect(looksLikeKey('key: 3q2+7w4abcdefghijklmnopqrstuv0123456789')).toBe(true)
    expect(looksLikeKey('a'.repeat(40))).toBe(false)
  })
})

describe('the lifecycle of a backup repository', () => {
  it('offers allow runs, attestation and retirement on a live repository, without axe violations', async () => {
    mountWave9(PATH, world())
    const r = await row()
    expect(within(r).getByRole('button', { name: 'Allow runs' })).toBeEnabled()
    expect(within(r).getByRole('button', { name: 'Attest offline key' })).toBeEnabled()
    expect(within(r).getByRole('button', { name: 'Retire' })).toBeEnabled()
    expect(await axeViolations()).toEqual([])
  })

  it('plans adopted_runs only after the acknowledgement and opens the plan', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    await user.click(within(await row()).getByRole('button', { name: 'Allow runs' }))
    const dialog = await screen.findByRole('dialog', { name: 'Allow ExponetDB to start runs' })
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(within(dialog).getByText('Confirm each statement to create the plan.')).toBeVisible()
    expect(w.sent.filter((s) => s.path.endsWith('/ownership'))).toHaveLength(0)
    await user.click(within(dialog).getByRole('checkbox'))
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.sent.find((s) => s.path.endsWith(`/${REPO}/ownership`))?.body).toEqual({
      to: 'adopted_runs',
      acknowledge: { hostConfigurationUnchanged: true },
    })
  })

  it('does not offer allow runs when ExponetDB already runs backups there', async () => {
    mountWave9(PATH, world([repository({ ownership: 'adopted_runs' })]))
    const r = await row()
    expect(within(r).queryByRole('button', { name: 'Allow runs' })).toBeNull()
  })

  it('refuses a pasted key in the attestation before asking the server', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    await user.click(within(await row()).getByRole('button', { name: 'Attest offline key' }))
    const dialog = await screen.findByRole('dialog', { name: 'Attest an offline key copy' })
    const field = within(dialog).getByLabelText(/Where the copy is kept/)
    await user.type(field, 'Kz8mQ2pX7vN4rT1wY6bL3cF9hJ5dS0gA2eR')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(within(dialog).getByText(/looks like a key/)).toBeVisible()
    await user.clear(field)
    await user.type(field, 'Printed copy in the office safe, checked 2026-11-30.')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.sent.find((s) => s.path.endsWith('/offline-key-attestation'))?.body).toEqual({
      statement: 'Printed copy in the office safe, checked 2026-11-30.',
    })
  })

  it('offers no attestation for an unencrypted repository', async () => {
    mountWave9(
      PATH,
      world([repository({ encryption: { cipher: 'none', offlineCopyConfirmedAt: null } })]),
    )
    const r = await row()
    expect(within(r).queryByRole('button', { name: /Attest/ })).toBeNull()
  })

  it('records a check made by hand, and asks for the result, the time and what was seen first', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    await user.click(within(await row()).getByRole('button', { name: 'Record a check' }))
    const dialog = await screen.findByRole('dialog', { name: 'Record a check you made by hand' })
    const create = within(dialog).getByRole('button', { name: 'Create plan' })
    await user.click(create)
    expect(within(dialog).getByText('Choose the result.')).toBeVisible()
    const result = within(dialog).getByRole('combobox', { name: 'Result' })
    await user.selectOptions(result, 'passed')
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'What you checked' }),
      'Encryption sub-keys',
    )
    // The result of one check is not taken over for the other.
    expect(result).toHaveValue('')
    expect(dialog).toHaveTextContent('An update alone does not replace a weak sub-key.')
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Result' }),
      'No weak sub-key',
    )
    const time = within(dialog).getByLabelText(/When you checked/)
    fireEvent.change(time, { target: { value: '2999-01-01T10:00' } })
    await user.click(create)
    expect(within(dialog).getByText('Give the time of the check, not a later one.')).toBeVisible()
    fireEvent.change(time, { target: { value: '2026-11-30T10:00' } })
    await user.click(create)
    expect(within(dialog).getByText('Write what you did and saw.')).toBeVisible()
    expect(w.sent.filter((s) => s.path.endsWith('/checks'))).toHaveLength(0)
    expect(await axeViolations()).toEqual([])
    await user.type(within(dialog).getByLabelText('What you did and saw'), 'Check found nothing.')
    await user.click(create)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.sent.find((s) => s.path.endsWith(`/${REPO}/checks`))?.body).toEqual({
      subject: 'encryption_subkeys',
      outcome: 'passed',
      checkedAt: new Date('2026-11-30T10:00').toISOString(),
      observed: 'Check found nothing.',
    })
  })

  it('offers the check of the sub-keys when the engine reports encryption, also after it was recorded', async () => {
    const user = userEvent.setup()
    const encryption = { cipher: 'none' as const, offlineCopyConfirmedAt: null }
    const engine = (advisory: 'none' | 'subkey_check_missing') => ({
      pinned: null,
      observed: '2.60.0',
      advisory,
    })
    const options = async (over: Parameters<typeof repository>[0]) => {
      mountWave9(PATH, world([repository({ encryption, ...over })]))
      await user.click(within(await row()).getByRole('button', { name: 'Record a check' }))
      const select = await screen.findByRole('combobox', { name: 'What you checked' })
      const found = within(select).getAllByRole('option').length
      cleanup()
      return found
    }
    expect(await options({ engineVersion: engine('none') })).toBe(1)
    expect(await options({ engineVersion: engine('subkey_check_missing') })).toBe(2)
    const recorded = {
      subject: 'encryption_subkeys',
      outcome: 'passed' as const,
      observed: 'None found.',
      checkedAt: '2026-11-30T10:00:00.000Z',
      recordedAt: '2026-11-30T11:00:00.000Z',
      recordedBy: { identityId: 'idn_01M60000000000000000000001', name: 'Ada' },
      operationId: 'op_01M60000000000000000000001',
    }
    expect(await options({ engineVersion: engine('none'), checks: [recorded] })).toBe(2)
  })

  it('shows who recorded a check, when it was made and what was seen, as text', async () => {
    const check = {
      subject: 'deletion_lock',
      outcome: 'failed' as const,
      observed: '<b>A WAL file could be deleted.</b>',
      checkedAt: '2026-11-30T10:00:00.000Z',
      recordedAt: '2026-11-30T11:00:00.000Z',
      recordedBy: { identityId: 'idn_01M60000000000000000000001', name: 'Ada' },
      operationId: 'op_01M60000000000000000000001',
    }
    mountWave9(PATH, world([repository({ checks: [check] })]))
    const seen = (await row()).querySelector('[data-hand-check="deletion_lock"]') as HTMLElement
    expect(seen).toHaveTextContent('Deletion lockCheck failed')
    expect(seen).toHaveTextContent('2026-11-30')
    expect(seen).toHaveTextContent('Recorded by Ada: <b>A WAL file could be deleted.</b>')
  })

  it('retires a repository after both acknowledgements, with a reason', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountWave9(PATH, w)
    await user.click(within(await row()).getByRole('button', { name: 'Retire' }))
    const dialog = await screen.findByRole('dialog', { name: 'Retire the repository record' })
    for (const box of within(dialog).getAllByRole('checkbox')) await user.click(box)
    await user.type(within(dialog).getByLabelText('Reason (optional)'), 'Moved to a new bucket.')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.sent.find((s) => s.path.endsWith(`/${REPO}/retire`))?.body).toEqual({
      acknowledge: { storageKept: true, noLongerProtectedByExponetdb: true },
      reason: 'Moved to a new bucket.',
    })
  })

  it('shows the refusal with its details when retirement is blocked', async () => {
    const user = userEvent.setup()
    const w = world()
    w.refusals.set('POST /api/v1/backup-repositories', {
      status: 409,
      code: 'CONFLICT',
      message: 'The repository is in use.',
    })
    mountWave9(PATH, w)
    await user.click(within(await row()).getByRole('button', { name: 'Retire' }))
    const dialog = await screen.findByRole('dialog')
    for (const box of within(dialog).getAllByRole('checkbox')) await user.click(box)
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('The repository is in use.')
    expect(alert).toHaveTextContent('CONFLICT')
  })

  it('hides retired records until asked, then shows them without actions', async () => {
    mountWave9(PATH, world([repository(), retired()]))
    await row()
    expect(document.querySelector(`[data-repository="${RETIRED}"]`)).toBeNull()
    const all = screen.getByRole('link', { name: 'All, including 1 retired' })
    expect(all).toHaveAttribute('href', `${PATH}?repositories=all`)
    cleanup()
    mountWave9(`${PATH}?repositories=all`, world([repository(), retired()]))
    const r = await row(RETIRED)
    expect(within(r).getByText('Retired. The record is kept as history.')).toBeVisible()
    expect(within(r).queryByRole('button')).toBeNull()
  })

  it('says when every repository is retired instead of showing an empty table', async () => {
    mountWave9(PATH, world([retired()]))
    expect(
      await screen.findByText(/Every repository of this cluster is retired \(1\)/),
    ).toBeVisible()
  })

  it('names the missing permission on each lifecycle action', async () => {
    const w = world()
    w.permissions = ['backups.read']
    mountWave9(PATH, w)
    const button = within(await row()).getByRole('button', { name: 'Retire' })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(/registry\.manage/)
  })
})
