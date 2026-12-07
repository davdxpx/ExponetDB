import '@testing-library/jest-dom/vitest'
import type { CredentialView } from '@exponetdb/sdk/operations'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { pageReload } from '../../src/features/approvals/fragment-binding.ts'
import { CLUSTER, IDENTITY, mountApp, World } from '../plans/support.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const PASSWORD = 'tangerine fjord radiator 42'

function credential(over: Partial<CredentialView> = {}): CredentialView {
  return {
    id: 'crd_01M4S9000000000000000000AK',
    clusterId: CLUSTER,
    accessRole: 'reader',
    roleName: 'exponetdb_reader',
    version: 1,
    state: 'active',
    failureCode: null,
    submittedAt: '2026-10-12T08:00:00.000Z',
    submittedBy: IDENTITY,
    stateChangedAt: '2026-10-12T08:01:00.000Z',
    verifiedAt: '2026-10-12T08:01:00.000Z',
    ...over,
  }
}

function world(items: CredentialView[] = []): World {
  const w = new World()
  w.credentials.set(CLUSTER, items)
  return w
}

async function open(w: World, fragment = `#cluster=${CLUSTER}&role=reader`) {
  const mounted = mountApp(`/credentials${fragment}`, w)
  await screen.findByRole('heading', { level: 1, name: 'Enter a role password' })
  return mounted
}

const field = (id: string) => document.getElementById(id) as HTMLInputElement

