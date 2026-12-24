import {
  type BindingScope,
  BUILT_IN_ROLE_IDS,
  type BuiltInRoleId,
  ScopeRoleSchema,
} from '@exponetdb/contracts'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, systemClock } from '@exponetdb/kernel'
import { createLogger, MetricsRegistry, pass, Readiness } from '@exponetdb/observability'
import { KindRegistry, processNextOperation } from '@exponetdb/operations'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { composeAccess, workerKinds } from '../src/composition/access.ts'
import type { ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'
import { enrollFromLink, enrollOwner, ORIGIN, type Person, storeOf } from './support/node-world.ts'

/**
 * Roles given by the administrator of one product or project (authorization.md §3.4), over the
 * real public app and PostgreSQL 17: what they may give and take away, who above them has to
 * approve, and what happens when a role ends between the plan, the approval and the write.
 */

let db: MigratedTestDatabase
let keyring: Keyring
let app: ReturnType<typeof createPublicApp>
let registry: KindRegistry
/** Owner of the installation. */
let owner: Person
/** Administrator of the product "shop". */
let boss: Person
/** Two administrators of the project shop/web, and the one of shop/api. */
let lead: Person
let second: Person
let apiLead: Person
/** A developer of shop/web. */
let helper: Person
/** Active, without any role; and a disabled person. */
let outsider: Person
let gone: Person
/** A service account with a role in shop/web. */
let robot: string

const op = newId('op', Date.now())
const now = Date.now()
const PRODUCT = { kind: 'product', productId: newId('prd', now) } as const
const OTHER = { kind: 'product', productId: newId('prd', now + 1) } as const
const WEB = { kind: 'project', projectId: newId('prj', now) } as const
const API = { kind: 'project', projectId: newId('prj', now + 1) } as const
const PROD = { kind: 'environment', environmentId: newId('env', now) } as const
const STAGE = { kind: 'environment', environmentId: newId('env', now + 1) } as const
const WEB_PROD = { kind: 'target', targetId: newId('tgt', now) } as const
const WEB_STAGE = { kind: 'target', targetId: newId('tgt', now + 1) } as const
const API_PROD = { kind: 'target', targetId: newId('tgt', now + 2) } as const
const GLOBAL = { kind: 'global' } as const

// biome-ignore lint/suspicious/noExplicitAny: a parsed JSON body, asserted by each test.
type Body = any

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_http_scope_roles')
  const parsed = parseKeyring(generateKeyringText('test-key'))
  if (!parsed.ok) throw new Error('keyring')
  keyring = parsed.value
  const worker = storeOf(db, 'exdb_worker')
  await registerActiveKey(worker, keyring)
  const config: ServeConfig = {
    role: 'serve',
    logLevel: 'warn',
    otlpEndpoint: undefined,
    controlStoreUrl: db.url('exdb_serve'),
    installationId: db.installationId,
    keyringEnv: {},
    internalListen: { host: '127.0.0.1', port: 0 },
    shutdownTimeoutMs: 10_000,
    listen: { host: '127.0.0.1', port: 0 },
    publicUrl: ORIGIN,
    webauthnRpId: undefined,
    trustedProxies: [],
    egressAddresses: [],
    mcpAllowedOrigins: [],
    clientRegistration: 'review',
  }
  const logger = createLogger({ role: 'serve', level: 'warn', write: () => undefined })
  const readiness = new Readiness(systemClock)
  readiness.register({ name: 'control_store', severity: 'critical', run: async () => pass() })
  readiness.register({ name: 'schema', severity: 'critical', run: async () => pass() })
  await readiness.evaluate()
  const access = composeAccess(
    config,
    { store: storeOf(db, 'exdb_serve'), keyring, readiness },
    { clock: systemClock },
  )
  expect((await access.roleCatalogCheck.run()).status).toBe('pass')
  expect((await access.scopeCatalogCheck.run()).status).toBe('pass')
  app = createPublicApp(
    {
      readiness: () => ({ status: 'ready', evaluatedAt: new Date().toISOString(), checks: [] }),
      version: '0.0.0-test',
      logger,
      metrics: httpMetrics(new MetricsRegistry()),
      clock: systemClock,
    },
    {
      api: {
        application: access.application,
        publicOrigin: ORIGIN,
        trustedProxies: [],
        logger,
        available: access.available,
      },
    },
  )
  owner = await enrollOwner(db, (input, init) => app.request(input, init))
  registry = new KindRegistry(
    workerKinds({ store: worker, keyring }, { clock: systemClock }, db.installationId),
  )
  await registryRows()
  boss = await invite('boss@example.test', 'admin', PRODUCT)
  lead = await invite('lead@example.test', 'admin', WEB)
  second = await invite('second@example.test', 'admin', WEB)
  apiLead = await invite('api-lead@example.test', 'admin', API)
  helper = await invite('helper@example.test', 'developer', WEB)
  outsider = await invite('outsider@example.test')
  gone = await invite('gone@example.test')
  await owner.reauth()
  const disabled = await owner.browser.call(
    'POST',
    `/api/v1/identities/${gone.identityId}/disable`,
    {},
  )
  expect(disabled.status, disabled.text).toBe(200)
  await owner.reauth()
  await owner.browser.call('POST', '/api/v1/identities', { email: 'invited@example.test' })
  await owner.reauth()
  const account = await owner.browser.call('POST', '/api/v1/service-accounts', {
    displayName: 'Deployments',
  })
  expect(account.status, account.text).toBe(201)
  robot = String(account.body.id)
  await given(owner, { identityId: robot, roleId: 'viewer', scope: WEB })
}, 300_000)

