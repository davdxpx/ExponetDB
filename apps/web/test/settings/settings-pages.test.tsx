import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { breakGlassList, dataReadRule, environment } from '../admin/fixtures.ts'
import {
  deferred,
  expectInert,
  HOSTILE,
  mountApp,
  PLAN,
  plan,
  problem,
  T0,
  TARGET,
  World,
} from '../admin/support.tsx'

afterEach(cleanup)

const PRODUCT = 'prd_01JZ0000000000000000000001'

function settingsWorld(): World {
  const world = new World()
  world.on('GET', '/api/v1/break-glass-grants', breakGlassList([]))
  world.on('GET', '/api/v1/products', {
    items: [{ id: PRODUCT, slug: 'shop', displayName: 'Shop' }],
    nextCursor: null,
  })
  world.on('GET', `/api/v1/products/${PRODUCT}/environments`, {
    items: [
      environment({
        id: 'env_01JZ0000000000000000000003',
        slug: 'production',
        displayName: 'Production',
        tier: 'prod',
        rank: 20,
        evidenceFrom: 'staging',
      }),
      environment({ evidenceFrom: 'development' }),
      environment({
        id: 'env_01JZ0000000000000000000002',
        slug: 'development',
        displayName: 'Development',
        rank: 0,
      }),
    ],
    nextCursor: null,
  })
  world.on('GET', '/api/v1/policy-settings', {
    rules: [
      dataReadRule({
        settings: [
          {
            createdAt: T0,
            operationId: null,
            params: { mode: 'humans_only' },
            revision: 1,
            scopeId: 'installation',
            scopeKind: 'installation',
          },
          {
            createdAt: T0,
            operationId: null,
            params: { mode: 'disabled' },
            revision: 1,
            scopeId: TARGET,
            scopeKind: 'target',
          },
        ],
      }),
      {
        appliesTo: ['plan.apply'],
        defaults: { allowed: false },
        description: HOSTILE,
        id: 'approval.self-approval',
        settings: [],
        severity: 'require',
        version: 1,
      },
    ],
  })
  world.on('GET', '/api/v1/targets', {
    items: [{ id: TARGET, path: 'shop/app/production', tier: 'prod' }],
    nextCursor: null,
  })
  world.on('GET', '/api/v1/installation', {
    contracts: {
      mcpCatalog: 'exponetdb.mcp/v1',
      migrationManifest: 'exponetdb.migration/v1',
      nodeProtocol: 'exponetdb.node/v1',
      projectConfig: 'exponetdb.project/v1',
      restApi: 'v1',
    },
    features: ['registry', 'approvals'],
    installationId: 'ins_01JZ0000000000000000000001',
    version: '0.8.0',
  })
  world.on('GET', '/api/v1/installation/health', {
    components: [
      {
        component: 'control_store',
        observedAt: new Date().toISOString(),
        source: 'live',
        state: 'operational',
      },
      {
        component: 'workers',
        observedAt: new Date().toISOString(),
        source: 'live',
        state: 'degraded',
        reasons: ['heartbeat_late'],
      },
    ],
    observedAt: new Date().toISOString(),
    state: 'degraded',
    unobserved: [{ component: 'gateway', reason: 'not_applicable' }],
  })
  return world
}

