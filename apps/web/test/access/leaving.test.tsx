import '@testing-library/jest-dom/vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { accessKeys } from '../../src/features/access/keys.ts'
import { accountPage, identityItem, mountApp, serviceAccount, World } from './support.tsx'

afterEach(cleanup)

const LEAVER = 'idn_01JZ0000000000000000000071'
const NEXT = 'idn_01JZ0000000000000000000072'
const ACCOUNT_A = 'idn_01JZ0000000000000000000081'
const ACCOUNT_B = 'idn_01JZ0000000000000000000082'
const KEY_A = 'key_01JZ0000000000000000000091'
const CLIENT = 'cli_01JZ0000000000000000000093'
const KEY_B = 'key_01JZ0000000000000000000092'

function world(): World {
  const out = new World()
  out.identities = [
    identityItem({ id: LEAVER, displayName: 'Lea Ver', state: 'active' }),
    identityItem({ id: NEXT, displayName: 'Nora Next', state: 'active' }),
    identityItem({ id: ACCOUNT_A, kind: 'service', displayName: 'robot', state: 'active' }),
  ]
  const account = (id: string, displayName: string) => ({
    id,
    label: 'service #4',
    displayName,
    activeKeys: 1,
    activeGrants: 0,
    lastUsedAt: null,
  })
  const key = (id: string, label: string, of: string) => ({
    id,
    kind: 'api_key' as const,
    label,
    serviceAccountId: of,
    serviceAccountLabel: 'service #4',
    serviceAccountName: 'Deploy',
    expiresAt: '2027-01-11T09:00:00Z',
  })
  out.left.set(LEAVER, {
    serviceAccounts: [account(ACCOUNT_A, 'Deploy'), account(ACCOUNT_B, 'Reports')],
    credentials: [key(KEY_A, 'deploy-key', ACCOUNT_A), key(KEY_B, 'reports-key', ACCOUNT_B)],
  })
  return out
}

async function openDisable(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: 'Disable' }))
  return screen.findByRole('alertdialog', { name: 'Disable this person' })
}

const disables = (w: World) => w.changes.filter((c) => c.path.endsWith('/disable'))