afterAll(async () => {
  await db?.drop()
})

async function drive() {
  for (let i = 0; i < 20; i++) {
    const r = await processNextOperation(storeOf(db, 'exdb_worker'), {
      workerId: newId('prc', Date.now()),
      kinds: registry,
      clock: systemClock,
    })
    if (r.status === 'idle') return
  }
}

/** Two projects of one product that share its environments, and a second product. */
async function registryRows() {
  await db.asSuperuser(async (c) => {
    // Rows of the registry without its operations: only their relations matter here.
    await c.query('SET session_replication_role = replica')
    await c.query(
      `INSERT INTO registry.products (product_id, slug, display_name, created_at, created_by_operation_id)
       VALUES ($1, 'shop', 'Shop', now(), $3), ($2, 'other', 'Other', now(), $3)`,
      [PRODUCT.productId, OTHER.productId, op],
    )
    await c.query(
      `INSERT INTO registry.environments (environment_id, product_id, slug, display_name, tier, created_at, created_by_operation_id)
       VALUES ($1, $3, 'production', 'Production', 'prod', now(), $4),
              ($2, $3, 'staging', 'Staging', 'nonprod', now(), $4)`,
      [PROD.environmentId, STAGE.environmentId, PRODUCT.productId, op],
    )
    await c.query(
      `INSERT INTO registry.projects (project_id, product_id, slug, display_name, managed_scope, created_at, created_by_operation_id)
       VALUES ($1, $3, 'web', 'Web', '{"excludeSchemas": []}', now(), $4),
              ($2, $3, 'api', 'Api', '{"excludeSchemas": []}', now(), $4)`,
      [WEB.projectId, API.projectId, PRODUCT.productId, op],
    )
    await c.query(
      `INSERT INTO registry.targets (target_id, project_id, environment_id, path, tier, generation, state,
                                     created_at, created_by_operation_id, state_changed_at, state_changed_by_operation_id)
       VALUES ($1, $4, $6, 'shop/web/production', 'prod', 1, 'active', now(), $8, now(), $8),
              ($2, $4, $7, 'shop/web/staging', 'nonprod', 1, 'active', now(), $8, now(), $8),
              ($3, $5, $6, 'shop/api/production', 'prod', 1, 'active', now(), $8, now(), $8)`,
      [
        WEB_PROD.targetId,
        WEB_STAGE.targetId,
        API_PROD.targetId,
        WEB.projectId,
        API.projectId,
        PROD.environmentId,
        STAGE.environmentId,
        op,
      ],
    )
    await c.query('SET session_replication_role = DEFAULT')
  })
}

interface Ask {
  readonly identityId?: string
  readonly email?: string
  readonly roleId: BuiltInRoleId
  readonly scope: BindingScope
  readonly validForMinutes?: number
}

/** Plans with a fresh proof, so a refusal is never the missing proof. */
async function plan(by: Person, ask: Ask) {
  await by.reauth()
  return by.browser.call('POST', '/api/v1/role-bindings', ask)
}

async function removal(by: Person, bindingId: string) {
  await by.reauth()
  return by.browser.call('DELETE', `/api/v1/role-bindings/${bindingId}`)
}

async function applied(by: Person, planId: string, body: object = {}) {
  await by.reauth()
  return by.browser.call('POST', `/api/v1/plans/${planId}/apply`, body)
}

async function given(by: Person, ask: Ask): Promise<string> {
  const planned = await plan(by, ask)
  expect([planned.status, planned.body?.decision], planned.text).toEqual([201, 'allow'])
  const accepted = await applied(by, planned.body.id)
  expect(accepted.status, accepted.text).toBe(202)
  await drive()
  const id = await bindingOf(ask.identityId ?? '', ask.roleId, ask.scope)
  expect(id, accepted.text).toBeDefined()
  return id ?? ''
}

async function invite(email: string, roleId?: BuiltInRoleId, scope?: BindingScope) {
  await owner.reauth()
  const invited = await owner.browser.call('POST', '/api/v1/identities', { email })
  expect(invited.status, invited.text).toBe(201)
  const person = await enrollFromLink(
    (input, init) => app.request(input, init),
    invited.body.invitation.link,
  )
  if (roleId !== undefined && scope !== undefined) {
    await given(owner, { identityId: person.identityId, roleId, scope })
  }
  return person
}

const scopeId = (scope: BindingScope): string | null =>
  Object.entries(scope).find(([k]) => k !== 'kind')?.[1] ?? null

async function bindingOf(identityId: string, roleId: string, scope: BindingScope) {
  const { rows } = await db.asSuperuser((c) =>
    c.query(
      `SELECT binding_id FROM auth.role_bindings
        WHERE identity_id = $1 AND role_id = $2 AND scope_kind = $3 AND scope_id IS NOT DISTINCT FROM $4
          AND state = 'active'`,
      [identityId, roleId, scope.kind, scopeId(scope)],
    ),
  )
  return rows[0] === undefined ? undefined : String(rows[0].binding_id)
}

