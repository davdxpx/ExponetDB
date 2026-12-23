import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootstrapOwner, type NotificationChannel, totpCodeAt } from '@exponetdb/auth'
import { SoftAuthenticator } from '@exponetdb/auth/testing'
import { BreakGlassActivateRequestSchema } from '@exponetdb/contracts'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, newUlid, systemClock } from '@exponetdb/kernel'
import { createLogger, MetricsRegistry } from '@exponetdb/observability'
import { type DispatchAdmission, KindRegistry, processNextOperation } from '@exponetdb/operations'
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
  superuserClient,
  testTargets,
  withClusterTurn,
} from '@exponetdb/testkit'
import { type ServerType, serve } from '@hono/node-server'
import { Secret } from 'otpauth'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  codeVersion,
  composeAccess,
  POLICY_RULES,
  workerDispatchAdmission,
  workerKinds,
} from '../src/composition/access.ts'
import { type ObservationTasks, workerObservation } from '../src/composition/registry.ts'
import type { ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'

/**
 * Wave 6 over HTTP (G6 order §19 to §35, §73 items 1, 4, 9, 10): bundles
 * are linted and ingested with the server hashing the exact bytes itself, a
 * migration is planned and applied on staging through `plan.apply` and the
 * real worker, read back live, verified again, and promoted to production
 * with the staging evidence bound live. A production plan without evidence
 * is denied; break-glass is refused without a notification channel and,
 * with one, needs a re-authenticated person, names overridable rules only,
 * notifies the owners and is used once by the plan made under it.
 * Real PostgreSQL 17 Control Store and targets.
 */
const ORIGIN = 'https://db.example.test'
const RP_ID = 'db.example.test'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36'
const PASSWORD = 'tangerine fjord radiator 42'
const OWNER_ROLE = 'exdb_http_mig_owner'
/** An application role the migrations grant to (the strict profile wants explicit grants). */
const APP_ROLE = 'exdb_http_mig_app'
const pg17 = serverFor(17)
const slug = `mg${Date.now().toString(36)}`

let db: MigratedTestDatabase
let app: Awaited<ReturnType<typeof compose>>
/** The same installation composed without a notification channel (the production default). */
let silent: Awaited<ReturnType<typeof compose>>
let keyring: Keyring
let stores: {
  serve: ReturnType<MigratedTestDatabase['store']>
  worker: ReturnType<MigratedTestDatabase['store']>
}
let kinds: KindRegistry
let admit: DispatchAdmission
let observation: ObservationTasks
const delivered: { kind: string; to: string }[] = []
const channel: NotificationChannel = {
  name: 'email',
  async deliver(n) {
    delivered.push({ kind: n.kind, to: n.to })
    return { ok: true }
  },
}

async function compose(withChannel: boolean) {
  const logger = createLogger({
    role: 'serve',
    level: 'warn',
    write: (l) => {
      if (process.env['EXDB_TEST_LOG'] === '1') process.stderr.write(`${l}\n`)
    },
  })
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
  const access = composeAccess(
    config,
    { store: stores.serve, keyring },
    { clock: systemClock },
    withChannel ? { channel } : {},
  )
  expect((await access.roleCatalogCheck.run()).status).toBe('pass')
  expect((await access.scopeCatalogCheck.run()).status).toBe('pass')
  return createPublicApp(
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
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_http_migrations')
  const parsed = parseKeyring(generateKeyringText('test-key'))
  if (!parsed.ok) throw new Error('keyring')
  keyring = parsed.value
  stores = { serve: db.store('exdb_serve'), worker: db.store('exdb_worker') }
  await registerActiveKey(stores.worker, keyring)
  app = await compose(true)
  silent = await compose(false)
  const rt = {
    store: stores.worker,
    keyring,
    clock: systemClock,
    installationId: db.installationId,
  }
  const list = workerKinds(
    { store: stores.worker, keyring },
    { clock: systemClock },
    db.installationId,
  )
  kinds = new KindRegistry(list)
  admit = workerDispatchAdmission(list, { clock: systemClock })
  const workerLogger = createLogger({ role: 'worker', level: 'warn', write: () => undefined })
  observation = workerObservation(rt, list, POLICY_RULES, codeVersion(), workerLogger)
  await provisionRoles(pg17, {
    roles: ROLE_NAMES,
    cluster: (v) => clusterBootstrapStatements(v),
    passwords: (v) => passwordStatements(v),
  })
  // The project's execution role: a NOLOGIN owner the migrator may only SET ROLE into.
  await runAsSuperuser(pg17, 'postgres', [
    `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${OWNER_ROLE}') THEN CREATE ROLE ${OWNER_ROLE} NOLOGIN; END IF; END $$`,
    `GRANT ${OWNER_ROLE} TO ${ROLE_NAMES.migrator} WITH INHERIT FALSE, SET TRUE`,
    `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN CREATE ROLE ${APP_ROLE} NOLOGIN; END IF; END $$`,
  ])
}, 120_000)

afterAll(async () => {
  await db?.drop()
})

class Browser {
  readonly jar = new Map<string, string>()

  async call(method: string, path: string, body?: unknown, via = app) {
    const headers: Record<string, string> = { 'user-agent': UA }
    if (this.jar.size > 0) {
      headers['cookie'] = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
    }
    if (method !== 'GET') {
      headers['origin'] = ORIGIN
      const csrf = this.jar.get('__Host-exdb_csrf')
      if (csrf !== undefined) headers['x-csrf-token'] = csrf
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await via.request(`${ORIGIN}${path}`, {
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
    return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text), text }
  }
}

let owner: { browser: Browser; authenticator: SoftAuthenticator; identityId: string }

async function enrollOwner() {
  const issued = await bootstrapOwner(
    {
      store: stores.serve,
      clock: systemClock,
      config: { publicOrigin: ORIGIN, rpId: RP_ID, rpName: 'ExponetDB' },
      channel: undefined,
    },
    { email: 'owner@example.test', reissue: false },
  )
  const browser = new Browser()
  const token = new URL(issued.link).hash.replace('#token=', '')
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
  const done = await browser.call('POST', '/auth/enrollment/complete', {})
  expect(done.status).toBe(200)
  return { browser, authenticator, identityId: String(done.body.signedIn.identityId) }
}

async function reauth() {
  const options = await owner.browser.call('POST', '/auth/reauth/passkey/options', {})
  const credential = owner.authenticator.assert({
    challenge: options.body.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  })
  expect((await owner.browser.call('POST', '/auth/reauth/passkey', { credential })).status).toBe(
    200,
  )
}

/** Moves every re-authentication of this run into the past (test-only aging, as the auth suites do). */
/**
 * A Web App activation: a re-authentication bound to exactly this content (REV-BG F-3, Web),
 * then the request.
 */
async function activateWeb(body: Record<string, unknown>, ...rest: unknown[]) {
  const options = await owner.browser.call('POST', '/auth/reauth/passkey/options', {})
  const credential = owner.authenticator.assert({
    challenge: options.body.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  })
  const parsed = BreakGlassActivateRequestSchema.safeParse(body)
  const proven = await owner.browser.call(
    'POST',
    '/auth/reauth/passkey',
    parsed.success
      ? {
          credential,
          breakGlassActivation: { targets: [ids.productionTarget], request: body },
        }
      : { credential },
  )
  expect(proven.status, proven.text).toBe(200)
  return (owner.browser.call as (...a: unknown[]) => ReturnType<Browser['call']>)(
    'POST',
    `/api/v1/targets/${ids.productionTarget}/break-glass-grants`,
    body,
    ...rest,
  )
}

async function ageReauth() {
  await db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query('SET LOCAL session_replication_role = replica')
    await c.query(`UPDATE auth.reauth_events SET occurred_at = occurred_at - interval '10 minutes'`)
    await c.query(`UPDATE auth.web_sessions SET reauth_at = reauth_at - interval '10 minutes'
                    WHERE reauth_at IS NOT NULL`)
    await c.query('COMMIT')
  })
}

async function drive() {
  // Parallel suites share the target cluster and its per-role connection limits: take turns.
  await withClusterTurn(pg17, async () => {
    for (let i = 0; i < 30; i++) {
      const r = await processNextOperation(stores.worker, {
        workerId: newId('prc', Date.now()),
        kinds,
        clock: systemClock,
        admit,
      })
      if (r.status === 'idle') return
    }
  })
}

async function planAndApply(path: string, body: unknown, options: { reauth?: boolean } = {}) {
  const planned = await owner.browser.call('POST', path, body)
  expect([planned.status, planned.body?.code]).toEqual([201, undefined])
  if (options.reauth === true) await reauth()
  const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect([applied.status, applied.body?.code]).toEqual([202, undefined])
  await drive()
  return { plan: planned.body, operation: applied.body }
}

async function operation(id: string) {
  return (await owner.browser.call('GET', `/api/v1/operations/${id}`)).body
}

let last = ''
function ulid(): string {
  let id = newUlid(Date.now())
  while (id <= last) id = newUlid(Date.now())
  last = id
  return id
}

function bundle(spec: {
  readonly id: string
  readonly name: string
  readonly up: string
  readonly verify?: string
  readonly dependsOn?: readonly string[]
  /** A data change that runs in pieces (ADR-0049). */
  readonly pieces?: boolean
}) {
  const yaml = [
    'schema: exponetdb.migration/v1',
    `id: ${spec.id}`,
    `name: ${spec.name}`,
    'description: "Adds what the lead inbox needs, tested on staging first."',
    `dependsOn: ${JSON.stringify(spec.dependsOn ?? [])}`,
    'execution:',
    `  transactional: ${spec.pieces !== true}`,
    'compatibility:',
    `  declared: ${spec.pieces === true ? 'data_rewrite' : 'additive'}`,
    ...(spec.pieces === true ? ['  notes: "Fills a new column."'] : []),
    'verification:',
    '  expectations: auto',
    `  runtimeChecks: ${spec.verify === undefined ? 'none' : 'verify.sql'}`,
    '',
  ].join('\n')
  return {
    directory: `${spec.id}_${spec.name}`,
    files: {
      'migration.yaml': yaml,
      'up.sql': spec.up,
      ...(spec.verify === undefined ? {} : { 'verify.sql': spec.verify }),
    },
  }
}

const DEFAULTS = {
  lockTimeout: '5s',
  statementTimeout: '15m',
  role: 'owner',
  searchPath: ['public'],
}

const ids = {
  product: '',
  staging: '',
  production: '',
  project: '',
  cluster: '',
  stagingTarget: '',
  productionTarget: '',
  /** W10-4: the observed production target of the environment `observed`. */
  observedTarget: '',
}

