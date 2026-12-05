import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, newUlid, systemClock } from '@exponetdb/kernel'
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
import {
  enrollFromLink,
  enrollOwner,
  ORIGIN,
  type Person,
  placeTarget,
  registryWorld,
  storeOf,
  type World,
} from './support/node-world.ts'

/**
 * Maturation UXT-1 F-07 and F-08 over the real public app on PostgreSQL 17:
 * the project-level migration reads (lint, stream, stored bundles and their
 * files) and the Draft-mode SQL classification for every role. A caller whose
 * bindings cover the project, or at least one of its targets with
 * `migrations.read`, may read them; a caller with neither gets the same
 * refusal as before (NOT_FOUND for a concealed project), so nothing about the
 * project's existence leaks. People: the owner (global), Alice (developer on
 * the project), Bob (developer on the staging target only), Carl (developer
 * on the production target only), Vic (viewer, global), Nora (developer on
 * another product only), and an agent's API key restricted to nonprod (still
 * refused at the project, with and without `migrations.read`).
 */
let db: MigratedTestDatabase
let keyring: Keyring
let app: ReturnType<typeof createPublicApp>
let registry: KindRegistry
let world: World
let owner: Person
let alice: Person
let bob: Person
let vic: Person
let carl: Person
let nora: Person
let noMigrationsKey = ''
let account = ''
let accountKey = ''
let nonprodTarget = ''
let prodTarget = ''
const BUNDLE_ID = newUlid(Date.now())
const DEFAULTS = {
  lockTimeout: '5s',
  statementTimeout: '15m',
  role: 'owner',
  searchPath: ['public'],
}

