import { bootstrapOwner, totpCodeAt } from '@exponetdb/auth'
import { SoftAuthenticator } from '@exponetdb/auth/testing'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, systemClock } from '@exponetdb/kernel'
import { createLogger, MetricsRegistry } from '@exponetdb/observability'
import { KindRegistry, processNextOperation } from '@exponetdb/operations'
import {
  clusterBootstrapStatements,
  databaseBootstrapStatements,
  passwordStatements,
  ROLE_NAMES,
} from '@exponetdb/postgres'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import {
  createDatabase,
  loginPassword,
  provisionRoles,
  runAsSuperuser,
  serverFor,
  testTargets,
} from '@exponetdb/testkit'
import { Secret } from 'otpauth'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { codeVersion, composeAccess, POLICY_RULES, workerKinds } from '../src/composition/access.ts'
import { type ObservationTasks, workerObservation } from '../src/composition/registry.ts'
import type { ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'

/**
 * The declared tier of clusters and the tier-aware `registry.manage`
 * (OD-22, extended by the owner on 2026-10-13; authorization.md §5.1), over
 * HTTP against a real PostgreSQL 17 Control Store and a PostgreSQL 17
 * target:
 *
 * - the cluster view shows the declared tier (null until declared);
 * - a person whose registry authority is a nonprod environment binding
 *   cannot declare a tier, cannot place a database of a cluster declared
 *   prod (or undeclared) even into the nonprod environment, and can place
 *   one of a cluster declared nonprod into it;
 * - a CLI grant for nonprod only cannot declare a tier or record a
 *   database of a production cluster, and can on a cluster declared nonprod;
 * - the owner's existing untiered bindings (global) and a CLI grant for
 *   both tiers keep working: production authority;
 * - a cluster keeps its own tier where it is read through a node: a server is
 *   production as soon as one of its clusters is, by a target or a declaration.
 */
const ORIGIN = 'https://db.example.test'
const RP_ID = 'db.example.test'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36'
const PASSWORD = 'tangerine fjord radiator 42'
const CLI_REDIRECT = 'http://127.0.0.1:51234/callback'
const CLI_SCOPES = ['targets.read', 'nodes.read', 'nodes.plan', 'registry.manage']
const pg17 = serverFor(17)
const slug = `tier${Date.now().toString(36)}`

let db: MigratedTestDatabase
let app: ReturnType<typeof createPublicApp>
let keyring: Keyring
let kinds: KindRegistry
let observation: ObservationTasks

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_http_registry_tier')
  const parsed = parseKeyring(generateKeyringText('test-key'))
  if (!parsed.ok) throw new Error('keyring')
  keyring = parsed.value
  const serve = db.store('exdb_serve')
  const worker = db.store('exdb_worker')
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
  const access = composeAccess(config, { store: serve, keyring }, { clock: systemClock })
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
  const list = workerKinds({ store: worker, keyring }, { clock: systemClock }, db.installationId)
  kinds = new KindRegistry(list)
  observation = workerObservation(
    { store: worker, keyring, clock: systemClock, installationId: db.installationId },
    list,
    POLICY_RULES,
    codeVersion(),
    createLogger({ role: 'worker', level: 'warn', write: () => undefined }),
  )
  await provisionRoles(pg17, {
    roles: ROLE_NAMES,
    cluster: (v) => clusterBootstrapStatements(v),
    passwords: (v) => passwordStatements(v),
  })
}, 120_000)

afterAll(async () => {
  await db?.drop()
})

class Browser {
  readonly jar = new Map<string, string>()

  async call(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { 'user-agent': UA }
    if (this.jar.size > 0) headers['cookie'] = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
    if (method !== 'GET') {
      headers['origin'] = ORIGIN
      const csrf = this.jar.get('__Host-exdb_csrf')
      if (csrf !== undefined) headers['x-csrf-token'] = csrf
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const index = (pair ?? '').indexOf('=')
      const name = (pair ?? '').slice(0, index)
      if (/max-age=0/i.test(line)) this.jar.delete(name)
      else this.jar.set(name, (pair ?? '').slice(index + 1))
    }
    const text = await response.text()
    return {
      status: response.status,
      body: text.length === 0 ? undefined : JSON.parse(text),
      text,
      response,
    }
  }
}

interface Person {
  readonly browser: Browser
  readonly authenticator: SoftAuthenticator
}