/** What another operation would have done in the meantime, without its steps. */
async function meanwhile(sql: string, values: readonly unknown[], rows = 1) {
  await db.asSuperuser(async (c) => {
    await c.query('SET session_replication_role = replica')
    const done = await c.query(sql, [...values])
    await c.query('SET session_replication_role = DEFAULT')
    expect(done.rowCount).toBe(rows)
  })
}

const endNow = (bindingId: string) =>
  meanwhile(
    `UPDATE auth.role_bindings SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
      WHERE binding_id = $1`,
    [bindingId],
  )
const endLater = (bindingId: string, interval: string | null) =>
  meanwhile(
    'UPDATE auth.role_bindings SET expires_at = now() + $2::interval WHERE binding_id = $1',
    [bindingId, interval],
  )
/** `endNow` taken back. */
const restore = (bindingId: string) => endLater(bindingId, null)

const leadBinding = async () =>
  (
    await db.asSuperuser((c) =>
      c.query(
        `SELECT binding_id FROM auth.role_bindings WHERE identity_id = $1 AND role_id = 'admin' AND state = 'active'`,
        [lead.identityId],
      ),
    )
  ).rows[0]?.binding_id as string

const stateOf = async (operationId: string) =>
  (await owner.browser.call('GET', `/api/v1/operations/${operationId}`)).body

async function approveAs(by: Person, planned: Body, operationId: string) {
  await by.reauth()
  return by.browser.call('POST', `/api/v1/approvals/${operationId}/approve`, {
    planHash: planned.planHash,
  })
}

/** Takes a role away again, so that no test depends on another. */
async function takeAway(identityId: string, roleId: string, scope: BindingScope) {
  const id = await bindingOf(identityId, roleId, scope)
  if (id === undefined) return
  const planned = await removal(owner, id)
  expect((await applied(owner, planned.body.id)).status).toBe(202)
  await drive()
}

const codeOf = (r: { status: number; body?: Body }) => [r.status, r.body?.code]
/** The rules that failed, from the stored plan: the answer names only the decision. */
async function rulesOf(r: { body?: Body }): Promise<string[]> {
  const { rows } = await db.asSuperuser((c) =>
    c.query('SELECT body::jsonb AS plan FROM operations.plan_bodies WHERE plan_id = $1', [
      r.body.id,
    ]),
  )
  const found: string[] = []
  const walk = (value: Body): void => {
    if (value === null || typeof value !== 'object') return
    if (value.result === 'fail' && typeof value.id === 'string') found.push(value.id)
    for (const v of Object.values(value)) walk(v)
  }
  walk(rows[0]?.plan)
  return [...new Set(found)]
}

/** The plan as its page shows it, in words. */
const inWords = async (by: Person, planId: string) =>
  JSON.stringify((await by.browser.call('GET', `/api/v1/plans/${planId}`)).body.confirmation)

