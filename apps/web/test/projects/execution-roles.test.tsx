import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  aliasRows,
  bindingsToSend,
  exceptionFilterOf,
  reasonProblem,
  reviewDateProblem,
  roleProblem,
  shownExceptions,
} from '../../src/features/projects/execution-roles-model.ts'
import { BIDI, iso, json, mountApp, PLAN, planBody, World } from '../fleet/support.tsx'

afterEach(cleanup)

const PROJECT = 'prj_01M4S9000000000000000000J1'
const STAGING = 'env_01M4S9000000000000000000E1'
const PRODUCTION = 'env_01M4S9000000000000000000E2'
const EXCEPTION = 'rxe_01M4S9000000000000000000X1'
const PAGE = '/p/shop/platform/execution-roles'

function exception(over: Record<string, unknown> = {}) {
  return {
    id: EXCEPTION,
    projectId: PROJECT,
    environmentId: PRODUCTION,
    role: 'service_role',
    attributes: ['bypassrls'],
    reason: `Supabase service role keeps its BYPASSRLS ${BIDI}`,
    reviewBy: '2027-06-01',
    state: 'active',
    expired: false,
    revision: 1,
    declaredBy: 'idn_01M4S9000000000000000000AD',
    declaredAt: iso(86_400_000),
    revokedBy: null,
    revokedAt: null,
    revokeReason: null,
    ...over,
  }
}

function rolesFixture() {
  return {
    projectId: PROJECT,
    defaults: { app: 'app_user', admin: 'app_admin' },
    environments: [
      {
        environmentId: STAGING,
        slug: 'staging',
        tier: 'nonprod',
        bindings: {},
        effective: { app: 'app_user', admin: 'app_admin' },
      },
      {
        environmentId: PRODUCTION,
        slug: 'production',
        tier: 'prod',
        bindings: { admin: 'prod_admin' },
        effective: { app: 'app_user', admin: 'prod_admin' },
      },
    ],
    exceptions: [
      exception(),
      exception({
        id: 'rxe_01M4S9000000000000000000X2',
        role: 'old_role',
        state: 'revoked',
        revokedAt: iso(1000),
        revokeReason: 'Not needed any more.',
      }),
    ],
  }
}

function world(roles: unknown = rolesFixture()): World {
  const w = new World()
  w.permissions = ['migrations.read', 'registry.manage']
  w.handlers.push((sent) => {
    if (sent.method === 'GET' && sent.path === `/api/v1/projects/${PROJECT}/execution-roles`) {
      return json(200, roles)
    }
    if (sent.method === 'POST' && sent.path.startsWith(`/api/v1/projects/${PROJECT}/`)) {
      return json(201, planBody())
    }
    return undefined
  })
  return w
}

describe('the execution roles model', () => {
  it('reads the filter, sorts and filters exceptions, and joins aliases', () => {
    expect(exceptionFilterOf('all')).toBe('all')
    expect(exceptionFilterOf('evil')).toBe('active')
    const roles = rolesFixture()
    expect(shownExceptions(roles.exceptions as never, 'active').map((e) => e.role)).toEqual([
      'service_role',
    ])
    expect(shownExceptions(roles.exceptions as never, 'all')).toHaveLength(2)
    expect(aliasRows(roles.defaults, roles.environments[1] as never)).toEqual([
      { alias: 'admin', projectRole: 'app_admin', bound: 'prod_admin', effective: 'prod_admin' },
      { alias: 'app', projectRole: 'app_user', bound: undefined, effective: 'app_user' },
    ])
  })

  it('checks roles, reasons and review dates like the contract', () => {
    expect(roleProblem('pg_read_all_data')).toBe('reserved')
    expect(roleProblem('exponetdb_migrator')).toBe('reserved')
    expect(roleProblem('a\u0001')).toBe('control')
    expect(roleProblem('x'.repeat(64))).toBe('tooLong')
    expect(roleProblem('app_user')).toBeUndefined()
    expect(reasonProblem('short', 20)).toBe('short')
    expect(reasonProblem('a reason with\nline breaks that is long enough', 20)).toBeUndefined()
    expect(reasonProblem('long enough reason text\u0007', 20)).toBe('control')
    expect(reviewDateProblem('', '2026-12-05')).toBeUndefined()
    expect(reviewDateProblem('2026-02-30', '2026-12-05')).toBe('invalid')
    expect(reviewDateProblem('2026-12-05', '2026-12-05')).toBe('past')
    expect(reviewDateProblem('2027-01-01', '2026-12-05')).toBeUndefined()
  })

  it('sends only the aliases bound to a role of their own', () => {
    expect(bindingsToSend({ app: 'app_user' }, { app: ' app_user ', admin: '' })).toEqual({})
    expect(bindingsToSend({ app: 'app_user' }, { app: 'other' })).toEqual({ app: 'other' })
  })
})