/** A person completes enrollment from a one-time link (passkey, password, TOTP). */
async function enrollWithLink(link: string): Promise<Person> {
  const browser = new Browser()
  const token = new URL(link).hash.replace('#token=', '')
  expect((await browser.call('POST', '/auth/enrollment/redeem', { token })).status).toBe(200)
  const options = await browser.call('POST', '/auth/enrollment/passkey/options', {})
  const authenticator = new SoftAuthenticator(
    new Uint8Array(Buffer.from(options.body.user.id, 'base64url')),
  )
  const credential = authenticator.register({
    challenge: options.body.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  })
  await browser.call('POST', '/auth/enrollment/passkey', { credential, label: 'Laptop' })
  await browser.call('POST', '/auth/enrollment/password', { password: PASSWORD })
  const setup = await browser.call('POST', '/auth/enrollment/totp/options', {})
  const secret = Secret.fromBase32(setup.body.secret).bytes
  await browser.call('POST', '/auth/enrollment/totp', { code: totpCodeAt(secret, Date.now()) })
  expect((await browser.call('POST', '/auth/enrollment/complete', {})).status).toBe(200)
  return { browser, authenticator }
}

async function reauth(person: Person) {
  const options = await person.browser.call('POST', '/auth/reauth/passkey/options', {})
  const credential = person.authenticator.assert({
    challenge: options.body.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  })
  expect((await person.browser.call('POST', '/auth/reauth/passkey', { credential })).status).toBe(
    200,
  )
}

// One pool for the worker, not one per call: a pool per `drive` iteration was never closed and used up
// the role's connection limit (SQLSTATE 53300 late in a full run).
let worker: ReturnType<typeof db.store> | undefined
const workerStore = () => {
  worker ??= db.store('exdb_worker')
  return worker
}

async function drive() {
  for (let i = 0; i < 20; i++) {
    const r = await processNextOperation(workerStore(), {
      workerId: newId('prc', Date.now()),
      kinds,
      clock: systemClock,
    })
    if (r.status === 'idle') return
  }
}

/** Plan through a route, apply as the planner, let the worker execute. */
async function planAndApply(person: Person, path: string, body: unknown, withReauth = false) {
  const planned = await person.browser.call('POST', path, body)
  expect([planned.status, planned.body?.code], planned.text).toEqual([201, undefined])
  if (withReauth) await reauth(person)
  const applied = await person.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect([applied.status, applied.body?.code], applied.text).toEqual([202, undefined])
  await drive()
  return { plan: planned.body, operation: applied.body }
}

async function form(path: string, fields: Record<string, string>) {
  const response = await app.request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  })
  const text = await response.text()
  return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) }
}

/** The first-party CLI's loopback sign-in for the owner, consented for the given tiers. */
async function cliToken(tiers: ('prod' | 'nonprod')[]): Promise<string> {
  await reauth(owner)
  const verifier =
    'v'.repeat(20) + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const challenge = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  ).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'exponetdb-cli',
    redirect_uri: CLI_REDIRECT,
    scope: CLI_SCOPES.join(' '),
    state: 'cli-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/api`,
  })
  const authorize = await owner.browser.call('GET', `/oauth/authorize?${query.toString()}`)
  const location = authorize.response.headers.get('location') ?? ''
  const request = location.slice(location.indexOf('#request=') + '#request='.length)
  expect((await owner.browser.call('POST', '/auth/oauth/consent/view', { request })).status).toBe(
    200,
  )
  const decided = await owner.browser.call('POST', '/auth/oauth/consent', {
    request,
    decision: 'allow',
    scopes: CLI_SCOPES,
    tiers,
    lifetimeDays: 30,
    ...(tiers.includes('prod') ? { acknowledgeProduction: true } : {}),
  })
  expect(decided.status, decided.text).toBe(200)
  const redirect = new URL(decided.body.redirectTo)
  const issued = await form('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: 'exponetdb-cli',
    code: redirect.searchParams.get('code') ?? '',
    redirect_uri: CLI_REDIRECT,
    code_verifier: verifier,
  })
  expect(issued.status).toBe(200)
  return issued.body.access_token
}

async function cli(token: string, method: string, path: string, body?: unknown, key?: string) {
  const response = await app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(key === undefined ? {} : { 'idempotency-key': key }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text), text }
}