describe('what the administrator of one project may give', () => {
  const scopes: Record<string, BindingScope> = {
    installation: GLOBAL,
    product: PRODUCT,
    'own project': WEB,
    'other project': API,
    'shared production environment': PROD,
    'shared staging environment': STAGE,
    'own production database': WEB_PROD,
    'own staging database': WEB_STAGE,
    'database of the other project': API_PROD,
  }
  /** The rule of authorization.md §3.4 in the words of this table, for each giver. */
  const inside: Record<string, readonly string[]> = {
    lead: ['own project', 'own production database', 'own staging database'],
    boss: Object.keys(scopes).filter((s) => s !== 'installation'),
    helper: [],
  }

  it.each(['lead', 'boss', 'helper'])('%s: every role at every scope', async (who) => {
    const by = { lead, boss, helper }[who] as Person
    for (const [name, scope] of Object.entries(scopes)) {
      for (const roleId of BUILT_IN_ROLE_IDS) {
        const at = `${who}: ${roleId} on the ${name}`
        const planned = await plan(by, { email: 'outsider@example.test', roleId, scope })
        if (inside[who]?.includes(name) !== true) {
          expect([403, 404], `${at}: ${planned.text}`).toContain(planned.status)
          continue
        }
        // The owner role is bound to the installation only.
        expect(planned.status, `${at}: ${planned.text}`).toBe(roleId === 'owner' ? 422 : 201)
        if (roleId === 'owner') continue
        expect(planned.body.decision, `${at}: ${planned.text}`).not.toBe('deny')
        const strong = roleId === 'admin' || roleId === 'operator'
        expect(planned.body.approvals.required, at).toBe(
          strong && name !== 'own staging database' ? 1 : 0,
        )
      }
    }
  })

  it('gives a role that works at once, and only there', async () => {
    const id = await given(lead, {
      identityId: helper.identityId,
      roleId: 'viewer',
      scope: WEB_PROD,
    })
    expect(id).toMatch(/^rlb_/)
    const planned = await plan(lead, {
      email: 'Outsider@Example.test',
      roleId: 'viewer',
      scope: WEB,
    })
    expect(planned.body.decision, planned.text).toBe('allow')
    expect((await applied(lead, planned.body.id)).status).toBe(202)
    await drive()
    const me = await outsider.browser.call('GET', '/api/v1/me')
    expect(JSON.stringify(me.body)).toContain(WEB.projectId)
    expect((await outsider.browser.call('GET', `/api/v1/projects/${WEB.projectId}`)).status).toBe(
      200,
    )
    expect((await outsider.browser.call('GET', `/api/v1/projects/${API.projectId}`)).status).toBe(
      404,
    )
    await takeAway(outsider.identityId, 'viewer', WEB)
    await takeAway(helper.identityId, 'viewer', WEB_PROD)
  })

  it('refuses one’s own role and a service account, and hides who has no role there', async () => {
    const own = await plan(lead, { identityId: lead.identityId, roleId: 'viewer', scope: WEB })
    expect(own.body.decision, own.text).toBe('deny')
    expect(await rulesOf(own)).toContain('access.within-reach')
    const service = await plan(lead, { identityId: robot, roleId: 'developer', scope: WEB })
    expect([service.body.decision, await rulesOf(service)]).toEqual([
      'deny',
      ['access.within-reach'],
    ])

    const known = await plan(lead, {
      identityId: outsider.identityId,
      roleId: 'viewer',
      scope: WEB,
    })
    const unknown = await plan(lead, {
      identityId: newId('idn', Date.now()),
      roleId: 'viewer',
      scope: WEB,
    })
    expect(codeOf(known)).toEqual([404, 'NOT_FOUND'])
    expect({ ...known.body, requestId: '' }).toEqual({ ...unknown.body, requestId: '' })
  })

  it('a role never lasts longer than the giver’s own', async () => {
    const binding = await leadBinding()
    await endLater(binding, '3 hours')
    try {
      for (const validForMinutes of [undefined, 60 * 24]) {
        const planned = await plan(lead, {
          identityId: helper.identityId,
          roleId: 'viewer',
          scope: WEB,
          ...(validForMinutes === undefined ? {} : { validForMinutes }),
        })
        expect(planned.body.decision, planned.text).toBe('allow')
        const end = Date.parse(planned.body.change.content.expiresAt)
        expect(Math.abs(end - Date.now() - 3 * 3_600_000)).toBeLessThan(120_000)
        expect(await inWords(lead, planned.body.id)).toContain('own role ends then')
      }
      const shorter = await plan(lead, {
        identityId: helper.identityId,
        roleId: 'viewer',
        scope: WEB,
        validForMinutes: 60,
      })
      const end = Date.parse(shorter.body.change.content.expiresAt)
      expect(Math.abs(end - Date.now() - 3_600_000)).toBeLessThan(120_000)

      // Shortened after the plan: the write refuses what the plan still allowed.
      const accepted = await applied(lead, shorter.body.id)
      expect(accepted.status, accepted.text).toBe(202)
      await endLater(binding, '40 minutes')
      await drive()
      expect((await stateOf(accepted.body.id)).state).not.toBe('succeeded')
      expect(await bindingOf(helper.identityId, 'viewer', WEB)).toBeUndefined()
    } finally {
      await restore(binding)
    }
  })
})