async function registerDatabase(label: string): Promise<string> {
  const name = await createDatabase(pg17, label)
  await runAsSuperuser(pg17, name, [
    ...databaseBootstrapStatements(name),
    `GRANT CREATE, USAGE ON SCHEMA public TO ${OWNER_ROLE}`,
  ])
  await planAndApply(`/api/v1/clusters/${ids.cluster}/databases`, { name })
  const dbs = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}/databases`)
  return dbs.body.items.find((d: { name: string }) => d.name === name).id
}

describe('setup over REST', () => {
  it('builds the registry, the cluster with its credentials, the execution role and two targets', async () => {
    owner = await enrollOwner()
    await planAndApply('/api/v1/products', { slug, displayName: 'Migrations E2E' })
    const products = await owner.browser.call('GET', '/api/v1/products')
    ids.product = products.body.items.find((p: { slug: string }) => p.slug === slug).id
    await planAndApply(`/api/v1/products/${ids.product}/environments`, {
      slug: 'staging',
      displayName: 'Staging',
      tier: 'nonprod',
    })
    await planAndApply(`/api/v1/products/${ids.product}/environments`, {
      slug: 'production',
      displayName: 'Production',
      tier: 'prod',
      evidenceFrom: 'staging',
    })
    const envs = await owner.browser.call('GET', `/api/v1/products/${ids.product}/environments`)
    for (const e of envs.body.items) {
      if (e.slug === 'staging') ids.staging = e.id
      if (e.slug === 'production') ids.production = e.id
    }
    await planAndApply('/api/v1/projects', {
      product: slug,
      slug: 'platform',
      displayName: 'Platform',
    })
    const projects = await owner.browser.call('GET', `/api/v1/projects?product=${slug}`)
    ids.project = projects.body.items[0].id
    // The execution role alias is registry data, mapped by a project change plan.
    await planAndApply(`/api/v1/projects/${ids.project}/change-plans`, {
      executionRoles: { owner: OWNER_ROLE },
    })

    await planAndApply(
      '/api/v1/clusters',
      {
        displayName: 'pg17 migrations',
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
      { reauth: true },
    )
    const clusters = await owner.browser.call('GET', '/api/v1/clusters')
    ids.cluster = clusters.body.items.find(
      (c: { displayName: string }) => c.displayName === 'pg17 migrations',
    ).id
    await reauth()
    expect(
      (
        await owner.browser.call('POST', `/api/v1/clusters/${ids.cluster}/credentials/observer`, {
          password: loginPassword(ROLE_NAMES.observer),
        })
      ).status,
    ).toBe(202)
    await observation.verifyCredentials()
    await planAndApply(`/api/v1/clusters/${ids.cluster}/confirm`, {}, { reauth: true })
    await reauth()
    for (const role of ['migrator', 'reader', 'verifier'] as const) {
      const r = await owner.browser.call(
        'POST',
        `/api/v1/clusters/${ids.cluster}/credentials/${role}`,
        { password: loginPassword(ROLE_NAMES[role]) },
      )
      expect(r.status).toBe(202)
    }
    await observation.verifyCredentials()

    const stagingDb = await registerDatabase('e2e_mig_staging')
    await planAndApply('/api/v1/targets', {
      projectId: ids.project,
      environmentId: ids.staging,
      databaseId: stagingDb,
    })
    ids.stagingTarget = (
      await owner.browser.call(
        'GET',
        `/api/v1/targets/${encodeURIComponent(`${slug}/platform/staging`)}`,
      )
    ).body.id
    // Production registration needs an approval (self-approval acknowledged, re-authenticated).
    const prodDb = await registerDatabase('e2e_mig_prod')
    const planned = await owner.browser.call('POST', '/api/v1/targets', {
      projectId: ids.project,
      environmentId: ids.production,
      databaseId: prodDb,
    })
    await reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.body).toMatchObject({ state: 'awaiting_approval' })
    await reauth()
    expect(
      (
        await owner.browser.call('POST', `/api/v1/approvals/${applied.body.id}/approve`, {
          planHash: planned.body.planHash,
          acknowledgeSelfApproval: true,
        })
      ).status,
    ).toBe(200)
    await drive()
    ids.productionTarget = (
      await owner.browser.call(
        'GET',
        `/api/v1/targets/${encodeURIComponent(`${slug}/platform/production`)}`,
      )
    ).body.id
    expect(ids.productionTarget).toMatch(/^tgt_/)
  })
})

/** Older than every migration of the suite: a source made of it alone is behind the target (E18). */
const early = ulid()
const first = ulid()
const LEADS = `CREATE TABLE public.leads (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL
);
GRANT SELECT, INSERT ON public.leads TO ${APP_ROLE};
`
const LEADS_VERIFY =
  '-- check: the table is readable\nSELECT count(*) >= 0 AS ok FROM public.leads;\n'

describe('migrations over REST', () => {
  it('lints and ingests the exact bytes, with the digests the server computed itself', async () => {
    const b = bundle({ id: first, name: 'add-leads', up: LEADS, verify: LEADS_VERIFY })
    const lint = await owner.browser.call(
      'POST',
      `/api/v1/projects/${ids.project}/migrations/lint`,
      {
        bundles: [b],
        defaults: DEFAULTS,
      },
    )
    expect(lint.status).toBe(200)
    expect(lint.body.graph.valid).toBe(true)
    const linted = lint.body.bundles[0]
    expect(linted).toMatchObject({
      migrationId: first,
      checksum: expect.stringMatching(/^sha256:c1:/),
    })
    const ingest = await owner.browser.call('POST', `/api/v1/projects/${ids.project}/bundles`, {
      bundles: [b],
      defaults: DEFAULTS,
    })
    expect(ingest.status).toBe(200)
    expect(ingest.body.items).toEqual([
      expect.objectContaining({ migrationId: first, checksum: linted.checksum, revision: 1 }),
    ])
    const stored = await owner.browser.call(
      'GET',
      `/api/v1/projects/${ids.project}/bundles/${first}/revisions/1/files/up.sql`,
    )
    expect(stored.status).toBe(200)
    expect(stored.text).toContain('public.leads')
  })

  // VC-001: ingest was an unaudited, permanent write; a holder of migrations.plan filled the disk.
  it('audits every ingest in its own transaction, naming the project, the ids and the bytes stored', async () => {
    const id = ulid()
    const b = bundle({ id, name: 'audited-ingest', up: 'CREATE TABLE public.audited (id int);\n' })
    const ingest = await owner.browser.call('POST', `/api/v1/projects/${ids.project}/bundles`, {
      bundles: [b],
      defaults: DEFAULTS,
    })
    expect(ingest.status).toBe(200)
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb AS e FROM audit.audit_events
          WHERE action = 'migration.bundle.ingested' ORDER BY seq DESC LIMIT 1`,
      ),
    )
    expect(audit.rows[0]?.e).toMatchObject({
      phase: 'completed',
      actor: { kind: 'human' },
      refs: { migrationIds: [id] },
      changes: { projectId: ids.project, stored: 1, unchanged: 0, bytes: expect.any(Number) },
      result: { status: 'succeeded' },
    })
    expect(audit.rows[0]?.e.changes.bytes).toBeGreaterThan(0)
    // Re-submitting stored bytes changes nothing and writes no event (the chain is permanent too).
    const count = async () =>
      (
        await db.asSuperuser((c) =>
          c.query(
            `SELECT count(*)::int AS n FROM audit.audit_events WHERE action = 'migration.bundle.ingested'`,
          ),
        )
      ).rows[0]?.n
    const before = await count()
    const again = await owner.browser.call('POST', `/api/v1/projects/${ids.project}/bundles`, {
      bundles: [b],
      defaults: DEFAULTS,
    })
    expect(again.status).toBe(200)
    expect(again.body.items).toEqual([expect.objectContaining({ status: 'unchanged' })])
    expect(await count()).toBe(before)
  })

  it('plans on staging, applies through plan.apply, verifies and reads the ledger back live', async () => {
    const { plan, operation: op } = await planAndApply(
      `/api/v1/targets/${ids.stagingTarget}/migrations/plans`,
      { migrationIds: [first], defaults: DEFAULTS },
    )
    expect(plan).toMatchObject({ kind: 'migration.apply', decision: 'allow' })
    const done = await operation(op.id)
    expect(done).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
      nextAction: 'none',
      waitingFor: null,
      // Maturation F-16: the operation names its target by path, like its plan.
      subject: { targetId: ids.stagingTarget, targetPath: `${slug}/platform/staging` },
      // The driver's steps, from the operation's events (what a CLI watch shows).
      steps: [
        expect.objectContaining({ index: 0, name: 'execute', state: 'succeeded' }),
        expect.objectContaining({ index: 1, name: 'verify', state: 'succeeded' }),
      ],
    })
    expect(Number(done.lastEventId)).toBeGreaterThan(0)
    expect(Date.parse(done.observedAt)).toBeGreaterThanOrEqual(Date.parse(done.updatedAt))
    expect(done.steps[0].finishedAt).not.toBeNull()
    const status = await owner.browser.call(
      'GET',
      `/api/v1/targets/${ids.stagingTarget}/migrations`,
    )
    expect(status.status).toBe(200)
    expect(status.body.applied).toEqual([expect.objectContaining({ migrationId: first })])
    expect(status.body.source).toBe('live')
    const detail = await owner.browser.call(
      'GET',
      `/api/v1/targets/${ids.stagingTarget}/migrations/${first}`,
    )
    expect(detail.status).toBe(200)
    const again = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.stagingTarget}/migrations/${first}/verifications`,
      {},
    )
    expect(again.status).toBe(202)
    await drive()
    expect(await operation(again.body.id)).toMatchObject({
      kind: 'migration.verify',
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    // The verified migration is the target's expected schema now (drift-detection.md §7):
    // its own changes are not drift; a change outside it is, and only that one.
    const clean = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.stagingTarget}/drift-checks`,
      {},
    )
    expect([clean.status, clean.body.status, clean.body.counts.drifted]).toEqual([201, 'clean', 0])
    const dbs = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}/databases`)
    const stagingName = dbs.body.items.find(
      (d: { placement: { targetId: string } | null }) =>
        d.placement?.targetId === ids.stagingTarget,
    ).name
    await runAsSuperuser(pg17, stagingName, [
      'ALTER TABLE public.leads ADD COLUMN out_of_band text',
    ])
    try {
      const drifted = await owner.browser.call(
        'POST',
        `/api/v1/targets/${ids.stagingTarget}/drift-checks`,
        {},
      )
      expect([drifted.body.status, drifted.body.counts.drifted]).toEqual(['drifted', 1])
    } finally {
      await runAsSuperuser(pg17, stagingName, ['ALTER TABLE public.leads DROP COLUMN out_of_band'])
    }
    const back = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.stagingTarget}/drift-checks`,
      {},
    )
    expect(back.body.status).toBe('clean')
  })

  it('promotes to production with the staging evidence bound live', async () => {
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      { migrationIds: [first], defaults: DEFAULTS },
    )
    expect(planned.status).toBe(201)
    expect(planned.body).toMatchObject({ decision: 'allow', policyRules: [] })
    await reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.status).toBe(202)
    await drive()
    expect(await operation(applied.body.id)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
  })

  it('shows what the L0 gate found on the operation: the layer, the counts and the first failing object, no values', async () => {
    const dbs = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}/databases`)
    const stagingName = dbs.body.items.find(
      (d: { placement: { targetId: string } | null }) =>
        d.placement?.targetId === ids.stagingTarget,
    ).name
    // IF NOT EXISTS meets a table of another shape: the statement succeeds, L0 does not.
    await runAsSuperuser(pg17, stagingName, [
      'CREATE TABLE public.contacts (id bigint, other text)',
      `ALTER TABLE public.contacts OWNER TO ${OWNER_ROLE}`,
    ])
    try {
      const { operation: op } = await planAndApply(
        `/api/v1/targets/${ids.stagingTarget}/migrations/plans`,
        {
          bundles: [
            bundle({
              id: ulid(),
              name: 'contacts',
              up: 'CREATE TABLE IF NOT EXISTS public.contacts (id bigint, email text NOT NULL);\n',
              dependsOn: [first],
            }),
          ],
          defaults: DEFAULTS,
        },
      )
      const failed = await operation(op.id)
      expect(failed).toMatchObject({
        applyOutcome: 'not_applied',
        errorCode: 'VERIFICATION_FAILED',
      })
      expect(failed.migrations).toEqual([
        expect.objectContaining({
          applyOutcome: 'not_applied',
          verificationOutcome: 'failed',
          errorCode: 'VERIFICATION_FAILED',
          // The missing column, then the exact column list: names only, no values.
          gate: {
            layer: 'L0',
            checks: 4,
            failed: 2,
            first: 'column "public"."contacts"."email"',
          },
        }),
      ])
    } finally {
      await runAsSuperuser(pg17, stagingName, ['DROP TABLE public.contacts'])
    }
  })
})

// W10-4 (ADR-0039 §3 as amended on 2026-11-04): a production plan on an observed target is built
// with its evidence and binding, stored denied, and refused at apply; nothing waits for approval.
describe('a production plan on an observed target over REST (W10-4)', () => {
  it('is denied by migration.observed-target with the evidence passing, and apply answers 403 PLAN_DENIED', async () => {
    await planAndApply(`/api/v1/products/${ids.product}/environments`, {
      slug: 'observed',
      displayName: 'Observed production',
      tier: 'prod',
      evidenceFrom: 'staging',
    })
    const envs = await owner.browser.call('GET', `/api/v1/products/${ids.product}/environments`)
    const environmentId = envs.body.items.find((e: { slug: string }) => e.slug === 'observed').id
    const databaseId = await registerDatabase('e2e_mig_observed')
    const registration = await owner.browser.call('POST', '/api/v1/targets', {
      projectId: ids.project,
      environmentId,
      databaseId,
      mode: 'observed',
    })
    expect(registration.status, registration.text).toBe(201)
    await reauth()
    const accepted = await owner.browser.call(
      'POST',
      `/api/v1/plans/${registration.body.id}/apply`,
      {},
    )
    if (accepted.body.state === 'awaiting_approval') {
      await reauth()
      expect(
        (
          await owner.browser.call('POST', `/api/v1/approvals/${accepted.body.id}/approve`, {
            planHash: registration.body.planHash,
            acknowledgeSelfApproval: true,
          })
        ).status,
      ).toBe(200)
    }
    await drive()
    const target = await owner.browser.call(
      'GET',
      `/api/v1/targets/${encodeURIComponent(`${slug}/platform/observed`)}`,
    )
    expect([target.status, target.body.mode, target.body.state]).toEqual([
      200,
      'observed',
      'registered',
    ])
    ids.observedTarget = target.body.id
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${target.body.id}/migrations/plans`,
      { migrationIds: [first] },
    )
    expect([planned.status, planned.body.decision], planned.text).toEqual([201, 'deny'])
    expect(planned.body.policyRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'migration.observed-target',
          result: 'fail',
          overridableByBreakGlass: false,
        }),
      ]),
    )
    // The evidence passes (passing rules are not listed); the plan shows it and the binding.
    expect(planned.body.policyRules.map((r: { id: string }) => r.id)).not.toContain(
      'migration.staging-evidence',
    )
    expect(planned.body.change).toMatchObject({
      content: {
        target: { targetId: target.body.id, mode: 'observed' },
        facts: { evidence: 'present', targetMode: 'observed' },
        evidence: { targetId: ids.stagingTarget },
      },
      analysis: {
        evidence: [{ migrationId: first, status: 'present' }],
        observed: { pending: 'not_applied_by_exponetdb' },
      },
    })
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([applied.status, applied.body.code]).toEqual([403, 'PLAN_DENIED'])
  })
})

