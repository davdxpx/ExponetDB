import type { NotificationChannel, OutboundNotification } from '@exponetdb/auth'
import { BreakGlassGrantDetailSchema, BreakGlassGrantRecordSchema } from '@exponetdb/contracts'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, systemClock } from '@exponetdb/kernel'
import { createLogger, MetricsRegistry, pass, Readiness } from '@exponetdb/observability'
import { KindRegistry, processNextOperation } from '@exponetdb/operations'
import { grantUsable, grantUsableNow, readBreakGlassGrant } from '@exponetdb/registry'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { composeAccess, workerKinds } from '../src/composition/access.ts'
import type { ServeConfig } from '../src/config/env.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'
import {
  enrollFromLink,
  enrollOwner,
  ORIGIN,
  type Person,
  placeTarget,
  RP_ID,
  registryWorld,
  storeOf,
} from './support/node-world.ts'

/**
 * The objection window of critical break-glass activations (OD-75 (b), operations-engine.md §8)
 * over the real public app, on PostgreSQL 17: with another owner the grant waits ten minutes,
 * another owner releases or revokes it, and nothing the person who asked does shortens the wait.
 * With one owner nothing waits.
 */
let db: MigratedTestDatabase
let keyring: Keyring
let app: ReturnType<typeof createPublicApp>
let registry: KindRegistry
/** Asks for the grants. */
let asker: Person
/** An owner from before every activation of the two-owner tests. */
let second: Person
let admin: Person
let prod = ''
let nonprod = ''
const announced: OutboundNotification[] = []
let channelWorks = true

const CRITICAL = 'migration.destructive-backup'
const HIGH = 'migration.staging-evidence'
const REASON = 'The backup host is down and the disk is filling up.'
const TEN_MINUTES = 10 * 60_000

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_http_bg_objection')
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
  const logger = createLogger({ role: 'serve', level: 'warn', write: () => {} })
  const readiness = new Readiness(systemClock)
  readiness.register({ name: 'control_store', severity: 'critical', run: async () => pass() })
  readiness.register({ name: 'schema', severity: 'critical', run: async () => pass() })
  await readiness.evaluate()
  const channel: NotificationChannel = {
    name: 'email',
    async deliver(n) {
      announced.push(n)
      return channelWorks ? { ok: true } : { ok: false, errorCode: 'smtp_refused' }
    },
  }
  const access = composeAccess(
    config,
    { store: storeOf(db, 'exdb_serve'), keyring, readiness },
    { clock: systemClock },
    { channel },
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
  registry = new KindRegistry(
    workerKinds({ store: worker, keyring }, { clock: systemClock }, db.installationId),
  )
  asker = await enrollOwner(db, (input, init) => app.request(input, init))
  const world = await registryWorld(db)
  prod = await placeTarget(db, world, 'prod')
  nonprod = await placeTarget(db, world, 'nonprod')
  admin = await person('admin@example.test', 'admin')
  // Many activations of one person in one test file: the abuse limits are not the subject here.
  await setting('breakglass.one-active', { maxActivePerTarget: 50 })
  await setting('breakglass.rate', { activationsPerDay: 1000, grantMinutesPerTargetPerDay: 100000 })
}, 240_000)

afterAll(async () => {
  await db?.drop()
})

beforeEach(() => {
  announced.length = 0
  channelWorks = true
})

async function setting(ruleId: string, params: Record<string, unknown>, revision = 1) {
  await db.asSuperuser((c) =>
    c.query(
      `INSERT INTO policy.rule_settings (scope_kind, scope_id, rule_id, revision, params, created_by)
       VALUES ('installation', 'installation', $1, $3, $2::jsonb, 'test')`,
      [ruleId, JSON.stringify(params), revision],
    ),
  )
}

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