describe('the credentials hand-off', () => {
  it('asks for the link the terminal shows unless the fragment is exactly a cluster and a role', async () => {
    for (const fragment of [
      '',
      '#cluster=cls_x',
      `#cluster=${CLUSTER}&role=superuser`,
      `#cluster=${CLUSTER}&role=reader&password=x`,
      `#cluster=${CLUSTER}&role=READER`,
      `#role=reader&cluster=${CLUSTER}`,
      `#cluster=${CLUSTER.toLowerCase()}`,
      '#cluster=../../account',
    ]) {
      const w = world()
      await open(w, fragment)
      expect(
        await screen.findByText('Open the link your terminal shows.'),
        fragment,
      ).toHaveAttribute('id', 'credentials-missing')
      expect(w.gets('/credentials'), fragment).toEqual([])
      cleanup()
    }
  })

  it('shows the cluster, the role from the link and the state of its latest password', async () => {
    const user = userEvent.setup()
    const w = world([
      credential(),
      credential({ version: 2, state: 'failed', failureCode: 'LOGIN_FAILED', verifiedAt: null }),
      credential({ accessRole: 'observer', roleName: 'exdb_observer', version: 4 }),
    ])
    await open(w)
    expect(document.getElementById('credential-cluster')).toHaveTextContent(CLUSTER)
    expect(document.getElementById('credential-role')).toHaveTextContent('reader')
    expect(await screen.findByText(/^Version 2 failed \(LOGIN_FAILED\)/)).toHaveAttribute(
      'id',
      'credential-state',
    )
    await user.click(screen.getByRole('combobox', { name: 'Role' }))
    await user.click(await screen.findByRole('option', { name: 'observer' }))
    expect(document.getElementById('credential-state')).toHaveTextContent(
      'Version 4 is active, 2026-10-12 08:01 UTC.',
    )
    await user.click(screen.getByRole('combobox', { name: 'Role' }))
    await user.click(await screen.findByRole('option', { name: 'migrator' }))
    expect(document.getElementById('credential-state')).toHaveTextContent(
      'No password was handed over for this role yet.',
    )
  })

  it('takes the password write-only: two fields, new-password, at least 16 characters', async () => {
    await open(world())
    for (const id of ['credential-password', 'credential-confirm']) {
      expect(field(id)).toHaveAttribute('type', 'password')
      expect(field(id)).toHaveAttribute('autocomplete', 'new-password')
      expect(field(id)).toHaveAttribute('minlength', '16')
    }
    expect(screen.getByLabelText('Password')).toBe(field('credential-password'))
    expect(screen.getByLabelText('Repeat the password')).toBe(field('credential-confirm'))
    expect(document.getElementById('credential-submit')).toHaveTextContent('Save password')
  })

  it('sends nothing when the two passwords differ, and empties both fields', async () => {
    const user = userEvent.setup()
    const w = world()
    await open(w)
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), `${PASSWORD}!`)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The two passwords differ. Nothing was sent.',
    )
    expect(field('credential-password')).toHaveValue('')
    expect(field('credential-confirm')).toHaveValue('')
    expect(w.posts('/credentials/')).toEqual([])
  })

  it('sends nothing for a password shorter than 16 characters, and empties both fields', async () => {
    const user = userEvent.setup()
    const w = world()
    await open(w)
    await user.type(field('credential-password'), 'short password')
    await user.type(field('credential-confirm'), 'short password')
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The password has fewer than 16 characters. Nothing was sent.',
    )
    expect(field('credential-password')).toHaveValue('')
    expect(field('credential-confirm')).toHaveValue('')
    expect(w.posts('/credentials/')).toEqual([])
  })

  it('empties both fields before the request is sent and never shows or keeps the password', async () => {
    const user = userEvent.setup()
    const w = world([credential()])
    const atSend: string[] = []
    w.onRequest = (sent) => {
      if (sent.method === 'POST' && sent.path.includes('/credentials/')) {
        atSend.push(field('credential-password').value, field('credential-confirm').value)
      }
    }
    const { queryClient } = await open(w)
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    const done = await screen.findByText(/^Submitted version 2 of the reader password/)
    expect(done).toHaveClass('status')
    // The Web App names what it shows itself, not a terminal (UXT-2 F2).
    expect(done.textContent).not.toMatch(/terminal/i)
    expect(done).toHaveTextContent('the state above updates by itself')
    expect(atSend).toEqual(['', ''])
    expect(w.posts('/credentials/')).toEqual([
      expect.objectContaining({
        path: `/api/v1/clusters/${CLUSTER}/credentials/reader`,
        body: { password: PASSWORD },
      }),
    ])
    expect(document.body.innerHTML).not.toContain(PASSWORD)
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(PASSWORD)
    // A staged rotation: version 1 is active, so version 2 waits for the change on the cluster.
    expect(document.getElementById('credential-state')).toHaveTextContent(
      /^Version 2 waits for the change on the cluster; version 1 stays active until then/,
    )
  })

  it('guides a rotation and shows the cluster statement with a browser-derived verifier only (UXT-2 F7)', async () => {
    const user = userEvent.setup()
    const w = world([credential()])
    await open(w)
    await waitFor(() =>
      expect(document.querySelector('[data-credential-steps]')).toHaveAttribute(
        'data-credential-steps',
        'rotate',
      ),
    )
    expect(
      screen.getByRole('heading', { name: 'Rotate the password of this role without an outage' }),
    ).toBeInTheDocument()
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    const statement = await waitFor(() => {
      const found = document.querySelector('[data-credential-statement] pre')
      if (!(found instanceof HTMLElement)) throw new Error('no statement yet')
      return found
    })
    expect(statement.textContent).toMatch(
      /^ALTER ROLE exponetdb_reader PASSWORD 'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+';$/,
    )
    expect(document.body.innerHTML).not.toContain(PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Hide statement' }))
    expect(document.querySelector('[data-credential-statement]')).toBeNull()
  })

  it('hides the statement once its version is no longer pending and says not to run it (REV-DBX P2-2)', async () => {
    const user = userEvent.setup()
    const w = world([credential()])
    const { queryClient } = await open(w)
    await waitFor(() =>
      expect(document.querySelector('[data-credential-steps]')).toHaveAttribute(
        'data-credential-steps',
        'rotate',
      ),
    )
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    // The list now holds the new version as pending with its deadline.
    w.credentials.set(CLUSTER, [
      credential(),
      credential({
        id: 'crd_01M4S9000000000000000000AJ',
        version: 2,
        state: 'pending',
        verifiedAt: null,
        waitUntil: '2026-10-14T08:06:00.000Z',
      }),
    ])
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    await waitFor(() =>
      expect(document.querySelector('[data-credential-statement] pre')).not.toBeNull(),
    )
    expect(document.querySelector('[data-statement-deadline]')).toHaveTextContent('2026-10-14')
    // A deadline ahead reads as a remainder with its version, never "dated in the future" (UXT-2 round 2 F-N2).
    const deadline = document.querySelector('[data-statement-deadline]')
    expect(deadline).toHaveTextContent(
      /^Version 2 waits for this change until (in \d+ (min|h|d)|passed .+|now) \(2026-10-14 08:06 UTC\)$/,
    )
    expect(deadline).not.toHaveTextContent('dated in the future')
    // Superseded by another hand-over: the statement goes, with a warning.
    w.credentials.set(CLUSTER, [
      credential(),
      credential({
        id: 'crd_01M4S9000000000000000000AJ',
        version: 2,
        state: 'failed',
        failureCode: 'superseded',
        verifiedAt: null,
      }),
    ])
    await queryClient.invalidateQueries()
    await waitFor(() => expect(document.querySelector('[data-credential-statement]')).toBeNull())
    expect(document.querySelector('[data-statement-gone]')).toHaveTextContent(
      /version 2 was hidden because that version is now failed. Do not run a copy/,
    )
  })

  it('sends an agent-managed cluster to the node rotation, with no hand-over form (REV-DBX P2-1)', async () => {
    const w = world([credential()])
    w.handOverMode = 'node'
    await open(w)
    await waitFor(() =>
      expect(document.querySelector('[data-credential-steps]')).toHaveAttribute(
        'data-credential-steps',
        'node',
      ),
    )
    expect(
      screen.getByText(/A new password for exponetdb_reader is set through the node/),
    ).toBeInTheDocument()
    expect(document.getElementById('credential-password')).toBeNull()
    expect(document.querySelector('[data-credential-statement]')).toBeNull()
  })

  it('lets a person hand over by hand while the node is offline, in the first-password order (REV-DBX R2-3)', async () => {
    const user = userEvent.setup()
    const w = world([credential()])
    w.handOverMode = 'node'
    await open(w)
    const offline = await waitFor(() => {
      const found = document.querySelector('[data-node-offline]')
      if (!(found instanceof HTMLElement)) throw new Error('no offline note yet')
      return found
    })
    expect(offline).toHaveTextContent(/Set the new password on the cluster first/)
    expect(offline).toHaveTextContent(/node runbook/)
    expect(document.getElementById('credential-password')).toBeNull()
    await user.click(within(offline).getByRole('button', { name: 'Hand over by hand' }))
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    await screen.findByText(/^Submitted version 2 of the reader password/)
    // Not staged on a node-managed cluster: no statement.
    expect(document.querySelector('[data-credential-statement]')).toBeNull()
  })

  it('offers no rotation while the server has not said how the cluster takes a password', async () => {
    const w = world([credential()])
    w.handOverMode = undefined
    await open(w)
    await screen.findByText(/Version 1 is active/)
    expect(document.querySelector('[data-credential-steps]')).toBeNull()
    expect(document.getElementById('credential-password')).toBeNull()
  })

  it('asks for the cluster first on a first password and shows no statement', async () => {
    const user = userEvent.setup()
    const w = world([])
    await open(w)
    expect(document.querySelector('[data-credential-steps]')).toHaveAttribute(
      'data-credential-steps',
      'first',
    )
    expect(screen.getByText(/Set the password on the cluster first/)).toBeInTheDocument()
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    await screen.findByText(/^Submitted version 2 of the reader password/)
    expect(document.querySelector('[data-credential-statement]')).toBeNull()
  })

  it('names the cluster, links its page and says observer goes first before the confirmation', async () => {
    const w = world([])
    w.clusters.set(CLUSTER, {
      id: CLUSTER,
      displayName: 'lab staging',
      state: 'pending',
    })
    await open(w, `#cluster=${CLUSTER}&role=observer`)
    expect(await screen.findByText('lab staging')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the cluster page' })).toHaveAttribute(
      'href',
      `/infrastructure/clusters/${CLUSTER}`,
    )
    expect(document.querySelector('[data-credential-order]')).toHaveTextContent(
      /hand over the observer password first/,
    )
  })

  it('after the first observer password points to the confirmation, the rotation only optional (UXT-2 round 2 F-N5)', async () => {
    const w = world([credential({ accessRole: 'observer', roleName: 'exponetdb_observer' })])
    w.clusters.set(CLUSTER, { id: CLUSTER, displayName: 'lab staging', state: 'pending' })
    await open(w, `#cluster=${CLUSTER}&role=observer`)
    await waitFor(() =>
      expect(document.querySelector('[data-credential-order]')).toHaveTextContent(
        /^The observer password is active\. Next, confirm the cluster on its page/,
      ),
    )
    expect(document.querySelector('[data-credential-order]')).not.toHaveTextContent(
      /hand over the observer password first/,
    )
    expect(
      screen.queryByRole('heading', { name: 'Rotate the password of this role without an outage' }),
    ).toBeNull()
  })

  it('asks for a fresh proof and sends the same password once more, with the fields still empty', async () => {
    const user = userEvent.setup()
    const w = world()
    w.reauthNeeded = true
    await open(w)
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    expect(field('credential-password')).toHaveValue('')
    await user.type(
      within(reauth).getByLabelText('Or enter the code from your authenticator app'),
      '123456',
    )
    await user.click(within(reauth).getByRole('button', { name: 'Confirm with code' }))
    expect(await screen.findByText(/^Submitted version 2/)).toBeInTheDocument()
    expect(w.posts('/credentials/').map((s) => s.body)).toEqual([
      { password: PASSWORD },
      { password: PASSWORD },
    ])
  })

  it('says "Canceled. Nothing was changed." when the proof is canceled', async () => {
    const user = userEvent.setup()
    const w = world()
    w.reauthNeeded = true
    await open(w)
    await user.type(field('credential-password'), PASSWORD)
    await user.type(field('credential-confirm'), PASSWORD)
    await user.click(screen.getByRole('button', { name: 'Save password' }))
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    await user.click(within(reauth).getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Canceled. Nothing was changed.')
    expect(w.posts('/credentials/')).toHaveLength(1)
  })

  it('says a failed read of the passwords is not an empty one', async () => {
    const w = new World()
    w.failures.set('GET /api/v1/clusters', {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'You may not read this cluster.',
    })
    await open(w)
    expect(
      await screen.findByText(
        'Could not read the passwords of this cluster: You may not read this cluster. (PERMISSION_DENIED) This does not mean none was handed over.',
      ),
    ).toHaveAttribute('id', 'credential-state')
  })

  it('does not call a role without a listed password new when the list is cut', async () => {
    const w = world([credential({ accessRole: 'observer' })])
    w.credentialsTruncated = true
    await open(w)
    await waitFor(() =>
      expect(document.getElementById('credential-state')).toHaveTextContent(
        'The list of passwords is longer than one read returns, so the state of this role is not known.',
      ),
    )
  })

  it('reloads the page when the fragment changes', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    await open(world())
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads the page when an in-app link changes only the fragment (no hashchange, UXT-2 F6)', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    const { router } = await open(world())
    expect(reload).not.toHaveBeenCalled()
    await (router as unknown as { navigate: (o: { href: string }) => Promise<void> }).navigate({
      href: `/credentials#cluster=${CLUSTER}&role=observer`,
    })
    await waitFor(() => expect(reload).toHaveBeenCalled())
  })

  it('reloads when an in-app link removes the fragment (REV-DBX P3-6)', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    const { router } = await open(world())
    await (router as unknown as { navigate: (o: { href: string }) => Promise<void> }).navigate({
      href: '/credentials',
    })
    await waitFor(() => expect(reload).toHaveBeenCalled())
  })

  it('never reloads when a navigation leaves the page (the approvals redirect)', async () => {
    const reload = vi.spyOn(pageReload, 'reload').mockImplementation(() => {})
    const { router } = await open(world())
    await (router as unknown as { navigate: (o: { href: string }) => Promise<void> }).navigate({
      href: '/targets',
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(reload).not.toHaveBeenCalled()
  })

  it('has no accessibility violations', async () => {
    await open(world([credential()]))
    await screen.findByText(/^Version 1 is active/)
    expect(await axeViolations(document.body)).toEqual([])
  })
})