let waiting = ''

describe('break-glass over REST', () => {
  const orphan = ulid()
  const orphanBundle = () =>
    bundle({
      id: orphan,
      name: 'prod-only',
      up: `CREATE TABLE public.prod_only (id int);\nGRANT SELECT ON public.prod_only TO ${APP_ROLE};\n`,
      verify: '-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.prod_only;\n',
      dependsOn: [first],
    })

  it('denies a production plan without evidence: there is no override setting', async () => {
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      { bundles: [orphanBundle()], defaults: DEFAULTS },
    )
    expect(planned.status).toBe(201)
    expect(planned.body.decision).toBe('deny')
    // The plan read says why: the evidence rule failed, and break-glass could override it.
    expect(planned.body.policyRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'migration.staging-evidence',
          result: 'fail',
          overridableByBreakGlass: true,
        }),
      ]),
    )
    // The plan names bundles by digest; the SQL text stays in the bundle store.
    expect(JSON.stringify(planned.body.change)).not.toContain('prod_only (id int)')
  })

  it('refuses an activation without a notification channel unless the degraded mode is acknowledged, and without a fresh re-authentication', async () => {
    await reauth()
    // Decision D-2: without an external channel only an acknowledged degraded activation is allowed.
    const refused = await activateWeb(
      { rules: ['migration.staging-evidence'], reason: 'Hotfix for an outage, staging is down.' },
      silent,
    )
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({
      code: 'BREAK_GLASS_NOTIFICATION_DEGRADED',
      details: { enabledChannels: 0, degradedAllowed: true },
    })
    const refusals = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb -> 'result' AS result FROM audit.audit_events
          WHERE action = 'breakglass.activation_refused' ORDER BY seq DESC LIMIT 1`,
      ),
    )
    expect(refusals.rows[0]?.result).toEqual({
      status: 'denied',
      errorCode: 'BREAK_GLASS_NOTIFICATION_DEGRADED',
    })
    await ageReauth()
    const stale = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/break-glass-grants`,
      { rules: ['migration.staging-evidence'], reason: 'Hotfix for an outage, staging is down.' },
    )
    expect(stale.body.code).toBe('REAUTH_REQUIRED')
  })

  it('refuses rules break-glass cannot override and a reason that is too short', async () => {
    await reauth()
    const locked = await activateWeb({
      rules: ['migration.lint-errors'],
      reason: 'Hotfix for an outage, staging is down.',
    })
    expect(locked.body).toMatchObject({
      code: 'BREAK_GLASS_UNAVAILABLE',
      details: { reason: 'rule_not_overridable' },
    })
    const short = await activateWeb({ rules: ['migration.staging-evidence'], reason: 'hotfix' })
    expect(short.body.code).toBe('VALIDATION_FAILED')
  })

  it('activates a grant that notifies the owner, and a plan under it is accepted once', async () => {
    await reauth()
    const granted = await activateWeb({
      rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
      reason: 'Hotfix for an outage, staging is down.',
      durationMinutes: 15,
      maxUses: 1,
    })
    expect(granted.status).toBe(201)
    expect(granted.body).toMatchObject({
      grantId: expect.stringMatching(/^bgl_/),
      targetId: ids.productionTarget,
      uses: 0,
      maxUses: 1,
      notifications: { recorded: 1, sent: 1, failed: 0 },
    })
    expect(delivered).toEqual([{ kind: 'breakglass.activated', to: 'owner@example.test' }])
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb -> 'changes' AS changes FROM audit.audit_events
          WHERE action = 'breakglass.activated' ORDER BY seq DESC LIMIT 1`,
      ),
    )
    // The reason is bound by digest and length, never copied (BG-5).
    expect(audit.rows[0]?.changes).toMatchObject({
      grantId: granted.body.grantId,
      reasonLength: 'Hotfix for an outage, staging is down.'.length,
      reasonSha256: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    })
    expect(audit.rows[0]?.changes).not.toHaveProperty('reason')

    const planned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      { bundles: [orphanBundle()], defaults: DEFAULTS, breakGlassGrantId: granted.body.grantId },
    )
    expect(planned.status).toBe(201)
    // The evidence rule is overridden and shown; what break-glass cannot override still applies.
    expect(planned.body).toMatchObject({
      decision: 'require',
      overriddenRules: ['migration.staging-evidence'],
      requirements: expect.arrayContaining([
        { kind: 'break_glass', rules: ['migration.staging-evidence'] },
      ]),
    })
    // Without staging, lineage is unknown: an approval is still required (not overridable).
    expect(planned.body.policyRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'migration.fingerprint-lineage', result: 'unknown' }),
      ]),
    )
    expect(JSON.stringify(planned.body)).toContain('migration.staging-evidence')
    await reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.status).toBe(202)
    waiting = applied.body.id
    const grants = await db.asSuperuser((c) =>
      c.query('SELECT uses FROM breakglass.grants WHERE grant_id = $1', [granted.body.grantId]),
    )
    expect(grants.rows[0]?.uses).toBe(1)
    const used = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb -> 'actor' ->> 'viaBreakGlass' AS grant_id, operation_id
           FROM audit.audit_events WHERE action = 'breakglass.used' ORDER BY seq DESC LIMIT 1`,
      ),
    )
    expect(used.rows[0]).toEqual({ grant_id: granted.body.grantId, operation_id: applied.body.id })
    // Used up: another plan under it is refused.
    const again = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      { bundles: [orphanBundle()], defaults: DEFAULTS, breakGlassGrantId: granted.body.grantId },
    )
    expect(again.body).toMatchObject({
      code: 'BREAK_GLASS_UNAVAILABLE',
      details: { reason: 'grant_not_usable' },
    })
  })
})

/**
 * Walkthrough UXT-4 (maturation): an incident responder at night, staging unreachable. The
 * production plan is denied by the evidence rule; the availability read says what an activation
 * would answer (no channel: degraded acknowledgement needed) and hands back the re-plan request;
 * the person activates in degraded mode, re-plans the same bundles under the grant, needs a fresh
 * proof to accept, approves their own plan and the worker runs it.
 */