async function applyPlan(
  by: Person,
  planned: { status: number; text: string; body: { id: string } },
) {
  expect(planned.status, planned.text).toBe(201)
  await by.reauth()
  const applied = await by.browser.call('POST', `/api/v1/plans/${planned.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  await drive()
}

/** A person invited by `asker` and bound to a role globally. */
async function person(email: string, roleId: string): Promise<Person> {
  await asker.reauth()
  const invited = await asker.browser.call('POST', '/api/v1/identities', { email })
  expect(invited.status, invited.text).toBe(201)
  const enrolled = await enrollFromLink(
    (input, init) => app.request(input, init),
    invited.body.invitation.link,
  )
  await applyPlan(
    asker,
    await asker.browser.call('POST', '/api/v1/role-bindings', {
      identityId: enrolled.identityId,
      roleId,
      scope: { kind: 'global' },
    }),
  )
  return enrolled
}

async function removeOwnerRole(p: Person) {
  const { rows } = await db.asSuperuser((c) =>
    c.query(
      `SELECT binding_id FROM auth.role_bindings
        WHERE identity_id = $1 AND role_id = 'owner' AND state = 'active'`,
      [p.identityId],
    ),
  )
  await asker.reauth()
  await applyPlan(
    asker,
    await asker.browser.call('DELETE', `/api/v1/role-bindings/${rows[0]?.binding_id}`),
  )
}

async function disable(p: Person) {
  await asker.reauth()
  const r = await asker.browser.call('POST', `/api/v1/identities/${p.identityId}/disable`, {})
  expect(r.status, r.text).toBe(200)
}

/** Enables a disabled identity again, through the planned operation. */
async function enable(p: Person) {
  await asker.reauth()
  await applyPlan(
    asker,
    await asker.browser.call('POST', `/api/v1/identities/${p.identityId}/enable-plans`, {}),
  )
}

/** Signs a person in again with their passkey: disabling them ended every session. */
async function signIn(p: Person) {
  p.browser.jar.clear()
  const options = await p.browser.call('POST', '/auth/login/passkey/options', {})
  const credential = p.authenticator.assert({
    challenge: options.body.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  })
  const r = await p.browser.call('POST', '/auth/login/passkey', { credential })
  expect(r.status, r.text).toBe(200)
}

/** Lets a person have been an owner, unchanged, for longer than the 24 hours a release needs. */
async function longStanding(p: Person) {
  await shift(
    `UPDATE auth.role_bindings SET created_at = created_at - interval '25 hours'
      WHERE identity_id = $1 AND role_id = 'owner'`,
    [p.identityId],
  )
  await shift(
    `UPDATE auth.identities SET created_at = created_at - interval '25 hours',
            activated_at = activated_at - interval '25 hours',
            state_changed_at = state_changed_at - interval '25 hours'
      WHERE identity_id = $1`,
    [p.identityId],
  )
}

/** The person cannot release the grant, asked over HTTP or in the database, and can object. */
async function onlyObjects(p: Person, grantId: string) {
  const r = await release(p, grantId)
  expect([r.status, r.body.code]).toEqual([409, 'BREAK_GLASS_RELEASE_NOT_INDEPENDENT'])
  await expect(releaseDirectly(p, grantId)).rejects.toMatchObject({ sqlstate: 'EXO11' })
  expect(await usable(grantId)).toBe(false)
  const objected = await p.browser.call('POST', `/api/v1/break-glass-grants/${grantId}/revoke`, {})
  expect(objected.status, objected.text).toBe(200)
}

/** Records a release as the serving role would if every check of the program were gone. */
function releaseDirectly(p: Person, grantId: string) {
  return storeOf(db, 'exdb_serve').query(
    'test.breakglass.release',
    'INSERT INTO breakglass.releases (grant_id, released_by) VALUES ($1, $2)',
    [grantId, p.identityId],
  )
}

async function activate(
  rules: string[],
  options: { readonly target?: string; readonly by?: Person } = {},
) {
  const by = options.by ?? asker
  const target = options.target ?? prod
  const body = { rules, reason: REASON, durationMinutes: 20 }
  await by.reauth({ targets: [target], request: body })
  const r = await by.browser.call('POST', `/api/v1/targets/${target}/break-glass-grants`, body)
  expect(r.status, r.text).toBe(201)
  return r.body
}

async function release(p: Person, grantId: string) {
  await p.reauth()
  return p.browser.call('POST', `/api/v1/break-glass-grants/${grantId}/release`, {})
}

async function detailOf(grantId: string, by: Person = asker) {
  const r = await by.browser.call('GET', `/api/v1/break-glass-grants/${grantId}`)
  expect(r.status, r.text).toBe(200)
  return BreakGlassGrantDetailSchema.parse(r.body)
}

async function usable(grantId: string) {
  return grantUsableNow(storeOf(db, 'exdb_serve'), grantId, asker.identityId, prod)
}

/** Counts a use as the serving role would if every check of the program were gone. */
function useDirectly(grantId: string) {
  return storeOf(db, 'exdb_serve').query(
    'test.breakglass.use',
    'UPDATE breakglass.grants SET uses = uses + 1 WHERE grant_id = $1 RETURNING uses',
    [grantId],
  )
}

/** Moves stored times with the guards set aside: a test cannot wait ten minutes, or a day. */
async function shift(sql: string, params: unknown[]) {
  await db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query('SET LOCAL session_replication_role = replica')
    await c.query(sql, params)
    await c.query('COMMIT')
  })
}

async function auditOf(action: string, grantId: string) {
  const r = await db.asSuperuser((c) =>
    c.query(
      `SELECT event::jsonb AS event FROM audit.audit_events
        WHERE action = $1 AND event::jsonb -> 'changes' ->> 'grantId' = $2 ORDER BY seq`,
      [action, grantId],
    ),
  )
  return r.rows.map((row) => row.event)
}

async function revokeAll() {
  const r = await asker.browser.call('POST', '/api/v1/break-glass-grants/revoke-all', {
    reason: 'Test cleanup.',
  })
  expect(r.status, r.text).toBe(200)
}

const availability = async () => {
  const r = await asker.browser.call('GET', `/api/v1/me/break-glass-availability?target=${prod}`)
  expect(r.status, r.text).toBe(200)
  return r.body
}

describe('with one owner', () => {
  afterEach(revokeAll)

  it('a critical grant is usable at once, as before', async () => {
    expect((await availability()).objectionWindow).toBeNull()
    const grant = await activate([CRITICAL])
    expect(grant.objectionWindow).toBeNull()
    expect(Date.parse(grant.expiresAt) - Date.parse(grant.createdAt)).toBe(20 * 60_000)
    expect(await usable(grant.grantId)).toBe(true)
    expect(announced.find((n) => n.kind === 'breakglass.activated')?.breakGlass?.opensAt).toBeNull()
  })

  it('an invited owner who never enrolled causes no wait', async () => {
    await asker.reauth()
    const invited = await asker.browser.call('POST', '/api/v1/identities', {
      email: 'never@example.test',
    })
    expect(invited.status, invited.text).toBe(201)
    await applyPlan(
      asker,
      await asker.browser.call('POST', '/api/v1/role-bindings', {
        identityId: invited.body.identity.id,
        roleId: 'owner',
        scope: { kind: 'global' },
      }),
    )
    expect((await activate([CRITICAL])).objectionWindow).toBeNull()
  })

  it('an owner made after the activation changes nothing for the running grant', async () => {
    const grant = await activate([CRITICAL])
    second = await person('second@example.test', 'owner')
    expect(await usable(grant.grantId)).toBe(true)
    expect((await detailOf(grant.grantId)).grant.objectionWindow).toBeNull()
  })
})

describe('with another owner', () => {
  beforeAll(async () => {
    await longStanding(asker)
    await longStanding(second)
  })
  afterEach(revokeAll)

  it('a critical grant waits ten minutes, its time box starts after them, and no use counts before', async () => {
    const before = await availability()
    expect(before.objectionWindow).toEqual({ minutes: 10, riskTiers: ['critical'] })
    // Every rule the target offers: the availability names a grant only when it covers them all.
    const offered = before.rules.filter(
      (r: { overridable: boolean; applicable: boolean }) => r.overridable && r.applicable,
    )
    const grant = await activate(offered.map((r: { id: string }) => r.id))
    const opensAt = Date.parse(grant.objectionWindow.opensAt)
    expect(grant.objectionWindow).toMatchObject({ waiting: true, release: null })
    // The window hangs on the activation's row, written a moment before the grant's.
    expect(Math.abs(opensAt - Date.parse(grant.createdAt) - TEN_MINUTES)).toBeLessThan(5_000)
    expect(Date.parse(grant.expiresAt) - opensAt).toBe(20 * 60_000)
    expect(await usable(grant.grantId)).toBe(false)
    expect(await availability()).toMatchObject({
      usableGrant: null,
      waitingGrant: { grantId: grant.grantId, opensAt: grant.objectionWindow.opensAt },
    })
    // The target's summary shows only what can be used now.
    const target = await asker.browser.call('GET', `/api/v1/targets/${prod}`)
    expect(target.body.breakGlass?.activeGrants ?? 0).toBe(0)
    // The database refuses it on its own, whatever the program checked.
    await expect(useDirectly(grant.grantId)).rejects.toMatchObject({ sqlstate: 'EXO11' })

    await shift(
      `UPDATE breakglass.objection_windows SET opens_at = clock_timestamp()
        WHERE activation_id = (SELECT activation_id FROM breakglass.grant_activation WHERE grant_id = $1)`,
      [grant.grantId],
    )
    expect(await usable(grant.grantId)).toBe(true)
    expect((await detailOf(grant.grantId)).grant.objectionWindow?.waiting).toBe(false)
    // Nothing is left to release.
    await expect(releaseDirectly(second, grant.grantId)).rejects.toMatchObject({
      sqlstate: 'EXO11',
    })
    expect((await useDirectly(grant.grantId)).rows).toHaveLength(1)
  })

  it('a grant of a high rule does not wait, on a production target or another', async () => {
    expect((await activate([HIGH])).objectionWindow).toBeNull()
    expect(
      (await activate(['connections.replication-protect'], { target: nonprod })).objectionWindow,
    ).toBeNull()
  })

  it('no time a caller passes in makes a waiting grant usable: the database judges the wait', async () => {
    const grant = await activate([CRITICAL])
    const stored = await readBreakGlassGrant(storeOf(db, 'exdb_serve'), grant.grantId)
    if (stored === undefined) throw new Error('grant')
    // A server clock 15 minutes ahead believes the ten minutes are over.
    const ahead = Date.now() + 15 * 60_000
    expect(grantUsable(stored, asker.identityId, prod, ahead)).toBe(false)
    expect(await usable(grant.grantId)).toBe(false)
  })

  it('the person who asked cannot release the grant, and neither can an admin', async () => {
    const grant = await activate([CRITICAL])
    const own = await release(asker, grant.grantId)
    expect([own.status, own.body.code]).toEqual([409, 'BREAK_GLASS_RELEASE_NOT_INDEPENDENT'])
    const byAdmin = await release(admin, grant.grantId)
    expect([byAdmin.status, byAdmin.body.code]).toEqual([403, 'PERMISSION_DENIED'])
    for (const p of [asker, admin]) {
      await expect(releaseDirectly(p, grant.grantId)).rejects.toMatchObject({ sqlstate: 'EXO11' })
    }
    expect(await usable(grant.grantId)).toBe(false)
    expect(await auditOf('breakglass.released', grant.grantId)).toEqual([])
  })

  it('another owner releases it, once, with a fresh re-authentication and an audit event', async () => {
    const grant = await activate([CRITICAL])
    const r = await release(second, grant.grantId)
    expect(r.status, r.text).toBe(200)
    const record = BreakGlassGrantRecordSchema.parse(r.body)
    expect(record.objectionWindow).toMatchObject({
      waiting: false,
      release: { releasedBy: { identityId: second.identityId } },
    })
    // A release ends the wait; it does not move the end of the grant.
    expect(record.expiresAt).toBe(grant.expiresAt)
    expect(await usable(grant.grantId)).toBe(true)
    const [event, ...more] = await auditOf('breakglass.released', grant.grantId)
    expect(more).toEqual([])
    expect(event).toMatchObject({
      actor: { identityId: second.identityId },
      changes: { activatedBy: asker.identityId, opensAt: grant.objectionWindow.opensAt },
    })
    const again = await release(second, grant.grantId)
    expect([again.status, again.body.code]).toEqual([409, 'CONFLICT'])
    await expect(
      storeOf(db, 'exdb_serve').query(
        'test.breakglass.unrelease',
        'DELETE FROM breakglass.releases WHERE grant_id = $1',
        [grant.grantId],
      ),
    ).rejects.toThrow()
  })

  it('a release needs a fresh re-authentication', async () => {
    const grant = await activate([CRITICAL])
    await second.reauth()
    await shift(
      `UPDATE auth.reauth_events SET occurred_at = occurred_at - interval '10 minutes'`,
      [],
    )
    await shift(
      `UPDATE auth.web_sessions SET reauth_at = reauth_at - interval '10 minutes'
        WHERE reauth_at IS NOT NULL`,
      [],
    )
    const r = await second.browser.call(
      'POST',
      `/api/v1/break-glass-grants/${grant.grantId}/release`,
      {},
    )
    expect([r.status, r.body.code]).toEqual([401, 'REAUTH_REQUIRED'])
    expect(await usable(grant.grantId)).toBe(false)
  })

  it('an objection ends the grant for good: it is never usable and cannot be released', async () => {
    const grant = await activate([CRITICAL])
    const objected = await second.browser.call(
      'POST',
      `/api/v1/break-glass-grants/${grant.grantId}/revoke`,
      { reason: 'Restore the backup host first.' },
    )
    expect(objected.status, objected.text).toBe(200)
    expect(objected.body.objectionWindow).toMatchObject({ waiting: false, release: null })
    const late = await release(second, grant.grantId)
    expect([late.status, late.body.code]).toEqual([409, 'CONFLICT'])
    await expect(releaseDirectly(second, grant.grantId)).rejects.toMatchObject({
      sqlstate: 'EXO11',
    })
    expect(await usable(grant.grantId)).toBe(false)
  })

  it('an owner made during the wait can object but not release', async () => {
    const grant = await activate([CRITICAL])
    const third = await person('third@example.test', 'owner')
    expect((await detailOf(grant.grantId)).grant.objectionWindow?.opensAt).toBe(
      grant.objectionWindow.opensAt,
    )
    await onlyObjects(third, grant.grantId)
    await removeOwnerRole(third)
  })

  it('an owner made less than 24 hours before the activation can object but not release', async () => {
    const third = await person('new-owner@example.test', 'owner')
    const grant = await activate([CRITICAL])
    await onlyObjects(third, grant.grantId)
    // After a day the same person is as good as any other owner.
    await longStanding(third)
    const later = await activate([CRITICAL])
    const r = await release(third, later.grantId)
    expect(r.status, r.text).toBe(200)
    await removeOwnerRole(third)
  })

  it('a grant asked for by an owner of less than 24 hours is released by nobody', async () => {
    const fresh = await person('asks@example.test', 'owner')
    const grant = await activate([CRITICAL], { by: fresh })
    expect(grant.objectionWindow).toMatchObject({ waiting: true })
    for (const p of [asker, second]) {
      const r = await release(p, grant.grantId)
      expect([r.status, r.body.code]).toEqual([409, 'BREAK_GLASS_RELEASE_NOT_INDEPENDENT'])
      await expect(releaseDirectly(p, grant.grantId)).rejects.toMatchObject({ sqlstate: 'EXO11' })
    }
    expect(
      await grantUsableNow(storeOf(db, 'exdb_serve'), grant.grantId, fresh.identityId, prod),
    ).toBe(false)
    await removeOwnerRole(fresh)
  })

  it('a grant asked for by an owner enabled again moments ago is released by nobody', async () => {
    const back = await person('asks-again@example.test', 'owner')
    await longStanding(back)
    await disable(back)
    await enable(back)
    await signIn(back)
    const grant = await activate([CRITICAL], { by: back })
    const r = await release(second, grant.grantId)
    expect([r.status, r.body.code]).toEqual([409, 'BREAK_GLASS_RELEASE_NOT_INDEPENDENT'])
    await removeOwnerRole(back)
  })

  it('a member of long standing made an owner during the wait can object but not release', async () => {
    const member = await person('member@example.test', 'viewer')
    await longStanding(member)
    const grant = await activate([CRITICAL])
    await asker.reauth()
    await applyPlan(
      asker,
      await asker.browser.call('POST', '/api/v1/role-bindings', {
        identityId: member.identityId,
        roleId: 'owner',
        scope: { kind: 'global' },
      }),
    )
    await onlyObjects(member, grant.grantId)
    await removeOwnerRole(member)
  })

  it('an owner enabled again or enrolled during the wait can object but not release', async () => {
    const back = await person('back@example.test', 'owner')
    await longStanding(back)
    await disable(back)
    const first = await activate([CRITICAL])
    await enable(back)
    await signIn(back)
    await onlyObjects(back, first.grantId)
    await removeOwnerRole(back)

    // Invited and made an owner long ago, enrolled only now.
    await asker.reauth()
    const invited = await asker.browser.call('POST', '/api/v1/identities', {
      email: 'late@example.test',
    })
    expect(invited.status, invited.text).toBe(201)
    await applyPlan(
      asker,
      await asker.browser.call('POST', '/api/v1/role-bindings', {
        identityId: invited.body.identity.id,
        roleId: 'owner',
        scope: { kind: 'global' },
      }),
    )
    await shift(
      `UPDATE auth.role_bindings SET created_at = created_at - interval '25 hours'
        WHERE identity_id = $1`,
      [invited.body.identity.id],
    )
    const grant = await activate([CRITICAL])
    const late = await enrollFromLink(
      (input, init) => app.request(input, init),
      invited.body.invitation.link,
    )
    await onlyObjects(late, grant.grantId)
    await removeOwnerRole(late)
  })

  it('a release that meets a revocation in flight waits for it and is refused', async () => {
    const grant = await activate([CRITICAL])
    const [answer] = await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        'UPDATE breakglass.grants SET revoked_at = clock_timestamp() WHERE grant_id = $1',
        [grant.grantId],
      )
      await second.reauth()
      let answered = false
      const call = second.browser
        .call('POST', `/api/v1/break-glass-grants/${grant.grantId}/release`, {})
        .finally(() => {
          answered = true
        })
      await vi.waitFor(
        async () => {
          const waits = await db.asSuperuser((s) =>
            s.query(
              `SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`,
            ),
          )
          expect(answered || waits.rows.length > 0).toBe(true)
        },
        { timeout: 10_000 },
      )
      await c.query('COMMIT')
      return [await call]
    })
    expect([answer?.status, answer?.body.code]).toEqual([409, 'CONFLICT'])
    expect((await detailOf(grant.grantId)).grant.objectionWindow?.release).toBeNull()
  })

  it("an objection does not count toward the day's activations, one's own revocation does", async () => {
    // Everything before this test is over a day old.
    await shift(
      `UPDATE breakglass.grants SET created_at = created_at - interval '2 days',
              expires_at = expires_at - interval '2 days', revoked_at = revoked_at - interval '2 days'`,
      [],
    )
    await setting('breakglass.rate', { activationsPerDay: 2, grantMinutesPerTargetPerDay: 1440 }, 2)
    for (let i = 0; i < 3; i++) {
      const grant = await activate([CRITICAL])
      const objected = await second.browser.call(
        'POST',
        `/api/v1/break-glass-grants/${grant.grantId}/revoke`,
        {},
      )
      expect(objected.status, objected.text).toBe(200)
    }
    // Two of their own: the third activation is refused.
    for (let i = 0; i < 2; i++) {
      await activate([CRITICAL])
      await revokeAll()
    }
    const body = { rules: [HIGH], reason: REASON, durationMinutes: 20 }
    await asker.reauth({ targets: [prod], request: body })
    const refused = await asker.browser.call(
      'POST',
      `/api/v1/targets/${prod}/break-glass-grants`,
      body,
    )
    expect([refused.status, refused.body.code]).toEqual([409, 'BREAK_GLASS_LIMIT_REACHED'])
    await setting(
      'breakglass.rate',
      { activationsPerDay: 1000, grantMinutesPerTargetPerDay: 100_000 },
      3,
    )
  })

  it("the day's grant minutes count from the opening, and a grant that never opened counts none", async () => {
    // Everything before this test is over a day old.
    await shift(
      `UPDATE breakglass.grants SET created_at = created_at - interval '2 days',
              expires_at = expires_at - interval '2 days', revoked_at = revoked_at - interval '2 days'`,
      [],
    )
    const waited = await activate([CRITICAL])
    await revokeAll()
    const opened = await activate([CRITICAL])
    // Activated 25 minutes ago, open for 15 of them.
    await shift(
      `UPDATE breakglass.grants SET created_at = clock_timestamp() - interval '25 minutes',
              expires_at = clock_timestamp() + interval '5 minutes' WHERE grant_id = $1`,
      [opened.grantId],
    )
    await shift(
      `UPDATE breakglass.objection_windows SET opens_at = clock_timestamp() - interval '15 minutes'
        WHERE activation_id = (SELECT activation_id FROM breakglass.grant_activation WHERE grant_id = $1)`,
      [opened.grantId],
    )
    expect(waited.grantId).not.toBe(opened.grantId)
    const limit = (minutes: number, revision: number) =>
      setting(
        'breakglass.rate',
        { activationsPerDay: 1000, grantMinutesPerTargetPerDay: minutes },
        revision,
      )
    const body = { rules: [HIGH], reason: REASON, durationMinutes: 20 }
    const ask = async () => {
      await asker.reauth({ targets: [prod], request: body })
      return asker.browser.call('POST', `/api/v1/targets/${prod}/break-glass-grants`, body)
    }
    // 15 to 16 minutes used and 20 asked for: over 34, within 40.
    await limit(34, 4)
    const refused = await ask()
    expect([refused.status, refused.body.code]).toEqual([409, 'BREAK_GLASS_LIMIT_REACHED'])
    await limit(40, 5)
    const allowed = await ask()
    expect(allowed.status, allowed.text).toBe(201)
    await limit(100_000, 6)
  })

  it('an announcement for several targets names the page of each grant', async () => {
    const body = {
      rules: ['connections.replication-protect'],
      reason: REASON,
      durationMinutes: 20,
    }
    await asker.reauth({ targets: [prod, nonprod], request: body })
    const r = await asker.browser.call('POST', '/api/v1/break-glass-activations', {
      ...body,
      targets: [prod, nonprod],
    })
    expect(r.status, r.text).toBe(201)
    const sent = announced.find((n) => n.kind === 'breakglass.activated')
    expect(sent?.breakGlass?.grants.map((g) => g.url).sort()).toEqual(
      r.body.grants
        .map((g: { grantId: string }) => `${ORIGIN}/settings/break-glass/${g.grantId}`)
        .sort(),
    )
  })

  it('the announcement says who, what, from when and where to object', async () => {
    const grant = await activate([CRITICAL])
    const sent = announced.filter((n) => n.kind === 'breakglass.activated')
    expect(sent.length).toBeGreaterThan(0)
    const detail = await detailOf(grant.grantId)
    for (const n of sent) {
      expect(n.breakGlass).toEqual({
        activatedBy: detail.grant.activatedBy.label,
        grants: [
          {
            target: detail.grant.target.path,
            url: `${ORIGIN}/settings/break-glass/${grant.grantId}`,
          },
        ],
        rules: [CRITICAL],
        opensAt: grant.objectionWindow.opensAt,
        expiresAt: grant.expiresAt,
      })
      expect(JSON.stringify(n)).not.toContain('backup host is down')
    }
    // The same in the product, for the other owner.
    const inbox = await second.browser.call('GET', '/api/v1/me/notifications')
    expect(
      inbox.body.items.find(
        (n: { subject: { grantId?: string } }) => n.subject.grantId === grant.grantId,
      )?.subject,
    ).toMatchObject({ opensAt: grant.objectionWindow.opensAt, rules: [CRITICAL] })
  })

  it('a webhook names the opening and the page to object until the grant is released or revoked', async () => {
    const channelId = newId('nch', Date.now())
    await shift(
      `INSERT INTO notify.channels (channel_id, kind, name, endpoint_host, secret_id, state, revision,
                                    created_by_operation_id, changed_by_operation_id)
       VALUES ($1, 'webhook', 'Pager', 'hooks.example.test', $2, 'enabled', 1, 'op_test', 'op_test')`,
      [channelId, newId('sec', Date.now())],
    )
    try {
      const released = await activate([CRITICAL])
      expect((await release(second, released.grantId)).status).toBe(200)
      const revoked = await activate([CRITICAL])
      await revokeAll()
      const { rows } = await db.asSuperuser((c) =>
        c.query(
          `SELECT event, payload -> 'grants' -> 0 AS grant FROM notify.deliveries
            WHERE channel_id = $1 ORDER BY created_at`,
          [channelId],
        ),
      )
      const facts = (grantId: string) =>
        rows
          .filter((r) => r.grant.grantId === grantId)
          .map((r) => [r.event, r.grant.opensAt, r.grant.objectUrl])
      const page = (grantId: string) => `${ORIGIN}/settings/break-glass/${grantId}`
      const opens = (g: { objectionWindow: { opensAt: string } }) => g.objectionWindow.opensAt
      expect(facts(released.grantId).slice(0, 2)).toEqual([
        ['breakglass.activated', opens(released), page(released.grantId)],
        ['breakglass.released', null, undefined],
      ])
      expect(facts(revoked.grantId)).toEqual([
        ['breakglass.activated', opens(revoked), page(revoked.grantId)],
        ['breakglass.revoked', null, undefined],
      ])
    } finally {
      await shift(`UPDATE notify.channels SET state = 'disabled' WHERE channel_id = $1`, [
        channelId,
      ])
    }
  })

  it('a refused delivery changes nothing about the wait, and the grant still shows it', async () => {
    channelWorks = false
    const grant = await activate([CRITICAL])
    expect(announced.length).toBeGreaterThan(0)
    expect((await detailOf(grant.grantId, second)).grant.objectionWindow).toMatchObject({
      waiting: true,
      opensAt: grant.objectionWindow.opensAt,
    })
    expect(await usable(grant.grantId)).toBe(false)
  })

  it('removing or disabling the other owner during the wait shortens nothing', async () => {
    const third = await person('fourth@example.test', 'owner')
    const grant = await activate([CRITICAL])
    await disable(third)
    await removeOwnerRole(second)
    // The person who asked is now the only owner.
    const after = await detailOf(grant.grantId)
    expect(after.grant.objectionWindow).toEqual(grant.objectionWindow)
    expect(await usable(grant.grantId)).toBe(false)
    await expect(useDirectly(grant.grantId)).rejects.toMatchObject({ sqlstate: 'EXO11' })
    // And the removed owner releases nothing any more.
    const late = await release(second, grant.grantId)
    expect(late.status).toBe(403)
  })

  it('removing the other owner first does not avoid the wait within 24 hours', async () => {
    // The owners of the test before were removed and disabled moments ago.
    const grant = await activate([CRITICAL])
    expect(grant.objectionWindow).toMatchObject({ waiting: true })
    await revokeAll()
    const { rows } = await db.asSuperuser((c) =>
      c.query('SELECT breakglass.other_owners($1) AS n', [asker.identityId]),
    )
    expect(rows[0]?.n).toBeGreaterThan(0)
    // A day later one owner is one owner.
    await shift(
      `UPDATE auth.role_bindings SET revoked_at = revoked_at - interval '24 hours'
        WHERE role_id = 'owner' AND state = 'revoked'`,
      [],
    )
    await shift(
      `UPDATE auth.identities SET disabled_at = disabled_at - interval '24 hours',
              state_changed_at = state_changed_at - interval '24 hours'
        WHERE disabled_at IS NOT NULL`,
      [],
    )
    expect((await activate([CRITICAL])).objectionWindow).toBeNull()
    await revokeAll()
  })

  it('an owner erased moments ago still counts, also when they were disabled once long before', async () => {
    const gone = await person('gone@example.test', 'owner')
    await shift(
      `UPDATE auth.identities SET disabled_at = clock_timestamp() - interval '30 days'
        WHERE identity_id = $1`,
      [gone.identityId],
    )
    await db.asSuperuser((c) =>
      c.query(
        `UPDATE auth.identities SET state = 'erased', email = NULL, email_normalized = NULL,
                display_name = NULL, webauthn_user_handle = NULL WHERE identity_id = $1`,
        [gone.identityId],
      ),
    )
    expect((await activate([CRITICAL])).objectionWindow).toMatchObject({ waiting: true })
  })
})