describe('the execution roles page', () => {
  it('shows the project map, each environment and the exceptions in force, without axe violations', async () => {
    const w = world()
    mountApp(PAGE, w)
    expect(await screen.findByRole('heading', { level: 2, name: 'Project map' })).toBeVisible()
    const production = screen.getByRole('region', { name: /^production/ })
    expect(within(production).getByText('prod_admin')).toBeVisible()
    expect(within(production).getByText('Bound here', { exact: false })).toBeVisible()
    expect(screen.getByText('service_role')).toBeVisible()
    // The revoked exception is filtered out; the reason's direction character shows by code point.
    expect(screen.queryByText('old_role')).toBeNull()
    expect(document.body.textContent).not.toContain(BIDI)
    expect(await axeViolations()).toEqual([])
  })

  it('shows revoked exceptions with show=all and links the filter in the address', async () => {
    mountApp(`${PAGE}?show=all`, world())
    expect(await screen.findByText('old_role')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Not revoked' })).toHaveAttribute('href', PAGE)
  })

  it('plans the bindings of an environment and opens the plan', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountApp(PAGE, w)
    const staging = await screen.findByRole('region', { name: /^staging/ })
    await user.click(within(staging).getByRole('button', { name: 'Change roles' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the roles of staging' })
    await user.type(within(dialog).getByLabelText('app'), 'stage_app')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    const sent = w.posts(`/environments/${STAGING}/execution-role-plans`)
    expect(sent[0]?.body).toEqual({ roles: { app: 'stage_app' } })
  })

  it('refuses a reserved role before asking the server', async () => {
    const user = userEvent.setup()
    const w = world()
    mountApp(PAGE, w)
    const staging = await screen.findByRole('region', { name: /^staging/ })
    await user.click(within(staging).getByRole('button', { name: 'Change roles' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('app'), 'pg_monitor')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(/Roles starting with pg_/)).toBeVisible()
    expect(w.posts('/execution-role-plans')).toHaveLength(0)
  })

  it('declares an exception with a reason and a review date', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountApp(PAGE, w)
    await user.click(await screen.findByRole('button', { name: 'Declare an exception' }))
    const dialog = await screen.findByRole('dialog', { name: 'Declare a BYPASSRLS exception' })
    await user.selectOptions(within(dialog).getByLabelText('Environment'), 'production')
    expect(within(dialog).getByText(/needs an approval/)).toBeVisible()
    await user.type(within(dialog).getByLabelText('Role'), 'service_role')
    await user.type(
      within(dialog).getByLabelText('Reason'),
      'The service role keeps BYPASSRLS by design.',
    )
    await user.type(within(dialog).getByLabelText('Review by (optional)'), '2099-01-31')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.posts(`/environments/${PRODUCTION}/execution-role-exceptions`)[0]?.body).toEqual({
      role: 'service_role',
      reason: 'The service role keeps BYPASSRLS by design.',
      reviewBy: '2099-01-31',
    })
  })

  it('revokes an exception through a plan', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountApp(PAGE, w)
    await user.click(await screen.findByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('dialog', { name: 'Revoke the exception' })
    await user.type(within(dialog).getByLabelText('Reason'), 'Replaced by a policy.')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
    expect(w.posts(`/execution-role-exceptions/${EXCEPTION}/revoke-plans`)[0]?.body).toEqual({
      reason: 'Replaced by a policy.',
    })
  })

  it('keeps the dialog open with the refusal details when the server refuses', async () => {
    const user = userEvent.setup()
    const w = world()
    w.handlers.unshift((sent) =>
      sent.method === 'POST'
        ? json(403, {
            code: 'SCOPE_INSUFFICIENT',
            message: 'The grant lacks a scope.',
            remediation: 'Ask an owner for registry.manage on production.',
            details: { requiredScope: 'registry.manage:prod' },
          })
        : undefined,
    )
    mountApp(PAGE, w)
    await user.click(await screen.findByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('Reason'), 'x')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Required scope')
    expect(alert).toHaveTextContent('registry.manage:prod')
    expect(alert).toHaveTextContent('Next step: Ask an owner')
  })

  it('offers no change without registry.manage and says why', async () => {
    const w = world()
    w.permissions = ['migrations.read']
    mountApp(PAGE, w)
    const button = await screen.findByRole('button', { name: 'Declare an exception' })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription('Needs the permission registry.manage.')
  })

  it('says the read failed instead of showing an empty page', async () => {
    const w = world()
    w.failures.set('execution-roles', { status: 500, code: 'INTERNAL', message: 'Down.' })
    mountApp(PAGE, w)
    expect(await screen.findByText(/Down\./)).toBeVisible()
    expect(screen.queryByText('Project map')).toBeNull()
  })

  it('shows an earlier read as stale after a refresh failed (old), keeping the roles', async () => {
    const w = world()
    const { queryClient } = mountApp(PAGE, w)
    await screen.findByRole('heading', { level: 2, name: 'Project map' })
    w.failures.set('execution-roles', { status: 500, code: 'INTERNAL', message: 'Down.' })
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['projects', PROJECT, 'execution-roles'] })
    })
    await waitFor(() => expect(document.querySelector('[data-state="stale"]')).not.toBeNull())
    expect(screen.getByRole('heading', { level: 2, name: 'Project map' })).toBeVisible()
  })

  it('says no alias, no environment and no exception only after a successful read (empty)', async () => {
    mountApp(PAGE, world({ projectId: PROJECT, defaults: {}, environments: [], exceptions: [] }))
    expect(await screen.findByText('The project defines no execution role alias.')).toBeVisible()
    expect(screen.getAllByText('The project has no environment yet.').length).toBeGreaterThan(0)
    expect(screen.getByText('No exception is declared.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Declare an exception' })).toBeDisabled()
  })

  it('says the project is beyond the projects read when that read was cut (partial)', async () => {
    const w = world()
    w.projects = []
    w.projectsMore = true
    mountApp(PAGE, w)
    expect(await screen.findByText(/is not in the projects this page reads/)).toBeVisible()
    expect(w.gets('/execution-roles')).toHaveLength(0)
  })

  it('is neither linked nor read for a person whose binding covers one environment only (REV-WEB1 P1-2)', async () => {
    const w = world()
    w.permissionScopes.set('migrations.read', [{ kind: 'environment', environmentId: STAGING }])
    mountApp('/p/shop/platform', w)
    await screen.findByRole('heading', { level: 1, name: /Platform/ })
    expect(screen.queryByRole('link', { name: 'Execution roles' })).toBeNull()
    cleanup()
    const direct = world()
    direct.permissionScopes.set('migrations.read', [
      { kind: 'environment', environmentId: STAGING },
    ])
    mountApp(PAGE, direct)
    expect(
      await screen.findByRole('heading', { name: /execution roles/i, level: 2 }),
    ).toBeInTheDocument()
    expect(document.querySelector('[data-state="not-permitted"]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(direct.gets('/execution-roles')).toHaveLength(0)
  })

  it('says not permitted, not "try again", when the server hides the read', async () => {
    const w = world()
    w.failures.set('execution-roles', { status: 404, code: 'NOT_FOUND', message: 'Not found.' })
    mountApp(PAGE, w)
    await waitFor(() =>
      expect(document.querySelector('[data-state="not-permitted"]')).not.toBeNull(),
    )
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('offers a change only in an environment registry.manage covers (REV-WEB1 P2-3)', async () => {
    const w = world()
    w.permissionScopes.set('registry.manage', [{ kind: 'environment', environmentId: STAGING }])
    mountApp(PAGE, w)
    const staging = await screen.findByRole('region', { name: /^staging/ })
    expect(within(staging).getByRole('button', { name: 'Change roles' })).toBeEnabled()
    const production = screen.getByRole('region', { name: /^production/ })
    expect(within(production).getByRole('button', { name: 'Change roles' })).toBeDisabled()
    // The production exception cannot be revoked by a staging-only binding.
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeDisabled()
  })

  it('is linked from the project home', async () => {
    mountApp('/p/shop/platform', world())
    expect(await screen.findByRole('link', { name: 'Execution roles' })).toHaveAttribute(
      'href',
      PAGE,
    )
  })
})