function bundle(id: string) {
  return {
    directory: `${id}_add-invoices`,
    files: {
      'migration.yaml': [
        'schema: exponetdb.migration/v1',
        `id: ${id}`,
        'name: add-invoices',
        'description: "Adds the invoices table the billing screen reads."',
        'dependsOn: []',
        'execution:',
        '  transactional: true',
        'compatibility:',
        '  declared: additive',
        'verification:',
        '  expectations: auto',
        '  runtimeChecks: verify.sql',
        '',
      ].join('\n'),
      'up.sql': 'CREATE TABLE public.invoices (id bigint PRIMARY KEY);\n',
      'verify.sql': "SELECT to_regclass('public.invoices') IS NOT NULL AS ok;\n",
    },
  }
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_http_mig_authoring')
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
  const request = (input: string, init: RequestInit) => app.request(input, init)
  owner = await enrollOwner(db, request)
  registry = new KindRegistry(
    workerKinds({ store: worker, keyring }, { clock: systemClock }, db.installationId),
  )
  world = await registryWorld(db)
  nonprodTarget = await placeTarget(db, world, 'nonprod')
  prodTarget = await placeTarget(db, world, 'prod')
  alice = await invitePerson('alice@example.test', 'developer', {
    kind: 'project',
    projectId: world.projectId,
  })
  bob = await invitePerson('bob@example.test', 'developer', {
    kind: 'target',
    targetId: nonprodTarget,
  })
  vic = await invitePerson('vic@example.test', 'viewer', { kind: 'global' })
  carl = await invitePerson('carl@example.test', 'developer', {
    kind: 'target',
    targetId: prodTarget,
  })
  // Nora holds a role only on another product's target: this project stays concealed from her.
  const other = await registryWorld(db)
  const elsewhere = await placeTarget(db, other, 'nonprod')
  nora = await invitePerson('nora@example.test', 'developer', {
    kind: 'target',
    targetId: elsewhere,
  })
  account = await serviceAccount('agent', 'developer')
  accountKey = await apiKey(account, ['migrations.read', 'targets.read'], ['nonprod'])
  noMigrationsKey = await apiKey(account, ['targets.read'], ['nonprod'])
  // A stored bundle of the project, ingested by the owner.
  await owner.reauth()
  const ingested = await owner.browser.call('POST', `/api/v1/projects/${world.projectId}/bundles`, {
    bundles: [bundle(BUNDLE_ID)],
    defaults: DEFAULTS,
  })
  expect(ingested.status, ingested.text).toBe(200)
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

async function bindRole(identityId: string, roleId: string, scope: object) {
  await owner.reauth()
  const planned = await owner.browser.call('POST', '/api/v1/role-bindings', {
    identityId,
    roleId,
    scope,
  })
  expect(planned.status, planned.text).toBe(201)
  await owner.reauth()
  const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  await drive()
}

async function invitePerson(email: string, roleId: string, scope: object): Promise<Person> {
  await owner.reauth()
  const invited = await owner.browser.call('POST', '/api/v1/identities', { email })
  expect(invited.status, invited.text).toBe(201)
  const person = await enrollFromLink(
    (input, init) => app.request(input, init),
    invited.body.invitation.link,
  )
  await bindRole(person.identityId, roleId, scope)
  return person
}

async function serviceAccount(name: string, roleId: string): Promise<string> {
  await owner.reauth()
  const created = await owner.browser.call('POST', '/api/v1/service-accounts', {
    displayName: name,
  })
  expect(created.status, created.text).toBe(201)
  await bindRole(String(created.body.id), roleId, { kind: 'global' })
  return String(created.body.id)
}

async function apiKey(id: string, scopes: string[], tiers: ('prod' | 'nonprod')[]) {
  await owner.reauth()
  const key = await owner.browser.call('POST', `/api/v1/service-accounts/${id}/api-keys`, {
    scopes,
    restrictions: { tiers, targets: { kind: 'all' } },
    lifetimeDays: 30,
  })
  expect(key.status, key.text).toBe(201)
  return String(key.body.secret)
}

async function bearer(token: string, path: string, method = 'GET', body?: unknown) {
  const response = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return {
    status: response.status,
    // biome-ignore lint/suspicious/noExplicitAny: a parsed JSON body, asserted by each test.
    body: (text.length === 0 ? undefined : JSON.parse(text)) as any,
  }
}

const lint = (who: Person) =>
  who.browser.call('POST', `/api/v1/projects/${world.projectId}/migrations/lint`, {
    bundles: [bundle(newUlid(Date.now()))],
    defaults: DEFAULTS,
  })
const classify = (who: Person) =>
  who.browser.call('POST', '/api/v1/sql/classifications', { sql: 'SELECT 1;' })
const bundleRead = (who: Person) =>
  who.browser.call('GET', `/api/v1/projects/${world.projectId}/bundles/${BUNDLE_ID}`)
const fileRead = (who: Person) =>
  who.browser.call(
    'GET',
    `/api/v1/projects/${world.projectId}/bundles/${BUNDLE_ID}/revisions/1/files/up.sql`,
  )

describe('project-level migration reads per role (F-07, F-08)', () => {
  it('lets every role with migrations.read on the project or one of its targets lint, classify and read the bundle', async () => {
    for (const [name, who] of [
      ['owner', owner],
      ['alice (project developer)', alice],
      ['bob (staging only)', bob],
      ['carl (production only)', carl],
      ['vic (viewer)', vic],
    ] as const) {
      const l = await lint(who)
      expect(l.status, `${name} lint: ${l.text}`).toBe(200)
      const c = await classify(who)
      expect(c.status, `${name} classify: ${c.text}`).toBe(200)
      const b = await bundleRead(who)
      expect(b.status, `${name} bundle: ${b.text}`).toBe(200)
      const f = await fileRead(who)
      expect(f.status, `${name} file: ${f.text}`).toBe(200)
    }
  })

  it('shows the staging developer the finding that will block production', async () => {
    const l = await lint(bob)
    const findings = (
      l.body.bundles as { findings: { rule: string; blocking: boolean; level: string }[] }[]
    ).flatMap((b) => b.findings)
    // The project lint has no target and assumes production, the strictest tier.
    expect(findings.find((f) => f.rule === 'table_without_grant')).toMatchObject({
      blocking: true,
      level: 'error',
    })
  })

  it('conceals the project from a person with no binding in it, exactly as before', async () => {
    const l = await lint(nora)
    expect(l.status, l.text).toBe(404)
    expect(l.body.code).toBe('NOT_FOUND')
    expect((await bundleRead(nora)).status).toBe(404)
    expect((await fileRead(nora)).status).toBe(404)
    // Classification is installation-level: Nora holds migrations.read on a target elsewhere.
    expect((await classify(nora)).status).toBe(200)
  })

  it('keeps refusing project reads to an agent key restricted to nonprod, as before', async () => {
    // A delegation restricted to a tier never addresses a project (resources.md): no fallback.
    const path = `/api/v1/projects/${world.projectId}/migrations/lint`
    const body = { bundles: [bundle(newUlid(Date.now()))], defaults: DEFAULTS }
    const refused = await bearer(accountKey, path, 'POST', body)
    expect([403, 404]).toContain(refused.status)
    expect(
      (await bearer(accountKey, `/api/v1/projects/${world.projectId}/bundles/${BUNDLE_ID}`)).status,
    ).not.toBe(200)
    expect((await bearer(noMigrationsKey, path, 'POST', body)).status).not.toBe(200)
  })
})

describe('discarding a pending bundle over REST (F-10)', () => {
  const discard = (who: Person, body: object = {}) =>
    who.browser.call(
      'POST',
      `/api/v1/projects/${world.projectId}/bundles/${BUNDLE_ID}/discard`,
      body,
    )

  it('is refused without migrations.plan, concealed outside the project, and allowed to the staging developer with an audit event', async () => {
    const viewer = await discard(vic)
    expect(viewer.status, viewer.text).toBe(403)
    const outsider = await discard(nora)
    expect(outsider.status, outsider.text).toBe(404)
    const ok = await discard(bob, { reason: 'Replaced by a corrected bundle.' })
    expect(ok.status, ok.text).toBe(200)
    expect(ok.body).toMatchObject({ migrationId: BUNDLE_ID, revision: 1, status: 'discarded' })
    const again = await discard(bob)
    expect(again.body).toMatchObject({ status: 'unchanged' })
    const { rows } = await storeOf(db, 'exdb_worker').query(
      'test.discard.audit',
      `SELECT count(*)::int AS n FROM audit.audit_events
        WHERE action = 'migration.bundle.discarded' AND (event::jsonb)->'refs'->'migrationIds' ? $1`,
      [BUNDLE_ID],
    )
    expect(rows[0]?.int('n')).toBe(1)
  })
})