describe('break-glass v2 end to end (UXT-4)', () => {
  beforeAll(async () => {
    // The suite activates more often than the default daily limit allows (as an owner may set it).
    await db.asSuperuser((c) =>
      c.query(
        `INSERT INTO policy.rule_settings (scope_kind, scope_id, rule_id, revision, params, created_by)
         VALUES ('installation', 'installation', 'breakglass.rate', 1,
                 '{"activationsPerDay": 100, "grantMinutesPerTargetPerDay": 100000}', 'test')`,
      ),
    )
  })

  const productionPlan = (name: string, grantId?: string) =>
    owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      {
        bundles: [
          bundle({
            id: ulid(),
            name,
            up: `CREATE TABLE public.${name.replaceAll('-', '_')} (id int);\nGRANT SELECT ON public.${name.replaceAll('-', '_')} TO ${APP_ROLE};\n`,
            verify: `-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.${name.replaceAll('-', '_')};\n`,
            dependsOn: [first],
          }),
        ],
        defaults: DEFAULTS,
        ...(grantId === undefined ? {} : { breakGlassGrantId: grantId }),
      },
      silent,
    )

  it('tells the truth about availability, activates degraded, re-plans, needs a fresh proof and runs', async () => {
    const denied = await productionPlan('uxt-four')
    expect(denied.status, denied.text).toBe(201)
    expect(denied.body.decision).toBe('deny')
    const before = await owner.browser.call(
      'GET',
      `/api/v1/me/break-glass-availability?plan=${denied.body.id}`,
      undefined,
      silent,
    )
    expect(before.status, before.text).toBe(200)
    expect(before.body).toMatchObject({
      target: { targetId: ids.productionTarget, tier: 'prod' },
      permitted: true,
      notification: { enabledChannels: 0, degradedAllowed: true },
      modes: {
        external: {
          possible: false,
          refusals: [
            expect.objectContaining({
              code: 'BREAK_GLASS_NOTIFICATION_DEGRADED',
              remediation: expect.stringContaining('acknowledgeDegradedNotification'),
            }),
          ],
        },
        degraded: { possible: true, refusals: [] },
      },
      usableGrant: null,
      replan: { method: 'POST', body: { breakGlassGrantId: null } },
    })
    const rules = before.body.rules.map((r: { id: string }) => r.id)
    expect(rules).toContain('migration.staging-evidence')
    expect(before.body.replan.body.migrationIds).toHaveLength(1)
    // An operator may not activate: the read says so instead of advertising an override.
    await reauth()
    const granted = await activateWeb(
      {
        rules,
        reason: 'Staging is unreachable at night; the production hotfix cannot wait.',
        acknowledgeDegradedNotification: true,
        basedOnPlanId: denied.body.id,
      },
      silent,
    )
    expect(granted.status, granted.text).toBe(201)
    expect(granted.body.notificationMode).toBe('degraded_acknowledged')
    const after = await owner.browser.call(
      'GET',
      `/api/v1/me/break-glass-availability?plan=${denied.body.id}`,
      undefined,
      silent,
    )
    expect(after.body.usableGrant.grantId).toBe(granted.body.grantId)
    expect(after.body.replan.body.breakGlassGrantId).toBe(granted.body.grantId)
    // Re-plan the same bundles under the grant, as the read describes.
    const replanned = await owner.browser.call(
      'POST',
      after.body.replan.path,
      { ...after.body.replan.body, defaults: after.body.replan.body.defaults ?? DEFAULTS },
      silent,
    )
    expect(replanned.status, replanned.text).toBe(201)
    expect(replanned.body).toMatchObject({
      decision: 'require',
      overriddenRules: expect.arrayContaining(['migration.staging-evidence']),
    })
    // Accepting under the grant needs a fresh proof.
    await ageReauth()
    const stale = await owner.browser.call(
      'POST',
      `/api/v1/plans/${replanned.body.id}/apply`,
      {},
      silent,
    )
    expect([stale.status, stale.body.code]).toEqual([401, 'REAUTH_REQUIRED'])
    await reauth()
    const applied = await owner.browser.call(
      'POST',
      `/api/v1/plans/${replanned.body.id}/apply`,
      {},
      silent,
    )
    expect(applied.status, applied.text).toBe(202)
    const uses = await db.asSuperuser((c) =>
      c.query('SELECT use_no, operation_id FROM breakglass.uses WHERE grant_id = $1', [
        granted.body.grantId,
      ]),
    )
    expect(uses.rows).toEqual([{ use_no: 1, operation_id: applied.body.id }])
    if (applied.body.state === 'awaiting_approval') {
      await reauth()
      const approved = await owner.browser.call(
        'POST',
        `/api/v1/approvals/${applied.body.id}/approve`,
        { planHash: replanned.body.planHash, acknowledgeSelfApproval: true },
        silent,
      )
      expect(approved.status, approved.text).toBe(200)
    }
    await drive()
    expect(await operation(applied.body.id)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
  })

  it('cancels the waiting operation and invalidates the plans of a revoked grant', async () => {
    await reauth()
    const granted = await activateWeb(
      {
        rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
        reason: 'Second hotfix while staging is still unreachable at night.',
        maxUses: 2,
        acknowledgeDegradedNotification: true,
      },
      silent,
    )
    expect(granted.status, granted.text).toBe(201)
    const one = await productionPlan('uxt-revoke-one', granted.body.grantId)
    const two = await productionPlan('uxt-revoke-two', granted.body.grantId)
    expect([one.status, two.status]).toEqual([201, 201])
    await reauth()
    const applied = await owner.browser.call(
      'POST',
      `/api/v1/plans/${one.body.id}/apply`,
      {},
      silent,
    )
    expect(applied.status, applied.text).toBe(202)
    expect(applied.body.state).toBe('awaiting_approval')
    const revoked = await owner.browser.call(
      'POST',
      `/api/v1/me/break-glass-grants/${granted.body.grantId}/revoke`,
      { reason: 'The hotfix is no longer needed.' },
      silent,
    )
    expect(revoked.status, revoked.text).toBe(200)
    expect(await operation(applied.body.id)).toMatchObject({
      state: 'canceled',
      applyOutcome: 'not_started',
      errorCode: 'BREAK_GLASS_GRANT_ENDED',
    })
    const plan = await owner.browser.call('GET', `/api/v1/plans/${two.body.id}`)
    expect(plan.body.state).toBe('invalidated')
    // Nothing ran.
    await drive()
    expect((await operation(applied.body.id)).state).toBe('canceled')
  })

  it("refuses an approval once the plan's grant ended, and shows the grant's end to the approver (UXT-4 N3)", async () => {
    const granted = await activateWeb(
      {
        rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
        reason: 'A hotfix whose approval comes after the grant ended.',
        maxUses: 1,
        acknowledgeDegradedNotification: true,
      },
      silent,
    )
    expect(granted.status, granted.text).toBe(201)
    const planned = await productionPlan('uxt-late-approval', granted.body.grantId)
    expect(planned.status, planned.text).toBe(201)
    await reauth()
    const applied = await owner.browser.call(
      'POST',
      `/api/v1/plans/${planned.body.id}/apply`,
      {},
      silent,
    )
    expect(applied.status, applied.text).toBe(202)
    expect(applied.body.state).toBe('awaiting_approval')
    // While the grant holds: the approver sees it and its end. A one-use grant is used up by this
    // very plan's acceptance and still holds.
    const queued = async () =>
      (await owner.browser.call('GET', '/api/v1/approvals')).body.items.find(
        (i: { operationId: string }) => i.operationId === applied.body.id,
      )
    expect((await queued())?.breakGlass).toMatchObject({
      grantId: granted.body.grantId,
      state: 'used_up',
      approvable: true,
      expiresAt: expect.any(String),
    })
    const plan = await owner.browser.call('GET', `/api/v1/plans/${planned.body.id}`)
    expect(plan.body.breakGlass).toMatchObject({ grantId: granted.body.grantId, approvable: true })
    // UXT-4 N12: used up, but its operation still waits: the review is not due yet.
    const grantNow = async () =>
      (await owner.browser.call('GET', `/api/v1/break-glass-grants/${granted.body.grantId}`)).body
        .grant
    expect(await grantNow()).toMatchObject({ state: 'used_up', reviewState: 'pending' })
    // The grant's time runs out before anyone approves.
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE breakglass.grants SET created_at = clock_timestamp() - interval '20 minutes',
                expires_at = clock_timestamp() - interval '1 second' WHERE grant_id = $1`,
        [granted.body.grantId],
      )
      await c.query('COMMIT')
    })
    expect((await queued())?.breakGlass).toMatchObject({ state: 'expired', approvable: false })
    await reauth()
    const late = await owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/approve`,
      { planHash: planned.body.planHash, acknowledgeSelfApproval: true },
      silent,
    )
    expect([late.status, late.body.code, late.body.details]).toEqual([
      409,
      'BREAK_GLASS_GRANT_ENDED',
      { grantId: granted.body.grantId, state: 'expired' },
    ])
    expect(late.body.remediation).toMatch(/Plan the change again/)
    // Nothing was approved; the refusal is audited (in its own transaction, after the answer).
    const given = await db.asSuperuser((c) =>
      c.query('SELECT count(*)::int AS n FROM approvals.plan_approvals WHERE plan_id = $1', [
        planned.body.id,
      ]),
    )
    expect(given.rows[0]?.n).toBe(0)
    let denials: unknown[] = []
    for (let i = 0; i < 50 && denials.length === 0; i++) {
      denials = (
        await db.asSuperuser((c) =>
          c.query(
            `SELECT event::jsonb -> 'changes' AS changes FROM audit.audit_events
              WHERE action = 'authz.denied' AND event::jsonb -> 'changes' ->> 'reason' = 'break_glass_grant_ended'`,
          ),
        )
      ).rows
      if (denials.length === 0) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(denials).toEqual([
      { changes: { action: 'approval.approve', reason: 'break_glass_grant_ended' } },
    ])
    // The operation is still decidable the other way: a rejection ends it.
    await reauth()
    const rejected = await owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/reject`,
      { planHash: planned.body.planHash },
      silent,
    )
    expect(rejected.status, rejected.text).toBe(200)
    // The operation is over: now the review is due.
    expect(await grantNow()).toMatchObject({ state: 'expired', reviewState: 'due' })
  })

  it('serializes an approval and a revocation of its grant on the grant row (REV-BG R7-1)', async () => {
    const waiting = async (label: string) => {
      const granted = await activateWeb(
        {
          rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
          reason: `Race of an approval and a revocation, ${label}.`,
          maxUses: 1,
          acknowledgeDegradedNotification: true,
        },
        silent,
      )
      expect(granted.status, granted.text).toBe(201)
      const planned = await productionPlan(`uxt-race-${label}`, granted.body.grantId)
      expect(planned.status, planned.text).toBe(201)
      await reauth()
      const applied = await owner.browser.call(
        'POST',
        `/api/v1/plans/${planned.body.id}/apply`,
        {},
        silent,
      )
      expect(applied.body.state, applied.text).toBe('awaiting_approval')
      return { grantId: granted.body.grantId, plan: planned.body, operationId: applied.body.id }
    }
    const pending = <T>(p: Promise<T>) =>
      Promise.race([p.then(() => 'done'), new Promise((r) => setTimeout(() => r('waiting'), 700))])

    // 1. A revocation in flight holds the grant: the approval waits, then sees it and refuses.
    const a = await waiting('approve-waits')
    await reauth()
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SELECT 1 FROM breakglass.grants WHERE grant_id = $1 FOR UPDATE', [a.grantId])
      const approval = owner.browser.call(
        'POST',
        `/api/v1/approvals/${a.operationId}/approve`,
        { planHash: a.plan.planHash, acknowledgeSelfApproval: true },
        silent,
      )
      expect(await pending(approval)).toBe('waiting')
      await c.query(
        `INSERT INTO breakglass.revocations (grant_id, revoked_by, kind, cause)
         VALUES ($1, $2, 'self', 'manual')`,
        [a.grantId, owner.identityId],
      )
      await c.query('COMMIT')
      const answer = await approval
      expect([answer.status, answer.body.code, answer.body.details]).toEqual([
        409,
        'BREAK_GLASS_GRANT_ENDED',
        { grantId: a.grantId, state: 'revoked' },
      ])
    })
    await reauth()
    expect(
      (
        await owner.browser.call(
          'POST',
          `/api/v1/approvals/${a.operationId}/reject`,
          { planHash: a.plan.planHash },
          silent,
        )
      ).status,
    ).toBe(200)

    // 2. An approval in flight holds the grant for share: the revocation waits, then cancels
    // the operation the approval queued.
    const b = await waiting('revoke-waits')
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SELECT 1 FROM breakglass.grants WHERE grant_id = $1 FOR SHARE', [b.grantId])
      const revocation = owner.browser.call(
        'POST',
        `/api/v1/me/break-glass-grants/${b.grantId}/revoke`,
        {},
        silent,
      )
      expect(await pending(revocation)).toBe('waiting')
      await c.query('COMMIT')
      const answer = await revocation
      expect([answer.status, answer.body.state]).toEqual([200, 'revoked'])
    })
    expect(await operation(b.operationId)).toMatchObject({
      state: 'canceled',
      errorCode: 'BREAK_GLASS_GRANT_ENDED',
    })
  })

  it('invalidates a plan under an ended grant whose stored body holds an escaped NUL (VC-056)', async () => {
    const granted = await activateWeb(
      {
        rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
        reason: 'A hotfix whose plan body carries an escaped NUL character.',
        maxUses: 1,
        acknowledgeDegradedNotification: true,
      },
      silent,
    )
    expect(granted.status, granted.text).toBe(201)
    const planned = await productionPlan('uxt-nul-body', granted.body.grantId)
    expect(planned.status, planned.text).toBe(201)
    // A stored body may hold the six characters of an escaped NUL, which bare jsonb refuses. The
    // fixture edits the stored text (its hash no longer matches, so the plan is not read through
    // the API here) and restores it afterwards.
    const original = await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      const before = await c.query('SELECT body FROM operations.plan_bodies WHERE plan_id = $1', [
        planned.body.id,
      ])
      const changed = await c.query(
        `UPDATE operations.plan_bodies SET body = '{"untrusted":"a\\u0000b",' || substr(body, 2)
          WHERE plan_id = $1`,
        [planned.body.id],
      )
      expect(changed.rowCount).toBe(1)
      await c.query('COMMIT')
      return before.rows[0]?.body as string
    })
    try {
      const revoked = await owner.browser.call(
        'POST',
        `/api/v1/me/break-glass-grants/${granted.body.grantId}/revoke`,
        {},
        silent,
      )
      expect(revoked.status, revoked.text).toBe(200)
      const state = await db.asSuperuser((c) =>
        c.query('SELECT state FROM operations.plans WHERE plan_id = $1', [planned.body.id]),
      )
      expect(state.rows[0]?.state).toBe('invalidated')
    } finally {
      await db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query('SET LOCAL session_replication_role = replica')
        await c.query('UPDATE operations.plan_bodies SET body = $2 WHERE plan_id = $1', [
          planned.body.id,
          original,
        ])
        await c.query('COMMIT')
      })
    }
  })

  // Two concurrent applies: the suite's serve pool (5 connections, up to 2 per apply) bounds N.
  it('accepts exactly k of N concurrent plans under a grant with k uses', async () => {
    await reauth()
    const granted = await activateWeb(
      {
        rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
        reason: 'Parallel acceptance test of the use count under the grant.',
        maxUses: 1,
        acknowledgeDegradedNotification: true,
      },
      silent,
    )
    expect(granted.status, granted.text).toBe(201)
    const plans = []
    for (const n of [1, 2]) {
      const p = await productionPlan(`uxt-parallel-${n}`, granted.body.grantId)
      expect(p.status, p.text).toBe(201)
      plans.push(p.body)
    }
    await reauth()
    const results = await Promise.all(
      plans.map((p) => owner.browser.call('POST', `/api/v1/plans/${p.id}/apply`, {}, silent)),
    )
    const accepted = results.filter((r) => r.status === 202)
    expect(accepted).toHaveLength(1)
    for (const r of results.filter((x) => x.status !== 202)) {
      expect(r.body.code).toBe('BREAK_GLASS_REQUIRED')
    }
    const uses = await db.asSuperuser((c) =>
      c.query(
        `SELECT (SELECT uses FROM breakglass.grants WHERE grant_id = $1) AS counted,
                (SELECT count(*)::int FROM breakglass.uses WHERE grant_id = $1) AS recorded,
                (SELECT count(*)::int FROM audit.audit_events WHERE action = 'breakglass.used'
                   AND event::jsonb -> 'changes' ->> 'grantId' = $1) AS audited`,
        [granted.body.grantId],
      ),
    )
    expect(uses.rows[0]).toEqual({ counted: 1, recorded: 1, audited: 1 })
    // Clean up: the waiting operations end with the grant.
    await owner.browser.call(
      'POST',
      `/api/v1/me/break-glass-grants/${granted.body.grantId}/revoke`,
      {},
      silent,
    )
  })

  it('refuses at dispatch an operation whose grant expired while it waited for its approval', async () => {
    // A grant that ends in 20 seconds (inserted directly: the shortest activation is a minute).
    const grantId = newId('bgl', Date.now())
    await db.asSuperuser((c) =>
      c.query(
        `INSERT INTO breakglass.grants (grant_id, identity_id, target_id, rules, reason, created_at, expires_at, max_uses)
         SELECT $1, $2, $3, ARRAY['migration.dependencies-verified', 'migration.staging-evidence'],
                'Short grant for the expiry test of the dispatch admission.',
                clock_timestamp() - interval '1 minute', clock_timestamp() + interval '20 seconds', 1`,
        [grantId, owner.identityId, ids.productionTarget],
      ),
    )
    const planned = await productionPlan('uxt-expiry', grantId)
    expect(planned.status, planned.text).toBe(201)
    await reauth()
    const applied = await owner.browser.call(
      'POST',
      `/api/v1/plans/${planned.body.id}/apply`,
      {},
      silent,
    )
    expect(applied.status, applied.text).toBe(202)
    if (applied.body.state === 'awaiting_approval') {
      await reauth()
      expect(
        (
          await owner.browser.call(
            'POST',
            `/api/v1/approvals/${applied.body.id}/approve`,
            { planHash: planned.body.planHash, acknowledgeSelfApproval: true },
            silent,
          )
        ).status,
      ).toBe(200)
    }
    // Wait for the database clock to pass the grant's end.
    for (;;) {
      const r = await db.asSuperuser((c) =>
        c.query(
          'SELECT expires_at <= clock_timestamp() AS ended FROM breakglass.grants WHERE grant_id = $1',
          [grantId],
        ),
      )
      if (r.rows[0]?.ended === true) break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    await drive()
    expect(await operation(applied.body.id)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_started',
      errorCode: 'BREAK_GLASS_GRANT_ENDED',
    })
  }, 60_000)
})

describe('plan list and operation cancel over REST', () => {
  it('lists the plans the caller may read, newest first, with filters and an opaque cursor', async () => {
    const all = await owner.browser.call('GET', '/api/v1/plans?limit=200')
    expect(all.status).toBe(200)
    const ids = all.body.items.map((p: { id: string }) => p.id)
    expect(ids).toEqual([...ids].sort().reverse())
    expect(all.body.items.length).toBeGreaterThanOrEqual(4)
    const denied = await owner.browser.call(
      'GET',
      '/api/v1/plans?state=denied&kind=migration.apply',
    )
    expect(denied.body.items.length).toBeGreaterThanOrEqual(1)
    for (const p of denied.body.items)
      expect(p).toMatchObject({ state: 'denied', kind: 'migration.apply' })
    const first = await owner.browser.call('GET', '/api/v1/plans?limit=1')
    expect(first.body.items).toHaveLength(1)
    expect(first.body.nextCursor).toMatch(/^p1_/)
    const second = await owner.browser.call(
      'GET',
      `/api/v1/plans?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    )
    expect(second.body.items[0].id < first.body.items[0].id).toBe(true)
    const bad = await owner.browser.call('GET', '/api/v1/plans?cursor=o1_x', undefined, silent)
    expect(bad.body.code).toBe('VALIDATION_FAILED')
  })

  it('cancels an operation that has not started, once, and never one that ran', async () => {
    expect(waiting).toMatch(/^op_/)
    const before = await operation(waiting)
    expect(before).toMatchObject({ state: 'awaiting_approval', nextAction: 'approve' })
    const canceled = await owner.browser.call('POST', `/api/v1/operations/${waiting}/cancel`, {})
    expect(canceled.status).toBe(200)
    expect(canceled.body).toMatchObject({
      id: waiting,
      state: 'canceled',
      applyOutcome: 'not_started',
      errorCode: 'OPERATION_CANCELLED',
      nextAction: 'none',
    })
    const again = await owner.browser.call('POST', `/api/v1/operations/${waiting}/cancel`, {})
    expect(again.status).toBe(409)
    expect(again.body).toMatchObject({
      code: 'OPERATION_NOT_CANCELABLE',
      details: { state: 'canceled' },
    })
    const done = await owner.browser.call('GET', '/api/v1/operations?state=succeeded&limit=1')
    const ran = done.body.items[0].id
    const refused = await owner.browser.call('POST', `/api/v1/operations/${ran}/cancel`, {})
    expect(refused.body).toMatchObject({
      code: 'OPERATION_NOT_CANCELABLE',
      details: { state: 'succeeded' },
    })
    const unknown = await owner.browser.call(
      'POST',
      `/api/v1/operations/op_${newUlid(Date.now())}/cancel`,
      {},
    )
    expect([unknown.status, unknown.body.code]).toEqual([404, 'OPERATION_NOT_FOUND'])
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT action, event::jsonb -> 'result' ->> 'errorCode' AS code FROM audit.audit_events
          WHERE operation_id = $1 ORDER BY seq DESC LIMIT 1`,
        [waiting],
      ),
    )
    expect(audit.rows[0]?.code).toBe('OPERATION_CANCELLED')
  })

  it('verifies again on request an operation that needs attention, never one that finished (E10)', async () => {
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT operation_id FROM operations.operations
          WHERE kind = 'migration.apply' AND state = 'succeeded' ORDER BY created_at LIMIT 1`,
      ),
    )
    const id = String(rows[0]?.operation_id)
    const finished = await owner.browser.call(
      'POST',
      `/api/v1/operations/${id}/retry-verification`,
      {},
    )
    expect([finished.status, finished.body]).toMatchObject([
      409,
      { code: 'OPERATION_NOT_RETRYABLE', details: { state: 'succeeded' } },
    ])
    const unknown = await owner.browser.call(
      'POST',
      `/api/v1/operations/op_${newUlid(Date.now())}/retry-verification`,
      {},
    )
    expect([unknown.status, unknown.body.code]).toEqual([404, 'OPERATION_NOT_FOUND'])
    // As a verification that could not run leaves it (a lock or statement timeout, an unreachable target).
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET state = 'needs_attention', verification_outcome = 'error'
          WHERE operation_id = $1`,
        [id],
      )
      await c.query(
        `UPDATE migrations.operation_migrations SET verification_outcome = 'error', error_code = 'VERIFICATION_ERROR'
          WHERE operation_id = $1`,
        [id],
      )
      await c.query('COMMIT')
    })
    await drive()
    expect((await operation(id)).state).toBe('needs_attention')
    const requested = await owner.browser.call(
      'POST',
      `/api/v1/operations/${id}/retry-verification`,
      {},
    )
    expect([requested.status, requested.body.state]).toEqual([202, 'needs_attention'])
    // An open request is kept, never doubled.
    const twice = await owner.browser.call(
      'POST',
      `/api/v1/operations/${id}/retry-verification`,
      {},
    )
    expect(twice.status).toBe(202)
    await drive()
    expect(await operation(id)).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    const audit = await db.asSuperuser((c) =>
      c.query(`SELECT action FROM audit.audit_events WHERE operation_id = $1 ORDER BY seq`, [id]),
    )
    const actions = audit.rows.map((r) => r.action)
    expect(actions.filter((a) => a === 'operation.retry_verification')).toHaveLength(2)
    const requests = await db.asSuperuser((c) =>
      c.query(
        'SELECT count(*)::int AS n FROM recovery.verification_retries WHERE operation_id = $1',
        [id],
      ),
    )
    expect(requests.rows[0]?.n).toBe(1)
  })

  // VC-006: needs_attention had no exit outside four migration kinds; a person now closes it.
  it('force-releases an operation that needs attention through a plan: nothing runs again, a finished one is refused', async () => {
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        `SELECT operation_id FROM operations.operations
          WHERE kind = 'migration.apply' AND state = 'succeeded' ORDER BY created_at DESC LIMIT 1`,
      ),
    )
    const id = String(rows[0]?.operation_id)
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET state = 'needs_attention', verification_outcome = 'error'
          WHERE operation_id = $1`,
        [id],
      )
      await c.query('COMMIT')
    })
    const path = `/api/v1/operations/${id}/force-release`
    const empty = await owner.browser.call('POST', path, { outcome: 'applied', reason: '' })
    expect(empty.status).toBe(422)
    // The change was applied: "not applied" contradicts what the engine knows.
    const contradiction = await owner.browser.call('POST', path, {
      outcome: 'not_applied',
      reason: 'It never ran.',
    })
    expect([contradiction.status, contradiction.body.code]).toEqual([422, 'VALIDATION_FAILED'])
    const { plan, operation: release } = await planAndApply(
      path,
      { outcome: 'applied', reason: 'The table exists on the target; verified by hand.' },
      { reauth: true },
    )
    expect(plan).toMatchObject({ kind: 'operation.force_release', class: 'high' })
    expect(await operation(release.id)).toMatchObject({ state: 'succeeded' })
    expect(await operation(id)).toMatchObject({
      state: 'verification_failed',
      applyOutcome: 'applied',
      verificationOutcome: 'failed',
    })
    const finished = await owner.browser.call('POST', path, {
      outcome: 'applied',
      reason: 'Again.',
    })
    expect([finished.status, finished.body]).toMatchObject([
      409,
      { code: 'OPERATION_NOT_RELEASABLE', details: { state: 'verification_failed' } },
    ])
    const unknown = await owner.browser.call(
      'POST',
      `/api/v1/operations/op_${newUlid(Date.now())}/force-release`,
      { outcome: 'applied', reason: 'x' },
    )
    expect([unknown.status, unknown.body.code]).toEqual([404, 'OPERATION_NOT_FOUND'])
    const closed = await db.asSuperuser((c) =>
      c.query(
        `SELECT detail AS d FROM operations.operation_events
          WHERE operation_id = $1 AND to_state = 'verification_failed'`,
        [id],
      ),
    )
    expect(closed.rows[0]?.d).toMatchObject({ supersededBy: release.id, statedOutcome: 'applied' })
  })

  it('rejects an approval of a kind that verifies: the operation ends canceled, nothing ran', async () => {
    await reauth()
    const granted = await activateWeb({
      rules: ['migration.staging-evidence', 'migration.dependencies-verified'],
      reason: 'Second hotfix for the outage, staging is still down.',
      durationMinutes: 15,
      maxUses: 1,
    })
    expect(granted.status).toBe(201)
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      {
        bundles: [
          bundle({
            id: ulid(),
            name: 'prod-only-two',
            up: `CREATE TABLE public.prod_only_two (id int);\nGRANT SELECT ON public.prod_only_two TO ${APP_ROLE};\n`,
            verify: '-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.prod_only_two;\n',
            dependsOn: [first],
          }),
        ],
        defaults: DEFAULTS,
        breakGlassGrantId: granted.body.grantId,
      },
    )
    expect(planned.body.decision).toBe('require')
    await reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect(applied.body).toMatchObject({
      state: 'awaiting_approval',
      verificationOutcome: 'pending',
    })
    await reauth()
    const rejected = await owner.browser.call(
      'POST',
      `/api/v1/approvals/${applied.body.id}/reject`,
      {
        planHash: planned.body.planHash,
      },
    )
    expect(rejected.status).toBe(200)
    expect(await operation(applied.body.id)).toMatchObject({
      state: 'canceled',
      applyOutcome: 'not_started',
      verificationOutcome: 'not_applicable',
      errorCode: 'OPERATION_CANCELLED',
    })
  })
})