describe('the products and environments pages', () => {
  it('lists products, and "New product" opens a sheet whose plan review page opens', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on('POST', '/api/v1/products', (request) => {
      expect(request.body).toEqual({ slug: 'acme', displayName: 'Acme' })
      return { status: 201, json: plan() }
    })
    const { container, router } = mountApp('/settings/products', world)
    await waitFor(() =>
      expect(document.querySelector(`[data-product="${PRODUCT}"]`)).not.toBeNull(),
    )
    expect(await axeViolations(container)).toEqual([])
    // No always-visible form below the list: the header's primary action opens the sheet.
    expect(document.getElementById('product-create')).toBeNull()
    const opener = screen.getByRole('button', { name: 'New product' })
    await user.click(opener)
    const sheet = await screen.findByRole('dialog', { name: 'New product' })
    expect(await axeViolations(sheet)).toEqual([])
    const form = document.getElementById('product-create') as HTMLElement
    expect(within(form).getByText(/This creates a plan/)).toBeInTheDocument()
    fireEvent.change(within(form).getByLabelText('Slug'), { target: { value: 'Not A Slug' } })
    fireEvent.change(within(form).getByLabelText('Display name'), { target: { value: 'Acme' } })
    await user.click(within(form).getByRole('button', { name: 'Create plan to add product' }))
    expect(await within(form).findByText(/Use lower-case letters/)).toBeInTheDocument()
    expect(world.changes).toEqual([])
    fireEvent.change(within(form).getByLabelText('Slug'), { target: { value: 'acme' } })
    await user.click(within(form).getByRole('button', { name: 'Create plan to add product' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it('shows a refused product plan inside the sheet, and Cancel on an untouched sheet closes it', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on('POST', '/api/v1/products', problem(409, 'REGISTRY_CONFLICT', 'The slug is taken.'))
    mountApp('/settings/products', world)
    const opener = await screen.findByRole('button', { name: 'New product' })
    // By keyboard: in jsdom the section menu's resize handle takes focus on any pointer press.
    opener.focus()
    await user.keyboard('{Enter}')
    let form = document.getElementById('product-create') as HTMLElement
    await user.click(within(form).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(opener).toHaveFocus())
    await user.keyboard('{Enter}')
    form = document.getElementById('product-create') as HTMLElement
    fireEvent.change(within(form).getByLabelText('Slug'), { target: { value: 'shop' } })
    fireEvent.change(within(form).getByLabelText('Display name'), { target: { value: 'Shop' } })
    await user.click(within(form).getByRole('button', { name: 'Create plan to add product' }))
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      'The slug is taken. (REGISTRY_CONFLICT)',
    )
  })

  it('offers "New product" in the empty list, and none without registry.manage', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on('GET', '/api/v1/products', { items: [], nextCursor: null })
    mountApp('/settings/products', world)
    const empty = (await screen.findByText('No products yet')).closest('div') as HTMLElement
    expect(screen.getAllByRole('button', { name: 'New product' })).toHaveLength(2)
    await user.click(screen.getAllByRole('button', { name: 'New product' })[1] as HTMLElement)
    expect(await screen.findByRole('dialog', { name: 'New product' })).toBeInTheDocument()
    expect(empty).toBeInTheDocument()
  })

  it('shows loading, a failed read and partial products truthfully', async () => {
    const world = settingsWorld()
    const hold = deferred()
    world.on('GET', '/api/v1/products', async () => {
      await hold.promise
      return problem(503, 'CONTROL_PLANE_DEGRADED', 'Down.')
    })
    mountApp('/settings/products', world)
    expect(await screen.findByText('Loading product list')).toBeInTheDocument()
    hold.resolve()
    expect(
      await screen.findByText('Could not read product list', {}, { timeout: 10_000 }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No products yet')).toBeNull()
    cleanup()

    const partial = settingsWorld()
    partial.on('GET', '/api/v1/products', (request) => ({
      json:
        request.search.get('cursor') === 'more'
          ? {
              items: [{ id: `${PRODUCT.slice(0, -1)}2`, slug: 'blog', displayName: 'Blog' }],
              nextCursor: null,
            }
          : { items: [{ id: PRODUCT, slug: 'shop', displayName: 'Shop' }], nextCursor: 'more' },
    }))
    mountApp('/settings/products', partial)
    expect(await screen.findByText('Showing part of product list')).toBeInTheDocument()
    // One paging component: "Load more" reads the next page and the notice goes away.
    await userEvent.setup().click(screen.getByRole('button', { name: 'Load more products' }))
    expect(await screen.findByText('Blog')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Showing part of product list')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Load more products' })).toBeNull()
  })

  it('shows tiers from the contract with the production chip, the evidence chain, and plans a change', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on(
      'POST',
      `/api/v1/products/${PRODUCT}/environments/env_01JZ0000000000000000000001/change-plans`,
      (request) => {
        expect(request.body).toEqual({ tier: 'prod' })
        return { status: 201, json: plan() }
      },
    )
    const { container, router } = mountApp('/settings/environments', world)
    const staging = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(
        'li[data-environment="env_01JZ0000000000000000000001"]',
      )
      if (found === null) throw new Error('no staging')
      return found
    })
    const production = document.querySelector(
      'li[data-environment="env_01JZ0000000000000000000003"]',
    )
    expect(production).toHaveAttribute('data-tier', 'prod')
    expect(production?.textContent).toContain('Production')
    expect(production?.textContent).toContain('Needs verified evidence from staging')
    expect(screen.getByText('development → staging → production')).toBeInTheDocument()
    expect(await axeViolations(container)).toEqual([])

    // No always-visible "add" form under each product: the header and the rows open the sheet.
    expect(document.getElementById('environment-create')).toBeNull()
    await user.click(within(staging).getByRole('button', { name: 'Edit environment staging' }))
    const form = await screen.findByRole('form', { name: 'Change environment staging' })
    expect(screen.getByRole('dialog', { name: 'Edit environment staging' })).toBeInTheDocument()
    expect(await axeViolations(document.body)).toEqual([])
    await user.click(
      within(form).getByRole('button', { name: 'Create plan to change environment' }),
    )
    expect(
      await within(form).findByText('Nothing was changed. Change a field first.'),
    ).toBeInTheDocument()
    await user.selectOptions(within(form).getByLabelText('Tier'), 'prod')
    expect(
      within(form).getByText(/Production: changes here need verified evidence/),
    ).toBeInTheDocument()
    await user.click(
      within(form).getByRole('button', { name: 'Create plan to change environment' }),
    )
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })
})

