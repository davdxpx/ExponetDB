import '@testing-library/jest-dom/vitest'
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  legacyFilesProblem,
  sortLegacyFiles,
} from '../../src/features/migrations/recovery-model.ts'
import {
  ledgerEntry,
  ledgerStatus,
  mountOps,
  OpsWorld,
  project,
  TARGET,
  ulid,
  withDefaults,
} from './support.tsx'

vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

configure({ asyncUtilTimeout: 5_000 })
vi.setConfig({ testTimeout: 30_000 })

afterEach(cleanup)

const enc = encodeURIComponent(TARGET)
const PLANNED = `pln_${ulid(40)}`
const STARTED = `op_${ulid(41)}`
const PERMISSIONS = [
  'migrations.read',
  'migrations.plan',
  'migrations.apply',
  'migrations.import',
  'operations.recover',
] as const

const DIGEST = `sha256:${'b'.repeat(64)}`

/** The stored bundle of ledger row `n` (`ledgerEntry(n)`), with or without a down.sql. */
function storedBundle(n: number, withDown: boolean) {
  const files: Record<string, unknown> = {
    'migration.yaml': { bytes: 1, digest: DIGEST },
    'up.sql': { bytes: 1, digest: DIGEST },
  }
  if (withDown) files['down.sql'] = { bytes: 1, digest: DIGEST }
  return {
    projectId: 'prj_00000000000000000000000001',
    migrationId: ulid(n),
    name: `add_orders_${n}`,
    checksum: `sha256:c1:${String(n).padStart(64, 'a')}`,
    transactional: true,
    dependsOn: [],
    superseded: [],
    revisions: [
      {
        revision: 1,
        bundleDigest: `sha256:c1:${String(n).padStart(64, 'a')}`,
        verifyDigest: null,
        rollbackDigest: withDown ? `sha256:c1:${'f'.repeat(64)}` : null,
        sourceDigest: DIGEST,
        files,
        source: null,
        ingestedAt: new Date().toISOString(),
      },
    ],
  }
}

function world(status: Record<string, unknown> = {}): OpsWorld {
  const w = new OpsWorld()
  project(w)
  w.sample(TARGET)
  withDefaults(w)
  w.permissions = [...PERMISSIONS]
  w.on('GET', new RegExp(`/api/v1/targets/${enc}/migrations$`), ledgerStatus(status))
  w.on(
    'POST',
    /-plans$|\/import-analyses$|\/purge$/,
    { id: PLANNED, kind: 'migration.rollback' },
    201,
  )
  w.on('POST', /\/verifications$/, { id: STARTED, state: 'queued' }, 201)
  w.on('GET', new RegExp(`/bundles/${ulid(1)}$`), storedBundle(1, true))
  w.on('GET', new RegExp(`/bundles/${ulid(2)}$`), storedBundle(2, false))
  return w
}

const page = (view = 'history') => `/t/${TARGET}/migrations?view=${view}`

async function row(n: number): Promise<HTMLElement> {
  return waitFor(() => {
    const element = document.querySelector<HTMLElement>(`[data-migration="${ulid(n)}"]`)
    if (element === null) throw new Error('no row')
    return element
  })
}

describe('legacy files of an import analysis', () => {
  it('are sorted by name and checked like the contract', () => {
    expect(
      sortLegacyFiles([
        { name: '20240102_b.sql', text: '' },
        { name: '20240101_a.sql', text: '' },
      ]).map((f) => f.name),
    ).toEqual(['20240101_a.sql', '20240102_b.sql'])
    expect(legacyFilesProblem([])).toBe('none')
    expect(legacyFilesProblem([{ name: '../x.sql', text: '' }])).toBe('name')
    expect(legacyFilesProblem([{ name: 'a.txt', text: '' }])).toBe('name')
    expect(legacyFilesProblem([{ name: 'a.sql', text: 'x'.repeat(4 * 1024 * 1024 + 1) }])).toBe(
      'tooLarge',
    )
    expect(legacyFilesProblem([{ name: 'a.sql', text: 'select 1;' }])).toBeUndefined()
  })
})