describe('four eyes for a role that manages access or approves', () => {
  const ask = () => ({
    identityId: helper.identityId,
    roleId: 'operator' as const,
    scope: WEB,
  })

  async function waiting() {
    const planned = await plan(lead, ask())
    expect(await rulesOf(planned), planned.text).toEqual(['access.approval-above'])
    expect(await inWords(lead, planned.body.id)).toContain('reaches further than the giver')
    // The page offers no approval by the giver: the server would refuse it.
    const page = (await lead.browser.call('GET', `/api/v1/plans/${planned.body.id}`)).body
    expect(page.confirmation).toMatchObject({
      approvals: 1,
      selfApproveInOneStep: false,
      approve: { selfApprovalAcknowledged: false },
    })
    const accepted = await applied(lead, planned.body.id)
    expect([accepted.status, accepted.body?.state], accepted.text).toEqual([
      202,
      'awaiting_approval',
    ])
    return { planned: planned.body, operationId: String(accepted.body.id) }
  }

  const inQueue = async (by: Person, operationId: string) =>
    ((await by.browser.call('GET', '/api/v1/approvals')).body.items as Body[]).some(
      (i) => i.operationId === operationId,
    )

  it('is approved by somebody above only: not the giver, not the receiver, not a peer', async () => {
    const { planned, operationId } = await waiting()
    for (const by of [lead, second, helper, apiLead]) {
      const refused = await approveAs(by, planned, operationId)
      expect(refused.status, refused.text).toBeGreaterThanOrEqual(403)
      expect(refused.status).toBeLessThan(500)
      expect(await inQueue(by, operationId).catch(() => false)).toBe(false)
    }
    const peer = await approveAs(second, planned, operationId)
    expect(peer.body.code).toBe('POLICY_DENIED')
    await lead.reauth()
    const self = await lead.browser.call('POST', `/api/v1/approvals/${operationId}/approve`, {
      planHash: planned.planHash,
      acknowledgeSelfApproval: true,
    })
    expect(self.body.code).toBe('POLICY_DENIED')
    expect((await stateOf(operationId)).state).toBe('awaiting_approval')

    expect(await inQueue(boss, operationId)).toBe(true)
    const approved = await approveAs(boss, planned, operationId)
    expect(approved.status, approved.text).toBeLessThan(300)
    await drive()
    expect((await stateOf(operationId)).state).toBe('succeeded')
    expect(await bindingOf(helper.identityId, 'operator', WEB)).toBeDefined()
    await takeAway(helper.identityId, 'operator', WEB)
  })

  it('is not approved by the receiver, also when their own role reaches further than the giver’s', async () => {
    await given(owner, { identityId: outsider.identityId, roleId: 'operator', scope: PRODUCT })
    try {
      // The same person may approve the role of somebody else there.
      const other = await waiting()
      expect(await inQueue(outsider, other.operationId)).toBe(true)

      const planned = await plan(lead, {
        identityId: outsider.identityId,
        roleId: 'admin',
        scope: WEB,
      })
      expect(await rulesOf(planned), planned.text).toEqual(['access.approval-above'])
      const accepted = await applied(lead, planned.body.id)
      expect(accepted.body.state, accepted.text).toBe('awaiting_approval')
      const refused = await approveAs(outsider, planned.body, accepted.body.id)
      expect(codeOf(refused), refused.text).toEqual([403, 'POLICY_DENIED'])
      expect(await inQueue(outsider, accepted.body.id)).toBe(false)
      await drive()
      expect((await stateOf(accepted.body.id)).state).toBe('awaiting_approval')
      expect(await bindingOf(outsider.identityId, 'admin', WEB)).toBeUndefined()
    } finally {
      await takeAway(outsider.identityId, 'operator', PRODUCT)
    }
  })

  it('cannot be applied and approved in one step', async () => {
    const planned = await plan(lead, ask())
    const refused = await applied(lead, planned.body.id, {
      selfApprove: { planHash: planned.body.planHash, acknowledgeSelfApproval: true },
    })
    expect(refused.status, refused.text).toBeGreaterThanOrEqual(400)
    expect(await bindingOf(helper.identityId, 'operator', WEB)).toBeUndefined()
  })

  it('an administrator of the product needs somebody of the installation', async () => {
    const byAddress = await plan(boss, {
      email: 'outsider@example.test',
      roleId: 'operator',
      scope: PRODUCT,
    })
    const accepted = await applied(boss, byAddress.body.id)
    expect(accepted.body.state).toBe('awaiting_approval')
    expect((await approveAs(boss, byAddress.body, accepted.body.id)).body.code).toBe(
      'POLICY_DENIED',
    )
    expect((await approveAs(owner, byAddress.body, accepted.body.id)).status).toBeLessThan(300)
    await drive()
    expect((await stateOf(accepted.body.id)).state).toBe('succeeded')
    await takeAway(outsider.identityId, 'operator', PRODUCT)
  })

  it('an administrator of one environment needs somebody of the product, not of a project', async () => {
    const asked = await plan(boss, {
      email: 'outsider@example.test',
      roleId: 'admin',
      scope: PROD,
    })
    const first = await applied(boss, asked.body.id)
    expect((await approveAs(owner, asked.body, first.body.id)).status).toBeLessThan(300)
    await drive()
    expect(await bindingOf(outsider.identityId, 'admin', PROD)).toBeDefined()

    const planned = await plan(outsider, {
      email: 'helper@example.test',
      roleId: 'operator',
      scope: PROD,
    })
    expect(await rulesOf(planned), planned.text).toEqual(['access.approval-above'])
    const accepted = await applied(outsider, planned.body.id)
    for (const by of [outsider, lead, helper]) {
      expect((await approveAs(by, planned.body, accepted.body.id)).status).toBeGreaterThanOrEqual(
        403,
      )
    }
    expect((await approveAs(boss, planned.body, accepted.body.id)).status).toBeLessThan(300)
    await drive()
    expect((await stateOf(accepted.body.id)).state).toBe('succeeded')
    // The shared environment reaches the project: the next plan there names the role as held before.
    const next = await plan(lead, { ...ask(), roleId: 'viewer' })
    const page = (await lead.browser.call('GET', `/api/v1/plans/${next.body.id}`)).body
    expect(JSON.stringify(page.change.analysis.before)).toContain(PROD.environmentId)
    await takeAway(helper.identityId, 'operator', PROD)
    await takeAway(outsider.identityId, 'admin', PROD)
  })

  it('a second, wider role of the giver that manages no access changes nothing', async () => {
    await given(owner, { identityId: lead.identityId, roleId: 'operator', scope: PRODUCT })
    const { planned, operationId } = await waiting()
    expect((await approveAs(lead, planned, operationId)).body.code).toBe('POLICY_DENIED')
    expect((await approveAs(second, planned, operationId)).body.code).toBe('POLICY_DENIED')
    await takeAway(lead.identityId, 'operator', PRODUCT)
  })

  it('an approval of somebody who lost their role no longer counts when it is written', async () => {
    const { planned, operationId } = await waiting()
    expect((await approveAs(boss, planned, operationId)).status).toBeLessThan(300)
    const binding = (await bindingOf(boss.identityId, 'admin', PRODUCT)) ?? ''
    await endNow(binding)
    try {
      await drive()
      expect((await stateOf(operationId)).state).not.toBe('succeeded')
      expect(await bindingOf(helper.identityId, 'operator', WEB)).toBeUndefined()
    } finally {
      await restore(binding)
    }
  })
})