/** A new database of the target cluster, prepared for registration. */
async function newDatabase(label: string): Promise<string> {
  const name = await createDatabase(pg17, label)
  await runAsSuperuser(pg17, name, databaseBootstrapStatements(name))
  return name
}

async function databaseId(name: string): Promise<string> {
  const dbs = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}/databases`)
  return dbs.body.items.find((d: { name: string }) => d.name === name).id
}

let owner: Person
let colleague: Person
const ids = { product: '', staging: '', qa: '', production: '', project: '', cluster: '' }
const tokens = { nonprod: '', both: '' }

async function declare(tier: 'prod' | 'nonprod') {
  await planAndApply(
    owner,
    `/api/v1/clusters/${ids.cluster}/declared-tier`,
    { declaredTier: tier },
    true,
  )
  const cluster = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}`)
  expect(cluster.body.declaredTier).toBe(tier)
}

describe('declared cluster tier and tier-aware registry.manage over REST', () => {
  it('builds the registry and a confirmed, undeclared cluster as the owner (untiered global binding)', async () => {
    const issued = await bootstrapOwner(
      {
        store: db.store('exdb_serve'),
        clock: systemClock,
        config: { publicOrigin: ORIGIN, rpId: RP_ID, rpName: 'ExponetDB' },
        channel: undefined,
      },
      { email: 'owner@example.test', reissue: false },
    )
    owner = await enrollWithLink(issued.link)
    await planAndApply(owner, '/api/v1/products', { slug, displayName: 'Acme' })
    const products = await owner.browser.call('GET', '/api/v1/products')
    ids.product = products.body.items.find((p: { slug: string }) => p.slug === slug).id
    await planAndApply(owner, `/api/v1/products/${ids.product}/environments`, {
      slug: 'staging',
      displayName: 'Staging',
      tier: 'nonprod',
    })
    await planAndApply(owner, `/api/v1/products/${ids.product}/environments`, {
      slug: 'qa',
      displayName: 'QA',
      tier: 'nonprod',
    })
    await planAndApply(owner, `/api/v1/products/${ids.product}/environments`, {
      slug: 'production',
      displayName: 'Production',
      tier: 'prod',
      evidenceFrom: 'staging',
    })
    const envs = await owner.browser.call('GET', `/api/v1/products/${ids.product}/environments`)
    for (const e of envs.body.items) {
      if (e.slug === 'staging') ids.staging = e.id
      if (e.slug === 'qa') ids.qa = e.id
      if (e.slug === 'production') ids.production = e.id
    }
    await planAndApply(owner, '/api/v1/projects', {
      product: slug,
      slug: 'platform',
      displayName: 'Platform',
    })
    ids.project = (
      await owner.browser.call('GET', `/api/v1/projects?product=${slug}`)
    ).body.items[0].id
    await planAndApply(
      owner,
      '/api/v1/clusters',
      {
        displayName: 'pg17 tier',
        caBundle: testTargets().caPem,
        endpoints: [
          {
            kind: 'private',
            host: '127.0.0.1',
            port: pg17.port,
            tlsServerName: testTargets().serverName,
            label: 'direct',
          },
        ],
      },
      true,
    )
    ids.cluster = (await owner.browser.call('GET', '/api/v1/clusters')).body.items[0].id
    const submit = async (role: 'observer' | 'migrator' | 'reader') => {
      const r = await owner.browser.call(
        'POST',
        `/api/v1/clusters/${ids.cluster}/credentials/${role}`,
        { password: loginPassword(ROLE_NAMES[role]) },
      )
      expect(r.status, r.text).toBe(202)
    }
    await reauth(owner)
    await submit('observer')
    await observation.verifyCredentials()
    await planAndApply(owner, `/api/v1/clusters/${ids.cluster}/confirm`, {}, true)
    await reauth(owner)
    await submit('migrator')
    await submit('reader')
    await observation.verifyCredentials()
    // The cluster view carries the declared tier: undeclared until a person declares it.
    const cluster = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}`)
    expect(cluster.body).toMatchObject({ state: 'active', declaredTier: null, derivedTier: null })
    const list = await owner.browser.call('GET', '/api/v1/clusters')
    expect(list.body.items[0].declaredTier).toBeNull()
  })

  it('gives a colleague registry.manage on the staging environment only (nonprod authority)', async () => {
    await reauth(owner)
    const invited = await owner.browser.call('POST', '/api/v1/identities', {
      email: 'colleague@example.test',
      displayName: 'Colleague',
    })
    expect(invited.status, invited.text).toBe(201)
    colleague = await enrollWithLink(invited.body.invitation.link)
    const planned = await owner.browser.call('POST', '/api/v1/role-bindings', {
      identityId: invited.body.identity.id,
      roleId: 'admin',
      scope: { kind: 'environment', environmentId: ids.staging },
    })
    expect(planned.status, planned.text).toBe(201)
    await reauth(owner)
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.status, applied.text).toBe(202)
    await drive()
    tokens.nonprod = await cliToken(['nonprod'])
    tokens.both = await cliToken(['nonprod', 'prod'])
  })

  it('refuses a declared tier to nonprod authority: the colleague and a nonprod-only CLI grant', async () => {
    const path = `/api/v1/clusters/${ids.cluster}/declared-tier`
    for (const tier of ['prod', 'nonprod']) {
      const byColleague = await colleague.browser.call('POST', path, { declaredTier: tier })
      expect([byColleague.status, byColleague.body.code]).toEqual([403, 'PERMISSION_DENIED'])
      const byCli = await cli(tokens.nonprod, 'POST', path, { declaredTier: tier })
      expect([byCli.status, byCli.body.code]).toEqual([403, 'TIER_NOT_PERMITTED'])
    }
    // A CLI grant for both tiers (the untiered registry.manage scope) plans it.
    const planned = await cli(tokens.both, 'POST', path, { declaredTier: 'nonprod' })
    expect([planned.status, planned.body.kind], planned.text).toEqual([
      201,
      'registry.cluster.declare_tier',
    ])
    expect(planned.body.subject).toMatchObject({ clusterId: ids.cluster, tier: 'prod' })
    // Still undeclared: a plan changes nothing until it is applied (here it simply expires).
    const cluster = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}`)
    expect(cluster.body.declaredTier).toBeNull()
  })

  it('refuses to change the members of a cluster with nonprod authority, whatever its tier', async () => {
    // ADR-0043 §1: a member holds the data of the cluster, and its server gets the tier for it.
    const server = newId('srv', Date.now())
    const members = `/api/v1/clusters/${ids.cluster}/members`
    for (const [method, path, body] of [
      ['POST', members, { serverId: server }],
      ['POST', `${members}/${server}/remove`, {}],
    ] as const) {
      const byColleague = await colleague.browser.call(method, path, body)
      expect([byColleague.status, byColleague.body.code], path).toEqual([403, 'PERMISSION_DENIED'])
      const byCli = await cli(tokens.nonprod, method, path, body)
      expect([byCli.status, byCli.body.code], path).toEqual([403, 'TIER_NOT_PERMITTED'])
    }
    const read = await colleague.browser.call('GET', members)
    expect([read.status, read.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    expect((await owner.browser.call('GET', members)).body).toEqual({ items: [], truncated: false })
  })

  it('treats an undeclared cluster as production: no placement with nonprod authority', async () => {
    const name = await newDatabase('tier_undeclared')
    await planAndApply(owner, `/api/v1/clusters/${ids.cluster}/databases`, { name })
    const refused = await colleague.browser.call('POST', '/api/v1/targets', {
      projectId: ids.project,
      environmentId: ids.staging,
      databaseId: await databaseId(name),
    })
    expect([refused.status, refused.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    const byCli = await cli(tokens.nonprod, 'POST', `/api/v1/clusters/${ids.cluster}/databases`, {
      name: await newDatabase('tier_undeclared_cli'),
    })
    expect([byCli.status, byCli.body.code]).toEqual([403, 'TIER_NOT_PERMITTED'])
  })

  it('refuses nonprod authority every placement on a cluster declared prod, even into staging', async () => {
    await declare('prod')
    const name = await newDatabase('tier_prod')
    await planAndApply(owner, `/api/v1/clusters/${ids.cluster}/databases`, { name })
    const body = {
      projectId: ids.project,
      environmentId: ids.staging,
      databaseId: await databaseId(name),
    }
    const refused = await colleague.browser.call('POST', '/api/v1/targets', body)
    expect([refused.status, refused.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    const byCli = await cli(tokens.nonprod, 'POST', `/api/v1/clusters/${ids.cluster}/databases`, {
      name: await newDatabase('tier_prod_cli'),
    })
    expect([byCli.status, byCli.body.code]).toEqual([403, 'TIER_NOT_PERMITTED'])
    // The owner holds production authority: a database of the prod cluster is placed into the
    // nonprod environment qa (the colleague's staging stays free for the next test).
    await planAndApply(owner, '/api/v1/targets', { ...body, environmentId: ids.qa })
    const target = await owner.browser.call(
      'GET',
      `/api/v1/targets/${encodeURIComponent(`${slug}/platform/qa`)}`,
    )
    expect(target.body).toMatchObject({ state: 'active', tier: 'nonprod' })
    // The cluster now hosts a nonprod target; its declared tier stays what the person declared.
    const cluster = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}`)
    expect(cluster.body).toMatchObject({ declaredTier: 'prod', derivedTier: 'nonprod' })
  })

  it('lets the environment decide on a cluster declared nonprod', async () => {
    await declare('nonprod')
    // The nonprod-only CLI grant records the database of the nonprod cluster.
    const name = await newDatabase('tier_nonprod')
    const planned = await cli(tokens.nonprod, 'POST', `/api/v1/clusters/${ids.cluster}/databases`, {
      name,
    })
    expect([planned.status, planned.body.code], planned.text).toEqual([201, undefined])
    // The plan shows the cluster's declared registry tier, not an unknown one (UXT-2 round 2 F-N4).
    expect(planned.body.subject).toMatchObject({ clusterId: ids.cluster, tier: 'nonprod' })
    const applied = await cli(tokens.nonprod, 'POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([applied.status, applied.body.code], applied.text).toEqual([202, undefined])
    await drive()
    // The colleague places it into staging (nonprod) but never into production.
    const id = await databaseId(name)
    const intoProduction = await colleague.browser.call('POST', '/api/v1/targets', {
      projectId: ids.project,
      environmentId: ids.production,
      databaseId: id,
    })
    expect(intoProduction.status).toBe(403)
    await planAndApply(colleague, '/api/v1/targets', {
      projectId: ids.project,
      environmentId: ids.staging,
      databaseId: id,
    })
    const target = await colleague.browser.call(
      'GET',
      `/api/v1/targets/${encodeURIComponent(`${slug}/platform/staging`)}`,
    )
    expect(target.body).toMatchObject({ state: 'active', tier: 'nonprod' })
  })
})

/**
 * Execution roles per environment and declared BYPASSRLS exceptions
 * (ADR-0034) over REST: `registry.manage` at the environment's tier, human
 * only, re-authenticated; production declarations wait for an approval.
 */
describe('execution roles and declared exceptions over REST (ADR-0034)', () => {
  const project = () => `/api/v1/projects/${ids.project}`
  const bindings = (environmentId: string) =>
    `${project()}/environments/${environmentId}/execution-role-plans`
  const exceptions = (environmentId: string) =>
    `${project()}/environments/${environmentId}/execution-role-exceptions`
  const REASON = 'Definer functions of the adopted schema read FORCE tables.'

  it('binds an environment at its tier: nonprod authority binds staging, never production', async () => {
    await planAndApply(
      owner,
      `${project()}/change-plans`,
      { executionRoles: { owner: 'acme_owner' } },
      true,
    )
    await planAndApply(
      colleague,
      bindings(ids.staging),
      { roles: { owner: 'acme_staging_owner' } },
      true,
    )
    const prod = { roles: { owner: 'acme_prod_owner' } }
    // An environment outside the colleague's bindings is not visible to them at all.
    const byColleague = await colleague.browser.call('POST', bindings(ids.production), prod)
    expect([byColleague.status, byColleague.body.code]).toEqual([404, 'NOT_FOUND'])
    // An environment subject passes only an unrestricted grant (authorization.md §5): a
    // nonprod-only CLI grant changes no environment's roles, not even staging's.
    for (const env of [ids.production, ids.staging]) {
      const byCli = await cli(tokens.nonprod, 'POST', bindings(env), prod)
      expect([byCli.status, byCli.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    }
    const planned = await cli(tokens.both, 'POST', bindings(ids.production), prod)
    expect([planned.status, planned.body.kind], planned.text).toEqual([
      201,
      'registry.execution_role_binding.set',
    ])
    expect(planned.body.subject).toMatchObject({ targetId: null, tier: 'prod' })
    // An alias outside the project map is refused.
    const unknown = await colleague.browser.call('POST', bindings(ids.staging), {
      roles: { reader: 'acme_reader' },
    })
    expect([unknown.status, unknown.body.code]).toEqual([422, 'VALIDATION_FAILED'])

    // The project view spans every environment: project-level read, beyond the colleague's staging scope.
    const hidden = await colleague.browser.call('GET', `${project()}/execution-roles`)
    expect([hidden.status, hidden.body.code]).toEqual([404, 'NOT_FOUND'])
    const view = await owner.browser.call('GET', `${project()}/execution-roles`)
    expect(view.status, view.text).toBe(200)
    expect(view.body.defaults).toEqual({ owner: 'acme_owner' })
    const byEnv = Object.fromEntries(
      view.body.environments.map((e: { environmentId: string }) => [e.environmentId, e]),
    )
    expect(byEnv[ids.staging]).toMatchObject({
      tier: 'nonprod',
      bindings: { owner: 'acme_staging_owner' },
      effective: { owner: 'acme_staging_owner' },
    })
    expect(byEnv[ids.production]).toMatchObject({
      tier: 'prod',
      bindings: {},
      effective: { owner: 'acme_owner' },
    })
  })

  it('declares and revokes an exception: staging by nonprod authority, production only with an approval', async () => {
    await planAndApply(
      colleague,
      exceptions(ids.staging),
      { role: 'acme_staging_owner', reason: REASON, reviewBy: '2099-01-01' },
      true,
    )
    const listed = await owner.browser.call('GET', `${project()}/execution-roles`)
    const [declared, ...rest] = listed.body.exceptions
    expect(rest).toEqual([])
    expect(declared).toMatchObject({
      environmentId: ids.staging,
      role: 'acme_staging_owner',
      attributes: ['bypassrls'],
      reason: REASON,
      reviewBy: '2099-01-01',
      state: 'active',
      expired: false,
      revision: 1,
    })
    // One active declaration per role and environment.
    const twice = await colleague.browser.call('POST', exceptions(ids.staging), {
      role: 'acme_staging_owner',
      reason: REASON,
    })
    expect([twice.status, twice.body.details?.reason]).toEqual([409, 'exception_active'])

    const toProd = { role: 'acme_prod_owner', reason: REASON }
    const byColleague = await colleague.browser.call('POST', exceptions(ids.production), toProd)
    expect([byColleague.status, byColleague.body.code]).toEqual([404, 'NOT_FOUND'])
    const byCli = await cli(tokens.nonprod, 'POST', exceptions(ids.staging), toProd)
    expect([byCli.status, byCli.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    const planned = await owner.browser.call('POST', exceptions(ids.production), toProd)
    expect(planned.status, planned.text).toBe(201)
    await reauth(owner)
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([applied.status, applied.body.state], applied.text).toEqual([202, 'awaiting_approval'])
    await drive()
    const still = await owner.browser.call('GET', `${project()}/execution-roles`)
    expect(still.body.exceptions.map((e: { role: string }) => e.role)).toEqual([
      'acme_staging_owner',
    ])

    const revoke = `${project()}/execution-role-exceptions/${declared.id}/revoke-plans`
    await planAndApply(
      colleague,
      revoke,
      { reason: 'The definer functions moved to their own role.' },
      true,
    )
    const after = await owner.browser.call('GET', `${project()}/execution-roles`)
    expect(after.body.exceptions[0]).toMatchObject({
      id: declared.id,
      state: 'revoked',
      revision: 2,
    })
    const again = await colleague.browser.call('POST', revoke, {
      reason: 'Revoked a second time here.',
    })
    expect([again.status, again.body.details?.reason]).toEqual([409, 'exception_not_active'])
  })
})

describe('a cluster read through the node of its server (control-plane.md §9.2)', () => {
  const nodeId = newId('nod', Date.now())
  const declared = newId('cls', Date.now())
  const servers: string[] = []
  const node = `/api/v1/nodes/${nodeId}`
  const status = (clusterId: string) => ({
    capability: 'postgres.status@1',
    clusterId,
    args: {},
  })

  /** Rows a gateway and the worker would have written, past the guards and the foreign keys. */
  const store = (statements: readonly (readonly [string, readonly unknown[]])[]) =>
    db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query("SET LOCAL session_replication_role = 'replica'")
      for (const [text, values] of statements) await c.query(text, [...values])
      await c.query('COMMIT')
    })
  const place = (clusterId: string, serverId: string | undefined) =>
    store([
      ['UPDATE registry.clusters SET server_id = $2 WHERE cluster_id = $1', [clusterId, serverId]],
    ])

  beforeAll(async () => {
    for (const name of ['reads one', 'reads two']) {
      await planAndApply(owner, '/api/v1/servers', { displayName: name, provider: 'other' })
      const list = await owner.browser.call('GET', '/api/v1/servers')
      servers.push(list.body.items.find((s: { displayName: string }) => s.displayName === name).id)
    }
    const identifiers = { declared: '7100000000000000777', staging: '7100000000000000778' }
    await store([
      // The cluster of the staging targets, now on the node's server with an agent.
      [
        `UPDATE registry.clusters SET server_id = $2, management_mode = 'agent', system_identifier = $3 WHERE cluster_id = $1`,
        [ids.cluster, servers[0], identifiers.staging],
      ],
      // One that is declared production and holds no target yet.
      [
        `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, ca_bundle,
           created_by_operation_id, created_at, system_identifier, confirmed_at, confirmed_by_operation_id,
           declared_tier, declared_tier_at, declared_tier_by_operation_id)
         SELECT $1, $2, 'agent', 'reads', 'active', ca_bundle, created_by_operation_id, now(), $3, now(),
                created_by_operation_id, 'prod', now(), created_by_operation_id
           FROM registry.clusters WHERE cluster_id = $4`,
        [declared, servers[1], identifiers.declared, ids.cluster],
      ],
      [
        `INSERT INTO nodes.nodes (node_id, server_id, token_id, state, tls_key, node_signing_key, node_encryption_key,
           bind_proof, bound_at, certificate, certificate_expires_at, host, agent_version, protocol_major,
           capabilities, clusters, in_flight, heartbeat, last_hello_at, last_heartbeat_at, enrolled_at,
           state_changed_at, trusted_job_keys)
         VALUES ($1, $2, $3, 'active', decode(repeat('01', 32), 'hex'), decode(repeat('02', 32), 'hex'),
                 decode(repeat('03', 32), 'hex'), NULL, now(), decode(repeat('ab', 100), 'hex'),
                 now() + interval '30 days', '{}', '1.0.0', 1, '[{"name": "postgres.status", "major": 1}]', $4::jsonb,
                 '[]', NULL, now(), now(), now(), now(), '["k1"]')`,
        [
          nodeId,
          servers[0],
          newId('ent', Date.now()),
          JSON.stringify([
            { localName: '17/staging', systemIdentifier: identifiers.staging },
            { localName: '17/declared', systemIdentifier: identifiers.declared },
          ]),
        ],
      ],
      ...[ids.cluster, declared].map(
        (clusterId, i) =>
          [
            `INSERT INTO nodes.observations (job_id, node_id, cluster_id, capability, args_hash, operation_id, result, observed_at)
             SELECT $1, $2, $3, 'postgres.status@1', 'sha256:' || repeat('0', 64), created_by_operation_id, '{}', now()
               FROM registry.clusters WHERE cluster_id = $4`,
            [newId('job', Date.now() + i), nodeId, clusterId, ids.cluster],
          ] as const,
      ),
    ])
  })

  it('judges the cluster itself, not the server the node is on', async () => {
    // The declared cluster is on another server: the node's server counts as nonprod.
    const shown = async (token: string) =>
      (await cli(token, 'GET', node)).body.clusters.map((c: { localName: string }) => c.localName)
    expect(await shown(tokens.nonprod)).toEqual(['17/staging'])
    expect((await shown(tokens.both)).sort()).toEqual(['17/declared', '17/staging'])
    const own = await cli(tokens.nonprod, 'POST', `${node}/inspections`, status(ids.cluster))
    expect([own.status, own.body.kind], own.text).toEqual([202, 'node.inspect'])
    const other = await cli(tokens.nonprod, 'POST', `${node}/inspections`, status(declared))
    expect([other.status, other.body.code], other.text).toEqual([403, 'TIER_NOT_PERMITTED'])

    const seen = async (token: string) =>
      (await cli(token, 'GET', `${node}/observations`)).body.items
        .map((o: { clusterId: string }) => o.clusterId)
        .sort()
    expect(await seen(tokens.both)).toEqual([declared, ids.cluster].sort())
    expect(await seen(tokens.nonprod)).toEqual([ids.cluster])
    const named = await cli(tokens.nonprod, 'GET', `${node}/observations?clusterId=${declared}`)
    expect([named.status, named.body.code]).toEqual([403, 'TIER_NOT_PERMITTED'])
  })

  it('counts a server as production when a cluster on it is declared so', async () => {
    await place(declared, servers[0])
    const path = `${node}/inspections`
    const read = await cli(tokens.both, 'POST', path, status(declared), 'reads-1')
    expect([read.status, read.body.kind], read.text).toEqual([202, 'node.inspect'])
    const refused = [
      await cli(tokens.nonprod, 'POST', path, status(declared)),
      // The recorded answer of the same person's other grant is not handed out either.
      await cli(tokens.nonprod, 'POST', path, status(declared), 'reads-1'),
      await cli(tokens.nonprod, 'GET', node),
      await cli(tokens.nonprod, 'GET', `${node}/jobs`),
      await cli(tokens.nonprod, 'GET', `${node}/observations`),
      await cli(tokens.nonprod, 'GET', `/api/v1/servers/${servers[0]}`),
    ]
    expect(refused.map((r) => [r.status, r.body.code])).toEqual(
      refused.map(() => [403, 'TIER_NOT_PERMITTED']),
    )
    // Nor where only the cluster stands in the way, because it is on another server by now.
    await place(declared, servers[1])
    const repeated = await cli(tokens.nonprod, 'POST', path, status(declared), 'reads-1')
    expect([repeated.status, repeated.body.code]).toEqual([403, 'TIER_NOT_PERMITTED'])
    await place(declared, servers[0])
    const operation = await cli(tokens.nonprod, 'GET', `/api/v1/operations/${read.body.id}`)
    expect(operation.status).toBe(404)
    expect((await cli(tokens.nonprod, 'GET', '/api/v1/nodes')).body.items).toEqual([])
    expect((await cli(tokens.both, 'GET', node)).status).toBe(200)

    // A cluster nobody gave a tier counts as production, one declared nonprod does not.
    const declare = (tier: string | null) =>
      store([
        [
          `UPDATE registry.clusters SET declared_tier = $2, declared_tier_at = CASE WHEN $2::text IS NOT NULL THEN now() END,
                  declared_tier_by_operation_id = CASE WHEN $2::text IS NOT NULL THEN created_by_operation_id END
            WHERE cluster_id = $1`,
          [declared, tier],
        ],
      ])
    await declare(null)
    expect((await cli(tokens.nonprod, 'GET', node)).status).toBe(403)
    await declare('nonprod')
    expect((await cli(tokens.nonprod, 'GET', node)).status).toBe(200)
    expect((await cli(tokens.nonprod, 'GET', '/api/v1/nodes')).body.items).toHaveLength(1)
    // Whoever may ask for the reading may follow it.
    const own = await cli(tokens.nonprod, 'POST', path, status(declared))
    expect(own.status, own.text).toBe(202)
    const followed = await cli(tokens.nonprod, 'GET', `/api/v1/operations/${own.body.id}`)
    expect(followed.status, followed.text).toBe(200)
  })

  it('plans for a cluster declared production are production plans, whatever its targets say', async () => {
    const declare = (tier: string | null) =>
      store([
        [
          `UPDATE registry.clusters SET declared_tier = $2, declared_tier_at = CASE WHEN $2::text IS NOT NULL THEN now() END,
                  declared_tier_by_operation_id = CASE WHEN $2::text IS NOT NULL THEN created_by_operation_id END
            WHERE cluster_id = $1`,
          [ids.cluster, tier],
        ],
      ])
    const tierOfPlan = async () => {
      const read = await cli(tokens.both, 'POST', `${node}/inspections`, status(ids.cluster))
      expect(read.status, read.text).toBe(202)
      const { rows } = await db.asSuperuser((c) =>
        c.query(
          `SELECT p.tier FROM operations.operations o JOIN operations.plans p USING (plan_id)
            WHERE o.operation_id = $1`,
          [read.body.id],
        ),
      )
      return rows[0].tier
    }
    const before = await db.asSuperuser((c) =>
      c.query('SELECT declared_tier FROM registry.clusters WHERE cluster_id = $1', [ids.cluster]),
    )
    await declare('nonprod')
    expect(await tierOfPlan()).toBe('nonprod')
    await declare('prod')
    expect(await tierOfPlan()).toBe('prod')
    await declare(before.rows[0].declared_tier)
  })
})