describe('recovery from the migration history', () => {
  it('plans a rollback from the row menu at once and opens the plan', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountOps(page(), w)
    await user.click(within(await row(1)).getByRole('button', { name: 'Actions for add_orders_1' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Plan rollback' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(
      w.callsTo('POST', new RegExp(`/targets/${enc}/migrations/${ulid(1)}/rollback-plans$`))[0]
        ?.body,
    ).toEqual({})
  })

  it('shows a refused rollback above the table with the reason in words, not in the row', async () => {
    const user = userEvent.setup()
    const w = world()
    w.fail('POST', /rollback-plans$/, 409, 'MIGRATION_ROLLBACK_BLOCKED', {
      migrationId: ulid(1),
      reason: 'dependents_applied',
    })
    mountOps(page(), w)
    const r = await row(1)
    await user.click(within(r).getByRole('button', { name: 'Actions for add_orders_1' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Plan rollback' }))
    const alert = await screen.findByRole('alert')
    expect(r.contains(alert)).toBe(false)
    expect(alert).toHaveTextContent('The action on add_orders_1 was refused')
    expect(alert).toHaveTextContent('MIGRATION_ROLLBACK_BLOCKED')
    expect(alert).toHaveTextContent('A later migration that depends on it is applied')
  })

  it('offers no rollback for a revision without down.sql and says why (REV-WEB1 P1-1)', async () => {
    const user = userEvent.setup()
    const w = world()
    mountOps(page(), w)
    await user.click(within(await row(2)).getByRole('button', { name: 'Actions for add_orders_2' }))
    const item = await screen.findByRole('menuitem', { name: /Plan rollback/ })
    await waitFor(() => expect(item).toHaveTextContent('has no down.sql'))
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(w.callsTo('POST', /rollback-plans$/)).toHaveLength(0)
  })

  it('starts a verification after asking and opens its operation', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountOps(page(), w)
    await user.click(within(await row(2)).getByRole('button', { name: 'Actions for add_orders_2' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Verify again' }))
    const dialog = await screen.findByRole('dialog', { name: 'Run the verification again' })
    expect(await axeViolations()).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Start verification' }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/changes/operations/${STARTED}`),
    )
    expect(w.callsTo('POST', /\/verifications$/)).toHaveLength(1)
  })

  it("returns the focus to the row's Actions button when the dialog opened from its menu closes (REV-WEB1 R2-1)", async () => {
    const user = userEvent.setup()
    mountOps(page(), world())
    const trigger = within(await row(2)).getByRole('button', { name: 'Actions for add_orders_2' })
    await user.click(trigger)
    await user.click(await screen.findByRole('menuitem', { name: 'Verify again' }))
    await screen.findByRole('dialog', { name: 'Run the verification again' })
    // The menu item that opened the dialog is gone by now.
    expect(screen.queryByRole('menuitem', { name: 'Verify again' })).toBeNull()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('offers no rollback for a reverted or imported row', async () => {
    mountOps(
      page(),
      world({
        applied: [
          ledgerEntry(1, { reverted: true }),
          ledgerEntry(2, { origin: 'legacy_import', migrationId: 'legacy:0001_init' }),
        ],
      }),
    )
    const r = await row(1)
    expect(within(r).queryByRole('button', { name: /Actions for/ })).toBeNull()
    expect(document.querySelector('[data-row-actions="legacy:0001_init"]')).toBeNull()
  })

  it('plans the resume of a stopped non-transactional bundle, with the cleanup', async () => {
    const user = userEvent.setup()
    const w = world({ incompleteNontransactional: [ulid(7)] })
    const { router } = mountOps(page(), w)
    await user.click(await screen.findByRole('button', { name: `Plan resume of ${ulid(7)}` }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan resuming the migration' })
    await user.click(within(dialog).getByRole('checkbox'))
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /resume-plans$/)[0]?.body).toEqual({ cleanup: true })
  })

  it('plans giving a stopped migration up, saying first what stays and what goes', async () => {
    const user = userEvent.setup()
    const w = world({ incompleteNontransactional: [ulid(7)] })
    const { router } = mountOps(page(), w)
    await user.click(await screen.findByRole('button', { name: `Give up ${ulid(7)}` }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan giving the migration up' })
    expect(within(dialog).getByText(/It stays not applied/)).toBeVisible()
    expect(within(dialog).getByText(/nothing is undone/)).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /resume-plans$/)[0]?.body).toEqual({ giveUp: true })
  })

  it('leaves the invalid index where it is when the person asks for that', async () => {
    const user = userEvent.setup()
    const w = world({ incompleteNontransactional: [ulid(7)] })
    const { router } = mountOps(page(), w)
    await user.click(await screen.findByRole('button', { name: `Give up ${ulid(7)}` }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan giving the migration up' })
    await user.click(within(dialog).getByRole('checkbox', { name: /Leave that index/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /resume-plans$/)[0]?.body).toEqual({ giveUp: true, cleanup: false })
  })

  it('plans a ledger reconciliation with a note when the mirror differs', async () => {
    const user = userEvent.setup()
    const w = world({ mirror: { inSync: false, checkedAt: new Date().toISOString() } })
    const { router } = mountOps(page(), w)
    await user.click(await screen.findByRole('button', { name: 'Plan ledger reconciliation' }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan a ledger reconciliation' })
    expect(within(dialog).getByText(/OD-59/)).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(within(dialog).getByText('Write a note explaining the decision.')).toBeVisible()
    await user.type(within(dialog).getByLabelText('Note'), 'Restored from backup.')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /reconcile-plans$/)[0]?.body).toEqual({
      decision: 'adopt_target',
      note: 'Restored from backup.',
    })
  })

  it('offers no reconciliation while the mirror is in sync', async () => {
    mountOps(page(), world())
    await row(1)
    expect(screen.queryByRole('button', { name: 'Plan ledger reconciliation' })).toBeNull()
  })

  it('names the missing permissions once, with no row menus, for a person who holds neither', async () => {
    const w = world({ incompleteNontransactional: [ulid(7)] })
    w.permissions = ['migrations.read']
    mountOps(page(), w)
    const resume = await screen.findByRole('button', { name: `Plan resume of ${ulid(7)}` })
    expect(resume).toBeDisabled()
    await row(1)
    expect(screen.queryAllByRole('button', { name: /Actions for/ })).toHaveLength(0)
    expect(document.querySelectorAll('[data-recovery-note]')).toHaveLength(1)
  })

  it('gives a disabled item its reason when only one permission is missing', async () => {
    const user = userEvent.setup()
    const w = world()
    w.permissions = ['migrations.read', 'migrations.apply']
    mountOps(page(), w)
    await user.click(within(await row(1)).getByRole('button', { name: 'Actions for add_orders_1' }))
    const item = await screen.findByRole('menuitem', { name: /Plan rollback/ })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveTextContent('Needs the permission migrations.plan.')
    expect(screen.getByRole('menuitem', { name: 'Verify again' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })
})

describe('the import analysis', () => {
  it('reads the chosen files, sends them sorted and opens the plan', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountOps(page('import'), w)
    await user.click(await screen.findByRole('button', { name: 'Plan an import analysis' }))
    const dialog = await screen.findByRole('dialog', { name: 'Plan a legacy import analysis' })
    await waitFor(() =>
      expect(
        within(dialog).getByRole('option', { name: 'shop/platform/development' }),
      ).toBeInTheDocument(),
    )
    await user.selectOptions(
      within(dialog).getByLabelText('Scratch target'),
      'shop/platform/development',
    )
    await user.type(within(dialog).getByLabelText('Baseline name'), 'legacy-2026')
    await user.upload(within(dialog).getByLabelText('Legacy SQL files'), [
      new File(['create table b ();'], '0002_b.sql', { type: 'application/sql' }),
      new File(['create table a ();'], '0001_a.sql', { type: 'application/sql' }),
    ])
    expect(await within(dialog).findByText('2 files, from 0001_a.sql to 0002_b.sql.')).toBeVisible()
    await user.click(within(dialog).getByLabelText('supabase'))
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /import-analyses$/)[0]?.body).toEqual({
      scratchTarget: 'shop/platform/development',
      baseline: 'legacy-2026',
      files: [
        { name: '0001_a.sql', text: 'create table a ();' },
        { name: '0002_b.sql', text: 'create table b ();' },
      ],
      ledgers: ['supabase'],
    })
  })
})

describe('the import analysis without a usable input (REV-WEB1 P2-5)', () => {
  it('is disabled with the reason when the project has no nonprod target besides this one', async () => {
    const w = world()
    w.update('shop/platform/development', { tier: 'prod' })
    mountOps(page('import'), w)
    const button = await screen.findByRole('button', { name: 'Plan an import analysis' })
    await waitFor(() => expect(button).toBeDisabled())
    expect(button).toHaveAccessibleDescription(/there is none/)
  })

  it('refuses a file that is not UTF-8 instead of replaying replaced bytes', async () => {
    const user = userEvent.setup()
    mountOps(page('import'), world())
    const button = await screen.findByRole('button', { name: 'Plan an import analysis' })
    await waitFor(() => expect(button).toBeEnabled())
    await user.click(button)
    const dialog = await screen.findByRole('dialog', { name: 'Plan a legacy import analysis' })
    await user.upload(within(dialog).getByLabelText('Legacy SQL files'), [
      new File([new Uint8Array([0x63, 0xff, 0xfe, 0x3b])], '0001_a.sql'),
    ])
    await user.type(within(dialog).getByLabelText('Baseline name'), 'legacy')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(/could not be read as UTF-8/)).toBeVisible()
  })
})

describe('purging bundle revisions', () => {
  it('plans the purge with a reason from the timeline', async () => {
    const user = userEvent.setup()
    const w = world()
    const { router } = mountOps(page('timeline'), w)
    await user.click(await screen.findByRole('button', { name: 'Purge unused revisions' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Plan purging unused bundle revisions',
    })
    await user.type(within(dialog).getByLabelText('Reason'), 'Store cleanup.')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /bundle-revisions\/purge$/)[0]?.body).toEqual({
      reason: 'Store cleanup.',
    })
  })
})

describe('revising a pending migration (UXT-1 F-10, F-13)', () => {
  const PROJECT = 'prj_00000000000000000000000001'
  const PENDING = ulid(9)
  const digest = `sha256:${'b'.repeat(64)}`
  const MANIFEST = `schema: exponetdb.migration/v1\nid: ${PENDING}\nname: add_invoices\n`
  function stored(name: string, text: string) {
    return { migrationId: PENDING, revision: 1, file: name, text, bytes: text.length, digest }
  }
  function reviseWorld(): OpsWorld {
    const w = world()
    w.on('GET', new RegExp(`/api/v1/projects/${PROJECT}/bundles/${PENDING}$`), {
      projectId: PROJECT,
      migrationId: PENDING,
      name: 'add_invoices',
      checksum: `sha256:c1:${'c'.repeat(64)}`,
      transactional: true,
      dependsOn: [],
      superseded: [],
      revisions: [
        {
          revision: 1,
          bundleDigest: `sha256:c1:${'1'.repeat(64)}`,
          verifyDigest: null,
          rollbackDigest: null,
          sourceDigest: digest,
          files: {
            'migration.yaml': { bytes: 1, digest },
            'up.sql': { bytes: 1, digest },
            'verify.sql': { bytes: 1, digest },
          },
          source: null,
          ingestedAt: new Date().toISOString(),
        },
      ],
    })
    const file = (name: string) =>
      new RegExp(`/api/v1/projects/${PROJECT}/bundles/${PENDING}/revisions/1/files/${name}$`)
    w.on('GET', file('migration.yaml'), stored('migration.yaml', MANIFEST))
    w.on('GET', file('up.sql'), stored('up.sql', 'CREATE TABLE refunds_x (id int);'))
    w.on('GET', file('verify.sql'), stored('verify.sql', 'SELECT false AS ok;'))
    w.on('POST', /\/migrations\/validate$/, {
      targetId: 'tgt_01M4V3RV9F5XM2TB8KC6QZJ0NS',
      executionRoleAliases: ['migrator'],
      lint: null,
    })
    w.on('POST', /\/migrations\/plans$/, { id: PLANNED, kind: 'migration.apply' }, 201)
    return w
  }

  /** The operation and plan that applied migration 9 (`ledgerEntry(9).operationId`). */
  function appliedBy(w: OpsWorld, roles: Record<string, string> = {}): void {
    w.on('GET', new RegExp(`/api/v1/operations/op_${PENDING}$`), {
      id: `op_${PENDING}`,
      kind: 'migration.apply',
      planId: `pln_${PENDING}`,
      state: 'verification_failed',
    })
    w.on('GET', new RegExp(`/api/v1/plans/pln_${PENDING}$`), {
      id: `pln_${PENDING}`,
      kind: 'migration.apply',
      change: {
        content: {
          projectId: PROJECT,
          migrations: [
            {
              migrationId: PENDING,
              executionRole: 'app_migrator',
              searchPath: ['app', 'public'],
              lockTimeoutMs: 5000,
              statementTimeoutMs: 600000,
            },
          ],
          expectedState: { executionRoles: { migrator: 'app_migrator', ...roles } },
        },
      },
    })
  }

  it('plans a new revision of the same migration with the edited SQL and opens the plan', async () => {
    const user = userEvent.setup()
    const w = reviseWorld()
    const { router } = mountOps(page('pending'), w)
    await user.click(await screen.findByRole('button', { name: `Revise migration ${PENDING}` }))
    const sheet = await screen.findByRole('dialog', { name: 'Revise this migration' })
    const up = await within(sheet).findByLabelText('up.sql')
    expect(up).toHaveValue('CREATE TABLE refunds_x (id int);')
    expect(
      within(sheet).getByText('Revision 1 is stored. The plan stores revision 2.'),
    ).toBeVisible()
    const plan = within(sheet).getByRole('button', { name: 'Plan revision on staging' })
    // Nothing changed yet: no revision to make.
    expect(plan).toBeDisabled()
    await user.clear(up)
    await user.type(up, 'CREATE TABLE public.refunds (id int);')
    await waitFor(() => expect(plan).toBeEnabled())
    expect(await axeViolations()).toEqual([])
    await user.click(plan)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLANNED}`))
    expect(w.callsTo('POST', /\/migrations\/plans$/)[0]?.body).toEqual({
      bundles: [
        {
          directory: `${PENDING}_add_invoices`,
          files: {
            'migration.yaml': MANIFEST,
            'up.sql': 'CREATE TABLE public.refunds (id int);',
            'verify.sql': 'SELECT false AS ok;',
          },
        },
      ],
      defaults: { role: 'migrator', searchPath: ['public'] },
    })
  })

  it('adds a down.sql in a revision and writes its rollback into the manifest (UXT-1 round 2 N-04)', async () => {
    const user = userEvent.setup()
    const w = reviseWorld()
    mountOps(page('pending'), w)
    await user.click(await screen.findByRole('button', { name: `Revise migration ${PENDING}` }))
    const sheet = await screen.findByRole('dialog', { name: 'Revise this migration' })
    const plan = within(sheet).getByRole('button', { name: 'Plan revision on staging' })
    await within(sheet).findByLabelText('up.sql')
    await user.click(within(sheet).getByLabelText('Include a rollback script (down.sql)'))
    expect(plan).toBeDisabled()
    expect(
      within(sheet).getByText(
        'The rollback needs its statements and what it does to data, or leave it out.',
      ),
    ).toBeVisible()
    fireEvent.change(within(sheet).getByLabelText('Rollback script (down.sql)'), {
      target: { value: 'DROP TABLE refunds_x;' },
    })
    await user.click(within(sheet).getByLabelText(/^Lossy: /))
    // Adding a rollback alone is a change of the bundle.
    await waitFor(() => expect(plan).toBeEnabled())
    await user.click(plan)
    await waitFor(() => expect(w.callsTo('POST', /\/migrations\/plans$/)).toHaveLength(1))
    const body = w.callsTo('POST', /\/migrations\/plans$/)[0]?.body as {
      bundles: { files: Record<string, string> }[]
    }
    const files = body.bundles[0]?.files ?? {}
    expect(files['down.sql']).toBe('DROP TABLE refunds_x;')
    expect(files['migration.yaml']).toBe(
      `${MANIFEST.replace(/\n+$/, '')}\nrollback:\n  script: down.sql\n  safety: lossy\n`,
    )
    expect(files['up.sql']).toBe('CREATE TABLE refunds_x (id int);')
  })

  it('stores a verify revision of an applied migration whose checks failed, without a plan (UXT-1 round 2 N-01)', async () => {
    const user = userEvent.setup()
    const w = reviseWorld()
    w.on(
      'GET',
      new RegExp(`/api/v1/targets/${enc}/migrations$`),
      ledgerStatus({
        applied: [
          ledgerEntry(9, {
            name: 'add_invoices',
            verification: { status: 'failed', verifiedAt: null, verifyDigest: null },
          }),
        ],
      }),
    )
    appliedBy(w)
    w.on('POST', new RegExp(`/api/v1/projects/${PROJECT}/bundles$`), {
      items: [
        {
          migrationId: PENDING,
          name: 'add_invoices',
          checksum: `sha256:c1:${'c'.repeat(64)}`,
          revision: 2,
          status: 'verify_revision',
        },
      ],
    })
    mountOps(page('history'), w)
    await user.click(
      await screen.findByRole('button', { name: `Correct the verify.sql of migration ${PENDING}` }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Correct the checks of this migration',
    })
    const up = await within(sheet).findByLabelText('up.sql')
    expect(up).toHaveAttribute('readonly')
    // No role or search path to type: they are shown as the applying plan ran them.
    const facts = await waitFor(() => {
      const found = sheet.querySelector('[data-applied-execution]')
      if (found === null) throw new Error('no applied execution')
      return found
    })
    expect(facts).toHaveTextContent('migrator')
    expect(facts).toHaveTextContent('app, public')
    expect(within(sheet).queryByLabelText(/^Execution role/)).toBeNull()
    expect(within(sheet).queryByLabelText(/^Search path/)).toBeNull()
    const store = within(sheet).getByRole('button', { name: 'Store the verify revision' })
    expect(store).toBeDisabled()
    const verify = within(sheet).getByLabelText('verify.sql')
    fireEvent.change(verify, { target: { value: 'SELECT true AS ok;' } })
    await waitFor(() => expect(store).toBeEnabled())
    await user.click(store)
    expect(await within(sheet).findByRole('status')).toHaveTextContent(
      'Stored as revision 2. Run "Verify again"',
    )
    expect(w.callsTo('POST', /\/migrations\/plans$/)).toHaveLength(0)
    expect(w.callsTo('POST', new RegExp(`/api/v1/projects/${PROJECT}/bundles$`))[0]?.body).toEqual({
      bundles: [
        {
          directory: `${PENDING}_add_invoices`,
          files: {
            'migration.yaml': MANIFEST,
            'up.sql': 'CREATE TABLE refunds_x (id int);',
            'verify.sql': 'SELECT true AS ok;',
          },
        },
      ],
      // The applied execution, read-only, from the plan that applied it (REV-WEB1 round 4).
      defaults: {
        role: 'migrator',
        searchPath: ['app', 'public'],
        lockTimeout: '5000ms',
        statementTimeout: '600000ms',
      },
    })
    expect(await axeViolations()).toEqual([])
    // The same files again: the store answers "unchanged", which never reads as stored.
    w.on('POST', new RegExp(`/api/v1/projects/${PROJECT}/bundles$`), {
      items: [
        {
          migrationId: PENDING,
          name: 'add_invoices',
          checksum: `sha256:c1:${'c'.repeat(64)}`,
          revision: 2,
          status: 'unchanged',
        },
      ],
    })
    await user.click(store)
    await waitFor(() =>
      expect(within(sheet).getByRole('status')).toHaveTextContent(
        'already holds exactly these files (revision 2): nothing new was stored',
      ),
    )
    expect(within(sheet).getByRole('status')).not.toHaveTextContent('Stored as revision')
  })

  it('stores no verify revision when the applying plan does not name the execution unambiguously', async () => {
    const user = userEvent.setup()
    const w = reviseWorld()
    w.on(
      'GET',
      new RegExp(`/api/v1/targets/${enc}/migrations$`),
      ledgerStatus({
        applied: [
          ledgerEntry(9, {
            name: 'add_invoices',
            verification: { status: 'failed', verifiedAt: null, verifyDigest: null },
          }),
        ],
      }),
    )
    // Two aliases name the applied role.
    appliedBy(w, { other: 'app_migrator' })
    mountOps(page('history'), w)
    await user.click(
      await screen.findByRole('button', { name: `Correct the verify.sql of migration ${PENDING}` }),
    )
    const sheet = await screen.findByRole('dialog', {
      name: 'Correct the checks of this migration',
    })
    fireEvent.change(await within(sheet).findByLabelText('verify.sql'), {
      target: { value: 'SELECT true AS ok;' },
    })
    expect(
      await within(sheet).findByText(/does not name its execution role alias and search path/),
    ).toBeVisible()
    expect(within(sheet).getByRole('button', { name: 'Store the verify revision' })).toBeDisabled()
  })

  it('says when the bundle store holds no revision (none) instead of an empty form', async () => {
    const user = userEvent.setup()
    const w = reviseWorld()
    w.on('GET', new RegExp(`/api/v1/projects/${PROJECT}/bundles/${PENDING}$`), {
      projectId: PROJECT,
      migrationId: PENDING,
      name: 'add_invoices',
      checksum: `sha256:c1:${'c'.repeat(64)}`,
      transactional: true,
      dependsOn: [],
      superseded: [],
      revisions: [],
    })
    mountOps(page('pending'), w)
    await user.click(await screen.findByRole('button', { name: `Revise migration ${PENDING}` }))
    const sheet = await screen.findByRole('dialog', { name: 'Revise this migration' })
    expect(
      await within(sheet).findByText('The bundle store holds no revision of this migration.'),
    ).toBeVisible()
  })

  it('says why a file read failed instead of offering an empty form', async () => {
    const user = userEvent.setup()
    const w = reviseWorld()
    w.fail('GET', /revisions\/1\/files\/up\.sql$/, 500, 'INTERNAL')
    mountOps(page('pending'), w)
    await user.click(await screen.findByRole('button', { name: `Revise migration ${PENDING}` }))
    const sheet = await screen.findByRole('dialog', { name: 'Revise this migration' })
    expect((await within(sheet).findAllByText(/INTERNAL/)).length).toBeGreaterThan(0)
    expect(within(sheet).queryByLabelText('up.sql')).toBeNull()
  })
})