describe('what changed since the plan', () => {
  const ask = () => ({ identityId: helper.identityId, roleId: 'viewer' as const, scope: WEB_PROD })

  it('refuses the apply once the giver has no role there', async () => {
    const planned = await plan(lead, ask())
    const binding = await leadBinding()
    await endNow(binding)
    const refused = await applied(lead, planned.body.id)
    await restore(binding)
    expect(refused.status, refused.text).toBeGreaterThanOrEqual(403)
    expect(await bindingOf(helper.identityId, 'viewer', WEB_PROD)).toBeUndefined()
  })

  it('writes nothing when the giver lost the role after the apply', async () => {
    const planned = await plan(lead, ask())
    const accepted = await applied(lead, planned.body.id)
    expect(accepted.status).toBe(202)
    const binding = await leadBinding()
    await endNow(binding)
    await drive()
    await restore(binding)
    expect((await stateOf(accepted.body.id)).state).not.toBe('succeeded')
    expect(await bindingOf(helper.identityId, 'viewer', WEB_PROD)).toBeUndefined()
  })

  it('waits for a removal of the giver’s role that is under way, and then writes nothing', async () => {
    const planned = await plan(lead, ask())
    const accepted = await applied(lead, planned.body.id)
    expect(accepted.status).toBe(202)
    const binding = await leadBinding()
    let worker: Promise<void> | undefined
    await db.asSuperuser(async (c) => {
      // What the removal does: the person first, then their role; the end of it is still open.
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query('SELECT 1 FROM auth.identities WHERE identity_id = $1 FOR UPDATE', [
        lead.identityId,
      ])
      await c.query(
        `UPDATE auth.role_bindings SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
          WHERE binding_id = $1`,
        [binding],
      )
      worker = drive()
      const until = Date.now() + 20_000
      for (;;) {
        const { rows } = await c.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        )
        if (rows[0].n > 0) break
        expect(Date.now(), 'the write never waited for the removal').toBeLessThan(until)
        await new Promise((r) => setTimeout(r, 25))
      }
      await c.query('COMMIT')
    })
    await worker
    await restore(binding)
    const done = await stateOf(accepted.body.id)
    expect([done.state, done.error?.code ?? done.errorCode]).toEqual(['failed', 'GRANT_REVOKED'])
    expect(await bindingOf(helper.identityId, 'viewer', WEB_PROD)).toBeUndefined()
  })

  it('writes nothing when the database now belongs to another project', async () => {
    const move = (scope: typeof WEB | typeof API) =>
      meanwhile('UPDATE registry.targets SET project_id = $2 WHERE target_id = $1', [
        WEB_STAGE.targetId,
        scope.projectId,
      ])
    const ask = () => ({
      identityId: helper.identityId,
      roleId: 'viewer' as const,
      scope: WEB_STAGE,
    })
    const before = await plan(lead, ask())
    const planned = await plan(lead, ask())
    const accepted = await applied(lead, planned.body.id)
    expect(accepted.status).toBe(202)
    await move(API)
    try {
      expect((await applied(lead, before.body.id)).status).toBeGreaterThanOrEqual(403)
      await drive()
      expect((await stateOf(accepted.body.id)).state).not.toBe('succeeded')
      expect(await bindingOf(helper.identityId, 'viewer', WEB_STAGE)).toBeUndefined()
    } finally {
      await move(WEB)
    }
  })
})

describe('taking roles away', () => {
  it('answers a role outside like one that does not exist', async () => {
    const outside = await removal(lead, (await bindingOf(apiLead.identityId, 'admin', API)) ?? '')
    const above = await removal(lead, (await bindingOf(boss.identityId, 'admin', PRODUCT)) ?? '')
    const unknown = await removal(lead, newId('rlb', Date.now()))
    expect(codeOf(unknown)).toEqual([404, 'NOT_FOUND'])
    for (const r of [outside, above]) {
      expect({ ...r.body, requestId: '' }).toEqual({ ...unknown.body, requestId: '' })
    }
  })

  it('takes away a role inside, and the one of a service account only from above', async () => {
    const id = await given(lead, {
      identityId: helper.identityId,
      roleId: 'auditor',
      scope: WEB,
    })
    const planned = await removal(second, id)
    expect(planned.body.decision, planned.text).toBe('allow')
    expect((await applied(second, planned.body.id)).status).toBe(202)
    await drive()
    expect(await bindingOf(helper.identityId, 'auditor', WEB)).toBeUndefined()
    const service = await removal(lead, (await bindingOf(robot, 'viewer', WEB)) ?? '')
    expect([service.body.decision, await rulesOf(service)]).toEqual([
      'deny',
      ['access.within-reach'],
    ])
  })

  it('takes nothing away when the person who does it lost their role after the apply', async () => {
    const id = await given(owner, {
      identityId: helper.identityId,
      roleId: 'viewer',
      scope: WEB_PROD,
    })
    const planned = await removal(lead, id)
    expect(planned.body.decision, planned.text).toBe('allow')
    const accepted = await applied(lead, planned.body.id)
    expect(accepted.status, accepted.text).toBe(202)
    const binding = await leadBinding()
    await endNow(binding)
    try {
      await drive()
    } finally {
      await restore(binding)
    }
    const done = await stateOf(accepted.body.id)
    expect([done.state, done.error?.code ?? done.errorCode]).toEqual(['failed', 'GRANT_REVOKED'])
    expect(await bindingOf(helper.identityId, 'viewer', WEB_PROD)).toBe(id)
    await takeAway(helper.identityId, 'viewer', WEB_PROD)
  })

  it('names the live roles the person gave there, and takes none of them away', async () => {
    const id = await given(second, {
      identityId: helper.identityId,
      roleId: 'viewer',
      scope: WEB_STAGE,
    })
    const planned = await removal(owner, (await bindingOf(second.identityId, 'admin', WEB)) ?? '')
    expect(planned.body.change.analysis.rolesGiven).toMatchObject([
      { bindingId: id, identityId: helper.identityId, roleId: 'viewer', scopeKind: 'target' },
    ])
    expect(await inWords(owner, planned.body.id)).toContain('viewer on target shop/web/staging')
    // A role that gives nothing away names nothing.
    const other = await removal(owner, id)
    expect(other.body.change.analysis.rolesGiven).toBeUndefined()
    expect(await bindingOf(helper.identityId, 'viewer', WEB_STAGE)).toBe(id)
    await takeAway(helper.identityId, 'viewer', WEB_STAGE)
  })
})