describe('disabling a person who is responsible for service accounts', () => {
  it('asks for each account and each key, and sends the choices', async () => {
    const user = userEvent.setup()
    const w = world()
    mountApp(`/access/people/${LEAVER}`, w)
    const dialog = await openDisable(user)
    const deploy = await within(dialog).findByLabelText('Deploy')
    // Only active people can take an account over: not the leaver, not a service account.
    expect(
      within(deploy)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose…', 'End the account with its keys and grants', 'Give it to Nora Next'])
    await user.selectOptions(deploy, 'end')
    // The key of an account that ends needs no choice of its own.
    expect(within(dialog).queryByLabelText('API key deploy-key')).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    expect(await within(dialog).findByText(/Still open: 2/)).toBeInTheDocument()
    expect(disables(w)).toEqual([])

    await user.selectOptions(within(dialog).getByLabelText('Reports'), NEXT)
    await user.selectOptions(within(dialog).getByLabelText('API key reports-key'), 'keep')
    expect(await axeViolations(dialog)).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    await waitFor(() => expect(disables(w)).toHaveLength(1))
    expect(disables(w)[0]?.body).toEqual({
      serviceAccounts: [
        { serviceAccountId: ACCOUNT_A, action: 'end' },
        { serviceAccountId: ACCOUNT_B, action: 'transfer', responsibleIdentityId: NEXT },
      ],
      credentials: [{ id: KEY_B, action: 'keep' }],
    })
  })

  it('ends everything in one step, also when the list could not be read', async () => {
    const user = userEvent.setup()
    const w = world()
    w.failures.set('/responsibilities', { status: 503, code: 'CONTROL_PLANE_DEGRADED' })
    mountApp(`/access/people/${LEAVER}`, w)
    const dialog = await openDisable(user)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('could not be read')
    // Not known is not none.
    expect(dialog).toHaveTextContent('The roles this person gave to others could not be read.')
    await user.click(within(dialog).getByLabelText('Stolen account: end everything at once'))
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    await waitFor(() => expect(disables(w)).toHaveLength(1))
    expect(disables(w)[0]?.body).toEqual({ endEverything: true })
    expect(await screen.findByText(/Roles they gave to others were not taken away/)).toBeVisible()
  })

  it('says that the people to choose from could not be read, instead of offering only to end it', async () => {
    const user = userEvent.setup()
    const w = world()
    mountApp(`/access/people/${LEAVER}`, w)
    await screen.findByRole('button', { name: 'Disable' })
    w.failures.set('/identities', { status: 503, code: 'CONTROL_PLANE_DEGRADED' })
    const dialog = await openDisable(user)
    expect(
      await within(dialog).findByText(/people an account can be given to could not be read/),
    ).toBeInTheDocument()
  })

  it('names the public keys of a client', async () => {
    const user = userEvent.setup()
    const w = world()
    w.left.set(LEAVER, {
      serviceAccounts: [],
      credentials: [
        {
          id: CLIENT,
          kind: 'client_keys',
          label: null,
          serviceAccountId: ACCOUNT_B,
          serviceAccountLabel: 'service #4',
          serviceAccountName: 'Reports',
          expiresAt: null,
        },
      ],
    })
    mountApp(`/access/people/${LEAVER}`, w)
    const dialog = await openDisable(user)
    await user.selectOptions(
      await within(dialog).findByLabelText('Public keys of the client'),
      'end',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    await waitFor(() => expect(disables(w)).toHaveLength(1))
    expect(disables(w)[0]?.body).toEqual({ credentials: [{ id: CLIENT, action: 'end' }] })
  })

  it('lets the reader decide for somebody who left already', async () => {
    const user = userEvent.setup()
    const w = world()
    w.identities = w.identities.map((i) => (i.id === LEAVER ? { ...i, state: 'disabled' } : i))
    mountApp(`/access/people/${LEAVER}`, w)
    expect(await screen.findByRole('link', { name: /Deploy/ })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Decide what they left behind' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Decide what they left behind' })
    await user.click(await within(dialog).findByLabelText(/end everything at once/))
    await user.click(within(dialog).getByRole('button', { name: 'Save decisions' }))
    await waitFor(() => expect(disables(w)).toHaveLength(1))
    expect(disables(w)[0]?.body).toEqual({ endEverything: true })
  })

  it('asks nothing for a person who leaves nothing behind', async () => {
    const user = userEvent.setup()
    const w = world()
    mountApp(`/access/people/${NEXT}`, w)
    const dialog = await openDisable(user)
    await waitFor(() => expect(within(dialog).queryByRole('checkbox')).toBeNull())
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    await waitFor(() => expect(disables(w)).toHaveLength(1))
    expect(disables(w)[0]?.body).toEqual({})
  })
})

describe('the roles a person gave to others', () => {
  const role = (n: number, over: Record<string, unknown> = {}) => ({
    bindingId: `rlb_01JZ00000000000000000001${String(n).padStart(2, '0')}`,
    identityId: NEXT,
    kind: 'human' as const,
    label: 'human #7',
    displayName: `Holder ${n}`,
    roleId: 'developer' as const,
    scope: { kind: 'project' as const, projectId: 'prj_01JZ0000000000000000000011' },
    scopeName: 'shop/platform',
    createdAt: '2026-12-01T09:00:00Z',
    expiresAt: null,
    ...over,
  })

  it('are named before the person is disabled, block nothing, and are said to stay', async () => {
    const user = userEvent.setup()
    const w = world()
    const items = Array.from({ length: 7 }, (_, n) => role(n))
    w.left.set(LEAVER, { rolesGiven: { total: 120, items } })
    mountApp(`/access/people/${LEAVER}`, w)
    await screen.findByRole('region', { name: 'Roles this person gave' })
    const dialog = await openDisable(user)
    expect(dialog).toHaveTextContent('does not take away the 120 roles they gave to others')
    expect(dialog).toHaveTextContent('If the account was stolen, check what it gave')
    expect(within(dialog).getAllByText(/^Holder/)).toHaveLength(5)
    expect(dialog).toHaveTextContent('And 115 more.')
    expect(screen.getByText(/^The newest 7 of 120/)).toBeInTheDocument()
    expect(await axeViolations(dialog)).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    await waitFor(() => expect(disables(w)).toHaveLength(1))
    expect(disables(w)[0]?.body).toEqual({})
    expect(await screen.findByText(/Roles they gave to others were not taken away/)).toBeVisible()
  })

  it('stand on the page of the person, each with a way to whoever holds it', async () => {
    const w = world()
    w.left.set(LEAVER, {
      rolesGiven: {
        total: 2,
        items: [
          role(1),
          role(2, {
            identityId: ACCOUNT_A,
            kind: 'service',
            displayName: null,
            label: 'service #4',
            roleId: 'viewer',
            scope: { kind: 'global' },
            scopeName: null,
            expiresAt: '2027-02-01T09:00:00Z',
          }),
        ],
      },
    })
    mountApp(`/access/people/${LEAVER}`, w)
    const section = await screen.findByRole('region', { name: 'Roles this person gave' })
    const [first, second] = within(section).getAllByRole('listitem')
    expect(first).toHaveTextContent(/Holder 1.*Developer.*Project shop\/platform/)
    expect(within(first as HTMLElement).getByRole('link')).toHaveAttribute(
      'href',
      `/access/people/${NEXT}`,
    )
    expect(second).toHaveTextContent(/service #4.*Viewer.*Installation.*Since.*Ends/)
    expect(within(second as HTMLElement).getByRole('link')).toHaveAttribute(
      'href',
      `/access/service-accounts/${ACCOUNT_A}`,
    )
    expect(section).not.toHaveTextContent('The newest')
  })

  it('are not mentioned where there are none', async () => {
    const user = userEvent.setup()
    mountApp(`/access/people/${NEXT}`, world())
    const dialog = await openDisable(user)
    // Read, and nothing left behind.
    await waitFor(() => expect(within(dialog).queryByRole('checkbox')).toBeNull())
    expect(dialog).not.toHaveTextContent('gave to others')
    expect(screen.queryByText('Roles this person gave')).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Disable person' }))
    expect(await screen.findByText(/^Disabled\. Every session/)).not.toHaveTextContent('Roles')
  })
})

describe('a service account whose responsible person is gone', () => {
  it('says so, is listed in the access review and is given to somebody else', async () => {
    const user = userEvent.setup()
    const w = world()
    const account = serviceAccount({
      responsibleIdentityId: LEAVER,
      responsibleState: 'disabled',
      undecidedCredentialsOf: [LEAVER],
    })
    w.accounts = [account]
    mountApp('/access/review', w)
    const section = await screen.findByRole('region', {
      name: 'Service accounts somebody left behind',
    })
    expect(within(section).getByRole('link')).toHaveAttribute(
      'href',
      `/access/service-accounts/${account.id}`,
    )
    cleanup()

    mountApp(accountPage(w), w)
    expect(await screen.findByText(/This person is no longer active/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: LEAVER })).toHaveAttribute(
      'href',
      `/access/people/${LEAVER}`,
    )
    await user.click(screen.getByRole('button', { name: 'Change responsible person' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Change responsible person' })
    await user.click(within(dialog).getByRole('button', { name: 'Change person' }))
    expect(await within(dialog).findByText('Choose the new responsible person.')).toBeVisible()
    await within(dialog).findByRole('option', { name: 'Nora Next' })
    await user.selectOptions(within(dialog).getByLabelText('Responsible person'), NEXT)
    await user.click(within(dialog).getByRole('button', { name: 'Change person' }))
    await waitFor(() =>
      expect(screen.queryByText(/This person is no longer active/)).not.toBeInTheDocument(),
    )
    expect(w.changes.at(-1)).toMatchObject({
      path: `/api/v1/service-accounts/${account.id}/responsible`,
      body: { responsibleIdentityId: NEXT },
    })
  })

  it('says that a later read failed, also after a read that found nobody', async () => {
    const w = world()
    const name = 'Service accounts somebody left behind'
    const { queryClient } = mountApp('/access/review', w)
    const again = () => queryClient.refetchQueries({ queryKey: accessKeys.serviceAccounts })
    const list = 'GET /api/v1/service-accounts'
    const down = { status: 503, code: 'CONTROL_PLANE_DEGRADED' } as const
    await waitFor(() =>
      expect(w.requests.some((q) => q.path.startsWith('/api/v1/service-accounts'))).toBe(true),
    )
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    expect(screen.queryByRole('region', { name })).toBeNull()
    w.failures.set(list, down)
    await again()
    expect(within(await screen.findByRole('region', { name })).getByRole('alert')).toBeVisible()

    // What was read before stays under the sentence.
    w.failures.delete(list)
    w.accounts = [serviceAccount({ responsibleIdentityId: LEAVER, responsibleState: 'disabled' })]
    await again()
    const read = await screen.findByRole('region', { name })
    expect(await within(read).findByRole('link')).toBeVisible()
    expect(within(read).queryByRole('alert')).toBeNull()
    w.failures.set(list, down)
    await again()
    const section = await screen.findByRole('region', { name })
    expect(await within(section).findByRole('alert')).toBeVisible()
    expect(within(section).getByRole('link')).toBeVisible()
  })
})
