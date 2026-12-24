import {
  DisableIdentityRequestSchema,
  ResponsibilitiesSchema,
  ServiceAccountViewSchema,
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
 * What a person leaves behind, over the real public app on PostgreSQL 17:
 * disabling somebody asks for a decision about their service accounts and the
 * keys they set up, and the keys then do what was decided. The rules in detail
 * are in `packages/auth/test/responsibilities.int.test.ts`.
 */

let db: MigratedTestDatabase
let keyring: Keyring
let app: ReturnType<typeof createPublicApp>
let owner: Person
let registry: KindRegistry

// biome-ignore lint/suspicious/noExplicitAny: a parsed JSON body, asserted by each test.
type Body = any

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_http_responsibilities')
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

async function bindRole(identityId: string, roleId: string, scope: object, by: Person = owner) {
  await by.reauth()
  const planned = await by.browser.call('POST', '/api/v1/role-bindings', {
    identityId,
    roleId,
    scope,
  })
  expect(planned.status, planned.text).toBe(201)
  await by.reauth()
  const applied = await by.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  await drive()
}

async function invitePerson(email: string, roleId: string): Promise<Person> {
  await owner.reauth()
  const invited = await owner.browser.call('POST', '/api/v1/identities', { email })
  expect(invited.status, invited.text).toBe(201)
  const person = await enrollFromLink(
    (input, init) => app.request(input, init),
    invited.body.invitation.link,
  )
  await bindRole(person.identityId, roleId, { kind: 'global' })
  return person
}

async function bearer(token: string | undefined, path: string, method = 'GET') {
  const response = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  })
  const text = await response.text()
  return {
    status: response.status,
    body: (text.length === 0 ? undefined : JSON.parse(text)) as Body,
    text,
  }
}

/** An account `person` set up and answers for, with one key they saw. */
async function accountOf(person: Person, name: string, roleId = 'viewer') {
  await person.reauth()
  const created = await person.browser.call('POST', '/api/v1/service-accounts', {
    displayName: name,
  })
  expect(created.status, created.text).toBe(201)
  const id = String(created.body.id)
  await bindRole(id, roleId, { kind: 'global' })
  await person.reauth()
  const key = await person.browser.call('POST', `/api/v1/service-accounts/${id}/api-keys`, {
    scopes: ['targets.read'],
    restrictions: { tiers: ['nonprod'], targets: { kind: 'all' } },
    lifetimeDays: 30,
  })
  expect(key.status, key.text).toBe(201)
  return { id, keyId: String(key.body.apiKey?.id ?? key.body.id), secret: String(key.body.secret) }
}

const works = async (secret: string) => (await bearer(secret, '/api/v1/targets')).status === 200

async function disable(person: Person, body: object) {
  await owner.reauth()
  return owner.browser.call('POST', `/api/v1/identities/${person.identityId}/disable`, body)
}