/**
 * The CLI as a real process against this server over HTTP (order §68): a
 * service account's API key in a profile, reads, a local project with a
 * new bundle, plan, apply with waiting (the worker runs while the CLI
 * polls), the exit codes, NDJSON, an unreachable server and a watch that
 * times out. The CLI talks REST only; the test reads the database only to
 * check independently.
 */
const CLI_MAIN = fileURLToPath(new URL('../../cli/src/main.ts', import.meta.url))
// EXDB_CLI_BIN runs the same suite against an installed CLI: the packed
// artifact, installed outside the monorepo (apps/cli/test/install.test.ts).
const INSTALLED_CLI = process.env['EXDB_CLI_BIN']
const CLI_COMMAND: readonly [string, readonly string[]] =
  INSTALLED_CLI === undefined || INSTALLED_CLI === ''
    ? ['bun', ['--conditions=@exponetdb/source', CLI_MAIN]]
    : [INSTALLED_CLI, []]

// OD-70 (d): revisions are permanent (append-only); a person may purge the ones no plan ever
// referenced once they are older than 90 days, with re-authentication, audited.
describe('the purge of unreferenced bundle revisions (OD-70)', () => {
  const revisionsOf = async (migrationId: string) =>
    (
      await db.asSuperuser((c) =>
        c.query(
          'SELECT count(*)::int AS n FROM migrations.bundle_revisions WHERE migration_id = $1',
          [migrationId],
        ),
      )
    ).rows[0]?.n
  const backdate = (migrationIds: readonly string[] | 'all') =>
    db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE migrations.bundle_revisions SET ingested_at = now() - interval '100 days'
          WHERE project_id = $1 AND ($2::text[] IS NULL OR migration_id = ANY ($2::text[]))`,
        [ids.project, migrationIds === 'all' ? null : migrationIds],
      )
      await c.query('COMMIT')
    })
  const ingest = async (name: string) => {
    const id = ulid()
    const r = await owner.browser.call('POST', `/api/v1/projects/${ids.project}/bundles`, {
      bundles: [
        bundle({ id, name, up: `CREATE TABLE public.${name.replaceAll('-', '_')} (id int);\n` }),
      ],
      defaults: DEFAULTS,
    })
    expect(r.status, r.text).toBe(200)
    return id
  }
  const path = () => `/api/v1/projects/${ids.project}/bundle-revisions/purge`

  it('purges only never-planned revisions older than 90 days, through a planned operation', async () => {
    const old = await ingest('purge-old')
    // Every revision of the project is old now, also those earlier tests planned and applied.
    await backdate('all')
    const recent = await ingest('purge-recent')
    const planned = await db.asSuperuser((c) =>
      c.query(
        `SELECT DISTINCT r.migration_id AS id FROM migrations.bundle_revisions r
          WHERE r.project_id = $1 AND EXISTS (SELECT FROM operations.plan_bodies b WHERE b.body LIKE '%' || r.migration_id || '%')
          LIMIT 1`,
        [ids.project],
      ),
    )
    const referenced = String(planned.rows[0]?.id)
    expect(referenced).toMatch(/^[0-7]/)

    const empty = await owner.browser.call('POST', path(), { reason: '' })
    expect([empty.status, empty.body.code]).toEqual([422, 'VALIDATION_FAILED'])
    const { plan, operation: purge } = await planAndApply(
      path(),
      { reason: 'The disk filled with test bundles nobody planned.' },
      { reauth: true },
    )
    expect(plan).toMatchObject({ kind: 'migration.revisions.purge', class: 'high' })
    expect(await operation(purge.id)).toMatchObject({ state: 'succeeded' })
    expect(await revisionsOf(old)).toBe(0)
    expect(await revisionsOf(recent)).toBe(1)
    expect(await revisionsOf(referenced)).toBeGreaterThan(0)
    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb AS e FROM audit.audit_events
          WHERE action = 'migration.revisions.purged' ORDER BY seq DESC LIMIT 1`,
      ),
    )
    // The worker writes the deletion's event (the person's apply has its own, plan.apply).
    expect(audit.rows[0]?.e).toMatchObject({
      actor: { kind: 'system' },
      refs: { operationId: purge.id, planId: plan.id },
      changes: { projectId: ids.project, purged: expect.any(Number), bytes: expect.any(Number) },
    })
    expect(audit.rows[0]?.e.changes.purged).toBeGreaterThan(0)
    // Nothing left to purge: refused at planning.
    const again = await owner.browser.call('POST', path(), { reason: 'Again.' })
    expect([again.status, again.body]).toMatchObject([
      409,
      { code: 'REGISTRY_CONFLICT', details: { reason: 'nothing_to_purge' } },
    ])
  })

  // Review of OD-70 (d): the worker's function deletes only what a running purge operation lists.
  it('refuses a direct purge call of the worker that no running purge operation names', async () => {
    const id = await ingest('purge-direct')
    await backdate([id])
    const direct = await stores.worker
      .query(
        'test.purge.direct',
        'SELECT purged FROM migrations.purge_revisions($1, $2, $3::text[], $4::int[])',
        [`op_${newUlid(Date.now())}`, ids.project, [id], [1]],
      )
      .catch((e: unknown) => e)
    expect(direct).toMatchObject({ sqlstate: 'EXM02' })
    expect(await revisionsOf(id)).toBe(1)
  })

  it('never lets the database delete a revision a plan references, also with the purge flag set', async () => {
    const planned = await db.asSuperuser((c) =>
      c.query(
        `SELECT r.migration_id AS id FROM migrations.bundle_revisions r
          WHERE EXISTS (SELECT FROM operations.plan_bodies b WHERE b.body LIKE '%' || r.migration_id || '%') LIMIT 1`,
      ),
    )
    const id = String(planned.rows[0]?.id)
    const direct = await db
      .asSuperuser((c) =>
        c.query('DELETE FROM migrations.bundle_revisions WHERE migration_id = $1', [id]),
      )
      .catch((e: unknown) => e)
    expect(direct).toMatchObject({ code: expect.stringMatching(/^EX/) })
    const flagged = await db
      .asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query(`SELECT set_config('exponetdb.revision_purge', 'on', true)`)
        try {
          await c.query('DELETE FROM migrations.bundle_revisions WHERE migration_id = $1', [id])
        } finally {
          await c.query('ROLLBACK')
        }
      })
      .catch((e: unknown) => e)
    expect(flagged).toMatchObject({ code: expect.stringMatching(/^EX/) })
    expect(await revisionsOf(id)).toBeGreaterThan(0)
  })
})

