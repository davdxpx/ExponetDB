import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { dataReadOf } from '../../src/features/configuration/data-read.ts'
import {
  BIDI,
  HOSTILE,
  mountOps,
  nth,
  OpsWorld,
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

const PAGE = `/t/${TARGET}/configuration`
const POLICY = /\/api\/v1\/policy-settings$/
const CLUSTER = `cls_${ulid(1)}`
const CREDENTIALS = new RegExp(`/api/v1/clusters/${CLUSTER}/credentials$`)

const TARGET_ID = 'tgt_00000000000000000000000002'

function setting(scopeKind: string, scopeId: string, revision: number, params: unknown) {
  return {
    scopeKind,
    scopeId,
    revision,
    params,
    createdAt: new Date().toISOString(),
    operationId: null,
  }
}

function policy(settings: unknown[] = []) {
  return {
    rules: [
      {
        id: 'data.read',
        version: 1,
        description: 'Who may read rows.',
        appliesTo: ['query.run'],
        severity: 'deny',
        defaults: { mode: 'by_tier', sensitiveColumns: [] },
        settings,
      },
    ],
  }
}

function world(): OpsWorld {
  const w = new OpsWorld()
  project(w)
  w.sample(TARGET)
  withDefaults(w)
  w.on('GET', POLICY, policy())
  w.update(TARGET, {
    placement: {
      clusterId: CLUSTER,
      clusterName: 'main',
      generation: 1,
      managementMode: 'external',
      postgresVersion: '17.2',
      serverName: null,
      since: new Date().toISOString(),
    },
  })
  w.on('GET', CREDENTIALS, {
    items: [
      {
        id: 'crd_1',
        clusterId: CLUSTER,
        roleName: 'exdb_reader',
        accessRole: 'reader',
        state: 'active',
        failureCode: null,
        verifiedAt: new Date().toISOString(),
        version: 1,
        submittedAt: new Date().toISOString(),
        submittedBy: 'x',
        stateChangedAt: new Date().toISOString(),
      },
    ],
    truncated: false,
  })
  return w
}

async function section(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { level: 2, name })
  const root = heading.closest('[data-slot="page-section"]')
  if (!(root instanceof HTMLElement)) throw new Error(`no section ${name}`)
  return root
}

describe('the data-read policy model', () => {
  const ids = {
    target: TARGET_ID,
    environment: 'env_1',
    project: 'prj_1',
    product: 'prd_1',
  }

  it('takes the most specific setting, the newest revision, else the default', () => {
    expect(dataReadOf(policy() as never, ids)).toMatchObject({ from: 'default', mode: 'by_tier' })
    const settings = policy([
      setting('installation', 'ins_1', 5, { mode: 'enabled', sensitiveColumns: [] }),
      setting('project', 'prj_1', 1, { mode: 'humans_only', sensitiveColumns: ['a.b.*'] }),
      setting('project', 'prj_1', 2, { mode: 'disabled', sensitiveColumns: [] }),
      setting('project', 'prj_other', 9, { mode: 'enabled', sensitiveColumns: [] }),
    ])
    expect(dataReadOf(settings as never, ids)).toMatchObject({
      from: 'project',
      revision: 2,
      mode: 'disabled',
    })
    const targeted = policy([
      ...nth(settings.rules, 0).settings,
      setting('target', TARGET_ID, 1, { mode: 'humans_only', sensitiveColumns: ['x.y.z'] }),
    ])
    expect(dataReadOf(targeted as never, ids)).toMatchObject({
      from: 'target',
      mode: 'humans_only',
      sensitiveColumns: ['x.y.z'],
    })
  })

  it('takes each parameter from the narrowest setting that names it, as the server does', () => {
    const installation = setting('installation', 'installation', 3, {
      mode: 'disabled',
      sensitiveColumns: ['public.c.secret'],
    })
    // A target that names only its mode keeps the masked columns of the installation.
    const mode = policy([installation, setting('target', TARGET_ID, 1, { mode: 'humans_only' })])
    expect(dataReadOf(mode as never, ids)).toEqual({
      from: 'target',
      revision: 1,
      mode: 'humans_only',
      sensitiveColumns: ['public.c.secret'],
    })
    // One that names only its masked columns keeps the mode: reads stay disabled.
    const columns = policy([
      installation,
      setting('target', TARGET_ID, 1, { sensitiveColumns: ['public.c.other'] }),
    ])
    expect(dataReadOf(columns as never, ids)).toEqual({
      from: 'installation',
      revision: 3,
      mode: 'disabled',
      sensitiveColumns: ['public.c.other'],
    })
  })

  it('reads a setting that does not parse as unreadable, never as a mode', () => {
    expect(
      dataReadOf(policy([setting('target', TARGET_ID, 1, { mode: 'everyone' })]) as never, ids),
    ).toMatchObject({ mode: 'unreadable' })
    expect(dataReadOf({ rules: [] } as never, ids)).toBeUndefined()
  })
})