describe('what a person leaves behind', () => {
  it('disabling refuses until every account and key is decided, then does exactly that', async () => {
    const lead = await invitePerson('lead@example.test', 'admin')
    const next = await invitePerson('next@example.test', 'admin')
    const kept = await accountOf(lead, 'Deployments')
    const ended = await accountOf(lead, 'Reports')

    const list = await owner.browser.call(
      'GET',
      `/api/v1/identities/${lead.identityId}/responsibilities`,
    )
    expect(list.status, list.text).toBe(200)
    const left = ResponsibilitiesSchema.parse(list.body)
    expect(left.serviceAccounts.map((a) => a.id).sort()).toEqual([kept.id, ended.id].sort())
    expect(left.credentials.map((c) => c.id).sort()).toEqual([kept.keyId, ended.keyId].sort())
    expect(list.text).not.toContain(kept.secret)

    const refused = await disable(lead, {})
    expect([refused.status, refused.body.code]).toEqual([409, 'RESPONSIBILITIES_OPEN'])
    expect(refused.body.details).toMatchObject({ serviceAccounts: 2, credentials: 2 })
    expect((await lead.browser.call('GET', '/api/v1/me')).status).toBe(200)
    expect([await works(kept.secret), await works(ended.secret)]).toEqual([true, true])

    const done = await disable(
      lead,
      DisableIdentityRequestSchema.parse({
        serviceAccounts: [
          {
            serviceAccountId: kept.id,
            action: 'transfer',
            responsibleIdentityId: next.identityId,
          },
          { serviceAccountId: ended.id, action: 'end' },
        ],
        credentials: [{ id: kept.keyId, action: 'keep' }],
      }),
    )
    expect(done.status, done.text).toBe(200)
    expect((await lead.browser.call('GET', '/api/v1/me')).body.code).toBe('SESSION_EXPIRED')
    expect([await works(kept.secret), await works(ended.secret)]).toEqual([true, false])
    const account = await owner.browser.call('GET', `/api/v1/service-accounts/${kept.id}`)
    expect(ServiceAccountViewSchema.parse(account.body)).toMatchObject({
      responsibleIdentityId: next.identityId,
      responsibleState: 'active',
    })
  })

  it('a stolen account: one request ends the person and everything they hold, and can be repeated', async () => {
    const stolen = await invitePerson('stolen@example.test', 'admin')
    const account = await accountOf(stolen, 'Backups')
    for (let i = 0; i < 2; i++) {
      const done = await disable(stolen, { endEverything: true })
      expect([done.status, done.body.state], done.text).toEqual([200, 'disabled'])
      expect(await works(account.secret)).toBe(false)
    }
    expect((await stolen.browser.call('GET', '/api/v1/me')).status).toBe(401)
  })

  it('names the live roles the person gave to others, which stay also when everything is ended', async () => {
    const giver = await invitePerson('giver@example.test', 'admin')
    const holder = await invitePerson('holder@example.test', 'viewer')
    const gone = await invitePerson('gone@example.test', 'viewer')
    const given = async () => {
      const read = await owner.browser.call(
        'GET',
        `/api/v1/identities/${giver.identityId}/responsibilities`,
      )
      return ResponsibilitiesSchema.parse(read.body).rolesGiven
    }
    // The roles the owner gave, also to the giver, are none of theirs.
    expect(await given()).toEqual({ total: 0, items: [] })
    await bindRole(holder.identityId, 'auditor', { kind: 'global' }, giver)
    await bindRole(holder.identityId, 'developer', { kind: 'global' }, giver)
    await bindRole(gone.identityId, 'auditor', { kind: 'global' }, giver)
    expect((await given()).total).toBe(3)
    expect((await disable(gone, {})).status).toBe(200)

    const before = await given()
    expect(before).toMatchObject({
      total: 2,
      items: [
        { identityId: holder.identityId, kind: 'human', roleId: 'developer', scopeName: null },
        { identityId: holder.identityId, roleId: 'auditor', scopeName: null, expiresAt: null },
      ],
    })
    // Nothing waits for a decision about them, and nothing ends them.
    expect((await disable(giver, { endEverything: true })).status).toBe(200)
    expect(await given()).toEqual(before)
    const me = await holder.browser.call('GET', '/api/v1/me')
    expect(me.status).toBe(200)
    expect(me.text).toContain('"developer"')

    // One that was taken away is not listed any more.
    await owner.reauth()
    const removal = await owner.browser.call(
      'DELETE',
      `/api/v1/role-bindings/${before.items[0]?.bindingId}`,
    )
    expect(removal.status, removal.text).toBe(201)
    await owner.reauth()
    await owner.browser.call('POST', `/api/v1/plans/${removal.body.id}/apply`, {})
    await drive()
    expect((await given()).items.map((r) => r.roleId)).toEqual(['auditor'])
  })

  it('what a person leaves behind is read only with access.read; an owner is ended only by an owner', async () => {
    const admin = await invitePerson('admin3@example.test', 'admin')
    const viewer = await invitePerson('viewer3@example.test', 'viewer')
    const path = `/api/v1/identities/${admin.identityId}/responsibilities`
    const refused = await viewer.browser.call('GET', path)
    expect([refused.status, refused.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    await admin.reauth()
    const upward = await admin.browser.call(
      'POST',
      `/api/v1/identities/${owner.identityId}/disable`,
      { endEverything: true },
    )
    expect(upward.status).toBe(403)
    expect((await owner.browser.call('GET', '/api/v1/me')).status).toBe(200)
  })

  it('naming another person needs access.manage, a fresh sign-in and somebody who holds the roles', async () => {
    const lead = await invitePerson('lead2@example.test', 'admin')
    const viewer = await invitePerson('viewer2@example.test', 'viewer')
    const auditor = await invitePerson('auditor2@example.test', 'auditor')
    const account = await accountOf(lead, 'Imports', 'auditor')
    const path = `/api/v1/service-accounts/${account.id}/responsible`

    await viewer.reauth()
    const denied = await viewer.browser.call('POST', path, {
      responsibleIdentityId: viewer.identityId,
    })
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED'])

    await owner.reauth()
    const weaker = await owner.browser.call('POST', path, {
      responsibleIdentityId: viewer.identityId,
    })
    expect([weaker.status, weaker.body.code]).toEqual([409, 'RESPONSIBLE_NOT_ELIGIBLE'])
    expect(weaker.body.details.reason).toBe('missing_permissions')

    const changed = await owner.browser.call('POST', path, {
      responsibleIdentityId: auditor.identityId,
    })
    expect(changed.status, changed.text).toBe(200)
    expect(await works(account.secret)).toBe(true)

    const listed = await owner.browser.call('GET', '/api/v1/service-accounts?leftBehind=only')
    expect(listed.body.items.map((a: Body) => a.id)).not.toContain(account.id)
  })
})