describe('the CLI as a process', () => {
  let listener: ServerType
  let base = ''
  let home = ''
  let projectDir = ''

  async function cli(args: readonly string[], options: { drive?: boolean; cwd?: string } = {}) {
    const child = spawn(CLI_COMMAND[0], [...CLI_COMMAND[1], ...args], {
      cwd: options.cwd ?? projectDir,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: home,
        EXPONETDB_CONFIG_DIR: join(home, 'config'),
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d
    })
    let running = true
    const done = new Promise<number>((resolve) => {
      child.on('close', (code) => {
        running = false
        resolve(code ?? -1)
      })
    })
    if (options.drive === true) {
      while (running) {
        await drive()
        await new Promise((r) => setTimeout(r, 150))
      }
    }
    const code = await done
    return { code, stdout, stderr }
  }

  const json = (out: { stdout: string }) => JSON.parse(out.stdout)

  beforeAll(async () => {
    listener = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await new Promise((r) => setTimeout(r, 50))
    base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
    home = await mkdtemp(join(tmpdir(), 'exdb-cli-proc-'))
    projectDir = join(home, 'repo')
    await mkdir(projectDir)
    // A service account with the developer role and a nonprod-only API key.
    const account = await owner.browser.call('POST', '/api/v1/service-accounts', {
      displayName: 'CI deploy',
    })
    expect(account.status, JSON.stringify(account.body)).toBe(201)
    const binding = await owner.browser.call('POST', '/api/v1/role-bindings', {
      identityId: account.body.id,
      roleId: 'developer',
      scope: { kind: 'global' },
    })
    expect(binding.status, JSON.stringify(binding.body)).toBe(201)
    await reauth()
    expect(
      (await owner.browser.call('POST', `/api/v1/plans/${binding.body.id}/apply`, {})).status,
    ).toBe(202)
    await drive()
    await reauth()
    const key = await owner.browser.call(
      'POST',
      `/api/v1/service-accounts/${account.body.id}/api-keys`,
      {
        scopes: [
          'targets.read',
          'migrations.read',
          'migrations.plan',
          'migrations.apply:nonprod',
          'schema.read',
          'diagnostics.read',
        ],
        restrictions: { tiers: ['nonprod', 'prod'], targets: { kind: 'all' } },
        lifetimeDays: 30,
        // Reading and planning production: the key carries no production apply scope.
        acknowledgeProductionWrite: true,
      },
    )
    expect(key.status, JSON.stringify(key.body)).toBe(201)
    await writeFile(join(home, 'ci.key'), key.body.secret, { mode: 0o600 })
    await chmod(join(home, 'ci.key'), 0o600)
  }, 120_000)

  afterAll(async () => {
    await new Promise<void>((r) => listener?.close(() => r()))
    await rm(home, { recursive: true, force: true })
  })

  it('reads through a profile with an API key, in every output format', async () => {
    const added = await cli([
      'profile',
      'add',
      'ci',
      '--server',
      base,
      '--auth',
      'api-key',
      '--key-file',
      join(home, 'ci.key'),
      '--use',
    ])
    expect(added.code, added.stderr).toBe(0)
    const who = await cli(['whoami', '--json'])
    expect(who.code, who.stderr).toBe(0)
    expect(json(who)).toMatchObject({
      schema: 'exponetdb.cli-output/v1',
      status: 'ok',
      context: { server: base, profile: 'ci', installationId: db.installationId },
      data: { auth: 'api-key' },
    })
    expect(who.stdout + who.stderr).not.toContain('exak_')
    const targets = await cli(['target', 'list', '-o', 'ndjson'])
    expect(targets.code, targets.stderr).toBe(0)
    const records = targets.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(records.at(-1)).toMatchObject({ type: 'result', status: 'ok' })
    expect(
      records
        .filter((r) => r.type === 'item')
        .map((r) => r.data.id)
        .sort(),
    ).toEqual([ids.stagingTarget, ids.productionTarget, ids.observedTarget].sort())
    const table = await cli(['target', 'show', `${slug}/platform/staging`])
    expect(table.code).toBe(0)
    expect(table.stdout).toContain(`${slug}/platform/staging`)
    expect(table.stdout).not.toContain('\u001b[')
    const status = await cli(['migration', 'status', '--target', ids.stagingTarget, '--json'])
    expect(json(status).data.applied.map((e: { migrationId: string }) => e.migrationId)).toContain(
      first,
    )
    // Audit needs audit.read, which the developer role does not hold: exit 3 with the catalog code.
    const audit = await cli(['audit', 'list', '--json'])
    expect([audit.code, json(audit).error.code]).toEqual([3, 'PERMISSION_DENIED'])
  })

  it('authors a bundle locally, plans it on staging and applies it, exiting 0 only when verified', async () => {
    await writeFile(
      join(projectDir, 'exponetdb.project.yaml'),
      [
        'schema: exponetdb.project/v1',
        `project: ${slug}/platform`,
        'layout: bundles',
        'defaults:',
        '  lockTimeout: 5s',
        '  statementTimeout: 15m',
        '  role: owner',
        '  searchPath: [public]',
        'executionRoles:',
        `  owner: ${OWNER_ROLE}`,
        'managedScope:',
        '  includeSchemas: [public]',
        '  excludeSchemas: []',
        'lintProfile: strict',
        'bundleRoots:',
        '  - migrations',
        '',
      ].join('\n'),
    )
    await mkdir(join(projectDir, 'migrations'))
    // The stream already holds the bundle applied earlier, byte for byte.
    const earlier = bundle({ id: first, name: 'add-leads', up: LEADS, verify: LEADS_VERIFY })
    await mkdir(join(projectDir, 'migrations', earlier.directory))
    for (const [name, text] of Object.entries(earlier.files)) {
      await writeFile(join(projectDir, 'migrations', earlier.directory, name), text)
    }
    const made = await cli(['migration', 'new', 'cli-notes', '--json'])
    expect(json(made).data.dependsOn).toEqual([first])
    expect(made.code, made.stderr).toBe(0)
    const bundleDir = json(made).data.path
    await writeFile(
      join(bundleDir, 'up.sql'),
      `CREATE TABLE public.cli_notes (id bigint PRIMARY KEY, body text NOT NULL);\nGRANT SELECT ON public.cli_notes TO ${APP_ROLE};\n`,
    )
    await writeFile(
      join(bundleDir, 'verify.sql'),
      '-- check: notes readable\nSELECT count(*) >= 0 AS ok FROM public.cli_notes;\n',
    )
    const lint = await cli(['migration', 'lint', '--tier', 'nonprod', '--json'])
    expect(lint.code, lint.stdout).toBe(0)

    const planned = await cli([
      'migration',
      'plan',
      json(made).data.migrationId,
      '--target',
      ids.stagingTarget,
      '--json',
    ])
    expect(planned.code, planned.stdout + planned.stderr).toBe(0)
    const plan = json(planned)
    expect(plan).toMatchObject({
      status: 'ok',
      planId: expect.stringMatching(/^pln_/),
      data: { kind: 'migration.apply', decision: 'allow' },
    })
    expect(plan.next).toEqual([`exponetdb plan apply ${plan.planId} --wait`])
    const shown = await cli(['plan', 'show', plan.planId])
    expect(shown.stdout).toContain('Migration plan')
    expect(shown.stdout).toContain('cli-notes')

    // Accepted without waiting: exit 0, status accepted, never succeeded.
    const accepted = await cli(['plan', 'apply', plan.planId, '--no-wait', '--json'])
    expect(accepted.code, accepted.stderr).toBe(0)
    expect(json(accepted)).toMatchObject({ status: 'accepted', data: { state: 'queued' } })
    const operationId = json(accepted).operationId
    // A watch that ends before the worker ran: exit 6, the operation continues.
    const timedOut = await cli([
      'operation',
      'watch',
      operationId,
      '--timeout-wait',
      '1s',
      '--json',
    ])
    expect([timedOut.code, json(timedOut).error.code]).toEqual([6, 'WATCH_TIMEOUT'])
    // With the worker running: applied and verified, exit 0.
    const watched = await cli(['operation', 'watch', operationId, '-o', 'ndjson'], { drive: true })
    expect(watched.code, watched.stdout + watched.stderr).toBe(0)
    const lines = watched.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines.some((l) => l.type === 'progress')).toBe(true)
    expect(lines.at(-1)).toMatchObject({
      type: 'result',
      status: 'ok',
      data: { state: 'succeeded', applyOutcome: 'applied', verificationOutcome: 'passed' },
    })
    const after = await cli(['migration', 'status', '--target', ids.stagingTarget, '--json'])
    expect(json(after).data.applied.map((e: { migrationId: string }) => e.migrationId)).toContain(
      json(made).data.migrationId,
    )
    // Independently: the staging database's own ledger has the row with the local checksum.
    const sums = json(await cli(['migration', 'checksum', '--json']))
    const local = sums.data.items.find(
      (i: { migrationId: string }) => i.migrationId === json(made).data.migrationId,
    )
    const dbs = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}/databases`)
    const stagingName = dbs.body.items.find(
      (d: { placement: { targetId: string } | null }) =>
        d.placement?.targetId === ids.stagingTarget,
    ).name
    const client = await superuserClient(pg17, stagingName)
    try {
      const row = await client.query(
        'SELECT checksum, operation_id FROM exponetdb.schema_migrations WHERE migration_id = $1',
        [json(made).data.migrationId],
      )
      expect(row.rows).toEqual([{ checksum: local.checksum, operation_id: operationId }])
    } finally {
      await client.end()
    }

    // Production: the key holds no production apply scope; planning works, applying is exit 3.
    const prod = await cli([
      'migration',
      'plan',
      json(made).data.migrationId,
      '--target',
      ids.productionTarget,
      '--json',
    ])
    expect(prod.code, prod.stdout + prod.stderr).toBe(0)
    const prodApply = await cli([
      'plan',
      'apply',
      json(prod).planId,
      '--yes',
      '--no-input',
      '--json',
    ])
    expect(prodApply.code, prodApply.stdout).toBe(3)
    expect(json(prodApply).error.code).toBe('INSUFFICIENT_SCOPE')
    const plans = await cli(['plan', 'list', '--mine', '--json'])
    expect(json(plans).data.items.map((p: { id: string }) => p.id)).toEqual(
      expect.arrayContaining([plan.planId, json(prod).planId]),
    )
  })

  it('E18: a plan of the whole local source opens applied_not_in_source for an applied bundle the source lost, and clears it when the bundle is back', async () => {
    const earlier = bundle({ id: first, name: 'add-leads', up: LEADS, verify: LEADS_VERIFY })
    const kept = join(projectDir, earlier.directory)
    const findings = async () =>
      (
        await owner.browser.call('GET', `/api/v1/targets/${ids.stagingTarget}/findings?kind=health`)
      ).body.items.filter((f: { code: string }) => f.code === 'applied_not_in_source') as {
        code: string
        state: string
        summary: string
      }[]
    expect(await findings()).toEqual([])
    // The applied bundle leaves the repository (deleted, or left on another branch).
    await rename(join(projectDir, 'migrations', earlier.directory), kept)
    // Nothing is pending, so the plan itself is refused; the comparison is recorded all the same.
    const lost = await cli(['migration', 'plan', '--target', ids.stagingTarget, '--json'])
    expect(lost.code).not.toBe(0)
    const open = await findings()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ code: 'applied_not_in_source', state: 'open' })
    expect(open[0]?.summary).toMatch(/^1 migration applied on this target is missing/)
    // Opening is audited with the caller: the CLI's service account.
    const detected = await db.asSuperuser((c) =>
      c.query(
        `SELECT event::jsonb AS e FROM audit.audit_events
          WHERE action = 'ledger.applied_not_in_source.detected' ORDER BY seq DESC LIMIT 1`,
      ),
    )
    expect(detected.rows[0]?.e).toMatchObject({
      actor: { kind: 'service' },
      subject: { targetId: ids.stagingTarget },
      refs: { migrationIds: [first] },
    })
    // A plan of named bundles is not the whole source: it says nothing either way.
    const named = await cli([
      'migration',
      'plan',
      (await readdir(join(projectDir, 'migrations')))[0]?.slice(0, 26) ?? '',
      '--target',
      ids.stagingTarget,
      '--json',
    ])
    expect(named.code).not.toBe(0)
    expect(await findings()).toHaveLength(1)
    // The bundle is back: the next plan of the whole source clears the finding.
    await rename(kept, join(projectDir, 'migrations', earlier.directory))
    await cli(['migration', 'plan', '--target', ids.stagingTarget, '--json'])
    expect(await findings()).toEqual([])
  })

  it('E18: an invalid whole source records nothing, and a source behind the target only says so in the plan', async () => {
    const findings = async () =>
      (
        await owner.browser.call('GET', `/api/v1/targets/${ids.stagingTarget}/findings?kind=health`)
      ).body.items.filter((f: { code: string }) => f.code === 'applied_not_in_source')
    const plan = (bundles: unknown[]) =>
      owner.browser.call('POST', `/api/v1/targets/${ids.stagingTarget}/migrations/plans`, {
        bundles,
        defaults: DEFAULTS,
        sourceComplete: true,
      })
    expect(await findings()).toEqual([])
    const pending = bundle({
      id: early,
      name: 'early',
      up: `CREATE TABLE public.early (id int);\nGRANT SELECT ON public.early TO ${APP_ROLE};\n`,
      verify: '-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.early;\n',
    })
    // A directory that does not name its manifest's id: refused at ingest, nothing recorded.
    const forged = await plan([{ ...pending, directory: `${ulid()}_early` }])
    expect(forged.status).toBe(422)
    expect(await findings()).toEqual([])
    // Every applied migration is newer than this source's newest bundle: an old clone.
    const behind = await plan([pending])
    expect(behind.status).toBe(201)
    expect(behind.body.change.analysis.sourceCheck).toMatchObject({
      newestId: early,
      appliedNotInSource: [],
      behind: expect.arrayContaining([first]),
    })
    expect(await findings()).toEqual([])
  })

  it('answers PLAN_DENIED for a denied plan: 403 over REST, exit 4 in the CLI (G6 finding O5)', async () => {
    // A production plan without staging evidence is denied (migration.staging-evidence).
    const deniedBundle = () =>
      bundle({
        id: ulid(),
        name: 'denied-for-o5',
        up: `CREATE TABLE public.denied_o5 (id int);\nGRANT SELECT ON public.denied_o5 TO ${APP_ROLE};\n`,
        verify: '-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.denied_o5;\n',
        dependsOn: [first],
      })
    // Over REST, by a caller that holds migrations.apply:prod (the owner): the plan state
    // decides after authorization, and it is PLAN_DENIED, never PLAN_STALE.
    const planned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.productionTarget}/migrations/plans`,
      { bundles: [deniedBundle()], defaults: DEFAULTS },
    )
    expect(planned.status, JSON.stringify(planned.body)).toBe(201)
    expect([planned.body.decision, planned.body.state]).toEqual(['deny', 'denied'])
    await reauth()
    const applied = await owner.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
    expect([applied.status, applied.body.code]).toEqual([403, 'PLAN_DENIED'])
    // In the CLI, with the service account's key: the denied plan is a policy block (exit 4).
    const key = (await readFile(join(home, 'ci.key'), 'utf8')).trim()
    const denied = await app.request(`/api/v1/targets/${ids.productionTarget}/migrations/plans`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ bundles: [deniedBundle()], defaults: DEFAULTS }),
    })
    const plan = (await denied.json()) as { id: string; decision: string; state: string }
    expect(denied.status, JSON.stringify(plan)).toBe(201)
    expect([plan.decision, plan.state]).toEqual(['deny', 'denied'])
    const cliApply = await cli(['plan', 'apply', plan.id, '--yes', '--no-input', '--json'])
    expect(cliApply.code, cliApply.stdout + cliApply.stderr).toBe(4)
    expect(json(cliApply)).toMatchObject({ status: 'failed', error: { code: 'PLAN_DENIED' } })
  })

  it('exits 5 when the server cannot be reached, and 2 on a usage error', async () => {
    const down = await cli(['target', 'list', '--server', 'http://127.0.0.1:9', '--json'])
    expect(down.code).toBe(5)
    expect(json(down).error.code).toBe('TRANSPORT_FAILED')
    const usage = await cli(['target', 'lst'])
    expect(usage.code).toBe(2)
    expect(usage.stderr).toContain('Did you mean: exponetdb target list')
    expect((await readdir(join(home, 'config'))).sort()).toEqual(['profiles.json'])
  })
})