describe('the roles a person gave, before the person is disabled', () => {
  it('are named with their scope for the installation, and refused to the administrator of a project', async () => {
    const scopes = [WEB, WEB_STAGE]
    const ids: string[] = []
    for (const scope of scopes) {
      ids.push(await given(second, { identityId: helper.identityId, roleId: 'viewer', scope }))
    }
    const path = `/api/v1/identities/${second.identityId}/responsibilities`
    const read = await owner.browser.call('GET', path)
    expect(read.status, read.text).toBe(200)
    expect(read.body.rolesGiven).toMatchObject({
      total: 2,
      items: [
        { bindingId: ids[1], scope: WEB_STAGE, scopeName: 'shop/web/staging' },
        { bindingId: ids[0], scope: WEB, scopeName: 'shop/web' },
      ],
    })
    expect(codeOf(await lead.browser.call('GET', path))).toEqual([403, 'PERMISSION_DENIED'])
    // One whose end passed counts no more, before anybody marks it.
    await endNow(ids[0] ?? '')
    expect((await owner.browser.call('GET', path)).body.rolesGiven).toMatchObject({
      total: 1,
      items: [{ bindingId: ids[1] }],
    })
    await restore(ids[0] ?? '')
    for (const scope of scopes) await takeAway(helper.identityId, 'viewer', scope)
    expect((await owner.browser.call('GET', path)).body.rolesGiven).toEqual({ total: 0, items: [] })
  })

  it('count beyond the hundred that are listed, and name the service accounts that hold one', async () => {
    const path = `/api/v1/identities/${owner.identityId}/responsibilities`
    const before = (await owner.browser.call('GET', path)).body.rolesGiven
    expect(before.items).toContainEqual(
      expect.objectContaining({ identityId: robot, kind: 'service', roleId: 'viewer' }),
    )
    const like = (await bindingOf(robot, 'viewer', WEB)) ?? ''
    const ids = Array.from({ length: 120 }, (_, n) => newId('rlb', now + n))
    const products = ids.map((_, n) => newId('prd', now + 1000 + n))
    await meanwhile(
      `INSERT INTO auth.role_bindings (binding_id, identity_id, role_id, scope_kind, scope_id, state, origin,
                                       created_at, created_by_operation_id)
       SELECT n.id, b.identity_id, b.role_id, 'product', n.product, 'active', b.origin, now(), b.created_by_operation_id
         FROM auth.role_bindings b, unnest($2::text[], $3::text[]) AS n (id, product) WHERE b.binding_id = $1`,
      [like, ids, products],
      ids.length,
    )
    const after = (await owner.browser.call('GET', path)).body.rolesGiven
    expect([after.total, after.items.length]).toEqual([before.total + 120, 100])
    expect(ids).toContain(after.items[0].bindingId)
    expect(after.items[0].scopeName).toBeNull()
    await meanwhile('DELETE FROM auth.role_bindings WHERE binding_id = ANY($1)', [ids], ids.length)
  })
})

describe('the plans of these roles', () => {
  it('show no email address, neither refused ones nor the roles somebody gave', async () => {
    await given(second, { identityId: helper.identityId, roleId: 'viewer', scope: WEB_STAGE })
    const about = [owner, boss, second, helper].map((p) => p.identityId)
    const ids: string[] = []
    for (const identityId of about) {
      const planned = await plan(lead, { identityId, roleId: 'viewer', scope: WEB_PROD })
      if (planned.status === 201) ids.push(planned.body.id)
    }
    const removed = await removal(boss, (await bindingOf(second.identityId, 'admin', WEB)) ?? '')
    ids.push(removed.body.id)
    expect(ids.length).toBeGreaterThan(3)
    for (const id of ids) {
      const page = await boss.browser.call('GET', `/api/v1/plans/${id}`)
      expect(page.status, page.text).toBe(200)
      expect(page.text).toContain('human #')
      expect(page.text).not.toContain('@example.test')
    }
    expect(await inWords(boss, removed.body.id)).toContain('viewer on target shop/web/staging')
    await takeAway(helper.identityId, 'viewer', WEB_STAGE)
  })
})