describe('the configuration page', () => {
  it('shows the target facts, the data-read default, the cluster roles and the PostgreSQL named state', async () => {
    mountOps(PAGE, world())
    const target = await section('Target')
    expect(within(target).getByText('shop/platform/staging')).toBeInTheDocument()
    // The tier is the class, never the environment's name (UXT-2 F11).
    const tier = within(target).getByText('Tier').closest('div') as HTMLElement
    expect(tier).toHaveTextContent('Non-production')
    expect(tier).not.toHaveTextContent('staging')
    expect(within(target).getByRole('link', { name: 'Open the cluster' })).toHaveAttribute(
      'href',
      `/infrastructure/clusters/${CLUSTER}`,
    )
    const dataRead = await section('Data-read policy')
    expect(await within(dataRead).findByText(/By tier: people read every tier/)).toBeInTheDocument()
    expect(within(dataRead).getByText(/rule default/)).toBeInTheDocument()
    expect(within(dataRead).getByRole('link', { name: 'Open policies' })).toHaveAttribute(
      'href',
      '/settings/policies',
    )
    const roles = await section("ExponetDB's credentials on this cluster")
    const table = await within(roles).findByRole('list', {
      name: 'Roles of the cluster of this target',
    })
    expect(within(table).getByText('exdb_reader')).toBeInTheDocument()
    const postgres = await section('PostgreSQL settings')
    expect(
      await within(postgres).findByRole('list', { name: 'PostgreSQL settings of this database' }),
    ).toBeInTheDocument()
  })

  it('shows the live settings with their source and time, withholds secrets and filters (UXT-2 F9)', async () => {
    const user = userEvent.setup()
    mountOps(PAGE, world())
    const postgres = await section('PostgreSQL settings')
    await within(postgres).findByRole('list', { name: 'PostgreSQL settings of this database' })
    // Changed from the default only, by default: work_mem, shared_buffers, primary_conninfo.
    expect(postgres.querySelector('[data-setting="work_mem"]')).toHaveTextContent('8 MB (8192 kB)')
    // Units are readable, with the raw value beside them (UXT-2 round 2 F-N9).
    expect(postgres.querySelector('[data-setting="shared_buffers"]')).toHaveTextContent(
      '128 MB (16384 × 8kB)',
    )
    expect(postgres.querySelector('[data-setting="unix_socket_group"]')).toHaveTextContent('Empty')
    // The read session's own settings are no rows: they are named together, once.
    expect(postgres.querySelector('[data-setting="lock_timeout"]')).toBeNull()
    expect(within(postgres).getAllByText(/^Not visible/)).toHaveLength(1)
    expect(postgres.querySelector('[data-setting="max_connections"]')).toBeNull()
    expect(
      postgres.querySelector('[data-setting="shared_buffers"] [data-pending-restart]'),
    ).not.toBeNull()
    expect(postgres.querySelector('[data-setting="shared_buffers"]')).toHaveTextContent(
      'After a restart',
    )
    expect(
      postgres.querySelector('[data-setting="primary_conninfo"] [data-withheld]'),
    ).not.toBeNull()
    expect(within(postgres).getByText(/Live/)).toBeInTheDocument()
    // A change that waits is in the changed view, though its source is still the default.
    expect(postgres.querySelector('[data-setting="wal_level"]')).not.toBeNull()
    // Kept in the changed view, with its note (REV-DBX P3-3).
    const hidden = () => postgres.querySelector('[data-read-session]')
    expect(hidden()).toHaveTextContent('lock_timeout')
    expect(hidden()).toHaveTextContent('search_path')
    expect(postgres.querySelector('[data-waiting-restart]')).toHaveTextContent(
      'Changed, waiting for a restart:shared_buffers',
    )
    await user.click(within(postgres).getByLabelText('Only settings that differ from the default'))
    expect(postgres.querySelector('[data-setting="max_connections"]')).not.toBeNull()
    // A setting the read's own session set is never shown with a value as the cluster's.
    expect(hidden()).toHaveTextContent("ExponetDB's read session sets its own value")
    const filter = within(postgres).getByLabelText('Filter by name or category')
    await user.type(filter, 'work')
    expect(postgres.querySelector('[data-setting="max_connections"]')).toBeNull()
    expect(postgres.querySelector('[data-setting="work_mem"]')).not.toBeNull()
    // A setting that waits for a restart is said whatever the filter shows.
    await user.type(filter, 'x')
    expect(within(postgres).getByText('No match in this read.')).toBeInTheDocument()
    expect(postgres.querySelector('[data-waiting-restart]')).not.toBeNull()
  })

  it('shows the roles of the cluster with attributes and memberships, pg_ roles on request', async () => {
    const user = userEvent.setup()
    mountOps(PAGE, world())
    const roles = await section('Roles of the cluster')
    await within(roles).findByRole('list', { name: 'Roles of the cluster of this database' })
    expect(roles.querySelector('[data-pg-role="postgres"]')).toHaveTextContent(
      'SUPERUSER LOGIN CREATEROLE REPLICATION',
    )
    expect(roles.querySelector('[data-pg-role="exponetdb_observer"]')).toHaveTextContent(
      'pg_monitor',
    )
    expect(roles.querySelector('[data-pg-role="exponetdb_observer"]')).toHaveTextContent(
      'At most 5 connections',
    )
    expect(roles.querySelector('[data-pg-role="pg_monitor"]')).toBeNull()
    await user.click(within(roles).getByLabelText("Show PostgreSQL's own roles (pg_…)"))
    expect(roles.querySelector('[data-pg-role="pg_monitor"]')).not.toBeNull()
  })

  it('shows a failed settings read as failed, never as "no settings"', async () => {
    const w = world()
    w.fail('GET', /\/settings$/, 503, 'TARGET_UNAVAILABLE')
    mountOps(PAGE, w)
    const postgres = await section('PostgreSQL settings')
    expect(await within(postgres).findByText(/Could not read/)).toBeInTheDocument()
    expect(within(postgres).queryByRole('list')).toBeNull()
  })

  it('shows the setting configured for the target', async () => {
    const w = world()
    w.on(
      'GET',
      POLICY,
      policy([
        setting('target', TARGET_ID, 3, {
          mode: 'humans_only',
          sensitiveColumns: ['public.users.email'],
        }),
      ]),
    )
    mountOps(PAGE, w)
    const dataRead = await section('Data-read policy')
    expect(
      await within(dataRead).findByText(/People only: agents read no rows/),
    ).toBeInTheDocument()
    expect(within(dataRead).getByText('This target, revision 3')).toBeInTheDocument()
    expect(within(dataRead).getByText('public.users.email')).toBeInTheDocument()
  })

  it('names the missing permission for the policy and never invents a mode', async () => {
    const w = world()
    w.fail('GET', POLICY, 403, 'PERMISSION_DENIED')
    mountOps(PAGE, w)
    const dataRead = await section('Data-read policy')
    expect(await within(dataRead).findByText('access.read')).toBeInTheDocument()
    expect(within(dataRead).queryByText(/By tier/)).toBeNull()
  })

  it('shows failed reads as failed', async () => {
    const w = world()
    w.fail('GET', POLICY, 500, 'INTERNAL_ERROR')
    w.fail('GET', CREDENTIALS, 500, 'INTERNAL_ERROR')
    mountOps(PAGE, w)
    expect(await screen.findByText(/Could not read data-read policy/)).toBeInTheDocument()
    expect(await screen.findByText(/Could not read cluster roles/)).toBeInTheDocument()
    expect(screen.queryByText(/found no cluster roles/)).toBeNull()
  })

  it('says a target without a cluster has no cluster roles, and asks nothing about one', async () => {
    const w = world()
    w.update(TARGET, { placement: null })
    mountOps(PAGE, w)
    expect(
      await screen.findByText(
        'This target is not placed on a cluster, so it has no cluster roles.',
      ),
    ).toBeInTheDocument()
    expect(w.callsTo('GET', /credentials/)).toHaveLength(0)
  })

  it('renders hostile cluster and role names as marked text', async () => {
    const w = world()
    w.update(TARGET, {
      placement: {
        clusterId: CLUSTER,
        clusterName: HOSTILE,
        generation: 1,
        managementMode: 'external',
        postgresVersion: null,
        serverName: null,
        since: new Date().toISOString(),
      },
    })
    w.on('GET', CREDENTIALS, {
      items: [
        {
          id: 'crd_1',
          clusterId: CLUSTER,
          roleName: `r${BIDI}`,
          accessRole: 'reader',
          state: 'active',
          failureCode: null,
          verifiedAt: null,
          version: 1,
          submittedAt: new Date().toISOString(),
          submittedBy: 'x',
          stateChangedAt: new Date().toISOString(),
        },
      ],
      truncated: false,
    })
    mountOps(PAGE, w)
    const roles = await section("ExponetDB's credentials on this cluster")
    await within(roles).findByRole('list', { name: 'Roles of the cluster of this target' })
    const page = document.body
    expect(page.querySelector('script')).toBeNull()
    expect(page.textContent).toContain('⟨U+202E⟩')
    expect(page.textContent).not.toContain(BIDI)
    expect(within(roles).getByText('Not verified')).toBeInTheDocument()
  })

  it('shows an old read of the policy and of the roles as stale, with their age and a refresh', async () => {
    const w = world()
    const { queryClient } = mountOps(PAGE, w)
    const roles = await section("ExponetDB's credentials on this cluster")
    await within(roles).findByRole('list', { name: 'Roles of the cluster of this target' })
    w.fail('GET', POLICY, 400, 'VALIDATION_FAILED')
    w.fail('GET', CREDENTIALS, 400, 'VALIDATION_FAILED')
    await act(async () => {
      await queryClient.refetchQueries()
    })
    await waitFor(() =>
      expect(screen.getAllByText(/Showing an earlier read of/i).length).toBeGreaterThanOrEqual(2),
    )
    expect(document.querySelector('[data-state="stale"]')?.textContent).toMatch(/Observed/)
    expect(screen.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThanOrEqual(2)
    expect(
      within(await section("ExponetDB's credentials on this cluster")).getByRole('list', {
        name: 'Roles of the cluster of this target',
      }),
    ).toBeVisible()
  })

  it('names what is missing when the roles are cut off, and is empty only after a successful read', async () => {
    const cut = world()
    cut.on('GET', CREDENTIALS, { items: [], truncated: true })
    mountOps(PAGE, cut)
    const roles = await section("ExponetDB's credentials on this cluster")
    expect(await within(roles).findByText('More roles exist than this list shows.')).toBeVisible()
    cleanup()

    const empty = world()
    empty.on('GET', CREDENTIALS, { items: [], truncated: false })
    mountOps(PAGE, empty)
    const none = await section("ExponetDB's credentials on this cluster")
    expect(await within(none).findByText(/found no cluster roles/i)).toBeVisible()
    expect(within(none).queryByText(/Could not read/)).toBeNull()
  })

  it('says Production by the title of a production target', async () => {
    const w = new OpsWorld()
    project(w)
    w.sample(PROD_TARGET)
    withDefaults(w, PROD_TARGET)
    w.on('GET', POLICY, policy())
    mountOps(`/t/${PROD_TARGET}/configuration`, w)
    await section('Target')
    await waitFor(() =>
      expect(document.querySelector('[data-slot="page-header-production-cue"]')).not.toBeNull(),
    )
    expect(screen.getAllByText('Production').length).toBeGreaterThan(0)
  })

  it('has no accessibility violations', async () => {
    mountOps(PAGE, world())
    await screen.findByRole('list', { name: 'Roles of the cluster of this target' })
    await screen.findByText(/By tier: people read every tier/)
    expect(await axeViolations(document.body)).toEqual([])
  })
})