describe('a data change in pieces over REST (ADR-0049 §7)', () => {
  const steer = (id: string, wish: string, headers?: never) =>
    owner.browser.call('POST', `/api/v1/operations/${id}/${wish}`, {}, headers)
  let database = ''
  const count = () =>
    superuserClient(pg17, database).then(async (c) => {
      try {
        const { rows } = await c.query(
          'SELECT count(*) FILTER (WHERE cents IS NOT NULL)::int AS done, count(*)::int AS all FROM public.prices',
        )
        return rows[0] as { done: number; all: number }
      } finally {
        await c.end()
      }
    })
  const until = async (id: string, ready: (o: { run?: { rows: number | null } }) => boolean) => {
    for (let i = 0; i < 600; i++) {
      const o = await operation(id)
      if (ready(o)) return o
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error(`the operation did not get there: ${JSON.stringify(await operation(id))}`)
  }
  const planOf = async (migrationId: string) => {
    const plan = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.stagingTarget}/migrations/plans`,
      { migrationIds: [migrationId], defaults: DEFAULTS },
    )
    expect([plan.status, plan.body.decision], plan.text).toEqual([201, 'allow'])
    return plan.body.id as string
  }
  const applied = async (planId: string) => {
    const r = await owner.browser.call('POST', `/api/v1/plans/${planId}/apply`, {})
    expect(r.status, r.text).toBe(202)
    return r.body.id as string
  }
  /** The API key of a new service account that may read and apply migrations there. */
  const robot = async (
    displayName: string,
    tiers: readonly string[],
    targets: object = { kind: 'all' },
  ) => {
    const account = await owner.browser.call('POST', '/api/v1/service-accounts', {
      displayName,
    })
    const binding = await owner.browser.call('POST', '/api/v1/role-bindings', {
      identityId: account.body.id,
      roleId: 'operator',
      scope: { kind: 'global' },
    })
    expect(binding.status, binding.text).toBe(201)
    await reauth()
    await owner.browser.call('POST', `/api/v1/plans/${binding.body.id}/apply`, {})
    await drive()
    await reauth()
    const key = await owner.browser.call(
      'POST',
      `/api/v1/service-accounts/${account.body.id}/api-keys`,
      {
        scopes: [
          'targets.read',
          'migrations.read',
          ...tiers.map((tier) => `migrations.apply:${tier}`),
        ],
        restrictions: { tiers, targets },
        lifetimeDays: 30,
        ...(tiers.includes('prod') ? { acknowledgeProductionWrite: true } : {}),
      },
    )
    expect(key.status, key.text).toBe(201)
    return key.body.secret as string
  }

  /** An operation of a target that has ended. */
  const ended = async (target: string) => {
    const all = await owner.browser.call(
      'GET',
      '/api/v1/operations?kind=migration.apply&state=succeeded&limit=100',
    )
    return all.body.items.find(
      (o: { subject: { targetId: string } }) => o.subject.targetId === target,
    ).id as string
  }
  /** Runs `run` while the store says that an ended operation is in `state`, after `sql` for it. */
  const pretend = async (
    operationId: string,
    state: string,
    as: { sql: string; args?: string[]; run: () => Promise<void> },
  ) => {
    const set = (to: string, sql?: string) =>
      db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query(
          `UPDATE operations.operations SET state = $2,
                  lease_owner = CASE WHEN $2 = 'running' THEN 'prc_01M61X63D5HKCSD5HSRY5JH14P' END,
                  lease_expires_at = CASE WHEN $2 = 'running' THEN clock_timestamp() END
            WHERE operation_id = $1`,
          [operationId, to],
        )
        if (sql !== undefined) await c.query(sql, [operationId, ...(as.args ?? [])])
      })
    await set(state, as.sql)
    try {
      await as.run()
    } finally {
      await set('succeeded')
    }
  }

  it('shows the run, pauses, continues and stops it, and tells who waits for it', async () => {
    const dbs = await owner.browser.call('GET', `/api/v1/clusters/${ids.cluster}/databases`)
    database = dbs.body.items.find(
      (d: { placement: { targetId: string } | null }) =>
        d.placement?.targetId === ids.stagingTarget,
    ).name
    const [table, fill, other] = [ulid(), ulid(), ulid()]
    const ingested = await owner.browser.call('POST', `/api/v1/projects/${ids.project}/bundles`, {
      bundles: [
        bundle({
          id: table,
          name: 'prices',
          up: 'CREATE TABLE public.prices (id bigint PRIMARY KEY, total numeric, cents bigint);\n',
        }),
        bundle({
          id: fill,
          name: 'fill-cents',
          up: 'PREPARE exponetdb_pieces (bigint, bigint) AS UPDATE public.prices SET cents = round(total * 100) WHERE id > $1 AND id <= $2 AND cents IS NULL AND total IS NOT NULL;\n',
          verify:
            '-- check: every row has its cents\nSELECT count(*) = 0 AS ok FROM public.prices WHERE cents IS DISTINCT FROM round(total * 100);\n',
          dependsOn: [table],
          pieces: true,
        }),
        bundle({
          id: other,
          name: 'notes',
          up: 'CREATE TABLE public.price_notes (id bigint PRIMARY KEY);\n',
        }),
      ],
      defaults: DEFAULTS,
    })
    expect(ingested.status, ingested.text).toBe(200)
    const created = await applied(await planOf(table))
    await drive()
    expect(await operation(created)).toMatchObject({ state: 'succeeded' })
    expect((await steer(created, 'pause')).body).toMatchObject({
      code: 'OPERATION_NOT_STEERABLE',
      details: { reason: 'not_in_pieces' },
    })
    await runAsSuperuser(pg17, database, [
      'INSERT INTO public.prices SELECT g, g / 100.0 FROM generate_series(1, 300000) g',
      'ANALYZE public.prices',
    ])

    const otherPlan = await planOf(other)
    const id = await applied(await planOf(fill))
    expect((await steer(id, 'pause')).body).toMatchObject({
      code: 'OPERATION_NOT_STEERABLE',
      details: { reason: 'not_in_pieces' },
    })
    let working = drive()
    const running = await until(id, (o) => (o.run?.rows ?? 0) > 0)
    expect(running).toMatchObject({
      state: 'running',
      run: { state: 'running', estimatedRows: 300_000, pause: null, waiting: [] },
    })
    const paused = await steer(id, 'pause')
    // The worker is at a piece, which finishes first.
    expect([paused.status, paused.body.run.state], paused.text).toEqual([200, 'pausing'])
    expect(paused.body.run.pause).toMatchObject({ reason: 'person', by: 'human #1' })
    expect(Date.parse(paused.body.run.pause.endsAt) - Date.parse(paused.body.run.pause.since)).toBe(
      24 * 3600_000,
    )
    await working
    const half = await count()
    expect(half.done).toBeGreaterThan(0)
    expect(half.done).toBeLessThan(half.all)

    // Another change of the database waits, and both sides say so.
    const unplanned = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.stagingTarget}/migrations/plans`,
      { migrationIds: [other], defaults: DEFAULTS },
    )
    expect(unplanned.body.code).toBe('MIGRATION_INCOMPLETE')
    const waits = await applied(otherPlan)
    await drive()
    expect(await operation(waits)).toMatchObject({
      state: 'queued',
      waitingFor: { operationId: id },
    })
    const resting = await operation(id)
    expect(resting.run).toMatchObject({
      state: 'paused',
      rows: half.done,
      waiting: [{ operationId: waits }],
    })
    // Whoever only waits for it learns that waiting does not help.
    for (const o of [resting, await operation(waits)]) {
      expect(o.resolution).toMatchObject({ kind: 'ask_human', pollAfterSeconds: 300 })
    }
    expect(await count()).toEqual(half)

    working = (async () => {
      expect((await steer(id, 'continue')).body.run).toMatchObject({ pause: null })
      await drive()
    })()
    await until(id, (o) => (o.run?.rows ?? 0) > half.done)
    const stopped = await steer(id, 'stop')
    expect([stopped.status, stopped.body.run?.state], stopped.text).toEqual([200, 'stopping'])
    expect((await steer(id, 'continue')).body).toMatchObject({
      code: 'OPERATION_NOT_STEERABLE',
      details: { reason: 'stopping' },
    })
    await working
    await drive()
    const ended = await operation(id)
    expect(ended).toMatchObject({
      applyOutcome: 'partially_applied',
      nextAction: 'resume',
      failure: {
        reason: 'stopped_on_request',
        message: 'It was stopped on request, between two pieces.',
      },
      resolution: { kind: 'replan' },
    })
    expect(ended.run).toBeUndefined()
    expect((await steer(id, 'stop')).body).toMatchObject({
      code: 'OPERATION_NOT_STEERABLE',
      details: { reason: 'ended' },
    })
    // The operation that waited starts now, and refuses: the first migration is applied in part, so
    // the state its plan is bound to is gone.
    const refused = await operation(waits)
    expect(refused).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
      errorCode: 'PLAN_STALE',
    })

    const resume = await owner.browser.call(
      'POST',
      `/api/v1/targets/${ids.stagingTarget}/migrations/${fill}/resume-plans`,
      {},
    )
    expect(resume.status, resume.text).toBe(201)
    const again = await owner.browser.call('POST', `/api/v1/plans/${resume.body.id}/apply`, {})
    expect(again.status, again.text).toBe(202)
    const end = Date.now() + 60_000
    while (Date.now() < end && (await operation(again.body.id)).state !== 'succeeded') await drive()
    expect(await operation(again.body.id)).toMatchObject({
      state: 'succeeded',
      verificationOutcome: 'passed',
    })
    expect(await count()).toEqual({ done: 300_000, all: 300_000 })

    const audit = await db.asSuperuser((c) =>
      c.query(
        `SELECT action FROM audit.audit_events
          WHERE action IN ('operation.pause', 'operation.continue', 'operation.stop') ORDER BY seq`,
      ),
    )
    expect(audit.rows.map((x: { action: string }) => x.action)).toEqual([
      'operation.pause',
      'operation.continue',
      'operation.stop',
    ])
  }, 180_000)

  it('lets a program pause and stop on production, never continue', async () => {
    const secret = await robot('Release robot', ['nonprod', 'prod'])
    const ask = async (id: string, wish: string) => {
      const r = await app.request(`/api/v1/operations/${id}/${wish}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          'user-agent': UA,
        },
        body: '{}',
      })
      return ((await r.json()) as { code: string }).code
    }
    // Both runs have ended: what counts here is who may ask, before what the run says.
    const production = await ended(ids.productionTarget)
    expect(await ask(production, 'continue')).toBe('PERMISSION_DENIED')
    expect(await ask(production, 'pause')).toBe('OPERATION_NOT_STEERABLE')
    expect(await ask(production, 'stop')).toBe('OPERATION_NOT_STEERABLE')
    expect(await ask(await ended(ids.stagingTarget), 'continue')).toBe('OPERATION_NOT_STEERABLE')
    expect((await steer(production, 'continue')).body.code).toBe('OPERATION_NOT_STEERABLE')
    // While one is open, a program may still not continue it, and a person proves their presence.
    await pretend(production, 'running', {
      sql: 'INSERT INTO operations.operation_slices (operation_id) VALUES ($1)',
      run: async () => {
        expect(await ask(production, 'pause')).toBeUndefined()
        expect((await operation(production)).run.pause).toMatchObject({ reason: 'person' })
        expect(await ask(production, 'continue')).toBe('PERMISSION_DENIED')
        await ageReauth()
        expect((await steer(production, 'continue')).body.code).toBe('REAUTH_REQUIRED')
        await reauth()
        expect((await steer(production, 'continue')).body.run).toMatchObject({ pause: null })
      },
    })
  }, 60_000)

  it('is not found for an operation that does not exist', async () => {
    const r = await steer(`op_${newUlid(Date.now())}`, 'pause')
    expect([r.status, r.body.code]).toEqual([404, 'OPERATION_NOT_FOUND'])
  })
})