describe('the list of one project', () => {
  const list = async (by: Person, path: string) => by.browser.call('GET', `/api/v1${path}`)

  it('shows every role that reaches it, without an address, and what can be taken away', async () => {
    const id = await given(lead, {
      identityId: helper.identityId,
      roleId: 'viewer',
      scope: WEB_STAGE,
    })
    const page = await list(lead, `/projects/${WEB.projectId}/roles`)
    expect(page.status, page.text).toBe(200)
    expect(page.text).not.toContain('@example.test')
    const rows = (page.body.items as Body[]).map((r) => ScopeRoleSchema.parse(r))
    const who = (id: string) => rows.filter((r) => r.identity.id === id)
    expect(who(apiLead.identityId)).toEqual([])
    expect(who(outsider.identityId)).toEqual([])
    expect(who(owner.identityId)).toMatchObject([
      { givenAbove: true, givenBy: null, scopeName: null, cannotRemove: 'owner' },
    ])
    expect(who(boss.identityId)).toMatchObject([
      { givenAbove: true, scopeName: 'shop', cannotRemove: 'above' },
    ])
    expect(who(lead.identityId)).toMatchObject([{ givenAbove: false, cannotRemove: 'own' }])
    expect(who(second.identityId)).toMatchObject([{ scopeName: 'shop/web', cannotRemove: null }])
    expect(who(robot)).toMatchObject([{ cannotRemove: 'service_account' }])
    expect(rows.find((r) => r.bindingId === id)).toMatchObject({
      scopeName: 'shop/web/staging',
      givenBy: { identityId: lead.identityId, stillManages: true },
      cannotRemove: null,
    })
    // The list says what the plan then does.
    for (const row of rows) {
      const planned = await removal(lead, row.bindingId)
      expect(planned.body.decision === 'allow', `${row.identity.label} ${row.roleId}`).toBe(
        row.cannotRemove === null,
      )
    }
    // Page by page it is the same list.
    const paged: string[] = []
    let cursor: string | null = null
    do {
      const next: Body = await list(
        lead,
        `/projects/${WEB.projectId}/roles?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`,
      )
      expect(next.status, next.text).toBe(200)
      paged.push(...next.body.items.map((r: Body) => r.bindingId))
      cursor = next.body.nextCursor
    } while (cursor !== null)
    expect(paged).toEqual(rows.map((r) => r.bindingId))
    await takeAway(helper.identityId, 'viewer', WEB_STAGE)
  })

  it('is for whoever manages access there', async () => {
    for (const [by, path, status] of [
      [helper, `/projects/${WEB.projectId}/roles`, 403],
      [apiLead, `/projects/${WEB.projectId}/roles`, 404],
      [lead, `/products/${PRODUCT.productId}/roles`, 404],
      [boss, `/products/${PRODUCT.productId}/roles`, 200],
      [boss, `/projects/${API.projectId}/roles`, 200],
      [boss, `/products/${OTHER.productId}/roles`, 404],
      [owner, `/products/${OTHER.productId}/roles`, 200],
    ] as const) {
      expect((await list(by, path)).status, path).toBe(status)
    }
  })
})

describe('finding a person by their address', () => {
  const ask = (email: string) => ({ email, roleId: 'viewer' as const, scope: WEB })
  const failures = async () =>
    Number(
      (
        await db.asSuperuser((c) =>
          c.query('SELECT coalesce(sum(failures), 0)::int AS n FROM auth.rate_limits'),
        )
      ).rows[0]?.n,
    )

  it('answers the same for an unknown, an invited and a disabled person, then slows down', async () => {
    const found = await plan(second, ask('outsider@example.test'))
    expect(found.status, found.text).toBe(201)
    const before = await failures()
    // Outside one's own scopes the address is not even looked at.
    const outside = await plan(second, { ...ask('nobody@example.test'), scope: API })
    expect(outside.status).toBe(404)
    expect(await failures()).toBe(before)

    const answers = []
    for (const email of ['nobody@example.test', 'gone@example.test', 'invited@example.test']) {
      const r = await plan(second, ask(email))
      expect(codeOf(r), email).toEqual([404, 'NOT_FOUND'])
      answers.push({ ...r.body, requestId: '' })
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1)
    // Counted for the person and for the client address.
    expect(await failures()).toBe(before + 6)

    // From the third miss on every further try waits, also for an address that exists.
    const limited = await plan(second, ask('outsider@example.test'))
    expect(codeOf(limited)).toEqual([429, 'RATE_LIMITED'])
    expect(limited.body.details.retryAfterSeconds).toBeGreaterThan(0)
    // Another person at the same client address and the sign-in go on.
    expect((await plan(lead, ask('outsider@example.test'))).status).toBe(201)
    await second.reauth()
  })

  it('wants the person named exactly once', async () => {
    const both = await plan(lead, {
      ...ask('outsider@example.test'),
      identityId: helper.identityId,
    })
    const none = await plan(lead, { roleId: 'viewer', scope: WEB })
    expect([codeOf(both), codeOf(none)]).toEqual([
      [422, 'VALIDATION_FAILED'],
      [422, 'VALIDATION_FAILED'],
    ])
  })
})