describe('a new environment', () => {
  it("is chosen for a product in the sheet, offers that product's environments as evidence, and is a plan", async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on('POST', `/api/v1/products/${PRODUCT}/environments`, (request) => {
      expect(request.body).toEqual({
        slug: 'qa',
        displayName: 'QA',
        tier: 'nonprod',
        evidenceFrom: 'development',
      })
      return { status: 201, json: plan() }
    })
    const { router } = mountApp('/settings/environments', world)
    await user.click(await screen.findByRole('button', { name: 'New environment' }))
    const form = await waitFor(() => {
      const found = document.getElementById('environment-create')
      if (found === null) throw new Error('no sheet')
      return found
    })
    await user.click(within(form).getByRole('button', { name: 'Create plan to add environment' }))
    expect(await within(form).findByText('Choose a product.')).toBeInTheDocument()
    expect(world.changes).toEqual([])
    await user.selectOptions(await within(form).findByLabelText('Product'), PRODUCT)
    await within(form).findByRole('option', { name: 'development' })
    fireEvent.change(within(form).getByLabelText('Slug'), { target: { value: 'qa' } })
    fireEvent.change(within(form).getByLabelText('Display name'), { target: { value: 'QA' } })
    await user.selectOptions(within(form).getByLabelText('Evidence from'), 'development')
    await user.click(within(form).getByRole('button', { name: 'Create plan to add environment' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it('is offered in the empty list of a product, with that product chosen', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on('GET', `/api/v1/products/${PRODUCT}/environments`, { items: [], nextCursor: null })
    mountApp('/settings/environments', world)
    expect(await screen.findByText('No environments yet')).toBeInTheDocument()
    const actions = screen.getAllByRole('button', { name: 'New environment' })
    expect(actions).toHaveLength(2)
    await user.click(actions[1] as HTMLElement)
    const form = await waitFor(() => {
      const found = document.getElementById('environment-create')
      if (found === null) throw new Error('no sheet')
      return found
    })
    expect(await within(form).findByLabelText('Product')).toHaveValue(PRODUCT)
  })
})

describe('the policies page', () => {
  it('gives every button of the page a name (UXT-2 round 2 F14)', async () => {
    mountApp('/settings/policies', settingsWorld())
    await waitFor(() => {
      if (document.getElementById('policy-rules') === null) throw new Error('no rules')
    })
    const unnamed = screen
      .queryAllByRole('button', { name: '' })
      .map((button) => button.outerHTML.slice(0, 200))
    expect(unnamed).toEqual([])
  })

  it('shows who reads rows on each tier and the targets with their own setting', async () => {
    const world = settingsWorld()
    const { container } = mountApp('/settings/policies', world)
    const section = await waitFor(() => {
      const found = document.getElementById('data-read-policy')
      if (found === null) throw new Error('no data read section')
      return found
    })
    expect(section.textContent).toContain('At the installation: People only.')
    const tiers = document.getElementById('data-read-tiers')
    expect(tiers?.querySelector('[data-tier="prod"]')?.textContent).toContain('People only')
    expect(tiers?.querySelector('[data-tier="nonprod"]')?.textContent).toContain('People only')
    expect(section.textContent).toContain(TARGET)
    expect(section.textContent).toContain('Nobody')
    // Rule text from the server is shown as text.
    expect(document.querySelector('li[data-rule="approval.self-approval"]')?.textContent).toContain(
      '<script>',
    )
    expectInert(container)
    expect(await axeViolations(container)).toEqual([])
  })

  it.each([
    [{ mode: 'disabled' }, null],
    [{ sensitiveColumns: [] }, 'None. Values show to whoever may read rows.'],
    [{ sensitiveColumns: ['public.users.email'] }, 'public.users.email'],
  ])(
    'shows the masked columns a target sets itself, and only those (%j)',
    async (params, shown) => {
      const world = settingsWorld()
      world.on('GET', '/api/v1/policy-settings', {
        rules: [
          dataReadRule({
            settings: [
              {
                createdAt: T0,
                operationId: null,
                params,
                revision: 1,
                scopeId: TARGET,
                scopeKind: 'target',
              },
            ],
          }),
        ],
      })
      mountApp('/settings/policies', world)
      const row = await waitFor(() => {
        const found = [...document.querySelectorAll('#data-read-policy li')].find((li) =>
          li.textContent?.includes(TARGET),
        )
        if (found === undefined) throw new Error('no target')
        return found
      })
      if (shown === null) expect(row.textContent).not.toContain('Masked columns')
      else expect(row.textContent).toContain(shown)
    },
  )

  it('plans a data-read change for one production target and refuses a malformed column', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    world.on('POST', '/api/v1/policy-settings/plans', (request) => {
      expect(request.body).toEqual({
        ruleId: 'data.read',
        scopeKind: 'target',
        scopeId: TARGET,
        params: { mode: 'humans_only', sensitiveColumns: ['public.users.email'] },
      })
      return { status: 201, json: plan() }
    })
    const { router } = mountApp('/settings/policies', world)
    await user.click(await screen.findByRole('button', { name: 'Change who reads rows' }))
    const form = document.getElementById('data-read-form') as HTMLElement
    await waitFor(() =>
      expect(within(form).getByLabelText('Applies to').querySelectorAll('option')).toHaveLength(2),
    )
    await user.selectOptions(within(form).getByLabelText('Applies to'), TARGET)
    expect(within(form).getByText('This target is production.')).toBeInTheDocument()
    expect((within(form).getByLabelText('Who reads rows') as HTMLSelectElement).value).toBe(
      'disabled',
    )
    await user.selectOptions(within(form).getByLabelText('Who reads rows'), 'humans_only')
    fireEvent.change(within(form).getByLabelText('Masked columns (one per line)'), {
      target: { value: 'users.email' },
    })
    await user.click(within(form).getByRole('button', { name: 'Create plan to change setting' }))
    expect(
      await within(form).findByText(/does not fit schema.table.column: users.email/),
    ).toBeInTheDocument()
    expect(world.changes).toEqual([])
    fireEvent.change(within(form).getByLabelText('Masked columns (one per line)'), {
      target: { value: 'public.users.email\n' },
    })
    await user.click(within(form).getByRole('button', { name: 'Create plan to change setting' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it('says the target list is cut (partial) and plans for a target beyond it by its typed ID', async () => {
    const user = userEvent.setup()
    const world = settingsWorld()
    const OTHER = 'tgt_01JZ0000000000000000000009'
    world.on('GET', '/api/v1/targets', {
      items: [{ id: TARGET, path: 'shop/app/production', tier: 'prod' }],
      nextCursor: 'c2',
    })
    world.on('POST', '/api/v1/policy-settings/plans', (request) => {
      expect(request.body).toEqual({
        ruleId: 'data.read',
        scopeKind: 'target',
        scopeId: OTHER,
        params: { mode: 'humans_only', sensitiveColumns: [] },
      })
      return { status: 201, json: plan() }
    })
    const { router } = mountApp('/settings/policies', world)
    await user.click(await screen.findByRole('button', { name: 'Change who reads rows' }))
    const form = document.getElementById('data-read-form') as HTMLElement
    expect(
      await within(form).findByText(/Only the first 200 targets are listed/),
    ).toBeInTheDocument()
    const typed = within(form).getByLabelText('Or a target by its ID')
    fireEvent.change(typed, { target: { value: 'tgt_nope' } })
    // Checked when the field is left, not while typing.
    expect(within(form).queryByText(/Enter a target ID: tgt_/)).toBeNull()
    fireEvent.blur(typed)
    expect(within(form).getByText(/Enter a target ID: tgt_/)).toBeInTheDocument()
    expect((within(form).getByLabelText('Applies to') as HTMLSelectElement).value).toBe(
      'installation',
    )
    fireEvent.change(typed, { target: { value: OTHER } })
    expect((within(form).getByLabelText('Applies to') as HTMLSelectElement).value).toBe(OTHER)
    // Editing the ID into something invalid leaves no plan for the old one.
    fireEvent.change(typed, { target: { value: `${OTHER}x` } })
    expect((within(form).getByLabelText('Applies to') as HTMLSelectElement).value).toBe(
      'installation',
    )
    await user.click(within(form).getByRole('button', { name: 'Create plan to change setting' }))
    expect(within(form).getByText(/Enter a target ID: tgt_/)).toBeInTheDocument()
    expect(world.changes).toEqual([])
    fireEvent.change(typed, { target: { value: OTHER } })
    // An unlisted target's tier is not known here, and the page does not guess non-production.
    expect(within(form).getByText(/tier of this target is not known here/)).toBeInTheDocument()
    await user.selectOptions(within(form).getByLabelText('Who reads rows'), 'humans_only')
    await user.click(within(form).getByRole('button', { name: 'Create plan to change setting' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/changes/plans/${PLAN}`))
  })

  it.each([
    [false, 'default', true],
    [true, 'changed', false],
    // An older server does not say it: nothing is claimed.
    [undefined, 'changed', false],
  ])(
    'marks the setting of a target that changes nothing (rule takes target settings: %s)',
    async (takesTargetSettings, state, marked) => {
      const world = settingsWorld()
      world.on('GET', '/api/v1/policy-settings', {
        rules: [
          {
            appliesTo: ['approval.approve'],
            defaults: { allowed: true },
            description: 'Approving your own plan.',
            id: 'approval.self-approval',
            settings: [
              {
                createdAt: T0,
                operationId: null,
                params: { allowed: false },
                revision: 1,
                scopeId: TARGET,
                scopeKind: 'target',
              },
            ],
            severity: 'deny',
            ...(takesTargetSettings === undefined ? {} : { takesTargetSettings }),
            version: 1,
          },
        ],
      })
      mountApp('/settings/policies', world)
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('li[data-rule="approval.self-approval"]')
        if (found === null) throw new Error('no row')
        return found
      })
      expect(row).toHaveAttribute('data-state', state)
      expect(row.textContent).toContain(TARGET)
      expect(row.textContent?.includes('No effect')).toBe(marked)
      expect(row.textContent?.includes('The setting of the installation applies.')).toBe(marked)
    },
  )

  it('shows every rule as a closed row that names its state', async () => {
    const world = settingsWorld()
    world.on('GET', '/api/v1/policy-settings', {
      rules: [
        dataReadRule({ settings: [] }),
        {
          appliesTo: ['plan.apply'],
          defaults: { allowed: false },
          description: 'Self approval of a human-initiated plan.',
          id: 'approval.self-approval',
          settings: [],
          severity: 'require',
          version: 1,
        },
        {
          appliesTo: ['plan.create'],
          defaults: { minutes: 30 },
          description: 'How long a plan stays valid.',
          id: 'plan.ttl',
          settings: [
            {
              createdAt: T0,
              operationId: null,
              params: { minutes: 15 },
              revision: 3,
              scopeId: 'installation',
              scopeKind: 'installation',
            },
          ],
          severity: 'require',
          version: 2,
        },
      ],
    })
    const { container } = mountApp('/settings/policies', world)
    const changed = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('li[data-rule="plan.ttl"]')
      if (row === null) throw new Error('no plan.ttl row')
      return row
    })
    const unchanged = document.querySelector<HTMLElement>('li[data-rule="approval.self-approval"]')
    expect(changed).toHaveAttribute('data-state', 'changed')
    expect(unchanged).toHaveAttribute('data-state', 'default')
    // The data-read rule is listed too; its row leads to the section with its form.
    const dataRead = document.querySelector('li[data-rule="data.read"]')
    expect(dataRead?.querySelector('a')).toHaveAttribute('href', '#data-read-policy')
    expect(dataRead?.querySelector('button')).toBeNull()
    for (const row of document.querySelectorAll('li[data-rule] > details')) {
      expect(row).not.toHaveAttribute('open')
    }
    const summary = changed.querySelector('summary') as HTMLElement
    expect(summary.textContent).toContain('How long a plan stays valid.')
    expect(summary.textContent).toContain('Changed')
    expect(unchanged?.querySelector('summary')?.textContent).not.toContain('Changed')
    fireEvent.click(summary)
    await waitFor(() => expect(changed.querySelector('details')).toHaveAttribute('open'))
    // Opened, the rule is there in full: its id, its version and the stored setting.
    expect(changed.textContent).toContain('plan.ttl')
    expect(changed.textContent).toContain('Version 2')
    expect(changed.textContent).toContain('Revision 3')
    expect(await axeViolations(container)).toEqual([])
  })

  describe('with the approval rules of the server', () => {
    const rule = (id: string, defaults: object, description: string, settings: object[] = []) => ({
      appliesTo: ['migration.apply'],
      defaults,
      description,
      id,
      settings,
      severity: 'require',
      version: 1,
    })
    const requirement = (ruleId: string, approvals: number, targetOverrides = 0) => ({
      ruleId,
      description: '',
      appliesTo: ['migration.apply'],
      approvals,
      source: 'default',
      targetOverrides,
    })
    const LOCKS = 'migration.lock-risk'
    const DELETE = 'migration.rollback-production'
    const BACKUP = 'migration.destructive-backup'

    const world = (
      counts: { readonly locks: number; readonly rollback: number } = { locks: 1, rollback: 2 },
      self: object = {},
      callerIsOwner = true,
    ) => {
      const made = settingsWorld()
      made.on('GET', '/api/v1/policy-settings', {
        rules: [
          dataReadRule({ settings: [] }),
          rule(LOCKS, { approvals: 1 }, 'A high lock severity needs an approval.'),
          rule(DELETE, { approvals: 1 }, 'Running down.sql needs an approval.'),
          rule(BACKUP, {}, 'A verified backup newer than 24 hours.'),
          rule('future.rule', {}, 'A rule this Web App has no words for.'),
        ],
        approvals: {
          approvers: { permission: 'plans.approve', roles: ['owner', 'admin'], humanOnly: true },
          selfApproval: {
            ruleId: 'approval.self-approval',
            allowed: true,
            criticalCoolingSeconds: 600,
            source: 'default',
            revision: null,
            ...self,
          },
          requirements: [
            requirement(LOCKS, counts.locks, 2),
            requirement(DELETE, counts.rollback),
            requirement(BACKUP, 0),
          ],
          changeBy: {
            planKind: 'access.policy_settings.update',
            tighten: 'policy.manage',
            loosen: 'owner',
            callerIsOwner,
          },
        },
      })
      return made
    }
    const section = async () =>
      waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-slot="approval-rules"]')
        if (found === null) throw new Error('no approval rules')
        return found
      })
    const shown = () =>
      [
        ...document.querySelectorAll(
          '#policy-rules section:not([hidden]) [data-rule]:not([hidden])',
        ),
      ].map((row) => row.getAttribute('data-rule'))
    const summaryOf = (id: string) =>
      document.querySelector(`[data-rule="${id}"] summary`)?.textContent ?? ''

    it('says who may approve, how many it takes and that a critical plan waits', async () => {
      const { container } = mountApp('/settings/policies', world())
      const text = (await section()).textContent
      expect(text).toContain('owner')
      expect(text).toContain('admin')
      expect(text).toContain('Agents and service accounts never approve.')
      expect(text).toContain('1 to 2 people')
      expect(text).toContain('At the installation, 2 rules below ask for an approval.')
      expect(text).toContain('A critical plan waits 10 minutes')
      expect(text).toContain('1 rule has settings of single targets.')
      expect(await axeViolations(container)).toEqual([])
    })

    it('opens with the rules that ask for an approval, in plain words and with the number of people', async () => {
      const user = userEvent.setup()
      mountApp('/settings/policies', world())
      await section()
      expect(shown()).toEqual([LOCKS, DELETE])
      expect(summaryOf(LOCKS)).toContain('applications may have to wait for a production table')
      expect(summaryOf(LOCKS)).toContain('1 person')
      expect(summaryOf(LOCKS)).toContain('2 targets have their own setting')
      expect(screen.getByText('2 of 5 rules')).toHaveAttribute('role', 'status')
      expect(summaryOf(DELETE)).toContain('2 people')
      const details = document.querySelector(`[data-rule="${LOCKS}"] details`)?.textContent
      expect(details).toContain(LOCKS)
      expect(details).toContain('A high lock severity needs an approval.')
      await user.click(screen.getByRole('button', { name: 'All 5' }))
      expect(shown()).toEqual([LOCKS, DELETE, BACKUP, 'data.read', 'future.rule'])
      // This one asks for a backup, never for a person: nothing is said about approvals.
      expect(summaryOf(BACKUP)).not.toMatch(/person|Refuses/)
      expect(summaryOf('future.rule')).toContain('A rule this Web App has no words for.')
    })

    it('says that a rule set to no approval refuses everything, as the policy engine does', async () => {
      mountApp('/settings/policies', world({ locks: 0, rollback: 1 }))
      const text = (await section()).textContent
      expect(text).toContain('1 rule below asks for an approval.')
      expect(text).toContain('1 rule refuses everything: the setting cannot be used.')
      expect(shown()).toEqual([LOCKS, DELETE])
      expect(summaryOf(LOCKS)).toContain('Refuses everything')
      expect(document.querySelector(`[data-rule="${LOCKS}"]`)?.textContent).toContain(
        'A value set here cannot be used.',
      )
    })

    it.each([
      // [defaults, stored params, where, refuses at the installation, refuses at the target]
      [{ reauthWithinSeconds: 300 }, { reauthWithinSeconds: 0 }, 'installation', true, false],
      [{ reauthWithinSeconds: 300 }, { reauthWithinSeconds: 900 }, 'installation', false, false],
      [{ approvals: 1 }, { approvals: 0 }, 'target', false, true],
      [{ approvals: 1 }, { approvals: 2 }, 'target', false, false],
      [
        { approvals: 1, reauthWithinSeconds: 300 },
        { reauthWithinSeconds: 901 },
        'target',
        false,
        true,
      ],
    ])(
      'names a value that cannot be used (%j set to %j, %s)',
      async (defaults, params, where, all, there) => {
        const asks = 'approvals' in defaults ? 1 : 0
        const made = world()
        made.on('GET', '/api/v1/policy-settings', {
          rules: [
            rule(LOCKS, defaults, 'The rule.', [
              {
                createdAt: T0,
                operationId: null,
                params,
                revision: 1,
                scopeId: where === 'target' ? TARGET : 'installation',
                scopeKind: where,
              },
            ]),
          ],
          approvals: {
            approvers: { permission: 'plans.approve', roles: ['owner'], humanOnly: true },
            selfApproval: {
              ruleId: 'approval.self-approval',
              allowed: true,
              criticalCoolingSeconds: 600,
              source: 'default',
              revision: null,
            },
            requirements: [requirement(LOCKS, asks, where === 'target' ? 1 : 0)],
            changeBy: {
              planKind: 'access.policy_settings.update',
              tighten: 'policy.manage',
              loosen: 'owner',
              callerIsOwner: true,
            },
          },
        })
        mountApp('/settings/policies', made)
        expect((await section()).textContent?.includes('1 rule refuses everything')).toBe(all)
        expect(summaryOf(LOCKS).includes('Refuses everything')).toBe(all)
        const row = document.querySelector(`[data-rule="${LOCKS}"]`)
        expect(row?.textContent?.includes('A value set here cannot be used.')).toBe(all || there)
      },
    )

    it('finds a rule by its id in every view, and says when none fits', async () => {
      const user = userEvent.setup()
      mountApp('/settings/policies', world())
      await section()
      const search = screen.getByRole('searchbox', { name: 'Search all rules' })
      fireEvent.change(search, { target: { value: 'destructive-BACKUP' } })
      expect(shown()).toEqual([BACKUP])
      fireEvent.change(search, { target: { value: 'nothing like this' } })
      expect(shown()).toEqual([])
      await user.click(screen.getByRole('button', { name: 'Reset filters' }))
      expect(search).toHaveFocus()
      expect(shown()).toEqual([LOCKS, DELETE])
    })

    it('keeps what was typed into a rule while a search hides it', async () => {
      const user = userEvent.setup()
      mountApp('/settings/policies', world())
      await section()
      const row = document.querySelector<HTMLElement>(`[data-rule="${LOCKS}"]`) as HTMLElement
      fireEvent.click(row.querySelector('summary') as HTMLElement)
      await user.click(within(row).getByRole('button', { name: 'Change the installation setting' }))
      fireEvent.change(within(row).getByRole('textbox'), { target: { value: '{"approvals": 2}' } })
      const search = screen.getByRole('searchbox', { name: 'Search all rules' })
      fireEvent.change(search, { target: { value: 'data.read' } })
      expect(shown()).toEqual(['data.read'])
      fireEvent.change(search, { target: { value: '' } })
      expect(within(row).getByRole('textbox')).toHaveValue('{"approvals": 2}')
    })

    it.each([
      [0, undefined],
      [600, 'waits 10 minutes'],
      [90, 'waits 90 seconds'],
    ])('says how long a critical plan waits (%s seconds)', async (seconds, wait) => {
      mountApp('/settings/policies', world(undefined, { criticalCoolingSeconds: seconds }))
      const text = (await section()).textContent
      if (wait === undefined) expect(text).not.toContain('waits')
      else expect(text).toContain(wait)
    })

    it.each([
      [true, true, 'Plan requiring another person'],
      [true, false, 'Plan requiring another person'],
      [false, true, 'Plan allowing self-approval'],
      [false, false, undefined],
    ])(
      'offers the change of self-approval only to who may make it (allowed %s, owner %s)',
      async (allowed, owner, button) => {
        mountApp(
          '/settings/policies',
          world(undefined, { allowed, source: 'setting', revision: 4 }, owner),
        )
        const found = await section()
        expect(found.textContent).toContain('Set (revision 4).')
        expect(
          within(found)
            .queryAllByRole('button')
            .map((each) => each.textContent),
        ).toEqual(button === undefined ? [] : [button])
        expect(found.textContent?.includes('takes an owner.')).toBe(!owner)
        expect(found.textContent).toContain(
          allowed ? 'With an explicit confirmation.' : 'Another person must approve.',
        )
      },
    )
  })

  it('offers no change without policy.manage', async () => {
    const world = settingsWorld()
    world.permissions = ['access.read']
    mountApp('/settings/policies', world)
    await waitFor(() => expect(document.getElementById('data-read-policy')).not.toBeNull())
    expect(document.getElementById('data-read-form')).toBeNull()
    expect(screen.getByText(/Changing one needs the permission policy.manage/)).toBeInTheDocument()
  })
})

describe('the installation, notifications pages', () => {
  it('lists every component with its state and source, and the unobserved ones as not observed', async () => {
    const { container } = mountApp('/settings/installation', settingsWorld())
    await waitFor(() => expect(document.getElementById('installation-components')).not.toBeNull())
    expect(document.querySelector('[data-component="workers"]')?.textContent).toContain(
      'heartbeat_late',
    )
    expect(document.querySelector('[data-unobserved="gateway"]')?.textContent).toBe(
      'gateway: not observed (not_applicable)',
    )
    expect(document.querySelector('[data-component="gateway"]')).toBeNull()
    expect(
      screen.getByText('Components not observed and not part of this state: 1.'),
    ).toBeInTheDocument()
    expect(screen.getByText('0.8.0')).toBeInTheDocument()
    expect(await axeViolations(container)).toEqual([])
  })

  it('names the missing permission when health is refused, never shows it as healthy', async () => {
    const world = settingsWorld()
    world.on('GET', '/api/v1/installation/health', () => problem(403, 'PERMISSION_DENIED', 'No.'))
    mountApp('/settings/installation', world)
    expect(
      await screen.findByText(/You do not have access to Control Plane health/),
    ).toBeInTheDocument()
    expect(screen.queryByText('Operational')).toBeNull()
  })

  it('shows the notification inbox instead of a page that is not available yet', async () => {
    const world = settingsWorld()
    world.on('GET', '/api/v1/me/notifications', {
      items: [],
      unacknowledged: 0,
      nextCursor: null,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    world.on('GET', '/api/v1/notification-channels', {
      items: [],
      enabledExternal: 0,
      source: 'live',
      observedAt: '2026-10-13T09:00:00Z',
    })
    const { container } = mountApp('/settings/notifications', world)
    expect(await screen.findByText('No notifications')).toBeInTheDocument()
    expect(screen.queryByText(/not available yet/)).toBeNull()
    expect(screen.queryByText(/OD-21/)).toBeNull()
    expect(await axeViolations(container)).toEqual([])
  })
})

describe('break-glass activation', () => {
  it('is offered on no settings, audit or access page', async () => {
    const world = settingsWorld()
    world.on('GET', '/api/v1/audit-events', { items: [], nextCursor: null })
    world.on('GET', '/api/v1/audit-events/chain', () => problem(503, 'CONTROL_PLANE_DEGRADED', 'x'))
    for (const path of [
      '/settings/products',
      '/settings/environments',
      '/settings/policies',
      '/settings/installation',
      '/settings/notifications',
      '/settings/break-glass',
      '/audit',
    ]) {
      mountApp(path, world)
      await screen.findByRole('heading', { level: 1 })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const offers = [...document.querySelectorAll('button, a')].filter((element) =>
        /activat|break the glass/i.test(element.textContent ?? ''),
      )
      expect(offers, path).toEqual([])
      expect(
        world.requests.filter((r) => r.method === 'POST' && r.path.includes('break-glass')),
      ).toEqual([])
      cleanup()
    }
  })
})
